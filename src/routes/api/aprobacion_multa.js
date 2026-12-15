const express = require('express');
const pool = require('../../libs/db');
const {
  resolveCoordinatorAuthorizationScope,
  buildMultaScopeFilter,
  hasCoordinatorScope,
} = require('../../libs/faculty-scope');
const { requireRoles } = require('../middlewares/auth');
const { normalizeSanctionType, isValidSanctionType } = require('../../libs/multa-config');
// La implementación previa también importaba SANCTION_TYPES, upsertConfigForFacultyId,
// y logConfigChangeToAuditoria para renderizar la vista y guardar sus toggles.
const {
  enrichErrorPayloadForAdmin,
  renderApplicationError,
  wantsJson,
} = require('../middlewares/error-handler');
const { buildSanctionPersonReturnPath } = require('../../libs/sanction-person-lookup');
const {
  buildSanctionListReturnPath,
  SANCTION_LIST_PATH,
} = require('../../libs/sanction-list-navigation');
const {
  resolveStudentContactByUsuarioId,
  sendSanctionActivationEmail,
} = require('../../libs/sanction-email');
const {
  SGA_DEBT_ACTIVE_STATE,
  SGA_DEBT_INACTIVE_STATE,
  SGA_DEBT_SETTLED_STATE,
  settleSgaDebtForMultaId,
  setSgaDebtActiveForMultaId,
  setSgaDebtInactiveForMultaId,
} = require('../../libs/sga-receipt-settlement');
const {
  getSanctionReceiptMetadata,
  serializeSanctionObservation,
  stripSanctionObservationMetadata,
} = require('../../libs/sga-receipt-metadata');

const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: true }));

const requireCoordinadorApprovalAccess = requireRoles('coordinador', {
  message: '¡Algo ha salido mal!',
  message2: 'No tienes permisos para acceder a esta vista.',
  limit: 'noSession',
});

const requireCoordinadorApprovalAction = requireRoles('coordinador', {
  message: 'No autorizado',
  message2: 'Tu sesión no tiene permisos suficientes.',
  limit: 'noSession',
});

const requireDirectStateChange = requireRoles('laboratorista', {
  message: 'No autorizado',
  message2: 'Solo los laboratoristas pueden actualizar directamente estas sanciones.',
  limit: 'noSession',
});

const requireReactivationAction = requireRoles(['admin', 'coordinador', 'laboratorista'], {
  message: 'No autorizado',
  message2: 'Tu sesión no tiene permisos suficientes.',
  limit: 'noSession',
});

const requireDeferAction = requireRoles(['admin', 'coordinador', 'laboratorista'], {
  message: 'No autorizado',
  message2: 'Tu sesión no tiene permisos suficientes para aplazar sanciones.',
  limit: 'noSession',
});

function getSessionDocument(req) {
  return req.session?.user?.documento_real || req.session?.user?.documento || null;
}

function getSessionRole(req) {
  return String(req.session?.user?.tipo || '').toLowerCase();
}

function attachOatiRequest(error, request) {
  if (request && error && typeof error === 'object' && !error.oatiRequest) {
    error.oatiRequest = request;
  }
}

function saveAdminSgaActionDiagnostic(req, action, request, { persist = true } = {}) {
  if (getSessionRole(req) !== 'admin' || !request || !req.session) return null;

  const diagnostic = { action, request };
  if (persist) req.session.adminSgaActionDiagnostic = diagnostic;
  return diagnostic;
}

function clearAdminSgaActionDiagnostic(req) {
  if (getSessionRole(req) === 'admin' && req.session) {
    delete req.session.adminSgaActionDiagnostic;
  }
}

function createAdminSgaActionProgress(req) {
  const enabled = getSessionRole(req) === 'admin';
  const steps = [];
  let adminRequest = null;

  return {
    enabled,
    add(label, status) {
      if (enabled) steps.push({ label, status });
    },
    async run(label, operation) {
      if (!enabled) return operation();
      const step = { label, status: 'in_progress' };
      steps.push(step);
      try {
        const result = await operation();
        step.status = 'completed';
        return result;
      } catch (error) {
        step.status = 'failed';
        throw error;
      }
    },
    setRequest(request) {
      if (!enabled) return;
      adminRequest = request;
      steps.push({ label: 'Preparar endpoint y payload de OATI', status: 'completed' });
    },
    attach(payload) {
      return enabled
        ? {
            ...payload,
            adminTrace: steps.map((step) => ({ ...step })),
            ...(adminRequest ? { adminRequest } : {}),
          }
        : payload;
    },
  };
}

function respondDeferActionError(
  req,
  res,
  progress,
  { status, htmlStatus = status, message, message2 },
  error
) {
  const payload = progress.attach({ ok: false, status, message, message2, limit: null });
  if (wantsJson(req)) {
    const adminPayload = enrichErrorPayloadForAdmin(req, payload, error);
    delete adminPayload.status;
    return res.status(status).json(adminPayload);
  }
  return renderApplicationError(res, { ...payload, status: htmlStatus }, req, error);
}

function resolvePostActionRedirectPath(req) {
  const source = String(req.body?.source || '')
    .trim()
    .toLowerCase();

  if (source === 'get-info-multa-persona') {
    return (
      buildSanctionPersonReturnPath(String(req.body?.lookup_token || '').trim()) ||
      '/milab/api/get-info-multa/get'
    );
  }

  if (
    source === 'estudiante' ||
    source === 'gestion_estudiante' ||
    source === 'gestion-estudiante' ||
    source === 'get-info-multa'
  ) {
    return '/milab/api/get-info-multa/get';
  }

  if (
    source === 'docente' ||
    source === 'gestion_docente' ||
    source === 'gestion-docente' ||
    source === 'get-info-multa-docente'
  ) {
    return '/milab/api/get-info-multa-docente/get';
  }

  const role = getSessionRole(req);
  if (role === 'laboratorista') {
    return buildSanctionListReturnPath(req.body);
  }

  if (source === 'listado') {
    return buildSanctionListReturnPath(req.body);
  }

  return '/milab/api/aprobacion_multa';
}

