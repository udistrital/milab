const express = require('express');

const router = express.Router();
const pool = require('../../libs/db');
const { config } = require('../../config/config');
const {
  fetchSanctionCategories,
  isActiveSanctionCategory,
} = require('../../libs/sanction-categories');
const {
  resolveCoordinatorScope,
  resolveCoordinatorAuthorizationScope,
  hasCoordinatorScope,
  buildMultaScopeFilter,
} = require('../../libs/faculty-scope');
const { requireRoles, requireJsonRoles, getUserRoles } = require('../middlewares/auth');
const { fetchSanctionClaimHistory } = require('../../libs/sanction-claims');
const { resolveOatiName } = require('../../libs/oati-name');
const { SANCTION_TYPES } = require('../../libs/multa-config');
const { sgaDebtService, SGA_MILAB_CONCEPT_CODE } = require('../../libs/oati-debts');
const {
  SGA_DEBT_ACTIVE_STATE,
  SGA_DEBT_INACTIVE_STATE,
  SGA_DEBT_SETTLED_STATE,
  settleReceiptForSanction,
  setReceiptActiveForSanction,
  setReceiptInactiveForSanction,
} = require('../../libs/sga-receipt-settlement');
const {
  getSanctionReceiptMetadata,
  serializeSanctionObservation,
  stripSanctionObservationMetadata,
} = require('../../libs/sga-receipt-metadata');
const { buildSanctionPersonReturnPath } = require('../../libs/sanction-person-lookup');
const { buildSanctionListReturnPath } = require('../../libs/sanction-list-navigation');
const {
  enrichErrorPayloadForAdmin,
  renderApplicationError,
  renderModuleError,
  respondOatiUnavailable,
  wantsJson,
} = require('../middlewares/error-handler');
const ExcelJS = require('exceljs');

const bp = require('body-parser');
router.use(bp.json());
router.use(bp.urlencoded({ extended: true }));

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_FINE_CATEGORY_LENGTH = 500;
const ALLOWED_FINE_STATES = new Set(['ACTIVA', 'APLAZADA', 'Pendiente', 'POR SALDAR', 'SALDADA']);
const LIST_SUCCESS_VALUES = new Set(['activada', 'reactivada', 'aplazada', 'saldada', 'editada']);
const SGA_MILAB_CONCEPT_CODES = new Set([String(SGA_MILAB_CONCEPT_CODE), '73']);

const requireMultasAccess = requireRoles(['admin', 'laboratorista', 'coordinador'], {
  message: '¡Algo ha salido mal!',
  message2: 'Inténtalo nuevamente',
  limit: 'noSession',
});

const requireMultasEditAccess = requireRoles(['admin', 'laboratorista', 'coordinador'], {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para editar esta sanción.',
  limit: 'noSession',
});

const requireReceiptBlockAccess = requireJsonRoles(['admin', 'laboratorista', 'coordinador'], {
  message: 'No tienes permisos para bloquear el recibo de pago.',
});

function requireReceiptBlockEnabled(req, res, next) {
  if (config.sgaReceiptBlockEnabled) return next();

  res.setHeader('Cache-Control', 'no-store');
  return res.status(503).json({
    ok: false,
    code: 'RECEIPT_BLOCK_DISABLED',
    message: 'El bloqueo de recibo de pago en SGA está temporalmente deshabilitado.',
  });
}

const MAX_BULK_RECEIPT_BLOCK = 100;
const MAX_OATI_ERROR_RESPONSE_LENGTH = 2000;

function isAdminReceiptDebugRequest(req) {
  return [req?.session?.user, req?.session?.impersonationAdminUser].some((user) =>
    getUserRoles(user).some((role) => String(role).toLowerCase() === 'admin')
  );
}

function formatOatiErrorResponse(responseData) {
  if (responseData === undefined || responseData === null) return null;

  const serialized =
    typeof responseData === 'string'
      ? responseData
      : (JSON.stringify(responseData, null, 2) ?? String(responseData));
  const redacted = serialized
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(
      /("(?:authorization|access_token|refresh_token|client_secret|password)"\s*:\s*")[^"]*"/gi,
      '$1[REDACTED]"'
    );
  return redacted.length > MAX_OATI_ERROR_RESPONSE_LENGTH
    ? `${redacted.slice(0, MAX_OATI_ERROR_RESPONSE_LENGTH)}\n[Respuesta truncada]`
    : redacted;
}

function addReceiptOatiAdminDetails(req, payload, error, status) {
  const enriched = enrichErrorPayloadForAdmin(req, { ...payload, status }, error);
  if (enriched.adminErrorDetail) {
    const cause = error?.cause;
    const upstreamResponse = formatOatiErrorResponse(cause?.response?.data);
    enriched.adminErrorDetail += [
      '',
      `OATI causa: ${cause?.name || 'No disponible'}`,
      `OATI código: ${cause?.code || 'No disponible'}`,
      `OATI HTTP: ${cause?.response?.status || 'Sin respuesta HTTP'}`,
      ...(upstreamResponse ? [`OATI respuesta:\n${upstreamResponse}`] : []),
      `Solicitud: ${req?.method || ''} ${req?.originalUrl || ''}`.trim(),
      `Referencia: ${req?.requestId || 'No disponible'}`,
    ].join('\n');
  }
  delete enriched.status;
  return enriched;
}

