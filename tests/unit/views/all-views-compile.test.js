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

test('loan management renders pending requests as a list with date and student-code filters', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/gestion-solicitudes.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');
  const html = ejs.render(
    template,
    {
      solicitudes: [
        {
          id: 101,
          estado: 'pendiente',
          tipo_prestamo: 'libre',
          fecha_creacion: '2026-11-29T14:00:00.000Z',
          fecha_inicio: '2026-12-01T14:00:00.000Z',
          fecha_fin: '2026-12-01T16:00:00.000Z',
          usuario_nombre: 'Estudiante Demo',
          usuario_documento: '20241001',
          usuario_correo: 'estudiante@example.edu',
          equipo_nombre: 'Microscopio',
          equipo_codigo: 'EQ-101',
          laboratorio: 'Laboratorio de Física',
          tipo_prestamo_label: 'Préstamo regular',
          categoria_practica: 'academica',
        },
        {
          id: 102,
          estado: 'pendiente',
          tipo_prestamo: 'clase',
          fecha_creacion: '2026-11-29T15:00:00.000Z',
          fecha_inicio: '2026-12-01T14:00:00.000Z',
          fecha_fin: '2026-12-01T16:00:00.000Z',
          usuario_nombre: 'Estudiante Clase',
          usuario_documento: '20241002',
          equipo_nombre: 'Préstamo de equipos en clase',
          equipo_codigo: 'RS-102',
          laboratorio: 'Laboratorio de Física',
          tipo_prestamo_label: 'Préstamo de equipos en clase',
          solicitud_grupo: {
            codigo: 'RS-102',
            clase: {
              asignatura: 'Física',
              sala: 'Sala 1',
              fecha: '2026-12-01',
              docente: 'Docente Demo',
              horaInicio: '14:00',
              horaFin: '16:00',
            },
            equipos: [{ nombre: 'Microscopio' }],
          },
        },
      ],
      capabilities: { canApproveLoanRequests: true, canRejectLoanRequests: true },
      liveRequestKeys: ['prestamo:100', 'practica:200'],
      successMessage: '',
      errorMessage: '',
      csrfToken: 'test-token',
      cspNonce: 'test-nonce',
    },
    { filename: templatePath }
  );

  assert.match(html, /id="filtroFechaSolicitud"/);
  assert.match(html, /id="filtroCodigoEstudiante"/);
  assert.match(html, /id="filtroTipoSolicitud"/);
  assert.match(html, /Préstamo de equipos \(regular\)/);
  assert.match(html, /Préstamo de equipos en clase/);
  assert.match(html, /class="table-responsive"/);
  assert.match(html, /class="table table-hover table-striped align-middle mb-0"/);
  assert.doesNotMatch(html, /class="table table-dark/);
  assert.match(html, /<th scope="col">Fecha de solicitud<\/th>/);
  assert.match(html, /data-request-date="2026-11-29"/);
  assert.match(html, /data-student-code="20241001"/);
  assert.match(html, /data-request-type="regular"/);
  assert.match(html, /data-request-type="clase"/);
  assert.match(html, /row\.dataset\.requestDate === selectedDate/);
  assert.match(html, /row\.dataset\.studentCode \|\| ''/);
  assert.match(html, /row\.dataset\.requestType === selectedType/);
  assert.match(html, /js-approve-request/);
  assert.match(html, /js-open-reject-modal/);
  assert.match(html, /Ver detalle/);
  assert.match(html, /Detalle de solicitud #102/);
  assert.match(
    html,
    /Solicitudes recientes pendientes \(máx\. 100 por tipo\): 1 préstamo y 1 práctica/
  );
  assert.match(html, /new EventSource/);
  assert.match(html, /Docente Demo/);
  assert.doesNotMatch(html, /\/reglamento-pdf|\/formato-pdf|js-assign-queue-last-minute/);
  assert.match(html, /No hay solicitudes pendientes que coincidan con los filtros/);
});

test('equipment delivery requires identifiers for official inventory and keeps other types optional', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/entrega-equipos.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');
  const html = ejs.render(template, {
    solicitudes: [
      {
        id: 501,
        estado: 'aprobado',
        equipo_id: 501,
        fecha_inicio: '2026-12-01T14:00:00.000Z',
        fecha_fin: '2026-12-01T16:00:00.000Z',
        tipo_inventario: 'equipo_arka',
        equipo_nombre: 'Microscopio',
        equipo_codigo: 'EQ-501',
      },
      {
        id: 502,
        estado: 'aprobado',
        fecha_inicio: '2026-12-01T14:00:00.000Z',
        fecha_fin: '2026-12-01T16:00:00.000Z',
        tipo_inventario: 'complementario',
        equipo_nombre: 'Cable HDMI',
        equipo_codigo: 'INV-502',
      },
    ],
    colasPrestamo: [],
    capabilities: { canDeliverLoanItems: true },
    successMessage: '',
    errorMessage: '',
    csrfToken: 'test-token',
    cspNonce: 'test-nonce',
  });

  assert.match(html, /ID o código de barras del inventario/);
  assert.match(html, /class="table table-hover table-striped align-middle mb-0"/);
  assert.doesNotMatch(html, /class="table table-dark/);
  assert.match(html, /data-identificador-obligatorio="true"/);
  assert.match(html, /data-identificador-obligatorio="false"/);
  assert.match(html, /identificador_inventario: entregaIdentificadorInventario\.value\.trim\(\)/);
  assert.match(html, /Agregar equipos adicionales/);
  assert.match(html, /inventario-disponible\?q=/);
  assert.match(html, /equipos_adicionales: equiposAdicionalesSeleccionados/);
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
    ualId: 77,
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
    ualId: 77,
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
  assert.match(html, /Se solicita una unidad/);
});

test('internal equipment loan defers its schedule choice to laboratorista approval', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/equipos-disponibles.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');
  const html = ejs.render(template, {
    successMessage: '',
    errorMessage: '',
    ualId: 77,
    facultad: 'Facultad de prueba',
    laboratorio: 'Laboratorio de prueba',
    tipoPrestamoInicial: 'libre',
    ambitoPrestamoInicial: 'interno',
    configuracionPrestamo: { prestamoEquiposInterno: true },
    opcionesEquiposHabilitadas: true,
    equipos: [{ id: 12, nombre: 'Microscopio', codigo: 'EQ-12' }],
    complementarios: [{ id: 32, nombre: 'Cable HDMI', codigo: 'INV-32' }],
    classSchedules: [],
    classWeekStart: '',
    classWeekEnd: '',
    classLoanWindows: {
      maxMinutosSolicitudDespuesInicio: 15,
      minutosAntesFinSegundoBloque: 15,
    },
    csrfToken: 'test-token',
    cspNonce: 'test-nonce',
  });

  assert.match(html, /El laboratorista definirá el horario al aprobar la solicitud/);
  assert.match(html, /id="js-open-deferred-group-request"/);
  assert.match(html, /var isGroupedInternalRequest = true/);
  assert.match(html, /var shouldAutoOpenDeferredGroupRequest = true/);
  assert.match(html, /shouldAutoOpenDeferredGroupRequest && openDeferredGroupButton/);
  assert.match(html, /id="solicitudSubmitRequirements"/);
  assert.match(html, /justificación de al menos 10 caracteres/);
  assert.match(html, /selectedEquipmentIds\.length > 0 \|\| selectedComplementaryIds\.length > 0/);
  assert.match(html, /onEnd: handleSignatureDrawEnd/);
  assert.match(html, /function hasSignatureCanvasInk\(canvas\)/);
  assert.match(html, /return drawCanvas\.toDataURL\('image\/png'\)/);
  assert.match(html, /if \(hasFirma\) hideSignatureError\(\)/);
  assert.match(html, /if \(isSubmittingLoanRequest\)/);
  assert.match(
    html,
    /!response\.headers\.get\('content-type'\)\?\.includes\('application\/json'\)/
  );
  assert.match(html, /class="mb-3 d-none">\s*<label class="form-label">Horario \*/);
  assert.match(html, /data-item-kind="complementario"/);
  assert.doesNotMatch(html, /id="solicitudClassCalendar"/);
});

