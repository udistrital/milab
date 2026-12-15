const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const routePath = path.resolve(__dirname, '../../../src/routes/api/get_list_multas.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const facultyScopePath = path.resolve(__dirname, '../../../src/libs/faculty-scope.js');
const authPath = path.resolve(__dirname, '../../../src/routes/middlewares/auth.js');
const oatiNamePath = path.resolve(__dirname, '../../../src/libs/oati-name.js');
const oatiDebtsPath = path.resolve(__dirname, '../../../src/libs/oati-debts.js');
const receiptSettlementPath = path.resolve(
  __dirname,
  '../../../src/libs/sga-receipt-settlement.js'
);
const configPath = path.resolve(__dirname, '../../../src/config/config.js');
const { serializeSanctionObservation } = require('../../../src/libs/sga-receipt-metadata');

function buildApp(route, user, sessionProperties = {}) {
  const app = express();

  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.session = { ...sessionProperties, user };
    res.render = (view, locals) => res.status(res.statusCode || 200).json({ view, locals });
    next();
  });
  app.use('/', route);

  return app;
}

function loadRoute({
  resolveScopeImpl,
  clientQueryImpl,
  resolveOatiNameImpl,
  sgaDebtServiceImpl,
  receiptBlockEnabled = true,
} = {}) {
  const originals = new Map();
  originals.set(receiptSettlementPath, require.cache[receiptSettlementPath]);
  delete require.cache[receiptSettlementPath];
  const rawSgaDebtService = sgaDebtServiceImpl || {
    isConfigured: () => false,
    async getActiveDebts() {
      return [];
    },
  };
  const sgaDebtService = {
    ...rawSgaDebtService,
    queryStudent:
      rawSgaDebtService.queryStudent ||
      (async (args) => {
        const debts = await rawSgaDebtService.getActiveDebts(args);
        return {
          status: debts.length ? 'found' : 'clear',
          debts,
          codes: args.codigo ? [args.codigo] : [],
          message: '',
          nonLaboratoryCount: 0,
          unclassifiedCount: 0,
        };
      }),
  };
  const client = {
    release() {},
    async query(sql, params = []) {
      if (sql.includes('SELECT id, nombre, descripcion, activo')) {
        return { rows: [{ id: 1, nombre: 'Equipos', descripcion: 'Uso indebido', activo: true }] };
      }
      if (typeof clientQueryImpl === 'function') {
        return clientQueryImpl(sql, params);
      }

      return {
        rows: [
          { id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'Pendiente' },
          { id: 2, tipo_sancionado: 'docente', con_estado_multa: 'POR SALDAR' },
        ],
      };
    },
  };

  const stubs = [
    [
      dbPath,
      {
        async connect() {
          return client;
        },
      },
    ],
    [
      facultyScopePath,
      {
        resolveCoordinatorScope:
          resolveScopeImpl || (async () => ({ coordinatorDocument: '900', facultyIds: [10] })),
        resolveCoordinatorAuthorizationScope: async (...args) => {
          const scope = await (
            resolveScopeImpl || (async () => ({ coordinatorDocument: '900', facultyIds: [10] }))
          )(...args);
          return { ...scope, ualIds: scope.ualIds || [] };
        },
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
        requireJsonRoles: () => (req, res, next) => next(),
        getUserRoles: (user) =>
          Array.isArray(user?.roles) ? user.roles : user?.tipo ? [user.tipo] : [],
      },
    ],
    [
      oatiNamePath,
      {
        resolveOatiName: resolveOatiNameImpl || (async () => 'Nombre OATI'),
      },
    ],
    [
      oatiDebtsPath,
      {
        SGA_MILAB_CONCEPT_CODE: 73,
        sgaDebtService,
      },
    ],
    [configPath, { config: { sgaReceiptBlockEnabled: receiptBlockEnabled } }],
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

test('sanction detail history includes the claim and final response within existing scope', async () => {
  const calls = [];
  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('FROM reclamacion_sancion r'))
        return {
          rows: [
            {
              id: 5,
              texto: 'Solicito revisión',
              respuesta: 'No procede',
              decision: 'NO_PROCEDE',
              fecha_creacion: '2026-10-08',
              fecha_respuesta: '2026-10-09',
              respondido_por: 'Responsable',
            },
          ],
        };
      return { rows: [{ id: 9, tipo_sancionado: 'estudiante' }] };
    },
  });
  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'coordinador', documento: '900' })
    ).get('/9/reclamaciones');
    assert.equal(response.status, 200);
    assert.equal(response.body.history[0].respuesta, 'No procede');
    assert.match(calls[0].sql, /u.facultad_id = ANY/);
    assert.deepEqual(calls[0].params, [[10], 9]);
    assert.deepEqual(calls[1].params, [9]);
  } finally {
    loaded.restore();
  }
});

test('sanction history rejects out-of-scope sanctions and distinguishes database failure from no claims', async () => {
  for (const broken of [false, true]) {
    const loaded = loadRoute({
      clientQueryImpl: async () => {
        if (broken) throw new Error('DB unavailable');
        return { rows: [] };
      },
    });
    try {
      const response = await request(
        buildApp(loaded.route, { tipo: 'admin', documento: '999' })
      ).get('/9/reclamaciones');
      assert.equal(response.status, broken ? 500 : 404);
      assert.equal(response.body.ok, false);
      assert.equal(response.body.history, undefined);
    } finally {
      loaded.restore();
    }
  }
});

test('sanction edit preserves its original historical category but rejects inactive replacements', async () => {
  for (const [categoria, active, allowed] of [
    ['Histórica inactiva', false, true],
    ['Otra inactiva', false, false],
    ['Nueva activa', true, true],
  ]) {
    const calls = [];
    const loaded = loadRoute({
      clientQueryImpl: async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('SELECT m.con_estado_multa')) {
          return {
            rows: [
              {
                con_estado_multa: 'ACTIVA',
                cat_multa: 'Histórica inactiva',
                obs_multa: null,
                ual_id: 21,
                facultad_id: 10,
              },
            ],
          };
        }
        if (sql.includes('FROM categoria_sancion')) return { rows: active ? [{ id: 1 }] : [] };
        if (sql.includes('UPDATE multa')) return { rows: [], rowCount: 1 };
        return { rows: [] };
      },
    });
    try {
      const response = await request(buildApp(loaded.route, { tipo: 'admin', documento: '123' }))
        .post('/editar')
        .type('form')
        .send({
          multa_id: '9',
          cat_multa: categoria,
          tipo_sancion: 'Amonestación verbal o escrita',
          fecha_multa: '2020-01-15',
          fecha_desde: '2026-01-01',
          estado_multa: 'Pendiente',
          facultad_id: '10',
        });
      if (allowed) {
        assert.equal(response.status, 302);
        assert.equal(
          response.headers.location,
          '/milab/api/get_list_multas?fecha_desde=2026-01-01&estado_multa=Pendiente&facultad_id=10&success=editada'
        );
        const update = calls.find((call) => call.sql.includes('UPDATE multa'));
        assert.equal(update.params[0], categoria);
        assert.equal(update.params[2], '2020-01-15');
      } else {
        assert.equal(response.body.view, 'home/message_error');
        assert.ok(!calls.some((call) => call.sql.includes('UPDATE multa')));
      }
    } finally {
      loaded.restore();
    }
  }
});

