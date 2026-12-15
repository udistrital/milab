function normalizeErrorStatus(error) {
  const candidate = error?.status || error?.statusCode;

  if (Number.isInteger(candidate) && candidate >= 400 && candidate < 600) {
    return candidate;
  }

  return 500;
}

const SUPPORT_EMAIL = 'milab@udistrital.edu.co';

function buildDefaultUserError() {
  return {
    message: 'No pudimos completar tu solicitud',
    message2: `Por favor inténtalo de nuevo. Si el problema persiste, contáctanos en ${SUPPORT_EMAIL}.`,
  };
}

function getUserRoles(user) {
  if (!user) {
    return [];
  }

  if (Array.isArray(user.roles) && user.roles.length > 0) {
    return user.roles.map((role) => String(role).toLowerCase());
  }

  if (user.tipo) {
    return [String(user.tipo).toLowerCase()];
  }

  return [];
}

function isAdminUser(user) {
  const roles = getUserRoles(user);
  return roles.includes('admin');
}

function findUpstreamErrorDetail(data, depth = 0) {
  if (!data || typeof data !== 'object' || depth >= 5) return '';

  const entries = Array.isArray(data)
    ? data.slice(0, 10).map((value, index) => [String(index), value])
    : Object.entries(data);
  for (const [key, value] of entries) {
    if (
      /(message|error|detail|description|fault)/i.test(key) &&
      typeof value === 'string' &&
      value.trim()
    ) {
      return value;
    }
    const nestedDetail =
      value && typeof value === 'object' ? findUpstreamErrorDetail(value, depth + 1) : '';
    if (nestedDetail) return nestedDetail;
  }
  return '';
}

function getUpstreamErrorDetail(data) {
  const rawDetail = typeof data === 'string' ? data : findUpstreamErrorDetail(data);
  const detail = rawDetail.replace(/\s+/g, ' ').trim();
  if (detail) return detail.slice(0, 500);
  if (data && typeof data === 'object') {
    const fields = Object.keys(data).slice(0, 10);
    return fields.length ? `sin mensaje reconocido; campos: ${fields.join(', ')}` : 'cuerpo vacío';
  }
  return 'cuerpo vacío';
}

function buildAdminErrorDetail(error, req, status) {
  if (!error) {
    return null;
  }

  const lines = [
    `Tipo: ${error.name || 'Error'}`,
    `Mensaje: ${error.message || 'Sin detalle disponible.'}`,
  ];

  if (error.code) {
    lines.push(`Codigo: ${error.code}`);
  }

  let cause = error.cause;
  let causeDepth = 1;
  while (cause && causeDepth <= 3) {
    lines.push(
      `Causa ${causeDepth}: ${cause.name || 'Error'}: ${cause.message || 'Sin detalle disponible.'}`
    );
    if (cause.code) {
      lines.push(`Codigo causa ${causeDepth}: ${cause.code}`);
    }
    if (Number.isInteger(cause.response?.status)) {
      lines.push(`Estado HTTP upstream ${causeDepth}: ${cause.response.status}`);
    }
    if (cause.response) {
      lines.push(
        `Detalle HTTP upstream ${causeDepth}: ${getUpstreamErrorDetail(cause.response.data)}`
      );
    }
    cause = cause.cause;
    causeDepth += 1;
  }

  if (Number.isInteger(status)) {
    lines.push(`Estado HTTP: ${status}`);
  }

  if (req?.method && req?.originalUrl) {
    lines.push(`Solicitud: ${req.method} ${req.originalUrl}`);
  }

  if (error.oatiRequest && typeof error.oatiRequest === 'object') {
    const request = error.oatiRequest;
    lines.push(
      'Solicitud OATI:',
      `${request.method || 'PUT'} ${request.url || request.path || 'Endpoint no disponible'}`,
      ...(request.serviceName ? [`Servicio OATI: ${request.serviceName}`] : []),
      `Payload enviado:\n${JSON.stringify(request.body ?? null, null, 2)}`
    );
  }

  const stack = typeof error.stack === 'string' ? error.stack.split('\n').slice(0, 8) : [];

  if (stack.length > 0) {
    lines.splice(lines.length, 0, 'Stack (resumen):', stack.join('\n'));
  }

  return lines.join('\n');
}

function buildFallbackAdminErrorDetail(req, payload = {}, status = 500) {
  const lines = [
    'Tipo: Error de aplicación (sin objeto Error adjunto)',
    `Mensaje UI: ${payload.message || 'No definido'}`,
    `Detalle UI: ${payload.message2 || 'No definido'}`,
  ];

  if (Number.isInteger(status)) {
    lines.push(`Estado HTTP: ${status}`);
  }

  if (req?.method && req?.originalUrl) {
    lines.push(`Solicitud: ${req.method} ${req.originalUrl}`);
  }

  lines.push(
    'Sugerencia: captura la excepción en el catch y envíala en payload.error o usa renderApplicationError(..., error).'
  );

  return lines.join('\n');
}

