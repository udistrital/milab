const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const routePath = path.resolve(__dirname, '../../../src/routes/api/submit.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const userIdentityPath = path.resolve(__dirname, '../../../src/libs/user-identity.js');
const authPath = path.resolve(__dirname, '../../../src/routes/middlewares/auth.js');

function buildApp(route, sessionUser) {
  const app = express();

  app.use((req, res, next) => {
    req.session = {
      user: sessionUser || {
        tipo: 'laboratorista',
        documento: '1024467835',
      },
    };
    res.render = (view, locals) => res.status(res.statusCode || 200).json({ view, locals });
    next();
  });

  app.use('/', route);
  return app;
}

function loadRoute({ resolveUsuarioId = async () => 77, queryImpl, categoryActive = true } = {}) {
  const originals = new Map();
  const executedQueries = [];
  const stubs = [
    [
      dbPath,
      {
        query: async (sql, params) => {
          executedQueries.push({ sql, params });
          if (sql.includes('FROM categoria_sancion')) {
            return { rows: categoryActive ? [{ id: 1 }] : [] };
          }
          if (typeof queryImpl === 'function') {
            return queryImpl(sql, params);
          }

          if (sql.includes('FROM laboratorista WHERE documento = $1 OR n_usuario = $1')) {
            return { rows: [{ documento: '1024467835' }] };
          }

          if (
            sql.includes(
              'SELECT 1 FROM laboratorista_ual WHERE laboratorista_documento_id = $1 AND ual_id = $2'
            )
          ) {
            return { rows: [{ '?column?': 1 }] };
          }

          return { rows: [] };
        },
      },
    ],
    [
      userIdentityPath,
      {
        resolveUsuarioIdForStudent: resolveUsuarioId,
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
    getExecutedQueries: () => executedQueries,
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

test('submit rejects inactive or removed catalog categories before inserting sanctions', async () => {
  const loaded = loadRoute({ categoryActive: false });
  try {
    const response = await request(buildApp(loaded.route)).post('/').type('form').send({
      cat_multa: 'Uso indebido',
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
      tipo_sancion: 'Firma de compromiso de buen uso',
    });
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Categoría.*no disponible/);
    assert.ok(!loaded.getExecutedQueries().some((call) => call.sql.includes('INSERT INTO multa')));
  } finally {
    loaded.restore();
  }
});

test('submit rejects future fine date', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/').type('form').send({
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2999-12-31',
      con_estado_multa: 'Pendiente',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /no puede ser futura/i);
    assert.equal(loaded.getExecutedQueries().length, 0);
  } finally {
    loaded.restore();
  }
});

test('submit rejects unauthorized UAL', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('FROM laboratorista WHERE documento = $1 OR n_usuario = $1')) {
        return { rows: [{ documento: '1024467835' }] };
      }

      if (
        sql.includes(
          'SELECT 1 FROM laboratorista_ual WHERE laboratorista_documento_id = $1 AND ual_id = $2'
        )
      ) {
        return { rows: [] };
      }

      return { rows: [] };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/').type('form').send({
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /UAL no autorizada/i);
  } finally {
    loaded.restore();
  }
});

test('submit rejects when sanctioned user is not found', async () => {
  const loaded = loadRoute({
    resolveUsuarioId: async () => null,
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/').type('form').send({
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /No se encontró el estudiante/i);
    assert.equal(loaded.getExecutedQueries().length, 0);
  } finally {
    loaded.restore();
  }
});

