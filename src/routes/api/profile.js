const express = require('express');

const pool = require('../../libs/db');
const { getAcademicServicePath, requestOati } = require('../../libs/oati-client');
const { buildSessionUser, fetchUserByEmail } = require('../../libs/user-identity');
const { normalizeRoles, ROLE_LABELS, ROLE_PRIORITY } = require('../../libs/roles');
const { startSessionLifetime } = require('../../libs/session-policy');
const { respondOatiUnavailable } = require('../middlewares/error-handler');

const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: true }));

function regenerateSession(req) {
  return new Promise((resolve) => {
    if (!req.session) return resolve(false);
    req.session.regenerate((err) => {
      if (err) {
        console.error('Failed to regenerate session after profile login:', err);
        return resolve(false);
      }
      return resolve(true);
    });
  });
}

function emptyProfileData() {
  return {
    modo: 'crear',
    nombre: '',
    correo: '',
    documento: '',
    codigo: '',
    estado: '',
    carrera: '',
    tipo_usuario: 'estudiante',
    readonly: false,
    profileLocked: false,
    error: null,
    success: null,
  };
}

function normalizeEmail(value) {
  return (value || '').toString().trim().toLowerCase();
}

function isNoEmailPlaceholder(correo, documento = '') {
  const normalizedCorreo = normalizeEmail(correo);
  const normalizedDocumento = String(documento || '')
    .trim()
    .toLowerCase();

  if (!normalizedCorreo) {
    return true;
  }

  if (normalizedCorreo.includes('no-email')) {
    return true;
  }

  if (normalizedCorreo.endsWith('@placeholder.milab.local')) {
    return true;
  }

  if (normalizedDocumento && normalizedCorreo === `${normalizedDocumento}@udistrital.edu.co`) {
    return true;
  }

  return false;
}

async function findUsuarioByDocumento(documento) {
  const normalizedDocumento = String(documento || '').trim();
  if (!normalizedDocumento) {
    return null;
  }

  const result = await pool.query(
    `SELECT id, documento, correo, nombre, codigo, estado, carrera
     FROM usuario
     WHERE documento = $1
     LIMIT 1`,
    [normalizedDocumento]
  );

  return result.rows[0] || null;
}

async function hasPlaceholderAccount(documento) {
  const existingByDocument = await findUsuarioByDocumento(documento);
  return Boolean(existingByDocument && isNoEmailPlaceholder(existingByDocument.correo, documento));
}

function resolveOatiEmail(payload) {
  return normalizeEmail(
    payload?.correo ||
      payload?.email ||
      payload?.correo_institucional ||
      payload?.email_institucional ||
      payload?.correoInstitucional ||
      payload?.emailInstitucional ||
      ''
  );
}