function resolvePostActionFeedbackValue(payload = {}) {
  if (typeof payload.feedback === 'string' && payload.feedback.trim()) {
    return payload.feedback.trim().toLowerCase();
  }

  const state = String(payload.nuevo_estado || '').toUpperCase();
  if (state === 'ACTIVA') {
    return 'activada';
  }
  if (state === 'SALDADA') {
    return 'saldada';
  }
  if (state === 'APLAZADA') {
    return 'aplazada';
  }
  return null;
}

function buildSuccessRedirectPath(req, redirectTo, payload = {}) {
  const isListRedirect =
    redirectTo === SANCTION_LIST_PATH || redirectTo.startsWith(`${SANCTION_LIST_PATH}?`);
  const isPersonaRedirect = redirectTo.startsWith('/milab/api/get-info-multa/persona?');
  if (!isListRedirect && !isPersonaRedirect) {
    return redirectTo;
  }

  const feedback = resolvePostActionFeedbackValue(payload);
  if (!feedback) {
    return redirectTo;
  }

  const separator = redirectTo.includes('?') ? '&' : '?';
  return `${redirectTo}${separator}success=${encodeURIComponent(feedback)}`;
}

function respondWithActionSuccess(req, res, payload = {}) {
  const redirectTo = resolvePostActionRedirectPath(req);
  const redirectUrl = buildSuccessRedirectPath(req, redirectTo, payload);
  if (wantsJson(req)) {
    return res.json({ ok: true, redirectTo: redirectUrl, ...payload });
  }
  return res.redirect(redirectUrl);
}

async function resolveLaboratoristaDocument(userDocument) {
  const result = await pool.query(
    'SELECT documento FROM laboratorista WHERE documento = $1 OR n_usuario = $1 LIMIT 1',
    [String(userDocument || '').trim()]
  );
  return result.rows[0]?.documento || null;
}

// Antes recibía requiredFlagForLaboratorista y condicionaba la acción a la autorización vigente.
async function resolveApprovalActionScope(req, multaId) {
  const role = String(req.session?.user?.tipo || '').toLowerCase();

  if (role === 'coordinador') {
    const scope = await resolveCoordinatorAuthorizationScope(pool, getSessionDocument(req));
    if (!scope.coordinatorDocument || !hasCoordinatorScope(scope)) {
      return {
        allowed: false,
        message2: 'La cuenta de coordinador no tiene UALs, dependencias ni facultades asociadas.',
      };
    }
    return {
      allowed: true,
      actorDocument: scope.coordinatorDocument,
      facultyIds: scope.facultyIds,
      ualIds: scope.ualIds,
      role,
    };
  }

  if (role !== 'laboratorista') {
    return {
      allowed: false,
      message2: 'Tu sesión no tiene permisos suficientes para esta acción.',
    };
  }

  const sessionDocument = getSessionDocument(req);
  const laboratoristaDocument = await resolveLaboratoristaDocument(sessionDocument);
  if (!laboratoristaDocument) {
    return {
      allowed: false,
      message2: 'No se encontró un laboratorista asociado a la sesión activa.',
    };
  }

  const multaScopeResult = await pool.query(
    `
      SELECT m.id, u.ual_id, u.facultad_id
      FROM multa m
      INNER JOIN ual u ON u.ual_id = m.ual_id
      WHERE m.id = $1
      LIMIT 1
    `,
    [multaId]
  );

  const multaScope = multaScopeResult.rows[0];
  if (!multaScope) {
    return {
      allowed: false,
      message2: 'La sanción seleccionada no existe o ya no está disponible.',
    };
  }

  const asignacionResult = await pool.query(
    `
      SELECT 1
      FROM laboratorista_ual
      WHERE laboratorista_documento_id = $1
        AND ual_id = $2
      LIMIT 1
    `,
    [laboratoristaDocument, multaScope.ual_id]
  );

  if (!asignacionResult.rows.length) {
    return {
      allowed: false,
      message2: 'La sanción no pertenece a una UAL asignada al laboratorista.',
    };
  }

  const facultadId = Number(multaScope.facultad_id);
  if (!Number.isFinite(facultadId)) {
    return {
      allowed: false,
      message2: 'No fue posible identificar la facultad de la sanción.',
    };
  }

  /*
  const configMap = await fetchMultaConfigsForFacultyIds([facultadId]);
  const config = configMap.get(facultadId);
  if (config?.[requiredFlagForLaboratorista] !== true) {
    const detailMessage =
      requiredFlagForLaboratorista === 'permite_saldar_multas_directas'
        ? 'La facultad no tiene habilitada por el coordinador la funcionalidad para desactivar sanciones directamente.'
        : 'La facultad no tiene habilitada por el coordinador la funcionalidad para activar sanciones directamente.';
    return { allowed: false, message2: detailMessage };
  }
  */

  return {
    allowed: true,
    actorDocument: laboratoristaDocument,
    facultyIds: [facultadId],
    ualIds: [Number(multaScope.ual_id)],
    role,
  };
}

async function resolveDeferActionScope(req, multaId) {
  if (getSessionRole(req) === 'admin') {
    return {
      allowed: true,
      actorDocument: getSessionDocument(req),
      facultyIds: [],
      ualIds: [],
      role: 'admin',
    };
  }

  return resolveApprovalActionScope(req, multaId);
}

