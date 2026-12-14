const MAX_SANCTION_OBSERVATION_LENGTH = 350;
const MAX_SGA_METADATA_LENGTH = 150;
const MAX_STORED_OBSERVATION_LENGTH = 500;
const MAX_SGA_DEBT_ID_LENGTH = 50;

const MARKER_PATTERN =
  /(?:\r?\n)?\[\[MILAB_SGA:v1;periodo=([123])(?:;id=(\d{1,50});estado=([1-5]|pending)|;estado=pending)?\]\]$/;

function parseSanctionObservation(value) {
  const stored = typeof value === 'string' ? value : String(value ?? '');
  const match = MARKER_PATTERN.exec(stored);

  if (!match) {
    return {
      observation: stored,
      periodo: null,
      deudaId: null,
      estado: null,
      pending: false,
      hasMarker: false,
    };
  }

  const marker = match[0].replace(/^\r?\n/, '');
  const state = match[3] || (match[0].includes(';estado=pending') ? 'pending' : null);

  return {
    observation: stored.slice(0, match.index),
    periodo: Number(match[1]),
    deudaId: match[2] || null,
    estado: state,
    pending: state === 'pending',
    hasMarker: true,
    markerLength: marker.length,
  };
}

function serializeSanctionObservation(value, { periodo, deudaId = null, estado = null } = {}) {
  const parsed = parseSanctionObservation(value);
  const observation = parsed.observation;
  const normalizedPeriod = Number(periodo ?? parsed.periodo);

  if (![1, 2, 3].includes(normalizedPeriod)) {
    throw new Error('El período académico de la sanción no es válido.');
  }

  const normalizedDebtId = deudaId === null ? null : String(deudaId).trim();
  if (
    normalizedDebtId !== null &&
    (!/^\d+$/.test(normalizedDebtId) || normalizedDebtId.length > MAX_SGA_DEBT_ID_LENGTH)
  ) {
    throw new Error('El identificador de deuda SGA no es válido.');
  }

  const normalizedState = estado === null ? null : String(estado);
  if (
    normalizedDebtId !== null &&
    !['1', '2', '3', '4', '5', 'pending'].includes(normalizedState)
  ) {
    throw new Error('El estado de la deuda SGA no es válido.');
  }
  if (normalizedDebtId === null && normalizedState && normalizedState !== 'pending') {
    throw new Error('No se puede guardar un estado SGA sin el identificador de deuda.');
  }

  const marker = [
    `[[MILAB_SGA:v1;periodo=${normalizedPeriod}`,
    normalizedDebtId ? `;id=${normalizedDebtId}` : '',
    normalizedState ? `;estado=${normalizedState}` : '',
    ']]',
  ].join('');
  const stored = `${observation ? `${observation}\n` : ''}${marker}`;

  if (marker.length > MAX_SGA_METADATA_LENGTH || stored.length > MAX_STORED_OBSERVATION_LENGTH) {
    throw new Error(
      'La observación es demasiado larga para guardar la información de la deuda SGA.'
    );
  }

  return stored;
}

function getSanctionReceiptMetadata(row = {}) {
  const parsed = parseSanctionObservation(row.obs_multa);
  const legacyDebtId =
    parsed.deudaId || normalizeLegacyDebtId(row.legacy_sga_deuda_id || row.sga_deuda_id);
  const legacyState = String(row.legacy_sga_deuda_estado || row.sga_deuda_estado || '').trim();
  const legacyPeriod = Number(row.legacy_periodo ?? row.periodo);

  let estado = parsed.estado;
  if (!estado && legacyDebtId) {
    // The old local column used 4 as its paid marker; observation metadata stores SGA's state verbatim.
    estado = legacyState === '4' || legacyState === '5' ? '5' : '1';
  }

  return {
    observation: parsed.observation,
    periodo: parsed.periodo || ([1, 2, 3].includes(legacyPeriod) ? legacyPeriod : null),
    deudaId: legacyDebtId,
    estado,
    pending: parsed.pending,
    hasMarker: parsed.hasMarker,
  };
}

function normalizeLegacyDebtId(value) {
  const id = String(value ?? '').trim();
  return /^\d{1,50}$/.test(id) ? id : null;
}

function stripSanctionObservationMetadata(value) {
  return parseSanctionObservation(value).observation;
}

function validateSanctionObservationLength(value) {
  const observation = typeof value === 'string' ? value : String(value ?? '');
  if (observation.length <= MAX_SANCTION_OBSERVATION_LENGTH) return null;

  return `La observación de la sanción debe tener máximo ${MAX_SANCTION_OBSERVATION_LENGTH} caracteres.`;
}

function sanitizeSanctionObservationTree(value) {
  if (Array.isArray(value)) return value.map(sanitizeSanctionObservationTree);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'obs_multa' || key === 'observaciones'
        ? stripSanctionObservationMetadata(child)
        : sanitizeSanctionObservationTree(child),
    ])
  );
}

module.exports = {
  MAX_SANCTION_OBSERVATION_LENGTH,
  getSanctionReceiptMetadata,
  parseSanctionObservation,
  sanitizeSanctionObservationTree,
  serializeSanctionObservation,
  stripSanctionObservationMetadata,
  validateSanctionObservationLength,
};