test('sanction edit validates the sanction date against today in Bogota', () => {
  const loaded = loadRoute();
  try {
    const { validateFineEditDate } = loaded.route.listingHelpers;
    const today = '2026-10-17';

    assert.deepEqual(validateFineEditDate('2026-10-17', today), {
      ok: true,
      fecha: '2026-10-17',
    });
    assert.deepEqual(validateFineEditDate('2020-01-15', today), {
      ok: true,
      fecha: '2020-01-15',
    });
    assert.equal(validateFineEditDate('2026-10-18', today).ok, false);
    assert.equal(
      validateFineEditDate('2026-10-18', today).message,
      'La fecha de la sanción no puede ser futura.'
    );
    assert.equal(validateFineEditDate('2026-02-30', today).ok, false);
    assert.equal(validateFineEditDate('17/10/2026', today).ok, false);
    assert.equal(validateFineEditDate('', today).ok, false);
    assert.equal(validateFineEditDate(undefined, today).ok, false);
  } finally {
    loaded.restore();
  }
});

test('sanction edit updates the linked SGA debt period before saving the new date', async () => {
  const updates = [];
  const queries = [];
  const obs = serializeSanctionObservation('Observación original', {
    periodo: 1,
    deudaId: '84721',
    estado: '2',
  });
  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('SELECT m.con_estado_multa')) {
        return {
          rows: [
            {
              con_estado_multa: 'ACTIVA',
              cat_multa: 'Equipos',
              obs_multa: obs,
              ual_id: 21,
              facultad_id: 10,
              fecha_multa_formateada: '2026-06-30',
              codigo_sancionado: '2024100001',
            },
          ],
        };
      }
      if (sql.includes('UPDATE multa')) return { rows: [], rowCount: 1 };
      return { rows: [] };
    },
    sgaDebtServiceImpl: {
      async updateStudentDebtPeriod(args) {
        updates.push(args);
      },
    },
  });

  try {
    const response = await request(buildApp(loaded.route, { tipo: 'admin', documento: '123' }))
      .post('/editar')
      .type('form')
      .send({
        multa_id: '9',
        cat_multa: 'Equipos',
        tipo_sancion: 'Amonestación verbal o escrita',
        fecha_multa: '2026-07-01',
      });

    assert.equal(response.status, 302);
    assert.deepEqual(updates, [
      {
        deudaId: '84721',
        codigo: '2024100001',
        fechaSancion: '2026-07-01',
        periodo: 3,
        estado: '2',
      },
    ]);
    const update = queries.find(({ sql }) => sql.includes('UPDATE multa'));
    assert.equal(update.params[2], '2026-07-01');
    assert.match(update.params[3], /;periodo=3;id=84721;estado=2\]\]$/);
    assert.match(update.sql, /fecha_multa IS NOT DISTINCT FROM \$7::date/);
  } finally {
    loaded.restore();
  }
});

test('sanction edit does not save locally when SGA rejects the linked period update', async () => {
  const queries = [];
  const obs = serializeSanctionObservation('Observación original', {
    periodo: 1,
    deudaId: '84721',
    estado: '1',
  });
  const loaded = loadRoute({
    clientQueryImpl: async (sql) => {
      queries.push(sql);
      if (sql.includes('SELECT m.con_estado_multa')) {
        return {
          rows: [
            {
              con_estado_multa: 'ACTIVA',
              cat_multa: 'Equipos',
              obs_multa: obs,
              ual_id: 21,
              facultad_id: 10,
              fecha_multa_formateada: '2026-06-30',
              codigo_sancionado: '2024100001',
            },
          ],
        };
      }
      return { rows: [] };
    },
    sgaDebtServiceImpl: {
      async updateStudentDebtPeriod() {
        throw new Error('SGA unavailable');
      },
    },
  });

  try {
    const response = await request(buildApp(loaded.route, { tipo: 'admin', documento: '123' }))
      .post('/editar')
      .type('form')
      .send({
        multa_id: '9',
        cat_multa: 'Equipos',
        tipo_sancion: 'Amonestación verbal o escrita',
        fecha_multa: '2026-07-01',
      });

    assert.equal(response.body.view, 'home/message_error');
    assert.equal(
      queries.some((sql) => sql.includes('UPDATE multa')),
      false
    );
  } finally {
    loaded.restore();
  }
});

test('sanction edit rejects a future date without updating the sanction', async () => {
  const calls = [];
  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT m.con_estado_multa')) {
        return {
          rows: [{ con_estado_multa: 'ACTIVA', cat_multa: 'Equipos', ual_id: 21, facultad_id: 10 }],
        };
      }
      if (sql.includes('FROM categoria_sancion')) return { rows: [{ id: 1 }] };
      return { rows: [] };
    },
  });
  try {
    const response = await request(buildApp(loaded.route, { tipo: 'admin', documento: '123' }))
      .post('/editar')
      .type('form')
      .send({
        multa_id: '9',
        cat_multa: 'Equipos',
        tipo_sancion: 'Amonestación verbal o escrita',
        fecha_multa: '2999-01-01',
      });
    assert.equal(response.body.view, 'home/message_error');
    assert.equal(response.body.locals.message, 'La fecha de la sanción no puede ser futura.');
    assert.ok(!calls.some((call) => call.sql.includes('UPDATE multa')));
  } finally {
    loaded.restore();
  }
});

