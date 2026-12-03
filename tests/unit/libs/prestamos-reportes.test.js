const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modulePath = path.resolve(__dirname, '../../../src/libs/prestamos-reportes.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');

function loadReportes(queryImpl) {
  const previousDb = require.cache[dbPath];
  const previousReportes = require.cache[modulePath];
  const queries = [];

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      query: async (sql, params = []) => {
        queries.push({ sql, params });
        return queryImpl(sql, params);
      },
    },
  };
  delete require.cache[modulePath];

  const reportes = require(modulePath);
  return {
    reportes,
    queries,
    restore() {
      if (previousDb) require.cache[dbPath] = previousDb;
      else delete require.cache[dbPath];
      if (previousReportes) require.cache[modulePath] = previousReportes;
      else delete require.cache[modulePath];
    },
  };
}

test('fetchLaboratoryStatus toma el estado activo del inventario', async () => {
  const { reportes, queries, restore } = loadReportes((sql) => {
    if (sql.includes('FROM ual u')) {
      return {
        rows: [{ ual_id: 743, nombre: 'Laboratorio de pruebas', facultad: 'Facultad de pruebas' }],
      };
    }
    if (sql.includes('FROM equipo e')) {
      return { rows: [{ estado: 'disponible', cantidad: 2 }] };
    }
    return { rows: [] };
  });

  try {
    const status = await reportes.fetchLaboratoryStatus(743, { unrestricted: true });
    const equipmentQuery = queries.find(({ sql }) => sql.includes('FROM equipo e'));

    assert.deepEqual(status.equipmentStatus, [{ estado: 'disponible', cantidad: 2 }]);
    assert.ok(equipmentQuery);
    assert.match(equipmentQuery.sql, /JOIN inventario i ON i\.id = e\.inventario_id/);
    assert.match(equipmentQuery.sql, /i\.activo = TRUE/);
    assert.doesNotMatch(equipmentQuery.sql, /e\.activo/);
  } finally {
    restore();
  }
});
