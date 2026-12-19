const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const navigationPath = path.resolve(__dirname, '../../../src/routes/middlewares/navigation.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const facultyScopePath = path.resolve(__dirname, '../../../src/libs/faculty-scope.js');
const menuPath = path.resolve(__dirname, '../../../src/libs/menu.js');

function loadNavigationModule({ menuImpl, scopeImpl, queryImpl } = {}) {
  const originals = new Map();
  const queryCalls = [];

  const stubs = [
    [
      dbPath,
      {
        query: async (sql, params) => {
          queryCalls.push({ sql, params });
          if (typeof queryImpl === 'function') {
            return queryImpl(sql, params);
          }

          return { rows: [{ total: 0 }] };
        },
      },
    ],
    [
      facultyScopePath,
      {
        resolveCoordinatorScope:
          scopeImpl || (async () => ({ coordinatorDocument: null, facultyIds: [], ualIds: [] })),
        resolveCoordinatorAuthorizationScope:
          scopeImpl || (async () => ({ coordinatorDocument: null, facultyIds: [], ualIds: [] })),
        hasCoordinatorScope: (scope) =>
          (scope?.ualIds?.length || 0) > 0 || (scope?.facultyIds?.length || 0) > 0,
        buildMultaScopeFilter: (scope, paramIndex) =>
          scope.ualIds?.length
            ? { sql: `u.ual_id = ANY($${paramIndex}::int[])`, value: scope.ualIds }
            : { sql: `u.facultad_id = ANY($${paramIndex}::int[])`, value: scope.facultyIds },
      },
    ],
    [
      menuPath,
      {
        getMenuForRoles:
          menuImpl ||
          (async () => ({
            primaryLinks: [],
            secondaryGroups: [],
            accountLinks: [],
          })),
      },
    ],
  ];

  delete require.cache[navigationPath];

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
    ...require(navigationPath),
    getQueryCalls: () => queryCalls,
    restore() {
      for (const [modulePath, original] of originals.entries()) {
        if (original) {
          require.cache[modulePath] = original;
        } else {
          delete require.cache[modulePath];
        }
      }

      delete require.cache[navigationPath];
    },
  };
}

test('navigationMiddleware builds dynamic menu by role when DB menu is available', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => ({
      primaryLinks: [
        { label: 'Panel coordinador', href: '/custom/panel', icon: 'bi-grid' },
        { label: 'Autorizaciones', href: '/milab/api/aprobacion_multa', icon: 'bi-check' },
      ],
      secondaryGroups: [],
      accountLinks: [{ label: 'Perfil', href: '/custom/profile', icon: 'bi-person' }],
    }),
    scopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [10], ualIds: [] }),
  });

  try {
    const req = {
      path: '/milab/api/dashboard',
      session: {
        user: {
          tipo: 'coordinador',
          documento: '1024467835',
        },
      },
    };
    const res = { locals: {} };
    let nextCalled = false;

    await loaded.navigationMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.locals.tipo, 'coordinador');
    assert.equal(res.locals.navigationCurrentPath, '/milab/api/dashboard');
    assert.deepEqual(res.locals.roles, ['coordinador']);
    assert.equal(res.locals.appNavigation.primaryLinks[0].href, '/custom/panel');
    assert.equal(
      res.locals.appNavigation.primaryLinks.some(
        (link) => link.href === '/milab/api/aprobacion_multa'
      ),
      false
    );
    assert.equal(res.locals.pendingSanctionsCount, undefined);
  } finally {
    loaded.restore();
  }
});

test('coordinator navigation includes scoped reclamations and a pending-count notification', async () => {
  const queryCalls = [];
  const loaded = loadNavigationModule({
    menuImpl: async () => ({
      primaryLinks: [{ label: 'Monitoreo', href: '/milab/api/dashboard', icon: 'bi-activity' }],
      secondaryGroups: [],
      accountLinks: [],
    }),
    scopeImpl: async () => ({ coordinatorDocument: '900', facultyIds: [], ualIds: [44] }),
    queryImpl: async (sql, params) => {
      queryCalls.push({ sql, params });
      return { rows: [{ total: sql.includes('FROM reclamacion_sancion') ? 3 : 0 }] };
    },
  });

  try {
    const req = {
      path: '/milab/api/dashboard',
      session: { user: { tipo: 'coordinador', documento: 'coord-user' } },
    };
    const res = { locals: {} };

    await loaded.navigationMiddleware(req, res, () => {});

    assert.ok(
      res.locals.appNavigation.primaryLinks.some(
        (link) => link.href === '/milab/api/sanciones/reclamaciones'
      )
    );
    assert.equal(res.locals.claimNotifications.count, 3);
    const claimQuery = queryCalls.find((call) => call.sql.includes('FROM reclamacion_sancion'));
    assert.deepEqual(claimQuery.params, [[44]]);
    assert.match(claimQuery.sql, /u\.ual_id = ANY\(\$1::int\[\]\)/);
  } finally {
    loaded.restore();
  }
});

