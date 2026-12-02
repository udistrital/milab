const pool = require('./db');
const { normalizeRoles } = require('./roles');

function coordinatorActorScopeClause(scope, params) {
  if (scope?.unrestricted) return '';
  if (!scope?.facultyIds?.length) return 'AND FALSE';

  params.push(scope.facultyIds);
  const facultyParam = `$${params.length}::int[]`;
  return `
    AND EXISTS (
      SELECT 1
      FROM laboratorista_ual scope_lu
      JOIN ual scope_ual ON scope_ual.ual_id = scope_lu.ual_id
      WHERE scope_lu.laboratorista_documento_id = l.documento
        AND scope_ual.facultad_id = ANY(${facultyParam})
    )
    AND NOT EXISTS (
      SELECT 1
      FROM laboratorista_ual outside_lu
      JOIN ual outside_ual ON outside_ual.ual_id = outside_lu.ual_id
      WHERE outside_lu.laboratorista_documento_id = l.documento
        AND (
          outside_ual.facultad_id IS NULL
          OR NOT (outside_ual.facultad_id = ANY(${facultyParam}))
        )
    )
  `;
}

function actorRoles(roles) {
  return normalizeRoles(roles);
}

async function fetchReportableLabActors({ roles, authDocument, scope }) {
  const normalizedRoles = actorRoles(roles);
  const isAdministrator = normalizedRoles.includes('admin');
  const isCoordinator = normalizedRoles.includes('coordinador');
  const isLaboratorista = normalizedRoles.includes('laboratorista');

  if (!isAdministrator && !isCoordinator && !isLaboratorista) return [];

  if (isLaboratorista && !isAdministrator && !isCoordinator) {
    const result = await pool.query(
      `
        SELECT l.documento::text AS documento, l.nombre
        FROM laboratorista l
        LEFT JOIN usuario linked_user ON linked_user.id = l.usuario_id
        WHERE l.documento = $1
           OR l.n_usuario = $1
           OR linked_user.documento = $1
        ORDER BY l.nombre
        LIMIT 1
      `,
      [authDocument]
    );
    return result.rows;
  }

  const params = [];
  const scopeClause =
    isCoordinator && !isAdministrator ? coordinatorActorScopeClause(scope, params) : '';
  const result = await pool.query(
    `
      SELECT l.documento::text AS documento, l.nombre
      FROM laboratorista l
      WHERE TRUE
      ${scopeClause}
      ORDER BY l.activo DESC, l.nombre ASC, l.documento ASC
    `,
    params
  );
  return result.rows;
}

async function fetchReportActor({ roles, authDocument, requestedDocument, scope }) {
  const normalizedRoles = actorRoles(roles);
  const isAdministrator = normalizedRoles.includes('admin');
  const isCoordinator = normalizedRoles.includes('coordinador');
  const isLaboratorista = normalizedRoles.includes('laboratorista');

  if (!isAdministrator && !isCoordinator && !isLaboratorista) return null;

  const isOwnActor = isLaboratorista && !isAdministrator && !isCoordinator;
  const identity = isOwnActor ? authDocument : requestedDocument;
  if (!identity) return null;

  const params = [identity];
  const identityClause = isOwnActor
    ? '(l.documento = $1 OR l.n_usuario = $1 OR linked_user.documento = $1)'
    : 'l.documento = $1';
  const scopeClause =
    isCoordinator && !isAdministrator ? coordinatorActorScopeClause(scope, params) : '';
  const result = await pool.query(
    `
      SELECT
        l.documento::text AS documento,
        l.nombre,
        l.n_usuario,
        l.usuario_id::text AS usuario_id,
        linked_user.documento AS usuario_documento
      FROM laboratorista l
      LEFT JOIN usuario linked_user ON linked_user.id = l.usuario_id
      WHERE ${identityClause}
      ${scopeClause}
      ORDER BY l.documento
      LIMIT 1
    `,
    params
  );
  const actor = result.rows[0];
  if (!actor) return null;

  const actorDocuments = [
    ...new Set(
      [actor.documento, actor.n_usuario, actor.usuario_documento]
        .map((value) => String(value || '').trim())
        .filter(Boolean)
    ),
  ];
  const userIds = new Set(
    actor.usuario_id && /^\d+$/.test(actor.usuario_id) ? [actor.usuario_id] : []
  );

  if (actorDocuments.length) {
    const userResult = await pool.query(
      `
        SELECT id::text AS id
        FROM usuario
        WHERE documento = ANY($1::text[])
      `,
      [actorDocuments]
    );
    userResult.rows.forEach((row) => userIds.add(String(row.id)));
  }

  return {
    documento: actor.documento,
    nombre: actor.nombre,
    actorDocuments,
    numericActorDocuments: actorDocuments.filter((document) => /^\d{1,16}$/.test(document)),
    userIds: [...userIds],
  };
}