async function resolveReactivationActionScope(req, multaId) {
  const role = String(req.session?.user?.tipo || '').toLowerCase();

  if (role === 'admin') {
    return {
      allowed: true,
      actorDocument: getSessionDocument(req),
      facultyIds: [],
      ualIds: [],
      role,
    };
  }

  if (role === 'coordinador') {
    const scope = await resolveCoordinatorAuthorizationScope(pool, getSessionDocument(req));
    if (!scope.coordinatorDocument || !hasCoordinatorScope(scope)) {
      return {
        allowed: false,
        message2: 'La cuenta de coordinador no tiene UALs, dependencias ni facultades asociadas.',
      };
    }
    return {
      allowed: true,
      actorDocument: scope.coordinatorDocument,
      facultyIds: scope.facultyIds,
      ualIds: scope.ualIds,
      role,
    };
  }

  if (role !== 'laboratorista') {
    return {
      allowed: false,
      message2: 'Tu sesión no tiene permisos suficientes para esta acción.',
    };
  }

  const sessionDocument = getSessionDocument(req);
  const laboratoristaDocument = await resolveLaboratoristaDocument(sessionDocument);
  if (!laboratoristaDocument) {
    return {
      allowed: false,
      message2: 'No se encontró un laboratorista asociado a la sesión activa.',
    };
  }

  const multaScopeResult = await pool.query(
    `
      SELECT m.id, u.ual_id
      FROM multa m
      INNER JOIN ual u ON u.ual_id = m.ual_id
      WHERE m.id = $1
      LIMIT 1
    `,
    [multaId]
  );

  const multaScope = multaScopeResult.rows[0];
  if (!multaScope) {
    return {
      allowed: false,
      message2: 'La sanción seleccionada no existe o ya no está disponible.',
    };
  }

  const asignacionResult = await pool.query(
    `
      SELECT 1
      FROM laboratorista_ual
      WHERE laboratorista_documento_id = $1
        AND ual_id = $2
      LIMIT 1
    `,
    [laboratoristaDocument, multaScope.ual_id]
  );

  if (!asignacionResult.rows.length) {
    return {
      allowed: false,
      message2: 'La sanción no pertenece a una UAL asignada al laboratorista.',
    };
  }

  const ualId = Number(multaScope.ual_id);
  if (!Number.isFinite(ualId)) {
    return {
      allowed: false,
      message2: 'No fue posible identificar la UAL de la sanción.',
    };
  }

  return {
    allowed: true,
    actorDocument: laboratoristaDocument,
    ualIds: [ualId],
    role,
  };
}

/*
router.get('/', requireCoordinadorApprovalAccess, async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const scope = await resolveCoordinatorAuthorizationScope(pool, getSessionDocument(req));
    if (!scope.coordinatorDocument) {
      return res.render('home/message_error', {
        message: 'No se encontró información del coordinador.',
        message2: 'Verifique su cuenta',
        limit: null,
      });
    }

    if (!hasCoordinatorScope(scope)) {
      return res.render('home/message_error', {
        message: 'No hay UALs, dependencias ni facultades asociadas al coordinador.',
        message2: 'Contacte al administrador',
        limit: null,
      });
    }

    const scopeFilter = buildMultaScopeFilter(scope, 1);
    const configuracionDisponible = scope.ualIds.length === 0;

    const result = await pool.query(
      `SELECT 
        m.id,
        COALESCE(pe.documento, pd.documento, us.documento) AS documento_sancionado,
        m.usuario_sancionado_id,
        CASE WHEN pd.usuario_id IS NOT NULL THEN 'docente' ELSE 'estudiante' END AS tipo_sancionado,
        COALESCE(pe.nombre, pd.nombre, us.nombre, '') AS nombre_sancionado,
        COALESCE(pe.codigo::text, us.codigo::text, '') AS codigo_sancionado,
        l.nombre AS nombre_laboratorista,
        m.cat_multa,
        u.nombre AS ual,
        COALESCE(facultad.nombre, unidad.nombre) AS laboratorio_facultad,
        CASE WHEN unidad.padre_id IS NULL THEN NULL ELSE unidad.nombre END AS laboratorio_dependencia,
        m.fecha_multa,
        TO_CHAR(m.fecha_multa, 'YYYY-MM-DD') AS fecha_multa_formateada,
        m.con_estado_multa, 
        m.obs_multa,
        m.tipo_sancion
      FROM multa m
      INNER JOIN ual u ON u.ual_id = m.ual_id
      LEFT JOIN dependencia_facultad unidad ON unidad.dependencia_facultad_id = u.facultad_id
      LEFT JOIN dependencia_facultad facultad ON facultad.dependencia_facultad_id = unidad.padre_id
      LEFT JOIN laboratorista l ON l.documento = m.laboratorista_documento_id
        LEFT JOIN usuario us ON us.id = m.usuario_sancionado_id
        LEFT JOIN perfil_estudiante pe ON pe.usuario_id = m.usuario_sancionado_id
        LEFT JOIN perfil_docente pd ON pd.usuario_id = m.usuario_sancionado_id
      WHERE m.con_estado_multa IN ('Pendiente', 'POR SALDAR')
        AND ${scopeFilter.sql}`,
      [scopeFilter.value]
    );

    const multasPendientes = result.rows;

    let facultadesParaAutorizar = [];
    if (configuracionDisponible) {
      const facultadesResult = await pool.query(
        'SELECT dependencia_facultad_id AS facultad_id, nombre FROM dependencia_facultad WHERE dependencia_facultad_id = ANY($1::int[]) AND padre_id IS NULL ORDER BY nombre ASC',
        [scope.facultyIds]
      );
      const configMap = await fetchMultaConfigsForFacultyIds(scope.facultyIds);
      facultadesParaAutorizar = facultadesResult.rows.map((row) => {
        const cfg = configMap.get(Number(row.facultad_id)) || {};
        return {
          facultad_id: Number(row.facultad_id),
          nombre: row.nombre,
          permite_crear_multas_activas_directas: Boolean(cfg.permite_crear_multas_activas_directas),
          permite_saldar_multas_directas: Boolean(cfg.permite_saldar_multas_directas),
          fecha_ultima_modificacion: cfg.fecha_ultima_modificacion || null,
          documento_ultimo_autorizador: cfg.documento_ultimo_autorizador || null,
          accion_ultima: cfg.accion_ultima || 'inicial',
        };
      });
    }

    return res.render('home/aprobacion_multa', {
      multas: result.rows,
      nombreCoordinador: req.session.user.nombre,
      SANCTION_TYPES,
      facultadesParaAutorizar,
      configuracionDisponible,
    });
  } catch (error) {
    console.error('Error en /aprobacion_multa:', error);
    return res.render('home/message_error', {
      message: 'Error al cargar sanciones.',
      message2: 'Por favor, intenta más tarde.',
      limit: null,
    });
  }
});
*/
router.get('/', requireCoordinadorApprovalAccess, (_req, res) =>
  res.redirect('/milab/api/get_list_multas')
);

