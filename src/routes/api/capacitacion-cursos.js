const express = require('express');

const pool = require('../../libs/db');
const { normalizeLogDocument } = require('../../libs/account-email');
const { requireJsonRoles } = require('../middlewares/auth');
const { resolveLaboratoristaScope } = require('../../libs/capacitacion-scope');
const { consultarCursosUsuario } = require('../../libs/edx-cert-client');

const router = express.Router();

router.use(express.json({ limit: '256kb' }));
router.use(express.urlencoded({ extended: false, limit: '256kb' }));

const CAPACITACION_SCHEMA_MISSING_MESSAGE =
  'Falta aplicar la migración del módulo de Capacitación en la base de datos. ' +
  'Aplicar los scripts de estructura de Certificación e Inventarios en el orden indicado ' +
  'en sql-scripts/DBA_INSTALL.md.';

function isCapacitacionSchemaMissingError(error) {
  if (!error) return false;
  if (error.code === '42P01') {
    const msg = String(error.message || '').toLowerCase();
    return (
      msg.includes('equipo_especializado') ||
      msg.includes('curso_laboratorio') ||
      msg.includes('curso') ||
      msg.includes('laboratorista_ual')
    );
  }
  return false;
}

function handleCapacitacionSchemaError(res, error) {
  if (
    error?.code === '42P01' &&
    String(error.message || '')
      .toLowerCase()
      .includes('dependencia_facultad')
  ) {
    return res.status(503).json({
      ok: false,
      error_servicio: true,
      migration_faltante: true,
      message:
        'Falta aplicar el esquema institucional que define la jerarquía de facultades y dependencias.',
      script_requerido: 'sql-scripts/prod/db_structure.sql',
    });
  }
  if (isCapacitacionSchemaMissingError(error)) {
    return res.status(503).json({
      ok: false,
      error_servicio: true,
      migration_faltante: true,
      message: CAPACITACION_SCHEMA_MISSING_MESSAGE,
      script_requerido: 'sql-scripts/prod/db_structure_certificacion.sql',
    });
  }
  return null;
}

const requireCursosRead = requireJsonRoles(
  [
    'admin',
    'administrador',
    'administradora',
    'coordinador_general',
    'coordinador general',
    'coordinador',
    'laboratorista',
    'laboratorista_ud',
    'laboratorista_ual',
  ],
  {
    message: 'No tiene permisos para consultar el catálogo de cursos.',
  }
);
const requireCursosWrite = requireJsonRoles(
  ['admin', 'administrador', 'administradora', 'coordinador_general', 'coordinador general'],
  {
    message:
      'Solo los administradores o coordinación general pueden crear, editar o eliminar cursos de capacitación.',
  }
);
const requireMisCursosRole = requireJsonRoles(['estudiante', 'docente'], {
  message: '"Mis cursos" está disponible solo para estudiantes y docentes.',
});

function getLogActorDocument(req) {
  return normalizeLogDocument(req.session?.user?.documento);
}

function getLogActorName(req) {
  return String(req.session?.user?.tipo || '').trim() || 'admin';
}

function parseBooleanish(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'on' || v === 'si' || v === 's' || v === 'yes';
  }
  return false;
}

function parseLaboratoriosIds(rawIds) {
  if (rawIds == null) return [];
  if (Array.isArray(rawIds)) return rawIds;
  if (typeof rawIds === 'number') return [rawIds];
  if (typeof rawIds === 'string') {
    const s = rawIds.trim();
    if (!s) return [];
    return s
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x.length > 0);
  }
  return [];
}

