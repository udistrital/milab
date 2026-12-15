const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const ejs = require('ejs');
const { stripSanctionObservationMetadata } = require('../../../src/libs/sga-receipt-metadata');

const routePath = path.resolve(__dirname, '../../../src/routes/api/sanciones.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');
const notificationPath = path.resolve(__dirname, '../../../src/libs/email-notifications.js');
const facultyScopePath = path.resolve(__dirname, '../../../src/libs/faculty-scope.js');
const claimLibPath = path.resolve(__dirname, '../../../src/libs/sanction-claims.js');
const student = { tipo: 'estudiante', documento: '123' };
const lab = { tipo: 'laboratorista', documento: '456' };
const coordinator = { tipo: 'coordinador', documento: 'coord-user' };

function setup({
  user = student,
  impersonationAdminUser = null,
  duplicate = false,
  ownSanction = true,
  sanctionsRows = [],
  auditFailure = false,
  notificationFailure = false,
  inactiveResponsible = false,
  updateAllowed = true,
  claimRows = [],
} = {}) {
  const originals = new Map();
  const calls = [];
  const notifications = [];
  let releases = 0;
  const session = { user, ...(impersonationAdminUser ? { impersonationAdminUser } : {}) };
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('SELECT id FROM usuario')) return { rows: [{ id: 7 }] };
    if (sql.includes('SELECT documento FROM laboratorista'))
      return { rows: [{ documento: '456' }] };
    if (sql.includes('SELECT m.id, m.cat_multa') && sql.includes('usuario_sancionado_id = $1')) {
      return { rows: sanctionsRows };
    }
    if (sql.includes('SELECT r.*')) return { rows: claimRows };
    if (sql.includes('FROM multa WHERE'))
      return {
        rows: ownSanction
          ? [{ id: 9, laboratorista_documento_id: '456', con_estado_multa: 'ACTIVA' }]
          : [],
      };
    if (sql.includes('INSERT INTO reclamacion_sancion'))
      return { rows: duplicate ? [] : [{ id: 11 }] };
    if (sql.includes('UPDATE reclamacion_sancion'))
      return { rows: updateAllowed ? [{ id: 11 }] : [] };
    if (sql.includes('INSERT INTO log') && auditFailure) throw new Error('audit unavailable');
    if (sql.includes('correo_laboratorista'))
      return {
        rows: [
          {
            id: 11,
            multa_id: 9,
            correo_laboratorista: 'laboratorista@example.test',
            correo_estudiante: 'estudiante@example.test',
            responsable_activo: !inactiveResponsible,
          },
        ],
      };
    return { rows: [] };
  };
  const stubs = [
    [
      dbPath,
      {
        query,
        connect: async () => ({
          query,
          release: () => {
            releases++;
          },
        }),
      },
    ],
    [
      notificationPath,
      {
        sendEmailNotification: async (notification) => {
          notifications.push(notification);
          return notificationFailure
            ? { status: 'FAILED', error: 'SMTP unavailable' }
            : { status: 'SENT' };
        },
      },
    ],
    [
      facultyScopePath,
      {
        resolveCoordinatorAuthorizationScope: async () => ({
          coordinatorDocument: '900',
          facultyIds: [],
          ualIds: [11],
        }),
        hasCoordinatorScope: (scope) =>
          (scope?.ualIds?.length || 0) > 0 || (scope?.facultyIds?.length || 0) > 0,
        buildMultaScopeFilter: (scope, paramIndex) =>
          scope.ualIds?.length
            ? { sql: `u.ual_id = ANY($${paramIndex}::int[])`, value: scope.ualIds }
            : { sql: `u.facultad_id = ANY($${paramIndex}::int[])`, value: scope.facultyIds },
      },
    ],
  ];
  originals.set(claimLibPath, require.cache[claimLibPath]);
  delete require.cache[claimLibPath];
  for (const [modulePath, exports] of stubs) {
    originals.set(modulePath, require.cache[modulePath]);
    require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
  }
  delete require.cache[routePath];
  const app = express();
  app.use((req, res, next) => {
    req.session = session;
    res.render = (view, locals) => res.json({ view, locals });
    next();
  });
  app.use('/', require(routePath));
  return {
    app,
    session,
    calls,
    notifications,
    getReleases: () => releases,
    restore() {
      for (const [modulePath, original] of originals) {
        if (original) require.cache[modulePath] = original;
        else delete require.cache[modulePath];
      }
      delete require.cache[routePath];
    },
  };
}

