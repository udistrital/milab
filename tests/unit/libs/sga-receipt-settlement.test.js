const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const settlementPath = path.resolve(__dirname, '../../../src/libs/sga-receipt-settlement.js');
const oatiDebtsPath = path.resolve(__dirname, '../../../src/libs/oati-debts.js');
const { serializeSanctionObservation } = require('../../../src/libs/sga-receipt-metadata');

function loadSettlement(sgaDebtService) {
  const originalOatiDebts = require.cache[oatiDebtsPath];
  const originalSettlement = require.cache[settlementPath];
  require.cache[oatiDebtsPath] = {
    id: oatiDebtsPath,
    filename: oatiDebtsPath,
    loaded: true,
    exports: { sgaDebtService },
  };
  delete require.cache[settlementPath];

  return {
    settlement: require(settlementPath),
    restore() {
      if (originalOatiDebts) require.cache[oatiDebtsPath] = originalOatiDebts;
      else delete require.cache[oatiDebtsPath];
      if (originalSettlement) require.cache[settlementPath] = originalSettlement;
      else delete require.cache[settlementPath];
    },
  };
}

test('settling a linked receipt uses its marker ID and stores the terminal SGA state 5', async () => {
  const updates = [];
  const saved = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
      return args.deudaId;
    },
  });
  const db = {
    async query(sql, params) {
      saved.push({ sql, params });
      return { rowCount: 1 };
    },
  };
  const row = {
    id: 8,
    obs_multa: serializeSanctionObservation('Observación original', {
      periodo: 2,
      deudaId: '84721',
      estado: '2',
    }),
    fecha_multa: '2026-09-01',
    fecha_multa_formateada: '2026-09-01',
    codigo_sancionado: '2024100001',
    tipo_sancionado: 'estudiante',
  };

  try {
    const result = await loaded.settlement.settleReceiptForSanction(db, row);

    assert.deepEqual(result, { deudaId: '84721', updated: true });
    assert.equal(updates[0].deudaId, '84721');
    assert.equal(updates[0].estado, '5');
    assert.equal(updates[0].periodo, 3);
    assert.match(updates[0].fechaPago, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(saved[0].params[0], /;periodo=3;id=84721;estado=5\]\]$/);
    assert.equal(saved[0].params[1], 8);
    assert.match(saved[0].params[0], /^Observación original\n/);
  } finally {
    loaded.restore();
  }
});

test('legacy settlement lookup reads optional old columns through row JSON', async () => {
  const queries = [];
  const updates = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
      return args.deudaId;
    },
  });
  const db = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('UPDATE multa')) return { rowCount: 1 };
      return {
        rows: [
          {
            id: 9,
            obs_multa: serializeSanctionObservation('Legada', {
              periodo: 3,
              deudaId: '12345',
              estado: '1',
            }),
            fecha_multa: '2026-05-01',
            fecha_multa_formateada: '2026-05-01',
            codigo_sancionado: '2024100002',
            tipo_sancionado: 'estudiante',
          },
        ],
      };
    },
  };

  try {
    const result = await loaded.settlement.settleSgaDebtForMultaId(db, 9);

    assert.deepEqual(result, { deudaId: '12345', updated: true });
    assert.match(queries[0].sql, /to_jsonb\(m\)->>'sga_deuda_id'/);
    assert.doesNotMatch(queries[0].sql, /m\.(?:sga_deuda_id|sga_deuda_estado|periodo)\b/);
    assert.equal(queries[0].params[0], 9);
    assert.equal(updates[0].deudaId, '12345');
    assert.equal(updates[0].estado, '5');
  } finally {
    loaded.restore();
  }
});

test('settling an ABONADA SGA debt updates its linked ID to PAGADA state 5', async () => {
  const updates = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
      return args.deudaId;
    },
  });
  const db = {
    async query(sql) {
      if (sql.includes('UPDATE multa')) return { rowCount: 1 };
      return {
        rows: [
          {
            id: 10,
            obs_multa: serializeSanctionObservation('Abono registrado', {
              periodo: 1,
              deudaId: '84722',
              estado: '4',
            }),
            fecha_multa: '2026-05-01',
            codigo_sancionado: '2024100003',
            tipo_sancionado: 'estudiante',
          },
        ],
      };
    },
  };

  try {
    const result = await loaded.settlement.settleSgaDebtForMultaId(db, 10);

    assert.deepEqual(result, { deudaId: '84722', updated: true });
    assert.equal(updates[0].deudaId, '84722');
    assert.equal(updates[0].estado, '5');
  } finally {
    loaded.restore();
  }
});

