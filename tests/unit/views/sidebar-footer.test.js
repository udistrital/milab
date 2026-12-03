const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ejs = require('ejs');

const viewsPath = path.resolve(__dirname, '../../../src/views');
const headerPath = path.join(viewsPath, 'partials/header.ejs');
const logoutPath = path.join(viewsPath, 'home/logout.ejs');
const stylesPath = path.resolve(__dirname, '../../../src/public/css/styles.css');

test('sidebar footer contains four accessible icon-only user actions', () => {
  const header = fs.readFileSync(headerPath, 'utf8');
  const footerStart = header.indexOf('<nav class="app-sidebar-footer"');
  const footerEnd = header.indexOf('</nav>', footerStart);
  assert.notEqual(footerStart, -1);
  assert.notEqual(footerEnd, -1);

  const footer = header.slice(footerStart, footerEnd);
  const profileMenu = fs.readFileSync(path.join(viewsPath, 'partials/profile-menu.ejs'), 'utf8');
  const styles = fs.readFileSync(stylesPath, 'utf8');

  assert.match(header, /id="studentNotifications"/);
  assert.match(header, /data-endpoint="\/milab\/prestamos\/api\/notificaciones-estudiante"/);
  assert.match(header, /if \(shouldShowStudentNotifications\)/);
  const logoutLinks = header.match(
    /<a\b(?=[^>]*\bdata-logout-trigger="true")(?=[^>]*\bhref="\/milab\/auth\/logout")[^>]*>/g
  );
  assert.equal(logoutLinks?.length, 3);
  assert.doesNotMatch(header, /<button\b(?=[^>]*\bdata-logout-trigger="true")/);
  assert.equal((footer.match(/data-sidebar-action="/g) || []).length, 4);
  ['Perfil de usuario', 'Mis medallas', 'Centro de ayuda', 'Cerrar sesión'].forEach((label) => {
    assert.match(footer, new RegExp(`aria-label="${label}"`));
    assert.match(footer, new RegExp(`title="${label}"`));
  });
  assert.match(footer, /include\('\.\/profile-menu',/);
  assert.match(footer, /formatUsageHours,/);
  assert.doesNotMatch(footer, /app-avatar-alert-badge|Sanciones activas/);
  const profileMenuDetails = profileMenu.slice(
    0,
    profileMenu.indexOf('<% if (accountLinks.length)')
  );
  assert.doesNotMatch(profileMenuDetails, /sanction|sancion/i);
  assert.match(footer, /app-sidebar-avatar-mouth--neutral/);
  assert.match(footer, /app-sidebar-avatar-mouth--smile/);
  assert.match(footer, /bi-door-open/);
  assert.match(footer, /bi-door-closed/);
  ['Nombre', 'Documento', 'Roles'].forEach((label) => assert.match(profileMenu, new RegExp(label)));
  assert.doesNotMatch(profileMenu, /data-logout-trigger|Mis medallas|Centro de ayuda/);
  const renderedProfileMenu = ejs.render(profileMenu, {
    sessionName: 'Andres Mendez',
    sessionDocument: '1024467835',
    sessionRole: 'Admin',
    studentUsageSummary: {
      items: [
        {
          icon: 'bi-clock',
          label: 'Horas de uso',
          hasLimit: true,
          used: 2.5,
          limit: 10,
          remaining: 7.5,
          percentage: 25,
        },
      ],
    },
    formatUsageHours: (value) => Number(value).toFixed(2),
    activeRole: 'estudiante',
    accountLinks: [
      {
        href: '/milab/api/sanciones/mis-sanciones',
        label: 'Mis sanciones',
        icon: 'bi-shield-exclamation',
      },
      {
        href: '/milab/prestamos/coordinador/firma',
        label: 'Firma del coordinador',
        icon: 'bi-pen',
      },
    ],
  });
  ['Andres Mendez', '1024467835', 'Admin', '2.50 / 10.00 h'].forEach((value) =>
    assert.match(renderedProfileMenu, new RegExp(value))
  );
  assert.match(renderedProfileMenu, /data-guide="mis-cursos"\s+data-guide-module="Capacitación"/);
  assert.match(
    renderedProfileMenu,
    /data-guide="nav-mis-sanciones"\s+data-guide-module="Sanciones"/
  );
  assert.match(
    renderedProfileMenu,
    /data-guide="nav-prestamos-firma"\s+data-guide-module="Prestamos"/
  );
  assert.doesNotMatch(footer, /<span class="visually-hidden">/);
  assert.match(
    styles,
    /app-sidebar-footer\s*\{[^}]*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/
  );
  assert.match(styles, /app-sidebar-profile-menu/);
  assert.match(styles, /max-height: min\(70vh, 38rem\)/);
  assert.match(styles, /prefers-reduced-motion: reduce/);
  assert.match(
    styles,
    /body\.app-shell \.app-sidebar\s*\{[^}]*height: auto;[^}]*max-height: calc\(100vh - 2rem\)/
  );
});

test('guided tour introduction offers dynamic modules and an all-modules route', () => {
  const introPath = path.join(viewsPath, 'partials/guided-tour-intro.ejs');
  const intro = ejs.render(fs.readFileSync(introPath, 'utf8'));
  const header = fs.readFileSync(headerPath, 'utf8');
  const scripts = fs.readFileSync(
    path.resolve(__dirname, '../../../src/public/js/scripts.js'),
    'utf8'
  );
  const styles = fs.readFileSync(stylesPath, 'utf8');

  assert.match(intro, /modal-dialog modal-dialog-centered/);
  assert.match(intro, /id="milabTourModuleSelect"/);
  assert.match(intro, /data-guide-start="module"/);
  assert.match(intro, /data-guide-start="all"/);
  assert.match(intro, /Descubre lo que puedes hacer en MiLab/);
  assert.match(intro, /no ejecuta\s+trámites ni modifica información/);
  assert.match(intro, /id="milabTourModuleDescription"/);
  assert.match(scripts, /getAvailableGuideModules/);
  assert.match(scripts, /getGuideModuleDescription/);
  assert.match(scripts, /scrollGuideTargetIntoView/);
  assert.match(scripts, /syncGuideDropdownForTarget/);
  assert.match(scripts, /progressText: '\{\{current\}\} de \{\{total\}\}'/);
  [
    `'Gestores de laboratorio': 'nav-gestores-laboratorio'`,
    `'Esquema de base de datos': 'nav-esquema-bd'`,
    `'Inventarios': 'nav-inventarios'`,
    `'Capacitación': 'nav-capacitacion'`,
    `'Encuentros': 'nav-encuentros'`,
    `'Aprobaciones de inventario': 'nav-inventario-aprobaciones'`,
    `'Festivos colombianos': 'nav-configuracion-festivos'`,
    `'Período académico': 'nav-configuracion-periodo'`,
    `'Monitoreo de hojas de vida': 'nav-hojas-vida-monitoreo'`,
    `'Conciliaciones ARKA': 'nav-inventario-arka'`,
    `'Hojas de vida y mantenimientos': 'nav-hojas-vida-mantenimientos'`,
    `'Menus y accesos': 'nav-permisos-menus'`,
  ].forEach((entry) => assert.ok(header.includes(entry), `Missing tour mapping: ${entry}`));
  const guideMap = header.match(/const navigationGuideMap = \{([\s\S]*?)\n[ ]{2}\};/)?.[1];
  assert.ok(guideMap);
  const guideStepKeys = new Set(
    Array.from(scripts.matchAll(/\['\[data-guide="([^"]+)"\]'\]/g), (match) => match[1])
  );
  Array.from(guideMap.matchAll(/:\s*'([^']+)'/g), (match) => match[1]).forEach((key) => {
    assert.ok(guideStepKeys.has(key), `Missing guided-tour step for ${key}`);
  });
  [
    'Gestión con mirada universitaria',
    'Otras multas SGA',
    'hasta 50 documentos o códigos',
    'Conoce la estructura de MiLab',
    'La historia de cada equipo',
    'Coordina cada encuentro',
    'Calendario de días festivos',
    'Período académico',
    'Conciliación con ARKA',
    'Cursos certificados',
    'Firma del coordinador',
    'Seguimiento técnico de los equipos',
  ].forEach((description) =>
    assert.ok(scripts.includes(description), `Missing tour step: ${description}`)
  );
  assert.match(styles, /app-tour-intro-points/);
});

test('app footer follows the workspace without fixed blank spacers', () => {
  const footerPath = path.join(viewsPath, 'partials/footer.ejs');
  const footer = fs.readFileSync(footerPath, 'utf8');
  const styles = fs.readFileSync(stylesPath, 'utf8');

  assert.doesNotMatch(footer, /<br\s*\/?>\s*<br\s*\/?>/);
  assert.match(styles, /body\.app-shell \.app-frame\s*\{[^}]*padding-bottom:\s*0;/);
  assert.match(
    styles,
    /body\.app-shell \.app-workspace\s*\{[^}]*padding:\s*1\.25rem 1rem 0\.5rem;/
  );
  assert.match(styles, /body\.app-shell footer\.footer\s*\{\s*margin:\s*0\.5rem auto 0;/);
});

test('logout click delegation opens confirmation and completes logout for later-rendered actions', () => {
  const logout = fs.readFileSync(logoutPath, 'utf8');
  const script = logout.match(/<script nonce="<%= cspNonce %>">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);

  let delegatedClick;
  let confirmClick;
  let modalShowCount = 0;
  let modalHideCount = 0;
  const logoutConfirm = {
    addEventListener(eventName, handler) {
      if (eventName === 'click') confirmClick = handler;
    },
  };
  const modal = {
    show() {
      modalShowCount += 1;
    },
    hide() {
      modalHideCount += 1;
    },
  };
  const document = {
    addEventListener(eventName, handler) {
      if (eventName === 'click') delegatedClick = handler;
    },
    getElementById(id) {
      if (id === 'confirmarCerrarSesion') return logoutConfirm;
      if (id === 'confirmarCerrarSesionModal') return {};
      return null;
    },
  };
  const window = {
    bootstrap: { Modal: { getOrCreateInstance: () => modal } },
    location: { href: '' },
  };

  vm.runInNewContext(script, { document, window });
  assert.equal(typeof delegatedClick, 'function');
  assert.equal(typeof confirmClick, 'function');

  let prevented = false;
  const sidebarTrigger = {
    closest(selector) {
      return selector === '[data-logout-trigger]' ? this : null;
    },
  };
  delegatedClick({
    target: sidebarTrigger,
    preventDefault() {
      prevented = true;
    },
  });

  assert.equal(prevented, true);
  assert.equal(modalShowCount, 1);
  confirmClick();
  assert.equal(modalHideCount, 1);
  assert.equal(window.location.href, '/milab/auth/logout');
});
