const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modulePath = path.resolve(__dirname, '../../../src/routes/middlewares/maintenance-mode.js');
const errorHandlerPath = path.resolve(
  __dirname,
  '../../../src/routes/middlewares/error-handler.js'
);
const authPath = path.resolve(__dirname, '../../../src/routes/middlewares/auth.js');
const libPath = path.resolve(__dirname, '../../../src/libs/maintenance-mode.js');

function loadMiddleware({ state }) {
  const originals = new Map();
  const stubs = [
    [errorHandlerPath, { wantsJson: (req) => Boolean(req.__json) }],
    [
      authPath,
      {
        getUserRoles: (user) => {
          if (!user) return [];
          if (Array.isArray(user.roles) && user.roles.length) return user.roles;
          return user.tipo ? [user.tipo] : [];
        },
        normalizeRoleListForMatch: (roles) =>
          Array.isArray(roles) ? roles.map((role) => String(role).toLowerCase()) : [],
      },
    ],
    [libPath, { readState: async () => state }],
  ];

  delete require.cache[modulePath];
  for (const [stubPath, exports] of stubs) {
    originals.set(stubPath, require.cache[stubPath]);
    require.cache[stubPath] = { id: stubPath, filename: stubPath, loaded: true, exports };
  }

  const mod = require(modulePath);

  return {
    ...mod,
    restore() {
      for (const [stubPath, original] of originals.entries()) {
        if (original) require.cache[stubPath] = original;
        else delete require.cache[stubPath];
      }
      delete require.cache[modulePath];
    },
  };
}

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    payload: null,
    rendered: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
    render(view, locals) {
      this.rendered = { view, locals };
      return this;
    },
  };
}

async function run(middleware, req) {
  const res = createResponse();
  let nextCalled = false;
  await middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

test('passes through untouched when the maintenance window is disabled', async () => {
  const loaded = loadMiddleware({ state: { enabled: false, message: 'x' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/inicio',
      session: {},
    });

    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.rendered, null);
  } finally {
    loaded.restore();
  }
});

test('renders the maintenance page with a 503 for anonymous browser requests', async () => {
  const loaded = loadMiddleware({ state: { enabled: true, message: 'Volvemos pronto' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/inicio',
      session: {},
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '3600');
    assert.deepEqual(res.rendered, {
      view: 'home/mantenimiento',
      locals: { maintenanceMessage: 'Volvemos pronto' },
    });
  } finally {
    loaded.restore();
  }
});

test('answers JSON 503 for API requests while the window is active', async () => {
  const loaded = loadMiddleware({ state: { enabled: true, message: 'Volvemos pronto' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/api/prestamos',
      session: {},
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.payload, {
      ok: false,
      maintenance: true,
      message: 'Servicio en mantenimiento',
      message2: 'Volvemos pronto',
    });
    assert.equal(res.rendered, null);
  } finally {
    loaded.restore();
  }
});

test('answers JSON 503 when the client only accepts JSON', async () => {
  const loaded = loadMiddleware({ state: { enabled: true, message: 'Volvemos pronto' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/inicio',
      session: {},
      __json: true,
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
    assert.equal(res.payload.maintenance, true);
  } finally {
    loaded.restore();
  }
});

test('lets administrators keep navigating while the window is active', async () => {
  const loaded = loadMiddleware({ state: { enabled: true, message: 'Volvemos pronto' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/inicio',
      session: { user: { tipo: 'admin', roles: ['admin'] } },
    });

    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
  } finally {
    loaded.restore();
  }
});

test('serves static assets so the maintenance page keeps its styles', async () => {
  const loaded = loadMiddleware({ state: { enabled: true, message: 'x' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/public/css/styles.css',
      session: {},
    });

    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
  } finally {
    loaded.restore();
  }
});

test('keeps the authentication flow reachable so an admin can sign in', async () => {
  const loaded = loadMiddleware({ state: { enabled: true, message: 'x' } });

  try {
    const { res, nextCalled } = await run(loaded.maintenanceModeMiddleware, {
      path: '/milab/auth/login',
      session: {},
    });

    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
  } finally {
    loaded.restore();
  }
});

test('isAdminUser only accepts sessions that carry the admin role', () => {
  const loaded = loadMiddleware({ state: { enabled: false, message: 'x' } });

  try {
    assert.equal(loaded.isAdminUser({ session: {} }), false);
    assert.equal(loaded.isAdminUser({}), false);
    assert.equal(
      loaded.isAdminUser({ session: { user: { tipo: 'coordinador', roles: ['coordinador'] } } }),
      false
    );
    assert.equal(
      loaded.isAdminUser({ session: { user: { tipo: 'admin', roles: ['admin'] } } }),
      true
    );
  } finally {
    loaded.restore();
  }
});

test('isStaticAsset and isAuthPath classify the bypass paths', () => {
  const loaded = loadMiddleware({ state: { enabled: false, message: 'x' } });

  try {
    assert.equal(loaded.isStaticAsset('/milab/public/img/milab_logo.png'), true);
    assert.equal(loaded.isStaticAsset('/milab/inicio'), false);
    assert.equal(loaded.isAuthPath('/milab/auth/login'), true);
    assert.equal(loaded.isAuthPath('/milab/inicio'), false);
  } finally {
    loaded.restore();
  }
});
