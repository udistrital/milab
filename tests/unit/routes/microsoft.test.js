const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const routePath = path.resolve(__dirname, '../../../src/routes/api/microsoft.js');
const passportPath = require.resolve('passport');
const oatiClientPath = path.resolve(__dirname, '../../../src/libs/oati-client.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const userIdentityPath = path.resolve(__dirname, '../../../src/libs/user-identity.js');

function createSessionState(initial = {}) {
  const state = { ...initial };

  Object.defineProperty(state, 'regenerate', {
    configurable: true,
    enumerable: false,
    value(callback) {
      for (const key of Object.keys(state)) {
        delete state[key];
      }
      if (typeof callback === 'function') {
        callback(null);
      }
    },
  });

  return state;
}

function loadMicrosoftRoute({
  passportUser,
  fetchUserByEmailImpl,
  buildSessionUserImpl,
  requestOatiImpl,
  poolQueryImpl,
} = {}) {
  const originals = new Map();
  const stubs = [
    [
      passportPath,
      {
        authenticate: () => (req, res, next) => {
          if (req.path === '/microsoft') {
            return res.redirect('/mock-microsoft-login');
          }
          if (req.path === '/microsoft/callback') {
            req.user = passportUser || null;
          }
          next();
        },
      },
    ],
    [
      oatiClientPath,
      {
        requestOati: requestOatiImpl || (async () => ({})),
        getAcademicServicePath: (value) => value,
      },
    ],
    [
      dbPath,
      {
        query: poolQueryImpl || (async () => ({ rows: [] })),
      },
    ],
    [
      userIdentityPath,
      {
        buildSessionUser:
          buildSessionUserImpl ||
          ((row) => ({
            id: row.id,
            correo: row.correo,
            documento: row.documento,
            documento_real: row.documento,
            nombre: row.nombre,
            roles: row.roles || [],
            tipo: (row.roles || [])[0] || '',
          })),
        fetchUserByEmail: fetchUserByEmailImpl || (async () => null),
      },
    ],
  ];

  delete require.cache[routePath];
  for (const [modulePath, stub] of stubs) {
    originals.set(modulePath, require.cache[modulePath]);
    require.cache[modulePath] = {
      id: modulePath,
      filename: modulePath,
      loaded: true,
      exports: stub,
    };
  }

  const router = require(routePath);

  return {
    router,
    restore() {
      delete require.cache[routePath];
      for (const [modulePath, original] of originals.entries()) {
        if (original) {
          require.cache[modulePath] = original;
        } else {
          delete require.cache[modulePath];
        }
      }
    },
  };
}

function buildApp(router, sessionState) {
  const app = express();
  app.use((req, res, next) => {
    req.session = sessionState;
    res.render = (view, locals) => res.status(res.statusCode || 200).json({ view, locals });
    next();
  });
  app.use('/', router);
  return app;
}

test('microsoft login stores a validated by-request return target', async () => {
  const sessionState = createSessionState();
  const returnTo =
    '/milab/prestamos/solicitar?facultad=Facultad+de+Tecnologia&laboratorio=Laboratorio+de+Fisica&auto_consultar=1&origen=by_request';
  const loaded = loadMicrosoftRoute();

  try {
    const app = buildApp(loaded.router, sessionState);
    const response = await request(app).get('/microsoft').query({ returnTo });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/mock-microsoft-login');
    assert.equal(sessionState.postAuthReturnTo, returnTo);
  } finally {
    loaded.restore();
  }
});

test('microsoft exports an Express router with handlers', () => {
  delete require.cache[routePath];
  const router = require(routePath);

  assert.equal(typeof router, 'function');
  assert.equal(typeof router.use, 'function');
  assert.equal(Array.isArray(router.stack), true);
  assert.equal(router.stack.length > 0, true);
});

test('microsoft callback returns an authenticated student to the scanned laboratory', async () => {
  const returnTo =
    '/milab/prestamos/solicitar?facultad=Facultad+de+Tecnologia&laboratorio=Laboratorio+de+Fisica&auto_consultar=1&origen=by_request';
  const sessionState = createSessionState({ postAuthReturnTo: returnTo });
  const loaded = loadMicrosoftRoute({
    passportUser: {
      displayName: 'Estudiante Uno',
      emails: [{ value: 'estudiante@udistrital.edu.co' }],
      id: 'ms-123',
    },
    fetchUserByEmailImpl: async (correo) => ({
      id: 25,
      correo,
      documento: '10101010',
      nombre: 'Estudiante Uno',
      roles: ['estudiante'],
    }),
    poolQueryImpl: async () => ({ rows: [] }),
    requestOatiImpl: async () => ({ docentesCollection: { docente: [] } }),
  });

  try {
    const app = buildApp(loaded.router, sessionState);
    const response = await request(app).get('/microsoft/callback?code=fake&state=fake');

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, returnTo);
    assert.equal(sessionState.user?.roles[0], 'estudiante');
  } finally {
    loaded.restore();
  }
});