// POST: Activar sanción (de Pendiente a ACTIVA)
// Antes: se usaba requireApprovalAction y resolveApprovalActionScope(req, multa_id,
// 'permite_crear_multas_activas_directas') para permitir esta acción solo con flag activo.
router.post('/activar', requireDirectStateChange, async function (req, res) {
  const body = req.body || {};
  const multa_id = Number(body.multa_id);
  const tipo_sancion = normalizeSanctionType(body.tipo_sancion);

  if (!Number.isInteger(multa_id) || multa_id <= 0) {
    return res.render('home/message_error', {
      message: 'Sanción inválida',
      message2: 'No se pudo identificar la sanción a activar.',
      limit: null,
    });
  }

  if (!isValidSanctionType(tipo_sancion)) {
    return res.render('home/message_error', {
      message: 'Tipo de sanción inválido',
      message2: 'Selecciona una opción válida antes de activar la sanción.',
      limit: null,
    });
  }

  try {
    const scope = await resolveApprovalActionScope(req, multa_id);

    if (!scope?.allowed) {
      return res.render('home/message_error', {
        message: 'No autorizado',
        message2: scope?.message2 || 'No tienes autorización para activar esta sanción.',
        limit: null,
      });
    }

    const scopeFilter = buildMultaScopeFilter(scope, 3);
    const result = await pool.query(
      `
      UPDATE multa AS m
      SET con_estado_multa = 'ACTIVA',
          tipo_sancion = $2
      FROM ual u
      WHERE m.id = $1
        AND m.con_estado_multa = 'Pendiente'
        AND u.ual_id = m.ual_id
        AND ${scopeFilter.sql}
    `,
      [multa_id, tipo_sancion, scopeFilter.value]
    );

    if (result.rowCount === 0) {
      return res.render('home/message_error', {
        message: 'No se pudo activar la sanción.',
        message2: "Verifica que esté en estado 'Pendiente'.",
        limit: null,
      });
    }

    const multaInfo = await pool.query(
      `SELECT m.usuario_sancionado_id, m.fecha_multa, u.nombre AS ual, m.obs_multa,
              COALESCE(facultad.nombre, unidad.nombre) AS laboratorio_facultad,
              CASE WHEN unidad.padre_id IS NULL THEN NULL ELSE unidad.nombre END AS laboratorio_dependencia
       FROM multa m
       LEFT JOIN ual u ON u.ual_id = m.ual_id
       LEFT JOIN dependencia_facultad unidad ON unidad.dependencia_facultad_id = u.facultad_id
       LEFT JOIN dependencia_facultad facultad ON facultad.dependencia_facultad_id = unidad.padre_id
       WHERE m.id = $1`,
      [multa_id]
    );
    const usuarioId = multaInfo.rows[0]?.usuario_sancionado_id;
    const studentInfo = await resolveStudentContactByUsuarioId(usuarioId);
    const referencia = studentInfo?.codigo || studentInfo?.documento || '';
    await pool.query(
      `
        INSERT INTO log (nombre, documento, accion, persona)
        VALUES ($1, $2, $3, $4)
      `,
      [
        req.session.user.tipo,
        scope.actorDocument,
        'Cambiar estado de multa a ACTIVA',
        referencia || String(multa_id),
      ]
    );
    if (studentInfo?.correo) {
      const emailResult = await sendSanctionActivationEmail({
        multaId: multa_id,
        permiteReclamacion: !studentInfo.es_docente,
        correo: studentInfo.correo,
        nombre: studentInfo.nombre,
        codigo: referencia,
        tipoSancion: tipo_sancion,
        observaciones: stripSanctionObservationMetadata(multaInfo.rows[0]?.obs_multa),
        laboratorio: multaInfo.rows[0]?.ual,
        facultad: multaInfo.rows[0]?.laboratorio_facultad,
        dependencia: multaInfo.rows[0]?.laboratorio_dependencia,
        fecha: multaInfo.rows[0]?.fecha_multa,
      });

      if (emailResult?.ok !== true) {
        throw new Error('No fue posible enviar el correo de sanción activada.');
      }
    }

    return respondWithActionSuccess(req, res, {
      multa_id,
      nuevo_estado: 'ACTIVA',
    });
  } catch (error) {
    console.error('Error al activar sanción:', error);
    return res.render('home/message_error', {
      message: 'Error al activar la sanción.',
      message2: 'Por favor, intenta nuevamente.',
      limit: null,
    });
  }
});

