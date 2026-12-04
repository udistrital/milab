const pool = require('./db');

async function fetchSanctionCategories({ activeOnly = true, client = pool } = {}) {
  const result = await client.query(
    `SELECT id, nombre, descripcion, activo
     FROM categoria_sancion
     ${activeOnly ? 'WHERE activo = TRUE' : ''}
     ORDER BY nombre ASC, id ASC`
  );
  return result.rows;
}

async function findActiveSanctionCategory(value, client = pool) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 500) return null;
  const result = await client.query(
    'SELECT id FROM categoria_sancion WHERE descripcion = $1 AND activo = TRUE LIMIT 1',
    [value.trim()]
  );
  return result.rows[0] || null;
}

async function isActiveSanctionCategory(value, client = pool) {
  return Boolean(await findActiveSanctionCategory(value, client));
}

module.exports = {
  fetchSanctionCategories,
  findActiveSanctionCategory,
  isActiveSanctionCategory,
};