function validateCursoPayload(body, { forEdit = false } = {}) {
  const errors = [];

  let codigoCurso = String(body.codigo_curso || '').trim();
  if (!codigoCurso) errors.push('El código del curso es obligatorio.');
  if (codigoCurso.length > 100) errors.push('El código del curso no puede superar 100 caracteres.');

  const idFacultadRaw = body.id_facultad;
  let idFacultad = Number.isFinite(Number(idFacultadRaw)) ? Number(idFacultadRaw) : NaN;
  if (!Number.isInteger(idFacultad) || idFacultad <= 0) {
    errors.push('La dependencia es obligatoria.');
  }
  const idFacultadPadreRaw = body.id_facultad_padre;
  let idFacultadPadre = Number.isFinite(Number(idFacultadPadreRaw))
    ? Number(idFacultadPadreRaw)
    : NaN;
  if (!Number.isInteger(idFacultadPadre) || idFacultadPadre <= 0) {
    errors.push('La facultad es obligatoria.');
  }

  const nombreCurso = String(body.nombre_curso || '').trim();
  if (!nombreCurso) errors.push('El nombre del curso es obligatorio.');
  if (nombreCurso.length > 255) errors.push('El nombre del curso no puede superar 255 caracteres.');

  const urlEdx = String(body.url_edx || '').trim();
  if (!urlEdx) errors.push('La URL EDX es obligatoria.');
  if (urlEdx.length > 5000) errors.push('La URL EDX es demasiado larga.');
  if (urlEdx && !/^https?:\/\//i.test(urlEdx)) {
    errors.push('La URL EDX debe iniciar con http:// o https://.');
  }

  const activo = parseBooleanish(body.activo ?? true);

  const laboratoriosRawIds = parseLaboratoriosIds(
    body.id_laboratorios || body.laboratorios || body.id_laboratorio
  );
  const laboratoriosIds = laboratoriosRawIds
    .map((x) => {
      const n = Number(x);
      return Number.isInteger(n) && n > 0 ? n : NaN;
    })
    .filter((x) => !Number.isNaN(x));

  const laboratoriosSet = Array.from(new Set(laboratoriosIds));
  if (laboratoriosSet.length === 0) {
    errors.push('Debe seleccionar al menos un laboratorio asociado.');
  }

  if (!forEdit && !codigoCurso) {
    // ya agregado
  }

  return {
    errors,
    data: {
      codigoCurso,
      idFacultad,
      idFacultadPadre,
      nombreCurso,
      urlEdx,
      activo,
      laboratoriosIds: laboratoriosSet,
    },
  };
}

async function getCourseFaculty(client, idFacultadPadre, idFacultad) {
  const result = await client.query(
    `
      SELECT
        padre.nombre AS nombre_facultad,
        dependencia.nombre AS nombre_dependencia
      FROM dependencia_facultad padre
      JOIN dependencia_facultad dependencia
        ON dependencia.dependencia_facultad_id = $2
       AND dependencia.activo = TRUE
      WHERE padre.dependencia_facultad_id = $1
        AND padre.padre_id IS NULL
        AND padre.activo = TRUE
        AND dependencia.padre_id = padre.dependencia_facultad_id
    `,
    [idFacultadPadre, idFacultad]
  );
  return result.rows[0] || null;
}

async function validateCourseLaboratories(client, idFacultad, laboratoriosIds) {
  const result = await client.query(
    `SELECT ual_id, facultad_id, activo
     FROM ual
     WHERE ual_id = ANY($1::int[])
     ORDER BY ual_id
     FOR UPDATE`,
    [laboratoriosIds]
  );
  return (
    result.rows.length === laboratoriosIds.length &&
    result.rows.every((lab) => lab.activo && Number(lab.facultad_id) === Number(idFacultad))
  );
}

function mapDbErrorToMessage(error, defaultMsg) {
  if (!error) return defaultMsg;
  const code = String(error.code || '');
  const constraint = String(error.constraint || '');
  const message = String(error.message || '');

  if (code === '23505') {
    if (
      constraint.includes('pk_curso') ||
      constraint.includes('uq_codigo_curso_curso') ||
      constraint.includes('uq_curso_codigo_curso') ||
      constraint.includes('pk_cursos') ||
      constraint.includes('uq_cursos_codigo_curso')
    ) {
      return 'Ya existe un curso con ese código (duplicado).';
    }
    return `Registro duplicado: ${message || constraint}`;
  }
  if (code === '23503') {
    if (constraint.includes('fk_curso_facultad') || constraint.includes('fk_cursos_facultad')) {
      return 'La dependencia seleccionada no existe.';
    }
    if (
      constraint.includes('fk_curso_laboratorio_ual') ||
      constraint.includes('fk_curso_laboratorio_laboratorio')
    )
      return 'Uno o más laboratorios seleccionados no existen.';
    return `Referencia inválida: ${message || constraint}`;
  }
  if (code === '23514') return `Validación fallida: ${message || constraint}`;
  if (code === 'P0001' || /no pertenece a la facultad/i.test(message)) {
    return message || 'Uno o más laboratorios no pertenecen a la facultad seleccionada.';
  }
  return defaultMsg;
}