function normalizeName(value) {
  return (value || '')
    .toString()
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeName(value) {
  const normalized = normalizeName(value);
  return normalized ? normalized.split(' ') : [];
}

function shouldSkipIdentityMatch(correo) {
  const envName = (process.env.NODE_ENV || '').toLowerCase();
  if (envName === 'production') {
    return false;
  }

  const allowList = (process.env.PROFILE_NAME_MATCH_EXCEPT || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  if (!allowList.length) return false;

  return allowList.includes(normalizeEmail(correo));
}

function tokenCoverageScore(nameA, nameB) {
  const tokensA = tokenizeName(nameA);
  const tokensB = tokenizeName(nameB);

  if (!tokensA.length || !tokensB.length) return 0;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let overlap = 0;

  for (const token of setA) {
    if (setB.has(token)) overlap += 1;
  }

  return overlap / Math.max(setA.size, setB.size);
}

function diceCoefficient(nameA, nameB) {
  const a = normalizeName(nameA);
  const b = normalizeName(nameB);

  if (!a || !b) return 0;
  if (a === b) return 1;

  const bigrams = (str) => {
    const pairs = [];
    for (let i = 0; i < str.length - 1; i += 1) {
      pairs.push(str.slice(i, i + 2));
    }
    return pairs;
  };

  const pairsA = bigrams(a);
  const pairsB = bigrams(b);
  const counts = new Map();

  for (const pair of pairsA) {
    counts.set(pair, (counts.get(pair) || 0) + 1);
  }

  let intersection = 0;
  for (const pair of pairsB) {
    const count = counts.get(pair);
    if (count) {
      intersection += 1;
      counts.set(pair, count - 1);
    }
  }

  return (2 * intersection) / (pairsA.length + pairsB.length);
}

async function ensureUserIdentity({ correo, documento, nombre }) {
  const existing = await pool.query(
    'SELECT id FROM usuario WHERE LOWER(correo) = LOWER($1) OR documento = $2 LIMIT 1',
    [correo, documento]
  );

  if (existing.rows.length) {
    const userId = existing.rows[0].id;
    await pool.query(
      `UPDATE usuario
       SET correo = $1,
           documento = $2,
           nombre = $3,
           fecha_modificacion = CURRENT_TIMESTAMP
       WHERE id = $4`,
      [correo, documento, nombre, userId]
    );
    return userId;
  }

  const inserted = await pool.query(
    'INSERT INTO usuario (correo, documento, nombre) VALUES ($1, $2, $3) RETURNING id',
    [correo, documento, nombre]
  );
  return inserted.rows[0].id;
}

async function ensureRoleAssignment(userId, roleName) {
  await pool.query(
    `INSERT INTO usuario_rol (usuario_id, rol_id)
     SELECT $1, id FROM rol WHERE nombre = $2
     ON CONFLICT (usuario_id, rol_id) DO UPDATE
     SET activo = TRUE,
         fecha_modificacion = CURRENT_TIMESTAMP`,
    [userId, roleName]
  );
}

async function deactivateRoleAssignment(userId, roleName) {
  await pool.query(
    `UPDATE usuario_rol
     SET activo = FALSE,
         fecha_modificacion = CURRENT_TIMESTAMP
     WHERE usuario_id = $1
       AND activo = TRUE
       AND rol_id IN (SELECT id FROM rol WHERE nombre = $2)`,
    [userId, roleName]
  );
}

async function upsertStudentProfile(userId, documento, codigo, programa, estado) {
  await pool.query(
    `INSERT INTO perfil_estudiante (usuario_id, documento, codigo, programa, estado)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (usuario_id) DO UPDATE
     SET documento = EXCLUDED.documento,
         codigo = EXCLUDED.codigo,
         programa = EXCLUDED.programa,
         estado = EXCLUDED.estado,
         fecha_modificacion = CURRENT_TIMESTAMP`,
    [userId, documento, codigo, programa, estado]
  );
}

async function upsertTeacherProfile(userId, documento, estado) {
  await pool.query(
    `INSERT INTO perfil_docente (usuario_id, documento, estado)
     VALUES ($1, $2, $3)
     ON CONFLICT (usuario_id) DO UPDATE
     SET documento = EXCLUDED.documento,
         estado = EXCLUDED.estado,
         fecha_modificacion = CURRENT_TIMESTAMP`,
    [userId, documento, estado]
  );
}

async function upsertLegacyUsuario({ documento, codigo, nombre, correo, estado, carrera }) {
  const existing = await pool.query(
    'SELECT documento FROM usuario WHERE documento = $1 OR LOWER(correo) = LOWER($2) LIMIT 1',
    [documento, correo]
  );

  if (existing.rows.length) {
    await pool.query(
      `UPDATE usuario
       SET codigo = $1,
           nombre = $2,
           correo = $3,
           estado = $4,
           carrera = $5
       WHERE documento = $6`,
      [codigo, nombre, correo, estado, carrera, documento]
    );
    return;
  }

  await pool.query(
    `INSERT INTO usuario (documento, codigo, nombre, correo, estado, carrera)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [documento, codigo, nombre, correo, estado, carrera]
  );
}

function normalizeEstadoCodigo(value) {
  return (value || '').toString().trim().toUpperCase();
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function isEligibleStudentRecord(record) {
  return ['A', 'B', 'U'].includes(normalizeEstadoCodigo(record?.estado));
}

function isActiveTeacherRecord(record) {
  const estado = normalizeEstadoCodigo(
    record?.estado_docente || record?.estadoDocente || record?.estado
  );
  return estado === 'A' || estado === 'ACTIVO';
}

// A (activo), B (prueba académica y activo) y U (NO ESTUDIANTE ACO04) habilitan el registro.
// Un documento puede tener varios registros: los demás (por ejemplo, egresado de otro programa)
// solo se informan.
async function lookupEligibleStudentRecords(documento, signal) {
  let studentData;
  try {
    studentData = await requestOati(
      getAcademicServicePath(`datos_basicos_activos_cedula/${documento}`),
      { signal }
    );
  } catch (error) {
    if (error.response?.status === 404) {
      return { eligibleRecords: [], states: [] };
    }
    throw error;
  }

  const collection = toArray(studentData?.datosEstudianteCollection?.datosBasicosEstudiante);
  const states = [];
  const stateNames = new Map();
  const seenCodigos = new Set();
  const eligibleRecords = [];

  for (const record of collection) {
    const codigo = (record?.codigo || '').toString().trim();
    if (!codigo || seenCodigos.has(codigo)) continue;

    const stateCode = normalizeEstadoCodigo(record.estado);
    let estado = stateNames.get(stateCode);
    if (!estado) {
      estado = isEligibleStudentRecord(record) ? 'ACTIVO' : stateCode || 'NO INFORMADO';
      if (stateCode) {
        try {
          const estadoData = await requestOati(
            getAcademicServicePath(`estados_codigo/${stateCode}`),
            { signal }
          );
          estado = estadoData?.estado?.nombre || estado;
        } catch (error) {
          if (signal.aborted) throw error;
          if (error?.code === 'OATI_UNAVAILABLE') throw error;
          console.warn('No se pudo resolver el estado del estudiante en OATI:', error.code);
        }
      }
      stateNames.set(stateCode, estado);
    }
    const stateLabel = `Estudiante: ${estado}${stateCode ? ` (${stateCode})` : ''}`;
    if (!states.includes(stateLabel)) states.push(stateLabel);
    if (!isEligibleStudentRecord(record)) continue;

    let carrera = '';
    try {
      const carreraData = await requestOati(
        getAcademicServicePath(`carrera/${record.carrera || ''}`),
        { signal }
      );
      carrera = carreraData?.carrerasCollection?.carrera?.[0]?.nombre || '';
    } catch (error) {
      if (signal.aborted) throw error;
      if (error?.code === 'OATI_UNAVAILABLE') throw error;
      console.warn('No se pudo resolver el programa del estudiante en OATI:', error.code);
      // Se usa el código de carrera de OATI si no se puede resolver el nombre.
    }

    seenCodigos.add(codigo);
    eligibleRecords.push({
      tipo_usuario: 'estudiante',
      documento,
      codigo,
      estado,
      carrera: carrera || (record.carrera || '').toString(),
      nombre: record.nombre || '',
      correo: resolveOatiEmail(record),
    });
  }

  return { eligibleRecords, states };
}

async function lookupTeacherByDocumento(documento, signal) {
  try {
    const teacherData = await requestOati(
      getAcademicServicePath(`consultar_estado_docente/${documento}`),
      { signal }
    );

    const records = toArray(teacherData?.docentesCollection?.docente);
    const states = [
      ...new Set(
        records.map(
          (item) =>
            `Docente: ${normalizeEstadoCodigo(item.estado_docente || item.estadoDocente || item.estado) || 'NO INFORMADO'}`
        )
      ),
    ];
    const docente = records.find((item) => isActiveTeacherRecord(item));
    if (!docente) return { docente: null, states };

    return {
      states,
      docente: {
        tipo_usuario: 'docente',
        documento,
        codigo: '',
        estado: docente.estado_docente || docente.estadoDocente || docente.estado || '',
        carrera: '',
        nombre: docente.nombre || '',
        correo: resolveOatiEmail(docente),
      },
    };
  } catch (error) {
    if (error.response?.status === 404) return { docente: null, states: [] };
    throw error;
  }
}

const MILAB_ROLE_TABLES = [
  {
    role: 'laboratorista',
    sql: `SELECT documento, nombre, correo
          FROM laboratorista
          WHERE (documento = $1 OR n_usuario = $1
                 OR ($2::text <> '' AND LOWER(COALESCE(correo, '')) = $2::text))
            AND COALESCE(activo, TRUE) = TRUE
          LIMIT 1`,
  },
  {
    role: 'coordinador',
    sql: `SELECT documento, nombre, correo
          FROM coordinador
          WHERE (documento = $1 OR nombre_u = $1
                 OR ($2::text <> '' AND LOWER(COALESCE(correo, '')) = $2::text))
            AND COALESCE(activo, TRUE) = TRUE
          LIMIT 1`,
  },
  {
    role: 'monitor',
    sql: `SELECT documento, nombre, correo
          FROM monitor
          WHERE (documento = $1
                 OR ($2::text <> '' AND LOWER(COALESCE(correo, '')) = $2::text))
            AND COALESCE(activo, TRUE) = TRUE
          LIMIT 1`,
  },
];

const OATI_ROLES = ['estudiante', 'docente'];

// Roles registrados en MILab: tablas de laboratorista/coordinador/monitor y roles ya
// asignados (por ejemplo admin) a una cuenta provisional con ese documento.
async function findMilabRolesByDocumento(documento, correo) {
  const roles = new Set();
  let identity = null;
  const normalizedCorreo = normalizeEmail(correo);

  for (const { role, sql } of MILAB_ROLE_TABLES) {
    const result = await pool.query(sql, [documento, normalizedCorreo]);
    const row = result.rows[0];
    if (!row) continue;
    roles.add(role);
    if (!identity) identity = { nombre: row.nombre || '', correo: row.correo || '' };
  }

  const assigned = await pool.query(
    `SELECT r.nombre AS rol, u.nombre, u.correo
     FROM usuario u
     JOIN usuario_rol ur ON ur.usuario_id = u.id AND ur.activo = TRUE
     JOIN rol r ON r.id = ur.rol_id
     WHERE u.documento = $1`,
    [documento]
  );
  for (const row of assigned.rows) {
    const rol = (row.rol || '').toString().trim().toLowerCase();
    // Solo cuentas provisionales: una cuenta con correo real ingresa directamente por correo.
    if (!rol || OATI_ROLES.includes(rol) || !isNoEmailPlaceholder(row.correo, documento)) continue;
    roles.add(rol);
    if (!identity) identity = { nombre: row.nombre || '', correo: '' };
  }

  return { roles: [...roles], identity };
}

async function linkMilabRoleRecords(userId, documento, correo) {
  const normalizedCorreo = normalizeEmail(correo);
  await pool.query(
    `UPDATE laboratorista
     SET usuario_id = $1, fecha_modificacion = CURRENT_TIMESTAMP
     WHERE (documento = $2 OR n_usuario = $2
            OR ($3::text <> '' AND LOWER(COALESCE(correo, '')) = $3::text))
       AND COALESCE(activo, TRUE) = TRUE`,
    [userId, documento, normalizedCorreo]
  );
  await pool.query(
    `UPDATE coordinador
     SET usuario_id = $1, fecha_modificacion = CURRENT_TIMESTAMP
     WHERE (documento = $2 OR nombre_u = $2
            OR ($3::text <> '' AND LOWER(COALESCE(correo, '')) = $3::text))
       AND COALESCE(activo, TRUE) = TRUE`,
    [userId, documento, normalizedCorreo]
  );
  await pool.query(
    `UPDATE monitor
     SET usuario_id = $1, fecha_modificacion = CURRENT_TIMESTAMP
     WHERE (documento = $2
            OR ($3::text <> '' AND LOWER(COALESCE(correo, '')) = $3::text))
       AND COALESCE(activo, TRUE) = TRUE`,
    [userId, documento, normalizedCorreo]
  );
}

// Asigna exactamente los roles validados: estudiante/docente según OATI y los roles de MILab.
async function completeRegistration({
  correo,
  documento,
  nombre,
  estudiante = null,
  docente = null,
  milabRoles = [],
}) {
  const userId = await ensureUserIdentity({ correo, documento, nombre });

  if (estudiante) {
    await ensureRoleAssignment(userId, 'estudiante');
    await upsertStudentProfile(
      userId,
      documento,
      estudiante.codigo,
      estudiante.carrera,
      estudiante.estado
    );
  } else {
    await deactivateRoleAssignment(userId, 'estudiante');
  }

  if (docente) {
    await ensureRoleAssignment(userId, 'docente');
    await upsertTeacherProfile(userId, documento, docente.estado || '');
  } else {
    await deactivateRoleAssignment(userId, 'docente');
  }

  for (const role of milabRoles) {
    await ensureRoleAssignment(userId, role);
  }
  if (milabRoles.length) {
    await linkMilabRoleRecords(userId, documento, correo);
  }

  if (estudiante || docente) {
    await upsertLegacyUsuario({
      documento,
      codigo: estudiante ? estudiante.codigo : null,
      nombre,
      correo,
      estado: (estudiante || docente).estado || '',
      carrera: estudiante ? estudiante.carrera : null,
    });
  }

  return userId;
}

function buildReadonlyProfile({
  nombre,
  correo,
  documento,
  codigo,
  estado,
  carrera,
  tipo_usuario,
  profileLocked,
  assignments = null,
}) {
  return {
    modo: 'editar',
    nombre: nombre || '',
    correo: correo || '',
    documento: documento || '',
    codigo: codigo || '',
    estado: estado || '',
    carrera: carrera || '',
    tipo_usuario: tipo_usuario || '',
    readonly: true,
    profileLocked: Boolean(profileLocked),
    assignments,
    error: null,
    success: null,
  };
}

function buildRoleSummary(role, profile) {
  const fields = [
    { label: 'Nombre', value: profile.nombre || '' },
    { label: 'Documento', value: profile.documento || '' },
    { label: 'Correo', value: profile.correo || '' },
  ];

  if (role === 'estudiante') {
    fields.push(
      { label: 'Codigo', value: profile.codigo || '' },
      { label: 'Carrera', value: profile.carrera || '' },
      { label: 'Estado', value: profile.estado || '' }
    );
  }

  if (role === 'docente') {
    fields.push({ label: 'Estado', value: profile.estado || '' });
  }

  if (role === 'laboratorista' || role === 'coordinador') {
    fields.push({ label: 'Estado', value: profile.estado || 'Activo' });
  }

  return fields.map((field) => ({
    label: field.label,
    value: field.value ? field.value : 'Sin dato',
  }));
}

async function loadStudentProfile(documento) {
  if (!documento) return null;

  const result = await pool.query(
    `SELECT
       u.documento,
       u.nombre,
       u.correo,
       pe.codigo,
       pe.programa AS carrera,
       pe.estado
    FROM usuario u
     LEFT JOIN perfil_estudiante pe ON pe.usuario_id = u.id
     WHERE u.documento = $1
     LIMIT 1`,
    [documento]
  );

  if (!result.rows.length) return null;

  const row = result.rows[0];
  return buildReadonlyProfile({
    nombre: row.nombre,
    correo: row.correo,
    documento: row.documento,
    codigo: row.codigo,
    estado: row.estado,
    carrera: row.carrera,
    tipo_usuario: 'estudiante',
    profileLocked: true,
  });
}

async function loadTeacherProfile(documento) {
  if (!documento) return null;

  const result = await pool.query(
    `SELECT
       u.documento,
       u.nombre,
       u.correo,
       pd.estado
    FROM usuario u
     LEFT JOIN perfil_docente pd ON pd.usuario_id = u.id
     WHERE u.documento = $1
     LIMIT 1`,
    [documento]
  );

  if (!result.rows.length) return null;

  const row = result.rows[0];
  const estado = (row.estado || '').toString().trim() || 'Activo';

  return buildReadonlyProfile({
    nombre: row.nombre,
    correo: row.correo,
    documento: row.documento,
    codigo: '',
    estado,
    carrera: '',
    tipo_usuario: 'docente',
    profileLocked: true,
  });
}

let warnedMissingCoordinatorUalAssignments = false;

function isMissingCoordinatorUalAssignmentsTable(error) {
  return (
    error?.code === '42P01' && String(error.message || '').includes('coordinador_ual_encargado')
  );
}

function buildLaboratoristaAssignmentsQuery(includeCoordinatorAssignments) {
  const coordinatorField = includeCoordinatorAssignments
    ? `(SELECT STRING_AGG(
         DISTINCT COALESCE(NULLIF(TRIM(c.nombre), ''), NULLIF(TRIM(c.documento), '')),
         ', '
         ORDER BY COALESCE(NULLIF(TRIM(c.nombre), ''), NULLIF(TRIM(c.documento), ''))
       )
       FROM coordinador_ual_encargado encargado
       JOIN coordinador c
         ON c.documento = encargado.coordinador_documento
        AND c.activo = TRUE
       WHERE encargado.ual_id = u.ual_id) AS coordinadores_nombre`
    : 'NULL::text AS coordinadores_nombre';

  return `SELECT DISTINCT
       u.ual_id,
       u.nombre AS nombre_laboratorio,
       u.codigo_abreviacion,
       ${coordinatorField},
       CASE
         WHEN facultad.padre_id IS NULL THEN facultad.nombre
         ELSE padre.nombre
       END AS facultad_nombre,
       CASE
         WHEN facultad.padre_id IS NULL THEN NULL
         ELSE facultad.nombre
       END AS dependencia_nombre
     FROM laboratorista_ual lu
     JOIN ual u
       ON u.ual_id = lu.ual_id
      AND u.activo = TRUE
     JOIN dependencia_facultad facultad
       ON facultad.dependencia_facultad_id = u.facultad_id
      AND facultad.activo = TRUE
     LEFT JOIN dependencia_facultad padre
       ON padre.dependencia_facultad_id = facultad.padre_id
      AND padre.activo = TRUE
     WHERE lu.laboratorista_documento_id = $1
       AND lu.activo = TRUE
     ORDER BY facultad_nombre ASC, dependencia_nombre ASC NULLS FIRST, u.nombre ASC`;
}

async function loadLaboratoristaAssignments(documento) {
  try {
    const result = await pool.query(buildLaboratoristaAssignmentsQuery(true), [documento]);
    return { rows: result.rows, coordinatorsAvailable: true };
  } catch (error) {
    if (!isMissingCoordinatorUalAssignmentsTable(error)) throw error;

    if (!warnedMissingCoordinatorUalAssignments) {
      console.warn(
        'Perfil de laboratorista: falta coordinador_ual_encargado; no se mostrará el coordinador encargado.'
      );
      warnedMissingCoordinatorUalAssignments = true;
    }

    const result = await pool.query(buildLaboratoristaAssignmentsQuery(false), [documento]);
    return { rows: result.rows, coordinatorsAvailable: false };
  }
}

async function loadLaboratoristaProfile(documento) {
  if (!documento) return null;

  const result = await pool.query(
    `SELECT documento, nombre, correo
     FROM laboratorista
     WHERE n_usuario = $1 OR documento = $1
     LIMIT 1`,
    [documento]
  );

  if (!result.rows.length) return null;

  const row = result.rows[0];
  const assignmentsResult = await loadLaboratoristaAssignments(row.documento);

  return buildReadonlyProfile({
    nombre: row.nombre,
    correo: row.correo,
    documento: row.documento,
    codigo: '',
    estado: 'Activo',
    carrera: '',
    tipo_usuario: 'laboratorista',
    profileLocked: false,
    assignments: {
      title: 'Laboratorios asignados',
      description: 'Laboratorios activos asociados a tu cuenta y su coordinador encargado.',
      emptyMessage: 'No tienes laboratorios activos asignados.',
      items: assignmentsResult.rows.map((assignment) => ({
        name: assignment.nombre_laboratorio || `UAL ${assignment.ual_id}`,
        details: [
          { label: 'Facultad', value: assignment.facultad_nombre || 'Sin facultad registrada' },
          ...(assignment.dependencia_nombre
            ? [{ label: 'Dependencia', value: assignment.dependencia_nombre }]
            : []),
          ...(assignment.codigo_abreviacion
            ? [{ label: 'Código', value: assignment.codigo_abreviacion }]
            : []),
          {
            label: 'Coordinador(es) a cargo',
            value: assignmentsResult.coordinatorsAvailable
              ? assignment.coordinadores_nombre || 'Sin coordinador encargado registrado'
              : 'Información no disponible en este entorno',
          },
        ],
      })),
    },
  });
}

async function loadCoordinadorProfile(documento) {
  if (!documento) return null;

  const result = await pool.query(
    `SELECT documento, nombre, correo
    FROM coordinador
     WHERE nombre_u = $1 OR documento = $1
     LIMIT 1`,
    [documento]
  );

  if (!result.rows.length) return null;

  const row = result.rows[0];
  const assignmentsResult = await pool.query(
    `SELECT DISTINCT
       asignada.dependencia_facultad_id AS coordinacion_id,
       asignada.nombre AS coordinacion_nombre,
       CASE
         WHEN asignada.padre_id IS NULL THEN asignada.nombre
         ELSE facultad.nombre
       END AS facultad_nombre,
       CASE
         WHEN asignada.padre_id IS NULL THEN NULL
         ELSE asignada.nombre
       END AS dependencia_nombre,
       CASE
         WHEN asignada.padre_id IS NULL THEN (
           SELECT STRING_AGG(dependencia.nombre, ', ' ORDER BY dependencia.nombre)
           FROM dependencia_facultad dependencia
           WHERE dependencia.padre_id = asignada.dependencia_facultad_id
             AND dependencia.activo = TRUE
         )
         ELSE NULL
       END AS dependencias_cubiertas
     FROM coordinador_facultad cf
     JOIN dependencia_facultad asignada
       ON asignada.dependencia_facultad_id = cf.facultad_id
      AND asignada.activo = TRUE
     LEFT JOIN dependencia_facultad facultad
       ON facultad.dependencia_facultad_id = asignada.padre_id
      AND facultad.activo = TRUE
     WHERE cf.coordinador_documento_id = $1
       AND cf.activo = TRUE
     ORDER BY facultad_nombre ASC, dependencia_nombre ASC NULLS FIRST`,
    [row.documento]
  );

  return buildReadonlyProfile({
    nombre: row.nombre,
    correo: row.correo,
    documento: row.documento,
    codigo: '',
    estado: 'Activo',
    carrera: '',
    tipo_usuario: 'coordinador',
    profileLocked: false,
    assignments: {
      title: 'Coordinaciones asignadas',
      description: 'Facultades y dependencias asignadas actualmente a tu cuenta.',
      emptyMessage: 'No tienes coordinaciones activas asignadas.',
      items: assignmentsResult.rows.map((assignment) => ({
        name: assignment.coordinacion_nombre,
        details: [
          { label: 'Facultad', value: assignment.facultad_nombre || 'Sin facultad registrada' },
          ...(assignment.dependencia_nombre
            ? [{ label: 'Dependencia', value: assignment.dependencia_nombre }]
            : []),
          ...(!assignment.dependencia_nombre
            ? [
                {
                  label: 'Cobertura',
                  value: assignment.dependencias_cubiertas
                    ? `Facultad y dependencias: ${assignment.dependencias_cubiertas}`
                    : 'Facultad completa',
                },
              ]
            : []),
        ],
      })),
    },
  });
}

async function loadProfileBySession(user) {
  const roles = normalizeRoles(user?.roles || user?.tipo);
  const documento = user?.documento_real || user?.documento || '';
  const rolePriority = ROLE_PRIORITY.filter((role) => role !== 'admin');
  const roleLoaders = {
    estudiante: loadStudentProfile,
    docente: loadTeacherProfile,
    laboratorista: loadLaboratoristaProfile,
    coordinador: loadCoordinadorProfile,
  };

  const loadedProfiles = [];
  const roleProfiles = [];

  for (const role of rolePriority) {
    if (!roles.includes(role)) continue;
    const loader = roleLoaders[role];
    if (!loader) continue;
    const profile = await loader(documento);
    if (!profile) continue;

    loadedProfiles.push({ role, profile });
    roleProfiles.push({
      role,
      label: ROLE_LABELS[role] || role,
      fields: buildRoleSummary(role, profile),
      assignments: profile.assignments,
    });
  }

  const formRoleOrder = ['estudiante', 'docente', 'coordinador', 'laboratorista'];
  let primaryProfile = null;

  for (const role of formRoleOrder) {
    const entry = loadedProfiles.find((item) => item.role === role);
    if (entry) {
      primaryProfile = entry.profile;
      break;
    }
  }

  if (primaryProfile) {
    return {
      ...primaryProfile,
      roleProfiles,
    };
  }

  return {
    modo: 'editar',
    nombre: user.nombre || '',
    correo: user.correo || '',
    documento: user.documento || '',
    codigo: '',
    estado: user?.tipo ? 'Activo' : '',
    carrera: '',
    tipo_usuario: user.tipo || '',
    readonly: true,
    profileLocked: false,
    error: null,
    success: null,
    roleProfiles,
  };
}

router.get('/', async (req, res) => {
  try {
    if (req.session.user) {
      const profileData = await loadProfileBySession(req.session.user);
      return res.render('home/profile', profileData || emptyProfileData());
    }

    if (req.session.microsoftProfile) {
      return res.redirect('/milab/api/profile/identify');
    }

    return res.redirect('/milab/auth/login');
  } catch (error) {
    console.error('Error cargando perfil:', error);
    return res.render('home/message_error', {
      message: '¡Algo ha salido mal!',
      message2: 'No fue posible cargar el perfil.',
      limit: null,
    });
  }
});

router.get('/identify', async (req, res) => {
  if (req.session.user) {
    return res.redirect('/milab/inicio');
  }

  if (!req.session.microsoftProfile?.correo) {
    return res.redirect('/milab/auth/login');
  }

  return res.render('home/profile_identify', {
    correo: req.session.microsoftProfile.correo || '',
    documento: '',
    error: null,
  });
});

const OATI_IDENTIFY_CACHE_TTL_MS = 60 * 1000;
const OATI_IDENTIFY_CACHE_MAX_ENTRIES = 500;
const oatiIdentifyCache = new Map();

// Evita repetir las consultas a OATI cuando el mismo documento se reintenta en poco tiempo.
async function lookupOatiIdentity(documento, signal) {
  const cached = oatiIdentifyCache.get(documento);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const studentLookup = await lookupEligibleStudentRecords(documento, signal);
  const teacherLookup = await lookupTeacherByDocumento(documento, signal);
  const value = {
    estudiantes: studentLookup.eligibleRecords,
    docente: teacherLookup.docente,
    states: [...studentLookup.states, ...teacherLookup.states],
  };

  const now = Date.now();
  if (oatiIdentifyCache.size >= OATI_IDENTIFY_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of oatiIdentifyCache) {
      if (entry.expiresAt <= now) oatiIdentifyCache.delete(key);
    }
  }
  oatiIdentifyCache.set(documento, { value, expiresAt: now + OATI_IDENTIFY_CACHE_TTL_MS });
  return value;
}

function renderRegistrationError(req, res, error) {
  console.error('Error guardando el registro en MILab:', {
    code: error?.code,
    message: error?.message,
    requestId: req.id,
  });
  return res.status(503).render('home/message_error', {
    message: 'No fue posible completar tu registro',
    message2:
      'Ocurrió un problema al guardar tu información en MILab. Intenta nuevamente en unos minutos. Si el problema persiste, solicita ayuda para completar la validación de tu acceso.',
    limit: 'loginOnly',
    registrationDenied: true,
  });
}

async function identifyProfile(req, res) {
  if (!req.session.microsoftProfile?.correo) {
    return res.redirect('/milab/auth/login');
  }

  const documento = (req.body.documento || '').trim();
  const correo = normalizeEmail(req.session.microsoftProfile.correo);
  const nombreEntra = req.session.microsoftProfile?.nombre || '';

  const denyAccess = (message2, registrationDenied = false) => {
    const renderError = () =>
      res.render('home/message_error', {
        message: 'Acceso denegado',
        message2,
        limit: 'loginOnly',
        registrationDenied,
      });

    if (req.session) {
      return req.session.destroy(() => renderError());
    }

    return renderError();
  };

  if (!documento) {
    return res.render('home/profile_identify', {
      correo,
      documento,
      error: 'Por favor ingrese un numero de documento valido.',
    });
  }

  const signal = AbortSignal.timeout(20000);
  let estudiantes;
  let docente;
  let states;
  try {
    ({ estudiantes, docente, states } = await lookupOatiIdentity(documento, signal));
  } catch (error) {
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error consultando OATI durante el registro:', {
      code: error.code,
      status: error.response?.status,
    });
    return res.status(503).render('home/profile_identify', {
      correo,
      documento,
      error:
        'No fue posible completar la consulta en OATI. Por favor intenta nuevamente. Si el problema persiste, contacta a los laboratorios de tu programa académico.',
    });
  }
  let milabRoles;
  let milabIdentity;
  try {
    const roleLookup = await findMilabRolesByDocumento(documento, correo);
    milabRoles = roleLookup.roles;
    milabIdentity = roleLookup.identity;
  } catch (error) {
    console.error('Error verificando roles de MILab durante el registro:', {
      code: error.code,
      message: error.message,
      requestId: req.id,
    });
    if (!estudiantes.length) {
      return res.status(503).render('home/message_error', {
        message: 'No fue posible completar tu registro',
        message2: `${
          states.length
            ? `OATI reporta los siguientes estados: ${states.join('; ')}.`
            : 'OATI no reporta un perfil académico habilitado.'
        } No fue posible verificar tus roles en MILab. Intenta nuevamente o solicita ayuda para completar la validación de tu acceso.`,
        limit: 'loginOnly',
        registrationDenied: true,
      });
    }

    // OATI already established student eligibility; MILab roles are not required for students.
    milabRoles = [];
    milabIdentity = null;
  }

  if (!estudiantes.length && !docente && !milabRoles.length) {
    return denyAccess(
      states.length
        ? `No puedes usar MILab porque tu estado en OATI no está habilitado para el acceso. ${states.join('; ')}.`
        : 'No puedes usar MILab porque OATI no reporta un perfil académico habilitado y no tienes un rol habilitado en MILab.',
      true
    );
  }

  const identityRef = estudiantes[0] || docente || milabIdentity || {};

  if (
    identityRef.correo &&
    normalizeEmail(identityRef.correo) !== correo &&
    !shouldSkipIdentityMatch(correo)
  ) {
    return denyAccess('El documento no esta asociado al correo indicado.');
  }

  if (identityRef.nombre && nombreEntra && !shouldSkipIdentityMatch(correo)) {
    const coverage = tokenCoverageScore(identityRef.nombre, nombreEntra);
    const similarity = diceCoefficient(identityRef.nombre, nombreEntra);
    const score = Math.max(coverage, similarity);

    if (score < 0.8) {
      return denyAccess('El documento no esta asociado al correo indicado.');
    }
  }

  const nombreRegistro = identityRef.nombre || nombreEntra || '';
  const loginRegisteredUser = async () => {
    const usuario = await fetchUserByEmail(correo);
    if (!usuario) {
      return denyAccess('No fue posible validar el acceso en MILab.');
    }

    await regenerateSession(req);
    if (req.session) {
      req.session.user = buildSessionUser(usuario);
      startSessionLifetime(req.session);
      req.session.microsoftProfile = null;
      req.session.registroPendiente = null;
      req.session.showOatiLoginWarning = true;
    }
    return res.redirect('/milab/inicio');
  };

  try {
    // Sin perfil OATI activo: ingresa solo con los roles registrados en MILab.
    if (!estudiantes.length && !docente) {
      await completeRegistration({ correo, documento, nombre: nombreRegistro, milabRoles });
      return await loginRegisteredUser();
    }

    const singleChoice = estudiantes.length <= 1;
    if (singleChoice && (await hasPlaceholderAccount(documento))) {
      await completeRegistration({
        correo,
        documento,
        nombre: nombreRegistro,
        estudiante: estudiantes[0] || null,
        docente,
        milabRoles,
      });
      return await loginRegisteredUser();
    }
  } catch (error) {
    return renderRegistrationError(req, res, error);
  }

  req.session.registroPendiente = {
    correo,
    documento,
    estudiantes,
    docente,
    milabRoles,
  };

  const perfilBase = estudiantes.length === 1 ? estudiantes[0] : docente;
  return res.render('home/profile', {
    ...emptyProfileData(),
    modo: 'crear',
    profileLocked: true,
    nombre: nombreRegistro,
    correo,
    documento,
    codigo: estudiantes.length === 1 ? estudiantes[0].codigo : '',
    estado: estudiantes.length > 1 ? '' : perfilBase?.estado || '',
    carrera: estudiantes.length === 1 ? estudiantes[0].carrera : '',
    tipo_usuario: estudiantes.length ? 'estudiante' : 'docente',
    opcionesCodigo: estudiantes.length > 1 ? estudiantes : [],
  });
}

router.post('/identify', (req, res, next) => {
  identifyProfile(req, res).catch(next);
});

router.post('/', async (req, res) => {
  // Los datos de un usuario registrado solo los modifica el admin desde el dashboard.
  if (req.session.user) {
    let profileData = null;
    try {
      profileData = await loadProfileBySession(req.session.user);
    } catch (error) {
      console.error('Error cargando perfil:', error);
    }
    return res.status(403).render('home/profile', {
      ...(profileData || emptyProfileData()),
      readonly: true,
      error: 'El perfil no se puede modificar. Solicite cualquier corrección al administrador.',
      success: null,
    });
  }

  const formData = {
    modo: req.body.modo || 'crear',
    nombre: (req.body.nombre || '').trim(),
    correo: (req.body.correo || '').trim().toLowerCase(),
    documento: (req.body.documento || '').trim(),
    codigo: (req.body.codigo || '').trim(),
    estado: (req.body.estado || '').trim(),
    carrera: (req.body.carrera || '').trim(),
    tipo_usuario: (req.body.tipo_usuario || 'estudiante').trim(),
    readonly: false,
    profileLocked: false,
    error: null,
    success: null,
  };

  if (formData.modo === 'crear' && req.session.microsoftProfile?.correo) {
    formData.correo = req.session.microsoftProfile.correo.trim().toLowerCase();
  }

  if (!formData.correo.endsWith('@udistrital.edu.co')) {
    return res.render('home/profile', {
      ...formData,
      error: 'Solo se permiten correos institucionales @udistrital.edu.co.',
    });
  }

  // En el registro solo se aceptan los datos validados contra OATI en /identify.
  let registroPendiente = null;
  let estudianteElegido = null;
  if (!req.session.user && req.session.microsoftProfile) {
    registroPendiente = req.session.registroPendiente;
    if (!registroPendiente || normalizeEmail(registroPendiente.correo) !== formData.correo) {
      return res.redirect('/milab/api/profile/identify');
    }

    const estudiantes = Array.isArray(registroPendiente.estudiantes)
      ? registroPendiente.estudiantes
      : [];
    formData.modo = 'crear';
    formData.documento = registroPendiente.documento;
    formData.profileLocked = true;
    formData.opcionesCodigo = estudiantes.length > 1 ? estudiantes : [];

    if (estudiantes.length) {
      estudianteElegido =
        estudiantes.length === 1
          ? estudiantes[0]
          : estudiantes.find((item) => item.codigo === formData.codigo) || null;

      if (!estudianteElegido) {
        return res.render('home/profile', {
          ...formData,
          tipo_usuario: 'estudiante',
          codigo: '',
          estado: '',
          carrera: '',
          error: 'Seleccione el código de estudiante habilitado con el que desea registrarse.',
        });
      }

      formData.tipo_usuario = 'estudiante';
      formData.codigo = estudianteElegido.codigo;
      formData.estado = estudianteElegido.estado;
      formData.carrera = estudianteElegido.carrera;
    } else if (registroPendiente.docente) {
      formData.tipo_usuario = 'docente';
      formData.codigo = '';
      formData.carrera = '';
      formData.estado = registroPendiente.docente.estado || formData.estado;
    }

    formData.nombre = (estudianteElegido || registroPendiente.docente)?.nombre || formData.nombre;
  }

  const isStudent = formData.tipo_usuario === 'estudiante';
  const isTeacher = formData.tipo_usuario === 'docente';

  if (!formData.nombre || !formData.documento || !formData.estado) {
    return res.render('home/profile', {
      ...formData,
      error: 'Nombre, documento y estado son obligatorios.',
    });
  }

  if (!isStudent && !isTeacher) {
    return res.render('home/profile', {
      ...formData,
      error: 'El tipo de usuario debe ser estudiante o docente.',
    });
  }

  if (isStudent && (!formData.codigo || !formData.carrera)) {
    return res.render('home/profile', {
      ...formData,
      error: 'Para estudiantes, código y carrera son obligatorios.',
    });
  }

  try {
    if (!req.session.microsoftProfile) {
      return res.redirect('/milab/auth/login');
    }

    const existe = await pool.query(
      `SELECT id, documento, correo
       FROM usuario
       WHERE documento = $1 OR LOWER(correo) = LOWER($2)`,
      [formData.documento, formData.correo]
    );

    const normalizedDocumento = String(formData.documento || '').trim();
    const normalizedCorreo = normalizeEmail(formData.correo);
    const matchedRows = Array.isArray(existe.rows) ? existe.rows : [];
    const sameDocumentRow = matchedRows.find(
      (row) => String(row.documento || '').trim() === normalizedDocumento
    );
    const hasEmailInAnotherDocument = matchedRows.some((row) => {
      const rowCorreo = normalizeEmail(row.correo);
      const rowDocumento = String(row.documento || '').trim();
      return rowCorreo === normalizedCorreo && rowDocumento !== normalizedDocumento;
    });
    const canPromotePlaceholder =
      !!sameDocumentRow && isNoEmailPlaceholder(sameDocumentRow.correo, normalizedDocumento);

    if (hasEmailInAnotherDocument || (matchedRows.length > 0 && !canPromotePlaceholder)) {
      return res.render('home/profile', {
        ...formData,
        error: 'Ya existe un usuario registrado con ese documento o correo.',
      });
    }

    await completeRegistration({
      correo: formData.correo,
      documento: formData.documento,
      nombre: formData.nombre,
      estudiante: estudianteElegido,
      docente: registroPendiente.docente || null,
      milabRoles: registroPendiente.milabRoles || [],
    });

    const refreshed = await fetchUserByEmail(formData.correo);
    await regenerateSession(req);
    if (req.session) {
      req.session.user = buildSessionUser(refreshed);
      startSessionLifetime(req.session);
      req.session.microsoftProfile = null;
      req.session.registroPendiente = null;
    }

    return res.redirect('/milab/inicio');
  } catch (error) {
    console.error('Error guardando perfil:', error);
    return res.render('home/profile', {
      ...formData,
      error: 'No fue posible guardar la información del perfil.',
    });
  }
});

module.exports = router;