test('student submits once to the creator and sees success; claim is committed before notification', async () => {
  const fixture = setup();
  try {
    const response = await request(fixture.app)
      .post('/mis-sanciones/9/reclamar')
      .type('form')
      .send({
        texto: 'Solicito una revisión',
        usuario_id: 888,
        responsable_documento: 'forged',
      });
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, '/milab/api/sanciones/mis-sanciones');
    assert.equal(fixture.calls.at(-2).sql, 'COMMIT');
    assert.equal(fixture.getReleases(), 1);
    assert.deepEqual(
      fixture.calls.find((call) => call.sql.includes('INSERT INTO reclamacion')).params,
      [9, '456', 'Solicito una revisión']
    );
    assert.equal(fixture.notifications[0].recipient, 'laboratorista@example.test');
    assert.match(fixture.notifications[0].variables.actionUrl, /\/sanciones\/reclamaciones$/);
    const page = await request(fixture.app).get('/mis-sanciones');
    assert.equal(page.body.locals.feedback.type, 'success');
    assert.equal(fixture.session.sanctionClaimFeedback, undefined);
    const sanctionsQuery = fixture.calls.find((call) => call.sql.includes('laboratorio_facultad'));
    assert.match(sanctionsQuery.sql, /COALESCE\(facultad\.nombre, unidad\.nombre\)/);
    assert.match(sanctionsQuery.sql, /laboratorio_dependencia/);
  } finally {
    fixture.restore();
  }
});

test('admin impersonating a student can view sanctions read-only', async () => {
  const fixture = setup({
    user: { ...student, __impersonating: true, __impersonatedBy: '900' },
    impersonationAdminUser: { tipo: 'admin', documento: '900' },
    sanctionsRows: [{ id: 9, cat_multa: 'Sanción activa', con_estado_multa: 'ACTIVA' }],
  });

  try {
    const response = await request(fixture.app).get('/mis-sanciones');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/mis_sanciones');
    assert.equal(response.body.locals.readOnlyImpersonation, true);
    assert.equal(response.body.locals.sanctions[0].id, 9);
    assert.deepEqual(
      fixture.calls.find((call) => call.sql.includes('SELECT id FROM usuario')).params,
      ['123']
    );
    assert.deepEqual(
      fixture.calls.find(
        (call) => call.sql.includes('FROM multa m') && call.sql.includes('usuario_sancionado_id')
      ).params,
      [7]
    );
    assert.ok(!fixture.calls.some((call) => call.sql.includes('INSERT INTO reclamacion_sancion')));
  } finally {
    fixture.restore();
  }
});

test('claim uniqueness, ownership and malformed input fail without notification or commit', async () => {
  for (const [options, payload, status] of [
    [{ duplicate: true }, { texto: 'Revisión' }, 409],
    [{ ownSanction: false }, { texto: 'Revisión' }, 404],
    [{}, { texto: 'a'.repeat(501) }, 400],
    [{}, { texto: ' ' }, 400],
  ]) {
    const fixture = setup(options);
    try {
      const response = await request(fixture.app).post('/mis-sanciones/9/reclamar').send(payload);
      assert.equal(response.status, status);
      assert.ok(fixture.calls.some((call) => call.sql === 'ROLLBACK'));
      assert.ok(!fixture.calls.some((call) => call.sql === 'COMMIT'));
      assert.equal(fixture.notifications.length, 0);
      assert.equal(fixture.getReleases(), 1);
    } finally {
      fixture.restore();
    }
  }
});

test('non-student and impersonated sessions cannot submit a claim', async () => {
  for (const user of [
    null,
    lab,
    { tipo: 'admin' },
    { tipo: 'coordinador_general' },
    { ...student, __impersonating: true },
  ]) {
    const fixture = setup({ user });
    try {
      const response = await request(fixture.app)
        .post('/mis-sanciones/9/reclamar')
        .send({ texto: 'Revisión' });
      assert.equal(response.body.view, 'home/message_error');
      assert.ok(!fixture.calls.some((call) => call.sql.includes('INSERT INTO reclamacion')));
      assert.equal(fixture.notifications.length, 0);
    } finally {
      fixture.restore();
    }
  }
});

test('admin impersonating a student still cannot submit a claim', async () => {
  const fixture = setup({
    user: { ...student, __impersonating: true },
    impersonationAdminUser: { tipo: 'admin', documento: '900' },
  });
  try {
    const response = await request(fixture.app)
      .post('/mis-sanciones/9/reclamar')
      .send({ texto: 'Revisión' });

    assert.equal(response.body.view, 'home/message_error');
    assert.ok(!fixture.calls.some((call) => call.sql.includes('INSERT INTO reclamacion_sancion')));
    assert.equal(fixture.notifications.length, 0);
  } finally {
    fixture.restore();
  }
});