// POST: Marcar sanción como SALDADA (de POR SALDAR a SALDADA)
// Antes: se usaba requireApprovalAction y resolveApprovalActionScope(req, multa_id,
// 'permite_saldar_multas_directas') para exigir autorización de saldo directo.
router.post('/saldar', requireDirectStateChange, async function (req, res) {
  const body = req.body || {};
  const multa_id = Number(body.multa_id);

  if (!Number.isInteger(multa_id) || multa_id <= 0) {
    return res.render('home/message_error', {
      message: 'Sanción inválida',
      message2: 'No se pudo identificar la sanción a saldar.',
      limit: null,
    });
  }

  try {
    const scope = await resolveApprovalActionScope(req, multa_id);

    if (!scope?.allowed) {
      return res.render('home/message_error', {
        message: 'No autorizado',
        message2: scope?.message2 || 'No tienes autorización para saldar esta sanción.',
        limit: null,
      });
    }

    const scopeFilter = buildMultaScopeFilter(scope, 2);

    try {
      await settleSgaDebtForMultaId(pool, multa_id);
    } catch (error) {
      if (error?.code === 'OATI_UNAVAILABLE') {
        return res.render('home/message_error', {
          message: 'No se pudo saldar en SGA.',
          message2: 'Los servicios SGA no están disponibles temporalmente. Intenta nuevamente.',
          limit: null,
        });
      }
      console.error('Error al saldar la deuda en SGA:', error);
      return res.render('home/message_error', {
        message: 'No se pudo saldar la deuda en SGA.',
        message2: error?.message || 'Verifica que la sanción tenga período académico válido.',
        limit: null,
      });
    }

    const result = await pool.query(
      `
      UPDATE multa AS m
      SET con_estado_multa = 'SALDADA'
      FROM ual u
      WHERE m.id = $1
        AND m.con_estado_multa = 'POR SALDAR'
        AND u.ual_id = m.ual_id
        AND ${scopeFilter.sql}
    `,
      [multa_id, scopeFilter.value]
    );

    if (result.rowCount === 0) {
      return res.render('home/message_error', {
        message: 'No se pudo marcar como saldada.',
        message2: "Verifica que esté en estado 'POR SALDAR'.",
        limit: null,
      });
    }

    const sancionadoResult = await pool.query(
      'SELECT u.documento FROM multa m LEFT JOIN usuario u ON u.id = m.usuario_sancionado_id WHERE m.id = $1',
      [multa_id]
    );
    const documentoSancionado = sancionadoResult.rows[0]?.documento || String(multa_id);

    await pool.query(
      `
      INSERT INTO log (nombre, documento, accion, persona)
      VALUES ($1, $2, $3, $4)
    `,
      [
        req.session.user.tipo,
        scope.actorDocument,
        'Cambiar estado de multa a SALDADA',
        documentoSancionado,
      ]
    );

    return respondWithActionSuccess(req, res, {
      multa_id,
      nuevo_estado: 'SALDADA',
    });
  } catch (error) {
    console.error('Error al marcar sanción como saldada:', error);
    return res.render('home/message_error', {
      message: 'Error al marcar como saldada.',
      message2: 'Por favor, intenta nuevamente.',
      limit: null,
    });
  }
});