test('date-derived SGA periods use 1 for January to June and 3 for July to December', () => {
  const loaded = loadRoute();
  try {
    const { getSgaPeriodFromSanctionDate } = loaded.route.listingHelpers;
    assert.equal(getSgaPeriodFromSanctionDate('2026-01-01'), 1);
    assert.equal(getSgaPeriodFromSanctionDate('2026-06-30'), 1);
    assert.equal(getSgaPeriodFromSanctionDate('2026-07-01'), 3);
    assert.equal(getSgaPeriodFromSanctionDate('2026-12-31'), 3);
    assert.throws(() => getSgaPeriodFromSanctionDate('2026-13-01'), /fecha válida/);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas returns grouped sanctions for non-coordinator roles', async () => {
  let sgaCalls = 0;
  const loaded = loadRoute({
    clientQueryImpl: async (sql) => {
      if (sql.includes('FROM multa m')) {
        assert.match(sql, /COALESCE\(facultad\.nombre, unidad\.nombre\) AS laboratorio_facultad/);
        assert.match(sql, /AS laboratorio_dependencia/);
      }
      return {
        rows: [
          { id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'Pendiente' },
          { id: 2, tipo_sancionado: 'docente', con_estado_multa: 'POR SALDAR' },
        ],
      };
    },
    sgaDebtServiceImpl: {
      isConfigured: () => true,
      async getActiveDebts() {
        sgaCalls += 1;
        return [];
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get_list_multas');
    assert.equal(response.body.locals.sampleData.length, 2);
    assert.equal(response.body.locals.sancionesEstudiantes.length, 1);
    assert.equal(response.body.locals.sancionesDocentes.length, 1);
    assert.equal(response.body.locals.adminReceiptDebug, true);
    assert.equal(sgaCalls, 0);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas applies coordinator faculty scope in query', async () => {
  let capturedSql = '';
  let capturedParams = [];

  const loaded = loadRoute({
    resolveScopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [10, 12] }),
    clientQueryImpl: async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return {
        rows: [{ id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'ACTIVA' }],
      };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-user' });
    const response = await request(app).get('/');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get_list_multas');
    assert.match(capturedSql, /u\.facultad_id = ANY\(\$1::int\[\]\)/);
    assert.deepEqual(capturedParams[0], [10, 12]);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas applies laboratorista UAL assignment scope in query', async () => {
  let capturedSql = '';
  let capturedParams = [];

  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      if (sql.includes('SELECT documento FROM laboratorista')) {
        return { rows: [{ documento: '12345' }] };
      }
      if (sql.includes('FROM multa m')) {
        capturedSql = sql;
        capturedParams = params;
        return {
          rows: [{ id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'ACTIVA' }],
        };
      }
      return { rows: [] };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'laboratorista', documento: 'lab-user' });
    const response = await request(app).get('/');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get_list_multas');
    assert.match(capturedSql, /FROM laboratorista_ual lu/);
    assert.equal(capturedParams[0], '12345');
  } finally {
    loaded.restore();
  }
});

test('get_list_multas lets laboratoristas defer and reactivate without faculty flags', async () => {
  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      if (sql.includes('SELECT documento FROM laboratorista')) {
        return { rows: [{ documento: '12345' }] };
      }

      if (sql.includes('config_facultad_multas')) {
        assert.deepEqual(params[0], [5]);
        return {
          rows: [
            {
              requested_id: 5,
              facultad_id: 5,
              permite_crear_multas_activas_directas: false,
              permite_saldar_multas_directas: false,
            },
          ],
        };
      }

      return {
        rows: [
          { id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'Pendiente', facultad_id: 5 },
          { id: 2, tipo_sancionado: 'estudiante', con_estado_multa: 'POR SALDAR', facultad_id: 5 },
          { id: 3, tipo_sancionado: 'estudiante', con_estado_multa: 'ACTIVA', facultad_id: 5 },
          { id: 4, tipo_sancionado: 'estudiante', con_estado_multa: 'APLAZADA', facultad_id: 5 },
          { id: 5, tipo_sancionado: 'estudiante', con_estado_multa: 'SALDADA', facultad_id: 5 },
          {
            id: 6,
            tipo_sancionado: 'estudiante',
            con_estado_multa: 'ACTIVA',
            facultad_id: 5,
            obs_multa: serializeSanctionObservation('Bloqueo SGA', {
              periodo: 2,
              deudaId: 84721,
              estado: '1',
            }),
          },
          {
            id: 7,
            tipo_sancionado: 'estudiante',
            con_estado_multa: 'ACTIVA',
            facultad_id: 5,
            obs_multa: serializeSanctionObservation('Verificación pendiente', {
              periodo: 2,
              estado: 'pending',
            }),
          },
          {
            id: 8,
            tipo_sancionado: 'estudiante',
            con_estado_multa: 'ACTIVA',
            facultad_id: 5,
            obs_multa: serializeSanctionObservation('Deuda SGA saldada', {
              periodo: 2,
              deudaId: 84722,
              estado: '5',
            }),
          },
          {
            id: 9,
            tipo_sancionado: 'estudiante',
            con_estado_multa: 'ACTIVA',
            facultad_id: 5,
            obs_multa: serializeSanctionObservation('Deuda SGA inactiva', {
              periodo: 2,
              deudaId: 84723,
              estado: '2',
            }),
          },
          {
            id: 10,
            tipo_sancionado: 'estudiante',
            con_estado_multa: 'ACTIVA',
            facultad_id: 5,
            obs_multa: serializeSanctionObservation('Deuda SGA abonada', {
              periodo: 2,
              deudaId: 84724,
              estado: '4',
            }),
          },
        ],
      };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'laboratorista', documento: 'lab-user' });
    const response = await request(app).get('/');
    const rows = response.body.locals.sancionesEstudiantes;

    assert.equal(response.status, 200);
    assert.equal(response.body.locals.adminReceiptDebug, false);
    assert.equal(rows[0].canActivate, true);
    assert.equal(rows[0].canSaldar, false);
    assert.equal(rows[1].canActivate, false);
    assert.equal(rows[1].canSaldar, true);
    assert.equal(rows[2].canAplazar, true);
    assert.equal(rows[2].canRemove, true);
    assert.equal(rows[3].canReactivar, true);
    assert.equal(rows[3].canActivate, false);
    assert.equal(rows[3].canSaldar, false);
    assert.equal(rows[3].canRemove, false);
    assert.equal(rows[4].canActivate, false);
    assert.equal(rows[4].canSaldar, false);
    assert.equal(rows[4].canRemove, false);
    assert.equal(rows[5].canAplazar, true);
    assert.equal(rows[5].canBloquearRecibo, false);
    assert.equal(rows[6].canAplazar, false);
    assert.equal(rows[7].canAplazar, false);
    assert.equal(rows[8].canAplazar, true);
    assert.equal(rows[8].canBloquearRecibo, false);
    assert.equal(rows[9].canAplazar, true);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas exposes defer and receipt-block actions to UAL coordinators', async () => {
  const loaded = loadRoute({
    resolveScopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [], ualIds: [11] }),
    clientQueryImpl: async (sql) => {
      if (sql.includes('m.id,')) {
        return {
          rows: [
            {
              id: 21,
              ual_id: 11,
              facultad_id: 10,
              tipo_sancionado: 'estudiante',
              con_estado_multa: 'ACTIVA',
              obs_multa: null,
            },
            {
              id: 22,
              ual_id: 11,
              facultad_id: 10,
              tipo_sancionado: 'estudiante',
              con_estado_multa: 'APLAZADA',
              obs_multa: null,
            },
          ],
        };
      }

      return { rows: [] };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-user' });
    const response = await request(app).get('/');
    const [row, deferredRow] = response.body.locals.sancionesEstudiantes;

    assert.equal(response.status, 200);
    assert.equal(row.canAplazar, true);
    assert.equal(row.canBloquearRecibo, true);
    assert.equal(deferredRow.canReactivar, true);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas exposes reactivation for deferred sanctions to administrators', async () => {
  const loaded = loadRoute({
    clientQueryImpl: async (sql) => {
      if (sql.includes('m.id,')) {
        return {
          rows: [
            {
              id: 22,
              tipo_sancionado: 'estudiante',
              con_estado_multa: 'APLAZADA',
              facultad_id: 5,
              obs_multa: null,
            },
          ],
        };
      }
      return { rows: [] };
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: 'admin-user' })
    ).get('/');
    const [row] = response.body.locals.sancionesEstudiantes;

    assert.equal(response.status, 200);
    assert.equal(row.canReactivar, true);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas displays the one-time SGA request diagnostic to administrators only', async () => {
  const loaded = loadRoute();
  const diagnostic = {
    action: 'Aplazar sanción',
    request: {
      method: 'PUT',
      url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores/98765',
      body: {
        _putputdeudores_id: { estado: '2', fecha_pago: null, id: 98765, periodo: 3 },
      },
    },
  };

  try {
    const adminResponse = await request(
      buildApp(
        loaded.route,
        { tipo: 'admin', documento: 'admin-user' },
        { adminSgaActionDiagnostic: diagnostic }
      )
    ).get('/');
    const nonAdminResponse = await request(
      buildApp(
        loaded.route,
        { tipo: 'coordinador', documento: 'coord-user' },
        { adminSgaActionDiagnostic: diagnostic }
      )
    ).get('/');

    assert.deepEqual(adminResponse.body.locals.adminSgaActionDiagnostic, diagnostic);
    assert.equal(nonAdminResponse.body.locals.adminSgaActionDiagnostic, null);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas denies coordinador without faculty scope', async () => {
  const loaded = loadRoute({
    resolveScopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [] }),
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-user' });
    const response = await request(app).get('/');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message2, /no tiene uals.*facultades asociadas/i);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas applies date range filters in query', async () => {
  let capturedSql = '';
  let capturedParams = [];

  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return {
        rows: [{ id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'ACTIVA' }],
      };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/?fecha_desde=2026-01-01&fecha_hasta=2026-01-31');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get_list_multas');
    assert.match(capturedSql, /m\.fecha_multa >= \$1::date/);
    assert.match(capturedSql, /m\.fecha_multa <= \$2::date/);
    assert.deepEqual(capturedParams, ['2026-01-01', '2026-01-31']);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas applies estado filter in query', async () => {
  let capturedSql = '';
  let capturedParams = [];

  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return {
        rows: [{ id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'ACTIVA' }],
      };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/?estado_multa=ACTIVA');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get_list_multas');
    assert.match(capturedSql, /m\.con_estado_multa = \$1/);
    assert.deepEqual(capturedParams, ['ACTIVA']);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas rejects invalid date range', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/?fecha_desde=2026-02-01&fecha_hasta=2026-01-01');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Rango de fechas inválido/i);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas rejects invalid estado filter', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/?estado_multa=INEXISTENTE');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Filtro de estado inválido/i);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas resolve_name returns false when documento is missing', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1' });
    const response = await request(app).get('/resolve_name');

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: false, nombre: '' });
  } finally {
    loaded.restore();
  }
});

