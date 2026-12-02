const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const routePath = path.resolve(__dirname, '../../../src/routes/api/verificar_docente.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const auditPath = path.resolve(__dirname, '../../../src/libs/paz-y-salvo-audit.js');
const oatiClientPath = path.resolve(__dirname, '../../../src/libs/oati-client.js');
const userIdentityPath = path.resolve(__dirname, '../../../src/libs/user-identity.js');
const authPath = path.resolve(__dirname, '../../../src/routes/middlewares/auth.js');

function buildApp(route) {
  const app = express();

  app.use((req, res, next) => {
    req.session = {
      user: {
        tipo: 'admin',
        documento: '1024467835',
      },
    };
    res.render = (view, locals) => res.status(res.statusCode || 200).json({ view, locals });
    next();
  });
  app.use('/', route);

  return app;
}

function loadRoute({ multaRows = [] } = {}) {
  const originals = new Map();
  const queryCalls = [];
  const stubs = [
    [
      dbPath,
      {
        query: async (sql, params) => {
          queryCalls.push({ sql, params });
          return { rows: sql.includes('FROM multa m') ? multaRows : [] };
        },
      },
    ],
    [
      oatiClientPath,
      {
        getAcademicServicePath: (value) => value,
        requestOati: async () => ({
          docentesCollection: {
            docente: [
              {
                nombre: 'Docente Prueba',
                estado_docente: 'ACTIVO',
              },
            ],
          },
        }),
      },
    ],
    [
      userIdentityPath,
      {
        ensurePerfilDocente: async () => 77,
      },
    ],
    [
      authPath,
      {
        requireRoles: () => (req, res, next) => next(),
      },
    ],
  ];

  delete require.cache[routePath];
  originals.set(auditPath, require.cache[auditPath]);
  delete require.cache[auditPath];

  for (const [modulePath, stub] of stubs) {
    originals.set(modulePath, require.cache[modulePath]);
    require.cache[modulePath] = {
      id: modulePath,
      filename: modulePath,
      loaded: true,
      exports: stub,
    };
  }

  return {
    route: require(routePath),
    getQueryCalls: () => queryCalls,
    restore() {
      for (const [modulePath, original] of originals.entries()) {
        if (original) {
          require.cache[modulePath] = original;
        } else {
          delete require.cache[modulePath];
        }
      }

      delete require.cache[routePath];
    },
  };
}

test('verificar_docente parses form submissions and reaches the success flow', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/').type('form').send({
      documento: '79520182',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get-info-docente');
    assert.equal(response.body.locals.documento, '79520182');
    assert.equal(response.body.locals.nombre, 'Docente Prueba');
    const auditCall = loaded.getQueryCalls().find(({ sql }) => sql.includes('INSERT INTO log'));
    assert.ok(auditCall);
    assert.equal(auditCall.params[1], '1024467835');
    assert.equal(auditCall.params[2], 'Consultar paz y salvo docente');
    assert.equal(auditCall.params[3], 'Sin deudas activas.');
  } finally {
    loaded.restore();
  }
});

test('verificar_docente blocks paz y salvo when active MILab sanctions exist', async () => {
  const multa = { id: 12, cat_multa: 'Préstamo vencido' };
  const loaded = loadRoute({ multaRows: [multa] });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/').type('form').send({
      documento: '79520182',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/alerta-multado');
    assert.deepEqual(response.body.locals.multaInfo, [multa]);
  } finally {
    loaded.restore();
  }
});