// POST: Marcar sanción como APLAZADA (de ACTIVA a APLAZADA)
router.post('/aplazar', requireDeferAction, async function (req, res) {
  const body = req.body || {};
  const multa_id = Number(body.multa_id);
  const progress = createAdminSgaActionProgress(req);

  if (!Number.isInteger(multa_id) || multa_id <= 0) {
    progress.add('Validar identificador de la sanción', 'failed');
    return respondDeferActionError(req, res, progress, {
      status: 400,
      htmlStatus: 200,
      message: 'Sanción inválida',
      message2: 'No se pudo identificar la sanción a aplazar.',
    });
  }
  progress.add('Validar identificador de la sanción', 'completed');

  let adminOatiRequest = null;
  clearAdminSgaActionDiagnostic(req);
  const captureAdminOatiRequest = progress.enabled
    ? (request) => {
        adminOatiRequest = request;
        progress.setRequest(request);
      }
    : undefined;

  try {
    const scope = await progress.run('Resolver alcance del usuario en MILab', () =>
      resolveDeferActionScope(req, multa_id)
    );

    if (!scope?.allowed) {
      progress.add('Autorizar el aplazamiento de la sanción', 'failed');
      return respondDeferActionError(req, res, progress, {
        status: 403,
        htmlStatus: 200,
        message: 'No autorizado',
        message2: scope?.message2 || 'No tienes autorización para aplazar esta sanción.',
      });
    }
    progress.add('Autorizar el aplazamiento de la sanción', 'completed');

    const scopeFilter =
      scope.role === 'admin'
        ? { sql: '$2::boolean', value: true }
        : buildMultaScopeFilter(scope, 2);
    const blockedResult = await progress.run('Consultar sanción y vínculo SGA en MILab', () =>
      pool.query(
        `SELECT m.obs_multa,
              to_jsonb(m)->>'sga_deuda_id' AS legacy_sga_deuda_id,
              to_jsonb(m)->>'sga_deuda_estado' AS legacy_sga_deuda_estado,
              to_jsonb(m)->>'periodo' AS legacy_periodo
         FROM multa m
        WHERE m.id = $1`,
        [multa_id]
      )
    );
    const multaMetadata = getSanctionReceiptMetadata(blockedResult.rows[0] || {});
    if (multaMetadata.pending) {
      progress.add('Validar el estado de la deuda SGA vinculada', 'failed');
      return respondDeferActionError(req, res, progress, {
        status: 409,
        htmlStatus: 200,
        message: 'No se puede aplazar la sanción.',
        message2: 'La deuda SGA está pendiente de verificación. Intenta nuevamente más tarde.',
      });
    }
    if (multaMetadata.deudaId && multaMetadata.estado === SGA_DEBT_SETTLED_STATE) {
      progress.add('Validar el estado de la deuda SGA vinculada', 'failed');
      return respondDeferActionError(req, res, progress, {
        status: 409,
        htmlStatus: 200,
        message: 'No se puede aplazar la sanción.',
        message2: 'La deuda SGA ya está saldada y no se puede aplazar.',
      });
    }
    progress.add('Validar el estado de la deuda SGA vinculada', 'completed');

    let expectedObservation = blockedResult.rows[0]?.obs_multa ?? null;
    if (multaMetadata.deudaId) {
      try {
        const receiptUpdate = await progress.run(
          'Actualizar la deuda en SGA a estado 2 y sincronizar MILab',
          () => setSgaDebtInactiveForMultaId(pool, multa_id, captureAdminOatiRequest)
        );
        if (receiptUpdate?.updated) {
          expectedObservation = serializeSanctionObservation(expectedObservation, {
            periodo: receiptUpdate.periodo,
            deudaId: receiptUpdate.deudaId,
            estado: SGA_DEBT_INACTIVE_STATE,
          });
        }
      } catch (error) {
        attachOatiRequest(error, adminOatiRequest);
        if (error?.code === 'OATI_UNAVAILABLE') {
          const upstreamStatus = error?.cause?.response?.status;
          const upstreamServerError = Number.isInteger(upstreamStatus) && upstreamStatus >= 500;
          if (upstreamServerError) {
            console.error('OATI respondió con error HTTP al aplazar la sanción.', {
              status: upstreamStatus,
              code: error.cause?.code,
            });
          }
          return respondDeferActionError(
            req,
            res,
            progress,
            {
              status: upstreamServerError ? 502 : 503,
              message: 'No se pudo aplazar la sanción en SGA.',
              message2: upstreamServerError
                ? `OATI respondió con HTTP ${upstreamStatus} al actualizar la deuda SGA. La sanción no se aplazó localmente.`
                : 'Los servicios SGA no están disponibles temporalmente. Intenta nuevamente.',
            },
            error
          );
        }
        console.error('Error al inactivar la deuda SGA al aplazar la sanción:', error);
        return respondDeferActionError(
          req,
          res,
          progress,
          {
            status: 500,
            message: 'No se pudo aplazar la sanción en SGA.',
            message2: error?.message || 'Verifica que la deuda SGA tenga un período válido.',
          },
          error
        );
      }
    } else {
      progress.add('No existe una deuda SGA vinculada; se omite la actualización', 'completed');
    }

    const result = await progress.run('Actualizar el estado de la sanción en MILab', () =>
      pool.query(
        `
      UPDATE multa AS m
      SET con_estado_multa = 'APLAZADA'
      FROM ual u
      WHERE m.id = $1
        AND m.con_estado_multa = 'ACTIVA'
        AND m.obs_multa IS NOT DISTINCT FROM $3
        AND u.ual_id = m.ual_id
        AND ${scopeFilter.sql}
    `,
        [multa_id, scopeFilter.value, expectedObservation]
      )
    );

    if (result.rowCount === 0) {
      progress.add('Confirmar el cambio de estado en MILab', 'failed');
      return respondDeferActionError(req, res, progress, {
        status: 409,
        htmlStatus: 200,
        message: 'No se pudo aplazar la sanción.',
        message2: "Verifica que esté en estado 'ACTIVA'.",
      });
    }
    progress.add('Confirmar el cambio de estado en MILab', 'completed');

    const sancionadoResult = await progress.run('Consultar la persona sancionada', () =>
      pool.query(
        'SELECT u.documento FROM multa m LEFT JOIN usuario u ON u.id = m.usuario_sancionado_id WHERE m.id = $1',
        [multa_id]
      )
    );
    const documentoSancionado = sancionadoResult.rows[0]?.documento || String(multa_id);

    await progress.run('Registrar la operación en la auditoría de MILab', () =>
      pool.query(
        `
      INSERT INTO log (nombre, documento, accion, persona)
      VALUES ($1, $2, $3, $4)
    `,
        [
          req.session.user.tipo,
          scope.actorDocument,
          'Cambiar estado de multa a APLAZADA',
          documentoSancionado,
        ]
      )
    );
    progress.add('Aplazamiento completado', 'completed');

    const adminSgaActionDiagnostic = saveAdminSgaActionDiagnostic(
      req,
      'Aplazar sanción',
      adminOatiRequest,
      { persist: !wantsJson(req) }
    );
    return respondWithActionSuccess(req, res, {
      multa_id,
      nuevo_estado: 'APLAZADA',
      feedback: 'aplazada',
      ...(adminSgaActionDiagnostic ? { adminSgaRequest: adminSgaActionDiagnostic } : {}),
      ...progress.attach({}),
    });
  } catch (error) {
    attachOatiRequest(error, adminOatiRequest);
    console.error('Error al aplazar sanción:', error);
    progress.add('Completar el aplazamiento de la sanción', 'failed');
    return respondDeferActionError(
      req,
      res,
      progress,
      {
        status: 500,
        message: 'Error al aplazar la sanción.',
        message2: 'Por favor, intenta nuevamente.',
      },
      error
    );
  }
});