test('get_list_multas queries SGA debts for a student only when detail is requested', async () => {
  let serviceArguments;
  const activeDebt = {
    DEU_EST_COD: '2024100001',
    DEU_ESTADO: '2',
    DEU_CPTO_COD: '4',
    DEU_MATERIAL: 'Tablet',
  };
  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      assert.match(sql, /m\.id = \$1/);
      assert.deepEqual(params, [55]);
      return {
        rows: [
          {
            id: 55,
            tipo_sancionado: 'estudiante',
            codigo_sancionado: '2024100001',
            documento_sancionado: '79520182',
          },
        ],
      };
    },
    sgaDebtServiceImpl: {
      isConfigured: () => true,
      async getActiveDebts(args) {
        serviceArguments = args;
        return [activeDebt];
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/55/sga-multas');

    assert.equal(response.status, 200);
    assert.deepEqual(serviceArguments, {
      codigo: '2024100001',
      documento: '79520182',
    });
    assert.deepEqual(response.body, {
      ok: true,
      configured: true,
      supported: true,
      status: 'found',
      codes: ['2024100001'],
      summary: { nonLaboratoryCount: 0, unclassifiedCount: 0 },
      message: '',
      multas: [activeDebt],
    });
  } finally {
    loaded.restore();
  }
});