test('laboratorista assigned to the UAL submits a final response and the student is notified', async () => {
  const fixture = setup({ user: lab });
  try {
    const response = await request(fixture.app).post('/reclamaciones/11/responder').send({
      respuesta: 'Procede revisar el registro',
      decision: 'PROCEDE',
    });
    assert.equal(response.status, 303);
    assert.equal(fixture.notifications[0].recipient, 'estudiante@example.test');
    assert.equal(fixture.notifications[0].variables.answered, true);
    assert.ok(fixture.calls.some((call) => call.sql === 'COMMIT'));
    assert.ok(!fixture.calls.some((call) => call.sql.includes('UPDATE multa')));
    assert.match(fixture.session.sanctionClaimFeedback.message, /no se modificó/);
  } finally {
    fixture.restore();
  }
});

test('coordinator can view and answer claims in assigned UALs', async () => {
  const fixture = setup({ user: coordinator, claimRows: [{ id: 11 }] });
  try {
    const inbox = await request(fixture.app).get('/reclamaciones');
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.locals.isCoordinator, true);
    assert.equal(inbox.body.locals.readOnly, false);
    const listQuery = fixture.calls.find((call) => call.sql.includes('SELECT r.*'));
    assert.deepEqual(listQuery.params, [[11]]);
    assert.match(listQuery.sql, /u\.ual_id = ANY\(\$1::int\[\]\)/);

    const response = await request(fixture.app).post('/reclamaciones/11/responder').send({
      respuesta: 'Se revisó la documentación',
      decision: 'PROCEDE',
    });
    assert.equal(response.status, 303);
    const update = fixture.calls.find((call) => call.sql.includes('UPDATE reclamacion_sancion'));
    assert.match(update.sql, /respondido_por_id = r\.responsable_documento_id/);
    assert.deepEqual(update.params, ['Se revisó la documentación', 'PROCEDE', 11, [11]]);
    const audit = fixture.calls.find((call) => call.sql.includes('INSERT INTO log'));
    assert.equal(audit.params[1], '900');
    assert.equal(fixture.notifications.at(-1).recipient, 'estudiante@example.test');
  } finally {
    fixture.restore();
  }
});

test('a forged cross-UAL claim ID or an already answered claim cannot be answered', async () => {
  const fixture = setup({ user: lab, updateAllowed: false });
  try {
    assert.equal(
      (
        await request(fixture.app).post('/reclamaciones/11/responder').send({
          respuesta: 'Respuesta',
          decision: 'NO_PROCEDE',
        })
      ).status,
      409
    );
    const update = fixture.calls.find((call) => call.sql.includes('UPDATE reclamacion_sancion'));
    assert.match(update.sql, /r\.id = \$4/);
    assert.match(update.sql, /lu\.laboratorista_documento_id = \$3/);
    assert.match(update.sql, /lu\.ual_id = m\.ual_id/);
    assert.match(update.sql, /lu\.activo = TRUE/);
    assert.equal(fixture.notifications.length, 0);
    assert.ok(!fixture.calls.some((call) => call.sql === 'COMMIT'));
  } finally {
    fixture.restore();
  }
});

test('SMTP failure and inactive creator keep the committed claim visible and explicitly warn', async () => {
  for (const options of [{ notificationFailure: true }, { inactiveResponsible: true }]) {
    const fixture = setup(options);
    try {
      assert.equal(
        (await request(fixture.app).post('/mis-sanciones/9/reclamar').send({ texto: 'Revisión' }))
          .status,
        303
      );
      assert.ok(fixture.calls.some((call) => call.sql === 'COMMIT'));
      assert.ok(!fixture.calls.some((call) => call.sql === 'ROLLBACK'));
      assert.equal(fixture.session.sanctionClaimFeedback.type, 'warning');
      assert.match(
        fixture.session.sanctionClaimFeedback.message,
        options.inactiveResponsible ? /inactivo/ : /correo/
      );
    } finally {
      fixture.restore();
    }
  }
});

test('failed audit rolls back and never sends the claim notice', async () => {
  const fixture = setup({ auditFailure: true });
  try {
    assert.equal(
      (await request(fixture.app).post('/mis-sanciones/9/reclamar').send({ texto: 'Revisión' }))
        .status,
      500
    );
    assert.ok(fixture.calls.some((call) => call.sql === 'ROLLBACK'));
    assert.ok(!fixture.calls.some((call) => call.sql === 'COMMIT'));
    assert.equal(fixture.notifications.length, 0);
  } finally {
    fixture.restore();
  }
});