function normalizeReceiptMatchValue(value) {
  return String(value ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function findMatchingPendingReceiptDebts(sanction, metadata, debts) {
  const date = String(sanction.fecha_multa_formateada || sanction.fecha_multa || '').slice(0, 10);
  const year = date.slice(0, 4);
  const period = String(metadata.periodo || '');
  const studentCode = String(sanction.codigo_sancionado || '').trim();
  const material = normalizeReceiptMatchValue(stripSanctionObservationMetadata(sanction.obs_multa));
  const hasValidIdentity =
    /^\d+$/.test(studentCode) && ISO_DATE_PATTERN.test(date) && ['1', '2', '3'].includes(period);
  if (!hasValidIdentity) {
    return { valid: false, matchingDebts: [], structuralCandidates: [] };
  }

  const structuralCandidates = debts.filter((debt) => {
    const debtStudentCode = String(debt?.DEU_EST_COD ?? '').trim();
    return (
      (!debtStudentCode || debtStudentCode === studentCode) &&
      SGA_MILAB_CONCEPT_CODES.has(String(debt?.DEU_CPTO_COD ?? '').trim()) &&
      String(debt?.DEU_ANO ?? '').trim() === year &&
      String(debt?.DEU_PER ?? '').trim() === period &&
      String(debt?.DEU_FECHA ?? '').slice(0, 10) === date
    );
  });
  const matchingDebts = structuralCandidates.filter(
    (debt) => normalizeReceiptMatchValue(debt?.DEU_MATERIAL) === material
  );

  return { valid: true, matchingDebts, structuralCandidates };
}

function createReceiptProgress(req) {
  const enabled = isAdminReceiptDebugRequest(req);
  const steps = [];
  let adminRequest = null;

  return {
    enabled,
    setRequest(request) {
      if (enabled) adminRequest = request;
    },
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
    attach(payload) {
      return enabled
        ? {
            ...payload,
            adminTrace: steps,
            ...(adminRequest ? { adminRequest } : {}),
          }
        : payload;
    },
  };
}

function getSessionDocument(req) {
  return req.session?.user?.documento_real || req.session?.user?.documento || null;
}

function toNumericOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function normalizeDateFilter(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  return ISO_DATE_PATTERN.test(value) ? value : 'INVALID';
}

function todayInBogota(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(now);
}

function isRealIsoDate(value) {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const parsedDate = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === value;
}

function validateFineEditDate(rawValue, today = todayInBogota()) {
  const value = String(rawValue || '').trim();
  if (!isRealIsoDate(value)) {
    return {
      ok: false,
      message: 'Fecha de sanción inválida.',
      message2: 'Selecciona una fecha válida antes de guardar.',
    };
  }
  if (value > today) {
    return {
      ok: false,
      message: 'La fecha de la sanción no puede ser futura.',
      message2: 'Selecciona una fecha igual o anterior al día de hoy.',
    };
  }
  return { ok: true, fecha: value };
}

function getSgaPeriodFromSanctionDate(rawValue) {
  const value = String(rawValue || '').slice(0, 10);
  if (!isRealIsoDate(value)) {
    throw new Error('La sanción no tiene una fecha válida para calcular el período de SGA.');
  }

  return Number(value.slice(5, 7)) <= 6 ? 1 : 3;
}

function normalizeFineStateFilter(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  return ALLOWED_FINE_STATES.has(value) ? value : 'INVALID';
}

async function resolveLaboratoristaDocument(client, userDocument) {
  const result = await client.query(
    'SELECT documento FROM laboratorista WHERE documento = $1 OR n_usuario = $1 LIMIT 1',
    [String(userDocument || '').trim()]
  );

  return result.rows[0]?.documento || null;
}

async function validateFineEditScope(req, client, multaId) {
  const result = await client.query(
    `SELECT m.con_estado_multa,
            m.cat_multa,
            m.obs_multa,
            m.ual_id,
            u.facultad_id,
            TO_CHAR(m.fecha_multa, 'YYYY-MM-DD') AS fecha_multa_formateada,
            COALESCE(pe.codigo::text, us.codigo::text, '') AS codigo_sancionado,
            to_jsonb(m)->>'sga_deuda_id' AS legacy_sga_deuda_id,
            to_jsonb(m)->>'sga_deuda_estado' AS legacy_sga_deuda_estado,
            to_jsonb(m)->>'periodo' AS legacy_periodo
     FROM multa m
     INNER JOIN ual u ON u.ual_id = m.ual_id
     LEFT JOIN usuario us ON us.id = m.usuario_sancionado_id
     LEFT JOIN perfil_estudiante pe ON pe.usuario_id = m.usuario_sancionado_id
     WHERE m.id = $1
     LIMIT 1`,
    [multaId]
  );
  const multa = result.rows[0];

  if (!multa) return { ok: false, message: 'La sanción no existe.' };
  if (String(multa.con_estado_multa || '').toUpperCase() !== 'ACTIVA') {
    return { ok: false, message: 'Solo se pueden editar sanciones ACTIVAS.' };
  }
  if (getSanctionReceiptMetadata(multa).pending) {
    return {
      ok: false,
      message: 'La deuda SGA está pendiente de verificación; no se puede editar la sanción.',
    };
  }

  const editableSanction = {
    categoria: multa.cat_multa,
    obs_multa: multa.obs_multa,
    fecha_multa_formateada: multa.fecha_multa_formateada,
    codigo_sancionado: multa.codigo_sancionado,
    legacy_sga_deuda_id: multa.legacy_sga_deuda_id,
    legacy_sga_deuda_estado: multa.legacy_sga_deuda_estado,
    legacy_periodo: multa.legacy_periodo,
  };
  const userType = String(req.session?.user?.tipo || '').toLowerCase();
  if (userType === 'admin') {
    return { ok: true, ...editableSanction };
  }

  if (userType === 'coordinador') {
    const scope = await resolveCoordinatorScope(client, getSessionDocument(req));
    if (scope.facultyIds.includes(Number(multa.facultad_id)))
      return { ok: true, ...editableSanction };
    return { ok: false, message: 'La sanción está fuera del alcance de tu facultad.' };
  }

  const laboratoristaDocument = await resolveLaboratoristaDocument(client, getSessionDocument(req));
  if (!laboratoristaDocument) {
    return { ok: false, message: 'No se encontró un laboratorista asociado a la sesión.' };
  }

  const assignment = await client.query(
    `SELECT 1
     FROM laboratorista_ual
     WHERE laboratorista_documento_id = $1
       AND ual_id = $2
     LIMIT 1`,
    [laboratoristaDocument, multa.ual_id]
  );

  return assignment.rows.length
    ? { ok: true, ...editableSanction }
    : { ok: false, message: 'La sanción no pertenece a una UAL asignada al laboratorista.' };
}

function renderFilterError(req, res, message, message2) {
  if (wantsJson(req)) {
    return res.status(400).json({
      ok: false,
      message,
      message2,
    });
  }

  return res.render('home/message_error', {
    message,
    message2,
    limit: null,
  });
}

function normalizeListSuccessFeedback(rawValue) {
  const value = String(rawValue || '')
    .trim()
    .toLowerCase();
  return LIST_SUCCESS_VALUES.has(value) ? value : null;
}

function normalizeIdFilter(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  return /^\d{1,9}$/.test(value) && Number(value) > 0 ? Number(value) : 'INVALID';
}

function isGlobalSanctionsViewer(user) {
  const roles = [
    user?.tipo,
    ...(Array.isArray(user?.roles) ? user.roles : String(user?.roles || '').split(',')),
  ].map((role) =>
    String(role || '')
      .trim()
      .toLowerCase()
  );
  return roles.some((role) =>
    ['admin', 'administrador', 'coordinador_general', 'coordinador general'].includes(role)
  );
}

// Arma las opciones de facultad/dependencia/UAL disponibles según el alcance del usuario.
async function fetchLocationFilterOptions(client, scopeCondition, scopeParams) {
  const result = await client.query(
    `SELECT u.ual_id,
            u.nombre AS ual_nombre,
            d.dependencia_facultad_id AS unidad_id,
            d.nombre AS unidad_nombre,
            d.padre_id,
            COALESCE(p.dependencia_facultad_id, d.dependencia_facultad_id) AS facultad_raiz_id,
            COALESCE(p.nombre, d.nombre) AS facultad_raiz_nombre
     FROM ual u
     INNER JOIN dependencia_facultad d ON d.dependencia_facultad_id = u.facultad_id
     LEFT JOIN dependencia_facultad p ON p.dependencia_facultad_id = d.padre_id
     ${scopeCondition ? `WHERE ${scopeCondition}` : ''}
     ORDER BY facultad_raiz_nombre ASC, unidad_nombre ASC, u.nombre ASC`,
    scopeParams
  );

  const facultades = new Map();
  const dependencias = new Map();
  const uals = [];

  for (const row of result.rows) {
    const ualId = Number(row.ual_id);
    const facultadId = Number(row.facultad_raiz_id);
    if (!ualId || !facultadId || !row.ual_nombre) continue;

    facultades.set(facultadId, { id: facultadId, nombre: row.facultad_raiz_nombre });
    const dependenciaId = row.padre_id ? Number(row.unidad_id) : null;
    if (dependenciaId) {
      dependencias.set(dependenciaId, {
        id: dependenciaId,
        nombre: row.unidad_nombre,
        facultad_id: facultadId,
      });
    }
    uals.push({
      id: ualId,
      nombre: row.ual_nombre,
      facultad_id: facultadId,
      dependencia_id: dependenciaId,
    });
  }

  return {
    facultades: [...facultades.values()],
    dependencias: [...dependencias.values()],
    uals,
  };
}

async function buildMultasQueryContext(req, client, { includeLocationOptions = false } = {}) {
  const fechaDesde = normalizeDateFilter(req.query?.fecha_desde);
  const fechaHasta = normalizeDateFilter(req.query?.fecha_hasta);
  const estadoMulta = normalizeFineStateFilter(req.query?.estado_multa);
  const facultadFiltro = normalizeIdFilter(req.query?.facultad_id);
  const dependenciaFiltro = normalizeIdFilter(req.query?.dependencia_id);
  const ualFiltro = normalizeIdFilter(req.query?.ual_id);

  if ([facultadFiltro, dependenciaFiltro, ualFiltro].includes('INVALID')) {
    return {
      error: {
        message: 'Filtro de ubicación inválido.',
        message2: 'Selecciona una facultad, dependencia o UAL válida.',
      },
    };
  }

  if (estadoMulta === 'INVALID') {
    return {
      error: {
        message: 'Filtro de estado inválido.',
        message2: 'Selecciona un estado de sanción válido.',
      },
    };
  }

  if (fechaDesde === 'INVALID' || fechaHasta === 'INVALID') {
    return {
      error: {
        message: 'Filtro de fecha inválido.',
        message2: 'Usa el formato YYYY-MM-DD para fecha desde y fecha hasta.',
      },
    };
  }

  if (fechaDesde && fechaHasta && fechaDesde > fechaHasta) {
    return {
      error: {
        message: 'Rango de fechas inválido.',
        message2: 'La fecha inicial no puede ser mayor que la fecha final.',
      },
    };
  }

  const conditions = [];
  const params = [];
  const nextParam = (value) => {
    params.push(value);
    return `$${params.length}`;
  };

  const userType = String(req.session?.user?.tipo || '').toLowerCase();
  const isGlobalViewer = isGlobalSanctionsViewer(req.session?.user);
  let optionsScopeCondition = '';
  let optionsScopeParams = [];

  if (userType === 'coordinador' && !isGlobalViewer) {
    const scope = await resolveCoordinatorAuthorizationScope(client, getSessionDocument(req));

    if (!scope.coordinatorDocument || !hasCoordinatorScope(scope)) {
      return {
        error: {
          message: '¡Acceso denegado!',
          message2: 'El coordinador no tiene UALs, dependencias ni facultades asociadas.',
        },
      };
    }

    const scopeFilter = buildMultaScopeFilter(scope, params.length + 1);
    params.push(scopeFilter.value);
    conditions.push(scopeFilter.sql);
    optionsScopeCondition = buildMultaScopeFilter(scope, 1).sql;
    optionsScopeParams = [scopeFilter.value];
  } else if (userType === 'laboratorista' && !isGlobalViewer) {
    const laboratoristaDocument = await resolveLaboratoristaDocument(
      client,
      getSessionDocument(req)
    );

    if (!laboratoristaDocument) {
      return {
        error: {
          message: '¡Acceso denegado!',
          message2: 'No se encontró un laboratorista asociado a la sesión activa.',
        },
      };
    }

    conditions.push(
      `EXISTS (
        SELECT 1
        FROM laboratorista_ual lu
        WHERE lu.laboratorista_documento_id = ${nextParam(laboratoristaDocument)}
          AND lu.ual_id = m.ual_id
      )`
    );
    optionsScopeCondition = `EXISTS (
        SELECT 1
        FROM laboratorista_ual lu
        WHERE lu.laboratorista_documento_id = $1
          AND lu.ual_id = u.ual_id
      )`;
    optionsScopeParams = [laboratoristaDocument];
  }

  const needsLocationOptions =
    includeLocationOptions || Boolean(facultadFiltro || dependenciaFiltro || ualFiltro);
  const locationOptions = needsLocationOptions
    ? await fetchLocationFilterOptions(client, optionsScopeCondition, optionsScopeParams)
    : { facultades: [], dependencias: [], uals: [] };
  const filterAccess = {
    facultad: isGlobalViewer,
    dependencia: isGlobalViewer || userType === 'coordinador',
    ual: true,
  };
  const hasOption = (list, id) => list.some((item) => item.id === id);

  if (
    (facultadFiltro &&
      (!filterAccess.facultad || !hasOption(locationOptions.facultades, facultadFiltro))) ||
    (dependenciaFiltro &&
      (!filterAccess.dependencia || !hasOption(locationOptions.dependencias, dependenciaFiltro))) ||
    (ualFiltro && !hasOption(locationOptions.uals, ualFiltro))
  ) {
    return {
      error: {
        message: 'Filtro de ubicación no permitido.',
        message2: 'La facultad, dependencia o UAL seleccionada está fuera de tu alcance.',
      },
    };
  }

  if (facultadFiltro) {
    const facultadParam = nextParam(facultadFiltro);
    conditions.push(
      `u.facultad_id IN (
        SELECT dependencia_facultad_id
        FROM dependencia_facultad
        WHERE dependencia_facultad_id = ${facultadParam}::int
           OR padre_id = ${facultadParam}::int
      )`
    );
  }

  if (dependenciaFiltro) {
    conditions.push(`u.facultad_id = ${nextParam(dependenciaFiltro)}::int`);
  }

  if (ualFiltro) {
    conditions.push(`m.ual_id = ${nextParam(ualFiltro)}::int`);
  }

  if (fechaDesde) {
    conditions.push(`m.fecha_multa >= ${nextParam(fechaDesde)}::date`);
  }

  if (fechaHasta) {
    conditions.push(`m.fecha_multa <= ${nextParam(fechaHasta)}::date`);
  }

  if (estadoMulta) {
    conditions.push(`m.con_estado_multa = ${nextParam(estadoMulta)}`);
  }

  return {
    filters: {
      fecha_desde: fechaDesde || '',
      fecha_hasta: fechaHasta || '',
      estado_multa: estadoMulta || '',
      facultad_id: facultadFiltro || '',
      dependencia_id: dependenciaFiltro || '',
      ual_id: ualFiltro || '',
    },
    filterAccess,
    locationOptions,
    conditions,
    params,
  };
}

async function queryMultasRows(client, conditions, params) {
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await client.query(
    `
      SELECT
        m.id,
        m.cat_multa,
        l.nombre AS nombre_laboratorista,
        l.documento AS cc_laboratorista,
        COALESCE(pe.documento, pd.documento, us.documento) AS documento_sancionado,
        COALESCE(pe.nombre, pd.nombre, us.nombre, '') AS nombre_sancionado,
        COALESCE(pe.codigo::text, us.codigo::text, '') AS codigo_sancionado,
        CASE WHEN pd.usuario_id IS NOT NULL THEN 'docente' ELSE 'estudiante' END AS tipo_sancionado,
        u.nombre AS ual,
        COALESCE(facultad.nombre, unidad.nombre) AS laboratorio_facultad,
        CASE WHEN unidad.padre_id IS NULL THEN NULL ELSE unidad.nombre END AS laboratorio_dependencia,
        m.ual_id,
        u.facultad_id,
        TO_CHAR(m.fecha_multa, 'YYYY-MM-DD') AS fecha_multa_formateada,
        m.con_estado_multa,
        m.obs_multa,
        m.tipo_sancion,
        to_jsonb(m)->>'sga_deuda_id' AS legacy_sga_deuda_id,
        to_jsonb(m)->>'sga_deuda_estado' AS legacy_sga_deuda_estado,
        to_jsonb(m)->>'periodo' AS legacy_periodo
      FROM multa m
      INNER JOIN ual u ON u.ual_id = m.ual_id
      LEFT JOIN dependencia_facultad unidad ON unidad.dependencia_facultad_id = u.facultad_id
      LEFT JOIN dependencia_facultad facultad ON facultad.dependencia_facultad_id = unidad.padre_id
      LEFT JOIN laboratorista l ON l.documento = m.laboratorista_documento_id
      LEFT JOIN usuario us ON us.id = m.usuario_sancionado_id
      LEFT JOIN perfil_estudiante pe ON pe.usuario_id = m.usuario_sancionado_id
      LEFT JOIN perfil_docente pd ON pd.usuario_id = m.usuario_sancionado_id
      ${whereClause}
      ORDER BY m.fecha_multa DESC NULLS LAST, m.id DESC
    `,
    params
  );

  return result.rows.map((row) => {
    const metadata = getSanctionReceiptMetadata(row);
    const sanction = { ...row };
    delete sanction.legacy_sga_deuda_id;
    delete sanction.legacy_sga_deuda_estado;
    delete sanction.legacy_periodo;

    return {
      ...sanction,
      sga_deuda_id: metadata.deudaId,
      sga_deuda_estado: metadata.estado,
      periodo: metadata.periodo,
    };
  });
}

// Una sanción activa de estudiante puede crear una deuda o reactivar una deuda inactiva.
function isReceiptBlockEligible(row) {
  const metadata = getSanctionReceiptMetadata(row);
  return (
    String(row?.con_estado_multa || '').toUpperCase() === 'ACTIVA' &&
    row?.tipo_sancionado === 'estudiante' &&
    !metadata.pending &&
    (!metadata.deudaId || metadata.estado === SGA_DEBT_INACTIVE_STATE)
  );
}

function canStartReceiptBlock(row) {
  const metadata = getSanctionReceiptMetadata(row);
  return isReceiptBlockEligible(row) && !metadata.deudaId;
}

function canDeferSanction(row) {
  const metadata = getSanctionReceiptMetadata(row);
  const canDeferLinkedDebt =
    !metadata.deudaId ||
    ([1, 2, 3].includes(Number(metadata.periodo)) && metadata.estado !== SGA_DEBT_SETTLED_STATE);

  return (
    String(row?.con_estado_multa || '').toUpperCase() === 'ACTIVA' &&
    !metadata.pending &&
    canDeferLinkedDebt
  );
}

function getReceiptBlockIneligibleMessage(row) {
  const metadata = getSanctionReceiptMetadata(row);
  if (String(row?.con_estado_multa || '').toUpperCase() !== 'ACTIVA') {
    return 'Solo las sanciones activas pueden generar bloqueo de recibo de pago.';
  }
  if (row?.tipo_sancionado !== 'estudiante') {
    return 'Solo las sanciones de estudiantes pueden generar bloqueo de recibo de pago en SGA.';
  }
  if (metadata.pending) {
    return 'La actualización de la deuda SGA está pendiente de verificación.';
  }
  if (metadata.estado === SGA_DEBT_SETTLED_STATE) {
    return 'La deuda ya fue saldada en SGA y no se puede reactivar.';
  }
  if (metadata.estado === SGA_DEBT_ACTIVE_STATE) {
    return 'El recibo de pago ya está bloqueado en SGA.';
  }
  return 'La sanción ya tiene un bloqueo de recibo de pago generado.';
}

function isReceiptSettled(row) {
  return getSanctionReceiptMetadata(row).estado === SGA_DEBT_SETTLED_STATE;
}

function isReceiptInactivateEligible(row) {
  const metadata = getSanctionReceiptMetadata(row);
  return (
    Boolean(metadata.deudaId) &&
    metadata.estado === SGA_DEBT_ACTIVE_STATE &&
    row?.tipo_sancionado === 'estudiante'
  );
}

function isReceiptSettlementEligible(row) {
  const metadata = getSanctionReceiptMetadata(row);
  return (
    Boolean(metadata.deudaId) &&
    [SGA_DEBT_ACTIVE_STATE, SGA_DEBT_INACTIVE_STATE].includes(metadata.estado) &&
    row?.tipo_sancionado === 'estudiante'
  );
}

function getReceiptInactivateIneligibleMessage(row) {
  const metadata = getSanctionReceiptMetadata(row);
  if (!metadata.deudaId) {
    return 'La sanción no tiene un bloqueo de recibo de pago generado.';
  }
  if (isReceiptSettled(row)) {
    return 'La deuda ya fue saldada en SGA; no se puede volver a desbloquear.';
  }
  if (metadata.estado === SGA_DEBT_INACTIVE_STATE) {
    return 'El bloqueo de recibo de pago ya está inactivo en SGA.';
  }
  return 'Solo las sanciones de estudiantes pueden desbloquear el recibo de pago en SGA.';
}

function getReceiptSettlementIneligibleMessage(row) {
  const metadata = getSanctionReceiptMetadata(row);
  if (!metadata.deudaId) {
    return 'La sanción no tiene una deuda SGA vinculada para saldar.';
  }
  if (isReceiptSettled(row)) {
    return 'La deuda ya fue saldada en SGA.';
  }
  return 'Solo las sanciones de estudiantes pueden saldar deudas en SGA.';
}

async function failUnlinkedCreatedDebt(
  client,
  row,
  deudaId,
  periodo,
  pendingObservation,
  cause,
  runStep = async (_label, operation) => operation()
) {
  let inactivationError = null;
  try {
    await runStep('Recuperación: inactivar la deuda creada en SGA', () =>
      sgaDebtService.updateStudentDebtState({
        deudaId,
        codigo: row.codigo_sancionado,
        fechaSancion: row.fecha_multa_formateada,
        periodo,
        estado: SGA_DEBT_INACTIVE_STATE,
      })
    );
  } catch (error) {
    inactivationError = error;
  }

  let recoveryError = null;
  try {
    await runStep('Recuperación: vincular la deuda para verificación', async () => {
      const recoveryObservation = serializeSanctionObservation(row.obs_multa, {
        periodo,
        deudaId,
        estado: inactivationError ? 'pending' : SGA_DEBT_INACTIVE_STATE,
      });
      const recovery = await client.query(
        `
          UPDATE multa
             SET obs_multa = $1,
                 fecha_modificacion = CURRENT_TIMESTAMP
           WHERE id = $2
             AND obs_multa IS NOT DISTINCT FROM $3
        `,
        [recoveryObservation, row.id, pendingObservation]
      );
      if (!recovery.rowCount) {
        throw new Error('No fue posible guardar el identificador de la deuda SGA.');
      }
    });
  } catch (error) {
    recoveryError = error;
  }

  const causes = [cause, ...(inactivationError ? [inactivationError] : [])];
  if (recoveryError) {
    const error = new AggregateError(
      [...causes, recoveryError],
      'La deuda SGA se creó, pero no pudo vincularse ni verificarse; requiere revisión manual.'
    );
    error.code = 'RECEIPT_RECOVERY_REQUIRED';
    throw error;
  }
  if (inactivationError) {
    const error = new AggregateError(
      causes,
      'La deuda SGA se creó y quedó vinculada como pendiente de verificación; su estado requiere revisión manual.'
    );
    error.code = 'RECEIPT_RECOVERY_REQUIRED';
    throw error;
  }

  const error = new Error(
    'La deuda SGA se creó, pero no se pudo activar el bloqueo localmente. Se inactivó y quedó vinculada para que pueda reactivarse.',
    { cause }
  );
  error.code = 'RECEIPT_RECOVERY_REQUIRED';
  throw error;
}

// Crea una deuda nueva o reactiva la deuda SGA ya asociada a la sanción.
async function blockReceiptForSanction(
  client,
  row,
  runStep = async (_label, operation) => operation(),
  setAdminRequest = null
) {
  const metadata = getSanctionReceiptMetadata(row);
  const periodo = await runStep('Calcular el período SGA desde la fecha de sanción', () => {
    return getSgaPeriodFromSanctionDate(row.fecha_multa_formateada || row.fecha_multa);
  });
  if (metadata.deudaId) {
    const result = await runStep('Reactivar la deuda existente en SGA', () =>
      setReceiptActiveForSanction(
        client,
        {
          ...row,
          periodo,
          obs_multa: row.obs_multa,
          legacy_sga_deuda_id: metadata.deudaId,
          // The legacy local column used 4 as a paid marker; the SGA state stays in obs_multa.
          legacy_sga_deuda_estado: metadata.estado === '5' ? '4' : metadata.estado,
        },
        periodo
      )
    );
    return { deudaId: result.deudaId, linked: true, reactivated: true };
  }

  const payload = await runStep('Preparar los datos de la deuda para SGA', () =>
    sgaDebtService.buildDebtRegistrationPayload({
      codigo: row.codigo_sancionado,
      documento: row.documento_sancionado,
      nombre: row.nombre_sancionado,
      observacion: stripSanctionObservationMetadata(row.obs_multa),
      fecha: row.fecha_multa_formateada,
      periodo,
    })
  );
  const pendingObservation = await runStep('Preparar la reserva local de la operación', () =>
    serializeSanctionObservation(row.obs_multa, {
      periodo,
      estado: 'pending',
    })
  );
  await runStep('Reservar la sanción en MILab para evitar duplicados', async () => {
    const reservation = await client.query(
      `
        UPDATE multa
           SET obs_multa = $1,
               fecha_modificacion = CURRENT_TIMESTAMP
         WHERE id = $2
           AND obs_multa IS NOT DISTINCT FROM $3
      `,
      [pendingObservation, row.id, row.obs_multa]
    );
    if (!reservation.rowCount) {
      const error = new Error('La sanción cambió antes de crear la deuda SGA. Vuelve a consultar.');
      error.code = 'RECEIPT_CONFLICT';
      throw error;
    }
  });

  let registrationRequest;
  if (typeof sgaDebtService.buildDebtRegistrationRequest === 'function') {
    registrationRequest = await runStep('Preparar endpoint y payload de OATI', () =>
      sgaDebtService.buildDebtRegistrationRequest(payload)
    );
    setAdminRequest?.(registrationRequest);
  }

  const deudaId = await runStep('Crear la deuda en el servicio SGA', () =>
    sgaDebtService.registerStudentDebt(payload, registrationRequest)
  );
  let storedObservation;
  try {
    storedObservation = await runStep('Preparar el vínculo de la deuda con la sanción', () =>
      serializeSanctionObservation(row.obs_multa, {
        periodo,
        deudaId,
        estado: SGA_DEBT_ACTIVE_STATE,
      })
    );
    await runStep('Guardar el ID y estado de SGA en la sanción', async () => {
      const result = await client.query(
        `
          UPDATE multa
             SET obs_multa = $1,
                 fecha_modificacion = CURRENT_TIMESTAMP
           WHERE id = $2
             AND obs_multa IS NOT DISTINCT FROM $3
        `,
        [storedObservation, row.id, pendingObservation]
      );
      if (!result.rowCount) {
        throw new Error('La sanción cambió mientras se vinculaba la deuda SGA.');
      }
      return result;
    });
  } catch (error) {
    return failUnlinkedCreatedDebt(
      client,
      row,
      deudaId,
      periodo,
      pendingObservation,
      error,
      runStep
    );
  }

  return { deudaId, linked: true };
}

async function addLaboratoristaActions(client, rows, req) {
  const userType = String(req.session?.user?.tipo || '').toLowerCase();
  if (userType !== 'laboratorista') {
    const readOnly = userType === 'coordinador_general' || userType === 'coordinador general';
    return rows.map((row) => ({
      ...row,
      canEdit:
        !readOnly &&
        String(row.con_estado_multa || '').toUpperCase() === 'ACTIVA' &&
        !getSanctionReceiptMetadata(row).pending,
      canAplazar: !readOnly && canDeferSanction(row),
      canBloquearRecibo: !readOnly && canStartReceiptBlock(row),
      canInactivarRecibo: !readOnly && isReceiptInactivateEligible(row),
    }));
  }

  const facultyIds = [
    ...new Set(rows.map((row) => Number(row.facultad_id)).filter((id) => Number.isFinite(id))),
  ];
  if (facultyIds.length === 0) {
    return rows.map((row) => ({
      ...row,
      canBloquearRecibo: canStartReceiptBlock(row),
      canInactivarRecibo: isReceiptInactivateEligible(row),
    }));
  }

  const configResult = await client.query(
    `SELECT unidad.dependencia_facultad_id AS requested_id, cfm.*
     FROM dependencia_facultad unidad
     LEFT JOIN config_facultad_multas cfm
       ON cfm.facultad_id = COALESCE(unidad.padre_id, unidad.dependencia_facultad_id)
     WHERE unidad.dependencia_facultad_id = ANY($1::int[])`,
    [facultyIds]
  );
  const configMap = new Map(
    configResult.rows.map((config) => [Number(config.requested_id), config])
  );

  return rows.map((row) => {
    const state = String(row.con_estado_multa || '').toUpperCase();
    const config = configMap.get(Number(row.facultad_id));
    const receiptMetadata = getSanctionReceiptMetadata(row);

    return {
      ...row,
      // Antes las acciones directas dependían de flags configurados por facultad:
      // canActivate: state === 'PENDIENTE' && config?.permite_crear_multas_activas_directas === true,
      // canSaldar: state === 'POR SALDAR' && config?.permite_saldar_multas_directas === true,
      // canRemove: state === 'ACTIVA' && config?.permite_saldar_multas_directas === true,
      canActivate: state === 'PENDIENTE',
      canSaldar: state === 'POR SALDAR',
      canAplazar: canDeferSanction(row),
      canReactivar:
        state === 'APLAZADA' &&
        (config?.permite_crear_multas_activas_directas === true ||
          config?.permite_saldar_multas_directas === true),
      canRemove: state === 'ACTIVA' && !receiptMetadata.pending,
      canEdit: state === 'ACTIVA' && !receiptMetadata.pending,
      canBloquearRecibo: canStartReceiptBlock(row),
      canInactivarRecibo: isReceiptInactivateEligible(row),
    };
  });
}

router.get('/resolve_name', requireMultasAccess, async (req, res) => {
  const documento = String(req.query.documento || '').trim();

  if (!documento) {
    return res.json({ ok: false, nombre: '' });
  }

  try {
    const nombre = await resolveOatiName(documento);
    return res.json({ ok: true, nombre: nombre || '' });
  } catch (error) {
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error resolviendo nombre OATI:', error);
    return res.status(500).json({ ok: false, nombre: '' });
  }
});

router.get(
  '/:multaId/reclamaciones',
  requireJsonRoles(['admin', 'laboratorista', 'coordinador']),
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const multaId = Number(req.params.multaId);
    if (!Number.isSafeInteger(multaId) || multaId <= 0) {
      return res.status(400).json({ ok: false, message: 'El ID de la sanción no es válido.' });
    }
    let client;
    try {
      client = await pool.connect();
      const context = await buildMultasQueryContext(req, client);
      if (context.error)
        return res.status(403).json({ ok: false, message: context.error.message2 });
      const sanctions = await queryMultasRows(
        client,
        [...context.conditions, `m.id = $${context.params.length + 1}`],
        [...context.params, multaId]
      );
      if (!sanctions.length)
        return res
          .status(404)
          .json({ ok: false, message: 'La sanción no existe o está fuera de tu alcance.' });
      const history = await fetchSanctionClaimHistory(client, multaId);
      return res.json({ ok: true, history });
    } catch (error) {
      console.error('Error consultando historial de reclamación:', error);
      return res
        .status(500)
        .json({ ok: false, message: 'No fue posible consultar el historial de reclamación.' });
    } finally {
      if (client) client.release();
    }
  }
);

router.get('/:multaId/sga-multas', requireMultasAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const multaId = Number(req.params.multaId);
  if (!Number.isInteger(multaId) || multaId <= 0) {
    return res.status(400).json({ ok: false, message: 'El ID de la sanción no es válido.' });
  }

  if (!sgaDebtService.isConfigured()) {
    return res.json({ ok: true, configured: false, supported: true, multas: [] });
  }

  let client;
  try {
    client = await pool.connect();
    const queryContext = await buildMultasQueryContext(req, client);
    if (queryContext.error) {
      client.release();
      return res.status(403).json({
        ok: false,
        message: queryContext.error.message2 || queryContext.error.message,
      });
    }

    const idParameter = `$${queryContext.params.length + 1}`;
    const rows = await queryMultasRows(
      client,
      [...queryContext.conditions, `m.id = ${idParameter}`],
      [...queryContext.params, multaId]
    );
    client.release();
    client = null;

    const sanction = rows[0];
    if (!sanction) {
      return res
        .status(404)
        .json({ ok: false, message: 'La sanción no existe o está fuera de tu alcance.' });
    }

    if (sanction.tipo_sancionado !== 'estudiante') {
      return res.json({ ok: true, configured: true, supported: false, multas: [] });
    }

    const sgaResult = await sgaDebtService.queryStudent({
      codigo: sanction.codigo_sancionado,
      documento: sanction.documento_sancionado,
    });
    return res.json({
      ok: true,
      configured: true,
      supported: true,
      status: sgaResult.status,
      codes: sgaResult.codes,
      summary: {
        nonLaboratoryCount: sgaResult.nonLaboratoryCount,
        unclassifiedCount: sgaResult.unclassifiedCount,
      },
      message: sgaResult.message,
      multas: sgaResult.debts,
    });
  } catch (error) {
    if (client) client.release();
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error consultando multas SGA desde el detalle de sanción:', error);
    return res.status(502).json({
      ok: false,
      message: 'No fue posible consultar las multas del estudiante en SGA.',
    });
  }
});

