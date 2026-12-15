const { normalizeLogDocument } = require('./account-email');
const { getUserRoles, normalizeRoleListForMatch } = require('../routes/middlewares/auth');
const {
  resolveCoordinatorAuthorizationScope,
  hasCoordinatorScope,
  buildMultaScopeFilter,
} = require('./faculty-scope');

function hasClaimRole(user, role) {
  return normalizeRoleListForMatch(getUserRoles(user)).includes(role);
}

function getActiveClaimRoles(user) {
  return normalizeRoleListForMatch([...getUserRoles(user), ...(user?.tipo ? [user.tipo] : [])]);
}

function claimError(status, message) {
  return Object.assign(new Error(message), { status });
}

function validateClaimText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw claimError(400, 'Escribe un texto de 1 a 500 caracteres.');
  }
  return value.trim();
}

function validateClaimId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw claimError(400, 'El identificador seleccionado no es válido.');
  }
  return id;
}

async function resolveClaimStudent(client, user) {
  if (!hasClaimRole(user, 'estudiante') || user?.__impersonating) {
    throw claimError(403, 'Solo el estudiante titular puede presentar una reclamación.');
  }
  const result = await client.query(
    'SELECT id FROM usuario WHERE documento = $1 AND activo = TRUE LIMIT 1',
    [String(user.documento_real || user.documento || '')]
  );
  if (!result.rows.length) throw claimError(403, 'No encontramos tu cuenta de estudiante.');
  return result.rows[0].id;
}

async function resolveClaimStudentForRead(client, user, impersonationAdminUser) {
  if (!user?.__impersonating) {
    return resolveClaimStudent(client, user);
  }
  if (!hasClaimRole(user, 'estudiante') || !hasClaimRole(impersonationAdminUser, 'admin')) {
    throw claimError(
      403,
      'Solo un administrador que suplanta a un estudiante puede consultar estas sanciones.'
    );
  }

  const document = String(user.documento_real || user.documento || '').trim();
  const result = await client.query(
    'SELECT id FROM usuario WHERE documento = $1 AND activo = TRUE LIMIT 1',
    [document]
  );
  if (!result.rows.length) {
    throw claimError(403, 'No encontramos la cuenta del estudiante impersonado.');
  }
  return result.rows[0].id;
}

async function resolveClaimLaboratorista(client, user, { allowImpersonation = false } = {}) {
  if (user?.__impersonating && !allowImpersonation) {
    throw claimError(403, 'Solo un laboratorista activo puede responder esta reclamación.');
  }
  const result = await client.query(
    `SELECT documento FROM laboratorista
     WHERE (documento = $1 OR n_usuario = $1) AND activo = TRUE LIMIT 1`,
    [String(user.documento_real || user.documento || '')]
  );
  if (!result.rows.length)
    throw claimError(403, 'No encontramos un laboratorista activo asociado a tu cuenta.');
  return result.rows[0].documento;
}

async function writeClaimAudit(client, user, action, claimId, actorDocument) {
  await client.query(
    'INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)',
    [
      user.tipo,
      normalizeLogDocument(actorDocument || user.documento_real || user.documento),
      action,
      `Reclamación #${claimId}`,
    ]
  );
}

async function createSanctionClaim(client, user, multaId, text) {
  const texto = validateClaimText(text);
  const studentId = await resolveClaimStudent(client, user);
  // Lock the sanction to serialize simultaneous submissions and status changes.
  const result = await client.query(
    `SELECT id, laboratorista_documento_id, con_estado_multa
     FROM multa WHERE id = $1 AND usuario_sancionado_id = $2 FOR UPDATE`,
    [validateClaimId(multaId), studentId]
  );
  const sanction = result.rows[0];
  if (!sanction) throw claimError(404, 'No encontramos esa sanción en tu cuenta.');
  if (sanction.con_estado_multa !== 'ACTIVA') {
    throw claimError(409, 'Solo puedes presentar una reclamación sobre una sanción activa.');
  }
  const inserted = await client.query(
    `INSERT INTO reclamacion_sancion (multa_id, responsable_documento_id, texto)
     VALUES ($1, $2, $3) ON CONFLICT (multa_id) DO NOTHING RETURNING id`,
    [sanction.id, sanction.laboratorista_documento_id, texto]
  );
  if (!inserted.rows.length)
    throw claimError(409, 'Ya presentaste una reclamación para esta sanción. Solo se permite una.');
  const claimId = inserted.rows[0].id;
  await writeClaimAudit(client, user, 'Presentar reclamación de sanción', claimId);
  return claimId;
}