test('external equipment loan renders an autocomplete request with a deferred schedule', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/equipos-disponibles.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');
  const html = ejs.render(template, {
    successMessage: '',
    errorMessage: '',
    ualId: 77,
    facultad: 'Facultad de prueba',
    laboratorio: 'Laboratorio de prueba',
    tipoPrestamoInicial: 'libre',
    ambitoPrestamoInicial: 'externo',
    configuracionPrestamo: { prestamoEquiposExterno: true },
    opcionesEquiposHabilitadas: true,
    equipos: [{ id: 12, nombre: 'Microscopio', codigo: 'EQ-12' }],
    complementarios: [{ id: 32, nombre: 'Cable HDMI', codigo: 'INV-32' }],
    classSchedules: [],
    classWeekStart: '',
    classWeekEnd: '',
    classLoanWindows: {
      maxMinutosSolicitudDespuesInicio: 15,
      minutosAntesFinSegundoBloque: 15,
    },
    csrfToken: 'test-token',
    cspNonce: 'test-nonce',
  });

  assert.match(html, /Préstamo de equipos externo/);
  assert.match(html, /El laboratorista definirá el horario al aprobar la solicitud/);
  assert.match(html, /var isGroupedExternalRequest = true/);
  assert.match(html, /var shouldAutoOpenDeferredGroupRequest = true/);
  assert.match(html, /id="solicitudCorreoPersonal"[^>]+required/);
  assert.match(html, /id="solicitudDireccion"[^>]+required/);
  assert.match(html, /id="solicitudBarrio"[^>]+required/);
  assert.match(html, /id="solicitudCelular"[^>]+required/);
  assert.match(html, /correo_personal: correoPersonalInput\.value\.trim\(\)/);
  assert.match(html, /data-item-kind="equipo"/);
  assert.match(html, /data-item-kind="complementario"/);
  assert.match(html, /value="externo" required disabled checked/);
  assert.doesNotMatch(html, /id="solicitudClassCalendar"/);
});