test('get_list_multas SGA detail applies coordinator faculty scope', async () => {
  let capturedSql = '';
  let capturedParams = [];
  const loaded = loadRoute({
    resolveScopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [10, 12] }),
    clientQueryImpl: async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return {
        rows: [
          {
            id: 55,
            tipo_sancionado: 'estudiante',
            codigo_sancionado: '2024100001',
            documento_sancionado: '79520182',
          },
        ],
      };
    },
    sgaDebtServiceImpl: {
      isConfigured: () => true,
      async getActiveDebts() {
        return [];
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-user' });
    const response = await request(app).get('/55/sga-multas');

    assert.equal(response.status, 200);
    assert.match(capturedSql, /u\.facultad_id = ANY\(\$1::int\[\]\)/);
    assert.match(capturedSql, /m\.id = \$2/);
    assert.deepEqual(capturedParams, [[10, 12], 55]);
    assert.equal(response.body.configured, true);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas SGA detail does not query docentes', async () => {
  let sgaCalls = 0;
  const loaded = loadRoute({
    clientQueryImpl: async () => ({
      rows: [
        {
          id: 55,
          tipo_sancionado: 'docente',
          codigo_sancionado: '',
          documento_sancionado: '79520182',
        },
      ],
    }),
    sgaDebtServiceImpl: {
      isConfigured: () => true,
      async getActiveDebts() {
        sgaCalls += 1;
        return [];
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/55/sga-multas');

    assert.equal(response.status, 200);
    assert.equal(response.body.supported, false);
    assert.equal(sgaCalls, 0);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas export excel returns xlsx attachment', async () => {
  let capturedSql = '';
  let capturedParams = [];

  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return {
        rows: [
          {
            id: 11,
            cat_multa: 'Leve',
            nombre_laboratorista: 'Lab Prueba',
            cc_laboratorista: '1010',
            documento_sancionado: '1000',
            codigo_sancionado: '2026',
            tipo_sancionado: 'estudiante',
            ual: 'UAL Central',
            fecha_multa_formateada: '2026-09-01',
            con_estado_multa: 'ACTIVA',
            obs_multa: 'Observacion',
            tipo_sancion: 'Suspension',
          },
        ],
      };
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app)
      .get('/export/excel?fecha_desde=2026-09-01&estado_multa=ACTIVA')
      .buffer(true)
      .parse((res, callback) => {
        const data = [];
        res.on('data', (chunk) => data.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(data)));
      });

    assert.equal(response.status, 200);
    assert.match(
      response.headers['content-type'],
      /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/
    );
    assert.match(response.headers['content-disposition'], /attachment; filename="multas_/);
    assert.match(capturedSql, /m\.fecha_multa >= \$1::date/);
    assert.match(capturedSql, /m\.con_estado_multa = \$2/);
    assert.deepEqual(capturedParams, ['2026-09-01', 'ACTIVA']);
    assert.equal(Buffer.isBuffer(response.body), true);
    assert.equal(response.body.length > 0, true);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas export excel rejects invalid date filter', async () => {
  const loaded = loadRoute();

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1024467835' });
    const response = await request(app).get('/export/excel?fecha_desde=01-09-2026');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/message_error');
    assert.match(response.body.locals.message, /Filtro de fecha inválido/i);
  } finally {
    loaded.restore();
  }
});

const LOCATION_ROWS = [
  {
    ual_id: 7,
    ual_nombre: 'Lab Procesos',
    unidad_id: 20,
    unidad_nombre: 'Lab Producción',
    padre_id: 2,
    facultad_raiz_id: 2,
    facultad_raiz_nombre: 'FACULTAD TECNOLÓGICA',
  },
  {
    ual_id: 8,
    ual_nombre: 'Lab Legado',
    unidad_id: 3,
    unidad_nombre: 'FACULTAD DE INGENIERÍA',
    padre_id: null,
    facultad_raiz_id: 3,
    facultad_raiz_nombre: 'FACULTAD DE INGENIERÍA',
  },
];

function locationAwareQuery(captured, extra) {
  return async (sql, params) => {
    if (sql.includes('LEFT JOIN dependencia_facultad p')) {
      captured.optionsSql = sql;
      captured.optionsParams = params;
      return { rows: LOCATION_ROWS };
    }
    if (extra) {
      const handled = await extra(sql, params);
      if (handled) return handled;
    }
    captured.sql = sql;
    captured.params = params;
    return { rows: [{ id: 1, tipo_sancionado: 'estudiante', con_estado_multa: 'ACTIVA' }] };
  };
}

function loadReceiptStateRoute({
  sanction,
  sgaDebtServiceImpl,
  firstUpdateRowCount = 1,
  secondUpdateRowCount = 1,
}) {
  const captured = { queries: [], updateCount: 0 };
  const loaded = loadRoute({
    clientQueryImpl: async (sql, params) => {
      captured.queries.push({ sql, params });
      if (sql.includes('SELECT documento FROM laboratorista')) {
        return { rows: [{ documento: '900' }] };
      }
      if (sql.includes('UPDATE multa')) {
        captured.updateCount += 1;
        const rowCount =
          captured.updateCount === 1
            ? firstUpdateRowCount
            : captured.updateCount === 2
              ? secondUpdateRowCount
              : 1;
        return {
          rowCount,
          rows: [],
        };
      }
      if (sql.includes('INSERT INTO log')) return { rowCount: 1, rows: [] };
      if (sql.includes('FROM multa m')) return { rows: [{ ...sanction }] };
      return { rows: [] };
    },
    sgaDebtServiceImpl: {
      isConfigured: () => true,
      getActiveDebts: async () => [],
      ...sgaDebtServiceImpl,
    },
  });

  return { ...loaded, captured };
}

test('get_list_multas admin can filter by facultad, dependencia and UAL', async () => {
  const captured = {};
  const loaded = loadRoute({ clientQueryImpl: locationAwareQuery(captured) });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '1' });
    const response = await request(app).get('/?facultad_id=2&dependencia_id=20&ual_id=7');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/get_list_multas');
    assert.match(captured.sql, /padre_id = \$1::int/);
    assert.match(captured.sql, /u\.facultad_id = \$2::int/);
    assert.match(captured.sql, /m\.ual_id = \$3::int/);
    assert.deepEqual(captured.params, [2, 20, 7]);
    assert.doesNotMatch(captured.optionsSql, /WHERE/);
    const { locationOptions, filterAccess, filtros } = response.body.locals;
    assert.deepEqual(filterAccess, { facultad: true, dependencia: true, ual: true });
    assert.deepEqual(
      locationOptions.facultades.map((f) => f.id),
      [2, 3]
    );
    assert.deepEqual(locationOptions.dependencias, [
      { id: 20, nombre: 'Lab Producción', facultad_id: 2 },
    ]);
    assert.equal(locationOptions.uals[1].dependencia_id, null);
    assert.equal(filtros.ual_id, 7);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas coordinador general sees all locations in read-only mode', async () => {
  const captured = {};
  const loaded = loadRoute({ clientQueryImpl: locationAwareQuery(captured) });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador_general', documento: '1' });
    const response = await request(app).get('/?facultad_id=3');

    assert.equal(response.status, 200);
    assert.equal(response.body.locals.filterAccess.facultad, true);
    assert.deepEqual(captured.params, [3]);
    assert.equal(response.body.locals.sancionesEstudiantes[0].canEdit, false);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas coordinador filters dependencias within scope but not facultad', async () => {
  const captured = {};
  const loaded = loadRoute({
    resolveScopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [2, 20] }),
    clientQueryImpl: locationAwareQuery(captured),
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'coordinador', documento: 'coord-user' });
    const ok = await request(app).get('/?dependencia_id=20');

    assert.equal(ok.body.view, 'home/get_list_multas');
    assert.match(captured.optionsSql, /u\.facultad_id = ANY\(\$1::int\[\]\)/);
    assert.deepEqual(captured.optionsParams, [[2, 20]]);
    assert.deepEqual(captured.params, [[2, 20], 20]);
    assert.deepEqual(ok.body.locals.filterAccess, {
      facultad: false,
      dependencia: true,
      ual: true,
    });

    const denied = await request(app).get('/?facultad_id=2');
    assert.equal(denied.body.view, 'home/message_error');
    assert.match(denied.body.locals.message2, /fuera de tu alcance/);
  } finally {
    loaded.restore();
  }
});

test('get_list_multas laboratorista only filters assigned UALs', async () => {
  const captured = {};
  const loaded = loadRoute({
    clientQueryImpl: locationAwareQuery(captured, async (sql) =>
      sql.includes('SELECT documento FROM laboratorista')
        ? { rows: [{ documento: '12345' }] }
        : null
    ),
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'laboratorista', documento: 'lab-user' });
    const ok = await request(app).get('/?ual_id=7');

    assert.equal(ok.body.view, 'home/get_list_multas');
    assert.match(captured.optionsSql, /lu\.ual_id = u\.ual_id/);
    assert.deepEqual(captured.optionsParams, ['12345']);
    assert.deepEqual(captured.params, ['12345', 7]);
    assert.deepEqual(ok.body.locals.filterAccess, {
      facultad: false,
      dependencia: false,
      ual: true,
    });

    const outside = await request(app).get('/?ual_id=99');
    assert.equal(outside.body.view, 'home/message_error');

    const dependencia = await request(app).get('/?dependencia_id=20');
    assert.equal(dependencia.body.view, 'home/message_error');

    const invalid = await request(app).get('/?ual_id=abc');
    assert.match(invalid.body.locals.message, /Filtro de ubicación inválido/);
  } finally {
    loaded.restore();
  }
});

