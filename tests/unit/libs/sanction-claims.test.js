const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createSanctionClaim,
  respondToSanctionClaim,
  reassignSanctionClaim,
  fetchSanctionClaimHistory,
  resolveClaimStudentForRead,
} = require('../../../src/libs/sanction-claims');

const student = { tipo: 'estudiante', documento: '123' };
const lab = { tipo: 'laboratorista', documento: '456' };
const coordinator = { tipo: 'coordinador', documento: 'coord-user' };

function client({
  ownSanction = true,
  state = 'ACTIVA',
  duplicate = false,
  activeLab = true,
  updateAllowed = true,
  auditFailure = false,
  assignedUals = [11],
  claimUal = 11,
} = {}) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT id FROM usuario')) return { rows: [{ id: 7 }] };
      if (sql.includes('SELECT documento, nombre_u, correo, usuario_id FROM coordinador')) {
        return {
          rows: [
            {
              documento: '900',
              nombre_u: 'coord-user',
              correo: 'coordinator@example.test',
              usuario_id: 99,
            },
          ],
        };
      }
      if (sql.includes('SELECT facultad_id FROM coordinador_facultad_alcance')) {
        return { rows: [{ facultad_id: 5 }] };
      }
      if (sql.includes("to_regclass('milab.usuario_ual_rol_operativo')")) {
        return { rows: [{ tabla: 'milab.usuario_ual_rol_operativo' }] };
      }
      if (sql.includes('FROM usuario_ual_rol_operativo a')) {
        return {
          rows: assignedUals.map((ual_id) => ({ ual_id, facultad_id: 5 })),
        };
      }
      if (sql.includes('SELECT documento FROM laboratorista'))
        return {
          rows: activeLab && params[0] === '456' ? [{ documento: '456' }] : [],
        };
      if (sql.includes('FROM multa WHERE'))
        return {
          rows: ownSanction
            ? [{ id: 9, laboratorista_documento_id: '456', con_estado_multa: state }]
            : [],
        };
      if (sql.includes('INSERT INTO reclamacion_sancion'))
        return { rows: duplicate ? [] : [{ id: 11 }] };
      if (sql.includes('UPDATE reclamacion_sancion')) {
        const hasActiveUalScope = sql.includes('u.ual_id = ANY($4::int[])')
          ? params[3]?.includes(claimUal)
          : !sql.includes('UPDATE reclamacion_sancion r') ||
            (sql.includes('FROM laboratorista_ual lu') &&
              sql.includes('lu.ual_id = m.ual_id') &&
              sql.includes('lu.activo = TRUE') &&
              assignedUals.includes(claimUal));
        return { rows: updateAllowed && hasActiveUalScope ? [{ id: 11 }] : [] };
      }
      if (sql.includes('INSERT INTO log') && auditFailure) throw new Error('audit unavailable');
      return { rows: [] };
    },
  };
}

test('claim uses the authenticated student and sanction creator, not body-supplied identities', async () => {
  const db = client();
  assert.equal(await createSanctionClaim(db, student, 9, ' Motivo de revisión '), 11);
  assert.deepEqual(db.calls.find((call) => call.sql.includes('FROM multa WHERE')).params, [9, 7]);
  assert.match(db.calls.find((call) => call.sql.includes('FROM multa WHERE')).sql, /FOR UPDATE/);
  assert.deepEqual(db.calls.find((call) => call.sql.includes('INSERT INTO reclamacion')).params, [
    9,
    '456',
    'Motivo de revisión',
  ]);
  assert.ok(db.calls.some((call) => call.sql.includes('INSERT INTO log')));
  assert.ok(!db.calls.some((call) => call.sql.includes('UPDATE multa')));
});

test('only an admin impersonating a student can resolve that student for read-only access', async () => {
  const impersonatedStudent = { ...student, __impersonating: true };
  const db = client();

  assert.equal(await resolveClaimStudentForRead(db, impersonatedStudent, { tipo: 'admin' }), 7);
  assert.deepEqual(db.calls[0].params, ['123']);

  const unverifiedAdmin = client();
  await assert.rejects(
    resolveClaimStudentForRead(unverifiedAdmin, impersonatedStudent, { tipo: 'laboratorista' }),
    { status: 403 }
  );
  assert.equal(unverifiedAdmin.calls.length, 0);
});

test('claim text accepts 500 characters and rejects empty, whitespace, oversized and malformed values', async () => {
  assert.equal(await createSanctionClaim(client(), student, 9, 'a'.repeat(500)), 11);
  for (const text of ['', '  ', 'a'.repeat(501), null, {}, ['texto']]) {
    const db = client();
    await assert.rejects(createSanctionClaim(db, student, 9, text), { status: 400 });
    assert.equal(db.calls.length, 0);
  }
});

