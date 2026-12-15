const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const routePath = path.resolve(__dirname, '../../../src/routes/api/aprobacion_multa.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const mailPath = path.resolve(__dirname, '../../../src/libs/mail.js');
const emailLayoutPath = path.resolve(__dirname, '../../../src/libs/email-layout.js');
const facultyScopePath = path.resolve(__dirname, '../../../src/libs/faculty-scope.js');
const authPath = path.resolve(__dirname, '../../../src/routes/middlewares/auth.js');
const multaConfigPath = path.resolve(__dirname, '../../../src/libs/multa-config.js');
const sanctionEmailPath = path.resolve(__dirname, '../../../src/libs/sanction-email.js');
const receiptSettlementPath = path.resolve(
  __dirname,
  '../../../src/libs/sga-receipt-settlement.js'
);
const { serializeSanctionObservation } = require('../../../src/libs/sga-receipt-metadata');

function buildApp(route, userOverrides = {}) {
  const app = express();

  app.use((req, res, next) => {
    req.session = {
      user: {
        tipo: 'coordinador',
        documento: 'coord-user',
        nombre: 'Coordinador Prueba',
        ...userOverrides,
      },
    };
    res.render = (view, locals) => res.status(res.statusCode || 200).json({ view, locals });
    next();
  });
  app.use('/', route);

  return app;
}

function loadRoute({
  scopeImpl,
  queryImpl,
  resolveStudentContactImpl,
  sendSanctionEmailImpl,
  settleSgaDebtForMultaIdImpl = async () => null,
  setSgaDebtActiveForMultaIdImpl = async () => null,
  setSgaDebtInactiveForMultaIdImpl = async () => null,
} = {}) {
  const originals = new Map();

  const stubs = [
    [
      dbPath,
      {
        query: async (sql, params = []) => {
          if (typeof queryImpl === 'function') {
            return queryImpl(sql, params);
          }

          if (sql.includes('WHERE m.con_estado_multa IN')) {
            return { rows: [{ id: 1, con_estado_multa: 'Pendiente' }] };
          }

          return { rows: [], rowCount: 1 };
        },
      },
    ],
    [mailPath, { sendMail: async () => {} }],
    [
      multaConfigPath,
      {
        SANCTION_TYPES: ['Firma de compromiso de buen uso'],
        normalizeSanctionType: (value) => (value || '').toString().trim(),
        isValidSanctionType: (value) =>
          ['Firma de compromiso de buen uso'].includes((value || '').toString().trim()),
        fetchMultaConfigsForFacultyIds: async () => new Map(),
        upsertConfigForFacultyId: async () => ({}),
        logConfigChangeToAuditoria: async () => {},
      },
    ],
    [
      sanctionEmailPath,
      {
        resolveStudentContactByUsuarioId:
          resolveStudentContactImpl ||
          (async () => ({
            nombre: 'Estudiante',
            documento: '123',
            codigo: '2024',
            correo: '',
          })),
        sendSanctionActivationEmail: sendSanctionEmailImpl || (async () => ({ ok: true })),
      },
    ],
    [
      emailLayoutPath,
      {
        buildBrandedEmailAttachments: () => [],
        buildEmailFooterHtml: () => '',
        buildEmailHeaderHtml: () => '',
        escapeHtml: (value) => value,
      },
    ],
    [
      facultyScopePath,
      {
        resolveCoordinatorAuthorizationScope:
          scopeImpl || (async () => ({ coordinatorDocument: '900', facultyIds: [10], ualIds: [] })),
        hasCoordinatorScope: (scope) =>
          (scope?.ualIds?.length || 0) > 0 || (scope?.facultyIds?.length || 0) > 0,
        buildMultaScopeFilter: (scope, paramIndex) =>
          scope.ualIds?.length
            ? { sql: `u.ual_id = ANY($${paramIndex}::int[])`, value: scope.ualIds }
            : { sql: `u.facultad_id = ANY($${paramIndex}::int[])`, value: scope.facultyIds },
      },
    ],
    [
      authPath,
      {
        requireRoles: () => (req, res, next) => next(),
      },
    ],
    [
      receiptSettlementPath,
      {
        SGA_DEBT_ACTIVE_STATE: '1',
        SGA_DEBT_INACTIVE_STATE: '2',
        SGA_DEBT_SETTLED_STATE: '5',
        settleSgaDebtForMultaId: settleSgaDebtForMultaIdImpl,
        setSgaDebtActiveForMultaId: setSgaDebtActiveForMultaIdImpl,
        setSgaDebtInactiveForMultaId: setSgaDebtInactiveForMultaIdImpl,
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

test('aprobacion_multa redirects coordinators to the sanctions list', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).get('/');

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa rejects disabled faculty authorization settings', async () => {
  const loaded = loadRoute();

  try {
    const response = await request(buildApp(loaded.route))
      .post('/configuracion/10/toggle-crear-directa')
      .type('form')
      .set('Accept', 'text/html');

    assert.equal(response.status, 410);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Funcionalidad desactivada/i);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa activar rejects invalid sanction type', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/activar').type('form').send({
      multa_id: '1',
      tipo_sancion: 'sancion-invalida',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Tipo de sanción inválido/i);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa activar redirects on successful update', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('UPDATE multa AS m')) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT m.usuario_sancionado_id')) {
        return {
          rows: [
            { usuario_sancionado_id: 77, fecha_multa: '2026-01-01', ual: 'Lab', obs_multa: '' },
          ],
        };
      }

      if (sql.includes('SELECT u.nombre, u.documento, u.codigo, u.correo')) {
        return { rows: [{ nombre: 'Estudiante', documento: '123', codigo: '2024', correo: '' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/activar').type('form').send({
      multa_id: '1',
      tipo_sancion: 'Firma de compromiso de buen uso',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/aprobacion_multa');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa activation includes faculty and dependency in the notice payload', async () => {
  let emailPayload;
  const loaded = loadRoute({
    resolveStudentContactImpl: async () => ({
      nombre: 'Estudiante',
      documento: '123',
      codigo: '2024',
      correo: 'estudiante@udistrital.edu.co',
    }),
    sendSanctionEmailImpl: async (payload) => {
      emailPayload = payload;
      return { ok: true };
    },
    queryImpl: async (sql) => {
      if (sql.includes('UPDATE multa AS m')) return { rowCount: 1, rows: [] };
      if (sql.includes('SELECT m.usuario_sancionado_id')) {
        return {
          rows: [
            {
              usuario_sancionado_id: 77,
              fecha_multa: '2026-01-01',
              ual: 'Lab',
              obs_multa: '',
              laboratorio_facultad: 'Facultad de Ingeniería',
              laboratorio_dependencia: 'Departamento de Física',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(buildApp(loaded.route)).post('/activar').type('form').send({
      multa_id: '1',
      tipo_sancion: 'Firma de compromiso de buen uso',
    });
    assert.equal(response.status, 302);
    assert.equal(emailPayload.facultad, 'Facultad de Ingeniería');
    assert.equal(emailPayload.dependencia, 'Departamento de Física');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa activar from listado redirects to sanctions list', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('UPDATE multa AS m')) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT m.usuario_sancionado_id')) {
        return {
          rows: [
            { usuario_sancionado_id: 77, fecha_multa: '2026-01-01', ual: 'Lab', obs_multa: '' },
          ],
        };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/activar').type('form').send({
      multa_id: '1',
      tipo_sancion: 'Firma de compromiso de buen uso',
      source: 'listado',
      fecha_desde: '2026-01-01',
      estado_multa: 'Pendiente',
      facultad_id: '10',
      return_url: 'https://attacker.example/',
    });

    assert.equal(response.status, 302);
    assert.equal(
      response.headers.location,
      '/milab/api/get_list_multas?fecha_desde=2026-01-01&estado_multa=Pendiente&facultad_id=10&success=activada'
    );
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa saldar from listado redirects to sanctions list', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes("SET con_estado_multa = 'SALDADA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/saldar').type('form').send({
      multa_id: '33',
      source: 'listado',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=saldada');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa saldar updates an associated SGA debt before marking the fine settled', async () => {
  const calls = [];
  const loaded = loadRoute({
    settleSgaDebtForMultaIdImpl: async (_db, multaId) => {
      calls.push(['sga', multaId]);
      return { deudaId: '84721', updated: true };
    },
    queryImpl: async (sql) => {
      if (sql.includes("SET con_estado_multa = 'SALDADA'")) {
        calls.push(['local']);
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(buildApp(loaded.route))
      .post('/saldar')
      .type('form')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(response.status, 302);
    assert.deepEqual(calls, [['sga', 33], ['local']]);
  } finally {
    loaded.restore();
  }
});

test('laboratorista can mark POR SALDAR sanctions as SALDADA without faculty authorization', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('SELECT documento FROM laboratorista')) {
        return { rows: [{ documento: 'lab-1' }] };
      }
      if (sql.includes('SELECT m.id, u.ual_id')) {
        return { rows: [{ id: 33, ual_id: 12, facultad_id: 7 }] };
      }
      if (sql.includes('FROM laboratorista_ual')) {
        return { rows: [{ '?column?': 1 }] };
      }
      if (sql.includes("SET con_estado_multa = 'SALDADA'")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'laboratorista', documento: 'lab-user' });
    const response = await request(app).post('/saldar').type('form').send({
      multa_id: '33',
      source: 'listado',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=saldada');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa aplazar from listado redirects to sanctions list', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/aplazar').type('form').send({
      multa_id: '33',
      source: 'listado',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=aplazada');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa allows admins to defer sanctions outside a coordinator scope', async () => {
  const calls = [];
  const loaded = loadRoute({
    scopeImpl: async () => {
      throw new Error('admin defer must not require coordinator scope');
    },
    queryImpl: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: 'admin-user' });
    const response = await request(app).post('/aplazar').type('form').send({
      multa_id: '33',
      source: 'listado',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=aplazada');
    const updateCall = calls.find((call) => call.sql.includes("SET con_estado_multa = 'APLAZADA'"));
    assert.ok(updateCall);
    assert.match(updateCall.sql, /AND \$2::boolean/);
    assert.deepEqual(updateCall.params, [33, true, null]);
    assert.ok(
      calls.some((call) => call.sql.includes('INSERT INTO log') && call.params[1] === 'admin-user')
    );
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa inactivates an associated ABONADA SGA debt before deferring the fine', async () => {
  const originalObservation = serializeSanctionObservation('Abono SGA', {
    periodo: 2,
    deudaId: '84721',
    estado: '4',
  });
  const calls = [];
  let localUpdateParams;
  const loaded = loadRoute({
    setSgaDebtInactiveForMultaIdImpl: async (_db, multaId) => {
      calls.push(['sga', multaId]);
      return { deudaId: '84721', updated: true, periodo: 2 };
    },
    queryImpl: async (sql, params) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: originalObservation }] };
      }

      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) {
        calls.push(['local']);
        localUpdateParams = params;
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(buildApp(loaded.route))
      .post('/aplazar')
      .type('form')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(response.status, 302);
    assert.deepEqual(calls, [['sga', 33], ['local']]);
    assert.equal(
      localUpdateParams[2],
      serializeSanctionObservation('Abono SGA', {
        periodo: 2,
        deudaId: '84721',
        estado: '2',
      })
    );
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa does not defer locally when SGA inactivation fails', async () => {
  let localUpdateCount = 0;
  const loaded = loadRoute({
    setSgaDebtInactiveForMultaIdImpl: async () => {
      throw new Error('SGA no disponible');
    },
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return {
          rows: [
            {
              obs_multa: serializeSanctionObservation('Bloqueo SGA', {
                periodo: 2,
                deudaId: '84721',
                estado: '1',
              }),
            },
          ],
        };
      }

      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) localUpdateCount += 1;
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(buildApp(loaded.route, { tipo: 'admin' }))
      .post('/aplazar')
      .type('form')
      .send({ multa_id: '33' });

    assert.equal(response.status, 500);
    assert.match(response.body.locals.message, /No se pudo aplazar la sanción en SGA/);
    assert.match(response.body.locals.adminErrorDetail, /SGA no disponible/);
    assert.equal(localUpdateCount, 0);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa reports SGA unavailability with the original admin diagnostic', async () => {
  let localUpdateCount = 0;
  const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const unavailableError = Object.assign(
    new Error('No fue posible conectar con los servicios OATI.'),
    { code: 'OATI_UNAVAILABLE', cause }
  );
  const loaded = loadRoute({
    setSgaDebtInactiveForMultaIdImpl: async () => {
      throw unavailableError;
    },
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return {
          rows: [
            {
              obs_multa: serializeSanctionObservation('Bloqueo SGA', {
                periodo: 2,
                deudaId: '84721',
                estado: '1',
              }),
            },
          ],
        };
      }

      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) localUpdateCount += 1;
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(buildApp(loaded.route, { tipo: 'admin' }))
      .post('/aplazar')
      .type('form')
      .send({ multa_id: '33' });

    assert.equal(response.status, 503);
    assert.equal(response.body.locals.message, 'No se pudo aplazar la sanción en SGA.');
    assert.equal(
      response.body.locals.message2,
      'Los servicios SGA no están disponibles temporalmente. Intenta nuevamente.'
    );
    assert.match(
      response.body.locals.adminErrorDetail,
      /No fue posible conectar con los servicios OATI/
    );
    assert.match(response.body.locals.adminErrorDetail, /OATI_UNAVAILABLE/);
    assert.match(response.body.locals.adminErrorDetail, /ECONNRESET/);
    assert.match(response.body.locals.adminErrorDetail, /Estado HTTP: 503/);
    assert.equal(localUpdateCount, 0);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa identifies an upstream HTTP 500 without deferring locally', async () => {
  let localUpdateCount = 0;
  const cause = Object.assign(new Error('Request failed with status code 500'), {
    code: 'ERR_BAD_RESPONSE',
    response: { status: 500, data: { fault: { message: 'No se pudo actualizar la deuda.' } } },
  });
  const unavailableError = Object.assign(new Error('OATI respondió con HTTP 500.'), {
    code: 'OATI_UNAVAILABLE',
    cause,
  });
  const loaded = loadRoute({
    setSgaDebtInactiveForMultaIdImpl: async () => {
      throw unavailableError;
    },
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return {
          rows: [
            {
              obs_multa: serializeSanctionObservation('Bloqueo SGA', {
                periodo: 3,
                deudaId: '84721',
                estado: '1',
              }),
            },
          ],
        };
      }

      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) localUpdateCount += 1;
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(buildApp(loaded.route, { tipo: 'admin' }))
      .post('/aplazar')
      .type('form')
      .send({ multa_id: '33' });

    assert.equal(response.status, 502);
    assert.match(response.body.locals.message2, /OATI respondió con HTTP 500/);
    assert.match(response.body.locals.adminErrorDetail, /No se pudo actualizar la deuda/);
    assert.equal(localUpdateCount, 0);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa lets an assigned laboratorista defer without faculty flags', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('SELECT documento FROM laboratorista')) {
        return { rows: [{ documento: 'lab-1' }] };
      }

      if (sql.includes('SELECT m.id, u.ual_id, u.facultad_id')) {
        return { rows: [{ id: 33, ual_id: 12, facultad_id: 7 }] };
      }

      if (sql.includes('FROM laboratorista_ual')) {
        return { rows: [{ '?column?': 1 }] };
      }

      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: null }] };
      }

      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'laboratorista', documento: 'lab-user' });
    const response = await request(app).post('/aplazar').type('form').send({
      multa_id: '33',
      source: 'listado',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=aplazada');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa does not defer a sanction while its SGA debt is pending verification', async () => {
  const calls = [];
  const loaded = loadRoute({
    queryImpl: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT m.obs_multa')) {
        return {
          rows: [
            {
              obs_multa: serializeSanctionObservation('Detalle', {
                periodo: 2,
                estado: 'pending',
              }),
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/aplazar').type('form').send({ multa_id: '33' });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message2, /pendiente de verificación/);
    assert.equal(
      calls.some(({ sql }) => sql.includes("SET con_estado_multa = 'APLAZADA'")),
      false
    );
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa reactivar from listado redirects to sanctions list', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: null }] };
      }

      if (sql.includes("SET con_estado_multa = 'ACTIVA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/reactivar').type('form').send({
      multa_id: '33',
      source: 'listado',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=reactivada');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa lets admins reactivate and reports the SGA request details', async () => {
  const calls = [];
  const requestDetails = {
    method: 'PUT',
    url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores/84721',
    body: {
      _putputdeudores_id: { estado: '1', fecha_pago: null, id: 84721, periodo: 3 },
    },
  };
  const originalObservation = serializeSanctionObservation('Bloqueo SGA', {
    periodo: 2,
    deudaId: '84721',
    estado: '2',
  });
  const loaded = loadRoute({
    setSgaDebtActiveForMultaIdImpl: async (_db, multaId, onRequest) => {
      calls.push(['sga', multaId]);
      onRequest?.(requestDetails);
      return { deudaId: '84721', updated: true, periodo: 3 };
    },
    queryImpl: async (sql, params) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: originalObservation }] };
      }

      if (sql.includes("SET con_estado_multa = 'ACTIVA'")) {
        calls.push(['local', params]);
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: 'admin-user' })
    )
      .post('/reactivar')
      .set('Accept', 'application/json')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.adminSgaRequest, {
      action: 'Reactivar sanción',
      request: requestDetails,
    });
    assert.deepEqual(
      calls.map(([step]) => step),
      ['sga', 'local']
    );
    assert.deepEqual(calls[1][1], [
      33,
      true,
      serializeSanctionObservation('Bloqueo SGA', {
        periodo: 3,
        deudaId: '84721',
        estado: '1',
      }),
    ]);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa lets an assigned laboratorista reactivate without faculty flags', async () => {
  const calls = [];
  const loaded = loadRoute({
    queryImpl: async (sql, params) => {
      if (sql.includes('SELECT documento FROM laboratorista')) {
        return { rows: [{ documento: 'lab-1' }] };
      }
      if (sql.includes('SELECT m.id, u.ual_id')) {
        return { rows: [{ id: 33, ual_id: 12 }] };
      }
      if (sql.includes('FROM laboratorista_ual')) {
        return { rows: [{ '?column?': 1 }] };
      }
      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: null }] };
      }
      if (sql.includes("SET con_estado_multa = 'ACTIVA'")) {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'laboratorista', documento: 'lab-user' })
    )
      .post('/reactivar')
      .type('form')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get_list_multas?success=reactivada');
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /u\.ual_id = ANY\(\$2::int\[\]\)/);
    assert.deepEqual(calls[0].params, [33, [12], null]);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa returns OATI request details only to admins after deferring', async () => {
  const requestDetails = {
    serviceName: 'academica_pruebas',
    method: 'PUT',
    url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores/98765',
    path: 'wso2eiserver/services/academica_pruebas/deudores/98765',
    contentType: 'application/json',
    body: {
      _putputdeudores_id: {
        estado: '2',
        fecha_pago: null,
        id: 98765,
        codigo_estudiante: 2026000000,
        anio: 2026,
        periodo: 3,
      },
    },
  };
  const originalObservation = serializeSanctionObservation('Bloqueo SGA', {
    periodo: 2,
    deudaId: '98765',
    estado: '1',
  });
  const loaded = loadRoute({
    setSgaDebtInactiveForMultaIdImpl: async (_db, _multaId, onRequest) => {
      onRequest?.(requestDetails);
      return { deudaId: '98765', updated: true, periodo: 3 };
    },
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: originalObservation }] };
      }
      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }
      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: 'admin-user' })
    )
      .post('/aplazar')
      .set('Accept', 'application/json')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.adminSgaRequest, {
      action: 'Aplazar sanción',
      request: requestDetails,
    });
    assert.deepEqual(response.body.adminRequest, requestDetails);
    assert.ok(
      response.body.adminTrace.some(
        (step) =>
          step.label === 'Actualizar la deuda en SGA a estado 2 y sincronizar MILab' &&
          step.status === 'completed'
      )
    );
    assert.ok(
      response.body.adminTrace.some(
        (step) => step.label === 'Registrar la operación en la auditoría de MILab'
      )
    );

    const nonAdminResponse = await request(
      buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-user' })
    )
      .post('/aplazar')
      .set('Accept', 'application/json')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(nonAdminResponse.status, 200);
    assert.equal(Object.hasOwn(nonAdminResponse.body, 'adminSgaRequest'), false);
    assert.equal(Object.hasOwn(nonAdminResponse.body, 'adminTrace'), false);
    assert.equal(Object.hasOwn(nonAdminResponse.body, 'adminRequest'), false);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa returns aplazamiento trace and OATI request details to admins on JSON errors', async () => {
  const requestDetails = {
    serviceName: 'academica_pruebas',
    method: 'PUT',
    url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores/98765',
    path: 'wso2eiserver/services/academica_pruebas/deudores/98765',
    contentType: 'application/json',
    body: {
      _putputdeudores_id: { estado: '2', fecha_pago: null, id: 98765, periodo: 3 },
    },
  };
  const unavailableError = Object.assign(new Error('No fue posible conectar con OATI.'), {
    code: 'OATI_UNAVAILABLE',
    cause: Object.assign(new Error('Request failed with status code 500'), {
      code: 'ERR_BAD_RESPONSE',
      response: { status: 500, data: { fault: { message: 'El periodo no es válido.' } } },
    }),
  });
  const loaded = loadRoute({
    setSgaDebtInactiveForMultaIdImpl: async (_db, _multaId, onRequest) => {
      onRequest?.(requestDetails);
      throw unavailableError;
    },
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return {
          rows: [
            {
              obs_multa: serializeSanctionObservation('Bloqueo SGA', {
                periodo: 3,
                deudaId: '98765',
                estado: '1',
              }),
            },
          ],
        };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: 'admin-user' })
    )
      .post('/aplazar')
      .set('Accept', 'application/json')
      .send({ multa_id: '33', source: 'listado' });

    assert.equal(response.status, 502);
    assert.equal(response.body.ok, false);
    assert.deepEqual(response.body.adminRequest, requestDetails);
    assert.ok(
      response.body.adminTrace.some(
        (step) =>
          step.label === 'Actualizar la deuda en SGA a estado 2 y sincronizar MILab' &&
          step.status === 'failed'
      )
    );
    assert.match(response.body.adminErrorDetail, /HTTP upstream 1: 500/);
    assert.match(response.body.adminErrorDetail, /Payload enviado:[\s\S]*"estado": "2"/);
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa aplazar from docente source redirects to teacher management page', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes("SET con_estado_multa = 'APLAZADA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/aplazar').type('form').send({
      multa_id: '33',
      source: 'docente',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get-info-multa-docente/get');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa reactivar from estudiante source redirects to student management page', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('SELECT m.obs_multa')) {
        return { rows: [{ obs_multa: null }] };
      }

      if (sql.includes("SET con_estado_multa = 'ACTIVA'")) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT u.documento FROM multa')) {
        return { rows: [{ documento: '20241001' }] };
      }

      return { rows: [], rowCount: 1 };
    },
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/reactivar').type('form').send({
      multa_id: '33',
      source: 'estudiante',
    });

    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/milab/api/get-info-multa/get');
  } finally {
    loaded.restore();
  }
});

test('aprobacion_multa activar fails when sanction email cannot be sent', async () => {
  const loaded = loadRoute({
    queryImpl: async (sql) => {
      if (sql.includes('UPDATE multa AS m')) {
        return { rowCount: 1, rows: [] };
      }

      if (sql.includes('SELECT m.usuario_sancionado_id')) {
        return {
          rows: [
            { usuario_sancionado_id: 77, fecha_multa: '2026-01-01', ual: 'Lab', obs_multa: '' },
          ],
        };
      }

      return { rows: [], rowCount: 1 };
    },
    resolveStudentContactImpl: async () => ({
      nombre: 'Estudiante',
      documento: '123',
      codigo: '2024',
      correo: 'estudiante@udistrital.edu.co',
    }),
    sendSanctionEmailImpl: async () => ({ ok: false, reason: 'send-mail-error' }),
  });

  try {
    const app = buildApp(loaded.route);
    const response = await request(app).post('/activar').type('form').send({
      multa_id: '1',
      tipo_sancion: 'Firma de compromiso de buen uso',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Error al activar la sanción/i);
  } finally {
    loaded.restore();
  }
});