test('receipt blocking endpoints reject requests while the feature flag is disabled', async () => {
  const queries = [];
  let debtRegistrations = 0;
  const loaded = loadRoute({
    receiptBlockEnabled: false,
    clientQueryImpl: async (sql) => {
      queries.push(sql);
      return { rows: [] };
    },
    sgaDebtServiceImpl: {
      isConfigured: () => true,
      async registerStudentDebt() {
        debtRegistrations += 1;
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '900' });
    const responses = await Promise.all([
      request(app).post('/41/bloquear-recibo'),
      request(app)
        .post('/bloquear-recibo-masivo')
        .send({ multa_ids: [41], periodos: { 41: 2 } }),
    ]);

    for (const response of responses) {
      assert.equal(response.status, 503);
      assert.equal(response.body.code, 'RECEIPT_BLOCK_DISABLED');
    }
    assert.deepEqual(queries, []);
    assert.equal(debtRegistrations, 0);
  } finally {
    loaded.restore();
  }
});

test('blocking reactivates the linked SGA debt in state 1 without adding database columns', async () => {
  const sanction = {
    id: 41,
    obs_multa: serializeSanctionObservation('Observación original', {
      periodo: 2,
      deudaId: '84721',
      estado: '2',
    }),
    fecha_multa: '2026-09-01',
    fecha_multa_formateada: '2026-09-01',
    codigo_sancionado: '2024100001',
    documento_sancionado: '12345',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const captured = { updates: [] };
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      async updateStudentDebtState(args) {
        captured.updates.push(args);
        return args.deudaId;
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '900' });
    const response = await request(app).post('/41/bloquear-recibo');
    const multaQuery = loaded.captured.queries.find(({ sql }) => sql.includes('FROM multa m'));
    const savedObservation = loaded.captured.queries
      .filter(({ sql }) => sql.includes('UPDATE multa'))
      .at(-1).params[0];

    assert.equal(response.status, 200);
    assert.equal(response.body.reactivated, true);
    assert.deepEqual(captured.updates, [
      {
        deudaId: '84721',
        codigo: '2024100001',
        fechaSancion: '2026-09-01',
        periodo: 3,
        estado: '1',
        fechaPago: undefined,
      },
    ]);
    assert.match(savedObservation, /;periodo=3;id=84721;estado=1\]\]$/);
    assert.match(savedObservation, /;id=84721;estado=1\]\]$/);
    assert.equal(savedObservation.startsWith('Observación original\n'), true);
    assert.match(multaQuery.sql, /to_jsonb\(m\)->>'sga_deuda_id'/);
    assert.doesNotMatch(multaQuery.sql, /m\.(?:sga_deuda_id|sga_deuda_estado|periodo)\b/);
  } finally {
    loaded.restore();
  }
});

test('blocking creates one SGA debt and stores its returned ID beside the original observation', async () => {
  const sanction = {
    id: 43,
    obs_multa: serializeSanctionObservation('Observación original', { periodo: 1 }),
    fecha_multa: '2026-07-03',
    fecha_multa_formateada: '2026-07-03',
    codigo_sancionado: '2024100003',
    documento_sancionado: '98765',
    nombre_sancionado: 'Otra estudiante',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const captured = { registration: null, observation: null };
  let registrationCalls = 0;
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      buildDebtRegistrationPayload(args) {
        captured.registration = args;
        return { payload: true };
      },
      async registerStudentDebt() {
        registrationCalls += 1;
        return '556677';
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '900' });
    const response = await request(app).post('/43/bloquear-recibo');
    const savedObservation = loaded.captured.queries
      .filter(({ sql }) => sql.includes('UPDATE multa'))
      .at(-1).params[0];

    assert.equal(response.status, 200);
    assert.equal(response.body.sga_deuda_id, '556677');
    assert.equal(
      response.body.adminTrace.find((step) => step.label === 'Crear la deuda en el servicio SGA')
        .status,
      'completed'
    );
    assert.deepEqual(captured.registration, {
      codigo: '2024100003',
      documento: '98765',
      nombre: 'Otra estudiante',
      observacion: 'Observación original',
      fecha: '2026-07-03',
      periodo: 3,
    });
    const reservation = loaded.captured.queries.filter(({ sql }) => sql.includes('UPDATE multa'))[0]
      .params[0];
    assert.match(reservation, /;estado=pending\]\]$/);
    assert.equal(registrationCalls, 1);
    assert.match(savedObservation, /;id=556677;estado=1\]\]$/);
    assert.equal(savedObservation.startsWith('Observación original\n'), true);
  } finally {
    loaded.restore();
  }
});

test('blocking derives period 1 from a legacy sanction date and ignores period overrides', async () => {
  const sanction = {
    id: 48,
    obs_multa: 'Observación original',
    fecha_multa: '2026-06-30',
    fecha_multa_formateada: '2026-06-30',
    codigo_sancionado: '2024100008',
    documento_sancionado: '98770',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  let registration;
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      buildDebtRegistrationPayload(args) {
        registration = args;
        return { payload: true };
      },
      async registerStudentDebt() {
        return '556678';
      },
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'laboratorista', documento: '900' })
    )
      .post('/48/bloquear-recibo')
      .send({ periodo: 3 });
    const savedObservation = loaded.captured.queries
      .filter(({ sql }) => sql.includes('UPDATE multa'))
      .at(-1).params[0];

    assert.equal(response.status, 200);
    assert.equal(registration.periodo, 1);
    assert.match(savedObservation, /periodo=1/);
    assert.match(savedObservation, /;id=556678;estado=1\]\]$/);
    assert.equal(savedObservation.startsWith('Observación original\n'), true);
  } finally {
    loaded.restore();
  }
});

test('bulk blocking derives period 3 from each legacy sanction date', async () => {
  const sanction = {
    id: 49,
    obs_multa: 'Observación original',
    fecha_multa: '2026-07-09',
    fecha_multa_formateada: '2026-07-09',
    codigo_sancionado: '2024100009',
    documento_sancionado: '98771',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  let registration;
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      buildDebtRegistrationPayload(args) {
        registration = args;
        return { payload: true };
      },
      async registerStudentDebt() {
        return '556679';
      },
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'laboratorista', documento: '900' })
    )
      .post('/bloquear-recibo-masivo')
      .send({ multa_ids: [49], periodos: { 49: 2 } });
    const savedObservation = loaded.captured.queries
      .filter(({ sql }) => sql.includes('UPDATE multa'))
      .at(-1).params[0];

    assert.equal(response.status, 200);
    assert.equal(response.body.applied, 1);
    assert.equal(registration.periodo, 3);
    assert.match(savedObservation, /periodo=3/);
    assert.match(savedObservation, /;id=556679;estado=1\]\]$/);
  } finally {
    loaded.restore();
  }
});