// POST: genera el bloqueo de recibo de pago en SGA para varias sanciones activas.
router.post(
  '/bloquear-recibo-masivo',
  requireReceiptBlockAccess,
  requireReceiptBlockEnabled,
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawIds = Array.isArray(req.body?.multa_ids) ? req.body.multa_ids : [];
    const multaIds = [
      ...new Set(
        rawIds.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
      ),
    ];

    if (!multaIds.length) {
      return res
        .status(400)
        .json({ ok: false, message: 'Selecciona al menos una sanción activa.' });
    }
    if (multaIds.length > MAX_BULK_RECEIPT_BLOCK) {
      return res.status(400).json({
        ok: false,
        message: `Puedes bloquear hasta ${MAX_BULK_RECEIPT_BLOCK} sanciones a la vez.`,
      });
    }
    if (!sgaDebtService.isConfigured()) {
      return res
        .status(503)
        .json({ ok: false, message: 'El servicio SGA no está configurado en este ambiente.' });
    }

    let client;
    try {
      client = await pool.connect();
      const queryContext = await buildMultasQueryContext(req, client);
      if (queryContext.error) {
        client.release();
        return res.status(403).json({
          ok: false,
          message: queryContext.error.message2 || queryContext.error.message,
        });
      }

      const idsParameter = `$${queryContext.params.length + 1}`;
      const rows = await queryMultasRows(
        client,
        [...queryContext.conditions, `m.id = ANY(${idsParameter}::int[])`],
        [...queryContext.params, multaIds]
      );
      const rowsById = new Map(rows.map((row) => [Number(row.id), row]));

      const results = [];
      for (const multaId of multaIds) {
        const sanction = rowsById.get(multaId);
        if (!sanction) {
          results.push({
            multa_id: multaId,
            ok: false,
            message: 'La sanción no existe o está fuera de tu alcance.',
          });
          continue;
        }
        if (!isReceiptBlockEligible(sanction)) {
          results.push({
            multa_id: multaId,
            ok: false,
            message: getReceiptBlockIneligibleMessage(sanction),
          });
          continue;
        }

        try {
          const { deudaId, reactivated } = await blockReceiptForSanction(client, sanction);
          results.push({ multa_id: multaId, ok: true, sga_deuda_id: deudaId, reactivated });
        } catch (error) {
          if (error?.code === 'OATI_UNAVAILABLE') {
            results.push({
              multa_id: multaId,
              ok: false,
              message: 'Los servicios SGA no están disponibles temporalmente.',
            });
          } else if (error?.code === 'RECEIPT_CONFLICT') {
            results.push({ multa_id: multaId, ok: false, message: error.message });
          } else if (error?.code === 'RECEIPT_RECOVERY_REQUIRED') {
            console.error(`Requiere verificación la deuda SGA de la sanción ${multaId}:`, error);
            results.push({ multa_id: multaId, ok: false, message: error.message });
          } else {
            console.error(`Error generando bloqueo SGA para la sanción ${multaId}:`, error);
            results.push({
              multa_id: multaId,
              ok: false,
              message: 'No fue posible generar el bloqueo de recibo de pago en SGA.',
            });
          }
        }
      }

      const applied = results.filter((result) => result.ok);
      if (applied.length) {
        await client.query(
          `INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)`,
          [
            req.session?.user?.tipo || '',
            toNumericOrNull(getSessionDocument(req)),
            'Bloqueo de recibo de pago SGA masivo',
            `${applied.length} sanciones`,
          ]
        );
      }

      client.release();
      client = null;

      return res.json({
        ok: true,
        total: multaIds.length,
        applied: applied.length,
        failed: results.length - applied.length,
        results,
      });
    } catch (error) {
      if (client) client.release();
      if (error?.code === 'OATI_UNAVAILABLE') {
        return respondOatiUnavailable(req, res);
      }
      console.error('Error generando bloqueo de recibo de pago SGA masivo:', error);
      return res.status(502).json({
        ok: false,
        message: 'No fue posible generar los bloqueos de recibo de pago en SGA.',
      });
    }
  }
);

