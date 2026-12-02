const pool = require('./db');

const DEFAULT_MAINTENANCE_MESSAGE =
  'Estamos realizando labores de mantenimiento programado. Volveremos muy pronto. Agradecemos tu paciencia.';

const MAX_MESSAGE_LENGTH = 1000;

// Ítem de menú que almacena el estado de la ventana de mantenimiento.
const MAINTENANCE_MENU_ROUTE = '/milab/api/admin/ventana-mantenimiento';

// Caché ligera para no consultar la base de datos en cada petición.
const CACHE_TTL_MS = 5000;

let cachedState = null;
let cachedAt = 0;

function normalizeMessage(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    return DEFAULT_MAINTENANCE_MESSAGE;
  }

  return text.slice(0, MAX_MESSAGE_LENGTH);
}

function buildState(row) {
  return {
    enabled: Boolean(row?.mantenimiento_activo),
    message: normalizeMessage(row?.mantenimiento_mensaje),
  };
}

// Devuelve el estado actual. Si la base de datos falla se asume desactivado
// para no bloquear el acceso por un error transitorio.
async function readState() {
  if (cachedState && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedState;
  }

  try {
    const result = await pool.query(
      `
        SELECT mantenimiento_activo, mantenimiento_mensaje
        FROM menu_item
        WHERE route = $1
        LIMIT 1
      `,
      [MAINTENANCE_MENU_ROUTE]
    );

    cachedState = buildState(result.rows[0]);
    cachedAt = Date.now();
    return cachedState;
  } catch (error) {
    console.warn('Ventana de mantenimiento: no fue posible leer el estado:', error.message);
    return { enabled: false, message: DEFAULT_MAINTENANCE_MESSAGE };
  }
}

async function writeState({ enabled, message }) {
  const mensaje = typeof message === 'string' ? message.trim().slice(0, MAX_MESSAGE_LENGTH) : '';

  const result = await pool.query(
    `
      UPDATE menu_item
      SET mantenimiento_activo = $1,
          mantenimiento_mensaje = $2,
          fecha_modificacion = CURRENT_TIMESTAMP
      WHERE route = $3
    `,
    [Boolean(enabled), mensaje || null, MAINTENANCE_MENU_ROUTE]
  );

  const state = { enabled: Boolean(enabled), message: normalizeMessage(mensaje) };
  cachedState = state;
  cachedAt = Date.now();

  return { updated: result.rowCount > 0, state };
}

function resetCache() {
  cachedState = null;
  cachedAt = 0;
}

module.exports = {
  DEFAULT_MAINTENANCE_MESSAGE,
  MAX_MESSAGE_LENGTH,
  MAINTENANCE_MENU_ROUTE,
  readState,
  writeState,
  resetCache,
};