test('receipt block returns exception details only to administrators', async () => {
  const sanction = {
    id: 46,
    obs_multa: serializeSanctionObservation('Observación original', { periodo: 1 }),
    fecha_multa: '2026-07-06',
    fecha_multa_formateada: '2026-07-06',
    codigo_sancionado: '2024100006',
    documento_sancionado: '98768',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const createLoadedRoute = () =>
    loadReceiptStateRoute({
      sanction,
      sgaDebtServiceImpl: {
        buildDebtRegistrationPayload: () => ({}),
        async registerStudentDebt() {
          const error = new Error('SGA upstream connection failed');
          error.code = 'ECONNRESET';
          throw error;
        },
      },
    });

  const adminLoaded = createLoadedRoute();
  let adminResponse;
  try {
    adminResponse = await request(
      buildApp(adminLoaded.route, { tipo: 'admin', documento: '900' })
    ).post('/46/bloquear-recibo');
  } finally {
    adminLoaded.restore();
  }

  assert.equal(adminResponse.status, 502);
  assert.match(adminResponse.body.message, /No fue posible generar el bloqueo/);
  assert.equal(
    adminResponse.body.adminTrace.find((step) => step.label === 'Crear la deuda en el servicio SGA')
      .status,
    'failed'
  );
  assert.match(adminResponse.body.adminErrorDetail, /SGA upstream connection failed/);
  assert.match(adminResponse.body.adminErrorDetail, /ECONNRESET/);
  assert.match(adminResponse.body.adminErrorDetail, /POST \/46\/bloquear-recibo/);
  assert.equal(adminResponse.body.error, undefined);

  const nonAdminLoaded = createLoadedRoute();
  let nonAdminResponse;
  try {
    nonAdminResponse = await request(
      buildApp(nonAdminLoaded.route, { tipo: 'coordinador', documento: '900' })
    ).post('/46/bloquear-recibo');
  } finally {
    nonAdminLoaded.restore();
  }

  assert.equal(nonAdminResponse.status, 502);
  assert.equal(nonAdminResponse.body.adminErrorDetail, undefined);
  assert.equal(nonAdminResponse.body.adminTrace, undefined);
  assert.match(nonAdminResponse.body.message, /No fue posible generar el bloqueo/);
});

test('OATI failures expose safe transport details to admins and refresh to show pending recovery', async () => {
  const sanction = {
    id: 46,
    obs_multa: serializeSanctionObservation('Observación original', { periodo: 1 }),
    fecha_multa: '2026-07-06',
    fecha_multa_formateada: '2026-07-06',
    codigo_sancionado: '2024100006',
    documento_sancionado: '98768',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      buildDebtRegistrationPayload: () => ({}),
      async registerStudentDebt() {
        const cause = new Error('Upstream timeout');
        cause.name = 'AxiosError';
        cause.code = 'ETIMEDOUT';
        cause.response = {
          status: 504,
          data: {
            message: 'Backend database unavailable',
            access_token: 'do-not-show-this-token',
            authorization: 'Bearer do-not-show-this-secret',
            detail: 'x'.repeat(2200),
          },
        };
        const error = new Error('Los servicios OATI no están disponibles temporalmente.', {
          cause,
        });
        error.code = 'OATI_UNAVAILABLE';
        throw error;
      },
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: '900' })
    ).post('/46/bloquear-recibo');

    assert.equal(response.status, 503);
    assert.equal(response.body.refreshAfterClose, true);
    assert.match(response.body.adminErrorDetail, /ETIMEDOUT/);
    assert.match(response.body.adminErrorDetail, /504/);
    assert.match(response.body.adminErrorDetail, /OATI respuesta:/);
    assert.match(response.body.adminErrorDetail, /Backend database unavailable/);
    assert.match(response.body.adminErrorDetail, /\[REDACTED\]/);
    assert.match(response.body.adminErrorDetail, /\[Respuesta truncada\]/);
    assert.doesNotMatch(response.body.adminErrorDetail, /do-not-show-this/);
    assert.equal(
      response.body.adminTrace.find((step) => step.label === 'Crear la deuda en el servicio SGA')
        .status,
      'failed'
    );
  } finally {
    loaded.restore();
  }
});

test('admin receipt diagnostics show the complete OATI request while hiding it from other roles', async () => {
  const sanction = {
    id: 346,
    obs_multa: serializeSanctionObservation('Dato de prueba', { periodo: 2 }),
    fecha_multa: '2026-09-28',
    fecha_multa_formateada: '2026-09-28',
    codigo_sancionado: '2024100009',
    documento_sancionado: '900000009',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const requestDetails = {
    serviceName: 'academica_pruebas',
    method: 'POST',
    url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores',
    path: 'wso2eiserver/services/academica_pruebas/deudores',
    contentType: 'application/json',
    body: {
      _postdeudores: {
        DEU_EST_COD: 2024100009,
        DEU_CPTO_COD: 73,
        DEU_MATERIAL: 'Dato de prueba',
      },
    },
  };
  const registrationRequests = [];
  const createLoadedRoute = () =>
    loadReceiptStateRoute({
      sanction,
      sgaDebtServiceImpl: {
        buildDebtRegistrationPayload: () => requestDetails.body._postdeudores,
        buildDebtRegistrationRequest: () => requestDetails,
        async registerStudentDebt(_payload, request) {
          registrationRequests.push(request);
          const error = new Error('OATI unavailable');
          error.code = 'OATI_UNAVAILABLE';
          throw error;
        },
      },
    });

  const adminLoaded = createLoadedRoute();
  let adminResponse;
  try {
    adminResponse = await request(
      buildApp(adminLoaded.route, { tipo: 'admin', documento: '900' })
    ).post('/346/bloquear-recibo');
  } finally {
    adminLoaded.restore();
  }

  assert.deepEqual(adminResponse.body.adminRequest, requestDetails);
  assert.equal(registrationRequests[0], requestDetails);

  const nonAdminLoaded = createLoadedRoute();
  let nonAdminResponse;
  try {
    nonAdminResponse = await request(
      buildApp(nonAdminLoaded.route, { tipo: 'coordinador', documento: '900' })
    ).post('/346/bloquear-recibo');
  } finally {
    nonAdminLoaded.restore();
  }

  assert.equal(nonAdminResponse.body.adminRequest, undefined);
  assert.equal(nonAdminResponse.body.adminTrace, undefined);
  assert.equal(registrationRequests[1], requestDetails);
});

test('admin reconciliation links a uniquely matching debt and clears pending', async () => {
  const sanction = {
    id: 342,
    obs_multa: serializeSanctionObservation('Observación original', {
      periodo: 2,
      estado: 'pending',
    }),
    fecha_multa: '2026-09-28',
    fecha_multa_formateada: '2026-09-28',
    codigo_sancionado: '2024100006',
    documento_sancionado: '98768',
    nombre_sancionado: 'Estudiante de prueba',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  let queriedCode = null;
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      async fetchDebtsByStudentCode(code) {
        queriedCode = code;
        return [
          {
            DEU_ID: '84721',
            DEU_EST_COD: '2024100006',
            DEU_CPTO_COD: '4',
            DEU_ANO: '2026',
            DEU_PER: '2',
            DEU_FECHA: '2026-09-28T00:00:00.000+00:00',
            DEU_ESTADO: '4',
            DEU_MATERIAL: 'Observación original',
          },
        ];
      },
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: '900' })
    ).post('/342/revisar-recibo-pendiente');
    const savedObservation = loaded.captured.queries.find(({ sql }) => sql.includes('UPDATE multa'))
      .params[0];

    assert.equal(response.status, 200);
    assert.equal(queriedCode, '2024100006');
    assert.equal(response.body.sga_deuda_id, '84721');
    assert.equal(response.body.sga_deuda_estado, '4');
    assert.equal(response.body.pending, false);
    assert.equal(response.body.reservationCleared, false);
    assert.match(savedObservation, /;id=84721;estado=4\]\]$/);
  } finally {
    loaded.restore();
  }
});