test('student navigation always includes Mis sanciones before Perfil', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => ({
      primaryLinks: [{ label: 'Inicio', href: '/milab/inicio', icon: 'bi-house' }],
      secondaryGroups: [],
      accountLinks: [{ label: 'Perfil', href: '/milab/api/profile', icon: 'bi-person-circle' }],
    }),
  });

  try {
    const navigation = await loaded.buildNavigation({ tipo: 'estudiante' });
    const sanctionsIndex = navigation.accountLinks.findIndex(
      (item) => item.href === '/milab/api/sanciones/mis-sanciones'
    );
    const profileIndex = navigation.accountLinks.findIndex(
      (item) => item.href === '/milab/api/profile'
    );

    assert.ok(sanctionsIndex >= 0);
    assert.ok(sanctionsIndex < profileIndex);
    assert.equal(
      navigation.accountLinks.filter((item) => item.href === '/milab/api/sanciones/mis-sanciones')
        .length,
      1
    );
  } finally {
    loaded.restore();
  }
});

test('admin navigation includes SGA sanctions management inside Configuración', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => ({
      primaryLinks: [{ label: 'Inicio', href: '/milab/inicio', icon: 'bi-house' }],
      secondaryGroups: [
        {
          title: 'Configuración',
          icon: 'bi-gear',
          items: [{ label: 'Roles', href: '/milab/api/admin/roles', icon: 'bi-people' }],
        },
      ],
      accountLinks: [],
    }),
  });

  try {
    const navigation = await loaded.buildNavigation({ tipo: 'admin' });
    const settings = navigation.secondaryGroups.find((group) => group.title === 'Configuración');
    assert.ok(settings.items.some((item) => item.href === '/milab/api/admin/sanciones-sga'));
  } finally {
    loaded.restore();
  }
});

test('buildNavigation falls back to static menu when dynamic menu lookup fails', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => {
      throw new Error('db unavailable');
    },
  });

  try {
    const navigation = await loaded.buildNavigation({ tipo: 'admin' });

    assert.equal(navigation.isAuthenticated, true);
    assert.equal(
      navigation.primaryLinks.some((link) => link.href === '/milab/api/dashboard'),
      true,
      'debe usar fallback estático de admin con enlace a monitoreo'
    );
  } finally {
    loaded.restore();
  }
});

test('buildNavigation adds dashboard access for gestores with other primary roles', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => ({
      primaryLinks: [{ label: 'Inicio', href: '/milab/inicio', icon: 'bi-house' }],
      secondaryGroups: [],
      accountLinks: [],
    }),
  });

  try {
    const navigation = await loaded.buildNavigation({
      tipo: 'estudiante',
      roles: ['estudiante', 'gestor_laboratorio'],
    });

    assert.ok(
      navigation.primaryLinks.some(
        (link) => link.label === 'Monitoreo' && link.href === '/milab/api/dashboard'
      )
    );
  } finally {
    loaded.restore();
  }
});

test('navigationMiddleware no longer queries authorization counts', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => ({ primaryLinks: [], secondaryGroups: [], accountLinks: [] }),
    scopeImpl: async () => ({ coordinatorDocument: '1024467835', facultyIds: [4, 7] }),
    queryImpl: async () => ({ rows: [{ total: 5 }] }),
  });

  try {
    const req = {
      session: {
        user: {
          tipo: 'coordinador',
          documento: '1024467835',
        },
      },
    };
    const res = { locals: {} };
    let nextCalled = false;

    await loaded.navigationMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.locals.pendingSanctionsCount, undefined);

    const queryCalls = loaded.getQueryCalls();
    assert.equal(
      queryCalls.some((call) => call.sql.includes('FROM multa m')),
      false,
      'no debe consultar los totales de la vista de autorizaciones'
    );
  } finally {
    loaded.restore();
  }
});

test('navigationMiddleware counts inventory approvals using the same role scope as the queue', async () => {
  for (const scenario of [
    { role: 'admin', global: true, document: 'admin-1' },
    { role: 'coordinador_general', global: true, document: 'general-1' },
    { role: 'coordinador', global: false, document: 'coord-1' },
  ]) {
    const loaded = loadNavigationModule({
      scopeImpl: async () => ({ coordinatorDocument: 'coord-1', facultyIds: [4] }),
      queryImpl: async (sql) =>
        sql.includes('FROM inventario_carga c') ? { rows: [{ total: 3 }] } : { rows: [] },
    });
    try {
      const res = { locals: {} };
      await loaded.navigationMiddleware(
        {
          session: {
            user: {
              tipo: scenario.role,
              roles: [scenario.role],
              documento: scenario.document,
            },
          },
        },
        res,
        (error) => assert.ifError(error)
      );

      assert.equal(res.locals.pendingInventoryApprovalsCount, 3);
      const approvalsQuery = loaded
        .getQueryCalls()
        .find(({ sql }) => sql.includes('FROM inventario_carga c'));
      assert.ok(approvalsQuery);
      assert.match(approvalsQuery.sql, /c\.estado = 'pendiente_aprobacion'/);
      assert.deepEqual(approvalsQuery.params, [scenario.global, scenario.document]);
      if (!scenario.global) {
        assert.match(
          approvalsQuery.sql,
          /COALESCE\(encargado\.coordinador_documento, c\.coordinador_documento\) = \$2/
        );
        assert.match(approvalsQuery.sql, /ca\.facultad_id = u\.facultad_id/);
      }
    } finally {
      loaded.restore();
    }
  }
});

