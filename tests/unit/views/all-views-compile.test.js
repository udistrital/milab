const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const viewsPath = path.resolve(__dirname, '../../../src/views');

function findEjsFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return findEjsFiles(entryPath);
    return entry.isFile() && entry.name.endsWith('.ejs') ? [entryPath] : [];
  });
}

test('all EJS pages and partials compile', () => {
  const templates = findEjsFiles(viewsPath);
  assert.ok(templates.length > 0, 'expected to find application EJS templates');

  templates.forEach((templatePath) => {
    assert.doesNotThrow(
      () => ejs.compile(fs.readFileSync(templatePath, 'utf8'), { filename: templatePath }),
      `EJS syntax error in ${path.relative(viewsPath, templatePath)}`
    );
  });
});

test('loan option view renders without equipment-selection locals', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/solicitar-opciones.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');

  const html = ejs.render(template, {
    facultad: 'Facultad de prueba',
    laboratorio: 'Laboratorio de prueba',
    errorMessage: '',
    sancionesActivas: 0,
    solicitudOpciones: [],
  });

  assert.match(html, /Gestiona tus actividades de laboratorio/);
  assert.match(html, /href="\/milab\/inicio"/);
});

test('loan laboratory search renders a three-character autocomplete', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/solicitar.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');
  const html = ejs.render(template, {
    successMessage: '',
    errorMessage: '',
    bloqueoBusquedaPorError: false,
    bloqueoReciboPago: false,
    esSolicitudQr: false,
    sancionesActivas: 0,
    autoConsultar: false,
    selectedFacultad: '',
    selectedLaboratorio: '',
    cspNonce: 'test-nonce',
  });

  assert.match(html, /id="laboratorioSearch"[^>]+role="combobox"/);
  assert.match(html, /placeholder="Escribe 3 caracteres o más"/);
  assert.match(html, /id="laboratorioResults" role="listbox"/);
  assert.match(html, /Escribe al menos 3 caracteres para buscar laboratorios/);
  assert.match(html, /laboratoriosDisponibles\.filter/);
});

test('student home renders the three requested dashboard shortcuts', () => {
  const templatePath = path.join(viewsPath, 'home/inicio.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../partials/header'); -%>", '')
    .replace("<%- include('../partials/footer'); -%>", '');

  const html = ejs.render(template, {
    locals: {
      nombre: 'Estudiante de prueba',
      tipo: 'estudiante',
      roles: ['estudiante'],
      sessionRoleLabel: 'Estudiante',
      appNavigation: {},
    },
    cspNonce: 'test-nonce',
  });

  assert.match(html, /Solicitar un préstamo/);
  assert.match(html, /href="\/milab\/prestamos\/solicitar"/);
  assert.match(html, /href="\/milab\/prestamos\/mis-solicitudes"/);
  assert.match(html, /Multas y reclamaciones/);
  assert.match(html, /href="\/milab\/api\/sanciones\/mis-sanciones"/);
  for (const image of [
    'student-dashboard-loan.svg',
    'student-dashboard-requests.svg',
    'student-dashboard-sanctions.svg',
  ]) {
    assert.match(html, new RegExp(`/milab/public/img/${image}`));
    assert.match(fs.readFileSync(path.join(viewsPath, '../public/img', image), 'utf8'), /<svg\b/);
  }
  assert.equal(
    (html.match(/class="app-home-student-card app-home-student-card--/g) || []).length,
    3
  );
});

test('class loan view renders the weekly class calendar and complementary references', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/equipos-disponibles.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');
  const html = ejs.render(template, {
    successMessage: '',
    errorMessage: '',
    facultad: 'Facultad de prueba',
    laboratorio: 'Laboratorio de prueba',
    tipoPrestamoInicial: 'clase',
    ambitoPrestamoInicial: 'interno',
    configuracionPrestamo: { prestamoEquiposClase: true, prestamoEquiposInterno: true },
    opcionesEquiposHabilitadas: true,
    equipos: [{ id: 12, nombre: 'Microscopio', codigo: 'EQ-12' }],
    complementarios: [{ id: 32, nombre: 'Cable HDMI', codigo: 'INV-32' }],
    classSchedules: [
      {
        id: 42,
        fecha_clase: '2999-12-31',
        hora_inicio: '10:00',
        hora_fin: '12:00',
        sala_nombre: 'Sala 1',
        asignatura: 'Física',
        docente: 'Docente Demo',
      },
      {
        id: 43,
        fecha_clase: '3000-01-07',
        hora_inicio: '11:00',
        hora_fin: '13:00',
        sala_nombre: 'Sala 1',
        asignatura: 'Química',
        docente: 'Docente Demo',
      },
    ],
    classWeekStart: '2999-12-28',
    classWeekEnd: '2999-12-31',
    classLoanWindows: {
      maxMinutosSolicitudDespuesInicio: 15,
      minutosAntesFinSegundoBloque: 15,
    },
    csrfToken: 'test-token',
    cspNonce: 'test-nonce',
  });

  assert.match(html, /Solicitud agrupada para una clase/);
  assert.match(html, /esta semana y la siguiente/);
  assert.match(html, /class="mb-3 d-none" id="solicitudAmbitoBlock"/);
  assert.match(html, /class="mb-3 d-none">\s*<label for="solicitudTipoPrestamo"/);
  assert.doesNotMatch(
    html,
    /Modalidad seleccionada: <strong>Préstamo de equipos en clase · Dentro de la universidad<\/strong>/
  );
  assert.match(html, /data-class-id="42"/);
  assert.match(html, /data-class-id="43"/);
  assert.match(html, /data-item-kind="equipo"/);
  assert.match(html, /data-item-kind="complementario"/);
  assert.match(html, /placeholder="Escribe 3 caracteres o más"/);
  assert.match(html, /class="list-group mt-2 d-none" id="solicitudItemResults"/);
  assert.match(html, /var shouldAutoOpenClassRequest = true/);
  assert.match(html, /openClassRequestButton\.click\(\)/);
  assert.match(html, /sin reserva de existencias/);
});