test('admin reconciliation releases pending only after a complete query finds no candidate', async () => {
  const sanction = {
    id: 343,
    obs_multa: serializeSanctionObservation('Observación original', {
      periodo: 2,
      estado: 'pending',
    }),
    fecha_multa: '2026-09-28',
    fecha_multa_formateada: '2026-09-28',
    codigo_sancionado: '2024100007',
    documento_sancionado: '98769',
    nombre_sancionado: 'Otra estudiante',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      async fetchDebtsByStudentCode() {
        return [];
      },
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'admin', documento: '900' })
    ).post('/343/revisar-recibo-pendiente');
    const savedObservation = loaded.captured.queries.find(({ sql }) => sql.includes('UPDATE multa'))
      .params[0];

    assert.equal(response.status, 200);
    assert.equal(response.body.reservationCleared, true);
    assert.equal(response.body.pending, false);
    assert.match(response.body.message, /Se liberó la reserva/);
    assert.match(savedObservation, /;periodo=2\]\]$/);
    assert.doesNotMatch(savedObservation, /pending|;id=/);
  } finally {
    loaded.restore();
  }
});

test('admin reconciliation preserves pending when SGA results are ambiguous or unavailable', async () => {
  const sanction = {
    id: 344,
    obs_multa: serializeSanctionObservation('Observación original', {
      periodo: 2,
      estado: 'pending',
    }),
    fecha_multa: '2026-09-28',
    fecha_multa_formateada: '2026-09-28',
    codigo_sancionado: '2024100008',
    documento_sancionado: '98770',
    nombre_sancionado: 'Tercera estudiante',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };

  for (const fetchDebtsByStudentCode of [
    async () => [
      {
        DEU_ID: '90001',
        DEU_EST_COD: '2024100008',
        DEU_CPTO_COD: '73',
        DEU_ANO: '2026',
        DEU_PER: '2',
        DEU_FECHA: '2026-09-28',
        DEU_ESTADO: '1',
        DEU_MATERIAL: 'Otra observación',
      },
    ],
    async () => {
      const error = new Error('No hay servicios OATI');
      error.code = 'OATI_UNAVAILABLE';
      throw error;
    },
  ]) {
    const loaded = loadReceiptStateRoute({
      sanction,
      sgaDebtServiceImpl: { fetchDebtsByStudentCode },
    });

    try {
      const response = await request(
        buildApp(loaded.route, { tipo: 'admin', documento: '900' })
      ).post('/344/revisar-recibo-pendiente');

      assert.equal(response.status, response.body.code === 'OATI_UNAVAILABLE' ? 503 : 409);
      assert.equal(
        loaded.captured.queries.some(({ sql }) => sql.includes('UPDATE multa')),
        false
      );
    } finally {
      loaded.restore();
    }
  }
});

test('pending receipt reconciliation is restricted to administrators', async () => {
  const loaded = loadReceiptStateRoute({
    sanction: {
      id: 345,
      obs_multa: serializeSanctionObservation('Observación original', {
        periodo: 1,
        estado: 'pending',
      }),
    },
    sgaDebtServiceImpl: {
      async fetchDebtsByStudentCode() {
        assert.fail('Non-admin requests must not query SGA');
      },
    },
  });

  try {
    const response = await request(
      buildApp(loaded.route, { tipo: 'coordinador', documento: '900' })
    ).post('/345/revisar-recibo-pendiente');

    assert.equal(response.status, 403);
    assert.equal(loaded.captured.queries.length, 0);
  } finally {
    loaded.restore();
  }
});

test('blocking does not create an SGA debt if the local reservation loses a race', async () => {
  const sanction = {
    id: 44,
    obs_multa: serializeSanctionObservation('Observación original', { periodo: 1 }),
    fecha_multa: '2026-07-04',
    fecha_multa_formateada: '2026-07-04',
    codigo_sancionado: '2024100004',
    documento_sancionado: '98766',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  let registrationCalls = 0;
  const loaded = loadReceiptStateRoute({
    sanction,
    firstUpdateRowCount: 0,
    sgaDebtServiceImpl: {
      buildDebtRegistrationPayload: () => ({}),
      async registerStudentDebt() {
        registrationCalls += 1;
        return '556678';
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '900' });
    const response = await request(app).post('/44/bloquear-recibo');

    assert.equal(response.status, 409);
    assert.equal(response.body.ok, false);
    assert.equal(registrationCalls, 0);
    assert.equal(loaded.captured.updateCount, 1);
  } finally {
    loaded.restore();
  }
});

test('a created SGA debt is inactivated and linked if saving the active marker fails', async () => {
  const sanction = {
    id: 45,
    obs_multa: serializeSanctionObservation('Observación original', { periodo: 1 }),
    fecha_multa: '2026-07-05',
    fecha_multa_formateada: '2026-07-05',
    codigo_sancionado: '2024100005',
    documento_sancionado: '98767',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const sgaUpdates = [];
  const loaded = loadReceiptStateRoute({
    sanction,
    secondUpdateRowCount: 0,
    sgaDebtServiceImpl: {
      buildDebtRegistrationPayload: () => ({}),
      async registerStudentDebt() {
        return '556679';
      },
      async updateStudentDebtState(args) {
        sgaUpdates.push(args);
        return args.deudaId;
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '900' });
    const response = await request(app).post('/45/bloquear-recibo');
    const savedObservation = loaded.captured.queries
      .filter(({ sql }) => sql.includes('UPDATE multa'))
      .at(-1).params[0];

    assert.equal(response.status, 502);
    assert.equal(response.body.ok, false);
    assert.match(response.body.message, /Se inactivó y quedó vinculada/);
    assert.deepEqual(
      sgaUpdates.map(({ deudaId, estado }) => ({ deudaId, estado })),
      [{ deudaId: '556679', estado: '2' }]
    );
    assert.match(savedObservation, /;id=556679;estado=2\]\]$/);
    assert.equal(loaded.captured.updateCount, 3);
  } finally {
    loaded.restore();
  }
});

test('turning receipt blocking off updates the same SGA debt to state 2', async () => {
  const sanction = {
    id: 42,
    obs_multa: serializeSanctionObservation('Observación original', {
      periodo: 3,
      deudaId: '91234',
      estado: '1',
    }),
    fecha_multa: '2026-08-02',
    fecha_multa_formateada: '2026-08-02',
    codigo_sancionado: '2024100002',
    documento_sancionado: '67890',
    tipo_sancionado: 'estudiante',
    con_estado_multa: 'ACTIVA',
  };
  const captured = { updates: [] };
  const loaded = loadReceiptStateRoute({
    sanction,
    sgaDebtServiceImpl: {
      async updateStudentDebtState(args) {
        captured.updates.push(args);
        return args.deudaId;
      },
    },
  });

  try {
    const app = buildApp(loaded.route, { tipo: 'admin', documento: '900' });
    const response = await request(app).post('/42/inactivar-recibo');
    const savedObservation = loaded.captured.queries.find(({ sql }) => sql.includes('UPDATE multa'))
      .params[0];

    assert.equal(response.status, 200);
    assert.equal(response.body.sga_deuda_id, '91234');
    assert.deepEqual(
      captured.updates.map(({ deudaId, estado }) => ({ deudaId, estado })),
      [{ deudaId: '91234', estado: '2' }]
    );
    assert.match(savedObservation, /;id=91234;estado=2\]\]$/);
  } finally {
    loaded.restore();
  }
});