test('claim notification badges reflect unread student answers and assigned pending requests', async () => {
  for (const role of ['estudiante', 'laboratorista']) {
    const loaded = loadNavigationModule({
      queryImpl: async (sql) =>
        sql.includes('reclamacion_sancion') ? { rows: [{ total: 2 }] } : { rows: [] },
    });
    try {
      const res = { locals: {} };
      await loaded.navigationMiddleware(
        { session: { user: { tipo: role, documento: '123' } } },
        res,
        (error) => assert.ifError(error)
      );
      assert.equal(res.locals.claimNotifications.count, 2);
      assert.match(
        res.locals.claimNotifications.href,
        role === 'estudiante' ? /mis-sanciones$/ : /reclamaciones$/
      );
      const query = loaded.getQueryCalls().find((call) => call.sql.includes('reclamacion_sancion'));
      assert.match(
        query.sql,
        role === 'estudiante' ? /fecha_lectura IS NULL/ : /fecha_respuesta IS NULL/
      );
      if (role === 'laboratorista') {
        assert.match(query.sql, /lu\.laboratorista_documento_id = l\.documento/);
        assert.match(query.sql, /lu\.ual_id = m\.ual_id/);
        assert.match(query.sql, /lu\.activo = TRUE/);
      }
    } finally {
      loaded.restore();
    }
  }
});

test('laboratorista retains the claims link when no requests are pending', async () => {
  const loaded = loadNavigationModule({
    queryImpl: async (sql) =>
      sql.includes('reclamacion_sancion') ? { rows: [{ total: 0 }] } : { rows: [] },
  });
  try {
    const res = { locals: {} };
    await loaded.navigationMiddleware(
      { session: { user: { tipo: 'laboratorista', documento: '456' } } },
      res,
      (error) => assert.ifError(error)
    );
    assert.equal(res.locals.claimNotifications.count, 0);
    assert.ok(
      res.locals.appNavigation.primaryLinks.some(
        (link) => link.href === '/milab/api/sanciones/reclamaciones'
      )
    );
  } finally {
    loaded.restore();
  }
});

test('admins can manage claims without receiving a pending-claim notification badge', async () => {
  const loaded = loadNavigationModule({
    queryImpl: async (sql) =>
      sql.includes('reclamacion_sancion') ? { rows: [{ total: 2 }] } : { rows: [] },
  });

  try {
    const res = { locals: {} };
    await loaded.navigationMiddleware(
      { session: { user: { tipo: 'admin', documento: '123' } } },
      res,
      (error) => assert.ifError(error)
    );

    assert.equal(res.locals.claimNotifications, null);
    assert.equal(
      loaded.getQueryCalls().some((call) => call.sql.includes('reclamacion_sancion')),
      false
    );
  } finally {
    loaded.restore();
  }
});

test('navigationMiddleware still renders when claim notifications cannot be queried', async () => {
  const loaded = loadNavigationModule({
    queryImpl: async (sql) => {
      if (sql.includes('reclamacion_sancion')) {
        throw Object.assign(new Error('permission denied for table reclamacion_sancion'), {
          code: '42501',
        });
      }
      return { rows: [] };
    },
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const res = { locals: {} };
    let nextError;
    await loaded.navigationMiddleware(
      { session: { user: { tipo: 'admin', documento: '123' } } },
      res,
      (error) => {
        nextError = error;
      }
    );
    assert.equal(nextError, undefined);
    assert.equal(res.locals.claimNotifications, null);
    assert.equal(res.locals.isAuthenticated, true);
  } finally {
    console.warn = originalWarn;
    loaded.restore();
  }
});

test('navigationMiddleware does not query authorization counts for laboratoristas', async () => {
  const loaded = loadNavigationModule({
    menuImpl: async () => ({
      primaryLinks: [{ label: 'Monitoreo', href: '/milab/api/dashboard', icon: 'bi-activity' }],
      secondaryGroups: [],
      accountLinks: [],
    }),
  });

  try {
    const req = {
      session: {
        user: {
          tipo: 'laboratorista',
          documento: '1234567890',
        },
      },
    };
    const res = { locals: {} };
    let nextCalled = false;

    await loaded.navigationMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.locals.pendingSanctionsCount, undefined);
    assert.equal(res.locals.pendingInventoryApprovalsCount, 0);
    assert.ok(
      !loaded
        .getQueryCalls()
        .some(
          (call) =>
            call.sql.includes('FROM multa m') && call.sql.includes("IN ('Pendiente', 'POR SALDAR')")
        ),
      'no debe consultar el conteo de autorizaciones para un laboratorista'
    );
    assert.ok(
      !loaded.getQueryCalls().some((call) => call.sql.includes('FROM inventario_carga c')),
      'no debe contar aprobaciones de inventario para un laboratorista'
    );
    assert.equal(res.locals.claimNotifications.count, 0);
  } finally {
    loaded.restore();
  }
});
