const pool = require('./db');
const { normalizeRoles } = require('./roles');

async function registerPazYSalvoAuditEntry(req, { accion, detalle }) {
  const user = req?.session?.user || {};
  const document = String(user.documento_real || user.documento || '').trim();
  const action = String(accion || '')
    .trim()
    .slice(0, 500);
  const summary = String(detalle || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 255);

  if (!action) return;
  if (!/^\d{1,16}$/.test(document)) {
    console.error('No se pudo registrar la auditoría de paz y salvo: documento de actor inválido.');
    return;
  }

  try {
    await pool.query(
      `
        INSERT INTO log (nombre, documento, accion, persona)
        VALUES ($1, $2, $3, $4)
      `,
      [
        String(user.tipo || normalizeRoles(user.roles)[0] || 'personal autorizado').slice(0, 500),
        document,
        action,
        summary || '-',
      ]
    );
  } catch (error) {
    console.error('Error registrando auditoría de paz y salvo:', error);
  }
}

module.exports = { registerPazYSalvoAuditEntry };
