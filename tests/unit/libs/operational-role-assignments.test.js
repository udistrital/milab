const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ensureOperationalRoleAssignmentsSchema,
  fetchOperationalRoleAssignmentsByUserId,
  fetchOperationalRoleScopeByUser,
  replaceOperationalRoleAssignments,
} = require('../../../src/libs/operational-role-assignments');

function createExecutor(results = []) {
  const calls = [];

  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return results.shift() || { rows: [] };
    },
  };
}

test('ensureOperationalRoleAssignmentsSchema creates table and indexes once per process', async () => {
  const executor = createExecutor();

  await ensureOperationalRoleAssignmentsSchema(executor);
  const callCountAfterFirstRun = executor.calls.length;
  await ensureOperationalRoleAssignmentsSchema(executor);
  const ddl = executor.calls.map(({ sql }) => sql).join('\n');

  assert.equal(callCountAfterFirstRun, 5);
  assert.equal(executor.calls.length, 5);
  assert.match(ddl, /CONSTRAINT uq_usuario_id_rol_id_ual_id_usuario_ual_rol_operativo UNIQUE/);
  assert.match(ddl, /idx_usuario_ual_rol_operativo_usuario_id/);
  assert.match(ddl, /idx_usuario_ual_rol_operativo_rol_id/);
  assert.match(ddl, /idx_usuario_ual_rol_operativo_ual_id/);
});

test('ensureOperationalRoleAssignmentsSchema skips DDL when the table is already provisioned', async () => {
  const modulePath = require.resolve('../../../src/libs/operational-role-assignments');
  delete require.cache[modulePath];
  const { ensureOperationalRoleAssignmentsSchema: ensureFresh } = require(modulePath);
  const executor = createExecutor([{ rows: [{ tabla: 'milab.usuario_ual_rol_operativo' }] }]);

  await ensureFresh(executor);
  await ensureFresh(executor);

  assert.equal(executor.calls.length, 1);
  assert.match(executor.calls[0].sql, /to_regclass\('milab\.usuario_ual_rol_operativo'\)/);
  assert.equal(
    executor.calls.some((call) => /CREATE\s+(TABLE|INDEX)/i.test(call.sql)),
    false
  );
});

test('fetchOperationalRoleAssignmentsByUserId returns empty for invalid inputs', async () => {
  const executor = createExecutor();

  const result = await fetchOperationalRoleAssignmentsByUserId('bad', '', executor);

  assert.deepEqual(result, []);
  assert.equal(
    executor.calls.some((call) => call.sql.includes('FROM usuario_ual_rol_operativo a')),
    false
  );
});

test('fetchOperationalRoleScopeByUser returns normalized unique faculty ids, uals and lab names', async () => {
  const executor = createExecutor([
    {
      rows: [
        { id: 1, usuario_id: 10, ual_id: 4, ual_nombre: 'Lab Redes', facultad_id: 7 },
        { id: 2, usuario_id: 10, ual_id: 4, ual_nombre: 'lab redes', facultad_id: 7 },
        { id: 3, usuario_id: 10, ual_id: 8, ual_nombre: 'Electronica', facultad_id: 9 },
      ],
    },
  ]);

  const scope = await fetchOperationalRoleScopeByUser(
    { id: 10, roles: ['monitor', 'docente'] },
    'monitor',
    executor
  );

  assert.deepEqual(scope, {
    role: 'monitor',
    facultyIds: [7, 9],
    laboratoryNames: ['LAB REDES', 'ELECTRONICA'],
    ualIds: [4, 8],
  });
});

test('fetchOperationalRoleScopeByUser returns empty scope when user lacks the requested role', async () => {
  const executor = createExecutor();

  const scope = await fetchOperationalRoleScopeByUser(
    { id: 10, roles: ['docente'] },
    'monitor',
    executor
  );

  assert.deepEqual(scope, {
    role: 'monitor',
    facultyIds: [],
    laboratoryNames: [],
    ualIds: [],
  });
  assert.equal(executor.calls.length, 0);
});

test('fetchOperationalRoleScopeByUser resolves gestores to their assigned UALs', async () => {
  const executor = createExecutor([
    {
      rows: [
        { id: 1, usuario_id: 10, ual_id: 4, ual_nombre: 'Laboratorio A', facultad_id: 7 },
        { id: 2, usuario_id: 10, ual_id: 8, ual_nombre: 'Laboratorio B', facultad_id: 9 },
      ],
    },
  ]);

  const scope = await fetchOperationalRoleScopeByUser(
    { id: 10, roles: ['gestor_laboratorio'] },
    'gestor_laboratorio',
    executor
  );

  assert.deepEqual(scope.ualIds, [4, 8]);
  assert.deepEqual(scope.facultyIds, [7, 9]);
  assert.deepEqual(executor.calls[0].params, [10, 'gestor_laboratorio']);
});

test('replaceOperationalRoleAssignments deactivates scoped assignments and upserts unique ual ids', async () => {
  const executor = createExecutor();

  await replaceOperationalRoleAssignments({
    userId: 42,
    roleName: 'monitor',
    ualIds: [8, '8', 12, 0, null],
    facultyId: 5,
    createdByUserId: 9,
    client: executor,
  });

  const updateCall = executor.calls.find((call) =>
    call.sql.includes('UPDATE usuario_ual_rol_operativo')
  );
  const insertCall = executor.calls.find((call) =>
    call.sql.includes('INSERT INTO usuario_ual_rol_operativo')
  );

  assert.deepEqual(updateCall.params, [42, 'monitor', 5]);
  assert.deepEqual(insertCall.params, [42, 'monitor', [8, 12], 9]);
});