test('submit inserts once and redirects to the person information screen when lookup context exists', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route);
    const lookupToken = 'a'.repeat(64);
    const response = await request(app).post('/').type('form').send({
      cat_multa: 'Uso indebido',
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
      obs_multa: 'Observacion de prueba',
      tipo_sancion: 'Firma de compromiso de buen uso',
      lookup_token: lookupToken,
    });

    assert.equal(response.status, 303);
    assert.equal(
      response.headers.location,
      `/milab/api/get-info-multa/persona?lookup_token=${lookupToken}&success=registrada`
    );

    const executedQueries = loaded.getExecutedQueries();
    const queries = executedQueries.map((item) => item.sql);
    const multaInsert = executedQueries.find((item) => item.sql.includes('INSERT INTO multa'));
    assert.equal(multaInsert.params[5], 'ACTIVA');
    assert.equal(multaInsert.params[6], 'Observacion de prueba\n[[MILAB_SGA:v1;periodo=1]]');
    assert.equal(multaInsert.params[7], 'Firma de compromiso de buen uso');
    assert.doesNotMatch(multaInsert.sql, /periodo/i);
    assert.equal(
      queries.filter((sql) => sql.includes('INSERT INTO multa')).length,
      1,
      'debe insertar la sanción exactamente una vez'
    );
    assert.equal(
      queries.filter((sql) => sql.includes('INSERT INTO log')).length,
      1,
      'debe insertar el registro de auditoría exactamente una vez'
    );
  } finally {
    loaded.restore();
  }
});

test('submit rejects coordinador without selecting a delegate laboratorista', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-1' });
    const response = await request(app).post('/').type('form').send({
      cat_multa: 'Uso indebido',
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Selecciona un laboratorista/i);
  } finally {
    loaded.restore();
  }
});

test('submit allows coordinador to register on behalf of an assigned laboratorista', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('FROM laboratorista WHERE documento = $1')) {
        return { rows: [{ documento: 'lab-99' }] };
      }

      if (
        sql.includes(
          'SELECT 1 FROM laboratorista_ual WHERE laboratorista_documento_id = $1 AND ual_id = $2'
        )
      ) {
        return { rows: [{ '?column?': 1 }] };
      }

      if (sql.includes('SELECT facultad_id FROM coordinador WHERE documento = $1')) {
        return { rows: [{ facultad_id: 5 }] };
      }

      if (sql.includes('SELECT facultad_id FROM ual WHERE ual_id = $1')) {
        return { rows: [{ facultad_id: 5 }] };
      }

      return { rows: [] };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-1' });
    const response = await request(app).post('/').type('form').send({
      cat_multa: 'Uso indebido',
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
      actuar_como_laboratorista: 'lab-99',
      tipo_sancion: 'Firma de compromiso de buen uso',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_success');

    const queries = loaded.getExecutedQueries();
    const multaInsert = queries.find((item) => item.sql.includes('INSERT INTO multa'));
    assert.equal(multaInsert.params[1], 'lab-99');

    const logInsert = queries.find((item) => item.sql.includes('INSERT INTO log'));
    assert.equal(logInsert.params[1], 'coord-1');
    assert.match(logInsert.params[2], /en nombre de laboratorista lab-99/i);
  } finally {
    loaded.restore();
  }
});

test('submit blocks coordinador delegating outside their faculty scope', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('FROM laboratorista WHERE documento = $1')) {
        return { rows: [{ documento: 'lab-99' }] };
      }

      if (
        sql.includes(
          'SELECT 1 FROM laboratorista_ual WHERE laboratorista_documento_id = $1 AND ual_id = $2'
        )
      ) {
        return { rows: [{ '?column?': 1 }] };
      }

      if (sql.includes('SELECT facultad_id FROM coordinador WHERE documento = $1')) {
        return { rows: [{ facultad_id: 5 }] };
      }

      if (sql.includes('SELECT facultad_id FROM ual WHERE ual_id = $1')) {
        return { rows: [{ facultad_id: 99 }] };
      }

      return { rows: [] };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-1' });
    const response = await request(app).post('/').type('form').send({
      cat_multa: 'Uso indebido',
      identificador: '2024100001',
      tipo_busqueda: 'codigo',
      ual_id: '21',
      periodo: '1',
      fecha_multa: '2026-01-01',
      con_estado_multa: 'Pendiente',
      actuar_como_laboratorista: 'lab-99',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message2, /fuera de tu facultad/i);
  } finally {
    loaded.restore();
  }
});