// POST: genera el bloqueo de recibo de pago en SGA para una sanción activa.
router.post(
  '/:multaId/bloquear-recibo',
  requireReceiptBlockAccess,
  requireReceiptBlockEnabled,
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const progress = createReceiptProgress(req);
    const multaId = Number(req.params.multaId);
    if (!Number.isInteger(multaId) || multaId <= 0) {
      progress.add('Validar identificador de la sanción', 'failed');
      return res
        .status(400)
        .json(progress.attach({ ok: false, message: 'El ID de la sanción no es válido.' }));
    }
    progress.add('Validar identificador de la sanción', 'completed');
    if (!sgaDebtService.isConfigured()) {
      progress.add('Verificar configuración del servicio SGA', 'failed');
      return res.status(503).json(
        progress.attach({
          ok: false,
          message: 'El servicio SGA no está configurado en este ambiente.',
        })
      );
    }
    progress.add('Verificar configuración del servicio SGA', 'completed');

    let client;
    try {
      client = await progress.run('Conectar con la base de datos de MILab', () => pool.connect());
      const queryContext = await progress.run('Resolver el alcance de acceso del usuario', () =>
        buildMultasQueryContext(req, client)
      );
      if (queryContext.error) {
        progress.add('Validar el alcance de la sanción', 'failed');
        client.release();
        client = null;
        return res.status(403).json({
          ...progress.attach({
            ok: false,
            message: queryContext.error.message2 || queryContext.error.message,
          }),
        });
      }

      const idParameter = `$${queryContext.params.length + 1}`;
      const rows = await progress.run('Consultar la sanción en MILab', () =>
        queryMultasRows(
          client,
          [...queryContext.conditions, `m.id = ${idParameter}`],
          [...queryContext.params, multaId]
        )
      );
      const sanction = rows[0];

      if (!sanction) {
        progress.add('Verificar que la sanción exista y esté dentro del alcance', 'failed');
        client.release();
        client = null;
        return res.status(404).json(
          progress.attach({
            ok: false,
            message: 'La sanción no existe o está fuera de tu alcance.',
          })
        );
      }
      progress.add('Verificar que la sanción exista y esté dentro del alcance', 'completed');
      if (!isReceiptBlockEligible(sanction)) {
        progress.add('Validar estado y elegibilidad de la sanción', 'failed');
        client.release();
        client = null;
        return res.status(409).json(
          progress.attach({
            ok: false,
            message: getReceiptBlockIneligibleMessage(sanction),
          })
        );
      }
      progress.add('Validar estado y elegibilidad de la sanción', 'completed');

      const { deudaId, linked, reactivated } = await blockReceiptForSanction(
        client,
        sanction,
        progress.run,
        progress.setRequest
      );

      await progress.run('Registrar la operación en la auditoría de MILab', () =>
        client.query(
          `INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)`,
          [
            req.session?.user?.tipo || '',
            toNumericOrNull(getSessionDocument(req)),
            reactivated ? 'Reactivación de recibo de pago SGA' : 'Bloqueo de recibo de pago SGA',
            sanction.documento_sancionado || String(multaId),
          ]
        )
      );

      await progress.run('Cerrar la conexión con MILab', () => client.release());
      client = null;
      progress.add('Bloqueo de recibo completado', 'completed');

      return res.json(
        progress.attach({ ok: true, multa_id: multaId, sga_deuda_id: deudaId, linked, reactivated })
      );
    } catch (error) {
      if (client) client.release();
      if (error?.code === 'OATI_UNAVAILABLE') {
        progress.add('Comunicación con los servicios académicos y SGA', 'failed');
        res.setHeader('X-Oati-Unavailable', '1');
        console.error('Servicios OATI no disponibles al crear deuda SGA:', {
          requestId: req.requestId || null,
          causeCode: error.cause?.code || null,
          upstreamStatus: error.cause?.response?.status || null,
          path: req.originalUrl,
        });
        return res.status(503).json(
          addReceiptOatiAdminDetails(
            req,
            progress.attach({
              ok: false,
              code: 'OATI_UNAVAILABLE',
              message: 'Servicios académicos no disponibles',
              message2: 'No hay servicios OATI disponibles en este momento. Inténtalo más tarde.',
              refreshAfterClose: true,
            }),
            error,
            503
          )
        );
      }
      if (error?.code === 'RECEIPT_CONFLICT') {
        return res.status(409).json(progress.attach({ ok: false, message: error.message }));
      }
      if (error?.code === 'RECEIPT_RECOVERY_REQUIRED') {
        console.error('Requiere verificación la deuda SGA creada:', error);
        const payload = enrichErrorPayloadForAdmin(
          req,
          progress.attach({ ok: false, status: 502, message: error.message }),
          error
        );
        delete payload.status;
        return res.status(502).json(payload);
      }
      console.error('Error generando bloqueo de recibo de pago SGA:', error);
      const payload = enrichErrorPayloadForAdmin(
        req,
        progress.attach({
          ok: false,
          status: 502,
          message: 'No fue posible generar el bloqueo de recibo de pago en SGA.',
        }),
        error
      );
      delete payload.status;
      return res.status(502).json(payload);
    }
  }
);