router.get('/mis-cursos', requireMisCursosRole, async function (req, res) {
  try {
    const user = req.session?.user;
    const documentoRaw = user?.documento || user?.codigo_usuario || user?.codigo || '';
    const documento = String(documentoRaw || '').trim();
    if (!documento) {
      return res.status(400).json({
        ok: false,
        message:
          'No fue posible identificar el documento del usuario autenticado para consultar sus cursos.',
      });
    }

    const respuesta = await consultarCursosUsuario(documento);
    const cursos = Array.isArray(respuesta?.cursos) ? respuesta.cursos : [];
    const completados = cursos
      .filter(function (c) {
        return Boolean(c && c.completado);
      })
      .map(function (c) {
        return {
          codigo_curso: String(c.codigo_curso || '').trim(),
          nombre_curso: String(c.nombre_curso || '').trim(),
          completado: true,
        };
      })
      .filter(function (c) {
        return c.codigo_curso.length > 0 || c.nombre_curso.length > 0;
      });

    return res.status(200).json({
      ok: true,
      total: completados.length,
      cursos: completados,
    });
  } catch (error) {
    try {
      await pool.query(
        `INSERT INTO log (nombre, documento, accion, persona)
         VALUES ($1, $2, $3, $4)`,
        [
          getLogActorName(req),
          getLogActorDocument(req),
          'consultar mis-cursos error servicio certificacion',
          error && typeof error.message === 'string'
            ? error.message.slice(0, 500)
            : 'error_desconocido',
        ]
      );
    } catch {
      /* no-op */
    }
    console.error('[capacitacion-cursos:/mis-cursos]', error);
    return res.status(503).json({
      ok: false,
      message:
        'No se pudo consultar el servicio de certificación en este momento. Inténtalo nuevamente más tarde o contacta al administrador si el problema persiste.',
    });
  }
});