test('students cannot claim another account, a non-active sanction, or submit twice', async () => {
  for (const [options, status] of [
    [{ ownSanction: false }, 404],
    [{ state: 'SALDADA' }, 409],
    [{ duplicate: true }, 409],
  ]) {
    await assert.rejects(createSanctionClaim(client(options), student, 9, 'Revisión'), { status });
  }
  for (const user of [null, lab, { tipo: 'admin' }, { ...student, __impersonating: true }]) {
    await assert.rejects(createSanctionClaim(client(), user, 9, 'Revisión'), { status: 403 });
  }
});

test('an active laboratorista assigned to the UAL can answer once without changing sanction status', async () => {
  const db = client();
  assert.equal(await respondToSanctionClaim(db, lab, 11, 'a'.repeat(500), 'PROCEDE'), 11);
  const update = db.calls.find((call) => call.sql.includes('UPDATE reclamacion'));
  assert.match(update.sql, /r\.id = \$4[\s\S]*fecha_respuesta IS NULL/);
  assert.doesNotMatch(update.sql, /r\.responsable_documento_id = \$3/);
  assert.match(update.sql, /lu\.laboratorista_documento_id = \$3/);
  assert.match(update.sql, /lu\.ual_id = m\.ual_id/);
  assert.match(update.sql, /lu\.activo = TRUE/);
  assert.deepEqual(update.params, ['a'.repeat(500), 'PROCEDE', '456', 11]);
  assert.ok(!db.calls.some((call) => call.sql.includes('UPDATE multa')));
  await assert.rejects(
    respondToSanctionClaim(client({ updateAllowed: false }), lab, 11, 'Respuesta', 'NO_PROCEDE'),
    { status: 409 }
  );
  await assert.rejects(
    respondToSanctionClaim(client({ activeLab: false }), lab, 11, 'Respuesta', 'NO_PROCEDE'),
    { status: 403 }
  );
});

test('active laboratorista profile takes priority over a student session role', async () => {
  const db = client();
  const studentSession = { tipo: 'estudiante', roles: ['estudiante'], documento: '456' };

  assert.equal(await respondToSanctionClaim(db, studentSession, 11, 'Respuesta', 'PROCEDE'), 11);
  const update = db.calls.find((call) => call.sql.includes('UPDATE reclamacion'));
  assert.match(update.sql, /lu\.laboratorista_documento_id = \$3/);
  assert.deepEqual(update.params, ['Respuesta', 'PROCEDE', '456', 11]);
  const audit = db.calls.find((call) => call.sql.includes('INSERT INTO log'));
  assert.equal(audit.params[0], 'laboratorista');
});

test('laboratorista can respond across assigned UALs but cannot answer a forged cross-UAL claim ID', async () => {
  const multipleUalDb = client({ assignedUals: [11, 22], claimUal: 22 });
  assert.equal(await respondToSanctionClaim(multipleUalDb, lab, 11, 'Respuesta', 'PROCEDE'), 11);
  const scopedUpdate = multipleUalDb.calls.find((call) =>
    call.sql.includes('UPDATE reclamacion_sancion')
  );
  assert.match(scopedUpdate.sql, /lu\.ual_id = m\.ual_id/);
  assert.doesNotMatch(scopedUpdate.sql, /lu\.ual_id = \$\d/);

  const crossUalDb = client({ assignedUals: [11, 22], claimUal: 33 });
  await assert.rejects(respondToSanctionClaim(crossUalDb, lab, 99, 'Respuesta', 'PROCEDE'), {
    status: 409,
  });
  const rejectedUpdate = crossUalDb.calls.find((call) =>
    call.sql.includes('UPDATE reclamacion_sancion')
  );
  assert.match(rejectedUpdate.sql, /r\.id = \$4/);
  assert.match(rejectedUpdate.sql, /lu\.ual_id = m\.ual_id/);
  assert.ok(!crossUalDb.calls.some((call) => call.sql.includes('INSERT INTO log')));
});

test('a coordinator can answer claims in assigned UALs with coordinator attribution', async () => {
  const db = client({ assignedUals: [11, 22], claimUal: 22 });

  assert.equal(await respondToSanctionClaim(db, coordinator, 11, 'Respuesta', 'NO_PROCEDE'), 11);
  const update = db.calls.find((call) => call.sql.includes('UPDATE reclamacion_sancion'));
  assert.match(update.sql, /respondido_por_id = r\.responsable_documento_id/);
  assert.match(update.sql, /u\.ual_id = ANY\(\$4::int\[\]\)/);
  assert.deepEqual(update.params, ['Respuesta', 'NO_PROCEDE', 11, [11, 22]]);
  const audit = db.calls.find((call) => call.sql.includes('INSERT INTO log'));
  assert.deepEqual(audit.params, [
    'coordinador',
    '900',
    'Responder reclamación de sanción',
    'Reclamación #11',
  ]);

  const crossUalDb = client({ assignedUals: [11, 22], claimUal: 33 });
  await assert.rejects(
    respondToSanctionClaim(crossUalDb, coordinator, 99, 'Respuesta', 'PROCEDE'),
    { status: 409 }
  );
  assert.ok(!crossUalDb.calls.some((call) => call.sql.includes('INSERT INTO log')));
});