router.post('/:multaId/revisar-recibo-pendiente', requireReceiptBlockAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAdminReceiptDebugRequest(req)) {
    return res.status(403).json({
      ok: false,
      message: 'Solo un administrador puede verificar una reserva pendiente de SGA.',
    });
  }

  const progress = createReceiptProgress(req);
  const multaId = Number(req.params.multaId);
  if (!Number.isSafeInteger(multaId) || multaId <= 0) {
    progress.add('Validar identificador de la sanción', 'failed');
    return res
      .status(400)
      .json(progress.attach({ ok: false, message: 'El ID de la sanción no es válido.' }));
  }
  progress.add('Validar identificador de la sanción', 'completed');
  if (!sgaDebtService.isConfigured()) {
    progress.add('Verificar configuración del servicio SGA', 'failed');
    return res.status(503).json(
      progress.attach({
        ok: false,
        message: 'El servicio SGA no está configurado en este ambiente.',
      })
    );
  }
  progress.add('Verificar configuración del servicio SGA', 'completed');

  let client;
  try {
    client = await progress.run('Conectar con la base de datos de MILab', () => pool.connect());
    const queryContext = await progress.run('Resolver el alcance de acceso del administrador', () =>
      buildMultasQueryContext(req, client)
    );
    if (queryContext.error) {
      progress.add('Validar el alcance de la sanción', 'failed');
      client.release();
      client = null;
      return res.status(403).json(
        progress.attach({
          ok: false,
          message: queryContext.error.message2 || queryContext.error.message,
        })
      );
    }

    const idParameter = `$${queryContext.params.length + 1}`;
    const rows = await progress.run('Consultar la sanción pendiente en MILab', () =>
      queryMultasRows(
        client,
        [...queryContext.conditions, `m.id = ${idParameter}`],
        [...queryContext.params, multaId]
      )
    );
    const sanction = rows[0];
    if (!sanction) {
      progress.add('Verificar que la sanción exista y esté dentro del alcance', 'failed');
      client.release();
      client = null;
      return res.status(404).json(
        progress.attach({
          ok: false,
          message: 'La sanción no existe o está fuera de tu alcance.',
        })
      );
    }
    progress.add('Verificar que la sanción exista y esté dentro del alcance', 'completed');

    const metadata = getSanctionReceiptMetadata(sanction);
    if (!metadata.pending) {
      progress.add('Confirmar reserva pendiente en MILab', 'failed');
      client.release();
      client = null;
      return res.status(409).json(
        progress.attach({
          ok: false,
          message: 'La sanción ya no tiene una reserva pendiente de verificación.',
        })
      );
    }
    if (!metadata.periodo || !/^\d+$/.test(String(sanction.codigo_sancionado || ''))) {
      progress.add('Validar período y código del estudiante', 'failed');
      client.release();
      client = null;
      return res.status(409).json(
        progress.attach({
          ok: false,
          message: 'No se puede verificar la deuda: falta el período o el código del estudiante.',
        })
      );
    }
    progress.add('Confirmar reserva pendiente y validar sus datos', 'completed');

    const debts = await progress.run('Consultar deudas actuales del estudiante en SGA', () =>
      sgaDebtService.fetchDebtsByStudentCode(String(sanction.codigo_sancionado).trim())
    );
    const { valid, matchingDebts, structuralCandidates } = findMatchingPendingReceiptDebts(
      sanction,
      metadata,
      debts
    );
    if (!valid) {
      progress.add('Comparar la deuda con la sanción pendiente', 'failed');
      client.release();
      client = null;
      return res.status(409).json(
        progress.attach({
          ok: false,
          message: 'No se pudieron validar los datos de la sanción para compararlos con SGA.',
        })
      );
    }
    if (matchingDebts.length > 1 || (structuralCandidates.length && !matchingDebts.length)) {
      progress.add('Resolver coincidencias de deuda en SGA', 'failed');
      client.release();
      client = null;
      return res.status(409).json(
        progress.attach({
          ok: false,
          message:
            'SGA devolvió coincidencias que no se pueden vincular de forma segura. La reserva se mantiene para revisión manual.',
        })
      );
    }

    let updatedObservation;
    let deudaId = null;
    let estado = null;
    let reservationCleared = false;
    if (matchingDebts.length === 1) {
      const debt = matchingDebts[0];
      deudaId = String(debt.DEU_ID || '').trim();
      estado = String(debt.DEU_ESTADO ?? '').trim();
      if (!/^\d{1,50}$/.test(deudaId) || !['1', '2', '3', '4', '5'].includes(estado)) {
        progress.add('Validar ID y estado de la deuda encontrada', 'failed');
        client.release();
        client = null;
        return res.status(409).json(
          progress.attach({
            ok: false,
            message:
              'Se encontró una deuda, pero sus datos no permiten vincularla automáticamente. La reserva se mantiene para revisión manual.',
          })
        );
      }
      updatedObservation = serializeSanctionObservation(sanction.obs_multa, {
        periodo: metadata.periodo,
        deudaId,
        estado,
      });
      progress.add('Vincular la deuda encontrada en SGA', 'completed');
    } else {
      updatedObservation = serializeSanctionObservation(sanction.obs_multa, {
        periodo: metadata.periodo,
      });
      reservationCleared = true;
      progress.add('Confirmar que no existe una deuda compatible en SGA', 'completed');
    }

    await progress.run('Actualizar la reserva en MILab', async () => {
      const result = await client.query(
        `
          UPDATE multa
             SET obs_multa = $1,
                 fecha_modificacion = CURRENT_TIMESTAMP
           WHERE id = $2
             AND obs_multa IS NOT DISTINCT FROM $3
        `,
        [updatedObservation, multaId, sanction.obs_multa]
      );
      if (!result.rowCount) {
        const error = new Error('La sanción cambió durante la verificación. Vuelve a consultar.');
        error.code = 'RECEIPT_CONFLICT';
        throw error;
      }
    });
    await progress.run('Registrar la reconciliación en la auditoría de MILAB', () =>
      client.query(`INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)`, [
        req.session?.user?.tipo || '',
        toNumericOrNull(getSessionDocument(req)),
        reservationCleared
          ? 'Liberación de reserva pendiente de recibo SGA'
          : 'Vinculación recuperada de deuda SGA',
        sanction.documento_sancionado || String(multaId),
      ])
    );
    await progress.run('Cerrar la conexión con MILAB', () => client.release());
    client = null;
    progress.add('Verificación de reserva completada', 'completed');

    return res.json(
      progress.attach({
        ok: true,
        multa_id: multaId,
        pending: false,
        sga_deuda_id: deudaId,
        sga_deuda_estado: estado,
        reservationCleared,
        message: reservationCleared
          ? 'SGA no reportó una deuda compatible. Se liberó la reserva; puedes reintentar el bloqueo.'
          : 'Se encontró la deuda en SGA y quedó vinculada a la sanción.',
      })
    );
  } catch (error) {
    if (client) client.release();
    if (error?.code === 'OATI_UNAVAILABLE') {
      progress.add('Consultar deudas actuales del estudiante en SGA', 'failed');
      res.setHeader('X-Oati-Unavailable', '1');
      console.error('Servicios OATI no disponibles al reconciliar deuda SGA:', {
        requestId: req.requestId || null,
        causeCode: error.cause?.code || null,
        upstreamStatus: error.cause?.response?.status || null,
        path: req.originalUrl,
      });
      return res.status(503).json(
        addReceiptOatiAdminDetails(
          req,
          progress.attach({
            ok: false,
            code: 'OATI_UNAVAILABLE',
            message: 'No fue posible verificar la reserva en SGA.',
            message2: 'La reserva se mantiene; intenta la verificación nuevamente más tarde.',
          }),
          error,
          503
        )
      );
    }
    if (error?.code === 'RECEIPT_CONFLICT') {
      return res.status(409).json(progress.attach({ ok: false, message: error.message }));
    }
    console.error('Error reconciliando reserva de recibo SGA:', error);
    const payload = enrichErrorPayloadForAdmin(
      req,
      progress.attach({
        ok: false,
        status: 502,
        message: 'No fue posible reconciliar la reserva de recibo en SGA.',
      }),
      error
    );
    delete payload.status;
    return res.status(502).json(payload);
  }
});