// POST: Reactivar sanción (de APLAZADA a ACTIVA)
router.post('/reactivar', requireReactivationAction, async function (req, res) {
  const body = req.body || {};
  const multa_id = Number(body.multa_id);

  if (!Number.isInteger(multa_id) || multa_id <= 0) {
    return res.render('home/message_error', {
      message: 'Sanción inválida',
      message2: 'No se pudo identificar la sanción a reactivar.',
      limit: null,
    });
  }

  let adminOatiRequest = null;
  clearAdminSgaActionDiagnostic(req);
  const captureAdminOatiRequest =
    getSessionRole(req) === 'admin' ? (request) => (adminOatiRequest = request) : undefined;

  try {
    const scope = await resolveReactivationActionScope(req, multa_id);

    if (!scope?.allowed) {
      return res.render('home/message_error', {
        message: 'No autorizado',
        message2: scope?.message2 || 'No tienes autorización para reactivar esta sanción.',
        limit: null,
      });
    }

    const scopeFilter =
      scope.role === 'admin'
        ? { sql: '$2::boolean', value: true }
        : buildMultaScopeFilter(scope, 2);
    const currentResult = await pool.query(
      `
      SELECT m.obs_multa,
             to_jsonb(m)->>'sga_deuda_id' AS legacy_sga_deuda_id,
             to_jsonb(m)->>'sga_deuda_estado' AS legacy_sga_deuda_estado,
             to_jsonb(m)->>'periodo' AS legacy_periodo
      FROM multa m
      INNER JOIN ual u ON u.ual_id = m.ual_id
      WHERE m.id = $1
        AND m.con_estado_multa = 'APLAZADA'
        AND ${scopeFilter.sql}
    `,
      [multa_id, scopeFilter.value]
    );
    const currentSanction = currentResult.rows[0];
    if (!currentSanction) {
      return res.render('home/message_error', {
        message: 'No se pudo reactivar la sanción.',
        message2: "Verifica que esté en estado 'APLAZADA' y que pertenezca a tu ámbito.",
        limit: null,
      });
    }

    const receiptMetadata = getSanctionReceiptMetadata(currentSanction);
    if (receiptMetadata.pending) {
      return res.render('home/message_error', {
        message: 'No se puede reactivar la sanción.',
        message2: 'La deuda SGA está pendiente de verificación. Intenta nuevamente más tarde.',
        limit: null,
      });
    }
    if (receiptMetadata.deudaId && receiptMetadata.estado === SGA_DEBT_SETTLED_STATE) {
      return res.render('home/message_error', {
        message: 'No se puede reactivar la sanción.',
        message2: 'La deuda SGA ya está saldada y no se puede reactivar.',
        limit: null,
      });
    }

    let expectedObservation = currentSanction.obs_multa ?? null;
    if (receiptMetadata.deudaId) {
      try {
        const receiptUpdate = await setSgaDebtActiveForMultaId(
          pool,
          multa_id,
          captureAdminOatiRequest
        );
        if (receiptUpdate?.updated) {
          expectedObservation = serializeSanctionObservation(expectedObservation, {
            periodo: receiptUpdate.periodo,
            deudaId: receiptUpdate.deudaId,
            estado: SGA_DEBT_ACTIVE_STATE,
          });
        }
      } catch (error) {
        attachOatiRequest(error, adminOatiRequest);
        if (error?.code === 'OATI_UNAVAILABLE') {
          const upstreamStatus = error?.cause?.response?.status;
          const upstreamServerError = Number.isInteger(upstreamStatus) && upstreamStatus >= 500;
          if (upstreamServerError) {
            console.error('OATI respondió con error HTTP al reactivar la sanción.', {
              status: upstreamStatus,
              code: error.cause?.code,
            });
          }
          return renderApplicationError(
            res,
            {
              status: upstreamServerError ? 502 : 503,
              message: 'No se pudo reactivar la sanción en SGA.',
              message2: upstreamServerError
                ? `OATI respondió con HTTP ${upstreamStatus} al actualizar la deuda SGA. La sanción no se reactivó localmente.`
                : 'Los servicios SGA no están disponibles temporalmente. Intenta nuevamente.',
              limit: null,
            },
            req,
            error
          );
        }
        console.error('Error al activar la deuda SGA al reactivar la sanción:', error);
        return renderApplicationError(
          res,
          {
            status: 500,
            message: 'No se pudo reactivar la sanción en SGA.',
            message2: error?.message || 'Verifica que la deuda SGA tenga un período válido.',
            limit: null,
          },
          req,
          error
        );
      }
    }

    const result = await pool.query(
      `
      UPDATE multa AS m
      SET con_estado_multa = 'ACTIVA'
      FROM ual u
      WHERE m.id = $1
        AND m.con_estado_multa = 'APLAZADA'
        AND m.obs_multa IS NOT DISTINCT FROM $3
        AND u.ual_id = m.ual_id
        AND ${scopeFilter.sql}
    `,
      [multa_id, scopeFilter.value, expectedObservation]
    );

    if (result.rowCount === 0) {
      return res.render('home/message_error', {
        message: 'No se pudo reactivar la sanción.',
        message2: "Verifica que esté en estado 'APLAZADA'.",
        limit: null,
      });
    }

    const sancionadoResult = await pool.query(
      'SELECT u.documento FROM multa m LEFT JOIN usuario u ON u.id = m.usuario_sancionado_id WHERE m.id = $1',
      [multa_id]
    );
    const documentoSancionado = sancionadoResult.rows[0]?.documento || String(multa_id);

    await pool.query(
      `
      INSERT INTO log (nombre, documento, accion, persona)
      VALUES ($1, $2, $3, $4)
    `,
      [
        req.session.user.tipo,
        scope.actorDocument,
        'Cambiar estado de multa a ACTIVA (desde APLAZADA)',
        documentoSancionado,
      ]
    );

    const adminSgaActionDiagnostic = saveAdminSgaActionDiagnostic(
      req,
      'Reactivar sanción',
      adminOatiRequest
    );
    return respondWithActionSuccess(req, res, {
      multa_id,
      nuevo_estado: 'ACTIVA',
      feedback: 'reactivada',
      ...(adminSgaActionDiagnostic ? { adminSgaRequest: adminSgaActionDiagnostic } : {}),
    });
  } catch (error) {
    attachOatiRequest(error, adminOatiRequest);
    console.error('Error al reactivar sanción:', error);
    return renderApplicationError(
      res,
      {
        status: 500,
        message: 'Error al reactivar la sanción.',
        message2: 'Por favor, intenta nuevamente.',
        limit: null,
      },
      req,
      error
    );
  }
});

