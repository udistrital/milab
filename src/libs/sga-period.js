const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRealIsoDate(value) {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const parsedDate = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === value;
}

function getSgaPeriodFromSanctionDate(rawValue) {
  const value = String(rawValue || '').slice(0, 10);
  if (!isRealIsoDate(value)) {
    throw new Error('La sanción no tiene una fecha válida para calcular el período de SGA.');
  }

  return Number(value.slice(5, 7)) <= 6 ? 1 : 3;
}

module.exports = { getSgaPeriodFromSanctionDate, isRealIsoDate };