async function fetchReportableLaboratories(scope) {
  if (!scope?.unrestricted && !scope?.facultyIds?.length) return [];
  const result = await pool.query(
    `
      SELECT u.ual_id, u.nombre, COALESCE(f.nombre, 'No registrada') AS facultad
      FROM ual u
      LEFT JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      WHERE u.activo = TRUE
        AND ($1::boolean OR u.facultad_id = ANY($2::int[]))
      ORDER BY f.nombre, u.nombre
    `,
    [Boolean(scope.unrestricted), scope.facultyIds || []]
  );
  return result.rows;
}

async function fetchReportScopeUalIds(scope) {
  if (scope?.unrestricted) return null;
  if (!scope?.facultyIds?.length) return [];

  const result = await pool.query('SELECT ual_id FROM ual WHERE facultad_id = ANY($1::int[])', [
    scope.facultyIds,
  ]);
  return result.rows.map((row) => Number(row.ual_id)).filter(Number.isInteger);
}

async function fetchStaffActivity(
  actor,
  range,
  scope,
  restrictToCoordinatorScope = false,
  auditActions = []
) {
  const scopedUalIds = restrictToCoordinatorScope ? await fetchReportScopeUalIds(scope) : null;
  const result = await pool.query(
    `
      WITH actividades AS (
        SELECT
          l.fecha_creacion AS fecha,
          CASE
            WHEN l.accion ILIKE '%paz y salvo%' OR l.accion ILIKE '%certificado%'
              THEN 'Paz y Salvos'
            ELSE 'Préstamos y prácticas'
          END AS modulo,
          COALESCE(l.accion, 'Acción registrada') AS accion,
          NULLIF(l.persona, '-') AS detalle
        FROM log l
        WHERE l.activo = TRUE
          AND l.documento = ANY($1::numeric[])
          AND (
            l.accion = ANY($7::text[])
            OR l.accion ILIKE '%paz y salvo%'
            OR l.accion ILIKE '%multa%'
            OR l.accion ILIKE '%certificado%'
          )

        UNION ALL

        SELECT
          a.fecha_creacion AS fecha,
          'Inventario' AS modulo,
          a.accion,
          NULLIF(
            CONCAT_WS(
              ' · ',
              NULLIF(a.detalle->>'tipo_inventario', ''),
              NULLIF(a.detalle->>'archivo_nombre', ''),
              NULLIF(a.detalle->>'descripcion', '')
            ),
            ''
          ) AS detalle
        FROM inventario_auditoria a
        WHERE a.actor_documento = ANY($2::text[])
          AND ($6::int[] IS NULL OR a.ual_id = ANY($6::int[]))

        UNION ALL

        SELECT
          h.fecha,
          CASE WHEN h.tipo_evento = 'MANTENIMIENTO'
            THEN 'Mantenimiento'
            ELSE 'Hojas de vida'
          END AS modulo,
          h.tipo_evento AS accion,
          COALESCE(
            NULLIF(h.descripcion, ''),
            NULLIF(CONCAT_WS(' · ', NULLIF(h.campo_modificado, ''), NULLIF(h.valor_nuevo, '')), '')
          ) AS detalle
        FROM hoja_vida_historial h
        JOIN equipo e ON e.id = h.equipo_id
        LEFT JOIN inventario i ON i.id = e.inventario_id
        WHERE h.activo = TRUE
          AND h.usuario_creacion = ANY($3::text[])
          AND ($6::int[] IS NULL OR i.laboratorio_ual_id = ANY($6::int[]))
      )
      SELECT
        TO_CHAR(fecha AT TIME ZONE 'America/Bogota', 'DD/MM/YYYY HH24:MI') AS fecha,
        modulo,
        accion,
        detalle
      FROM actividades
      WHERE ($4::date IS NULL OR fecha >= $4::date)
        AND ($5::date IS NULL OR fecha < ($5::date + INTERVAL '1 day'))
      ORDER BY fecha DESC
    `,
    [
      actor.numericActorDocuments,
      actor.actorDocuments,
      actor.userIds,
      range.fechaInicio,
      range.fechaFin,
      scopedUalIds,
      auditActions,
    ]
  );
  return result.rows;
}

