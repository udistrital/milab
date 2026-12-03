const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');

const { loadModuleWithStubs, resolveRepoPath } = require('./helpers/build-test-app');
const { createSessionHarness, createUser } = require('./helpers/session-fixtures');

const routePath = resolveRepoPath('src/routes/api/hojas-vida.js');
const dbPath = resolveRepoPath('src/libs/db.js');
const authPath = resolveRepoPath('src/routes/middlewares/auth.js');
const allowRoles = () => (_req, _res, next) => next();

function buildMaintenanceApp(db) {
  const sessionHarness = createSessionHarness({
    user: createUser({ id: 77, documento: 'admin-1' }),
  });
  const loaded = loadModuleWithStubs({
    entryPath: routePath,
    stubs: [
      [dbPath, db],
      [
        authPath,
        {
          requireJsonRoles: allowRoles,
          requireRoles: allowRoles,
          requirePermissions: allowRoles,
        },
      ],
    ],
    purgePaths: [routePath],
  });

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    sessionHarness.attach(req);
    res.render = (view, locals) => res.status(res.statusCode || 200).json({ view, locals });
    next();
  });
  app.use('/', loaded.loaded);
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    return res.status(error?.status || 500).json({
      error: error?.message || 'Unexpected test error',
    });
  });

  return { app, restore: loaded.restore };
}

function createMaintenanceDatabase() {
  const state = {
    maintenance: null,
    equipmentState: 'disponible',
    equipmentTransitions: [],
    history: [],
    transactions: [],
  };

  const client = {
    async query(sql, params = []) {
      const statement = sql.trim();
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(statement)) {
        state.transactions.push(statement);
        return { rows: [] };
      }
      if (statement.includes('INSERT INTO mantenimiento')) {
        state.maintenance = {
          id: 99,
          hoja_vida_id: 42,
          equipo_id: 7,
          estado: params[12] || 'PENDIENTE',
        };
        return { rows: [{ id: state.maintenance.id, estado: state.maintenance.estado }] };
      }
      if (statement.includes('SELECT m.*')) {
        return { rows: state.maintenance ? [{ ...state.maintenance }] : [] };
      }
      if (statement.includes('UPDATE mantenimiento') && statement.includes('SET estado = $3')) {
        state.maintenance.estado = params[2];
        const fechaCierre = params[3] ? '2026-12-03T16:00:00.000Z' : null;
        const usuarioCierre = params[3] ? params[4] : null;
        return {
          rows: [
            {
              id: state.maintenance.id,
              estado: state.maintenance.estado,
              fecha_cierre: fechaCierre,
              usuario_cierre: usuarioCierre,
            },
          ],
        };
      }
      if (statement.includes('INSERT INTO hoja_vida_historial')) {
        state.history.push(params);
        return { rows: [] };
      }
      if (statement.includes('SELECT COUNT(*)::int AS total')) {
        return { rows: [{ total: state.maintenance?.estado === 'EN_EJECUCION' ? 1 : 0 }] };
      }
      if (statement.includes('SELECT estado') && statement.includes('FROM equipo')) {
        return { rows: [{ estado: state.equipmentState }] };
      }
      if (statement.includes('UPDATE equipo') && statement.includes('SET estado = $2')) {
        state.equipmentState = params[1];
        state.equipmentTransitions.push(state.equipmentState);
        return { rows: [] };
      }

      return { rows: [] };
    },
    release() {},
  };

  const db = {
    async query(sql) {
      if (sql.includes('FROM equipo_catalogo ec')) {
        return {
          rows: [
            {
              equipo_id: 7,
              codigo_interno: 'EQ-7',
              nombre_equipo: 'Equipo de prueba',
              laboratorio: 'Laboratorio uno',
              facultad: 'Facultad uno',
              codigo_inventario: 'INV-7',
              ual_id: 4,
            },
          ],
        };
      }
      if (sql.includes('FROM hoja_vida') && sql.includes('equipo_id = $1')) {
        return { rows: [{ id: 42, equipo_id: 7, estado: 'ACTIVA' }] };
      }
      if (sql.includes('FROM hoja_vida_baja')) return { rows: [] };
      return { rows: [] };
    },
    async connect() {
      return client;
    },
  };

  return { db, state };
}

test('maintenance flow schedules, starts and completes maintenance transactionally', async () => {
  const { db, state } = createMaintenanceDatabase();
  const loaded = buildMaintenanceApp(db);
  const fecha = new Date();
  fecha.setDate(fecha.getDate() + 10);
  const fechaRealizacion = [
    fecha.getFullYear(),
    String(fecha.getMonth() + 1).padStart(2, '0'),
    String(fecha.getDate()).padStart(2, '0'),
  ].join('-');

  try {
    const programado = await request(loaded.app).post('/programacion').send({
      equipo_id: 7,
      item: 'Cambio de aceite',
      tipo_mantenimiento: 'PREVENTIVO',
      fecha_realizacion: fechaRealizacion,
    });
    assert.equal(programado.status, 201, JSON.stringify(programado.body));
    assert.equal(programado.body.data.mantenimiento_id, 99);
    assert.equal(state.maintenance.estado, 'PENDIENTE');

    const iniciado = await request(loaded.app)
      .post('/7/mantenimientos/99/estado')
      .send({ estado: 'EN_EJECUCION' });
    assert.equal(iniciado.status, 200);
    assert.equal(iniciado.body.data.estado, 'EN_EJECUCION');
    assert.equal(state.equipmentState, 'mantenimiento');

    const completado = await request(loaded.app)
      .post('/7/mantenimientos/99/estado')
      .send({ estado: 'CUMPLIDO' });
    assert.equal(completado.status, 200);
    assert.equal(completado.body.data.estado, 'CUMPLIDO');
    assert.equal(completado.body.data.usuario_cierre, 77);
    assert.ok(completado.body.data.fecha_cierre);
    assert.equal(state.equipmentState, 'disponible');

    assert.deepEqual(state.equipmentTransitions, ['mantenimiento', 'disponible']);
    assert.equal(state.history.length, 3);
    assert.deepEqual(state.transactions, ['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
  } finally {
    loaded.restore();
  }
});