// POST: salda (desbloquea) en SGA la deuda de las sanciones seleccionadas.
router.post('/desbloquear-recibo-masivo', requireReceiptBlockAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawIds = Array.isArray(req.body?.multa_ids) ? req.body.multa_ids : [];
  const multaIds = [
    ...new Set(
      rawIds.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
    ),
  ];

  if (!multaIds.length) {
    return res.status(400).json({ ok: false, message: 'Selecciona al menos una sanción.' });
  }
  if (multaIds.length > MAX_BULK_RECEIPT_BLOCK) {
    return res.status(400).json({
      ok: false,
      message: `Puedes desbloquear hasta ${MAX_BULK_RECEIPT_BLOCK} sanciones a la vez.`,
    });
  }
  if (!sgaDebtService.isConfigured()) {
    return res
      .status(503)
      .json({ ok: false, message: 'El servicio SGA no está configurado en este ambiente.' });
  }

  let client;
  try {
    client = await pool.connect();
    const queryContext = await buildMultasQueryContext(req, client);
    if (queryContext.error) {
      client.release();
      return res.status(403).json({
        ok: false,
        message: queryContext.error.message2 || queryContext.error.message,
      });
    }

    const idsParameter = `$${queryContext.params.length + 1}`;
    const rows = await queryMultasRows(
      client,
      [...queryContext.conditions, `m.id = ANY(${idsParameter}::int[])`],
      [...queryContext.params, multaIds]
    );
    const rowsById = new Map(rows.map((row) => [Number(row.id), row]));

    const results = [];
    for (const multaId of multaIds) {
      const sanction = rowsById.get(multaId);
      if (!sanction) {
        results.push({
          multa_id: multaId,
          ok: false,
          message: 'La sanción no existe o está fuera de tu alcance.',
        });
        continue;
      }
      if (!isReceiptSettlementEligible(sanction)) {
        results.push({
          multa_id: multaId,
          ok: false,
          message: getReceiptSettlementIneligibleMessage(sanction),
        });
        continue;
      }

      try {
        await settleReceiptForSanction(client, sanction);
        results.push({ multa_id: multaId, ok: true, sga_deuda_id: sanction.sga_deuda_id });
      } catch (error) {
        if (error?.code === 'OATI_UNAVAILABLE') {
          results.push({
            multa_id: multaId,
            ok: false,
            message: 'Los servicios SGA no están disponibles temporalmente.',
          });
        } else {
          console.error(`Error saldando deuda SGA para la sanción ${multaId}:`, error);
          results.push({
            multa_id: multaId,
            ok: false,
            message: 'No fue posible desbloquear el recibo de pago en SGA.',
          });
        }
      }
    }

    const applied = results.filter((result) => result.ok);
    if (applied.length) {
      await client.query(
        `INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)`,
        [
          req.session?.user?.tipo || '',
          toNumericOrNull(getSessionDocument(req)),
          'Desbloqueo de recibo de pago SGA masivo',
          `${applied.length} sanciones`,
        ]
      );
    }

    client.release();
    client = null;

    return res.json({
      ok: true,
      total: multaIds.length,
      applied: applied.length,
      failed: results.length - applied.length,
      results,
    });
  } catch (error) {
    if (client) client.release();
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error desbloqueando el recibo de pago SGA masivo:', error);
    return res.status(502).json({
      ok: false,
      message: 'No fue posible desbloquear los recibos de pago en SGA.',
    });
  }
});

