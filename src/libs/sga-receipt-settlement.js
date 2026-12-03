const { sgaDebtService } = require('./oati-debts');

const SGA_DEBT_SETTLED_STATE = '4';

function todayInBogota(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(now);
}

async function settleReceiptForSanction(db, row) {
  const periodo = Number(row?.periodo);
  if (![1, 2, 3].includes(periodo)) {
    throw new Error('La sanción no tiene un período académico válido para SGA.');
  }
  await sgaDebtService.settleStudentDebt({
    deudaId: row.sga_deuda_id,
    codigo: row.codigo_sancionado,
    fechaSancion: row.fecha_multa_formateada,
    periodo,
    fechaPago: todayInBogota(),
  });
  const updateResult = await db.query(
    `
      UPDATE multa
         SET sga_deuda_estado = $1,
             fecha_modificacion = CURRENT_TIMESTAMP
       WHERE id = $2
         AND sga_deuda_id = $3
         AND sga_deuda_estado IS DISTINCT FROM $1
    `,
    [SGA_DEBT_SETTLED_STATE, row.id, row.sga_deuda_id]
  );

  return { deudaId: row.sga_deuda_id, updated: updateResult.rowCount > 0 };
}

async function settleSgaDebtForMultaId(db, multaId) {
  const rowResult = await db.query(
    `
      SELECT m.id,
             m.sga_deuda_id,
             m.sga_deuda_estado,
             m.periodo,
             CASE WHEN pd.usuario_id IS NOT NULL THEN 'docente' ELSE 'estudiante' END AS tipo_sancionado,
             COALESCE(pe.codigo::text, us.codigo::text, '') AS codigo_sancionado,
             TO_CHAR(m.fecha_multa, 'YYYY-MM-DD') AS fecha_multa_formateada
        FROM multa m
        LEFT JOIN usuario us ON us.id = m.usuario_sancionado_id
        LEFT JOIN perfil_estudiante pe ON pe.usuario_id = m.usuario_sancionado_id
        LEFT JOIN perfil_docente pd ON pd.usuario_id = m.usuario_sancionado_id
       WHERE m.id = $1
    `,
    [multaId]
  );
  const row = rowResult.rows[0];
  if (!row) return null;

  const tieneDeudaActiva =
    Boolean(row.sga_deuda_id) &&
    String(row.sga_deuda_estado || '') !== SGA_DEBT_SETTLED_STATE &&
    row.tipo_sancionado === 'estudiante';

  if (!tieneDeudaActiva) return null;

  return settleReceiptForSanction(db, row);
}

module.exports = {
  SGA_DEBT_SETTLED_STATE,
  settleReceiptForSanction,
  settleSgaDebtForMultaId,
  todayInBogota,
};