router.get('/contexto', requireCursosRead, async function (req, res) {
  try {
    const scope = await resolveLaboratoristaScope(req);
    return res.status(200).json({ ok: true, scope });
  } catch (error) {
    console.error('[capacitacion-cursos:/contexto]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    return res.status(500).json({ ok: false, message: 'Error al cargar el contexto del usuario.' });
  }
});

router.get('/facultades', requireCursosRead, async function (req, res) {
  try {
    const scope = await resolveLaboratoristaScope(req);
    let result;
    let sqlWhereDescription = '';
    if (scope.isAdmin || scope.facultyIds.length === 0) {
      sqlWhereDescription = 'PADRES → WHERE padre_id IS NULL';
      result = await pool.query(
        `SELECT dependencia_facultad_id AS facultad_id, nombre
         FROM dependencia_facultad
         WHERE padre_id IS NULL AND activo = TRUE
         ORDER BY nombre ASC`
      );
    } else {
      sqlWhereDescription = 'SCOPE_LABORATORISTA → padres de dependencias autorizadas';
      result = await pool.query(
        `SELECT padre.dependencia_facultad_id AS facultad_id, padre.nombre
         FROM dependencia_facultad padre
         WHERE padre.padre_id IS NULL
           AND padre.activo = TRUE
           AND (
             padre.dependencia_facultad_id = ANY($1::int[])
             OR EXISTS (
               SELECT 1
               FROM dependencia_facultad hija
               WHERE hija.padre_id = padre.dependencia_facultad_id
                 AND hija.activo = TRUE
                 AND hija.dependencia_facultad_id = ANY($1::int[])
             )
           )
         ORDER BY nombre ASC`,
        [scope.facultyIds]
      );
    }
    return res.status(200).json({
      ok: true,
      facultades: result.rows,
      scope,
      meta: {
        row_count: result.rows.length,
        scope_is_admin: scope.isAdmin,
        scope_faculty_ids: scope.facultyIds,
        scope_resolved_from: scope.resolvedFrom,
        sql_where: sqlWhereDescription,
      },
    });
  } catch (error) {
    console.error('[capacitacion-cursos:/facultades]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    const errorDetails = {
      name: error && error.name ? String(error.name) : null,
      message: error && error.message ? String(error.message) : null,
      code: error && error.code ? String(error.code) : null,
      stack:
        process.env.NODE_ENV === 'production'
          ? undefined
          : error && error.stack
            ? String(error.stack).slice(0, 1500)
            : undefined,
    };
    return res.status(500).json({
      ok: false,
      message: 'Error al cargar facultades.',
      details: process.env.NODE_ENV === 'production' ? undefined : errorDetails,
      scope_debug: (() => {
        try {
          const user = (req && req.session && req.session.user) || null;
          const roles =
            (user && user.roles) ||
            (user && user.rol) ||
            (user && user.tipo) ||
            (user && user.role) ||
            null;
          return {
            user_tiene_sesion: !!user,
            user_documento: user ? user.documento : null,
            user_roles_raw: Array.isArray(roles)
              ? roles.slice(0, 10)
              : roles
                ? String(roles)
                : null,
            scope_is_admin_calc: (function isAdminInline() {
              try {
                if (!user) return false;
                const list = Array.isArray(user.roles)
                  ? user.roles
                  : (Array.isArray(user.rol)
                      ? user.rol
                      : [user.tipo || user.rol || user.role || '']
                    ).filter(Boolean);
                const norm = new Set(
                  list.map((r) =>
                    String(r || '')
                      .trim()
                      .toLowerCase()
                      .normalize('NFD')
                      .replace(/[\u0300-\u036f]/g, '')
                      .replace(/\s+/g, '_')
                  )
                );
                return [
                  'admin',
                  'administrador',
                  'administradora',
                  'coordinador_general',
                  'coordinador_general_laboratorios',
                ].some((x) => norm.has(x) || Array.from(norm).some((y) => y.indexOf(x) !== -1));
              } catch {
                return null;
              }
            })(),
          };
        } catch {
          return null;
        }
      })(),
    });
  }
});

router.get('/facultades/:id_facultad/dependencias', requireCursosRead, async function (req, res) {
  const idFacultadRaw = req.params.id_facultad;
  const idFacultad = Number.isFinite(Number(idFacultadRaw)) ? Number(idFacultadRaw) : NaN;
  if (!Number.isInteger(idFacultad) || idFacultad <= 0) {
    return res.status(400).json({ ok: false, message: 'id_facultad inválido.' });
  }
  try {
    const scope = await resolveLaboratoristaScope(req);
    const facultadResult = await pool.query(
      `SELECT dependencia_facultad_id AS facultad_id, nombre
         FROM dependencia_facultad
         WHERE dependencia_facultad_id = $1
           AND padre_id IS NULL
           AND activo = TRUE`,
      [idFacultad]
    );
    if (facultadResult.rows.length === 0) {
      return res.status(404).json({ ok: false, message: 'Facultad no existe.' });
    }

    const result =
      scope.cursoFilterRequired && scope.facultyIds.length > 0
        ? await pool.query(
            `SELECT dependencia_facultad_id AS dependencia_id, nombre
               FROM dependencia_facultad
               WHERE padre_id = $1
                 AND activo = TRUE
                 AND dependencia_facultad_id = ANY($2::int[])
               ORDER BY nombre ASC`,
            [idFacultad, scope.facultyIds]
          )
        : await pool.query(
            `SELECT dependencia_facultad_id AS dependencia_id, nombre
               FROM dependencia_facultad
               WHERE padre_id = $1 AND activo = TRUE
               ORDER BY nombre ASC`,
            [idFacultad]
          );

    return res.status(200).json({
      ok: true,
      facultad: facultadResult.rows[0],
      dependencias: result.rows,
    });
  } catch (error) {
    console.error('[capacitacion-cursos:/facultades/:id/dependencias]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    return res.status(500).json({ ok: false, message: 'Error al cargar dependencias.' });
  }
});

router.get('/facultades/:id_facultad/laboratorios', requireCursosRead, async function (req, res) {
  const idFacultadRaw = req.params.id_facultad;
  const idFacultad = Number.isFinite(Number(idFacultadRaw)) ? Number(idFacultadRaw) : NaN;
  if (!Number.isInteger(idFacultad) || idFacultad <= 0) {
    return res.status(400).json({ ok: false, message: 'id_facultad inválido.' });
  }
  try {
    const scope = await resolveLaboratoristaScope(req);

    if (scope.cursoFilterRequired && scope.facultyIds.indexOf(idFacultad) === -1) {
      return res.status(403).json({
        ok: false,
        message: 'No está autorizado para consultar laboratorios de esta facultad.',
      });
    }

    const facRes = await pool.query(
      `SELECT dependencia.dependencia_facultad_id AS facultad_id,
              dependencia.nombre,
              dependencia.padre_id AS facultad_padre_id
       FROM dependencia_facultad dependencia
       WHERE dependencia.dependencia_facultad_id = $1
         AND dependencia.activo = TRUE`,
      [idFacultad]
    );
    if (facRes.rows.length === 0) {
      return res.status(404).json({ ok: false, message: 'Facultad no existe.' });
    }

    let labs;
    let sqlWhereLab = '';
    if (scope.isAdmin || scope.ualIds.length === 0) {
      sqlWhereLab = 'SCOPE_IS_ADMIN_OR_NO_LABS → WHERE u.facultad_id = $1 sin scope filter';
      labs = await pool.query(
        `SELECT u.ual_id AS id_laboratorio,
                u.nombre,
                u.codigo_abreviacion,
                u.activo
         FROM ual u
         WHERE u.facultad_id = $1
         ORDER BY u.nombre ASC`,
        [idFacultad]
      );
    } else {
      sqlWhereLab = 'SCOPE_LABORATORISTA → WHERE u.facultad_id=$1 AND ual_id=ANY($2)';
      labs = await pool.query(
        `SELECT u.ual_id AS id_laboratorio,
                u.nombre,
                u.codigo_abreviacion,
                u.activo
         FROM ual u
         WHERE u.facultad_id = $1
           AND u.ual_id = ANY($2::int[])
         ORDER BY u.nombre ASC`,
        [idFacultad, scope.ualIds]
      );
    }
    return res.status(200).json({
      ok: true,
      facultad: facRes.rows[0],
      laboratorios: labs.rows,
      scope,
      meta: {
        row_count: labs.rows.length,
        scope_is_admin: scope.isAdmin,
        scope_ual_ids: scope.ualIds,
        scope_resolved_from: scope.resolvedFrom,
        sql_where_labs: sqlWhereLab,
      },
    });
  } catch (error) {
    console.error('[capacitacion-cursos:/facultades/:id/laboratorios]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    return res.status(500).json({ ok: false, message: 'Error al cargar laboratorios.' });
  }
});

router.get('/list', requireCursosRead, async function (req, res) {
  try {
    const scope = await resolveLaboratoristaScope(req);
    let rows;
    if (scope.isAdmin) {
      rows = await pool.query(
        `SELECT c.codigo_curso,
                c.id_facultad,
                CASE
                  WHEN padre.dependencia_facultad_id IS NULL THEN dependencia.nombre
                  ELSE padre.nombre || ' / ' || dependencia.nombre
                END AS nombre_facultad,
                c.nombre_curso,
                c.url_edx,
                c.activo,
                c.fecha_creacion,
                c.fecha_modificacion,
                COALESCE(lab.count_labs, 0)::int AS cantidad_laboratorios,
                COALESCE(lab.nombres, '[]') AS laboratorios_nombres
         FROM curso c
         JOIN dependencia_facultad dependencia
           ON dependencia.dependencia_facultad_id = c.id_facultad
         LEFT JOIN dependencia_facultad padre
           ON padre.dependencia_facultad_id = dependencia.padre_id
         LEFT JOIN (
             SELECT cl.curso_id,
                    COUNT(*) AS count_labs,
                    json_agg(json_build_object(
                      'id_laboratorio', u.ual_id,
                      'nombre', u.nombre
                    ) ORDER BY u.nombre) AS nombres
             FROM curso_laboratorio cl
             JOIN ual u ON u.ual_id = cl.ual_id
             WHERE cl.activo = TRUE
             GROUP BY cl.curso_id
         ) lab ON lab.curso_id = c.id
         ORDER BY c.activo DESC, c.fecha_creacion DESC`
      );
    } else {
      if (scope.facultyIds.length === 0 || scope.ualIds.length === 0) {
        return res.status(200).json({ ok: true, cursos: [], scope });
      }
      rows = await pool.query(
        `SELECT c.codigo_curso,
                c.id_facultad,
                CASE
                  WHEN padre.dependencia_facultad_id IS NULL THEN dependencia.nombre
                  ELSE padre.nombre || ' / ' || dependencia.nombre
                END AS nombre_facultad,
                c.nombre_curso,
                c.url_edx,
                c.activo,
                c.fecha_creacion,
                c.fecha_modificacion,
                COALESCE(lab.count_labs, 0)::int AS cantidad_laboratorios,
                COALESCE(lab.nombres, '[]') AS laboratorios_nombres
         FROM curso c
         JOIN dependencia_facultad dependencia
           ON dependencia.dependencia_facultad_id = c.id_facultad
         LEFT JOIN dependencia_facultad padre
           ON padre.dependencia_facultad_id = dependencia.padre_id
         LEFT JOIN (
             SELECT cl.curso_id,
                    COUNT(*) AS count_labs,
                    json_agg(json_build_object(
                      'id_laboratorio', u.ual_id,
                      'nombre', u.nombre
                    ) ORDER BY u.nombre) AS nombres
             FROM curso_laboratorio cl
             JOIN ual u ON u.ual_id = cl.ual_id
             WHERE cl.activo = TRUE
             GROUP BY cl.curso_id
         ) lab ON lab.curso_id = c.id
         WHERE c.activo = TRUE
           AND c.id_facultad = ANY($1::int[])
           AND EXISTS (
             SELECT 1
             FROM curso_laboratorio cl2
             WHERE cl2.curso_id = c.id
               AND cl2.activo = TRUE
               AND cl2.ual_id = ANY($2::int[])
           )
         ORDER BY c.fecha_creacion DESC`,
        [scope.facultyIds, scope.ualIds]
      );
    }
    return res.status(200).json({ ok: true, cursos: rows.rows, scope });
  } catch (error) {
    console.error('[capacitacion-cursos:/list]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    return res.status(500).json({ ok: false, message: 'Error al cargar listado de cursos.' });
  }
});

router.get('/detalle/:codigo_curso', requireCursosRead, async function (req, res) {
  const codigoCurso = String(req.params.codigo_curso || '').trim();
  if (!codigoCurso) {
    return res.status(400).json({ ok: false, message: 'codigo_curso inválido.' });
  }
  try {
    const scope = await resolveLaboratoristaScope(req);

    const cursoRes = await pool.query(
      `SELECT c.codigo_curso,
              c.id_facultad,
              CASE
                WHEN padre.dependencia_facultad_id IS NULL THEN dependencia.nombre
                ELSE padre.nombre || ' / ' || dependencia.nombre
              END AS nombre_facultad,
              CASE
                WHEN padre.dependencia_facultad_id IS NULL THEN dependencia.dependencia_facultad_id
                ELSE padre.dependencia_facultad_id
              END AS id_facultad_padre,
              c.nombre_curso,
              c.url_edx,
              c.activo
       FROM curso c
       JOIN dependencia_facultad dependencia
         ON dependencia.dependencia_facultad_id = c.id_facultad
       LEFT JOIN dependencia_facultad padre
         ON padre.dependencia_facultad_id = dependencia.padre_id
       WHERE c.codigo_curso = $1`,
      [codigoCurso]
    );
    if (cursoRes.rows.length === 0) {
      return res.status(404).json({ ok: false, message: 'Curso no encontrado.' });
    }

    if (scope.cursoFilterRequired) {
      const curso = cursoRes.rows[0];
      const okFac = scope.facultyIds.indexOf(Number(curso.id_facultad)) !== -1;
      const permisoLab = await pool.query(
        `SELECT 1 AS ok
         FROM curso_laboratorio cl
         WHERE cl.curso_id = (SELECT id FROM curso WHERE codigo_curso = $1)
           AND cl.activo = TRUE
           AND cl.ual_id = ANY($2::int[])
         LIMIT 1`,
        [codigoCurso, scope.ualIds.length ? scope.ualIds : [0]]
      );
      if (!okFac || permisoLab.rows.length === 0) {
        return res.status(403).json({
          ok: false,
          message: 'No está autorizado para consultar este curso.',
        });
      }
    }

    const labsQueryArgs =
      scope.cursoFilterRequired && scope.ualIds.length
        ? [codigoCurso, scope.ualIds]
        : [codigoCurso];
    const labsRes =
      scope.cursoFilterRequired && scope.ualIds.length
        ? await pool.query(
            `SELECT cl.ual_id AS id_laboratorio,
                  u.nombre AS nombre,
                  cl.activo
           FROM curso_laboratorio cl
           JOIN ual u ON u.ual_id = cl.ual_id
           WHERE cl.curso_id = (SELECT id FROM curso WHERE codigo_curso = $1)
             AND cl.ual_id = ANY($2::int[])
           ORDER BY u.nombre ASC`,
            labsQueryArgs
          )
        : await pool.query(
            `SELECT cl.ual_id AS id_laboratorio,
                  u.nombre AS nombre,
                  cl.activo
           FROM curso_laboratorio cl
           JOIN ual u ON u.ual_id = cl.ual_id
           WHERE cl.curso_id = (SELECT id FROM curso WHERE codigo_curso = $1)
           ORDER BY u.nombre ASC`,
            labsQueryArgs
          );
    return res.status(200).json({
      ok: true,
      curso: cursoRes.rows[0],
      laboratorios_asociados: labsRes.rows,
      scope,
    });
  } catch (error) {
    console.error('[capacitacion-cursos:/detalle/:codigo_curso]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    return res.status(500).json({ ok: false, message: 'Error al cargar detalle del curso.' });
  }
});

router.post('/nuevo', requireCursosWrite, async function (req, res) {
  const { errors, data } = validateCursoPayload(req.body, { forEdit: false });
  if (errors.length > 0) {
    return res.status(400).json({ ok: false, message: 'Validaciones fallidas.', errors });
  }

  const { codigoCurso, idFacultad, idFacultadPadre, nombreCurso, urlEdx, activo, laboratoriosIds } =
    data;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const facRes = await getCourseFaculty(client, idFacultadPadre, idFacultad);
    if (!facRes) {
      await client.query('ROLLBACK');
      return res
        .status(400)
        .json({ ok: false, message: 'La dependencia no pertenece a la facultad seleccionada.' });
    }
    if (!(await validateCourseLaboratories(client, idFacultad, laboratoriosIds))) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        ok: false,
        message:
          'Todos los laboratorios deben estar activos y pertenecer a la dependencia seleccionada.',
      });
    }

    const insertCurso = await client.query(
      `INSERT INTO curso (codigo_curso, id_facultad, nombre_curso, url_edx, activo)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, codigo_curso, id_facultad, nombre_curso, url_edx, activo, fecha_creacion`,
      [codigoCurso, idFacultad, nombreCurso, urlEdx, activo]
    );

    for (const idLab of laboratoriosIds) {
      await client.query(
        `INSERT INTO curso_laboratorio (curso_id, ual_id, activo)
         VALUES ($1, $2, TRUE)
         ON CONFLICT (curso_id, ual_id) DO UPDATE
           SET activo = TRUE,
               fecha_modificacion = CURRENT_TIMESTAMP`,
        [insertCurso.rows[0].id, idLab]
      );
    }

    await client.query(
      `INSERT INTO log (nombre, documento, accion, persona)
       VALUES ($1, $2, $3, $4)`,
      [
        getLogActorName(req),
        getLogActorDocument(req),
        'crear curso capacitacion',
        `${codigoCurso} | ${nombreCurso} | ${facRes.nombre_facultad} / ${facRes.nombre_dependencia} | labs=${laboratoriosIds.length}`,
      ]
    );

    await client.query('COMMIT');
    return res.status(200).json({
      ok: true,
      curso: insertCurso.rows[0],
      message: 'Curso creado exitosamente.',
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[capacitacion-cursos:/nuevo]', error);
    const handledSchema = handleCapacitacionSchemaError(res, error);
    if (handledSchema) return handledSchema;
    const msg = mapDbErrorToMessage(error, 'No se pudo crear el curso. Inténtelo nuevamente.');
    if (msg.includes('código') || msg.includes('duplicado')) {
      return res.status(409).json({ ok: false, message: msg });
    }
    return res.status(400).json({ ok: false, message: msg });
  } finally {
    client.release();
  }
});

router.post('/editar', requireCursosWrite, async function (req, res) {
  const codigoCursoOriginal = String(
    req.body.codigo_curso_original || req.body.codigo_curso || ''
  ).trim();
  if (!codigoCursoOriginal) {
    return res
      .status(400)
      .json({ ok: false, message: 'codigo_curso_original es obligatorio para editar.' });
  }
  const { errors, data } = validateCursoPayload(req.body, { forEdit: true });
  if (errors.length > 0) {
    return res.status(400).json({ ok: false, message: 'Validaciones fallidas.', errors });
  }

  const { codigoCurso, idFacultad, idFacultadPadre, nombreCurso, urlEdx, activo, laboratoriosIds } =
    data;
  if (!codigoCurso) {
    return res
      .status(400)
      .json({ ok: false, message: 'El nuevo código del curso es obligatorio.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existRes = await client.query(
      'SELECT id, codigo_curso FROM curso WHERE codigo_curso = $1',
      [codigoCursoOriginal]
    );
    if (existRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, message: 'Curso original no encontrado.' });
    }

    const facRes = await getCourseFaculty(client, idFacultadPadre, idFacultad);
    if (!facRes) {
      await client.query('ROLLBACK');
      return res
        .status(400)
        .json({ ok: false, message: 'La dependencia no pertenece a la facultad seleccionada.' });
    }
    if (!(await validateCourseLaboratories(client, idFacultad, laboratoriosIds))) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        ok: false,
        message:
          'Todos los laboratorios deben estar activos y pertenecer a la dependencia seleccionada.',
      });
    }

    if (codigoCurso !== codigoCursoOriginal) {
      const dupRes = await client.query('SELECT codigo_curso FROM curso WHERE codigo_curso = $1', [
        codigoCurso,
      ]);
      if (dupRes.rows.length > 0) {
        await client.query('ROLLBACK');
        return res
          .status(409)
          .json({ ok: false, message: 'Ya existe un curso con ese nuevo código.' });
      }
    }

    const updateRes = await client.query(
      `UPDATE curso
       SET codigo_curso = $1,
           id_facultad = $2,
           nombre_curso = $3,
           url_edx = $4,
           activo = $5,
           fecha_modificacion = CURRENT_TIMESTAMP
       WHERE codigo_curso = $6
       RETURNING id, codigo_curso, id_facultad, nombre_curso, url_edx, activo, fecha_modificacion`,
      [codigoCurso, idFacultad, nombreCurso, urlEdx, activo, codigoCursoOriginal]
    );

    await client.query('DELETE FROM curso_laboratorio WHERE curso_id = $1', [existRes.rows[0].id]);

    for (const idLab of laboratoriosIds) {
      await client.query(
        `INSERT INTO curso_laboratorio (curso_id, ual_id, activo)
         VALUES ($1, $2, TRUE)`,
        [existRes.rows[0].id, idLab]
      );
    }

    await client.query(
      `INSERT INTO log (nombre, documento, accion, persona)
       VALUES ($1, $2, $3, $4)`,
      [
        getLogActorName(req),
        getLogActorDocument(req),
        'editar curso capacitacion',
        `${codigoCursoOriginal} -> ${codigoCurso} | ${nombreCurso} | labs=${laboratoriosIds.length}`,
      ]
    );

    await client.query('COMMIT');
    return res.status(200).json({
      ok: true,
      curso: updateRes.rows[0],
      message: 'Curso actualizado exitosamente.',
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[capacitacion-cursos:/editar]', error);
    const handledSchema = handleCapacitacionSchemaError(res, error);
    if (handledSchema) return handledSchema;
    const msg = mapDbErrorToMessage(error, 'No se pudo editar el curso. Inténtelo nuevamente.');
    if (msg.includes('código') || msg.includes('duplicado')) {
      return res.status(409).json({ ok: false, message: msg });
    }
    return res.status(400).json({ ok: false, message: msg });
  } finally {
    client.release();
  }
});

router.post('/cambiar-estado', requireCursosWrite, async function (req, res) {
  const codigoCurso = String(req.body.codigo_curso || '').trim();
  const activo = parseBooleanish(req.body.activo);
  if (!codigoCurso) {
    return res.status(400).json({ ok: false, message: 'codigo_curso inválido.' });
  }
  try {
    const exist = await pool.query(
      'SELECT codigo_curso, nombre_curso, activo FROM curso WHERE codigo_curso = $1',
      [codigoCurso]
    );
    if (exist.rows.length === 0)
      return res.status(404).json({ ok: false, message: 'Curso no encontrado.' });
    const anterior = exist.rows[0];

    await pool.query(
      'UPDATE curso SET activo = $1, fecha_modificacion = CURRENT_TIMESTAMP WHERE codigo_curso = $2',
      [activo, codigoCurso]
    );
    await pool.query(
      `INSERT INTO log (nombre, documento, accion, persona)
       VALUES ($1, $2, $3, $4)`,
      [
        getLogActorName(req),
        getLogActorDocument(req),
        activo ? 'activar curso capacitacion' : 'inactivar curso capacitacion',
        `${codigoCurso} | ${anterior.nombre_curso} | activo=${anterior.activo} -> ${activo}`,
      ]
    );
    return res
      .status(200)
      .json({ ok: true, message: `Curso ${activo ? 'activado' : 'inactivado'}.`, activo });
  } catch (error) {
    console.error('[capacitacion-cursos:/cambiar-estado]', error);
    const handled = handleCapacitacionSchemaError(res, error);
    if (handled) return handled;
    return res
      .status(500)
      .json({ ok: false, message: 'No se pudo actualizar el estado del curso.' });
  }
});

module.exports = router;