// POST: inactiva temporalmente en SGA la deuda de una sanción.
router.post('/:multaId/inactivar-recibo', requireReceiptBlockAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const multaId = Number(req.params.multaId);
  if (!Number.isInteger(multaId) || multaId <= 0) {
    return res.status(400).json({ ok: false, message: 'El ID de la sanción no es válido.' });
  }
  if (!sgaDebtService.isConfigured()) {
    return res
      .status(503)
      .json({ ok: false, message: 'El servicio SGA no está configurado en este ambiente.' });
  }

  let client;
  try {
    client = await pool.connect();
    const queryContext = await buildMultasQueryContext(req, client);
    if (queryContext.error) {
      client.release();
      return res.status(403).json({
        ok: false,
        message: queryContext.error.message2 || queryContext.error.message,
      });
    }

    const idParameter = `$${queryContext.params.length + 1}`;
    const rows = await queryMultasRows(
      client,
      [...queryContext.conditions, `m.id = ${idParameter}`],
      [...queryContext.params, multaId]
    );
    const sanction = rows[0];

    if (!sanction) {
      client.release();
      client = null;
      return res
        .status(404)
        .json({ ok: false, message: 'La sanción no existe o está fuera de tu alcance.' });
    }
    if (!isReceiptInactivateEligible(sanction)) {
      client.release();
      client = null;
      return res
        .status(409)
        .json({ ok: false, message: getReceiptInactivateIneligibleMessage(sanction) });
    }

    const { deudaId } = await setReceiptInactiveForSanction(client, sanction);
    await client.query(
      `INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)`,
      [
        req.session?.user?.tipo || '',
        toNumericOrNull(getSessionDocument(req)),
        'Inactivación temporal de recibo de pago SGA',
        sanction.documento_sancionado || String(multaId),
      ]
    );

    client.release();
    client = null;
    return res.json({
      ok: true,
      multa_id: multaId,
      sga_deuda_id: deudaId,
      estado_sga: SGA_DEBT_INACTIVE_STATE,
    });
  } catch (error) {
    if (client) client.release();
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error inactivando deuda SGA:', error);
    return res.status(502).json({
      ok: false,
      message: 'No fue posible inactivar el bloqueo de recibo de pago en SGA.',
    });
  }
});

// POST: salda (desbloquea) en SGA la deuda de una sanción.
router.post('/:multaId/desbloquear-recibo', requireReceiptBlockAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const multaId = Number(req.params.multaId);
  if (!Number.isInteger(multaId) || multaId <= 0) {
    return res.status(400).json({ ok: false, message: 'El ID de la sanción no es válido.' });
  }
  if (!sgaDebtService.isConfigured()) {
    return res
      .status(503)
      .json({ ok: false, message: 'El servicio SGA no está configurado en este ambiente.' });
  }

  let client;
  try {
    client = await pool.connect();
    const queryContext = await buildMultasQueryContext(req, client);
    if (queryContext.error) {
      client.release();
      return res.status(403).json({
        ok: false,
        message: queryContext.error.message2 || queryContext.error.message,
      });
    }

    const idParameter = `$${queryContext.params.length + 1}`;
    const rows = await queryMultasRows(
      client,
      [...queryContext.conditions, `m.id = ${idParameter}`],
      [...queryContext.params, multaId]
    );
    const sanction = rows[0];

    if (!sanction) {
      client.release();
      client = null;
      return res
        .status(404)
        .json({ ok: false, message: 'La sanción no existe o está fuera de tu alcance.' });
    }
    if (!isReceiptSettlementEligible(sanction)) {
      client.release();
      client = null;
      return res
        .status(409)
        .json({ ok: false, message: getReceiptSettlementIneligibleMessage(sanction) });
    }

    const { deudaId, updated } = await settleReceiptForSanction(client, sanction);

    await client.query(
      `INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)`,
      [
        req.session?.user?.tipo || '',
        toNumericOrNull(getSessionDocument(req)),
        'Desbloqueo de recibo de pago SGA',
        sanction.documento_sancionado || String(multaId),
      ]
    );

    client.release();
    client = null;

    return res.json({ ok: true, multa_id: multaId, sga_deuda_id: deudaId, updated });
  } catch (error) {
    if (client) client.release();
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error desbloqueando el recibo de pago SGA:', error);
    return res.status(502).json({
      ok: false,
      message: 'No fue posible desbloquear el recibo de pago en SGA.',
    });
  }
});

