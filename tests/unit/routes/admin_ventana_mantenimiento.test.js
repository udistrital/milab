const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const modulePath = path.resolve(
  __dirname,
  '../../../src/routes/api/admin/ventana-mantenimiento.js'
);
const authPath = path.resolve(__dirname, '../../../src/routes/middlewares/auth.js');
const errorHandlerPath = path.resolve(
  __dirname,
  '../../../src/routes/middlewares/error-handler.js'
);
const libPath = path.resolve(__dirname, '../../../src/libs/maintenance-mode.js');

const DEFAULT_MESSAGE = 'Mensaje por defecto de prueba';

function loadRoute({ state, writeResult, writeError } = {}) {
  const originals = new Map();
  const writes = [];
  let current = state;

  const lib = {
    DEFAULT_MAINTENANCE_MESSAGE: DEFAULT_MESSAGE,
    MAX_MESSAGE_LENGTH: 1000,
    MAINTENANCE_MENU_ROUTE: '/milab/api/admin/ventana-mantenimiento',
    readState: async () => current,
    writeState: async (payload) => {
      writes.push(payload);
      if (writeError) throw writeError;
      current = writeResult.state;
      return writeResult;
    },
  };

  const stubs = [
    [
      authPath,
      {
        requireRoles: (role) => (req, res, next) => {
          const user = req.session?.user;
          const roles = user?.roles || (user?.tipo ? [user.tipo] : []);
          return roles.includes(role) ? next() : res.status(403).json({ ok: false });
        },
      },
    ],
    [errorHandlerPath, { renderApplicationError: (res) => res.status(500).json({ error: true }) }],
    [libPath, lib],
  ];

  delete require.cache[modulePath];
  for (const [stubPath, exports] of stubs) {
    originals.set(stubPath, require.cache[stubPath]);
    require.cache[stubPath] = { id: stubPath, filename: stubPath, loaded: true, exports };
  }

  const route = require(modulePath);

  return {
    route,
    writes,
    restore() {
      for (const [stubPath, original] of originals.entries()) {
        if (original) require.cache[stubPath] = original;
        else delete require.cache[stubPath];
      }
      delete require.cache[modulePath];
    },
  };
}

function buildApp(route, sessionUser) {
  const app = express();

  app.use((req, res, next) => {
    req.session = { user: sessionUser };
    res.render = (view, locals) => res.status(200).json({ view, locals });
    next();
  });
  app.use('/', route);

  return app;
}

const ADMIN = { tipo: 'admin', roles: ['admin'] };

test('GET renders the panel with the current state for an administrator', async () => {
  const loaded = loadRoute({ state: { enabled: false, message: DEFAULT_MESSAGE } });

  try {
    const response = await request(buildApp(loaded.route, ADMIN)).get('/');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/admin_ventana_mantenimiento');
    assert.equal(response.body.locals.maintenanceEnabled, false);
    assert.equal(response.body.locals.defaultMessage, DEFAULT_MESSAGE);
  } finally {
    loaded.restore();
  }
});

test('GET reflects an active maintenance window', async () => {
  const loaded = loadRoute({ state: { enabled: true, message: 'Volvemos a las 8' } });

  try {
    const response = await request(buildApp(loaded.route, ADMIN)).get('/');

    assert.equal(response.status, 200);
    assert.equal(response.body.locals.maintenanceEnabled, true);
    assert.equal(response.body.locals.maintenanceMessage, 'Volvemos a las 8');
  } finally {
    loaded.restore();
  }
});

test('POST enables the window and confirms it with a success message', async () => {
  const nextState = { enabled: true, message: 'Nuevo aviso' };
  const loaded = loadRoute({
    state: { enabled: false, message: DEFAULT_MESSAGE },
    writeResult: { updated: true, state: nextState },
  });

  try {
    const response = await request(buildApp(loaded.route, ADMIN))
      .post('/')
      .type('form')
      .send({ enabled: 'on', message: 'Nuevo aviso' });

    assert.equal(response.status, 200);
    assert.deepEqual(loaded.writes, [{ enabled: true, message: 'Nuevo aviso' }]);
    assert.equal(response.body.locals.maintenanceEnabled, true);
    assert.match(response.body.locals.success, /activada/i);
  } finally {
    loaded.restore();
  }
});

test('POST without the switch disables the window', async () => {
  const loaded = loadRoute({
    state: { enabled: true, message: 'Nuevo aviso' },
    writeResult: { updated: true, state: { enabled: false, message: 'Nuevo aviso' } },
  });

  try {
    const response = await request(buildApp(loaded.route, ADMIN))
      .post('/')
      .type('form')
      .send({ message: 'Nuevo aviso' });

    assert.equal(response.status, 200);
    assert.deepEqual(loaded.writes, [{ enabled: false, message: 'Nuevo aviso' }]);
    assert.equal(response.body.locals.maintenanceEnabled, false);
    assert.match(response.body.locals.success, /desactivada/i);
  } finally {
    loaded.restore();
  }
});

test('POST warns when the maintenance menu item is missing', async () => {
  const loaded = loadRoute({
    state: { enabled: false, message: DEFAULT_MESSAGE },
    writeResult: { updated: false, state: { enabled: true, message: 'x' } },
  });

  try {
    const response = await request(buildApp(loaded.route, ADMIN))
      .post('/')
      .type('form')
      .send({ enabled: 'on' });

    assert.equal(response.status, 200);
    assert.match(response.body.locals.error, /Ejecuta la migración SQL/i);
  } finally {
    loaded.restore();
  }
});

test('POST surfaces an application error when saving fails', async () => {
  const loaded = loadRoute({
    state: { enabled: false, message: DEFAULT_MESSAGE },
    writeError: new Error('boom'),
  });
  const originalError = console.error;
  console.error = () => {};

  try {
    const response = await request(buildApp(loaded.route, ADMIN))
      .post('/')
      .type('form')
      .send({ enabled: 'on' });

    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: true });
  } finally {
    console.error = originalError;
    loaded.restore();
  }
});

test('rejects non-admin users before rendering or writing', async () => {
  const loaded = loadRoute({ state: { enabled: false, message: DEFAULT_MESSAGE } });

  try {
    const getResponse = await request(buildApp(loaded.route, { tipo: 'coordinador' })).get('/');
    const postResponse = await request(buildApp(loaded.route, { tipo: 'coordinador' }))
      .post('/')
      .type('form')
      .send({ enabled: 'on' });

    assert.equal(getResponse.status, 403);
    assert.equal(postResponse.status, 403);
    assert.equal(loaded.writes.length, 0);
  } finally {
    loaded.restore();
  }
});