function enrichErrorPayloadForAdmin(req, payload = {}, explicitError = null) {
  const safePayload = payload && typeof payload === 'object' ? { ...payload } : {};
  const statusCode = Number.isInteger(safePayload.status) ? safePayload.status : 500;
  const canSeeAdminErrorDetail =
    isAdminUser(req?.session?.user) || isAdminUser(req?.session?.impersonationAdminUser);

  if (safePayload.adminErrorDetail || !req || !canSeeAdminErrorDetail) {
    delete safePayload.error;
    return safePayload;
  }

  const errorToRender = explicitError || safePayload.error || null;
  safePayload.adminErrorDetail = errorToRender
    ? buildAdminErrorDetail(errorToRender, req, statusCode)
    : buildFallbackAdminErrorDetail(req, safePayload, statusCode);

  delete safePayload.error;
  return safePayload;
}

function wantsJson(req) {
  if (req.xhr) {
    return true;
  }

  const acceptedType = req.accepts?.(['html', 'json']);
  return acceptedType === 'json';
}

function respondOatiUnavailable(req, res) {
  const payload = {
    ok: false,
    code: 'OATI_UNAVAILABLE',
    message: 'Servicios académicos no disponibles',
    message2: 'No hay servicios OATI disponibles en este momento. Inténtalo más tarde.',
  };

  res.setHeader('X-Oati-Unavailable', '1');

  if (wantsJson(req)) {
    return res.status(503).json(payload);
  }

  return renderApplicationError(
    res,
    {
      status: 503,
      message: payload.message,
      message2: payload.message2,
      limit: null,
    },
    req
  );
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Respaldo sin plantillas: se usa si la vista de error también falla al renderizar.
function sendFallbackErrorPage(res, statusCode, requestId, adminErrorDetail = null) {
  const defaultUserError = buildDefaultUserError();
  const idLine = requestId
    ? `<p>Código de referencia: <code>${escapeHtml(requestId)}</code></p>`
    : '';
  const detailSection =
    typeof adminErrorDetail === 'string' && adminErrorDetail
      ? `<details><summary>Detalle técnico (solo visible para administradores)</summary>` +
        `<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(adminErrorDetail)}</pre></details>`
      : '';
  res.status(statusCode);
  if (res.headersSent) return undefined;
  return res
    .type('html')
    .send(
      `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>MILab</title></head>` +
        `<body><main style="font-family:sans-serif;max-width:640px;margin:4rem auto;padding:1rem">` +
        `<h1>${escapeHtml(defaultUserError.message)}</h1>` +
        `<p>${escapeHtml(defaultUserError.message2)}</p>${idLine}${detailSection}</main></body></html>`
    );
}

function renderApplicationError(res, overrides = {}, req = null, error = null) {
  const defaultUserError = buildDefaultUserError();
  const payload = {
    message: defaultUserError.message,
    message2: defaultUserError.message2,
    limit: null,
    ...overrides,
  };
  const errorToRender = error || payload.error || null;
  const statusCode = Number.isInteger(payload.status) ? payload.status : 500;
  const normalizedPayload = enrichErrorPayloadForAdmin(req, payload, errorToRender);
  delete normalizedPayload.status;
  const requestId = req?.requestId || null;

  if (res.headersSent) {
    return undefined;
  }

  return res
    .status(statusCode)
    .render('home/message_error', normalizedPayload, (renderError, html) => {
      if (!renderError) {
        return res.send(html);
      }
      const log = req?.log || console;
      log.error(
        { err: renderError, status: statusCode, path: req?.originalUrl },
        'No fue posible renderizar la página de error; se envía respaldo'
      );
      return sendFallbackErrorPage(res, statusCode, requestId, normalizedPayload.adminErrorDetail);
    });
}

function renderModuleError(req, res, overrides = {}, error = null) {
  const payload = enrichErrorPayloadForAdmin(req, {
    limit: null,
    ...overrides,
    error: error || overrides.error || null,
  });

  const statusCode = Number.isInteger(payload.status) ? payload.status : null;
  delete payload.status;

  if (statusCode) {
    return res.status(statusCode).render('home/message_error', payload);
  }

  return res.render('home/message_error', payload);
}

function createApplicationErrorHandler(logger = console) {
  return function applicationErrorHandler(error, req, res, next) {
    const status = normalizeErrorStatus(error);

    logger.error(
      {
        err: error,
        status,
        method: req.method,
        path: req.originalUrl,
        requestId: req.requestId,
      },
      'Unhandled request error'
    );

    if (res.headersSent) {
      return next(error);
    }

    try {
      if (error?.code === 'OATI_UNAVAILABLE') {
        return respondOatiUnavailable(req, res);
      }

      if (wantsJson(req)) {
        const defaultUserError = buildDefaultUserError();
        return res.status(status).json({
          ok: false,
          message: defaultUserError.message,
          message2: defaultUserError.message2,
        });
      }

      return renderApplicationError(res, { status }, req, error);
    } catch (handlerError) {
      logger.error(
        { err: handlerError, status, path: req.originalUrl },
        'El manejador de errores falló; se envía respaldo'
      );
      const fallbackPayload = enrichErrorPayloadForAdmin(req, { status }, error);
      return sendFallbackErrorPage(res, status, req.requestId, fallbackPayload.adminErrorDetail);
    }
  };
}

module.exports = {
  createApplicationErrorHandler,
  enrichErrorPayloadForAdmin,
  normalizeErrorStatus,
  respondOatiUnavailable,
  renderApplicationError,
  renderModuleError,
  wantsJson,
};
