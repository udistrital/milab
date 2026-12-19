const pool = require('../../libs/db');
const { normalizeRoles } = require('../../libs/roles');
const { renderAuthError } = require('./auth');

function sanitizePath(pathname) {
  if (!pathname) return '';
  const cleanPath = pathname.split('?')[0];
  if (cleanPath.length > 1 && cleanPath.endsWith('/')) {
    let end = cleanPath.length;
    while (end > 1 && cleanPath[end - 1] === '/') {
      end -= 1;
    }
    return cleanPath.slice(0, end);
  }
  return cleanPath;
}

const publicApiAllowlist = [
  { prefix: '/milab/api/login/login', methods: ['POST'], allowSubpaths: false },
  { prefix: '/milab/api/consulta-invit', methods: ['GET', 'POST'], allowSubpaths: false },
  { prefix: '/milab/api/check-services', methods: ['GET'], allowSubpaths: false },
  { prefix: '/milab/api/register_labs/verify_token', methods: ['GET'], allowSubpaths: false },
  { prefix: '/milab/api/register_labs/new', methods: ['GET'], allowSubpaths: false },
];

const delegatedActionSuffixAllowlist = [
  '/aprobacion_multa/activar',
  '/aprobacion_multa/saldar',
  '/aprobacion_multa/aplazar',
  '/aprobacion_multa/reactivar',
];

function isDelegatedActionPath(requestPath, method) {
  if (method !== 'POST') {
    return false;
  }

  return delegatedActionSuffixAllowlist.some((suffix) => requestPath.endsWith(suffix));
}

function isPublicApiPath(requestPath, method) {
  return publicApiAllowlist.some((rule) => {
    if (!rule.methods.includes(method)) return false;

    if (rule.allowSubpaths) {
      return requestPath === rule.prefix || requestPath.startsWith(`${rule.prefix}/`);
    }

    return requestPath === rule.prefix;
  });
}

function buildRouteCandidates(pathname, method) {
  const candidates = [pathname];
  for (const section of ['mis-sanciones', 'reclamaciones']) {
    const parent = `/milab/api/sanciones/${section}`;
    if (pathname.startsWith(`${parent}/`)) candidates.push(parent);
  }

  if (method === 'POST' && pathname === '/milab/api/get_list_estudiantes/consulta_masiva') {
    candidates.push('/milab/api/get_list_estudiantes/get_consulta');
  }

  if (!pathname.endsWith('/load_info')) {
    candidates.push(`${pathname}/load_info`);
  }

  candidates.push(pathname.replace(/\/(verify_token|token)$/i, '/load_info'));

  if (pathname.startsWith('/milab/api/')) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts[2] === 'admin' && parts.length > 4) {
      candidates.push(`/${parts.slice(0, 4).join('/')}`);
    }
    if (parts.length > 3) {
      const apiModuleRoute = `/${parts.slice(0, 3).join('/')}`;
      candidates.push(apiModuleRoute, `${apiModuleRoute}/load_info`);
    }
  }

  return Array.from(new Set(candidates));
}

function hasRouteLevelApiAuthorization(pathname, method) {
  if (method === 'POST' && pathname === '/milab/api/dashboard/impersonacion/detener') {
    return true;
  }

  const prefix = '/milab/api/capacitacion-cursos';
  const claimsInbox = '/milab/api/sanciones/reclamaciones';
  const adminSgaSanctions = '/milab/api/admin/sanciones-sga';
  return (
    pathname === prefix ||
    pathname.startsWith(`${prefix}/`) ||
    pathname === claimsInbox ||
    pathname.startsWith(`${claimsInbox}/`) ||
    pathname === adminSgaSanctions ||
    pathname.startsWith(`${adminSgaSanctions}/`)
  );
}

function selectPrioritizedMenuIds(candidates, menuRows) {
  const menuIdsByRoute = new Map();

  menuRows.forEach((row) => {
    const route = row.route;
    if (!menuIdsByRoute.has(route)) {
      menuIdsByRoute.set(route, []);
    }
    menuIdsByRoute.get(route).push(row.id);
  });

  for (const candidate of candidates) {
    const routeIds = menuIdsByRoute.get(candidate);
    if (Array.isArray(routeIds) && routeIds.length > 0) {
      return routeIds;
    }
  }

  return [];
}

async function menuPermissionMiddleware(req, res, next) {
  try {
    const path = sanitizePath(req.originalUrl);
    const method = String(req.method || 'GET').toUpperCase();
    const requestRoles = normalizeRoles(req.session?.user?.roles || req.session?.user?.tipo);
    const isGestorDashboardRead =
      requestRoles.includes('gestor_laboratorio') &&
      ['GET', 'HEAD'].includes(method) &&
      ['/milab/api/dashboard', '/milab/api/dashboard/inventarios'].includes(path);
    if (isGestorDashboardRead) {
      return next();
    }
    // La portada autenticada es pública para roles; los módulos de destino validan sus permisos.
    const isAuthenticatedHomeRequest =
      Boolean(req.session?.user) && ['GET', 'HEAD'].includes(method) && path === '/milab/inicio';
    if (isAuthenticatedHomeRequest) {
      return next();
    }
    if (hasRouteLevelApiAuthorization(path, method)) {
      return next();
    }
    const allowProfileFlow =
      req.session?.microsoftProfile &&
      (path === '/milab/api/profile' || path === '/milab/api/profile/identify');

    if (allowProfileFlow) {
      return next();
    }

    if (isDelegatedActionPath(path, method)) {
      return next();
    }

    const candidates = buildRouteCandidates(path, method);

    const menuResult = await pool.query(
      `
        SELECT id, route
        FROM menu_item
        WHERE route = ANY($1)
          AND activo = TRUE
      `,
      [candidates]
    );

    if (!menuResult.rows.length) {
      const isPrivateApiNavigationRequest =
        path.startsWith('/milab/api/') && (method === 'GET' || method === 'HEAD');

      if (isPrivateApiNavigationRequest && !isPublicApiPath(path, method)) {
        return renderAuthError(res, {
          message: 'Acceso denegado',
          message2: 'No tienes permisos para esta ruta.',
          limit: 'loginOnly',
        });
      }

      return next();
    }

    const user = req.session?.user;
    if (!user) {
      return renderAuthError(res, {
        message: 'Acceso denegado',
        message2: 'Debe iniciar sesion para continuar.',
        limit: 'loginOnly',
      });
    }

    const roles = normalizeRoles(user.roles || user.tipo);
    if (!roles.length) {
      return renderAuthError(res, {
        message: 'Acceso denegado',
        message2: 'No tienes permisos para este modulo.',
        limit: 'loginOnly',
      });
    }

    const prioritizedMenuIds = selectPrioritizedMenuIds(candidates, menuResult.rows);

    if (!prioritizedMenuIds.length) {
      return next();
    }

    const permissionResult = await pool.query(
      `
        SELECT 1
        FROM rol_permiso rp
        JOIN rol r ON r.id = rp.rol_id
        WHERE rp.menu_item_id = ANY($1)
          AND rp.can_view = TRUE
          AND rp.activo = TRUE
          AND r.nombre = ANY($2)
        LIMIT 1
      `,
      [prioritizedMenuIds, roles]
    );

    if (!permissionResult.rows.length) {
      return renderAuthError(res, {
        message: 'Acceso denegado',
        message2: 'No tienes permisos para este modulo.',
        limit: 'loginOnly',
      });
    }

    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  menuPermissionMiddleware,
};