test('response cannot be empty, oversized, use a forged decision, or come from another role', async () => {
  for (const [text, decision] of [
    [' ', 'PROCEDE'],
    ['a'.repeat(501), 'PROCEDE'],
    ['Respuesta', 'ACEPTADA'],
  ]) {
    await assert.rejects(respondToSanctionClaim(client(), lab, 11, text, decision), {
      status: 400,
    });
  }
  for (const user of [
    student,
    { tipo: 'admin' },
    { tipo: 'coordinador_general' },
    { ...lab, __impersonating: true },
  ]) {
    await assert.rejects(respondToSanctionClaim(client(), user, 11, 'Respuesta', 'PROCEDE'), {
      status: 403,
    });
  }
});

test('only admin can reassign a pending claim to an active laboratorista and audit the change', async () => {
  const db = client();
  assert.equal(await reassignSanctionClaim(db, { tipo: 'admin', documento: '999' }, 11, '456'), 11);
  assert.ok(db.calls.some((call) => call.sql.includes('INSERT INTO log')));
  assert.ok(!db.calls.some((call) => call.sql.includes('UPDATE multa')));
  await assert.rejects(reassignSanctionClaim(client(), lab, 11, '456'), { status: 403 });
  await assert.rejects(
    reassignSanctionClaim(client({ activeLab: false }), { tipo: 'admin' }, 11, '456'),
    { status: 400 }
  );
  await assert.rejects(
    reassignSanctionClaim(client({ updateAllowed: false }), { tipo: 'admin' }, 11, '456'),
    { status: 409 }
  );
});

test('audit failures propagate so callers roll back, rather than silently saving', async () => {
  await assert.rejects(
    createSanctionClaim(client({ auditFailure: true }), student, 9, 'Revisión'),
    /audit unavailable/
  );
  await assert.rejects(
    respondToSanctionClaim(client({ auditFailure: true }), lab, 11, 'Respuesta', 'PROCEDE'),
    /audit unavailable/
  );
});

test('history selects claims and respondent names regardless of sanction state', async () => {
  const db = client();
  assert.deepEqual(await fetchSanctionClaimHistory(db, 9), []);
  assert.deepEqual(db.calls[0].params, [9]);
  assert.doesNotMatch(db.calls[0].sql, /con_estado_multa =/);
  assert.match(
    db.calls[0].sql,
    /COALESCE\(respondiente\.nombre, respondiente_coordinador\.nombre\) AS respondido_por/
  );
  assert.match(db.calls[0].sql, /l\.accion = 'Responder reclamación de sanción'/);
  assert.match(db.calls[0].sql, /l\.persona = 'Reclamación #' \|\| r\.id::text/);
  assert.doesNotMatch(db.calls[0].sql, /respondido_por_coordinador_id/);
});

test('migration and fresh schema enforce one claim, text boundaries and complete responses', () => {
  const migration = fs.readFileSync(
    path.resolve(__dirname, '../../../sql/20261008_hotfix_sanciones_dependencias.sql'),
    'utf8'
  );
  const structure = fs.readFileSync(
    path.resolve(__dirname, '../../../sql-scripts/prod/db_structure.sql'),
    'utf8'
  );
  const table = (sql) =>
    sql
      .match(/CREATE TABLE (?:IF NOT EXISTS )?reclamacion_sancion \([\s\S]*?\n\);/)[0]
      .replace('IF NOT EXISTS ', '');
  assert.equal(table(migration), table(structure));
  assert.match(migration, /multa_id INTEGER NOT NULL UNIQUE/);
  assert.match(migration, /char_length\(btrim\(texto\)\) BETWEEN 1 AND 500/);
  assert.match(migration, /decision IN \('PROCEDE', 'NO_PROCEDE'\)/);
  assert.doesNotMatch(migration, /UPDATE multa/);
});

test('approved inventory structure does not add schema for coordinator claim responses', () => {
  const structure = fs.readFileSync(
    path.resolve(__dirname, '../../../sql-scripts/preprod/db_structure_inventarios.sql'),
    'utf8'
  );
  assert.doesNotMatch(structure, /respondido_por_coordinador_id/);
});