test('inbox uses UAL scope for laboratoristas and coordinators; admin and general coordinator read all', async () => {
  for (const [user, role, params] of [
    [lab, 'laboratorista', ['456']],
    [coordinator, 'coordinador', [[11]]],
    [{ tipo: 'admin' }, 'admin', []],
    [{ tipo: 'coordinador_general' }, 'coordinador_general', []],
  ]) {
    const fixture = setup({ user });
    try {
      const response = await request(fixture.app).get('/reclamaciones');
      assert.equal(response.body.view, 'home/reclamaciones_sanciones');
      const query = fixture.calls.find((call) => call.sql.includes('SELECT r.*'));
      assert.deepEqual(query.params, params);
      assert.match(query.sql, /log\.accion = 'Responder reclamación de sanción'/);
      assert.match(query.sql, /log\.persona = 'Reclamación #' \|\| r\.id::text/);
      assert.doesNotMatch(query.sql, /respondido_por_coordinador_id/);
      if (role === 'laboratorista') {
        assert.match(query.sql, /lu\.laboratorista_documento_id = \$1/);
        assert.match(query.sql, /lu\.ual_id = m\.ual_id/);
        assert.match(query.sql, /lu\.activo = TRUE/);
        assert.doesNotMatch(query.sql, /r\.responsable_documento_id = \$1/);
      } else if (role === 'coordinador') {
        assert.match(query.sql, /u\.ual_id = ANY\(\$1::int\[\]\)/);
      } else {
        assert.match(query.sql, /WHERE TRUE/);
      }
      assert.equal(response.body.locals.readOnly, role === 'coordinador_general');
    } finally {
      fixture.restore();
    }
  }
});

test('claims view receives observations without internal SGA metadata', async () => {
  const fixture = setup({
    user: lab,
    claimRows: [
      {
        id: 11,
        obs_multa: 'Observación visible\n[[MILAB_SGA:v1;periodo=2;id=84721;estado=2]]',
      },
    ],
  });

  try {
    const response = await request(fixture.app).get('/reclamaciones');

    assert.equal(response.status, 200);
    assert.equal(response.body.locals.claims[0].obs_multa, 'Observación visible');
    assert.doesNotMatch(response.body.locals.claims[0].obs_multa, /MILAB_SGA/);
  } finally {
    fixture.restore();
  }
});

test('laboratorista can open the claims form with no claims and receives an empty result', async () => {
  const fixture = setup({ user: lab });
  try {
    const response = await request(fixture.app).get('/reclamaciones');
    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/reclamaciones_sanciones');
    assert.deepEqual(response.body.locals.claims, []);
    const query = fixture.calls.find((call) => call.sql.includes('SELECT r.*'));
    assert.deepEqual(query.params, ['456']);
    assert.match(query.sql, /EXISTS[\s\S]*FROM laboratorista_ual lu/);
    assert.match(query.sql, /lu\.ual_id = m\.ual_id/);
    assert.doesNotMatch(query.sql, /lu\.ual_id = \$\d/);
  } finally {
    fixture.restore();
  }
});

test('an active laboratorista can open claims when the session primary role is student', async () => {
  const fixture = setup({
    user: { tipo: 'estudiante', roles: ['estudiante'], documento: '456' },
    claimRows: [{ id: 11 }],
  });
  try {
    const response = await request(fixture.app).get('/reclamaciones');
    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/reclamaciones_sanciones');
    assert.equal(response.body.locals.claims[0].id, 11);
    const query = fixture.calls.find((call) => call.sql.includes('SELECT r.*'));
    assert.deepEqual(query.params, ['456']);
  } finally {
    fixture.restore();
  }
});

test('an impersonated active laboratorista can view assigned claims read-only', async () => {
  const fixture = setup({
    user: {
      tipo: 'estudiante',
      roles: ['estudiante', 'laboratorista'],
      documento: '456',
      __impersonating: true,
    },
    claimRows: [{ id: 11 }],
  });
  try {
    const response = await request(fixture.app).get('/reclamaciones');
    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/reclamaciones_sanciones');
    assert.equal(response.body.locals.readOnly, true);
    assert.equal(response.body.locals.claims[0].id, 11);
    const query = fixture.calls.find((call) => call.sql.includes('SELECT r.*'));
    assert.deepEqual(query.params, ['456']);
    assert.match(query.sql, /lu\.laboratorista_documento_id = \$1/);

    const reply = await request(fixture.app)
      .post('/reclamaciones/11/responder')
      .send({ respuesta: 'Respuesta', decision: 'PROCEDE' });
    assert.equal(reply.status, 403);
    assert.ok(!fixture.calls.some((call) => call.sql.includes('UPDATE reclamacion_sancion')));
  } finally {
    fixture.restore();
  }
});

