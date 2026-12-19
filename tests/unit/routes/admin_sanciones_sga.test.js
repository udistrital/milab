const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const path = require('node:path');

const routePath = path.resolve(__dirname, '../../../src/routes/api/admin/sanciones-sga.js');
const debtServicePath = path.resolve(__dirname, '../../../src/libs/oati-debts.js');
const settlementPath = path.resolve(__dirname, '../../../src/libs/sga-receipt-settlement.js');

function setup({
  user = { tipo: 'admin', documento: '123' },
  configured = true,
  debts = [],
  updateError = null,
} = {}) {
  const originals = new Map();
  const queries = [];
  const updates = [];
  const service = {
    isConfigured: () => configured,
    fetchDebtsByStudentCode: async (code) => {
      queries.push(code);
      return debts;
    },
    updateStudentDebtState: async (args) => {
      updates.push(args);
      if (updateError) throw updateError;
      return args.deudaId;
    },
  };
  const stubs = [
    [
      debtServicePath,
      {
        sgaDebtService: service,
        normalizeSgaDebt(debt, queriedCode) {
          return {
            nombre_concepto: debt.CPTO_NOMBRE || 'Biblioteca',
            codigo_concepto: debt.DEU_CPTO_COD,
            categoria: debt.DEU_MATERIAL,
            valor: debt.DEU_MULTA,
            fecha: debt.DEU_FECHA,
            estado: debt.DEU_ESTADO,
            anio: debt.DEU_ANO,
            periodo: debt.DEU_PER,
            fecha_pago: debt.DEU_FECHA_PAGO,
            codigo_estudiante: debt.DEU_EST_COD || queriedCode,
          };
        },
      },
    ],
    [
      settlementPath,
      {
        SGA_DEBT_ACTIVE_STATE: '1',
        SGA_DEBT_INACTIVE_STATE: '2',
        SGA_DEBT_SETTLED_STATE: '5',
        todayInBogota: () => '2026-12-18',
      },
    ],
  ];

  for (const [modulePath, stub] of stubs) {
    originals.set(modulePath, require.cache[modulePath]);
    require.cache[modulePath] = {
      id: modulePath,
      filename: modulePath,
      loaded: true,
      exports: stub,
    };
  }
  delete require.cache[routePath];

  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    req.session = { user };
    res.render = (view, locals) => res.status(res.statusCode).json({ view, locals });
    next();
  });
  app.use('/', require(routePath));

  return {
    app,
    queries,
    updates,
    restore() {
      for (const [modulePath, original] of originals.entries()) {
        if (original) require.cache[modulePath] = original;
        else delete require.cache[modulePath];
      }
      delete require.cache[routePath];
    },
  };
}

const activeDebt = {
  DEU_ID: '8341',
  DEU_EST_COD: '2024100001',
  DEU_CPTO_COD: '1',
  DEU_MATERIAL: 'Libro',
  DEU_MULTA: '25000',
  DEU_FECHA: '2024-06-15',
  DEU_ANO: '2024',
  DEU_PER: '2',
  DEU_ESTADO: '2',
};

test('admin consultation lists every SGA record, including already settled debts', async () => {
  const fixture = setup({
    debts: [
      activeDebt,
      { ...activeDebt, DEU_ID: '8342', DEU_ESTADO: '5', DEU_FECHA_PAGO: '2026-06-01' },
      { ...activeDebt, DEU_ID: '8343', DEU_ESTADO: '4' },
    ],
  });

  try {
    const response = await request(fixture.app).get('/?codigo=2024100001');
    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/admin_sanciones_sga');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(fixture.queries, ['2024100001']);
    assert.equal(response.body.locals.debts.length, 3);
    assert.deepEqual(
      response.body.locals.debts.map((debt) => debt.canSettle),
      [true, false, false]
    );
  } finally {
    fixture.restore();
  }
});

test('only admins may query SGA sanctions', async () => {
  const fixture = setup({ user: { tipo: 'coordinador' }, debts: [activeDebt] });
  try {
    const response = await request(fixture.app).get('/?codigo=2024100001');
    assert.equal(response.body.view, 'home/message_error');
    assert.deepEqual(fixture.queries, []);
  } finally {
    fixture.restore();
  }
});

test('settling revalidates the debt in SGA and sends the update with its current details', async () => {
  const fixture = setup({ debts: [activeDebt] });
  try {
    const response = await request(fixture.app)
      .post('/saldar')
      .type('form')
      .send({ codigo: '2024100001', deudaId: '8341' });
    assert.equal(response.status, 303);
    assert.match(response.headers.location, /codigo=2024100001&success=saldada/);
    assert.deepEqual(fixture.queries, ['2024100001']);
    assert.deepEqual(fixture.updates, [
      {
        deudaId: 8341,
        codigo: '2024100001',
        fechaSancion: '2024-01-01',
        periodo: 2,
        estado: '5',
        fechaPago: '2026-12-18',
      },
    ]);
  } finally {
    fixture.restore();
  }
});

test('settling rejects stale, already settled, and unsupported debts without calling update', async () => {
  for (const { debts, debtId, expectedStatus } of [
    { debts: [activeDebt], debtId: '9999', expectedStatus: 404 },
    {
      debts: [{ ...activeDebt, DEU_ESTADO: '5' }],
      debtId: '8341',
      expectedStatus: 409,
    },
    {
      debts: [{ ...activeDebt, DEU_ESTADO: '4' }],
      debtId: '8341',
      expectedStatus: 409,
    },
  ]) {
    const fixture = setup({ debts });
    try {
      const response = await request(fixture.app)
        .post('/saldar')
        .type('form')
        .send({ codigo: '2024100001', deudaId: debtId });
      assert.equal(response.status, expectedStatus);
      assert.equal(fixture.updates.length, 0);
    } finally {
      fixture.restore();
    }
  }
});