test('deferring a linked receipt inactivates the SGA debt and stores state 2', async () => {
  const updates = [];
  const saved = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
      return args.deudaId;
    },
  });

  const db = {
    async query(sql, params) {
      if (sql.includes('UPDATE multa')) {
        saved.push({ sql, params });
        return { rowCount: 1 };
      }

      return {
        rows: [
          {
            id: 8,
            obs_multa: serializeSanctionObservation('Observación original', {
              periodo: 2,
              deudaId: '84721',
              estado: '1',
            }),
            fecha_multa: '2026-09-01',
            fecha_multa_formateada: '2026-09-01',
            codigo_sancionado: '2024100001',
            tipo_sancionado: 'estudiante',
          },
        ],
      };
    },
  };

  try {
    const result = await loaded.settlement.setSgaDebtInactiveForMultaId(db, 8);

    assert.deepEqual(result, { deudaId: '84721', updated: true, periodo: 3 });
    assert.equal(updates[0].estado, '2');
    assert.equal(updates[0].deudaId, '84721');
    assert.equal(updates[0].periodo, 3);
    assert.match(saved[0].params[0], /;periodo=3;id=84721;estado=2\]\]$/);
    assert.equal(saved[0].params[1], 8);
  } finally {
    loaded.restore();
  }
});

test('reactivating a deferred linked receipt sets the SGA debt and local marker to state 1', async () => {
  const updates = [];
  const saved = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
      return args.deudaId;
    },
  });
  const db = {
    async query(sql, params) {
      if (sql.includes('UPDATE multa')) {
        saved.push({ sql, params });
        return { rowCount: 1 };
      }

      return {
        rows: [
          {
            id: 8,
            obs_multa: serializeSanctionObservation('Observación original', {
              periodo: 2,
              deudaId: '84721',
              estado: '2',
            }),
            fecha_multa: '2026-09-01',
            fecha_multa_formateada: '2026-09-01',
            codigo_sancionado: '2024100001',
            tipo_sancionado: 'estudiante',
          },
        ],
      };
    },
  };

  try {
    const result = await loaded.settlement.setSgaDebtActiveForMultaId(db, 8);

    assert.deepEqual(result, { deudaId: '84721', updated: true, periodo: 3 });
    assert.equal(updates[0].estado, '1');
    assert.equal(updates[0].deudaId, '84721');
    assert.equal(updates[0].periodo, 3);
    assert.match(saved[0].params[0], /;periodo=3;id=84721;estado=1\]\]$/);
  } finally {
    loaded.restore();
  }
});

test('reactivating a settled SGA debt is rejected without updating SGA', async () => {
  const updates = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
    },
  });
  const db = {
    async query(sql) {
      if (sql.includes('UPDATE multa')) return { rowCount: 1 };
      return {
        rows: [
          {
            id: 8,
            obs_multa: serializeSanctionObservation('Pagada en SGA', {
              periodo: 3,
              deudaId: '84721',
              estado: '5',
            }),
            fecha_multa: '2026-09-01',
            codigo_sancionado: '2024100001',
            tipo_sancionado: 'estudiante',
          },
        ],
      };
    },
  };

  try {
    await assert.rejects(
      loaded.settlement.setSgaDebtActiveForMultaId(db, 8),
      /ya está saldada y no se puede reactivar/
    );
    assert.equal(updates.length, 0);
  } finally {
    loaded.restore();
  }
});

test('deferring an ABONADA SGA debt updates its linked ID to INACTIVO state 2', async () => {
  const updates = [];
  const loaded = loadSettlement({
    async updateStudentDebtState(args) {
      updates.push(args);
      return args.deudaId;
    },
  });
  const db = {
    async query(sql) {
      if (sql.includes('UPDATE multa')) return { rowCount: 1 };
      return {
        rows: [
          {
            id: 11,
            obs_multa: serializeSanctionObservation('Abono registrado', {
              periodo: 1,
              deudaId: '84723',
              estado: '4',
            }),
            fecha_multa: '2026-05-01',
            codigo_sancionado: '2024100004',
            tipo_sancionado: 'estudiante',
          },
        ],
      };
    },
  };

  try {
    const result = await loaded.settlement.setSgaDebtInactiveForMultaId(db, 11);

    assert.deepEqual(result, { deudaId: '84723', updated: true, periodo: 1 });
    assert.equal(updates[0].deudaId, '84723');
    assert.equal(updates[0].estado, '2');
  } finally {
    loaded.restore();
  }
});
