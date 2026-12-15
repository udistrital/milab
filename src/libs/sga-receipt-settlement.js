const { sgaDebtService } = require('./oati-debts');
const {
  getSanctionReceiptMetadata,
  serializeSanctionObservation,
} = require('./sga-receipt-metadata');
const { getSgaPeriodFromSanctionDate } = require('./sga-period');

const SGA_DEBT_ACTIVE_STATE = '1';
const SGA_DEBT_INACTIVE_STATE = '2';
const SGA_DEBT_SETTLED_STATE = '5';

function todayInBogota(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(now);
}

function receiptMetadata(row) {
  const metadata = getSanctionReceiptMetadata(row);
  if (metadata.pending) {
    throw new Error('La deuda SGA está pendiente de verificación.');
  }
  if (!metadata.deudaId) return null;
  if (![1, 2, 3].includes(Number(metadata.periodo))) {
    throw new Error('La deuda SGA vinculada no tiene un período académico válido.');
  }
  return { ...metadata, periodo: Number(metadata.periodo) };
}

async function saveReceiptState(db, row, metadata, estado) {
  const updatedObservation = serializeSanctionObservation(row.obs_multa, {
    periodo: metadata.periodo,
    deudaId: metadata.deudaId,
    estado,
  });
  const result = await db.query(
    `UPDATE multa
        SET obs_multa = $1,
            fecha_modificacion = CURRENT_TIMESTAMP
      WHERE id = $2
        AND obs_multa IS NOT DISTINCT FROM $3`,
    [updatedObservation, row.id, row.obs_multa]
  );

  if (!result.rowCount) {
    throw new Error('La sanción cambió mientras se actualizaba su estado SGA. Vuelve a consultar.');
  }

  return { deudaId: metadata.deudaId, updated: true };
}

async function updateReceiptForSanction(db, row, estado, periodOverride = null, onRequest) {
  const metadata = receiptMetadata(row);
  if (!metadata) {
    throw new Error('La sanción no tiene una deuda SGA vinculada con período válido.');
  }

  const date = row.fecha_multa_formateada || row.fecha_multa;
  const periodo = Number(periodOverride ?? getSgaPeriodFromSanctionDate(date));
  if (![1, 3].includes(periodo)) {
    throw new Error('El período académico de la deuda SGA no es válido.');
  }
  const updatedMetadata = { ...metadata, periodo };
  const requestObserver = typeof onRequest === 'function' ? { onRequest } : {};
  await sgaDebtService.updateStudentDebtState({
    deudaId: metadata.deudaId,
    codigo: row.codigo_sancionado,
    fechaSancion: date,
    periodo,
    estado,
    fechaPago: estado === SGA_DEBT_SETTLED_STATE ? todayInBogota() : undefined,
    ...requestObserver,
  });

  return saveReceiptState(db, row, updatedMetadata, estado);
}

async function settleReceiptForSanction(db, row, onRequest) {
  return updateReceiptForSanction(db, row, SGA_DEBT_SETTLED_STATE, null, onRequest);
}

async function setReceiptActiveForSanction(db, row, periodOverride = null, onRequest) {
  return updateReceiptForSanction(db, row, SGA_DEBT_ACTIVE_STATE, periodOverride, onRequest);
}

async function setReceiptInactiveForSanction(db, row, periodOverride = null, onRequest) {
  return updateReceiptForSanction(db, row, SGA_DEBT_INACTIVE_STATE, periodOverride, onRequest);
}

async function getSgaDebtRowForMultaId(db, multaId) {
  const rowResult = await db.query(
    `
      SELECT m.id,
             m.obs_multa,
             m.fecha_multa,
             TO_CHAR(m.fecha_multa, 'YYYY-MM-DD') AS fecha_multa_formateada,
             COALESCE(pe.codigo::text, us.codigo::text, '') AS codigo_sancionado,
             CASE WHEN pd.usuario_id IS NOT NULL THEN 'docente' ELSE 'estudiante' END AS tipo_sancionado,
             to_jsonb(m)->>'sga_deuda_id' AS legacy_sga_deuda_id,
             to_jsonb(m)->>'sga_deuda_estado' AS legacy_sga_deuda_estado,
             to_jsonb(m)->>'periodo' AS legacy_periodo
        FROM multa m
        LEFT JOIN usuario us ON us.id = m.usuario_sancionado_id
        LEFT JOIN perfil_estudiante pe ON pe.usuario_id = m.usuario_sancionado_id
        LEFT JOIN perfil_docente pd ON pd.usuario_id = m.usuario_sancionado_id
       WHERE m.id = $1
    `,
    [multaId]
  );
  return rowResult.rows[0];
}

function getLinkedReceiptMetadata(row) {
  if (!row || row.tipo_sancionado !== 'estudiante') return null;
  return receiptMetadata(row);
}

async function setSgaDebtInactiveForMultaId(db, multaId, onRequest) {
  const row = await getSgaDebtRowForMultaId(db, multaId);
  const metadata = getLinkedReceiptMetadata(row);
  if (!metadata) return null;
  if (metadata.estado === SGA_DEBT_SETTLED_STATE) {
    throw new Error('La deuda SGA ya está saldada y no se puede aplazar.');
  }

  const periodo = getSgaPeriodFromSanctionDate(row.fecha_multa_formateada || row.fecha_multa);
  const result = await setReceiptInactiveForSanction(db, row, periodo, onRequest);
  return { ...result, periodo };
}

async function setSgaDebtActiveForMultaId(db, multaId, onRequest) {
  const row = await getSgaDebtRowForMultaId(db, multaId);
  const metadata = getLinkedReceiptMetadata(row);
  if (!metadata) return null;
  if (metadata.estado === SGA_DEBT_SETTLED_STATE) {
    throw new Error('La deuda SGA ya está saldada y no se puede reactivar.');
  }

  const periodo = getSgaPeriodFromSanctionDate(row.fecha_multa_formateada || row.fecha_multa);
  const result = await setReceiptActiveForSanction(db, row, periodo, onRequest);
  return { ...result, periodo };
}

async function settleSgaDebtForMultaId(db, multaId, onRequest) {
  const row = await getSgaDebtRowForMultaId(db, multaId);
  const metadata = getLinkedReceiptMetadata(row);
  if (!metadata) return null;
  if (metadata.estado === SGA_DEBT_SETTLED_STATE) return null;

  return settleReceiptForSanction(db, row, onRequest);
}

module.exports = {
  SGA_DEBT_ACTIVE_STATE,
  SGA_DEBT_INACTIVE_STATE,
  SGA_DEBT_SETTLED_STATE,
  settleReceiptForSanction,
  settleSgaDebtForMultaId,
  setSgaDebtActiveForMultaId,
  setSgaDebtInactiveForMultaId,
  setReceiptActiveForSanction,
  setReceiptInactiveForSanction,
  todayInBogota,
};
