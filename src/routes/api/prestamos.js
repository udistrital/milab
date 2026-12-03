const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const multer = require('multer');
const path = require('path');
const QRCode = require('qrcode');
const XLSX = require('xlsx');
const PDFDocument = require('pdfkit');
const { PDFDocument: PdfLibDocument, StandardFonts } = require('pdf-lib');

const { canonicalizeFacultyName, resolveCoordinatorScope } = require('../../libs/faculty-scope');
const {
  fetchColombianHolidays,
  fetchColombianHolidaysBetween,
  filterColombianHolidaySchedules,
  findColombianHoliday,
} = require('../../libs/colombian-holidays');
const pool = require('../../libs/db');
const { sendEmailNotification } = require('../../libs/email-notifications');
const {
  publishIncomingRequest,
  subscribeIncomingRequestEvents,
} = require('../../libs/live-request-events');
const { getAcademicServicePath, requestOati } = require('../../libs/oati-client');
const { fetchOperationalRoleScopeByUser } = require('../../libs/operational-role-assignments');
const { APP_PERMISSIONS, hasPermission } = require('../../libs/permissions');
const { getPrestamosModuleAccess } = require('../../libs/prestamos-module-access');
const {
  fetchLaboratoryStatus,
  fetchReportActor,
  fetchReportableLabActors,
  fetchReportableLaboratories,
  fetchStaffActivity,
} = require('../../libs/prestamos-reportes');
const {
  renderLaboratoryStatusPdf,
  renderStaffActivityPdf,
} = require('../../libs/prestamos-reportes-pdf');
const { getPrimaryRole, normalizeRoles } = require('../../libs/roles');
const { normalizeIdentifier } = require('../../libs/inventario-import');
const {
  fetchUserByEmail,
  fetchUserById,
  resolveUsuarioIdForDocente,
  resolveUsuarioIdForStudent,
} = require('../../libs/user-identity');
const {
  getCursosActivosDeEquipo,
  validarCertificacionesParaReserva,
} = require('../../libs/capacitacion-cert-validation');
const { requirePermissions, requireRoles, renderAuthError } = require('../middlewares/auth');
const { validateFormTextLengths } = require('../middlewares/form-text-limits');

function parseUalRegulationUpload(req, res, next) {
  ualRegulationUpload.single('reglamento_pdf')(req, res, function (error) {
    if (error) {
      return res.status(400).json({
        success: false,
        message: sanitizeText(error.message) || 'No fue posible procesar el reglamento PDF.',
      });
    }

    if (
      req.file &&
      (!Buffer.isBuffer(req.file.buffer) ||
        req.file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-')
    ) {
      return res.status(400).json({
        success: false,
        message: 'El archivo seleccionado no contiene un PDF valido.',
      });
    }

    return next();
  });
}

const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: true }));

const incidentEvidenceUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 1024 * 1024,
    files: 1,
    fields: 20,
    parts: 25,
    fieldNameSize: 100,
    fieldSize: 64 * 1024,
  },
  fileFilter: function (req, file, cb) {
    if (!file?.mimetype || !String(file.mimetype).startsWith('image/')) {
      cb(new Error('Solo se permiten imagenes como evidencia.'));
      return;
    }

    cb(null, true);
  },
});

const scheduleSpreadsheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
    fields: 10,
    parts: 16,
    fieldNameSize: 100,
    fieldSize: 16 * 1024,
  },
  fileFilter: function (req, file, cb) {
    const ext = String(path.extname(file?.originalname || '') || '').toLowerCase();
    const mime = String(file?.mimetype || '').toLowerCase();
    const isExcelMime =
      mime.includes('spreadsheetml') ||
      mime.includes('excel') ||
      mime === 'application/octet-stream';
    if (!['.xls', '.xlsx'].includes(ext) || !isExcelMime) {
      cb(new Error('Selecciona un archivo de Excel valido (.xls o .xlsx).'));
      return;
    }

    cb(null, true);
  },
});

const ualRegulationUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1,
    fields: 30,
    parts: 32,
    fieldNameSize: 100,
    fieldSize: 64 * 1024,
  },
  fileFilter: function (req, file, cb) {
    const ext = String(path.extname(file?.originalname || '') || '').toLowerCase();
    const mime = String(file?.mimetype || '').toLowerCase();
    if (ext !== '.pdf' || mime !== 'application/pdf') {
      cb(new Error('Selecciona un archivo PDF valido.'));
      return;
    }

    cb(null, true);
  },
});

function parseIncidentEvidenceUpload(req, res, next) {
  incidentEvidenceUpload.single('evidencia')(req, res, function (error) {
    if (error) {
      return res.status(400).json({
        success: false,
        message: sanitizeText(error.message) || 'No fue posible procesar la evidencia fotografica.',
      });
    }
    return validateFormTextLengths(req, res, next);
  });
}

function parseScheduleSpreadsheetUpload(req, res, next) {
  scheduleSpreadsheetUpload.single('archivo')(req, res, function (error) {
    if (error) {
      return res.status(400).json({
        success: false,
        message: sanitizeText(error.message) || 'No fue posible procesar el archivo de horarios.',
      });
    }

    if (!req.file?.buffer) {
      return res.status(400).json({
        success: false,
        message: 'Debes seleccionar un archivo de Excel para importar horarios.',
      });
    }

    return next();
  });
}

function respondPrestamosModuleBlocked(req, res) {
  const message = 'El modulo de Prestamos esta deshabilitado para tu facultad.';
  const wantsJson =
    req.method !== 'GET' ||
    req.xhr ||
    String(req.get('accept') || '')
      .toLowerCase()
      .includes('application/json');

  if (wantsJson) {
    return res.status(403).json({
      success: false,
      message,
    });
  }

  return renderAuthError(res, {
    message: 'Acceso denegado',
    message2: message,
    limit: 'loginOnly',
  });
}

router.use(async function attachPrestamosModuleAccess(req, res, next) {
  try {
    const access = await getPrestamosModuleAccess(req.session?.user || null);
    req.prestamosModuleAccess = access;

    if (
      access?.blocked &&
      ['coordinador', 'laboratorista', 'monitor', 'estudiante', 'docente'].includes(access.role)
    ) {
      return respondPrestamosModuleBlocked(req, res);
    }

    return next();
  } catch (error) {
    return next(error);
  }
});

async function fetchUsuarioBySessionData(sessionUser) {
  if (!sessionUser) return null;
  const userId = sessionUser.id ? Number(sessionUser.id) : null;
  const userEmail = typeof sessionUser.correo === 'string' ? sessionUser.correo.trim() : '';
  const userDocument =
    typeof sessionUser.documento === 'string' ? sessionUser.documento.trim() : '';
  const userRoles = normalizeRoles(sessionUser.roles || sessionUser.tipo);
  const primaryRole = getPrimaryRole(userRoles);
  let usuario = null;
  if (userId) {
    usuario = await fetchUserById(userId);
  }
  if (!usuario && userEmail) {
    usuario = await fetchUserByEmail(userEmail);
  }
  if (!usuario && userDocument) {
    let resolvedId = null;
    if (primaryRole === 'estudiante') {
      resolvedId = await resolveUsuarioIdForStudent({
        documento: userDocument,
        codigo: sessionUser.codigo || null,
      });
    } else if (primaryRole === 'docente') {
      resolvedId = await resolveUsuarioIdForDocente(userDocument);
    }
    if (resolvedId) {
      usuario = await fetchUserById(resolvedId);
    }
  }
  return usuario;
}

const PRESTAMOS_MODULE_CARD_META = {
  '/milab/prestamos/inventario': {
    icon: 'bi-clipboard-data',
    tone: 'amber',
    descriptions: {
      admin: 'Administra el catalogo general de equipos y elementos.',
      coordinador: 'Consulta y actualiza el inventario de tu facultad.',
      laboratorista: 'Consulta el inventario de equipos y elementos disponibles.',
      monitor: 'Consulta el inventario de equipos y elementos disponibles.',
      fallback: 'Consulta el catalogo general de equipos y elementos.',
    },
  },
  '/milab/prestamos/equipos': {
    icon: 'bi-cpu',
    tone: 'sand',
    descriptions: {
      admin: 'Gestiona fichas tecnicas, estados y asignaciones de equipos.',
      coordinador: 'Supervisa el ciclo de vida de los equipos asignados.',
      laboratorista: 'Consulta fichas tecnicas y estados de los equipos.',
      monitor: 'Consulta fichas tecnicas y estados de los equipos.',
      fallback: 'Consulta fichas tecnicas y estados de equipos.',
    },
  },
  '/milab/prestamos/solicitar': {
    icon: 'bi-handbag',
    tone: 'emerald',
    descriptions: {
      admin: 'Crea nuevas solicitudes de prestamo de equipos.',
      coordinador: 'Crea solicitudes de prestamo para actividades academicas.',
      laboratorista: 'Registra nuevas solicitudes de prestamo de equipos.',
      monitor: 'Registra nuevas solicitudes de prestamo de equipos.',
      estudiante: 'Crea nuevas solicitudes de prestamo de equipos para tus actividades.',
      docente: 'Crea nuevas solicitudes de prestamo de equipos para tus actividades.',
      fallback: 'Crea nuevas solicitudes de prestamo de equipos.',
    },
  },
  '/milab/prestamos/mis-solicitudes': {
    icon: 'bi-journal-text',
    tone: 'warm',
    descriptions: {
      admin: 'Consulta el estado historico de tus solicitudes de prestamo.',
      coordinador: 'Consulta el historial y estado de tus solicitudes.',
      estudiante: 'Consulta el estado y el historial completo de tus solicitudes.',
      docente: 'Consulta el estado y el historial completo de tus solicitudes.',
      fallback: 'Consulta el estado y el historial de tus solicitudes.',
    },
  },
  '/milab/prestamos/gestion-solicitudes': {
    icon: 'bi-clipboard-check',
    tone: 'amber',
    descriptions: {
      admin: 'Aprueba, rechaza y da seguimiento a las solicitudes recibidas.',
      coordinador: 'Gestiona la cola de solicitudes pendientes de tu alcance.',
      laboratorista: 'Atiende y actualiza el estado de las solicitudes recibidas.',
      monitor: 'Atiende y actualiza el estado de las solicitudes recibidas.',
      fallback: 'Atiende la cola de solicitudes recibidas.',
    },
  },
  '/milab/prestamos/entrega-equipos': {
    icon: 'bi-box-arrow-left-right',
    tone: 'rose',
    descriptions: {
      admin: 'Registra entregas, devoluciones y novedades de equipos.',
      coordinador: 'Formaliza entregas y recepciones de equipos prestados.',
      laboratorista: 'Registra el movimiento fisico de entrega y recepcion.',
      monitor: 'Registra el movimiento fisico de entrega y recepcion.',
      fallback: 'Registra entregas, devoluciones y novedades de equipos.',
    },
  },
  '/milab/prestamos/incidencias': {
    icon: 'bi-exclamation-triangle',
    tone: 'pink',
    descriptions: {
      admin: 'Reporta y gestiona incidentes asociados a prestamos.',
      coordinador: 'Atiende incidentes reportados durante los prestamos.',
      laboratorista: 'Reporta y hace seguimiento a incidentes de prestamos.',
      monitor: 'Reporta y hace seguimiento a incidentes de prestamos.',
      fallback: 'Reporta y gestiona incidentes de prestamos.',
    },
  },
  '/milab/prestamos/practicas/gestion': {
    icon: 'bi-mortarboard',
    tone: 'warm',
    descriptions: {
      admin: 'Programa y realiza seguimiento a practicas de laboratorio.',
      coordinador: 'Aprueba y agenda practicas de laboratorio.',
      laboratorista: 'Apoya la programacion y ejecucion de practicas.',
      monitor: 'Apoya la programacion y ejecucion de practicas.',
      fallback: 'Gestiona practicas de laboratorio.',
    },
  },
  '/milab/prestamos/salas': {
    icon: 'bi-door-open',
    tone: 'cyan',
    descriptions: {
      admin: 'Consulta y agenda disponibilidad de salas de laboratorio.',
      coordinador: 'Coordina la agenda de salas y espacios de laboratorio.',
      laboratorista: 'Consulta la agenda y disponibilidad de salas.',
      monitor: 'Consulta la agenda y disponibilidad de salas.',
      fallback: 'Consulta y agenda disponibilidad de salas de laboratorio.',
    },
  },
  '/milab/prestamos/reportes': {
    icon: 'bi-bar-chart-line',
    tone: 'sand',
    descriptions: {
      admin: 'Explora metricas, indicadores y reportes oficiales de prestamos.',
      coordinador: 'Consulta reportes operativos y estadisticos del modulo.',
      laboratorista: 'Consulta reportes y estadisticas operativas del modulo.',
      monitor: 'Consulta reportes y estadisticas operativas del modulo.',
      fallback: 'Consulta reportes y estadisticas del modulo.',
    },
  },
  '/milab/prestamos/auditoria': {
    icon: 'bi-shield-check',
    tone: 'sand',
    descriptions: {
      admin: 'Consulta el registro de auditoria del modulo de prestamos.',
      laboratorista: 'Revisa el historial y la trazabilidad de movimientos.',
      monitor: 'Revisa el historial y la trazabilidad de movimientos.',
      fallback: 'Consulta el registro de auditoria del modulo.',
    },
    overrides: {
      laboratorista: { icon: 'bi-receipt-cutoff', tone: 'amber' },
      monitor: { icon: 'bi-receipt-cutoff', tone: 'amber' },
    },
  },
  '/milab/prestamos/admin/parametrizaciones': {
    icon: 'bi-gear-wide-connected',
    tone: 'amber',
    descriptions: {
      admin: 'Configura reglas, limites y parametros generales del modulo.',
      fallback: 'Configura reglas, limites y parametros generales del modulo.',
    },
  },
  '/milab/prestamos/coordinador/practicas/config': {
    icon: 'bi-tools',
    tone: 'sand',
    descriptions: {
      admin: 'Ajusta parametros operativos de la gestion de practicas.',
      coordinador: 'Ajusta la parametrizacion del ciclo de practicas.',
      fallback: 'Ajusta la parametrizacion del ciclo de practicas.',
    },
  },
  '/milab/prestamos/activacion/laboratorios': {
    icon: 'bi-diagram-3',
    tone: 'emerald',
    descriptions: {
      admin: 'Administra la activacion y gestion operativa de los laboratorios.',
      coordinador: 'Supervisa la activacion y gestion de laboratorios en su alcance.',
      laboratorista: 'Configura laboratorios y gestiona sus prestamos desde un panel integrado.',
      monitor: 'Consulta la activacion y gestion de laboratorios asignados.',
      fallback: 'Consulta el estado de activacion de laboratorios.',
    },
  },
  '/milab/prestamos/practicas/solicitar': {
    icon: 'bi-mortarboard',
    tone: 'warm',
    descriptions: {
      estudiante: 'Solicita y reserva espacios de practica para tus clases.',
      docente: 'Solicita y reserva espacios de practica para tus clases.',
      fallback: 'Solicita y reserva espacios de practica para tus clases.',
    },
  },
  '/milab/prestamos/practicas/mis-reservas': {
    icon: 'bi-calendar-check',
    tone: 'amber',
    descriptions: {
      estudiante: 'Consulta las practicas que tienes agendadas y su estado.',
      docente: 'Consulta las practicas que tienes agendadas y su estado.',
      fallback: 'Consulta las practicas que tienes agendadas y su estado.',
    },
  },
};

const PRESTAMOS_QUICK_LINK_ALIASES = {
  '/milab/prestamos/solicitar': 'Solicitar equipo',
  '/milab/prestamos/mis-solicitudes': 'Mis solicitudes',
  '/milab/prestamos/practicas/solicitar': 'Solicitar practica',
  '/milab/prestamos/practicas/mis-reservas': 'Mis practicas',
  '/milab/prestamos/salas': 'Salas disponibles',
  '/milab/prestamos/activacion/laboratorios': 'Gestion de laboratorios',
  '/milab/prestamos/inventario': 'Inventario',
  '/milab/prestamos/equipos': 'Equipos',
  '/milab/prestamos/gestion-solicitudes': 'Gestion de solicitudes',
  '/milab/prestamos/entrega-equipos': 'Entrega y devolucion',
  '/milab/prestamos/reportes': 'Reportes',
};

const PRESTAMOS_QUICK_LINK_PRIORITY = new Map([
  ['/milab/prestamos/gestion-solicitudes', 1],
  ['/milab/prestamos/entrega-equipos', 2],
  ['/milab/prestamos/inventario', 3],
  ['/milab/prestamos/equipos', 4],
  ['/milab/prestamos/reportes', 5],
  ['/milab/prestamos/solicitar', 6],
  ['/milab/prestamos/mis-solicitudes', 7],
  ['/milab/prestamos/practicas/solicitar', 8],
  ['/milab/prestamos/practicas/mis-reservas', 9],
  ['/milab/prestamos/salas', 10],
  ['/milab/prestamos/activacion/laboratorios', 11],
]);

async function fetchPrestamosAllowedMenuRoutes(roles, client = pool, options = {}) {
  const normalizedRoles = normalizeRoles(roles);
  if (!normalizedRoles.length) {
    return new Set();
  }
  try {
    const permissionCondition = options.viewOnly
      ? 'rp.can_view = TRUE'
      : '(rp.can_use = TRUE OR rp.can_view = TRUE)';
    const result = await client.query(
      `
        SELECT DISTINCT mi.route
        FROM menu_item mi
        JOIN rol_permiso rp
          ON rp.menu_item_id = mi.id
         AND rp.activo = TRUE
         AND ${permissionCondition}
        JOIN rol r
          ON r.id = rp.rol_id
        WHERE r.nombre = ANY($1)
          AND mi.activo = TRUE
          AND mi.route IS NOT NULL
          AND LOWER(mi.route) LIKE '/milab/prestamos%'
      `,
      [normalizedRoles]
    );
    return new Set(
      (result.rows || []).map((row) => String(row.route || '').trim()).filter(Boolean)
    );
  } catch (error) {
    const errCode = error?.code;
    if (errCode === '42P01' || errCode === '42703') {
      return null;
    }
    throw error;
  }
}

function resolveModuleCardMeta(route, primaryRole) {
  const meta = PRESTAMOS_MODULE_CARD_META[route];
  if (!meta) return null;
  const role = String(primaryRole || 'fallback').toLowerCase();
  const override = meta.overrides?.[role] || {};
  const descriptions = meta.descriptions || {};
  const description = descriptions[role] || descriptions.fallback || '';
  return {
    icon: override.icon || meta.icon || 'bi-box-seam',
    tone: override.tone || meta.tone || 'indigo',
    description,
  };
}

function routeLabelFromPath(route) {
  const parts = String(route || '')
    .split('/')
    .filter(Boolean);
  const last = parts[parts.length - 1] || 'modulo';
  return last
    .replace(/-/g, ' ')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function buildDashboardModuleCardsFromRoutes(allowedRoutes, primaryRole, labelOverrides) {
  if (!allowedRoutes || (allowedRoutes instanceof Set && allowedRoutes.size === 0)) {
    return buildDashboardModuleCardsForRole(primaryRole);
  }
  const labels = new Map(
    Array.from(labelOverrides || []).concat([
      ['/milab/prestamos/solicitar', 'Solicitar equipo'],
      ['/milab/prestamos/mis-solicitudes', 'Mis solicitudes'],
      ['/milab/prestamos/gestion-solicitudes', 'Gestion de solicitudes'],
      ['/milab/prestamos/entrega-equipos', 'Entrega y devolucion'],
      ['/milab/prestamos/practicas/gestion', 'Gestion de practicas'],
      ['/milab/prestamos/practicas/solicitar', 'Solicitar practica'],
      ['/milab/prestamos/practicas/mis-reservas', 'Mis practicas'],
      ['/milab/prestamos/admin/parametrizaciones', 'Parametrizaciones'],
      ['/milab/prestamos/coordinador/practicas/config', 'Configuracion de practicas'],
      ['/milab/prestamos/activacion/laboratorios', 'Gestion de laboratorios'],
    ])
  );
  const cards = [];
  for (const route of Array.from(allowedRoutes)) {
    const meta = resolveModuleCardMeta(route, primaryRole);
    if (!meta) continue;
    cards.push({
      label: labels.get(route) || routeLabelFromPath(route),
      href: route,
      icon: meta.icon,
      tone: meta.tone,
      description: meta.description,
    });
  }
  if (
    ['admin', 'coordinador', 'laboratorista', 'monitor'].includes(primaryRole) &&
    !cards.some((item) => item.href === '/milab/prestamos/activacion/laboratorios')
  ) {
    const activationMeta = resolveModuleCardMeta(
      '/milab/prestamos/activacion/laboratorios',
      primaryRole
    );
    cards.push({
      label: 'Gestion de laboratorios',
      href: '/milab/prestamos/activacion/laboratorios',
      icon: activationMeta?.icon || 'bi-diagram-3',
      tone: activationMeta?.tone || 'emerald',
      description:
        activationMeta?.description || 'Consulta el estado de activacion de laboratorios.',
    });
  }
  const order = Array.from(PRESTAMOS_QUICK_LINK_PRIORITY.keys());
  cards.sort((a, b) => {
    const ia = order.indexOf(a.href);
    const ib = order.indexOf(b.href);
    if (ia === -1 && ib === -1) return String(a.label || '').localeCompare(String(b.label || ''));
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  return cards;
}

function buildDashboardQuickLinksFromRoutes(allowedRoutes, primaryRole) {
  if (!allowedRoutes || (allowedRoutes instanceof Set && allowedRoutes.size === 0)) {
    return buildDashboardQuickLinksForRole(primaryRole);
  }
  const links = [];
  const seen = new Set();
  for (const route of Array.from(allowedRoutes)) {
    const label = PRESTAMOS_QUICK_LINK_ALIASES[route];
    if (!label) continue;
    if (seen.has(route)) continue;
    seen.add(route);
    links.push({
      label,
      href: route,
      icon: resolveModuleCardMeta(route, primaryRole)?.icon || 'bi-grid-3x3-gap-fill',
    });
  }
  if (
    ['admin', 'coordinador', 'laboratorista', 'monitor'].includes(primaryRole) &&
    !links.some((item) => item.href === '/milab/prestamos/activacion/laboratorios')
  ) {
    links.push({
      label: PRESTAMOS_QUICK_LINK_ALIASES['/milab/prestamos/activacion/laboratorios'],
      href: '/milab/prestamos/activacion/laboratorios',
      icon: 'bi-diagram-3',
    });
  }
  links.sort((a, b) => {
    const pa = PRESTAMOS_QUICK_LINK_PRIORITY.get(a.href) ?? 999;
    const pb = PRESTAMOS_QUICK_LINK_PRIORITY.get(b.href) ?? 999;
    if (pa !== pb) return pa - pb;
    return String(a.label || '').localeCompare(String(b.label || ''));
  });
  return links;
}

async function fetchUsuarioBySession(req) {
  return fetchUsuarioBySessionData(req.session?.user || null);
}

function buildDashboardModuleCardsForRole(role) {
  const cards = [];
  if (role === 'admin') {
    cards.push({
      label: 'Inventario',
      href: '/milab/prestamos/inventario',
      icon: 'bi-clipboard-data',
      tone: 'amber',
      description: 'Administra el catalogo general de equipos y elementos.',
    });
    cards.push({
      label: 'Equipos',
      href: '/milab/prestamos/equipos',
      icon: 'bi-cpu',
      tone: 'sand',
      description: 'Gestiona fichas tecnicas, estados y asignaciones de equipos.',
    });
    cards.push({
      label: 'Solicitar equipo',
      href: '/milab/prestamos/solicitar',
      icon: 'bi-handbag',
      tone: 'emerald',
      description: 'Crea nuevas solicitudes de prestamo de equipos.',
    });
    cards.push({
      label: 'Mis solicitudes',
      href: '/milab/prestamos/mis-solicitudes',
      icon: 'bi-journal-text',
      tone: 'warm',
      description: 'Consulta el estado historico de tus solicitudes de prestamo.',
    });
    cards.push({
      label: 'Gestion de solicitudes',
      href: '/milab/prestamos/gestion-solicitudes',
      icon: 'bi-clipboard-check',
      tone: 'amber',
      description: 'Aprueba, rechaza y da seguimiento a las solicitudes recibidas.',
    });
    cards.push({
      label: 'Entrega y devolucion',
      href: '/milab/prestamos/entrega-equipos',
      icon: 'bi-box-arrow-left-right',
      tone: 'rose',
      description: 'Registra entregas, devoluciones y novedades de equipos.',
    });
    cards.push({
      label: 'Incidencias',
      href: '/milab/prestamos/incidencias',
      icon: 'bi-exclamation-triangle',
      tone: 'pink',
      description: 'Reporta y gestiona incidentes asociados a prestamos.',
    });
    cards.push({
      label: 'Gestion de practicas',
      href: '/milab/prestamos/practicas/gestion',
      icon: 'bi-mortarboard',
      tone: 'warm',
      description: 'Programa y realiza seguimiento a practicas de laboratorio.',
    });
    cards.push({
      label: 'Salas',
      href: '/milab/prestamos/salas',
      icon: 'bi-door-open',
      tone: 'cyan',
      description: 'Consulta y agenda disponibilidad de salas de laboratorio.',
    });
    cards.push({
      label: 'Reportes',
      href: '/milab/prestamos/reportes',
      icon: 'bi-bar-chart-line',
      tone: 'sand',
      description: 'Explora metricas, indicadores y reportes oficiales de prestamos.',
    });
    cards.push({
      label: 'Auditoria',
      href: '/milab/prestamos/auditoria',
      icon: 'bi-shield-check',
      tone: 'sand',
      description: 'Consulta el registro de auditoria del modulo de prestamos.',
    });
    cards.push({
      label: 'Parametrizaciones',
      href: '/milab/prestamos/admin/parametrizaciones',
      icon: 'bi-gear-wide-connected',
      tone: 'amber',
      description: 'Configura reglas, limites y parametros generales del modulo.',
    });
    cards.push({
      label: 'Configuracion de practicas',
      href: '/milab/prestamos/coordinador/practicas/config',
      icon: 'bi-tools',
      tone: 'sand',
      description: 'Ajusta parametros operativos de la gestion de practicas.',
    });
    cards.push({
      label: 'Activacion laboratorios',
      href: '/milab/prestamos/activacion/laboratorios',
      icon: 'bi-diagram-3',
      tone: 'emerald',
      description: 'Revisa el estado de activacion operativa por laboratorio.',
    });
  } else if (role === 'coordinador') {
    cards.push({
      label: 'Inventario',
      href: '/milab/prestamos/inventario',
      icon: 'bi-clipboard-data',
      tone: 'amber',
      description: 'Consulta y actualiza el inventario de tu facultad.',
    });
    cards.push({
      label: 'Equipos',
      href: '/milab/prestamos/equipos',
      icon: 'bi-cpu',
      tone: 'sand',
      description: 'Supervisa el ciclo de vida de los equipos asignados.',
    });
    cards.push({
      label: 'Solicitar equipo',
      href: '/milab/prestamos/solicitar',
      icon: 'bi-handbag',
      tone: 'emerald',
      description: 'Crea solicitudes de prestamo para actividades academicas.',
    });
    cards.push({
      label: 'Mis solicitudes',
      href: '/milab/prestamos/mis-solicitudes',
      icon: 'bi-journal-text',
      tone: 'warm',
      description: 'Consulta el historial y estado de tus solicitudes.',
    });
    cards.push({
      label: 'Gestion de solicitudes',
      href: '/milab/prestamos/gestion-solicitudes',
      icon: 'bi-clipboard-check',
      tone: 'amber',
      description: 'Gestiona la cola de solicitudes pendientes de tu alcance.',
    });
    cards.push({
      label: 'Entrega y devolucion',
      href: '/milab/prestamos/entrega-equipos',
      icon: 'bi-box-arrow-left-right',
      tone: 'rose',
      description: 'Formaliza entregas y recepciones de equipos prestados.',
    });
    cards.push({
      label: 'Incidencias',
      href: '/milab/prestamos/incidencias',
      icon: 'bi-exclamation-triangle',
      tone: 'pink',
      description: 'Atiende incidentes reportados durante los prestamos.',
    });
    cards.push({
      label: 'Gestion de practicas',
      href: '/milab/prestamos/practicas/gestion',
      icon: 'bi-mortarboard',
      tone: 'warm',
      description: 'Aprueba y agenda practicas de laboratorio.',
    });
    cards.push({
      label: 'Salas',
      href: '/milab/prestamos/salas',
      icon: 'bi-door-open',
      tone: 'cyan',
      description: 'Coordina la agenda de salas y espacios de laboratorio.',
    });
    cards.push({
      label: 'Reportes',
      href: '/milab/prestamos/reportes',
      icon: 'bi-bar-chart-line',
      tone: 'sand',
      description: 'Consulta reportes operativos y estadisticos del modulo.',
    });
    cards.push({
      label: 'Configuracion de practicas',
      href: '/milab/prestamos/coordinador/practicas/config',
      icon: 'bi-tools',
      tone: 'sand',
      description: 'Ajusta la parametrizacion del ciclo de practicas.',
    });
    cards.push({
      label: 'Activacion laboratorios',
      href: '/milab/prestamos/activacion/laboratorios',
      icon: 'bi-diagram-3',
      tone: 'emerald',
      description: 'Supervisa el avance de activacion de laboratorios en su alcance.',
    });
  } else if (role === 'laboratorista' || role === 'monitor') {
    cards.push({
      label: 'Inventario',
      href: '/milab/prestamos/inventario',
      icon: 'bi-clipboard-data',
      tone: 'amber',
      description: 'Consulta el inventario de equipos y elementos disponibles.',
    });
    cards.push({
      label: 'Equipos',
      href: '/milab/prestamos/equipos',
      icon: 'bi-cpu',
      tone: 'sand',
      description: 'Consulta fichas tecnicas y estados de los equipos.',
    });
    cards.push({
      label: 'Solicitar equipo',
      href: '/milab/prestamos/solicitar',
      icon: 'bi-handbag',
      tone: 'emerald',
      description: 'Registra nuevas solicitudes de prestamo de equipos.',
    });
    cards.push({
      label: 'Mis solicitudes',
      href: '/milab/prestamos/mis-solicitudes',
      icon: 'bi-journal-text',
      tone: 'warm',
      description: 'Consulta el estado de tus propias solicitudes.',
    });
    cards.push({
      label: 'Gestion de solicitudes',
      href: '/milab/prestamos/gestion-solicitudes',
      icon: 'bi-clipboard-check',
      tone: 'amber',
      description: 'Atiende y actualiza el estado de las solicitudes recibidas.',
    });
    cards.push({
      label: 'Entrega y devolucion',
      href: '/milab/prestamos/entrega-equipos',
      icon: 'bi-box-arrow-left-right',
      tone: 'rose',
      description: 'Registra el movimiento fisico de entrega y recepcion.',
    });
    cards.push({
      label: 'Incidencias',
      href: '/milab/prestamos/incidencias',
      icon: 'bi-exclamation-triangle',
      tone: 'pink',
      description: 'Reporta y hace seguimiento a incidentes de prestamos.',
    });
    cards.push({
      label: 'Gestion de practicas',
      href: '/milab/prestamos/practicas/gestion',
      icon: 'bi-mortarboard',
      tone: 'warm',
      description: 'Apoya la programacion y ejecucion de practicas.',
    });
    cards.push({
      label: 'Salas',
      href: '/milab/prestamos/salas',
      icon: 'bi-door-open',
      tone: 'cyan',
      description: 'Consulta la agenda y disponibilidad de salas.',
    });
    cards.push({
      label: 'Reportes',
      href: '/milab/prestamos/reportes',
      icon: 'bi-bar-chart-line',
      tone: 'sand',
      description: 'Consulta reportes y estadisticas operativas del modulo.',
    });
    cards.push({
      label: 'Auditoria',
      href: '/milab/prestamos/auditoria',
      icon: 'bi-receipt-cutoff',
      tone: 'amber',
      description: 'Revisa el historial y la trazabilidad de movimientos.',
    });
    cards.push({
      label: 'Activacion laboratorios',
      href: '/milab/prestamos/activacion/laboratorios',
      icon: 'bi-diagram-3',
      tone: 'emerald',
      description: 'Configura paso a paso tus laboratorios para habilitar prestamos.',
    });
  } else if (role === 'estudiante' || role === 'docente') {
    cards.push({
      label: 'Solicitar equipo',
      href: '/milab/prestamos/solicitar',
      icon: 'bi-handbag',
      tone: 'emerald',
      description: 'Crea nuevas solicitudes de prestamo de equipos para tus actividades.',
    });
    cards.push({
      label: 'Mis solicitudes',
      href: '/milab/prestamos/mis-solicitudes',
      icon: 'bi-journal-text',
      tone: 'warm',
      description: 'Consulta el estado y el historial completo de tus solicitudes.',
    });
    cards.push({
      label: 'Solicitar practica',
      href: '/milab/prestamos/practicas/solicitar',
      icon: 'bi-mortarboard',
      tone: 'warm',
      description: 'Solicita y reserva espacios de practica para tus clases.',
    });
    cards.push({
      label: 'Mis practicas',
      href: '/milab/prestamos/practicas/mis-reservas',
      icon: 'bi-calendar-check',
      tone: 'amber',
      description: 'Consulta las practicas que tienes agendadas y su estado.',
    });
  } else {
    cards.push({
      label: 'Inventario',
      href: '/milab/prestamos/inventario',
      icon: 'bi-clipboard-data',
      tone: 'amber',
      description: 'Consulta el catalogo general de equipos y elementos.',
    });
    cards.push({
      label: 'Equipos',
      href: '/milab/prestamos/equipos',
      icon: 'bi-cpu',
      tone: 'sand',
      description: 'Consulta fichas tecnicas y estados de equipos.',
    });
    cards.push({
      label: 'Solicitar equipo',
      href: '/milab/prestamos/solicitar',
      icon: 'bi-handbag',
      tone: 'emerald',
      description: 'Crea nuevas solicitudes de prestamo de equipos.',
    });
    cards.push({
      label: 'Mis solicitudes',
      href: '/milab/prestamos/mis-solicitudes',
      icon: 'bi-journal-text',
      tone: 'warm',
      description: 'Consulta el estado y el historial de tus solicitudes.',
    });
    cards.push({
      label: 'Gestion de solicitudes',
      href: '/milab/prestamos/gestion-solicitudes',
      icon: 'bi-clipboard-check',
      tone: 'amber',
      description: 'Atiende la cola de solicitudes recibidas.',
    });
    cards.push({
      label: 'Entrega y devolucion',
      href: '/milab/prestamos/entrega-equipos',
      icon: 'bi-box-arrow-left-right',
      tone: 'rose',
      description: 'Registra entregas y recepciones de equipos.',
    });
    cards.push({
      label: 'Incidencias',
      href: '/milab/prestamos/incidencias',
      icon: 'bi-exclamation-triangle',
      tone: 'pink',
      description: 'Reporta y hace seguimiento a incidentes.',
    });
    cards.push({
      label: 'Gestion de practicas',
      href: '/milab/prestamos/practicas/gestion',
      icon: 'bi-mortarboard',
      tone: 'warm',
      description: 'Gestiona practicas de laboratorio.',
    });
    cards.push({
      label: 'Salas',
      href: '/milab/prestamos/salas',
      icon: 'bi-door-open',
      tone: 'cyan',
      description: 'Consulta agenda y disponibilidad de salas.',
    });
    cards.push({
      label: 'Reportes',
      href: '/milab/prestamos/reportes',
      icon: 'bi-bar-chart-line',
      tone: 'sand',
      description: 'Consulta reportes del modulo de prestamos.',
    });
    cards.push({
      label: 'Auditoria',
      href: '/milab/prestamos/auditoria',
      icon: 'bi-receipt-cutoff',
      tone: 'amber',
      description: 'Revisa el historial y trazabilidad de movimientos.',
    });
  }
  return cards;
}

function buildDashboardQuickLinksForRole(role) {
  const isAdminOrCoordinator = role === 'admin' || role === 'coordinador';
  const isLabOrMonitor = role === 'laboratorista' || role === 'monitor';
  const isEndUser = role === 'estudiante' || role === 'docente';
  const links = [];
  if (isAdminOrCoordinator) {
    links.push({
      label: 'Gestion de solicitudes',
      href: '/milab/prestamos/gestion-solicitudes',
      icon: 'bi-clipboard-check',
    });
    links.push({
      label: 'Entrega y devolucion',
      href: '/milab/prestamos/entrega-equipos',
      icon: 'bi-box-arrow-left-right',
    });
    links.push({
      label: 'Inventario',
      href: '/milab/prestamos/inventario',
      icon: 'bi-clipboard-data',
    });
    links.push({
      label: 'Reportes',
      href: '/milab/prestamos/reportes',
      icon: 'bi-bar-chart-line',
    });
  } else if (isLabOrMonitor) {
    links.push({
      label: 'Inventario',
      href: '/milab/prestamos/inventario',
      icon: 'bi-clipboard-data',
    });
    links.push({
      label: 'Equipos',
      href: '/milab/prestamos/equipos',
      icon: 'bi-cpu',
    });
    links.push({
      label: 'Gestion de solicitudes',
      href: '/milab/prestamos/gestion-solicitudes',
      icon: 'bi-clipboard-check',
    });
    links.push({
      label: 'Entrega y devolucion',
      href: '/milab/prestamos/entrega-equipos',
      icon: 'bi-box-arrow-left-right',
    });
  } else if (isEndUser) {
    links.push({
      label: 'Solicitar equipo',
      href: '/milab/prestamos/solicitar',
      icon: 'bi-handbag',
    });
    links.push({
      label: 'Mis solicitudes',
      href: '/milab/prestamos/mis-solicitudes',
      icon: 'bi-journal-text',
    });
    links.push({
      label: 'Solicitar practica',
      href: '/milab/prestamos/practicas/solicitar',
      icon: 'bi-mortarboard',
    });
    links.push({
      label: 'Mis practicas',
      href: '/milab/prestamos/practicas/mis-reservas',
      icon: 'bi-calendar-check',
    });
    links.push({
      label: 'Salas disponibles',
      href: '/milab/prestamos/salas',
      icon: 'bi-door-open',
    });
  }
  return links;
}

async function safeFetch(fn, fallback, label) {
  try {
    const result = await fn();
    return result;
  } catch (error) {
    console.error(`[Dashboard Prestamos] ${label || 'fetch'} fallo:`, error?.message || error);
    return fallback;
  }
}

async function fetchDashboardStatsForManagement(req) {
  return safeFetch(
    async () => {
      const scope = await resolveLoanManagementScope(req);
      const activosParams = [];
      const activosFacultadClause = buildFacultyNameScopeClause('s.facultad', scope, activosParams);
      const activosLaboratorioClause = buildLaboratoryNameScopeClause(
        's.laboratorio',
        scope,
        activosParams
      );
      const pendientesParams = [];
      const pendientesFacultadClause = buildFacultyNameScopeClause(
        's.facultad',
        scope,
        pendientesParams
      );
      const pendientesLaboratorioClause = buildLaboratoryNameScopeClause(
        's.laboratorio',
        scope,
        pendientesParams
      );
      const finalizadosParams = [];
      const finalizadosFacultadClause = buildFacultyNameScopeClause(
        's.facultad',
        scope,
        finalizadosParams
      );
      const finalizadosLaboratorioClause = buildLaboratoryNameScopeClause(
        's.laboratorio',
        scope,
        finalizadosParams
      );
      const disponiblesParams = [];
      const disponiblesFacultadClause = buildFacultyNameScopeClause(
        'e.facultad',
        scope,
        disponiblesParams
      );
      const disponiblesLaboratorioClause = buildLaboratoryNameScopeClause(
        'e.laboratorio',
        scope,
        disponiblesParams
      );
      const [activosRow, pendientesRow, finalizadosRow, disponiblesRow] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) AS total FROM solicitud_prestamo s WHERE s.estado IN ('aprobado', 'activo') ${activosFacultadClause} ${activosLaboratorioClause}`,
          activosParams
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM solicitud_prestamo s WHERE s.estado IN ('pendiente', 'en_cola') ${pendientesFacultadClause} ${pendientesLaboratorioClause}`,
          pendientesParams
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM solicitud_prestamo s WHERE s.estado IN ('finalizado', 'cancelado', 'rechazado') ${finalizadosFacultadClause} ${finalizadosLaboratorioClause}`,
          finalizadosParams
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM equipo_catalogo e WHERE e.activo = TRUE AND e.estado = 'disponible' ${disponiblesFacultadClause} ${disponiblesLaboratorioClause}`,
          disponiblesParams
        ),
      ]);
      return {
        activos: Number(activosRow.rows[0]?.total || 0),
        pendientes: Number(pendientesRow.rows[0]?.total || 0),
        finalizados: Number(finalizadosRow.rows[0]?.total || 0),
        disponibles: Number(disponiblesRow.rows[0]?.total || 0),
      };
    },
    { activos: 0, pendientes: 0, finalizados: 0, disponibles: 0 },
    'fetchDashboardStatsForManagement'
  );
}

async function fetchDashboardStatsForLaboratory(laboratorio) {
  const ualId = Number(laboratorio?.ualId);
  if (!Number.isInteger(ualId) || ualId <= 0) {
    return { activos: 0, pendientes: 0, finalizados: 0, disponibles: 0 };
  }

  const [activosRow, pendientesRow, finalizadosRow, disponiblesRow] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS total FROM solicitud_prestamo s JOIN equipo e ON e.id = s.equipo_id JOIN inventario i ON i.id = e.inventario_id WHERE s.activo = TRUE AND s.estado = 'activo' AND i.laboratorio_ual_id = $1`,
      [ualId]
    ),
    pool.query(
      `SELECT COUNT(*) AS total FROM solicitud_prestamo s JOIN equipo e ON e.id = s.equipo_id JOIN inventario i ON i.id = e.inventario_id WHERE s.activo = TRUE AND s.estado IN ('pendiente', 'en_cola', 'aprobado') AND i.laboratorio_ual_id = $1`,
      [ualId]
    ),
    pool.query(
      `SELECT COUNT(*) AS total FROM solicitud_prestamo s JOIN equipo e ON e.id = s.equipo_id JOIN inventario i ON i.id = e.inventario_id WHERE s.activo = TRUE AND s.estado = 'finalizado' AND i.laboratorio_ual_id = $1`,
      [ualId]
    ),
    pool.query(
      `
        SELECT COUNT(*) AS total
        FROM inventario i
        JOIN equipo e ON e.inventario_id = i.id
        WHERE i.laboratorio_ual_id = $1
          AND i.tipo_inventario = 'equipo_arka'
          AND i.estado_aprobacion = 'aprobado'
          AND i.activo = TRUE
          AND i.disponible_prestamo = TRUE
          AND e.estado = 'disponible'
          AND NOT EXISTS (
            SELECT 1
            FROM mantenimiento m
            WHERE m.equipo_id = e.id
              AND m.activo = TRUE
              AND m.estado = 'EN_EJECUCION'
          )
      `,
      [ualId]
    ),
  ]);
  return {
    activos: Number(activosRow.rows[0]?.total || 0),
    pendientes: Number(pendientesRow.rows[0]?.total || 0),
    finalizados: Number(finalizadosRow.rows[0]?.total || 0),
    disponibles: Number(disponiblesRow.rows[0]?.total || 0),
  };
}

async function fetchDashboardStatsForUser(usuarioId) {
  return safeFetch(
    async () => {
      const [activosRow, pendientesRow, finalizadosRow, disponiblesRow] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) AS total FROM solicitud_prestamo s WHERE s.solicitante_id = $1 AND s.estado IN ('aprobado', 'activo')`,
          [usuarioId || null]
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM solicitud_prestamo s WHERE s.solicitante_id = $1 AND s.estado IN ('pendiente', 'en_cola')`,
          [usuarioId || null]
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM solicitud_prestamo s WHERE s.solicitante_id = $1 AND s.estado IN ('finalizado', 'cancelado', 'rechazado')`,
          [usuarioId || null]
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM equipo_catalogo e WHERE e.activo = TRUE AND e.estado = 'disponible'`
        ),
      ]);
      return {
        activos: Number(activosRow.rows[0]?.total || 0),
        pendientes: Number(pendientesRow.rows[0]?.total || 0),
        finalizados: Number(finalizadosRow.rows[0]?.total || 0),
        disponibles: Number(disponiblesRow.rows[0]?.total || 0),
      };
    },
    { activos: 0, pendientes: 0, finalizados: 0, disponibles: 0 },
    'fetchDashboardStatsForUser'
  );
}

async function fetchActiveLoansForManagement(req) {
  return safeFetch(
    async () => {
      const scope = await resolveLoanManagementScope(req);
      const params = [];
      const facultadClause = buildFacultyNameScopeClause('eq.facultad', scope, params);
      const laboratorioClause = buildLaboratoryNameScopeClause('eq.laboratorio', scope, params);
      const result = await pool.query(
        `SELECT s.id,
                NULL AS codigo,
                s.fecha_inicio AS fecha_solicitud,
                s.fecha_creacion AS fecha_creacion,
                CASE s.estado
                  WHEN 'aprobado' THEN 'aprobada'
                  WHEN 'activo' THEN 'activa'
                  WHEN 'en_cola' THEN 'por_aprobar'
                  WHEN 'pendiente' THEN 'pendiente'
                  WHEN 'finalizado' THEN 'finalizada'
                  WHEN 'cancelado' THEN 'cerrada'
                  WHEN 'rechazado' THEN 'rechazada'
                  ELSE s.estado
                END AS estado,
                s.categoria_practica AS tipo,
                s.justificacion_academica AS finalidad,
                u.nombre AS nombre_solicitante,
                eq.facultad AS facultad,
                eq.laboratorio AS laboratorio
         FROM solicitud_prestamo s
         LEFT JOIN equipo_catalogo eq ON eq.id = s.equipo_id
         LEFT JOIN usuario u ON u.id = s.usuario_id
        WHERE s.estado IN ('aprobado', 'activo')
        ${facultadClause} ${laboratorioClause}
        ORDER BY s.fecha_inicio DESC NULLS LAST
        LIMIT 8`,
        params
      );
      return (result.rows || []).map((item) => normalizeLoanRecordForDisplay(item, 'finalidad'));
    },
    [],
    'fetchActiveLoansForManagement'
  );
}

async function fetchPendingRequestsForManagement(req) {
  return safeFetch(
    async () => {
      const scope = await resolveLoanManagementScope(req);
      const params = [];
      const facultadClause = buildFacultyNameScopeClause('eq.facultad', scope, params);
      const laboratorioClause = buildLaboratoryNameScopeClause('eq.laboratorio', scope, params);
      const result = await pool.query(
        `SELECT s.id,
                NULL AS codigo,
                s.fecha_inicio AS fecha_solicitud,
                s.fecha_creacion AS fecha_creacion,
                CASE s.estado
                  WHEN 'aprobado' THEN 'aprobada'
                  WHEN 'activo' THEN 'activa'
                  WHEN 'en_cola' THEN 'por_aprobar'
                  WHEN 'pendiente' THEN 'pendiente'
                  WHEN 'finalizado' THEN 'finalizada'
                  WHEN 'cancelado' THEN 'cerrada'
                  WHEN 'rechazado' THEN 'rechazada'
                  ELSE s.estado
                END AS estado,
                s.categoria_practica AS tipo,
                s.justificacion_academica AS finalidad,
                u.nombre AS nombre_solicitante,
                eq.facultad AS facultad,
                eq.laboratorio AS laboratorio
         FROM solicitud_prestamo s
         LEFT JOIN equipo_catalogo eq ON eq.id = s.equipo_id
         LEFT JOIN usuario u ON u.id = s.usuario_id
        WHERE s.estado IN ('pendiente', 'en_cola')
        ${facultadClause} ${laboratorioClause}
        ORDER BY s.fecha_inicio DESC NULLS LAST
        LIMIT 8`,
        params
      );
      return (result.rows || []).map((item) => normalizeLoanRecordForDisplay(item, 'finalidad'));
    },
    [],
    'fetchPendingRequestsForManagement'
  );
}

async function fetchIncomingRequestKeysForManagement(req) {
  const sessionUser = req.session?.user || null;
  const canViewLoans = hasPrestamosPermission(
    sessionUser,
    APP_PERMISSIONS.PRESTAMOS_VIEW_MANAGEMENT
  );
  const canViewPractices = hasPrestamosPermission(
    sessionUser,
    APP_PERMISSIONS.PRESTAMOS_PRACTICES_MANAGE
  );
  if (!canViewLoans && !canViewPractices) return [];

  const scope = await resolveLoanManagementScope(req);
  if (!scope.unrestricted && !scope.facultyIds.length) return [];

  const keys = [];
  if (canViewLoans) {
    const params = [];
    const whereParts = ["sp.estado IN ('pendiente', 'en_cola')"];
    if (!scope.unrestricted) {
      params.push(scope.facultyIds);
      whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
    }
    const laboratoryClause = buildLaboratoryNameScopeClause(
      "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
      scope,
      params
    );
    if (laboratoryClause) {
      whereParts.push(laboratoryClause.replace(/^\s*AND\s+/i, ''));
    }

    const result = await pool.query(
      `
        SELECT DISTINCT sp.id
        FROM solicitud_prestamo sp
        LEFT JOIN equipo_catalogo e ON e.id = sp.equipo_id
        LEFT JOIN ual ul
          ON ul.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
          OR UPPER(ul.nombre) = UPPER(e.laboratorio)
        LEFT JOIN dependencia_facultad f
          ON f.dependencia_facultad_id = ul.facultad_id
        WHERE ${whereParts.join(' AND ')}
        ORDER BY sp.id DESC
        LIMIT 100
      `,
      params
    );
    keys.push(...(result.rows || []).map((row) => `prestamo:${row.id}`));
  }

  if (canViewPractices) {
    const params = [];
    const whereParts = [
      "rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'en_cola')",
    ];
    if (!scope.unrestricted) {
      params.push(scope.facultyIds);
      whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
    }
    const laboratoryClause = buildLaboratoryNameScopeClause('rp.laboratorio', scope, params);
    if (laboratoryClause) {
      whereParts.push(laboratoryClause.replace(/^\s*AND\s+/i, ''));
    }

    const result = await pool.query(
      `
        SELECT DISTINCT rp.id
        FROM reserva_practica rp
        LEFT JOIN dependencia_facultad f
          ON UPPER(f.nombre) = UPPER(rp.facultad)
        WHERE ${whereParts.join(' AND ')}
        ORDER BY rp.id DESC
        LIMIT 100
      `,
      params
    );
    keys.push(...(result.rows || []).map((row) => `practica:${row.id}`));
  }

  return keys;
}

async function fetchActiveLoansForUser(usuarioId) {
  return safeFetch(
    async () => {
      const result = await pool.query(
        `SELECT s.id,
                NULL AS codigo,
                s.fecha_inicio AS fecha_solicitud,
                s.fecha_creacion AS fecha_creacion,
                CASE s.estado
                  WHEN 'aprobado' THEN 'aprobada'
                  WHEN 'activo' THEN 'activa'
                  WHEN 'en_cola' THEN 'por_aprobar'
                  WHEN 'pendiente' THEN 'pendiente'
                  WHEN 'finalizado' THEN 'finalizada'
                  WHEN 'cancelado' THEN 'cerrada'
                  WHEN 'rechazado' THEN 'rechazada'
                  ELSE s.estado
                END AS estado,
                s.categoria_practica AS tipo,
                s.justificacion_academica AS finalidad,
                u.nombre AS nombre_solicitante,
                eq.facultad AS facultad,
                eq.laboratorio AS laboratorio
         FROM solicitud_prestamo s
         LEFT JOIN equipo_catalogo eq ON eq.id = s.equipo_id
         LEFT JOIN usuario u ON u.id = s.usuario_id
        WHERE s.usuario_id = $1 AND s.estado IN ('aprobado', 'activo')
        ORDER BY s.fecha_inicio DESC NULLS LAST
        LIMIT 8`,
        [usuarioId || null]
      );
      return (result.rows || []).map((item) => normalizeLoanRecordForDisplay(item, 'finalidad'));
    },
    [],
    'fetchActiveLoansForUser'
  );
}

async function fetchPendingRequestsForUser(usuarioId) {
  return safeFetch(
    async () => {
      const result = await pool.query(
        `SELECT s.id,
                NULL AS codigo,
                s.fecha_inicio AS fecha_solicitud,
                s.fecha_creacion AS fecha_creacion,
                CASE s.estado
                  WHEN 'aprobado' THEN 'aprobada'
                  WHEN 'activo' THEN 'activa'
                  WHEN 'en_cola' THEN 'por_aprobar'
                  WHEN 'pendiente' THEN 'pendiente'
                  WHEN 'finalizado' THEN 'finalizada'
                  WHEN 'cancelado' THEN 'cerrada'
                  WHEN 'rechazado' THEN 'rechazada'
                  ELSE s.estado
                END AS estado,
                s.categoria_practica AS tipo,
                s.justificacion_academica AS finalidad,
                u.nombre AS nombre_solicitante,
                eq.facultad AS facultad,
                eq.laboratorio AS laboratorio
         FROM solicitud_prestamo s
         LEFT JOIN equipo_catalogo eq ON eq.id = s.equipo_id
         LEFT JOIN usuario u ON u.id = s.usuario_id
        WHERE s.usuario_id = $1 AND s.estado IN ('pendiente', 'en_cola')
        ORDER BY s.fecha_inicio DESC NULLS LAST
        LIMIT 8`,
        [usuarioId || null]
      );
      return (result.rows || []).map((item) => normalizeLoanRecordForDisplay(item, 'finalidad'));
    },
    [],
    'fetchPendingRequestsForUser'
  );
}

async function fetchRecentActivityForManagement() {
  return safeFetch(
    async () => {
      const params = [];
      const actionsFilter = PRESTAMOS_AUDIT_ACTIONS.length
        ? `AND a.accion = ANY($${params.length + 1}::text[])`
        : '';
      if (PRESTAMOS_AUDIT_ACTIONS.length) {
        params.push(PRESTAMOS_AUDIT_ACTIONS);
      }
      const result = await pool.query(
        `SELECT a.id, a.accion, a.entidad_tipo, a.entidad_id, a.fecha_creacion, a.usuario_nombre, a.detalle FROM auditoria a WHERE a.modulo = 'prestamos' ${actionsFilter} ORDER BY a.fecha_creacion DESC NULLS LAST LIMIT 10`,
        params
      );
      return result.rows || [];
    },
    [],
    'fetchRecentActivityForManagement'
  );
}

async function fetchRecentActivityForUser(usuarioId) {
  return safeFetch(
    async () => {
      const result = await pool.query(
        `SELECT a.id, a.accion, a.entidad_tipo, a.entidad_id, a.fecha_creacion, a.usuario_nombre, a.detalle FROM auditoria a WHERE a.modulo = 'prestamos' AND a.usuario_id = $1 ORDER BY a.fecha_creacion DESC NULLS LAST LIMIT 10`,
        [usuarioId || null]
      );
      return result.rows || [];
    },
    [],
    'fetchRecentActivityForUser'
  );
}

function parseIsoDateParts(value) {
  const text = String(value || '');
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function formatIsoDateFromUtc(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addDaysToIsoDate(value, days) {
  const parts = parseIsoDateParts(value);
  if (!parts) return value;
  const base = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  base.setUTCDate(base.getUTCDate() + Number(days || 0));
  return formatIsoDateFromUtc(base);
}

function getFreePracticeDateRange() {
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const parts = parseIsoDateParts(today);
  if (!parts) return { start: today, end: today };
  const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const monday = addDaysToIsoDate(today, -((weekday + 6) % 7));
  return { start: today, end: addDaysToIsoDate(monday, 13) };
}

function normalizeTimeText(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.slice(0, 5);
}

function describePracticeType(tipoPractica, modalidadLibre) {
  const tipo = String(tipoPractica || '').toLowerCase();
  if (tipo === 'docente') {
    return 'Clase docente';
  }
  const modalidad = String(modalidadLibre || '').toLowerCase();
  if (modalidad === 'uno_a_varios') {
    return 'Práctica libre (uno a varios)';
  }
  if (modalidad === 'varios_a_uno') {
    return 'Práctica libre (varios a uno)';
  }
  return 'Práctica libre';
}

function compareScheduleEvents(a, b) {
  const left = `${a.date} ${a.startTime}`;
  const right = `${b.date} ${b.startTime}`;
  return left.localeCompare(right);
}

async function fetchLaboratoristaWeekSchedule(req, options = {}) {
  const rangeStart = String(options.rangeStart || '');
  const rangeEnd = String(options.rangeEnd || '');
  const scope = await resolveLoanManagementScope(req);
  const params = [rangeStart, rangeEnd];
  const whereParts = ['s.activo = TRUE', 'hs.activo = TRUE'];

  if (!scope.unrestricted) {
    const facultyClause = buildFacultyNameScopeClause('f.nombre', scope, params);
    const laboratoryClause = buildLaboratoryNameScopeClause('u.nombre', scope, params);
    if (facultyClause) whereParts.push(facultyClause.trim().replace(/^AND\s+/i, ''));
    if (laboratoryClause) whereParts.push(laboratoryClause.trim().replace(/^AND\s+/i, ''));
  }

  if (!scope.unrestricted && !scope.facultyIds.length && !scope.laboratoryNames.length) {
    return [];
  }

  const result = await pool.query(
    `
      SELECT
        u.ual_id,
        u.nombre AS laboratorio,
        f.nombre AS facultad,
        s.nombre AS sala,
        hs.fecha,
        hs.dia_semana,
        hs.hora_inicio,
        hs.hora_fin,
        hs.tipo_practica,
        hs.modalidad_libre
      FROM sala s
      JOIN ual u ON u.ual_id = s.ual_id
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      JOIN horario_sala hs ON hs.sala_id = s.id
      WHERE ${whereParts.join(' AND ')}
        AND (
          (hs.fecha IS NOT NULL AND hs.fecha BETWEEN $1::date AND $2::date)
          OR hs.fecha IS NULL
        )
      ORDER BY u.nombre ASC, hs.fecha ASC NULLS LAST, hs.dia_semana ASC NULLS LAST, hs.hora_inicio ASC
    `,
    params
  );

  return result.rows || [];
}

async function fetchLaboratoristaDashboardData(req, options = {}) {
  const laboratorios = await fetchLaboratoryActivationOverview(req);
  if (
    !options.includeOperations ||
    !laboratorios.some((laboratorio) => laboratorio.loanActivated)
  ) {
    return {
      laboratorios,
      eventsByDay: [],
      laboratoryTimeline: [],
      pendingRequests: [],
      liveRequestKeys: [],
      todayDate: '',
      nowTime: '',
    };
  }

  const currentTimeResult = await pool.query(
    `
      SELECT
        TO_CHAR(NOW() AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD') AS today_date,
        TO_CHAR(NOW() AT TIME ZONE 'America/Bogota', 'HH24:MI') AS now_time,
        EXTRACT(DOW FROM NOW() AT TIME ZONE 'America/Bogota')::int AS today_dow
    `
  );
  const nowRow = currentTimeResult.rows[0] || {};
  const todayDate = String(nowRow.today_date || '');
  const nowTime = String(nowRow.now_time || '');
  const todayDow = Number(nowRow.today_dow || 0);
  const mondayOffset = (todayDow + 6) % 7;
  const rangeStart = addDaysToIsoDate(todayDate, -mondayOffset);
  const rangeEnd = addDaysToIsoDate(rangeStart, 6);
  const weekDates = Array.from({ length: 7 }, function (_, index) {
    return addDaysToIsoDate(rangeStart, index);
  });
  const weekdayKeys = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];
  const dayNameMap = {
    lunes: 'Lunes',
    martes: 'Martes',
    miercoles: 'Miércoles',
    jueves: 'Jueves',
    viernes: 'Viernes',
    sabado: 'Sábado',
    domingo: 'Domingo',
  };
  const dowToDate = {
    1: weekDates[0],
    2: weekDates[1],
    3: weekDates[2],
    4: weekDates[3],
    5: weekDates[4],
    6: weekDates[5],
    0: weekDates[6],
  };

  const [scheduleRows, pendingRequests] = await Promise.all([
    fetchLaboratoristaWeekSchedule(req, { rangeStart, rangeEnd }),
    fetchPendingRequestsForManagement(req),
  ]);

  const events = [];
  for (const row of scheduleRows) {
    const specificDate = row.fecha
      ? String(row.fecha).slice(0, 10)
      : dowToDate[Number(row.dia_semana || 0)] || '';
    if (!specificDate || specificDate < rangeStart || specificDate > rangeEnd) {
      continue;
    }
    const startTime = normalizeTimeText(row.hora_inicio);
    const endTime = normalizeTimeText(row.hora_fin);
    const status =
      specificDate === todayDate && startTime <= nowTime && endTime > nowTime
        ? 'current'
        : specificDate < todayDate || (specificDate === todayDate && endTime <= nowTime)
          ? 'past'
          : 'upcoming';

    events.push({
      ualId: Number(row.ual_id || 0),
      laboratorio: sanitizeText(row.laboratorio),
      facultad: sanitizeText(row.facultad),
      sala: sanitizeText(row.sala),
      date: specificDate,
      startTime,
      endTime,
      practiceType: describePracticeType(row.tipo_practica, row.modalidad_libre),
      status,
      isRecurring: !row.fecha && Number.isInteger(Number(row.dia_semana)),
    });
  }

  events.sort(compareScheduleEvents);

  const eventsByDay = weekDates.map(function (date, index) {
    return {
      key: weekdayKeys[index],
      label: dayNameMap[weekdayKeys[index]],
      date,
      isToday: date === todayDate,
      events: events.filter((event) => event.date === date),
    };
  });

  const timelineByLab = new Map();
  for (const event of events) {
    if (!timelineByLab.has(event.ualId)) {
      timelineByLab.set(event.ualId, []);
    }
    timelineByLab.get(event.ualId).push(event);
  }

  const laboratoryTimeline = (laboratorios || []).map(function (laboratorio) {
    const labEvents = (timelineByLab.get(Number(laboratorio.ualId)) || []).sort(
      compareScheduleEvents
    );
    const current = labEvents.find((item) => item.status === 'current') || null;
    const next = labEvents.find((item) => item.status === 'upcoming') || null;
    const past = [...labEvents].reverse().find((item) => item.status === 'past') || null;
    return {
      ualId: laboratorio.ualId,
      laboratorio: laboratorio.laboratorio,
      facultad: laboratorio.facultad,
      completion: laboratorio.completion,
      state: laboratorio.state,
      canActivateLoans: laboratorio.canActivateLoans,
      currentEvent: current,
      nextEvent: next,
      lastEvent: past,
      eventCountWeek: labEvents.length,
    };
  });

  return {
    laboratorios: laboratorios || [],
    eventsByDay,
    laboratoryTimeline,
    pendingRequests: (pendingRequests || []).slice(0, 8),
    todayDate,
    nowTime,
  };
}

async function renderLaboratoristaDashboard(req, res) {
  try {
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const liveRequestKeys = await safeFetch(
      async () => fetchIncomingRequestKeysForManagement(req),
      [],
      'fetchIncomingRequestKeysForManagement'
    );
    const data = await fetchLaboratoristaDashboardData(req);
    const activatedLaboratories = data.laboratorios.filter(
      (laboratorio) => laboratorio.loanActivated
    );
    if (activatedLaboratories.length) {
      const requestedUalId = Number.parseInt(String(req.query.laboratorio || ''), 10);
      const sessionUalId = Number.parseInt(String(req.session?.loanLabDashboardUalId || ''), 10);
      const selectedLaboratorio =
        activatedLaboratories.find((laboratorio) => Number(laboratorio.ualId) === requestedUalId) ||
        activatedLaboratories.find((laboratorio) => Number(laboratorio.ualId) === sessionUalId) ||
        activatedLaboratories[0];
      const allowedRoutes = await fetchPrestamosAllowedMenuRoutes(roles, pool);
      const modules = buildLaboratoryManagementModules(allowedRoutes, selectedLaboratorio);
      return res.redirect(
        modules[0]?.href ||
          `/milab/prestamos/activacion/laboratorios/${selectedLaboratorio.ualId}/gestion`
      );
    }

    const requestedUalId = Number.parseInt(String(req.query.laboratorio || ''), 10);
    const selectedIndex = Math.max(
      0,
      data.laboratorios.findIndex((laboratorio) => Number(laboratorio.ualId) === requestedUalId)
    );
    return res.render('home/prestamos/dashboard_laboratorista', {
      title: 'Prestamos',
      user: req.session?.user || null,
      tipo: 'laboratorista',
      roles,
      errorMessage: '',
      laboratorios: data.laboratorios,
      liveRequestKeys,
      selectedIndex,
      previousLaboratorio:
        data.laboratorios.length > 1
          ? data.laboratorios[
              (selectedIndex - 1 + data.laboratorios.length) % data.laboratorios.length
            ]
          : null,
      nextLaboratorio:
        data.laboratorios.length > 1
          ? data.laboratorios[(selectedIndex + 1) % data.laboratorios.length]
          : null,
    });
  } catch (error) {
    console.error('[Dashboard Prestamos] Error renderizando dashboard laboratorista:', error);
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    return res.render('home/prestamos/dashboard_laboratorista', {
      title: 'Prestamos',
      user: req.session?.user || null,
      tipo: 'laboratorista',
      roles,
      laboratorios: [],
      liveRequestKeys: [],
      selectedIndex: 0,
      previousLaboratorio: null,
      nextLaboratorio: null,
      errorMessage: 'No fue posible cargar tus laboratorios. Intenta nuevamente más tarde.',
    });
  }
}

async function renderPrestamosDashboard(req, res) {
  try {
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    if (!roles.length) {
      return res.redirect('/milab/auth/login');
    }
    const primaryRole = getPrimaryRole(roles);
    if (primaryRole === 'laboratorista') {
      return renderLaboratoristaDashboard(req, res);
    }
    const isManagementRole = ['admin', 'coordinador', 'laboratorista', 'monitor'].includes(
      primaryRole
    );
    const usuario = await fetchUsuarioBySession(req);
    const usuarioId = usuario?.id ? Number(usuario.id) : null;
    const allowedRoutes = await safeFetch(
      async () => fetchPrestamosAllowedMenuRoutes(roles, pool),
      null,
      'fetchPrestamosAllowedMenuRoutes'
    );
    const moduleCards = buildDashboardModuleCardsFromRoutes(allowedRoutes, primaryRole);
    const quickLinks = buildDashboardQuickLinksFromRoutes(allowedRoutes, primaryRole);
    let stats = { activos: 0, pendientes: 0, finalizados: 0, disponibles: 0 };
    let activeLoans = [];
    let pendingRequests = [];
    let recentActivity = [];
    let liveRequestKeys = [];
    if (isManagementRole) {
      liveRequestKeys = await safeFetch(
        async () => fetchIncomingRequestKeysForManagement(req),
        [],
        'fetchIncomingRequestKeysForManagement'
      );
      [stats, activeLoans, pendingRequests, recentActivity] = await Promise.all([
        fetchDashboardStatsForManagement(req),
        fetchActiveLoansForManagement(req),
        fetchPendingRequestsForManagement(req),
        fetchRecentActivityForManagement(),
      ]);
    } else {
      [stats, activeLoans, pendingRequests, recentActivity] = await Promise.all([
        fetchDashboardStatsForUser(usuarioId),
        fetchActiveLoansForUser(usuarioId),
        fetchPendingRequestsForUser(usuarioId),
        fetchRecentActivityForUser(usuarioId),
      ]);
    }
    return res.render('home/prestamos/dashboard', {
      title: 'Prestamos',
      user: req.session?.user || null,
      tipo: primaryRole,
      roles,
      stats,
      activeLoans,
      pendingRequests,
      liveRequestKeys,
      moduleCards,
      quickLinks,
      recentActivity,
    });
  } catch (error) {
    console.error('[Dashboard Prestamos] Error renderizando dashboard:', error);
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const primaryRole = getPrimaryRole(roles);
    const allowedRoutes = null;
    const moduleCards = buildDashboardModuleCardsFromRoutes(allowedRoutes, primaryRole);
    const quickLinks = buildDashboardQuickLinksFromRoutes(allowedRoutes, primaryRole);
    const fallbackStats = { activos: 0, pendientes: 0, finalizados: 0, disponibles: 0 };
    return res.render('home/prestamos/dashboard', {
      title: 'Prestamos',
      user: req.session?.user || null,
      tipo: primaryRole,
      roles,
      stats: fallbackStats,
      activeLoans: [],
      pendingRequests: [],
      moduleCards,
      quickLinks,
      recentActivity: [],
    });
  }
}

router.get('/', async function (req, res) {
  const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
  if (!roles.length) {
    return res.redirect('/milab/auth/login');
  }
  if (roles.includes('estudiante') && sanitizeText(req.query.origen) === 'by_request') {
    const facultad = sanitizeText(req.query.facultad);
    const laboratorio = sanitizeText(req.query.laboratorio);
    const ualCode = sanitizeText(req.query.ual);
    const ualId = decodePublicUalCode(ualCode);
    try {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario) {
        throw new Error('No fue posible identificar al estudiante para cargar el QR.');
      }
      const estadoSanciones = await fetchStudentSanctionsStatus(usuario.id);
      const options =
        ualId || (!ualCode && facultad && laboratorio)
          ? await fetchByRequestLoanOptions(facultad, laboratorio, roles, ualId)
          : {
              facultad,
              laboratorio,
              solicitudOpciones: [],
              laboratorioActivo: false,
            };

      return res.render('home/prestamos/solicitudes/solicitar-opciones', {
        ...options,
        sancionesActivas: estadoSanciones.total,
        bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
        errorMessage:
          !ualCode && (!facultad || !laboratorio)
            ? 'El código QR no contiene la facultad y el laboratorio requeridos.'
            : options.laboratorioActivo
              ? ''
              : 'Este laboratorio no tiene los préstamos activos o ya no está disponible.',
      });
    } catch (error) {
      console.error('Error cargando opciones de préstamo desde QR:', error);
      return res.render('home/prestamos/solicitudes/solicitar-opciones', {
        facultad,
        laboratorio,
        solicitudOpciones: [],
        sancionesActivas: 0,
        bloqueoReciboPago: false,
        errorMessage: 'No fue posible cargar las opciones del laboratorio. Intenta nuevamente.',
      });
    }
  }
  if (roles.includes('estudiante')) {
    return res.redirect('/milab/prestamos/solicitar');
  }
  return renderPrestamosDashboard(req, res);
});

router.get('/dashboard', renderPrestamosDashboard);

const INVENTARIO_MENU_ROUTE = '/milab/prestamos/inventario';
const EQUIPOS_MENU_ROUTE = '/milab/prestamos/equipos';
const SOLICITAR_MENU_ROUTE = '/milab/prestamos/solicitar';
const MIS_SOLICITUDES_MENU_ROUTE = '/milab/prestamos/mis-solicitudes';
const GESTION_SOLICITUDES_MENU_ROUTE = '/milab/prestamos/gestion-solicitudes';
const ENTREGA_EQUIPOS_MENU_ROUTE = '/milab/prestamos/entrega-equipos';
const INCIDENCIAS_MENU_ROUTE = '/milab/prestamos/incidencias';
const PRACTICAS_GESTION_MENU_ROUTE = '/milab/prestamos/practicas/gestion';
const SALAS_MENU_ROUTE = '/milab/prestamos/salas';
const REPORTES_MENU_ROUTE = '/milab/prestamos/reportes';
const AUDITORIA_MENU_ROUTE = '/milab/prestamos/auditoria';
const PARAMETRIZACIONES_MENU_ROUTE = '/milab/prestamos/admin/parametrizaciones';
const PRACTICAS_CONFIG_MENU_ROUTE = '/milab/prestamos/coordinador/practicas/config';
const ACTIVACION_LABS_MENU_ROUTE = '/milab/prestamos/activacion/laboratorios';
const COORDINADOR_FIRMA_ROUTE = '/milab/prestamos/coordinador/firma';
const UAL_INFO_MENU_ROUTE = '/milab/prestamos/editar-ual';

const LABORATORY_MANAGEMENT_MODULES = [
  {
    route: GESTION_SOLICITUDES_MENU_ROUTE,
    title: 'Gestión de Solicitudes',
    icon: 'bi-inbox',
  },
  {
    route: ENTREGA_EQUIPOS_MENU_ROUTE,
    title: 'Entrega y devolución',
    icon: 'bi-arrow-left-right',
  },
  { route: INCIDENCIAS_MENU_ROUTE, title: 'Incidencias', icon: 'bi-exclamation-triangle' },
  { route: REPORTES_MENU_ROUTE, title: 'Reportes', icon: 'bi-bar-chart' },
  { route: AUDITORIA_MENU_ROUTE, title: 'Auditoría', icon: 'bi-journal-check' },
  {
    route: PRACTICAS_CONFIG_MENU_ROUTE,
    title: 'Configuración de prácticas',
    icon: 'bi-sliders',
  },
  {
    route: PRACTICAS_GESTION_MENU_ROUTE,
    title: 'Gestión de prácticas',
    icon: 'bi-mortarboard',
  },
  {
    route: PARAMETRIZACIONES_MENU_ROUTE,
    title: 'Parametrizaciones',
    icon: 'bi-gear',
  },
  { route: SALAS_MENU_ROUTE, title: 'Horarios', icon: 'bi-calendar-week' },
  {
    route: UAL_INFO_MENU_ROUTE,
    permissionRoute: SALAS_MENU_ROUTE,
    title: 'Editar información de la UAL',
    icon: 'bi-building-gear',
  },
];

function buildLaboratoryManagementModules(allowedRoutes, laboratorio) {
  const ualId = Number(laboratorio?.ualId || 0);
  if (!(allowedRoutes instanceof Set) || !ualId) {
    return [];
  }

  const dashboardUrl = `/milab/prestamos/activacion/laboratorios/${ualId}/gestion`;
  return LABORATORY_MANAGEMENT_MODULES.filter(
    (module) =>
      allowedRoutes.has(module.permissionRoute || module.route) &&
      (module.route !== SALAS_MENU_ROUTE || Number(laboratorio.counters?.salaReferenciaId) > 0)
  ).map((module) => {
    let href = `${module.route}?laboratorio=${ualId}`;
    if (module.route === SALAS_MENU_ROUTE) {
      href = `/milab/prestamos/salas/${Number(laboratorio.counters.salaReferenciaId)}/horarios?dashboard=1&laboratorio=${ualId}&returnTo=${encodeURIComponent(dashboardUrl)}`;
    } else if (module.route === UAL_INFO_MENU_ROUTE) {
      const params = new URLSearchParams({
        ual_id: String(ualId),
        facultad: sanitizeText(laboratorio.facultad),
        laboratorio: String(ualId),
        mode: 'ual_info',
        returnTo: dashboardUrl,
      });
      href = `${SALAS_MENU_ROUTE}?${params.toString()}`;
    }
    return { ...module, href };
  });
}

function isLaboratoryManagementModulePath(pathname) {
  return pathname === '/salas' || Boolean(findLaboratoryManagementModule(pathname));
}

function findLaboratoryManagementModule(pathname) {
  return (
    LABORATORY_MANAGEMENT_MODULES.find((module) => {
      if (module.route === SALAS_MENU_ROUTE) {
        return /^\/salas\/\d+\/horarios(?:\/|$)/.test(pathname);
      }
      const localPath = module.route.replace('/milab/prestamos', '');
      return pathname === localPath || pathname.startsWith(`${localPath}/`);
    }) || null
  );
}

function buildLaboratoryCarouselHref(laboratorio, allowedRoutes, currentModule) {
  if (!laboratorio.loanActivated) {
    return `/milab/prestamos/activacion/laboratorios/${laboratorio.ualId}`;
  }

  const modules = buildLaboratoryManagementModules(allowedRoutes, laboratorio);
  const module =
    modules.find((candidate) => candidate.route === currentModule?.route) || modules[0];
  return module?.href || `/milab/prestamos/activacion/laboratorios/${laboratorio.ualId}/gestion`;
}

const ROLES_RESERVATION_RULES_EDITORS = new Set(['admin', 'coordinador']);
const ROLES_SCHEMA_CATALOG_EDITORS = new Set(['admin', 'laboratorista']);

function canEditReservationRulesByRole(rolesOrRequest) {
  const normalized = Array.isArray(rolesOrRequest)
    ? normalizeRoles(rolesOrRequest)
    : normalizeRoles(rolesOrRequest?.session?.user?.roles || rolesOrRequest?.session?.user?.tipo);
  return normalized.some((role) => ROLES_RESERVATION_RULES_EDITORS.has(role));
}

function canEditSchemaAndCatalogByRole(rolesOrRequest) {
  const normalized = Array.isArray(rolesOrRequest)
    ? normalizeRoles(rolesOrRequest)
    : normalizeRoles(rolesOrRequest?.session?.user?.roles || rolesOrRequest?.session?.user?.tipo);
  return normalized.some((role) => ROLES_SCHEMA_CATALOG_EDITORS.has(role));
}

const ALLOWED_INSTITUTIONAL_FORMAT_FILES = new Set([
  'GL-PR-001-FR-001.pdf',
  'GL-PR-001-FR-002.pdf',
  'GL-PR-001-FR-004.pdf',
  'GL-PR-001-FR-006.pdf',
  'GL-PR-001-FR-012.pdf',
]);

const INSTITUTIONAL_FORMATS_DIRECTORY = path.join(__dirname, '..', '..', 'public', 'formatos');
const PDF_FONT_REGULAR = path.join(
  __dirname,
  '..',
  '..',
  'public',
  'fonts',
  'NotoSansJP-Regular.otf'
);
const PDF_FONT_BOLD = path.join(__dirname, '..', '..', 'public', 'fonts', 'NotoSansJP-Bold.otf');
const PDF_ESCUDO_PATH = path.join(
  __dirname,
  '..',
  '..',
  'public',
  'img',
  'Logo_Escudo_Verticall.jpg'
);
const PDF_SIGUD_PATH = path.join(__dirname, '..', '..', 'public', 'img', 'logo_sigud.jpg');
const PDF_MILAB_HEADER_PATH = path.join(
  __dirname,
  '..',
  '..',
  'public',
  'img',
  'email_header_milab.png'
);
const PDF_UD_FOOTER_PATH = path.join(
  __dirname,
  '..',
  '..',
  'public',
  'img',
  'Logo_Escudo_Acreditacion_Horizontal_Blanco.png'
);

const requireInventarioAccess = requirePermissions(APP_PERMISSIONS.PRESTAMOS_INVENTORY_ADMIN, {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de inventario.',
  limit: 'loginOnly',
});

function createMenuPermissionMiddleware(route) {
  return async function requireMenuPermission(req, res, next) {
    try {
      const user = req.session?.user;
      const roles = normalizeRoles(user?.roles || user?.tipo);

      if (!user || !roles.length) {
        return renderAuthError(res, {
          message: 'Acceso denegado',
          message2: 'Debe iniciar sesion para continuar.',
          limit: 'loginOnly',
        });
      }

      const menuResult = await pool.query(
        `
          SELECT id
          FROM menu_item
          WHERE route = $1
            AND activo = TRUE
        `,
        [route]
      );

      if (!menuResult.rows.length) {
        return next();
      }

      const menuIds = menuResult.rows.map((row) => row.id);

      const permissionResult = await pool.query(
        `
          SELECT 1
          FROM rol_permiso rp
          JOIN rol r ON r.id = rp.rol_id
          WHERE rp.menu_item_id = ANY($1)
            AND rp.can_view = TRUE
            AND rp.activo = TRUE
            AND r.nombre = ANY($2::text[])
          LIMIT 1
        `,
        [menuIds, roles]
      );

      if (!permissionResult.rows.length) {
        return renderAuthError(res, {
          message: 'Acceso denegado',
          message2: 'No tienes permisos para este modulo.',
          limit: 'loginOnly',
        });
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}

const requireInventarioAuthorized = [
  requireInventarioAccess,
  createMenuPermissionMiddleware(INVENTARIO_MENU_ROUTE),
];

const requireEquiposAccess = requirePermissions(APP_PERMISSIONS.PRESTAMOS_EQUIPMENT_ADMIN, {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de equipos.',
  limit: 'loginOnly',
});

const requireEquiposAuthorized = [
  requireEquiposAccess,
  createMenuPermissionMiddleware(EQUIPOS_MENU_ROUTE),
];

const requireSolicitudesAccess = requireRoles(['estudiante', 'docente'], {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de solicitudes de prestamo.',
  limit: 'loginOnly',
});

const requireSolicitudesAuthorized = [
  requireSolicitudesAccess,
  createMenuPermissionMiddleware(SOLICITAR_MENU_ROUTE),
];

const requireMisSolicitudesAuthorized = [
  requireSolicitudesAccess,
  createMenuPermissionMiddleware(MIS_SOLICITUDES_MENU_ROUTE),
];

const requireStudentNotificationsAuthorized = [
  requireRoles('estudiante', {
    message: 'Acceso denegado',
    message2: 'Solo los estudiantes pueden consultar sus notificaciones de préstamos.',
    limit: 'loginOnly',
  }),
  createMenuPermissionMiddleware(MIS_SOLICITUDES_MENU_ROUTE),
];

const requireGestionSolicitudesAccess = requirePermissions(
  APP_PERMISSIONS.PRESTAMOS_VIEW_MANAGEMENT,
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para acceder a la gestion de solicitudes de prestamo.',
    limit: 'loginOnly',
  }
);

const requireGestionSolicitudesAuthorized = [
  requireGestionSolicitudesAccess,
  createMenuPermissionMiddleware(GESTION_SOLICITUDES_MENU_ROUTE),
];

const requireLiveRequestUpdates = requirePermissions(
  [APP_PERMISSIONS.PRESTAMOS_VIEW_MANAGEMENT, APP_PERMISSIONS.PRESTAMOS_PRACTICES_MANAGE],
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para consultar solicitudes pendientes.',
    limit: 'loginOnly',
  }
);

router.get('/api/solicitudes-pendientes', requireLiveRequestUpdates, async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const keys = await fetchIncomingRequestKeysForManagement(req);
    return res.json({ keys });
  } catch (error) {
    console.error('Error consultando solicitudes nuevas para el dashboard de préstamos:', error);
    return res.status(500).json({
      success: false,
      message: 'No fue posible consultar las solicitudes pendientes.',
    });
  }
});

router.get(
  '/api/solicitudes-pendientes/events',
  requireLiveRequestUpdates,
  async function (req, res) {
    try {
      const scope = await resolveLoanManagementScope(req);
      let ualIds = scope.ualIds || [];
      if (!scope.unrestricted && !ualIds.length && scope.facultyIds.length) {
        const result = await pool.query(
          'SELECT ual_id FROM ual WHERE activo = TRUE AND facultad_id = ANY($1::int[])',
          [scope.facultyIds]
        );
        ualIds = (result.rows || []).map((row) => row.ual_id);
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      res.write('retry: 5000\n: connected\n\n');

      const unsubscribe = subscribeIncomingRequestEvents(res, {
        unrestricted: scope.unrestricted,
        ualIds,
      });
      res.on('close', unsubscribe);
    } catch (error) {
      console.error('Error abriendo notificaciones en tiempo real del dashboard:', error);
      if (res.headersSent) return res.end();
      return res.status(500).json({
        success: false,
        message: 'No fue posible activar las notificaciones en tiempo real.',
      });
    }
  }
);

const requireEntregaEquiposAccess = requirePermissions(
  [
    APP_PERMISSIONS.PRESTAMOS_DELIVER,
    APP_PERMISSIONS.PRESTAMOS_RECEIVE,
    APP_PERMISSIONS.PRESTAMOS_INCIDENT_CREATE,
  ],
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para acceder al modulo de entrega y devolucion.',
    limit: 'loginOnly',
  }
);

const requireEntregaEquiposAuthorized = [
  requireEntregaEquiposAccess,
  createMenuPermissionMiddleware(ENTREGA_EQUIPOS_MENU_ROUTE),
];

const requireIncidenciasAccess = requirePermissions(APP_PERMISSIONS.PRESTAMOS_INCIDENT_VIEW, {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de incidencias.',
  limit: 'loginOnly',
});

const requireIncidenciasAuthorized = [
  requireIncidenciasAccess,
  createMenuPermissionMiddleware(INCIDENCIAS_MENU_ROUTE),
];

const requirePracticasAccess = requireRoles(['estudiante', 'docente'], {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de practicas.',
  limit: 'loginOnly',
});

const requirePracticasAuthorized = [requirePracticasAccess];

const requireMisPracticasAuthorized = [requirePracticasAccess];

const requireGestionPracticasAccess = requirePermissions(
  APP_PERMISSIONS.PRESTAMOS_PRACTICES_MANAGE,
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para acceder a la gestion de practicas.',
    limit: 'loginOnly',
  }
);

const requireGestionPracticasAuthorized = [
  requireGestionPracticasAccess,
  createMenuPermissionMiddleware(PRACTICAS_GESTION_MENU_ROUTE),
];

const requireSalasAccess = requirePermissions(APP_PERMISSIONS.PRESTAMOS_ROOMS_MANAGE, {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de salas.',
  limit: 'loginOnly',
});

const requireSalasAuthorized = [
  requireSalasAccess,
  createMenuPermissionMiddleware(SALAS_MENU_ROUTE),
];

const requireReportesAccess = requirePermissions(APP_PERMISSIONS.PRESTAMOS_REPORTS_VIEW, {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder al modulo de reportes de prestamos.',
  limit: 'loginOnly',
});

const requireReportesAuthorized = [
  requireReportesAccess,
  createMenuPermissionMiddleware(REPORTES_MENU_ROUTE),
];

const requireAuditoriaAccess = requirePermissions(APP_PERMISSIONS.PRESTAMOS_AUDIT_VIEW, {
  message: 'Acceso denegado',
  message2: 'No tienes permisos para acceder a la auditoria de prestamos.',
  limit: 'loginOnly',
});

const requireAuditoriaAuthorized = [
  requireAuditoriaAccess,
  createMenuPermissionMiddleware(AUDITORIA_MENU_ROUTE),
];

const requireParametrizacionesAccess = requirePermissions(
  APP_PERMISSIONS.PRESTAMOS_PARAMETERS_ADMIN,
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para acceder a las parametrizaciones de prestamos.',
    limit: 'loginOnly',
  }
);

const requireParametrizacionesAuthorized = [
  requireParametrizacionesAccess,
  createMenuPermissionMiddleware(PARAMETRIZACIONES_MENU_ROUTE),
];

const requireActivacionLaboratoriosAccess = requireRoles(
  ['admin', 'coordinador', 'laboratorista', 'monitor'],
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para consultar la activacion de laboratorios.',
    limit: 'loginOnly',
  }
);

const requireActivacionLaboratoriosAuthorized = [
  requireActivacionLaboratoriosAccess,
  createMenuPermissionMiddleware(ACTIVACION_LABS_MENU_ROUTE),
];

const requirePracticasConfigAccess = requirePermissions(
  APP_PERMISSIONS.PRESTAMOS_PRACTICES_CONFIG,
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para acceder a la configuracion de practicas.',
    limit: 'loginOnly',
  }
);

const requirePracticasConfigAuthorized = [
  requirePracticasConfigAccess,
  createMenuPermissionMiddleware(PRACTICAS_CONFIG_MENU_ROUTE),
];

const requireCoordinatorSignatureAccess = requirePermissions(
  APP_PERMISSIONS.PRESTAMOS_COORDINATOR_SIGNATURE,
  {
    message: 'Acceso denegado',
    message2: 'Solo los coordinadores pueden administrar su firma.',
    limit: 'loginOnly',
  }
);

const requireCoordinatorSignatureAuthorized = [requireCoordinatorSignatureAccess];

router.use(async function attachLaboratoryManagementContext(req, res, next) {
  if (!isLaboratoryManagementModulePath(req.path)) {
    return next();
  }

  const queryUalId = Number.parseInt(String(req.query.laboratorio || ''), 10);
  if (Number.isInteger(queryUalId) && queryUalId > 0 && req.session) {
    req.session.loanLabDashboardUalId = queryUalId;
  }

  if (!['GET', 'HEAD'].includes(String(req.method || '').toUpperCase())) {
    return next();
  }

  const ualId =
    Number.isInteger(queryUalId) && queryUalId > 0
      ? queryUalId
      : Number.parseInt(String(req.session?.loanLabDashboardUalId || ''), 10);
  if (!Number.isInteger(ualId) || ualId <= 0) {
    return next();
  }

  try {
    const laboratorios = await fetchLaboratoryActivationOverview(req);
    const laboratorio = laboratorios.find((item) => Number(item.ualId) === ualId) || null;
    if (!laboratorio?.loanActivated) {
      return next();
    }

    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const allowedRoutes = await fetchPrestamosAllowedMenuRoutes(roles, pool, { viewOnly: true });
    const modules = buildLaboratoryManagementModules(allowedRoutes, laboratorio);
    const stats = await fetchDashboardStatsForLaboratory(laboratorio);
    const selectedIndex = laboratorios.findIndex(
      (item) => Number(item.ualId) === Number(laboratorio.ualId)
    );
    const currentModule =
      req.path === '/salas' && sanitizeText(req.query.mode) === 'ual_info'
        ? LABORATORY_MANAGEMENT_MODULES.find((module) => module.route === UAL_INFO_MENU_ROUTE)
        : findLaboratoryManagementModule(req.path);
    const previousLaboratorio =
      laboratorios.length > 1
        ? laboratorios[(selectedIndex - 1 + laboratorios.length) % laboratorios.length]
        : null;
    const nextLaboratorio =
      laboratorios.length > 1 ? laboratorios[(selectedIndex + 1) % laboratorios.length] : null;
    res.locals.laboratoryDashboard = {
      laboratorios,
      laboratorio,
      stats,
      modules,
      activePath:
        currentModule?.route === UAL_INFO_MENU_ROUTE
          ? UAL_INFO_MENU_ROUTE.replace('/milab/prestamos', '')
          : req.path,
      selectedIndex,
      previousHref: previousLaboratorio
        ? buildLaboratoryCarouselHref(previousLaboratorio, allowedRoutes, currentModule)
        : null,
      nextHref: nextLaboratorio
        ? buildLaboratoryCarouselHref(nextLaboratorio, allowedRoutes, currentModule)
        : null,
    };
    return next();
  } catch (error) {
    console.error('Error preparando el contexto de gestion del laboratorio MiLab:', error);
    return next(error);
  }
});

router.get(
  '/activacion/laboratorios',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req);
      return res.render('home/prestamos/activacion/laboratorios', {
        laboratorios,
        activationComplete: sanitizeText(req.query.activacion) === 'exitosa',
        successMessage: sanitizeText(req.query.success),
        errorMessage: sanitizeText(req.query.error),
      });
    } catch (error) {
      console.error('Error cargando activacion de laboratorios MiLab:', error);
      return res.render('home/prestamos/activacion/laboratorios', {
        laboratorios: [],
        activationComplete: false,
        successMessage: '',
        errorMessage: resolveLoanDbErrorMessage(
          error,
          'No fue posible cargar la activacion de laboratorios.'
        ),
      });
    }
  }
);

router.get(
  '/activacion/laboratorios/:ualId/gestion',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.redirect(
        '/milab/prestamos/activacion/laboratorios?error=El laboratorio seleccionado no es valido.'
      );
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req, { ualId });
      const laboratorio = laboratorios[0] || null;
      if (!laboratorio) {
        return res.redirect(
          '/milab/prestamos/activacion/laboratorios?error=No tienes acceso al laboratorio seleccionado.'
        );
      }
      if (!laboratorio.loanActivated) {
        return res.redirect(
          `/milab/prestamos/activacion/laboratorios/${ualId}?error=${encodeURIComponent('Activa los préstamos antes de abrir la gestión del laboratorio.')}`
        );
      }

      const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
      const allowedRoutes = await fetchPrestamosAllowedMenuRoutes(roles, pool, { viewOnly: true });
      const modules = buildLaboratoryManagementModules(allowedRoutes, laboratorio);
      if (modules.length) {
        return res.redirect(modules[0].href);
      }

      const stats = await fetchDashboardStatsForLaboratory(laboratorio);

      return res.render('home/prestamos/activacion/gestion', {
        laboratorio,
        stats,
        modules,
      });
    } catch (error) {
      console.error('Error cargando la gestion del laboratorio MiLab:', error);
      return res.redirect(
        `/milab/prestamos/activacion/laboratorios?error=${encodeURIComponent(
          resolveLoanDbErrorMessage(error, 'No fue posible cargar la gestión del laboratorio.')
        )}`
      );
    }
  }
);

router.get(
  '/activacion/laboratorios/:ualId',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.redirect(
        '/milab/prestamos/activacion/laboratorios?error=El laboratorio seleccionado no es valido.'
      );
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req);
      const selectedIndex = laboratorios.findIndex((item) => Number(item.ualId) === ualId);
      const laboratorio = selectedIndex >= 0 ? laboratorios[selectedIndex] : null;

      if (!laboratorio) {
        return res.redirect(
          '/milab/prestamos/activacion/laboratorios?error=No tienes acceso al laboratorio seleccionado.'
        );
      }

      const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
      const allowedRoutes = await fetchPrestamosAllowedMenuRoutes(roles, pool, { viewOnly: true });
      const previousLaboratorio =
        laboratorios.length > 1
          ? laboratorios[(selectedIndex - 1 + laboratorios.length) % laboratorios.length]
          : null;
      const nextLaboratorio =
        laboratorios.length > 1 ? laboratorios[(selectedIndex + 1) % laboratorios.length] : null;

      return res.render('home/prestamos/activacion/wizard', {
        laboratorio,
        laboratoryCarousel: {
          laboratorios,
          selectedIndex,
          previousHref: previousLaboratorio
            ? buildLaboratoryCarouselHref(previousLaboratorio, allowedRoutes, null)
            : null,
          nextHref: nextLaboratorio
            ? buildLaboratoryCarouselHref(nextLaboratorio, allowedRoutes, null)
            : null,
        },
        steps: buildActivationWizardSteps(laboratorio),
        checklist: buildLoanActivationChecklist(laboratorio),
        successMessage: sanitizeText(req.query.success),
        errorMessage: sanitizeText(req.query.error),
      });
    } catch (error) {
      console.error('Error cargando wizard de activacion de laboratorio MiLab:', error);
      return res.redirect(
        `/milab/prestamos/activacion/laboratorios?error=${encodeURIComponent(
          resolveLoanDbErrorMessage(
            error,
            'No fue posible cargar el paso a paso de activacion del laboratorio.'
          )
        )}`
      );
    }
  }
);

router.post(
  '/activacion/laboratorios/:ualId/practicas',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    const choice = sanitizeText(req.body?.tiene_practicas);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.redirect(
        '/milab/prestamos/activacion/laboratorios?error=El laboratorio seleccionado no es valido.'
      );
    }
    if (!['true', 'false'].includes(choice)) {
      return res.redirect(
        `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}?error=${encodeURIComponent('Indica si el laboratorio ofrecerá prácticas.')}`
      );
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req, { ualId });
      const laboratorio = laboratorios[0] || null;
      if (!laboratorio) {
        return res.redirect(
          '/milab/prestamos/activacion/laboratorios?error=No tienes acceso al laboratorio seleccionado.'
        );
      }
      if (!laboratorio.checklist.horarioLaboratorio) {
        return res.redirect(
          `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}?error=${encodeURIComponent('Completa primero el horario del laboratorio.')}`
        );
      }

      const tienePracticas = choice === 'true';
      await pool.query(
        `
          INSERT INTO prestamo_activacion_laboratorio (
            ual_id, configuracion_json, fecha_modificacion
          )
          VALUES ($1, jsonb_build_object('tiene_practicas', $2::boolean), CURRENT_TIMESTAMP)
          ON CONFLICT (ual_id)
          DO UPDATE
          SET configuracion_json =
                COALESCE(prestamo_activacion_laboratorio.configuracion_json, '{}'::jsonb)
                || EXCLUDED.configuracion_json,
              fecha_modificacion = CURRENT_TIMESTAMP
        `,
        [ualId, tienePracticas]
      );
      await registerPrestamosAuditEntry({
        req,
        accion: 'Configurar prácticas del laboratorio',
        persona: `ual=${ualId} tiene_practicas=${tienePracticas}`,
      });

      const successMessage = tienePracticas
        ? 'Se indicó que el laboratorio tendrá prácticas. Configura al menos una práctica activa para completar este paso.'
        : 'El laboratorio quedó configurado sin prácticas.';
      return res.redirect(
        303,
        `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}?success=${encodeURIComponent(successMessage)}`
      );
    } catch (error) {
      console.error('Error guardando la configuración de prácticas del laboratorio:', error);
      return res.redirect(
        `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}?error=${encodeURIComponent(resolveLoanDbErrorMessage(error, 'No fue posible guardar la decisión de prácticas.'))}`
      );
    }
  }
);

router.post(
  '/activacion/laboratorios/:ualId/activar-prestamos',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.redirect(
        '/milab/prestamos/activacion/laboratorios?error=El laboratorio seleccionado no es valido.'
      );
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req, { ualId });
      const laboratorio = laboratorios[0] || null;

      if (!laboratorio) {
        return res.redirect(
          '/milab/prestamos/activacion/laboratorios?error=No tienes acceso al laboratorio seleccionado.'
        );
      }

      const checklist = buildLoanActivationChecklist(laboratorio);
      if (!laboratorio.canActivateLoans) {
        const missingChecks = summarizeMissingActivationChecks(checklist);
        return res.redirect(
          `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}?error=${encodeURIComponent(
            missingChecks
              ? `Faltan criterios para activar prestamos: ${missingChecks}.`
              : 'Aun no se cumplen todos los criterios para activar prestamos.'
          )}`
        );
      }

      const client = await pool.connect();
      let activationSaved;
      try {
        await client.query('BEGIN');
        activationSaved = await persistLaboratoryLoanActivation({
          req,
          ualId,
          laboratorio,
          checklist,
          client,
        });
        if (activationSaved) {
          await recordLaboratoryConfigurationMedal(req, ualId, client);
          await client.query('COMMIT');
        } else {
          await client.query('ROLLBACK');
        }
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }

      if (!activationSaved) {
        return res.redirect(
          `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}?error=${encodeURIComponent(
            'No está disponible la tabla de activación en el esquema configurado de la base de datos.'
          )}`
        );
      }

      await registerPrestamosAuditEntry({
        req,
        accion: 'activacion_prestamos_laboratorio',
        persona: `ual=${ualId} laboratorio=${laboratorio.laboratorio || '-'}`,
      });

      return res.redirect(
        303,
        `/milab/prestamos/activacion/laboratorios?activacion=exitosa&success=${encodeURIComponent(
          `El laboratorio ${laboratorio.laboratorio} quedó configurado y activado.`
        )}`
      );
    } catch (error) {
      console.error('Error validando activacion de prestamos MiLab:', error);
      return res.redirect(
        `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(
          String(ualId)
        )}?error=${encodeURIComponent(
          resolveLoanDbErrorMessage(
            error,
            'No fue posible validar los criterios de activacion de prestamos.'
          )
        )}`
      );
    }
  }
);

router.get(
  '/activacion/laboratorios/:ualId/by-request',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.redirect(
        '/milab/prestamos/activacion/laboratorios?error=El laboratorio seleccionado no es valido.'
      );
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req, { ualId });
      const laboratorio = laboratorios[0] || null;

      if (!laboratorio) {
        return res.redirect(
          '/milab/prestamos/activacion/laboratorios?error=No tienes acceso al laboratorio seleccionado.'
        );
      }
      if (!laboratorio.loanActivated) {
        return res.redirect(
          `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(
            String(ualId)
          )}?error=${encodeURIComponent(
            'Activa los préstamos del laboratorio para habilitar la Plantilla QR.'
          )}`
        );
      }

      const appUrl = getMilabAppUrlFromRequest(req);
      const byRequestPath = buildByRequestLoanPath(laboratorio);
      const byRequestUrl = appUrl ? `${appUrl}${byRequestPath}` : byRequestPath;
      const qrDataUrl = await QRCode.toDataURL(byRequestUrl, {
        errorCorrectionLevel: 'H',
        margin: 1,
        width: 420,
      });

      return res.render('home/prestamos/activacion/by-request', {
        laboratorio,
        byRequestPath,
        byRequestUrl,
        qrDataUrl,
        successMessage: sanitizeText(req.query.success),
        errorMessage: sanitizeText(req.query.error),
      });
    } catch (error) {
      console.error('Error cargando poster QR de prestamo by-request MiLab:', error);
      return res.redirect(
        `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(
          String(ualId)
        )}?error=${encodeURIComponent(
          resolveLoanDbErrorMessage(
            error,
            'No fue posible generar el poster de prestamos by request.'
          )
        )}`
      );
    }
  }
);

router.get(
  '/activacion/laboratorios/:ualId/by-request/qr.png',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.status(400).send('El laboratorio seleccionado no es valido.');
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req, { ualId });
      const laboratorio = laboratorios[0] || null;
      if (!laboratorio) {
        return res.status(404).send('No tienes acceso al laboratorio seleccionado.');
      }
      if (!laboratorio.loanActivated) {
        return res
          .status(403)
          .send('Debes activar los préstamos antes de generar la Plantilla QR.');
      }

      const appUrl = getMilabAppUrlFromRequest(req);
      const byRequestPath = buildByRequestLoanPath(laboratorio);
      const byRequestUrl = appUrl ? `${appUrl}${byRequestPath}` : byRequestPath;
      const buffer = await QRCode.toBuffer(byRequestUrl, {
        errorCorrectionLevel: 'H',
        margin: 1,
        width: 1024,
      });

      res.setHeader('Content-Type', 'image/png');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="qr_prestamo_by_request_ual_${ualId}.png"`
      );
      return res.send(buffer);
    } catch (error) {
      console.error('Error descargando QR by-request MiLab:', error);
      return res.status(500).send('No fue posible descargar el codigo QR.');
    }
  }
);

function sendByRequestPosterPdf(res, laboratorio, qrBuffer, options = {}) {
  const orientation =
    String(options.orientation || 'portrait').toLowerCase() === 'landscape'
      ? 'landscape'
      : 'portrait';
  const margin = 30;
  const doc = new PDFDocument({ size: 'A4', layout: orientation, margin });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="Plantilla_QR_Prestamos_${Number(laboratorio?.ualId || 0)}_${orientation}.pdf"`
  );
  doc.pipe(res);

  const leftMargin = doc.page.margins.left;
  const rightMargin = doc.page.margins.right;
  const usableWidth = doc.page.width - leftMargin - rightMargin;
  const safeLabName = sanitizeText(laboratorio?.laboratorio || 'Laboratorio');
  const safeDependency = sanitizeText(laboratorio?.dependencia || '');
  const safeFaculty = sanitizeText(laboratorio?.facultad || '');
  const locationLines = [
    safeDependency ? `Dependencia: ${safeDependency}` : '',
    safeFaculty ? `Facultad: ${safeFaculty}` : '',
  ].filter(Boolean);
  const locationText = locationLines.join('\n');
  const isLandscape = orientation === 'landscape';

  doc.rect(0, 0, doc.page.width, doc.page.height).fill('#ffffff');
  const headerLogoWidth = isLandscape
    ? Math.min(usableWidth * 0.8, 600)
    : Math.min(usableWidth * 0.98, 520);
  const headerLogoHeight = (headerLogoWidth * 260) / 1200;
  const headerLogoY = 8;
  if (fs.existsSync(PDF_MILAB_HEADER_PATH)) {
    doc.image(PDF_MILAB_HEADER_PATH, (doc.page.width - headerLogoWidth) / 2, headerLogoY, {
      width: headerLogoWidth,
    });
  }
  const dividerY = headerLogoY + headerLogoHeight + 12;
  doc.rect(leftMargin, dividerY, usableWidth, 3).fill('#b3261e');

  const footerHeight = 58;
  const footerY = doc.page.height - footerHeight;
  const contentTop = dividerY + 18;
  const contentBottom = footerY - 18;
  const contentHeight = contentBottom - contentTop;
  const cardX = leftMargin;
  const cardY = contentTop;
  const cardWidth = usableWidth;
  const cardHeight = contentHeight;

  doc.roundedRect(cardX, cardY, cardWidth, cardHeight, 18).fill('#f8fafc');
  doc
    .roundedRect(cardX, cardY, cardWidth, cardHeight, 18)
    .lineWidth(0.8)
    .strokeColor('#e2e8f0')
    .stroke();

  function fitText(text, font, width, maxSize, minSize, maxHeight) {
    let fontSize = maxSize;
    let height = 0;
    while (fontSize > minSize) {
      doc.font(font).fontSize(fontSize);
      height = doc.heightOfString(text, { width, lineGap: 2 });
      if (height <= maxHeight) break;
      fontSize -= 1;
    }
    doc.font(font).fontSize(fontSize);
    height = doc.heightOfString(text, { width, lineGap: 2 });
    return { fontSize, height };
  }

  function drawText(text, font, fontSize, color, x, y, width, align) {
    doc.font(font).fontSize(fontSize).fillColor(color).text(text, x, y, {
      width,
      align,
      lineGap: 2,
    });
  }

  function drawQrCard(x, y, size) {
    const padding = 18;
    const qrSize = size - padding * 2;
    doc.roundedRect(x, y, size, size, 14).fill('#ffffff');
    doc.roundedRect(x, y, size, size, 14).lineWidth(0.9).strokeColor('#d9dee7').stroke();
    doc.image(qrBuffer, x + padding, y + padding, { fit: [qrSize, qrSize] });
  }

  if (isLandscape) {
    const innerX = cardX + 24;
    const innerWidth = cardWidth - 48;
    const columnGap = 28;
    const qrColumnWidth = innerWidth * 0.45;
    const textX = innerX + qrColumnWidth + columnGap;
    const textWidth = innerWidth - qrColumnWidth - columnGap;
    const qrCardSize = Math.min(qrColumnWidth - 8, cardHeight - 32);
    const qrCardX = innerX + (qrColumnWidth - qrCardSize) / 2;
    const qrCardY = cardY + (cardHeight - qrCardSize) / 2;
    const nameLayout = fitText(safeLabName, 'Helvetica-Bold', textWidth, 26, 15, 110);
    const locationLayout = locationText
      ? fitText(locationText, 'Helvetica', textWidth, 13, 10, 78)
      : { height: 0 };
    const message = 'Escanea para solicitar préstamos';
    const messageLayout = fitText(message, 'Helvetica-Bold', textWidth, 19, 16, 54);
    const gapAfterName = locationText ? 12 : 18;
    const gapBeforeMessage = 20;
    const textBlockHeight =
      nameLayout.height +
      gapAfterName +
      locationLayout.height +
      gapBeforeMessage +
      messageLayout.height;
    const textY = cardY + (cardHeight - textBlockHeight) / 2;
    const textAlign = 'left';

    drawText(
      safeLabName,
      'Helvetica-Bold',
      nameLayout.fontSize,
      '#172a47',
      textX,
      textY,
      textWidth,
      textAlign
    );
    let nextTextY = textY + nameLayout.height + gapAfterName;
    if (locationText) {
      drawText(
        locationText,
        'Helvetica',
        locationLayout.fontSize,
        '#475569',
        textX,
        nextTextY,
        textWidth,
        textAlign
      );
      nextTextY += locationLayout.height;
    }
    drawText(
      message,
      'Helvetica-Bold',
      messageLayout.fontSize,
      '#172a47',
      textX,
      nextTextY + gapBeforeMessage,
      textWidth,
      textAlign
    );
    drawQrCard(qrCardX, qrCardY, qrCardSize);
  } else {
    const textX = cardX + 26;
    const textWidth = cardWidth - 52;
    const nameLayout = fitText(safeLabName, 'Helvetica-Bold', textWidth, 28, 15, 125);
    const locationLayout = locationText
      ? fitText(locationText, 'Helvetica', textWidth, 14, 10, 80)
      : { height: 0 };
    const message = 'Escanea para solicitar préstamos';
    const messageLayout = fitText(message, 'Helvetica-Bold', textWidth, 20, 16, 52);
    const textY = cardY + 24;
    drawText(
      safeLabName,
      'Helvetica-Bold',
      nameLayout.fontSize,
      '#172a47',
      textX,
      textY,
      textWidth,
      'center'
    );
    let nextTextY = textY + nameLayout.height + (locationText ? 10 : 16);
    if (locationText) {
      drawText(
        locationText,
        'Helvetica',
        locationLayout.fontSize,
        '#475569',
        textX,
        nextTextY,
        textWidth,
        'center'
      );
      nextTextY += locationLayout.height + 16;
    }
    drawText(
      message,
      'Helvetica-Bold',
      messageLayout.fontSize,
      '#172a47',
      textX,
      nextTextY,
      textWidth,
      'center'
    );

    const qrAreaTop = nextTextY + messageLayout.height + 20;
    const qrAreaHeight = cardY + cardHeight - qrAreaTop - 22;
    const qrCardSize = Math.min(370, textWidth - 32, qrAreaHeight);
    const qrCardX = cardX + (cardWidth - qrCardSize) / 2;
    const qrCardY = qrAreaTop + (qrAreaHeight - qrCardSize) / 2;
    drawQrCard(qrCardX, qrCardY, qrCardSize);
  }

  doc.rect(0, footerY, doc.page.width, footerHeight).fill('#b3261e');
  if (fs.existsSync(PDF_UD_FOOTER_PATH)) {
    doc.image(PDF_UD_FOOTER_PATH, (doc.page.width - 210) / 2, footerY + 3, {
      fit: [210, 52],
    });
  }

  doc.end();
}

router.get(
  '/activacion/laboratorios/:ualId/by-request/poster.pdf',
  requireActivacionLaboratoriosAuthorized,
  async function (req, res) {
    const ualId = Number.parseInt(String(req.params.ualId || ''), 10);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.status(400).send('El laboratorio seleccionado no es valido.');
    }

    try {
      const laboratorios = await fetchLaboratoryActivationOverview(req, { ualId });
      const laboratorio = laboratorios[0] || null;
      if (!laboratorio) {
        return res.status(404).send('No tienes acceso al laboratorio seleccionado.');
      }
      if (!laboratorio.loanActivated) {
        return res
          .status(403)
          .send('Debes activar los préstamos antes de generar la Plantilla QR.');
      }

      const appUrl = getMilabAppUrlFromRequest(req);
      const byRequestPath = buildByRequestLoanPath(laboratorio);
      const byRequestUrl = appUrl ? `${appUrl}${byRequestPath}` : byRequestPath;
      const orientation =
        String(req.query.orientation || '').toLowerCase() === 'landscape'
          ? 'landscape'
          : 'portrait';
      const qrBuffer = await QRCode.toBuffer(byRequestUrl, {
        errorCorrectionLevel: 'H',
        margin: 1,
        width: 1200,
      });

      return sendByRequestPosterPdf(res, laboratorio, qrBuffer, { orientation });
    } catch (error) {
      console.error('Error generando PDF de poster QR by-request MiLab:', error);
      return res.status(500).send('No fue posible generar el PDF del poster QR.');
    }
  }
);

const requirePrestamosDocumentAccess = requireRoles(
  ['admin', 'laboratorista', 'monitor', 'coordinador', 'estudiante', 'docente'],
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para consultar documentos del modulo de prestamos.',
    limit: 'loginOnly',
  }
);

function toBoolean(value) {
  return value === true || value === 'true' || value === 'on' || value === 'si';
}

function hasPrestamosPermission(sessionUser, permission) {
  const roles = normalizeRoles(sessionUser?.roles || sessionUser?.tipo);
  return hasPermission(roles, permission);
}

function buildPrestamosCapabilities(sessionUser) {
  return {
    canApproveLoanRequests: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_REQUEST_APPROVE
    ),
    canRejectLoanRequests: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_REQUEST_REJECT
    ),
    canAssignLastMinute: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_REQUEST_ASSIGN_LAST_MINUTE
    ),
    canDeliverLoanItems: hasPrestamosPermission(sessionUser, APP_PERMISSIONS.PRESTAMOS_DELIVER),
    canReceiveLoanItems: hasPrestamosPermission(sessionUser, APP_PERMISSIONS.PRESTAMOS_RECEIVE),
    canCreateIncidents: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_INCIDENT_CREATE
    ),
    canApproveIncidents: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_INCIDENT_APPROVE
    ),
    canRequestIncidentClose: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_INCIDENT_REQUEST_CLOSE
    ),
    canFinalizeIncidentClose: hasPrestamosPermission(
      sessionUser,
      APP_PERMISSIONS.PRESTAMOS_INCIDENT_FINALIZE_CLOSE
    ),
  };
}

function sanitizeText(value) {
  return value === undefined || value === null ? null : String(value).trim() || null;
}

function normalizeArrayInput(value) {
  if (Array.isArray(value)) {
    return value;
  }

  if (value) {
    return [value];
  }

  return [];
}

function resolveArrayInput(...values) {
  for (const value of values) {
    if (Array.isArray(value)) {
      return value;
    }
  }

  return [];
}

const PRESTAMOS_AUDIT_ACTIONS = [
  'Aprobar Solicitud Prestamo',
  'Rechazar Solicitud Prestamo',
  'Entregar equipo (Prestamo)',
  'Recibir equipo (Finalizar Prestamo)',
  'Prestamo de ultima hora',
  'Asignar cola prestamo (Ultima hora)',
  'Reportar incidencia',
  'Aprobar incidencia (Coordinador)',
  'Definir impacto paz y salvo (Incidencia)',
  'Convertir incidencia a bloqueo paz y salvo',
  'Solicitar Cierre Incidencia',
  'Solucionar Incidencia (Cerrar)',
  'Configurar Parametrizaciones (Admin)',
  'Configurar Practicas (Coordinador)',
  'Aprobar Reserva Practica',
  'Rechazar Reserva Practica',
  'Iniciar Practica',
  'Finalizar Practica (Recibida)',
  'Marcar No Asistio',
  'Practica de ultima hora',
  'Asignar cola practica (Ultima hora)',
  'Registrar Incidencia Practica Docente',
];

async function registerPrestamosAuditEntry(options = {}) {
  const req = options.req;
  const user = req?.session?.user || {};
  const roles = normalizeRoles(user?.roles || user?.tipo);
  const actorRole = sanitizeText(user?.tipo) || roles[0] || 'sistema';
  const actorDocument = sanitizeText(user?.documento) || '0';
  const action = sanitizeText(options.accion);
  const person = sanitizeText(options.persona) || '-';
  const executor = options.client || pool;

  if (!action) {
    return;
  }

  try {
    await executor.query(
      `
        INSERT INTO log (nombre, documento, accion, persona)
        VALUES ($1, $2, $3, $4)
      `,
      [actorRole, actorDocument, action, person]
    );
  } catch (error) {
    console.error('Error registrando auditoria del modulo de prestamos:', error);
  }
}

const tableColumnCache = new Map();
let practiceIncidenceSchemaEnsured = false;
let incidentApprovalSchemaEnsured = false;
let academicPracticeSchemaEnsured = false;
let practiceReservationAcademicFieldsEnsured = false;

async function fetchTableColumns(tableName, client = pool) {
  const normalizedTableName = sanitizeText(tableName);
  if (!normalizedTableName) {
    return new Set();
  }

  if (tableColumnCache.has(normalizedTableName)) {
    return tableColumnCache.get(normalizedTableName);
  }

  const result = await client.query(
    `
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = ANY(current_schemas(false))
        AND table_name = $1
    `,
    [normalizedTableName]
  );

  const columns = new Set(result.rows.map((row) => String(row.column_name || '')));
  if (columns.size) {
    tableColumnCache.set(normalizedTableName, columns);
  }
  return columns;
}

async function persistLaboratoryLoanActivation({
  req,
  ualId,
  laboratorio,
  checklist,
  client = pool,
}) {
  const tableColumns = await fetchTableColumns('prestamo_activacion_laboratorio', client);
  if (!tableColumns.size) {
    console.warn(
      'Tabla prestamo_activacion_laboratorio no disponible; se omite persistencia de activacion.'
    );
    return false;
  }

  const user = req?.session?.user || {};
  const actorId = Number(user.id || 0) || null;
  const actorDocument = sanitizeText(user.documento) || null;
  const payload = {
    checklist,
    counters: laboratorio?.counters || {},
    tiene_practicas: laboratorio?.counters?.tienePracticas ?? null,
    completion: laboratorio?.completion || {},
    source: 'wizard_hu05',
  };

  await client.query(
    `
      INSERT INTO prestamo_activacion_laboratorio (
        ual_id,
        estado_activacion,
        checklist_json,
        configuracion_json,
        activado_por_id,
        activado_por_documento,
        fecha_activacion,
        fecha_modificacion
      )
      VALUES ($1, TRUE, $2::jsonb, $3::jsonb, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT (ual_id) DO UPDATE
      SET estado_activacion = EXCLUDED.estado_activacion,
          checklist_json = EXCLUDED.checklist_json,
          configuracion_json = EXCLUDED.configuracion_json,
          activado_por_id = EXCLUDED.activado_por_id,
          activado_por_documento = EXCLUDED.activado_por_documento,
          fecha_activacion = EXCLUDED.fecha_activacion,
          fecha_modificacion = CURRENT_TIMESTAMP
    `,
    [
      Number(ualId),
      JSON.stringify(checklist || []),
      JSON.stringify(payload),
      actorId,
      actorDocument,
    ]
  );

  return true;
}

async function recordLaboratoryConfigurationMedal(req, ualId, client = pool) {
  const user = req?.session?.user || {};
  const roles = normalizeRoles(user.roles || user.tipo);
  if (!roles.includes('laboratorista')) {
    return false;
  }

  const userId = Number(user.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('No fue posible identificar al laboratorista que activa el laboratorio.');
  }

  await client.query(
    `
      INSERT INTO prestamo_laboratorista_medalla (usuario_id, ual_id)
      VALUES ($1, $2)
      ON CONFLICT (usuario_id, ual_id) DO NOTHING
    `,
    [userId, Number(ualId)]
  );
  return true;
}

async function ensurePracticeIncidenceSchema(client = pool) {
  if (practiceIncidenceSchemaEnsured) {
    return;
  }

  await client.query(`ALTER TABLE incidencia ALTER COLUMN equipo_id DROP NOT NULL`);
  await client.query(`ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS reserva_practica_id INT`);
  await client.query(`ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS practica_tipo VARCHAR(20)`);
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_decision VARCHAR(20)`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_decision_justificacion TEXT`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_decision_by_id BIGINT`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_decision_at TIMESTAMPTZ`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloquea BOOLEAN NOT NULL DEFAULT FALSE`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_converted_by_id BIGINT`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_converted_at TIMESTAMPTZ`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_conversion_justificacion TEXT`
  );
  await client.query(`ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_multa_id INT`);

  await client.query(
    `ALTER TABLE incidencia DROP CONSTRAINT IF EXISTS fk_incidencia_reserva_practica`
  );
  await client.query(
    `ALTER TABLE incidencia
      ADD CONSTRAINT fk_incidencia_reserva_practica
      FOREIGN KEY (reserva_practica_id) REFERENCES reserva_practica(id) ON DELETE SET NULL`
  );

  await client.query(`ALTER TABLE incidencia DROP CONSTRAINT IF EXISTS ck_origen_incidencia`);
  await client.query(
    `ALTER TABLE incidencia
      ADD CONSTRAINT ck_origen_incidencia
      CHECK (origen IN ('prestamo', 'practica'))`
  );

  await client.query(
    `ALTER TABLE incidencia DROP CONSTRAINT IF EXISTS ck_practica_tipo_incidencia`
  );
  await client.query(
    `ALTER TABLE incidencia
      ADD CONSTRAINT ck_practica_tipo_incidencia
      CHECK (practica_tipo IS NULL OR practica_tipo IN ('libre', 'docente'))`
  );

  await client.query(
    `ALTER TABLE incidencia DROP CONSTRAINT IF EXISTS ck_paz_y_salvo_bloqueo_decision_incidencia`
  );
  await client.query(
    `ALTER TABLE incidencia
      ADD CONSTRAINT ck_paz_y_salvo_bloqueo_decision_incidencia
      CHECK (
        paz_y_salvo_bloqueo_decision IS NULL
        OR paz_y_salvo_bloqueo_decision IN ('bloquear', 'no_bloquear')
      )`
  );

  practiceIncidenceSchemaEnsured = true;
}

async function ensureIncidentApprovalSchema(client = pool) {
  if (incidentApprovalSchemaEnsured) {
    return;
  }

  await client.query(`ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS reserva_practica_id INT`);
  await client.query(`ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS practica_tipo VARCHAR(20)`);
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_decision VARCHAR(20)`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_decision_justificacion TEXT`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_decision_by_id BIGINT`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_decision_at TIMESTAMPTZ`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloquea BOOLEAN NOT NULL DEFAULT FALSE`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_converted_by_id BIGINT`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_converted_at TIMESTAMPTZ`
  );
  await client.query(
    `ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_bloqueo_conversion_justificacion TEXT`
  );
  await client.query(`ALTER TABLE incidencia ADD COLUMN IF NOT EXISTS paz_y_salvo_multa_id INT`);

  incidentApprovalSchemaEnsured = true;
}

async function ensureAcademicPracticeSchema(client = pool) {
  if (academicPracticeSchemaEnsured) {
    return;
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS asignatura (
      id SERIAL NOT NULL,
      codigo VARCHAR(80) NOT NULL,
      nombre VARCHAR(255) NOT NULL,
      descripcion TEXT,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      fecha_modificacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT pk_asignatura PRIMARY KEY (id),
      CONSTRAINT uq_codigo_asignatura UNIQUE (codigo)
    )
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_asignatura_codigo ON asignatura(codigo)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_asignatura_nombre ON asignatura(nombre)`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS esquema_practica_ual (
      id SERIAL NOT NULL,
      ual_id INT NOT NULL,
      schema_json JSONB NOT NULL DEFAULT '{"campos_adicionales":[]}'::jsonb,
      creado_por_id BIGINT,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      fecha_modificacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT pk_esquema_practica_ual PRIMARY KEY (id),
      CONSTRAINT uq_ual_id_esquema_practica_ual UNIQUE (ual_id),
      CONSTRAINT fk_esquema_practica_ual_ual FOREIGN KEY (ual_id) REFERENCES ual(ual_id) ON DELETE CASCADE,
      CONSTRAINT fk_esquema_practica_ual_usuario FOREIGN KEY (creado_por_id) REFERENCES usuario(id) ON DELETE SET NULL,
      CONSTRAINT ck_schema_json_esquema_practica_ual CHECK (jsonb_typeof(schema_json) = 'object')
    )
  `);
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_esquema_practica_ual_ual_id ON esquema_practica_ual(ual_id)`
  );

  await client.query(`
    CREATE TABLE IF NOT EXISTS practica (
      id SERIAL NOT NULL,
      ual_id INT NOT NULL,
      nombre VARCHAR(255) NOT NULL,
      descripcion TEXT,
      tipo_practica VARCHAR(120) NOT NULL,
      estado VARCHAR(20) NOT NULL DEFAULT 'borrador',
      configuracion_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      creado_por_id BIGINT,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      fecha_modificacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT pk_practica PRIMARY KEY (id),
      CONSTRAINT fk_practica_ual FOREIGN KEY (ual_id) REFERENCES ual(ual_id) ON DELETE CASCADE,
      CONSTRAINT fk_practica_usuario FOREIGN KEY (creado_por_id) REFERENCES usuario(id) ON DELETE SET NULL,
      CONSTRAINT ck_estado_practica CHECK (estado IN ('borrador', 'activa', 'inactiva')),
      CONSTRAINT ck_configuracion_json_practica CHECK (jsonb_typeof(configuracion_json) = 'object')
    )
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_practica_ual_id ON practica(ual_id)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_practica_estado ON practica(estado)`);
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_practica_tipo_practica ON practica(tipo_practica)`
  );

  await client.query(`
    CREATE TABLE IF NOT EXISTS asignatura_practica (
      id SERIAL NOT NULL,
      asignatura_id INT NOT NULL,
      practica_id INT NOT NULL,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      fecha_modificacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT pk_asignatura_practica PRIMARY KEY (id),
      CONSTRAINT uq_asignatura_id_practica_id_asignatura_practica UNIQUE (asignatura_id, practica_id),
      CONSTRAINT fk_asignatura_practica_asignatura FOREIGN KEY (asignatura_id) REFERENCES asignatura(id) ON DELETE CASCADE,
      CONSTRAINT fk_asignatura_practica_practica FOREIGN KEY (practica_id) REFERENCES practica(id) ON DELETE CASCADE
    )
  `);
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_asignatura_practica_asignatura_id ON asignatura_practica(asignatura_id)`
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_asignatura_practica_practica_id ON asignatura_practica(practica_id)`
  );

  academicPracticeSchemaEnsured = true;
}

async function ensurePracticeReservationAcademicFields(client = pool) {
  if (practiceReservationAcademicFieldsEnsured) {
    return;
  }

  await ensureAcademicPracticeSchema(client);
  await client.query(`ALTER TABLE reserva_practica ADD COLUMN IF NOT EXISTS practica_id INT`);
  await client.query(
    `ALTER TABLE reserva_practica ADD COLUMN IF NOT EXISTS asignatura_codigo VARCHAR(80)`
  );
  await client.query(
    `ALTER TABLE reserva_practica ADD COLUMN IF NOT EXISTS asignatura_nombre VARCHAR(255)`
  );
  await client.query(
    `ALTER TABLE reserva_practica ADD COLUMN IF NOT EXISTS detalle_practica_json JSONB NOT NULL DEFAULT '{}'::jsonb`
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_reserva_practica_practica_id ON reserva_practica(practica_id)`
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_reserva_practica_asignatura_codigo ON reserva_practica(asignatura_codigo)`
  );
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'fk_reserva_practica_practica'
      ) THEN
        ALTER TABLE reserva_practica
        ADD CONSTRAINT fk_reserva_practica_practica
        FOREIGN KEY (practica_id) REFERENCES practica(id) ON DELETE SET NULL;
      END IF;
    END $$;
  `);

  practiceReservationAcademicFieldsEnsured = true;
}

function sanitizeInstitutionalFormatFile(value) {
  const normalized = sanitizeText(value);
  if (!normalized) {
    return null;
  }

  const fileName = normalized.toLowerCase().endsWith('.pdf') ? normalized : `${normalized}.pdf`;
  return ALLOWED_INSTITUTIONAL_FORMAT_FILES.has(fileName) ? fileName : null;
}

function sanitizeJsonObject(value) {
  if (!value) {
    return null;
  }

  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  return typeof value === 'object' && !Array.isArray(value) ? value : null;
}

const DEFAULT_PRACTICE_CONFIGURATION = {
  min_cancel_hours: 1,
  min_reserva_hours: 2,
  min_docente_reserva_days: 0,
  max_activas_estudiante: 2,
  dias_sancion_no_asistencia: 1,
  max_horas_mes_practica_libre: 0,
  max_horas_mes_prestamos: 0,
};

const DEFAULT_DYNAMIC_PRACTICE_SCHEMA = {
  campos_adicionales: [],
};

const ALLOWED_DYNAMIC_PRACTICE_FIELD_TYPES = new Set([
  'text',
  'textarea',
  'number',
  'select',
  'checkbox',
  'date',
  'url',
]);

function normalizeNonNegativeInteger(value, fallbackValue = 0) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallbackValue;
  }

  return parsed;
}

function normalizePositiveInteger(value, fallbackValue) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallbackValue;
  }

  return parsed;
}

function buildInventoryPayload(body = {}) {
  return {
    serie: sanitizeText(body.serie),
    placa: sanitizeText(body.placa),
    nombre_bien: sanitizeText(body.nombre_bien),
    grupo_inventario: sanitizeText(body.grupo_inventario),
    nivel_inventario: sanitizeText(body.nivel_inventario),
    funcionario_doc: sanitizeText(body.funcionario_doc),
    nombre_funcionario: sanitizeText(body.nombre_funcionario),
    fecha_registro: sanitizeText(body.fecha_registro),
    sede: sanitizeText(body.sede),
    dependencia: sanitizeText(body.dependencia),
    espacio_fisico: sanitizeText(body.espacio_fisico),
    disponible_prestamo: toBoolean(body.disponible_prestamo),
  };
}

function validateInventoryPayload(payload) {
  const textLimits = [
    ['serie', payload.serie, 100],
    ['placa', payload.placa, 100],
    ['nombre_bien', payload.nombre_bien, 1000],
    ['grupo_inventario', payload.grupo_inventario, 100],
    ['nivel_inventario', payload.nivel_inventario, 50],
    ['funcionario_doc', payload.funcionario_doc, 50],
    ['nombre_funcionario', payload.nombre_funcionario, 255],
    ['sede', payload.sede, 100],
    ['dependencia', payload.dependencia, 100],
    ['espacio_fisico', payload.espacio_fisico, 100],
  ];
  const exceededTextLimit = textLimits.find(
    ([, value, maxLength]) => String(value || '').length > maxLength
  );

  if (exceededTextLimit) {
    return `El campo ${exceededTextLimit[0]} no puede superar ${exceededTextLimit[2]} caracteres.`;
  }

  if (!payload.nombre_bien) {
    return 'El nombre del bien es obligatorio.';
  }

  if (payload.fecha_registro && !/^\d{4}-\d{2}-\d{2}$/.test(payload.fecha_registro)) {
    return 'La fecha de registro no tiene un formato valido.';
  }

  return '';
}

function isValidInventoryId(id) {
  return /^\d+$/.test(String(id || '').trim());
}

function sanitizeEquipmentCode(value) {
  const normalized = sanitizeText(value);
  return normalized ? normalized.toUpperCase() : null;
}

function buildEquipmentPayload(body = {}) {
  const requiereCapacitacionRaw =
    body?.requiere_capacitacion === true ||
    body?.requiere_capacitacion === 'true' ||
    body?.requiere_capacitacion === 'on' ||
    (typeof body?.requiere_capacitacion === 'string' &&
      body.requiere_capacitacion.trim().length > 0);
  return {
    codigo: sanitizeEquipmentCode(body.codigo),
    nombre: sanitizeText(body.nombre),
    descripcion: sanitizeText(body.descripcion),
    categoria: sanitizeText(body.categoria),
    laboratorio: sanitizeText(body.laboratorio),
    facultad: sanitizeText(body.facultad),
    area_conocimiento: sanitizeText(body.area_conocimiento),
    estado: sanitizeText(body.estado),
    ubicacion: sanitizeText(body.ubicacion),
    ubicacion_prestamo: {
      dentro: toBoolean(body.ubicacion_prestamo_dentro),
      fuera: toBoolean(body.ubicacion_prestamo_fuera),
    },
    especificaciones: {
      marca: sanitizeText(body.marca),
      modelo: sanitizeText(body.modelo),
      serie: sanitizeText(body.serie_equipo),
      detalles: sanitizeText(body.detalles_tecnicos),
    },
    requiere_capacitacion: requiereCapacitacionRaw,
    codigo_curso_asociado: sanitizeText(body.codigo_curso_asociado),
  };
}

function validateEquipmentPayload(payload) {
  const textLimits = [
    ['codigo', payload.codigo, 50],
    ['nombre', payload.nombre, 255],
    ['descripcion', payload.descripcion, 2000],
    ['categoria', payload.categoria, 100],
    ['laboratorio', payload.laboratorio, 100],
    ['facultad', payload.facultad, 100],
    ['area_conocimiento', payload.area_conocimiento, 100],
    ['estado', payload.estado, 50],
    ['ubicacion', payload.ubicacion, 255],
    ['marca', payload.especificaciones.marca, 2000],
    ['modelo', payload.especificaciones.modelo, 2000],
    ['serie_equipo', payload.especificaciones.serie, 2000],
    ['detalles_tecnicos', payload.especificaciones.detalles, 2000],
    ['codigo_curso_asociado', payload.codigo_curso_asociado, 100],
  ];
  const exceededTextLimit = textLimits.find(
    ([, value, maxLength]) => String(value || '').length > maxLength
  );

  if (exceededTextLimit) {
    return `El campo ${exceededTextLimit[0]} no puede superar ${exceededTextLimit[2]} caracteres.`;
  }

  if (!payload.nombre) {
    return 'El nombre del equipo es obligatorio.';
  }

  if (!payload.categoria) {
    return 'La categoria del equipo es obligatoria.';
  }

  if (!payload.estado) {
    return 'El estado del equipo es obligatorio.';
  }

  if (!['disponible', 'prestado', 'mantenimiento', 'fuera_servicio'].includes(payload.estado)) {
    return 'El estado del equipo no es valido.';
  }

  if (!payload.ubicacion_prestamo.dentro && !payload.ubicacion_prestamo.fuera) {
    return 'Debes seleccionar al menos una ubicacion de prestamo.';
  }

  if (payload.requiere_capacitacion === true && !payload.codigo_curso_asociado) {
    return 'Si marcas que el equipo requiere capacitacion, debes seleccionar el curso asociado.';
  }

  return '';
}

function buildEquipmentInventoryAttributes(payload, code) {
  const specifications = { ...payload.especificaciones };
  const attributes = {
    descripcionEquipo: payload.descripcion || null,
    categoria: payload.categoria,
    laboratorioLegacy: payload.laboratorio || null,
    facultadLegacy: payload.facultad || null,
    area_conocimiento: payload.area_conocimiento || null,
    marca: specifications.marca || null,
    modelo: specifications.modelo || null,
    proveedor: specifications.proveedor || null,
    observaciones: specifications.observaciones || null,
  };

  for (const key of ['marca', 'modelo', 'proveedor', 'observaciones']) {
    delete specifications[key];
  }

  if (Object.keys(specifications).length) {
    attributes.especificaciones = specifications;
  }
  if (code) {
    attributes.codigoEquipo = code;
  }

  return attributes;
}

function isValidEquipmentId(id) {
  return /^\d+$/.test(String(id || '').trim());
}

function generateEquipmentCode() {
  const randomSuffix = crypto
    .randomInt(36 ** 4)
    .toString(36)
    .padStart(4, '0')
    .toUpperCase();
  return `EQ-${Date.now()}-${randomSuffix}`;
}

function sanitizeLocalDateTime(value) {
  const normalized = sanitizeText(value);
  return normalized ? normalized.slice(0, 16) : null;
}

function sanitizeDateOnly(value) {
  const normalized = sanitizeText(value);
  return normalized ? normalized.slice(0, 10) : null;
}

function isValidDateOnly(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

function getCurrentDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function getShiftedDateKey(monthDelta) {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setMonth(date.getMonth() + monthDelta);
  return date.toISOString().slice(0, 10);
}

function escapeCsvValue(value) {
  if (value === undefined || value === null) {
    return '';
  }

  const normalized = String(value).replace(/"/g, '""');
  return `"${normalized}"`;
}

function sendCsvResponse(res, filename, headers, rows) {
  const headerRow = headers.map((item) => escapeCsvValue(item.label)).join(',');
  const contentRows = (rows || []).map((row) =>
    headers.map((item) => escapeCsvValue(row[item.key])).join(',')
  );
  const csv = [headerRow].concat(contentRows).join('\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.status(200).send(`\uFEFF${csv}`);
}

function isValidLocalDateTime(value) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(value || ''));
}

function parseBogotaDateTime(value) {
  const normalized = sanitizeLocalDateTime(value);
  if (!normalized || !isValidLocalDateTime(normalized)) return null;

  return new Date(`${normalized}:00-05:00`);
}

function buildLoanRequestPayload(body = {}) {
  const requestedEquipmentIds = Array.isArray(body.equipoIds)
    ? body.equipoIds
    : Array.isArray(body.equipo_ids)
      ? body.equipo_ids
      : [];
  return {
    ual_id: sanitizeText(body.ualId || body.ual_id),
    equipo_id: sanitizeText(body.equipoId || body.equipo_id || requestedEquipmentIds[0]),
    equipo_ids: requestedEquipmentIds.map((id) => sanitizeText(id)).filter(Boolean),
    inventario_complementario_ids: (Array.isArray(body.inventarioComplementarioIds)
      ? body.inventarioComplementarioIds
      : Array.isArray(body.inventario_complementario_ids)
        ? body.inventario_complementario_ids
        : []
    )
      .map((id) => sanitizeText(id))
      .filter(Boolean),
    horario_sala_id: sanitizeText(body.horarioSalaId || body.horario_sala_id),
    fecha_inicio: sanitizeLocalDateTime(body.fechaInicio || body.fecha_inicio),
    fecha_fin: sanitizeLocalDateTime(body.fechaFin || body.fecha_fin),
    tipo_prestamo: sanitizeText(body.tipo_prestamo || body.tipoPrestamo || 'libre'),
    ambito_prestamo: (
      sanitizeText(body.ambito_prestamo || body.ambitoPrestamo) || ''
    ).toLowerCase(),
    justificacion_academica: sanitizeText(body.justificacion || body.justificacion_academica),
    categoria_practica: sanitizeText(body.categoria_practica),
    firma_digital: sanitizeText(body.firma_digital),
    contacto_externo: {
      correo_personal: sanitizeText(
        body.contacto_externo?.correo_personal || body.contactoExterno?.correoPersonal
      ),
      direccion: sanitizeText(body.contacto_externo?.direccion || body.contactoExterno?.direccion),
      barrio: sanitizeText(body.contacto_externo?.barrio || body.contactoExterno?.barrio),
      celular: sanitizeText(body.contacto_externo?.celular || body.contactoExterno?.celular),
    },
    solicitud_agrupada:
      body.solicitudAgrupada === true ||
      body.solicitud_agrupada === true ||
      String(body.solicitudAgrupada || body.solicitud_agrupada || '').toLowerCase() === 'true',
    acepta_reglamento:
      body.aceptaReglamento === true ||
      body.acepta_reglamento === true ||
      String(body.aceptaReglamento || body.acepta_reglamento || '').toLowerCase() === 'true',
  };
}

function validateLoanRequestPayload(payload, now = new Date()) {
  if (
    !/^\d+$/.test(String(payload.equipo_id || '')) &&
    !(payload.inventario_complementario_ids || []).length
  ) {
    return 'El equipo seleccionado no es valido.';
  }

  if (!isValidLocalDateTime(payload.fecha_inicio) || !isValidLocalDateTime(payload.fecha_fin)) {
    return 'Las fechas de la solicitud no tienen un formato valido.';
  }

  if (payload.fecha_inicio.slice(0, 10) !== payload.fecha_fin.slice(0, 10)) {
    return 'La solicitud debe seleccionarse dentro de un solo horario del mismo dia.';
  }

  const fechaInicio = parseBogotaDateTime(payload.fecha_inicio);
  const fechaFin = parseBogotaDateTime(payload.fecha_fin);

  if (
    !fechaInicio ||
    !fechaFin ||
    Number.isNaN(fechaInicio.getTime()) ||
    Number.isNaN(fechaFin.getTime())
  ) {
    return 'Las fechas de la solicitud no tienen un formato valido.';
  }

  const tipoPrestamo = String(payload.tipo_prestamo || '').toLowerCase();
  if (!['clase', 'libre'].includes(tipoPrestamo)) {
    return 'El tipo de prestamo no es valido.';
  }

  if (!['interno', 'externo'].includes(String(payload.ambito_prestamo || '').toLowerCase())) {
    return 'Debes seleccionar si usaras el equipo dentro o fuera de la universidad.';
  }

  if (tipoPrestamo === 'libre' && fechaInicio.getTime() <= now.getTime()) {
    return 'La fecha de inicio debe ser posterior a la fecha actual para prestamos regulares.';
  }

  if (fechaFin <= fechaInicio) {
    return 'La fecha de fin debe ser posterior a la fecha de inicio.';
  }

  if (payload.justificacion_academica.length > 2000) {
    return 'La justificacion academica no puede superar 2000 caracteres.';
  }

  if (payload.categoria_practica.length > 20) {
    return 'La categoria de la practica no puede superar 20 caracteres.';
  }

  if (!payload.justificacion_academica || payload.justificacion_academica.length < 10) {
    return 'La justificacion academica es obligatoria y debe tener al menos 10 caracteres.';
  }

  if (!['academica', 'extension', 'investigacion', 'otra'].includes(payload.categoria_practica)) {
    return 'La categoria de la solicitud no es valida.';
  }

  if (!payload.firma_digital || payload.firma_digital.length < 5) {
    return 'La firma digital es obligatoria y debe tener al menos 5 caracteres.';
  }

  return '';
}

const DEFAULT_PRACTICE_REQUEST_DELAY_MINUTES = 15;
const DEFAULT_PRACTICE_RETURN_BUFFER_MINUTES = 15;
const LOAN_MODE_MARKER_REGEX = /^\[modo:(clase|libre)\]\s*/i;

function getUalPracticeLoanWindows(configuration = null) {
  const requestDelayValue =
    configuration?.max_minutos_solicitud_despues_inicio ??
    configuration?.maxMinutosSolicitudDespuesInicio;
  const returnBufferValue =
    configuration?.minutos_antes_fin_segundo_bloque ?? configuration?.minutosAntesFinSegundoBloque;
  const requestDelay =
    requestDelayValue == null ? DEFAULT_PRACTICE_REQUEST_DELAY_MINUTES : Number(requestDelayValue);
  const returnBuffer =
    returnBufferValue == null ? DEFAULT_PRACTICE_RETURN_BUFFER_MINUTES : Number(returnBufferValue);

  if (!Number.isInteger(requestDelay) || requestDelay < 1 || requestDelay > 60) {
    throw new Error('La ventana de solicitud de la UAL debe ser un entero entre 1 y 60 minutos.');
  }
  if (!Number.isInteger(returnBuffer) || returnBuffer < 1 || returnBuffer > 60) {
    throw new Error(
      'La anticipacion de devolucion de la UAL debe ser un entero entre 1 y 60 minutos.'
    );
  }

  return {
    maxMinutosSolicitudDespuesInicio: requestDelay,
    minutosAntesFinSegundoBloque: returnBuffer,
  };
}

function subtractMinutesFromTimeKey(timeKey, minutes) {
  const parts = String(timeKey || '').split(':');
  const hour = Number(parts[0]);
  const minute = Number(parts[1]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return '';
  const total = hour * 60 + minute - Number(minutes || 0);
  if (!Number.isFinite(total) || total < 0) return '';
  const normalizedHour = Math.floor(total / 60);
  const normalizedMinute = total % 60;
  return `${String(normalizedHour).padStart(2, '0')}:${String(normalizedMinute).padStart(2, '0')}`;
}

function buildLoanJustificationWithMode(justificacion, tipoPrestamo) {
  const mode = String(tipoPrestamo || '').toLowerCase() === 'clase' ? 'clase' : 'libre';
  return `[modo:${mode}] ${String(justificacion || '').trim()}`;
}

function parseLoanModeAndJustification(value) {
  const raw = String(value || '').trim();
  const match = raw.match(LOAN_MODE_MARKER_REGEX);
  if (!match) {
    return {
      tipo_prestamo: 'libre',
      justificacion_academica: raw,
    };
  }

  return {
    tipo_prestamo: String(match[1] || 'libre').toLowerCase(),
    justificacion_academica: raw.replace(LOAN_MODE_MARKER_REGEX, '').trim(),
  };
}

function resolveLoanModeLabel(mode) {
  return String(mode || '').toLowerCase() === 'clase'
    ? 'Prestamo de equipos en clase'
    : 'Prestamo regular';
}

function normalizeLoanRecordForDisplay(record = {}, fieldName = 'justificacion_academica') {
  const modeData = parseLoanModeAndJustification(record[fieldName]);
  const formatPayload = sanitizeJsonObject(record.formato_payload) || {};
  const solicitudGrupo =
    formatPayload.solicitudGrupo && typeof formatPayload.solicitudGrupo === 'object'
      ? formatPayload.solicitudGrupo
      : null;
  return {
    ...record,
    solicitud_grupo: solicitudGrupo,
    tipo_prestamo: modeData.tipo_prestamo,
    tipo_prestamo_label: ['interno', 'externo'].includes(solicitudGrupo?.tipo)
      ? `Prestamo de equipos ${solicitudGrupo.tipo}`
      : resolveLoanModeLabel(modeData.tipo_prestamo),
    [fieldName]: modeData.justificacion_academica || record[fieldName],
  };
}

function collapseGroupedLoanRecords(records = []) {
  const seenGroups = new Set();
  return records.filter((record) => {
    const group = record.solicitud_grupo;
    if (!group?.id) return true;
    if (seenGroups.has(group.id)) return false;
    seenGroups.add(group.id);
    record.equipo_nombre =
      group.tipo === 'interno'
        ? 'Préstamo de equipos interno'
        : group.tipo === 'externo'
          ? 'Préstamo de equipos externo'
          : 'Préstamo de equipos en clase';
    record.equipo_codigo = group.codigo || record.equipo_codigo;
    return true;
  });
}

function evaluateLoanModeConstraints({
  payload,
  selectedSlot,
  reglasPrestamo = null,
  now = new Date(),
}) {
  const mode = String(payload?.tipo_prestamo || '').toLowerCase();
  if (mode === 'clase' && reglasPrestamo?.prestamoEquiposClase === false) {
    return 'Este laboratorio no tiene habilitado el prestamo de equipos en clase.';
  }
  if (!selectedSlot || mode !== 'clase') {
    return '';
  }

  const windows = getUalPracticeLoanWindows(reglasPrestamo);
  const slotStart = parseBogotaDateTime(`${selectedSlot.fecha}T${selectedSlot.horaInicio}`);
  const slotEnd = parseBogotaDateTime(`${selectedSlot.fecha}T${selectedSlot.horaFin}`);
  const selectedEnd = parseBogotaDateTime(payload.fecha_fin);
  if (
    !slotStart ||
    !slotEnd ||
    !selectedEnd ||
    Number.isNaN(slotStart.getTime()) ||
    Number.isNaN(slotEnd.getTime()) ||
    Number.isNaN(selectedEnd.getTime())
  ) {
    return 'No fue posible validar las reglas de tiempo del prestamo.';
  }

  const requestDeadline = new Date(
    slotStart.getTime() + windows.maxMinutosSolicitudDespuesInicio * 60 * 1000
  );
  if (now.getTime() > requestDeadline.getTime()) {
    return `Solo puedes solicitar el prestamo hasta ${windows.maxMinutosSolicitudDespuesInicio} minutos despues de iniciada la practica docente o magistral.`;
  }

  const returnDeadline = new Date(
    slotEnd.getTime() - windows.minutosAntesFinSegundoBloque * 60 * 1000
  );
  if (returnDeadline.getTime() <= slotStart.getTime()) {
    return 'El horario configurado no permite aplicar la ventana de devolucion.';
  }

  if (selectedEnd.getTime() > returnDeadline.getTime()) {
    return `La devolucion debe finalizar al menos ${windows.minutosAntesFinSegundoBloque} minutos antes de terminar el segundo bloque programado.`;
  }

  return '';
}

function evaluateLoanLocationConstraints({ payload, equipo, reglasPrestamo = null }) {
  const location = String(payload?.ambito_prestamo || '').toLowerCase();
  if (!['interno', 'externo'].includes(location)) {
    return 'Debes seleccionar si usaras el equipo dentro o fuera de la universidad.';
  }

  const isClassLoan = String(payload?.tipo_prestamo || '').toLowerCase() === 'clase';
  const ualAllowsLocation = isClassLoan
    ? location === 'interno' && reglasPrestamo?.prestamoEquiposClase !== false
    : location === 'interno'
      ? reglasPrestamo?.prestamoEquiposInterno !== false
      : reglasPrestamo?.prestamoEquiposExterno !== false;
  const equipmentLocation = equipo?.ubicacion_prestamo || {};
  const equipmentAllowsLocation = isClassLoan
    ? location === 'interno' && equipmentLocation.dentro !== false
    : location === 'interno'
      ? equipmentLocation.dentro !== false
      : Boolean(equipmentLocation.fuera);

  if (!ualAllowsLocation || !equipmentAllowsLocation) {
    return `El prestamo ${location} no esta habilitado para este laboratorio y equipo.`;
  }

  return '';
}

function isValidLoanRequestId(id) {
  return /^\d+$/.test(String(id || '').trim());
}

function buildLoanDeliveryPayload(body = {}) {
  return {
    condicion_entrega: sanitizeText(body.condicion_entrega || body.condicionEntrega),
    identificador_inventario:
      sanitizeText(body.identificador_inventario || body.identificadorInventario) || '',
    equipos_adicionales: Array.isArray(body.equipos_adicionales) ? body.equipos_adicionales : [],
    capacitacion_realizada_raw: body?.capacitacion_realizada ?? body?.capacitacionRealizada ?? null,
  };
}

async function insertLoanLifecycleHistoryEvent(client, equipoId, requestId, event) {
  const result = await client.query(
    `
      INSERT INTO hoja_vida_historial (
        hoja_vida_id,
        equipo_id,
        tipo_evento,
        campo_modificado,
        valor_anterior,
        valor_nuevo,
        referencia_tipo,
        referencia_id,
        descripcion,
        usuario,
        usuario_creacion
      )
      SELECT
        hv.id,
        hv.equipo_id,
        'PRESTAMO',
        'estado',
        $2,
        $3,
        'PRESTAMO',
        $4,
        $5,
        $6,
        $6
      FROM hoja_vida hv
      WHERE hv.equipo_id = $1
        AND hv.activo = TRUE
      RETURNING equipo_id
    `,
    [
      Number(equipoId),
      event.estado_anterior,
      event.estado_nuevo,
      Number(requestId),
      event.descripcion,
      (sanitizeText(event.usuario) || '').slice(0, 50) || null,
    ]
  );
  return result.rows.length > 0;
}

function buildLoanReturnPayload(body = {}) {
  let componentes = [];

  if (Array.isArray(body.lista_componentes)) {
    componentes = body.lista_componentes;
  } else if (typeof body.lista_componentes === 'string') {
    componentes = body.lista_componentes.split(',');
  }

  return {
    condicion_devolucion: sanitizeText(body.condicion_devolucion || body.condicionDevolucion),
    lista_componentes: componentes.map((item) => sanitizeText(item)).filter(Boolean),
  };
}

function buildIncidentPayload(body = {}) {
  return {
    tipo_incidencia: sanitizeText(body.tipo_incidencia || body.tipoIncidencia),
    descripcion: sanitizeText(body.descripcion),
    descripcion_cierre: sanitizeText(body.descripcion_cierre || body.descripcionCierre),
    sancion_tipo: sanitizeText(body.sancion_tipo || body.sancionTipo),
    sancion_detalle: sanitizeText(body.sancion_detalle || body.sancionDetalle),
  };
}

const PAZ_Y_SALVO_DECISION_OPTIONS = new Set(['bloquear', 'no_bloquear']);

function buildPazYSalvoDecisionPayload(body = {}) {
  const decision = sanitizeText(body.paz_y_salvo_bloqueo_decision || body.pazYSalvoDecision);
  const justificacion = sanitizeText(
    body.paz_y_salvo_decision_justificacion || body.pazYSalvoJustificacion
  );

  return { decision, justificacion };
}

function parseCapacitacionEntregaPayload(raw, cursosEquipo = []) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.activo !== true && raw.activo !== 'true') return null;
  const cursosRaw = Array.isArray(raw.cursos) ? raw.cursos : [];
  if (!cursosRaw.length) {
    throw new Error('Debe indicar al menos un curso en capacitacion_realizada.cursos.');
  }
  const vigenciaRaw =
    raw.vigencia_meses == null || raw.vigencia_meses === '' ? 12 : Number(raw.vigencia_meses);
  if (!Number.isInteger(vigenciaRaw) || vigenciaRaw < 1 || vigenciaRaw > 60) {
    throw new Error('vigencia_meses debe ser un entero entre 1 y 60 (default 12 meses = 1 año).');
  }
  const permitidosCodigos = new Set(
    cursosEquipo.map((c) => String(c.codigo_curso || '').trim()).filter(Boolean)
  );
  const cursos = [];
  const vistos = new Set();
  for (const item of cursosRaw) {
    if (!item || typeof item !== 'object') {
      throw new Error(
        'Cada elemento de capacitacion_realizada.cursos debe ser un objeto {codigo_curso, notas?}.'
      );
    }
    const codigo = String(item.codigo_curso || item.codigoCurso || '').trim();
    if (!codigo) {
      throw new Error(
        'El campo codigo_curso es obligatorio en cada curso de capacitacion_realizada.'
      );
    }
    if (vistos.has(codigo)) {
      throw new Error('Duplicado codigo_curso en capacitacion_realizada.cursos: ' + codigo + '.');
    }
    vistos.add(codigo);
    if (permitidosCodigos.size > 0 && !permitidosCodigos.has(codigo)) {
      throw new Error(
        'El curso "' +
          codigo +
          '" no está asociado al equipo solicitado. Primero asócielo en el módulo Asociación curso-equipos.'
      );
    }
    const notas = String(item.notas || item.nota || item.observaciones || '').trim() || null;
    cursos.push({
      codigo_curso: codigo,
      notas: notas && notas.length > 500 ? notas.substring(0, 500) : notas,
    });
  }
  return { vigencia_meses: vigenciaRaw, cursos };
}

async function validarCursosExistenActivos(client, cursosArray) {
  const codigos = cursosArray.map((c) => c.codigo_curso);
  const rs = await client.query(
    `SELECT codigo_curso, nombre_curso, id_facultad FROM curso WHERE codigo_curso = ANY($1::text[]) AND activo = TRUE`,
    [codigos]
  );
  const mapa = new Map();
  rs.rows.forEach((r) => mapa.set(String(r.codigo_curso), r));
  for (const c of cursosArray) {
    if (!mapa.has(c.codigo_curso)) {
      throw new Error(
        'El curso "' +
          c.codigo_curso +
          '" no existe o está inactivo. Verifique los códigos de curso asociados al equipo.'
      );
    }
  }
  return mapa;
}

async function insertCertificacionPrestamoTx(client, ctx) {
  const {
    cursosMetaMap,
    cursosEntrega,
    facultadId,
    documentoUsuario,
    usuarioId,
    usuarioNombre,
    solicitudId,
    entregaEquipoId,
    labDocumento,
    labNombre,
    vigenciaMeses,
  } = ctx;
  const certificados = [];
  const omitidos = [];
  for (const c of cursosEntrega) {
    const meta = cursosMetaMap.get(c.codigo_curso);
    const nombreSnapshot = meta?.nombre_curso ? String(meta.nombre_curso).substring(0, 255) : null;
    const fId = facultadId || (meta?.id_facultad ? Number(meta.id_facultad) : null);
    const upsert = await client.query(
      `
      WITH nueva AS (
        INSERT INTO certificacion_usuario (
          codigo_curso,
          nombre_curso_snapshot,
          facultad_id,
          usuario_documento,
          usuario_id,
          usuario_nombre,
          modalidad,
          fecha_emision,
          fecha_vencimiento,
          vigencia_meses,
          solicitud_prestamo_id,
          entrega_equipo_id,
          certificado_por_laboratorista_doc,
          certificado_por_laboratorista_nombre,
          notas
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'prestamo',
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP + (INTERVAL '1 month' * $7),
          $7, $8, $9, $10, $11, $12
        )
        ON CONFLICT (codigo_curso, usuario_documento) WHERE activo = TRUE DO NOTHING
        RETURNING id, codigo_curso, nombre_curso_snapshot, usuario_documento,
                  fecha_emision, fecha_vencimiento, vigencia_meses, modalidad,
                  solicitud_prestamo_id, entrega_equipo_id
      ),
      cerrar_otras AS (
        UPDATE certificacion_usuario
           SET activo = FALSE,
               fecha_modificacion = CURRENT_TIMESTAMP
         WHERE codigo_curso = $1
           AND usuario_documento = $4
           AND activo = TRUE
           AND modalidad = 'prestamo'
           AND id NOT IN (SELECT id FROM nueva)
      )
      SELECT * FROM nueva
      `,
      [
        c.codigo_curso,
        nombreSnapshot,
        fId,
        documentoUsuario,
        usuarioId,
        usuarioNombre ? String(usuarioNombre).substring(0, 255) : null,
        vigenciaMeses,
        solicitudId,
        entregaEquipoId,
        labDocumento ? String(labDocumento).substring(0, 30) : null,
        labNombre ? String(labNombre).substring(0, 255) : null,
        c.notas,
      ]
    );
    if (upsert.rows.length > 0) {
      certificados.push(upsert.rows[0]);
    } else {
      const exist = await client.query(
        `SELECT id, fecha_vencimiento, modalidad, activo
           FROM certificacion_usuario
          WHERE codigo_curso = $1 AND usuario_documento = $2 AND activo = TRUE
          LIMIT 1`,
        [c.codigo_curso, documentoUsuario]
      );
      omitidos.push({
        codigo_curso: c.codigo_curso,
        usuario_documento: documentoUsuario,
        motivo:
          'Ya tenía una certificación activa vigente para este curso. No se duplicó (UNIQUE constraint).',
        id_cert_existente: exist.rows[0]?.id || null,
        vencimiento_existente: exist.rows[0]?.fecha_vencimiento || null,
        modalidad_existente: exist.rows[0]?.modalidad || null,
      });
    }
  }
  return { certificados, omitidos };
}

function truncateText(value, maxLength) {
  const text = sanitizeText(value);
  if (!text) return null;
  const limit = Number(maxLength) || 0;
  if (!limit) return text;
  return text.length > limit ? text.slice(0, limit - 1) : text;
}

async function resolveLaboratoristaDocumento({ candidatoDocumento, ualId }, client = pool) {
  const normalizedDoc = sanitizeText(candidatoDocumento);
  if (normalizedDoc) {
    const result = await client.query(
      `
        SELECT documento
        FROM laboratorista
        WHERE documento = $1 OR n_usuario = $1
        LIMIT 1
      `,
      [normalizedDoc]
    );
    if (result.rows[0]?.documento) {
      return result.rows[0].documento;
    }
  }

  if (Number.isInteger(Number(ualId))) {
    const fallback = await client.query(
      `
        SELECT lu.laboratorista_documento_id AS documento
        FROM laboratorista_ual lu
        WHERE lu.ual_id = $1
          AND lu.activo = TRUE
        LIMIT 1
      `,
      [Number(ualId)]
    );
    if (fallback.rows[0]?.documento) {
      return fallback.rows[0].documento;
    }
  }

  return null;
}

async function createBlockingFineFromIncident(
  { incidencia, sancionTipo, sancionDetalle, justificacion, actorLabel },
  client
) {
  const ualId = Number(incidencia?.ual_id);
  const usuarioSancionadoId = Number(incidencia?.usuario_sancionado_id);
  const laboratoristaDocumento = await resolveLaboratoristaDocumento(
    { candidatoDocumento: incidencia?.documento_que_reporto, ualId },
    client
  );

  if (!Number.isInteger(ualId)) {
    throw new Error('No fue posible determinar la UAL asociada a la incidencia.');
  }
  if (!Number.isInteger(usuarioSancionadoId)) {
    throw new Error('No fue posible determinar el usuario sancionado asociado a la incidencia.');
  }
  if (!laboratoristaDocumento) {
    throw new Error(
      'No fue posible determinar el laboratorista asociado para generar la sanciÃ³n.'
    );
  }

  const catMulta = 'Incidencia prestamos';
  const tipoSancion = truncateText(sancionTipo, 100);
  const obsMulta = truncateText(
    [
      `Incidencia #${incidencia.id}`,
      incidencia.tipo_incidencia ? `Tipo: ${incidencia.tipo_incidencia}` : null,
      sancionDetalle ? `Detalle: ${sancionDetalle}` : null,
      justificacion ? `JustificaciÃ³n: ${justificacion}` : null,
      actorLabel ? `Responsable: ${actorLabel}` : null,
    ]
      .filter(Boolean)
      .join(' | '),
    500
  );

  const multaResult = await client.query(
    `
      INSERT INTO multa (
        cat_multa,
        laboratorista_documento_id,
        usuario_sancionado_id,
        ual_id,
        fecha_multa,
        con_estado_multa,
        obs_multa,
        tipo_sancion
      )
      VALUES ($1, $2, $3, $4, CURRENT_DATE, 'ACTIVA', $5, $6)
      RETURNING id
    `,
    [catMulta, laboratoristaDocumento, usuarioSancionadoId, ualId, obsMulta, tipoSancion]
  );

  return multaResult.rows[0]?.id || null;
}

function resolveIncidentReporterState(sessionUsuario) {
  if (hasPrestamosPermission(sessionUsuario, APP_PERMISSIONS.PRESTAMOS_INCIDENT_APPROVE)) {
    return 'abierta';
  }

  if (hasPrestamosPermission(sessionUsuario, APP_PERMISSIONS.PRESTAMOS_INCIDENT_CREATE)) {
    return 'pendiente_confirmacion';
  }

  return 'abierta';
}

function canApproveIncident(sessionUsuario) {
  return hasPrestamosPermission(sessionUsuario, APP_PERMISSIONS.PRESTAMOS_INCIDENT_APPROVE);
}

function canRequestIncidentClose(sessionUsuario) {
  return hasPrestamosPermission(sessionUsuario, APP_PERMISSIONS.PRESTAMOS_INCIDENT_REQUEST_CLOSE);
}

function canFinalizeIncidentClose(sessionUsuario) {
  return hasPrestamosPermission(sessionUsuario, APP_PERMISSIONS.PRESTAMOS_INCIDENT_FINALIZE_CLOSE);
}

function buildPracticeManagementPayload(body = {}) {
  return {
    sala_id: sanitizeText(body.sala_id || body.salaId),
    motivo_rechazo: sanitizeText(body.motivo_rechazo || body.motivoRechazo),
    confirmar_cierre: toBoolean(body.confirmar_cierre || body.confirmarCierre),
  };
}

function buildPracticeReservationPayload(body = {}) {
  return {
    facultad: sanitizeText(body.facultad),
    laboratorio: sanitizeText(body.laboratorio),
    sala_id: sanitizeText(body.sala_id || body.salaId),
    fecha_inicio: sanitizeLocalDateTime(body.fechaInicio || body.fecha_inicio),
    fecha_fin: sanitizeLocalDateTime(body.fechaFin || body.fecha_fin),
    tipo_practica: sanitizeText(body.tipo_practica),
    categoria_practica: sanitizeText(body.categoria_practica),
    justificacion: sanitizeText(body.justificacion),
    firma_digital: sanitizeText(body.firma_digital),
    modalidad_libre: sanitizeText(body.modalidad_libre),
    modalidad_solicitud: sanitizeText(body.modalidad_solicitud || body.modalidadSolicitud),
    codigos_companeros: Array.isArray(body.codigos_companeros)
      ? body.codigos_companeros.map((codigo) => sanitizeText(codigo)).filter(Boolean)
      : [],
    equipos_solicitados: Array.isArray(body.equipos_solicitados)
      ? body.equipos_solicitados
          .map((item) => ({
            tipo: sanitizeText(item?.tipo),
            id: sanitizeText(item?.id),
            codigo: sanitizeText(item?.codigo),
            nombre: sanitizeText(item?.nombre),
          }))
          .filter((item) => item.tipo && item.id)
      : [],
    acepta_reglamento: toBoolean(body.acepta_reglamento || body.aceptaReglamento),
    formato_archivo: sanitizeInstitutionalFormatFile(body.formato_archivo || body.formatoArchivo),
    formato_payload: sanitizeJsonObject(body.formato_payload || body.formatoPayload),
    practica_id: sanitizeText(body.practica_id || body.practicaId),
    asignatura_codigo: sanitizeText(body.asignatura_codigo || body.asignaturaCodigo),
    asignatura_nombre: sanitizeText(body.asignatura_nombre || body.asignaturaNombre),
    detalle_practica_json: sanitizeJsonObject(
      body.detalle_practica_json || body.detallePracticaJson
    ),
  };
}

function validatePracticeReservationPayload(payload) {
  if (!payload.facultad || !payload.laboratorio) {
    return 'La facultad y el laboratorio son obligatorios.';
  }

  if (!/^\d+$/.test(String(payload.sala_id || ''))) {
    return 'Debes seleccionar una sala valida para la practica.';
  }

  if (!isValidLocalDateTime(payload.fecha_inicio) || !isValidLocalDateTime(payload.fecha_fin)) {
    return 'Las fechas de la practica no tienen un formato valido.';
  }

  const fechaInicio = parseBogotaDateTime(payload.fecha_inicio);
  const fechaFin = parseBogotaDateTime(payload.fecha_fin);

  if (
    !fechaInicio ||
    !fechaFin ||
    Number.isNaN(fechaInicio.getTime()) ||
    Number.isNaN(fechaFin.getTime())
  ) {
    return 'Las fechas de la practica no tienen un formato valido.';
  }

  if (fechaInicio <= new Date()) {
    return 'La fecha de inicio debe ser posterior a la fecha actual.';
  }

  if (fechaFin <= fechaInicio) {
    return 'La fecha de fin debe ser posterior a la fecha de inicio.';
  }

  if (payload.fecha_inicio.slice(0, 10) !== payload.fecha_fin.slice(0, 10)) {
    return 'La practica debe seleccionarse dentro de un solo dia.';
  }

  if (!['libre', 'docente'].includes(payload.tipo_practica)) {
    return 'El tipo de practica no es valido.';
  }

  if (!['academica', 'extension', 'investigacion', 'otra'].includes(payload.categoria_practica)) {
    return 'La categoria de la practica no es valida.';
  }

  if (payload.practica_id && !/^\d+$/.test(String(payload.practica_id || ''))) {
    return 'La practica academica seleccionada no es valida.';
  }

  if (
    payload.tipo_practica === 'docente' &&
    payload.categoria_practica === 'academica' &&
    !/^\d+$/.test(String(payload.practica_id || ''))
  ) {
    return 'Debes seleccionar una practica academica configurada.';
  }

  if (
    payload.tipo_practica === 'docente' &&
    payload.categoria_practica === 'academica' &&
    !payload.asignatura_codigo
  ) {
    return 'Debes seleccionar la asignatura asociada a la practica.';
  }

  if (!payload.justificacion || payload.justificacion.length < 10) {
    return 'La justificacion de la practica es obligatoria y debe tener al menos 10 caracteres.';
  }

  if (payload.tipo_practica === 'libre') {
    if (!['uno_a_uno', 'uno_a_varios', 'varios_a_varios'].includes(payload.modalidad_solicitud)) {
      return 'Selecciona una modalidad valida para la practica libre.';
    }

    const equipmentCount = payload.equipos_solicitados.length;
    if (
      (payload.modalidad_solicitud === 'uno_a_uno' && equipmentCount !== 1) ||
      (payload.modalidad_solicitud !== 'uno_a_uno' && equipmentCount < 2)
    ) {
      return payload.modalidad_solicitud === 'uno_a_uno'
        ? 'La modalidad uno a uno requiere seleccionar exactamente un equipo.'
        : 'Esta modalidad requiere seleccionar al menos dos equipos.';
    }

    if (
      payload.modalidad_solicitud === 'varios_a_varios' &&
      payload.codigos_companeros.length < 1
    ) {
      return 'Agrega al menos un companero para la modalidad varios a varios.';
    }

    if (payload.modalidad_solicitud !== 'varios_a_varios' && payload.codigos_companeros.length) {
      return 'Solo la modalidad varios a varios permite agregar companeros.';
    }

    if (
      payload.codigos_companeros.some((codigo) => !/^\d+$/.test(String(codigo))) ||
      new Set(payload.codigos_companeros).size !== payload.codigos_companeros.length
    ) {
      return 'Los codigos de companeros deben ser numericos y no repetirse.';
    }

    if (!payload.acepta_reglamento) {
      return 'Debes aceptar el reglamento del laboratorio para continuar.';
    }
  }

  if (!payload.firma_digital || payload.firma_digital.length < 5) {
    return 'La firma digital es obligatoria y debe tener al menos 5 caracteres.';
  }

  return '';
}

function normalizeSlugPart(value) {
  let normalized = String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_');

  while (normalized.startsWith('_')) {
    normalized = normalized.slice(1);
  }

  while (normalized.endsWith('_')) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

function normalizeStringList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeText(item)).filter(Boolean);
  }

  const normalized = sanitizeText(value);
  if (!normalized) {
    return [];
  }

  return normalized
    .split(/\r?\n|,/)
    .map((item) => sanitizeText(item))
    .filter(Boolean);
}

function normalizePracticeSubjectList(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map(function (item) {
      return {
        codigo: sanitizeText(item?.codigo),
        nombre: sanitizeText(item?.nombre),
        descripcion: sanitizeText(item?.descripcion),
      };
    })
    .filter(function (item) {
      return item.codigo && item.nombre;
    });
}

function normalizePracticeDocumentList(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map(function (item) {
      const url = sanitizeText(item?.url);
      const nombre =
        sanitizeText(item?.nombre) ||
        (url
          ? decodeURIComponent(String(url).split('/').pop().split('?')[0] || 'Documento PDF')
          : null);

      return {
        nombre,
        url,
      };
    })
    .filter(function (item) {
      return item.url;
    });
}

function normalizeDynamicPracticeField(rawField, index) {
  const nombre = sanitizeText(rawField?.nombre);
  const keyCandidate = sanitizeText(rawField?.key);
  const key = normalizeSlugPart(keyCandidate || nombre || `campo_${index + 1}`);
  const tipo = sanitizeText(rawField?.tipo || 'text');
  const valores = normalizeStringList(rawField?.valores);

  return {
    key,
    nombre,
    tipo,
    obligatorio: toBoolean(rawField?.obligatorio),
    ayuda: sanitizeText(rawField?.ayuda),
    placeholder: sanitizeText(rawField?.placeholder),
    valores,
  };
}

function normalizeDynamicPracticeSchema(value) {
  const raw = sanitizeJsonObject(value) || DEFAULT_DYNAMIC_PRACTICE_SCHEMA;
  const fields = Array.isArray(raw.campos_adicionales) ? raw.campos_adicionales : [];

  return {
    campos_adicionales: fields.map(normalizeDynamicPracticeField).filter(function (item) {
      return item.key && item.nombre;
    }),
  };
}

function validateDynamicPracticeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return 'El esquema dinamico de la practica no es valido.';
  }

  const keys = new Set();
  for (const field of schema.campos_adicionales || []) {
    if (!field.key || !field.nombre) {
      return 'Todos los campos adicionales deben tener nombre y llave.';
    }

    if (!ALLOWED_DYNAMIC_PRACTICE_FIELD_TYPES.has(field.tipo)) {
      return `El tipo del campo adicional "${field.nombre}" no es valido.`;
    }

    if (keys.has(field.key)) {
      return `La llave "${field.key}" esta repetida en el esquema dinamico.`;
    }
    keys.add(field.key);

    if (['select'].includes(field.tipo) && !(field.valores || []).length) {
      return `El campo "${field.nombre}" debe definir al menos una opcion.`;
    }
  }

  return '';
}

function normalizeDynamicPracticeValues(value) {
  const raw = sanitizeJsonObject(value);
  return raw || {};
}

function validateDynamicPracticeValues(schema, values) {
  const normalizedValues = values && typeof values === 'object' ? values : {};

  for (const field of schema.campos_adicionales || []) {
    const currentValue = normalizedValues[field.key];
    const isEmptyValue =
      currentValue === undefined ||
      currentValue === null ||
      String(currentValue).trim() === '' ||
      (Array.isArray(currentValue) && !currentValue.length);

    if (field.obligatorio && isEmptyValue) {
      return `El campo dinamico "${field.nombre}" es obligatorio.`;
    }

    if (isEmptyValue) {
      continue;
    }

    if (field.tipo === 'number' && !Number.isFinite(Number(currentValue))) {
      return `El campo dinamico "${field.nombre}" debe ser numerico.`;
    }

    if (field.tipo === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(currentValue))) {
      return `El campo dinamico "${field.nombre}" debe tener formato YYYY-MM-DD.`;
    }

    if (field.tipo === 'url') {
      try {
        const parsed = new URL(String(currentValue));
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          return `El campo dinamico "${field.nombre}" debe ser una URL http o https.`;
        }
      } catch {
        return `El campo dinamico "${field.nombre}" debe ser una URL valida.`;
      }
    }

    if (field.tipo === 'select' && !(field.valores || []).includes(String(currentValue))) {
      return `El valor del campo dinamico "${field.nombre}" no coincide con las opciones permitidas.`;
    }
  }

  return '';
}

function buildDynamicPracticeSchemaPayload(body = {}) {
  return {
    facultad_id: sanitizeText(body.facultad_id),
    ual_id: sanitizeText(body.ual_id),
    schema_json: normalizeDynamicPracticeSchema(body.schema_json || body.schemaJson),
  };
}

function buildAcademicPracticePayload(body = {}) {
  return {
    practica_id: sanitizeText(body.practica_id || body.practicaId),
    facultad_id: sanitizeText(body.facultad_id),
    ual_id: sanitizeText(body.ual_id || body.ualId),
    nombre: sanitizeText(body.nombre),
    descripcion: sanitizeText(body.descripcion),
    tipo_practica: sanitizeText(body.tipo_practica),
    estado: sanitizeText(body.estado || 'borrador'),
    asignaturas: normalizePracticeSubjectList(body.asignaturas),
    documentos: normalizePracticeDocumentList(body.documentos),
    insumos: normalizeStringList(body.insumos),
    equipos: normalizeStringList(body.equipos),
    competencias: normalizeStringList(body.competencias),
    guias_trabajo: normalizeStringList(body.guias_trabajo || body.guiasTrabajo),
    recomendaciones_seguridad: normalizeStringList(
      body.recomendaciones_seguridad || body.recomendacionesSeguridad
    ),
    parametros_evaluacion: normalizeStringList(
      body.parametros_evaluacion || body.parametrosEvaluacion
    ),
    recomendaciones: sanitizeText(body.recomendaciones),
    observaciones: sanitizeText(body.observaciones),
    duracion: sanitizeText(body.duracion),
    configuracion_dinamica: normalizeDynamicPracticeValues(
      body.configuracion_dinamica || body.configuracionDinamica
    ),
  };
}

function validateAcademicPracticePayload(payload, schema) {
  if (!/^\d+$/.test(String(payload.ual_id || ''))) {
    return 'Debes seleccionar un laboratorio valido para la practica.';
  }

  if (!payload.nombre) {
    return 'El nombre de la practica es obligatorio.';
  }

  if (!payload.tipo_practica) {
    return 'El tipo de practica es obligatorio.';
  }

  if (!['borrador', 'activa', 'inactiva'].includes(payload.estado || '')) {
    return 'El estado de la practica no es valido.';
  }

  if (!payload.asignaturas.length) {
    return 'Debes asociar al menos una asignatura a la practica.';
  }

  if (payload.documentos.length > 10) {
    return 'Solo puedes asociar hasta 10 documentos PDF por practica.';
  }

  for (const documento of payload.documentos) {
    try {
      const parsed = new URL(documento.url);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        return `El documento "${documento.nombre || documento.url}" debe usar http o https.`;
      }
    } catch {
      return `El enlace del documento "${documento.nombre || documento.url}" no es una URL valida.`;
    }
  }

  if (
    payload.duracion &&
    (!Number.isInteger(Number(payload.duracion)) || Number(payload.duracion) <= 0)
  ) {
    return 'La duracion de la practica debe ser un numero entero mayor que cero.';
  }

  const dynamicValueError = validateDynamicPracticeValues(schema, payload.configuracion_dinamica);
  if (dynamicValueError) {
    return dynamicValueError;
  }

  return '';
}

function buildSalaPayload(body = {}) {
  const modoUalInfo = toBoolean(body.modo_ual_info);
  const facultad = sanitizeText(body.facultad);
  const laboratorio = sanitizeText(body.laboratorio);
  const nombre = sanitizeText(body.nombre) || (modoUalInfo ? laboratorio : '');
  return {
    ual_id: sanitizeText(body.ual_id),
    facultad,
    laboratorio,
    nombre,
    tipo_espacio: sanitizeText(body.tipo_espacio),
    capacidad: sanitizeText(body.capacidad),
    descripcion: sanitizeText(body.descripcion),
    equipos_nombres: sanitizeText(body.equipos_nombres),
    permite_practica_libre: toBoolean(body.permite_practica_libre),
    permite_practica_docente: toBoolean(body.permite_practica_docente),
    prestamo_equipos_clase:
      body.prestamo_equipos_clase === undefined ? true : toBoolean(body.prestamo_equipos_clase),
    prestamo_equipos_interno:
      body.prestamo_equipos_interno === undefined ? true : toBoolean(body.prestamo_equipos_interno),
    prestamo_equipos_externo:
      body.prestamo_equipos_externo === undefined ? true : toBoolean(body.prestamo_equipos_externo),
    formato_practica_libre: sanitizeText(body.formato_practica_libre),
    formato_practica_docente: sanitizeText(body.formato_practica_docente),
    activo: body.activo === undefined ? true : toBoolean(body.activo),
    tiene_bancos: toBoolean(body.tiene_bancos),
    cantidad_bancos: sanitizeText(body.cantidad_bancos),
    capacidad_por_banco: sanitizeText(body.capacidad_por_banco),
    quitar_reglamento_pdf: toBoolean(body.quitar_reglamento_pdf),
    max_minutos_solicitud_despues_inicio:
      body.max_minutos_solicitud_despues_inicio === undefined
        ? String(DEFAULT_PRACTICE_REQUEST_DELAY_MINUTES)
        : sanitizeText(body.max_minutos_solicitud_despues_inicio),
    minutos_antes_fin_segundo_bloque:
      body.minutos_antes_fin_segundo_bloque === undefined
        ? String(DEFAULT_PRACTICE_RETURN_BUFFER_MINUTES)
        : sanitizeText(body.minutos_antes_fin_segundo_bloque),
    modo_ual_info: modoUalInfo,
  };
}

function buildSalaPayloadFromRequest(req) {
  const body = req.body || {};
  const query = req.query || {};
  return buildSalaPayload({
    ...body,
    ual_id: body.ual_id || query.ual_id,
    facultad: body.facultad || query.facultad,
    laboratorio: body.laboratorio || query.laboratorio,
    modo_ual_info: toBoolean(body.modo_ual_info) || query.mode === 'ual_info',
  });
}

function validateSalaPayload(payload) {
  const textLimits = [
    ['nombre', payload.nombre, 150],
    ['tipo_espacio', payload.tipo_espacio, 30],
    ['formato_practica_libre', payload.formato_practica_libre, 80],
    ['formato_practica_docente', payload.formato_practica_docente, 80],
    ['descripcion', payload.descripcion, 2000],
    ['equipos_nombres', payload.equipos_nombres, 2500],
  ];
  const exceededTextLimit = textLimits.find(
    ([, value, maxLength]) => String(value || '').length > maxLength
  );

  if (exceededTextLimit) {
    return `El campo ${exceededTextLimit[0]} no puede superar ${exceededTextLimit[2]} caracteres.`;
  }

  if (!payload.facultad || !payload.laboratorio) {
    return 'La facultad y el laboratorio son obligatorios.';
  }

  if (!payload.nombre) {
    return 'El nombre de la sala es obligatorio.';
  }

  if (
    !['Aula', 'Laboratorio', 'Sala', 'Auditorio', 'Sala Multiple', 'Otro'].includes(
      payload.tipo_espacio || 'Sala'
    )
  ) {
    return 'El tipo de espacio no es valido.';
  }

  const capacidad = Number(payload.capacidad);
  if (!Number.isInteger(capacidad) || capacidad <= 0) {
    return 'La capacidad de la sala debe ser un numero entero mayor que cero.';
  }

  const quantityRaw = String(payload.cantidad_bancos || '').trim();
  const hasBanks = Boolean(payload.tiene_bancos);
  if (hasBanks) {
    const cantidadBancos = Number(quantityRaw);
    if (!Number.isInteger(cantidadBancos) || cantidadBancos <= 0) {
      return 'Debes indicar una cantidad de bancos valida cuando la UAL tiene bancos.';
    }
    const capacidadPorBanco = Number(payload.capacidad_por_banco);
    if (!Number.isInteger(capacidadPorBanco) || capacidadPorBanco <= 0) {
      return 'Debes indicar la capacidad en personas de cada banco.';
    }
  } else if (quantityRaw && Number(quantityRaw) < 0) {
    return 'La cantidad de bancos no puede ser negativa.';
  }

  if (payload.modo_ual_info) {
    const requestDelay = Number(payload.max_minutos_solicitud_despues_inicio);
    if (!Number.isInteger(requestDelay) || requestDelay < 1 || requestDelay > 60) {
      return 'El maximo para solicitar despues del inicio debe ser un numero entero entre 1 y 60.';
    }

    const returnBuffer = Number(payload.minutos_antes_fin_segundo_bloque);
    if (!Number.isInteger(returnBuffer) || returnBuffer < 1 || returnBuffer > 60) {
      return 'La anticipacion de devolucion debe ser un numero entero entre 1 y 60.';
    }
  }

  return '';
}

async function fetchUalLoanConfiguration(ualId, executor = pool) {
  if (!Number.isInteger(Number(ualId)) || Number(ualId) <= 0) {
    return null;
  }

  try {
    const result = await executor.query(
      `
        SELECT
          ual_id,
          tiene_bancos,
          cantidad_bancos,
          capacidad_por_banco,
          max_minutos_solicitud_despues_inicio,
          minutos_antes_fin_segundo_bloque,
          prestamo_equipos_clase,
          prestamo_equipos_interno,
          prestamo_equipos_externo,
          reglamento_pdf IS NOT NULL AS tiene_reglamento_pdf
        FROM prestamo_ual_configuracion
        WHERE ual_id = $1
        LIMIT 1
      `,
      [Number(ualId)]
    );
    return result.rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') {
      return null;
    }
    throw error;
  }
}

async function upsertUalLoanConfiguration(executor, ualId, payload) {
  if (!Number.isInteger(Number(ualId)) || Number(ualId) <= 0) {
    return;
  }

  const hasBanks = Boolean(payload?.tiene_bancos);
  const quantityRaw = String(payload?.cantidad_bancos || '').trim();
  const cantidadBancos = hasBanks ? Number(quantityRaw || 0) : 0;
  const capacidadPorBanco = hasBanks ? Number(payload?.capacidad_por_banco || 0) : 0;
  const windows = getUalPracticeLoanWindows(payload);
  const prestamoEquiposClase =
    payload?.prestamo_equipos_clase === undefined ? true : Boolean(payload.prestamo_equipos_clase);
  const prestamoEquiposInterno =
    payload?.prestamo_equipos_interno === undefined
      ? true
      : Boolean(payload.prestamo_equipos_interno);
  const prestamoEquiposExterno =
    payload?.prestamo_equipos_externo === undefined
      ? true
      : Boolean(payload.prestamo_equipos_externo);
  const reglamentoPdf = Buffer.isBuffer(payload?.reglamento_pdf) ? payload.reglamento_pdf : null;
  const updateReglamentoPdf = Boolean(reglamentoPdf || payload?.quitar_reglamento_pdf);

  await executor.query(
    `
      INSERT INTO prestamo_ual_configuracion (
        ual_id,
        tiene_bancos,
        cantidad_bancos,
        capacidad_por_banco,
        max_minutos_solicitud_despues_inicio,
        minutos_antes_fin_segundo_bloque,
        prestamo_equipos_clase,
        prestamo_equipos_interno,
        prestamo_equipos_externo,
        reglamento_pdf,
        fecha_modificacion
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
      ON CONFLICT (ual_id)
      DO UPDATE SET
        tiene_bancos = EXCLUDED.tiene_bancos,
        cantidad_bancos = EXCLUDED.cantidad_bancos,
        capacidad_por_banco = EXCLUDED.capacidad_por_banco,
        max_minutos_solicitud_despues_inicio = EXCLUDED.max_minutos_solicitud_despues_inicio,
        minutos_antes_fin_segundo_bloque = EXCLUDED.minutos_antes_fin_segundo_bloque,
        prestamo_equipos_clase = EXCLUDED.prestamo_equipos_clase,
        prestamo_equipos_interno = EXCLUDED.prestamo_equipos_interno,
        prestamo_equipos_externo = EXCLUDED.prestamo_equipos_externo,
        reglamento_pdf = CASE
          WHEN $11 THEN EXCLUDED.reglamento_pdf
          ELSE prestamo_ual_configuracion.reglamento_pdf
        END,
        fecha_modificacion = CURRENT_TIMESTAMP
    `,
    [
      Number(ualId),
      hasBanks,
      Number.isInteger(cantidadBancos) ? cantidadBancos : 0,
      Number.isInteger(capacidadPorBanco) ? capacidadPorBanco : 0,
      windows.maxMinutosSolicitudDespuesInicio,
      windows.minutosAntesFinSegundoBloque,
      prestamoEquiposClase,
      prestamoEquiposInterno,
      prestamoEquiposExterno,
      reglamentoPdf,
      updateReglamentoPdf,
    ]
  );
}

function buildSalaSchedulePayload(body = {}) {
  return {
    dia_semana: sanitizeText(body.dia_semana),
    fecha: sanitizeText(body.fecha),
    hora_inicio: sanitizeText(body.hora_inicio),
    hora_fin: sanitizeText(body.hora_fin),
    tipo_practica: sanitizeText(body.tipo_practica),
    modalidad_libre: sanitizeText(body.modalidad_libre),
    activo: toBoolean(body.activo),
  };
}

function validateSalaSchedulePayload(payload) {
  const hasFecha = Boolean(payload.fecha);
  const hasDia =
    payload.dia_semana !== null && payload.dia_semana !== undefined && payload.dia_semana !== '';

  if (hasFecha === hasDia) {
    return 'Debes indicar una fecha especifica o un dia de la semana.';
  }

  if (hasFecha && !/^\d{4}-\d{2}-\d{2}$/.test(payload.fecha)) {
    return 'La fecha del horario no tiene un formato valido.';
  }

  if (hasDia) {
    const dia = Number(payload.dia_semana);
    if (!Number.isInteger(dia) || dia < 0 || dia > 6) {
      return 'El dia de la semana no es valido.';
    }
  }

  if (
    !/^\d{2}:\d{2}$/.test(String(payload.hora_inicio || '')) ||
    !/^\d{2}:\d{2}$/.test(String(payload.hora_fin || ''))
  ) {
    return 'Las horas del horario no tienen un formato valido.';
  }

  if (payload.hora_inicio >= payload.hora_fin) {
    return 'La hora de inicio debe ser menor que la hora de fin.';
  }

  if (!['libre', 'docente'].includes(payload.tipo_practica || 'libre')) {
    return 'El tipo de practica del horario no es valido.';
  }

  if (
    payload.modalidad_libre &&
    !['uno_a_uno', 'uno_a_varios', 'varios_a_uno'].includes(payload.modalidad_libre)
  ) {
    return 'La modalidad libre del horario no es valida.';
  }

  return '';
}

function normalizeSpreadsheetHeader(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeScheduleDayValue(value) {
  const raw = (sanitizeText(value) || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!raw) return '';

  if (/^\d+$/.test(raw)) {
    return raw;
  }

  const dayMap = {
    domingo: '0',
    lunes: '1',
    martes: '2',
    miercoles: '3',
    jueves: '4',
    viernes: '5',
    sabado: '6',
  };
  return dayMap[raw] || '';
}

function normalizeScheduleDateValue(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  const raw = sanitizeText(value);
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }

  const ddmmyyyy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (ddmmyyyy) {
    const day = String(ddmmyyyy[1]).padStart(2, '0');
    const month = String(ddmmyyyy[2]).padStart(2, '0');
    const year = ddmmyyyy[3];
    return `${year}-${month}-${day}`;
  }

  return '';
}

function normalizeScheduleTimeValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const totalMinutes = Math.round(value * 24 * 60);
    const normalized = ((totalMinutes % (24 * 60)) + 24 * 60) % (24 * 60);
    const hour = String(Math.floor(normalized / 60)).padStart(2, '0');
    const minute = String(normalized % 60).padStart(2, '0');
    return `${hour}:${minute}`;
  }

  const raw = sanitizeText(value);
  if (!raw) return '';
  const match = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23) {
    return '';
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function normalizeHourTokenTo24h(token, meridiem) {
  const raw = sanitizeText(token).toUpperCase().replace(/\s+/g, '');
  const hour = Number(raw);
  if (!Number.isInteger(hour) || hour < 1 || hour > 12) return '';
  const normalizedMeridiem = sanitizeText(meridiem).toUpperCase();
  if (!['AM', 'PM'].includes(normalizedMeridiem)) return '';

  let hour24 = hour % 12;
  if (normalizedMeridiem === 'PM') {
    hour24 += 12;
  }
  return `${String(hour24).padStart(2, '0')}:00`;
}

function parseTemplateHourRange(value) {
  const raw = (sanitizeText(value) || '').toUpperCase().replace(/\s+/g, '');
  const match = raw.match(/^(\d{1,2})(AM|PM)-(\d{1,2})(AM|PM)$/);
  if (!match) {
    return { hora_inicio: '', hora_fin: '' };
  }

  return {
    hora_inicio: normalizeHourTokenTo24h(match[1], match[2]),
    hora_fin: normalizeHourTokenTo24h(match[3], match[4]),
  };
}

function parseSalaScheduleSpreadsheet(buffer, options = {}) {
  const expectedSalaName = (sanitizeText(options.expectedSalaName) || '').toLowerCase();
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, raw: false });
  const firstSheetName = workbook.SheetNames[0];
  const worksheet = firstSheetName ? workbook.Sheets[firstSheetName] : null;
  if (!worksheet) {
    return { rows: [], errors: ['El archivo de horarios no contiene hojas validas.'] };
  }

  const records = XLSX.utils.sheet_to_json(worksheet, { defval: '' });
  if (!records.length) {
    return { rows: [], errors: ['El archivo no contiene filas de horarios para importar.'] };
  }

  const headerMap = {
    dia_semana: ['dia_semana', 'dia', 'dia_de_semana'],
    fecha: ['fecha', 'fecha_especifica'],
    hora_inicio: ['hora_inicio', 'inicio', 'hora_inicial'],
    hora_fin: ['hora_fin', 'fin', 'hora_final'],
    tipo_practica: ['tipo_practica', 'tipo', 'tipo_de_practica'],
    modalidad_libre: ['modalidad_libre', 'modalidad'],
    activo: ['activo', 'estado_activo'],
    hora_rango: ['hora'],
    sala: ['sala', 'salon'],
    asignatura: ['asignatura'],
    docente: ['docente', 'profesor'],
    laboratorio: ['laboratorio', 'proyecto'],
  };

  const rows = [];
  const errors = [];

  records.forEach(function (record, index) {
    const normalizedRecord = {};
    Object.keys(record || {}).forEach(function (key) {
      normalizedRecord[normalizeSpreadsheetHeader(key)] = record[key];
    });

    function pick(field) {
      const aliases = headerMap[field] || [];
      for (const alias of aliases) {
        if (Object.prototype.hasOwnProperty.call(normalizedRecord, alias)) {
          return normalizedRecord[alias];
        }
      }
      return '';
    }

    const hourRange = parseTemplateHourRange(pick('hora_rango'));
    const scheduleSalaName = sanitizeText(pick('sala')) || '';
    const templateAsig = sanitizeText(pick('asignatura'));
    const templateLab = sanitizeText(pick('laboratorio'));
    const rawTipoPractica = (sanitizeText(pick('tipo_practica')) || '').toLowerCase();
    const activeValue = pick('activo');
    const inferredTipo = rawTipoPractica || (templateAsig ? 'docente' : 'libre');
    const normalizedScheduleSala = scheduleSalaName.toLowerCase();
    if (expectedSalaName && normalizedScheduleSala && normalizedScheduleSala !== expectedSalaName) {
      return;
    }

    const payload = buildSalaSchedulePayload({
      dia_semana: normalizeScheduleDayValue(pick('dia_semana')),
      fecha: normalizeScheduleDateValue(pick('fecha')),
      hora_inicio: normalizeScheduleTimeValue(pick('hora_inicio')) || hourRange.hora_inicio,
      hora_fin: normalizeScheduleTimeValue(pick('hora_fin')) || hourRange.hora_fin,
      tipo_practica: inferredTipo || 'libre',
      modalidad_libre: (sanitizeText(pick('modalidad_libre')) || '').toLowerCase(),
      activo:
        activeValue === '' || activeValue === null || activeValue === undefined
          ? true
          : activeValue,
    });

    const validation = validateSalaSchedulePayload(payload);
    if (validation) {
      errors.push(`Fila ${index + 2}: ${validation}`);
      return;
    }

    rows.push({
      ...payload,
      sala: scheduleSalaName,
      asignatura: templateAsig,
      docente: sanitizeText(pick('docente')),
      laboratorio: templateLab,
      lineNumber: index + 2,
    });
  });

  if (!rows.length && expectedSalaName) {
    errors.push(
      'El archivo no contiene filas para la sala seleccionada. Verifica la columna "Salón".'
    );
  }

  return { rows, errors };
}

function timeKeyToMinutes(value) {
  const parts = String(value || '').split(':');
  const hour = Number(parts[0]);
  const minute = Number(parts[1]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  return hour * 60 + minute;
}

function buildSalaScheduleContextKey(schedule) {
  if (schedule?.fecha) {
    return `fecha:${schedule.fecha}`;
  }
  return `dia:${Number(schedule?.dia_semana)}`;
}

function hasSalaScheduleOverlap(left, right) {
  if (buildSalaScheduleContextKey(left) !== buildSalaScheduleContextKey(right)) {
    return false;
  }

  const leftStart = timeKeyToMinutes(left.hora_inicio);
  const leftEnd = timeKeyToMinutes(left.hora_fin);
  const rightStart = timeKeyToMinutes(right.hora_inicio);
  const rightEnd = timeKeyToMinutes(right.hora_fin);
  if (leftStart === null || leftEnd === null || rightStart === null || rightEnd === null) {
    return false;
  }
  return leftStart < rightEnd && leftEnd > rightStart;
}

function isExactSalaScheduleMatch(left, right) {
  return (
    buildSalaScheduleContextKey(left) === buildSalaScheduleContextKey(right) &&
    String(left?.hora_inicio || '') === String(right?.hora_inicio || '') &&
    String(left?.hora_fin || '') === String(right?.hora_fin || '')
  );
}

function parseDateOnlyUtc(value) {
  if (!isValidDateOnly(value)) return null;
  const [yearRaw, monthRaw, dayRaw] = String(value).split('-');
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return formatDateOnlyUtc(parsed) === value ? parsed : null;
}

function formatDateOnlyUtc(date) {
  return [
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function resolveSalaScheduleDateRange(body = {}) {
  return {
    fecha_inicio: sanitizeDateOnly(body.fecha_inicio || body.fechaInicio),
    fecha_fin: sanitizeDateOnly(body.fecha_fin || body.fechaFin),
  };
}

function validateSalaScheduleDateRange(range, todayDate = formatInstitutionalDate(new Date())) {
  const start = parseDateOnlyUtc(range?.fecha_inicio);
  const end = parseDateOnlyUtc(range?.fecha_fin);
  if (!start || !end) {
    return {
      valid: false,
      message:
        'Debes indicar la fecha de inicio y fin del horario con formato valido (YYYY-MM-DD).',
    };
  }

  const today = parseDateOnlyUtc(todayDate);
  if (today && start < today) {
    return {
      valid: false,
      message: 'La fecha de inicio no puede ser anterior a la fecha actual.',
    };
  }

  if (end < start) {
    return {
      valid: false,
      message: 'La fecha fin no puede ser anterior a la fecha inicio.',
    };
  }

  if (start.getUTCDay() !== 1) {
    return {
      valid: false,
      message: 'La fecha de inicio del horario debe ser un lunes.',
    };
  }

  if (end.getUTCDay() !== 0) {
    return {
      valid: false,
      message: 'La fecha de fin del horario debe ser un domingo.',
    };
  }

  const diffDays = Math.floor((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1;
  if (diffDays < 7) {
    return {
      valid: false,
      message: 'La vigencia del horario debe ser de al menos una semana.',
    };
  }

  if (diffDays > 183) {
    return {
      valid: false,
      message: 'La vigencia del horario no puede superar seis meses.',
    };
  }

  return { valid: true, start, end, diffDays };
}

function expandSalaScheduleRowsByRange(rows, rangeValidation) {
  const expanded = [];
  const start = rangeValidation.start;
  const end = rangeValidation.end;

  for (const row of rows || []) {
    if (row.fecha) {
      const explicitDate = parseDateOnlyUtc(row.fecha);
      if (!explicitDate) {
        continue;
      }
      if (explicitDate < start || explicitDate > end) {
        continue;
      }
      expanded.push({
        ...row,
        dia_semana: '',
        fecha: formatDateOnlyUtc(explicitDate),
      });
      continue;
    }

    const dayNumber = Number(row.dia_semana);
    if (!Number.isInteger(dayNumber) || dayNumber < 0 || dayNumber > 6) {
      continue;
    }

    for (
      let cursor = new Date(start.getTime());
      cursor <= end;
      cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000)
    ) {
      if (cursor.getUTCDay() !== dayNumber) {
        continue;
      }

      expanded.push({
        ...row,
        dia_semana: '',
        fecha: formatDateOnlyUtc(cursor),
      });
    }
  }

  return expanded;
}

function buildScheduleSlotKey(dayNumber, startTime, endTime) {
  return `${dayNumber}|${startTime}|${endTime}`;
}

function parseScheduleSlotKey(value) {
  const raw = sanitizeText(value);
  const match = raw.match(/^([0-6])\|(\d{2}:\d{2})\|(\d{2}:\d{2})$/);
  if (!match) return null;
  if (match[2] >= match[3]) return null;
  return {
    dia_semana: Number(match[1]),
    hora_inicio: match[2],
    hora_fin: match[3],
  };
}

function buildFreePracticeRowsFromSlotSelection(
  slotKeys,
  rangeValidation,
  modalidadLibre = 'uno_a_uno'
) {
  const uniqueKeys = new Set(Array.isArray(slotKeys) ? slotKeys : []);
  const rows = [];
  const dedupe = new Set();

  for (const slotKey of uniqueKeys) {
    const parsed = parseScheduleSlotKey(slotKey);
    if (!parsed) {
      continue;
    }

    for (
      let cursor = new Date(rangeValidation.start.getTime());
      cursor <= rangeValidation.end;
      cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000)
    ) {
      if (cursor.getUTCDay() !== parsed.dia_semana) {
        continue;
      }
      const fecha = formatDateOnlyUtc(cursor);
      const dedupeKey = `${fecha}|${parsed.hora_inicio}|${parsed.hora_fin}`;
      if (dedupe.has(dedupeKey)) {
        continue;
      }
      dedupe.add(dedupeKey);
      rows.push({
        dia_semana: '',
        fecha,
        hora_inicio: parsed.hora_inicio,
        hora_fin: parsed.hora_fin,
        tipo_practica: 'libre',
        modalidad_libre: modalidadLibre,
        activo: true,
        lineNumber: 'Libre',
      });
    }
  }

  return rows;
}

function buildSalaSchedulePreviewCalendar(rows, rangeValidation) {
  const weekdayLabel = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const previewDays = [];
  let cursor = new Date(rangeValidation.start.getTime());
  while (previewDays.length < 7 && cursor <= rangeValidation.end) {
    const date = formatDateOnlyUtc(cursor);
    const dayNumber = cursor.getUTCDay();
    previewDays.push({
      date,
      dayNumber,
      label: `${weekdayLabel[dayNumber]} ${date}`,
    });
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }

  const previewDateSet = new Set(previewDays.map((item) => item.date));
  const previewRows = (rows || []).filter((row) => previewDateSet.has(row.fecha));
  const allMinutes = [];
  previewRows.forEach((row) => {
    const start = timeKeyToMinutes(row.hora_inicio);
    const end = timeKeyToMinutes(row.hora_fin);
    if (start !== null) allMinutes.push(start);
    if (end !== null) allMinutes.push(end);
  });

  const defaultStart = 7 * 60;
  const defaultEnd = 20 * 60;
  const minMinute = allMinutes.length
    ? Math.max(0, Math.floor(Math.min(...allMinutes) / 60) * 60)
    : defaultStart;
  const maxMinute = allMinutes.length
    ? Math.min(24 * 60, Math.ceil(Math.max(...allMinutes) / 60) * 60)
    : defaultEnd;
  const normalizedEnd = maxMinute > minMinute ? maxMinute : minMinute + 60;

  const slotRows = [];
  for (let minute = minMinute; minute < normalizedEnd; minute += 60) {
    const slotStart = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    const slotEndMinute = minute + 60;
    const slotEnd = `${String(Math.floor(slotEndMinute / 60)).padStart(2, '0')}:${String(slotEndMinute % 60).padStart(2, '0')}`;

    const cells = previewDays.map((day) => {
      const overlaps = previewRows.filter(
        (item) =>
          item.fecha === day.date &&
          hasSalaScheduleOverlap(
            { fecha: day.date, hora_inicio: slotStart, hora_fin: slotEnd },
            item
          )
      );

      if (overlaps.length) {
        const hasDocente = overlaps.some((item) => item.tipo_practica === 'docente');
        return {
          occupied: true,
          text: hasDocente ? 'Docente' : 'Libre',
        };
      }

      return {
        occupied: false,
        key: buildScheduleSlotKey(day.dayNumber, slotStart, slotEnd),
      };
    });

    slotRows.push({
      hora_inicio: slotStart,
      hora_fin: slotEnd,
      label: `${slotStart} - ${slotEnd}`,
      cells,
    });
  }

  return {
    days: previewDays,
    slots: slotRows,
  };
}

const SALA_SCHEDULE_DETAIL_MAX_LENGTH = 255;
const SALA_SCHEDULE_DETAIL_RECHECK_MS = 60 * 1000;
let salaScheduleDetailColumnsAvailable = false;
let salaScheduleDetailColumnsCheckedAt = 0;

// La ausencia de columnas se vuelve a consultar periodicamente para detectar la migracion sin reiniciar.
async function hasSalaScheduleDetailColumns(client = pool) {
  if (
    salaScheduleDetailColumnsAvailable ||
    Date.now() - salaScheduleDetailColumnsCheckedAt < SALA_SCHEDULE_DETAIL_RECHECK_MS
  ) {
    return salaScheduleDetailColumnsAvailable;
  }

  const result = await client.query(
    `
      SELECT COUNT(DISTINCT column_name)::int AS total
      FROM information_schema.columns
      WHERE table_schema = ANY (current_schemas(false))
        AND table_name = 'horario_sala'
        AND column_name IN ('asignatura', 'docente')
    `
  );
  salaScheduleDetailColumnsAvailable = Number(result.rows?.[0]?.total || 0) === 2;
  salaScheduleDetailColumnsCheckedAt = Date.now();
  return salaScheduleDetailColumnsAvailable;
}

function normalizeSalaScheduleDetail(value) {
  return (sanitizeText(value) || '').slice(0, SALA_SCHEDULE_DETAIL_MAX_LENGTH).trim() || null;
}

async function insertSalaSchedule(client, salaId, payload, options = {}) {
  const source = sanitizeText(options.source || 'manual').toLowerCase();
  const actorId = Number(options.actorId || 0) || null;
  const actorDocument = sanitizeText(options.actorDocument);
  const tableColumns = await fetchTableColumns('horario_sala', client);
  const includeDetailColumns = await hasSalaScheduleDetailColumns(client);
  const insertColumns = [
    'sala_id',
    'dia_semana',
    'hora_inicio',
    'hora_fin',
    'fecha',
    'activo',
    'tipo_practica',
    'modalidad_libre',
    'fecha_modificacion',
  ];
  const insertValues = [
    salaId,
    payload.fecha ? null : Number(payload.dia_semana),
    payload.hora_inicio,
    payload.hora_fin,
    payload.fecha || null,
    payload.activo !== false,
    payload.tipo_practica || 'libre',
    payload.tipo_practica === 'libre' ? payload.modalidad_libre || null : null,
    new Date(),
  ];

  if (tableColumns.has('origen_carga')) {
    insertColumns.push('origen_carga');
    insertValues.push(source === 'excel' ? 'excel' : 'manual');
  }
  if (tableColumns.has('cargado_por_id')) {
    insertColumns.push('cargado_por_id');
    insertValues.push(actorId);
  }
  if (tableColumns.has('cargado_por_documento')) {
    insertColumns.push('cargado_por_documento');
    insertValues.push(actorDocument || null);
  }
  if (includeDetailColumns) {
    const isTeacherPractice = payload.tipo_practica === 'docente';
    insertColumns.push('asignatura', 'docente');
    insertValues.push(
      isTeacherPractice ? normalizeSalaScheduleDetail(payload.asignatura) : null,
      isTeacherPractice ? normalizeSalaScheduleDetail(payload.docente) : null
    );
  }

  const placeholders = insertValues.map(function (_, index) {
    return `$${index + 1}`;
  });
  await client.query(
    `
      INSERT INTO horario_sala (
        ${insertColumns.join(', ')}
      )
      VALUES (${placeholders.join(', ')})
    `,
    insertValues
  );
}

function isValidSalaId(id) {
  return /^\d+$/.test(String(id || '').trim());
}

function formatLocalDateKey(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function formatLocalTimeKey(date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Bogota',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function generateDefaultEquipmentSchedules(daysAhead = 14) {
  const schedules = [];
  const currentDate = new Date();

  for (let offset = 1; offset <= daysAhead; offset += 1) {
    const targetDate = new Date(currentDate);
    targetDate.setDate(currentDate.getDate() + offset);

    const day = targetDate.getDay();
    if (day === 0) {
      continue;
    }

    schedules.push({
      fecha: targetDate.toISOString().split('T')[0],
      hora_inicio: '08:00',
      hora_fin: day === 6 ? '12:00' : '17:00',
      activo: true,
    });
  }

  return schedules;
}

function parseScheduleEntries(body = {}) {
  const fechas = normalizeArrayInput(body.schedule_fecha);
  const horasInicio = normalizeArrayInput(body.schedule_hora_inicio);
  const horasFin = normalizeArrayInput(body.schedule_hora_fin);

  const total = Math.max(fechas.length, horasInicio.length, horasFin.length);
  const schedules = [];

  for (let index = 0; index < total; index += 1) {
    const fecha = sanitizeText(fechas[index]);
    const horaInicio = sanitizeText(horasInicio[index]);
    const horaFin = sanitizeText(horasFin[index]);

    if (!fecha && !horaInicio && !horaFin) {
      continue;
    }

    schedules.push({
      fecha,
      hora_inicio: horaInicio,
      hora_fin: horaFin,
    });
  }

  return schedules;
}

function validateSchedules(schedules) {
  const groupedByDate = new Map();

  for (const schedule of schedules) {
    if (!schedule.fecha || !schedule.hora_inicio || !schedule.hora_fin) {
      return 'Cada horario debe tener fecha, hora de inicio y hora de fin.';
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(schedule.fecha)) {
      return 'Una de las fechas de horario no tiene un formato valido.';
    }

    if (!/^\d{2}:\d{2}$/.test(schedule.hora_inicio) || !/^\d{2}:\d{2}$/.test(schedule.hora_fin)) {
      return 'Uno de los horarios no tiene un formato valido.';
    }

    if (schedule.hora_inicio >= schedule.hora_fin) {
      return 'La hora de inicio debe ser menor que la hora de fin en cada horario.';
    }

    if (!groupedByDate.has(schedule.fecha)) {
      groupedByDate.set(schedule.fecha, []);
    }

    groupedByDate.get(schedule.fecha).push(schedule);
  }

  for (const [, entries] of groupedByDate.entries()) {
    const sortedEntries = [...entries].sort((left, right) =>
      left.hora_inicio.localeCompare(right.hora_inicio)
    );

    for (const [previousIndex, current] of sortedEntries.slice(1).entries()) {
      const previous = sortedEntries[previousIndex];

      if (current.hora_inicio < previous.hora_fin) {
        return 'Hay horarios traslapados en una misma fecha.';
      }
    }
  }

  return '';
}

function normalizeEquipmentForView(item = {}) {
  const specs = item.especificaciones || {};
  const loanLocation = item.ubicacion_prestamo || {};
  const schedules = Array.isArray(item.horarios) ? item.horarios : [];

  return {
    ...item,
    especificaciones: {
      marca: specs.marca || '',
      modelo: specs.modelo || '',
      serie: specs.serie || '',
      detalles: specs.detalles || '',
    },
    ubicacion_prestamo: {
      dentro: loanLocation.dentro !== false,
      fuera: Boolean(loanLocation.fuera),
    },
    horarios: schedules.map((schedule) => ({
      fecha: schedule.fecha ? new Date(schedule.fecha).toISOString().split('T')[0] : '',
      hora_inicio: schedule.hora_inicio ? String(schedule.hora_inicio).slice(0, 5) : '',
      hora_fin: schedule.hora_fin ? String(schedule.hora_fin).slice(0, 5) : '',
    })),
  };
}

function resolveDbErrorMessage(error, fallbackMessage) {
  if (error?.code === '42P01') {
    return 'La tabla inventario no existe aun. Actualiza la base con la definicion de inventario en sql-scripts/preprod/db_structure_inventarios.sql.';
  }

  if (error?.code === '23505') {
    if (
      String(error.constraint || '')
        .toLowerCase()
        .includes('serie')
    ) {
      return 'Ya existe un elemento con esa serie.';
    }
    if (
      String(error.constraint || '')
        .toLowerCase()
        .includes('placa')
    ) {
      return 'Ya existe un elemento con esa placa.';
    }
    return 'Ya existe un elemento con esos datos.';
  }

  if (error?.code === '23502') {
    return 'Faltan datos obligatorios para guardar el elemento.';
  }

  if (error?.code === '22007') {
    return 'La fecha de registro no tiene un formato valido.';
  }

  if (error?.code === '22P02') {
    return 'El identificador del inventario no es valido.';
  }

  return fallbackMessage;
}

function resolveEquipmentDbErrorMessage(error, fallbackMessage) {
  if (error?.code === '42P01') {
    return 'La tabla equipo no existe aun. Actualiza la base con la definicion de equipos en sql-scripts/prod/db_structure_prestamos.sql.';
  }

  if (error?.code === '23505') {
    if (
      String(error.constraint || '')
        .toLowerCase()
        .includes('codigo')
    ) {
      return 'Ya existe un equipo con ese codigo.';
    }
    return 'Ya existe un equipo con esos datos.';
  }

  if (error?.code === '23502') {
    return 'Faltan datos obligatorios para guardar el equipo.';
  }

  if (error?.code === '22P02') {
    return 'El identificador del equipo no es valido.';
  }

  return fallbackMessage;
}

function resolveLoanDbErrorMessage(error, fallbackMessage) {
  if (error?.code === '42P01') {
    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('prestamo_laboratorista_medalla')
    ) {
      return 'La tabla de medallas de laboratorios no existe. Actualiza la base con sql-scripts/preprod/db_structure_inventarios.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('parametrizacion')
    ) {
      return 'La tabla parametrizacion no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('parametro_practica_facultad')
    ) {
      return 'La tabla parametro_practica_facultad no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('esquema_practica_ual')
    ) {
      return 'La tabla esquema_practica_ual no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('cola_solicitud')
    ) {
      return 'La tabla cola_solicitud no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('incidencia')
    ) {
      return 'La tabla incidencia no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('reserva_practica')
    ) {
      return 'La tabla reserva_practica no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('entrega_equipo')
    ) {
      return 'La tabla entrega_equipo no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('horario_sala')
    ) {
      return 'La tabla horario_sala no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('sala')
    ) {
      return 'La tabla sala no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    if (
      String(error?.message || '')
        .toLowerCase()
        .includes('prestamo_ual_configuracion')
    ) {
      return 'La tabla prestamo_ual_configuracion no existe aun. Actualiza la base con la definicion en sql-scripts/preprod/db_structure_inventarios.sql.';
    }

    const databaseMessage = String(error?.message || '');
    if (databaseMessage.toLowerCase().includes('solicitud_prestamo')) {
      return 'La tabla solicitud_prestamo no existe aun. Actualiza la base con la definicion de prestamos en sql-scripts/prod/db_structure_prestamos.sql.';
    }

    const missingAlias = databaseMessage.match(/missing from-clause entry for table "([^"]+)"/i);
    if (missingAlias) {
      return 'La consulta del modulo de prestamos contiene una referencia inconsistente. Contacta al equipo de soporte.';
    }

    const missingRelation = databaseMessage.match(/relation "([^"]+)" does not exist/i);
    if (missingRelation) {
      return `No se encontro la tabla o vista ${missingRelation[1]} requerida por el modulo de prestamos.`;
    }

    return fallbackMessage;
  }

  if (error?.code === '23502') {
    const column = sanitizeText(error?.column);
    if (column) {
      return `Falta el dato obligatorio ${column}.`;
    }
    return 'Faltan datos obligatorios para procesar la solicitud.';
  }

  if (error?.code === '23503') {
    const constraint = String(error?.constraint || '').toLowerCase();
    if (constraint.includes('reserva_practica') && constraint.includes('usuario')) {
      return 'No fue posible asociar el usuario a la reserva. Verifica que el usuario exista en la tabla usuario.';
    }
    return 'La solicitud referencia datos que no existen en la base.';
  }

  if (error?.code === '23505') {
    return 'Ya existe un registro con esos datos.';
  }

  if (error?.code === '23514') {
    const constraint = String(error?.constraint || '').toLowerCase();
    if (
      constraint.includes('ck_fecha_inicio_fecha_fin_reserva_practica') ||
      constraint.includes('chk_reserva_practica_rango')
    ) {
      return 'La franja horaria no es valida (la hora de inicio debe ser menor a la hora de fin).';
    }
    if (
      constraint.includes('ck_modalidad_libre_reserva_practica') ||
      constraint.includes('chk_reserva_practica_modalidad')
    ) {
      return 'La modalidad de practica libre no es valida. Verifica la configuracion de horarios de salas.';
    }
    return 'Los datos de la solicitud no cumplen las reglas del sistema.';
  }

  if (error?.code === '22P02') {
    return 'Uno de los identificadores de la solicitud no es valido.';
  }

  if (error?.code === '22001') {
    return 'Uno de los textos enviados supera la longitud maxima permitida.';
  }

  if (error?.code === '42703') {
    const message = String(error?.message || '').toLowerCase();
    if (message.includes('reserva_practica')) {
      return 'La tabla reserva_practica en esta base aun no tiene todas las columnas nuevas del modulo. Actualiza la estructura con sql-scripts/prod/db_structure_prestamos.sql.';
    }
    if (message.includes('solicitud_prestamo')) {
      return 'La tabla solicitud_prestamo en esta base aun no tiene todas las columnas nuevas del modulo. Actualiza la estructura con sql-scripts/prod/db_structure_prestamos.sql.';
    }
    if (message.includes('entrega_equipo')) {
      return 'La tabla entrega_equipo en esta base aun no tiene todas las columnas nuevas del modulo. Actualiza la estructura con sql-scripts/prod/db_structure_prestamos.sql.';
    }
    if (message.includes('parametrizacion')) {
      return 'La tabla parametrizacion en esta base aun no tiene todas las columnas nuevas del modulo. Actualiza la estructura con sql-scripts/prod/db_structure_prestamos.sql.';
    }
    return 'La base de datos aun no tiene todas las columnas nuevas del modulo de prestamos. Actualiza la estructura con sql-scripts/prod/db_structure_prestamos.sql.';
  }

  return fallbackMessage;
}

async function fetchSessionUsuario(req) {
  const sessionUser = req.session?.user;
  if (!sessionUser) return null;

  const document = sanitizeText(sessionUser.documento_real || sessionUser.documento);
  const numericId = Number.isFinite(Number(sessionUser.id)) ? Number(sessionUser.id) : null;

  const result = await pool.query(
    `
      SELECT
        u.id,
        u.documento,
        u.codigo,
        u.nombre,
        u.correo,
        COALESCE(
          ARRAY_REMOVE(ARRAY_AGG(r.nombre ORDER BY r.nombre), NULL),
          ARRAY[]::text[]
        ) AS roles
      FROM usuario u
      LEFT JOIN usuario_rol ur
        ON ur.usuario_id = u.id
       AND ur.activo = TRUE
      LEFT JOIN rol r
        ON r.id = ur.rol_id
      WHERE ($1::bigint IS NOT NULL AND u.id = $1::bigint)
         OR ($2::text IS NOT NULL AND u.documento = $2::text)
      GROUP BY u.id
      ORDER BY u.id DESC
      LIMIT 1
    `,
    [numericId, document]
  );

  return result.rows[0] || null;
}

async function resolveLoanManagementScope(req) {
  const sessionUser = req.session?.user;
  const roles = normalizeRoles(sessionUser?.roles || sessionUser?.tipo);
  const authDocument = sanitizeText(sessionUser?.documento_real || sessionUser?.documento);

  if (roles.includes('admin')) {
    return {
      unrestricted: true,
      facultyIds: [],
      laboratoryNames: [],
      ualIds: [],
      restrictToLaboratories: false,
    };
  }

  if (!authDocument) {
    return {
      unrestricted: false,
      facultyIds: [],
      laboratoryNames: [],
      ualIds: [],
      restrictToLaboratories: false,
    };
  }

  if (roles.includes('coordinador')) {
    const scope = await resolveCoordinatorScope(pool, authDocument);
    const allowedFacultyIds = Array.isArray(req?.prestamosModuleAccess?.allowedFacultyIds)
      ? req.prestamosModuleAccess.allowedFacultyIds
      : [];
    const scopedFacultyIds = (scope.facultyIds || [])
      .map((item) => Number(item))
      .filter(Number.isInteger)
      .filter((facultyId) => !allowedFacultyIds.length || allowedFacultyIds.includes(facultyId));

    return {
      unrestricted: false,
      facultyIds: scopedFacultyIds,
      laboratoryNames: [],
      ualIds: [],
      restrictToLaboratories: false,
    };
  }

  if (roles.includes('laboratorista')) {
    const result = await pool.query(
      `
        SELECT
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT u.facultad_id), NULL) AS facultades,
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT UPPER(u.nombre)), NULL) AS laboratorios,
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT u.ual_id), NULL) AS ual_ids
        FROM (
          SELECT documento
          FROM laboratorista
          WHERE documento = $1 OR n_usuario = $1
          LIMIT 1
        ) l
        LEFT JOIN laboratorista_ual lu
          ON lu.laboratorista_documento_id = l.documento
         AND lu.activo = TRUE
        LEFT JOIN ual u
          ON u.ual_id = lu.ual_id
         AND u.activo = TRUE
      `,
      [authDocument]
    );

    const facultyIds = Array.isArray(result.rows[0]?.facultades)
      ? result.rows[0].facultades.map((item) => Number(item)).filter(Number.isInteger)
      : [];
    const allowedFacultyIds = Array.isArray(req?.prestamosModuleAccess?.allowedFacultyIds)
      ? req.prestamosModuleAccess.allowedFacultyIds
      : [];
    const laboratoryNames = Array.isArray(result.rows[0]?.laboratorios)
      ? result.rows[0].laboratorios.map((item) => sanitizeText(item)).filter(Boolean)
      : [];
    const ualIds = Array.isArray(result.rows[0]?.ual_ids)
      ? result.rows[0].ual_ids.map(Number).filter((item) => Number.isInteger(item) && item > 0)
      : [];

    return {
      unrestricted: false,
      facultyIds: facultyIds.filter(
        (facultyId) => !allowedFacultyIds.length || allowedFacultyIds.includes(facultyId)
      ),
      laboratoryNames,
      ualIds,
      restrictToLaboratories: true,
    };
  }

  if (roles.includes('monitor')) {
    const scope = await fetchOperationalRoleScopeByUser(sessionUser, 'monitor', pool);
    const allowedFacultyIds = Array.isArray(req?.prestamosModuleAccess?.allowedFacultyIds)
      ? req.prestamosModuleAccess.allowedFacultyIds
      : [];

    return {
      unrestricted: false,
      facultyIds: (scope.facultyIds || []).filter(
        (facultyId) => !allowedFacultyIds.length || allowedFacultyIds.includes(facultyId)
      ),
      laboratoryNames: scope.laboratoryNames || [],
      ualIds: scope.ualIds || [],
      restrictToLaboratories: true,
    };
  }

  return {
    unrestricted: false,
    facultyIds: [],
    laboratoryNames: [],
    ualIds: [],
    restrictToLaboratories: false,
  };
}

function resolveInventoryActivationStatus(rawState, sinInventario = false, optional = false) {
  const state = String(sanitizeText(rawState) || '').toLowerCase();
  if (!state) {
    if (optional) {
      return { key: 'opcional', label: 'Opcional', ready: true };
    }
    return { key: 'pendiente', label: 'Pendiente', ready: false };
  }

  if (state === 'aprobado') {
    if (sinInventario) {
      return { key: 'aprobado_sin_inventario', label: 'Aprobado sin inventario', ready: true };
    }
    return { key: 'aprobado', label: 'Aprobado', ready: true };
  }

  if (state === 'pendiente_aprobacion') {
    return { key: 'pendiente_aprobacion', label: 'Pendiente de aprobacion', ready: false };
  }

  if (state === 'previsualizada') {
    return { key: 'previsualizada', label: 'Previsualizada', ready: false };
  }

  if (state === 'devuelta') {
    return { key: 'devuelta', label: 'Devuelta para correccion', ready: false };
  }

  if (state === 'rechazado') {
    return { key: 'rechazado', label: 'Rechazado', ready: false };
  }

  if (state === 'opcional' && optional) {
    return { key: 'opcional', label: 'Opcional', ready: true };
  }

  return { key: state, label: state.replaceAll('_', ' '), ready: false };
}

function buildLaboratoryActivationModel(row) {
  const activationConfig = sanitizeJsonObject(row.activacion_configuracion_json) || {};
  const hasPracticeChoice = typeof activationConfig.tiene_practicas === 'boolean';
  const activePracticeCount = Number(row.total_practicas_activas || 0);
  const loanActivated = row.estado_activacion === true;
  const hasUalConfig =
    row.ual_tiene_bancos === true ||
    row.ual_tiene_bancos === false ||
    (row.ual_cantidad_bancos !== null &&
      row.ual_cantidad_bancos !== undefined &&
      Number.isInteger(Number(row.ual_cantidad_bancos)));
  const ualHasBanks = row.ual_tiene_bancos === true;
  const ualBankCount = Number(row.ual_cantidad_bancos || 0);
  const ualBankCapacity = Number(row.ual_capacidad_por_banco || 0);
  const hasValidBanksConfig = !ualHasBanks || (ualBankCount > 0 && ualBankCapacity > 0);

  const inventory = {
    oficial: resolveInventoryActivationStatus(
      row.estado_oficial,
      row.oficial_sin_inventario,
      false
    ),
    complementario: resolveInventoryActivationStatus(
      row.estado_complementario,
      row.complementario_sin_inventario,
      false
    ),
    reactivo: resolveInventoryActivationStatus(
      row.estado_reactivo,
      row.reactivo_sin_inventario,
      true
    ),
  };

  const checklist = {
    inventarioOficial: inventory.oficial.ready,
    inventarioComplementario: inventory.complementario.ready,
    inventarioReactivo: inventory.reactivo.ready,
    informacionUal: Number(row.total_salas_activas || 0) > 0 && hasUalConfig && hasValidBanksConfig,
    horarioLaboratorio:
      Number(row.total_horarios_activos || 0) > 0 &&
      Number(row.total_salas_activas || 0) > 0 &&
      hasUalConfig &&
      hasValidBanksConfig,
    practicasLaboratorio:
      Number(row.total_horarios_activos || 0) > 0 &&
      hasPracticeChoice &&
      (activationConfig.tiene_practicas === false || activePracticeCount > 0),
    equiposListos: Number(row.total_equipos_listos || 0) > 0,
  };
  const wizardHref = `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(row.ual_id || ''))}`;
  const infoUalHref = `/milab/prestamos/salas?ual_id=${encodeURIComponent(String(row.ual_id || ''))}&facultad=${encodeURIComponent(sanitizeText(row.facultad))}&laboratorio=${encodeURIComponent(sanitizeText(row.laboratorio))}&mode=ual_info&returnTo=${encodeURIComponent(wizardHref)}`;
  const scheduleManagementHref = Number(row.sala_referencia_id || 0)
    ? `/milab/prestamos/salas/${encodeURIComponent(String(row.sala_referencia_id))}/horarios?returnTo=${encodeURIComponent(wizardHref)}`
    : infoUalHref;
  const practicesHref = `/milab/prestamos/coordinador/practicas/config?ual_id=${encodeURIComponent(String(row.ual_id || ''))}`;

  let nextStep = {
    title: 'Completar inventario oficial',
    href: `/milab/inventarios/gestion_inventario?ual_id=${encodeURIComponent(String(row.ual_id || ''))}&panel=equipo_arka`,
  };

  if (checklist.inventarioOficial) {
    nextStep = {
      title: 'Completar inventario complementario',
      href: `/milab/inventarios/gestion_inventario?ual_id=${encodeURIComponent(String(row.ual_id || ''))}&panel=complementario`,
    };
  }

  if (checklist.inventarioOficial && checklist.inventarioComplementario) {
    nextStep = {
      title: 'Revisar inventario de reactivos',
      href: `/milab/inventarios/gestion_inventario?ual_id=${encodeURIComponent(String(row.ual_id || ''))}&panel=reactivo`,
    };
  }

  const canActivateLoans =
    checklist.inventarioOficial &&
    checklist.inventarioComplementario &&
    checklist.inventarioReactivo &&
    checklist.equiposListos &&
    checklist.informacionUal &&
    checklist.horarioLaboratorio &&
    checklist.practicasLaboratorio;

  if (canActivateLoans) {
    nextStep = {
      title: 'Activar préstamos',
      href: wizardHref,
    };
  } else if (checklist.horarioLaboratorio && !hasPracticeChoice) {
    nextStep = {
      title: 'Indicar si el laboratorio tendrá prácticas',
      href: wizardHref,
    };
  } else if (
    checklist.horarioLaboratorio &&
    activationConfig.tiene_practicas === true &&
    activePracticeCount === 0
  ) {
    nextStep = {
      title: 'Configurar prácticas del laboratorio',
      href: practicesHref,
    };
  } else if (
    checklist.inventarioOficial &&
    checklist.inventarioComplementario &&
    !checklist.informacionUal
  ) {
    nextStep = {
      title: 'Completar información de la UAL',
      href: infoUalHref,
    };
  } else if (
    checklist.inventarioOficial &&
    checklist.inventarioComplementario &&
    checklist.informacionUal &&
    !checklist.horarioLaboratorio
  ) {
    nextStep = {
      title: 'Cargar horario del laboratorio',
      href: scheduleManagementHref,
    };
  }

  const completedCount = Object.values(checklist).filter(Boolean).length;
  const totalCount = Object.keys(checklist).length;
  const pendingInventoryCount = [
    inventory.oficial.ready,
    inventory.complementario.ready,
    inventory.reactivo.ready,
  ].filter((value) => !value).length;

  const stateKey = loanActivated
    ? 'completo'
    : canActivateLoans
      ? 'listo'
      : checklist.inventarioOficial || checklist.inventarioComplementario
        ? 'proceso'
        : 'pendiente';

  return {
    ualId: Number(row.ual_id),
    laboratorio: sanitizeText(row.laboratorio),
    facultad: sanitizeText(row.facultad),
    dependencia: sanitizeText(row.dependencia),
    inventory,
    checklist,
    counters: {
      salasActivas: Number(row.total_salas_activas || 0),
      horariosActivos: Number(row.total_horarios_activos || 0),
      equiposListos: Number(row.total_equipos_listos || 0),
      aprobadosOficial: Number(row.aprobados_oficial || 0),
      aprobadosComplementario: Number(row.aprobados_complementario || 0),
      aprobadosReactivo: Number(row.aprobados_reactivo || 0),
      totalCargasRecientes: Number(row.total_cargas_recientes || 0),
      cargasAtencion: Number(row.cargas_atencion || 0),
      salaReferenciaId: Number(row.sala_referencia_id || 0),
      pendingInventories: pendingInventoryCount,
      ualTieneBancos: ualHasBanks,
      ualCantidadBancos: ualBankCount,
      ualCapacidadPorBanco: ualBankCapacity,
      ualConfigCompleta: hasUalConfig && hasValidBanksConfig,
      tienePracticas: hasPracticeChoice ? activationConfig.tiene_practicas : null,
      practicasActivas: activePracticeCount,
    },
    completion: {
      completedCount,
      totalCount,
      percent: totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0,
    },
    state: {
      key: stateKey,
      label:
        stateKey === 'completo'
          ? 'Activado'
          : stateKey === 'listo'
            ? 'Listo para activar'
            : stateKey === 'proceso'
              ? 'En proceso'
              : 'Pendiente',
    },
    canActivateLoans,
    loanActivated,
    nextStep,
  };
}

function buildLoanActivationChecklist(laboratorio) {
  const checks = laboratorio?.checklist || {};
  const counters = laboratorio?.counters || {};
  const encodedUalId = encodeURIComponent(String(laboratorio?.ualId || ''));
  const encodedFacultad = encodeURIComponent(sanitizeText(laboratorio?.facultad));
  const encodedLaboratorio = encodeURIComponent(sanitizeText(laboratorio?.laboratorio));
  const wizardHref = laboratorio?.ualId
    ? `/milab/prestamos/activacion/laboratorios/${encodedUalId}`
    : '/milab/prestamos/activacion/laboratorios';
  const scheduleHref = `/milab/prestamos/salas?ual_id=${encodedUalId}&facultad=${encodedFacultad}&laboratorio=${encodedLaboratorio}&mode=ual_info&returnTo=${encodeURIComponent(wizardHref)}`;
  const scheduleManagementHref = Number(counters.salaReferenciaId || 0)
    ? `/milab/prestamos/salas/${encodeURIComponent(String(counters.salaReferenciaId))}/horarios?returnTo=${encodeURIComponent(wizardHref)}`
    : scheduleHref;
  const canManageSchedule = Boolean(checks.informacionUal);
  const hasPracticeChoice = typeof counters.tienePracticas === 'boolean';
  const practicesHref = `/milab/prestamos/coordinador/practicas/config?ual_id=${encodedUalId}`;

  return [
    {
      key: 'inventario_oficial',
      label: 'Inventario de equipos',
      ready: Boolean(checks.inventarioOficial),
      detail: `Estado de activación: ${laboratorio?.inventory?.oficial?.label || 'Pendiente'}`,
      extraDetail: `${Number(counters.aprobadosOficial || 0)} registro(s) aprobado(s)`,
      pendingDetail: checks.inventarioOficial
        ? 'Sin tareas pendientes.'
        : 'Aprobar inventario oficial.',
      actionHref: `/milab/inventarios/gestion_inventario?ual_id=${encodedUalId}&panel=equipo_arka`,
      actionLabel: 'Gestionar inventario',
    },
    {
      key: 'inventario_complementario',
      label: 'Inventario complementario',
      ready: Boolean(checks.inventarioComplementario),
      detail: `Estado de activación: ${laboratorio?.inventory?.complementario?.label || 'Pendiente'}`,
      extraDetail: `${Number(counters.aprobadosComplementario || 0)} registro(s) aprobado(s)`,
      pendingDetail: checks.inventarioComplementario
        ? 'Sin tareas pendientes.'
        : 'Aprobar inventario complementario.',
      actionHref: `/milab/inventarios/gestion_inventario?ual_id=${encodedUalId}&panel=complementario`,
      actionLabel: 'Gestionar inventario',
    },
    {
      key: 'inventario_reactivo',
      label: 'Inventario de reactivos',
      ready: Boolean(checks.inventarioReactivo),
      detail: `Estado de activación: ${laboratorio?.inventory?.reactivo?.label || 'Pendiente'}`,
      extraDetail: `${Number(counters.aprobadosReactivo || 0)} registro(s) aprobado(s)`,
      pendingDetail: checks.inventarioReactivo
        ? 'Sin tareas pendientes.'
        : 'Revisar inventario de reactivos.',
      actionHref: `/milab/inventarios/gestion_inventario?ual_id=${encodedUalId}&panel=reactivo`,
      actionLabel: 'Gestionar reactivos',
    },
    {
      key: 'equipos_listos',
      label: 'Equipos para préstamo',
      ready: Boolean(checks.equiposListos),
      detail: `${Number(counters.equiposListos || 0)} equipo(s) disponible(s)`,
      extraDetail: 'Estado de activación: equipos habilitados para préstamo.',
      pendingDetail: checks.equiposListos
        ? 'Sin tareas pendientes.'
        : 'Habilitar equipos para préstamo.',
      actionHref: '/milab/prestamos/equipos',
      actionLabel: 'Gestionar equipos',
    },
    {
      key: 'informacion_ual',
      label: 'Información de la UAL',
      ready: Boolean(checks.informacionUal),
      detail: `${Number(counters.salasActivas || 0)} sala(s) activa(s) registrada(s) · Bancos: ${counters.ualTieneBancos ? `${Number(counters.ualCantidadBancos || 0)} de ${Number(counters.ualCapacidadPorBanco || 0)} personas por banco` : 'No aplica'}`,
      extraDetail:
        'Completa la información de la UAL usando el mismo formulario de creación de sala.',
      pendingDetail: checks.informacionUal
        ? 'Sin tareas pendientes.'
        : 'Registrar la información de la UAL, incluyendo cantidad de bancos y capacidad por banco.',
      actionHref: scheduleHref,
      actionLabel: 'Gestionar información UAL',
    },
    {
      key: 'carga_horario',
      label: 'Horario de laboratorio',
      ready: canManageSchedule && Boolean(checks.horarioLaboratorio),
      detail: `${Number(counters.horariosActivos || 0)} horario(s) activo(s)`,
      extraDetail: 'Carga o ajusta los horarios del laboratorio desde Excel.',
      pendingDetail: !canManageSchedule
        ? 'Completa primero la Información de la UAL para habilitar este paso.'
        : checks.horarioLaboratorio
          ? 'Sin tareas pendientes.'
          : 'Cargar horarios activos para el laboratorio.',
      actionHref: canManageSchedule ? scheduleManagementHref : '',
      actionLabel: 'Gestionar horario',
    },
    {
      key: 'practicas_laboratorio',
      label: 'Prácticas del laboratorio',
      ready: Boolean(checks.practicasLaboratorio),
      detail: !hasPracticeChoice
        ? 'Indica si este laboratorio ofrecerá prácticas.'
        : counters.tienePracticas
          ? `${Number(counters.practicasActivas || 0)} práctica(s) activa(s) configurada(s).`
          : 'El laboratorio se configuró sin prácticas.',
      extraDetail: 'Este paso cuenta para completar la activación del laboratorio.',
      pendingDetail: !checks.horarioLaboratorio
        ? 'Completa primero el horario para habilitar esta decisión.'
        : !hasPracticeChoice
          ? 'Seleccionar si el laboratorio tendrá prácticas.'
          : counters.tienePracticas && !checks.practicasLaboratorio
            ? 'Configurar al menos una práctica activa.'
            : 'Sin tareas pendientes.',
      actionHref:
        checks.horarioLaboratorio && counters.tienePracticas && !checks.practicasLaboratorio
          ? practicesHref
          : '',
      actionLabel: 'Configurar prácticas',
      showPracticeChoice: Boolean(checks.horarioLaboratorio) && !laboratorio?.loanActivated,
      practiceChoice: hasPracticeChoice ? String(counters.tienePracticas) : '',
      practiceChoiceAction: `/milab/prestamos/activacion/laboratorios/${encodedUalId}/practicas`,
    },
  ];
}

function summarizeMissingActivationChecks(checklist) {
  return (Array.isArray(checklist) ? checklist : [])
    .filter((item) => !item.ready)
    .map((item) => item.label)
    .join(', ');
}

function buildActivationWizardSteps(laboratorio) {
  const ualId = Number(laboratorio?.ualId || 0);
  const inventoryBaseHref = `/milab/inventarios/gestion_inventario?ual_id=${encodeURIComponent(String(ualId || ''))}`;
  const hasOfficial = Boolean(laboratorio?.checklist?.inventarioOficial);
  const hasComplementary = Boolean(laboratorio?.checklist?.inventarioComplementario);
  const hasReactives = Boolean(laboratorio?.inventory?.reactivo?.ready);
  const canProceedToLoans = hasOfficial && hasComplementary;
  const salasBaseHref = `/milab/prestamos/salas?facultad=${encodeURIComponent(
    sanitizeText(laboratorio?.facultad)
  )}&laboratorio=${encodeURIComponent(sanitizeText(laboratorio?.laboratorio))}`;

  return [
    {
      order: 1,
      key: 'inventario_oficial',
      title: 'Configurar inventario oficial',
      description: 'Carga y aprueba el inventario oficial (equipo_arka) del laboratorio.',
      statusLabel: laboratorio?.inventory?.oficial?.label || 'Pendiente',
      done: hasOfficial,
      blocked: false,
      actionHref: `${inventoryBaseHref}&panel=equipo_arka`,
      actionLabel: hasOfficial ? 'Revisar inventario oficial' : 'Configurar inventario oficial',
    },
    {
      order: 2,
      key: 'inventario_complementario',
      title: 'Configurar inventario complementario',
      description: 'Registra y envía el inventario complementario para aprobación del coordinador.',
      statusLabel: laboratorio?.inventory?.complementario?.label || 'Pendiente',
      done: hasComplementary,
      blocked: !hasOfficial,
      actionHref: `${inventoryBaseHref}&panel=complementario`,
      actionLabel: hasComplementary
        ? 'Revisar inventario complementario'
        : 'Configurar inventario complementario',
    },
    {
      order: 3,
      key: 'inventario_reactivos',
      title: 'Revisar inventario de reactivos',
      description:
        'Este paso es opcional. Si aplica, registra reactivos para completar la caracterización del laboratorio.',
      statusLabel: laboratorio?.inventory?.reactivo?.label || 'Opcional',
      done: hasReactives,
      blocked: !hasComplementary,
      optional: true,
      actionHref: `${inventoryBaseHref}&panel=reactivo`,
      actionLabel: 'Revisar inventario de reactivos',
    },
    {
      order: 4,
      key: 'activar_prestamos',
      title: 'Activar y parametrizar préstamos',
      description:
        'Con inventario oficial y complementario aprobados, configura salas, horarios y reglas para iniciar préstamos.',
      statusLabel: laboratorio?.loanActivated
        ? 'Activado'
        : laboratorio?.canActivateLoans
          ? 'Listo para activar'
          : 'Pendiente',
      done: laboratorio?.loanActivated || false,
      blocked: !canProceedToLoans,
      actionHref: laboratorio?.canActivateLoans
        ? `/milab/prestamos/activacion/laboratorios/${encodeURIComponent(String(ualId))}`
        : salasBaseHref,
      actionLabel: laboratorio?.nextStep?.title || 'Continuar configuración',
    },
  ];
}

async function fetchLaboratoryActivationOverview(req, options = {}) {
  await ensureAcademicPracticeSchema();
  const selectedUalId = Number.parseInt(String(options.ualId || ''), 10);
  const scope = await resolveLoanManagementScope(req);
  const params = [];
  const whereParts = ['u.activo = TRUE'];

  if (!scope.unrestricted) {
    if (scope.facultyIds.length) {
      params.push(scope.facultyIds);
      whereParts.push(`u.facultad_id = ANY($${params.length}::int[])`);
    }
    if (scope.restrictToLaboratories && scope.ualIds?.length) {
      params.push(scope.ualIds);
      whereParts.push(`u.ual_id = ANY($${params.length}::int[])`);
    } else if (scope.restrictToLaboratories && scope.laboratoryNames.length) {
      params.push(scope.laboratoryNames.map((name) => String(name || '').toUpperCase()));
      whereParts.push(`UPPER(u.nombre) = ANY($${params.length}::text[])`);
    }
  }

  if (!scope.unrestricted && !scope.facultyIds.length && !scope.laboratoryNames.length) {
    return [];
  }

  if (Number.isInteger(selectedUalId) && selectedUalId > 0) {
    params.push(selectedUalId);
    whereParts.push(`u.ual_id = $${params.length}`);
  }

  const result = await pool.query(
    `
      WITH labs AS (
        SELECT
          u.ual_id,
          u.nombre AS laboratorio,
          CASE WHEN unidad.padre_id IS NULL THEN NULL ELSE unidad.nombre END AS dependencia,
          COALESCE(facultad.nombre, unidad.nombre) AS facultad
        FROM ual u
        JOIN dependencia_facultad unidad
          ON unidad.dependencia_facultad_id = u.facultad_id
        LEFT JOIN dependencia_facultad facultad
          ON facultad.dependencia_facultad_id = unidad.padre_id
        WHERE ${whereParts.join(' AND ')}
      )
      SELECT
        labs.ual_id,
        labs.laboratorio,
        labs.dependencia,
        labs.facultad,
        inv.estado_oficial,
        inv.oficial_sin_inventario,
        inv.estado_complementario,
        inv.complementario_sin_inventario,
        inv.estado_reactivo,
        inv.reactivo_sin_inventario,
        COALESCE(salas.total_salas_activas, 0) AS total_salas_activas,
        COALESCE(salas.sala_referencia_id, 0) AS sala_referencia_id,
        COALESCE(horarios.total_horarios_activos, 0) AS total_horarios_activos,
        COALESCE(equipos.total_equipos_listos, 0) AS total_equipos_listos,
        COALESCE(inventarios.aprobados_oficial, 0) AS aprobados_oficial,
        COALESCE(inventarios.aprobados_complementario, 0) AS aprobados_complementario,
        COALESCE(inventarios.aprobados_reactivo, 0) AS aprobados_reactivo,
        COALESCE(cargas.total_cargas_recientes, 0) AS total_cargas_recientes,
        COALESCE(cargas.cargas_atencion, 0) AS cargas_atencion,
        config_ual.tiene_bancos AS ual_tiene_bancos,
        config_ual.cantidad_bancos AS ual_cantidad_bancos,
        config_ual.capacidad_por_banco AS ual_capacidad_por_banco,
        activation.estado_activacion,
        activation.configuracion_json AS activacion_configuracion_json,
        COALESCE(practicas.total_practicas_activas, 0) AS total_practicas_activas
      FROM labs
      LEFT JOIN LATERAL (
        SELECT
          MAX(CASE WHEN tipo_inventario = 'equipo_arka' THEN estado END) AS estado_oficial,
          COALESCE(BOOL_OR(tipo_inventario = 'equipo_arka' AND sin_inventario = TRUE), FALSE) AS oficial_sin_inventario,
          MAX(CASE WHEN tipo_inventario = 'complementario' THEN estado END) AS estado_complementario,
          COALESCE(BOOL_OR(tipo_inventario = 'complementario' AND sin_inventario = TRUE), FALSE) AS complementario_sin_inventario,
          MAX(CASE WHEN tipo_inventario = 'reactivo' THEN estado END) AS estado_reactivo,
          COALESCE(BOOL_OR(tipo_inventario = 'reactivo' AND sin_inventario = TRUE), FALSE) AS reactivo_sin_inventario
        FROM inventario_estado_laboratorio
        WHERE ual_id = labs.ual_id
      ) inv ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) FILTER (WHERE s.activo = TRUE)::int AS total_salas_activas,
          MIN(s.id) FILTER (WHERE s.activo = TRUE)::int AS sala_referencia_id
        FROM sala s
        WHERE s.ual_id = labs.ual_id
      ) salas ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS total_horarios_activos
        FROM sala s
        JOIN horario_sala hs ON hs.sala_id = s.id
        WHERE s.ual_id = labs.ual_id
          AND s.activo = TRUE
          AND hs.activo = TRUE
      ) horarios ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS total_equipos_listos
        FROM inventario i
        JOIN equipo e ON e.inventario_id = i.id
        WHERE i.laboratorio_ual_id = labs.ual_id
          AND i.tipo_inventario = 'equipo_arka'
          AND i.estado_aprobacion = 'aprobado'
          AND i.activo = TRUE
          AND i.disponible_prestamo = TRUE
          AND e.estado = 'disponible'
          AND NOT EXISTS (
            SELECT 1
            FROM mantenimiento m
            WHERE m.equipo_id = e.id
              AND m.activo = TRUE
              AND m.estado = 'EN_EJECUCION'
          )
      ) equipos ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) FILTER (
            WHERE i.tipo_inventario = 'equipo_arka'
              AND i.estado_aprobacion = 'aprobado'
              AND i.activo = TRUE
          )::int AS aprobados_oficial,
          COUNT(*) FILTER (
            WHERE i.tipo_inventario = 'complementario'
              AND i.estado_aprobacion = 'aprobado'
              AND i.activo = TRUE
          )::int AS aprobados_complementario,
          COUNT(*) FILTER (
            WHERE i.tipo_inventario = 'reactivo'
              AND i.estado_aprobacion = 'aprobado'
              AND i.activo = TRUE
          )::int AS aprobados_reactivo
        FROM inventario i
        WHERE i.laboratorio_ual_id = labs.ual_id
      ) inventarios ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS total_cargas_recientes,
          COUNT(*) FILTER (
            WHERE c.estado IN ('previsualizada', 'devuelta')
          )::int AS cargas_atencion
        FROM inventario_carga c
        WHERE c.ual_id = labs.ual_id
      ) cargas ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          puc.tiene_bancos,
          puc.cantidad_bancos,
          puc.capacidad_por_banco
        FROM prestamo_ual_configuracion puc
        WHERE puc.ual_id = labs.ual_id
        LIMIT 1
      ) config_ual ON TRUE
      LEFT JOIN LATERAL (
        SELECT estado_activacion, configuracion_json
        FROM prestamo_activacion_laboratorio
        WHERE ual_id = labs.ual_id
        LIMIT 1
      ) activation ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS total_practicas_activas
        FROM practica p
        WHERE p.ual_id = labs.ual_id
          AND p.activo = TRUE
          AND p.estado = 'activa'
      ) practicas ON TRUE
      ORDER BY labs.facultad ASC, labs.laboratorio ASC
    `,
    params
  );

  return (result.rows || []).map(buildLaboratoryActivationModel);
}

async function fetchEquipmentFormOptions(req, currentItem = {}) {
  const sessionUser = req.session?.user;
  const roles = normalizeRoles(sessionUser?.roles || sessionUser?.tipo);
  const authDocument = sanitizeText(sessionUser?.documento_real || sessionUser?.documento);
  let rows = [];

  if (roles.includes('admin')) {
    const result = await pool.query(
      `
        SELECT DISTINCT
          f.nombre AS facultad,
          u.nombre AS laboratorio
        FROM dependencia_facultad f
        LEFT JOIN ual u
          ON u.facultad_id = f.dependencia_facultad_id
         AND u.activo = TRUE
        WHERE f.activo = TRUE
        ORDER BY f.nombre ASC, u.nombre ASC
      `
    );
    rows = result.rows || [];
  } else if (roles.includes('coordinador') && authDocument) {
    const scope = await resolveCoordinatorScope(pool, authDocument);
    const allowedFacultyIds = Array.isArray(req?.prestamosModuleAccess?.allowedFacultyIds)
      ? req.prestamosModuleAccess.allowedFacultyIds
      : [];
    const scopedFacultyIds = (scope.facultyIds || [])
      .map((item) => Number(item))
      .filter(Number.isInteger)
      .filter((facultyId) => !allowedFacultyIds.length || allowedFacultyIds.includes(facultyId));

    if (scopedFacultyIds.length) {
      const result = await pool.query(
        `
          SELECT DISTINCT
            f.nombre AS facultad,
            u.nombre AS laboratorio
          FROM dependencia_facultad f
          LEFT JOIN ual u
            ON u.facultad_id = f.dependencia_facultad_id
           AND u.activo = TRUE
          WHERE f.activo = TRUE
            AND f.dependencia_facultad_id = ANY($1::int[])
          ORDER BY f.nombre ASC, u.nombre ASC
        `,
        [scopedFacultyIds]
      );
      rows = result.rows || [];
    }
  } else if (roles.includes('laboratorista') && authDocument) {
    const laboratoristaResult = await pool.query(
      `
        SELECT documento
        FROM laboratorista
        WHERE documento = $1 OR n_usuario = $1
        LIMIT 1
      `,
      [authDocument]
    );

    const laboratorista = laboratoristaResult.rows[0] || null;
    const assignedUalIds = new Set();

    if (laboratorista?.documento) {
      const assignedUalResult = await pool.query(
        `
          SELECT ual_id
          FROM laboratorista_ual
          WHERE laboratorista_documento_id = $1
            AND activo = TRUE
        `,
        [laboratorista.documento]
      );

      (assignedUalResult.rows || []).forEach((row) => {
        const ualId = Number(row.ual_id);
        if (Number.isInteger(ualId)) {
          assignedUalIds.add(ualId);
        }
      });
    }

    const allowedFacultyIds = Array.isArray(req?.prestamosModuleAccess?.allowedFacultyIds)
      ? req.prestamosModuleAccess.allowedFacultyIds
      : [];

    if (assignedUalIds.size) {
      const result = await pool.query(
        `
          SELECT DISTINCT
            f.dependencia_facultad_id AS facultad_id,
            f.nombre AS facultad,
            u.nombre AS laboratorio
          FROM ual u
          JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = u.facultad_id
          WHERE u.activo = TRUE
            AND f.activo = TRUE
            AND u.ual_id = ANY($1::int[])
          ORDER BY f.nombre ASC, u.nombre ASC
        `,
        [[...assignedUalIds]]
      );
      rows = (result.rows || []).filter((item) => {
        if (!allowedFacultyIds.length) {
          return true;
        }

        return allowedFacultyIds.includes(Number(item.facultad_id || 0));
      });
    }
  }

  const facultadesSet = new Set();
  const laboratoriosByFaculty = {};

  (rows || []).forEach((row) => {
    const facultad = sanitizeText(row.facultad);
    const laboratorio = sanitizeText(row.laboratorio);

    if (!facultad) {
      return;
    }

    facultadesSet.add(facultad);
    if (!laboratoriosByFaculty[facultad]) {
      laboratoriosByFaculty[facultad] = [];
    }

    if (laboratorio && !laboratoriosByFaculty[facultad].includes(laboratorio)) {
      laboratoriosByFaculty[facultad].push(laboratorio);
    }
  });

  const selectedFaculty = sanitizeText(currentItem?.facultad);
  const selectedLaboratory = sanitizeText(currentItem?.laboratorio);

  if (selectedFaculty) {
    facultadesSet.add(selectedFaculty);
    if (!laboratoriosByFaculty[selectedFaculty]) {
      laboratoriosByFaculty[selectedFaculty] = [];
    }
  }

  if (selectedFaculty && selectedLaboratory) {
    if (!laboratoriosByFaculty[selectedFaculty]) {
      laboratoriosByFaculty[selectedFaculty] = [];
    }

    if (!laboratoriosByFaculty[selectedFaculty].includes(selectedLaboratory)) {
      laboratoriosByFaculty[selectedFaculty].push(selectedLaboratory);
    }
  }

  const facultades = [...facultadesSet].sort(function (a, b) {
    return a.localeCompare(b, 'es');
  });

  Object.keys(laboratoriosByFaculty).forEach((facultad) => {
    laboratoriosByFaculty[facultad] = [...new Set(laboratoriosByFaculty[facultad])].sort(
      function (a, b) {
        return a.localeCompare(b, 'es');
      }
    );
  });

  return {
    facultades,
    laboratoriosByFaculty,
  };
}

async function fetchCursosActivosParaEquipoForm(normalizedItem) {
  try {
    const facultad = sanitizeText(normalizedItem?.facultad) || '';
    const params = [];
    const where = [];
    where.push('c.activo = TRUE');
    if (facultad) {
      params.push(facultad);
      where.push('f.nombre = $' + params.length);
    }
    const result = await pool.query(
      `
        SELECT c.codigo_curso, c.nombre_curso, c.id_facultad, f.nombre AS facultad_nombre
        FROM curso c
        JOIN dependencia_facultad f ON f.dependencia_facultad_id = c.id_facultad
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY f.nombre ASC, c.nombre_curso ASC
      `,
      params
    );
    return Array.isArray(result.rows) ? result.rows : [];
  } catch {
    return [];
  }
}

async function fetchCapacitacionAsociadaEquipo(idEquipo) {
  if (!idEquipo) return { requiere_capacitacion: false, codigo_curso_asociado: '' };
  try {
    const id = Number(idEquipo);
    if (!Number.isInteger(id) || id <= 0)
      return { requiere_capacitacion: false, codigo_curso_asociado: '' };
    const result = await pool.query(
      `
        SELECT c.codigo_curso, c.nombre_curso
        FROM equipo_especializado e
        JOIN curso c ON c.id = e.curso_id
        WHERE e.equipo_id = $1 AND e.activo = TRUE
        LIMIT 1
      `,
      [id]
    );
    const row = result.rows[0] || null;
    return {
      requiere_capacitacion: Boolean(row),
      codigo_curso_asociado: row ? String(row.codigo_curso || '') : '',
      nombre_curso_asociado: row ? String(row.nombre_curso || row.codigo_curso || '') : '',
    };
  } catch {
    return { requiere_capacitacion: false, codigo_curso_asociado: '' };
  }
}

async function replaceEquipoCapacitacionAsociada(client, idEquipo, payload) {
  if (!client || !idEquipo) return null;
  const id = Number(idEquipo);
  if (!Number.isInteger(id) || id <= 0) return null;
  await client.query('DELETE FROM equipo_especializado WHERE equipo_id = $1', [id]);
  const requiere = Boolean(payload?.requiere_capacitacion);
  const codigoCurso = sanitizeText(payload?.codigo_curso_asociado);
  if (requiere && codigoCurso) {
    const result = await client.query(
      `
        INSERT INTO equipo_especializado (
          curso_id, equipo_id, activo, fecha_creacion, fecha_modificacion
        )
        SELECT c.id, $2, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        FROM curso c
        WHERE c.codigo_curso = $1
        ON CONFLICT (curso_id, equipo_id) DO UPDATE
          SET activo = EXCLUDED.activo,
              fecha_modificacion = CURRENT_TIMESTAMP
      `,
      [codigoCurso, id]
    );
    if (result.rowCount !== 1) {
      throw new Error(`El curso "${codigoCurso}" no existe.`);
    }
  }
  return { requiere_capacitacion: requiere, codigo_curso_asociado: codigoCurso };
}

async function renderEquipmentForm(req, res, options) {
  const normalizedItem = normalizeEquipmentForView(options?.item || {});
  const formOptions = await fetchEquipmentFormOptions(req, normalizedItem);
  const availableCursos = await fetchCursosActivosParaEquipoForm(normalizedItem);
  const capacitacionAsociada =
    options?.isEdit && normalizedItem.id
      ? await fetchCapacitacionAsociadaEquipo(normalizedItem.id)
      : {
          requiere_capacitacion: Boolean(normalizedItem.requiere_capacitacion),
          codigo_curso_asociado: normalizedItem.codigo_curso_asociado || '',
        };
  const effectiveItem = {
    ...normalizedItem,
    requiere_capacitacion:
      typeof normalizedItem.requiere_capacitacion === 'boolean'
        ? normalizedItem.requiere_capacitacion
        : capacitacionAsociada.requiere_capacitacion,
    codigo_curso_asociado:
      sanitizeText(normalizedItem.codigo_curso_asociado) ||
      capacitacionAsociada.codigo_curso_asociado ||
      '',
    facultad:
      sanitizeText(normalizedItem.facultad) ||
      (formOptions.facultades.length === 1 ? formOptions.facultades[0] : ''),
  };

  return res.status(options?.statusCode || 200).render('home/prestamos/equipos/form', {
    item: effectiveItem,
    isEdit: Boolean(options?.isEdit),
    errorMessage: sanitizeText(options?.errorMessage),
    availableFacultades: formOptions.facultades,
    availableLaboratoriosByFaculty: formOptions.laboratoriosByFaculty,
    availableCursos,
    capacitacionAsociada,
  });
}

function buildFacultyNameScopeClause(columnExpression, scope, params) {
  if (scope?.unrestricted) {
    return '';
  }

  if (!scope?.facultyIds || !scope.facultyIds.length) {
    return ' AND 1 = 0';
  }

  params.push(scope.facultyIds);
  return `
    AND EXISTS (
      SELECT 1
      FROM dependencia_facultad f_scope
      WHERE f_scope.dependencia_facultad_id = ANY($${params.length}::int[])
        AND UPPER(f_scope.nombre) = UPPER(${columnExpression})
    )
  `;
}

function buildLaboratoryNameScopeClause(columnExpression, scope, params) {
  if (scope?.unrestricted || !scope?.restrictToLaboratories) {
    return '';
  }

  if (!scope?.laboratoryNames || !scope.laboratoryNames.length) {
    return ' AND 1 = 0';
  }

  params.push(scope.laboratoryNames);
  return ` AND UPPER(COALESCE(${columnExpression}, '')) = ANY($${params.length}::text[])`;
}

function buildFacultyIdScopeClause(columnExpression, scope, params) {
  if (scope?.unrestricted) {
    return '';
  }

  if (!scope?.facultyIds || !scope.facultyIds.length) {
    return ' AND 1 = 0';
  }

  params.push(scope.facultyIds);
  return ` AND ${columnExpression} = ANY($${params.length}::int[]) `;
}

function resolveReportDateRange(query = {}) {
  const defaultFechaFin = getCurrentDateKey();
  const defaultFechaInicio = getShiftedDateKey(-5);
  const rawFechaInicio = sanitizeDateOnly(query.fecha_inicio) || defaultFechaInicio;
  const rawFechaFin = sanitizeDateOnly(query.fecha_fin) || defaultFechaFin;
  const fechaInicio = isValidDateOnly(rawFechaInicio) ? rawFechaInicio : defaultFechaInicio;
  const fechaFin = isValidDateOnly(rawFechaFin) ? rawFechaFin : defaultFechaFin;

  return {
    fechaInicio,
    fechaFin,
    isValid: fechaInicio <= fechaFin,
    defaultFechaInicio,
    defaultFechaFin,
  };
}

function isValidCalendarDateOnly(value) {
  if (!isValidDateOnly(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function resolveStaffActivityReportRange(query = {}) {
  const defaultFechaFin = getCurrentDateKey();
  const defaultFechaInicio = `${defaultFechaFin.slice(0, 7)}-01`;
  if (toBoolean(query.todo_historico)) {
    return {
      fechaInicio: null,
      fechaFin: null,
      isValid: true,
      todoHistorico: true,
      defaultFechaInicio,
      defaultFechaFin,
      label: 'Todo el histórico',
    };
  }

  const fechaInicio = sanitizeDateOnly(query.actividad_desde) || defaultFechaInicio;
  const fechaFin = sanitizeDateOnly(query.actividad_hasta) || defaultFechaFin;
  const isValid =
    isValidCalendarDateOnly(fechaInicio) &&
    isValidCalendarDateOnly(fechaFin) &&
    fechaInicio <= fechaFin;

  return {
    fechaInicio,
    fechaFin,
    isValid,
    todoHistorico: false,
    defaultFechaInicio,
    defaultFechaFin,
    label: isValid ? `${fechaInicio} a ${fechaFin}` : '',
  };
}

const PRACTICAS_FORMATOS = {
  PL_REGLAMENTO_GENERAL: {
    tituloComprobante: 'COMPROBANTE DE RESERVA - PRACTICA LIBRE',
    declaracionComprobante:
      'Declaro que conozco y acepto el reglamento de uso del laboratorio. Me hago responsable del puesto de trabajo asignado y de los equipos utilizados durante la practica.',
    tituloReglamento: 'Formato de Aceptacion del Reglamento - Practicas Libres',
    textoAceptacion:
      'He leido, comprendido y aceptado los terminos del presente reglamento para el uso del laboratorio.',
    reglamentoItems: [
      '1. El usuario es responsable de cumplir las normas del laboratorio.',
      '2. Debe mantener el orden y el cuidado de los equipos durante la practica.',
      '3. Cualquier incidente debe reportarse al personal del laboratorio.',
      '4. Los recursos se usaran exclusivamente con fines academicos.',
      '5. Se deben respetar horarios, aforos e instrucciones del laboratorista.',
    ],
  },
  PL_SEGURIDAD_BIOSEGURIDAD: {
    tituloComprobante: 'COMPROBANTE DE RESERVA - PRACTICA LIBRE (SEGURIDAD)',
    declaracionComprobante:
      'Declaro que cumplire las normas de seguridad y bioseguridad del laboratorio y que usare los elementos de proteccion requeridos.',
    tituloReglamento: 'Formato de Aceptacion - Seguridad y Bioseguridad',
    textoAceptacion:
      'He leido y acepto las normas de seguridad y bioseguridad aplicables al laboratorio.',
    reglamentoItems: [
      '1. Deben usarse los elementos de proteccion personal requeridos.',
      '2. No se permite el ingreso de alimentos o bebidas a las areas restringidas.',
      '3. Se deben mantener despejadas las rutas de evacuacion.',
      '4. Las instrucciones ante emergencias deben seguirse de forma inmediata.',
      '5. Toda condicion insegura o incidente debe ser reportado.',
    ],
  },
  PL_RESPONSABILIDAD_EQUIPOS: {
    tituloComprobante: 'COMPROBANTE DE RESERVA - PRACTICA LIBRE (EQUIPOS)',
    declaracionComprobante:
      'Declaro que utilizare los equipos de forma responsable y reportare cualquier dano o novedad durante la practica.',
    tituloReglamento: 'Formato de Aceptacion - Responsabilidad por Equipos',
    textoAceptacion:
      'He leido y acepto las condiciones de uso responsable de equipos y puesto de trabajo.',
    reglamentoItems: [
      '1. Verificar el estado del puesto y de los equipos antes de iniciar.',
      '2. No manipular configuraciones ni componentes sin autorizacion.',
      '3. Reportar fallas, danos o perdidas de inmediato.',
      '4. Dejar el puesto en condiciones adecuadas al finalizar.',
      '5. Respetar aforos, horarios y prioridades definidas por el laboratorio.',
    ],
  },
  DOC_PRACTICA_DOCENTE_SOLICITUD: {
    tituloComprobante: 'COMPROBANTE DE RESERVA - PRACTICA DOCENTE',
    declaracionComprobante:
      'Declaro que la reserva corresponde a una practica docente y que garantizare el uso adecuado del espacio y el cumplimiento de las normas del laboratorio.',
    tituloReglamento: 'Formato de Solicitud - Practica Docente',
    textoAceptacion: 'He leido y acepto las condiciones para la realizacion de practicas docentes.',
    reglamentoItems: [
      '1. El docente responsable debe velar por el control del grupo.',
      '2. Se debe cumplir con el aforo, horarios y condiciones de seguridad.',
      '3. Cualquier incidente debe ser reportado al personal del laboratorio.',
      '4. Los equipos y recursos se usaran solo con fines academicos.',
      '5. El espacio debe entregarse organizado y en condiciones adecuadas.',
    ],
  },
  DOC_COMPROMISO_DOCENTE: {
    tituloComprobante: 'COMPROBANTE DE RESERVA - PRACTICA DOCENTE (COMPROMISO)',
    declaracionComprobante:
      'Declaro mi compromiso como docente responsable para velar por el cuidado del espacio, de los equipos y de la seguridad de los asistentes.',
    tituloReglamento: 'Formato de Compromiso - Practica Docente',
    textoAceptacion:
      'Acepto el compromiso de supervision y cuidado del espacio durante la practica docente.',
    reglamentoItems: [
      '1. El docente asumira la supervision durante toda la sesion.',
      '2. Se garantizara el uso correcto de equipos y materiales.',
      '3. Se respetaran los protocolos del laboratorio y del plan de seguridad.',
      '4. Se reportaran novedades e incidentes cuando ocurran.',
      '5. El espacio se entregara en condiciones adecuadas al cierre.',
    ],
  },
};

function getPracticePdfFormat(code) {
  return PRACTICAS_FORMATOS[code] || PRACTICAS_FORMATOS.PL_REGLAMENTO_GENERAL;
}

function formatPdfDateTime(value) {
  if (!value) {
    return '-';
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '-';
  }

  return new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function getMilabAppUrl() {
  let raw = String(process.env.APP_BASE_URL || '').trim();

  while (raw.endsWith('/')) {
    raw = raw.slice(0, -1);
  }

  if (!raw) {
    return '';
  }

  return raw.endsWith('/milab') ? raw : `${raw}/milab`;
}

function getMilabAppUrlFromRequest(req) {
  const envUrl = getMilabAppUrl();
  if (envUrl) {
    return envUrl;
  }

  const protocol = sanitizeText(req?.headers?.['x-forwarded-proto']) || req?.protocol || 'https';
  const host = sanitizeText(req?.headers?.['x-forwarded-host']) || sanitizeText(req?.get?.('host'));
  if (!host) {
    return '';
  }
  return `${protocol}://${host}/milab`;
}

function buildByRequestLoanPath(laboratorio) {
  const ualCode = encodePublicUalCode(laboratorio?.ualId);
  const params = new URLSearchParams({ origen: 'by_request' });
  if (ualCode) {
    params.set('ual', ualCode);
  } else {
    params.set('facultad', sanitizeText(laboratorio?.facultad));
    params.set('laboratorio', sanitizeText(laboratorio?.laboratorio));
  }
  return `/prestamos?${params.toString()}`;
}

function encodePublicUalCode(ualId) {
  const id = Number(ualId);
  return Number.isSafeInteger(id) && id > 0 ? `UAL-${id.toString(36).toUpperCase()}` : '';
}

function decodePublicUalCode(value) {
  const code = String(value || '')
    .trim()
    .toUpperCase();
  const match = /^UAL-([0-9A-Z]+)$/.exec(code);
  if (!match) return null;

  const id = Number.parseInt(match[1], 36);
  return Number.isSafeInteger(id) && id > 0 && encodePublicUalCode(id) === code ? id : null;
}

async function fetchUserNotificationProfile(userId) {
  if (!userId) {
    return null;
  }

  const result = await pool.query(
    `
      SELECT id, nombre, correo, documento, codigo
      FROM usuario
      WHERE id = $1
      LIMIT 1
    `,
    [userId]
  );

  return result.rows[0] || null;
}

async function fetchUserByDocumentOrCode(value) {
  const normalized = sanitizeText(value);
  if (!normalized) {
    return null;
  }

  const result = await pool.query(
    `
      SELECT id, nombre, correo, documento, codigo
      FROM usuario
      WHERE documento = $1 OR codigo = $1
      ORDER BY id ASC
      LIMIT 1
    `,
    [normalized]
  );

  return result.rows[0] || null;
}

async function sendPrestamosNotification(payload) {
  try {
    if (!payload?.recipient || !payload?.templateName || !payload?.subject) {
      return;
    }

    await sendEmailNotification(payload);
  } catch (error) {
    console.error('Error enviando correo del modulo de prestamos:', error);
  }
}

function buildPracticeNotificationLocation(reservation) {
  const laboratorio = sanitizeText(reservation?.laboratorio);
  const sala = sanitizeText(reservation?.sala_nombre);

  if (laboratorio && sala) {
    return `${laboratorio} - ${sala}`;
  }

  return laboratorio || sala || 'Practica';
}

function buildLastMinuteEligibilityResult(startAt, endAt, now = new Date()) {
  const startDate = startAt ? new Date(startAt) : null;
  const endDate = endAt ? new Date(endAt) : null;

  if (
    !startDate ||
    !endDate ||
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime())
  ) {
    return {
      allowed: false,
      message: 'La solicitud no tiene una franja valida para reasignacion.',
    };
  }

  if (now.getTime() < startDate.getTime() + 15 * 60 * 1000) {
    return {
      allowed: false,
      message: 'El prestamo de ultima hora se habilita 15 minutos despues de la hora de inicio.',
    };
  }

  if (endDate.getTime() <= now.getTime()) {
    return {
      allowed: false,
      message: 'La solicitud ya no esta vigente para reasignacion.',
    };
  }

  return {
    allowed: true,
    startDate,
    endDate,
    now,
  };
}

async function updateLoanQueueEntryStatus(client, referenceId, status, attendedBy) {
  if (!referenceId) {
    return;
  }

  await client.query(
    `
      UPDATE cola_solicitud
      SET estado = $2::text,
          atendida_por_id = CASE WHEN $2::text = 'pendiente' THEN NULL ELSE $3 END,
          fecha_modificacion = CURRENT_TIMESTAMP
      WHERE tipo = 'prestamo'
        AND referencia_id = $1
        AND estado = 'pendiente'
    `,
    [referenceId, status, attendedBy || null]
  );
}

async function updatePracticeQueueEntryStatus(client, referenceId, status, attendedBy) {
  if (!referenceId) {
    return;
  }

  await client.query(
    `
      UPDATE cola_solicitud
      SET estado = $2::text,
          atendida_por_id = CASE WHEN $2::text = 'pendiente' THEN NULL ELSE $3 END,
          fecha_modificacion = CURRENT_TIMESTAMP
      WHERE tipo = 'practica'
        AND referencia_id = $1
        AND estado = 'pendiente'
    `,
    [referenceId, status, attendedBy || null]
  );
}

async function updateQueueEntryStatusById(client, queueId, status, attendedBy) {
  if (!queueId) {
    return;
  }

  await client.query(
    `
      UPDATE cola_solicitud
      SET estado = $2::text,
          atendida_por_id = CASE WHEN $2::text = 'pendiente' THEN NULL ELSE $3 END,
          fecha_modificacion = CURRENT_TIMESTAMP
      WHERE id = $1
        AND estado = 'pendiente'
    `,
    [queueId, status, attendedBy || null]
  );
}

function drawPdfHeader(doc, title, subtitle) {
  doc.fontSize(18).font('Helvetica-Bold').text(title, { align: 'center' });

  if (subtitle) {
    doc.moveDown(0.5);
    doc.fontSize(10).font('Helvetica').fillColor('#555555').text(subtitle, {
      align: 'center',
    });
    doc.fillColor('#000000');
  }

  doc.moveDown(1.2);
}

function drawPdfSection(doc, title, lines) {
  doc.font('Helvetica-Bold').fontSize(12).text(title);
  doc.moveDown(0.35);
  doc.font('Helvetica').fontSize(10);

  (lines || []).forEach((line) => {
    doc.text(line);
  });

  doc.moveDown(1);
}

function drawPdfParagraph(doc, text) {
  doc
    .font('Helvetica')
    .fontSize(10)
    .text(text || '-', {
      align: 'justify',
    });
  doc.moveDown(1);
}

function drawPdfBulletList(doc, items) {
  doc.font('Helvetica').fontSize(10);

  (items || []).forEach((item) => {
    doc.text(item);
    doc.moveDown(0.3);
  });

  doc.moveDown(0.7);
}

function drawLegacyTemplateHeader(doc, tituloPrincipal, opciones = {}) {
  const meta = {
    sistema: 'SISTEMA DE LABORATORIOS',
    codigo1: 'Codigo: GL-PR-007-',
    codigo2: 'FR-010',
    macroproceso: 'Macro proceso: Apoyo a lo misional',
    version: 'Version: 04',
    proceso: 'Proceso: Gestion de Laboratorios',
    fechaAprobacion: '30/10/2017',
    ...opciones,
  };

  doc.rect(0, 0, doc.page.width, doc.page.height).fill('#ffffff');
  doc.fillColor('#000000');

  doc.fontSize(10);
  const marginTop = 40;
  const tableWidth = doc.page.width - 80;
  const tableHeight = 80;
  const startX = 40;
  const col1Width = 90;
  const col2Width = 180;
  const col3Width = 110;
  const row1Height = 25;
  const row2Height = 25;

  doc.strokeColor('#000000').lineWidth(1).rect(startX, marginTop, tableWidth, tableHeight).stroke();
  doc
    .moveTo(startX + col1Width, marginTop)
    .lineTo(startX + col1Width, marginTop + tableHeight)
    .stroke();
  doc
    .moveTo(startX + col1Width + col2Width, marginTop)
    .lineTo(startX + col1Width + col2Width, marginTop + tableHeight)
    .stroke();
  doc
    .moveTo(startX + col1Width + col2Width + col3Width, marginTop)
    .lineTo(startX + col1Width + col2Width + col3Width, marginTop + tableHeight)
    .stroke();
  doc
    .moveTo(startX + col1Width, marginTop + row1Height)
    .lineTo(startX + col1Width + col2Width, marginTop + row1Height)
    .stroke();
  doc
    .moveTo(startX + col1Width, marginTop + row1Height + row2Height)
    .lineTo(startX + col1Width + col2Width, marginTop + row1Height + row2Height)
    .stroke();
  doc
    .moveTo(startX + col1Width + col2Width, marginTop + 25)
    .lineTo(startX + col1Width + col2Width + col3Width, marginTop + 25)
    .stroke();
  doc
    .moveTo(startX + col1Width + col2Width, marginTop + 50)
    .lineTo(startX + col1Width + col2Width + col3Width, marginTop + 50)
    .stroke();

  if (fs.existsSync(PDF_ESCUDO_PATH)) {
    doc.image(PDF_ESCUDO_PATH, startX + 5, marginTop + 10, {
      fit: [80, 60],
      align: 'center',
    });
  }

  if (fs.existsSync(PDF_SIGUD_PATH)) {
    doc.image(PDF_SIGUD_PATH, startX + col1Width + col2Width + col3Width + 5, marginTop + 10, {
      fit: [125, 60],
      align: 'center',
    });
  }

  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }

  doc
    .fontSize(8)
    .fill('#021c27')
    .text(meta.sistema, startX + col1Width + 10, marginTop + 4, {
      width: col2Width - 10,
      align: 'center',
    });
  doc.text(meta.codigo1, startX + col1Width + col2Width + 5, marginTop + 5, {
    width: col3Width - 10,
    align: 'center',
  });
  doc.text(meta.codigo2, startX + col1Width + col2Width + 5, marginTop + 15, {
    width: col3Width - 10,
    align: 'center',
  });
  doc.fontSize(9).text(meta.macroproceso, startX + col1Width + 5, marginTop + 30, {
    width: col2Width - 10,
    align: 'left',
  });
  doc.text(meta.version, startX + col1Width + col2Width + 5, marginTop + 30, {
    width: col3Width - 10,
    align: 'center',
  });
  doc.text(meta.proceso, startX + col1Width + 5, marginTop + row1Height + row2Height + 5, {
    width: col2Width - 10,
    align: 'left',
  });
  doc.fontSize(8).text('Fecha de aprobacion:', startX + col1Width + col2Width + 5, marginTop + 55, {
    width: col3Width - 10,
    align: 'center',
  });
  doc.text(meta.fechaAprobacion, startX + col1Width + col2Width + 5, marginTop + 68, {
    width: col3Width - 10,
    align: 'center',
  });

  doc
    .strokeColor('#000000')
    .lineWidth(1)
    .moveTo(doc.page.width / 2 - 200, marginTop + tableHeight + 30)
    .lineTo(doc.page.width / 2 + 200, marginTop + tableHeight + 30)
    .stroke();

  try {
    doc.font(PDF_FONT_BOLD);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }

  doc
    .fontSize(16)
    .fill('#021c27')
    .text(tituloPrincipal, 40, marginTop + tableHeight + 50, {
      width: doc.page.width - 80,
      align: 'center',
    });
  doc.moveDown(2);
}

function drawPdfSignatureBlock(doc, leftLabel, leftValue, rightLabel, rightValue, options = {}) {
  function getSignatureImageBuffer(value) {
    const signature = sanitizeText(value);
    if (!signature || !signature.startsWith('data:image')) {
      return null;
    }

    const parts = signature.split(',');
    if (parts.length !== 2 || !parts[1]) {
      return null;
    }

    try {
      return Buffer.from(parts[1], 'base64');
    } catch {
      return null;
    }
  }

  const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const gap = 20;
  const columnWidth = Math.floor((pageWidth - gap) / 2);
  const leftX = doc.page.margins.left;
  const rightX = leftX + columnWidth + gap;
  const imageHeight = 90;
  const blockExtra = 55;
  const requiredHeight = imageHeight + blockExtra;
  const pageBottom = doc.page.height - doc.page.margins.bottom;

  if (doc.y + requiredHeight > pageBottom) {
    doc.addPage();
  }

  const startY = doc.y + 10;
  const leftImageBuffer = getSignatureImageBuffer(leftValue);
  const rightImageBuffer = getSignatureImageBuffer(rightValue);

  if (leftImageBuffer) {
    try {
      doc.image(leftImageBuffer, leftX, startY, {
        fit: [columnWidth, imageHeight],
        align: 'center',
        valign: 'center',
      });
    } catch {
      doc
        .font('Helvetica')
        .fontSize(10)
        .text('Firma digital no disponible', leftX, startY + 25, {
          width: columnWidth,
          align: 'center',
        });
    }
  } else {
    doc
      .font('Helvetica')
      .fontSize(10)
      .text('Firma digital no registrada', leftX, startY + 25, {
        width: columnWidth,
        align: 'center',
      });
  }

  if (rightImageBuffer) {
    try {
      doc.image(rightImageBuffer, rightX, startY, {
        fit: [columnWidth, imageHeight],
        align: 'center',
        valign: 'center',
      });
    } catch {
      doc
        .font('Helvetica')
        .fontSize(10)
        .text('Firma digital no disponible', rightX, startY + 25, {
          width: columnWidth,
          align: 'center',
        });
    }
  } else {
    doc
      .font('Helvetica')
      .fontSize(10)
      .text('Sin firma digital registrada', rightX, startY + 25, {
        width: columnWidth,
        align: 'center',
      });
  }

  const lineY = startY + imageHeight + 10;
  doc
    .moveTo(leftX, lineY)
    .lineTo(leftX + columnWidth, lineY)
    .stroke();
  doc
    .moveTo(rightX, lineY)
    .lineTo(rightX + columnWidth, lineY)
    .stroke();

  doc
    .font('Helvetica-Bold')
    .fontSize(9)
    .text(leftLabel, leftX, lineY + 5, {
      width: columnWidth,
      align: 'center',
    })
    .text(rightLabel, rightX, lineY + 5, {
      width: columnWidth,
      align: 'center',
    });

  const leftFooter = sanitizeText(options.leftFooter);
  const rightFooter = sanitizeText(options.rightFooter);
  let footerBottom = lineY + 28;

  if (leftFooter || rightFooter) {
    doc.font('Helvetica').fontSize(8);

    if (leftFooter) {
      doc.text(leftFooter, leftX, lineY + 20, {
        width: columnWidth,
        align: 'center',
      });
    }

    if (rightFooter) {
      doc.text(rightFooter, rightX, lineY + 20, {
        width: columnWidth,
        align: 'center',
      });
    }

    footerBottom = lineY + 35;
  }

  doc.y = footerBottom;
}

function formatInstitutionalDate(value) {
  if (!value) {
    return '';
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function formatInstitutionalTime(value) {
  if (!value) {
    return '';
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Bogota',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function buildPracticeInstitutionalFormatPayload(reservation) {
  const persistedPayload = sanitizeJsonObject(reservation?.formato_payload) || {};
  const payload = { ...persistedPayload };

  if (!payload.archivo && reservation?.formato_archivo) {
    payload.archivo = reservation.formato_archivo;
  }

  if (!payload.fecha) {
    payload.fecha = formatInstitutionalDate(reservation?.fecha_inicio);
  }

  if (!payload.nombre) {
    payload.nombre = reservation?.usuario_nombre || '';
  }

  if (!payload.salon) {
    payload.salon = reservation?.sala_nombre || '';
  }

  if (!payload.hora_salida) {
    payload.hora_salida = formatInstitutionalTime(reservation?.fecha_inicio);
  }

  if (!payload.hora_entrega) {
    payload.hora_entrega = formatInstitutionalTime(reservation?.fecha_fin);
  }

  if (!payload.observaciones) {
    payload.observaciones = reservation?.justificacion || '';
  }

  if (!payload.nombre_practica) {
    payload.nombre_practica = reservation?.justificacion || '';
  }

  if (!payload.titulo) {
    payload.titulo = reservation?.justificacion || '';
  }

  if (!payload.docente && reservation?.tipo_practica === 'docente') {
    payload.docente = reservation?.usuario_nombre || '';
  }

  if (!payload.fecha_practica) {
    payload.fecha_practica = formatInstitutionalDate(reservation?.fecha_inicio);
  }

  if (!payload.hora_practica) {
    payload.hora_practica = formatInstitutionalTime(reservation?.fecha_inicio);
  }

  if (!payload.modalidad_libre && reservation?.modalidad_libre) {
    payload.modalidad_libre = reservation.modalidad_libre;
  }

  return payload;
}

async function renderInstitutionalFormatPdf(res, archivo, payload, responseFileName) {
  if (!ALLOWED_INSTITUTIONAL_FORMAT_FILES.has(archivo)) {
    return res.status(400).send('Formato no permitido.');
  }

  const templatePath = path.join(INSTITUTIONAL_FORMATS_DIRECTORY, archivo);
  if (!fs.existsSync(templatePath)) {
    return res.status(404).send('Plantilla institucional no encontrada.');
  }

  const existingPdfBytes = fs.readFileSync(templatePath);
  const pdfDoc = await PdfLibDocument.load(existingPdfBytes, { updateMetadata: false });
  const form = pdfDoc.getForm();
  const pages = pdfDoc.getPages();
  const page = pages[0];
  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const data = {
    fecha: payload?.fecha || '',
    codEquipo: payload?.cod_equipo || payload?.codigo_equipo || '',
    claseEquipo: payload?.clase_equipo || '',
    nombre: payload?.nombre || '',
    celular: payload?.celular || '',
    proyecto: payload?.proyecto || payload?.proyecto_curricular || '',
    sede: payload?.sede || '',
    salon: payload?.salon || '',
    horaSalida: payload?.hora_salida || '',
    horaEntrega: payload?.hora_entrega || '',
    observaciones: payload?.observaciones || '',
  };

  const addOrSet = (name, value, rect, options = {}) => {
    const textValue = value === undefined || value === null ? '' : String(value);

    try {
      const field = form.getTextField(name);
      field.setText(textValue);
      return;
    } catch {
      // Continue drawing directly when the form field does not exist.
    }

    if (!textValue) {
      return;
    }

    const size = Number(options.size || 9);
    const padding = 2;
    const maxWidth = rect.width - padding * 2;
    const lineHeight = size + 1.5;
    const wrap = options.wrap !== false;
    const maxLines = Math.max(1, Math.floor((rect.height - padding * 2) / lineHeight));
    const measure = (text) => helvetica.widthOfTextAtSize(text, size);

    let lines = [];
    if (!wrap || maxLines === 1) {
      let content = textValue;
      while (measure(content) > maxWidth && content.length > 0) {
        content = content.slice(0, -1);
      }
      if (content) {
        lines = [content];
      }
    } else {
      const words = textValue.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
      let current = '';
      words.forEach((word) => {
        const candidate = current ? `${current} ${word}` : word;
        if (measure(candidate) <= maxWidth) {
          current = candidate;
        } else {
          if (current) {
            lines.push(current);
          }
          current = word;
        }
      });
      if (current) {
        lines.push(current);
      }
    }

    let y = rect.y + rect.height - size - padding - (options.baselineAdjust || 0);
    lines.slice(0, maxLines).forEach((line) => {
      page.drawText(line, {
        x: rect.x + padding,
        y,
        size,
        font: helvetica,
      });
      y -= lineHeight;
    });
  };

  const pageHeight = page.getHeight();
  const pageWidth = page.getWidth();
  const R = (x, y, width, height) => ({ x, y, width, height });
  const RTop = (x, yTop, width, height) => R(x, pageHeight - yTop - height, width, height);

  if (archivo === 'GL-PR-001-FR-012.pdf') {
    const parseDateParts = (raw) => {
      const value = String(raw || '').trim();
      if (!value) {
        return { day: '', month: '', year: '' };
      }

      const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (iso) {
        return { year: iso[1], month: iso[2], day: iso[3] };
      }

      const latin = value.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
      if (latin) {
        return { day: latin[1], month: latin[2], year: latin[3] };
      }

      return { day: value, month: '', year: '' };
    };

    const dateParts = parseDateParts(data.fecha);
    const sede = String(data.sede || '').toLowerCase();
    const checkboxOptions = { wrap: false, size: 10, baselineAdjust: -2 };
    const textOptions = { wrap: false, baselineAdjust: -1, size: 9 };

    addOrSet('Fecha_D', dateParts.day, RTop(222, 100, 48, 11), textOptions);
    addOrSet('Fecha_M', dateParts.month, RTop(345, 100, 45, 11), textOptions);
    addOrSet('Fecha_A', dateParts.year, RTop(443, 100, 38, 11), textOptions);
    addOrSet('Cod_Equipo', data.codEquipo, RTop(110, 129, 160, 11), textOptions);
    addOrSet('Clase_Equipo', data.claseEquipo, RTop(395, 129, 86, 11), textOptions);
    addOrSet('Nombre', data.nombre, RTop(110, 143, 371, 11), textOptions);
    addOrSet('Celular', data.celular, RTop(110, 158, 371, 11), textOptions);
    addOrSet('Proy_Curr', data.proyecto, RTop(110, 172, 371, 11), textOptions);
    addOrSet(
      'Sede_Sabio',
      sede.includes('sabio') ? 'X' : '',
      RTop(149, 185, 20, 11),
      checkboxOptions
    );
    addOrSet(
      'Sede_Central',
      sede.includes('central') ? 'X' : '',
      RTop(337, 185, 20, 11),
      checkboxOptions
    );
    addOrSet('Sede_Red', sede.includes('red') ? 'X' : '', RTop(427, 185, 20, 11), checkboxOptions);
    addOrSet('Salon', data.salon, RTop(110, 201, 371, 11), textOptions);
    addOrSet('Hora_Salida', data.horaSalida, RTop(110, 216, 371, 11), textOptions);
    addOrSet('Hora_Entrega', data.horaEntrega, RTop(110, 230, 371, 11), textOptions);
    addOrSet('Observaciones', data.observaciones, RTop(110, 258, 371, 40), {
      wrap: true,
      size: 9,
      baselineAdjust: -1,
    });
  } else if (archivo === 'GL-PR-001-FR-002.pdf') {
    const textOptions = { wrap: false, baselineAdjust: -1, size: 9 };
    const columnsY = [
      266, 280, 294, 308, 322, 336, 350, 364, 378, 392, 406, 420, 434, 448, 462, 476, 490, 504, 518,
      532,
    ];
    const materiales = Array.isArray(payload?.materiales) ? payload.materiales : [];
    const reactivos = Array.isArray(payload?.reactivos) ? payload.reactivos : [];
    const concentracion = resolveArrayInput(payload?.concentracion, payload?.concentraciones);
    const cantidad = Array.isArray(payload?.cantidad) ? payload.cantidad : [];
    const observaciones = String(payload?.observaciones || '').split(/\r?\n/);

    addOrSet(
      'Nombre_Practica',
      payload?.nombre_practica || payload?.titulo || '',
      RTop(161, 160, 401, 12),
      textOptions
    );
    addOrSet('Asignatura', payload?.asignatura || '', RTop(142, 174, 232, 12), textOptions);
    addOrSet('Docente', payload?.docente || '', RTop(414, 174, 148, 12), textOptions);
    addOrSet('Monitor', payload?.monitor || '', RTop(142, 188, 232, 12), textOptions);
    addOrSet(
      'Num_Grupos',
      payload?.numero_grupos || payload?.grupos || payload?.n_grupos || '',
      RTop(433, 188, 129, 12),
      textOptions
    );
    addOrSet(
      'Fecha_Solicitud',
      payload?.fecha_solicitud || payload?.fecha || '',
      RTop(170, 202, 202, 12),
      textOptions
    );
    addOrSet(
      'Hora_Solicitud',
      payload?.hora_solicitud || payload?.hora || '',
      RTop(398, 202, 164, 12),
      textOptions
    );
    addOrSet('Fecha_Practica', payload?.fecha_practica || '', RTop(170, 216, 202, 12), textOptions);
    addOrSet('Hora_Practica', payload?.hora_practica || '', RTop(398, 216, 164, 12), textOptions);

    columnsY.forEach((yTop, index) => {
      addOrSet(`Mat_${index + 1}`, materiales[index] || '', RTop(55, yTop, 219, 11), textOptions);
      addOrSet(`React_${index + 1}`, reactivos[index] || '', RTop(289, yTop, 199, 11), textOptions);
      addOrSet(
        `Conc_${index + 1}`,
        [concentracion[index] || '', cantidad[index] || ''].join(' ').trim(),
        RTop(489, yTop, 64, 11),
        textOptions
      );
    });

    addOrSet('Obs_1', observaciones[0] || '', RTop(55, 617, 507, 11), textOptions);
    addOrSet('Obs_2', observaciones[1] || '', RTop(55, 631, 507, 11), textOptions);
    addOrSet('Obs_3', observaciones[2] || '', RTop(55, 645, 507, 11), textOptions);
    addOrSet('Obs_4', observaciones[3] || '', RTop(55, 659, 507, 11), textOptions);
  } else if (archivo === 'GL-PR-001-FR-001.pdf') {
    const landscapeHeight = Math.min(pageWidth, pageHeight);
    const LTop = (x, yTop, width, height) => R(x, landscapeHeight - yTop - height, width, height);
    const textOptions = { wrap: false, baselineAdjust: -1, size: 9 };
    const categoryValue = String(payload?.tipo_practica_text || payload?.tipo_practica || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const observaciones = String(payload?.observaciones || '').split(/\r?\n/);
    const desc = resolveArrayInput(payload?.desc, payload?.descripcion);
    const cant = resolveArrayInput(payload?.cant, payload?.cantidad);
    const interno = Array.isArray(payload?.interno) ? payload.interno : [];
    const entrega = Array.isArray(payload?.entrega) ? payload.entrega : [];
    const devolucion = resolveArrayInput(payload?.devol, payload?.devolucion);
    const rows = [
      222, 236, 250, 264, 277, 291, 305, 320, 334, 347, 362, 376, 389, 404, 418, 432, 446, 463,
    ];

    addOrSet('Tipo_Academico', categoryValue === 'academico' ? 'X' : '', LTop(315, 118, 20, 9), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet(
      'Tipo_Investigacion',
      categoryValue === 'investigacion' ? 'X' : '',
      LTop(370, 118, 20, 9),
      { wrap: false, size: 10, baselineAdjust: -2 }
    );
    addOrSet('Tipo_Extension', categoryValue === 'extension' ? 'X' : '', LTop(430, 118, 20, 9), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet('Tipo_Servicios', categoryValue === 'servicios' ? 'X' : '', LTop(480, 118, 20, 9), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet('Tipo_Otros', categoryValue === 'otros' ? 'X' : '', LTop(525, 118, 20, 9), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet('Nombre', payload?.nombre || '', LTop(249, 135, 155, 10), textOptions);
    addOrSet(
      'Codigo_Cedula',
      payload?.codigo || payload?.cedula || '',
      LTop(459, 135, 108, 10),
      textOptions
    );
    addOrSet(
      'Titulo_Practica',
      payload?.titulo_practica || payload?.titulo || '',
      LTop(221, 155, 183, 10),
      textOptions
    );
    addOrSet('Codigo_Grupo', payload?.codigo_grupo || '', LTop(465, 151, 102, 10), textOptions);
    addOrSet(
      'Hora_Solicitud',
      payload?.hora_solicitud || payload?.hora || '',
      LTop(323, 188, 80, 10),
      textOptions
    );
    addOrSet(
      'Dependencia',
      payload?.dependencia || payload?.lugar || '',
      LTop(405, 188, 85, 10),
      textOptions
    );
    addOrSet('Consecutivo', payload?.consecutivo || '', LTop(493, 188, 74, 10), textOptions);

    rows.forEach((rowTop, index) => {
      addOrSet(`Cant_${index + 1}`, cant[index] || '', LTop(220, rowTop, 27, 10), textOptions);
      addOrSet(`Desc_${index + 1}`, desc[index] || '', LTop(248, rowTop, 204, 10), textOptions);
      addOrSet(
        `Interno_${index + 1}`,
        interno[index] || '',
        LTop(453, rowTop, 38, 10),
        textOptions
      );
      addOrSet(
        `Entrega_${index + 1}`,
        entrega[index] || '',
        LTop(492, rowTop, 38, 10),
        textOptions
      );
      addOrSet(
        `Devol_${index + 1}`,
        devolucion[index] || '',
        LTop(531, rowTop, 37, 10),
        textOptions
      );
    });

    addOrSet('Observaciones', observaciones[0] || '', LTop(276, 481, 297, 9), textOptions);
    addOrSet('Obs_linea2', observaciones[1] || '', LTop(220, 492, 348, 9), textOptions);
    addOrSet('Obs_linea3', observaciones[2] || '', LTop(220, 506, 348, 9), textOptions);
    addOrSet('Usuario', payload?.usuario || '', LTop(430, 531, 137, 9), textOptions);
    addOrSet('Docente', payload?.docente || '', LTop(431, 555, 136, 9), textOptions);
  } else if (archivo === 'GL-PR-001-FR-004.pdf') {
    const textOptions = { wrap: false, baselineAdjust: -1, size: 9 };
    const desc = resolveArrayInput(payload?.desc, payload?.descripcion);
    const groups = Array.from({ length: 15 }, (_, index) =>
      Array.isArray(payload?.[`g${index + 1}`]) ? payload[`g${index + 1}`] : []
    );
    const colsX = [162, 188, 214, 240, 266, 292, 318, 344, 370, 396, 422, 448, 473, 499, 525];
    const rowsY = [
      249, 269, 289, 309, 329, 349, 369, 389, 409, 429, 449, 469, 489, 509, 529, 549, 570, 590, 610,
      630, 650,
    ];

    addOrSet(
      'Nombre_Practica',
      payload?.nombre_practica || payload?.nombre || '',
      RTop(152, 155, 402, 11),
      textOptions
    );
    addOrSet(
      'Nombre_Docente',
      payload?.nombre_docente || payload?.docente || '',
      RTop(162, 173, 180, 11),
      textOptions
    );
    addOrSet('Asignatura', payload?.asignatura || '', RTop(407, 172, 147, 11), textOptions);
    addOrSet(
      'Nombre_Monitor',
      payload?.nombre_monitor || payload?.monitor || '',
      RTop(162, 190, 180, 11),
      textOptions
    );
    addOrSet('Fecha', payload?.fecha || '', RTop(384, 190, 170, 11), textOptions);

    rowsY.forEach((rowTop, rowIndex) => {
      addOrSet(
        `Desc_${rowIndex + 1}`,
        desc[rowIndex] || '',
        RTop(48, rowTop, 113, 18),
        textOptions
      );
      colsX.forEach((colX, colIndex) => {
        addOrSet(
          `G${colIndex + 1}_${rowIndex + 1}`,
          groups[colIndex]?.[rowIndex] || '',
          RTop(colX, rowTop, colIndex === 14 ? 29 : 25, 18),
          textOptions
        );
      });
    });
  } else if (archivo === 'GL-PR-001-FR-006.pdf') {
    const textOptions = { wrap: false, baselineAdjust: -1, size: 9 };
    const motivo = String(payload?.motivo || payload?.motivo_solicitud || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const desc = Array.isArray(payload?.desc) ? payload.desc : [];
    const placa = Array.isArray(payload?.placa) ? payload.placa : [];
    const fSalida = resolveArrayInput(payload?.fSalida, payload?.fecha_salida);
    const fDevol = resolveArrayInput(payload?.fDevol, payload?.fecha_devol);
    const precio = Array.isArray(payload?.precio) ? payload.precio : [];
    const rows = [250, 263, 277, 291];
    const userRows = [528, 542, 556, 570, 584];
    const uNom = Array.isArray(payload?.uNom) ? payload.uNom : [];
    const uCod = Array.isArray(payload?.uCod) ? payload.uCod : [];
    const uCed = Array.isArray(payload?.uCed) ? payload.uCed : [];
    const uCel = Array.isArray(payload?.uCel) ? payload.uCel : [];

    addOrSet('Dependencia', payload?.dependencia || '', RTop(122, 148, 200, 11), textOptions);
    addOrSet(
      'Fecha_Solicitud',
      payload?.fecha_solicitud || payload?.fecha || '',
      RTop(363, 148, 77, 11),
      textOptions
    );
    addOrSet('Consecutivo', payload?.consecutivo || '', RTop(486, 148, 74, 11), textOptions);
    addOrSet(
      'Mot_PracticaAc',
      motivo === 'practica' || motivo === 'practicaacademica' ? 'X' : '',
      RTop(122, 167, 39, 19),
      { wrap: false, size: 10, baselineAdjust: -2 }
    );
    addOrSet('Mot_Mantenim', motivo === 'mantenimiento' ? 'X' : '', RTop(204, 167, 42, 19), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet('Mot_Investig', motivo === 'investigacion' ? 'X' : '', RTop(285, 167, 39, 19), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet('Mot_Prestamo', motivo === 'prestamo' ? 'X' : '', RTop(363, 167, 40, 19), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet('Mot_Garantia', motivo === 'garantia' ? 'X' : '', RTop(442, 167, 44, 19), {
      wrap: false,
      size: 10,
      baselineAdjust: -2,
    });
    addOrSet(
      'Mot_Otro',
      motivo === 'otro' || motivo === 'otros' ? 'X' : '',
      RTop(522, 167, 39, 19),
      { wrap: false, size: 10, baselineAdjust: -2 }
    );

    rows.forEach((rowTop, index) => {
      addOrSet(`Desc_${index + 1}`, desc[index] || '', RTop(49, rowTop, 196, 12), textOptions);
      addOrSet(`Placa_${index + 1}`, placa[index] || '', RTop(245, rowTop, 78, 12), textOptions);
      addOrSet(
        `FSalida_${index + 1}`,
        fSalida[index] || '',
        RTop(323, rowTop, 80, 12),
        textOptions
      );
      addOrSet(`FDevol_${index + 1}`, fDevol[index] || '', RTop(403, rowTop, 82, 12), textOptions);
      addOrSet(`Precio_${index + 1}`, precio[index] || '', RTop(485, rowTop, 76, 12), textOptions);
    });

    addOrSet(
      'Destino_Equipos',
      payload?.destino || payload?.destino_equipos || '',
      RTop(51, 358, 510, 10),
      textOptions
    );
    addOrSet(
      'Lugar_Reposa',
      payload?.lugar || payload?.lugar_resguardo || payload?.lugar_reposa || '',
      RTop(51, 385, 510, 10),
      textOptions
    );
    addOrSet(
      'Resp_Nombre',
      payload?.responsable_nombre || payload?.nombre_responsable || '',
      RTop(105, 419, 245, 10),
      textOptions
    );
    addOrSet(
      'Resp_Cedula',
      payload?.responsable_cedula || '',
      RTop(413, 419, 140, 10),
      textOptions
    );
    addOrSet(
      'Resp_Empresa',
      payload?.responsable_empresa || payload?.empresa || '',
      RTop(168, 432, 280, 10),
      textOptions
    );
    addOrSet(
      'Resp_Cargo',
      payload?.responsable_cargo || payload?.cargo || '',
      RTop(478, 432, 75, 10),
      textOptions
    );

    userRows.forEach((rowTop, index) => {
      addOrSet(`UNom_${index + 1}`, uNom[index] || '', RTop(50, rowTop, 194, 12), textOptions);
      addOrSet(`UCod_${index + 1}`, uCod[index] || '', RTop(246, rowTop, 76, 12), textOptions);
      addOrSet(`UCed_${index + 1}`, uCed[index] || '', RTop(324, rowTop, 78, 12), textOptions);
      addOrSet(`UCel_${index + 1}`, uCel[index] || '', RTop(403, rowTop, 81, 12), textOptions);
    });
  }

  form.updateFieldAppearances(helvetica);
  form.flatten();

  const pdfBytes = await pdfDoc.save({ useObjectStreams: false });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${responseFileName || archivo}"`);
  return res.send(Buffer.from(pdfBytes));
}

function hasManagementDocumentRole(req) {
  const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
  return roles.some((role) => ['admin', 'laboratorista', 'coordinador'].includes(role));
}

async function fetchLoanDocumentRecord(req, loanId) {
  const usuario = await fetchSessionUsuario(req).catch(() => null);

  if (usuario?.id) {
    const ownResult = await pool.query(
      `
        SELECT
          sp.id,
          sp.usuario_id,
          sp.fecha_inicio,
          sp.fecha_fin,
          sp.justificacion_academica,
          sp.ambito_prestamo,
          sp.categoria_practica,
          sp.estado,
          sp.formato_payload,
          BTRIM(COALESCE(sp.firma_digital, '')) <> '' AS reglamento_firmado,
          sp.fecha_firma,
          sp.fecha_creacion,
          e.codigo AS equipo_codigo,
          e.nombre AS equipo_nombre,
          COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
          COALESCE(e.facultad, f.nombre) AS facultad,
          u.nombre AS usuario_nombre,
          u.codigo AS usuario_codigo,
          u.documento AS usuario_documento,
          coord.nombre AS coordinador_nombre,
          coord.firma_digital AS firma_coordinador,
          ee.fecha_entrega,
          ee.fecha_devolucion_esperada,
          ee.fecha_devolucion_real,
          ee.condicion_entrega,
          ee.condicion_devolucion,
          ee.firma_digital AS entrega_firma_digital
        FROM solicitud_prestamo sp
        LEFT JOIN equipo_catalogo e
          ON e.id = sp.equipo_id
        JOIN usuario u
          ON u.id = sp.usuario_id
        LEFT JOIN entrega_equipo ee
          ON ee.solicitud_prestamo_id = sp.id
        LEFT JOIN ual ul
          ON ul.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
          OR UPPER(ul.nombre) = UPPER(e.laboratorio)
        LEFT JOIN dependencia_facultad f
          ON f.dependencia_facultad_id = ul.facultad_id
        LEFT JOIN LATERAL (
          SELECT c.nombre, c.firma_digital
          FROM coordinador_facultad_alcance cf
          JOIN coordinador c
            ON c.documento = cf.coordinador_documento_id
          WHERE cf.facultad_id = f.dependencia_facultad_id
            AND cf.activo = TRUE
            AND c.activo = TRUE
          ORDER BY (cf.facultad_asignada_id = cf.facultad_id) DESC,
            c.fecha_firma DESC NULLS LAST, c.fecha_modificacion DESC NULLS LAST, c.documento ASC
          LIMIT 1
        ) coord
          ON TRUE
        WHERE sp.id = $1
          AND sp.usuario_id = $2
        LIMIT 1
      `,
      [loanId, usuario.id]
    );

    if (ownResult.rows.length) {
      return normalizeLoanRecordForDisplay(ownResult.rows[0]);
    }
  }

  if (!hasManagementDocumentRole(req)) {
    return null;
  }

  const scope = await resolveLoanManagementScope(req);
  if (!scope.unrestricted && !scope.facultyIds.length) {
    return null;
  }

  const params = [loanId];
  const scopeClause = buildFacultyIdScopeClause('f.dependencia_facultad_id', scope, params);
  const laboratoryClause = buildLaboratoryNameScopeClause(
    "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
    scope,
    params
  );
  const result = await pool.query(
    `
      SELECT
        sp.id,
        sp.usuario_id,
        sp.fecha_inicio,
        sp.fecha_fin,
        sp.justificacion_academica,
        sp.ambito_prestamo,
        sp.categoria_practica,
        sp.estado,
        sp.formato_payload,
        sp.firma_digital,
        sp.fecha_firma,
        sp.firma_digital,
        sp.fecha_firma,
        sp.fecha_creacion,
        e.codigo AS equipo_codigo,
        e.nombre AS equipo_nombre,
        COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
        COALESCE(e.facultad, f.nombre) AS facultad,
        u.nombre AS usuario_nombre,
        u.codigo AS usuario_codigo,
        u.documento AS usuario_documento,
        coord.nombre AS coordinador_nombre,
        coord.firma_digital AS firma_coordinador,
        ee.fecha_entrega,
        ee.fecha_devolucion_esperada,
        ee.fecha_devolucion_real,
        ee.condicion_entrega,
        ee.condicion_devolucion,
        ee.firma_digital AS entrega_firma_digital
      FROM solicitud_prestamo sp
      LEFT JOIN equipo_catalogo e
        ON e.id = sp.equipo_id
      JOIN usuario u
        ON u.id = sp.usuario_id
      LEFT JOIN entrega_equipo ee
        ON ee.solicitud_prestamo_id = sp.id
      LEFT JOIN ual ul
        ON ul.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
        OR UPPER(ul.nombre) = UPPER(e.laboratorio)
      LEFT JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = ul.facultad_id
      LEFT JOIN LATERAL (
        SELECT c.nombre, c.firma_digital
        FROM coordinador_facultad_alcance cf
        JOIN coordinador c
          ON c.documento = cf.coordinador_documento_id
        WHERE cf.facultad_id = f.dependencia_facultad_id
          AND cf.activo = TRUE
          AND c.activo = TRUE
        ORDER BY (cf.facultad_asignada_id = cf.facultad_id) DESC,
          c.fecha_firma DESC NULLS LAST, c.fecha_modificacion DESC NULLS LAST, c.documento ASC
        LIMIT 1
      ) coord
        ON TRUE
      WHERE sp.id = $1
      ${scopeClause}
      ${laboratoryClause}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] ? normalizeLoanRecordForDisplay(result.rows[0]) : null;
}

async function fetchPracticeDocumentRecord(req, reservationId) {
  const usuario = await fetchSessionUsuario(req).catch(() => null);

  if (usuario?.id) {
    const ownResult = await pool.query(
      `
        SELECT
          rp.id,
          rp.usuario_id,
          rp.fecha_inicio,
          rp.fecha_fin,
          rp.facultad,
          rp.laboratorio,
          rp.tipo_practica,
          rp.categoria_practica,
          rp.modalidad_libre,
          rp.estado,
          rp.justificacion,
          rp.practica_id,
          rp.asignatura_codigo,
          rp.asignatura_nombre,
          rp.detalle_practica_json,
          rp.formato_archivo,
          rp.formato_payload,
          rp.firma_digital,
          rp.fecha_firma,
          rp.fecha_creacion,
          s.nombre AS sala_nombre,
          CASE
            WHEN rp.tipo_practica = 'docente' THEN COALESCE(s.formato_practica_docente, 'DOC_PRACTICA_DOCENTE_SOLICITUD')
            ELSE COALESCE(s.formato_practica_libre, 'PL_REGLAMENTO_GENERAL')
          END AS formato_aplicado,
          u.nombre AS usuario_nombre,
          u.codigo AS usuario_codigo,
          u.documento AS usuario_documento,
          coord.nombre AS coordinador_nombre,
          coord.firma_digital AS firma_coordinador
        FROM reserva_practica rp
        JOIN usuario u
          ON u.id = rp.usuario_id
        LEFT JOIN sala s
          ON s.id = rp.sala_id
        LEFT JOIN dependencia_facultad f
          ON UPPER(f.nombre) = UPPER(rp.facultad)
        LEFT JOIN LATERAL (
          SELECT c.nombre, c.firma_digital
          FROM coordinador_facultad_alcance cf
          JOIN coordinador c
            ON c.documento = cf.coordinador_documento_id
          WHERE cf.facultad_id = f.dependencia_facultad_id
            AND cf.activo = TRUE
            AND c.activo = TRUE
          ORDER BY (cf.facultad_asignada_id = cf.facultad_id) DESC,
            c.fecha_firma DESC NULLS LAST, c.fecha_modificacion DESC NULLS LAST, c.documento ASC
          LIMIT 1
        ) coord
          ON TRUE
        WHERE rp.id = $1
          AND rp.usuario_id = $2
        LIMIT 1
      `,
      [reservationId, usuario.id]
    );

    if (ownResult.rows.length) {
      return ownResult.rows[0];
    }
  }

  if (!hasManagementDocumentRole(req)) {
    return null;
  }

  const scope = await resolveLoanManagementScope(req);
  if (!scope.unrestricted && !scope.facultyIds.length) {
    return null;
  }

  const params = [reservationId];
  const scopeClause = buildFacultyNameScopeClause('rp.facultad', scope, params);
  const laboratoryClause = buildLaboratoryNameScopeClause('rp.laboratorio', scope, params);
  const result = await pool.query(
    `
      SELECT
        rp.id,
        rp.usuario_id,
        rp.fecha_inicio,
        rp.fecha_fin,
        rp.facultad,
        rp.laboratorio,
        rp.tipo_practica,
        rp.categoria_practica,
        rp.modalidad_libre,
        rp.estado,
        rp.justificacion,
        rp.practica_id,
        rp.asignatura_codigo,
        rp.asignatura_nombre,
        rp.detalle_practica_json,
        rp.formato_archivo,
        rp.formato_payload,
        rp.firma_digital,
        rp.fecha_firma,
        rp.fecha_creacion,
        s.nombre AS sala_nombre,
        CASE
          WHEN rp.tipo_practica = 'docente' THEN COALESCE(s.formato_practica_docente, 'DOC_PRACTICA_DOCENTE_SOLICITUD')
          ELSE COALESCE(s.formato_practica_libre, 'PL_REGLAMENTO_GENERAL')
        END AS formato_aplicado,
        u.nombre AS usuario_nombre,
        u.codigo AS usuario_codigo,
        u.documento AS usuario_documento,
        coord.nombre AS coordinador_nombre,
        coord.firma_digital AS firma_coordinador
      FROM reserva_practica rp
      JOIN usuario u
        ON u.id = rp.usuario_id
      LEFT JOIN sala s
        ON s.id = rp.sala_id
      LEFT JOIN dependencia_facultad f
        ON UPPER(f.nombre) = UPPER(rp.facultad)
      LEFT JOIN LATERAL (
        SELECT c.nombre, c.firma_digital
        FROM coordinador_facultad_alcance cf
        JOIN coordinador c
          ON c.documento = cf.coordinador_documento_id
        WHERE cf.facultad_id = f.dependencia_facultad_id
          AND cf.activo = TRUE
          AND c.activo = TRUE
        ORDER BY (cf.facultad_asignada_id = cf.facultad_id) DESC,
          c.fecha_firma DESC NULLS LAST, c.fecha_modificacion DESC NULLS LAST, c.documento ASC
        LIMIT 1
      ) coord
        ON TRUE
      WHERE rp.id = $1
      ${scopeClause}
        ${laboratoryClause}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

function sendLoanComprobantePdf(res, loan) {
  const solicitudGrupo = loan.solicitud_grupo || null;
  const isPendingDeferredSchedule =
    ['interno', 'externo'].includes(solicitudGrupo?.tipo) &&
    solicitudGrupo.horario?.pendienteAsignacion;
  const modeData = parseLoanModeAndJustification(loan.justificacion_academica);
  const modeLabel =
    solicitudGrupo?.tipo === 'interno' || solicitudGrupo?.tipo === 'externo'
      ? `Prestamo de equipos ${solicitudGrupo.tipo}`
      : loan.tipo_prestamo_label ||
        resolveLoanModeLabel(loan.tipo_prestamo || modeData.tipo_prestamo);
  const doc = new PDFDocument({ margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${solicitudGrupo ? 'Formato_Solicitud' : 'Comprobante'}_Prestamo_${loan.id}.pdf"`
  );
  doc.pipe(res);

  drawLegacyTemplateHeader(
    doc,
    solicitudGrupo?.tipo === 'externo'
      ? 'FORMATO DE SOLICITUD DE PRESTAMO EXTERNO DE EQUIPOS'
      : solicitudGrupo
        ? 'FORMATO DE SOLICITUD DE PRESTAMO DE EQUIPOS'
        : 'COMPROBANTE DE PRESTAMO DE EQUIPO'
  );

  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }

  try {
    doc.font(PDF_FONT_BOLD);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc.fontSize(12).text('Informacion del Solicitante:');
  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc.text(`Nombre: ${loan.usuario_nombre || '-'}`);
  doc.text(`Codigo: ${loan.usuario_codigo || '-'}`);
  doc.text(`Documento: ${loan.usuario_documento || '-'}`);
  if (solicitudGrupo?.tipo === 'externo') {
    const contacto = solicitudGrupo.contactoExterno || {};
    doc.text(`Correo personal: ${contacto.correoPersonal || '-'}`);
    doc.text(`Direccion: ${contacto.direccion || '-'}`);
    doc.text(`Barrio: ${contacto.barrio || '-'}`);
    doc.text(`Celular: ${contacto.celular || '-'}`);
  }
  if (solicitudGrupo?.codigo) {
    doc.text(`Codigo de reserva: ${solicitudGrupo.codigo}`);
  }
  doc.moveDown();

  try {
    doc.font(PDF_FONT_BOLD);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc.text(solicitudGrupo ? 'Equipos solicitados:' : 'Informacion del Equipo:');
  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  if (solicitudGrupo) {
    (solicitudGrupo.equipos || []).forEach((equipo) => {
      doc.text(`- ${equipo.nombre || 'Equipo'}${equipo.codigo ? ` (${equipo.codigo})` : ''}`);
    });
    if (solicitudGrupo.complementarios?.length) {
      doc.moveDown(0.5);
      doc.text('Inventario complementario solicitado (una unidad por elemento):');
      solicitudGrupo.complementarios.forEach((elemento) => {
        doc.text(
          `- ${elemento.nombre || 'Elemento'}${elemento.codigo ? ` (${elemento.codigo})` : ''}`
        );
      });
    }
    doc.moveDown(0.5);
    if (['interno', 'externo'].includes(solicitudGrupo.tipo)) {
      if (isPendingDeferredSchedule) {
        doc.text('Horario: pendiente de asignación por el laboratorista');
      } else {
        doc.text(`Fecha de uso: ${solicitudGrupo.horario?.fecha || '-'}`);
        doc.text(
          `Horario: ${solicitudGrupo.horario?.horaInicio || '-'} - ${solicitudGrupo.horario?.horaFin || '-'}`
        );
      }
      if (solicitudGrupo.tipo === 'externo') {
        doc.text('Lugar de uso: Fuera de la Universidad Distrital');
      }
    } else {
      doc.text(`Asignatura: ${solicitudGrupo.clase?.asignatura || 'Clase programada'}`);
      doc.text(`Docente: ${solicitudGrupo.clase?.docente || '-'}`);
      doc.text(`Sala: ${solicitudGrupo.clase?.sala || '-'}`);
    }
  } else {
    doc.text(`Equipo: ${loan.equipo_nombre || '-'}`);
    doc.text(`Codigo Inventario: ${loan.equipo_codigo || '-'}`);
  }
  doc.moveDown();

  try {
    doc.font(PDF_FONT_BOLD);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc.text('Detalles del Prestamo:');
  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc.text(
    `Fecha Inicio: ${isPendingDeferredSchedule ? 'Pendiente de asignacion' : formatPdfDateTime(loan.fecha_inicio)}`
  );
  doc.text(
    `Fecha Fin (Devolucion): ${isPendingDeferredSchedule ? 'Pendiente de asignacion' : formatPdfDateTime(loan.fecha_fin)}`
  );
  doc.text(`Modalidad: ${modeLabel}`);
  doc.text(`Estado: ${loan.estado || '-'}`);
  if (solicitudGrupo) {
    doc.text(`Reglamento aceptado: ${solicitudGrupo.reglamentoAceptado ? 'Si' : 'No'}`);
  }
  doc.text(`Justificacion: ${loan.justificacion_academica || '-'}`);
  doc.moveDown(2);

  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc
    .fontSize(10)
    .text(
      solicitudGrupo?.tipo === 'externo' && ['pendiente', 'en_cola'].includes(loan.estado)
        ? 'Declaro que los equipos relacionados serán retirados temporalmente de la Universidad Distrital para el uso autorizado indicado en la solicitud. Me comprometo a custodiar los elementos y devolverlos en el horario aprobado, junto con los documentos de autorización externa exigidos por la Universidad.'
        : solicitudGrupo && ['pendiente', 'en_cola'].includes(loan.estado)
          ? 'Declaro que la informacion y los elementos solicitados son correctos. Acepto el reglamento de prestamos de laboratorio; la entrega de los equipos queda sujeta a la aprobacion del laboratorista.'
          : 'Declaro que recibo el equipo descrito en perfectas condiciones de funcionamiento y me hago responsable por su cuidado y devolucion en la fecha establecida. Acepto el reglamento de prestamos de laboratorio.',
      { align: 'justify' }
    );
  doc.moveDown(2);

  const studentSignature = loan.firma_digital || loan.entrega_firma_digital || null;
  const coordinatorLabel = loan.facultad
    ? `Firma del Coordinador de Laboratorio - ${loan.facultad}`
    : 'Firma del Coordinador de Laboratorio';

  drawPdfSignatureBlock(
    doc,
    'Firma del Estudiante/Solicitante',
    studentSignature,
    coordinatorLabel,
    loan.firma_coordinador,
    {
      leftFooter: loan.fecha_firma ? `Firmado el: ${formatPdfDateTime(loan.fecha_firma)}` : '',
    }
  );

  doc.end();
}

function sendLoanReglamentoPdf(res, loan) {
  const doc = new PDFDocument({ margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="Reglamento_Prestamo_${loan.id}.pdf"`);
  doc.pipe(res);

  drawLegacyTemplateHeader(doc, 'FORMATO DE ACEPTACION DEL REGLAMENTO DE LABORATORIOS');

  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc
    .fontSize(10)
    .fill('#5f6368')
    .text(`Solicitud #${loan.id} - Creada ${formatPdfDateTime(loan.fecha_creacion)}`, {
      align: 'center',
    });
  doc.moveDown(1);

  drawPdfBulletList(doc, [
    '1. El usuario es responsable del equipo desde el momento en que lo recibe hasta que lo entrega.',
    '2. El equipo debe ser devuelto en las mismas condiciones en que fue entregado.',
    '3. Cualquier dano o perdida sera responsabilidad del usuario.',
    '4. El prestamo es personal e intransferible.',
    '5. El incumplimiento en la fecha de entrega puede generar sanciones.',
    '6. El equipo debe utilizarse exclusivamente para fines academicos.',
  ]);

  drawPdfSection(doc, 'Informacion del Solicitante', [
    `Nombre: ${loan.usuario_nombre || '-'}`,
    `Codigo: ${loan.usuario_codigo || '-'}`,
    `Documento: ${loan.usuario_documento || '-'}`,
    `Equipo solicitado: ${loan.equipo_nombre || '-'} (${loan.equipo_codigo || '-'})`,
  ]);

  drawPdfParagraph(
    doc,
    'He leido, comprendido y aceptado los terminos del presente reglamento para el uso de equipos y recursos del laboratorio.'
  );

  drawPdfSignatureBlock(
    doc,
    'Firma digital del solicitante',
    loan.firma_digital,
    'Firma del coordinador',
    loan.firma_coordinador
  );

  doc.end();
}

function sendLoanGeneralReglamentoPdf(res) {
  const doc = new PDFDocument({ margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="Formato_Aceptacion_Reglamento.pdf"');
  doc.pipe(res);

  drawLegacyTemplateHeader(doc, 'Formato de Aceptacion del Reglamento de Laboratorios');

  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }

  doc.fontSize(12);
  doc.text(
    '1. El usuario es responsable del equipo desde el momento en que lo recibe hasta que lo entrega.'
  );
  doc.moveDown();
  doc.text('2. El equipo debe ser devuelto en las mismas condiciones en que fue entregado.');
  doc.moveDown();
  doc.text(
    '3. Cualquier dano o perdida sera responsabilidad del usuario, quien debera reponer el equipo o pagar su valor.'
  );
  doc.moveDown();
  doc.text('4. El prestamo es personal e intransferible.');
  doc.moveDown();
  doc.text(
    '5. El incumplimiento en la fecha de entrega generara una sancion y bloqueo en el sistema.'
  );
  doc.moveDown();
  doc.text('6. El equipo debe ser utilizado exclusivamente para fines academicos.');
  doc.moveDown();
  doc.moveDown(2);
  doc.fontSize(10).text('Este documento es una copia informativa del reglamento vigente.', {
    align: 'center',
  });
  doc.end();
}

function sendPracticeComprobantePdf(res, reservation) {
  const solicitudLibre = reservation.detalle_practica_json?.solicitud_libre;
  const gestionPractica = reservation.detalle_practica_json?.gestion_practica;
  const modalidadLibre = solicitudLibre?.modalidad || reservation.modalidad_libre || 'No aplica';
  const bancoAsignado = gestionPractica?.banco || solicitudLibre?.banco;
  const equiposEntregados = gestionPractica?.asistencia?.equipos_entregados || [];
  const formato = getPracticePdfFormat(reservation.formato_aplicado);
  const doc = new PDFDocument({ margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="Comprobante_Practica_${reservation.id}.pdf"`
  );
  doc.pipe(res);

  drawPdfHeader(
    doc,
    formato.tituloComprobante || 'COMPROBANTE DE RESERVA DE PRACTICA',
    `Reserva #${reservation.id} - Generado ${formatPdfDateTime(new Date())}`
  );

  drawPdfSection(doc, 'Informacion del Solicitante', [
    `Nombre: ${reservation.usuario_nombre || '-'}`,
    `Codigo: ${reservation.usuario_codigo || '-'}`,
    `Documento: ${reservation.usuario_documento || '-'}`,
  ]);

  drawPdfSection(doc, 'Detalles de la Reserva', [
    `Estado: ${reservation.estado || '-'}`,
    `Tipo de practica: ${reservation.tipo_practica || '-'}`,
    `Categoria: ${reservation.categoria_practica || '-'}`,
    `Modalidad libre: ${modalidadLibre}`,
    `Estudiantes participantes: ${
      (solicitudLibre?.estudiantes || [])
        .map((student) => student.nombre + (student.codigo ? ` (${student.codigo})` : ''))
        .join(', ') || 'No aplica'
    }`,
    `Equipos solicitados: ${
      (solicitudLibre?.equipos || []).map((equipment) => equipment.nombre).join(', ') || 'No aplica'
    }`,
    `Banco asignado: ${bancoAsignado?.numero ? `Banco ${bancoAsignado.numero}` : 'No aplica'}`,
    `Equipos entregados: ${equiposEntregados.map((equipment) => equipment.nombre).join(', ') || 'No registrado'}`,
    `Facultad: ${reservation.facultad || '-'}`,
    `Laboratorio: ${reservation.laboratorio || '-'}`,
    `Sala: ${reservation.sala_nombre || 'Sin sala asignada'}`,
    `Fecha inicio: ${formatPdfDateTime(reservation.fecha_inicio)}`,
    `Fecha fin: ${formatPdfDateTime(reservation.fecha_fin)}`,
    `Formato aplicado: ${reservation.formato_aplicado || '-'}`,
  ]);

  drawPdfSection(doc, 'Justificacion', [reservation.justificacion || '-']);
  drawPdfParagraph(doc, formato.declaracionComprobante);
  drawPdfSignatureBlock(
    doc,
    'Firma digital del solicitante',
    reservation.firma_digital,
    'Firma del coordinador',
    reservation.firma_coordinador
  );

  doc.end();
}

async function sendPracticeInstitutionalReglamentoPdf(res, reservation) {
  const payload = buildPracticeInstitutionalFormatPayload(reservation);
  return renderInstitutionalFormatPdf(
    res,
    reservation.formato_archivo,
    payload,
    `Reglamento_Practica_${reservation.id}.pdf`
  );
}

function sendPracticeReglamentoPdf(res, reservation) {
  const formato = getPracticePdfFormat(reservation.formato_aplicado);
  const doc = new PDFDocument({ margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="Reglamento_Practica_${reservation.id}.pdf"`
  );
  doc.pipe(res);

  drawLegacyTemplateHeader(
    doc,
    formato.tituloReglamento || 'FORMATO DE ACEPTACION DEL REGLAMENTO DE LABORATORIOS'
  );

  try {
    doc.font(PDF_FONT_REGULAR);
  } catch {
    // Keep PDF generation working even if the custom font is unavailable.
  }
  doc
    .fontSize(10)
    .fill('#5f6368')
    .text(`Reserva #${reservation.id} - Creada ${formatPdfDateTime(reservation.fecha_creacion)}`, {
      align: 'center',
    });
  doc.moveDown(1);

  drawPdfBulletList(doc, formato.reglamentoItems || []);

  drawPdfSection(doc, 'Informacion del Solicitante', [
    `Nombre: ${reservation.usuario_nombre || '-'}`,
    `Codigo: ${reservation.usuario_codigo || '-'}`,
    `Documento: ${reservation.usuario_documento || '-'}`,
    `Laboratorio: ${reservation.laboratorio || '-'}`,
    `Sala: ${reservation.sala_nombre || 'Sin sala asignada'}`,
    `Horario: ${formatPdfDateTime(reservation.fecha_inicio)} a ${formatPdfDateTime(reservation.fecha_fin)}`,
  ]);

  drawPdfParagraph(
    doc,
    formato.textoAceptacion ||
      'He leido, comprendido y aceptado los terminos del presente reglamento.'
  );

  drawPdfSignatureBlock(
    doc,
    'Firma digital del solicitante',
    reservation.firma_digital,
    'Firma del coordinador',
    reservation.firma_coordinador
  );

  doc.end();
}

async function fetchLoanReportsViewData(scope, range) {
  const fechaInicio = range.fechaInicio;
  const fechaFin = range.fechaFin;

  const equipmentParams = [];
  const equipmentScopeClause = buildFacultyNameScopeClause('e.facultad', scope, equipmentParams);
  const equipmentLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    equipmentParams
  );
  const [equiposResult] = await Promise.all([
    pool.query(
      `
        SELECT COUNT(*)::int AS total
        FROM equipo_catalogo e
        WHERE 1 = 1
        ${equipmentScopeClause}
        ${equipmentLaboratoryClause}
      `,
      equipmentParams
    ),
  ]);

  const solicitudActivasParams = [];
  const solicitudActivasScopeClause = buildFacultyNameScopeClause(
    'e.facultad',
    scope,
    solicitudActivasParams
  );
  const solicitudActivasLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    solicitudActivasParams
  );
  const solicitudesActivasPromise = pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM solicitud_prestamo sp
      JOIN equipo_catalogo e ON e.id = sp.equipo_id
      WHERE sp.estado = 'activo'
      ${solicitudActivasScopeClause}
      ${solicitudActivasLaboratoryClause}
    `,
    solicitudActivasParams
  );

  const solicitudPendientesParams = [];
  const solicitudPendientesScopeClause = buildFacultyNameScopeClause(
    'e.facultad',
    scope,
    solicitudPendientesParams
  );
  const solicitudPendientesLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    solicitudPendientesParams
  );
  const solicitudesPendientesPromise = pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM solicitud_prestamo sp
      JOIN equipo_catalogo e ON e.id = sp.equipo_id
      WHERE sp.estado IN ('pendiente', 'en_cola', 'aprobado')
      ${solicitudPendientesScopeClause}
      ${solicitudPendientesLaboratoryClause}
    `,
    solicitudPendientesParams
  );

  const practicasActivasParams = [];
  const practicasActivasScopeClause = buildFacultyNameScopeClause(
    'rp.facultad',
    scope,
    practicasActivasParams
  );
  const practicasActivasLaboratoryClause = buildLaboratoryNameScopeClause(
    'rp.laboratorio',
    scope,
    practicasActivasParams
  );
  const practicasActivasPromise = pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM reserva_practica rp
      WHERE rp.estado IN ('aprobada', 'activa', 'iniciada')
      ${practicasActivasScopeClause}
      ${practicasActivasLaboratoryClause}
    `,
    practicasActivasParams
  );

  const incidenciasAbiertasParams = [];
  const incidenciasAbiertasScopeClause = buildFacultyNameScopeClause(
    'e.facultad',
    scope,
    incidenciasAbiertasParams
  );
  const incidenciasAbiertasLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    incidenciasAbiertasParams
  );
  const incidenciasAbiertasPromise = pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM incidencia i
      JOIN equipo_catalogo e ON e.id = i.equipo_id
      WHERE i.estado <> 'cerrada'
      ${incidenciasAbiertasScopeClause}
      ${incidenciasAbiertasLaboratoryClause}
    `,
    incidenciasAbiertasParams
  );

  const salasActivasParams = [];
  const salasActivasScopeClause = buildFacultyIdScopeClause(
    'u.facultad_id',
    scope,
    salasActivasParams
  );
  const salasActivasLaboratoryClause = buildLaboratoryNameScopeClause(
    'u.nombre',
    scope,
    salasActivasParams
  );
  const salasActivasPromise = pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM sala s
      JOIN ual u ON u.ual_id = s.ual_id
      WHERE s.activo = TRUE
      ${salasActivasScopeClause}
      ${salasActivasLaboratoryClause}
    `,
    salasActivasParams
  );

  const solicitudesEstadoParams = [fechaInicio, fechaFin];
  const solicitudesEstadoScopeClause = buildFacultyNameScopeClause(
    'e.facultad',
    scope,
    solicitudesEstadoParams
  );
  const solicitudesEstadoLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    solicitudesEstadoParams
  );
  const solicitudesPorEstadoPromise = pool.query(
    `
      SELECT sp.estado, COUNT(*)::int AS cantidad
      FROM solicitud_prestamo sp
      JOIN equipo_catalogo e ON e.id = sp.equipo_id
      WHERE sp.fecha_inicio >= $1::date
        AND sp.fecha_inicio < ($2::date + INTERVAL '1 day')
        ${solicitudesEstadoScopeClause}
        ${solicitudesEstadoLaboratoryClause}
      GROUP BY sp.estado
      ORDER BY cantidad DESC, sp.estado ASC
    `,
    solicitudesEstadoParams
  );

  const practicasEstadoParams = [fechaInicio, fechaFin];
  const practicasEstadoScopeClause = buildFacultyNameScopeClause(
    'rp.facultad',
    scope,
    practicasEstadoParams
  );
  const practicasEstadoLaboratoryClause = buildLaboratoryNameScopeClause(
    'rp.laboratorio',
    scope,
    practicasEstadoParams
  );
  const practicasPorEstadoPromise = pool.query(
    `
      SELECT rp.estado, COUNT(*)::int AS cantidad
      FROM reserva_practica rp
      WHERE rp.fecha_inicio >= $1::date
        AND rp.fecha_inicio < ($2::date + INTERVAL '1 day')
        ${practicasEstadoScopeClause}
        ${practicasEstadoLaboratoryClause}
      GROUP BY rp.estado
      ORDER BY cantidad DESC, rp.estado ASC
    `,
    practicasEstadoParams
  );

  const incidenciasEstadoParams = [fechaInicio, fechaFin];
  const incidenciasEstadoScopeClause = buildFacultyNameScopeClause(
    'e.facultad',
    scope,
    incidenciasEstadoParams
  );
  const incidenciasEstadoLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    incidenciasEstadoParams
  );
  const incidenciasPorEstadoPromise = pool.query(
    `
      SELECT i.estado, COUNT(*)::int AS cantidad
      FROM incidencia i
      JOIN equipo_catalogo e ON e.id = i.equipo_id
      WHERE i.fecha_creacion >= $1::date
        AND i.fecha_creacion < ($2::date + INTERVAL '1 day')
        ${incidenciasEstadoScopeClause}
        ${incidenciasEstadoLaboratoryClause}
      GROUP BY i.estado
      ORDER BY cantidad DESC, i.estado ASC
    `,
    incidenciasEstadoParams
  );

  const solicitudesMesParams = [fechaInicio, fechaFin];
  const solicitudesMesScopeClause = buildFacultyNameScopeClause(
    'e.facultad',
    scope,
    solicitudesMesParams
  );
  const solicitudesMesLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    solicitudesMesParams
  );
  const solicitudesPorMesPromise = pool.query(
    `
      SELECT
        TO_CHAR(DATE_TRUNC('month', sp.fecha_inicio), 'YYYY-MM') AS periodo,
        COUNT(*)::int AS cantidad
      FROM solicitud_prestamo sp
      JOIN equipo_catalogo e ON e.id = sp.equipo_id
      WHERE sp.fecha_inicio >= $1::date
        AND sp.fecha_inicio < ($2::date + INTERVAL '1 day')
        ${solicitudesMesScopeClause}
        ${solicitudesMesLaboratoryClause}
      GROUP BY DATE_TRUNC('month', sp.fecha_inicio)
      ORDER BY DATE_TRUNC('month', sp.fecha_inicio) ASC
    `,
    solicitudesMesParams
  );

  const practicasMesParams = [fechaInicio, fechaFin];
  const practicasMesScopeClause = buildFacultyNameScopeClause(
    'rp.facultad',
    scope,
    practicasMesParams
  );
  const practicasMesLaboratoryClause = buildLaboratoryNameScopeClause(
    'rp.laboratorio',
    scope,
    practicasMesParams
  );
  const practicasPorMesPromise = pool.query(
    `
      SELECT
        TO_CHAR(DATE_TRUNC('month', rp.fecha_inicio), 'YYYY-MM') AS periodo,
        COUNT(*)::int AS cantidad
      FROM reserva_practica rp
      WHERE rp.fecha_inicio >= $1::date
        AND rp.fecha_inicio < ($2::date + INTERVAL '1 day')
        ${practicasMesScopeClause}
        ${practicasMesLaboratoryClause}
      GROUP BY DATE_TRUNC('month', rp.fecha_inicio)
      ORDER BY DATE_TRUNC('month', rp.fecha_inicio) ASC
    `,
    practicasMesParams
  );

  const equiposTopParams = [fechaInicio, fechaFin];
  const equiposTopScopeClause = buildFacultyNameScopeClause('e.facultad', scope, equiposTopParams);
  const equiposTopLaboratoryClause = buildLaboratoryNameScopeClause(
    'e.laboratorio',
    scope,
    equiposTopParams
  );
  const equiposTopPromise = pool.query(
    `
      SELECT
        e.nombre,
        e.codigo,
        COUNT(*)::int AS cantidad
      FROM solicitud_prestamo sp
      JOIN equipo_catalogo e ON e.id = sp.equipo_id
      WHERE sp.fecha_inicio >= $1::date
        AND sp.fecha_inicio < ($2::date + INTERVAL '1 day')
        ${equiposTopScopeClause}
        ${equiposTopLaboratoryClause}
      GROUP BY e.id, e.nombre, e.codigo
      ORDER BY cantidad DESC, e.nombre ASC
      LIMIT 5
    `,
    equiposTopParams
  );

  const salasTopParams = [fechaInicio, fechaFin];
  const salasTopScopeClause = buildFacultyIdScopeClause('u.facultad_id', scope, salasTopParams);
  const salasTopLaboratoryClause = buildLaboratoryNameScopeClause(
    'u.nombre',
    scope,
    salasTopParams
  );
  const salasTopPromise = pool.query(
    `
      SELECT
        s.nombre,
        COUNT(*)::int AS cantidad
      FROM reserva_practica rp
      JOIN sala s ON s.id = rp.sala_id
      JOIN ual u ON u.ual_id = s.ual_id
      WHERE rp.fecha_inicio >= $1::date
        AND rp.fecha_inicio < ($2::date + INTERVAL '1 day')
        ${salasTopScopeClause}
        ${salasTopLaboratoryClause}
      GROUP BY s.id, s.nombre
      ORDER BY cantidad DESC, s.nombre ASC
      LIMIT 5
    `,
    salasTopParams
  );

  const [
    solicitudesActivasResult,
    solicitudesPendientesResult,
    practicasActivasResult,
    incidenciasAbiertasResult,
    salasActivasResult,
    solicitudesPorEstadoResult,
    practicasPorEstadoResult,
    incidenciasPorEstadoResult,
    solicitudesPorMesResult,
    practicasPorMesResult,
    equiposTopResult,
    salasTopResult,
  ] = await Promise.all([
    solicitudesActivasPromise,
    solicitudesPendientesPromise,
    practicasActivasPromise,
    incidenciasAbiertasPromise,
    salasActivasPromise,
    solicitudesPorEstadoPromise,
    practicasPorEstadoPromise,
    incidenciasPorEstadoPromise,
    solicitudesPorMesPromise,
    practicasPorMesPromise,
    equiposTopPromise,
    salasTopPromise,
  ]);

  return {
    filters: {
      fecha_inicio: fechaInicio,
      fecha_fin: fechaFin,
    },
    stats: {
      equipos: Number(equiposResult.rows[0]?.total || 0),
      solicitudes_activas: Number(solicitudesActivasResult.rows[0]?.total || 0),
      solicitudes_pendientes: Number(solicitudesPendientesResult.rows[0]?.total || 0),
      practicas_activas: Number(practicasActivasResult.rows[0]?.total || 0),
      incidencias_abiertas: Number(incidenciasAbiertasResult.rows[0]?.total || 0),
      salas_activas: Number(salasActivasResult.rows[0]?.total || 0),
    },
    solicitudesPorEstado: solicitudesPorEstadoResult.rows || [],
    practicasPorEstado: practicasPorEstadoResult.rows || [],
    incidenciasPorEstado: incidenciasPorEstadoResult.rows || [],
    solicitudesPorMes: solicitudesPorMesResult.rows || [],
    practicasPorMes: practicasPorMesResult.rows || [],
    equiposTop: equiposTopResult.rows || [],
    salasTop: salasTopResult.rows || [],
  };
}

async function fetchManagedLoanRequest(id, scope, executor = pool) {
  if (!scope?.unrestricted && (!scope?.facultyIds || !scope.facultyIds.length)) {
    return null;
  }

  const params = [id];
  const facultyCondition = scope?.unrestricted
    ? ''
    : 'AND f.dependencia_facultad_id = ANY($2::int[])';

  if (!scope?.unrestricted) {
    params.push(scope.facultyIds);
  }

  const laboratoryCondition = buildLaboratoryNameScopeClause(
    "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
    scope,
    params
  );

  const result = await executor.query(
    `
      SELECT
        sp.id,
        sp.usuario_id,
        sp.equipo_id,
        sp.formato_payload,
        sp.fecha_inicio,
        sp.fecha_fin,
        sp.justificacion_academica,
        sp.categoria_practica,
        sp.firma_digital,
        sp.estado,
        sp.tipo_aprobacion,
        sp.motivo_rechazo,
        sp.formato_payload,
        e.codigo AS equipo_codigo,
        e.nombre AS equipo_nombre,
        COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
        COALESCE(u.ual_id, NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int) AS laboratorio_ual_id,
        COALESCE(e.facultad, f.nombre) AS facultad,
        f.dependencia_facultad_id AS facultad_id
      FROM solicitud_prestamo sp
      LEFT JOIN equipo_catalogo e
        ON e.id = sp.equipo_id
      LEFT JOIN ual u
        ON u.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
        OR UPPER(u.nombre) = UPPER(e.laboratorio)
      LEFT JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      WHERE sp.id = $1
        ${facultyCondition}
        ${laboratoryCondition}
      LIMIT 1
    `,
    params
  );

  const record = result.rows[0] || null;
  if (!record) return null;
  const formatPayload = sanitizeJsonObject(record.formato_payload) || {};
  return {
    ...record,
    solicitud_grupo:
      formatPayload.solicitudGrupo && typeof formatPayload.solicitudGrupo === 'object'
        ? formatPayload.solicitudGrupo
        : null,
  };
}

async function fetchManagedGroupedLoanRequests(group, request, scope, executor) {
  const params = [group.id, request.usuario_id];
  const facultyCondition = scope?.unrestricted
    ? ''
    : buildFacultyIdScopeClause('f.dependencia_facultad_id', scope, params);
  const laboratoryCondition = buildLaboratoryNameScopeClause(
    "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
    scope,
    params
  );
  const result = await executor.query(
    `
      SELECT
        sp.id,
        sp.usuario_id,
        sp.equipo_id,
        sp.formato_payload,
        sp.fecha_inicio,
        sp.fecha_fin,
        sp.estado,
        e.nombre AS equipo_nombre
      FROM solicitud_prestamo sp
      LEFT JOIN equipo_catalogo e ON e.id = sp.equipo_id
      LEFT JOIN ual u
        ON u.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
        OR UPPER(u.nombre) = UPPER(e.laboratorio)
      LEFT JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE sp.usuario_id = $2
        AND sp.formato_payload->'solicitudGrupo'->>'id' = $1
        ${facultyCondition}
        ${laboratoryCondition}
      ORDER BY sp.id ASC
      FOR UPDATE OF sp
    `,
    params
  );
  return result.rows || [];
}

async function fetchManagedDeliveryLoanRequest(id, scope, executor = pool) {
  if (!scope?.unrestricted && (!scope?.facultyIds || !scope.facultyIds.length)) {
    return null;
  }
  const params = [id];
  const facultyCondition = scope?.unrestricted
    ? ''
    : 'AND f.dependencia_facultad_id = ANY($2::int[])';

  if (!scope?.unrestricted) {
    params.push(scope.facultyIds);
  }

  const laboratoryCondition = buildLaboratoryNameScopeClause(
    "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
    scope,
    params
  );

  const result = await executor.query(
    `
      SELECT
        sp.id,
        sp.usuario_id,
        sp.equipo_id,
        sp.formato_payload,
        sp.fecha_inicio,
        sp.fecha_fin,
        sp.justificacion_academica,
        sp.categoria_practica,
        sp.estado,
        sp.tipo_aprobacion,
        sp.firma_digital,
        e.codigo AS equipo_codigo,
        e.nombre AS equipo_nombre,
        COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
        COALESCE(u.ual_id, NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int) AS laboratorio_ual_id,
        e.estado AS equipo_estado,
        e.inventario_id,
        inv.tipo_inventario,
        EXISTS (
          SELECT 1
          FROM incidencia i
          WHERE i.equipo_id = e.id
            AND i.estado <> 'cerrada'
        ) AS incidencia_activa,
        COALESCE(e.facultad, f.nombre) AS facultad,
        f.dependencia_facultad_id AS facultad_id,
        ee.id AS entrega_id,
        ee.fecha_entrega,
        ee.fecha_devolucion_esperada,
        ee.condicion_entrega,
        ee.fecha_devolucion_real,
        ee.condicion_devolucion,
        ee.lista_componentes
      FROM solicitud_prestamo sp
      LEFT JOIN equipo_catalogo e
        ON e.id = sp.equipo_id
      LEFT JOIN inventario inv
        ON inv.id = COALESCE(e.inventario_id, NULLIF(sp.formato_payload->'solicitudGrupo'->'complementarios'->0->>'id', '')::int)
      LEFT JOIN entrega_equipo ee
        ON ee.solicitud_prestamo_id = sp.id
      LEFT JOIN ual u
        ON u.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
        OR UPPER(u.nombre) = UPPER(e.laboratorio)
      LEFT JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      WHERE sp.id = $1
        ${facultyCondition}
        ${laboratoryCondition}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function fetchManagedIncident(id, scope, executor = pool) {
  if (!scope?.unrestricted && (!scope?.facultyIds || !scope.facultyIds.length)) {
    return null;
  }
  const params = [id];
  const facultyCondition = scope?.unrestricted ? '' : 'AND f.facultad_id = ANY($2::int[])';

  if (!scope?.unrestricted) {
    params.push(scope.facultyIds);
  }

  const laboratoryCondition = buildLaboratoryNameScopeClause(
    'COALESCE(e.laboratorio, rp.laboratorio)',
    scope,
    params
  );

  const result = await executor.query(
    `
      SELECT
        i.id,
        i.equipo_id,
        i.solicitud_prestamo_id,
        i.entrega_equipo_id,
        i.origen,
        i.reserva_practica_id,
        i.tipo_incidencia,
        i.descripcion,
        i.estado,
        i.descripcion_cierre,
        i.sancion_tipo,
        i.sancion_detalle,
        i.paz_y_salvo_bloqueo_decision,
        i.paz_y_salvo_decision_justificacion,
        i.paz_y_salvo_decision_by_id,
        i.paz_y_salvo_decision_at,
        i.paz_y_salvo_bloquea,
        i.paz_y_salvo_bloqueo_converted_by_id,
        i.paz_y_salvo_bloqueo_converted_at,
        i.paz_y_salvo_bloqueo_conversion_justificacion,
        i.paz_y_salvo_multa_id,
        i.documento_que_reporto,
        i.evidencia_mime,
        CASE WHEN i.evidencia_foto IS NOT NULL THEN TRUE ELSE FALSE END AS tiene_evidencia,
        e.estado AS equipo_estado,
        COALESCE(e.laboratorio, rp.laboratorio) AS laboratorio,
        f.ual_id,
        COALESCE(sp.estado, rp.estado) AS solicitud_estado,
        COALESCE(sp.usuario_id, rp.usuario_id) AS usuario_sancionado_id,
        COALESCE(e.facultad, f.nombre, rp.facultad) AS facultad,
        f.facultad_id
      FROM incidencia i
      LEFT JOIN equipo_catalogo e
        ON e.id = i.equipo_id
      LEFT JOIN solicitud_prestamo sp
        ON sp.id = i.solicitud_prestamo_id
      LEFT JOIN reserva_practica rp
        ON rp.id = i.reserva_practica_id
      LEFT JOIN LATERAL (
        SELECT
          u.ual_id,
          f.dependencia_facultad_id AS facultad_id,
          f.nombre
        FROM ual u
        JOIN dependencia_facultad f
          ON f.dependencia_facultad_id = u.facultad_id
        WHERE UPPER(u.nombre) = UPPER(COALESCE(e.laboratorio, rp.laboratorio))
        ORDER BY u.ual_id ASC
        LIMIT 1
      ) f
        ON TRUE
      WHERE i.id = $1
        ${facultyCondition}
        ${laboratoryCondition}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function fetchManagedPracticeReservation(id, scope) {
  if (!scope?.unrestricted && (!scope?.facultyIds || !scope?.facultyIds.length)) {
    return null;
  }

  const params = [id];
  const facultyCondition = scope?.unrestricted
    ? ''
    : 'AND f.dependencia_facultad_id = ANY($2::int[])';

  if (!scope?.unrestricted) {
    params.push(scope.facultyIds);
  }

  const laboratoryCondition = buildLaboratoryNameScopeClause('rp.laboratorio', scope, params);

  const result = await pool.query(
    `
      SELECT
        rp.id,
        rp.usuario_id,
        rp.sala_id,
        rp.fecha_inicio,
        rp.fecha_fin,
        rp.laboratorio,
        rp.facultad,
        rp.tipo_practica,
        rp.categoria_practica,
        rp.modalidad_libre,
        rp.detalle_practica_json,
        rp.estado,
        rp.justificacion,
        rp.formato_archivo,
        rp.formato_payload,
        rp.firma_digital,
        rp.motivo_rechazo,
        CASE
          WHEN rp.tipo_practica = 'docente' THEN COALESCE(s.formato_practica_docente, 'DOC_PRACTICA_DOCENTE_SOLICITUD')
          ELSE COALESCE(s.formato_practica_libre, 'PL_REGLAMENTO_GENERAL')
        END AS formato_aplicado,
        s.nombre AS sala_nombre,
        s.capacidad AS sala_capacidad,
        s.ual_id,
        u.nombre AS usuario_nombre,
        u.documento AS usuario_documento,
        u.correo AS usuario_correo,
        f.dependencia_facultad_id AS facultad_id
      FROM reserva_practica rp
      JOIN usuario u
        ON u.id = rp.usuario_id
      LEFT JOIN sala s
        ON s.id = rp.sala_id
      LEFT JOIN dependencia_facultad f
        ON UPPER(f.nombre) = UPPER(rp.facultad)
      WHERE rp.id = $1
        ${facultyCondition}
        ${laboratoryCondition}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

function getPracticeAttendanceEquipmentItems(reservation) {
  const details = sanitizeJsonObject(reservation?.detalle_practica_json) || {};
  const freePracticeItems = details.solicitud_libre?.equipos;

  if (Array.isArray(freePracticeItems)) {
    return freePracticeItems
      .map((equipment) => {
        const type = sanitizeText(equipment?.tipo);
        const id = String(equipment?.id || '').trim();
        const name = sanitizeText(equipment?.nombre);
        if (!type || !/^\d+$/.test(id) || !name) return null;
        return {
          key: `${type}:${id}`,
          tipo: type,
          id: Number(id),
          nombre: name,
        };
      })
      .filter(Boolean);
  }

  const academicItems = Array.isArray(details.equipos) ? details.equipos : [];
  return academicItems
    .map((name, index) => {
      const cleanName = sanitizeText(name);
      return cleanName
        ? {
            key: `practica:${index}`,
            tipo: 'practica',
            id: index,
            nombre: cleanName,
          }
        : null;
    })
    .filter(Boolean);
}

async function resolveManagedUal(payload, scope) {
  const facultyIds = Array.isArray(scope?.facultyIds) ? scope.facultyIds : [];
  const ualIds = Array.isArray(scope?.ualIds) ? scope.ualIds : [];

  if (
    !scope?.unrestricted &&
    !facultyIds.length &&
    !(scope?.restrictToLaboratories && ualIds.length)
  ) {
    return null;
  }

  const params = [payload.facultad, payload.laboratorio];
  const scopeConditions = [];

  if (!scope?.unrestricted && facultyIds.length) {
    params.push(facultyIds);
    scopeConditions.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
  }

  if (!scope?.unrestricted && scope?.restrictToLaboratories) {
    if (ualIds.length) {
      params.push(ualIds);
      scopeConditions.push(`u.ual_id = ANY($${params.length}::int[])`);
    } else if (Array.isArray(scope.laboratoryNames) && scope.laboratoryNames.length) {
      params.push(scope.laboratoryNames);
      scopeConditions.push(`UPPER(u.nombre) = ANY($${params.length}::text[])`);
    } else {
      return null;
    }
  }

  const result = await pool.query(
    `
      SELECT u.ual_id, u.nombre AS laboratorio, f.nombre AS facultad, f.dependencia_facultad_id AS facultad_id
      FROM ual u
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE UPPER(f.nombre) = UPPER($1::text)
        AND UPPER(u.nombre) = UPPER($2::text)
        ${scopeConditions.map((condition) => `AND ${condition}`).join('\n        ')}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function fetchManagedUalById(ualId, scope) {
  if (!Number.isInteger(Number(ualId)) || Number(ualId) <= 0) {
    return null;
  }

  const facultyIds = Array.isArray(scope?.facultyIds) ? scope.facultyIds : [];
  const ualIds = Array.isArray(scope?.ualIds) ? scope.ualIds : [];

  if (
    !scope?.unrestricted &&
    !facultyIds.length &&
    !(scope?.restrictToLaboratories && ualIds.length)
  ) {
    return null;
  }

  const params = [Number(ualId)];
  const whereParts = ['u.ual_id = $1'];

  if (!scope.unrestricted && facultyIds.length) {
    params.push(facultyIds);
    whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
  }

  if (scope.restrictToLaboratories) {
    if (ualIds.length) {
      params.push(ualIds);
      whereParts.push(`u.ual_id = ANY($${params.length}::int[])`);
    } else if (Array.isArray(scope.laboratoryNames) && scope.laboratoryNames.length) {
      params.push(scope.laboratoryNames);
      whereParts.push(`UPPER(u.nombre) = ANY($${params.length}::text[])`);
    } else {
      return null;
    }
  }

  const result = await pool.query(
    `
      SELECT
        u.ual_id,
        u.nombre AS laboratorio,
        f.nombre AS facultad,
        f.dependencia_facultad_id AS facultad_id
      FROM ual u
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE ${whereParts.join(' AND ')}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function fetchPracticeRoomAvailability(payload, scope) {
  const managedUal = await resolveManagedUal(payload, scope);

  if (!managedUal?.ual_id) {
    return [];
  }

  const fechaInicio = parseBogotaDateTime(payload.fecha_inicio);
  const fechaFin = parseBogotaDateTime(payload.fecha_fin);
  const salasColumns = await fetchTableColumns('sala');
  const equiposSelect = salasColumns.has('equipos_nombres') ? 's.equipos_nombres' : 'NULL::text';

  if (
    !fechaInicio ||
    !fechaFin ||
    Number.isNaN(fechaInicio.getTime()) ||
    Number.isNaN(fechaFin.getTime())
  ) {
    return [];
  }

  const requestedDate = payload.fecha_inicio.slice(0, 10);
  const requestedStartTime = payload.fecha_inicio.slice(11, 16);
  const requestedEndTime = payload.fecha_fin.slice(11, 16);
  const requestedDay = fechaInicio.getDay();

  const result = await pool.query(
    `
      SELECT
        s.id,
        s.ual_id,
        s.nombre,
        s.tipo_espacio,
        s.capacidad,
        s.descripcion,
        ${equiposSelect} AS equipos_nombres,
        s.permite_practica_libre,
        s.permite_practica_docente,
        s.formato_practica_libre,
        s.formato_practica_docente,
        hs.modalidad_libre,
        COALESCE(occ.total_participantes, 0) AS total_participantes
      FROM sala s
      JOIN horario_sala hs
        ON hs.sala_id = s.id
       AND hs.activo = TRUE
       AND (
         hs.fecha = $2::date OR
         (hs.fecha IS NULL AND hs.dia_semana = $3)
       )
       AND hs.tipo_practica = $6::text
       AND hs.hora_inicio <= $4::time
       AND hs.hora_fin >= $5::time
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          SUM(
            CASE
              WHEN jsonb_typeof(rp.detalle_practica_json->'solicitud_libre'->'estudiantes') = 'array'
                THEN jsonb_array_length(rp.detalle_practica_json->'solicitud_libre'->'estudiantes')
              ELSE 1
            END
          ),
          0
        )::int AS total_participantes
        FROM reserva_practica rp
        WHERE rp.sala_id = s.id
          AND rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'activa', 'iniciada')
          AND rp.fecha_inicio < $8
          AND rp.fecha_fin > $7
      ) occ ON TRUE
      WHERE s.ual_id = $1
        AND s.activo = TRUE
        AND (
          ($6::text = 'docente' AND s.permite_practica_docente = TRUE) OR
          ($6::text = 'libre' AND s.permite_practica_libre = TRUE)
        )
      ORDER BY s.nombre ASC
    `,
    [
      managedUal.ual_id,
      requestedDate,
      requestedDay,
      requestedStartTime,
      requestedEndTime,
      payload.tipo_practica,
      fechaInicio,
      fechaFin,
    ]
  );

  return (result.rows || [])
    .map((row) => ({
      ...row,
      cupos_disponibles: Math.max(
        0,
        Number(row.capacidad || 0) - Number(row.total_participantes || 0)
      ),
      formato_requerido:
        payload.tipo_practica === 'docente'
          ? row.formato_practica_docente || 'DOC_PRACTICA_DOCENTE_SOLICITUD'
          : row.formato_practica_libre || 'PL_REGLAMENTO_GENERAL',
    }))
    .filter((row) => row.cupos_disponibles > 0);
}

async function fetchPracticeRoomAvailabilityByDate(payload, scope) {
  const managedUal = await resolveManagedUal(payload, scope);

  if (!managedUal?.ual_id) {
    return [];
  }

  const requestedDate = String(payload.fecha || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
    return [];
  }

  const requestedDateValue = new Date(`${requestedDate}T00:00:00`);
  if (Number.isNaN(requestedDateValue.getTime())) {
    return [];
  }

  const salasColumns = await fetchTableColumns('sala');
  const equiposSelect = salasColumns.has('equipos_nombres') ? 's.equipos_nombres' : 'NULL::text';
  const requestedDay = requestedDateValue.getDay();
  const roomResult = await pool.query(
    `
      SELECT
        s.id,
        s.ual_id,
        s.nombre,
        s.tipo_espacio,
        s.capacidad,
        s.descripcion,
        ${equiposSelect} AS equipos_nombres,
        s.permite_practica_libre,
        s.permite_practica_docente,
        s.formato_practica_libre,
        s.formato_practica_docente
      FROM sala s
      WHERE s.ual_id = $1
        AND s.activo = TRUE
        AND (
          ($2::text = 'docente' AND s.permite_practica_docente = TRUE) OR
          ($2::text = 'libre' AND s.permite_practica_libre = TRUE)
        )
      ORDER BY s.nombre ASC
    `,
    [managedUal.ual_id, payload.tipo_practica]
  );

  const results = [];

  for (const room of roomResult.rows || []) {
    const scheduleResult = await pool.query(
      `
        SELECT
          hs.hora_inicio,
          hs.hora_fin,
          hs.tipo_practica,
          hs.modalidad_libre
        FROM horario_sala hs
        WHERE hs.sala_id = $1
          AND hs.activo = TRUE
          AND hs.tipo_practica = $4
          AND (
            hs.fecha = $2::date OR
            (
              hs.fecha IS NULL AND
              hs.dia_semana = $3 AND
              NOT EXISTS (
                SELECT 1
                FROM horario_sala h2
                WHERE h2.sala_id = $1
                  AND h2.fecha = $2::date
                  AND h2.activo = FALSE
              )
            )
          )
        ORDER BY hs.hora_inicio ASC
      `,
      [room.id, requestedDate, requestedDay, payload.tipo_practica]
    );

    if (!scheduleResult.rows.length) {
      continue;
    }

    const reservationsResult = await pool.query(
      `
        SELECT
          rp.fecha_inicio::time AS hora_inicio,
          rp.fecha_fin::time AS hora_fin,
          rp.tipo_practica,
          CASE
            WHEN jsonb_typeof(rp.detalle_practica_json->'solicitud_libre'->'estudiantes') = 'array'
              THEN jsonb_array_length(rp.detalle_practica_json->'solicitud_libre'->'estudiantes')
            ELSE 1
          END AS total_participantes
        FROM reserva_practica rp
        WHERE rp.sala_id = $1
          AND rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'activa', 'iniciada')
          AND rp.fecha_inicio::date = $2::date
      `,
      [room.id, requestedDate]
    );

    const availableSlots = [];

    for (const schedule of scheduleResult.rows) {
      const startHour = Number(String(schedule.hora_inicio || '').slice(0, 2));
      const endHour = Number(String(schedule.hora_fin || '').slice(0, 2));

      if (!Number.isFinite(startHour) || !Number.isFinite(endHour) || endHour <= startHour) {
        continue;
      }

      for (let hour = startHour; hour < endHour; hour += 1) {
        const slotStart = `${String(hour).padStart(2, '0')}:00`;
        const slotEnd = `${String(hour + 1).padStart(2, '0')}:00`;

        const overlapping = reservationsResult.rows.filter((reservation) => {
          const reservationStart = String(reservation.hora_inicio || '').slice(0, 5);
          const reservationEnd = String(reservation.hora_fin || '').slice(0, 5);
          return reservationStart < slotEnd && reservationEnd > slotStart;
        });
        const overlappingParticipants = overlapping.reduce(
          (total, reservation) => total + Number(reservation.total_participantes || 1),
          0
        );

        if (payload.tipo_practica === 'docente') {
          availableSlots.push({
            hora_inicio: slotStart,
            hora_fin: slotEnd,
            cupos_disponibles: overlapping.length === 0 ? Number(room.capacidad || 0) : 0,
            modalidad_libre: null,
          });
          continue;
        }

        const hasTeachingReservation = overlapping.some(
          (reservation) => reservation.tipo_practica === 'docente'
        );

        if (hasTeachingReservation) {
          availableSlots.push({
            hora_inicio: slotStart,
            hora_fin: slotEnd,
            cupos_disponibles: 0,
            modalidad_libre: schedule.modalidad_libre || null,
          });
          continue;
        }

        const roomCapacity = Number(room.capacidad || 0);
        availableSlots.push({
          hora_inicio: slotStart,
          hora_fin: slotEnd,
          cupos_disponibles: Math.max(0, roomCapacity - overlappingParticipants),
          modalidad_libre: schedule.modalidad_libre || null,
        });
      }
    }

    if (availableSlots.length) {
      results.push({
        ...room,
        formato_requerido:
          payload.tipo_practica === 'docente'
            ? room.formato_practica_docente || 'DOC_PRACTICA_DOCENTE_SOLICITUD'
            : room.formato_practica_libre || 'PL_REGLAMENTO_GENERAL',
        horarios: availableSlots,
      });
    }
  }

  return results;
}

async function fetchManagedSala(id, scope) {
  if (!scope?.unrestricted && (!scope?.facultyIds || !scope?.facultyIds.length)) {
    return null;
  }

  const params = [id];
  const facultyCondition = scope?.unrestricted
    ? ''
    : 'AND f.dependencia_facultad_id = ANY($2::int[])';

  if (!scope?.unrestricted) {
    params.push(scope.facultyIds);
  }

  const result = await pool.query(
    `
      SELECT
        s.id,
        s.ual_id,
        s.nombre,
        s.tipo_espacio,
        s.permite_practica_libre,
        s.permite_practica_docente,
        s.formato_practica_libre,
        s.formato_practica_docente,
        s.capacidad,
        s.descripcion,
        s.activo,
        u.nombre AS laboratorio,
        f.nombre AS facultad,
        f.dependencia_facultad_id AS facultad_id
      FROM sala s
      JOIN ual u ON u.ual_id = s.ual_id
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE s.id = $1
        ${facultyCondition}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function fetchManagedHorarioSala(id, scope) {
  if (!scope?.unrestricted && (!scope?.facultyIds || !scope?.facultyIds.length)) {
    return null;
  }

  const params = [id];
  const facultyCondition = scope?.unrestricted
    ? ''
    : 'AND f.dependencia_facultad_id = ANY($2::int[])';

  if (!scope?.unrestricted) {
    params.push(scope.facultyIds);
  }

  const result = await pool.query(
    `
      SELECT
        h.id,
        h.sala_id,
        h.dia_semana,
        h.hora_inicio,
        h.hora_fin,
        h.fecha,
        h.tipo_practica,
        h.modalidad_libre,
        s.nombre AS sala_nombre,
        u.nombre AS laboratorio,
        f.nombre AS facultad,
        f.dependencia_facultad_id AS facultad_id
      FROM horario_sala h
      JOIN sala s ON s.id = h.sala_id
      JOIN ual u ON u.ual_id = s.ual_id
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE h.id = $1
        ${facultyCondition}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function fetchAffectedPracticeReservationsBySchedule(scheduleId, scope) {
  const horario = await fetchManagedHorarioSala(scheduleId, scope);

  if (!horario) {
    return { horario: null, reservas: [] };
  }

  const params = [horario.sala_id];
  const whereParts = [
    "rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'activa', 'iniciada')",
    'rp.sala_id = $1',
    'rp.fecha_inicio::time < $3::time',
    'rp.fecha_fin::time > $2::time',
  ];

  params.push(String(horario.hora_inicio || '').slice(0, 5));
  params.push(String(horario.hora_fin || '').slice(0, 5));

  if (horario.fecha) {
    params.push(horario.fecha);
    whereParts.push(`rp.fecha_inicio::date = $${params.length}::date`);
  } else {
    params.push(Number(horario.dia_semana));
    whereParts.push(`EXTRACT(DOW FROM rp.fecha_inicio) = $${params.length}`);
    whereParts.push('rp.fecha_inicio::date >= CURRENT_DATE');
  }

  const result = await pool.query(
    `
      SELECT
        rp.id,
        rp.fecha_inicio,
        rp.fecha_fin,
        rp.estado,
        rp.tipo_practica,
        rp.categoria_practica,
        rp.laboratorio,
        rp.facultad,
        rp.sala_id,
        s.nombre AS sala_nombre,
        u.nombre AS usuario_nombre,
        u.documento AS usuario_documento
      FROM reserva_practica rp
      JOIN usuario u ON u.id = rp.usuario_id
      LEFT JOIN sala s ON s.id = rp.sala_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY rp.fecha_inicio ASC, rp.id ASC
    `,
    params
  );

  return {
    horario,
    reservas: result.rows || [],
  };
}

async function fetchPrestamoFacultades() {
  const result = await pool.query(
    `
      SELECT DISTINCT f.nombre AS facultad
      FROM ual u
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      JOIN prestamo_activacion_laboratorio activacion
        ON activacion.ual_id = u.ual_id
       AND activacion.estado_activacion = TRUE
      WHERE u.activo = TRUE
        AND f.activo = TRUE
      ORDER BY f.nombre ASC
    `
  );

  return result.rows || [];
}

async function fetchPrestamoLaboratorios(facultad) {
  const result = await pool.query(
    `
      SELECT DISTINCT u.nombre AS laboratorio
      FROM ual u
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      JOIN prestamo_activacion_laboratorio activacion
        ON activacion.ual_id = u.ual_id
       AND activacion.estado_activacion = TRUE
      WHERE u.activo = TRUE
        AND f.activo = TRUE
        AND UPPER(f.nombre) = UPPER($1)
      ORDER BY u.nombre ASC
    `,
    [facultad]
  );

  return result.rows || [];
}

async function fetchPrestamoEquipos(ualId) {
  const result = await pool.query(
    `
      SELECT
        e.id,
        e.inventario_id,
        e.codigo,
        e.nombre,
        e.descripcion,
        e.categoria,
        e.laboratorio,
        COALESCE(e.facultad, f.nombre) AS facultad,
        e.estado,
        e.ubicacion,
        e.ubicacion_prestamo,
        e.especificaciones
      FROM equipo_catalogo e
      JOIN inventario i ON i.id = e.inventario_id
      JOIN ual u ON u.ual_id = $1::integer
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      JOIN prestamo_activacion_laboratorio activacion
        ON activacion.ual_id = u.ual_id
       AND activacion.estado_activacion = TRUE
      WHERE e.estado = 'disponible'
        AND i.activo = TRUE
        AND i.estado_aprobacion = 'aprobado'
        AND u.activo = TRUE
        AND f.activo = TRUE
        AND (
        i.laboratorio_ual_id = u.ual_id
        OR (
          i.laboratorio_ual_id IS NULL
          AND TRANSLATE(UPPER(BTRIM(COALESCE(e.laboratorio, ''))), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
              TRANSLATE(UPPER(BTRIM(u.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
          AND (
            e.facultad IS NULL
            OR TRANSLATE(UPPER(BTRIM(e.facultad)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
               TRANSLATE(UPPER(BTRIM(f.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
          )
        )
        )
      ORDER BY e.nombre ASC
    `,
    [ualId]
  );

  return result.rows || [];
}

function getCurrentLoanWeekRange(now = new Date()) {
  const today = formatLocalDateKey(now);
  const [year, month, day] = today.split('-').map(Number);
  const monday = new Date(Date.UTC(year, month - 1, day));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 13);
  return {
    today,
    start: monday.toISOString().slice(0, 10),
    end: sunday.toISOString().slice(0, 10),
  };
}

async function fetchClassSchedulesForWeek(ualId) {
  const range = getCurrentLoanWeekRange();
  const columns = await fetchTableColumns('horario_sala');
  const asignaturaSelect = columns.has('asignatura') ? 'hs.asignatura' : 'NULL::text AS asignatura';
  const docenteSelect = columns.has('docente') ? 'hs.docente' : 'NULL::text AS docente';
  const result = await pool.query(
    `
      WITH date_range AS (
        SELECT $2::date AS range_start, $3::date AS range_end
      ),
      schedule_dates AS (
        SELECT generate_series(range_start, range_end, INTERVAL '1 day')::date AS schedule_date
        FROM date_range
      )
      SELECT
        hs.id,
        hs.sala_id,
        s.nombre AS sala_nombre,
        hs.dia_semana,
        hs.fecha,
        COALESCE(
          hs.fecha,
          schedule_dates.schedule_date
        )::date AS fecha_clase,
        hs.hora_inicio::text AS hora_inicio,
        hs.hora_fin::text AS hora_fin,
        ${asignaturaSelect},
        ${docenteSelect}
      FROM horario_sala hs
      JOIN sala s ON s.id = hs.sala_id
      LEFT JOIN schedule_dates ON (
        hs.fecha IS NOT NULL AND hs.fecha = schedule_dates.schedule_date
      ) OR (
        hs.fecha IS NULL
        AND hs.dia_semana = EXTRACT(DOW FROM schedule_dates.schedule_date)::int
      )
      WHERE s.ual_id = $1
        AND s.activo = TRUE
        AND hs.activo = TRUE
        AND hs.tipo_practica = 'docente'
        AND (
          hs.fecha BETWEEN $2::date AND $3::date
          OR hs.fecha IS NULL
        )
        AND (hs.fecha IS NOT NULL OR schedule_dates.schedule_date IS NOT NULL)
        AND (
          hs.fecha IS NOT NULL
          OR NOT EXISTS (
            SELECT 1
            FROM horario_sala override
            WHERE override.sala_id = hs.sala_id
              AND override.fecha = schedule_dates.schedule_date
              AND override.activo = FALSE
          )
        )
      ORDER BY fecha_clase ASC, hs.hora_inicio ASC, s.nombre ASC
    `,
    [ualId, range.start, range.end]
  );

  const schedules = (result.rows || [])
    .map((schedule) => ({
      ...schedule,
      fecha_clase:
        typeof schedule.fecha_clase === 'string'
          ? schedule.fecha_clase
          : schedule.fecha_clase?.toISOString?.().slice(0, 10),
      hora_inicio: String(schedule.hora_inicio || '').slice(0, 5),
      hora_fin: String(schedule.hora_fin || '').slice(0, 5),
    }))
    .filter((schedule) => schedule.fecha_clase >= range.today);

  return {
    ...range,
    schedules: mergeAdjacentClassScheduleBlocks(schedules),
  };
}

function mergeAdjacentClassScheduleBlocks(schedules) {
  const orderedSchedules = [...schedules].sort(
    (left, right) =>
      left.fecha_clase.localeCompare(right.fecha_clase) ||
      Number(left.sala_id) - Number(right.sala_id) ||
      String(left.asignatura || '')
        .trim()
        .localeCompare(String(right.asignatura || '').trim()) ||
      String(left.docente || '')
        .trim()
        .localeCompare(String(right.docente || '').trim()) ||
      left.hora_inicio.localeCompare(right.hora_inicio)
  );
  const mergedSchedules = [];

  for (let index = 0; index < orderedSchedules.length; index += 1) {
    const current = orderedSchedules[index];
    const next = orderedSchedules[index + 1];
    const currentStart = timeKeyToMinutes(current.hora_inicio);
    const currentEnd = timeKeyToMinutes(current.hora_fin);
    const nextStart = next ? timeKeyToMinutes(next.hora_inicio) : null;
    const nextEnd = next ? timeKeyToMinutes(next.hora_fin) : null;
    const currentSubject = String(current.asignatura || '')
      .trim()
      .toLocaleLowerCase();
    const nextSubject = String(next?.asignatura || '')
      .trim()
      .toLocaleLowerCase();
    const currentTeacher = String(current.docente || '')
      .trim()
      .toLocaleLowerCase();
    const nextTeacher = String(next?.docente || '')
      .trim()
      .toLocaleLowerCase();
    const sameClass =
      next &&
      current.fecha_clase === next.fecha_clase &&
      Number(current.sala_id) === Number(next.sala_id) &&
      (currentSubject || currentTeacher) &&
      currentSubject === nextSubject &&
      currentTeacher === nextTeacher;

    if (
      sameClass &&
      currentStart !== null &&
      currentEnd !== null &&
      nextStart !== null &&
      nextEnd !== null &&
      currentEnd - currentStart === 60 &&
      nextEnd - nextStart === 60 &&
      currentEnd === nextStart
    ) {
      mergedSchedules.push({
        ...current,
        hora_fin: next.hora_fin,
        horario_sala_ids: [Number(current.id), Number(next.id)],
      });
      index += 1;
      continue;
    }

    mergedSchedules.push({
      ...current,
      horario_sala_ids: [Number(current.id)],
    });
  }

  return mergedSchedules.sort(
    (left, right) =>
      left.fecha_clase.localeCompare(right.fecha_clase) ||
      left.hora_inicio.localeCompare(right.hora_inicio) ||
      String(left.sala_nombre || '').localeCompare(String(right.sala_nombre || ''))
  );
}

async function fetchComplementaryLoanReferences(ualId, equipmentInventoryIds = []) {
  const result = await pool.query(
    `
      SELECT
        i.id,
        i.nombre_bien AS nombre,
        i.modo_control,
        COALESCE(
          NULLIF(i.atributos->>'codigoInterno', ''),
          NULLIF(i.atributos->>'referencia', ''),
          NULLIF(i.placa, ''),
          NULLIF(i.serie, '')
        ) AS codigo,
        COALESCE((
          SELECT SUM(ie.cantidad)
          FROM inventario_existencia ie
          WHERE ie.inventario_id = i.id
            AND ie.ubicacion = 'EXISTENCIA'
        ), 0) AS cantidad_disponible,
        (
          SELECT ie.unidad
          FROM inventario_existencia ie
          WHERE ie.inventario_id = i.id
            AND ie.ubicacion = 'EXISTENCIA'
          ORDER BY ie.id
          LIMIT 1
        ) AS unidad
      FROM inventario i
      JOIN ual u ON u.ual_id = $1
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      WHERE (
        i.laboratorio_ual_id = $1
        OR (
          i.laboratorio_ual_id IS NULL
          AND TRANSLATE(
            UPPER(BTRIM(COALESCE(i.atributos->>'laboratorioLegacy', ''))),
            'ÁÉÍÓÚÜÑ',
            'AEIOUUN'
          ) = TRANSLATE(UPPER(BTRIM(u.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
          AND (
            i.atributos->>'facultadLegacy' IS NULL
            OR TRANSLATE(
              UPPER(BTRIM(i.atributos->>'facultadLegacy')),
              'ÁÉÍÓÚÜÑ',
              'AEIOUUN'
            ) = TRANSLATE(UPPER(BTRIM(f.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
          )
        )
      )
        AND i.tipo_inventario = 'complementario'
        AND i.estado_aprobacion = 'aprobado'
        AND i.disponible_prestamo = TRUE
        AND i.activo = TRUE
        AND NOT (i.id = ANY($2::int[]))
      ORDER BY i.nombre_bien ASC, i.id ASC
    `,
    [ualId, equipmentInventoryIds]
  );

  return result.rows || [];
}

async function fetchOatiPracticeStudent(codigo) {
  const data = await requestOati(
    getAcademicServicePath(`datos_basicos_estudiante/${encodeURIComponent(codigo)}`)
  );
  const nested = data?.datosEstudianteCollection?.datosBasicosEstudiante;
  const flat = data?.datosBasicosEstudiante;
  const records = Array.isArray(nested)
    ? nested
    : nested
      ? [nested]
      : Array.isArray(flat)
        ? flat
        : flat
          ? [flat]
          : [];
  const student = records.find((item) => String(item?.codigo || '').trim() === codigo);
  if (!student) return null;
  return {
    codigo,
    nombre: sanitizeText(student.nombre),
    programa: sanitizeText(student.programa || student.nombre_programa),
  };
}

async function fetchRequestedPracticeEquipment(facultad, laboratorio, requestedEquipment) {
  const managedUal = await resolveManagedUal(
    { facultad, laboratorio },
    { unrestricted: true, facultyIds: [] }
  );
  if (!managedUal?.ual_id) return [];

  const officialIds = requestedEquipment
    .filter((item) => item.tipo === 'oficial')
    .map((item) => Number(item.id))
    .filter(Number.isInteger);
  const complementaryIds = requestedEquipment
    .filter((item) => item.tipo === 'complementario')
    .map((item) => Number(item.id))
    .filter(Number.isInteger);

  const [officialResult, complementary] = await Promise.all([
    officialIds.length
      ? pool.query(
          `
            SELECT e.id, e.codigo, e.nombre, 'oficial'::text AS tipo
            FROM equipo_catalogo e
            WHERE e.id = ANY($1::int[])
              AND e.activo = TRUE
              AND LOWER(COALESCE(e.estado, '')) = 'disponible'
              AND TRANSLATE(UPPER(BTRIM(COALESCE(e.laboratorio, ''))), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
                  TRANSLATE(UPPER(BTRIM($2)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
              AND (
                e.facultad IS NULL
                OR TRANSLATE(UPPER(BTRIM(e.facultad)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
                   TRANSLATE(UPPER(BTRIM($3)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
              )
          `,
          [officialIds, laboratorio, facultad]
        )
      : Promise.resolve({ rows: [] }),
    complementaryIds.length
      ? fetchComplementaryLoanReferences(managedUal.ual_id, []).then((items) =>
          items
            .filter(
              (item) =>
                complementaryIds.includes(Number(item.id)) &&
                (String(item.modo_control || '').toLowerCase() !== 'cantidad' ||
                  Number(item.cantidad_disponible || 0) > 0)
            )
            .map((item) => ({
              id: item.id,
              codigo: item.codigo,
              nombre: item.nombre,
              tipo: 'complementario',
            }))
        )
      : Promise.resolve([]),
  ]);
  return [...(officialResult.rows || []), ...complementary];
}

async function fetchActiveSanctionsCount(usuarioId) {
  const result = await pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM multa
      WHERE usuario_sancionado_id = $1
        AND activo = TRUE
        AND UPPER(COALESCE(con_estado_multa, '')) IN ('ACTIVA', 'PENDIENTE', 'POR SALDAR')
    `,
    [usuarioId]
  );

  return result.rows[0]?.total || 0;
}

async function fetchStudentSanctionsStatus(usuarioId) {
  const result = await pool.query(
    `
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
          WHERE EXISTS (
            SELECT 1
            FROM incidencia i
            WHERE i.paz_y_salvo_multa_id = m.id
              AND i.paz_y_salvo_bloquea = TRUE
          )
        )::int AS bloqueos_recibo_pago
      FROM multa m
      WHERE m.usuario_sancionado_id = $1
        AND m.activo = TRUE
        AND UPPER(COALESCE(m.con_estado_multa, '')) IN ('ACTIVA', 'PENDIENTE', 'POR SALDAR')
    `,
    [usuarioId]
  );
  const row = result.rows[0] || {};
  return {
    total: Number(row.total || 0),
    bloqueaReciboPago: Number(row.bloqueos_recibo_pago || 0) > 0,
  };
}

async function fetchUalLoanConfigurationByNames(facultad, laboratorio) {
  const result = await pool.query(
    `
      SELECT u.ual_id
      FROM ual u
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      WHERE TRANSLATE(UPPER(BTRIM(f.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
            TRANSLATE(UPPER(BTRIM($1)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
        AND TRANSLATE(UPPER(BTRIM(u.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
            TRANSLATE(UPPER(BTRIM($2)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
      LIMIT 1
    `,
    [facultad, laboratorio]
  );
  const ualId = result.rows[0]?.ual_id;
  return ualId
    ? {
        ualId: Number(ualId),
        configuration: await fetchUalLoanConfiguration(ualId),
      }
    : null;
}

async function fetchByRequestLoanOptions(facultad, laboratorio, roles = [], ualId = null) {
  const result = await pool.query(
    `
      SELECT
        f.nombre AS facultad,
        u.nombre AS laboratorio,
        COALESCE(puc.prestamo_equipos_clase, TRUE) AS prestamo_equipos_clase,
        COALESCE(puc.prestamo_equipos_interno, TRUE) AS prestamo_equipos_interno,
        COALESCE(puc.prestamo_equipos_externo, TRUE) AS prestamo_equipos_externo,
        EXISTS (
          SELECT 1
          FROM sala s
          JOIN horario_sala hs
            ON hs.sala_id = s.id
           AND hs.activo = TRUE
           AND hs.tipo_practica = 'libre'
           AND (hs.fecha IS NULL OR hs.fecha >= CURRENT_DATE)
          WHERE s.ual_id = u.ual_id
            AND s.activo = TRUE
            AND s.permite_practica_libre = TRUE
        ) AS practica_libre_activa,
        EXISTS (
          SELECT 1
          FROM sala s
          JOIN horario_sala hs
            ON hs.sala_id = s.id
           AND hs.activo = TRUE
           AND hs.tipo_practica = 'docente'
           AND (hs.fecha IS NULL OR hs.fecha >= CURRENT_DATE)
          WHERE s.ual_id = u.ual_id
            AND s.activo = TRUE
            AND s.permite_practica_docente = TRUE
        ) AS practica_docente_activa
      FROM ual u
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      LEFT JOIN prestamo_ual_configuracion puc
        ON puc.ual_id = u.ual_id
      JOIN prestamo_activacion_laboratorio activacion
        ON activacion.ual_id = u.ual_id
       AND activacion.estado_activacion = TRUE
      WHERE u.activo = TRUE
        AND f.activo = TRUE
        AND (
          ($3::integer IS NOT NULL AND u.ual_id = $3::integer)
          OR (
            $3::integer IS NULL
            AND TRANSLATE(UPPER(BTRIM(f.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
                TRANSLATE(UPPER(BTRIM($1)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
            AND TRANSLATE(UPPER(BTRIM(u.nombre)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
                TRANSLATE(UPPER(BTRIM($2)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
          )
        )
      LIMIT 1
    `,
    [facultad, laboratorio, ualId]
  );
  const activeUal = result.rows[0] || null;
  const selectedFacultad = activeUal?.facultad || facultad;
  const selectedLaboratorio = activeUal?.laboratorio || laboratorio;
  const params = new URLSearchParams({
    facultad: selectedFacultad,
    laboratorio: selectedLaboratorio,
  }).toString();
  const solicitudOpciones = [];
  const isDocente = normalizeRoles(roles).includes('docente');
  if (
    activeUal &&
    (activeUal.prestamo_equipos_clase !== false ||
      activeUal.prestamo_equipos_interno !== false ||
      activeUal.prestamo_equipos_externo !== false)
  ) {
    solicitudOpciones.push({
      titulo: 'Préstamos de equipos',
      descripcion: 'Elige una modalidad de préstamo habilitada para este laboratorio.',
      imagen: '/milab/public/img/prestamo-equipos.svg',
      tono: 'equipos',
      accion: 'Solicitar préstamo',
      href: `/milab/prestamos/solicitar/consultar?${params}&origen=by_request`,
    });
  }
  if (activeUal?.practica_libre_activa) {
    solicitudOpciones.push({
      titulo: 'Práctica libre',
      descripcion:
        'Reserva un espacio para práctica libre dentro de las instalaciones del laboratorio.',
      imagen: '/milab/public/img/practica-libre.svg',
      tono: 'practica',
      accion: 'Reservar práctica',
      href: `/milab/prestamos/practicas/solicitar?${params}`,
    });
  }
  if (isDocente && activeUal?.practica_docente_activa) {
    solicitudOpciones.push({
      titulo: 'Práctica docente',
      descripcion: 'Solicita una reserva de práctica docente como usuario con rol docente.',
      imagen: '/milab/public/img/practica-docente.svg',
      tono: 'practica',
      accion: 'Reservar práctica docente',
      href: `/milab/prestamos/practicas/solicitar?${params}&tipo_practica=docente`,
    });
  }

  return {
    facultad: selectedFacultad,
    laboratorio: selectedLaboratorio,
    solicitudOpciones,
    laboratorioActivo: Boolean(activeUal),
    configuracionPrestamo: activeUal
      ? {
          prestamoEquiposClase: activeUal.prestamo_equipos_clase,
          prestamoEquiposInterno: activeUal.prestamo_equipos_interno,
          prestamoEquiposExterno: activeUal.prestamo_equipos_externo,
        }
      : null,
  };
}

async function fetchGlobalLoanPracticeParameters() {
  try {
    const result = await pool.query(
      `
        SELECT max_horas_mes_practica_libre, max_horas_mes_prestamos
        FROM parametrizacion
        WHERE id = 1
        LIMIT 1
      `
    );

    const row = result.rows[0] || {};
    return {
      ...DEFAULT_PRACTICE_CONFIGURATION,
      max_horas_mes_practica_libre: normalizeNonNegativeInteger(
        row.max_horas_mes_practica_libre,
        DEFAULT_PRACTICE_CONFIGURATION.max_horas_mes_practica_libre
      ),
      max_horas_mes_prestamos: normalizeNonNegativeInteger(
        row.max_horas_mes_prestamos,
        DEFAULT_PRACTICE_CONFIGURATION.max_horas_mes_prestamos
      ),
    };
  } catch (error) {
    if (error?.code === '42P01') {
      return { ...DEFAULT_PRACTICE_CONFIGURATION };
    }

    throw error;
  }
}

async function fetchUalRegulationPdf(ualId, executor = pool) {
  if (!Number.isInteger(Number(ualId)) || Number(ualId) <= 0) {
    return null;
  }

  const result = await executor.query(
    `
      SELECT reglamento_pdf
      FROM prestamo_ual_configuracion
      WHERE ual_id = $1
      LIMIT 1
    `,
    [Number(ualId)]
  );
  const pdf = result.rows[0]?.reglamento_pdf;
  return Buffer.isBuffer(pdf) ? pdf : null;
}

async function fetchPracticeConfigurationByFacultyId(facultyId) {
  if (!facultyId) {
    return { ...DEFAULT_PRACTICE_CONFIGURATION };
  }

  try {
    const result = await pool.query(
      `
        SELECT
          min_cancel_hours,
          min_reserva_hours,
          min_docente_reserva_days,
          max_activas_estudiante,
          dias_sancion_no_asistencia
        FROM parametro_practica_facultad
        WHERE facultad_id = $1
        LIMIT 1
      `,
      [facultyId]
    );

    const row = result.rows[0] || {};
    return {
      ...DEFAULT_PRACTICE_CONFIGURATION,
      min_cancel_hours: normalizePositiveInteger(
        row.min_cancel_hours,
        DEFAULT_PRACTICE_CONFIGURATION.min_cancel_hours
      ),
      min_reserva_hours: normalizePositiveInteger(
        row.min_reserva_hours,
        DEFAULT_PRACTICE_CONFIGURATION.min_reserva_hours
      ),
      min_docente_reserva_days: normalizeNonNegativeInteger(
        row.min_docente_reserva_days,
        DEFAULT_PRACTICE_CONFIGURATION.min_docente_reserva_days
      ),
      max_activas_estudiante: normalizePositiveInteger(
        row.max_activas_estudiante,
        DEFAULT_PRACTICE_CONFIGURATION.max_activas_estudiante
      ),
      dias_sancion_no_asistencia: normalizeNonNegativeInteger(
        row.dias_sancion_no_asistencia,
        DEFAULT_PRACTICE_CONFIGURATION.dias_sancion_no_asistencia
      ),
    };
  } catch (error) {
    if (error?.code === '42P01') {
      return { ...DEFAULT_PRACTICE_CONFIGURATION };
    }

    throw error;
  }
}

async function fetchPracticeConfigurationByFacultyName(facultyName) {
  const normalizedName = sanitizeText(facultyName);
  const canonicalName = canonicalizeFacultyName(normalizedName);

  if (!normalizedName && !canonicalName) {
    return { ...DEFAULT_PRACTICE_CONFIGURATION };
  }

  const result = await pool.query(
    `
      SELECT f.dependencia_facultad_id AS facultad_id
      FROM dependencia_facultad f
      WHERE UPPER(f.nombre) = UPPER($1::text)
         OR ($2::text IS NOT NULL AND UPPER(f.nombre) = UPPER($2::text))
      ORDER BY f.dependencia_facultad_id ASC
      LIMIT 1
    `,
    [normalizedName, canonicalName]
  );

  return fetchPracticeConfigurationByFacultyId(result.rows[0]?.facultad_id || null);
}

async function fetchCoordinatorSignatureRecord(req) {
  const sessionUser = req.session?.user;
  const authDocument = sanitizeText(sessionUser?.documento_real || sessionUser?.documento);

  if (!authDocument) {
    return null;
  }

  const scope = await resolveCoordinatorScope(pool, authDocument);
  if (!scope.coordinatorDocument) {
    return null;
  }

  const result = await pool.query(
    `
      SELECT
        c.documento,
        c.nombre,
        c.correo,
        c.firma_digital,
        c.fecha_firma,
        f.nombre AS facultad
      FROM coordinador c
      LEFT JOIN coordinador_facultad cf
        ON cf.coordinador_documento_id = c.documento
       AND cf.activo = TRUE
      LEFT JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = cf.facultad_id
      WHERE c.documento = $1
      ORDER BY cf.fecha_modificacion DESC NULLS LAST, cf.facultad_id ASC
      LIMIT 1
    `,
    [scope.coordinatorDocument]
  );

  return result.rows[0] || null;
}

async function fetchScopedPracticeConfigurationFaculties(req) {
  const scope = await resolveLoanManagementScope(req);

  if (scope.unrestricted) {
    const result = await pool.query(
      `
        SELECT dependencia_facultad_id AS facultad_id, nombre
        FROM dependencia_facultad
        WHERE activo = TRUE
        ORDER BY nombre ASC
      `
    );

    return result.rows || [];
  }

  if (!scope.facultyIds.length) {
    return [];
  }

  const result = await pool.query(
    `
      SELECT dependencia_facultad_id AS facultad_id, nombre
      FROM dependencia_facultad
      WHERE dependencia_facultad_id = ANY($1::int[])
      ORDER BY nombre ASC
    `,
    [scope.facultyIds]
  );

  return result.rows || [];
}

async function fetchScopedPracticeConfigurationLaboratories(req, facultyId) {
  const scope = await resolveLoanManagementScope(req);
  const params = [];
  const whereParts = ['u.activo = TRUE'];

  if (facultyId) {
    params.push(facultyId);
    whereParts.push(`u.facultad_id = $${params.length}`);
  }

  if (!scope.unrestricted) {
    if (!scope.facultyIds.length) {
      return [];
    }

    params.push(scope.facultyIds);
    whereParts.push(`u.facultad_id = ANY($${params.length}::int[])`);
  }

  if (
    scope.restrictToLaboratories &&
    Array.isArray(scope.laboratoryNames) &&
    scope.laboratoryNames.length
  ) {
    params.push(scope.laboratoryNames);
    whereParts.push(`UPPER(u.nombre) = ANY($${params.length}::text[])`);
  }

  const result = await pool.query(
    `
      SELECT u.ual_id, u.nombre, f.nombre AS facultad, f.dependencia_facultad_id AS facultad_id
      FROM ual u
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY u.nombre ASC
    `,
    params
  );

  return result.rows || [];
}

async function fetchDynamicPracticeSchemaByUalId(ualId) {
  if (!Number.isInteger(Number(ualId)) || Number(ualId) <= 0) {
    return { ...DEFAULT_DYNAMIC_PRACTICE_SCHEMA };
  }

  await ensureAcademicPracticeSchema();

  const result = await pool.query(
    `
      SELECT schema_json
      FROM esquema_practica_ual
      WHERE ual_id = $1
      LIMIT 1
    `,
    [Number(ualId)]
  );

  return normalizeDynamicPracticeSchema(result.rows[0]?.schema_json);
}

async function validatePracticeDocumentUrl(url) {
  const normalizedUrl = sanitizeText(url);
  if (!normalizedUrl) {
    return {
      available: false,
      warning: 'El enlace del documento esta vacio.',
      statusCode: null,
      contentType: '',
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(normalizedUrl);
  } catch {
    return {
      available: false,
      warning: 'El enlace del documento no es una URL valida.',
      statusCode: null,
      contentType: '',
    };
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return {
      available: false,
      warning: 'El enlace del documento debe usar http o https.',
      statusCode: null,
      contentType: '',
    };
  }

  const requestInit = function (method, controller) {
    return {
      method,
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'application/pdf,*/*;q=0.8',
        'User-Agent': 'MiLab/Prestamos',
      },
    };
  };

  const attemptRequest = async function (method) {
    const controller = new AbortController();
    const timeoutId = setTimeout(function () {
      controller.abort();
    }, 4000);

    try {
      const response = await fetch(normalizedUrl, requestInit(method, controller));
      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (response.body && typeof response.body.cancel === 'function') {
        response.body.cancel().catch(function () {
          return null;
        });
      }

      return {
        ok: response.ok,
        statusCode: response.status,
        contentType,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  try {
    let result = await attemptRequest('HEAD');
    if (!result.ok && [403, 405, 406].includes(Number(result.statusCode || 0))) {
      result = await attemptRequest('GET');
    }

    if (!result.ok) {
      return {
        available: false,
        warning: `El enlace respondio con estado HTTP ${result.statusCode || 'desconocido'}.`,
        statusCode: result.statusCode || null,
        contentType: result.contentType || '',
      };
    }

    const looksLikePdf =
      normalizedUrl.toLowerCase().includes('.pdf') ||
      String(result.contentType || '').includes('pdf');

    if (!looksLikePdf) {
      return {
        available: false,
        warning: 'El enlace responde, pero no parece apuntar a un PDF.',
        statusCode: result.statusCode || null,
        contentType: result.contentType || '',
      };
    }

    return {
      available: true,
      warning: '',
      statusCode: result.statusCode || null,
      contentType: result.contentType || '',
    };
  } catch (error) {
    return {
      available: false,
      warning:
        error?.name === 'AbortError'
          ? 'No fue posible validar el documento porque el enlace excedio el tiempo maximo de respuesta.'
          : 'No fue posible validar el enlace del documento.',
      statusCode: null,
      contentType: '',
    };
  }
}

async function validatePracticeDocumentLinks(documents) {
  const normalizedDocuments = Array.isArray(documents) ? documents : [];
  const validations = await Promise.all(
    normalizedDocuments.map(async function (item) {
      const validation = await validatePracticeDocumentUrl(item.url);
      return {
        ...item,
        validacion: validation,
      };
    })
  );

  return validations;
}

async function fetchAcademicPracticesByUalId(ualId) {
  if (!Number.isInteger(Number(ualId)) || Number(ualId) <= 0) {
    return [];
  }

  await ensureAcademicPracticeSchema();

  const result = await pool.query(
    `
      SELECT
        p.id,
        p.ual_id,
        p.nombre,
        p.descripcion,
        p.tipo_practica,
        p.estado,
        p.configuracion_json,
        p.fecha_creacion,
        p.fecha_modificacion,
        COALESCE(
          json_agg(
            DISTINCT jsonb_build_object(
              'id', a.id,
              'codigo', a.codigo,
              'nombre', a.nombre
            )
          ) FILTER (WHERE a.id IS NOT NULL),
          '[]'::json
        ) AS asignaturas
      FROM practica p
      LEFT JOIN asignatura_practica ap
        ON ap.practica_id = p.id
       AND ap.activo = TRUE
      LEFT JOIN asignatura a
        ON a.id = ap.asignatura_id
       AND a.activo = TRUE
      WHERE p.ual_id = $1
      GROUP BY p.id
      ORDER BY p.fecha_modificacion DESC, p.id DESC
    `,
    [Number(ualId)]
  );

  const rows = result.rows || [];
  const practices = await Promise.all(
    rows.map(async function (row) {
      const configuracion = sanitizeJsonObject(row.configuracion_json) || {};
      const documentos = normalizePracticeDocumentList(configuracion.documentos);

      return {
        ...row,
        asignaturas: Array.isArray(row.asignaturas) ? row.asignaturas : [],
        configuracion_json: {
          ...configuracion,
          documentos: await validatePracticeDocumentLinks(documentos),
        },
      };
    })
  );

  return practices;
}

async function fetchAcademicPracticesForReservation(facultad, laboratorio) {
  const normalizedFaculty = sanitizeText(facultad);
  const normalizedLaboratory = sanitizeText(laboratorio);

  if (!normalizedFaculty || !normalizedLaboratory) {
    return [];
  }

  await ensureAcademicPracticeSchema();
  await ensurePracticeReservationAcademicFields();

  const result = await pool.query(
    `
      SELECT
        p.id,
        p.ual_id,
        p.nombre,
        p.descripcion,
        p.tipo_practica,
        p.estado,
        p.configuracion_json,
        COALESCE(
          json_agg(
            DISTINCT jsonb_build_object(
              'id', a.id,
              'codigo', a.codigo,
              'nombre', a.nombre
            )
          ) FILTER (WHERE a.id IS NOT NULL),
          '[]'::json
        ) AS asignaturas
      FROM practica p
      JOIN ual u
        ON u.ual_id = p.ual_id
       AND u.activo = TRUE
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
       AND f.activo = TRUE
      LEFT JOIN asignatura_practica ap
        ON ap.practica_id = p.id
       AND ap.activo = TRUE
      LEFT JOIN asignatura a
        ON a.id = ap.asignatura_id
       AND a.activo = TRUE
      WHERE p.activo = TRUE
        AND p.estado = 'activa'
        AND UPPER(f.nombre) = UPPER($1)
        AND UPPER(u.nombre) = UPPER($2)
      GROUP BY p.id
      ORDER BY p.nombre ASC, p.id ASC
    `,
    [normalizedFaculty, normalizedLaboratory]
  );

  return (result.rows || []).map(function (row) {
    const config = sanitizeJsonObject(row.configuracion_json) || {};
    return {
      id: Number(row.id),
      ual_id: Number(row.ual_id),
      nombre: sanitizeText(row.nombre),
      descripcion: sanitizeText(row.descripcion),
      tipo_practica: sanitizeText(row.tipo_practica),
      estado: sanitizeText(row.estado),
      asignaturas: Array.isArray(row.asignaturas)
        ? row.asignaturas
            .map(function (subject) {
              return {
                id: Number(subject?.id),
                codigo: sanitizeText(subject?.codigo),
                nombre: sanitizeText(subject?.nombre),
              };
            })
            .filter(function (subject) {
              return subject.codigo && subject.nombre;
            })
        : [],
      configuracion_json: {
        documentos: normalizePracticeDocumentList(config.documentos),
        insumos: normalizeStringList(config.insumos),
        equipos: normalizeStringList(config.equipos),
        duracion: config.duracion ? Number(config.duracion) : null,
        competencias: normalizeStringList(config.competencias),
        guias_trabajo: normalizeStringList(config.guias_trabajo),
        recomendaciones_seguridad: normalizeStringList(config.recomendaciones_seguridad),
        parametros_evaluacion: normalizeStringList(config.parametros_evaluacion),
        recomendaciones: sanitizeText(config.recomendaciones),
        observaciones: sanitizeText(config.observaciones),
        configuracion_dinamica: sanitizeJsonObject(config.configuracion_dinamica) || {},
        schema_aplicado: normalizeDynamicPracticeSchema(config.schema_aplicado),
      },
    };
  });
}

function buildAcademicPracticeReservationSnapshot(practice, subject) {
  const config = sanitizeJsonObject(practice?.configuracion_json) || {};

  return {
    practica_id: Number(practice?.id) || null,
    nombre: sanitizeText(practice?.nombre),
    descripcion: sanitizeText(practice?.descripcion),
    tipo_practica: sanitizeText(practice?.tipo_practica),
    asignatura: subject
      ? {
          id: Number(subject.id) || null,
          codigo: sanitizeText(subject.codigo),
          nombre: sanitizeText(subject.nombre),
        }
      : null,
    documentos: normalizePracticeDocumentList(config.documentos),
    insumos: normalizeStringList(config.insumos),
    equipos: normalizeStringList(config.equipos),
    duracion: config.duracion ? Number(config.duracion) : null,
    competencias: normalizeStringList(config.competencias),
    guias_trabajo: normalizeStringList(config.guias_trabajo),
    recomendaciones_seguridad: normalizeStringList(config.recomendaciones_seguridad),
    parametros_evaluacion: normalizeStringList(config.parametros_evaluacion),
    recomendaciones: sanitizeText(config.recomendaciones),
    observaciones: sanitizeText(config.observaciones),
    configuracion_dinamica: sanitizeJsonObject(config.configuracion_dinamica) || {},
    schema_aplicado: normalizeDynamicPracticeSchema(config.schema_aplicado),
  };
}

async function fetchManagedAcademicPractice(practiceId, scope) {
  if (!Number.isInteger(Number(practiceId)) || Number(practiceId) <= 0) {
    return null;
  }

  if (!scope?.unrestricted && (!scope?.facultyIds || !scope.facultyIds.length)) {
    return null;
  }

  const params = [Number(practiceId)];
  const whereParts = ['p.id = $1'];

  if (!scope.unrestricted) {
    params.push(scope.facultyIds);
    whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
  }

  if (
    scope.restrictToLaboratories &&
    Array.isArray(scope.laboratoryNames) &&
    scope.laboratoryNames.length
  ) {
    params.push(scope.laboratoryNames);
    whereParts.push(`UPPER(u.nombre) = ANY($${params.length}::text[])`);
  }

  const result = await pool.query(
    `
      SELECT
        p.id,
        p.ual_id,
        p.nombre,
        p.estado,
        u.nombre AS laboratorio,
        f.nombre AS facultad,
        f.dependencia_facultad_id AS facultad_id
      FROM practica p
      JOIN ual u ON u.ual_id = p.ual_id
      JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
      WHERE ${whereParts.join(' AND ')}
      LIMIT 1
    `,
    params
  );

  return result.rows[0] || null;
}

async function upsertAcademicPracticeSubjects(client, practiceId, subjects) {
  await client.query(
    `
      DELETE FROM asignatura_practica
      WHERE practica_id = $1
    `,
    [practiceId]
  );

  for (const subject of subjects) {
    const result = await client.query(
      `
        INSERT INTO asignatura (
          codigo,
          nombre,
          descripcion,
          fecha_modificacion
        )
        VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
        ON CONFLICT (codigo)
        DO UPDATE SET
          nombre = EXCLUDED.nombre,
          descripcion = COALESCE(EXCLUDED.descripcion, asignatura.descripcion),
          activo = TRUE,
          fecha_modificacion = CURRENT_TIMESTAMP
        RETURNING id
      `,
      [subject.codigo, subject.nombre, subject.descripcion]
    );

    const subjectId = result.rows[0]?.id;
    if (!subjectId) {
      continue;
    }

    await client.query(
      `
        INSERT INTO asignatura_practica (
          asignatura_id,
          practica_id,
          activo,
          fecha_modificacion
        )
        VALUES ($1, $2, TRUE, CURRENT_TIMESTAMP)
        ON CONFLICT (asignatura_id, practica_id)
        DO UPDATE SET
          activo = TRUE,
          fecha_modificacion = CURRENT_TIMESTAMP
      `,
      [subjectId, practiceId]
    );
  }
}

async function calculateMonthlyLoanHours(usuarioId) {
  if (!usuarioId) {
    return 0;
  }
  const result = await pool.query(
    `
      SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (sp.fecha_fin - sp.fecha_inicio)) / 3600), 0) AS horas
      FROM solicitud_prestamo sp
      WHERE sp.usuario_id = $1
        AND sp.estado NOT IN ('cancelado', 'rechazado')
        AND sp.fecha_inicio >= date_trunc('month', CURRENT_TIMESTAMP)
        AND sp.fecha_inicio < date_trunc('month', CURRENT_TIMESTAMP) + interval '1 month'
        AND (
          NULLIF(sp.formato_payload->'solicitudGrupo'->>'id', '') IS NULL
          OR sp.id = (
            SELECT MIN(grouped.id)
            FROM solicitud_prestamo grouped
            WHERE grouped.formato_payload->'solicitudGrupo'->>'id' =
              sp.formato_payload->'solicitudGrupo'->>'id'
          )
        )
    `,
    [usuarioId]
  );

  return Number(result.rows[0]?.horas || 0);
}

async function calculateMonthlyFreePracticeHours(usuarioId) {
  const result = await pool.query(
    `
      SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (fecha_fin - fecha_inicio)) / 3600), 0) AS horas
      FROM reserva_practica
      WHERE usuario_id = $1
        AND tipo_practica = 'libre'
        AND estado NOT IN ('cancelada', 'rechazada')
        AND fecha_inicio >= date_trunc('month', CURRENT_TIMESTAMP)
        AND fecha_inicio < date_trunc('month', CURRENT_TIMESTAMP) + interval '1 month'
    `,
    [usuarioId]
  );

  return Number(result.rows[0]?.horas || 0);
}

async function countUserActivePracticeReservations(usuarioId, facultyName) {
  const params = [usuarioId];
  const clauses = [
    'usuario_id = $1',
    "estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'activa', 'iniciada')",
  ];

  if (facultyName) {
    params.push(facultyName);
    clauses.push(`UPPER(COALESCE(facultad, '')) = UPPER($${params.length})`);
  }

  const result = await pool.query(
    `
      SELECT COUNT(*)::int AS total
      FROM reserva_practica
      WHERE ${clauses.join(' AND ')}
    `,
    params
  );

  return Number(result.rows[0]?.total || 0);
}

async function fetchLatestPracticeNoShow(usuarioId) {
  const result = await pool.query(
    `
      SELECT fecha_inicio
      FROM reserva_practica
      WHERE usuario_id = $1
        AND estado = 'no_asistio'
      ORDER BY fecha_inicio DESC
      LIMIT 1
    `,
    [usuarioId]
  );

  return result.rows[0]?.fecha_inicio || null;
}

async function buildEquipmentLoanAvailability(equipmentId) {
  const equipment = await fetchEquipmentItem(equipmentId);

  if (!equipment) {
    return null;
  }

  const ualConfiguration = equipment.ual_id
    ? await fetchUalLoanConfiguration(equipment.ual_id)
    : null;
  const reglasPrestamo = {
    ...getUalPracticeLoanWindows(ualConfiguration),
    prestamoEquiposClase: ualConfiguration?.prestamo_equipos_clase !== false,
    prestamoEquiposInterno: ualConfiguration?.prestamo_equipos_interno !== false,
    prestamoEquiposExterno: ualConfiguration?.prestamo_equipos_externo !== false,
  };
  const configuredSchedules = await fetchEquipmentSchedules(equipmentId);
  const schedules = configuredSchedules.length
    ? configuredSchedules.map((schedule) => ({
        fecha:
          typeof schedule.fecha === 'string'
            ? schedule.fecha
            : schedule.fecha?.toISOString?.().split('T')[0],
        hora_inicio: String(schedule.hora_inicio || '').slice(0, 5),
        hora_fin: String(schedule.hora_fin || '').slice(0, 5),
        activo: schedule.activo,
      }))
    : generateDefaultEquipmentSchedules();

  const now = new Date();
  const todayKey = formatLocalDateKey(now);
  const upcomingSchedules = schedules.filter((schedule) => {
    if (!schedule.fecha) {
      return false;
    }

    if (schedule.fecha > todayKey) {
      return true;
    }

    if (schedule.fecha < todayKey) {
      return false;
    }

    const scheduleStart = parseBogotaDateTime(`${schedule.fecha}T${schedule.hora_inicio}`);
    return (
      scheduleStart &&
      now.getTime() <=
        scheduleStart.getTime() + reglasPrestamo.maxMinutosSolicitudDespuesInicio * 60 * 1000
    );
  });

  const requestsResult = await pool.query(
    `
      SELECT fecha_inicio, fecha_fin, estado
      FROM solicitud_prestamo
      WHERE equipo_id = $1
        AND estado IN ('pendiente', 'aprobado', 'activo')
        AND fecha_fin >= CURRENT_TIMESTAMP
      ORDER BY fecha_inicio ASC
    `,
    [equipmentId]
  );

  const busyIntervalsByDate = new Map();

  (requestsResult.rows || []).forEach((request) => {
    const startDate = new Date(request.fecha_inicio);
    const endDate = new Date(request.fecha_fin);
    const dateKey = formatLocalDateKey(startDate);

    if (!busyIntervalsByDate.has(dateKey)) {
      busyIntervalsByDate.set(dateKey, []);
    }

    busyIntervalsByDate.get(dateKey).push({
      hora_inicio: formatLocalTimeKey(startDate),
      hora_fin: formatLocalTimeKey(endDate),
      estado: request.estado,
    });
  });

  const horariosDisponibles = upcomingSchedules
    .filter((schedule) => schedule.fecha && schedule.hora_inicio && schedule.hora_fin)
    .map((schedule) => {
      const intervals = busyIntervalsByDate.get(schedule.fecha) || [];
      const hasConflict = intervals.some(
        (interval) =>
          schedule.hora_inicio < interval.hora_fin && schedule.hora_fin > interval.hora_inicio
      );
      const horaFinPrestamo = subtractMinutesFromTimeKey(
        schedule.hora_fin,
        reglasPrestamo.minutosAntesFinSegundoBloque
      );
      const scheduleStart = parseBogotaDateTime(`${schedule.fecha}T${schedule.hora_inicio}`);
      const permiteSolicitudLibre = scheduleStart && scheduleStart.getTime() > now.getTime();
      const permiteSolicitudClase =
        scheduleStart &&
        now.getTime() <=
          scheduleStart.getTime() + reglasPrestamo.maxMinutosSolicitudDespuesInicio * 60 * 1000;

      return {
        fecha: schedule.fecha,
        horaInicio: schedule.hora_inicio,
        horaFin: schedule.hora_fin,
        horaFinPrestamo,
        permiteSolicitudLibre: Boolean(permiteSolicitudLibre),
        permiteSolicitudClase: Boolean(permiteSolicitudClase),
        permitePrestamoClase:
          Boolean(horaFinPrestamo) && String(horaFinPrestamo) > String(schedule.hora_inicio),
        horaFinClase: horaFinPrestamo,
        disponible: !hasConflict,
      };
    });

  return {
    equipo: normalizeEquipmentForView(equipment),
    horariosDisponibles,
    busyIntervalsByDate,
    reglasPrestamo,
    usaHorariosConfigurados: configuredSchedules.length > 0,
  };
}

function findEquipmentSlotCoveringWindow(availability, date, startTime, endTime) {
  const matchingSlots = (availability.horariosDisponibles || [])
    .filter((slot) => slot.fecha === date && slot.horaInicio < endTime && slot.horaFin > startTime)
    .sort((left, right) => left.horaInicio.localeCompare(right.horaInicio));
  let coveredUntil = startTime;

  for (const slot of matchingSlots) {
    if (slot.horaInicio > coveredUntil || !slot.disponible) {
      return null;
    }

    if (slot.horaFin > coveredUntil) {
      coveredUntil = slot.horaFin;
    }
    if (coveredUntil >= endTime) {
      return slot;
    }
  }

  return null;
}

function hasEquipmentRequestConflict(availability, date, startTime, endTime) {
  const intervals = availability.busyIntervalsByDate?.get(date) || [];
  return intervals.some(
    (interval) => startTime < interval.hora_fin && endTime > interval.hora_inicio
  );
}

async function fetchInventoryItem(id) {
  const result = await pool.query(
    `
      SELECT
        id,
        serie,
        placa,
        nombre_bien,
        grupo_inventario,
        nivel_inventario,
        funcionario_doc,
        nombre_funcionario,
        fecha_registro,
        sede,
        dependencia,
        espacio_fisico,
        disponible_prestamo,
        fecha_creacion,
        fecha_modificacion
      FROM inventario
      WHERE id = $1
      LIMIT 1
    `,
    [id]
  );

  return result.rows[0] || null;
}

async function fetchEquipmentItem(id) {
  const result = await pool.query(
    `
      SELECT
        id,
        codigo,
        nombre,
        descripcion,
        especificaciones,
        categoria,
        laboratorio,
        facultad,
        area_conocimiento,
        estado,
        ubicacion,
        ubicacion_prestamo,
        fecha_creacion,
        fecha_modificacion,
        (
          SELECT inventario.laboratorio_ual_id
          FROM inventario
          WHERE inventario.id = equipo_catalogo.inventario_id
        ) AS ual_id
      FROM equipo_catalogo
      WHERE id = $1
      LIMIT 1
    `,
    [id]
  );

  return result.rows[0] || null;
}

async function fetchEquipmentSchedules(id) {
  const result = await pool.query(
    `
      SELECT
        id,
        fecha,
        hora_inicio,
        hora_fin,
        activo
      FROM horario_equipo
      WHERE equipo_id = $1
        AND activo = TRUE
      ORDER BY fecha ASC, hora_inicio ASC
    `,
    [id]
  );

  return result.rows || [];
}

async function replaceEquipmentSchedules(client, equipmentId, schedules) {
  await client.query('DELETE FROM horario_equipo WHERE equipo_id = $1', [equipmentId]);

  if (!schedules.length) {
    return;
  }

  for (const schedule of schedules) {
    await client.query(
      `
        INSERT INTO horario_equipo (
          equipo_id,
          fecha,
          hora_inicio,
          hora_fin,
          activo
        )
        VALUES ($1, $2::date, $3::time, $4::time, TRUE)
      `,
      [equipmentId, schedule.fecha, schedule.hora_inicio, schedule.hora_fin]
    );
  }
}

router.all(
  [
    '/inventario',
    '/inventario/crear',
    '/inventario/:id/editar',
    '/inventario/:id/eliminar',
    '/equipos/crear',
    '/equipos/:id/editar',
    '/equipos/:id/estado',
    '/equipos/:id/eliminar',
  ],
  function (req, res) {
    return res.redirect('/milab/inventarios/gestion_inventario');
  }
);

router.get('/equipos', function (req, res) {
  return res.redirect('/milab/inventarios/gestion_inventario?tipo_inventario=equipo_arka');
});

router.get('/inventario', requireInventarioAuthorized, async function (req, res) {
  try {
    const result = await pool.query(
      `
        SELECT
          id,
          serie,
          placa,
          nombre_bien,
          grupo_inventario,
          nivel_inventario,
          funcionario_doc,
          nombre_funcionario,
          fecha_registro,
          sede,
          dependencia,
          espacio_fisico,
          disponible_prestamo,
          fecha_creacion,
          fecha_modificacion
        FROM inventario
        ORDER BY fecha_creacion DESC NULLS LAST, id DESC
      `
    );

    return res.render('home/prestamos/inventario/index', {
      items: result.rows,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando inventario MiLab:', error);
    return res.render('home/prestamos/inventario/index', {
      items: [],
      successMessage: '',
      errorMessage: resolveDbErrorMessage(error, 'No fue posible cargar el inventario.'),
    });
  }
});

router.get('/hojas-vida', requireInventarioAuthorized, function (req, res) {
  return res.redirect('/milab/inventarios/hojas-vida');
});

router.get(/^\/hojas-vida(?:\/.*)?$/, requireInventarioAuthorized, function (req, res) {
  return res.redirect(
    req.originalUrl.replace('/milab/prestamos/hojas-vida', '/milab/inventarios/hojas-vida')
  );
});

router.get('/inventario/crear', requireInventarioAuthorized, function (req, res) {
  return res.render('home/prestamos/inventario/form', {
    item: {},
    isEdit: false,
    errorMessage: '',
  });
});

router.post('/inventario/crear', requireInventarioAuthorized, async function (req, res) {
  const payload = buildInventoryPayload(req.body);
  const validationError = validateInventoryPayload(payload);

  if (validationError) {
    return res.status(400).render('home/prestamos/inventario/form', {
      item: payload,
      isEdit: false,
      errorMessage: validationError,
    });
  }

  try {
    await pool.query(
      `
        INSERT INTO inventario (
          serie,
          placa,
          nombre_bien,
          grupo_inventario,
          nivel_inventario,
          funcionario_doc,
          nombre_funcionario,
          fecha_registro,
          sede,
          dependencia,
          espacio_fisico,
          disponible_prestamo
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, $12)
      `,
      [
        payload.serie,
        payload.placa,
        payload.nombre_bien,
        payload.grupo_inventario,
        payload.nivel_inventario,
        payload.funcionario_doc,
        payload.nombre_funcionario,
        payload.fecha_registro,
        payload.sede,
        payload.dependencia,
        payload.espacio_fisico,
        payload.disponible_prestamo,
      ]
    );

    return res.redirect('/milab/prestamos/inventario?success=Elemento creado correctamente');
  } catch (error) {
    console.error('Error creando inventario MiLab:', error);
    return res.status(500).render('home/prestamos/inventario/form', {
      item: payload,
      isEdit: false,
      errorMessage: resolveDbErrorMessage(error, 'No fue posible crear el elemento.'),
    });
  }
});

router.get('/inventario/:id/editar', requireInventarioAuthorized, async function (req, res) {
  if (!isValidInventoryId(req.params.id)) {
    return res.redirect('/milab/prestamos/inventario?error=El elemento no existe');
  }

  try {
    const item = await fetchInventoryItem(req.params.id);

    if (!item) {
      return res.redirect('/milab/prestamos/inventario?error=El elemento no existe');
    }

    return res.render('home/prestamos/inventario/form', {
      item,
      isEdit: true,
      errorMessage: '',
    });
  } catch (error) {
    console.error('Error cargando edicion de inventario MiLab:', error);
    return res.redirect(
      `/milab/prestamos/inventario?error=${encodeURIComponent(
        resolveDbErrorMessage(error, 'No fue posible cargar el elemento.')
      )}`
    );
  }
});

router.post('/inventario/:id/editar', requireInventarioAuthorized, async function (req, res) {
  if (!isValidInventoryId(req.params.id)) {
    return res.redirect('/milab/prestamos/inventario?error=El elemento no existe');
  }

  const payload = buildInventoryPayload(req.body);
  const validationError = validateInventoryPayload(payload);

  if (validationError) {
    return res.status(400).render('home/prestamos/inventario/form', {
      item: { ...payload, id: req.params.id },
      isEdit: true,
      errorMessage: validationError,
    });
  }

  try {
    const result = await pool.query(
      `
        UPDATE inventario
        SET
          serie = $1,
          placa = $2,
          nombre_bien = $3,
          grupo_inventario = $4,
          nivel_inventario = $5,
          funcionario_doc = $6,
          nombre_funcionario = $7,
          fecha_registro = $8::date,
          sede = $9,
          dependencia = $10,
          espacio_fisico = $11,
          disponible_prestamo = $12,
          fecha_modificacion = CURRENT_TIMESTAMP
        WHERE id = $13
      `,
      [
        payload.serie,
        payload.placa,
        payload.nombre_bien,
        payload.grupo_inventario,
        payload.nivel_inventario,
        payload.funcionario_doc,
        payload.nombre_funcionario,
        payload.fecha_registro,
        payload.sede,
        payload.dependencia,
        payload.espacio_fisico,
        payload.disponible_prestamo,
        req.params.id,
      ]
    );

    if (result.rowCount === 0) {
      return res.redirect('/milab/prestamos/inventario?error=El elemento no existe');
    }

    return res.redirect('/milab/prestamos/inventario?success=Elemento actualizado correctamente');
  } catch (error) {
    console.error('Error actualizando inventario MiLab:', error);
    return res.status(500).render('home/prestamos/inventario/form', {
      item: { ...payload, id: req.params.id },
      isEdit: true,
      errorMessage: resolveDbErrorMessage(error, 'No fue posible actualizar el elemento.'),
    });
  }
});

router.post('/inventario/:id/eliminar', requireInventarioAuthorized, async function (req, res) {
  if (!isValidInventoryId(req.params.id)) {
    return res.redirect('/milab/prestamos/inventario?error=El elemento no existe');
  }

  try {
    const result = await pool.query('DELETE FROM inventario WHERE id = $1', [req.params.id]);

    if (result.rowCount === 0) {
      return res.redirect('/milab/prestamos/inventario?error=El elemento no existe');
    }

    return res.redirect('/milab/prestamos/inventario?success=Elemento eliminado correctamente');
  } catch (error) {
    console.error('Error eliminando inventario MiLab:', error);
    return res.redirect(
      `/milab/prestamos/inventario?error=${encodeURIComponent(
        resolveDbErrorMessage(error, 'No fue posible eliminar el elemento.')
      )}`
    );
  }
});

router.get('/equipos', requireEquiposAuthorized, async function (req, res) {
  try {
    const result = await pool.query(
      `
        SELECT
          id,
          codigo,
          nombre,
          descripcion,
          especificaciones,
          categoria,
          laboratorio,
          facultad,
          area_conocimiento,
          estado,
          ubicacion,
          ubicacion_prestamo,
          fecha_creacion,
          fecha_modificacion
        FROM equipo_catalogo
        ORDER BY fecha_creacion DESC NULLS LAST, id DESC
      `
    );

    const items = result.rows || [];
    const equipmentIds = items.map((item) => item.id).filter(Boolean);
    const schedulesByEquipmentId = new Map();

    if (equipmentIds.length) {
      const scheduleResult = await pool.query(
        `
          SELECT
            equipo_id,
            fecha,
            hora_inicio,
            hora_fin
          FROM horario_equipo
          WHERE equipo_id = ANY($1::int[])
            AND activo = TRUE
          ORDER BY fecha ASC, hora_inicio ASC
        `,
        [equipmentIds]
      );

      (scheduleResult.rows || []).forEach((schedule) => {
        if (!schedulesByEquipmentId.has(schedule.equipo_id)) {
          schedulesByEquipmentId.set(schedule.equipo_id, []);
        }

        schedulesByEquipmentId.get(schedule.equipo_id).push(schedule);
      });
    }

    return res.render('home/prestamos/equipos/index', {
      items: items.map((item) =>
        normalizeEquipmentForView({
          ...item,
          horarios: schedulesByEquipmentId.get(item.id) || [],
        })
      ),
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando equipos MiLab:', error);
    return res.render('home/prestamos/equipos/index', {
      items: [],
      successMessage: '',
      errorMessage: resolveEquipmentDbErrorMessage(error, 'No fue posible cargar los equipos.'),
    });
  }
});

router.get('/equipos/crear', requireEquiposAuthorized, async function (req, res) {
  return renderEquipmentForm(req, res, {
    item: {
      estado: 'disponible',
      ubicacion_prestamo: { dentro: true, fuera: false },
      horarios: [],
    },
    isEdit: false,
    errorMessage: '',
  });
});

router.post('/equipos/crear', requireEquiposAuthorized, async function (req, res) {
  const payload = buildEquipmentPayload(req.body);
  const schedules = parseScheduleEntries(req.body);
  const validationError = validateEquipmentPayload(payload);
  const scheduleValidationError = validateSchedules(schedules);

  if (validationError) {
    return renderEquipmentForm(req, res, {
      statusCode: 400,
      item: { ...payload, horarios: schedules },
      isEdit: false,
      errorMessage: validationError,
    });
  }

  if (scheduleValidationError) {
    return renderEquipmentForm(req, res, {
      statusCode: 400,
      item: { ...payload, horarios: schedules },
      isEdit: false,
      errorMessage: scheduleValidationError,
    });
  }

  try {
    const codigo = payload.codigo || generateEquipmentCode();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const inventoryResult = await client.query(
        `
          INSERT INTO inventario (
            nombre_bien,
            espacio_fisico,
            disponible_prestamo,
            tipo_inventario,
            laboratorio_ual_id,
            estado_aprobacion,
            modo_control,
            atributos
          )
          VALUES (
            $1,
            NULLIF($2, ''),
            TRUE,
            'legado',
            (
              SELECT MIN(ual_id)
              FROM ual
              WHERE UPPER(BTRIM(nombre)) = UPPER(BTRIM($3))
              HAVING COUNT(*) = 1
            ),
            'aprobado',
            'individual',
            $4::jsonb
          )
          RETURNING id
        `,
        [
          payload.nombre,
          payload.ubicacion,
          payload.laboratorio,
          JSON.stringify(buildEquipmentInventoryAttributes(payload, codigo)),
        ]
      );
      const inventoryId = inventoryResult.rows[0]?.id;
      if (!inventoryId) {
        throw new Error('No fue posible guardar el registro canónico del equipo.');
      }

      const createResult = await client.query(
        `
          INSERT INTO equipo (inventario_id, estado, ubicacion_prestamo)
          VALUES ($1, $2, $3::jsonb)
          RETURNING id
        `,
        [inventoryId, payload.estado, JSON.stringify(payload.ubicacion_prestamo)]
      );
      const equipmentId = createResult.rows[0]?.id;
      if (!equipmentId) {
        throw new Error('No fue posible crear el registro operativo del equipo.');
      }

      await replaceEquipmentSchedules(client, equipmentId, schedules);
      await replaceEquipoCapacitacionAsociada(client, equipmentId, payload);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    return res.redirect('/milab/prestamos/equipos?success=Equipo creado correctamente');
  } catch (error) {
    console.error('Error creando equipo MiLab:', error);
    return renderEquipmentForm(req, res, {
      statusCode: 500,
      item: { ...payload, horarios: schedules },
      isEdit: false,
      errorMessage: resolveEquipmentDbErrorMessage(error, 'No fue posible crear el equipo.'),
    });
  }
});

router.get('/equipos/:id/editar', requireEquiposAuthorized, async function (req, res) {
  if (!isValidEquipmentId(req.params.id)) {
    return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
  }

  try {
    const item = await fetchEquipmentItem(req.params.id);
    const schedules = await fetchEquipmentSchedules(req.params.id);

    if (!item) {
      return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
    }

    return renderEquipmentForm(req, res, {
      item: { ...item, horarios: schedules },
      isEdit: true,
      errorMessage: '',
    });
  } catch (error) {
    console.error('Error cargando edicion de equipo MiLab:', error);
    return res.redirect(
      `/milab/prestamos/equipos?error=${encodeURIComponent(
        resolveEquipmentDbErrorMessage(error, 'No fue posible cargar el equipo.')
      )}`
    );
  }
});

router.post('/equipos/:id/editar', requireEquiposAuthorized, async function (req, res) {
  if (!isValidEquipmentId(req.params.id)) {
    return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
  }

  const payload = buildEquipmentPayload(req.body);
  const schedules = parseScheduleEntries(req.body);
  const validationError = validateEquipmentPayload(payload);
  const scheduleValidationError = validateSchedules(schedules);

  if (validationError) {
    return renderEquipmentForm(req, res, {
      statusCode: 400,
      item: { ...payload, id: req.params.id, horarios: schedules },
      isEdit: true,
      errorMessage: validationError,
    });
  }

  if (scheduleValidationError) {
    return renderEquipmentForm(req, res, {
      statusCode: 400,
      item: { ...payload, id: req.params.id, horarios: schedules },
      isEdit: true,
      errorMessage: scheduleValidationError,
    });
  }

  try {
    const client = await pool.connect();
    let result = { rowCount: 0 };

    try {
      await client.query('BEGIN');
      const equipmentResult = await client.query(
        `
          SELECT
            e.id,
            e.inventario_id,
            i.tipo_inventario,
            CASE
              WHEN i.tipo_inventario = 'equipo_arka' THEN i.placa
              ELSE COALESCE(NULLIF(i.atributos->>'codigoEquipo', ''), i.placa)
            END AS codigo
          FROM equipo e
          JOIN inventario i ON i.id = e.inventario_id
          WHERE e.id = $1
          FOR UPDATE OF e, i
        `,
        [req.params.id]
      );
      const equipment = equipmentResult.rows[0];

      if (equipment) {
        const attributes = buildEquipmentInventoryAttributes(
          payload,
          equipment.tipo_inventario === 'equipo_arka' ? null : equipment.codigo
        );
        result = await client.query(
          `
          UPDATE inventario i
          SET
            nombre_bien = $1,
            espacio_fisico = NULLIF($2, ''),
            laboratorio_ual_id = (
              SELECT MIN(ual_id)
              FROM ual
              WHERE UPPER(BTRIM(nombre)) = UPPER(BTRIM($3))
              HAVING COUNT(*) = 1
            ),
            atributos = (
              CASE
                WHEN i.tipo_inventario = 'equipo_arka'
                THEN COALESCE(i.atributos, '{}'::jsonb) - 'codigoEquipo'
                ELSE COALESCE(i.atributos, '{}'::jsonb)
              END
            ) || $4::jsonb,
            fecha_modificacion = CURRENT_TIMESTAMP
          WHERE i.id = $5
        `,
          [
            payload.nombre,
            payload.ubicacion,
            payload.laboratorio,
            JSON.stringify(attributes),
            equipment.inventario_id,
          ]
        );

        if (result.rowCount > 0) {
          await client.query(
            `
            UPDATE equipo
            SET estado = $1,
                ubicacion_prestamo = $2::jsonb,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $3
          `,
            [payload.estado, JSON.stringify(payload.ubicacion_prestamo), equipment.id]
          );
          await replaceEquipmentSchedules(client, req.params.id, schedules);
          await replaceEquipoCapacitacionAsociada(client, req.params.id, payload);
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    if (result.rowCount === 0) {
      return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
    }

    return res.redirect('/milab/prestamos/equipos?success=Equipo actualizado correctamente');
  } catch (error) {
    console.error('Error actualizando equipo MiLab:', error);
    return renderEquipmentForm(req, res, {
      statusCode: 500,
      item: { ...payload, id: req.params.id, horarios: schedules },
      isEdit: true,
      errorMessage: resolveEquipmentDbErrorMessage(error, 'No fue posible actualizar el equipo.'),
    });
  }
});

router.post('/equipos/:id/estado', requireEquiposAuthorized, async function (req, res) {
  if (!isValidEquipmentId(req.params.id)) {
    return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
  }

  const newState = sanitizeText(req.body.estado);

  if (!['disponible', 'prestado', 'mantenimiento', 'fuera_servicio'].includes(newState)) {
    return res.redirect('/milab/prestamos/equipos?error=El estado seleccionado no es valido');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const equipmentResult = await client.query(
      `
        SELECT id, codigo, nombre, facultad, laboratorio, estado
        FROM equipo_catalogo
        WHERE id = $1
        LIMIT 1
      `,
      [req.params.id]
    );

    const equipment = equipmentResult.rows[0];
    if (!equipment) {
      await client.query('ROLLBACK');
      return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
    }

    await client.query(
      `
        UPDATE equipo
        SET estado = $1,
            fecha_modificacion = CURRENT_TIMESTAMP
        WHERE id = $2
      `,
      [newState, equipment.id]
    );

    await client.query('COMMIT');

    return res.redirect(
      '/milab/prestamos/equipos?success=Estado del equipo actualizado correctamente'
    );
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error actualizando estado de equipo MiLab:', error);
    return res.redirect(
      `/milab/prestamos/equipos?error=${encodeURIComponent(
        resolveEquipmentDbErrorMessage(error, 'No fue posible actualizar el estado del equipo.')
      )}`
    );
  } finally {
    client.release();
  }
});

router.post('/equipos/:id/eliminar', requireEquiposAuthorized, async function (req, res) {
  if (!isValidEquipmentId(req.params.id)) {
    return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
  }

  try {
    const result = await pool.query(
      `
        UPDATE inventario i
        SET activo = FALSE,
            fecha_modificacion = CURRENT_TIMESTAMP
        FROM equipo e
        WHERE e.id = $1
          AND i.id = e.inventario_id
        RETURNING e.id
      `,
      [req.params.id]
    );

    if (result.rowCount === 0) {
      return res.redirect('/milab/prestamos/equipos?error=El equipo no existe');
    }

    return res.redirect('/milab/prestamos/equipos?success=Equipo archivado correctamente');
  } catch (error) {
    console.error('Error archivando equipo MiLab:', error);
    return res.redirect(
      `/milab/prestamos/equipos?error=${encodeURIComponent(
        resolveEquipmentDbErrorMessage(error, 'No fue posible eliminar el equipo.')
      )}`
    );
  }
});

router.get('/solicitar', requireSolicitudesAuthorized, async function (req, res) {
  const selectedFacultad = sanitizeText(req.query.facultad);
  const selectedLaboratorio = sanitizeText(req.query.laboratorio);
  const autoConsultar = toBoolean(req.query.auto_consultar);
  const isQrRequest = sanitizeText(req.query.origen) === 'by_request';
  const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
  const esEstudiante = roles.includes('estudiante');
  if (isQrRequest && esEstudiante) {
    const params = new URLSearchParams({ origen: 'by_request' });
    const ualCode = sanitizeText(req.query.ual);
    if (ualCode) {
      params.set('ual', ualCode);
    } else {
      params.set('facultad', selectedFacultad);
      params.set('laboratorio', selectedLaboratorio);
    }
    return res.redirect(`/milab/prestamos?${params.toString()}`);
  }

  let estadoSanciones = { total: 0, bloqueaReciboPago: false };
  let estadoSancionesResuelto = !esEstudiante;
  try {
    const usuario = await fetchSessionUsuario(req);
    if (esEstudiante) {
      if (!usuario) {
        throw new Error('No fue posible identificar al estudiante para verificar sus sanciones.');
      }
      estadoSanciones = await fetchStudentSanctionsStatus(usuario.id);
      estadoSancionesResuelto = true;
    }
    const sancionesActivas = estadoSanciones.total;
    if (isQrRequest && selectedFacultad && selectedLaboratorio) {
      const options = await fetchByRequestLoanOptions(selectedFacultad, selectedLaboratorio, roles);

      return res.render('home/prestamos/solicitudes/solicitar-opciones', {
        ...options,
        sancionesActivas,
        bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
        errorMessage: options.laboratorioActivo
          ? ''
          : 'Este laboratorio no tiene los prestamos activos o ya no esta disponible.',
      });
    }

    return res.render('home/prestamos/solicitudes/solicitar', {
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
      sancionesActivas,
      selectedFacultad,
      selectedLaboratorio,
      autoConsultar,
      bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
      esSolicitudQr: isQrRequest,
      bloqueoBusquedaPorError: false,
    });
  } catch (error) {
    console.error('Error cargando formulario de solicitudes MiLab:', error);
    if (isQrRequest && selectedFacultad && selectedLaboratorio) {
      return res.render('home/prestamos/solicitudes/solicitar-opciones', {
        facultad: selectedFacultad,
        laboratorio: selectedLaboratorio,
        solicitudOpciones: [],
        sancionesActivas: estadoSanciones.total,
        bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
        errorMessage: 'No fue posible cargar las modalidades de solicitud. Intenta nuevamente.',
      });
    }

    return res.render('home/prestamos/solicitudes/solicitar', {
      successMessage: '',
      errorMessage: estadoSancionesResuelto
        ? 'No fue posible cargar el formulario de solicitudes.'
        : 'No fue posible verificar tus sanciones. Intenta nuevamente más tarde.',
      sancionesActivas: estadoSanciones.total,
      selectedFacultad,
      selectedLaboratorio,
      autoConsultar: false,
      bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
      esSolicitudQr: isQrRequest,
      bloqueoBusquedaPorError: !estadoSancionesResuelto,
    });
  }
});

router.get('/solicitar/consultar', requireSolicitudesAuthorized, async function (req, res) {
  const facultad = sanitizeText(req.query.facultad);
  const laboratorio = sanitizeText(req.query.laboratorio);
  const requestedTipoPrestamo = sanitizeText(req.query.tipo_prestamo);
  const tipoPrestamoInicial = ['libre', 'clase'].includes(requestedTipoPrestamo)
    ? requestedTipoPrestamo
    : '';
  const requestedAmbitoPrestamo = sanitizeText(req.query.ambito_prestamo);
  const ambitoPrestamoInicial = ['interno', 'externo'].includes(requestedAmbitoPrestamo)
    ? requestedAmbitoPrestamo
    : tipoPrestamoInicial === 'clase'
      ? 'interno'
      : '';

  if (!facultad || !laboratorio) {
    return res.redirect(
      '/milab/prestamos/solicitar?error=Debes seleccionar una facultad y un laboratorio.'
    );
  }

  try {
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const isQrRequest = sanitizeText(req.query.origen) === 'by_request';
    let estadoSanciones = { total: 0, bloqueaReciboPago: false };
    if (roles.includes('estudiante') && !isQrRequest) {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario) {
        return res.redirect(
          `/milab/prestamos/solicitar?error=${encodeURIComponent(
            'No fue posible verificar tus sanciones. Intenta nuevamente más tarde.'
          )}`
        );
      }
      estadoSanciones = await fetchStudentSanctionsStatus(usuario.id);
      if (estadoSanciones.bloqueaReciboPago) {
        return res.redirect(
          `/milab/prestamos/solicitar?error=${encodeURIComponent(
            'Tienes una sancion activa con bloqueo de recibo de pago. No puedes buscar laboratorios.'
          )}`
        );
      }
    }

    if (!isQrRequest) {
      const options = await fetchByRequestLoanOptions(facultad, laboratorio, roles);
      return res.render('home/prestamos/solicitudes/solicitar-opciones', {
        ...options,
        sancionesActivas: estadoSanciones.total,
        bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
        errorMessage: options.laboratorioActivo
          ? ''
          : 'Este laboratorio no tiene los préstamos activos o ya no está disponible.',
      });
    }

    const ualContext = await fetchUalLoanConfigurationByNames(facultad, laboratorio);
    const ualId = ualContext?.ualId;
    const ualConfiguration = ualContext?.configuration;
    const configuracionPrestamo = {
      prestamoEquiposClase: ualConfiguration?.prestamo_equipos_clase !== false,
      prestamoEquiposInterno: ualConfiguration?.prestamo_equipos_interno !== false,
      prestamoEquiposExterno: ualConfiguration?.prestamo_equipos_externo !== false,
    };

    const equipmentLoanOptions = [];
    const buildEquipmentLoanUrl = function (tipoPrestamo, ambitoPrestamo = '') {
      const params = new URLSearchParams({
        facultad,
        laboratorio,
        tipo_prestamo: tipoPrestamo,
        origen: 'by_request',
      });
      if (ambitoPrestamo) params.set('ambito_prestamo', ambitoPrestamo);
      return `/milab/prestamos/solicitar/consultar?${params.toString()}`;
    };

    if (configuracionPrestamo.prestamoEquiposClase) {
      equipmentLoanOptions.push({
        titulo: 'Préstamo de equipos en clase',
        descripcion: 'Solicita equipos para desarrollar actividades asociadas a una clase.',
        tono: 'equipos-clase',
        imagen: '/milab/public/img/prestamo-clase.svg',
        accion: 'Iniciar solicitud',
        href: buildEquipmentLoanUrl('clase', 'interno'),
      });
    }
    if (configuracionPrestamo.prestamoEquiposInterno) {
      equipmentLoanOptions.push({
        titulo: 'Préstamo de equipos interno',
        descripcion: 'Utiliza los equipos dentro de las instalaciones de la Universidad.',
        tono: 'equipos-interno',
        imagen: '/milab/public/img/prestamo-interno.svg',
        accion: 'Iniciar solicitud',
        href: buildEquipmentLoanUrl('libre', 'interno'),
      });
    }
    if (configuracionPrestamo.prestamoEquiposExterno) {
      equipmentLoanOptions.push({
        titulo: 'Préstamo de equipos externo',
        descripcion: 'Solicita equipos para utilizarlos fuera de la Universidad.',
        tono: 'equipos-externo',
        imagen: '/milab/public/img/prestamo-externo.svg',
        accion: 'Iniciar solicitud',
        href: buildEquipmentLoanUrl('libre', 'externo'),
      });
    }

    const renderEquipmentLoanOptions = function (errorMessage = '') {
      const backParams = new URLSearchParams({ facultad, laboratorio });
      return res.render('home/prestamos/solicitudes/solicitar-opciones', {
        facultad,
        laboratorio,
        solicitudOpciones: equipmentLoanOptions,
        equiposModeSelection: true,
        volverHref: `/milab/prestamos/solicitar/consultar?${backParams.toString()}`,
        sancionesActivas: estadoSanciones.total,
        bloqueoReciboPago: estadoSanciones.bloqueaReciboPago,
        errorMessage,
      });
    };

    if (!ualId) {
      return renderEquipmentLoanOptions(
        'No fue posible identificar la UAL seleccionada. Vuelve a consultar el laboratorio.'
      );
    }

    if (!tipoPrestamoInicial || (tipoPrestamoInicial === 'libre' && !ambitoPrestamoInicial)) {
      return renderEquipmentLoanOptions();
    }
    const selectedModeEnabled =
      tipoPrestamoInicial === 'clase'
        ? configuracionPrestamo.prestamoEquiposClase && ambitoPrestamoInicial === 'interno'
        : ambitoPrestamoInicial === 'interno'
          ? configuracionPrestamo.prestamoEquiposInterno
          : configuracionPrestamo.prestamoEquiposExterno;
    if (!selectedModeEnabled) {
      return renderEquipmentLoanOptions(
        'La modalidad seleccionada ya no está habilitada para este laboratorio.'
      );
    }

    const equiposRegistrados = await fetchPrestamoEquipos(ualId);
    const equipos = equiposRegistrados.filter((equipo) => {
      const ubicacionesPermitidas = equipo.ubicacion_prestamo || {};
      if (ambitoPrestamoInicial === 'interno') {
        return (
          (tipoPrestamoInicial === 'clase'
            ? configuracionPrestamo.prestamoEquiposClase
            : configuracionPrestamo.prestamoEquiposInterno) &&
          ubicacionesPermitidas.dentro !== false
        );
      }
      if (ambitoPrestamoInicial === 'externo') {
        return configuracionPrestamo.prestamoEquiposExterno && Boolean(ubicacionesPermitidas.fuera);
      }
      return (
        (configuracionPrestamo.prestamoEquiposInterno && ubicacionesPermitidas.dentro !== false) ||
        (configuracionPrestamo.prestamoEquiposExterno && Boolean(ubicacionesPermitidas.fuera))
      );
    });
    const classWeek =
      tipoPrestamoInicial === 'clase' ? await fetchClassSchedulesForWeek(ualId) : null;
    const complementarios =
      tipoPrestamoInicial === 'clase' ||
      (tipoPrestamoInicial === 'libre' && ['interno', 'externo'].includes(ambitoPrestamoInicial))
        ? await fetchComplementaryLoanReferences(
            ualId,
            equipos.map((equipo) => Number(equipo.inventario_id)).filter(Number.isInteger)
          )
        : [];
    return res.render('home/prestamos/solicitudes/equipos-disponibles', {
      ualId,
      equipos,
      complementarios,
      classSchedules: classWeek?.schedules || [],
      classWeekStart: classWeek?.start || '',
      classWeekEnd: classWeek?.end || '',
      facultad,
      laboratorio,
      tipoPrestamoInicial,
      ambitoPrestamoInicial,
      configuracionPrestamo,
      classLoanWindows: getUalPracticeLoanWindows(ualConfiguration),
      opcionesEquiposHabilitadas:
        tipoPrestamoInicial === 'clase'
          ? configuracionPrestamo.prestamoEquiposClase
          : ambitoPrestamoInicial === 'interno'
            ? configuracionPrestamo.prestamoEquiposInterno
            : configuracionPrestamo.prestamoEquiposExterno,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error consultando equipos disponibles MiLab:', error);
    return res.redirect(
      `/milab/prestamos/solicitar?error=${encodeURIComponent(
        resolveLoanDbErrorMessage(error, 'No fue posible consultar los equipos disponibles.')
      )}`
    );
  }
});

router.get('/api/facultades', requireSolicitudesAuthorized, async function (req, res) {
  try {
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    if (roles.includes('estudiante')) {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario) {
        return res.status(401).json({
          success: false,
          facultades: [],
          message: 'No fue posible identificar al estudiante para verificar sus sanciones.',
        });
      }
      const estadoSanciones = await fetchStudentSanctionsStatus(usuario.id);
      if (estadoSanciones.bloqueaReciboPago) {
        return res.status(403).json({
          success: false,
          facultades: [],
          bloqueo_recibo_pago: true,
          message:
            'Tienes una sancion activa con bloqueo de recibo de pago. No puedes buscar laboratorios.',
        });
      }
    }

    const facultades = await fetchPrestamoFacultades();
    return res.json({ success: true, facultades });
  } catch (error) {
    console.error('Error consultando facultades para prestamos MiLab:', error);
    return res.status(500).json({
      success: false,
      message: 'No fue posible cargar las facultades.',
    });
  }
});

router.get('/api/laboratorios/:facultad', requireSolicitudesAuthorized, async function (req, res) {
  const facultad = sanitizeText(req.params.facultad);

  if (!facultad) {
    return res.status(400).json({
      success: false,
      message: 'La facultad es obligatoria.',
    });
  }

  try {
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    if (roles.includes('estudiante')) {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario) {
        return res.status(401).json({
          success: false,
          laboratorios: [],
          message: 'No fue posible identificar al estudiante para verificar sus sanciones.',
        });
      }
      const estadoSanciones = await fetchStudentSanctionsStatus(usuario.id);
      if (estadoSanciones.bloqueaReciboPago) {
        return res.status(403).json({
          success: false,
          laboratorios: [],
          bloqueo_recibo_pago: true,
          message:
            'Tienes una sancion activa con bloqueo de recibo de pago. No puedes buscar laboratorios.',
        });
      }
    }

    const laboratorios = await fetchPrestamoLaboratorios(facultad);
    return res.json({ success: true, laboratorios });
  } catch (error) {
    console.error('Error consultando laboratorios para prestamos MiLab:', error);
    return res.status(500).json({
      success: false,
      message: 'No fue posible cargar los laboratorios.',
    });
  }
});

router.get(
  '/api/equipos/:id/validacion-capacitacion',
  requireSolicitudesAuthorized,
  async function (req, res) {
    if (!isValidEquipmentId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'El equipo seleccionado no es valido.',
      });
    }
    try {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario) {
        return res.status(401).json({
          success: false,
          message: 'No fue posible identificar al usuario autenticado.',
        });
      }
      const cursosTodos = await getCursosActivosDeEquipo(pool, req.params.id);
      const onErrorTecnico = async function (msg) {
        await registerPrestamosAuditEntry({
          req,
          accion: 'error tecnico validacion capacitacion equipo (precheck)',
          persona: `equipo=${req.params.id} | usuario=${usuario.id} | ${msg}`,
        });
      };
      try {
        await validarCertificacionesParaReserva({
          pool,
          usuario,
          idEquipo: req.params.id,
          onErrorTecnico,
        });
        return res.json({
          success: true,
          permitir: true,
          cursos_requeridos: cursosTodos,
          cursos_completados: cursosTodos,
          cursos_pendientes: [],
          error_tecnico: false,
        });
      } catch (bloqueo) {
        const cert = bloqueo?.bloqueoCert || null;
        if (cert?.tipo === 'pendientes') {
          return res.status(403).json({
            success: false,
            permitir: false,
            cursos_requeridos: cursosTodos,
            cursos_pendientes: cert.cursos,
            error_tecnico: false,
            bloqueo_cert: cert,
            message: cert.mensaje,
          });
        }
        if (cert?.tipo === 'error_tecnico') {
          return res.status(503).json({
            success: false,
            permitir: false,
            cursos_requeridos: cursosTodos,
            cursos_pendientes: [],
            error_tecnico: true,
            bloqueo_cert: cert,
            message: cert.mensaje,
          });
        }
        throw bloqueo;
      }
    } catch (error) {
      console.error('Error validando capacitacion de equipo MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible validar la capacitacion requerida para este equipo.'
        ),
      });
    }
  }
);

router.get(
  '/api/equipos/:id/disponibilidad',
  requireSolicitudesAuthorized,
  async function (req, res) {
    if (!isValidEquipmentId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'El equipo seleccionado no es valido.',
      });
    }

    try {
      const disponibilidad = await buildEquipmentLoanAvailability(req.params.id);

      if (!disponibilidad) {
        return res.status(404).json({
          success: false,
          message: 'El equipo no existe.',
        });
      }
      if (String(disponibilidad.equipo.estado || '').toLowerCase() !== 'disponible') {
        return res.status(409).json({
          success: false,
          message: 'El equipo no está disponible para nuevas solicitudes de préstamo.',
        });
      }

      return res.json({
        success: true,
        disponibilidad: {
          equipo: disponibilidad.equipo,
          horariosDisponibles: disponibilidad.horariosDisponibles,
          reglasPrestamo: disponibilidad.reglasPrestamo,
          mensaje: disponibilidad.usaHorariosConfigurados
            ? 'Se encontraron horarios configurados para este equipo.'
            : 'El equipo no tiene horarios configurados, se muestran franjas sugeridas por defecto.',
        },
      });
    } catch (error) {
      console.error('Error consultando disponibilidad de equipo MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible consultar la disponibilidad.'),
      });
    }
  }
);

/**
 * CA06/CA07: determina si un equipo tiene al menos un mantenimiento en
 * ejecucion, en cuyo caso el activo no puede prestarse.
 */
async function equipoBloqueadoPorMantenimiento(cliente, equipoId) {
  const result = await cliente.query(
    `
      SELECT 1
      FROM mantenimiento
      WHERE equipo_id = $1 AND activo = TRUE AND estado = 'EN_EJECUCION'
      LIMIT 1
    `,
    [equipoId]
  );
  return result.rows.length > 0;
}

async function transferComplementaryInventoryUnit(
  client,
  inventoryId,
  fromLocation,
  toLocation,
  balance
) {
  const sourceResult = await client.query(
    `
      SELECT grado, unidad
      FROM inventario_existencia
      WHERE inventario_id = $1
        AND ubicacion = $2
        AND cantidad >= 1
        AND ($3::text IS NULL OR grado = $3)
        AND ($4::text IS NULL OR unidad = $4)
      ORDER BY grado, id
      LIMIT 1
      FOR UPDATE
    `,
    [inventoryId, fromLocation, balance?.grado || null, balance?.unidad || null]
  );
  const source = sourceResult.rows[0];
  if (!source) return null;

  const updateResult = await client.query(
    `
      UPDATE inventario_existencia
      SET cantidad = cantidad - 1
      WHERE inventario_id = $1
        AND grado = $2
        AND ubicacion = $3
        AND unidad = $4
        AND cantidad >= 1
      RETURNING cantidad
    `,
    [inventoryId, source.grado, fromLocation, source.unidad]
  );
  if (!updateResult.rows.length) return null;

  await client.query(
    `
      INSERT INTO inventario_existencia (
        inventario_id, grado, ubicacion, cantidad, unidad
      )
      VALUES ($1, $2, $3, 1, $4)
      ON CONFLICT (inventario_id, grado, ubicacion)
      DO UPDATE SET cantidad = inventario_existencia.cantidad + 1
    `,
    [inventoryId, source.grado, toLocation, source.unidad]
  );

  return { grado: source.grado, unidad: source.unidad };
}

const MENSAJE_EQUIPO_EN_MANTENIMIENTO =
  'Equipo no disponible para préstamo. El activo tiene un mantenimiento en ejecución.';
const PENDING_GROUPED_LOAN_START = '9999-12-31T00:00';
const PENDING_GROUPED_LOAN_END = '9999-12-31T00:01';

router.post('/solicitudes/crear', requireSolicitudesAuthorized, async function (req, res) {
  const payload = buildLoanRequestPayload(req.body);
  payload.tipo_prestamo = String(payload.tipo_prestamo || '').toLowerCase();
  const isGroupedClassRequest =
    payload.tipo_prestamo === 'clase' && Boolean(payload.horario_sala_id);
  const isGroupedInternalRequest =
    payload.tipo_prestamo === 'libre' &&
    payload.ambito_prestamo === 'interno' &&
    payload.solicitud_agrupada;
  const isGroupedExternalRequest =
    payload.tipo_prestamo === 'libre' &&
    payload.ambito_prestamo === 'externo' &&
    payload.solicitud_agrupada;
  const isDeferredScheduleGroupRequest = isGroupedInternalRequest || isGroupedExternalRequest;
  const isGroupedLoanRequest = isGroupedClassRequest || isDeferredScheduleGroupRequest;
  if (payload.tipo_prestamo === 'clase' && !isGroupedClassRequest) {
    return res.status(400).json({
      success: false,
      message: 'Selecciona una clase programada y los equipos para crear la solicitud agrupada.',
    });
  }
  if (isGroupedLoanRequest) {
    const equipmentIds = payload.equipo_ids;
    const complementaryIds = payload.inventario_complementario_ids;
    if (
      (isGroupedClassRequest && !/^\d+$/.test(payload.horario_sala_id)) ||
      (equipmentIds.length < 1 && complementaryIds.length < 1) ||
      equipmentIds.length > 20 ||
      equipmentIds.some((id) => !/^\d+$/.test(id)) ||
      new Set(equipmentIds).size !== equipmentIds.length ||
      complementaryIds.length > 100 ||
      complementaryIds.some((id) => !/^\d+$/.test(id)) ||
      new Set(complementaryIds).size !== complementaryIds.length
    ) {
      return res.status(400).json({
        success: false,
        message: 'Los elementos seleccionados no tienen un formato válido.',
      });
    }
    if (!payload.acepta_reglamento) {
      return res.status(400).json({
        success: false,
        message: 'Debes aceptar el reglamento de préstamos antes de enviar la solicitud.',
      });
    }
    if (isGroupedExternalRequest) {
      const { correo_personal, direccion, barrio, celular } = payload.contacto_externo;
      if (
        !correo_personal ||
        correo_personal.length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo_personal) ||
        !direccion ||
        direccion.length > 300 ||
        !barrio ||
        barrio.length > 120 ||
        !celular ||
        celular.length > 20 ||
        !/^\+?[\d\s().-]{7,20}$/.test(celular)
      ) {
        return res.status(400).json({
          success: false,
          message:
            'Para el préstamo externo ingresa un correo personal válido, dirección, barrio y celular.',
        });
      }
    }
    payload.equipo_id = equipmentIds[0] || '';
    payload.ambito_prestamo = isGroupedExternalRequest ? 'externo' : 'interno';
    if (isDeferredScheduleGroupRequest) {
      payload.fecha_inicio = PENDING_GROUPED_LOAN_START;
      payload.fecha_fin = PENDING_GROUPED_LOAN_END;
    }
  }
  const validationError = isGroupedClassRequest ? '' : validateLoanRequestPayload(payload);

  if (validationError) {
    return res.status(400).json({
      success: false,
      message: validationError,
    });
  }

  try {
    if (!isGroupedClassRequest && !isDeferredScheduleGroupRequest) {
      const holiday = await findColombianHoliday(payload.fecha_inicio.slice(0, 10));
      if (holiday) {
        return res.status(400).json({
          success: false,
          message: `No se admiten solicitudes en el festivo nacional ${holiday.nombre}.`,
        });
      }
    }

    const usuario = await fetchSessionUsuario(req);

    if (!usuario) {
      return res.status(401).json({
        success: false,
        message: 'No fue posible identificar al usuario autenticado.',
      });
    }

    const sancionesActivas = await fetchActiveSanctionsCount(usuario.id);
    if (sancionesActivas > 0) {
      return res.status(400).json({
        success: false,
        message: 'Tienes sanciones activas y no puedes solicitar equipos por ahora.',
      });
    }

    const onErrorTecnicoAudit = async function (equipmentId, msg) {
      try {
        await registerPrestamosAuditEntry({
          req,
          accion: 'error tecnico validacion capacitacion equipo (crear solicitud)',
          persona: `equipo=${equipmentId} | usuario=${usuario.id} | ${msg}`,
        });
      } catch {
        /* no-op */
      }
    };
    const certificationEquipmentIds = isGroupedLoanRequest
      ? payload.equipo_ids
      : [payload.equipo_id];
    for (const certificationEquipmentId of certificationEquipmentIds) {
      try {
        await validarCertificacionesParaReserva({
          pool,
          usuario,
          idEquipo: certificationEquipmentId,
          onErrorTecnico: (message) => onErrorTecnicoAudit(certificationEquipmentId, message),
        });
      } catch (bloqueo) {
        const cert = bloqueo?.bloqueoCert || null;
        if (cert?.tipo === 'pendientes') {
          return res.status(403).json({
            success: false,
            message: cert.mensaje,
            bloqueo_cert: {
              tipo: 'pendientes',
              cursos_pendientes: cert.cursos,
              cursos_todos: cert.cursos_todos,
            },
          });
        }
        if (cert?.tipo === 'error_tecnico') {
          return res.status(503).json({
            success: false,
            message: cert.mensaje,
            bloqueo_cert: {
              tipo: 'error_tecnico',
              cursos_requeridos: cert.cursos,
              causas: cert.causas || [],
            },
          });
        }
        throw bloqueo;
      }
    }

    const disponibilidad = payload.equipo_id
      ? await buildEquipmentLoanAvailability(payload.equipo_id)
      : null;

    if (payload.equipo_id && !disponibilidad) {
      return res.status(404).json({
        success: false,
        message: 'El equipo no existe.',
      });
    }
    if (
      disponibilidad &&
      String(disponibilidad.equipo.estado || '').toLowerCase() !== 'disponible'
    ) {
      return res.status(409).json({
        success: false,
        message: 'El equipo no está disponible para nuevas solicitudes de préstamo.',
      });
    }

    let selectedSlot = null;
    let classSchedule = null;
    let groupedEquipment = [];
    let complementaryReferences = [];
    let selectedGroupedSlot = null;
    let groupedLaboratory = null;
    if (isGroupedLoanRequest) {
      const ualId = Number(disponibilidad?.equipo.ual_id || payload.ual_id);
      if (!Number.isInteger(ualId) || ualId < 1) {
        return res.status(409).json({
          success: false,
          message: 'No fue posible identificar el laboratorio de los elementos seleccionados.',
        });
      }
      const laboratoryResult = await pool.query(
        `
          SELECT u.ual_id, u.nombre AS laboratorio, f.nombre AS facultad
          FROM ual u
          LEFT JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = u.facultad_id
          WHERE u.ual_id = $1
          LIMIT 1
        `,
        [ualId]
      );
      groupedLaboratory = laboratoryResult.rows[0];
      if (!groupedLaboratory) {
        return res.status(409).json({
          success: false,
          message: 'No fue posible identificar el laboratorio de los elementos seleccionados.',
        });
      }
      if (
        disponibilidad &&
        Number(disponibilidad.equipo.ual_id) !== Number(groupedLaboratory.ual_id)
      ) {
        return res.status(400).json({
          success: false,
          message: 'Los elementos deben pertenecer al mismo laboratorio.',
        });
      }

      if (isGroupedClassRequest) {
        const classWeek = await fetchClassSchedulesForWeek(ualId);
        classSchedule = classWeek.schedules.find(
          (schedule) => String(schedule.id) === payload.horario_sala_id
        );
        if (!classSchedule) {
          return res.status(400).json({
            success: false,
            message: 'La clase seleccionada ya no está programada para las semanas disponibles.',
          });
        }

        const returnTime = subtractMinutesFromTimeKey(
          classSchedule.hora_fin,
          disponibilidad?.reglasPrestamo?.minutosAntesFinSegundoBloque ??
            DEFAULT_PRACTICE_RETURN_BUFFER_MINUTES
        );
        payload.fecha_inicio = `${classSchedule.fecha_clase}T${classSchedule.hora_inicio}`;
        payload.fecha_fin = `${classSchedule.fecha_clase}T${returnTime}`;
        const groupedValidationError = validateLoanRequestPayload(payload);
        if (groupedValidationError) {
          return res.status(400).json({
            success: false,
            message: groupedValidationError,
          });
        }

        const holiday = await findColombianHoliday(classSchedule.fecha_clase);
        if (holiday) {
          return res.status(400).json({
            success: false,
            message: `No se admiten solicitudes en el festivo nacional ${holiday.nombre}.`,
          });
        }

        selectedGroupedSlot = {
          fecha: classSchedule.fecha_clase,
          horaInicio: classSchedule.hora_inicio,
          horaFin: classSchedule.hora_fin,
          disponible: true,
        };
      }

      const equipmentAvailability = [];
      for (const equipmentId of payload.equipo_ids) {
        const equipmentLoan =
          String(equipmentId) === String(payload.equipo_id)
            ? disponibilidad
            : await buildEquipmentLoanAvailability(equipmentId);
        if (!equipmentLoan) {
          return res.status(404).json({
            success: false,
            message: 'Uno de los equipos seleccionados ya no está disponible.',
          });
        }
        if (String(equipmentLoan.equipo.estado || '').toLowerCase() !== 'disponible') {
          return res.status(409).json({
            success: false,
            message: `El equipo ${equipmentLoan.equipo.nombre || ''} no está disponible para nuevas solicitudes de préstamo.`,
          });
        }
        if (Number(equipmentLoan.equipo.ual_id) !== ualId) {
          return res.status(400).json({
            success: false,
            message: 'Todos los equipos deben pertenecer al mismo laboratorio.',
          });
        }
        if (await equipoBloqueadoPorMantenimiento(pool, equipmentId)) {
          return res.status(409).json({
            success: false,
            message: MENSAJE_EQUIPO_EN_MANTENIMIENTO,
          });
        }

        let equipmentSlot;
        if (isGroupedClassRequest) {
          equipmentSlot = findEquipmentSlotCoveringWindow(
            equipmentLoan,
            classSchedule.fecha_clase,
            classSchedule.hora_inicio,
            classSchedule.hora_fin
          );
          if (
            !equipmentSlot &&
            !equipmentLoan.usaHorariosConfigurados &&
            !hasEquipmentRequestConflict(
              equipmentLoan,
              classSchedule.fecha_clase,
              classSchedule.hora_inicio,
              classSchedule.hora_fin
            )
          ) {
            equipmentSlot = selectedGroupedSlot;
          }
        } else if (!isDeferredScheduleGroupRequest) {
          equipmentSlot = findEquipmentSlotCoveringWindow(
            equipmentLoan,
            payload.fecha_inicio.slice(0, 10),
            payload.fecha_inicio.slice(11, 16),
            payload.fecha_fin.slice(11, 16)
          );
        }
        if (!isDeferredScheduleGroupRequest && (!equipmentSlot || !equipmentSlot.disponible)) {
          return res.status(409).json({
            success: false,
            message: isGroupedClassRequest
              ? `El equipo ${equipmentLoan.equipo.nombre || ''} no está disponible durante esa clase.`
              : `El equipo ${equipmentLoan.equipo.nombre || ''} no está disponible en el horario seleccionado.`,
          });
        }

        if (!isDeferredScheduleGroupRequest) {
          const modeValidationError = evaluateLoanModeConstraints({
            payload,
            selectedSlot: selectedGroupedSlot,
            reglasPrestamo: equipmentLoan.reglasPrestamo,
          });
          if (modeValidationError) {
            return res.status(400).json({
              success: false,
              message: modeValidationError,
            });
          }
        }
        const locationValidationError = evaluateLoanLocationConstraints({
          payload,
          equipo: equipmentLoan.equipo,
          reglasPrestamo: equipmentLoan.reglasPrestamo,
        });
        if (locationValidationError) {
          return res.status(400).json({
            success: false,
            message: locationValidationError,
          });
        }
        equipmentAvailability.push({ equipmentLoan, equipmentSlot });
      }

      const equipmentInventoryResult = payload.equipo_ids.length
        ? await pool.query(
            `
              SELECT id, inventario_id
              FROM equipo_catalogo
              WHERE id = ANY($1::int[])
            `,
            [payload.equipo_ids.map(Number)]
          )
        : { rows: [] };
      if (equipmentInventoryResult.rows.length !== payload.equipo_ids.length) {
        return res.status(400).json({
          success: false,
          message: 'Uno o más equipos seleccionados ya no existen.',
        });
      }
      const equipmentInventoryIds = equipmentInventoryResult.rows
        .map((item) => Number(item.inventario_id))
        .filter(Number.isInteger);
      const availableComplementaryReferences = await fetchComplementaryLoanReferences(
        ualId,
        equipmentInventoryIds
      );
      const complementaryById = new Map(
        availableComplementaryReferences.map((item) => [String(item.id), item])
      );
      complementaryReferences = payload.inventario_complementario_ids.map((id) =>
        complementaryById.get(id)
      );
      if (complementaryReferences.some((item) => !item)) {
        return res.status(400).json({
          success: false,
          message:
            'Uno o más elementos complementarios ya no pertenecen al inventario aprobado del laboratorio.',
        });
      }
      if (
        complementaryReferences.some(
          (item) => item.modo_control === 'cantidad' && Number(item.cantidad_disponible || 0) < 1
        )
      ) {
        return res.status(409).json({
          success: false,
          message: 'Uno o más elementos complementarios no tienen unidades disponibles.',
        });
      }

      groupedEquipment = equipmentAvailability.map(({ equipmentLoan }) => ({
        id: Number(equipmentLoan.equipo.id),
        codigo: equipmentLoan.equipo.codigo || '',
        nombre: equipmentLoan.equipo.nombre || 'Equipo',
      }));
      selectedSlot = equipmentAvailability[0]?.equipmentSlot || null;
    } else {
      if (await equipoBloqueadoPorMantenimiento(pool, payload.equipo_id)) {
        return res.status(409).json({
          success: false,
          message: MENSAJE_EQUIPO_EN_MANTENIMIENTO,
        });
      }

      const selectedDate = payload.fecha_inicio.slice(0, 10);
      const selectedStartTime = payload.fecha_inicio.slice(11, 16);
      const selectedEndTime = payload.fecha_fin.slice(11, 16);
      selectedSlot = disponibilidad.horariosDisponibles.find(
        (slot) =>
          slot.fecha === selectedDate &&
          slot.horaInicio === selectedStartTime &&
          slot.horaFin === selectedEndTime
      );
      if (!selectedSlot) {
        selectedSlot = disponibilidad.horariosDisponibles.find(
          (slot) =>
            slot.fecha === selectedDate &&
            slot.horaInicio === selectedStartTime &&
            selectedEndTime <= slot.horaFin &&
            selectedEndTime > slot.horaInicio
        );
      }
      if (!selectedSlot) {
        return res.status(400).json({
          success: false,
          message: 'El horario seleccionado no coincide con la disponibilidad del equipo.',
        });
      }
      const modeValidationError = evaluateLoanModeConstraints({
        payload,
        selectedSlot,
        reglasPrestamo: disponibilidad.reglasPrestamo,
      });
      if (modeValidationError) {
        return res.status(400).json({
          success: false,
          message: modeValidationError,
        });
      }
      const locationValidationError = evaluateLoanLocationConstraints({
        payload,
        equipo: disponibilidad.equipo,
        reglasPrestamo: disponibilidad.reglasPrestamo,
      });
      if (locationValidationError) {
        return res.status(400).json({
          success: false,
          message: locationValidationError,
        });
      }
    }

    const shouldQueueRequest = isGroupedLoanRequest ? false : !selectedSlot.disponible;

    const fechaInicio = parseBogotaDateTime(payload.fecha_inicio);
    const fechaFin = parseBogotaDateTime(payload.fecha_fin);
    const justificacionPersistida = buildLoanJustificationWithMode(
      payload.justificacion_academica,
      payload.tipo_prestamo
    );
    const requestedHours = (fechaFin.getTime() - fechaInicio.getTime()) / (1000 * 60 * 60);

    const globalParameters = await fetchGlobalLoanPracticeParameters();
    const monthlyLoanLimit = Number(globalParameters.max_horas_mes_prestamos || 0);
    if (
      !isDeferredScheduleGroupRequest &&
      Number.isFinite(monthlyLoanLimit) &&
      monthlyLoanLimit > 0
    ) {
      const usedHoursThisMonth = await calculateMonthlyLoanHours(usuario.id);
      if (usedHoursThisMonth + requestedHours > monthlyLoanLimit) {
        return res.status(400).json({
          success: false,
          message: `Has alcanzado el limite mensual de ${monthlyLoanLimit} hora(s) para prestamos. Llevas ${usedHoursThisMonth.toFixed(2)} hora(s) y esta solicitud agrega ${requestedHours.toFixed(2)} hora(s).`,
        });
      }
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const equipmentIdsToInsert = isGroupedLoanRequest
        ? payload.equipo_ids.map(Number)
        : [Number(payload.equipo_id)];
      const equipmentResult = await client.query(
        `
          SELECT id, codigo, nombre, facultad, laboratorio
          FROM equipo_catalogo
          WHERE id = ANY($1::int[])
          ORDER BY id ASC
        `,
        [equipmentIdsToInsert]
      );
      if (equipmentResult.rows.length !== equipmentIdsToInsert.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message:
            'Uno o más equipos dejaron de estar disponibles. Actualiza la página e inténtalo nuevamente.',
        });
      }
      const equipo = equipmentResult.rows[0] || null;
      const groupId = isGroupedLoanRequest ? crypto.randomUUID() : null;
      const reservationCode = groupId ? `MILAB-${groupId.slice(0, 12).toUpperCase()}` : null;
      const solicitudGrupo = isGroupedLoanRequest
        ? {
            id: groupId,
            codigo: reservationCode,
            tipo: isGroupedClassRequest
              ? 'clase'
              : isGroupedInternalRequest
                ? 'interno'
                : 'externo',
            reglamentoAceptado: true,
            fechaAceptacionReglamento: new Date().toISOString(),
            ...(isGroupedClassRequest
              ? {
                  clase: {
                    horarioSalaId: Number(classSchedule.id),
                    horarioSalaIds: classSchedule.horario_sala_ids || [Number(classSchedule.id)],
                    fecha: classSchedule.fecha_clase,
                    horaInicio: classSchedule.hora_inicio,
                    horaFin: classSchedule.hora_fin,
                    sala: classSchedule.sala_nombre || '',
                    asignatura: classSchedule.asignatura || '',
                    docente: classSchedule.docente || '',
                  },
                }
              : { horario: { pendienteAsignacion: true } }),
            equipos: groupedEquipment,
            ualId: Number(groupedLaboratory.ual_id),
            laboratorio: groupedLaboratory.laboratorio || '',
            facultad: groupedLaboratory.facultad || '',
            complementarios: complementaryReferences.map((item) => ({
              id: Number(item.id),
              codigo: item.codigo || '',
              nombre: item.nombre || 'Inventario complementario',
              cantidad: 1,
              modoControl: item.modo_control || 'individual',
              unidad: item.unidad || '',
            })),
            ...(isGroupedExternalRequest
              ? {
                  contactoExterno: {
                    correoPersonal: payload.contacto_externo.correo_personal,
                    direccion: payload.contacto_externo.direccion,
                    barrio: payload.contacto_externo.barrio,
                    celular: payload.contacto_externo.celular,
                  },
                }
              : {}),
          }
        : null;
      const formatPayload = solicitudGrupo ? { solicitudGrupo } : null;
      const insertColumns = [
        'usuario_id',
        'equipo_id',
        'fecha_inicio',
        'fecha_fin',
        'justificacion_academica',
        'ambito_prestamo',
        'categoria_practica',
        'estado',
        'tipo_aprobacion',
        'firma_digital',
        'fecha_firma',
      ];
      if (isGroupedLoanRequest) insertColumns.push('formato_payload');
      const insertedRequests = [];
      for (const equipmentId of equipmentIdsToInsert.length ? equipmentIdsToInsert : [null]) {
        const insertValues = [
          usuario.id,
          equipmentId,
          fechaInicio,
          fechaFin,
          justificacionPersistida,
          payload.ambito_prestamo,
          payload.categoria_practica,
          shouldQueueRequest ? 'en_cola' : 'pendiente',
          'manual',
          payload.firma_digital,
          payload.firma_digital ? new Date() : null,
        ];
        if (isGroupedLoanRequest) insertValues.push(JSON.stringify(formatPayload));
        const insertPlaceholders = insertValues.map(function (_, index) {
          const placeholder = `$${index + 1}`;
          return isGroupedLoanRequest && index === insertValues.length - 1
            ? `${placeholder}::jsonb`
            : placeholder;
        });
        const result = await client.query(
          `
            INSERT INTO solicitud_prestamo (
              ${insertColumns.join(', ')}
            )
            VALUES (${insertPlaceholders.join(', ')})
            RETURNING id, fecha_creacion
          `,
          insertValues
        );
        const insertedRequest = result.rows[0] || null;
        if (insertedRequest) insertedRequests.push(insertedRequest);

        if (shouldQueueRequest) {
          await client.query(
            `
              INSERT INTO cola_solicitud (
                tipo,
                estado,
                usuario_id,
                equipo_id,
                laboratorio,
                fecha_inicio,
                fecha_fin,
                observaciones,
                referencia_id
              )
              VALUES ('prestamo', 'pendiente', $1, $2, $3, $4, $5, $6, $7)
            `,
            [
              usuario.id,
              equipmentId,
              sanitizeText(equipo?.laboratorio),
              fechaInicio,
              fechaFin,
              justificacionPersistida,
              insertedRequest?.id || null,
            ]
          );
        }
      }

      await client.query('COMMIT');

      publishIncomingRequest({
        ualId: groupedLaboratory?.ual_id || disponibilidad?.equipo?.ual_id,
        type: 'prestamo',
        requestId: insertedRequests[0]?.id,
      });

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: shouldQueueRequest
          ? 'prestamos/solicitud_en_cola'
          : 'prestamos/reserva_solicitada',
        recipient: usuario.correo,
        subject: shouldQueueRequest
          ? 'Solicitud en cola de espera'
          : 'Solicitud de prestamo registrada',
        variables: {
          usuarioNombre: usuario.nombre || 'Usuario',
          solicitudId: insertedRequests[0]?.id || '',
          equipoNombre: isGroupedLoanRequest
            ? groupedEquipment
                .map((item) => item.nombre)
                .concat(complementaryReferences.map((item) => item.nombre))
                .join(', ')
            : equipo?.nombre || 'Equipo',
          fechaInicio: isDeferredScheduleGroupRequest
            ? 'Pendiente de asignación por el laboratorista'
            : formatPdfDateTime(fechaInicio),
          fechaFin: isDeferredScheduleGroupRequest
            ? 'Pendiente de asignación por el laboratorista'
            : formatPdfDateTime(fechaFin),
          codigoReserva: reservationCode || '',
          appUrl: getMilabAppUrl(),
          seguimientoPath: '/prestamos/mis-solicitudes',
        },
        correlationId: `prestamo-solicitud-${insertedRequests[0]?.id || 'nuevo'}`,
      });

      return res.json({
        success: true,
        en_cola: shouldQueueRequest,
        tipo_prestamo: payload.tipo_prestamo,
        codigo_reserva: reservationCode,
        message: shouldQueueRequest
          ? 'Horario ocupado. Tu solicitud quedo en cola de espera.'
          : isGroupedLoanRequest
            ? isGroupedClassRequest
              ? 'Solicitud agrupada creada y enviada para aprobación.'
              : `Solicitud ${isGroupedInternalRequest ? 'interna' : 'externa'} agrupada creada y pendiente de asignación de horario por el laboratorista.`
            : 'Solicitud de prestamo creada exitosamente',
        solicitud: insertedRequests[0] || null,
        elementos_solicitados: isGroupedLoanRequest ? solicitudGrupo : null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error creando solicitud de prestamo MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible crear la solicitud.'),
    });
  }
});

router.get(
  '/api/notificaciones-estudiante',
  requireStudentNotificationsAuthorized,
  async function (req, res) {
    res.setHeader('Cache-Control', 'no-store');

    try {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario?.id) {
        return res.status(401).json({
          success: false,
          message: 'No fue posible identificar al estudiante autenticado.',
        });
      }

      const [loansResult, practicesResult, returnsResult] = await Promise.all([
        pool.query(
          `
            SELECT
              sp.id,
              sp.estado,
              sp.motivo_rechazo,
              sp.fecha_creacion,
              sp.fecha_modificacion,
              sp.formato_payload->'solicitudGrupo'->>'codigo' AS codigo_grupo,
              e.nombre AS equipo_nombre
            FROM solicitud_prestamo sp
            LEFT JOIN equipo_catalogo e ON e.id = sp.equipo_id
            WHERE sp.usuario_id = $1
              AND sp.fecha_modificacion >= CURRENT_TIMESTAMP - INTERVAL '30 days'
              AND (
                sp.estado <> 'pendiente'
                OR sp.fecha_modificacion > sp.fecha_creacion + INTERVAL '1 minute'
              )
            ORDER BY sp.fecha_modificacion DESC, sp.id DESC
            LIMIT 50
          `,
          [usuario.id]
        ),
        pool.query(
          `
            SELECT
              rp.id,
              rp.estado,
              rp.motivo_rechazo,
              rp.fecha_creacion,
              rp.fecha_modificacion,
              rp.tipo_practica,
              rp.laboratorio
            FROM reserva_practica rp
            WHERE rp.usuario_id = $1
              AND rp.fecha_modificacion >= CURRENT_TIMESTAMP - INTERVAL '30 days'
              AND (
                rp.estado NOT IN ('pendiente', 'por_aprobacion')
                OR rp.fecha_modificacion > rp.fecha_creacion + INTERVAL '1 minute'
              )
            ORDER BY rp.fecha_modificacion DESC, rp.id DESC
            LIMIT 50
          `,
          [usuario.id]
        ),
        pool.query(
          `
            SELECT
              sp.id AS solicitud_id,
              ee.id AS entrega_id,
              ee.fecha_devolucion_esperada,
              e.nombre AS equipo_nombre
            FROM entrega_equipo ee
            JOIN solicitud_prestamo sp ON sp.id = ee.solicitud_prestamo_id
            LEFT JOIN equipo_catalogo e ON e.id = sp.equipo_id
            WHERE sp.usuario_id = $1
              AND sp.activo = TRUE
              AND sp.estado = 'activo'
              AND ee.activo = TRUE
              AND ee.fecha_devolucion_real IS NULL
              AND ee.fecha_devolucion_esperada IS NOT NULL
              AND ee.fecha_devolucion_esperada <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
            ORDER BY ee.fecha_devolucion_esperada ASC, ee.id DESC
            LIMIT 50
          `,
          [usuario.id]
        ),
      ]);

      const statusLabels = {
        prestamo: {
          aprobado: 'aprobado',
          activo: 'activo',
          finalizado: 'finalizado',
          completado: 'completado',
          rechazado: 'rechazado',
          cancelado: 'cancelado',
        },
        practica: {
          aprobada: 'aprobada',
          activa: 'activa',
          iniciada: 'iniciada',
          con_comentarios: 'con comentarios',
          en_cola: 'en lista de espera',
          por_aprobacion: 'pendiente de aprobación',
          completada: 'completada',
          finalizada: 'finalizada',
          rechazada: 'rechazada',
          cancelada: 'cancelada',
          no_asistio: 'marcada como inasistencia',
        },
      };
      const notifications = new Map();
      const formatDate = (value) => {
        const date = value ? new Date(value) : null;
        return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
      };
      const addRequestNotification = (item, type) => {
        const status = String(item.estado || '').toLowerCase();
        const modifiedAt = formatDate(item.fecha_modificacion || item.fecha_creacion);
        if (!modifiedAt) return;

        const identifier =
          type === 'prestamo' && item.codigo_grupo ? String(item.codigo_grupo) : String(item.id);
        const key = `${type}-${identifier}-${status}-${modifiedAt}`;
        if (notifications.has(key)) return;

        const kind = type === 'practica' ? 'Práctica' : 'Préstamo';
        const statusLabel = statusLabels[type][status] || status.replaceAll('_', ' ');
        const itemName =
          type === 'practica' ? item.laboratorio : item.equipo_nombre || `solicitud #${item.id}`;
        const message = item.motivo_rechazo
          ? `${kind} ${statusLabel}: ${item.motivo_rechazo}`
          : `${kind} ${statusLabel}${itemName ? ` · ${itemName}` : ''}.`;

        notifications.set(key, {
          key,
          type,
          title: `${kind}: ${statusLabel}`,
          message,
          createdAt: modifiedAt,
          href:
            type === 'practica'
              ? `/milab/prestamos/practicas/mis-reservas#reserva-${encodeURIComponent(item.id)}`
              : `/milab/prestamos/mis-solicitudes#solicitud-${encodeURIComponent(item.id)}`,
        });
      };

      (loansResult.rows || []).forEach((item) => addRequestNotification(item, 'prestamo'));
      (practicesResult.rows || []).forEach((item) => addRequestNotification(item, 'practica'));

      (returnsResult.rows || []).forEach((item) => {
        const dueAt = formatDate(item.fecha_devolucion_esperada);
        if (!dueAt) return;
        const overdue = new Date(dueAt).getTime() <= Date.now();
        const key = `devolucion-${item.entrega_id}-${dueAt}`;
        const dueDateLabel = new Date(dueAt).toLocaleString('es-CO', {
          timeZone: 'America/Bogota',
        });
        notifications.set(key, {
          key,
          type: 'devolucion',
          title: overdue ? 'Devolución vencida' : 'Devolución próxima',
          message: `${overdue ? 'Debes devolver' : 'Recuerda devolver'} ${item.equipo_nombre || 'el equipo'} ${overdue ? 'lo antes posible' : 'antes de la fecha límite'}: ${dueDateLabel}.`,
          createdAt: dueAt,
          href: `/milab/prestamos/mis-solicitudes#solicitud-${encodeURIComponent(item.solicitud_id)}`,
        });
      });

      return res.json({
        success: true,
        notifications: [...notifications.values()].sort(
          (left, right) => new Date(right.createdAt) - new Date(left.createdAt)
        ),
      });
    } catch (error) {
      console.error('Error consultando notificaciones del estudiante:', error);
      return res.status(500).json({
        success: false,
        message: 'No fue posible cargar tus notificaciones.',
      });
    }
  }
);

router.get('/mis-solicitudes', requireMisSolicitudesAuthorized, async function (req, res) {
  try {
    const usuario = await fetchSessionUsuario(req);

    if (!usuario) {
      return res.render('home/prestamos/solicitudes/mis-solicitudes', {
        solicitudes: [],
        ultimaHoraSolicitudes: [],
        successMessage: '',
        errorMessage: 'No fue posible identificar al usuario autenticado.',
      });
    }

    const ultimaHoraResult = await pool.query(
      `
        SELECT
          c.id AS cola_id,
          c.fecha_inicio,
          c.fecha_fin,
          c.observaciones,
          c.referencia_id AS solicitud_base_id,
          e.codigo AS equipo_codigo,
          e.nombre AS equipo_nombre,
          e.laboratorio,
          COALESCE(e.facultad, f.nombre) AS facultad
        FROM cola_solicitud c
        JOIN equipo_catalogo e
          ON e.id = c.equipo_id
        LEFT JOIN LATERAL (
          SELECT f.nombre
          FROM ual u
          JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = u.facultad_id
          WHERE UPPER(u.nombre) = UPPER(e.laboratorio)
          ORDER BY u.ual_id ASC
          LIMIT 1
        ) f
          ON TRUE
        WHERE c.usuario_id = $1
          AND c.tipo = 'prestamo'
          AND c.estado = 'pendiente'
          AND (
            c.observaciones ILIKE '%ultima_hora%'
            OR c.observaciones ILIKE '%ultima hora%'
          )
        ORDER BY c.fecha_creacion DESC, c.id DESC
      `,
      [usuario.id]
    );

    const result = await pool.query(
      `
        SELECT
          sp.id,
          sp.formato_payload,
          sp.fecha_inicio,
          sp.fecha_fin,
          sp.justificacion_academica,
          sp.ambito_prestamo,
          sp.categoria_practica,
          sp.estado,
          sp.motivo_rechazo,
          sp.fecha_creacion,
          sp.formato_payload,
          e.codigo AS equipo_codigo,
          e.nombre AS equipo_nombre,
          e.descripcion AS equipo_descripcion,
          COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
          COALESCE(e.facultad, f.nombre) AS facultad
        FROM solicitud_prestamo sp
        LEFT JOIN equipo_catalogo e
          ON e.id = sp.equipo_id
        LEFT JOIN LATERAL (
          SELECT f.nombre
          FROM ual u
          JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = u.facultad_id
          WHERE u.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
             OR UPPER(u.nombre) = UPPER(e.laboratorio)
          ORDER BY u.ual_id ASC
          LIMIT 1
        ) f
          ON TRUE
        WHERE sp.usuario_id = $1
        ORDER BY sp.fecha_creacion DESC, sp.id DESC
      `,
      [usuario.id]
    );

    const solicitudes = collapseGroupedLoanRecords(
      (result.rows || []).map((item) => normalizeLoanRecordForDisplay(item))
    );

    return res.render('home/prestamos/solicitudes/mis-solicitudes', {
      solicitudes,
      ultimaHoraSolicitudes: ultimaHoraResult.rows || [],
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error consultando mis solicitudes MiLab:', error);
    return res.render('home/prestamos/solicitudes/mis-solicitudes', {
      solicitudes: [],
      ultimaHoraSolicitudes: [],
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(error, 'No fue posible cargar tus solicitudes.'),
    });
  }
});

router.get(
  '/solicitudes/:id/comprobante-pdf',
  requirePrestamosDocumentAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).send('La solicitud seleccionada no es valida.');
    }

    try {
      const loan = await fetchLoanDocumentRecord(req, req.params.id);

      if (!loan) {
        return res.status(404).send('La solicitud no existe o no tienes permisos para verla.');
      }

      if (!['aprobado', 'activo', 'finalizado', 'completado'].includes(loan.estado)) {
        return res
          .status(403)
          .send(
            'El comprobante solo esta disponible para solicitudes aprobadas, activas o finalizadas.'
          );
      }

      return sendLoanComprobantePdf(res, loan);
    } catch (error) {
      console.error('Error generando comprobante PDF de prestamo MiLab:', error);
      return res.status(500).send('No fue posible generar el comprobante PDF.');
    }
  }
);

router.get(
  '/solicitudes/:id/formato-pdf',
  requirePrestamosDocumentAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).send('La solicitud seleccionada no es valida.');
    }

    try {
      const loan = await fetchLoanDocumentRecord(req, req.params.id);
      if (!loan?.solicitud_grupo) {
        return res.status(404).send('No se encontro el formato de la solicitud agrupada.');
      }
      return sendLoanComprobantePdf(res, loan);
    } catch (error) {
      console.error('Error generando formato SIGUD de solicitud de prestamo:', error);
      return res.status(500).send('No fue posible generar el formato de la solicitud.');
    }
  }
);

router.get('/api/reglamento/descargar', requireSolicitudesAuthorized, async function (req, res) {
  try {
    let ualId = Number(req.query.ual_id);
    if ((!Number.isInteger(ualId) || ualId <= 0) && req.query.facultad && req.query.laboratorio) {
      const ual = await fetchUalLoanConfigurationByNames(
        sanitizeText(req.query.facultad),
        sanitizeText(req.query.laboratorio)
      );
      ualId = Number(ual?.ualId || 0);
    }

    if (Number.isInteger(ualId) && ualId > 0) {
      const customRegulationPdf = await fetchUalRegulationPdf(ualId);
      if (customRegulationPdf) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Reglamento_UAL_${ualId}.pdf"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(customRegulationPdf);
      }
    }

    return sendLoanGeneralReglamentoPdf(res);
  } catch (error) {
    console.error('Error generando reglamento general de prestamos MiLab:', error);
    return res.status(500).send('No fue posible generar el reglamento.');
  }
});

router.get('/salas/ual/:id/reglamento-pdf', requireSalasAuthorized, async function (req, res) {
  const ualId = Number(req.params.id);
  if (!Number.isInteger(ualId) || ualId <= 0) {
    return res.status(400).send('La UAL seleccionada no es valida.');
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const managedUal = await fetchManagedUalById(ualId, scope);
    if (!managedUal) {
      return res.status(404).send('La UAL no existe o no pertenece a tu alcance de gestion.');
    }

    const regulationPdf = await fetchUalRegulationPdf(ualId);
    if (!regulationPdf) {
      return res.status(404).send('Esta UAL no tiene un reglamento propio cargado.');
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Reglamento_UAL_${ualId}.pdf"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(regulationPdf);
  } catch (error) {
    console.error('Error consultando reglamento PDF de UAL MiLab:', error);
    return res.status(500).send('No fue posible consultar el reglamento de la UAL.');
  }
});

router.get(
  '/solicitudes/:id/reglamento-pdf',
  requirePrestamosDocumentAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).send('La solicitud seleccionada no es valida.');
    }

    try {
      const loan = await fetchLoanDocumentRecord(req, req.params.id);

      if (!loan) {
        return res.status(404).send('La solicitud no existe o no tienes permisos para verla.');
      }

      return sendLoanReglamentoPdf(res, loan);
    } catch (error) {
      console.error('Error generando reglamento PDF de prestamo MiLab:', error);
      return res.status(500).send('No fue posible generar el reglamento PDF.');
    }
  }
);

router.get('/gestion-solicitudes', requireGestionSolicitudesAuthorized, async function (req, res) {
  try {
    const capabilities = buildPrestamosCapabilities(req.session?.user || null);
    const liveRequestKeys = await safeFetch(
      async () => fetchIncomingRequestKeysForManagement(req),
      [],
      'fetchIncomingRequestKeysForManagement'
    );
    const scope = await resolveLoanManagementScope(req);
    let solicitudes = [];

    if (scope.unrestricted || scope.facultyIds.length) {
      const params = [];
      const whereParts = ["sp.estado IN ('pendiente', 'en_cola')"];

      if (!scope.unrestricted) {
        params.push(scope.facultyIds);
        whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
      }

      const laboratoryClause = buildLaboratoryNameScopeClause(
        "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
        scope,
        params
      );
      if (laboratoryClause) {
        whereParts.push(laboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const result = await pool.query(
        `
          SELECT
            sp.id,
            e.id AS equipo_id,
            sp.fecha_inicio,
            sp.fecha_fin,
            sp.justificacion_academica,
            sp.ambito_prestamo,
            sp.categoria_practica,
            sp.estado,
            sp.tipo_aprobacion,
            sp.fecha_creacion,
            sp.firma_digital,
            sp.formato_payload,
            e.codigo AS equipo_codigo,
            e.nombre AS equipo_nombre,
            e.descripcion AS equipo_descripcion,
            COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
            COALESCE(e.facultad, f.nombre) AS facultad,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento,
            u.correo AS usuario_correo
          FROM solicitud_prestamo sp
          LEFT JOIN equipo_catalogo e
            ON e.id = sp.equipo_id
          JOIN usuario u
            ON u.id = sp.usuario_id
          LEFT JOIN ual ul
            ON ul.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
            OR UPPER(ul.nombre) = UPPER(e.laboratorio)
          LEFT JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = ul.facultad_id
          WHERE ${whereParts.join(' AND ')}
          ORDER BY sp.fecha_inicio ASC, sp.fecha_creacion ASC, sp.id ASC
        `,
        params
      );

      solicitudes = collapseGroupedLoanRecords(
        (result.rows || []).map((item) => normalizeLoanRecordForDisplay(item))
      );
      const now = new Date();

      for (const solicitud of solicitudes) {
        if (solicitud.estado !== 'en_cola') {
          continue;
        }

        solicitud.cupo_libre = false;
        solicitud.puede_ultima_hora = false;
        solicitud.cola_id = null;
        solicitud.solicitud_fuente_id = null;

        try {
          const queueResult = await pool.query(
            `
              SELECT id
              FROM cola_solicitud
              WHERE tipo = 'prestamo'
                AND estado = 'pendiente'
                AND referencia_id = $1
              LIMIT 1
            `,
            [solicitud.id]
          );
          solicitud.cola_id = queueResult.rows[0]?.id || null;
        } catch {
          solicitud.cola_id = null;
        }

        try {
          const overlapResult = await pool.query(
            `
              SELECT id, estado, fecha_inicio, fecha_fin
              FROM solicitud_prestamo
              WHERE equipo_id = $1
                AND id <> $2
                AND estado IN ('aprobado', 'activo')
                AND fecha_inicio < $4
                AND fecha_fin > $3
            `,
            [solicitud.equipo_id, solicitud.id, solicitud.fecha_inicio, solicitud.fecha_fin]
          );
          const overlaps = overlapResult.rows || [];
          solicitud.cupo_libre = overlaps.length === 0;

          let sourceRequestId = null;
          for (const overlap of overlaps) {
            const overlapStart = new Date(overlap.fecha_inicio);
            const overlapEnd = new Date(overlap.fecha_fin);
            if (
              overlap.estado === 'aprobado' &&
              now.getTime() >= overlapStart.getTime() + 15 * 60 * 1000 &&
              overlapEnd.getTime() > now.getTime()
            ) {
              sourceRequestId = overlap.id;
              break;
            }
          }

          solicitud.puede_ultima_hora = !!sourceRequestId;
          solicitud.solicitud_fuente_id = sourceRequestId;
        } catch {
          solicitud.cupo_libre = false;
          solicitud.puede_ultima_hora = false;
          solicitud.solicitud_fuente_id = null;
        }
      }
    }

    return res.render('home/prestamos/solicitudes/gestion-solicitudes', {
      solicitudes,
      capabilities,
      liveRequestKeys,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando gestion de solicitudes MiLab:', error);
    return res.render('home/prestamos/solicitudes/gestion-solicitudes', {
      solicitudes: [],
      capabilities: buildPrestamosCapabilities(req.session?.user || null),
      liveRequestKeys: [],
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(
        error,
        'No fue posible cargar las solicitudes pendientes.'
      ),
    });
  }
});

router.post(
  '/gestion-solicitudes/:id/aprobar',
  requireGestionSolicitudesAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_REQUEST_APPROVE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para aprobar solicitudes de prestamo.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud seleccionada no es valida.',
      });
    }

    let client;
    try {
      client = await pool.connect();
      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedLoanRequest(req.params.id, scope, client);

      if (!solicitud) {
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['pendiente', 'en_cola'].includes(solicitud.estado)) {
        return res.status(409).json({
          success: false,
          message: 'La solicitud ya fue procesada.',
        });
      }

      if (solicitud.solicitud_grupo?.id) {
        const isPendingDeferredSchedule =
          ['interno', 'externo'].includes(solicitud.solicitud_grupo.tipo) &&
          solicitud.solicitud_grupo.horario?.pendienteAsignacion;
        const approvalAmbito = solicitud.solicitud_grupo.tipo === 'externo' ? 'externo' : 'interno';
        let approvalFechaInicio = null;
        let approvalFechaFin = null;
        let approvedHorario = null;
        let groupedUalId = Number(solicitud.laboratorio_ual_id) || null;
        if (isPendingDeferredSchedule) {
          const fechaInicioInput = sanitizeLocalDateTime(
            req.body.fechaInicio || req.body.fecha_inicio
          );
          const fechaFinInput = sanitizeLocalDateTime(req.body.fechaFin || req.body.fecha_fin);
          const approvalValidationError = validateLoanRequestPayload({
            equipo_id: solicitud.equipo_id,
            fecha_inicio: fechaInicioInput,
            fecha_fin: fechaFinInput,
            tipo_prestamo: 'libre',
            ambito_prestamo: approvalAmbito,
            justificacion_academica: parseLoanModeAndJustification(
              solicitud.justificacion_academica
            ).justificacion_academica,
            categoria_practica: solicitud.categoria_practica,
            firma_digital: solicitud.firma_digital,
            inventario_complementario_ids: (solicitud.solicitud_grupo.complementarios || []).map(
              (item) => String(item.id)
            ),
          });
          if (approvalValidationError) {
            return res.status(400).json({
              success: false,
              message: approvalValidationError,
            });
          }

          const holiday = await findColombianHoliday(fechaInicioInput.slice(0, 10));
          if (holiday) {
            return res.status(400).json({
              success: false,
              message: `No se admiten préstamos en el festivo nacional ${holiday.nombre}.`,
            });
          }

          for (const equipment of solicitud.solicitud_grupo.equipos || []) {
            const equipmentAvailability = await buildEquipmentLoanAvailability(equipment.id);
            if (
              !equipmentAvailability ||
              String(equipmentAvailability.equipo.estado || '').toLowerCase() !== 'disponible'
            ) {
              return res.status(409).json({
                success: false,
                message: `El equipo ${equipment.nombre || ''} ya no está disponible.`,
              });
            }
            const equipmentUalId = Number(equipmentAvailability.equipo.ual_id);
            if (groupedUalId !== null && groupedUalId !== equipmentUalId) {
              return res.status(409).json({
                success: false,
                message: 'Los equipos ya no pertenecen al mismo laboratorio.',
              });
            }
            groupedUalId = equipmentUalId;
            if (await equipoBloqueadoPorMantenimiento(pool, equipment.id)) {
              return res.status(409).json({
                success: false,
                message: MENSAJE_EQUIPO_EN_MANTENIMIENTO,
              });
            }
            const selectedEquipmentSlot = findEquipmentSlotCoveringWindow(
              equipmentAvailability,
              fechaInicioInput.slice(0, 10),
              fechaInicioInput.slice(11, 16),
              fechaFinInput.slice(11, 16)
            );
            if (!selectedEquipmentSlot) {
              return res.status(409).json({
                success: false,
                message: `El horario elegido no está disponible para ${equipment.nombre || 'uno de los equipos'}.`,
              });
            }
            if (!selectedEquipmentSlot.permiteSolicitudLibre) {
              return res.status(409).json({
                success: false,
                message: 'El horario debe empezar antes del inicio de la franja configurada.',
              });
            }
            const modeError = evaluateLoanModeConstraints({
              payload: {
                tipo_prestamo: 'libre',
                ambito_prestamo: approvalAmbito,
              },
              selectedSlot: selectedEquipmentSlot,
              reglasPrestamo: equipmentAvailability.reglasPrestamo,
            });
            if (modeError) {
              return res.status(400).json({ success: false, message: modeError });
            }
            const locationError = evaluateLoanLocationConstraints({
              payload: {
                tipo_prestamo: 'libre',
                ambito_prestamo: approvalAmbito,
              },
              equipo: equipmentAvailability.equipo,
              reglasPrestamo: equipmentAvailability.reglasPrestamo,
            });
            if (locationError) {
              return res.status(400).json({ success: false, message: locationError });
            }
          }

          approvalFechaInicio = parseBogotaDateTime(fechaInicioInput);
          approvalFechaFin = parseBogotaDateTime(fechaFinInput);
          const requestedHours =
            (approvalFechaFin.getTime() - approvalFechaInicio.getTime()) / (1000 * 60 * 60);
          const globalParameters = await fetchGlobalLoanPracticeParameters();
          const monthlyLoanLimit = Number(globalParameters.max_horas_mes_prestamos || 0);
          if (Number.isFinite(monthlyLoanLimit) && monthlyLoanLimit > 0) {
            const usedHoursThisMonth = await calculateMonthlyLoanHours(solicitud.usuario_id);
            if (usedHoursThisMonth + requestedHours > monthlyLoanLimit) {
              return res.status(400).json({
                success: false,
                message: `El horario asignado supera el límite mensual de ${monthlyLoanLimit} hora(s) para préstamos.`,
              });
            }
          }
          approvedHorario = {
            fecha: fechaInicioInput.slice(0, 10),
            horaInicio: fechaInicioInput.slice(11, 16),
            horaFin: fechaFinInput.slice(11, 16),
          };
        }
        let groupedRequests = [];
        let requestIds = [];
        try {
          await client.query('BEGIN');
          groupedRequests = await fetchManagedGroupedLoanRequests(
            solicitud.solicitud_grupo,
            solicitud,
            scope,
            client
          );
          if (
            groupedRequests.length !==
              Math.max((solicitud.solicitud_grupo.equipos || []).length, 1) ||
            groupedRequests.some((item) => !['pendiente', 'en_cola'].includes(item.estado))
          ) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: 'La solicitud agrupada ya fue procesada o no está completa.',
            });
          }

          const equipmentIds = groupedRequests.map((item) => item.equipo_id);
          requestIds = groupedRequests.map((item) => item.id);
          const complementaryIds = (solicitud.solicitud_grupo.complementarios || [])
            .map((item) => Number(item.id))
            .filter(Number.isInteger);
          if (complementaryIds.length) {
            const complementaryAvailability = await client.query(
              `
                SELECT
                  i.id,
                  i.modo_control,
                  COALESCE((
                    SELECT SUM(ie.cantidad)
                    FROM inventario_existencia ie
                    WHERE ie.inventario_id = i.id
                      AND ie.ubicacion = 'EXISTENCIA'
                  ), 0) AS cantidad_disponible,
                  (
                    SELECT COUNT(DISTINCT reservada.formato_payload->'solicitudGrupo'->>'id')
                    FROM solicitud_prestamo reservada
                    WHERE reservada.id <> ALL($2::int[])
                      AND reservada.estado IN ('aprobado', 'activo')
                      AND reservada.fecha_inicio < $4
                      AND reservada.fecha_fin > $3
                      AND reservada.formato_payload->'solicitudGrupo'->'complementarios'
                        @> jsonb_build_array(jsonb_build_object('id', i.id))
                  ) AS unidades_reservadas
                FROM inventario i
                WHERE i.id = ANY($1::int[])
                  AND i.laboratorio_ual_id = $5
                  AND i.tipo_inventario = 'complementario'
                  AND i.estado_aprobacion = 'aprobado'
                  AND i.disponible_prestamo = TRUE
                  AND i.activo = TRUE
              `,
              [
                complementaryIds,
                requestIds,
                approvalFechaInicio || solicitud.fecha_inicio,
                approvalFechaFin || solicitud.fecha_fin,
                groupedUalId,
              ]
            );
            const hasUnavailableComplementary =
              complementaryAvailability.rows.length !== complementaryIds.length ||
              complementaryAvailability.rows.some((item) => {
                const reserved = Number(item.unidades_reservadas || 0);
                return item.modo_control === 'individual'
                  ? reserved > 0
                  : Number(item.cantidad_disponible || 0) - reserved < 1;
              });
            if (hasUnavailableComplementary) {
              await client.query('ROLLBACK');
              return res.status(409).json({
                success: false,
                message:
                  'Uno o más elementos complementarios ya no están disponibles en ese horario.',
              });
            }
          }
          const overlapResult = await client.query(
            `
              SELECT 1
              FROM solicitud_prestamo
              WHERE equipo_id = ANY($1::int[])
                AND id <> ALL($2::int[])
                AND estado IN ('aprobado', 'activo')
                AND fecha_inicio < $4
                AND fecha_fin > $3
              LIMIT 1
            `,
            [
              equipmentIds,
              requestIds,
              approvalFechaInicio || solicitud.fecha_inicio,
              approvalFechaFin || solicitud.fecha_fin,
            ]
          );
          if (overlapResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message:
                'Uno de los equipos ya tiene otra solicitud aprobada o activa en ese horario.',
            });
          }

          const result = await client.query(
            `
              UPDATE solicitud_prestamo
              SET estado = 'aprobado',
                  tipo_aprobacion = 'manual',
                  motivo_rechazo = NULL,
                  fecha_inicio = COALESCE($3, fecha_inicio),
                  fecha_fin = COALESCE($4, fecha_fin),
                  formato_payload = CASE
                    WHEN $5::jsonb IS NULL THEN formato_payload
                    ELSE jsonb_set(
                      COALESCE(formato_payload, '{}'::jsonb),
                      '{solicitudGrupo,horario}',
                      $5::jsonb,
                      TRUE
                    )
                  END,
                  fecha_modificacion = CURRENT_TIMESTAMP
              WHERE usuario_id = $2
                AND formato_payload->'solicitudGrupo'->>'id' = $1
                AND estado IN ('pendiente', 'en_cola')
              RETURNING id
            `,
            [
              solicitud.solicitud_grupo.id,
              solicitud.usuario_id,
              approvalFechaInicio,
              approvalFechaFin,
              approvedHorario ? JSON.stringify(approvedHorario) : null,
            ]
          );
          if (result.rows.length !== groupedRequests.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: 'La solicitud agrupada fue modificada por otro usuario.',
            });
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
        await registerPrestamosAuditEntry({
          req,
          accion: 'Aprobar Solicitud Agrupada Prestamo',
          persona: `Codigo: ${solicitud.solicitud_grupo.codigo} | Solicitudes: ${requestIds.join(',')}`,
        });
        const recipientProfile = await fetchUserNotificationProfile(solicitud.usuario_id);
        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/reserva_aprobada',
          recipient: recipientProfile?.correo,
          subject: 'Solicitud de prestamo aprobada',
          variables: {
            usuarioNombre: recipientProfile?.nombre || 'Usuario',
            solicitudId: requestIds[0],
            codigoReserva: solicitud.solicitud_grupo.codigo,
            equipoNombre: [
              ...(solicitud.solicitud_grupo.equipos || []),
              ...(solicitud.solicitud_grupo.complementarios || []),
            ]
              .map((item) => item.nombre)
              .join(', '),
            fechaInicio: formatPdfDateTime(approvalFechaInicio || solicitud.fecha_inicio),
            fechaFin: formatPdfDateTime(approvalFechaFin || solicitud.fecha_fin),
            appUrl: getMilabAppUrl(),
          },
          correlationId: `prestamo-aprobado-${solicitud.solicitud_grupo.id}`,
        });
        return res.json({
          success: true,
          message: isPendingDeferredSchedule
            ? `Solicitud ${approvalAmbito === 'externo' ? 'externa' : 'interna'} aprobada con horario asignado. Código de reserva: ${solicitud.solicitud_grupo.codigo}`
            : `Solicitud agrupada aprobada. Código de reserva: ${solicitud.solicitud_grupo.codigo}`,
          codigo_reserva: solicitud.solicitud_grupo.codigo,
        });
      }

      const overlapResult = await client.query(
        `
            SELECT 1
            FROM solicitud_prestamo
            WHERE equipo_id = $1
              AND id <> $2
              AND estado IN ('aprobado', 'activo')
              AND fecha_inicio < $4
              AND fecha_fin > $3
            LIMIT 1
          `,
        [solicitud.equipo_id, solicitud.id, solicitud.fecha_inicio, solicitud.fecha_fin]
      );

      if (overlapResult.rows.length) {
        return res.status(409).json({
          success: false,
          message: 'Ya existe otra solicitud aprobada o activa en ese horario.',
        });
      }

      try {
        await client.query('BEGIN');
        const sessionUsuario = await fetchSessionUsuario(req);

        const result = await client.query(
          `
              UPDATE solicitud_prestamo
              SET estado = 'aprobado',
                  tipo_aprobacion = 'manual',
                  motivo_rechazo = NULL,
                  fecha_modificacion = CURRENT_TIMESTAMP
              WHERE id = $1
                AND estado IN ('pendiente', 'en_cola')
              RETURNING id
            `,
          [solicitud.id]
        );

        if (!result.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'La solicitud ya fue procesada por otro usuario.',
          });
        }

        if (solicitud.estado === 'en_cola') {
          await updateLoanQueueEntryStatus(client, solicitud.id, 'atendida', sessionUsuario?.id);
        }

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Aprobar Solicitud Prestamo',
          persona: `Solicitud: ${solicitud.id}`,
        });

        const recipientProfile = await fetchUserNotificationProfile(solicitud.usuario_id);
        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/reserva_aprobada',
          recipient: recipientProfile?.correo,
          subject: 'Solicitud de prestamo aprobada',
          variables: {
            usuarioNombre: recipientProfile?.nombre || 'Usuario',
            solicitudId: solicitud.id,
            equipoNombre: solicitud.equipo_nombre || 'Equipo',
            fechaInicio: formatPdfDateTime(solicitud.fecha_inicio),
            fechaFin: formatPdfDateTime(solicitud.fecha_fin),
            appUrl: getMilabAppUrl(),
          },
          correlationId: `prestamo-aprobado-${solicitud.id}`,
        });

        return res.json({
          success: true,
          message: 'Solicitud aprobada correctamente.',
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } catch (error) {
      console.error('Error aprobando solicitud MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible aprobar la solicitud.'),
      });
    } finally {
      client?.release();
    }
  }
);

router.post(
  '/gestion-solicitudes/:id/rechazar',
  requireGestionSolicitudesAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_REQUEST_REJECT, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para rechazar solicitudes de prestamo.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud seleccionada no es valida.',
      });
    }

    let client;
    try {
      client = await pool.connect();
      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedLoanRequest(req.params.id, scope, client);

      if (!solicitud) {
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['pendiente', 'en_cola'].includes(solicitud.estado)) {
        return res.status(409).json({
          success: false,
          message: 'La solicitud ya fue procesada.',
        });
      }

      const rejectionReason = sanitizeText(req.body.motivo_rechazo || req.body.motivoRechazo);

      if (solicitud.solicitud_grupo?.id) {
        let groupedRequests = [];
        let sessionUsuario = null;
        try {
          await client.query('BEGIN');
          groupedRequests = await fetchManagedGroupedLoanRequests(
            solicitud.solicitud_grupo,
            solicitud,
            scope,
            client
          );
          if (
            groupedRequests.length !== (solicitud.solicitud_grupo.equipos || []).length ||
            groupedRequests.some((item) => !['pendiente', 'en_cola'].includes(item.estado))
          ) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: 'La solicitud agrupada ya fue procesada o no está completa.',
            });
          }

          const result = await client.query(
            `
              UPDATE solicitud_prestamo
              SET estado = 'rechazado',
                  motivo_rechazo = $3,
                  fecha_modificacion = CURRENT_TIMESTAMP
              WHERE usuario_id = $2
                AND formato_payload->'solicitudGrupo'->>'id' = $1
                AND estado IN ('pendiente', 'en_cola')
              RETURNING id
            `,
            [
              solicitud.solicitud_grupo.id,
              solicitud.usuario_id,
              rejectionReason || 'Sin motivo especificado',
            ]
          );
          if (result.rows.length !== groupedRequests.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: 'La solicitud agrupada fue modificada por otro usuario.',
            });
          }
          sessionUsuario = await fetchSessionUsuario(req);
          for (const groupedRequest of groupedRequests) {
            if (groupedRequest.estado === 'en_cola') {
              await updateLoanQueueEntryStatus(
                client,
                groupedRequest.id,
                'cancelada',
                sessionUsuario?.id
              );
            }
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
        await registerPrestamosAuditEntry({
          req,
          accion: 'Rechazar Solicitud Agrupada Prestamo',
          persona: `Codigo: ${solicitud.solicitud_grupo.codigo} | Motivo: ${rejectionReason || 'Sin motivo especificado'}`,
        });
        const recipientProfile = await fetchUserNotificationProfile(solicitud.usuario_id);
        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/reserva_rechazada',
          recipient: recipientProfile?.correo,
          subject: 'Solicitud de prestamo rechazada',
          variables: {
            usuarioNombre: recipientProfile?.nombre || 'Usuario',
            solicitudId: groupedRequests[0]?.id || solicitud.id,
            codigoReserva: solicitud.solicitud_grupo.codigo,
            equipoNombre: [
              ...(solicitud.solicitud_grupo.equipos || []),
              ...(solicitud.solicitud_grupo.complementarios || []),
            ]
              .map((item) => item.nombre)
              .join(', '),
            fechaInicio: solicitud.solicitud_grupo.horario?.pendienteAsignacion
              ? 'Horario pendiente de asignación'
              : formatPdfDateTime(solicitud.fecha_inicio),
            fechaFin: solicitud.solicitud_grupo.horario?.pendienteAsignacion
              ? 'Horario pendiente de asignación'
              : formatPdfDateTime(solicitud.fecha_fin),
            motivoRechazo: rejectionReason || 'Sin motivo especificado',
            appUrl: getMilabAppUrl(),
          },
          correlationId: `prestamo-rechazado-${solicitud.solicitud_grupo.id}`,
        });
        return res.json({
          success: true,
          message: `Solicitud agrupada rechazada. Código de reserva: ${solicitud.solicitud_grupo.codigo}`,
          codigo_reserva: solicitud.solicitud_grupo.codigo,
        });
      }

      try {
        await client.query('BEGIN');
        const sessionUsuario = await fetchSessionUsuario(req);

        const result = await client.query(
          `
              UPDATE solicitud_prestamo
              SET estado = 'rechazado',
                  motivo_rechazo = $2,
                  fecha_modificacion = CURRENT_TIMESTAMP
              WHERE id = $1
                AND estado IN ('pendiente', 'en_cola')
              RETURNING id
            `,
          [solicitud.id, rejectionReason || 'Sin motivo especificado']
        );

        if (!result.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'La solicitud ya fue procesada por otro usuario.',
          });
        }

        if (solicitud.estado === 'en_cola') {
          await updateLoanQueueEntryStatus(client, solicitud.id, 'cancelada', sessionUsuario?.id);
        }

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Rechazar Solicitud Prestamo',
          persona: `Solicitud: ${solicitud.id}`,
        });

        const recipientProfile = await fetchUserNotificationProfile(solicitud.usuario_id);
        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/reserva_rechazada',
          recipient: recipientProfile?.correo,
          subject: 'Solicitud de prestamo rechazada',
          variables: {
            usuarioNombre: recipientProfile?.nombre || 'Usuario',
            solicitudId: solicitud.id,
            equipoNombre: solicitud.equipo_nombre || 'Equipo',
            fechaInicio: formatPdfDateTime(solicitud.fecha_inicio),
            fechaFin: formatPdfDateTime(solicitud.fecha_fin),
            motivoRechazo: rejectionReason || 'Sin motivo especificado',
            appUrl: getMilabAppUrl(),
          },
          correlationId: `prestamo-rechazado-${solicitud.id}`,
        });

        return res.json({
          success: true,
          message: 'Solicitud rechazada correctamente.',
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } catch (error) {
      console.error('Error rechazando solicitud MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible rechazar la solicitud.'),
      });
    } finally {
      client?.release();
    }
  }
);

router.get('/entrega-equipos', requireEntregaEquiposAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    let solicitudes = [];
    let colasPrestamo = [];

    if (scope.unrestricted || scope.facultyIds.length) {
      const params = [];
      const whereParts = ["sp.estado IN ('aprobado', 'activo')"];

      if (!scope.unrestricted) {
        params.push(scope.facultyIds);
        whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
      }

      const laboratoryClause = buildLaboratoryNameScopeClause(
        "COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio')",
        scope,
        params
      );
      if (laboratoryClause) {
        whereParts.push(laboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const result = await pool.query(
        `
          SELECT
            sp.id,
            sp.formato_payload,
            sp.fecha_inicio,
            sp.fecha_fin,
            sp.justificacion_academica,
            sp.ambito_prestamo,
            sp.categoria_practica,
            sp.estado,
            sp.fecha_creacion,
            sp.firma_digital,
            sp.fecha_firma,
            e.id AS equipo_id,
            e.codigo AS equipo_codigo,
            e.nombre AS equipo_nombre,
            e.descripcion AS equipo_descripcion,
            COALESCE(e.laboratorio, sp.formato_payload->'solicitudGrupo'->>'laboratorio') AS laboratorio,
            e.estado AS equipo_estado,
            e.inventario_id,
            inv.tipo_inventario,
            EXISTS (
              SELECT 1
              FROM incidencia i
              WHERE i.equipo_id = e.id
                AND i.estado <> 'cerrada'
            ) AS incidencia_activa,
            (
              SELECT i.descripcion
              FROM incidencia i
              WHERE i.equipo_id = e.id
                AND i.estado <> 'cerrada'
              ORDER BY i.fecha_creacion DESC
              LIMIT 1
            ) AS incidencia_descripcion,
            COALESCE(e.facultad, f.nombre) AS facultad,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento,
            u.codigo AS usuario_codigo,
            u.correo AS usuario_correo,
            ee.id AS entrega_id,
            ee.fecha_entrega,
            ee.fecha_devolucion_esperada,
            ee.condicion_entrega,
            ee.fecha_devolucion_real,
            ee.condicion_devolucion,
            ee.lista_componentes
          FROM solicitud_prestamo sp
          LEFT JOIN equipo_catalogo e
            ON e.id = sp.equipo_id
          LEFT JOIN inventario inv
            ON inv.id = e.inventario_id
          JOIN usuario u
            ON u.id = sp.usuario_id
          LEFT JOIN entrega_equipo ee
            ON ee.solicitud_prestamo_id = sp.id
          LEFT JOIN ual ul
            ON ul.ual_id = NULLIF(sp.formato_payload->'solicitudGrupo'->>'ualId', '')::int
            OR UPPER(ul.nombre) = UPPER(e.laboratorio)
          LEFT JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = ul.facultad_id
          WHERE ${whereParts.join(' AND ')}
          ORDER BY sp.estado ASC, sp.fecha_inicio ASC, sp.id ASC
        `,
        params
      );

      solicitudes = (result.rows || []).map(function (row) {
        const item = normalizeLoanRecordForDisplay(row);
        const eligibility = buildLastMinuteEligibilityResult(item.fecha_inicio, item.fecha_fin);
        return {
          ...item,
          formato_payload: sanitizeJsonObject(row.formato_payload) || {},
          habilitarUltimaHora: String(item.estado || '') === 'aprobado' && eligibility.allowed,
        };
      });

      const queueParams = [];
      const queueWhereParts = ["c.tipo = 'prestamo'", "c.estado = 'pendiente'"];

      if (!scope.unrestricted) {
        queueParams.push(scope.facultyIds);
        queueWhereParts.push(`f.dependencia_facultad_id = ANY($${queueParams.length}::int[])`);
      }

      const queueLaboratoryClause = buildLaboratoryNameScopeClause(
        'COALESCE(e.laboratorio, c.laboratorio)',
        scope,
        queueParams
      );
      if (queueLaboratoryClause) {
        queueWhereParts.push(queueLaboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const queueResult = await pool.query(
        `
          SELECT
            c.id,
            c.referencia_id,
            c.usuario_id,
            c.equipo_id,
            c.laboratorio,
            c.fecha_inicio,
            c.fecha_fin,
            c.observaciones,
            e.nombre AS equipo_nombre,
            e.codigo AS equipo_codigo,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento,
            u.correo AS usuario_correo
          FROM cola_solicitud c
          JOIN usuario u
            ON u.id = c.usuario_id
          LEFT JOIN equipo_catalogo e
            ON e.id = c.equipo_id
          LEFT JOIN ual ul
            ON UPPER(ul.nombre) = UPPER(COALESCE(e.laboratorio, c.laboratorio))
          LEFT JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = ul.facultad_id
          WHERE ${queueWhereParts.join(' AND ')}
          ORDER BY c.fecha_inicio ASC, c.id ASC
        `,
        queueParams
      );

      colasPrestamo = queueResult.rows || [];
    }

    return res.render('home/prestamos/solicitudes/entrega-equipos', {
      solicitudes,
      colasPrestamo,
      capabilities: buildPrestamosCapabilities(req.session?.user || null),
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando entrega y devolucion MiLab:', error);
    return res.render('home/prestamos/solicitudes/entrega-equipos', {
      solicitudes: [],
      colasPrestamo: [],
      capabilities: buildPrestamosCapabilities(req.session?.user || null),
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(
        error,
        'No fue posible cargar las solicitudes para entrega y devolucion.'
      ),
    });
  }
});

router.get(
  '/entrega-equipos/:id/inventario-disponible',
  requireEntregaEquiposAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_DELIVER, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para consultar inventario de entrega.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'La solicitud no es valida.' });
    }

    const query = sanitizeText(req.query.q) || '';
    if (query.length < 3) {
      return res.json({ success: true, equipos: [] });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedDeliveryLoanRequest(req.params.id, scope);
      if (!solicitud) {
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }
      if (solicitud.estado !== 'aprobado') {
        return res.status(409).json({
          success: false,
          message:
            'Solo puedes agregar equipos a una solicitud aprobada que aun no se ha entregado.',
        });
      }
      if (!solicitud.laboratorio_ual_id) {
        return res.status(409).json({
          success: false,
          message: 'No se pudo determinar el laboratorio de la solicitud.',
        });
      }

      const formatPayload = sanitizeJsonObject(solicitud.formato_payload) || {};
      const existingInventoryIds = [
        Number(solicitud.inventario_id),
        ...(Array.isArray(formatPayload.solicitudGrupo?.complementarios)
          ? formatPayload.solicitudGrupo.complementarios.map((item) => Number(item.id))
          : []),
        ...(Array.isArray(formatPayload.entrega_equipos_adicionales)
          ? formatPayload.entrega_equipos_adicionales.map((item) => Number(item.inventario_id))
          : []),
      ].filter(Number.isInteger);
      const result = await pool.query(
        `
          SELECT
            i.id AS inventario_id,
            i.nombre_bien AS nombre,
            i.tipo_inventario,
            e.id AS equipo_id,
            COALESCE(
              NULLIF(i.placa, ''),
              NULLIF(i.atributos->>'codigoEquipo', ''),
              NULLIF(i.atributos->>'codigoInterno', '')
            ) AS codigo
          FROM inventario i
          LEFT JOIN equipo e
            ON e.inventario_id = i.id
          WHERE i.laboratorio_ual_id = $1
            AND i.tipo_inventario IN ('equipo_arka', 'complementario')
            AND i.estado_aprobacion = 'aprobado'
            AND i.disponible_prestamo = TRUE
            AND i.activo = TRUE
            AND NOT (i.id = ANY($2::int[]))
            AND (
              i.nombre_bien ILIKE $3
              OR COALESCE(i.placa, '') ILIKE $3
              OR COALESCE(i.atributos->>'codigoEquipo', '') ILIKE $3
              OR COALESCE(i.atributos->>'codigoInterno', '') ILIKE $3
            )
            AND (
              i.tipo_inventario = 'complementario'
              OR (
                e.id IS NOT NULL
                AND e.estado = 'disponible'
                AND NOT EXISTS (
                  SELECT 1
                  FROM solicitud_prestamo reservada
                  WHERE reservada.equipo_id = e.id
                    AND reservada.id <> $4
                    AND reservada.estado IN ('pendiente', 'en_cola', 'aprobado', 'activo')
                    AND reservada.fecha_inicio < $6
                    AND reservada.fecha_fin > $5
                )
              )
            )
          ORDER BY i.nombre_bien ASC, i.id ASC
          LIMIT 20
        `,
        [
          solicitud.laboratorio_ual_id,
          existingInventoryIds,
          `%${query}%`,
          solicitud.id,
          solicitud.fecha_inicio,
          solicitud.fecha_fin,
        ]
      );

      return res.json({ success: true, equipos: result.rows || [] });
    } catch (error) {
      console.error('Error buscando equipos adicionales para entrega MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible buscar equipos disponibles.'),
      });
    }
  }
);

router.post(
  '/entrega-equipos/:id/marcar-prestado',
  requireEntregaEquiposAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_DELIVER, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para registrar entregas de equipos.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud seleccionada no es valida.',
      });
    }

    const payload = buildLoanDeliveryPayload(req.body);
    if (!payload.condicion_entrega) {
      return res.status(400).json({
        success: false,
        message: 'La condicion de la entrega es obligatoria.',
      });
    }
    if (payload.identificador_inventario.length > 255) {
      return res.status(400).json({
        success: false,
        message: 'El identificador del inventario no puede superar 255 caracteres.',
      });
    }
    if (
      payload.equipos_adicionales.some((item) => !isValidLoanRequestId(item?.inventario_id)) ||
      new Set(payload.equipos_adicionales.map((item) => String(item.inventario_id))).size !==
        payload.equipos_adicionales.length
    ) {
      return res.status(400).json({
        success: false,
        message: 'La lista de equipos adicionales no es valida.',
      });
    }

    const client = await pool.connect();
    let entregaEquipoInsertedId = null;
    let certificacionesEntrega = { count: 0, certificados: [], omitidos: [] };

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedDeliveryLoanRequest(req.params.id, scope, client);

      if (!solicitud) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (solicitud.estado !== 'aprobado') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Solo las solicitudes aprobadas pueden marcarse como prestadas.',
        });
      }
      if (
        solicitud.equipo_id &&
        String(solicitud.equipo_estado || '').toLowerCase() !== 'disponible'
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'El equipo principal ya no está disponible para esta entrega.',
        });
      }

      const requestFormat = sanitizeJsonObject(solicitud.formato_payload) || {};
      const requestedComplementaries = requestFormat.solicitudGrupo?.complementarios || [];
      const selectedAdditionalIds = new Set(
        payload.equipos_adicionales.map((item) => String(item.inventario_id))
      );
      requestedComplementaries.forEach((item) => {
        const id = String(item.id || '');
        if (id && !selectedAdditionalIds.has(id)) {
          payload.equipos_adicionales.push({ inventario_id: id });
          selectedAdditionalIds.add(id);
        }
      });

      const inventoryType = String(solicitud.tipo_inventario || '').toLowerCase();
      const identifierIsRequired =
        Boolean(solicitud.equipo_id) && !['complementario', 'reactivo'].includes(inventoryType);
      if (identifierIsRequired && !payload.identificador_inventario) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message:
            'El ID o codigo de barras del inventario oficial es obligatorio para registrar la entrega.',
        });
      }

      let deliveryInventoryIdentifier = null;
      if (payload.identificador_inventario) {
        const normalizedIdentifier = normalizeIdentifier(payload.identificador_inventario);
        const identifierResult = await client.query(
          `
            SELECT inv.id
            FROM inventario inv
            WHERE inv.id = $1
              AND inv.estado_aprobacion <> 'rechazado'
              AND (
                inv.id::text = $2
                OR UPPER(REGEXP_REPLACE(COALESCE(inv.placa, ''), '\\s', '', 'g')) = $3
                OR UPPER(REGEXP_REPLACE(COALESCE(inv.serie, ''), '\\s', '', 'g')) = $3
                OR UPPER(REGEXP_REPLACE(COALESCE(inv.atributos->>'codigoInterno', ''), '\\s', '', 'g')) = $3
                OR UPPER(REGEXP_REPLACE(COALESCE(inv.atributos->>'codigoEquipo', ''), '\\s', '', 'g')) = $3
                OR EXISTS (
                  SELECT 1
                  FROM inventario_identificador ii
                  WHERE ii.inventario_id = inv.id
                    AND ii.activo = TRUE
                    AND ii.valor_normalizado = $3
                )
              )
            LIMIT 1
          `,
          [solicitud.inventario_id, payload.identificador_inventario, normalizedIdentifier]
        );

        if (!identifierResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: 'El ID o codigo de barras no corresponde al equipo solicitado.',
          });
        }

        deliveryInventoryIdentifier = {
          inventario_id: Number(solicitud.inventario_id),
          valor: payload.identificador_inventario,
          valor_normalizado: normalizedIdentifier,
        };
      }

      const additionalEquipment = [];
      if (payload.equipos_adicionales.length) {
        const additionalIds = payload.equipos_adicionales.map((item) => Number(item.inventario_id));
        if (additionalIds.includes(Number(solicitud.inventario_id))) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: 'El equipo principal no puede agregarse nuevamente como equipo adicional.',
          });
        }

        const additionalResult = await client.query(
          `
            SELECT
              i.id AS inventario_id,
              i.nombre_bien AS nombre,
              i.tipo_inventario,
              i.modo_control,
              e.id AS equipo_id,
              e.estado AS equipo_estado
            FROM inventario i
            LEFT JOIN equipo e
              ON e.inventario_id = i.id
            WHERE i.id = ANY($1::int[])
              AND i.laboratorio_ual_id = $2
              AND i.tipo_inventario IN ('equipo_arka', 'complementario')
              AND i.estado_aprobacion = 'aprobado'
              AND i.disponible_prestamo = TRUE
              AND i.activo = TRUE
            FOR UPDATE OF i
          `,
          [additionalIds, solicitud.laboratorio_ual_id]
        );
        if (additionalResult.rows.length !== additionalIds.length) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message:
              'Uno o más equipos adicionales ya no pertenecen al inventario aprobado de este laboratorio.',
          });
        }

        const selectedById = new Map(
          payload.equipos_adicionales.map((item) => [Number(item.inventario_id), item])
        );
        for (const inventoryItem of additionalResult.rows) {
          const selection = selectedById.get(Number(inventoryItem.inventario_id));
          const official = inventoryItem.tipo_inventario === 'equipo_arka';
          if (
            official &&
            (!inventoryItem.equipo_id || inventoryItem.equipo_estado !== 'disponible')
          ) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: `El equipo adicional ${inventoryItem.nombre} ya no está disponible.`,
            });
          }

          let identifier = null;
          let existenceMovement = null;
          if (official) {
            const rawIdentifier =
              sanitizeText(selection.identificador_inventario || selection.identificador) || '';
            if (!rawIdentifier) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                success: false,
                message: `El ID o código de barras de ${inventoryItem.nombre} es obligatorio.`,
              });
            }
            if (rawIdentifier.length > 255) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                success: false,
                message: `El identificador de ${inventoryItem.nombre} supera 255 caracteres.`,
              });
            }

            const normalizedIdentifier = normalizeIdentifier(rawIdentifier);
            const identifierResult = await client.query(
              `
                SELECT inv.id
                FROM inventario inv
                WHERE inv.id = $1
                  AND inv.estado_aprobacion <> 'rechazado'
                  AND (
                    inv.id::text = $2
                    OR UPPER(REGEXP_REPLACE(COALESCE(inv.placa, ''), '\\s', '', 'g')) = $3
                    OR UPPER(REGEXP_REPLACE(COALESCE(inv.serie, ''), '\\s', '', 'g')) = $3
                    OR UPPER(REGEXP_REPLACE(COALESCE(inv.atributos->>'codigoInterno', ''), '\\s', '', 'g')) = $3
                    OR UPPER(REGEXP_REPLACE(COALESCE(inv.atributos->>'codigoEquipo', ''), '\\s', '', 'g')) = $3
                    OR EXISTS (
                      SELECT 1
                      FROM inventario_identificador ii
                      WHERE ii.inventario_id = inv.id
                        AND ii.activo = TRUE
                        AND ii.valor_normalizado = $3
                    )
                  )
                LIMIT 1
              `,
              [inventoryItem.inventario_id, rawIdentifier, normalizedIdentifier]
            );
            if (!identifierResult.rows.length) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                success: false,
                message: `El identificador no corresponde a ${inventoryItem.nombre}.`,
              });
            }

            const overlappingLoan = await client.query(
              `
                SELECT 1
                FROM solicitud_prestamo reservada
                WHERE reservada.equipo_id = $1
                  AND reservada.id <> $2
                  AND reservada.estado IN ('pendiente', 'en_cola', 'aprobado', 'activo')
                  AND reservada.fecha_inicio < $4
                  AND reservada.fecha_fin > $3
                LIMIT 1
              `,
              [inventoryItem.equipo_id, solicitud.id, solicitud.fecha_inicio, solicitud.fecha_fin]
            );
            if (overlappingLoan.rows.length) {
              await client.query('ROLLBACK');
              return res.status(409).json({
                success: false,
                message: `El equipo adicional ${inventoryItem.nombre} tiene otra solicitud en ese horario.`,
              });
            }

            const updateExtraEquipment = await client.query(
              `
                UPDATE equipo
                SET estado = 'prestado',
                    fecha_modificacion = CURRENT_TIMESTAMP
                WHERE id = $1
                  AND estado = 'disponible'
                RETURNING id
              `,
              [inventoryItem.equipo_id]
            );
            if (!updateExtraEquipment.rows.length) {
              await client.query('ROLLBACK');
              return res.status(409).json({
                success: false,
                message: `El equipo adicional ${inventoryItem.nombre} ya no está disponible.`,
              });
            }
            identifier = {
              valor: rawIdentifier,
              valor_normalizado: normalizedIdentifier,
            };
          } else if (inventoryItem.modo_control === 'cantidad') {
            existenceMovement = await transferComplementaryInventoryUnit(
              client,
              Number(inventoryItem.inventario_id),
              'EXISTENCIA',
              'CIRCULACION'
            );
            if (!existenceMovement) {
              await client.query('ROLLBACK');
              return res.status(409).json({
                success: false,
                message: `El elemento complementario ${inventoryItem.nombre} ya no tiene unidades disponibles.`,
              });
            }
          }

          additionalEquipment.push({
            inventario_id: Number(inventoryItem.inventario_id),
            equipo_id: inventoryItem.equipo_id ? Number(inventoryItem.equipo_id) : null,
            nombre: inventoryItem.nombre,
            tipo_inventario: inventoryItem.tipo_inventario,
            identificador: identifier,
            existencia_movimiento: existenceMovement,
          });
        }
      }

      const sessionUsuario = await fetchSessionUsuario(req);
      const cursosEquipo = solicitud.equipo_id
        ? await getCursosActivosDeEquipo(client, solicitud.equipo_id)
        : [];
      let entregaEntregaParsed = null;
      try {
        entregaEntregaParsed = parseCapacitacionEntregaPayload(
          payload.capacitacion_realizada_raw,
          cursosEquipo
        );
      } catch (parseErr) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Error en datos de capacitación durante entrega: ' + parseErr.message,
          error_capacitacion: true,
        });
      }
      let cursosMetaMap = null;
      if (entregaEntregaParsed) {
        cursosMetaMap = await validarCursosExistenActivos(client, entregaEntregaParsed.cursos);
      }

      const updateRequest = await client.query(
        `
          UPDATE solicitud_prestamo
          SET estado = 'activo',
              formato_payload = jsonb_set(
                CASE
                  WHEN $2::jsonb IS NULL THEN COALESCE(formato_payload, '{}'::jsonb)
                  ELSE jsonb_set(
                    COALESCE(formato_payload, '{}'::jsonb),
                    '{entrega_identificador}',
                    $2::jsonb,
                    TRUE
                  )
                END,
                '{entrega_equipos_adicionales}',
                $3::jsonb,
                TRUE
              ),
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'aprobado'
          RETURNING id
        `,
        [
          solicitud.id,
          deliveryInventoryIdentifier ? JSON.stringify(deliveryInventoryIdentifier) : null,
          JSON.stringify(additionalEquipment),
        ]
      );

      if (!updateRequest.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La solicitud ya fue procesada por otro usuario.',
        });
      }

      const entregaInsert = await client.query(
        `
          INSERT INTO entrega_equipo (
            solicitud_prestamo_id,
            fecha_entrega,
            fecha_devolucion_esperada,
            condicion_entrega,
            creado_por_id,
            firma_digital,
            fecha_firma,
            fecha_modificacion
          )
          VALUES (
            $1,
            CURRENT_TIMESTAMP,
            $2,
            $3,
            $4,
            $5,
            $6,
            CURRENT_TIMESTAMP
          )
          ON CONFLICT (solicitud_prestamo_id) DO UPDATE
          SET fecha_entrega = EXCLUDED.fecha_entrega,
              fecha_devolucion_esperada = EXCLUDED.fecha_devolucion_esperada,
              condicion_entrega = EXCLUDED.condicion_entrega,
              creado_por_id = EXCLUDED.creado_por_id,
              firma_digital = EXCLUDED.firma_digital,
              fecha_firma = EXCLUDED.fecha_firma,
              fecha_modificacion = CURRENT_TIMESTAMP
          RETURNING id, solicitud_prestamo_id
        `,
        [
          solicitud.id,
          solicitud.fecha_fin,
          payload.condicion_entrega,
          sessionUsuario?.id || null,
          sanitizeText(solicitud.firma_digital) || null,
          sanitizeText(solicitud.firma_digital) ? new Date() : null,
        ]
      );
      if (entregaInsert.rows?.length) {
        entregaEquipoInsertedId = Number(entregaInsert.rows[0].id) || null;
      }

      if (solicitud.equipo_id) {
        const updatePrimaryEquipment = await client.query(
          `
            UPDATE equipo
            SET estado = 'prestado',
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
              AND estado = 'disponible'
            RETURNING id
          `,
          [solicitud.equipo_id]
        );
        if (!updatePrimaryEquipment.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'El equipo principal ya no está disponible para esta entrega.',
          });
        }
      }

      const officialEquipmentForHistory = [
        ...(inventoryType === 'equipo_arka'
          ? [
              {
                equipo_id: solicitud.equipo_id,
                nombre: solicitud.equipo_nombre,
                identificador: deliveryInventoryIdentifier?.valor,
              },
            ]
          : []),
        ...additionalEquipment
          .filter((item) => item.tipo_inventario === 'equipo_arka')
          .map((item) => ({
            equipo_id: item.equipo_id,
            nombre: item.nombre,
            identificador: item.identificador?.valor,
          })),
      ];
      const equiposSinHojaVida = [];
      for (const item of officialEquipmentForHistory) {
        const recorded = await insertLoanLifecycleHistoryEvent(
          client,
          item.equipo_id,
          solicitud.id,
          {
            estado_anterior: 'Disponible',
            estado_nuevo: 'Prestado',
            descripcion:
              `Entrega del equipo ${item.nombre || ''} al usuario ${solicitud.usuario_id} ` +
              `en la solicitud de préstamo ${solicitud.id}. Identificador: ${item.identificador || 'No registrado'}.`,
            usuario: sessionUsuario?.documento || sessionUsuario?.nombre,
          }
        );
        if (!recorded) equiposSinHojaVida.push(item.nombre || String(item.equipo_id));
      }

      if (entregaEntregaParsed) {
        const usuarioPrestamista = await client.query(
          `SELECT u.id, u.documento, u.nombre, u.correo FROM usuario u WHERE u.id = $1 LIMIT 1`,
          [solicitud.usuario_id]
        );
        const userRow = usuarioPrestamista.rows[0] || null;
        const resCert = await insertCertificacionPrestamoTx(client, {
          cursosMetaMap,
          cursosEntrega: entregaEntregaParsed.cursos,
          facultadId: solicitud.facultad_id ? Number(solicitud.facultad_id) : null,
          documentoUsuario: userRow?.documento || null,
          usuarioId: solicitud.usuario_id,
          usuarioNombre: userRow?.nombre || null,
          solicitudId: solicitud.id,
          entregaEquipoId: entregaEquipoInsertedId,
          labDocumento: sessionUsuario?.documento || null,
          labNombre: sessionUsuario?.nombre || null,
          vigenciaMeses: entregaEntregaParsed.vigencia_meses,
        });
        certificacionesEntrega = {
          count: resCert.certificados.length,
          certificados: resCert.certificados,
          omitidos: resCert.omitidos,
          facultad_id: solicitud.facultad_id ? Number(solicitud.facultad_id) : null,
        };
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion:
          'Entregar equipo (Prestamo)' +
          (entregaEntregaParsed && certificacionesEntrega.count > 0
            ? ' | Capacitación PRESTAMO emitida: ' +
              certificacionesEntrega.count +
              ' certificado(s).'
            : ''),
        persona: `Solicitud: ${solicitud.id}`,
      });

      const responsePayload = {
        success: true,
        history_warning: equiposSinHojaVida.length > 0,
        message:
          'Equipo entregado y solicitud marcada como activa.' +
          (equiposSinHojaVida.length
            ? ` No se pudo registrar el evento de uso en la hoja de vida de: ${equiposSinHojaVida.join(', ')}.`
            : '') +
          (entregaEntregaParsed
            ? certificacionesEntrega.count > 0
              ? ' ' +
                certificacionesEntrega.count +
                ' certificación(es) de capacitación emitida(s) en la entrega (vigencia ' +
                entregaEntregaParsed.vigencia_meses +
                ' meses). El usuario ahora puede reservar equipos que requieran este curso sin validar EDX.'
              : certificacionesEntrega.omitidos.length > 0
                ? ' No se emitieron nuevas certificaciones: el usuario ya tenía activa(s) la(s) certificación(es) solicitada(s).'
                : ''
            : ''),
      };
      if (entregaEntregaParsed) {
        responsePayload.capacitacion_realizada = {
          activo: true,
          vigencia_meses: entregaEntregaParsed.vigencia_meses,
        };
        responsePayload.certificaciones_emitidas_en_entrega = certificacionesEntrega;
      }
      return res.json(responsePayload);
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error marcando equipo como prestado MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible registrar la entrega del equipo.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/entrega-equipos/:id/ultima-hora',
  requireEntregaEquiposAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_REQUEST_ASSIGN_LAST_MINUTE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para gestionar prestamos de ultima hora.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud seleccionada no es valida.',
      });
    }

    const documento = sanitizeText(
      req.body.documento || req.body.usuario_documento || req.body.codigo
    );

    if (!documento) {
      return res.status(400).json({
        success: false,
        message: 'Debes indicar el documento del usuario destino.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedDeliveryLoanRequest(req.params.id, scope, client);

      if (!solicitud) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (solicitud.estado !== 'aprobado') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Solo las solicitudes aprobadas pueden reasignarse por ultima hora.',
        });
      }

      const eligibility = buildLastMinuteEligibilityResult(
        solicitud.fecha_inicio,
        solicitud.fecha_fin
      );
      if (!eligibility.allowed) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: eligibility.message,
        });
      }

      const usuarioDestino = await fetchUserByDocumentOrCode(documento);
      if (!usuarioDestino?.id) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'El usuario destino no existe en el sistema.',
        });
      }

      const globalParameters = await fetchGlobalLoanPracticeParameters();
      const monthlyLoanLimit = Number(globalParameters.max_horas_mes_prestamos || 0);
      const requestedHours =
        (eligibility.endDate.getTime() - eligibility.now.getTime()) / (1000 * 60 * 60);
      if (Number.isFinite(monthlyLoanLimit) && monthlyLoanLimit > 0) {
        const usedHoursThisMonth = await calculateMonthlyLoanHours(usuarioDestino.id);
        if (usedHoursThisMonth + requestedHours > monthlyLoanLimit) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: `El usuario destino supera la cuota mensual de ${monthlyLoanLimit} hora(s) para prestamos.`,
          });
        }
      }

      const updateResult = await client.query(
        `
          UPDATE solicitud_prestamo
          SET estado = 'cancelado',
              motivo_rechazo = 'No asistiÃ³ - prestamo de ultima hora',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'aprobado'
          RETURNING id
        `,
        [solicitud.id]
      );

      if (!updateResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'Solicitud no encontrada o no elegible para ultima hora.',
        });
      }

      const queueMeta = JSON.stringify({
        tipo: 'ultima_hora',
        sourceSolicitudId: solicitud.id,
      });

      const queueResult = await client.query(
        `
          INSERT INTO cola_solicitud (
            tipo,
            estado,
            usuario_id,
            equipo_id,
            laboratorio,
            fecha_inicio,
            fecha_fin,
            observaciones,
            referencia_id
          )
          VALUES ('prestamo', 'pendiente', $1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING id, fecha_inicio, fecha_fin
        `,
        [
          usuarioDestino.id,
          solicitud.equipo_id,
          sanitizeText(solicitud.equipo_laboratorio),
          eligibility.now,
          eligibility.endDate,
          queueMeta,
          solicitud.id,
          solicitud.id,
        ]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Prestamo de ultima hora',
        persona: `Solicitud base: ${solicitud.id} - Cola ultima hora: ${queueResult.rows[0]?.id || '-'}`,
      });

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/ultima_hora_pendiente_firma',
        recipient: usuarioDestino.correo,
        subject: 'Prestamo de ultima hora disponible (firma requerida)',
        variables: {
          usuarioNombre: usuarioDestino.nombre || 'Usuario',
          solicitudId: queueResult.rows[0]?.id || '',
          equipoNombre: solicitud.equipo_nombre || 'Equipo',
          fechaInicio: formatPdfDateTime(queueResult.rows[0]?.fecha_inicio || eligibility.now),
          fechaFin: formatPdfDateTime(queueResult.rows[0]?.fecha_fin || eligibility.endDate),
          appUrl: getMilabAppUrl(),
          seguimientoPath: '/prestamos/mis-solicitudes',
        },
        correlationId: `prestamo-ultima-hora-cola-${queueResult.rows[0]?.id || 'nuevo'}`,
      });

      return res.json({
        success: true,
        message:
          'Prestamo de ultima hora enviado. El usuario debe firmar y enviar desde "Mis solicitudes" para poder entregarlo.',
        colaId: queueResult.rows[0]?.id || null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error procesando prestamo de ultima hora MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible procesar el prestamo de ultima hora.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/mis-solicitudes/ultima-hora/:colaId/aceptar',
  requireMisSolicitudesAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.colaId)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud de ultima hora no es valida.',
      });
    }

    const firmaDigital = sanitizeText(req.body?.firma_digital || req.body?.firmaDigital);
    if (!firmaDigital || firmaDigital.length < 5) {
      return res.status(400).json({
        success: false,
        message: 'La firma digital es obligatoria.',
      });
    }

    try {
      const usuario = await fetchSessionUsuario(req);
      if (!usuario?.id) {
        return res.status(401).json({
          success: false,
          message: 'No fue posible identificar el usuario de la sesion.',
        });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const colaResult = await client.query(
          `
            SELECT
              c.id,
              c.usuario_id,
              c.equipo_id,
              c.fecha_inicio,
              c.fecha_fin,
              c.observaciones,
              c.referencia_id,
              c.estado,
              e.nombre AS equipo_nombre,
              e.codigo AS equipo_codigo,
              e.laboratorio AS equipo_laboratorio,
              COALESCE(e.facultad, f.nombre) AS equipo_facultad
            FROM cola_solicitud c
            JOIN equipo_catalogo e ON e.id = c.equipo_id
            LEFT JOIN ual u
              ON UPPER(u.nombre) = UPPER(e.laboratorio)
            LEFT JOIN dependencia_facultad f
              ON f.dependencia_facultad_id = u.facultad_id
            WHERE c.id = $1
              AND c.tipo = 'prestamo'
              AND c.estado = 'pendiente'
              AND c.usuario_id = $2
            LIMIT 1
          `,
          [req.params.colaId, usuario.id]
        );

        const cola = colaResult.rows[0];
        if (!cola) {
          await client.query('ROLLBACK');
          return res.status(404).json({
            success: false,
            message: 'La solicitud de ultima hora no existe o ya fue procesada.',
          });
        }

        if (await equipoBloqueadoPorMantenimiento(client, cola.equipo_id)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: MENSAJE_EQUIPO_EN_MANTENIMIENTO,
          });
        }

        let meta = null;
        if (cola.observaciones) {
          try {
            meta = JSON.parse(String(cola.observaciones));
          } catch {
            meta = null;
          }
        }

        const metaType = sanitizeText(meta?.tipo);
        const sourceSolicitudId = meta?.sourceSolicitudId || cola.referencia_id;
        if (metaType !== 'ultima_hora' || !isValidLoanRequestId(sourceSolicitudId)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'Esta solicitud no corresponde a una asignacion de ultima hora.',
          });
        }

        const sourceResult = await client.query(
          `
            SELECT id, categoria_practica, ambito_prestamo
            FROM solicitud_prestamo
            WHERE id = $1
            LIMIT 1
          `,
          [sourceSolicitudId]
        );
        const sourceSolicitud = sourceResult.rows[0] || {};
        const categoria = sourceSolicitud.categoria_practica || 'academica';

        const globalParameters = await fetchGlobalLoanPracticeParameters();
        const monthlyLoanLimit = Number(globalParameters.max_horas_mes_prestamos || 0);
        const requestedHours =
          (new Date(cola.fecha_fin).getTime() - new Date().getTime()) / (1000 * 60 * 60);
        if (Number.isFinite(monthlyLoanLimit) && monthlyLoanLimit > 0) {
          const usedHoursThisMonth = await calculateMonthlyLoanHours(usuario.id);
          if (usedHoursThisMonth + Math.max(0, requestedHours) > monthlyLoanLimit) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              success: false,
              message: `Superas la cuota mensual de ${monthlyLoanLimit} hora(s) para prestamos.`,
            });
          }
        }

        const fechaInicio = new Date();
        const fechaFin = new Date(cola.fecha_fin);
        if (!fechaFin || Number.isNaN(fechaFin.getTime()) || fechaFin <= fechaInicio) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: 'La franja de ultima hora ya no esta vigente.',
          });
        }

        const insertResult = await client.query(
          `
            INSERT INTO solicitud_prestamo (
              usuario_id,
              equipo_id,
              fecha_inicio,
              fecha_fin,
              justificacion_academica,
              ambito_prestamo,
              categoria_practica,
              estado,
              tipo_aprobacion,
              firma_digital,
              fecha_firma
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING id, fecha_inicio, fecha_fin
          `,
          [
            usuario.id,
            cola.equipo_id,
            fechaInicio,
            fechaFin,
            'Prestamo de ultima hora',
            sourceSolicitud.ambito_prestamo || 'interno',
            categoria,
            'aprobado',
            'manual',
            firmaDigital,
            new Date(),
          ]
        );

        const sessionUsuario = await fetchSessionUsuario(req);
        await updateQueueEntryStatusById(client, cola.id, 'atendida', sessionUsuario?.id || null);

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Prestamo de ultima hora',
          persona: `Solicitud base: ${sourceSolicitudId} - Cola: ${cola.id} - Nueva solicitud: ${insertResult.rows[0]?.id || '-'}`,
        });

        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/reserva_aprobada',
          recipient: usuario.correo,
          subject: 'Solicitud de prestamo aprobada (Ultima hora)',
          variables: {
            usuarioNombre: usuario.nombre || 'Usuario',
            solicitudId: insertResult.rows[0]?.id || '',
            equipoNombre: cola.equipo_nombre || 'Equipo',
            fechaInicio: formatPdfDateTime(insertResult.rows[0]?.fecha_inicio || fechaInicio),
            fechaFin: formatPdfDateTime(insertResult.rows[0]?.fecha_fin || fechaFin),
            appUrl: getMilabAppUrl(),
          },
          correlationId: `prestamo-ultima-hora-aceptada-${insertResult.rows[0]?.id || 'nuevo'}`,
        });

        return res.json({
          success: true,
          message:
            'Solicitud de ultima hora enviada correctamente. Acercate al laboratorio por el equipo.',
          solicitudId: insertResult.rows[0]?.id || null,
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error aceptando prestamo de ultima hora MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible enviar la solicitud de ultima hora.'
        ),
      });
    }
  }
);

router.post(
  '/cola/prestamos/:id/asignar-ultima-hora',
  requireEntregaEquiposAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_REQUEST_ASSIGN_LAST_MINUTE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para asignar solicitudes en cola por ultima hora.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id) || !isValidLoanRequestId(req.body?.solicitud_id)) {
      return res.status(400).json({
        success: false,
        message: 'Los datos de la solicitud en cola no son validos.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedDeliveryLoanRequest(req.body.solicitud_id, scope, client);

      if (!solicitud) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud base no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (solicitud.estado !== 'aprobado') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Solo las solicitudes aprobadas pueden reasignarse desde cola.',
        });
      }

      const eligibility = buildLastMinuteEligibilityResult(
        solicitud.fecha_inicio,
        solicitud.fecha_fin
      );
      if (!eligibility.allowed) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: eligibility.message,
        });
      }

      const queueResult = await client.query(
        `
          SELECT id, usuario_id, equipo_id, referencia_id
          FROM cola_solicitud
          WHERE id = $1
            AND tipo = 'prestamo'
            AND estado = 'pendiente'
          FOR UPDATE
        `,
        [req.params.id]
      );

      const cola = queueResult.rows[0] || null;
      if (!cola) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud en cola no existe o ya fue gestionada.',
        });
      }

      if (!cola.referencia_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'La solicitud en cola no tiene una referencia valida.',
        });
      }

      if (Number(cola.equipo_id || 0) !== Number(solicitud.equipo_id || 0)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'La solicitud en cola no corresponde al mismo equipo.',
        });
      }

      const queuedLoanResult = await client.query(
        `
          SELECT id, usuario_id, equipo_id, fecha_fin
          FROM solicitud_prestamo
          WHERE id = $1
            AND estado = 'en_cola'
          FOR UPDATE
        `,
        [cola.referencia_id]
      );

      const solicitudEnCola = queuedLoanResult.rows[0] || null;
      if (!solicitudEnCola) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud en cola ya no se encuentra disponible para reasignacion.',
        });
      }

      if (Number(solicitudEnCola.usuario_id) !== Number(cola.usuario_id)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'La solicitud en cola no coincide con el usuario registrado en la cola.',
        });
      }

      if (Number(solicitudEnCola.equipo_id) !== Number(solicitud.equipo_id)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'La solicitud en cola no corresponde al equipo seleccionado.',
        });
      }

      const globalParameters = await fetchGlobalLoanPracticeParameters();
      const monthlyLoanLimit = Number(globalParameters.max_horas_mes_prestamos || 0);
      const requestedHours =
        (eligibility.endDate.getTime() - eligibility.now.getTime()) / (1000 * 60 * 60);
      if (Number.isFinite(monthlyLoanLimit) && monthlyLoanLimit > 0) {
        const usedHoursThisMonth = await calculateMonthlyLoanHours(solicitudEnCola.usuario_id);
        if (usedHoursThisMonth + requestedHours > monthlyLoanLimit) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: `El usuario destino supera la cuota mensual de ${monthlyLoanLimit} hora(s) para prestamos.`,
          });
        }
      }

      await client.query(
        `
          UPDATE solicitud_prestamo
          SET estado = 'cancelado',
              motivo_rechazo = 'No asistiÃ³ - asignado desde cola',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'aprobado'
        `,
        [solicitud.id]
      );

      await client.query(
        `
          UPDATE solicitud_prestamo
          SET estado = 'aprobado',
              tipo_aprobacion = 'manual',
              fecha_inicio = CURRENT_TIMESTAMP,
              fecha_fin = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'en_cola'
        `,
        [solicitudEnCola.id, eligibility.endDate]
      );

      const sessionUsuario = await fetchSessionUsuario(req);
      await client.query(
        `
          UPDATE cola_solicitud
          SET estado = 'atendida',
              atendida_por_id = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [cola.id, sessionUsuario?.id || null]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Asignar cola prestamo (Ultima hora)',
        persona: `Cola: ${cola.id} - Solicitud: ${solicitudEnCola.id}`,
      });

      const recipientProfile = await fetchUserNotificationProfile(solicitudEnCola.usuario_id);
      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/reserva_aprobada',
        recipient: recipientProfile?.correo,
        subject: 'Solicitud de prestamo aprobada',
        variables: {
          usuarioNombre: recipientProfile?.nombre || 'Usuario',
          solicitudId: solicitudEnCola.id,
          equipoNombre: solicitud.equipo_nombre || 'Equipo',
          fechaInicio: formatPdfDateTime(new Date()),
          fechaFin: formatPdfDateTime(eligibility.endDate),
          appUrl: getMilabAppUrl(),
        },
        correlationId: `prestamo-cola-atendida-${solicitudEnCola.id}`,
      });

      return res.json({
        success: true,
        message: 'Solicitud en cola asignada por ultima hora.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error asignando cola de ultima hora MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible asignar la solicitud en cola.'),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/entrega-equipos/:id/recibir',
  requireEntregaEquiposAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_RECEIVE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para registrar devoluciones de equipos.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud seleccionada no es valida.',
      });
    }

    const payload = buildLoanReturnPayload(req.body);
    if (!payload.condicion_devolucion) {
      return res.status(400).json({
        success: false,
        message: 'La condicion de la devolucion es obligatoria.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedDeliveryLoanRequest(req.params.id, scope, client);

      if (!solicitud) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (solicitud.estado !== 'activo') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Solo las solicitudes activas pueden registrarse como devueltas.',
        });
      }

      if (solicitud.incidencia_activa || solicitud.equipo_estado === 'mantenimiento') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'El equipo tiene una incidencia activa y no puede recibirse hasta resolverla.',
        });
      }

      const signature = sanitizeText(solicitud.firma_digital);
      if (!signature) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message:
            'La solicitud no tiene una firma digital registrada; no es posible completar la devolución.',
        });
      }

      const deliveryFormat = sanitizeJsonObject(solicitud.formato_payload) || {};
      const complementaryItemsInCirculation = Array.isArray(
        deliveryFormat.entrega_equipos_adicionales
      )
        ? deliveryFormat.entrega_equipos_adicionales.filter(
            (item) =>
              item?.tipo_inventario === 'complementario' &&
              item.existencia_movimiento &&
              isValidLoanRequestId(item.inventario_id)
          )
        : [];
      for (const item of complementaryItemsInCirculation) {
        const restored = await transferComplementaryInventoryUnit(
          client,
          Number(item.inventario_id),
          'CIRCULACION',
          'EXISTENCIA',
          item.existencia_movimiento
        );
        if (!restored) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: `No fue posible devolver la unidad de ${item.nombre || 'inventario complementario'} al stock.`,
          });
        }
      }

      const additionalEquipmentIds = Array.isArray(deliveryFormat.entrega_equipos_adicionales)
        ? deliveryFormat.entrega_equipos_adicionales
            .filter(
              (item) =>
                item?.tipo_inventario === 'equipo_arka' && isValidLoanRequestId(item.equipo_id)
            )
            .map((item) => Number(item.equipo_id))
        : [];
      if (additionalEquipmentIds.length) {
        const additionalIncidents = await client.query(
          `
            SELECT equipo_id
            FROM incidencia
            WHERE equipo_id = ANY($1::int[])
              AND estado <> 'cerrada'
            LIMIT 1
          `,
          [additionalEquipmentIds]
        );
        if (additionalIncidents.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message:
              'Uno de los equipos oficiales adicionales tiene una incidencia activa y no puede recibirse hasta resolverla.',
          });
        }
      }

      const updateRequest = await client.query(
        `
          UPDATE solicitud_prestamo
          SET estado = 'finalizado',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'activo'
          RETURNING id
        `,
        [solicitud.id]
      );

      await client.query(
        `
          INSERT INTO entrega_equipo (
            solicitud_prestamo_id,
            fecha_entrega,
            fecha_devolucion_esperada,
            condicion_entrega,
            fecha_devolucion_real,
            condicion_devolucion,
            lista_componentes,
            firma_digital,
            fecha_modificacion
          )
          VALUES (
            $1,
            $2,
            $3,
            $4,
            CURRENT_TIMESTAMP,
            $5,
            $6,
            $7,
            CURRENT_TIMESTAMP
          )
          ON CONFLICT (solicitud_prestamo_id) DO UPDATE
          SET fecha_entrega = EXCLUDED.fecha_entrega,
              fecha_devolucion_esperada = EXCLUDED.fecha_devolucion_esperada,
              condicion_entrega = EXCLUDED.condicion_entrega,
              fecha_devolucion_real = CURRENT_TIMESTAMP,
              condicion_devolucion = EXCLUDED.condicion_devolucion,
              lista_componentes = EXCLUDED.lista_componentes,
              fecha_modificacion = CURRENT_TIMESTAMP
        `,
        [
          solicitud.id,
          solicitud.fecha_entrega || null,
          solicitud.fecha_fin || null,
          solicitud.condicion_entrega || 'Sin registro previo de entrega',
          payload.condicion_devolucion,
          JSON.stringify(payload.lista_componentes),
          signature,
        ]
      );

      if (!updateRequest.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La solicitud ya fue procesada por otro usuario.',
        });
      }

      await client.query(
        `
          UPDATE equipo
          SET estado = 'disponible',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [solicitud.equipo_id]
      );

      if (additionalEquipmentIds.length) {
        const returnedAdditionalEquipment = await client.query(
          `
            UPDATE equipo
            SET estado = 'disponible',
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = ANY($1::int[])
              AND estado = 'prestado'
            RETURNING id
          `,
          [additionalEquipmentIds]
        );
        if (returnedAdditionalEquipment.rows.length !== additionalEquipmentIds.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message:
              'No se pudo liberar uno o más equipos oficiales adicionales; verifica su estado antes de recibir la solicitud.',
          });
        }
      }

      const officialEquipmentForHistory = [
        ...(String(solicitud.tipo_inventario || '').toLowerCase() === 'equipo_arka'
          ? [
              {
                equipo_id: solicitud.equipo_id,
                nombre: solicitud.equipo_nombre,
                identificador: deliveryFormat.entrega_identificador?.valor,
              },
            ]
          : []),
        ...(Array.isArray(deliveryFormat.entrega_equipos_adicionales)
          ? deliveryFormat.entrega_equipos_adicionales
              .filter(
                (item) =>
                  item?.tipo_inventario === 'equipo_arka' && isValidLoanRequestId(item.equipo_id)
              )
              .map((item) => ({
                equipo_id: Number(item.equipo_id),
                nombre: item.nombre,
                identificador: item.identificador?.valor,
              }))
          : []),
      ];
      const equiposSinHojaVida = [];
      for (const item of officialEquipmentForHistory) {
        const recorded = await insertLoanLifecycleHistoryEvent(
          client,
          item.equipo_id,
          solicitud.id,
          {
            estado_anterior: 'Prestado',
            estado_nuevo: 'Disponible',
            descripcion:
              `Devolución recibida del equipo ${item.nombre || ''} para la solicitud de préstamo ${solicitud.id}. ` +
              `Identificador: ${item.identificador || 'No registrado'}. Condición: ${payload.condicion_devolucion}.`,
            usuario: req.session?.user?.documento || req.session?.user?.nombre,
          }
        );
        if (!recorded) equiposSinHojaVida.push(item.nombre || String(item.equipo_id));
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Recibir equipo (Finalizar Prestamo)',
        persona: `Solicitud: ${solicitud.id}`,
      });

      return res.json({
        success: true,
        history_warning: equiposSinHojaVida.length > 0,
        message:
          'Equipo recibido y devolucion registrada' +
          (equiposSinHojaVida.length
            ? ` No se pudo registrar el evento de devolución en la hoja de vida de: ${equiposSinHojaVida.join(', ')}.`
            : ''),
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error recibiendo equipo MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible registrar la devolucion del equipo.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/entrega-equipos/:id/incidencia',
  requireEntregaEquiposAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_INCIDENT_CREATE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para registrar incidencias.',
    limit: 'loginOnly',
  }),
  parseIncidentEvidenceUpload,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud seleccionada no es valida.',
      });
    }

    const payload = buildIncidentPayload(req.body);
    if (!payload.tipo_incidencia || !payload.descripcion) {
      return res.status(400).json({
        success: false,
        message: 'El tipo y la descripcion de la incidencia son obligatorios.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const solicitud = await fetchManagedDeliveryLoanRequest(req.params.id, scope, client);

      if (!solicitud) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (solicitud.estado !== 'activo') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Solo los prestamos activos pueden reportar incidencias.',
        });
      }

      const sessionUsuario = await fetchSessionUsuario(req);
      const incidentState = resolveIncidentReporterState(sessionUsuario);
      const insertColumns = [
        'equipo_id',
        'solicitud_prestamo_id',
        'entrega_equipo_id',
        'origen',
        'reportado_por_id',
        'documento_que_reporto',
        'nombre_que_reporto',
        'tipo_incidencia',
        'descripcion',
        'estado',
        'evidencia_foto',
        'evidencia_mime',
        'fecha_modificacion',
      ];
      const insertValues = [
        solicitud.equipo_id,
        solicitud.id,
        solicitud.entrega_id,
        'prestamo',
        sessionUsuario?.id || null,
        sessionUsuario?.documento || null,
        sessionUsuario?.nombre || null,
        payload.tipo_incidencia,
        payload.descripcion,
        incidentState,
        req.file?.buffer || null,
        req.file?.mimetype || null,
        new Date(),
      ];

      const incidentResult = await client.query(
        `
          INSERT INTO incidencia (
            ${insertColumns.join(', ')}
          )
          VALUES (${insertValues
            .map(function (_, index) {
              return `$${index + 1}`;
            })
            .join(', ')})
          RETURNING id
        `,
        insertValues
      );

      await client.query(
        `
          UPDATE equipo
          SET estado = 'mantenimiento',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [solicitud.equipo_id]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Reportar incidencia',
        persona: `Equipo: ${solicitud.equipo_id}`,
      });

      const recipientProfile = await fetchUserNotificationProfile(solicitud.usuario_id);
      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/incidencia_creada',
        recipient: recipientProfile?.correo,
        subject: 'Incidencia registrada en tu prestamo',
        variables: {
          usuarioNombre: recipientProfile?.nombre || 'Usuario',
          solicitudId: solicitud.id,
          equipoNombre: solicitud.equipo_nombre || 'Equipo',
          tipoIncidencia: payload.tipo_incidencia,
          descripcion: payload.descripcion,
          appUrl: getMilabAppUrl(),
        },
        correlationId: `prestamo-incidencia-${incidentResult.rows[0]?.id || solicitud.id}`,
      });

      return res.json({
        success: true,
        message:
          incidentState === 'pendiente_confirmacion'
            ? 'Incidencia registrada en estado pendiente de aprobacion.'
            : 'Incidencia registrada y equipo puesto en mantenimiento.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error registrando incidencia MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible registrar la incidencia.'),
      });
    } finally {
      client.release();
    }
  }
);

router.get('/incidencias', requireIncidenciasAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    let incidencias = [];

    if (scope.unrestricted || scope.facultyIds.length) {
      const params = [];
      const whereParts = ['1 = 1'];

      if (!scope.unrestricted) {
        params.push(scope.facultyIds);
        whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
      }

      const laboratoryClause = buildLaboratoryNameScopeClause(
        'COALESCE(e.laboratorio, rp.laboratorio)',
        scope,
        params
      );
      if (laboratoryClause) {
        whereParts.push(laboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const result = await pool.query(
        `
          SELECT
            i.id,
            i.equipo_id,
            i.solicitud_prestamo_id,
            i.reserva_practica_id,
            i.entrega_equipo_id,
            i.origen,
            i.practica_tipo,
            i.tipo_incidencia,
            i.descripcion,
            i.estado,
            i.descripcion_cierre,
            i.sancion_tipo,
            i.sancion_detalle,
            CASE WHEN i.evidencia_foto IS NOT NULL THEN TRUE ELSE FALSE END AS tiene_evidencia,
            i.fecha_creacion,
            i.fecha_modificacion,
            COALESCE(e.codigo, CONCAT('PR-', i.reserva_practica_id::text)) AS equipo_codigo,
            CASE
              WHEN i.origen = 'practica' THEN CONCAT('Practica ', COALESCE(i.practica_tipo, rp.tipo_practica, ''))
              ELSE e.nombre
            END AS equipo_nombre,
            COALESCE(e.laboratorio, rp.laboratorio) AS laboratorio,
            COALESCE(e.facultad, f.nombre, rp.facultad) AS facultad,
            u.nombre AS reportado_por_nombre,
            u.documento AS reportado_por_documento,
            COALESCE(sp.estado, rp.estado) AS solicitud_estado
          FROM incidencia i
          LEFT JOIN equipo_catalogo e
            ON e.id = i.equipo_id
          LEFT JOIN usuario u
            ON u.id = i.reportado_por_id
          LEFT JOIN solicitud_prestamo sp
            ON sp.id = i.solicitud_prestamo_id
          LEFT JOIN reserva_practica rp
            ON rp.id = i.reserva_practica_id
          LEFT JOIN LATERAL (
            SELECT
              ual_id,
              facultad_id,
              nombre
            FROM ual
            WHERE UPPER(nombre) = UPPER(COALESCE(e.laboratorio, rp.laboratorio))
            ORDER BY ual_id ASC
            LIMIT 1
          ) ul ON TRUE
          LEFT JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = ul.facultad_id
          WHERE ${whereParts.join(' AND ')}
          ORDER BY
            CASE i.estado
              WHEN 'pendiente_confirmacion' THEN 1
              WHEN 'abierta' THEN 2
              WHEN 'pendiente_cierre' THEN 3
              ELSE 4
            END ASC,
            i.fecha_creacion DESC,
            i.id DESC
        `,
        params
      );

      incidencias = result.rows || [];
    }

    return res.render('home/prestamos/solicitudes/incidencias', {
      incidencias,
      capabilities: buildPrestamosCapabilities(req.session?.user || null),
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
      user: req.session?.user || null,
    });
  } catch (error) {
    console.error('Error cargando incidencias MiLab:', error);
    return res.render('home/prestamos/solicitudes/incidencias', {
      incidencias: [],
      capabilities: buildPrestamosCapabilities(req.session?.user || null),
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(error, 'No fue posible cargar las incidencias.'),
      user: req.session?.user || null,
    });
  }
});

router.get('/incidencias/:id/imagen', requireIncidenciasAuthorized, async function (req, res) {
  if (!isValidLoanRequestId(req.params.id)) {
    return res.status(400).send('La incidencia seleccionada no es valida.');
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const params = [req.params.id];
    const facultyCondition = scope?.unrestricted
      ? ''
      : 'AND f.dependencia_facultad_id = ANY($2::int[])';
    if (!scope?.unrestricted) {
      if (!scope?.facultyIds?.length) {
        return res.status(404).send('La evidencia no existe o no esta disponible.');
      }
      params.push(scope.facultyIds);
    }

    const laboratoryCondition = buildLaboratoryNameScopeClause(
      'COALESCE(e.laboratorio, rp.laboratorio)',
      scope,
      params
    );

    const result = await pool.query(
      `
        SELECT i.evidencia_foto, i.evidencia_mime
        FROM incidencia i
        LEFT JOIN equipo_catalogo e
          ON e.id = i.equipo_id
        LEFT JOIN reserva_practica rp
          ON rp.id = i.reserva_practica_id
        LEFT JOIN LATERAL (
          SELECT
            ual_id,
            facultad_id,
            nombre
          FROM ual
          WHERE UPPER(nombre) = UPPER(COALESCE(e.laboratorio, rp.laboratorio))
          ORDER BY ual_id ASC
          LIMIT 1
        ) ul ON TRUE
        LEFT JOIN dependencia_facultad f
          ON f.dependencia_facultad_id = ul.facultad_id
        WHERE i.id = $1
          ${facultyCondition}
          ${laboratoryCondition}
        LIMIT 1
      `,
      params
    );

    const incident = result.rows[0];
    if (!incident?.evidencia_foto) {
      return res.status(404).send('La evidencia no existe o no esta disponible.');
    }

    res.setHeader('Content-Type', incident.evidencia_mime || 'image/jpeg');
    return res.send(incident.evidencia_foto);
  } catch (error) {
    console.error('Error obteniendo evidencia de incidencia MiLab:', error);
    return res.status(500).send('No fue posible obtener la evidencia fotografica.');
  }
});

router.post(
  '/incidencias/:id/aprobar',
  requireIncidenciasAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_INCIDENT_APPROVE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para aprobar incidencias.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    // #region debug-point A:incidencia-aprobar-timeout
    console.warn('[DBG incidencia-aprobar-timeout] 0 enter route', {
      requestId: req.id || req.requestId || null,
      incidentId: req.params.id,
      userId: req.session?.user?.id || null,
      userRole: req.session?.user?.tipo || null,
    });
    // #endregion
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La incidencia seleccionada no es valida.',
      });
    }

    const sessionUsuario = await fetchSessionUsuario(req);
    if (!canApproveIncident(sessionUsuario)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permisos para aprobar incidencias.',
      });
    }

    const payload = buildIncidentPayload(req.body);
    const pazYSalvoDecisionPayload = buildPazYSalvoDecisionPayload(req.body);
    if (!payload.sancion_tipo) {
      return res.status(400).json({
        success: false,
        message: 'Debes seleccionar la medida o sancion aplicada.',
      });
    }

    if (!PAZ_Y_SALVO_DECISION_OPTIONS.has(pazYSalvoDecisionPayload.decision)) {
      return res.status(400).json({
        success: false,
        message: 'Debes seleccionar el impacto sobre el paz y salvo institucional.',
      });
    }

    if (!pazYSalvoDecisionPayload.justificacion) {
      return res.status(400).json({
        success: false,
        message: 'Debes registrar una justificaciÃ³n para la decisiÃ³n sobre paz y salvo.',
      });
    }

    const client = await pool.connect();

    try {
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 1 before BEGIN', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
      });
      // #endregion
      await client.query('BEGIN');
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn(
        '[DBG incidencia-aprobar-timeout] 2 after BEGIN / before ensureIncidentApprovalSchema',
        {
          requestId: req.id || req.requestId || null,
          incidentId: req.params.id,
        }
      );
      // #endregion
      await ensureIncidentApprovalSchema(client);
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn(
        '[DBG incidencia-aprobar-timeout] 3 after ensureIncidentApprovalSchema / before resolveLoanManagementScope',
        {
          requestId: req.id || req.requestId || null,
          incidentId: req.params.id,
        }
      );
      // #endregion

      const scope = await resolveLoanManagementScope(req);
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn(
        '[DBG incidencia-aprobar-timeout] 4 after resolveLoanManagementScope / before fetchManagedIncident',
        {
          requestId: req.id || req.requestId || null,
          incidentId: req.params.id,
          unrestricted: Boolean(scope?.unrestricted),
          facultyIds: Array.isArray(scope?.facultyIds) ? scope.facultyIds : [],
          laboratoryNames: Array.isArray(scope?.laboratoryNames) ? scope.laboratoryNames : [],
        }
      );
      // #endregion
      const incidencia = await fetchManagedIncident(req.params.id, scope, client);
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 5 after fetchManagedIncident', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
        found: Boolean(incidencia),
        estado: incidencia?.estado || null,
        equipoId: incidencia?.equipo_id || null,
        usuarioSancionadoId: incidencia?.usuario_sancionado_id || null,
        ualId: incidencia?.ual_id || null,
      });
      // #endregion

      if (!incidencia) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La incidencia no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (incidencia.estado !== 'pendiente_confirmacion') {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Solo las incidencias pendientes de aprobacion pueden aprobarse.',
        });
      }

      const actorLabel =
        sanitizeText(req.session?.user?.nombre) || sanitizeText(req.session?.user?.documento);
      let multaId = null;
      const shouldBlock = pazYSalvoDecisionPayload.decision === 'bloquear';

      if (shouldBlock) {
        // #region debug-point A:incidencia-aprobar-timeout
        console.warn('[DBG incidencia-aprobar-timeout] 6 before createBlockingFineFromIncident', {
          requestId: req.id || req.requestId || null,
          incidentId: req.params.id,
          shouldBlock,
          decision: pazYSalvoDecisionPayload.decision,
        });
        // #endregion
        multaId = await createBlockingFineFromIncident(
          {
            incidencia,
            sancionTipo: payload.sancion_tipo,
            sancionDetalle: payload.sancion_detalle,
            justificacion: pazYSalvoDecisionPayload.justificacion,
            actorLabel,
          },
          client
        );
        // #region debug-point A:incidencia-aprobar-timeout
        console.warn('[DBG incidencia-aprobar-timeout] 7 after createBlockingFineFromIncident', {
          requestId: req.id || req.requestId || null,
          incidentId: req.params.id,
          multaId,
        });
        // #endregion
      }

      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 8 before UPDATE incidencia', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
        shouldBlock,
        multaId,
      });
      // #endregion
      await client.query(
        `
          UPDATE incidencia
          SET estado = 'abierta',
              sancion_tipo = $2,
              sancion_detalle = $3,
              paz_y_salvo_bloqueo_decision = $4,
              paz_y_salvo_decision_justificacion = $5,
              paz_y_salvo_decision_by_id = $6,
              paz_y_salvo_decision_at = CURRENT_TIMESTAMP,
              paz_y_salvo_bloquea = $7,
              paz_y_salvo_multa_id = $8,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [
          incidencia.id,
          payload.sancion_tipo,
          payload.sancion_detalle || null,
          pazYSalvoDecisionPayload.decision,
          pazYSalvoDecisionPayload.justificacion,
          sessionUsuario?.id || null,
          shouldBlock,
          multaId,
        ]
      );
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn(
        '[DBG incidencia-aprobar-timeout] 9 after UPDATE incidencia / before UPDATE equipo',
        {
          requestId: req.id || req.requestId || null,
          incidentId: req.params.id,
        }
      );
      // #endregion

      if (incidencia.equipo_id) {
        await client.query(
          `
          UPDATE equipo
          SET estado = 'mantenimiento',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
          [incidencia.equipo_id]
        );
      }
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 10 after UPDATE equipo / before COMMIT', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
        equipoId: incidencia.equipo_id,
      });
      // #endregion

      await client.query('COMMIT');
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 11 after COMMIT / before audit log 1', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
        multaId,
      });
      // #endregion

      await registerPrestamosAuditEntry({
        req,
        accion: 'Aprobar incidencia (Coordinador)',
        persona: `Incidencia: ${incidencia.id}`,
      });
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 12 after audit log 1 / before audit log 2', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
      });
      // #endregion

      await registerPrestamosAuditEntry({
        req,
        accion: 'Definir impacto paz y salvo (Incidencia)',
        persona: `Incidencia: ${incidencia.id} | paz_y_salvo: ${pazYSalvoDecisionPayload.decision}`,
      });
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] 13 after audit log 2 / before response', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
      });
      // #endregion

      return res.json({
        success: true,
        message: shouldBlock
          ? 'Incidencia aprobada y sanciÃ³n aplicada con bloqueo de paz y salvo.'
          : 'Incidencia aprobada sin bloqueo de paz y salvo.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      // #region debug-point A:incidencia-aprobar-timeout
      console.error('[DBG incidencia-aprobar-timeout] catch error', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
        error: {
          message: error?.message,
          code: error?.code,
          stack: error?.stack,
        },
      });
      // #endregion
      console.error('Error aprobando incidencia MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible aprobar la incidencia.'),
      });
    } finally {
      // #region debug-point A:incidencia-aprobar-timeout
      console.warn('[DBG incidencia-aprobar-timeout] finally release client', {
        requestId: req.id || req.requestId || null,
        incidentId: req.params.id,
      });
      // #endregion
      client.release();
    }
  }
);

const requirePazYSalvoReviewAccess = requirePermissions(
  APP_PERMISSIONS.PRESTAMOS_INCIDENT_APPROVE,
  {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para administrar sanciones sin bloqueo.',
    limit: 'loginOnly',
  }
);

router.get(
  '/coordinador/sanciones-pendientes-bloqueo',
  [requirePazYSalvoReviewAccess],
  async function (req, res) {
    try {
      await ensureIncidentApprovalSchema();
      const scope = await resolveLoanManagementScope(req);

      const today = new Date();
      const defaultFrom = new Date(today);
      defaultFrom.setMonth(defaultFrom.getMonth() - 6);

      const rawDesde = sanitizeText(req.query.desde);
      const rawHasta = sanitizeText(req.query.hasta);
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
      const desde =
        rawDesde && dateRegex.test(rawDesde) ? rawDesde : defaultFrom.toISOString().slice(0, 10);
      const hasta =
        rawHasta && dateRegex.test(rawHasta) ? rawHasta : today.toISOString().slice(0, 10);

      const params = [desde, hasta];
      const whereParts = [
        "i.paz_y_salvo_bloqueo_decision = 'no_bloquear'",
        'i.paz_y_salvo_bloquea = FALSE',
        'i.paz_y_salvo_decision_at IS NOT NULL',
        'i.paz_y_salvo_decision_at::date >= $1::date',
        'i.paz_y_salvo_decision_at::date <= $2::date',
      ];

      if (scope?.unrestricted) {
        // no-op
      } else if (scope?.facultyIds?.length) {
        params.push(scope.facultyIds);
        whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
      } else {
        return res.render('home/prestamos/coordinador/sanciones_pendientes_bloqueo', {
          incidencias: [],
          filtros: { desde, hasta },
          successMessage: sanitizeText(req.query.success),
          errorMessage: sanitizeText(req.query.error),
          user: req.session?.user || null,
        });
      }

      const laboratoryClause = buildLaboratoryNameScopeClause('e.laboratorio', scope, params);
      if (laboratoryClause) {
        whereParts.push(laboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const result = await pool.query(
        `
          SELECT
            i.id,
            i.tipo_incidencia,
            i.descripcion,
            i.sancion_tipo,
            i.sancion_detalle,
            i.paz_y_salvo_decision_justificacion,
            i.paz_y_salvo_decision_at,
            e.codigo AS equipo_codigo,
            e.nombre AS equipo_nombre,
            e.laboratorio,
            COALESCE(e.facultad, f.nombre) AS facultad,
            sancionado.nombre AS sancionado_nombre,
            sancionado.documento AS sancionado_documento,
            sancionado.codigo AS sancionado_codigo,
            decisor.nombre AS decisor_nombre,
            decisor.documento AS decisor_documento
          FROM incidencia i
          JOIN equipo_catalogo e
            ON e.id = i.equipo_id
          LEFT JOIN solicitud_prestamo sp
            ON sp.id = i.solicitud_prestamo_id
          LEFT JOIN reserva_practica rp
            ON rp.id = i.reserva_practica_id
          LEFT JOIN usuario sancionado
            ON sancionado.id = COALESCE(sp.usuario_id, rp.usuario_id)
          LEFT JOIN usuario decisor
            ON decisor.id = i.paz_y_salvo_decision_by_id
          LEFT JOIN ual ul
            ON UPPER(ul.nombre) = UPPER(e.laboratorio)
          LEFT JOIN dependencia_facultad f
            ON f.dependencia_facultad_id = ul.facultad_id
          WHERE ${whereParts.join(' AND ')}
          ORDER BY i.paz_y_salvo_decision_at DESC, i.id DESC
        `,
        params
      );

      return res.render('home/prestamos/coordinador/sanciones_pendientes_bloqueo', {
        incidencias: result.rows || [],
        filtros: { desde, hasta },
        successMessage: sanitizeText(req.query.success),
        errorMessage: sanitizeText(req.query.error),
        user: req.session?.user || null,
      });
    } catch (error) {
      console.error('Error cargando sanciones pendientes de bloqueo MiLab:', error);
      return res.render('home/prestamos/coordinador/sanciones_pendientes_bloqueo', {
        incidencias: [],
        filtros: {},
        successMessage: '',
        errorMessage: resolveLoanDbErrorMessage(
          error,
          'No fue posible cargar el reporte de sanciones pendientes de bloqueo.'
        ),
        user: req.session?.user || null,
      });
    }
  }
);

router.post(
  '/incidencias/:id/convertir-bloqueo',
  requirePazYSalvoReviewAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La incidencia seleccionada no es valida.',
      });
    }

    const sessionUsuario = await fetchSessionUsuario(req);
    if (!canApproveIncident(sessionUsuario)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permisos para convertir sanciones.',
      });
    }

    const conversionJustificacion = sanitizeText(
      (req.body || {}).paz_y_salvo_bloqueo_conversion_justificacion ||
        (req.body || {}).justificacion ||
        (req.body || {}).pazYSalvoJustificacion
    );

    if (!conversionJustificacion) {
      return res.status(400).json({
        success: false,
        message: 'Debes registrar una justificaciÃ³n para convertir a bloqueo de paz y salvo.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await ensureIncidentApprovalSchema(client);
      const scope = await resolveLoanManagementScope(req);
      const incidencia = await fetchManagedIncident(req.params.id, scope, client);

      if (!incidencia) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La incidencia no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (incidencia.paz_y_salvo_bloquea) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La incidencia ya tiene una sanciÃ³n bloqueante asociada.',
        });
      }

      if (incidencia.paz_y_salvo_bloqueo_decision !== 'no_bloquear') {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Solo las incidencias aprobadas sin bloqueo pueden convertirse.',
        });
      }

      const actorLabel =
        sanitizeText(req.session?.user?.nombre) || sanitizeText(req.session?.user?.documento);
      const multaId = await createBlockingFineFromIncident(
        {
          incidencia,
          sancionTipo: incidencia.sancion_tipo,
          sancionDetalle: incidencia.sancion_detalle,
          justificacion: conversionJustificacion,
          actorLabel,
        },
        client
      );

      await client.query(
        `
        UPDATE incidencia
        SET paz_y_salvo_bloquea = TRUE,
            paz_y_salvo_multa_id = $2,
            paz_y_salvo_bloqueo_converted_by_id = $3,
            paz_y_salvo_bloqueo_converted_at = CURRENT_TIMESTAMP,
            paz_y_salvo_bloqueo_conversion_justificacion = $4,
            fecha_modificacion = CURRENT_TIMESTAMP
        WHERE id = $1
      `,
        [incidencia.id, multaId, sessionUsuario?.id || null, conversionJustificacion]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Convertir incidencia a bloqueo paz y salvo',
        persona: `Incidencia: ${incidencia.id} | multa: ${multaId || '-'}`,
      });

      return res.json({
        success: true,
        message: 'SanciÃ³n convertida a bloqueante correctamente.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error convirtiendo sanciÃ³n a bloqueo MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible convertir la sanciÃ³n a bloqueo.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/incidencias/:id/pendiente-cierre',
  requireIncidenciasAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_INCIDENT_REQUEST_CLOSE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para solicitar el cierre de incidencias.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La incidencia seleccionada no es valida.',
      });
    }

    const sessionUsuario = await fetchSessionUsuario(req);
    if (!canRequestIncidentClose(sessionUsuario)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permisos para solicitar el cierre de incidencias.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const incidencia = await fetchManagedIncident(req.params.id, scope, client);

      if (!incidencia) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La incidencia no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (incidencia.estado !== 'abierta') {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Solo las incidencias abiertas pueden marcarse como pendientes por cerrar.',
        });
      }

      await client.query(
        `
          UPDATE incidencia
          SET estado = 'pendiente_cierre',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [incidencia.id]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Solicitar Cierre Incidencia',
        persona: `Incidencia: ${incidencia.id}`,
      });

      return res.json({
        success: true,
        message: 'Incidencia marcada como pendiente por cerrar.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error marcando incidencia pendiente por cerrar MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible marcar la incidencia como pendiente por cerrar.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/incidencias/:id/solucionar',
  requireIncidenciasAuthorized,
  requirePermissions(APP_PERMISSIONS.PRESTAMOS_INCIDENT_FINALIZE_CLOSE, {
    message: 'Acceso denegado',
    message2: 'No tienes permisos para cerrar incidencias.',
    limit: 'loginOnly',
  }),
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La incidencia seleccionada no es valida.',
      });
    }

    const sessionUsuario = await fetchSessionUsuario(req);
    if (!canFinalizeIncidentClose(sessionUsuario)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permisos para cerrar incidencias.',
      });
    }

    const payload = buildIncidentPayload(req.body);
    const closeDescription =
      payload.descripcion_cierre || 'Incidencia solucionada sin detalle adicional.';

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const incidencia = await fetchManagedIncident(req.params.id, scope, client);

      if (!incidencia) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La incidencia no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (incidencia.estado === 'cerrada') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La incidencia ya fue cerrada.',
        });
      }

      if (incidencia.estado !== 'pendiente_cierre') {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'La incidencia debe estar pendiente por cerrar antes del cierre final.',
        });
      }

      await client.query(
        `
        UPDATE incidencia
        SET estado = 'cerrada',
            descripcion_cierre = $2,
            fecha_modificacion = CURRENT_TIMESTAMP
        WHERE id = $1
      `,
        [incidencia.id, closeDescription]
      );

      if (incidencia.equipo_id) {
        const openIncidentsResult = await client.query(
          `
          SELECT 1
          FROM incidencia
          WHERE equipo_id = $1
            AND id <> $2
            AND estado <> 'cerrada'
          LIMIT 1
        `,
          [incidencia.equipo_id, incidencia.id]
        );

        if (!openIncidentsResult.rows.length) {
          const restoredState =
            incidencia.solicitud_estado === 'activo' ? 'prestado' : 'disponible';
          await client.query(
            `
            UPDATE equipo
            SET estado = $2,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
          `,
            [incidencia.equipo_id, restoredState]
          );
        }
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Solucionar Incidencia (Cerrar)',
        persona: `Incidencia: ${incidencia.id}`,
      });

      return res.json({
        success: true,
        message: 'Incidencia cerrada correctamente.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error cerrando incidencia MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible cerrar la incidencia.'),
      });
    } finally {
      client.release();
    }
  }
);

router.post('/formatos/audiovisuales/fill', requirePracticasAuthorized, async function (req, res) {
  const payload = sanitizeJsonObject(req.body) || {};
  const archivo = sanitizeInstitutionalFormatFile(payload.archivo);

  if (!archivo) {
    return res.status(400).send('Debes seleccionar un formato valido.');
  }

  try {
    return await renderInstitutionalFormatPdf(
      res,
      archivo,
      payload,
      `Formato_Diligenciado_${path.basename(archivo, '.pdf')}.pdf`
    );
  } catch (error) {
    console.error('Error generando formato audiovisual diligenciado MiLab:', error);
    return res.status(500).send('No fue posible generar el formato diligenciado.');
  }
});

router.get('/practicas/solicitar', requirePracticasAuthorized, async function (req, res) {
  try {
    await ensurePracticeReservationAcademicFields();
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const isDocente = roles.includes('docente');
    const editId = sanitizeText(req.query.editar);
    let initialReservation = null;

    if (isDocente && isValidLoanRequestId(editId)) {
      const usuario = await fetchSessionUsuario(req);
      if (usuario?.id) {
        const reservationResult = await pool.query(
          `
            SELECT
              id,
              facultad,
              laboratorio,
              tipo_practica,
              categoria_practica,
              sala_id,
              fecha_inicio,
              fecha_fin,
              justificacion,
              practica_id,
              asignatura_codigo,
              asignatura_nombre,
              detalle_practica_json,
              formato_archivo,
              formato_payload,
              motivo_rechazo
            FROM reserva_practica
            WHERE id = $1
              AND usuario_id = $2
              AND tipo_practica = 'docente'
              AND estado = 'con_comentarios'
            LIMIT 1
          `,
          [editId, usuario.id]
        );
        initialReservation = reservationResult.rows[0] || null;
      }
    }

    return res.render('home/prestamos/practicas/solicitar', {
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
      isDocente,
      initialReservation,
      selectedFacultad: initialReservation ? '' : sanitizeText(req.query.facultad),
      selectedLaboratorio: initialReservation ? '' : sanitizeText(req.query.laboratorio),
    });
  } catch (error) {
    console.error('Error cargando formulario de practicas MiLab:', error);
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const isDocente = roles.includes('docente');
    return res.render('home/prestamos/practicas/solicitar', {
      successMessage: '',
      errorMessage: 'No fue posible cargar el formulario de practicas.',
      isDocente,
      initialReservation: null,
      selectedFacultad: sanitizeText(req.query.facultad),
      selectedLaboratorio: sanitizeText(req.query.laboratorio),
    });
  }
});

router.get('/practicas/api/catalogo', requirePracticasAuthorized, async function (req, res) {
  try {
    const facultad = sanitizeText(req.query.facultad);
    const laboratorio = sanitizeText(req.query.laboratorio);

    if (!facultad || !laboratorio) {
      return res.status(400).json({
        success: false,
        practicas: [],
        message: 'La facultad y el laboratorio son obligatorios.',
      });
    }

    const practicas = await fetchAcademicPracticesForReservation(facultad, laboratorio);
    return res.json({
      success: true,
      practicas,
    });
  } catch (error) {
    console.error('Error consultando catalogo academico de practicas MiLab:', error);
    return res.status(500).json({
      success: false,
      practicas: [],
      message: resolveLoanDbErrorMessage(
        error,
        'No fue posible consultar el catalogo de practicas academicas.'
      ),
    });
  }
});

router.get(
  '/practicas/api/salas-disponibles',
  requirePracticasAuthorized,
  async function (req, res) {
    try {
      const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
      const isDocente = roles.includes('docente');
      const requestedDate = sanitizeText(req.query.fecha);
      if (requestedDate) {
        const payloadByDate = {
          facultad: sanitizeText(req.query.facultad),
          laboratorio: sanitizeText(req.query.laboratorio),
          fecha: requestedDate,
          tipo_practica: sanitizeText(req.query.tipo_practica),
        };

        if (!payloadByDate.facultad || !payloadByDate.laboratorio) {
          return res.status(400).json({
            success: false,
            salas: [],
            message: 'La facultad y el laboratorio son obligatorios.',
          });
        }

        if (!/^\d{4}-\d{2}-\d{2}$/.test(payloadByDate.fecha || '')) {
          return res.status(400).json({
            success: false,
            salas: [],
            message: 'La fecha de la practica no tiene un formato valido.',
          });
        }

        if (!['libre', 'docente'].includes(payloadByDate.tipo_practica)) {
          return res.status(400).json({
            success: false,
            salas: [],
            message: 'El tipo de practica no es valido.',
          });
        }

        if (payloadByDate.tipo_practica === 'libre') {
          const dateRange = getFreePracticeDateRange();
          if (payloadByDate.fecha < dateRange.start || payloadByDate.fecha > dateRange.end) {
            return res.status(400).json({
              success: false,
              salas: [],
              message:
                'Las practicas libres se consultan desde hoy hasta el final de la proxima semana.',
            });
          }
        }

        const holiday = await findColombianHoliday(payloadByDate.fecha);
        if (holiday) {
          return res.json({
            success: true,
            salas: [],
            message: `No hay disponibilidad en el festivo nacional ${holiday.nombre}.`,
          });
        }

        if (payloadByDate.tipo_practica === 'docente' && !isDocente) {
          return res.status(403).json({
            success: false,
            salas: [],
            message: 'Solo los docentes pueden consultar practicas docentes.',
          });
        }

        const salas = await fetchPracticeRoomAvailabilityByDate(payloadByDate, {
          unrestricted: true,
          facultyIds: [],
        });

        return res.json({
          success: true,
          salas,
        });
      }

      const payload = buildPracticeReservationPayload(req.query);
      const validationError = validatePracticeReservationPayload({
        ...payload,
        sala_id: payload.sala_id || '1',
        practica_id: payload.practica_id || '1',
        asignatura_codigo: payload.asignatura_codigo || 'CATALOGO',
      });

      if (validationError && !validationError.includes('Debes seleccionar una sala valida')) {
        return res.status(400).json({
          success: false,
          salas: [],
          message: validationError,
        });
      }

      if (payload.tipo_practica === 'docente' && !isDocente) {
        return res.status(403).json({
          success: false,
          salas: [],
          message: 'Solo los docentes pueden consultar practicas docentes.',
        });
      }

      const holiday = await findColombianHoliday(payload.fecha_inicio.slice(0, 10));
      if (holiday) {
        return res.json({
          success: true,
          salas: [],
          message: `No hay disponibilidad en el festivo nacional ${holiday.nombre}.`,
        });
      }

      const salas = await fetchPracticeRoomAvailability(payload, {
        unrestricted: true,
        facultyIds: [],
      });

      return res.json({
        success: true,
        salas,
      });
    } catch (error) {
      console.error('Error consultando salas disponibles para practicas MiLab:', error);
      return res.status(500).json({
        success: false,
        salas: [],
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible consultar las salas disponibles.'
        ),
      });
    }
  }
);

router.get(
  '/practicas/api/estudiantes/:codigo',
  requirePracticasAuthorized,
  async function (req, res) {
    const codigo = sanitizeText(req.params.codigo);
    if (!/^\d+$/.test(codigo)) {
      return res.status(400).json({
        success: false,
        message: 'El codigo estudiantil debe ser numerico.',
      });
    }

    try {
      const estudiante = await fetchOatiPracticeStudent(codigo);
      if (!estudiante) {
        return res.status(404).json({
          success: false,
          message: 'No se encontro un estudiante activo con ese codigo en OATI.',
        });
      }

      return res.json({
        success: true,
        estudiante,
      });
    } catch (error) {
      if (error?.code === 'OATI_UNAVAILABLE') {
        return res.status(503).json({
          success: false,
          message: 'OATI no esta disponible para consultar el estudiante. Intentalo de nuevo.',
        });
      }
      console.error('Error consultando estudiante OATI para practica libre:', error);
      return res.status(500).json({
        success: false,
        message: 'No fue posible consultar el codigo estudiantil.',
      });
    }
  }
);

router.get('/practicas/api/recursos', requirePracticasAuthorized, async function (req, res) {
  try {
    const facultad = sanitizeText(req.query.facultad);
    const laboratorio = sanitizeText(req.query.laboratorio);
    if (!facultad || !laboratorio) {
      return res.status(400).json({
        success: false,
        message: 'La facultad y el laboratorio son obligatorios.',
      });
    }

    const managedUal = await resolveManagedUal(
      { facultad, laboratorio },
      { unrestricted: true, facultyIds: [] }
    );
    if (!managedUal?.ual_id) {
      return res.status(404).json({
        success: false,
        message: 'No se encontro el laboratorio seleccionado.',
      });
    }

    const [officialResult, complementary, bankResult] = await Promise.all([
      pool.query(
        `
          SELECT e.id, e.codigo, e.nombre, 'oficial'::text AS tipo
          FROM equipo_catalogo e
          WHERE e.activo = TRUE
            AND LOWER(COALESCE(e.estado, '')) = 'disponible'
            AND TRANSLATE(UPPER(BTRIM(COALESCE(e.laboratorio, ''))), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
                TRANSLATE(UPPER(BTRIM($1)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
            AND (
              e.facultad IS NULL
              OR TRANSLATE(UPPER(BTRIM(e.facultad)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') =
                 TRANSLATE(UPPER(BTRIM($2)), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
            )
          ORDER BY e.nombre ASC, e.id ASC
        `,
        [laboratorio, facultad]
      ),
      fetchComplementaryLoanReferences(managedUal.ual_id, []),
      pool.query(
        `
          SELECT tiene_bancos, cantidad_bancos, capacidad_por_banco
          FROM prestamo_ual_configuracion
          WHERE ual_id = $1
          LIMIT 1
        `,
        [managedUal.ual_id]
      ),
    ]);

    const equipos = [
      ...(officialResult.rows || []),
      ...(complementary || [])
        .filter(
          (item) =>
            item.activo !== false &&
            (String(item.modo_control || '').toLowerCase() !== 'cantidad' ||
              Number(item.cantidad_disponible || 0) > 0)
        )
        .map((item) => ({
          id: item.id,
          codigo: item.codigo,
          nombre: item.nombre,
          tipo: 'complementario',
        })),
    ];

    return res.json({
      success: true,
      equipos,
      bancos: bankResult.rows[0] || {
        tiene_bancos: false,
        cantidad_bancos: 0,
        capacidad_por_banco: 0,
      },
    });
  } catch (error) {
    console.error('Error consultando equipos para practica libre MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(
        error,
        'No fue posible consultar los equipos del laboratorio.'
      ),
    });
  }
});

router.post('/practicas/reservar', requirePracticasAuthorized, async function (req, res) {
  const payload = buildPracticeReservationPayload(req.body);
  const validationError = validatePracticeReservationPayload(payload);

  if (validationError) {
    return res.status(400).json({
      success: false,
      message: validationError,
    });
  }

  if (payload.tipo_practica === 'libre') {
    const dateRange = getFreePracticeDateRange();
    const requestedDate = payload.fecha_inicio.slice(0, 10);
    if (requestedDate < dateRange.start || requestedDate > dateRange.end) {
      return res.status(400).json({
        success: false,
        message:
          'Las practicas libres se pueden solicitar desde hoy hasta el final de la proxima semana.',
      });
    }
  }

  try {
    const holiday = await findColombianHoliday(payload.fecha_inicio.slice(0, 10));
    if (holiday) {
      return res.status(400).json({
        success: false,
        message: `No se admiten solicitudes en el festivo nacional ${holiday.nombre}.`,
      });
    }

    await ensurePracticeReservationAcademicFields();
    const usuario = await fetchSessionUsuario(req);

    if (!usuario?.id) {
      return res.status(401).json({
        success: false,
        message: 'No fue posible identificar el usuario de la sesion.',
      });
    }

    const roles = normalizeRoles(
      usuario.roles || req.session?.user?.roles || req.session?.user?.tipo
    );
    if (payload.tipo_practica === 'docente' && !roles.includes('docente')) {
      return res.status(403).json({
        success: false,
        message: 'Solo los docentes pueden solicitar practicas docentes.',
      });
    }

    let estudiantesPractica = [
      {
        codigo: sanitizeText(usuario.codigo),
        nombre: sanitizeText(usuario.nombre) || 'Solicitante',
        solicitante: true,
      },
    ];
    let equiposSolicitados = [];
    if (payload.tipo_practica === 'libre') {
      const solicitanteCodigo = sanitizeText(usuario.codigo);
      if (solicitanteCodigo && payload.codigos_companeros.includes(solicitanteCodigo)) {
        return res.status(400).json({
          success: false,
          message: 'No agregues tu propio codigo como companero.',
        });
      }

      try {
        const companions = await Promise.all(
          payload.codigos_companeros.map((codigo) => fetchOatiPracticeStudent(codigo))
        );
        if (companions.some((student) => !student)) {
          return res.status(400).json({
            success: false,
            message: 'Uno o mas codigos no corresponden a estudiantes activos en OATI.',
          });
        }
        estudiantesPractica = [
          ...estudiantesPractica,
          ...companions.map((student) => ({ ...student, solicitante: false })),
        ];
      } catch (error) {
        if (error?.code === 'OATI_UNAVAILABLE') {
          return res.status(503).json({
            success: false,
            message: 'OATI no esta disponible para validar a tus companeros. Intentalo de nuevo.',
          });
        }
        throw error;
      }

      equiposSolicitados = await fetchRequestedPracticeEquipment(
        payload.facultad,
        payload.laboratorio,
        payload.equipos_solicitados
      );
      const requestedEquipmentKeys = new Set(
        payload.equipos_solicitados.map((item) => `${item.tipo}:${item.id}`)
      );
      const validatedEquipmentKeys = new Set(
        equiposSolicitados.map((item) => `${item.tipo}:${item.id}`)
      );
      if (
        requestedEquipmentKeys.size !== payload.equipos_solicitados.length ||
        validatedEquipmentKeys.size !== requestedEquipmentKeys.size ||
        [...requestedEquipmentKeys].some((key) => !validatedEquipmentKeys.has(key))
      ) {
        return res.status(409).json({
          success: false,
          message: 'Uno o mas equipos ya no estan disponibles en el laboratorio seleccionado.',
        });
      }
    }

    const fechaInicio = parseBogotaDateTime(payload.fecha_inicio);
    const fechaFin = parseBogotaDateTime(payload.fecha_fin);
    const durationHours = (fechaFin.getTime() - fechaInicio.getTime()) / (1000 * 60 * 60);
    const practiceConfig = await fetchPracticeConfigurationByFacultyName(payload.facultad);
    const globalParameters = await fetchGlobalLoanPracticeParameters();

    if (practiceConfig.dias_sancion_no_asistencia > 0) {
      const lastNoShow = await fetchLatestPracticeNoShow(usuario.id);
      if (lastNoShow) {
        const sanctionEnds = new Date(lastNoShow);
        sanctionEnds.setDate(sanctionEnds.getDate() + practiceConfig.dias_sancion_no_asistencia);

        if (new Date() < sanctionEnds) {
          return res.status(400).json({
            success: false,
            message: `Tienes restriccion por inasistencia hasta el ${formatPdfDateTime(sanctionEnds)}.`,
          });
        }
      }
    }

    if (practiceConfig.min_reserva_hours > 0) {
      const diffHours = (fechaInicio.getTime() - new Date().getTime()) / (1000 * 60 * 60);
      if (diffHours < practiceConfig.min_reserva_hours) {
        return res.status(400).json({
          success: false,
          message: `Solo se pueden reservar practicas con al menos ${practiceConfig.min_reserva_hours} hora(s) de anticipacion.`,
        });
      }
    }

    if (payload.tipo_practica === 'docente' && practiceConfig.min_docente_reserva_days > 0) {
      const nowDate = new Date();
      const startDay = new Date(fechaInicio);
      nowDate.setHours(0, 0, 0, 0);
      startDay.setHours(0, 0, 0, 0);
      const diffDays = Math.floor((startDay.getTime() - nowDate.getTime()) / (1000 * 60 * 60 * 24));

      if (diffDays < practiceConfig.min_docente_reserva_days) {
        return res.status(400).json({
          success: false,
          message: `Las practicas docentes deben solicitarse con al menos ${practiceConfig.min_docente_reserva_days} dia(s) de anticipacion.`,
        });
      }
    }

    if (practiceConfig.max_activas_estudiante > 0) {
      const activeReservations = await countUserActivePracticeReservations(
        usuario.id,
        payload.facultad
      );
      if (activeReservations >= practiceConfig.max_activas_estudiante) {
        return res.status(400).json({
          success: false,
          message: `Has alcanzado el maximo de ${practiceConfig.max_activas_estudiante} practica(s) activa(s) para tu facultad.`,
        });
      }
    }

    if (payload.tipo_practica === 'libre') {
      const monthlyFreePracticeLimit = Number(globalParameters.max_horas_mes_practica_libre || 0);
      if (Number.isFinite(monthlyFreePracticeLimit) && monthlyFreePracticeLimit > 0) {
        const usedHoursThisMonth = await calculateMonthlyFreePracticeHours(usuario.id);
        if (usedHoursThisMonth + durationHours > monthlyFreePracticeLimit) {
          return res.status(400).json({
            success: false,
            message: `Has alcanzado el limite mensual de ${monthlyFreePracticeLimit} hora(s) para practicas libres. Llevas ${usedHoursThisMonth.toFixed(2)} hora(s) y esta reserva agrega ${durationHours.toFixed(2)} hora(s).`,
          });
        }
      }
    }

    const overlapOwnResult = await pool.query(
      `
        SELECT 1
        FROM reserva_practica rp
        WHERE (
            rp.usuario_id = $1
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(rp.detalle_practica_json->'solicitud_libre'->'estudiantes') = 'array'
                    THEN rp.detalle_practica_json->'solicitud_libre'->'estudiantes'
                  ELSE '[]'::jsonb
                END
              ) AS participante
              WHERE participante->>'codigo' = ANY($4::text[])
            )
          )
          AND rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'en_cola', 'aprobada', 'activa', 'iniciada')
          AND rp.fecha_inicio < $3
          AND rp.fecha_fin > $2
        LIMIT 1
      `,
      [
        usuario.id,
        fechaInicio,
        fechaFin,
        estudiantesPractica.map((student) => student.codigo).filter(Boolean),
      ]
    );

    if (overlapOwnResult.rows.length) {
      return res.status(409).json({
        success: false,
        message: 'Ya tienes otra practica registrada en ese horario.',
      });
    }

    const salasDisponibles =
      payload.tipo_practica === 'libre'
        ? await fetchPracticeRoomAvailabilityByDate(
            {
              facultad: payload.facultad,
              laboratorio: payload.laboratorio,
              fecha: payload.fecha_inicio.slice(0, 10),
              tipo_practica: payload.tipo_practica,
            },
            { unrestricted: true, facultyIds: [] }
          )
        : await fetchPracticeRoomAvailability(payload, {
            unrestricted: true,
            facultyIds: [],
          });
    const salaSeleccionada = salasDisponibles.find(
      (item) => Number(item.id) === Number(payload.sala_id)
    );
    const horarioSeleccionado = salaSeleccionada?.horarios?.find(
      (item) =>
        String(item.hora_inicio || '').slice(0, 5) === payload.fecha_inicio.slice(11, 16) &&
        String(item.hora_fin || '').slice(0, 5) === payload.fecha_fin.slice(11, 16)
    );

    if (!salaSeleccionada || (payload.tipo_practica === 'libre' && !horarioSeleccionado)) {
      return res.status(409).json({
        success: false,
        message: 'La sala o el horario ya no estan disponibles para la practica seleccionada.',
      });
    }

    if (estudiantesPractica.length > Number(salaSeleccionada.capacidad || 0)) {
      return res.status(400).json({
        success: false,
        message: `La sala solo admite ${Number(salaSeleccionada.capacidad || 0)} estudiante(s).`,
      });
    }

    const shouldQueueReservation =
      payload.tipo_practica === 'libre' &&
      Number(horarioSeleccionado?.cupos_disponibles || 0) < estudiantesPractica.length;
    if (payload.modalidad_solicitud === 'varios_a_varios' && shouldQueueReservation) {
      return res.status(409).json({
        success: false,
        message:
          'No hay cupos suficientes para todo el grupo en ese horario. Selecciona otro horario.',
      });
    }
    let selectedAcademicPractice = null;
    let selectedAcademicSubject = null;
    let academicPracticeSnapshot = {};
    let bancosConfigurados = null;

    if (payload.practica_id) {
      const academicPractices = await fetchAcademicPracticesForReservation(
        payload.facultad,
        payload.laboratorio
      );
      selectedAcademicPractice = academicPractices.find(function (item) {
        return Number(item.id) === Number(payload.practica_id);
      });

      if (!selectedAcademicPractice) {
        return res.status(400).json({
          success: false,
          message: 'La practica academica seleccionada no pertenece al laboratorio indicado.',
        });
      }

      selectedAcademicSubject = (selectedAcademicPractice.asignaturas || []).find(function (item) {
        return sanitizeText(item.codigo) === payload.asignatura_codigo;
      });

      if (
        payload.tipo_practica === 'docente' &&
        payload.categoria_practica === 'academica' &&
        !selectedAcademicSubject
      ) {
        return res.status(400).json({
          success: false,
          message: 'La asignatura seleccionada no corresponde a la practica academica elegida.',
        });
      }

      academicPracticeSnapshot = buildAcademicPracticeReservationSnapshot(
        selectedAcademicPractice,
        selectedAcademicSubject
      );
    }

    if (payload.tipo_practica === 'libre' && payload.modalidad_solicitud === 'varios_a_varios') {
      const bankResult = await pool.query(
        `
          SELECT tiene_bancos, cantidad_bancos, capacidad_por_banco
          FROM prestamo_ual_configuracion
          WHERE ual_id = $1
          LIMIT 1
        `,
        [salaSeleccionada.ual_id]
      );
      bancosConfigurados = bankResult.rows[0] || null;
      if (
        bancosConfigurados?.tiene_bancos &&
        estudiantesPractica.length > Number(bancosConfigurados.capacidad_por_banco || 0)
      ) {
        return res.status(400).json({
          success: false,
          message: `Cada banco admite hasta ${Number(bancosConfigurados.capacidad_por_banco || 0)} estudiante(s). Reduce el grupo o elige otro laboratorio.`,
        });
      }
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const practiceDetailsSnapshot =
        payload.tipo_practica === 'libre'
          ? {
              ...academicPracticeSnapshot,
              solicitud_libre: {
                modalidad: payload.modalidad_solicitud,
                estudiantes: estudiantesPractica,
                equipos: equiposSolicitados,
                banco: null,
              },
            }
          : academicPracticeSnapshot;

      let reservationStatus = 'pendiente';

      if (payload.tipo_practica === 'docente') {
        reservationStatus = 'por_aprobacion';
      } else if (shouldQueueReservation) {
        reservationStatus = 'en_cola';
      }

      const insertColumns = [
        'usuario_id',
        'sala_id',
        'fecha_inicio',
        'fecha_fin',
        'laboratorio',
        'facultad',
        'tipo_practica',
        'categoria_practica',
        'modalidad_libre',
        'estado',
        'justificacion',
        'formato_archivo',
        'formato_payload',
        'firma_digital',
        'fecha_firma',
        'practica_id',
        'asignatura_codigo',
        'asignatura_nombre',
        'detalle_practica_json',
      ];
      const insertValues = [
        usuario.id,
        Number(payload.sala_id),
        fechaInicio,
        fechaFin,
        payload.laboratorio,
        payload.facultad,
        payload.tipo_practica,
        payload.categoria_practica,
        payload.tipo_practica === 'libre' && payload.modalidad_solicitud !== 'varios_a_varios'
          ? payload.modalidad_solicitud
          : null,
        reservationStatus,
        payload.justificacion,
        payload.formato_archivo,
        payload.formato_payload,
        payload.firma_digital,
        payload.firma_digital ? new Date() : null,
        selectedAcademicPractice?.id || null,
        selectedAcademicSubject?.codigo || payload.asignatura_codigo || null,
        selectedAcademicSubject?.nombre || payload.asignatura_nombre || null,
        practiceDetailsSnapshot,
      ];

      const insertPlaceholders = insertValues.map(function (_, index) {
        return `$${index + 1}`;
      });
      const result = await client.query(
        `
          INSERT INTO reserva_practica (
            ${insertColumns.join(', ')}
          )
          VALUES (${insertPlaceholders.join(', ')})
          RETURNING id
        `,
        insertValues
      );

      if (shouldQueueReservation) {
        await client.query(
          `
            INSERT INTO cola_solicitud (
              tipo,
              estado,
              usuario_id,
              laboratorio,
              fecha_inicio,
              fecha_fin,
              observaciones,
              referencia_id
            )
            VALUES ('practica', 'pendiente', $1, $2, $3, $4, $5, $6)
          `,
          [
            usuario.id,
            payload.laboratorio,
            fechaInicio,
            fechaFin,
            payload.justificacion,
            result.rows[0]?.id || null,
          ]
        );
      }

      await client.query('COMMIT');

      publishIncomingRequest({
        ualId: salaSeleccionada?.ual_id,
        type: 'practica',
        requestId: result.rows[0]?.id,
      });

      const bankMessage =
        payload.modalidad_solicitud === 'varios_a_varios'
          ? bancosConfigurados?.tiene_bancos
            ? ' El laboratorista asignara el banco de trabajo al aprobar la practica.'
            : ' Este laboratorio no tiene bancos configurados; la solicitud no requiere asignacion de banco.'
          : '';

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: shouldQueueReservation
          ? 'prestamos/solicitud_en_cola'
          : 'prestamos/practica_solicitada',
        recipient: usuario.correo,
        subject: shouldQueueReservation
          ? 'Solicitud en cola de espera (Practica)'
          : 'Solicitud de practica registrada',
        variables: {
          usuarioNombre: usuario.nombre || 'Usuario',
          solicitudId: result.rows[0]?.id || '',
          lugar:
            buildPracticeNotificationLocation({
              laboratorio: payload.laboratorio,
              sala_nombre: salaSeleccionada?.nombre || null,
            }) || 'Practica',
          fechaInicio: formatPdfDateTime(fechaInicio),
          fechaFin: formatPdfDateTime(fechaFin),
          appUrl: getMilabAppUrl(),
          seguimientoPath: '/prestamos/practicas/mis-reservas',
        },
        correlationId: `practica-solicitud-${result.rows[0]?.id || 'nueva'}`,
      });

      return res.json({
        success: true,
        en_cola: shouldQueueReservation,
        message: shouldQueueReservation
          ? 'Horario sin cupo disponible. Tu solicitud quedo en cola de espera.'
          : `Reserva de practica registrada correctamente.${bankMessage}`,
        reservationId: result.rows[0]?.id || null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error creando practica MiLab:', error);
    const fallbackMessage = 'No fue posible registrar la practica.';
    const resolvedMessage = resolveLoanDbErrorMessage(error, fallbackMessage);
    const shouldExposeDebugDetails = process.env.NODE_ENV !== 'production';
    const rawDebugMessage = shouldExposeDebugDetails ? String(error?.message || '').trim() : '';
    const debugMessage = rawDebugMessage ? rawDebugMessage.slice(0, 240) : '';
    const debugDetails = shouldExposeDebugDetails
      ? [
          error?.code ? `code=${String(error.code)}` : null,
          error?.constraint ? `constraint=${String(error.constraint)}` : null,
          error?.column ? `column=${String(error.column)}` : null,
          error?.table ? `table=${String(error.table)}` : null,
          error?.name ? `name=${String(error.name)}` : null,
          debugMessage ? `detail=${JSON.stringify(debugMessage)}` : null,
        ]
          .filter(Boolean)
          .join(' ')
      : '';

    return res.status(500).json({
      success: false,
      message:
        shouldExposeDebugDetails && debugDetails
          ? `${resolvedMessage} (${debugDetails})`
          : resolvedMessage,
    });
  }
});

router.post('/practicas/:id/reenviar', requirePracticasAuthorized, async function (req, res) {
  if (!isValidLoanRequestId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La reserva seleccionada no es valida.',
    });
  }

  const payload = buildPracticeReservationPayload(req.body);

  try {
    await ensurePracticeReservationAcademicFields();
    const usuario = await fetchSessionUsuario(req);
    if (!usuario?.id) {
      return res.status(401).json({
        success: false,
        message: 'No fue posible identificar el usuario de la sesion.',
      });
    }

    const roles = normalizeRoles(
      usuario.roles || req.session?.user?.roles || req.session?.user?.tipo
    );
    if (!roles.includes('docente')) {
      return res.status(403).json({
        success: false,
        message: 'Solo los docentes pueden reenviar practicas docentes.',
      });
    }

    const reservationResult = await pool.query(
      `
        SELECT
          id,
          usuario_id,
          sala_id,
          fecha_inicio,
          fecha_fin,
          laboratorio,
          facultad,
          tipo_practica,
          categoria_practica,
          estado,
          practica_id,
          asignatura_codigo,
          asignatura_nombre,
          detalle_practica_json
        FROM reserva_practica
        WHERE id = $1
          AND usuario_id = $2
          AND tipo_practica = 'docente'
          AND estado = 'con_comentarios'
        LIMIT 1
      `,
      [req.params.id, usuario.id]
    );

    const reserva = reservationResult.rows[0] || null;
    if (!reserva) {
      return res.status(404).json({
        success: false,
        message: 'La reserva no existe o no esta disponible para reenviar.',
      });
    }

    const formatLocal = function (dateValue) {
      return new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'America/Bogota',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
        .format(new Date(dateValue))
        .replace(' ', 'T');
    };

    const merged = {
      facultad: reserva.facultad,
      laboratorio: reserva.laboratorio,
      sala_id: String(reserva.sala_id || ''),
      fecha_inicio: formatLocal(reserva.fecha_inicio),
      fecha_fin: formatLocal(reserva.fecha_fin),
      tipo_practica: 'docente',
      categoria_practica: payload.categoria_practica || reserva.categoria_practica,
      justificacion: payload.justificacion,
      firma_digital: payload.firma_digital,
      modalidad_libre: null,
      formato_archivo: payload.formato_archivo,
      formato_payload: payload.formato_payload,
      practica_id: reserva.practica_id ? String(reserva.practica_id) : '',
      asignatura_codigo: sanitizeText(reserva.asignatura_codigo),
      asignatura_nombre: sanitizeText(reserva.asignatura_nombre),
      detalle_practica_json: sanitizeJsonObject(reserva.detalle_practica_json) || {},
    };

    const validationError = validatePracticeReservationPayload(merged);
    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError,
      });
    }

    const holiday = await findColombianHoliday(merged.fecha_inicio.slice(0, 10));
    if (holiday) {
      return res.status(400).json({
        success: false,
        message: `No se admiten solicitudes en el festivo nacional ${holiday.nombre}.`,
      });
    }

    const practiceConfig = await fetchPracticeConfigurationByFacultyName(reserva.facultad);
    if (practiceConfig.min_docente_reserva_days > 0) {
      const fechaInicio = parseBogotaDateTime(merged.fecha_inicio);
      const nowDate = new Date();
      const startDay = new Date(fechaInicio);
      nowDate.setHours(0, 0, 0, 0);
      startDay.setHours(0, 0, 0, 0);
      const diffDays = Math.floor((startDay.getTime() - nowDate.getTime()) / (1000 * 60 * 60 * 24));

      if (diffDays < practiceConfig.min_docente_reserva_days) {
        return res.status(400).json({
          success: false,
          message: `Las practicas docentes deben solicitarse con al menos ${practiceConfig.min_docente_reserva_days} dia(s) de anticipacion.`,
        });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const setParts = [
        "estado = 'por_aprobacion'",
        'motivo_rechazo = NULL',
        'categoria_practica = $2',
        'justificacion = $3',
        'fecha_modificacion = CURRENT_TIMESTAMP',
        'formato_archivo = $4',
        'formato_payload = $5::jsonb',
        'firma_digital = $6',
        'fecha_firma = $7',
      ];
      const params = [
        reserva.id,
        merged.categoria_practica,
        merged.justificacion,
        merged.formato_archivo || null,
        merged.formato_payload || null,
        merged.firma_digital || null,
        merged.firma_digital ? new Date() : null,
      ];

      const updateResult = await client.query(
        `
          UPDATE reserva_practica
          SET ${setParts.join(', ')}
          WHERE id = $1
            AND estado = 'con_comentarios'
          RETURNING id
        `,
        params
      );

      if (!updateResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La reserva ya fue actualizada por otro usuario.',
        });
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Reenviar practica docente',
        persona: `Reserva: ${reserva.id}`,
      });

      return res.json({
        success: true,
        message: 'Practica reenviada para aprobacion.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error reenviando practica docente MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible reenviar la practica.'),
    });
  }
});

router.get('/practicas/mis-reservas', requireMisPracticasAuthorized, async function (req, res) {
  try {
    await ensurePracticeReservationAcademicFields();
    const usuario = await fetchSessionUsuario(req);

    if (!usuario?.id) {
      return res.render('home/prestamos/practicas/mis-reservas', {
        reservas: [],
        successMessage: '',
        errorMessage: 'No fue posible identificar el usuario de la sesion.',
      });
    }

    const result = await pool.query(
      `
        SELECT
          rp.id,
          rp.fecha_inicio,
          rp.fecha_fin,
          rp.laboratorio,
          rp.facultad,
          rp.tipo_practica,
          rp.categoria_practica,
          rp.modalidad_libre,
          rp.detalle_practica_json,
          rp.estado,
          rp.justificacion,
          rp.motivo_rechazo,
          rp.practica_id,
          p.nombre AS practica_nombre,
          rp.asignatura_codigo,
          rp.asignatura_nombre,
          s.nombre AS sala_nombre
        FROM reserva_practica rp
        LEFT JOIN sala s ON s.id = rp.sala_id
        LEFT JOIN practica p ON p.id = rp.practica_id
        WHERE rp.usuario_id = $1
        ORDER BY rp.fecha_inicio DESC, rp.id DESC
      `,
      [usuario.id]
    );

    return res.render('home/prestamos/practicas/mis-reservas', {
      reservas: result.rows || [],
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando mis practicas MiLab:', error);
    return res.render('home/prestamos/practicas/mis-reservas', {
      reservas: [],
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(error, 'No fue posible cargar tus practicas.'),
    });
  }
});

router.get(
  '/practicas/:id/comprobante-pdf',
  requirePrestamosDocumentAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).send('La reserva seleccionada no es valida.');
    }

    try {
      const reservation = await fetchPracticeDocumentRecord(req, req.params.id);

      if (!reservation) {
        return res.status(404).send('La reserva no existe o no tienes permisos para verla.');
      }

      if (!['activa', 'iniciada', 'completada', 'finalizada'].includes(reservation.estado)) {
        return res
          .status(403)
          .send('El comprobante solo esta disponible para practicas activas o completadas.');
      }

      return sendPracticeComprobantePdf(res, reservation);
    } catch (error) {
      console.error('Error generando comprobante PDF de practica MiLab:', error);
      return res.status(500).send('No fue posible generar el comprobante PDF.');
    }
  }
);

router.get(
  '/practicas/:id/reglamento-pdf',
  requirePrestamosDocumentAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).send('La reserva seleccionada no es valida.');
    }

    try {
      const reservation = await fetchPracticeDocumentRecord(req, req.params.id);

      if (!reservation) {
        return res.status(404).send('La reserva no existe o no tienes permisos para verla.');
      }

      return sendPracticeReglamentoPdf(res, reservation);
    } catch (error) {
      console.error('Error generando reglamento PDF de practica MiLab:', error);
      return res.status(500).send('No fue posible generar el reglamento PDF.');
    }
  }
);

router.get(
  '/practicas/:id/formato-llenado-pdf',
  requirePrestamosDocumentAccess,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).send('La reserva seleccionada no es valida.');
    }

    try {
      const reservation = await fetchPracticeDocumentRecord(req, req.params.id);

      if (!reservation) {
        return res.status(404).send('La reserva no existe o no tienes permisos para verla.');
      }

      if (!reservation.formato_archivo) {
        return res.status(404).send('La reserva no tiene formato diligenciado disponible.');
      }

      return await sendPracticeInstitutionalReglamentoPdf(res, reservation);
    } catch (error) {
      console.error('Error generando formato diligenciado PDF de practica MiLab:', error);
      return res.status(500).send('No fue posible generar el formato diligenciado PDF.');
    }
  }
);

router.post('/practicas/:id/cancelar', requireMisPracticasAuthorized, async function (req, res) {
  if (!isValidLoanRequestId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La reserva seleccionada no es valida.',
    });
  }

  try {
    const usuario = await fetchSessionUsuario(req);

    if (!usuario?.id) {
      return res.status(401).json({
        success: false,
        message: 'No fue posible identificar el usuario de la sesion.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const reservationResult = await client.query(
        `
          SELECT
            rp.id,
            rp.sala_id,
            rp.fecha_inicio,
            rp.fecha_fin,
            rp.facultad,
            rp.laboratorio,
            rp.tipo_practica,
            rp.categoria_practica,
            rp.estado,
            s.nombre AS sala_nombre
          FROM reserva_practica rp
          LEFT JOIN sala s ON s.id = rp.sala_id
          WHERE rp.id = $1
            AND rp.usuario_id = $2
            AND rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'en_cola')
          LIMIT 1
        `,
        [req.params.id, usuario.id]
      );

      const reserva = reservationResult.rows[0];
      if (!reserva) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o ya no se puede cancelar.',
        });
      }

      const practiceConfig = await fetchPracticeConfigurationByFacultyName(reserva.facultad);
      if (practiceConfig.min_cancel_hours > 0) {
        const diffHours =
          (new Date(reserva.fecha_inicio).getTime() - new Date().getTime()) / (1000 * 60 * 60);
        if (diffHours < practiceConfig.min_cancel_hours) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: `Solo se pueden cancelar practicas con al menos ${practiceConfig.min_cancel_hours} hora(s) de anticipacion.`,
          });
        }
      }

      await client.query(
        `
          UPDATE reserva_practica
          SET estado = 'cancelada',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND usuario_id = $2
            AND estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'en_cola')
        `,
        [reserva.id, usuario.id]
      );

      if (reserva.estado === 'en_cola') {
        await updatePracticeQueueEntryStatus(client, reserva.id, 'cancelada', usuario.id);
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Cancelar Reserva Practica',
        persona: `Reserva: ${reserva.id}`,
      });

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/practica_cancelada',
        recipient: usuario.correo,
        subject: 'Reserva de practica cancelada',
        variables: {
          usuarioNombre: usuario.nombre || 'Usuario',
          solicitudId: reserva.id,
          lugar: buildPracticeNotificationLocation(reserva),
          fechaInicio: formatPdfDateTime(reserva.fecha_inicio),
          fechaFin: formatPdfDateTime(reserva.fecha_fin),
          appUrl: getMilabAppUrl(),
        },
        correlationId: `practica-cancelada-${reserva.id}`,
      });

      return res.json({
        success: true,
        message: 'Reserva cancelada correctamente.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error cancelando practica MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible cancelar la practica.'),
    });
  }
});

router.get('/practicas/gestion', requireGestionPracticasAuthorized, async function (req, res) {
  try {
    const liveRequestKeys = await safeFetch(
      async () => fetchIncomingRequestKeysForManagement(req),
      [],
      'fetchIncomingRequestKeysForManagement'
    );
    await ensurePracticeReservationAcademicFields();
    const scope = await resolveLoanManagementScope(req);
    const requestedDate = sanitizeText(req.query.fecha);
    const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
      ? requestedDate
      : new Date().toISOString().slice(0, 10);
    let reservasDia = [];
    let reservasDiaEstudiante = [];
    let reservasDiaDocente = [];
    let practicasActivas = [];
    let cancelacionesDia = [];
    let colasPractica = [];

    if (scope.unrestricted || scope.facultyIds.length) {
      const dayParams = [selectedDate];
      const dayWhereParts = [
        'DATE(rp.fecha_inicio) = $1::date',
        "rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada')",
      ];

      if (!scope.unrestricted) {
        dayParams.push(scope.facultyIds);
        dayWhereParts.push(`f.dependencia_facultad_id = ANY($${dayParams.length}::int[])`);
      }

      const dayLaboratoryClause = buildLaboratoryNameScopeClause(
        'rp.laboratorio',
        scope,
        dayParams
      );
      if (dayLaboratoryClause) {
        dayWhereParts.push(dayLaboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const reservasDiaResult = await pool.query(
        `
          SELECT
            rp.id,
            rp.fecha_inicio,
            rp.fecha_fin,
            rp.laboratorio,
            rp.facultad,
            rp.sala_id,
            rp.tipo_practica,
            rp.categoria_practica,
            rp.modalidad_libre,
            rp.detalle_practica_json,
            rp.estado,
            rp.justificacion,
            rp.practica_id,
            p.nombre AS practica_nombre,
            rp.asignatura_codigo,
            rp.asignatura_nombre,
            rp.formato_archivo,
            s.nombre AS sala_nombre,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento,
            u.correo AS usuario_correo,
            EXISTS (
              SELECT 1
              FROM incidencia i
              WHERE i.reserva_practica_id = rp.id
                AND i.estado <> 'cerrada'
            ) AS incidencia_activa,
            (
              SELECT i.descripcion
              FROM incidencia i
              WHERE i.reserva_practica_id = rp.id
                AND i.estado <> 'cerrada'
              ORDER BY i.fecha_creacion DESC, i.id DESC
              LIMIT 1
            ) AS incidencia_descripcion,
            COALESCE(puc.tiene_bancos, false) AS ual_tiene_bancos,
            COALESCE(puc.cantidad_bancos, 0) AS ual_cantidad_bancos
          FROM reserva_practica rp
          JOIN usuario u ON u.id = rp.usuario_id
          LEFT JOIN sala s ON s.id = rp.sala_id
          LEFT JOIN prestamo_ual_configuracion puc ON puc.ual_id = s.ual_id
          LEFT JOIN practica p ON p.id = rp.practica_id
          LEFT JOIN dependencia_facultad f ON UPPER(f.nombre) = UPPER(rp.facultad)
          WHERE ${dayWhereParts.join(' AND ')}
          ORDER BY rp.fecha_inicio ASC, rp.id ASC
        `,
        dayParams
      );

      reservasDia = (reservasDiaResult.rows || []).map(function (item) {
        const eligibility = buildLastMinuteEligibilityResult(item.fecha_inicio, item.fecha_fin);
        return {
          ...item,
          attendanceEquipments: getPracticeAttendanceEquipmentItems(item),
          habilitarUltimaHora:
            ['aprobada', 'activa', 'iniciada'].includes(String(item.estado || '')) &&
            eligibility.allowed,
        };
      });

      reservasDiaDocente = reservasDia.filter(function (item) {
        return String(item.tipo_practica || '') === 'docente';
      });

      reservasDiaEstudiante = reservasDia.filter(function (item) {
        return String(item.tipo_practica || '') !== 'docente';
      });

      const activeParams = [];
      const activeWhereParts = ["rp.estado IN ('activa', 'iniciada')"];

      if (!scope.unrestricted) {
        activeParams.push(scope.facultyIds);
        activeWhereParts.push(`f.dependencia_facultad_id = ANY($${activeParams.length}::int[])`);
      }

      const activeLaboratoryClause = buildLaboratoryNameScopeClause(
        'rp.laboratorio',
        scope,
        activeParams
      );
      if (activeLaboratoryClause) {
        activeWhereParts.push(activeLaboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const practicasActivasResult = await pool.query(
        `
          SELECT
            rp.id,
            rp.fecha_inicio,
            rp.fecha_fin,
            rp.laboratorio,
            rp.facultad,
            rp.sala_id,
            rp.tipo_practica,
            rp.categoria_practica,
            rp.modalidad_libre,
            rp.detalle_practica_json,
            rp.estado,
            rp.justificacion,
            rp.practica_id,
            p.nombre AS practica_nombre,
            rp.asignatura_codigo,
            rp.asignatura_nombre,
            rp.formato_archivo,
            s.nombre AS sala_nombre,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento,
            u.correo AS usuario_correo,
            EXISTS (
              SELECT 1
              FROM incidencia i
              WHERE i.reserva_practica_id = rp.id
                AND i.estado <> 'cerrada'
            ) AS incidencia_activa,
            (
              SELECT i.descripcion
              FROM incidencia i
              WHERE i.reserva_practica_id = rp.id
                AND i.estado <> 'cerrada'
              ORDER BY i.fecha_creacion DESC, i.id DESC
              LIMIT 1
            ) AS incidencia_descripcion,
            COALESCE(puc.tiene_bancos, false) AS ual_tiene_bancos,
            COALESCE(puc.cantidad_bancos, 0) AS ual_cantidad_bancos
          FROM reserva_practica rp
          JOIN usuario u ON u.id = rp.usuario_id
          LEFT JOIN sala s ON s.id = rp.sala_id
          LEFT JOIN prestamo_ual_configuracion puc ON puc.ual_id = s.ual_id
          LEFT JOIN practica p ON p.id = rp.practica_id
          LEFT JOIN dependencia_facultad f ON UPPER(f.nombre) = UPPER(rp.facultad)
          WHERE ${activeWhereParts.join(' AND ')}
          ORDER BY rp.fecha_inicio ASC, rp.id ASC
        `,
        activeParams
      );

      practicasActivas = (practicasActivasResult.rows || []).map(function (item) {
        const eligibility = buildLastMinuteEligibilityResult(item.fecha_inicio, item.fecha_fin);
        return {
          ...item,
          attendanceEquipments: getPracticeAttendanceEquipmentItems(item),
          habilitarUltimaHora:
            ['aprobada', 'activa', 'iniciada'].includes(String(item.estado || '')) &&
            eligibility.allowed,
        };
      });

      const cancelParams = [selectedDate];
      const cancelWhereParts = ['DATE(rp.fecha_inicio) = $1::date', "rp.estado = 'cancelada'"];

      if (!scope.unrestricted) {
        cancelParams.push(scope.facultyIds);
        cancelWhereParts.push(`f.dependencia_facultad_id = ANY($${cancelParams.length}::int[])`);
      }

      const cancelLaboratoryClause = buildLaboratoryNameScopeClause(
        'rp.laboratorio',
        scope,
        cancelParams
      );
      if (cancelLaboratoryClause) {
        cancelWhereParts.push(cancelLaboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const cancelacionesResult = await pool.query(
        `
          SELECT
            rp.id,
            rp.fecha_inicio,
            rp.fecha_fin,
            rp.laboratorio,
            rp.facultad,
            rp.tipo_practica,
            rp.categoria_practica,
            rp.modalidad_libre,
            rp.estado,
            s.nombre AS sala_nombre,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento
          FROM reserva_practica rp
          JOIN usuario u ON u.id = rp.usuario_id
          LEFT JOIN sala s ON s.id = rp.sala_id
          LEFT JOIN dependencia_facultad f ON UPPER(f.nombre) = UPPER(rp.facultad)
          WHERE ${cancelWhereParts.join(' AND ')}
          ORDER BY rp.fecha_inicio ASC, rp.id ASC
        `,
        cancelParams
      );

      cancelacionesDia = cancelacionesResult.rows || [];

      const queueParams = [];
      const queueWhereParts = ["c.tipo = 'practica'", "c.estado = 'pendiente'"];

      if (!scope.unrestricted) {
        queueParams.push(scope.facultyIds);
        queueWhereParts.push(`f.dependencia_facultad_id = ANY($${queueParams.length}::int[])`);
      }

      const queueLaboratoryClause = buildLaboratoryNameScopeClause(
        'COALESCE(rp.laboratorio, c.laboratorio)',
        scope,
        queueParams
      );
      if (queueLaboratoryClause) {
        queueWhereParts.push(queueLaboratoryClause.replace(/^\s*AND\s+/i, ''));
      }

      const queueResult = await pool.query(
        `
          SELECT
            c.id,
            c.referencia_id,
            c.usuario_id,
            c.laboratorio,
            c.fecha_inicio,
            c.fecha_fin,
            c.fecha_creacion,
            c.observaciones,
            rp.tipo_practica,
            rp.categoria_practica,
            u.nombre AS usuario_nombre,
            u.documento AS usuario_documento,
            u.correo AS usuario_correo
          FROM cola_solicitud c
          JOIN usuario u
            ON u.id = c.usuario_id
          LEFT JOIN reserva_practica rp
            ON rp.id = c.referencia_id
          LEFT JOIN dependencia_facultad f
            ON UPPER(f.nombre) = UPPER(COALESCE(rp.facultad, ''))
          WHERE ${queueWhereParts.join(' AND ')}
          ORDER BY c.fecha_inicio ASC, c.id ASC
        `,
        queueParams
      );

      colasPractica = queueResult.rows || [];
    }

    return res.render('home/prestamos/practicas/gestion', {
      fecha: selectedDate,
      reservasDia,
      reservasDiaEstudiante,
      reservasDiaDocente,
      practicasActivas,
      cancelacionesDia,
      colasPractica,
      liveRequestKeys,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando gestion de practicas MiLab:', error);
    return res.render('home/prestamos/practicas/gestion', {
      fecha: new Date().toISOString().slice(0, 10),
      reservasDia: [],
      reservasDiaEstudiante: [],
      reservasDiaDocente: [],
      practicasActivas: [],
      cancelacionesDia: [],
      colasPractica: [],
      liveRequestKeys: [],
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(
        error,
        'No fue posible cargar la gestion de practicas.'
      ),
    });
  }
});

router.post('/practicas/:id/aprobar', requireGestionPracticasAuthorized, async function (req, res) {
  if (!isValidLoanRequestId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La reserva seleccionada no es valida.',
    });
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

    if (!reserva) {
      return res.status(404).json({
        success: false,
        message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
      });
    }

    if (!['pendiente', 'en_cola', 'por_aprobacion'].includes(reserva.estado)) {
      return res.status(409).json({
        success: false,
        message: 'Solo las reservas pendientes o en cola pueden aprobarse.',
      });
    }

    if (!reserva.sala_id) {
      return res.status(409).json({
        success: false,
        message: 'La reserva en cola no tiene sala asignada. Reasigna una sala antes de aprobar.',
      });
    }

    const bankConfigResult = await pool.query(
      `
        SELECT tiene_bancos, cantidad_bancos, capacidad_por_banco
        FROM prestamo_ual_configuracion
        WHERE ual_id = $1
        LIMIT 1
      `,
      [reserva.ual_id]
    );
    const bankConfig = bankConfigResult.rows[0] || null;
    const hasConfiguredBanks = bankConfig?.tiene_bancos === true;
    const rawBankNumber = String(req.body?.banco_numero || '').trim();
    const selectedBankNumber = /^\d+$/.test(rawBankNumber) ? Number(rawBankNumber) : null;

    if (hasConfiguredBanks) {
      if (!selectedBankNumber || selectedBankNumber > Number(bankConfig.cantidad_bancos || 0)) {
        return res.status(400).json({
          success: false,
          message: `Selecciona un banco entre 1 y ${Number(bankConfig.cantidad_bancos || 0)} para aprobar la practica.`,
        });
      }

      const details = sanitizeJsonObject(reserva.detalle_practica_json) || {};
      const participants = details.solicitud_libre?.estudiantes;
      if (
        Array.isArray(participants) &&
        participants.length > Number(bankConfig.capacidad_por_banco || 0)
      ) {
        return res.status(409).json({
          success: false,
          message: `El grupo supera la capacidad actual de ${Number(bankConfig.capacidad_por_banco || 0)} personas por banco.`,
        });
      }
    } else if (rawBankNumber) {
      return res.status(400).json({
        success: false,
        message: 'Este laboratorio no tiene bancos configurados.',
      });
    }

    const overlapSalaResult = await pool.query(
      `
        SELECT COUNT(*)::int AS total
        FROM reserva_practica
        WHERE id <> $1
          AND sala_id = $2
          AND estado IN ('aprobada', 'activa', 'iniciada')
          AND fecha_inicio < $4
          AND fecha_fin > $3
      `,
      [reserva.id, reserva.sala_id, reserva.fecha_inicio, reserva.fecha_fin]
    );

    if (Number(overlapSalaResult.rows[0]?.total || 0) >= Number(reserva.sala_capacidad || 1)) {
      return res.status(409).json({
        success: false,
        message: 'La sala ya no tiene capacidad disponible para aprobar esta practica.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      if (hasConfiguredBanks) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `practice-bank:${reserva.ual_id}`,
        ]);
        const bankReservations = await client.query(
          `
            SELECT COALESCE(
              detalle_practica_json->'gestion_practica'->'banco'->>'numero',
              detalle_practica_json->'solicitud_libre'->'banco'->>'numero'
            ) AS banco_numero
            FROM reserva_practica rp
            JOIN sala s ON s.id = rp.sala_id
            WHERE s.ual_id = $1
              AND rp.id <> $2
              AND rp.estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'aprobada', 'activa', 'iniciada')
              AND rp.fecha_inicio < $4
              AND rp.fecha_fin > $3
          `,
          [reserva.ual_id, reserva.id, reserva.fecha_inicio, reserva.fecha_fin]
        );
        const bankAlreadyAssigned = (bankReservations.rows || []).some(
          (item) => Number(item.banco_numero) === selectedBankNumber
        );
        if (bankAlreadyAssigned) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: `El banco ${selectedBankNumber} ya esta asignado a otra practica en ese horario.`,
          });
        }
      }

      const practiceDetails = sanitizeJsonObject(reserva.detalle_practica_json) || {};
      const managementDetails = sanitizeJsonObject(practiceDetails.gestion_practica) || {};
      practiceDetails.gestion_practica = {
        ...managementDetails,
        banco: hasConfiguredBanks ? { numero: selectedBankNumber } : null,
      };

      const result = await client.query(
        `
          UPDATE reserva_practica
          SET estado = 'aprobada',
              detalle_practica_json = $2::jsonb,
              motivo_rechazo = NULL,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado IN ('pendiente', 'en_cola', 'por_aprobacion')
          RETURNING id
        `,
        [reserva.id, JSON.stringify(practiceDetails)]
      );

      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La reserva ya fue procesada por otro usuario.',
        });
      }

      if (reserva.estado === 'en_cola') {
        const sessionUsuario = await fetchSessionUsuario(req);
        await updatePracticeQueueEntryStatus(client, reserva.id, 'atendida', sessionUsuario?.id);
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Aprobar Reserva Practica',
        persona: `Reserva: ${reserva.id}`,
      });

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/practica_aprobada',
        recipient: reserva.usuario_correo,
        subject: 'Reserva de practica aprobada',
        variables: {
          usuarioNombre: reserva.usuario_nombre || 'Usuario',
          solicitudId: reserva.id,
          lugar: buildPracticeNotificationLocation(reserva),
          fechaInicio: formatPdfDateTime(reserva.fecha_inicio),
          fechaFin: formatPdfDateTime(reserva.fecha_fin),
          appUrl: getMilabAppUrl(),
        },
        correlationId: `practica-aprobada-${reserva.id}`,
      });

      return res.json({
        success: true,
        message: hasConfiguredBanks
          ? `Reserva aprobada correctamente. Banco ${selectedBankNumber} asignado.`
          : 'Reserva aprobada correctamente.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error aprobando practica MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible aprobar la practica.'),
    });
  }
});

router.post(
  '/practicas/:id/comentarios',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La reserva seleccionada no es valida.',
      });
    }

    const comentario = sanitizeText(
      req.body.comentario || req.body.motivo || req.body.motivo_rechazo
    );
    if (!comentario) {
      return res.status(400).json({
        success: false,
        message: 'Debes ingresar un comentario.',
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

      if (!reserva) {
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (reserva.tipo_practica !== 'docente') {
        return res.status(409).json({
          success: false,
          message: 'Los comentarios solo aplican para practicas docentes.',
        });
      }

      if (reserva.estado !== 'por_aprobacion') {
        return res.status(409).json({
          success: false,
          message: 'Solo las practicas docentes en por aprobacion pueden enviarse con comentarios.',
        });
      }

      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        const result = await client.query(
          `
            UPDATE reserva_practica
            SET estado = 'con_comentarios',
                motivo_rechazo = $2,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
              AND estado = 'por_aprobacion'
            RETURNING id
          `,
          [reserva.id, comentario]
        );

        if (!result.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'La reserva ya fue procesada por otro usuario.',
          });
        }

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Practica docente con comentarios',
          persona: `Reserva: ${reserva.id}`,
        });

        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/practica_rechazada',
          recipient: reserva.usuario_correo,
          subject: 'Practica docente con comentarios',
          variables: {
            usuarioNombre: reserva.usuario_nombre || 'Usuario',
            solicitudId: reserva.id,
            lugar: buildPracticeNotificationLocation(reserva),
            fechaInicio: formatPdfDateTime(reserva.fecha_inicio),
            fechaFin: formatPdfDateTime(reserva.fecha_fin),
            motivoRechazo: comentario,
            appUrl: getMilabAppUrl(),
          },
          correlationId: `practica-comentarios-${reserva.id}`,
        });

        return res.json({
          success: true,
          message: 'Comentarios enviados correctamente.',
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error enviando comentarios de practica docente MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible enviar los comentarios.'),
      });
    }
  }
);

router.post(
  '/practicas/:id/rechazar',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La reserva seleccionada no es valida.',
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

      if (!reserva) {
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['pendiente', 'en_cola', 'por_aprobacion', 'con_comentarios'].includes(reserva.estado)) {
        return res.status(409).json({
          success: false,
          message: 'Solo las reservas pendientes o en cola pueden rechazarse.',
        });
      }

      const rejectionReason = sanitizeText(req.body.motivo_rechazo || req.body.motivoRechazo);

      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        const result = await client.query(
          `
          UPDATE reserva_practica
          SET estado = 'rechazada',
              motivo_rechazo = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado IN ('pendiente', 'en_cola', 'por_aprobacion', 'con_comentarios')
          RETURNING id
        `,
          [reserva.id, rejectionReason || 'Sin motivo especificado']
        );

        if (!result.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'La reserva ya fue procesada por otro usuario.',
          });
        }

        if (reserva.estado === 'en_cola') {
          const sessionUsuario = await fetchSessionUsuario(req);
          await updatePracticeQueueEntryStatus(client, reserva.id, 'cancelada', sessionUsuario?.id);
        }

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Rechazar Reserva Practica',
          persona: `Reserva: ${reserva.id}`,
        });

        sendPrestamosNotification({
          sourceSystem: 'prestamos',
          templateName: 'prestamos/practica_rechazada',
          recipient: reserva.usuario_correo,
          subject: 'Reserva de practica rechazada',
          variables: {
            usuarioNombre: reserva.usuario_nombre || 'Usuario',
            solicitudId: reserva.id,
            lugar: buildPracticeNotificationLocation(reserva),
            fechaInicio: formatPdfDateTime(reserva.fecha_inicio),
            fechaFin: formatPdfDateTime(reserva.fecha_fin),
            motivoRechazo: rejectionReason || 'Sin motivo especificado',
            appUrl: getMilabAppUrl(),
          },
          correlationId: `practica-rechazada-${reserva.id}`,
        });

        return res.json({
          success: true,
          message: 'Reserva rechazada correctamente.',
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error rechazando practica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible rechazar la practica.'),
      });
    }
  }
);

router.post('/practicas/:id/iniciar', requireGestionPracticasAuthorized, async function (req, res) {
  if (!isValidLoanRequestId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La reserva seleccionada no es valida.',
    });
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

    if (!reserva) {
      return res.status(404).json({
        success: false,
        message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
      });
    }

    if (reserva.estado !== 'aprobada') {
      return res.status(409).json({
        success: false,
        message: 'Solo las reservas aprobadas pueden iniciarse.',
      });
    }

    if (req.body?.equipos_entregados !== undefined && !Array.isArray(req.body.equipos_entregados)) {
      return res.status(400).json({
        success: false,
        message: 'La lista de equipos entregados no es valida.',
      });
    }

    const equipmentItems = getPracticeAttendanceEquipmentItems(reserva);
    const requestedEquipmentKeys = Array.isArray(req.body?.equipos_entregados)
      ? req.body.equipos_entregados.map((key) => String(key).trim())
      : [];
    if (
      new Set(requestedEquipmentKeys).size !== requestedEquipmentKeys.length ||
      requestedEquipmentKeys.some(
        (key) => !equipmentItems.some((equipment) => equipment.key === key)
      )
    ) {
      return res.status(400).json({
        success: false,
        message: 'Selecciona solo equipos incluidos en la solicitud.',
      });
    }

    const equipmentDelivered = equipmentItems.filter((equipment) =>
      requestedEquipmentKeys.includes(equipment.key)
    );
    const nextState = reserva.tipo_practica === 'docente' ? 'iniciada' : 'activa';
    const sessionUsuario = await fetchSessionUsuario(req);
    const practiceDetails = sanitizeJsonObject(reserva.detalle_practica_json) || {};
    const managementDetails = sanitizeJsonObject(practiceDetails.gestion_practica) || {};
    managementDetails.asistencia = {
      fecha: new Date().toISOString(),
      registrado_por: sessionUsuario?.id || null,
      equipos_entregados: equipmentDelivered,
    };
    practiceDetails.gestion_practica = managementDetails;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const result = await client.query(
        `
          UPDATE reserva_practica
          SET estado = $2,
              detalle_practica_json = $3::jsonb,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'aprobada'
          RETURNING id
        `,
        [reserva.id, nextState, JSON.stringify(practiceDetails)]
      );

      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La reserva ya fue procesada por otro usuario.',
        });
      }

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Registrar Asistencia y Entrega de Equipos',
        persona: `Reserva: ${reserva.id}`,
      });

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/practica_estado',
        recipient: reserva.usuario_correo,
        subject: 'Practica iniciada',
        variables: {
          titulo: 'Tu practica fue iniciada',
          estadoEtiqueta: reserva.tipo_practica === 'docente' ? 'INICIADA' : 'ACTIVA',
          usuarioNombre: reserva.usuario_nombre || 'Usuario',
          solicitudId: reserva.id,
          lugar: buildPracticeNotificationLocation(reserva),
          fechaInicio: formatPdfDateTime(reserva.fecha_inicio),
          fechaFin: formatPdfDateTime(reserva.fecha_fin),
          appUrl: getMilabAppUrl(),
        },
        correlationId: `practica-iniciada-${reserva.id}`,
      });

      return res.json({
        success: true,
        message: `Asistencia registrada. Se entregaron ${equipmentDelivered.length} equipo(s); la practica fue iniciada.`,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error iniciando practica MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible iniciar la practica.'),
    });
  }
});

router.post(
  '/practicas/:id/reasignar-sala',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La reserva seleccionada no es valida.',
      });
    }

    const payload = buildPracticeManagementPayload(req.body);

    if (!isValidSalaId(payload.sala_id)) {
      return res.status(400).json({
        success: false,
        message: 'Debes seleccionar una sala valida.',
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

      if (!reserva) {
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['pendiente', 'en_cola', 'aprobada'].includes(reserva.estado)) {
        return res.status(409).json({
          success: false,
          message: 'Solo las reservas pendientes, en cola o aprobadas pueden reasignarse.',
        });
      }

      const salasDisponibles = await fetchPracticeRoomAvailability(
        {
          facultad: reserva.facultad,
          laboratorio: reserva.laboratorio,
          fecha_inicio: new Date(reserva.fecha_inicio).toISOString().slice(0, 16),
          fecha_fin: new Date(reserva.fecha_fin).toISOString().slice(0, 16),
          tipo_practica: reserva.tipo_practica,
          categoria_practica: reserva.categoria_practica,
        },
        { unrestricted: true, facultyIds: [] }
      );
      const salaSeleccionada = salasDisponibles.find(
        (item) => Number(item.id) === Number(payload.sala_id)
      );

      if (!salaSeleccionada) {
        return res.status(409).json({
          success: false,
          message: 'La nueva sala no esta disponible para ese horario.',
        });
      }

      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        const result = await client.query(
          `
            UPDATE reserva_practica
            SET sala_id = $2,
                modalidad_libre = CASE
                  WHEN tipo_practica = 'libre' THEN $3
                  ELSE NULL
                END,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
            RETURNING id
          `,
          [reserva.id, Number(payload.sala_id), salaSeleccionada.modalidad_libre || null]
        );

        if (!result.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'La reserva ya fue actualizada por otro usuario.',
          });
        }

        await client.query('COMMIT');

        return res.json({
          success: true,
          message: 'Sala reasignada correctamente.',
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error reasignando sala de practica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible reasignar la sala.'),
      });
    }
  }
);

router.post(
  '/practicas/:id/no-asistio',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La reserva seleccionada no es valida.',
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

      if (!reserva) {
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['aprobada', 'activa', 'iniciada'].includes(reserva.estado)) {
        return res.status(409).json({
          success: false,
          message: 'Solo las practicas aprobadas o activas pueden marcarse como no asistio.',
        });
      }

      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        const result = await client.query(
          `
            UPDATE reserva_practica
            SET estado = 'no_asistio',
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
              AND estado IN ('aprobada', 'activa', 'iniciada')
            RETURNING id
          `,
          [reserva.id]
        );

        if (!result.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'La reserva ya fue procesada por otro usuario.',
          });
        }

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Marcar No Asistio',
          persona: `Reserva: ${reserva.id}`,
        });

        return res.json({
          success: true,
          message: 'La practica fue marcada como no asistio.',
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error marcando practica como no asistio MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible marcar la practica como no asistio.'
        ),
      });
    }
  }
);

router.post(
  '/practicas/:id/ultima-hora',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La reserva seleccionada no es valida.',
      });
    }

    const documento = sanitizeText(
      req.body.documento || req.body.usuario_documento || req.body.codigo
    );

    if (!documento) {
      return res.status(400).json({
        success: false,
        message: 'Debes indicar el documento o codigo del usuario destino.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

      if (!reserva) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['aprobada', 'activa', 'iniciada'].includes(reserva.estado)) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Solo las reservas aprobadas o activas pueden reasignarse por ultima hora.',
        });
      }

      const eligibility = buildLastMinuteEligibilityResult(reserva.fecha_inicio, reserva.fecha_fin);
      if (!eligibility.allowed) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: eligibility.message,
        });
      }

      const usuarioDestino = await fetchUserByDocumentOrCode(documento);
      if (!usuarioDestino?.id) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'El usuario destino no existe en el sistema.',
        });
      }

      if (reserva.tipo_practica === 'libre') {
        const globalParameters = await fetchGlobalLoanPracticeParameters();
        const monthlyFreePracticeLimit = Number(globalParameters.max_horas_mes_practica_libre || 0);
        const requestedHours =
          (new Date(reserva.fecha_fin).getTime() - new Date(reserva.fecha_inicio).getTime()) /
          (1000 * 60 * 60);

        if (Number.isFinite(monthlyFreePracticeLimit) && monthlyFreePracticeLimit > 0) {
          const usedHoursThisMonth = await calculateMonthlyFreePracticeHours(usuarioDestino.id);
          if (usedHoursThisMonth + requestedHours > monthlyFreePracticeLimit) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              success: false,
              message: `El usuario destino supera la cuota mensual de ${monthlyFreePracticeLimit} hora(s) para practicas libres.`,
            });
          }
        }
      }

      const overlapResult = await client.query(
        `
          SELECT 1
          FROM reserva_practica
          WHERE usuario_id = $1
            AND estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'en_cola', 'aprobada', 'activa', 'iniciada')
            AND fecha_inicio < $3
            AND fecha_fin > $2
          LIMIT 1
        `,
        [usuarioDestino.id, eligibility.now, eligibility.endDate]
      );

      if (overlapResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'El usuario destino ya tiene otra practica en ese horario.',
        });
      }

      await client.query(
        `
          UPDATE reserva_practica
          SET estado = 'no_asistio',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado IN ('aprobada', 'activa', 'iniciada')
        `,
        [reserva.id]
      );

      const insertResult = await client.query(
        `
          INSERT INTO reserva_practica (
            usuario_id,
            sala_id,
            fecha_inicio,
            fecha_fin,
            laboratorio,
            facultad,
            tipo_practica,
            categoria_practica,
            modalidad_libre,
            estado,
            justificacion,
            formato_archivo,
            formato_payload,
            firma_digital,
            fecha_firma,
            practica_id,
            asignatura_codigo,
            asignatura_nombre,
            detalle_practica_json
          )
          VALUES (
            $1,
            $2,
            CURRENT_TIMESTAMP,
            $3,
            $4,
            $5,
            $6,
            $7,
            $8,
            $12,
            $9,
            $10,
            $11,
            NULL,
            NULL,
            $13,
            $14,
            $15,
            $16::jsonb
          )
          RETURNING id, fecha_inicio, fecha_fin
        `,
        [
          usuarioDestino.id,
          reserva.sala_id,
          eligibility.endDate,
          reserva.laboratorio,
          reserva.facultad,
          reserva.tipo_practica,
          reserva.categoria_practica,
          reserva.modalidad_libre,
          'Practica de ultima hora',
          reserva.formato_archivo || null,
          reserva.formato_payload || null,
          reserva.tipo_practica === 'docente' ? 'iniciada' : 'activa',
          reserva.practica_id || null,
          reserva.asignatura_codigo || null,
          reserva.asignatura_nombre || null,
          sanitizeJsonObject(reserva.detalle_practica_json) || {},
        ]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Practica de ultima hora',
        persona: `Reserva base: ${reserva.id} - Nueva reserva: ${insertResult.rows[0]?.id || '-'}`,
      });

      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/practica_aprobada',
        recipient: usuarioDestino.correo,
        subject: 'Reserva de practica aprobada',
        variables: {
          usuarioNombre: usuarioDestino.nombre || 'Usuario',
          solicitudId: insertResult.rows[0]?.id || '',
          lugar: buildPracticeNotificationLocation(reserva),
          fechaInicio: formatPdfDateTime(insertResult.rows[0]?.fecha_inicio || eligibility.now),
          fechaFin: formatPdfDateTime(insertResult.rows[0]?.fecha_fin || eligibility.endDate),
          appUrl: getMilabAppUrl(),
        },
        correlationId: `practica-ultima-hora-${insertResult.rows[0]?.id || 'nueva'}`,
      });

      return res.json({
        success: true,
        message: 'Prestamo de ultima hora aplicado correctamente.',
        reservationId: insertResult.rows[0]?.id || null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error prestamo de ultima hora practica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible procesar el prestamo de ultima hora de la practica.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/cola/practicas/:id/asignar-ultima-hora',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id) || !isValidLoanRequestId(req.body?.reserva_id)) {
      return res.status(400).json({
        success: false,
        message: 'Los datos de la solicitud en cola no son validos.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.body.reserva_id, scope);

      if (!reserva) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La reserva base no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['aprobada', 'activa'].includes(reserva.estado)) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'La reserva no es elegible para asignacion de ultima hora.',
        });
      }

      const eligibility = buildLastMinuteEligibilityResult(reserva.fecha_inicio, reserva.fecha_fin);
      if (!eligibility.allowed) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: eligibility.message,
        });
      }

      const queueResult = await client.query(
        `
          SELECT id, usuario_id, referencia_id
          FROM cola_solicitud
          WHERE id = $1
            AND tipo = 'practica'
            AND estado = 'pendiente'
          FOR UPDATE
        `,
        [req.params.id]
      );

      const cola = queueResult.rows[0] || null;
      if (!cola?.referencia_id) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud en cola no existe o ya fue gestionada.',
        });
      }

      const reservationQueueResult = await client.query(
        `
          SELECT id, usuario_id
          FROM reserva_practica
          WHERE id = $1
            AND estado = 'en_cola'
          FOR UPDATE
        `,
        [cola.referencia_id]
      );

      const reservaEnCola = reservationQueueResult.rows[0] || null;
      if (!reservaEnCola) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La reserva en cola ya no se encuentra disponible para reasignacion.',
        });
      }

      if (Number(reservaEnCola.usuario_id) !== Number(cola.usuario_id)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'La reserva en cola no corresponde al usuario registrado.',
        });
      }

      const overlapResult = await client.query(
        `
          SELECT 1
          FROM reserva_practica
          WHERE usuario_id = $1
            AND id <> $2
            AND estado IN ('pendiente', 'por_aprobacion', 'con_comentarios', 'en_cola', 'aprobada', 'activa', 'iniciada')
            AND fecha_inicio < $4
            AND fecha_fin > $3
          LIMIT 1
        `,
        [cola.usuario_id, reservaEnCola.id, eligibility.now, eligibility.endDate]
      );

      if (overlapResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'El usuario de la cola ya tiene otra practica en ese horario.',
        });
      }

      await client.query(
        `
          UPDATE reserva_practica
          SET estado = 'no_asistio',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado IN ('aprobada', 'activa', 'iniciada')
        `,
        [reserva.id]
      );

      await client.query(
        `
          UPDATE reserva_practica
          SET estado = 'activa',
              sala_id = $2,
              fecha_inicio = CURRENT_TIMESTAMP,
              fecha_fin = $3,
              laboratorio = $4,
              facultad = $5,
              tipo_practica = $6,
              categoria_practica = $7,
              modalidad_libre = $8,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'en_cola'
        `,
        [
          reservaEnCola.id,
          reserva.sala_id,
          eligibility.endDate,
          reserva.laboratorio,
          reserva.facultad,
          reserva.tipo_practica,
          reserva.categoria_practica,
          reserva.modalidad_libre,
        ]
      );

      const sessionUsuario = await fetchSessionUsuario(req);
      await client.query(
        `
          UPDATE cola_solicitud
          SET estado = 'atendida',
              atendida_por_id = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [cola.id, sessionUsuario?.id || null]
      );

      await client.query('COMMIT');

      await registerPrestamosAuditEntry({
        req,
        accion: 'Asignar cola practica (Ultima hora)',
        persona: `Cola: ${cola.id} - Reserva: ${reservaEnCola.id}`,
      });

      const recipientProfile = await fetchUserNotificationProfile(cola.usuario_id);
      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/practica_aprobada',
        recipient: recipientProfile?.correo,
        subject: 'Reserva de practica aprobada',
        variables: {
          usuarioNombre: recipientProfile?.nombre || 'Usuario',
          solicitudId: reservaEnCola.id,
          lugar: buildPracticeNotificationLocation(reserva),
          fechaInicio: formatPdfDateTime(new Date()),
          fechaFin: formatPdfDateTime(eligibility.endDate),
          appUrl: getMilabAppUrl(),
        },
        correlationId: `practica-cola-atendida-${reservaEnCola.id}`,
      });

      return res.json({
        success: true,
        message: 'Solicitud en cola asignada por ultima hora.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error asignando cola de ultima hora practica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible asignar la solicitud en cola de practica.'
        ),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/cola/practicas/:id/cancelar',
  requireGestionPracticasAuthorized,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La solicitud en cola seleccionada no es valida.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const scope = await resolveLoanManagementScope(req);
      if (!scope.unrestricted && !scope.facultyIds.length) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          success: false,
          message: 'No tienes permisos para cancelar esta solicitud en cola.',
        });
      }

      const params = [req.params.id];
      const facultyCondition = scope.unrestricted
        ? ''
        : 'AND f.dependencia_facultad_id = ANY($2::int[])';

      if (!scope.unrestricted) {
        params.push(scope.facultyIds);
      }

      const laboratoryCondition = buildLaboratoryNameScopeClause(
        'COALESCE(rp.laboratorio, c.laboratorio)',
        scope,
        params
      );

      const queueResult = await client.query(
        `
          SELECT
            c.id,
            c.usuario_id,
            c.referencia_id,
            c.laboratorio,
            c.fecha_inicio,
            c.fecha_fin,
            rp.id AS reserva_id,
            rp.facultad,
            s.nombre AS sala_nombre
          FROM cola_solicitud c
          LEFT JOIN reserva_practica rp
            ON rp.id = c.referencia_id
          LEFT JOIN dependencia_facultad f
            ON UPPER(f.nombre) = UPPER(COALESCE(rp.facultad, ''))
          LEFT JOIN sala s
            ON s.id = rp.sala_id
          WHERE c.id = $1
            AND c.tipo = 'practica'
            AND c.estado = 'pendiente'
            ${facultyCondition}
            ${laboratoryCondition}
          FOR UPDATE
        `,
        params
      );

      const cola = queueResult.rows[0] || null;
      if (!cola) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'La solicitud en cola no existe o ya fue gestionada.',
        });
      }

      if (cola.referencia_id) {
        await client.query(
          `
            UPDATE reserva_practica
            SET estado = 'cancelada',
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
              AND estado = 'en_cola'
          `,
          [cola.referencia_id]
        );
      }

      const sessionUsuario = await fetchSessionUsuario(req);
      await client.query(
        `
          UPDATE cola_solicitud
          SET estado = 'cancelada',
              atendida_por_id = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
            AND estado = 'pendiente'
        `,
        [cola.id, sessionUsuario?.id || null]
      );

      await client.query('COMMIT');

      const recipientProfile = await fetchUserNotificationProfile(cola.usuario_id);
      sendPrestamosNotification({
        sourceSystem: 'prestamos',
        templateName: 'prestamos/reserva_rechazada',
        recipient: recipientProfile?.correo,
        subject: 'Solicitud en cola cancelada (Practica)',
        variables: {
          usuarioNombre: recipientProfile?.nombre || 'Usuario',
          solicitudId: cola.referencia_id || cola.id,
          equipoNombre: buildPracticeNotificationLocation(cola),
          fechaInicio: formatPdfDateTime(cola.fecha_inicio),
          fechaFin: formatPdfDateTime(cola.fecha_fin),
          motivoRechazo: 'La solicitud en cola fue cancelada por gestion operativa.',
          appUrl: getMilabAppUrl(),
        },
        correlationId: `practica-cola-cancelada-${cola.id}`,
      });

      return res.json({
        success: true,
        message: 'Solicitud en cola cancelada correctamente.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error cancelando solicitud en cola de practica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible cancelar la solicitud en cola.'),
      });
    } finally {
      client.release();
    }
  }
);

router.post(
  '/practicas/:id/completar',
  requireGestionPracticasAuthorized,
  parseIncidentEvidenceUpload,
  async function (req, res) {
    if (!isValidLoanRequestId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La reserva seleccionada no es valida.',
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const reserva = await fetchManagedPracticeReservation(req.params.id, scope);

      if (!reserva) {
        return res.status(404).json({
          success: false,
          message: 'La reserva no existe o no pertenece a tu alcance de gestion.',
        });
      }

      if (!['activa', 'iniciada'].includes(reserva.estado)) {
        return res.status(409).json({
          success: false,
          message: 'Solo las practicas activas pueden completarse.',
        });
      }

      const nextState = reserva.tipo_practica === 'docente' ? 'finalizada' : 'completada';
      const currentState = reserva.tipo_practica === 'docente' ? 'iniciada' : 'activa';
      const incidenciaTipo = sanitizeText(
        req.body?.incidencia_tipo || req.body?.incidenciaTipo || req.body?.tipo_incidencia
      );
      const incidenciaDescripcion = sanitizeText(
        req.body?.incidencia_descripcion ||
          req.body?.incidenciaDescripcion ||
          req.body?.descripcion_incidencia
      );
      const shouldCreateIncidencia = Boolean(incidenciaTipo || incidenciaDescripcion);
      const shouldBlockPracticeByIncident =
        shouldCreateIncidencia && String(reserva.tipo_practica || '').toLowerCase() !== 'docente';
      const client = await pool.connect();

      try {
        await client.query('BEGIN');
        const openIncidentResult = await client.query(
          `
            SELECT 1
            FROM incidencia
            WHERE reserva_practica_id = $1
              AND estado <> 'cerrada'
            LIMIT 1
          `,
          [reserva.id]
        );

        if (openIncidentResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message:
              'La practica ya tiene una incidencia activa y permanece bloqueada hasta solucionarla.',
          });
        }

        if (shouldCreateIncidencia) {
          if (!incidenciaTipo || !incidenciaDescripcion) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              success: false,
              message: 'Para registrar la incidencia debes indicar tipo y descripcion.',
            });
          }

          await ensurePracticeIncidenceSchema(client);
          const sessionUsuario = await fetchSessionUsuario(req);
          const incidentState = resolveIncidentReporterState(sessionUsuario);
          await client.query(
            `
              INSERT INTO incidencia (
                origen,
                reserva_practica_id,
                practica_tipo,
                reportado_por_id,
                documento_que_reporto,
                nombre_que_reporto,
                tipo_incidencia,
                descripcion,
                estado,
                evidencia_foto,
                evidencia_mime,
                fecha_modificacion
              )
              VALUES ('practica', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
            `,
            [
              reserva.id,
              reserva.tipo_practica === 'docente' ? 'docente' : 'libre',
              sessionUsuario?.id || null,
              sessionUsuario?.documento || null,
              sessionUsuario?.nombre || null,
              incidenciaTipo,
              incidenciaDescripcion,
              incidentState,
              req.file?.buffer || null,
              req.file?.mimetype || null,
            ]
          );
        }

        if (!shouldBlockPracticeByIncident) {
          const result = await client.query(
            `
            UPDATE reserva_practica
            SET estado = $2,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1
              AND estado = $3
            RETURNING id
          `,
            [reserva.id, nextState, currentState]
          );

          if (!result.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: 'La reserva ya fue procesada por otro usuario.',
            });
          }
        }

        await client.query('COMMIT');

        if (!shouldBlockPracticeByIncident) {
          await registerPrestamosAuditEntry({
            req,
            accion: 'Finalizar Practica (Recibida)',
            persona: `Reserva: ${reserva.id}`,
          });
        }

        if (shouldCreateIncidencia) {
          await registerPrestamosAuditEntry({
            req,
            accion: 'Registrar Incidencia Practica',
            persona: `Reserva: ${reserva.id}`,
          });
        }

        if (!shouldBlockPracticeByIncident) {
          sendPrestamosNotification({
            sourceSystem: 'prestamos',
            templateName: 'prestamos/practica_estado',
            recipient: reserva.usuario_correo,
            subject: nextState === 'finalizada' ? 'Practica finalizada' : 'Practica completada',
            variables: {
              titulo:
                nextState === 'finalizada'
                  ? 'Tu practica fue finalizada'
                  : 'Tu practica fue completada',
              estadoEtiqueta: nextState === 'finalizada' ? 'FINALIZADA' : 'COMPLETADA',
              mensaje: shouldCreateIncidencia
                ? 'Se registrÃ³ una incidencia asociada al cierre de la practica.'
                : '',
              usuarioNombre: reserva.usuario_nombre || 'Usuario',
              solicitudId: reserva.id,
              lugar: buildPracticeNotificationLocation(reserva),
              fechaInicio: formatPdfDateTime(reserva.fecha_inicio),
              fechaFin: formatPdfDateTime(reserva.fecha_fin),
              appUrl: getMilabAppUrl(),
            },
            correlationId: `practica-${nextState}-${reserva.id}`,
          });
        }

        let successMessage = 'Practica completada correctamente.';

        if (shouldBlockPracticeByIncident) {
          successMessage =
            'Incidencia registrada en estado pendiente de aprobacion. La practica queda bloqueada hasta solucionar la incidencia.';
        } else if (nextState === 'finalizada') {
          successMessage = 'Practica finalizada correctamente.';
        }

        return res.json({
          success: true,
          message: successMessage,
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error completando practica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible completar la practica.'),
      });
    }
  }
);

router.get('/salas/api/facultades', requireSalasAuthorized, async function (req, res) {
  try {
    const formOptions = await fetchEquipmentFormOptions(req);

    return res.json({
      success: true,
      facultades: (formOptions.facultades || []).map((facultad) => ({ facultad })),
    });
  } catch (error) {
    console.error('Error cargando facultades de salas MiLab:', error);
    return res.status(500).json({
      success: false,
      facultades: [],
      message: 'No fue posible cargar las facultades.',
    });
  }
});

router.get('/salas/api/laboratorios/:facultad', requireSalasAuthorized, async function (req, res) {
  try {
    const facultad = sanitizeText(req.params.facultad);

    if (!facultad) {
      return res.status(400).json({
        success: false,
        laboratorios: [],
        message: 'La facultad es obligatoria.',
      });
    }

    const formOptions = await fetchEquipmentFormOptions(req);
    const matchedFaculty = (formOptions.facultades || []).find(
      (item) => sanitizeText(item).toUpperCase() === facultad.toUpperCase()
    );
    const laboratorios = matchedFaculty
      ? formOptions.laboratoriosByFaculty[matchedFaculty] || []
      : [];

    return res.json({
      success: true,
      laboratorios: laboratorios.map((laboratorio) => ({ laboratorio })),
    });
  } catch (error) {
    console.error('Error cargando laboratorios de salas MiLab:', error);
    return res.status(500).json({
      success: false,
      laboratorios: [],
      message: 'No fue posible cargar los laboratorios.',
    });
  }
});

router.get(
  '/admin/parametrizaciones',
  requireParametrizacionesAuthorized,
  async function (req, res) {
    try {
      const config = await fetchGlobalLoanPracticeParameters();
      return res.render('home/prestamos/config/parametrizaciones', {
        config,
        successMessage: sanitizeText(req.query.success),
        errorMessage: sanitizeText(req.query.error),
      });
    } catch (error) {
      console.error('Error cargando parametrizaciones MiLab:', error);
      return res.render('home/prestamos/config/parametrizaciones', {
        config: { ...DEFAULT_PRACTICE_CONFIGURATION },
        successMessage: '',
        errorMessage: resolveLoanDbErrorMessage(
          error,
          'No fue posible cargar las parametrizaciones.'
        ),
      });
    }
  }
);

router.post(
  '/admin/parametrizaciones',
  requireParametrizacionesAuthorized,
  async function (req, res) {
    const maxHorasPracticaLibre = normalizeNonNegativeInteger(
      req.body?.max_horas_mes_practica_libre,
      0
    );
    const maxHorasPrestamos = normalizeNonNegativeInteger(req.body?.max_horas_mes_prestamos, 0);

    try {
      await pool.query(
        `
          INSERT INTO parametrizacion (
            id,
            max_horas_mes_practica_libre,
            max_horas_mes_prestamos,
            fecha_modificacion
          )
          VALUES (1, $1, $2, CURRENT_TIMESTAMP)
          ON CONFLICT (id)
          DO UPDATE SET
            max_horas_mes_practica_libre = EXCLUDED.max_horas_mes_practica_libre,
            max_horas_mes_prestamos = EXCLUDED.max_horas_mes_prestamos,
            fecha_modificacion = CURRENT_TIMESTAMP
        `,
        [maxHorasPracticaLibre, maxHorasPrestamos]
      );

      await registerPrestamosAuditEntry({
        req,
        accion: 'Configurar Parametrizaciones (Admin)',
        persona: 'Cuotas mensuales',
      });

      return res.redirect(
        '/milab/prestamos/admin/parametrizaciones?success=Parametrizaciones actualizadas correctamente.'
      );
    } catch (error) {
      console.error('Error guardando parametrizaciones MiLab:', error);
      return res.redirect(
        `/milab/prestamos/admin/parametrizaciones?error=${encodeURIComponent(
          resolveLoanDbErrorMessage(error, 'No fue posible guardar las parametrizaciones.')
        )}`
      );
    }
  }
);

router.get(
  '/coordinador/practicas/config',
  requirePracticasConfigAuthorized,
  async function (req, res) {
    try {
      await ensureAcademicPracticeSchema();

      const canEditReservationRules = canEditReservationRulesByRole(req);
      const canEditSchemaAndCatalog = canEditSchemaAndCatalogByRole(req);
      const pageRoleHint =
        canEditReservationRules && canEditSchemaAndCatalog
          ? 'Administra reglas de reserva, define el esquema dinamico por laboratorio y crea practicas academicas asociadas a asignaturas.'
          : canEditReservationRules
            ? 'Configura las reglas de reserva y parametros generales de practicas por facultad.'
            : 'Define el esquema dinamico por laboratorio y crea/actualiza el catalogo de practicas academicas.';

      const facultades = canEditReservationRules
        ? await fetchScopedPracticeConfigurationFaculties(req)
        : [];
      const requestedUalId = Number(req.query?.laboratorio || req.query?.ual_id || 0);
      let laboratorios = [];
      if (canEditSchemaAndCatalog) {
        laboratorios = await fetchScopedPracticeConfigurationLaboratories(req, null);
      }

      const requestedLaboratory = laboratorios.find(
        (item) => Number(item.ual_id) === requestedUalId
      );
      let selectedId = Number(
        req.query?.facultad_id ||
          requestedLaboratory?.facultad_id ||
          facultades[0]?.facultad_id ||
          0
      );
      if (selectedId && !facultades.some((f) => Number(f.facultad_id) === selectedId)) {
        selectedId = Number(facultades[0]?.facultad_id || 0);
      }
      const selectedFaculty = facultades.find((item) => Number(item.facultad_id) === selectedId);
      const selectedLaboratory = requestedLaboratory || laboratorios[0];
      const selectedUalId = selectedLaboratory?.ual_id || null;

      const dynamicPracticeSchema = selectedLaboratory
        ? await fetchDynamicPracticeSchemaByUalId(selectedLaboratory.ual_id)
        : { ...DEFAULT_DYNAMIC_PRACTICE_SCHEMA };
      const academicPractices = selectedLaboratory
        ? await fetchAcademicPracticesByUalId(selectedLaboratory.ual_id)
        : [];

      return res.render('home/prestamos/practicas/configuracion', {
        pageRoleHint,
        canEditReservationRules,
        canEditSchemaAndCatalog,
        facultades,
        selectedFacultyId: selectedFaculty?.facultad_id || null,
        selectedFacultyName: selectedFaculty?.nombre || '',
        laboratorios,
        selectedUalId,
        selectedLaboratoryName: selectedLaboratory?.nombre || '',
        config:
          canEditReservationRules && selectedFaculty
            ? await fetchPracticeConfigurationByFacultyId(selectedFaculty.facultad_id)
            : { ...DEFAULT_PRACTICE_CONFIGURATION },
        dynamicPracticeSchema,
        academicPractices,
        successMessage: sanitizeText(req.query.success),
        errorMessage:
          sanitizeText(req.query.error) ||
          (!facultades.length && canEditReservationRules
            ? 'No hay facultades asociadas para configurar reglas de reserva.'
            : '') ||
          (!laboratorios.length && canEditSchemaAndCatalog
            ? 'No hay laboratorios asignados para configurar el esquema dinamico o catalogo de practicas.'
            : ''),
      });
    } catch (error) {
      console.error('Error cargando configuracion de practicas MiLab:', error);
      const canEditReservationRules = canEditReservationRulesByRole(req);
      const canEditSchemaAndCatalog = canEditSchemaAndCatalogByRole(req);
      const pageRoleHint =
        canEditReservationRules && canEditSchemaAndCatalog
          ? 'Administra reglas de reserva, define el esquema dinamico por laboratorio y crea practicas academicas asociadas a asignaturas.'
          : canEditReservationRules
            ? 'Configura las reglas de reserva y parametros generales de practicas por facultad.'
            : 'Define el esquema dinamico por laboratorio y crea/actualiza el catalogo de practicas academicas.';
      return res.render('home/prestamos/practicas/configuracion', {
        pageRoleHint,
        canEditReservationRules,
        canEditSchemaAndCatalog,
        facultades: [],
        selectedFacultyId: null,
        selectedFacultyName: '',
        laboratorios: [],
        selectedUalId: null,
        selectedLaboratoryName: '',
        config: { ...DEFAULT_PRACTICE_CONFIGURATION },
        dynamicPracticeSchema: { ...DEFAULT_DYNAMIC_PRACTICE_SCHEMA },
        academicPractices: [],
        successMessage: '',
        errorMessage: resolveLoanDbErrorMessage(
          error,
          'No fue posible cargar la configuracion de practicas.'
        ),
      });
    }
  }
);

router.post(
  '/coordinador/practicas/config',
  requirePracticasConfigAuthorized,
  async function (req, res) {
    if (!canEditReservationRulesByRole(req)) {
      return res.redirect(
        '/milab/prestamos/coordinador/practicas/config?error=' +
          encodeURIComponent('Tu perfil no puede editar las reglas de reserva.')
      );
    }
    try {
      const facultades = await fetchScopedPracticeConfigurationFaculties(req);
      const selectedId = Number(req.body?.facultad_id || 0);
      const selectedUalId = Number(req.body?.ual_id || req.query?.ual_id || 0);
      const selectedFaculty = facultades.find((item) => Number(item.facultad_id) === selectedId);

      if (!selectedFaculty) {
        return res.redirect(
          '/milab/prestamos/coordinador/practicas/config?error=La facultad seleccionada no es valida'
        );
      }

      const minCancelHours = normalizePositiveInteger(
        req.body?.min_cancel_hours,
        DEFAULT_PRACTICE_CONFIGURATION.min_cancel_hours
      );
      const minReservaHours = normalizePositiveInteger(
        req.body?.min_reserva_hours,
        DEFAULT_PRACTICE_CONFIGURATION.min_reserva_hours
      );
      const minDocenteReservaDays = normalizeNonNegativeInteger(
        req.body?.min_docente_reserva_days,
        DEFAULT_PRACTICE_CONFIGURATION.min_docente_reserva_days
      );
      const maxActivasEstudiante = normalizePositiveInteger(
        req.body?.max_activas_estudiante,
        DEFAULT_PRACTICE_CONFIGURATION.max_activas_estudiante
      );
      const diasSancion = normalizeNonNegativeInteger(
        req.body?.dias_sancion_no_asistencia,
        DEFAULT_PRACTICE_CONFIGURATION.dias_sancion_no_asistencia
      );

      await pool.query(
        `
          INSERT INTO parametro_practica_facultad (
            facultad_id,
            min_cancel_hours,
            min_reserva_hours,
            min_docente_reserva_days,
            max_activas_estudiante,
            dias_sancion_no_asistencia,
            fecha_modificacion
          )
          VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
          ON CONFLICT (facultad_id)
          DO UPDATE SET
            min_cancel_hours = EXCLUDED.min_cancel_hours,
            min_reserva_hours = EXCLUDED.min_reserva_hours,
            min_docente_reserva_days = EXCLUDED.min_docente_reserva_days,
            max_activas_estudiante = EXCLUDED.max_activas_estudiante,
            dias_sancion_no_asistencia = EXCLUDED.dias_sancion_no_asistencia,
            fecha_modificacion = CURRENT_TIMESTAMP
        `,
        [
          selectedFaculty.facultad_id,
          minCancelHours,
          minReservaHours,
          minDocenteReservaDays,
          maxActivasEstudiante,
          diasSancion,
        ]
      );

      await registerPrestamosAuditEntry({
        req,
        accion: 'Configurar Practicas (Coordinador)',
        persona: `Facultad: ${selectedFaculty.nombre || selectedFaculty.facultad_id}`,
      });

      return res.redirect(
        `/milab/prestamos/coordinador/practicas/config?facultad_id=${encodeURIComponent(
          String(selectedFaculty.facultad_id)
        )}&ual_id=${encodeURIComponent(String(selectedUalId || ''))}&success=${encodeURIComponent(
          'Configuracion actualizada correctamente.'
        )}`
      );
    } catch (error) {
      console.error('Error guardando configuracion de practicas MiLab:', error);
      return res.redirect(
        `/milab/prestamos/coordinador/practicas/config?error=${encodeURIComponent(
          resolveLoanDbErrorMessage(error, 'No fue posible guardar la configuracion de practicas.')
        )}`
      );
    }
  }
);

router.post(
  '/coordinador/practicas/config/schema',
  requirePracticasConfigAuthorized,
  async function (req, res) {
    if (!canEditSchemaAndCatalogByRole(req)) {
      return res.status(403).json({
        success: false,
        message: 'Tu perfil no puede editar el esquema dinamico del laboratorio.',
      });
    }
    const payload = buildDynamicPracticeSchemaPayload(req.body);
    const schemaError = validateDynamicPracticeSchema(payload.schema_json);

    if (!/^\d+$/.test(String(payload.ual_id || ''))) {
      return res.status(400).json({
        success: false,
        message: 'Debes seleccionar un laboratorio valido para guardar el esquema.',
      });
    }

    if (schemaError) {
      return res.status(400).json({
        success: false,
        message: schemaError,
      });
    }

    try {
      await ensureAcademicPracticeSchema();
      const scope = await resolveLoanManagementScope(req);
      const managedUal = await fetchManagedUalById(payload.ual_id, scope);
      const sessionUsuario = await fetchSessionUsuario(req);

      if (!managedUal) {
        return res.status(403).json({
          success: false,
          message: 'El laboratorio seleccionado no pertenece a tu alcance de gestion.',
        });
      }

      await pool.query(
        `
          INSERT INTO esquema_practica_ual (
            ual_id,
            schema_json,
            creado_por_id,
            fecha_modificacion
          )
          VALUES ($1, $2::jsonb, $3, CURRENT_TIMESTAMP)
          ON CONFLICT (ual_id)
          DO UPDATE SET
            schema_json = EXCLUDED.schema_json,
            creado_por_id = EXCLUDED.creado_por_id,
            activo = TRUE,
            fecha_modificacion = CURRENT_TIMESTAMP
        `,
        [managedUal.ual_id, payload.schema_json, sessionUsuario?.id || null]
      );

      await registerPrestamosAuditEntry({
        req,
        accion: 'Configurar Practicas (Coordinador)',
        persona: `Esquema dinamico: ${managedUal.laboratorio || managedUal.ual_id}`,
      });

      return res.json({
        success: true,
        message: 'Esquema dinamico guardado correctamente.',
        schema: payload.schema_json,
      });
    } catch (error) {
      console.error('Error guardando esquema dinamico de practicas MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible guardar el esquema dinamico de la practica.'
        ),
      });
    }
  }
);

router.post(
  '/coordinador/practicas/catalogo',
  requirePracticasConfigAuthorized,
  async function (req, res) {
    if (!canEditSchemaAndCatalogByRole(req)) {
      return res.status(403).json({
        success: false,
        message: 'Tu perfil no puede editar el catalogo de practicas academicas.',
      });
    }
    const payload = buildAcademicPracticePayload(req.body);

    try {
      await ensureAcademicPracticeSchema();
      const scope = await resolveLoanManagementScope(req);
      const managedUal = await fetchManagedUalById(payload.ual_id, scope);
      const sessionUsuario = await fetchSessionUsuario(req);

      if (!managedUal) {
        return res.status(403).json({
          success: false,
          message: 'El laboratorio seleccionado no pertenece a tu alcance de gestion.',
        });
      }

      const dynamicSchema = await fetchDynamicPracticeSchemaByUalId(managedUal.ual_id);
      const validationError = validateAcademicPracticePayload(payload, dynamicSchema);
      if (validationError) {
        return res.status(400).json({
          success: false,
          message: validationError,
        });
      }

      const validatedDocuments = await validatePracticeDocumentLinks(payload.documentos);
      const documentWarnings = validatedDocuments
        .filter((item) => !item.validacion?.available)
        .map((item) => item.validacion?.warning)
        .filter(Boolean);

      const configuracionJson = {
        documentos: validatedDocuments.map(function (item) {
          return { url: item.url };
        }),
        insumos: payload.insumos,
        equipos: payload.equipos,
        duracion: payload.duracion ? Number(payload.duracion) : null,
        competencias: payload.competencias,
        guias_trabajo: payload.guias_trabajo,
        recomendaciones_seguridad: payload.recomendaciones_seguridad,
        parametros_evaluacion: payload.parametros_evaluacion,
        recomendaciones: payload.recomendaciones,
        observaciones: payload.observaciones,
        configuracion_dinamica: payload.configuracion_dinamica,
        schema_aplicado: dynamicSchema,
      };

      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        let practiceId = null;
        if (/^\d+$/.test(String(payload.practica_id || ''))) {
          const existingPractice = await fetchManagedAcademicPractice(payload.practica_id, scope);

          if (!existingPractice) {
            await client.query('ROLLBACK');
            return res.status(404).json({
              success: false,
              message: 'La practica seleccionada no existe o no pertenece a tu alcance.',
            });
          }

          practiceId = Number(payload.practica_id);
          await client.query(
            `
              UPDATE practica
              SET
                ual_id = $2,
                nombre = $3,
                descripcion = $4,
                tipo_practica = $5,
                estado = $6,
                configuracion_json = $7::jsonb,
                activo = TRUE,
                fecha_modificacion = CURRENT_TIMESTAMP
              WHERE id = $1
            `,
            [
              practiceId,
              managedUal.ual_id,
              payload.nombre,
              payload.descripcion,
              payload.tipo_practica,
              payload.estado,
              configuracionJson,
            ]
          );
        } else {
          const insertResult = await client.query(
            `
              INSERT INTO practica (
                ual_id,
                nombre,
                descripcion,
                tipo_practica,
                estado,
                configuracion_json,
                creado_por_id,
                fecha_modificacion
              )
              VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, CURRENT_TIMESTAMP)
              RETURNING id
            `,
            [
              managedUal.ual_id,
              payload.nombre,
              payload.descripcion,
              payload.tipo_practica,
              payload.estado,
              configuracionJson,
              sessionUsuario?.id || null,
            ]
          );
          practiceId = insertResult.rows[0]?.id || null;
        }

        await upsertAcademicPracticeSubjects(client, practiceId, payload.asignaturas);

        await client.query('COMMIT');

        await registerPrestamosAuditEntry({
          req,
          accion: 'Configurar Practicas (Coordinador)',
          persona: `Practica academica: ${payload.nombre}`,
        });

        return res.json({
          success: true,
          message: /^\d+$/.test(String(payload.practica_id || ''))
            ? 'Practica academica actualizada correctamente.'
            : 'Practica academica creada correctamente.',
          warnings: documentWarnings,
          practiceId,
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Error guardando practica academica MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible guardar la practica academica.'),
      });
    }
  }
);

router.get('/salas', requireSalasAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    const formOptions = await fetchEquipmentFormOptions(req);
    const ualInfoMode = sanitizeText(req.query.mode) === 'ual_info';
    const requestedUalId = Number(req.query.ual_id);
    const requestedManagedUal =
      ualInfoMode && Number.isInteger(requestedUalId) && requestedUalId > 0
        ? await fetchManagedUalById(requestedUalId, scope)
        : null;
    const facultad = requestedManagedUal?.facultad || sanitizeText(req.query.facultad);
    const laboratorio = requestedManagedUal?.laboratorio || sanitizeText(req.query.laboratorio);
    const rawReturnTo = sanitizeText(req.query.returnTo);
    const returnTo =
      rawReturnTo && rawReturnTo.startsWith('/milab/')
        ? rawReturnTo
        : '/milab/prestamos/activacion/laboratorios';
    const params = [];
    const whereParts = ['1 = 1'];
    const salasColumns = await fetchTableColumns('sala');
    const equiposSelect = salasColumns.has('equipos_nombres') ? 's.equipos_nombres' : 'NULL::text';

    if (requestedManagedUal) {
      params.push(requestedManagedUal.ual_id);
      whereParts.push(`u.ual_id = $${params.length}`);
    } else if (!scope.unrestricted) {
      params.push(scope.facultyIds);
      whereParts.push(`f.dependencia_facultad_id = ANY($${params.length}::int[])`);
    }

    if (facultad) {
      params.push(facultad);
      whereParts.push(`UPPER(f.nombre) = UPPER($${params.length})`);
    }

    if (laboratorio) {
      params.push(laboratorio);
      whereParts.push(`UPPER(u.nombre) = UPPER($${params.length})`);
    }

    const result = await pool.query(
      `
        SELECT
          s.id,
          s.nombre,
          s.tipo_espacio,
          s.permite_practica_libre,
          s.permite_practica_docente,
          s.formato_practica_libre,
          s.formato_practica_docente,
          s.capacidad,
          s.descripcion,
          ${equiposSelect} AS equipos_nombres,
          s.activo,
          u.nombre AS laboratorio,
          f.nombre AS facultad,
          (
            SELECT COUNT(*)
            FROM horario_sala h
            WHERE h.sala_id = s.id
          ) AS total_horarios
        FROM sala s
        JOIN ual u ON u.ual_id = s.ual_id
        JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
        WHERE ${whereParts.join(' AND ')}
        ORDER BY f.nombre ASC, u.nombre ASC, s.nombre ASC
      `,
      params
    );

    const salas = result.rows || [];
    let selectedSalaInfo = ualInfoMode && facultad && laboratorio ? salas[0] || null : null;
    let selectedUalConfig = null;
    let selectedUalId = requestedManagedUal?.ual_id ? Number(requestedManagedUal.ual_id) : null;

    if (ualInfoMode && facultad && laboratorio) {
      const managedUal =
        requestedManagedUal ||
        (req.query.ual_id ? null : await resolveManagedUal({ facultad, laboratorio }, scope));
      if (managedUal?.ual_id) {
        selectedUalId = Number(managedUal.ual_id);
        selectedUalConfig = await fetchUalLoanConfiguration(managedUal.ual_id);
      }
      if (!selectedSalaInfo && managedUal?.ual_id) {
        selectedSalaInfo = {
          facultad: managedUal.facultad,
          laboratorio: managedUal.laboratorio,
          nombre: managedUal.laboratorio,
          tipo_espacio: 'Sala',
          capacidad: 1,
          descripcion: '',
          equipos_nombres: '',
          permite_practica_libre: true,
          permite_practica_docente: true,
          activo: true,
        };
      }
    }

    return res.render('home/prestamos/salas/index', {
      salas,
      selectedFacultad: facultad || '',
      selectedLaboratorio: laboratorio || '',
      availableFacultades: formOptions.facultades || [],
      availableLaboratoriosByFaculty: formOptions.laboratoriosByFaculty || {},
      ualInfoMode,
      selectedSalaInfo,
      selectedUalId,
      selectedUalConfig,
      returnTo,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando salas MiLab:', error);
    return res.render('home/prestamos/salas/index', {
      salas: [],
      selectedFacultad: '',
      selectedLaboratorio: '',
      availableFacultades: [],
      availableLaboratoriosByFaculty: {},
      ualInfoMode: false,
      selectedSalaInfo: null,
      selectedUalConfig: null,
      returnTo: '/milab/prestamos/activacion/laboratorios',
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(error, 'No fue posible cargar las salas.'),
    });
  }
});

router.post('/salas', requireSalasAuthorized, parseUalRegulationUpload, async function (req, res) {
  const payload = buildSalaPayloadFromRequest(req);
  if (req.file && !payload.modo_ual_info) {
    return res.status(400).json({
      success: false,
      message: 'El reglamento PDF solo se puede cargar desde la información de la UAL.',
    });
  }
  if (req.file) payload.reglamento_pdf = req.file.buffer;
  const validationError = validateSalaPayload(payload);

  if (validationError) {
    return res.status(400).json({
      success: false,
      message: validationError,
    });
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const managedUal =
      payload.modo_ual_info && payload.ual_id
        ? await fetchManagedUalById(payload.ual_id, scope)
        : await resolveManagedUal(payload, scope);

    if (!managedUal?.ual_id) {
      return res.status(403).json({
        success: false,
        message: 'La facultad y el laboratorio no pertenecen a tu alcance de gestion.',
      });
    }

    const salasColumns = await fetchTableColumns('sala');
    const insertColumns = [
      'ual_id',
      'nombre',
      'tipo_espacio',
      'permite_practica_libre',
      'permite_practica_docente',
      'formato_practica_libre',
      'formato_practica_docente',
      'capacidad',
      'descripcion',
      'activo',
    ];
    const insertValues = [
      managedUal.ual_id,
      payload.nombre,
      payload.tipo_espacio || 'Sala',
      payload.permite_practica_libre,
      payload.permite_practica_docente,
      payload.formato_practica_libre || 'PL_REGLAMENTO_GENERAL',
      payload.formato_practica_docente || 'DOC_PRACTICA_DOCENTE_SOLICITUD',
      Number(payload.capacidad),
      payload.descripcion,
      payload.activo,
    ];

    if (salasColumns.has('equipos_nombres')) {
      insertColumns.push('equipos_nombres');
      insertValues.push(payload.equipos_nombres);
    }

    const placeholders = insertValues.map(function (_, index) {
      return `$${index + 1}`;
    });

    const result = await pool.query(
      `
        INSERT INTO sala (
          ${insertColumns.join(', ')},
          fecha_modificacion
        )
        VALUES (${placeholders.join(', ')}, CURRENT_TIMESTAMP)
        RETURNING id
      `,
      insertValues
    );

    if (payload.modo_ual_info || req.query?.mode === 'ual_info') {
      await upsertUalLoanConfiguration(pool, managedUal.ual_id, payload);
    }

    return res.json({
      success: true,
      message: 'Sala creada correctamente.',
      salaId: result.rows[0]?.id || null,
    });
  } catch (error) {
    console.error('Error creando sala MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible crear la sala.'),
    });
  }
});

router.post(
  '/salas/:id',
  requireSalasAuthorized,
  parseUalRegulationUpload,
  async function (req, res) {
    if (!isValidSalaId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La sala seleccionada no es valida.',
      });
    }

    const payload = buildSalaPayloadFromRequest(req);
    if (req.file && !payload.modo_ual_info) {
      return res.status(400).json({
        success: false,
        message: 'El reglamento PDF solo se puede cargar desde la información de la UAL.',
      });
    }
    if (req.file) payload.reglamento_pdf = req.file.buffer;
    const validationError = validateSalaPayload(payload);

    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError,
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const sala = await fetchManagedSala(req.params.id, scope);
      const managedUal = payload.modo_ual_info
        ? await fetchManagedUalById(payload.ual_id || sala?.ual_id, scope)
        : await resolveManagedUal(payload, scope);

      if (!managedUal?.ual_id || !sala) {
        return res.status(404).json({
          success: false,
          message: 'La sala no existe o no pertenece a tu alcance de gestion.',
        });
      }

      const salasColumns = await fetchTableColumns('sala');
      const updateParts = [];
      const updateValues = [sala.id];
      let updateIndex = 1;

      function pushSalaUpdate(column, value) {
        updateIndex += 1;
        updateParts.push(`${column} = $${updateIndex}`);
        updateValues.push(value);
      }

      pushSalaUpdate('ual_id', managedUal.ual_id);
      pushSalaUpdate('nombre', payload.nombre);
      pushSalaUpdate('tipo_espacio', payload.tipo_espacio || 'Sala');
      pushSalaUpdate('permite_practica_libre', payload.permite_practica_libre);
      pushSalaUpdate('permite_practica_docente', payload.permite_practica_docente);
      pushSalaUpdate(
        'formato_practica_libre',
        payload.formato_practica_libre || 'PL_REGLAMENTO_GENERAL'
      );
      pushSalaUpdate(
        'formato_practica_docente',
        payload.formato_practica_docente || 'DOC_PRACTICA_DOCENTE_SOLICITUD'
      );
      pushSalaUpdate('capacidad', Number(payload.capacidad));
      pushSalaUpdate('descripcion', payload.descripcion);
      pushSalaUpdate('activo', payload.activo);

      if (salasColumns.has('equipos_nombres')) {
        pushSalaUpdate('equipos_nombres', payload.equipos_nombres);
      }

      updateParts.push('fecha_modificacion = CURRENT_TIMESTAMP');

      const result = await pool.query(
        `
        UPDATE sala
        SET ${updateParts.join(', ')}
        WHERE id = $1
        RETURNING id
      `,
        updateValues
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'La sala no existe.',
        });
      }

      if (payload.modo_ual_info || req.query?.mode === 'ual_info') {
        await upsertUalLoanConfiguration(pool, managedUal.ual_id, payload);
      }

      return res.json({
        success: true,
        message: 'Sala actualizada correctamente.',
      });
    } catch (error) {
      console.error('Error actualizando sala MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(error, 'No fue posible actualizar la sala.'),
      });
    }
  }
);

router.post('/salas/:id/eliminar', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La sala seleccionada no es valida.',
    });
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const sala = await fetchManagedSala(req.params.id, scope);

    if (!sala) {
      return res.status(404).json({
        success: false,
        message: 'La sala no existe o no pertenece a tu alcance de gestion.',
      });
    }

    await pool.query('DELETE FROM sala WHERE id = $1', [sala.id]);

    return res.json({
      success: true,
      message: 'Sala eliminada correctamente.',
    });
  } catch (error) {
    console.error('Error eliminando sala MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible eliminar la sala.'),
    });
  }
});

router.get('/salas/:id/horarios', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id)) {
    return res.redirect('/milab/prestamos/salas?error=La sala seleccionada no es valida');
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const sala = await fetchManagedSala(req.params.id, scope);

    if (!sala) {
      return res.redirect(
        '/milab/prestamos/salas?error=La sala no existe o no pertenece a tu alcance'
      );
    }

    const detailSelect = (await hasSalaScheduleDetailColumns())
      ? 'asignatura, docente'
      : 'NULL::text AS asignatura, NULL::text AS docente';
    const result = await pool.query(
      `
        SELECT
          id,
          dia_semana,
          hora_inicio,
          hora_fin,
          fecha,
          activo,
          tipo_practica,
          modalidad_libre,
          ${detailSelect}
        FROM horario_sala
        WHERE sala_id = $1
        ORDER BY fecha ASC NULLS LAST, dia_semana ASC NULLS LAST, hora_inicio ASC
      `,
      [sala.id]
    );
    const festivos = await fetchColombianHolidays();
    const rawReturnTo = sanitizeText(req.query.returnTo);
    const returnTo =
      rawReturnTo && rawReturnTo.startsWith('/milab/') ? rawReturnTo : '/milab/prestamos/salas';
    const showCalendar = String(req.query.dashboard || '') === '1';

    return res.render('home/prestamos/salas/horarios', {
      sala,
      horarios: result.rows || [],
      festivos,
      returnTo,
      showCalendar,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando horarios de sala MiLab:', error);
    return res.redirect(
      `/milab/prestamos/salas?error=${encodeURIComponent(
        resolveLoanDbErrorMessage(error, 'No fue posible cargar los horarios de la sala.')
      )}`
    );
  }
});

function buildSalaScheduleTemplateBuffer(
  templatePath = path.resolve(__dirname, '../../../tests/prestamos/carga_salas.xlsx')
) {
  if (fs.existsSync(templatePath)) {
    return fs.readFileSync(templatePath);
  }

  const worksheet = XLSX.utils.aoa_to_sheet([
    ['Periodo', 'Día', 'Hora', 'Asignatura', 'Grupo', 'Proyecto', 'Inscritos', 'Docente'],
    [
      'PERIODO DE EJEMPLO',
      'LUNES',
      '8AM-9AM',
      '00000 - ASIGNATURA DE EJEMPLO',
      '000-000',
      '000 - PROGRAMA ACADEMICO DE EJEMPLO',
      10,
      'DOCENTE DE EJEMPLO',
    ],
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Carga_Salas');
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
}

router.get('/salas/:id/horarios/plantilla', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id)) {
    return res.status(400).send('La sala seleccionada no es valida.');
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const sala = await fetchManagedSala(req.params.id, scope);
    if (!sala) {
      return res.status(404).send('La sala no existe o no pertenece a tu alcance de gestion.');
    }

    const buffer = buildSalaScheduleTemplateBuffer();
    const safeName = 'carga_salas.xlsx';
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    return res.send(buffer);
  } catch (error) {
    console.error('Error generando plantilla de horarios de sala MiLab:', error);
    return res
      .status(500)
      .send('No fue posible generar la plantilla de carga de horarios para la sala.');
  }
});

router.post(
  '/salas/:id/horarios/previsualizar',
  requireSalasAuthorized,
  parseScheduleSpreadsheetUpload,
  async function (req, res) {
    if (!isValidSalaId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La sala seleccionada no es valida.',
      });
    }

    try {
      const scope = await resolveLoanManagementScope(req);
      const sala = await fetchManagedSala(req.params.id, scope);
      if (!sala) {
        return res.status(404).json({
          success: false,
          message: 'La sala no existe o no pertenece a tu alcance de gestion.',
        });
      }

      const scheduleRange = resolveSalaScheduleDateRange(req.body || {});
      const rangeValidation = validateSalaScheduleDateRange(scheduleRange);
      if (!rangeValidation.valid) {
        return res.status(400).json({
          success: false,
          message: rangeValidation.message,
        });
      }

      const parsed = parseSalaScheduleSpreadsheet(req.file.buffer, {
        expectedSalaName: sala.nombre,
      });

      if (parsed.errors.length) {
        return res.status(400).json({
          success: false,
          message: parsed.errors[0],
          errors: parsed.errors,
        });
      }

      const expandedRows = expandSalaScheduleRowsByRange(parsed.rows, rangeValidation);
      const holidayRows = await fetchColombianHolidaysBetween(
        formatDateOnlyUtc(rangeValidation.start),
        formatDateOnlyUtc(rangeValidation.end)
      );
      const filteredRows = filterColombianHolidaySchedules(expandedRows, holidayRows);
      if (!filteredRows.length) {
        return res.status(400).json({
          success: false,
          message: holidayRows.length
            ? 'Las fechas del archivo corresponden a festivos configurados.'
            : 'El archivo no generó horarios dentro del rango seleccionado.',
        });
      }

      const preview = buildSalaSchedulePreviewCalendar(filteredRows, rangeValidation);
      return res.json({
        success: true,
        message: holidayRows.length
          ? 'Previsualización generada. Se excluyeron los festivos configurados.'
          : 'Previsualización generada.',
        preview,
        meta: {
          fecha_inicio: scheduleRange.fecha_inicio,
          fecha_fin: scheduleRange.fecha_fin,
          filas_base: parsed.rows.length,
          filas_expandidas: filteredRows.length,
          festivos_omitidos: holidayRows,
        },
      });
    } catch (error) {
      console.error('Error previsualizando horarios de sala MiLab:', error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          'No fue posible generar la previsualización del horario.'
        ),
      });
    }
  }
);

router.post('/salas/:id/horarios', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La sala seleccionada no es valida.',
    });
  }

  const payload = buildSalaSchedulePayload(req.body);
  const validationError = validateSalaSchedulePayload(payload);

  if (validationError) {
    return res.status(400).json({
      success: false,
      message: validationError,
    });
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const sala = await fetchManagedSala(req.params.id, scope);

    if (!sala) {
      return res.status(404).json({
        success: false,
        message: 'La sala no existe o no pertenece a tu alcance de gestion.',
      });
    }

    if (payload.fecha) {
      const holiday = await findColombianHoliday(payload.fecha);
      if (holiday) {
        return res.status(400).json({
          success: false,
          message: `No se pueden programar horarios en el festivo nacional ${holiday.nombre}.`,
        });
      }
    }

    const overlapResult = await pool.query(
      `
        SELECT 1
        FROM horario_sala
        WHERE sala_id = $1
          AND (
            (fecha = $2 AND $2 IS NOT NULL) OR
            (fecha IS NULL AND dia_semana = $3 AND $2 IS NULL)
          )
          AND hora_inicio < $5
          AND hora_fin > $4
        LIMIT 1
      `,
      [
        sala.id,
        payload.fecha || null,
        payload.fecha ? null : Number(payload.dia_semana),
        payload.hora_inicio,
        payload.hora_fin,
      ]
    );

    if (overlapResult.rows.length) {
      return res.status(409).json({
        success: false,
        message: 'El horario se solapa o ya existe en la sala.',
      });
    }

    const sessionUser = req.session?.user || null;
    await insertSalaSchedule(pool, sala.id, payload, {
      source: 'manual',
      actorId: sessionUser?.id || null,
      actorDocument: sessionUser?.documento || null,
    });

    return res.json({
      success: true,
      message: 'Horario agregado correctamente.',
    });
  } catch (error) {
    console.error('Error creando horario de sala MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible guardar el horario.'),
    });
  }
});

router.post(
  '/salas/:id/horarios/importar',
  requireSalasAuthorized,
  parseScheduleSpreadsheetUpload,
  async function (req, res) {
    if (!isValidSalaId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'La sala seleccionada no es valida.',
      });
    }

    let importStage = 'validar alcance de la sala';
    try {
      const scope = await resolveLoanManagementScope(req);
      const sala = await fetchManagedSala(req.params.id, scope);

      if (!sala) {
        return res.status(404).json({
          success: false,
          message: 'La sala no existe o no pertenece a tu alcance de gestion.',
        });
      }

      const scheduleRange = resolveSalaScheduleDateRange(req.body || {});
      const rangeValidation = validateSalaScheduleDateRange(scheduleRange);
      if (!rangeValidation.valid) {
        return res.status(400).json({
          success: false,
          message: rangeValidation.message,
        });
      }

      importStage = 'leer archivo Excel';
      const parsed = parseSalaScheduleSpreadsheet(req.file.buffer, {
        expectedSalaName: sala.nombre,
      });
      if (parsed.errors.length) {
        return res.status(400).json({
          success: false,
          message: parsed.errors[0],
          errors: parsed.errors,
        });
      }

      if (!parsed.rows.length) {
        return res.status(400).json({
          success: false,
          message: 'No se encontraron filas validas para importar.',
        });
      }

      let selectedFreeSlots = [];
      if (req.body?.slots_libres_json) {
        try {
          const parsedSlots = JSON.parse(String(req.body.slots_libres_json || '[]'));
          selectedFreeSlots = Array.isArray(parsedSlots) ? parsedSlots : [];
        } catch {
          selectedFreeSlots = [];
        }
      }

      const expandedRows = expandSalaScheduleRowsByRange(parsed.rows, rangeValidation);
      const holidayRows = await fetchColombianHolidaysBetween(
        formatDateOnlyUtc(rangeValidation.start),
        formatDateOnlyUtc(rangeValidation.end)
      );
      const nonHolidayRows = filterColombianHolidaySchedules(expandedRows, holidayRows);
      if (!nonHolidayRows.length) {
        return res.status(400).json({
          success: false,
          message: holidayRows.length
            ? 'Las fechas del archivo corresponden a festivos configurados.'
            : 'El archivo no generó horarios dentro del rango seleccionado.',
        });
      }
      const freePracticeRows = buildFreePracticeRowsFromSlotSelection(
        selectedFreeSlots,
        rangeValidation
      );
      const nonHolidayFreePracticeRows = filterColombianHolidaySchedules(
        freePracticeRows,
        holidayRows
      );
      const rowsToInsert = nonHolidayRows.concat(nonHolidayFreePracticeRows);

      importStage = 'consultar horarios existentes';
      const existingResult = await pool.query(
        `
          SELECT dia_semana, fecha, hora_inicio, hora_fin
          FROM horario_sala
          WHERE sala_id = $1
        `,
        [sala.id]
      );
      const scheduleBuffer = (existingResult.rows || []).map((item) => ({
        dia_semana: item.fecha ? null : item.dia_semana,
        fecha:
          typeof item.fecha === 'string'
            ? item.fecha
            : item.fecha?.toISOString?.().slice(0, 10) || '',
        hora_inicio: String(item.hora_inicio || '').slice(0, 5),
        hora_fin: String(item.hora_fin || '').slice(0, 5),
      }));

      for (const row of rowsToInsert) {
        const duplicated = scheduleBuffer.find((existing) =>
          isExactSalaScheduleMatch(existing, row)
        );
        if (duplicated) {
          return res.status(409).json({
            success: false,
            message: `Fila ${row.lineNumber || 'N/A'}: el horario repetido ya existe (${duplicated.hora_inicio}-${duplicated.hora_fin}).`,
          });
        }

        const colliding = scheduleBuffer.find((existing) => hasSalaScheduleOverlap(existing, row));
        if (colliding) {
          return res.status(409).json({
            success: false,
            message: `Fila ${row.lineNumber}: el horario se solapa con una franja existente (${colliding.hora_inicio}-${colliding.hora_fin}).`,
          });
        }
        scheduleBuffer.push(row);
      }

      const sessionUser = req.session?.user || null;
      const client = await pool.connect();
      try {
        importStage = 'guardar horarios en la base de datos';
        await client.query('BEGIN');
        for (const row of rowsToInsert) {
          await insertSalaSchedule(client, sala.id, row, {
            source: 'excel',
            actorId: sessionUser?.id || null,
            actorDocument: sessionUser?.documento || null,
          });
        }
        await client.query('COMMIT');
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('Error revirtiendo la carga de horarios MiLab:', rollbackError);
        }
        throw error;
      } finally {
        client.release();
      }

      importStage = 'registrar auditoria';
      await registerPrestamosAuditEntry({
        req,
        accion: 'Carga horario sala Excel',
        persona: `Sala ${sala.id} - ${rowsToInsert.length} horario(s) importado(s)`,
      });

      return res.json({
        success: true,
        message: `Se importaron ${rowsToInsert.length} horario(s) en la sala ${sala.nombre}.`,
      });
    } catch (error) {
      console.error(`Error importando horarios de sala MiLab (etapa: ${importStage}):`, error);
      return res.status(500).json({
        success: false,
        message: resolveLoanDbErrorMessage(
          error,
          `No fue posible importar los horarios de la sala durante la etapa: ${importStage}.`
        ),
        stage: importStage,
      });
    }
  }
);

router.post('/salas/:id/horarios/libres', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'La sala seleccionada no es valida.',
    });
  }

  const rawSlots = Array.isArray(req.body?.slots) ? req.body.slots : [];
  const slots = [];
  const seen = new Set();
  for (const rawSlot of rawSlots) {
    const match = String(rawSlot || '').match(
      /^(\d{4}-\d{2}-\d{2})\|(\d{2}:\d{2})\|(\d{2}:\d{2})$/
    );
    if (!match || !parseDateOnlyUtc(match[1]) || seen.has(rawSlot)) {
      return res.status(400).json({
        success: false,
        message: 'Uno de los espacios seleccionados no tiene un formato valido.',
      });
    }

    const payload = buildSalaSchedulePayload({
      fecha: match[1],
      hora_inicio: match[2],
      hora_fin: match[3],
      tipo_practica: 'libre',
      modalidad_libre: '',
      activo: true,
    });
    const validationError = validateSalaSchedulePayload(payload);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }
    seen.add(rawSlot);
    slots.push(payload);
  }

  if (!slots.length) {
    return res.status(400).json({
      success: false,
      message: 'Selecciona al menos un espacio vacío para práctica libre.',
    });
  }

  const client = await pool.connect();
  try {
    const scope = await resolveLoanManagementScope(req);
    const sala = await fetchManagedSala(req.params.id, scope);
    if (!sala) {
      return res.status(404).json({
        success: false,
        message: 'La sala no existe o no pertenece a tu alcance de gestion.',
      });
    }

    const firstSlotDate = slots.map((slot) => slot.fecha).sort()[0];
    const lastSlotDate = slots
      .map((slot) => slot.fecha)
      .sort()
      .at(-1);
    const holidayRows = await fetchColombianHolidaysBetween(firstSlotDate, lastSlotDate, client);
    const selectedHolidays = holidayRows.filter((holiday) =>
      slots.some((slot) => slot.fecha === holiday.fecha)
    );
    if (selectedHolidays.length) {
      return res.status(400).json({
        success: false,
        message: `No se pueden programar horarios en festivos: ${selectedHolidays.map((holiday) => `${holiday.fecha} (${holiday.nombre})`).join(', ')}.`,
      });
    }

    await client.query('BEGIN');
    await client.query('SELECT id FROM sala WHERE id = $1 FOR UPDATE', [sala.id]);
    const existingResult = await client.query(
      `
        SELECT fecha, dia_semana, hora_inicio, hora_fin
        FROM horario_sala
        WHERE sala_id = $1
          AND activo = TRUE
        FOR UPDATE
      `,
      [sala.id]
    );
    const existingSchedules = (existingResult.rows || []).map((item) => ({
      dia_semana: item.fecha ? null : item.dia_semana,
      fecha:
        typeof item.fecha === 'string'
          ? item.fecha
          : item.fecha?.toISOString?.().slice(0, 10) || '',
      hora_inicio: String(item.hora_inicio || '').slice(0, 5),
      hora_fin: String(item.hora_fin || '').slice(0, 5),
    }));

    for (const slot of slots) {
      const collision = existingSchedules.find((existing) =>
        hasSalaScheduleOverlap(existing, slot)
      );
      if (collision) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: `El espacio ${slot.fecha} ${slot.hora_inicio}-${slot.hora_fin} ya está ocupado.`,
        });
      }

      const sessionUser = req.session?.user || null;
      await insertSalaSchedule(client, sala.id, slot, {
        source: 'manual',
        actorId: sessionUser?.id || null,
        actorDocument: sessionUser?.documento || null,
      });
      existingSchedules.push(slot);
    }
    await client.query('COMMIT');

    return res.json({
      success: true,
      message: `Se guardaron ${slots.length} espacio(s) de práctica libre.`,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error guardando espacios de practica libre MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(
        error,
        'No fue posible guardar los espacios seleccionados.'
      ),
    });
  } finally {
    client.release();
  }
});

router.put('/salas/:id/horarios/:horarioId', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id) || !isValidSalaId(req.params.horarioId)) {
    return res.status(400).json({
      success: false,
      message: 'La sala o el horario seleccionado no es valido.',
    });
  }

  const body = req.body || {};
  const payload = buildSalaSchedulePayload({
    ...body,
    modalidad_libre: '',
  });
  const validationError = validateSalaSchedulePayload(payload);
  if (validationError) {
    return res.status(400).json({ success: false, message: validationError });
  }

  if (payload.fecha) {
    const scheduleDate = parseDateOnlyUtc(payload.fecha);
    if (!scheduleDate) {
      return res.status(400).json({
        success: false,
        message: 'La fecha del horario no tiene un formato valido.',
      });
    }
    const today = parseDateOnlyUtc(formatInstitutionalDate(new Date()));
    if (today && scheduleDate < today) {
      return res.status(400).json({
        success: false,
        message: 'La fecha del horario no puede ser anterior a la fecha actual.',
      });
    }
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const sala = await fetchManagedSala(req.params.id, scope);
    if (!sala) {
      return res.status(404).json({
        success: false,
        message: 'La sala no existe o no pertenece a tu alcance de gestion.',
      });
    }

    if (payload.fecha) {
      const holiday = await findColombianHoliday(payload.fecha);
      if (holiday) {
        return res.status(400).json({
          success: false,
          message: `No se pueden programar horarios en el festivo nacional ${holiday.nombre}.`,
        });
      }
    }

    const affected = await fetchAffectedPracticeReservationsBySchedule(req.params.horarioId, scope);
    const horario = affected.horario;
    if (!horario || Number(horario.sala_id) !== Number(sala.id)) {
      return res.status(404).json({
        success: false,
        message: 'El horario no existe o no pertenece a la sala seleccionada.',
      });
    }
    if (affected.reservas.length) {
      return res.status(409).json({
        success: false,
        message:
          'No se puede editar este horario mientras tenga practicas asociadas. Gestiona primero las reservas.',
      });
    }

    const overlapResult = await pool.query(
      `
          SELECT 1
          FROM horario_sala
          WHERE sala_id = $1
            AND id <> $2
            AND (
              (fecha = $3 AND $3 IS NOT NULL) OR
              (fecha IS NULL AND dia_semana = $4 AND $3 IS NULL)
            )
            AND hora_inicio < $6
            AND hora_fin > $5
          LIMIT 1
        `,
      [
        sala.id,
        horario.id,
        payload.fecha || null,
        payload.fecha ? null : Number(payload.dia_semana),
        payload.hora_inicio,
        payload.hora_fin,
      ]
    );
    if (overlapResult.rows.length) {
      return res.status(409).json({
        success: false,
        message: 'El horario se solapa con otro horario registrado.',
      });
    }

    const updatedResult = await pool.query(
      `
          UPDATE horario_sala
          SET dia_semana = $3,
              hora_inicio = $4,
              hora_fin = $5,
              fecha = $6,
              activo = $7,
              tipo_practica = $8,
              modalidad_libre = $9,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1 AND sala_id = $2
          RETURNING id
        `,
      [
        horario.id,
        sala.id,
        payload.fecha ? null : Number(payload.dia_semana),
        payload.hora_inicio,
        payload.hora_fin,
        payload.fecha || null,
        payload.activo,
        payload.tipo_practica || 'libre',
        null,
      ]
    );
    if (!updatedResult.rows.length) {
      return res.status(404).json({
        success: false,
        message: 'El horario ya no se encuentra disponible para editar.',
      });
    }

    await registerPrestamosAuditEntry({
      req,
      accion: 'Edición horario sala',
      persona: `Sala ${sala.id} - horario ${horario.id}`,
    });

    return res.json({
      success: true,
      message: 'Horario actualizado correctamente.',
    });
  } catch (error) {
    console.error('Error editando horario de sala MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible actualizar el horario.'),
    });
  }
});

router.post('/salas/horarios/:id/eliminar', requireSalasAuthorized, async function (req, res) {
  if (!isValidSalaId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: 'El horario seleccionado no es valido.',
    });
  }

  try {
    const scope = await resolveLoanManagementScope(req);
    const payload = buildPracticeManagementPayload(req.body);
    const affected = await fetchAffectedPracticeReservationsBySchedule(req.params.id, scope);
    const horario = affected.horario;

    if (!horario) {
      return res.status(404).json({
        success: false,
        message: 'El horario no existe o no pertenece a tu alcance de gestion.',
      });
    }

    if (affected.reservas.length && !payload.confirmar_cierre) {
      return res.status(409).json({
        success: false,
        requiere_confirmacion: true,
        message:
          'Este horario tiene practicas asociadas. Confirma el cierre para cancelar las reservas pendientes, aprobadas o activas afectadas.',
        reservas_afectadas: affected.reservas,
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      if (affected.reservas.length) {
        await client.query(
          `
            UPDATE reserva_practica
            SET estado = 'cancelada',
                motivo_rechazo = COALESCE(motivo_rechazo, 'Reserva cancelada por cierre del horario de la sala.'),
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = ANY($1::bigint[])
          `,
          [affected.reservas.map((item) => Number(item.id))]
        );
      }

      await client.query('DELETE FROM horario_sala WHERE id = $1', [horario.id]);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    return res.json({
      success: true,
      message: affected.reservas.length
        ? 'Horario eliminado y reservas afectadas canceladas correctamente.'
        : 'Horario eliminado correctamente.',
    });
  } catch (error) {
    console.error('Error eliminando horario de sala MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible eliminar el horario.'),
    });
  }
});

router.get('/reportes/export/:dataset', requireReportesAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    const range = resolveReportDateRange(req.query);
    const dataset = sanitizeText(req.params.dataset);

    if (!range.isValid) {
      return res.redirect(
        `/milab/prestamos/reportes?error=${encodeURIComponent(
          'La fecha inicial no puede ser posterior a la fecha final.'
        )}`
      );
    }

    if (!dataset) {
      return res.redirect(
        `/milab/prestamos/reportes?error=${encodeURIComponent(
          'Debes indicar el dataset que deseas exportar.'
        )}`
      );
    }

    if (dataset === 'solicitudes') {
      const params = [range.fechaInicio, range.fechaFin];
      const scopeClause = buildFacultyNameScopeClause('e.facultad', scope, params);
      const result = await pool.query(
        `
          SELECT
            sp.id,
            sp.fecha_creacion,
            sp.fecha_inicio,
            sp.fecha_fin,
            sp.estado,
            sp.categoria_practica,
            sp.firma_digital,
            e.codigo AS equipo_codigo,
            e.nombre AS equipo_nombre,
            COALESCE(e.facultad, f.nombre) AS facultad,
            e.laboratorio,
            u.documento AS usuario_documento,
            u.nombre AS usuario_nombre,
            u.correo AS usuario_correo
          FROM solicitud_prestamo sp
          JOIN equipo_catalogo e ON e.id = sp.equipo_id
          JOIN usuario u ON u.id = sp.usuario_id
          LEFT JOIN ual ual_item ON UPPER(ual_item.nombre) = UPPER(e.laboratorio)
          LEFT JOIN dependencia_facultad f ON f.dependencia_facultad_id = ual_item.facultad_id
          WHERE sp.fecha_inicio >= $1::date
            AND sp.fecha_inicio < ($2::date + INTERVAL '1 day')
            ${scopeClause}
          ORDER BY sp.fecha_inicio DESC, sp.id DESC
        `,
        params
      );

      return sendCsvResponse(
        res,
        `reportes-solicitudes-${range.fechaInicio}-${range.fechaFin}.csv`,
        [
          { key: 'id', label: 'ID' },
          { key: 'fecha_creacion', label: 'Fecha creacion' },
          { key: 'fecha_inicio', label: 'Fecha inicio' },
          { key: 'fecha_fin', label: 'Fecha fin' },
          { key: 'estado', label: 'Estado' },
          { key: 'categoria_practica', label: 'Categoria' },
          { key: 'equipo_codigo', label: 'Codigo equipo' },
          { key: 'equipo_nombre', label: 'Equipo' },
          { key: 'facultad', label: 'Facultad' },
          { key: 'laboratorio', label: 'Laboratorio' },
          { key: 'usuario_documento', label: 'Documento solicitante' },
          { key: 'usuario_nombre', label: 'Solicitante' },
          { key: 'usuario_correo', label: 'Correo' },
          { key: 'firma_digital', label: 'Firma digital' },
        ],
        result.rows || []
      );
    }

    if (dataset === 'practicas') {
      const params = [range.fechaInicio, range.fechaFin];
      const scopeClause = buildFacultyNameScopeClause('rp.facultad', scope, params);
      const result = await pool.query(
        `
          SELECT
            rp.id,
            rp.fecha_creacion,
            rp.fecha_inicio,
            rp.fecha_fin,
            rp.estado,
            rp.tipo_practica,
            rp.categoria_practica,
            rp.modalidad_libre,
            rp.facultad,
            rp.laboratorio,
            rp.justificacion,
            rp.firma_digital,
            s.nombre AS sala_nombre,
            u.documento AS usuario_documento,
            u.nombre AS usuario_nombre,
            u.correo AS usuario_correo
          FROM reserva_practica rp
          JOIN usuario u ON u.id = rp.usuario_id
          LEFT JOIN sala s ON s.id = rp.sala_id
          WHERE rp.fecha_inicio >= $1::date
            AND rp.fecha_inicio < ($2::date + INTERVAL '1 day')
            ${scopeClause}
          ORDER BY rp.fecha_inicio DESC, rp.id DESC
        `,
        params
      );

      return sendCsvResponse(
        res,
        `reportes-practicas-${range.fechaInicio}-${range.fechaFin}.csv`,
        [
          { key: 'id', label: 'ID' },
          { key: 'fecha_creacion', label: 'Fecha creacion' },
          { key: 'fecha_inicio', label: 'Fecha inicio' },
          { key: 'fecha_fin', label: 'Fecha fin' },
          { key: 'estado', label: 'Estado' },
          { key: 'tipo_practica', label: 'Tipo practica' },
          { key: 'categoria_practica', label: 'Categoria' },
          { key: 'modalidad_libre', label: 'Modalidad libre' },
          { key: 'facultad', label: 'Facultad' },
          { key: 'laboratorio', label: 'Laboratorio' },
          { key: 'sala_nombre', label: 'Sala' },
          { key: 'usuario_documento', label: 'Documento solicitante' },
          { key: 'usuario_nombre', label: 'Solicitante' },
          { key: 'usuario_correo', label: 'Correo' },
          { key: 'firma_digital', label: 'Firma digital' },
          { key: 'justificacion', label: 'Justificacion' },
        ],
        result.rows || []
      );
    }

    if (dataset === 'incidencias') {
      const params = [range.fechaInicio, range.fechaFin];
      const scopeClause = buildFacultyNameScopeClause('e.facultad', scope, params);
      const result = await pool.query(
        `
          SELECT
            i.id,
            i.fecha_creacion,
            i.estado,
            i.tipo_incidencia,
            i.descripcion,
            i.descripcion_cierre,
            e.codigo AS equipo_codigo,
            e.nombre AS equipo_nombre,
            e.facultad,
            e.laboratorio,
            i.documento_que_reporto,
            i.nombre_que_reporto
          FROM incidencia i
          JOIN equipo_catalogo e ON e.id = i.equipo_id
          WHERE i.fecha_creacion >= $1::date
            AND i.fecha_creacion < ($2::date + INTERVAL '1 day')
            ${scopeClause}
          ORDER BY i.fecha_creacion DESC, i.id DESC
        `,
        params
      );

      return sendCsvResponse(
        res,
        `reportes-incidencias-${range.fechaInicio}-${range.fechaFin}.csv`,
        [
          { key: 'id', label: 'ID' },
          { key: 'fecha_creacion', label: 'Fecha creacion' },
          { key: 'estado', label: 'Estado' },
          { key: 'tipo_incidencia', label: 'Tipo incidencia' },
          { key: 'descripcion', label: 'Descripcion' },
          { key: 'descripcion_cierre', label: 'Descripcion cierre' },
          { key: 'equipo_codigo', label: 'Codigo equipo' },
          { key: 'equipo_nombre', label: 'Equipo' },
          { key: 'facultad', label: 'Facultad' },
          { key: 'laboratorio', label: 'Laboratorio' },
          { key: 'documento_que_reporto', label: 'Documento reporta' },
          { key: 'nombre_que_reporto', label: 'Nombre reporta' },
        ],
        result.rows || []
      );
    }

    if (dataset === 'equipos-top') {
      const params = [range.fechaInicio, range.fechaFin];
      const scopeClause = buildFacultyNameScopeClause('e.facultad', scope, params);
      const result = await pool.query(
        `
          SELECT
            e.codigo,
            e.nombre,
            e.facultad,
            e.laboratorio,
            COUNT(*)::int AS cantidad
          FROM solicitud_prestamo sp
          JOIN equipo_catalogo e ON e.id = sp.equipo_id
          WHERE sp.fecha_inicio >= $1::date
            AND sp.fecha_inicio < ($2::date + INTERVAL '1 day')
            ${scopeClause}
          GROUP BY e.id, e.codigo, e.nombre, e.facultad, e.laboratorio
          ORDER BY cantidad DESC, e.nombre ASC
        `,
        params
      );

      return sendCsvResponse(
        res,
        `reportes-equipos-top-${range.fechaInicio}-${range.fechaFin}.csv`,
        [
          { key: 'codigo', label: 'Codigo' },
          { key: 'nombre', label: 'Equipo' },
          { key: 'facultad', label: 'Facultad' },
          { key: 'laboratorio', label: 'Laboratorio' },
          { key: 'cantidad', label: 'Cantidad' },
        ],
        result.rows || []
      );
    }

    if (dataset === 'salas-top') {
      const params = [range.fechaInicio, range.fechaFin];
      const scopeClause = buildFacultyIdScopeClause('u.facultad_id', scope, params);
      const result = await pool.query(
        `
          SELECT
            s.nombre,
            f.nombre AS facultad,
            u.nombre AS laboratorio,
            COUNT(*)::int AS cantidad
          FROM reserva_practica rp
          JOIN sala s ON s.id = rp.sala_id
          JOIN ual u ON u.ual_id = s.ual_id
          JOIN dependencia_facultad f ON f.dependencia_facultad_id = u.facultad_id
          WHERE rp.fecha_inicio >= $1::date
            AND rp.fecha_inicio < ($2::date + INTERVAL '1 day')
            ${scopeClause}
          GROUP BY s.id, s.nombre, f.nombre, u.nombre
          ORDER BY cantidad DESC, s.nombre ASC
        `,
        params
      );

      return sendCsvResponse(
        res,
        `reportes-salas-top-${range.fechaInicio}-${range.fechaFin}.csv`,
        [
          { key: 'nombre', label: 'Sala' },
          { key: 'facultad', label: 'Facultad' },
          { key: 'laboratorio', label: 'Laboratorio' },
          { key: 'cantidad', label: 'Cantidad' },
        ],
        result.rows || []
      );
    }

    return res.redirect(
      `/milab/prestamos/reportes?error=${encodeURIComponent(
        'El tipo de exportacion solicitado no existe.'
      )}`
    );
  } catch (error) {
    console.error('Error exportando reportes de prestamos MiLab:', error);
    return res.redirect(
      `/milab/prestamos/reportes?error=${encodeURIComponent(
        resolveLoanDbErrorMessage(error, 'No fue posible exportar el reporte solicitado.')
      )}`
    );
  }
});

router.get('/reportes/print', requireReportesAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    const range = resolveReportDateRange(req.query);

    if (!range.isValid) {
      return res.redirect(
        `/milab/prestamos/reportes?error=${encodeURIComponent(
          'La fecha inicial no puede ser posterior a la fecha final.'
        )}`
      );
    }

    const reportData = await fetchLoanReportsViewData(scope, range);

    return res.render('home/prestamos/reportes/print', {
      ...reportData,
      generatedAt: new Date().toLocaleString('es-CO'),
      autoPrint: toBoolean(req.query.autoprint),
    });
  } catch (error) {
    console.error('Error cargando vista imprimible de reportes MiLab:', error);
    return res.redirect(
      `/milab/prestamos/reportes?error=${encodeURIComponent(
        resolveLoanDbErrorMessage(error, 'No fue posible generar la vista imprimible del reporte.')
      )}`
    );
  }
});

router.get('/coordinador/firma', requireCoordinatorSignatureAuthorized, async function (req, res) {
  try {
    const coordinator = await fetchCoordinatorSignatureRecord(req);

    return res.render('home/prestamos/coordinador/firma', {
      coordinator,
      firmaActual: coordinator?.firma_digital || null,
      fechaFirma: coordinator?.fecha_firma
        ? new Date(coordinator.fecha_firma).toLocaleString('es-CO')
        : null,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
      signatureRoute: COORDINADOR_FIRMA_ROUTE,
    });
  } catch (error) {
    console.error('Error cargando firma del coordinador MiLab:', error);
    return res.render('home/prestamos/coordinador/firma', {
      coordinator: null,
      firmaActual: null,
      fechaFirma: null,
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(
        error,
        'No fue posible cargar la firma del coordinador.'
      ),
      signatureRoute: COORDINADOR_FIRMA_ROUTE,
    });
  }
});

router.post('/coordinador/firma', requireCoordinatorSignatureAuthorized, async function (req, res) {
  try {
    const sessionUser = req.session?.user;
    const authDocument = sanitizeText(sessionUser?.documento_real || sessionUser?.documento);
    const firmaDigital = sanitizeText(req.body?.firma_digital);

    if (!authDocument) {
      return res.status(401).json({
        success: false,
        message: 'Usuario no autenticado.',
      });
    }

    if (
      !firmaDigital ||
      typeof firmaDigital !== 'string' ||
      !firmaDigital.startsWith('data:image')
    ) {
      return res.status(400).json({
        success: false,
        message: 'La firma digital enviada no es valida.',
      });
    }

    const scope = await resolveCoordinatorScope(pool, authDocument);
    if (!scope.coordinatorDocument) {
      return res.status(404).json({
        success: false,
        message: 'No se encontro el coordinador asociado a la sesion.',
      });
    }

    const result = await pool.query(
      `
        UPDATE coordinador
        SET firma_digital = $1,
            fecha_firma = CURRENT_TIMESTAMP,
            fecha_modificacion = CURRENT_TIMESTAMP
        WHERE documento = $2
        RETURNING documento, firma_digital, fecha_firma
      `,
      [firmaDigital, scope.coordinatorDocument]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: 'No fue posible actualizar la firma del coordinador.',
      });
    }

    return res.json({
      success: true,
      message: 'Firma del coordinador actualizada correctamente.',
      firma: result.rows[0],
    });
  } catch (error) {
    console.error('Error guardando firma del coordinador MiLab:', error);
    return res.status(500).json({
      success: false,
      message: resolveLoanDbErrorMessage(error, 'No fue posible guardar la firma del coordinador.'),
    });
  }
});

function buildReportPagePermissions(req) {
  const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
  return {
    canDownloadStaffReport:
      roles.includes('admin') || roles.includes('coordinador') || roles.includes('laboratorista'),
    canSelectStaffActor: roles.includes('admin') || roles.includes('coordinador'),
    canViewLaboratoryStatus: roles.includes('admin') || roles.includes('coordinador'),
  };
}

async function fetchReportPageOptions(req, scope) {
  const permissions = buildReportPagePermissions(req);
  const authDocument = sanitizeText(
    req.session?.user?.documento_real || req.session?.user?.documento
  );
  const [reportActors, reportLaboratories] = await Promise.all([
    permissions.canDownloadStaffReport
      ? fetchReportableLabActors({
          roles: req.session?.user?.roles || req.session?.user?.tipo,
          authDocument,
          scope,
        })
      : [],
    permissions.canViewLaboratoryStatus ? fetchReportableLaboratories(scope) : [],
  ]);
  const activityRange = resolveStaffActivityReportRange(req.query);

  return {
    ...permissions,
    reportActors,
    reportLaboratories,
    activityFilters: {
      fecha_inicio: activityRange.fechaInicio || activityRange.defaultFechaInicio,
      fecha_fin: activityRange.fechaFin || activityRange.defaultFechaFin,
    },
  };
}

router.get('/reportes/laboratorista.pdf', requireReportesAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const range = resolveStaffActivityReportRange(req.query);
    if (!range.isValid) {
      return res.status(400).send('El rango de fechas del reporte no es válido.');
    }

    const actor = await fetchReportActor({
      roles,
      authDocument: sanitizeText(req.session?.user?.documento_real || req.session?.user?.documento),
      requestedDocument: sanitizeText(req.query.laboratorista_documento),
      scope,
    });
    if (!actor) {
      return res.status(403).send('No tienes acceso al reporte de este laboratorista.');
    }

    const activities = await fetchStaffActivity(
      actor,
      range,
      scope,
      roles.includes('coordinador') && !roles.includes('admin'),
      PRESTAMOS_AUDIT_ACTIONS
    );
    const pdf = await renderStaffActivityPdf({
      actorName: actor.nombre,
      actorDocument: actor.documento,
      rangeLabel: range.label,
      activities,
    });
    const filenameRange = range.todoHistorico
      ? 'historico'
      : `${range.fechaInicio}_${range.fechaFin}`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="reporte-gestion-laboratorista-${filenameRange}.pdf"`
    );
    return res.send(pdf);
  } catch (error) {
    console.error('Error generando reporte de gestión del laboratorista MiLab:', error);
    return res
      .status(500)
      .send(
        resolveLoanDbErrorMessage(error, 'No fue posible generar el reporte del laboratorista.')
      );
  }
});

router.get('/reportes/laboratorio.pdf', requireReportesAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    const roles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    if (!roles.includes('admin') && !roles.includes('coordinador')) {
      return res.status(403).send('No tienes acceso al reporte de estado del laboratorio.');
    }

    const ualId = Number(req.query.ual_id);
    if (!Number.isInteger(ualId) || ualId <= 0) {
      return res.status(400).send('Selecciona un laboratorio válido.');
    }
    const report = await fetchLaboratoryStatus(ualId, scope);
    if (!report) {
      return res.status(404).send('El laboratorio no existe o está fuera de tu alcance.');
    }

    const quantityColumns = [
      { label: 'Estado', width: 1.8 },
      { label: 'Cantidad', width: 0.7 },
    ];
    const countRows = (rows) => rows.map((row) => [row.estado, String(row.cantidad)]);
    const pdf = await renderLaboratoryStatusPdf({
      laboratory: report.laboratory,
      generatedAt: new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' }),
      sections: [
        {
          title: 'Aprobación del inventario',
          columns: [
            { label: 'Tipo de inventario', width: 1.5 },
            { label: 'Estado', width: 1.2 },
            { label: 'Declaración sin inventario', width: 1.3 },
          ],
          rows: report.inventoryStatus.map((row) => [
            row.tipo_inventario,
            row.estado,
            row.sin_inventario ? 'Sí' : 'No',
          ]),
        },
        {
          title: 'Elementos de inventario',
          columns: [
            { label: 'Tipo', width: 1.5 },
            { label: 'Estado de aprobación', width: 1.2 },
            { label: 'Cantidad', width: 0.7 },
          ],
          rows: report.inventoryItems.map((row) => [
            row.tipo_inventario,
            row.estado_aprobacion,
            String(row.cantidad),
          ]),
        },
        {
          title: 'Estado de los equipos',
          columns: quantityColumns,
          rows: countRows(report.equipmentStatus),
        },
        {
          title: 'Solicitudes y préstamos',
          columns: quantityColumns,
          rows: countRows(report.loanStatus),
        },
        {
          title: 'Mantenimientos',
          columns: quantityColumns,
          rows: countRows(report.maintenanceStatus),
        },
        {
          title: 'Paz y salvos / sanciones',
          columns: quantityColumns,
          rows: countRows(report.pazYSalvoStatus),
        },
        {
          title: 'Cargas de inventario',
          columns: quantityColumns,
          rows: countRows(report.inventoryLoads),
        },
      ],
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="reporte-estado-laboratorio-${ualId}.pdf"`
    );
    return res.send(pdf);
  } catch (error) {
    console.error('Error generando reporte de estado del laboratorio MiLab:', error);
    return res
      .status(500)
      .send(resolveLoanDbErrorMessage(error, 'No fue posible generar el reporte del laboratorio.'));
  }
});

router.get('/reportes', requireReportesAuthorized, async function (req, res) {
  try {
    const scope = await resolveLoanManagementScope(req);
    const range = resolveReportDateRange(req.query);
    const reportOptions = await fetchReportPageOptions(req, scope);

    if (!range.isValid) {
      return res.render('home/prestamos/reportes/index', {
        ...reportOptions,
        filters: {
          fecha_inicio: range.defaultFechaInicio,
          fecha_fin: range.defaultFechaFin,
        },
        stats: {
          equipos: 0,
          solicitudes_activas: 0,
          solicitudes_pendientes: 0,
          practicas_activas: 0,
          incidencias_abiertas: 0,
          salas_activas: 0,
        },
        solicitudesPorEstado: [],
        practicasPorEstado: [],
        incidenciasPorEstado: [],
        solicitudesPorMes: [],
        practicasPorMes: [],
        equiposTop: [],
        salasTop: [],
        successMessage: sanitizeText(req.query.success),
        errorMessage:
          sanitizeText(req.query.error) ||
          'La fecha inicial no puede ser posterior a la fecha final.',
      });
    }

    const reportData = await fetchLoanReportsViewData(scope, range);

    return res.render('home/prestamos/reportes/index', {
      ...reportData,
      ...reportOptions,
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando reportes de prestamos MiLab:', error);
    return res.render('home/prestamos/reportes/index', {
      ...buildReportPagePermissions(req),
      reportActors: [],
      reportLaboratories: [],
      activityFilters: {
        fecha_inicio: `${getCurrentDateKey().slice(0, 7)}-01`,
        fecha_fin: getCurrentDateKey(),
      },
      filters: {
        fecha_inicio: getShiftedDateKey(-5),
        fecha_fin: getCurrentDateKey(),
      },
      stats: {
        equipos: 0,
        solicitudes_activas: 0,
        solicitudes_pendientes: 0,
        practicas_activas: 0,
        incidencias_abiertas: 0,
        salas_activas: 0,
      },
      solicitudesPorEstado: [],
      practicasPorEstado: [],
      incidenciasPorEstado: [],
      solicitudesPorMes: [],
      practicasPorMes: [],
      equiposTop: [],
      salasTop: [],
      successMessage: sanitizeText(req.query.success),
      errorMessage: resolveLoanDbErrorMessage(
        error,
        'No fue posible cargar los reportes del modulo.'
      ),
    });
  }
});

router.get('/auditoria', requireAuditoriaAuthorized, async function (req, res) {
  try {
    const result = await pool.query(
      `
        SELECT nombre, documento, fecha_creacion AS fecha_hora, accion, persona
        FROM log
        WHERE accion = ANY($1::text[])
        ORDER BY fecha_creacion DESC
        LIMIT 500
      `,
      [PRESTAMOS_AUDIT_ACTIONS]
    );

    return res.render('home/prestamos/auditoria/index', {
      logs: result.rows || [],
      successMessage: sanitizeText(req.query.success),
      errorMessage: sanitizeText(req.query.error),
    });
  } catch (error) {
    console.error('Error cargando auditoria de prestamos MiLab:', error);
    return res.render('home/prestamos/auditoria/index', {
      logs: [],
      successMessage: '',
      errorMessage: resolveLoanDbErrorMessage(error, 'No fue posible cargar la auditoria.'),
    });
  }
});

router.__private = {
  buildPracticeReservationPayload,
  validatePracticeReservationPayload,
  normalizeDynamicPracticeSchema,
  validateDynamicPracticeSchema,
  validateDynamicPracticeValues,
  buildAcademicPracticePayload,
  validateAcademicPracticePayload,
  normalizePracticeDocumentList,
  resolveInventoryActivationStatus,
  buildLaboratoryActivationModel,
  buildLoanActivationChecklist,
  fetchTableColumns,
  sendByRequestPosterPdf,
  summarizeMissingActivationChecks,
  recordLaboratoryConfigurationMedal,
  getUalPracticeLoanWindows,
  upsertUalLoanConfiguration,
  fetchUalRegulationPdf,
  resolveManagedUal,
  fetchManagedUalById,
  resolveLoanManagementScope,
  fetchRequestedPracticeEquipment,
  buildActivationWizardSteps,
  subtractMinutesFromTimeKey,
  evaluateLoanModeConstraints,
  evaluateLoanLocationConstraints,
  buildLoanRequestPayload,
  validateLoanRequestPayload,
  buildLoanJustificationWithMode,
  parseLoanModeAndJustification,
  resolveLoanModeLabel,
  normalizeLoanRecordForDisplay,
  normalizeScheduleDayValue,
  normalizeScheduleDateValue,
  normalizeScheduleTimeValue,
  parseSalaScheduleSpreadsheet,
  hasSalaScheduleOverlap,
  validateSalaScheduleDateRange,
  expandSalaScheduleRowsByRange,
  buildFreePracticeRowsFromSlotSelection,
  buildSalaSchedulePreviewCalendar,
  buildSalaScheduleTemplateBuffer,
  buildLaboratoryManagementModules,
  buildLaboratoryCarouselHref,
  fetchPrestamosAllowedMenuRoutes,
  buildByRequestLoanPath,
  encodePublicUalCode,
  decodePublicUalCode,
  buildSalaPayload,
  buildSalaPayloadFromRequest,
  validateSalaPayload,
  fetchDashboardStatsForLaboratory,
  insertSalaSchedule,
  resolveStaffActivityReportRange,
};

module.exports = router;
