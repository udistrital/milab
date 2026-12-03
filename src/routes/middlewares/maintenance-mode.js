const { wantsJson } = require('./error-handler');
const { getUserRoles, normalizeRoleListForMatch } = require('./auth');
const { readState } = require('../../libs/maintenance-mode');

const STATIC_ASSET_PATTERN = /\.(?:css|js|mjs|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|eot)$/i;
const STATIC_PATH_PREFIXES = ['/milab/public/', '/public/', '/css/', '/js/', '/img/', '/fonts/'];
// Rutas necesarias para que un administrador pueda iniciar sesión y apagar el modo.
const AUTH_PATH_PREFIXES = ['/milab/auth', '/auth', '/milab/api/login'];

function isStaticAsset(pathname) {
  return (
    STATIC_ASSET_PATTERN.test(pathname) ||
    STATIC_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

function isAuthPath(pathname) {
  return AUTH_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

function isAdminUser(req) {
  const user = req.session?.user;
  if (!user) {
    return false;
  }

  return normalizeRoleListForMatch(getUserRoles(user)).includes('admin');
}

// Cuando la ventana de mantenimiento está activa, todos los usuarios (excepto
// los administradores) ven únicamente la página de mantenimiento. Los recursos
// estáticos y el flujo de autenticación quedan accesibles para poder desactivarla.
async function maintenanceModeMiddleware(req, res, next) {
  const state = await readState();
  if (!state.enabled) {
    return next();
  }

  if (isAdminUser(req)) {
    return next();
  }

  const pathname = String(req.path || '');

  if (isStaticAsset(pathname) || isAuthPath(pathname)) {
    return next();
  }

  res.setHeader('Retry-After', '3600');

  if (wantsJson(req) || pathname.startsWith('/api') || pathname.startsWith('/milab/api')) {
    return res.status(503).json({
      ok: false,
      maintenance: true,
      message: 'Servicio en mantenimiento',
      message2: state.message,
    });
  }

  return res.status(503).render('home/mantenimiento', { maintenanceMessage: state.message });
}

module.exports = {
  maintenanceModeMiddleware,
  isStaticAsset,
  isAuthPath,
  isAdminUser,
};