async function respondToSanctionClaim(client, user, claimId, text, decision) {
  const respuesta = validateClaimText(text);
  if (!['PROCEDE', 'NO_PROCEDE'].includes(decision)) {
    throw claimError(400, 'Indica si procede o no procede la reclamación.');
  }
  if (user?.__impersonating) {
    throw claimError(403, 'No puedes responder reclamaciones durante una suplantación.');
  }

  const activeRoles = getActiveClaimRoles(user);
  let result;
  let actorDocument;
  let actorRole;
  const isCoordinator = activeRoles.includes('coordinador');
  if (
    activeRoles.includes('laboratorista') ||
    (!isCoordinator && activeRoles.includes('estudiante'))
  ) {
    const documento = await resolveClaimLaboratorista(client, user);
    actorDocument = documento;
    actorRole = 'laboratorista';
    result = await client.query(
      `UPDATE reclamacion_sancion r
       SET respuesta = $1, decision = $2, fecha_respuesta = CURRENT_TIMESTAMP,
           respondido_por_id = $3
       FROM multa m
       WHERE m.id = r.multa_id
         AND r.id = $4
         AND r.fecha_respuesta IS NULL
         AND EXISTS (
           SELECT 1
           FROM laboratorista_ual lu
           WHERE lu.laboratorista_documento_id = $3
             AND lu.ual_id = m.ual_id
             AND lu.activo = TRUE
         )
       RETURNING r.id`,
      [respuesta, decision, documento, validateClaimId(claimId)]
    );
  } else if (isCoordinator) {
    const scope = await resolveCoordinatorAuthorizationScope(
      client,
      String(user.documento_real || user.documento || '')
    );
    if (!scope.coordinatorDocument || !hasCoordinatorScope(scope)) {
      throw claimError(
        403,
        'La cuenta de coordinador no tiene UALs, dependencias ni facultades asociadas.'
      );
    }

    actorDocument = scope.coordinatorDocument;
    actorRole = 'coordinador';
    const scopeFilter = buildMultaScopeFilter(scope, 4);
    result = await client.query(
      `UPDATE reclamacion_sancion r
       SET respuesta = $1, decision = $2, fecha_respuesta = CURRENT_TIMESTAMP,
           respondido_por_id = r.responsable_documento_id
       FROM multa m
       JOIN ual u ON u.ual_id = m.ual_id
       WHERE m.id = r.multa_id
         AND r.id = $3
         AND r.fecha_respuesta IS NULL
         AND ${scopeFilter.sql}
       RETURNING r.id`,
      [respuesta, decision, validateClaimId(claimId), scopeFilter.value]
    );
  } else {
    throw claimError(403, 'Solo un laboratorista o coordinador puede responder reclamaciones.');
  }

  if (!result.rows.length) {
    throw claimError(409, 'La reclamación ya fue respondida o está fuera de tus UALs.');
  }
  await writeClaimAudit(
    client,
    { ...user, tipo: actorRole },
    'Responder reclamación de sanción',
    result.rows[0].id,
    actorDocument
  );
  return result.rows[0].id;
}

async function reassignSanctionClaim(client, user, claimId, document) {
  if (!hasClaimRole(user, 'admin') || user?.__impersonating) {
    throw claimError(403, 'Solo un administrador puede reasignar una reclamación.');
  }
  if (typeof document !== 'string' || !document.trim())
    throw claimError(400, 'Selecciona un laboratorista activo.');
  const target = await client.query(
    'SELECT documento FROM laboratorista WHERE documento = $1 AND activo = TRUE LIMIT 1',
    [document.trim()]
  );
  if (!target.rows.length) throw claimError(400, 'El laboratorista seleccionado no está activo.');
  const result = await client.query(
    `UPDATE reclamacion_sancion SET responsable_documento_id = $1
     WHERE id = $2 AND fecha_respuesta IS NULL RETURNING id`,
    [target.rows[0].documento, validateClaimId(claimId)]
  );
  if (!result.rows.length) throw claimError(409, 'La reclamación no existe o ya fue respondida.');
  await writeClaimAudit(
    client,
    user,
    `Reasignar reclamación a laboratorista ${target.rows[0].documento}`,
    result.rows[0].id
  );
  return result.rows[0].id;
}

async function fetchSanctionClaimHistory(client, multaId) {
  const result = await client.query(
    `SELECT r.id, r.texto, r.fecha_creacion, r.respuesta, r.decision, r.fecha_respuesta,
            responsable.nombre AS responsable,
            COALESCE(respondiente.nombre, respondiente_coordinador.nombre) AS respondido_por,
            estudiante.nombre AS estudiante
     FROM reclamacion_sancion r
     JOIN multa m ON m.id = r.multa_id
     JOIN usuario estudiante ON estudiante.id = m.usuario_sancionado_id
     JOIN laboratorista responsable ON responsable.documento = r.responsable_documento_id
     LEFT JOIN LATERAL (
       SELECT l.documento
       FROM log l
       WHERE l.accion = 'Responder reclamación de sanción'
         AND l.persona = 'Reclamación #' || r.id::text
         AND l.documento IS NOT NULL
       ORDER BY l.fecha_creacion DESC, l.id DESC
       LIMIT 1
     ) respuesta_log ON TRUE
     LEFT JOIN laboratorista respondiente ON
       (respuesta_log.documento IS NULL AND respondiente.documento = r.respondido_por_id)
       OR (
         respuesta_log.documento IS NOT NULL
         AND CASE
           WHEN respondiente.documento ~ '^[0-9]+$' THEN respondiente.documento::numeric
         END = respuesta_log.documento
       )
     LEFT JOIN coordinador respondiente_coordinador
       ON (
         respuesta_log.documento IS NULL
         AND respondiente_coordinador.documento = r.respondido_por_id
       )
       OR (
         respuesta_log.documento IS NOT NULL
         AND CASE
           WHEN respondiente_coordinador.documento ~ '^[0-9]+$'
             THEN respondiente_coordinador.documento::numeric
         END = respuesta_log.documento
       )
     WHERE r.multa_id = $1`,
    [multaId]
  );
  return result.rows;
}

module.exports = {
  claimError,
  hasClaimRole,
  validateClaimId,
  resolveClaimStudent,
  resolveClaimStudentForRead,
  resolveClaimLaboratorista,
  createSanctionClaim,
  respondToSanctionClaim,
  reassignSanctionClaim,
  fetchSanctionClaimHistory,
};