test('only admin can reassign; admin and coordinator general cannot issue responses', async () => {
  const fixture = setup({ user: { tipo: 'admin', documento: '999' } });
  try {
    assert.equal(
      (
        await request(fixture.app)
          .post('/reclamaciones/11/reasignar')
          .send({ responsable_documento: '456' })
      ).status,
      303
    );
    assert.equal(fixture.notifications[0].recipient, 'laboratorista@example.test');
    assert.equal(
      (
        await request(fixture.app)
          .post('/reclamaciones/11/responder')
          .send({ respuesta: 'Respuesta', decision: 'PROCEDE' })
      ).status,
      403
    );
  } finally {
    fixture.restore();
  }
  for (const user of [lab, { tipo: 'coordinador_general' }]) {
    const restricted = setup({ user });
    try {
      const response = await request(restricted.app)
        .post('/reclamaciones/11/reasignar')
        .send({ responsable_documento: '456' });
      assert.equal(response.body.view, 'home/message_error');
      assert.ok(!restricted.calls.some((call) => call.sql.includes('UPDATE reclamacion')));
    } finally {
      restricted.restore();
    }
  }
});

test('marking a response read is constrained to the authenticated student and is idempotent', async () => {
  const fixture = setup();
  try {
    assert.equal((await request(fixture.app).post('/mis-sanciones/11/leida')).status, 303);
    const update = fixture.calls.find((call) => call.sql.includes('UPDATE reclamacion_sancion'));
    assert.deepEqual(update.params, [7, 11]);
    assert.match(update.sql, /m.usuario_sancionado_id = \$1/);
    assert.match(update.sql, /COALESCE\(r.fecha_lectura/);
  } finally {
    fixture.restore();
  }
});

test('student UI exposes a claim icon only for unclaimed active sanctions and escapes texts', async () => {
  const rows = [
    {
      id: 1,
      cat_multa: '<script>Equipos</script>',
      con_estado_multa: 'ACTIVA',
      fecha_multa: '2026-10-08',
      laboratorio_facultad: 'Facultad de Ingeniería',
      laboratorio_dependencia: 'Departamento de Física',
    },
    {
      id: 2,
      cat_multa: 'Ya reclamada',
      con_estado_multa: 'ACTIVA',
      reclamacion_id: 8,
      texto: 'Consulta',
    },
    {
      id: 3,
      cat_multa: 'Saldada con respuesta',
      con_estado_multa: 'SALDADA',
      reclamacion_id: 9,
      fecha_respuesta: '2026-10-08T12:00:00Z',
      respuesta: 'Respuesta',
      decision: 'PROCEDE',
    },
  ];
  const html = await ejs.renderFile(
    path.resolve(__dirname, '../../../src/views/home/mis_sanciones.ejs'),
    {
      tipo: 'estudiante',
      cspNonce: 'test',
      csrfToken: 'token',
      feedback: null,
      sanctions: rows,
      displaySanctionObservation: stripSanctionObservationMetadata,
    }
  );
  assert.equal((html.match(/data-claim-action="claim"/g) || []).length, 1);
  assert.equal((html.match(/data-claim-action="view"/g) || []).length, 3);
  assert.match(html, /maxlength="500"/);
  assert.match(html, /&lt;script&gt;Equipos&lt;\/script&gt;/);
  assert.match(html, /Marcar respuesta como leída/);
  assert.match(html, /Historial de reclamación/);
  assert.match(html, /data-claim-field="laboratorio_facultad"/);
  assert.match(html, /data-claim-field="laboratorio_dependencia"/);
  assert.match(html, /Facultad: Facultad de Ingeniería/);
  assert.match(html, /Dependencia: Departamento de Física/);
  assert.match(html, /8\/10\/2026/);

  const readOnlyHtml = await ejs.renderFile(
    path.resolve(__dirname, '../../../src/views/home/mis_sanciones.ejs'),
    {
      tipo: 'estudiante',
      cspNonce: 'test',
      csrfToken: 'token',
      feedback: null,
      sanctions: [rows[0]],
      readOnlyImpersonation: true,
      displaySanctionObservation: stripSanctionObservationMetadata,
    }
  );
  assert.match(readOnlyHtml, /Vista de solo lectura durante la suplantación administrativa/);
  assert.doesNotMatch(readOnlyHtml, /data-claim-action="claim"/);
  assert.doesNotMatch(readOnlyHtml, /data-claim-read-form/);
});