router.post('/editar', requireMultasEditAccess, async (req, res) => {
  const multaId = Number(req.body?.multa_id);
  const categoria = String(req.body?.cat_multa || '').trim();
  const tipoSancion = String(req.body?.tipo_sancion || '').trim();

  if (
    !Number.isInteger(multaId) ||
    multaId <= 0 ||
    !categoria ||
    categoria.length > MAX_FINE_CATEGORY_LENGTH
  ) {
    return res.render('home/message_error', {
      message: 'Datos de sanción inválidos.',
      message2: 'Selecciona una categoría válida.',
      limit: null,
    });
  }

  if (!SANCTION_TYPES.includes(tipoSancion)) {
    return res.render('home/message_error', {
      message: 'Tipo de sanción inválido.',
      message2: 'Selecciona un tipo de sanción válido.',
      limit: null,
    });
  }

  const fechaValidation = validateFineEditDate(req.body?.fecha_multa);
  if (!fechaValidation.ok) {
    return res.render('home/message_error', {
      message: fechaValidation.message,
      message2: fechaValidation.message2,
      limit: null,
    });
  }

  let client;
  try {
    client = await pool.connect();
    const scope = await validateFineEditScope(req, client, multaId);
    if (!scope.ok) {
      client.release();
      return res.render('home/message_error', {
        message: 'No autorizado',
        message2: scope.message,
        limit: null,
      });
    }

    if (categoria !== scope.categoria && !(await isActiveSanctionCategory(categoria, client))) {
      client.release();
      return res.render('home/message_error', {
        message: 'Categoría de sanción no disponible.',
        message2: 'Conserva la categoría actual o selecciona una categoría activa del catálogo.',
        limit: null,
      });
    }

    const metadata = getSanctionReceiptMetadata(scope);
    const previousDate = scope.fecha_multa_formateada || null;
    const dateChanged = previousDate !== fechaValidation.fecha;
    let updatedObservation = scope.obs_multa;
    let sgaPeriodUpdate = null;

    if (dateChanged && metadata.deudaId) {
      if (!previousDate || ![1, 2, 3].includes(Number(metadata.periodo))) {
        throw new Error(
          'La deuda SGA vinculada no tiene fecha o período anterior válido para sincronizar el cambio.'
        );
      }
      getSgaPeriodFromSanctionDate(previousDate);
      const newPeriod = getSgaPeriodFromSanctionDate(fechaValidation.fecha);
      if (typeof sgaDebtService.updateStudentDebtPeriod !== 'function') {
        throw new Error('El servicio SGA no permite actualizar el período de la deuda vinculada.');
      }

      sgaPeriodUpdate = {
        deudaId: metadata.deudaId,
        codigo: scope.codigo_sancionado,
        estado: metadata.estado,
        oldDate: previousDate,
        oldPeriod: Number(metadata.periodo),
        newDate: fechaValidation.fecha,
        newPeriod,
      };
      updatedObservation = serializeSanctionObservation(scope.obs_multa, {
        periodo: newPeriod,
        deudaId: metadata.deudaId,
        estado: metadata.estado,
      });
      await sgaDebtService.updateStudentDebtPeriod({
        deudaId: sgaPeriodUpdate.deudaId,
        codigo: sgaPeriodUpdate.codigo,
        fechaSancion: sgaPeriodUpdate.newDate,
        periodo: sgaPeriodUpdate.newPeriod,
        estado: sgaPeriodUpdate.estado,
      });
    }

    const restoreSgaPeriod = async () => {
      if (!sgaPeriodUpdate) return;
      await sgaDebtService.updateStudentDebtPeriod({
        deudaId: sgaPeriodUpdate.deudaId,
        codigo: sgaPeriodUpdate.codigo,
        fechaSancion: sgaPeriodUpdate.oldDate,
        periodo: sgaPeriodUpdate.oldPeriod,
        estado: sgaPeriodUpdate.estado,
      });
    };

    let updateResult;
    try {
      updateResult = await client.query(
        `UPDATE multa
         SET cat_multa = $1,
             tipo_sancion = $2,
             fecha_multa = $3,
             obs_multa = $4,
             fecha_modificacion = CURRENT_TIMESTAMP
         WHERE id = $5
           AND con_estado_multa = 'ACTIVA'
           AND obs_multa IS NOT DISTINCT FROM $6
           AND fecha_multa IS NOT DISTINCT FROM $7::date`,
        [
          categoria,
          tipoSancion,
          fechaValidation.fecha,
          updatedObservation,
          multaId,
          scope.obs_multa,
          previousDate,
        ]
      );
    } catch (error) {
      try {
        await restoreSgaPeriod();
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'No se pudo guardar la edición y tampoco revertir el período actualizado en SGA.'
        );
      }
      throw error;
    }
    if (!updateResult.rowCount) {
      try {
        await restoreSgaPeriod();
      } catch (rollbackError) {
        throw new AggregateError(
          [
            new Error('La sanción cambió durante la edición y no se pudo guardar localmente.'),
            rollbackError,
          ],
          'No se pudo guardar la edición y tampoco revertir el período actualizado en SGA.'
        );
      }
      client.release();
      return res.render('home/message_error', {
        message: 'No se pudo editar la sanción.',
        message2:
          'La sanción cambió durante la edición. Vuelve a consultar e inténtalo nuevamente.',
        limit: null,
      });
    }
    await client.query(
      'INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)',
      [
        req.session.user.tipo,
        getSessionDocument(req),
        'Editar categoría, tipo y fecha de sanción activa',
        String(multaId),
      ]
    );
    client.release();

    const personaReturnPath =
      String(req.body?.source || '')
        .trim()
        .toLowerCase() === 'get-info-multa-persona'
        ? buildSanctionPersonReturnPath(String(req.body?.lookup_token || '').trim(), 'editada')
        : null;
    return res.redirect(personaReturnPath || buildSanctionListReturnPath(req.body, 'editada'));
  } catch (error) {
    if (client) client.release();
    console.error('Error editando sanción:', error);
    return renderModuleError(
      req,
      res,
      {
        message: 'No fue posible editar la sanción.',
        message2: 'Inténtalo nuevamente.',
      },
      error
    );
  }
});

router.get('/', requireMultasAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  let client;

  try {
    client = await pool.connect();
    const queryContext = await buildMultasQueryContext(req, client, {
      includeLocationOptions: true,
    });
    if (queryContext.error) {
      client.release();
      return renderFilterError(req, res, queryContext.error.message, queryContext.error.message2);
    }

    const rows = await queryMultasRows(client, queryContext.conditions, queryContext.params);
    const rowsWithActions = await addLaboratoristaActions(client, rows, req);
    const sanctionCategories = await fetchSanctionCategories({ client });

    client.release();
    const sancionesEstudiantes = rowsWithActions.filter((row) => row.tipo_sancionado !== 'docente');
    const sancionesDocentes = rowsWithActions.filter((row) => row.tipo_sancionado === 'docente');

    res.render('home/get_list_multas', {
      sampleData: rowsWithActions,
      sanctionCategories,
      sancionesEstudiantes,
      sancionesDocentes,
      SANCTION_TYPES,
      filtros: queryContext.filters,
      filterAccess: queryContext.filterAccess,
      locationOptions: queryContext.locationOptions,
      successFeedback: normalizeListSuccessFeedback(req.query?.success),
      sgaConfigured: sgaDebtService.isConfigured(),
      sgaReceiptBlockEnabled: config.sgaReceiptBlockEnabled,
      adminReceiptDebug: isAdminReceiptDebugRequest(req),
    });
  } catch (error) {
    if (client) {
      client.release();
    }

    console.error(error);

    if (wantsJson(req)) {
      return res.status(500).json({
        ok: false,
        message: 'No fue posible cargar el listado de multas.',
        message2: 'Intenta nuevamente en unos minutos.',
      });
    }

    return renderApplicationError(
      res,
      {
        status: 500,
        message: 'No fue posible cargar el listado de multas.',
        message2: 'Intenta nuevamente en unos minutos.',
        limit: null,
      },
      req,
      error
    );
  }
});

router.get('/export/excel', requireMultasAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  let client;

  try {
    client = await pool.connect();

    const queryContext = await buildMultasQueryContext(req, client);
    if (queryContext.error) {
      client.release();
      return renderFilterError(req, res, queryContext.error.message, queryContext.error.message2);
    }

    const rows = await queryMultasRows(client, queryContext.conditions, queryContext.params);
    client.release();

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Multas');

    worksheet.columns = [
      { header: 'ID', key: 'id', width: 10 },
      { header: 'Tipo Sancionado', key: 'tipo_sancionado', width: 18 },
      { header: 'Documento Sancionado', key: 'documento_sancionado', width: 22 },
      { header: 'Codigo Sancionado', key: 'codigo_sancionado', width: 20 },
      { header: 'Fecha Multa', key: 'fecha_multa_formateada', width: 14 },
      { header: 'Estado', key: 'con_estado_multa', width: 14 },
      { header: 'Categoria', key: 'cat_multa', width: 20 },
      { header: 'Tipo Sancion', key: 'tipo_sancion', width: 26 },
      { header: 'UAL', key: 'ual', width: 28 },
      { header: 'Laboratorista', key: 'nombre_laboratorista', width: 26 },
      { header: 'CC Laboratorista', key: 'cc_laboratorista', width: 20 },
      { header: 'Observaciones', key: 'obs_multa', width: 40 },
    ];

    rows.forEach((row) => {
      worksheet.addRow({
        ...row,
        tipo_sancion: row.tipo_sancion || '',
        nombre_laboratorista: row.nombre_laboratorista || '',
        cc_laboratorista: row.cc_laboratorista || '',
        obs_multa: stripSanctionObservationMetadata(row.obs_multa || ''),
      });
    });

    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true };

    const today = new Date().toISOString().slice(0, 10);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="multas_${today}.xlsx"`);

    await workbook.xlsx.write(res);
    return res.end();
  } catch (error) {
    if (client) {
      client.release();
    }

    console.error(error);

    if (wantsJson(req)) {
      return res.status(500).json({
        ok: false,
        message: 'No fue posible exportar el listado de multas.',
        message2: 'Intenta nuevamente en unos minutos.',
      });
    }

    return renderApplicationError(res, {
      status: 500,
      message: 'No fue posible exportar el listado de multas.',
      message2: 'Intenta nuevamente en unos minutos.',
      limit: null,
    });
  }
});

module.exports = router;
module.exports.listingHelpers = {
  addLaboratoristaActions,
  buildMultasQueryContext,
  normalizeListSuccessFeedback,
  queryMultasRows,
  settleReceiptForSanction,
  validateFineEditDate,
  getSgaPeriodFromSanctionDate,
};