test('microsoft callback authenticates when email exists in usuario (admin-corrected email case)', async () => {
  const sessionState = createSessionState();
  const fetchedEmails = [];

  const loaded = loadMicrosoftRoute({
    passportUser: {
      displayName: 'Estudiante Uno',
      emails: [{ value: 'estudiante@udistrital.edu.co' }],
      id: 'ms-123',
    },
    fetchUserByEmailImpl: async (correo) => {
      fetchedEmails.push(correo);
      return {
        id: 25,
        correo,
        documento: '10101010',
        nombre: 'Estudiante Uno',
        roles: ['estudiante'],
      };
    },
    poolQueryImpl: async () => ({ rows: [] }),
    requestOatiImpl: async () => ({ docentesCollection: { docente: [] } }),
  });

  try {
    const app = buildApp(loaded.router, sessionState);
    const response = await request(app).get('/microsoft/callback?code=fake&state=fake');

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/inicio');
    assert.deepEqual(fetchedEmails, ['estudiante@udistrital.edu.co']);
    assert.equal(sessionState.user?.correo, 'estudiante@udistrital.edu.co');
    assert.equal(sessionState.user?.tipo, 'estudiante');
  } finally {
    loaded.restore();
  }
});

test('microsoft callback looks up missing OATI roles concurrently', async () => {
  const sessionState = createSessionState();
  let activeLookups = 0;
  let maxConcurrentLookups = 0;
  let fetchCount = 0;

  const loaded = loadMicrosoftRoute({
    passportUser: {
      displayName: 'Docente y estudiante',
      emails: [{ value: 'persona@udistrital.edu.co' }],
      id: 'ms-roles',
    },
    fetchUserByEmailImpl: async (correo) => {
      fetchCount += 1;
      return {
        id: 26,
        correo,
        documento: '20202020',
        nombre: 'Docente y estudiante',
        roles: fetchCount === 1 ? [] : ['docente', 'estudiante'],
      };
    },
    requestOatiImpl: async (servicePath) => {
      activeLookups += 1;
      maxConcurrentLookups = Math.max(maxConcurrentLookups, activeLookups);
      await Promise.resolve();
      activeLookups -= 1;

      if (servicePath.startsWith('consultar_estado_docente/')) {
        return { docentesCollection: { docente: [{ estado_docente: 'A' }] } };
      }

      return { datosEstudianteCollection: { datosBasicosEstudiante: [{ estado: 'A' }] } };
    },
  });

  try {
    const app = buildApp(loaded.router, sessionState);
    const response = await request(app).get('/microsoft/callback?code=fake&state=fake');

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/inicio');
    assert.equal(maxConcurrentLookups, 2);
    assert.deepEqual(sessionState.user?.roles, ['docente', 'estudiante']);
  } finally {
    loaded.restore();
  }
});

test('microsoft callback preserves first-time user context and redirects to document identification', async () => {
  const sessionState = createSessionState();

  const loaded = loadMicrosoftRoute({
    passportUser: {
      displayName: 'Persona Nueva',
      emails: [{ value: 'nueva@udistrital.edu.co' }],
      id: 'ms-404',
    },
    fetchUserByEmailImpl: async () => null,
  });

  try {
    const app = buildApp(loaded.router, sessionState);
    const response = await request(app).get('/microsoft/callback?code=fake&state=fake');

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/profile/identify');
    assert.deepEqual(sessionState.microsoftProfile, {
      correo: 'nueva@udistrital.edu.co',
      nombre: 'Persona Nueva',
      microsoftId: 'ms-404',
    });
    assert.equal(sessionState.user, undefined);
  } finally {
    loaded.restore();
  }
});