async function fetchLaboratoryStatus(ualId, scope) {
  if (!scope?.unrestricted && !scope?.facultyIds?.length) return null;
  const laboratoryParams = [ualId];
  const facultyClause = scope?.unrestricted ? '' : 'AND u.facultad_id = ANY($2::int[])';
  if (!scope?.unrestricted) laboratoryParams.push(scope.facultyIds);

  const laboratoryResult = await pool.query(
    `
      SELECT
        u.ual_id,
        u.nombre,
        COALESCE(f.nombre, 'No registrada') AS facultad
      FROM ual u
      LEFT JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
      WHERE u.ual_id = $1
        AND u.activo = TRUE
        ${facultyClause}
      LIMIT 1
    `,
    laboratoryParams
  );
  const laboratory = laboratoryResult.rows[0];
  if (!laboratory) return null;

  const [
    inventoryStatus,
    inventoryItems,
    equipmentStatus,
    loanStatus,
    maintenanceStatus,
    pazYSalvoStatus,
    inventoryLoads,
  ] = await Promise.all([
    pool.query(
      `
        SELECT tipo_inventario, estado, sin_inventario
        FROM inventario_estado_laboratorio
        WHERE ual_id = $1
        ORDER BY tipo_inventario
      `,
      [ualId]
    ),
    pool.query(
      `
        SELECT tipo_inventario, estado_aprobacion, COUNT(*)::int AS cantidad
        FROM inventario
        WHERE laboratorio_ual_id = $1
          AND activo = TRUE
        GROUP BY tipo_inventario, estado_aprobacion
        ORDER BY tipo_inventario, estado_aprobacion
      `,
      [ualId]
    ),
    pool.query(
      `
        SELECT e.estado, COUNT(*)::int AS cantidad
        FROM equipo e
        JOIN inventario i ON i.id = e.inventario_id
        WHERE i.laboratorio_ual_id = $1
          AND i.activo = TRUE
          AND e.activo = TRUE
        GROUP BY e.estado
        ORDER BY e.estado
      `,
      [ualId]
    ),
    pool.query(
      `
        SELECT sp.estado, COUNT(*)::int AS cantidad
        FROM solicitud_prestamo sp
        JOIN equipo e ON e.id = sp.equipo_id
        JOIN inventario i ON i.id = e.inventario_id
        WHERE i.laboratorio_ual_id = $1
          AND sp.activo = TRUE
        GROUP BY sp.estado
        ORDER BY sp.estado
      `,
      [ualId]
    ),
    pool.query(
      `
        SELECT m.estado, COUNT(*)::int AS cantidad
        FROM mantenimiento m
        JOIN equipo e ON e.id = m.equipo_id
        JOIN inventario i ON i.id = e.inventario_id
        WHERE i.laboratorio_ual_id = $1
          AND m.activo = TRUE
        GROUP BY m.estado
        ORDER BY m.estado
      `,
      [ualId]
    ),
    pool.query(
      `
        SELECT COALESCE(con_estado_multa, 'Sin estado') AS estado, COUNT(*)::int AS cantidad
        FROM multa
        WHERE ual_id = $1
          AND activo = TRUE
        GROUP BY con_estado_multa
        ORDER BY con_estado_multa
      `,
      [ualId]
    ),
    pool.query(
      `
        SELECT estado, COUNT(*)::int AS cantidad
        FROM inventario_carga
        WHERE ual_id = $1
        GROUP BY estado
        ORDER BY estado
      `,
      [ualId]
    ),
  ]);

  return {
    laboratory,
    inventoryStatus: inventoryStatus.rows,
    inventoryItems: inventoryItems.rows,
    equipmentStatus: equipmentStatus.rows,
    loanStatus: loanStatus.rows,
    maintenanceStatus: maintenanceStatus.rows,
    pazYSalvoStatus: pazYSalvoStatus.rows,
    inventoryLoads: inventoryLoads.rows,
  };
}

module.exports = {
  fetchLaboratoryStatus,
  fetchReportActor,
  fetchReportableLabActors,
  fetchReportableLaboratories,
  fetchStaffActivity,
};