/*
function buildToggleConfigHandler(flag, accionHabilitar, accionDeshabilitar, descripcionBase) {
  return async function (req, res) {
    try {
      const scope = await resolveCoordinatorAuthorizationScope(pool, getSessionDocument(req));
      if (!scope.coordinatorDocument || !hasCoordinatorScope(scope)) {
        const msg = {
          message: 'No autorizado',
          message2: 'La cuenta no tiene UALs, dependencias ni facultades asociadas.',
        };
        return req.accepts('json')
          ? res.status(401).json({ ok: false, ...msg })
          : res.render('home/message_error', { ...msg, limit: null });
      }
      if (scope.ualIds.length > 0) {
        const msg = {
          message: 'No autorizado',
          message2: 'La configuración de facultad no aplica a coordinadores asignados por UAL.',
        };
        return req.accepts('json')
          ? res.status(403).json({ ok: false, ...msg })
          : res.render('home/message_error', { ...msg, limit: null });
      }
      const facultadIdParam = Number(req.params.facultad_id);
      if (!Number.isFinite(facultadIdParam)) {
        const msg = {
          message: 'Facultad inválida',
          message2: 'No se pudo interpretar el identificador de la facultad.',
        };
        return req.accepts('json')
          ? res.status(400).json({ ok: false, ...msg })
          : res.render('home/message_error', { ...msg, limit: null });
      }
      if (!scope.facultyIds.includes(facultadIdParam)) {
        const msg = {
          message: 'No autorizado',
          message2: 'No puedes gestionar la configuración de esta facultad.',
          limit: null,
        });
      }

      const facultadId = Number(req.params.facultad_id);
      const currentCfg = (await fetchMultaConfigsForFacultyIds([facultadId])).get(facultadId);
      const nextValue = !Boolean(currentCfg?.[flag]);
      const accionAudit = nextValue ? accionHabilitar : accionDeshabilitar;
      const descripcion = `${descripcionBase} ${nextValue ? 'habilitada' : 'deshabilitada'} para facultad ${facultadId}`;

      await upsertConfigForFacultyId(
        facultadId,
        { [flag]: nextValue },
        scope.coordinatorDocument,
        accionAudit
      );
      await logConfigChangeToAuditoria(
        pool,
        scope.coordinatorDocument,
        accionAudit,
        descripcion,
        { facultad_id: facultadId, flag, nuevo_valor: nextValue }
      );
      await pool.query(
        'INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)',
        [req.session.user.tipo, scope.coordinatorDocument, accionAudit, String(facultadId)]
      );
      return req.accepts('json')
        ? res.json({ ok: true, flag, nextValue, facultad_id: facultadId })
        : res.redirect('/milab/api/aprobacion_multa');
    } catch (error) {
      console.error('Error al cambiar configuración de facultad:', error);
      return res.status(500).render('home/message_error', {
        message: 'Error al actualizar configuración.',
        message2: 'Por favor, intenta nuevamente.',
        limit: null,
      });
    }
  };
}
*/

function rejectDisabledAuthorizationSettings(req, res) {
  const payload = {
    message: 'Funcionalidad desactivada',
    message2: 'Las sanciones ya no requieren autorización por facultad.',
  };
  if (req.accepts('json')) {
    return res.status(410).json({ ok: false, ...payload });
  }
  return res.status(410).render('home/message_error', { ...payload, limit: null });
}

router.post(
  '/configuracion/:facultad_id/toggle-crear-directa',
  requireCoordinadorApprovalAction,
  rejectDisabledAuthorizationSettings
);

router.post(
  '/configuracion/:facultad_id/toggle-saldar-directa',
  requireCoordinadorApprovalAction,
  rejectDisabledAuthorizationSettings
);

/*
router.post(
  '/configuracion/:facultad_id/toggle-crear-directa',
  requireCoordinadorApprovalAction,
  buildToggleConfigHandler(
    'permite_crear_multas_activas_directas',
    'CONFIG_MULTAS_HABILITAR_CREACION_DIRECTA',
    'CONFIG_MULTAS_DESHABILITAR_CREACION_DIRECTA',
    'Autorización de creación de sanciones activas directas'
  )
);
router.post(
  '/configuracion/:facultad_id/toggle-saldar-directa',
  requireCoordinadorApprovalAction,
  buildToggleConfigHandler(
    'permite_saldar_multas_directas',
    'CONFIG_MULTAS_HABILITAR_SALDO_DIRECTO',
    'CONFIG_MULTAS_DESHABILITAR_SALDO_DIRECTO',
    'Autorización de saldo directo de sanciones'
  )
);
*/

module.exports = router;
