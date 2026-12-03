const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const request = require('supertest');

const { buildApp, resolveRepoPath } = require('./helpers/build-test-app');
const { createSessionHarness, createUser } = require('./helpers/session-fixtures');
const { subscribeIncomingRequestEvents } = require(
  resolveRepoPath('src/libs/live-request-events.js')
);

const routePath = resolveRepoPath('src/routes/api/prestamos.js');
const authPath = resolveRepoPath('src/routes/middlewares/auth.js');
const dbPath = resolveRepoPath('src/libs/db.js');
const permissionsPath = resolveRepoPath('src/libs/permissions.js');
const oatiClientPath = resolveRepoPath('src/libs/oati-client.js');
const prestamosModuleAccessPath = resolveRepoPath('src/libs/prestamos-module-access.js');
const operationalRolesPath = resolveRepoPath('src/libs/operational-role-assignments.js');
const emailNotificationsPath = resolveRepoPath('src/libs/email-notifications.js');
const certificationValidationPath = resolveRepoPath('src/libs/capacitacion-cert-validation.js');

function captureLiveRequestEvents(ualId) {
  const chunks = [];
  const unsubscribe = subscribeIncomingRequestEvents(
    {
      destroyed: false,
      writableEnded: false,
      write(chunk) {
        chunks.push(chunk);
        return true;
      },
    },
    { ualIds: [ualId] }
  );
  return { chunks, unsubscribe };
}

function loadReservationApp({
  queryImpl,
  transactionClient,
  user,
  validateCertificates,
  requestOati,
} = {}) {
  const sessionHarness = createSessionHarness({
    user: createUser({
      tipo: 'estudiante',
      roles: ['estudiante'],
      id: 22,
      documento: '20241001',
      ...user,
    }),
  });

  return buildApp({
    entryPath: routePath,
    sessionHarness,
    stubs: [
      [
        authPath,
        {
          requirePermissions: () => (req, res, next) => next(),
          requireRoles: () => (req, res, next) => next(),
          renderAuthError: (res, payload) => res.render('home/message_error', payload),
        },
      ],
      [
        dbPath,
        {
          query: async (sql, params = []) => {
            if (typeof queryImpl === 'function') {
              const result = await queryImpl(sql, params);
              if (result !== undefined) return result;
            }

            if (sql.includes('FROM usuario u')) {
              return {
                rows: [
                  {
                    id: 22,
                    documento: '20241001',
                    nombre: 'Estudiante Demo',
                    correo: 'estudiante@udistrital.edu.co',
                    roles: ['estudiante'],
                  },
                ],
              };
            }

            if (sql.includes('bloqueos_recibo_pago')) {
              return { rows: [{ total: 2, bloqueos_recibo_pago: 0 }] };
            }

            if (sql.includes('SELECT COUNT(*)::int AS total')) {
              return { rows: [{ total: 2 }] };
            }

            return { rows: [] };
          },
          connect: async () =>
            transactionClient || { query: async () => ({ rows: [] }), release() {} },
        },
      ],
      [
        permissionsPath,
        {
          APP_PERMISSIONS: new Proxy({}, { get: (_, key) => String(key) }),
          hasPermission: () => true,
        },
      ],
      [
        prestamosModuleAccessPath,
        {
          getPrestamosModuleAccess: async () => ({
            blocked: false,
            role: user?.roles?.[0] || user?.tipo || 'estudiante',
          }),
        },
      ],
      [
        operationalRolesPath,
        { fetchOperationalRoleScopeByUser: async () => ({ facultyIds: [], ualIds: [] }) },
      ],
      [emailNotificationsPath, { sendEmailNotification: async () => {} }],
      [
        oatiClientPath,
        {
          getAcademicServicePath: (path) => path,
          requestOati:
            requestOati ||
            (async (path) => {
              const codigo = String(path).split('/').pop();
              return {
                datosEstudianteCollection: {
                  datosBasicosEstudiante: {
                    codigo,
                    nombre: `Estudiante ${codigo}`,
                    programa: 'Ingenieria',
                  },
                },
              };
            }),
        },
      ],
      [
        certificationValidationPath,
        {
          getCursosActivosDeEquipo: async () => [],
          validarCertificacionesParaReserva: async (...args) => validateCertificates?.(...args),
        },
      ],
    ],
    purgePaths: [routePath],
  });
}

function createLoanReservationDatabase({
  failOnInsert = false,
  slotBusy = false,
  activeSanctions = 0,
  maxMonthlyHours = 0,
  usedMonthlyHours = 0,
  scheduleStartTime = '10:00',
  scheduleEndTime = '11:00',
  equipmentState = 'disponible',
} = {}) {
  const poolCalls = [];
  const transactionCalls = [];
  let released = false;

  return {
    poolCalls,
    transactionCalls,
    isReleased: () => released,
    queryImpl: async (sql) => {
      poolCalls.push(sql);
      if (sql.includes('FROM usuario u')) {
        return {
          rows: [
            {
              id: 22,
              documento: '20241001',
              nombre: 'Estudiante Demo',
              correo: 'estudiante@udistrital.edu.co',
              roles: ['estudiante'],
            },
          ],
        };
      }
      if (sql.includes('FROM multa')) return { rows: [{ total: activeSanctions }] };
      if (sql.includes('FROM equipo_catalogo')) {
        return {
          rows: [
            {
              id: 5,
              ual_id: 4,
              codigo: 'EQ-5',
              nombre: 'Microscopio',
              laboratorio: 'Lab. Ciencias',
              estado: equipmentState,
            },
          ],
        };
      }
      if (sql.includes('FROM horario_equipo')) {
        return {
          rows: [
            {
              fecha: '2999-12-31',
              hora_inicio: scheduleStartTime,
              hora_fin: scheduleEndTime,
              activo: true,
            },
          ],
        };
      }
      if (sql.includes('SELECT fecha_inicio, fecha_fin, estado')) {
        return {
          rows: slotBusy
            ? [
                {
                  fecha_inicio: '2999-12-31T15:30:00Z',
                  fecha_fin: '2999-12-31T16:30:00Z',
                  estado: 'aprobado',
                },
              ]
            : [],
        };
      }
      if (sql.includes('SUM(EXTRACT(EPOCH') && sql.includes('FROM solicitud_prestamo')) {
        return { rows: [{ horas: usedMonthlyHours }] };
      }
      if (sql.includes('FROM parametrizacion')) {
        return { rows: [{ max_horas_mes_prestamos: maxMonthlyHours }] };
      }
      return undefined;
    },
    transactionClient: {
      async query(sql, params) {
        transactionCalls.push({ sql, params });
        if (sql.includes('FROM equipo_catalogo')) {
          return {
            rows: [
              {
                id: 5,
                codigo: 'EQ-5',
                nombre: 'Microscopio',
                laboratorio: 'Lab. Ciencias',
                estado: equipmentState,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO solicitud_prestamo')) {
          if (failOnInsert) throw new Error('Database insert failed');
          return { rows: [{ id: 901, fecha_creacion: '2999-01-01T00:00:00Z' }] };
        }
        return { rows: [] };
      },
      release() {
        released = true;
      },
    },
  };
}

function createLoanLifecycleDatabase({
  initialLoanState = 'pendiente',
  initialEquipmentState = 'disponible',
  activeIncident = false,
  overlappingRequest = false,
  inventoryType = 'equipo_arka',
  inventoryIdentifierMatches = true,
  additionalInventory = [],
  initialFormatPayload = {},
  equipmentId = 5,
  inventoryId = 5005,
  initialExistence = [],
  hojaVidaEquipmentIds = [],
} = {}) {
  const events = [];
  let loanState = initialLoanState;
  let equipmentState = initialEquipmentState;
  let currentFormatPayload = initialFormatPayload;
  const inventoryExistences = initialExistence.map((item) => ({ ...item }));
  let releaseCount = 0;

  function requestRow(includeDeliveryFields = false) {
    return {
      id: 901,
      usuario_id: 22,
      equipo_id: equipmentId,
      inventario_id: inventoryId,
      laboratorio_ual_id: 743,
      tipo_inventario: inventoryType,
      formato_payload: currentFormatPayload,
      fecha_inicio: '2999-12-31T15:00:00Z',
      fecha_fin: '2999-12-31T16:00:00Z',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      estado: loanState,
      tipo_aprobacion: 'manual',
      firma_digital: 'Acepto el reglamento',
      equipo_codigo: 'EQ-5',
      equipo_nombre: 'Microscopio',
      laboratorio: 'Lab. Ciencias',
      facultad: 'Facultad de Ciencias',
      facultad_id: 1,
      ...(includeDeliveryFields
        ? {
            equipo_estado: equipmentState,
            incidencia_activa: activeIncident,
            entrega_id: 501,
            fecha_entrega: '2999-12-31T15:00:00Z',
            fecha_devolucion_esperada: '2999-12-31T16:00:00Z',
            condicion_entrega: 'Equipo en buen estado',
          }
        : {}),
    };
  }

  const queryImpl = async (sql) => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    events.push({ source: 'pool', sql: normalizedSql });

    if (normalizedSql.includes('from ( select documento from laboratorista')) {
      return {
        rows: [
          {
            facultades: [1],
            laboratorios: ['LAB. CIENCIAS'],
            ual_ids: [743],
          },
        ],
      };
    }
    if (normalizedSql.includes('from usuario u')) {
      return {
        rows: [
          {
            id: 22,
            documento: '20241001',
            nombre: 'Estudiante Demo',
            correo: 'estudiante@udistrital.edu.co',
            roles: ['estudiante'],
          },
        ],
      };
    }
    if (normalizedSql.includes('from usuario where id = $1')) {
      return {
        rows: [
          {
            id: 22,
            documento: '20241001',
            nombre: 'Estudiante Demo',
            correo: 'estudiante@udistrital.edu.co',
          },
        ],
      };
    }
    if (normalizedSql.includes('from solicitud_prestamo sp')) {
      return { rows: [requestRow(normalizedSql.includes('from incidencia i'))] };
    }
    if (
      normalizedSql.includes('from inventario i') &&
      normalizedSql.includes('i.laboratorio_ual_id = $1')
    ) {
      return { rows: additionalInventory };
    }
    return { rows: [] };
  };

  const transactionClient = {
    async query(sql, params = []) {
      const normalizedSql = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      events.push({ source: 'transaction', sql: normalizedSql, params });

      if (normalizedSql === 'begin' || normalizedSql === 'commit' || normalizedSql === 'rollback') {
        return { rows: [] };
      }
      if (
        normalizedSql.includes('from inventario i') &&
        normalizedSql.includes('i.laboratorio_ual_id = $2')
      ) {
        const selectedIds = (params[0] || []).map(Number);
        return {
          rows: additionalInventory.filter((item) =>
            selectedIds.includes(Number(item.inventario_id))
          ),
        };
      }
      if (normalizedSql.startsWith('select grado, unidad from inventario_existencia')) {
        const [selectedInventoryId, location] = params;
        const balance = inventoryExistences.find(
          (item) =>
            item.inventario_id === Number(selectedInventoryId) &&
            item.ubicacion === location &&
            item.cantidad >= 1
        );
        return { rows: balance ? [{ grado: balance.grado, unidad: balance.unidad }] : [] };
      }
      if (normalizedSql.startsWith('update inventario_existencia')) {
        const [selectedInventoryId, , location] = params;
        const balance = inventoryExistences.find(
          (item) =>
            item.inventario_id === Number(selectedInventoryId) &&
            item.ubicacion === location &&
            item.cantidad >= 1
        );
        if (!balance) return { rows: [] };
        balance.cantidad -= 1;
        return { rows: [{ cantidad: balance.cantidad }] };
      }
      if (normalizedSql.startsWith('insert into inventario_existencia')) {
        const [selectedInventoryId, grade, location, , unit] = params;
        const balance = inventoryExistences.find(
          (item) =>
            item.inventario_id === Number(selectedInventoryId) &&
            item.grado === grade &&
            item.ubicacion === location
        );
        if (balance) balance.cantidad += 1;
        else {
          inventoryExistences.push({
            inventario_id: Number(selectedInventoryId),
            grado: grade,
            ubicacion: location,
            cantidad: 1,
            unidad: unit,
          });
        }
        return { rows: [] };
      }
      if (
        normalizedSql.includes('from inventario inv') &&
        normalizedSql.includes('inventario_identificador')
      ) {
        return { rows: inventoryIdentifierMatches ? [{ id: Number(params[0]) }] : [] };
      }
      if (normalizedSql.includes('insert into hoja_vida_historial')) {
        return {
          rows: hojaVidaEquipmentIds.includes(Number(params[0])) ? [{ equipo_id: params[0] }] : [],
        };
      }
      if (normalizedSql.startsWith('select 1 from solicitud_prestamo')) {
        return { rows: overlappingRequest ? [{ exists: 1 }] : [] };
      }
      if (normalizedSql.includes('from solicitud_prestamo sp')) {
        return {
          rows: [requestRow(normalizedSql.includes('from incidencia i'))],
        };
      }
      if (normalizedSql.includes('update solicitud_prestamo')) {
        if (normalizedSql.includes("set estado = 'aprobado'")) loanState = 'aprobado';
        if (normalizedSql.includes("set estado = 'activo'")) loanState = 'activo';
        if (normalizedSql.includes("set estado = 'finalizado'")) loanState = 'finalizado';
        if (normalizedSql.includes('jsonb_set')) {
          currentFormatPayload = {
            ...currentFormatPayload,
            entrega_equipos_adicionales: JSON.parse(params[2]),
          };
        }
        return { rows: [{ id: 901 }] };
      }
      if (normalizedSql.includes('insert into entrega_equipo')) {
        return { rows: [{ id: 501, solicitud_prestamo_id: 901 }] };
      }
      if (normalizedSql.includes('update equipo')) {
        equipmentState = normalizedSql.includes("set estado = 'prestado'")
          ? 'prestado'
          : 'disponible';
        return { rows: [{ id: Number(params[0]) }] };
      }
      return { rows: [] };
    },
    release() {
      releaseCount += 1;
    },
  };

  return {
    events,
    getLoanState: () => loanState,
    getEquipmentState: () => equipmentState,
    getInventoryExistence: () => inventoryExistences,
    getFormatPayload: () => currentFormatPayload,
    getReleaseCount: () => releaseCount,
    queryImpl,
    transactionClient,
  };
}

test('prestamos reservation form loads visible sanctions count for the current student', async () => {
  const loaded = loadReservationApp();

  try {
    const response = await request(loaded.app).get('/solicitar');

    assert.equal(response.status, 200, response.body.message);
    assert.equal(response.body.view, 'home/prestamos/solicitudes/solicitar');
    assert.equal(response.body.locals.sancionesActivas, 2);
  } finally {
    loaded.restore();
  }
});

test('student with non-blocking sanctions can search, while receipt-blocking sanctions deny search', async () => {
  const allowed = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('bloqueos_recibo_pago')) {
        return { rows: [{ total: 2, bloqueos_recibo_pago: 0 }] };
      }
    },
  });

  try {
    const form = await request(allowed.app).get('/solicitar');
    assert.equal(form.status, 200);
    assert.equal(form.body.locals.sancionesActivas, 2);
    assert.equal(form.body.locals.bloqueoReciboPago, false);
    assert.equal(form.body.locals.esSolicitudQr, false);
  } finally {
    allowed.restore();
  }

  const blocked = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('bloqueos_recibo_pago')) {
        return { rows: [{ total: 1, bloqueos_recibo_pago: 1 }] };
      }
    },
  });

  try {
    const blockedPage = await request(blocked.app).get('/solicitar');
    assert.equal(blockedPage.status, 200);
    assert.equal(blockedPage.body.locals.bloqueoReciboPago, true);

    const faculties = await request(blocked.app).get('/api/facultades');
    assert.equal(faculties.status, 403);
    assert.equal(faculties.body.bloqueo_recibo_pago, true);

    const laboratories = await request(blocked.app).get(
      '/api/laboratorios/Facultad%20de%20Tecnologia'
    );
    assert.equal(laboratories.status, 403);
    assert.equal(laboratories.body.bloqueo_recibo_pago, true);

    const lookup = await request(blocked.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica'
    );
    assert.equal(lookup.status, 302);
    assert.match(lookup.headers.location, /No%20puedes%20buscar%20laboratorios/);
  } finally {
    blocked.restore();
  }
});

test('prestamos reservation lookup redirects when faculty or lab filters are missing', async () => {
  const loaded = loadReservationApp();

  try {
    const response = await request(loaded.app).get('/solicitar/consultar');

    assert.equal(response.status, 302);
    assert.match(
      response.headers.location,
      /Debes%20seleccionar%20una%20facultad%20y%20un%20laboratorio/
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos lists only activated faculty and laboratories for student requests', async () => {
  const activationQueries = [];
  const loaded = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('SELECT DISTINCT f.nombre AS facultad')) {
        activationQueries.push(sql);
        return { rows: [{ facultad: 'Facultad de Tecnologia' }] };
      }

      if (sql.includes('SELECT DISTINCT u.nombre AS laboratorio')) {
        activationQueries.push(sql);
        return { rows: [{ laboratorio: 'Laboratorio de Fisica' }] };
      }

      if (sql.includes('practica_libre_activa')) {
        activationQueries.push(sql);
        return {
          rows: [
            {
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: true,
              practica_libre_activa: false,
              practica_docente_activa: false,
            },
          ],
        };
      }
    },
  });

  try {
    const faculties = await request(loaded.app).get('/api/facultades');
    const laboratories = await request(loaded.app).get(
      '/api/laboratorios/Facultad%20de%20Tecnologia'
    );
    const options = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica'
    );

    assert.equal(faculties.status, 200);
    assert.deepEqual(faculties.body.facultades, [{ facultad: 'Facultad de Tecnologia' }]);
    assert.equal(laboratories.status, 200);
    assert.deepEqual(laboratories.body.laboratorios, [{ laboratorio: 'Laboratorio de Fisica' }]);
    assert.equal(options.status, 200);
    assert.equal(options.body.view, 'home/prestamos/solicitudes/solicitar-opciones');
    assert.deepEqual(
      options.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos']
    );
    assert.equal(activationQueries.length, 3);
    for (const sql of activationQueries) {
      assert.match(sql, /JOIN prestamo_activacion_laboratorio activacion/);
      assert.match(sql, /activacion\.estado_activacion = TRUE/);
    }
  } finally {
    loaded.restore();
  }
});

test('laboratory search shows the configured docent options after selection', async () => {
  const loaded = loadReservationApp({
    user: { tipo: 'docente', roles: ['docente'] },
    queryImpl: async (sql) => {
      if (sql.includes('practica_libre_activa')) {
        return {
          rows: [
            {
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: false,
              practica_libre_activa: true,
              practica_docente_activa: true,
            },
          ],
        };
      }
    },
  });

  try {
    const response = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica'
    );

    assert.equal(response.status, 200, response.body.message);
    assert.equal(response.body.view, 'home/prestamos/solicitudes/solicitar-opciones');
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos', 'Práctica libre', 'Práctica docente']
    );
    const images = response.body.locals.solicitudOpciones.map((opcion) => opcion.imagen);
    assert.deepEqual(images, [
      '/milab/public/img/prestamo-equipos.svg',
      '/milab/public/img/practica-libre.svg',
      '/milab/public/img/practica-docente.svg',
    ]);
    for (const image of images) {
      assert.match(
        fs.readFileSync(resolveRepoPath(`src/public/img/${image.split('/').pop()}`), 'utf8'),
        /<svg\b/
      );
    }
    assert.match(response.body.locals.solicitudOpciones[2].href, /tipo_practica=docente/);
  } finally {
    loaded.restore();
  }
});

test('QR loan request returns the student to the prestamos home with its configured options', async () => {
  const optionQueries = [];
  const loaded = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('bloqueos_recibo_pago')) {
        return { rows: [{ total: 1, bloqueos_recibo_pago: 1 }] };
      }

      if (sql.includes('practica_libre_activa')) {
        optionQueries.push(sql);
        return {
          rows: [
            {
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              practica_libre_activa: true,
            },
          ],
        };
      }
      if (sql.includes('SELECT u.ual_id')) {
        return { rows: [{ ual_id: 743 }] };
      }
      if (sql.includes('FROM prestamo_ual_configuracion')) {
        return {
          rows: [
            {
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: true,
            },
          ],
        };
      }
      if (sql.includes('FROM equipo_catalogo e')) {
        return { rows: [] };
      }
    },
  });

  try {
    const legacyQr = await request(loaded.app).get(
      '/solicitar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&origen=by_request&auto_consultar=1'
    );
    assert.equal(legacyQr.status, 302);
    assert.match(legacyQr.headers.location, /^\/milab\/prestamos\?/);

    const response = await request(loaded.app).get(
      '/?facultad=Facultad%20de%20Tecnolog%C3%ADa&laboratorio=Laboratorio%20de%20F%C3%ADsica&origen=by_request'
    );

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/prestamos/solicitudes/solicitar-opciones');
    assert.equal(response.body.locals.bloqueoReciboPago, true);
    assert.match(optionQueries[0], /TRANSLATE\(UPPER\(BTRIM\(u\.nombre\)\)/);
    assert.match(optionQueries[0], /TRANSLATE\(UPPER\(BTRIM\(f\.nombre\)\)/);
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos', 'Práctica libre']
    );
    assert.match(response.body.locals.solicitudOpciones[0].href, /solicitar\/consultar\?/);
    assert.match(response.body.locals.solicitudOpciones[0].href, /origen=by_request/);
    assert.match(response.body.locals.solicitudOpciones[1].href, /practicas\/solicitar\?/);

    const equipmentModes = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&origen=by_request'
    );
    assert.equal(equipmentModes.status, 200);
    assert.equal(equipmentModes.body.view, 'home/prestamos/solicitudes/solicitar-opciones');
    assert.equal(equipmentModes.body.locals.equiposModeSelection, true);
    assert.deepEqual(
      equipmentModes.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamo de equipos en clase', 'Préstamo de equipos interno', 'Préstamo de equipos externo']
    );
    assert.deepEqual(
      equipmentModes.body.locals.solicitudOpciones.map((opcion) => opcion.accion),
      ['Iniciar solicitud', 'Iniciar solicitud', 'Iniciar solicitud']
    );
    assert.deepEqual(
      equipmentModes.body.locals.solicitudOpciones.map((opcion) => opcion.imagen),
      [
        '/milab/public/img/prestamo-clase.svg',
        '/milab/public/img/prestamo-interno.svg',
        '/milab/public/img/prestamo-externo.svg',
      ]
    );
    for (const image of equipmentModes.body.locals.solicitudOpciones.map(
      (opcion) => opcion.imagen
    )) {
      assert.match(
        fs.readFileSync(resolveRepoPath(`src/public/img/${image.split('/').pop()}`), 'utf8'),
        /<svg\b/
      );
    }
    assert.match(equipmentModes.body.locals.solicitudOpciones[0].href, /tipo_prestamo=clase/);
    assert.match(equipmentModes.body.locals.solicitudOpciones[0].href, /ambito_prestamo=interno/);
    assert.match(equipmentModes.body.locals.solicitudOpciones[1].href, /ambito_prestamo=interno/);
    assert.match(equipmentModes.body.locals.solicitudOpciones[2].href, /ambito_prestamo=externo/);

    const classLoan = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&tipo_prestamo=clase&origen=by_request'
    );
    assert.equal(classLoan.status, 200);
    assert.equal(classLoan.body.locals.tipoPrestamoInicial, 'clase');
  } finally {
    loaded.restore();
  }
});

test('QR loan request hides practice cards when their schedules are not enabled', async () => {
  const loaded = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('practica_libre_activa')) {
        return {
          rows: [
            {
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              practica_libre_activa: false,
            },
          ],
        };
      }
    },
  });

  try {
    const response = await request(loaded.app).get(
      '/?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&origen=by_request'
    );

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos']
    );
  } finally {
    loaded.restore();
  }
});

test('equipment loan choices follow the UAL configuration', async () => {
  const loaded = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('SELECT u.ual_id')) {
        return { rows: [{ ual_id: 743 }] };
      }
      if (sql.includes('FROM prestamo_ual_configuracion')) {
        return {
          rows: [
            {
              prestamo_equipos_clase: false,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: false,
            },
          ],
        };
      }
      return { rows: [] };
    },
  });

  try {
    const response = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&origen=by_request'
    );

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamo de equipos interno']
    );
    assert.match(response.body.locals.solicitudOpciones[0].href, /ambito_prestamo=interno/);
  } finally {
    loaded.restore();
  }
});

test('a class-only UAL still exposes the equipment loan path', async () => {
  const ualConfiguration = {
    prestamo_equipos_clase: true,
    prestamo_equipos_interno: false,
    prestamo_equipos_externo: false,
  };
  const loaded = loadReservationApp({
    queryImpl: async (sql) => {
      if (sql.includes('FROM usuario u')) {
        return { rows: [{ id: 22, roles: ['estudiante'] }] };
      }
      if (sql.includes('practica_libre_activa')) {
        return {
          rows: [
            {
              ual_id: 743,
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              ...ualConfiguration,
              practica_libre_activa: false,
              practica_docente_activa: false,
            },
          ],
        };
      }
      if (sql.includes('SELECT u.ual_id')) {
        return { rows: [{ ual_id: 743 }] };
      }
      if (sql.includes('FROM prestamo_ual_configuracion')) {
        return { rows: [ualConfiguration] };
      }
      return { rows: [] };
    },
  });

  try {
    const activities = await request(loaded.app).get('/?ual=UAL-3F&origen=by_request');
    assert.deepEqual(
      activities.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos']
    );

    const modes = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&origen=by_request'
    );
    assert.deepEqual(
      modes.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamo de equipos en clase']
    );
  } finally {
    loaded.restore();
  }
});

test('selected internal equipment mode filters the list to equipment usable inside the university', async () => {
  const equipmentQueries = [];
  const loaded = loadReservationApp({
    queryImpl: async (sql, params) => {
      if (sql.includes('SELECT u.ual_id')) {
        return { rows: [{ ual_id: 743 }] };
      }
      if (sql.includes('FROM prestamo_ual_configuracion')) {
        return {
          rows: [
            {
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: true,
            },
          ],
        };
      }
      if (sql.includes('FROM equipo_catalogo e')) {
        equipmentQueries.push({ sql, params });
        return {
          rows: [
            { id: 1, ubicacion_prestamo: { dentro: true, fuera: true } },
            { id: 2, ubicacion_prestamo: { dentro: false, fuera: true } },
          ],
        };
      }
      return { rows: [] };
    },
  });

  try {
    const response = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&tipo_prestamo=libre&ambito_prestamo=interno&origen=by_request'
    );

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.locals.equipos.map((equipo) => equipo.id),
      [1]
    );
    assert.equal(response.body.locals.ambitoPrestamoInicial, 'interno');
    assert.match(equipmentQueries[0].sql, /u\.ual_id = \$1::integer/);
    assert.match(equipmentQueries[0].sql, /i\.laboratorio_ual_id = u\.ual_id/);
    assert.match(equipmentQueries[0].sql, /i\.laboratorio_ual_id IS NULL/);
    assert.deepEqual(equipmentQueries[0].params, [743]);
  } finally {
    loaded.restore();
  }
});

test('external equipment mode preloads available ARKA equipment and complementary inventory', async () => {
  const queries = [];
  const loaded = loadReservationApp({
    queryImpl: async (sql) => {
      queries.push(sql);
      if (sql.includes('SELECT u.ual_id')) return { rows: [{ ual_id: 743 }] };
      if (sql.includes('FROM prestamo_ual_configuracion')) {
        return {
          rows: [
            {
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: true,
            },
          ],
        };
      }
      if (sql.includes('FROM equipo_catalogo e')) {
        return {
          rows: [
            {
              id: 8,
              inventario_id: 108,
              codigo: 'ARKA-8',
              nombre: 'Equipo ARKA externo',
              estado: 'disponible',
              ubicacion_prestamo: { dentro: true, fuera: true },
            },
            {
              id: 9,
              inventario_id: 109,
              codigo: 'ARKA-9',
              nombre: 'Equipo solo interno',
              estado: 'disponible',
              ubicacion_prestamo: { dentro: true, fuera: false },
            },
          ],
        };
      }
      if (
        sql.includes('FROM inventario i') &&
        sql.includes("i.tipo_inventario = 'complementario'")
      ) {
        return { rows: [{ id: 30, nombre: 'Cable HDMI', codigo: 'COMP-30' }] };
      }
      return { rows: [] };
    },
  });

  try {
    const response = await request(loaded.app).get(
      '/solicitar/consultar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&tipo_prestamo=libre&ambito_prestamo=externo&origen=by_request'
    );

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.locals.equipos.map((item) => item.codigo),
      ['ARKA-8']
    );
    assert.deepEqual(
      response.body.locals.complementarios.map((item) => item.codigo),
      ['COMP-30']
    );
    assert.match(
      queries.find((sql) => sql.includes('FROM equipo_catalogo e')),
      /i\.activo = TRUE/
    );
    assert.match(
      queries.find((sql) => sql.includes("i.tipo_inventario = 'complementario'")),
      /laboratorioLegacy/
    );
  } finally {
    loaded.restore();
  }
});

test('QR loan request identifies the active UAL by its stable alphanumeric code', async () => {
  const lookupQueries = [];
  const loaded = loadReservationApp({
    queryImpl: async (sql, params) => {
      if (sql.includes('practica_libre_activa')) {
        lookupQueries.push({ sql, params });
        return {
          rows: [
            {
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: false,
              practica_libre_activa: false,
            },
          ],
        };
      }
    },
  });

  try {
    const response = await request(loaded.app).get('/?ual=UAL-3F&origen=by_request');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/prestamos/solicitudes/solicitar-opciones');
    assert.equal(response.body.locals.laboratorioActivo, true);
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos']
    );
    assert.match(lookupQueries[0].sql, /u\.ual_id = \$3::integer/);
    assert.equal(lookupQueries[0].params[2], 123);
  } finally {
    loaded.restore();
  }
});

test('by-request options expose docente practice only to docente accounts', async () => {
  const loaded = loadReservationApp({
    user: { tipo: 'docente', roles: ['docente'] },
    queryImpl: async (sql) => {
      if (sql.includes('practica_libre_activa')) {
        return {
          rows: [
            {
              facultad: 'Facultad de Tecnologia',
              laboratorio: 'Laboratorio de Fisica',
              prestamo_equipos_clase: true,
              prestamo_equipos_interno: true,
              prestamo_equipos_externo: false,
              practica_libre_activa: false,
              practica_docente_activa: true,
            },
          ],
        };
      }
    },
  });

  try {
    const response = await request(loaded.app).get(
      '/solicitar?facultad=Facultad%20de%20Tecnologia&laboratorio=Laboratorio%20de%20Fisica&origen=by_request'
    );

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.titulo),
      ['Préstamos de equipos', 'Práctica docente']
    );
    assert.deepEqual(
      response.body.locals.solicitudOpciones.map((opcion) => opcion.imagen),
      ['/milab/public/img/prestamo-equipos.svg', '/milab/public/img/practica-docente.svg']
    );
    assert.match(response.body.locals.solicitudOpciones[1].href, /tipo_practica=docente/);
  } finally {
    loaded.restore();
  }
});

test('adding free-practice slots ignores inactive schedule rows', async () => {
  const statements = [];
  const transactionClient = {
    query: async (sql, params) => {
      statements.push({ sql, params });
      if (sql.includes('SELECT fecha, dia_semana, hora_inicio, hora_fin')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const loaded = loadReservationApp({
    user: { tipo: 'admin', roles: ['admin'] },
    transactionClient,
    queryImpl: async (sql) => {
      if (sql.includes('FROM sala s')) {
        return {
          rows: [
            {
              id: 10,
              ual_id: 743,
              nombre: 'Sala de prueba',
              permite_practica_libre: true,
              activo: true,
            },
          ],
        };
      }
    },
  });

  try {
    const response = await request(loaded.app)
      .post('/salas/10/horarios/libres')
      .send({ slots: ['2030-10-01|08:00|09:00'], modalidad_libre: 'invalid' });

    assert.equal(response.status, 200, response.body.message);
    assert.equal(response.body.success, true);
    const existingSchedulesQuery = statements.find(({ sql }) =>
      sql.includes('SELECT fecha, dia_semana, hora_inicio, hora_fin')
    );
    assert.match(existingSchedulesQuery.sql, /AND activo = TRUE/);
    const insertedSchedule = statements.find(({ sql }) => sql.includes('INSERT INTO horario_sala'));
    assert.equal(insertedSchedule.params[7], null);
  } finally {
    loaded.restore();
  }
});

test('prestamos creates an available equipment reservation transactionally', async () => {
  const database = createLoanReservationDatabase();
  const liveEvents = captureLiveRequestEvents(4);
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.en_cola, false);
    assert.equal(response.body.solicitud.id, 901);
    assert.equal(database.transactionCalls[0].sql, 'BEGIN');
    assert.ok(
      database.transactionCalls.some(({ sql }) => sql.includes('INSERT INTO solicitud_prestamo'))
    );
    const insertRequest = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO solicitud_prestamo')
    );
    assert.match(insertRequest.sql, /ambito_prestamo/);
    assert.ok(insertRequest.params.includes('interno'));
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.isReleased(), true);
    assert.ok(database.poolCalls.some((sql) => sql.includes('FROM horario_equipo')));
    assert.match(liveEvents.chunks[0], /"key":"prestamo:901"/);
  } finally {
    loaded.restore();
    liveEvents.unsubscribe();
  }
});

test('prestamos rejects new reservations when the equipment is already loaned', async () => {
  const database = createLoanReservationDatabase({ equipmentState: 'prestado' });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 409);
    assert.match(response.body.message, /no está disponible/i);
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('class loan request groups equipment and complementary references under one reservation code', async () => {
  const now = new Date();
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const tomorrow = new Date(`${dateParts}T12:00:00-05:00`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const classDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(tomorrow);
  const startTime = '18:00';
  const [startHour, startMinute] = startTime.split(':').map(Number);
  const firstBlockEndMinutes = startHour * 60 + startMinute + 60;
  const endTotalMinutes = startHour * 60 + startMinute + 120;
  const firstBlockEnd = `${String(Math.floor(firstBlockEndMinutes / 60)).padStart(2, '0')}:${String(firstBlockEndMinutes % 60).padStart(2, '0')}`;
  const endTime = `${String(Math.floor(endTotalMinutes / 60)).padStart(2, '0')}:${String(endTotalMinutes % 60).padStart(2, '0')}`;
  const equipment = (id) => ({
    id,
    codigo: `EQ-${id}`,
    nombre: `Equipo ${id}`,
    laboratorio: 'Lab. Ciencias',
    facultad: 'Facultad Demo',
    estado: 'disponible',
    ubicacion_prestamo: { dentro: true, fuera: false },
    ual_id: 77,
  });
  const equipments = [equipment(5), equipment(6)];
  const poolCalls = [];
  const transactionCalls = [];
  let nextRequestId = 901;
  const queryImpl = async (sql, params = []) => {
    poolCalls.push({ sql, params });
    if (sql.includes('FROM usuario u')) {
      return {
        rows: [
          {
            id: 22,
            documento: '20241001',
            nombre: 'Estudiante Demo',
            correo: 'estudiante@udistrital.edu.co',
            roles: ['estudiante'],
          },
        ],
      };
    }
    if (sql.includes('FROM multa')) return { rows: [{ total: 0 }] };
    if (sql.includes('FROM ual u') && sql.includes('WHERE u.ual_id = $1')) {
      return {
        rows: [
          { ual_id: Number(params[0]), laboratorio: 'Lab. Ciencias', facultad: 'Facultad Demo' },
        ],
      };
    }
    if (sql.includes('FROM equipo_catalogo') && sql.includes('WHERE id = $1')) {
      return { rows: [equipment(Number(params[0]))] };
    }
    if (sql.includes('FROM prestamo_ual_configuracion')) {
      return {
        rows: [
          {
            ual_id: 77,
            prestamo_equipos_clase: true,
            prestamo_equipos_interno: true,
            prestamo_equipos_externo: true,
            max_minutos_solicitud_despues_inicio: 15,
            minutos_antes_fin_segundo_bloque: 15,
          },
        ],
      };
    }
    if (sql.includes('FROM horario_equipo')) {
      return {
        rows:
          Number(params[0]) === 6
            ? [
                { fecha: classDate, hora_inicio: startTime, hora_fin: firstBlockEnd, activo: true },
                { fecha: classDate, hora_inicio: firstBlockEnd, hora_fin: endTime, activo: true },
              ]
            : [],
      };
    }
    if (sql.includes('SELECT fecha_inicio, fecha_fin, estado')) return { rows: [] };
    if (sql.includes('information_schema.columns')) {
      return { rows: [{ column_name: 'asignatura' }, { column_name: 'docente' }] };
    }
    if (sql.includes('FROM horario_sala hs')) {
      return {
        rows: [
          {
            id: 44,
            sala_id: 10,
            sala_nombre: 'Sala 1',
            fecha_clase: classDate,
            hora_inicio: startTime,
            hora_fin: firstBlockEnd,
            asignatura: 'Física',
            docente: 'Docente Demo',
          },
          {
            id: 45,
            sala_id: 10,
            sala_nombre: 'Sala 1',
            fecha_clase: classDate,
            hora_inicio: firstBlockEnd,
            hora_fin: endTime,
            asignatura: 'Física',
            docente: 'Docente Demo',
          },
        ],
      };
    }
    if (sql.includes('FROM mantenimiento')) return { rows: [] };
    if (sql.includes('SELECT id, inventario_id') && sql.includes('FROM equipo_catalogo')) {
      return {
        rows: [
          { id: 5, inventario_id: 105 },
          { id: 6, inventario_id: 106 },
        ],
      };
    }
    if (sql.includes('FROM inventario i')) {
      return { rows: [{ id: 30, nombre: 'Cable HDMI', codigo: 'INV-30' }] };
    }
    if (sql.includes('FROM festivo_colombia')) return { rows: [] };
    if (sql.includes('FROM parametrizacion')) return { rows: [{ max_horas_mes_prestamos: 0 }] };
    if (sql.includes('SUM(EXTRACT(EPOCH') && sql.includes('FROM solicitud_prestamo')) {
      return { rows: [{ horas: 0 }] };
    }
    return undefined;
  };
  const transactionClient = {
    async query(sql, params = []) {
      transactionCalls.push({ sql, params });
      if (sql.includes('FROM equipo_catalogo') && sql.includes('ANY($1::int[])')) {
        return { rows: equipments };
      }
      if (sql.includes('INSERT INTO solicitud_prestamo')) {
        return { rows: [{ id: nextRequestId++, fecha_creacion: new Date().toISOString() }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const loaded = loadReservationApp({
    queryImpl,
    transactionClient,
    user: { tipo: 'estudiante', roles: ['estudiante'] },
  });

  try {
    const response = await request(loaded.app)
      .post('/solicitudes/crear')
      .send({
        tipo_prestamo: 'clase',
        equipoId: '5',
        equipoIds: ['5', '6'],
        inventarioComplementarioIds: ['30'],
        horarioSalaId: '44',
        ambito_prestamo: 'interno',
        fechaInicio: `${classDate}T${startTime}`,
        fechaFin: `${classDate}T${endTime}`,
        justificacion: 'Práctica de laboratorio de ciencias',
        categoria_practica: 'academica',
        firma_digital: 'firma de prueba',
        acepta_reglamento: true,
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.match(response.body.codigo_reserva, /^MILAB-[A-F0-9]{8}-[A-F0-9]{3}$/);
    assert.equal(response.body.elementos_solicitados.equipos.length, 2);
    assert.equal(response.body.elementos_solicitados.complementarios[0].nombre, 'Cable HDMI');
    assert.deepEqual(response.body.elementos_solicitados.clase.horarioSalaIds, [44, 45]);
    assert.equal(response.body.elementos_solicitados.clase.horaInicio, startTime);
    assert.equal(response.body.elementos_solicitados.clase.horaFin, endTime);
    const classScheduleQuery = poolCalls.find(({ sql }) => sql.includes('FROM horario_sala hs'));
    assert.ok(classScheduleQuery.sql.includes('generate_series'));
    const rangeDays =
      (new Date(`${classScheduleQuery.params[2]}T00:00:00Z`) -
        new Date(`${classScheduleQuery.params[1]}T00:00:00Z`)) /
      (24 * 60 * 60 * 1000);
    assert.equal(rangeDays, 13);
    const inserts = transactionCalls.filter(({ sql }) =>
      sql.includes('INSERT INTO solicitud_prestamo')
    );
    assert.equal(inserts.length, 2);
    assert.ok(inserts.every(({ sql }) => sql.includes('formato_payload')));
    assert.ok(inserts.every(({ params }) => params.includes('pendiente')));
    const persistedClass = JSON.parse(inserts[0].params[11]).solicitudGrupo.clase;
    assert.deepEqual(persistedClass.horarioSalaIds, [44, 45]);
    assert.equal(persistedClass.horaInicio, startTime);
    assert.equal(persistedClass.horaFin, endTime);
    assert.equal(transactionCalls.at(-1).sql, 'COMMIT');
  } finally {
    loaded.restore();
  }
});

async function assertGroupedDeferredLoanRequest(
  ambito,
  includeExternalContact = true,
  externalContactEmail = 'estudiante.personal@example.com',
  selectedEquipmentIds = ['5', '6']
) {
  const date = '2999-12-31';
  const equipment = (id) => ({
    id,
    codigo: `EQ-${id}`,
    nombre: `Equipo ${id}`,
    inventario_id: 100 + id,
    laboratorio: 'Lab. Ciencias',
    facultad: 'Facultad Demo',
    estado: 'disponible',
    ubicacion_prestamo: { dentro: ambito === 'interno', fuera: ambito === 'externo' },
    ual_id: 77,
  });
  const transactionCalls = [];
  let nextRequestId = 950;
  const queryImpl = async (sql, params = []) => {
    if (sql.includes('FROM usuario u')) {
      return {
        rows: [
          {
            id: 22,
            documento: '20241001',
            nombre: 'Estudiante Demo',
            correo: 'estudiante@udistrital.edu.co',
            roles: ['estudiante'],
          },
        ],
      };
    }
    if (sql.includes('FROM multa')) return { rows: [{ total: 0 }] };
    if (sql.includes('FROM ual u') && sql.includes('WHERE u.ual_id = $1')) {
      return {
        rows: [
          { ual_id: Number(params[0]), laboratorio: 'Lab. Ciencias', facultad: 'Facultad Demo' },
        ],
      };
    }
    if (sql.includes('FROM equipo_catalogo') && sql.includes('WHERE id = $1')) {
      return { rows: [equipment(Number(params[0]))] };
    }
    if (sql.includes('FROM prestamo_ual_configuracion')) {
      return {
        rows: [
          {
            ual_id: 77,
            prestamo_equipos_clase: true,
            prestamo_equipos_interno: true,
            prestamo_equipos_externo: true,
            max_minutos_solicitud_despues_inicio: 15,
            minutos_antes_fin_segundo_bloque: 15,
          },
        ],
      };
    }
    if (sql.includes('FROM horario_equipo')) {
      return {
        rows: [
          {
            fecha: date,
            hora_inicio: '10:00',
            hora_fin: '11:00',
            activo: true,
          },
        ],
      };
    }
    if (sql.includes('SELECT fecha_inicio, fecha_fin, estado')) return { rows: [] };
    if (sql.includes('FROM mantenimiento')) return { rows: [] };
    if (sql.includes('FROM festivo_colombia')) return { rows: [] };
    if (sql.includes('SELECT id, inventario_id') && sql.includes('FROM equipo_catalogo')) {
      return {
        rows: [
          { id: 5, inventario_id: 105 },
          { id: 6, inventario_id: 106 },
        ],
      };
    }
    if (sql.includes('FROM inventario i')) {
      return {
        rows: [
          {
            id: 30,
            nombre: 'Cable HDMI',
            codigo: 'INV-30',
            modo_control: 'individual',
            cantidad_disponible: 1,
          },
        ],
      };
    }
    if (sql.includes('FROM parametrizacion')) return { rows: [{ max_horas_mes_prestamos: 0 }] };
    if (sql.includes('SUM(EXTRACT(EPOCH') && sql.includes('FROM solicitud_prestamo')) {
      return { rows: [{ horas: 0 }] };
    }
    return undefined;
  };
  const transactionClient = {
    async query(sql, params = []) {
      transactionCalls.push({ sql, params });
      if (sql.includes('FROM equipo_catalogo') && sql.includes('ANY($1::int[])')) {
        return { rows: selectedEquipmentIds.map((id) => equipment(Number(id))) };
      }
      if (sql.includes('INSERT INTO solicitud_prestamo')) {
        return { rows: [{ id: nextRequestId++, fecha_creacion: new Date().toISOString() }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const loaded = loadReservationApp({
    queryImpl,
    transactionClient,
    user: { tipo: 'estudiante', roles: ['estudiante'] },
  });

  try {
    const response = await request(loaded.app)
      .post('/solicitudes/crear')
      .send({
        tipo_prestamo: 'libre',
        solicitudAgrupada: true,
        ualId: '77',
        equipoId: selectedEquipmentIds[0] || '',
        equipoIds: selectedEquipmentIds,
        inventarioComplementarioIds: ['30'],
        ambito_prestamo: ambito,
        justificacion: `Práctica ${ambito} de laboratorio de ciencias`,
        categoria_practica: 'academica',
        firma_digital: 'firma de prueba',
        acepta_reglamento: true,
        ...(ambito === 'externo' && includeExternalContact
          ? {
              contacto_externo: {
                correo_personal: externalContactEmail,
                direccion: 'Calle 10 # 20-30',
                barrio: 'Centro',
                celular: '+57 3001234567',
              },
            }
          : {}),
      });

    if (
      ambito === 'externo' &&
      (!includeExternalContact || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(externalContactEmail))
    ) {
      assert.equal(response.status, 400);
      assert.match(response.body.message, /correo personal válido.*dirección.*barrio.*celular/i);
      assert.equal(transactionCalls.length, 0);
      return;
    }

    assert.equal(response.status, 200, response.body.message);
    assert.equal(response.body.success, true);
    assert.equal(response.body.elementos_solicitados.tipo, ambito);
    assert.equal(response.body.elementos_solicitados.equipos.length, selectedEquipmentIds.length);
    assert.equal(response.body.elementos_solicitados.complementarios[0].nombre, 'Cable HDMI');
    assert.deepEqual(response.body.elementos_solicitados.horario, {
      pendienteAsignacion: true,
    });
    assert.match(response.body.message, /pendiente de asignación de horario/i);
    const inserts = transactionCalls.filter(({ sql }) =>
      sql.includes('INSERT INTO solicitud_prestamo')
    );
    assert.equal(inserts.length, Math.max(selectedEquipmentIds.length, 1));
    assert.ok(inserts.every(({ sql }) => sql.includes('formato_payload')));
    assert.ok(inserts.every(({ params }) => params.includes('pendiente')));
    assert.equal(JSON.parse(inserts[0].params[11]).solicitudGrupo.tipo, ambito);
    if (ambito === 'externo') {
      assert.deepEqual(JSON.parse(inserts[0].params[11]).solicitudGrupo.contactoExterno, {
        correoPersonal: 'estudiante.personal@example.com',
        direccion: 'Calle 10 # 20-30',
        barrio: 'Centro',
        celular: '+57 3001234567',
      });
    }
    assert.equal(inserts[0].params[2].getUTCFullYear(), 9999);
    assert.equal(transactionCalls.at(-1).sql, 'COMMIT');
  } finally {
    loaded.restore();
  }
}

test('internal equipment loan groups selected items under one pending reservation', async () => {
  await assertGroupedDeferredLoanRequest('interno');
});

test('external equipment loan groups selected items under one pending reservation', async () => {
  await assertGroupedDeferredLoanRequest('externo');
});

test('external equipment loan requires personal contact details', async () => {
  await assertGroupedDeferredLoanRequest('externo', false);
});

test('external equipment loan rejects an invalid personal email', async () => {
  await assertGroupedDeferredLoanRequest('externo', true, 'not-an-email');
});

test('complementary-only internal loan creates a pending grouped request', async () => {
  await assertGroupedDeferredLoanRequest('interno', true, undefined, []);
});

async function assertDeferredScheduleApproval(
  ambito,
  complementaryOnly = false,
  availableQuantity = 1
) {
  const group = {
    id: 'group-internal-1',
    codigo: 'MILAB-GROUP1',
    tipo: ambito,
    horario: { pendienteAsignacion: true },
    ualId: 77,
    laboratorio: 'Lab. Ciencias',
    facultad: 'Facultad Demo',
    equipos: complementaryOnly
      ? []
      : [
          { id: 5, nombre: 'Equipo 5' },
          { id: 6, nombre: 'Equipo 6' },
        ],
    complementarios: complementaryOnly
      ? [{ id: 30, nombre: 'Cable HDMI', modoControl: 'cantidad', cantidad: 1 }]
      : [],
    reglamentoAceptado: true,
  };
  const pendingRequest = (id, equipmentId) => ({
    id,
    usuario_id: 22,
    equipo_id: equipmentId,
    laboratorio_ual_id: 77,
    fecha_inicio: '9999-12-31T05:00:00.000Z',
    fecha_fin: '9999-12-31T05:01:00.000Z',
    justificacion_academica: '[modo:libre] Practica interna de laboratorio de ciencias',
    categoria_practica: 'academica',
    firma_digital: 'firma de prueba',
    estado: 'pendiente',
    formato_payload: { solicitudGrupo: group },
    equipo_nombre: `Equipo ${equipmentId}`,
    equipo_codigo: `EQ-${equipmentId}`,
    facultad: 'Facultad Demo',
    laboratorio: 'Lab. Ciencias',
  });
  const poolCalls = [];
  const transactionCalls = [];
  const queryImpl = async (sql, params = []) => {
    poolCalls.push({ sql, params });
    const normalizedSql = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (normalizedSql.includes('from ( select documento from laboratorista')) {
      return { rows: [{ facultades: [1], laboratorios: ['LAB. CIENCIAS'], ual_ids: [77] }] };
    }
    if (normalizedSql.includes('from usuario where id = $1')) {
      return {
        rows: [
          {
            id: 22,
            documento: '20241001',
            nombre: 'Estudiante Demo',
            correo: 'estudiante@udistrital.edu.co',
          },
        ],
      };
    }
    if (normalizedSql.includes('from equipo_catalogo') && normalizedSql.includes('where id = $1')) {
      return {
        rows: [
          {
            id: Number(params[0]),
            codigo: `EQ-${params[0]}`,
            nombre: `Equipo ${params[0]}`,
            laboratorio: 'Lab. Ciencias',
            estado: 'disponible',
            ubicacion_prestamo: { dentro: ambito === 'interno', fuera: ambito === 'externo' },
            ual_id: 77,
          },
        ],
      };
    }
    if (normalizedSql.includes('from prestamo_ual_configuracion')) {
      return {
        rows: [
          {
            ual_id: 77,
            prestamo_equipos_interno: true,
            prestamo_equipos_externo: true,
            prestamo_equipos_clase: true,
            max_minutos_solicitud_despues_inicio: 15,
            minutos_antes_fin_segundo_bloque: 15,
          },
        ],
      };
    }
    if (normalizedSql.includes('from horario_equipo')) {
      return {
        rows: [{ fecha: '2999-12-31', hora_inicio: '10:00', hora_fin: '11:00', activo: true }],
      };
    }
    if (normalizedSql.includes('select fecha_inicio, fecha_fin, estado')) return { rows: [] };
    if (normalizedSql.includes('from mantenimiento')) return { rows: [] };
    if (normalizedSql.includes('from festivo_colombia')) return { rows: [] };
    if (
      normalizedSql.includes('from inventario i') &&
      normalizedSql.includes('unidades_reservadas')
    ) {
      return {
        rows: [
          {
            id: 30,
            modo_control: 'cantidad',
            cantidad_disponible: availableQuantity,
            unidades_reservadas: 0,
          },
        ],
      };
    }
    return undefined;
  };
  const transactionClient = {
    async query(sql, params = []) {
      transactionCalls.push({ sql, params });
      if (sql.includes('WHERE sp.id = $1')) return { rows: [pendingRequest(901, 5)] };
      if (sql.includes('FOR UPDATE OF sp')) {
        return complementaryOnly
          ? { rows: [pendingRequest(901, null)] }
          : { rows: [pendingRequest(901, 5), pendingRequest(902, 6)] };
      }
      if (sql.includes('unidades_reservadas')) {
        return {
          rows: [
            {
              id: 30,
              modo_control: 'cantidad',
              cantidad_disponible: availableQuantity,
              unidades_reservadas: 0,
            },
          ],
        };
      }
      if (sql.includes('SELECT 1') && sql.includes('FROM solicitud_prestamo')) {
        return { rows: [] };
      }
      if (sql.includes('UPDATE solicitud_prestamo')) {
        return complementaryOnly ? { rows: [{ id: 901 }] } : { rows: [{ id: 901 }, { id: 902 }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const loaded = loadReservationApp({
    queryImpl,
    transactionClient,
    user: { tipo: 'laboratorista', roles: ['laboratorista'], documento: 'lab-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/gestion-solicitudes/901/aprobar')
      .send({ fechaInicio: '2999-12-31T10:00', fechaFin: '2999-12-31T11:00' });

    if (complementaryOnly && availableQuantity < 1) {
      assert.equal(response.status, 409);
      assert.match(response.body.message, /elementos complementarios ya no están disponibles/i);
      assert.equal(
        transactionCalls.some(({ sql }) => sql.includes('UPDATE solicitud_prestamo')),
        false
      );
      return;
    }

    assert.equal(response.status, 200, response.body.message);
    assert.match(response.body.message, /horario asignado/i);
    const groupUpdate = transactionCalls.find(({ sql }) =>
      sql.includes('UPDATE solicitud_prestamo')
    );
    assert.ok(groupUpdate);
    assert.equal(groupUpdate.params[2].getUTCFullYear(), 2999);
    assert.deepEqual(JSON.parse(groupUpdate.params[4]), {
      fecha: '2999-12-31',
      horaInicio: '10:00',
      horaFin: '11:00',
    });
    const overlapCheck = transactionCalls.find(({ sql }) => sql.includes('SELECT 1'));
    assert.equal(overlapCheck.params[2].getUTCFullYear(), 2999);
    if (!complementaryOnly) {
      assert.ok(poolCalls.some(({ sql }) => sql.includes('FROM horario_equipo')));
    }
  } finally {
    loaded.restore();
  }
}

test('laboratorista assigns a common available schedule when approving an internal group', async () => {
  await assertDeferredScheduleApproval('interno');
});

test('laboratorista assigns a common available schedule when approving an external group', async () => {
  await assertDeferredScheduleApproval('externo');
});

test('laboratorista approves a complementary-only loan when one unit is available', async () => {
  await assertDeferredScheduleApproval('interno', true);
});

test('laboratorista cannot approve a complementary-only loan without available units', async () => {
  await assertDeferredScheduleApproval('interno', true, 0);
});

test('prestamos rolls back a reservation when its database insert fails', async () => {
  const database = createLoanReservationDatabase({ failOnInsert: true });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 500);
    assert.equal(response.body.success, false);
    assert.equal(database.transactionCalls[0].sql, 'BEGIN');
    assert.ok(
      database.transactionCalls.some(({ sql }) => sql.includes('ROLLBACK')),
      'a failed insert rolls back the request transaction'
    );
    assert.ok(!database.transactionCalls.some(({ sql }) => sql.includes('COMMIT')));
    assert.equal(database.isReleased(), true);
  } finally {
    loaded.restore();
  }
});

test('prestamos queues a reservation when the selected equipment slot is occupied', async () => {
  const database = createLoanReservationDatabase({ slotBusy: true });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.en_cola, true);
    assert.match(response.body.message, /cola de espera/i);
    assert.ok(
      database.transactionCalls.some(({ sql }) => sql.includes('INSERT INTO cola_solicitud'))
    );
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.isReleased(), true);
  } finally {
    loaded.restore();
  }
});

test('prestamos completes the approval, delivery, and return lifecycle transactionally', async () => {
  const database = createLoanLifecycleDatabase();
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'laboratorista', roles: ['laboratorista'], documento: 'lab-1' },
  });

  try {
    const approval = await request(loaded.app).post('/gestion-solicitudes/901/aprobar').send({});
    assert.equal(approval.status, 200);
    assert.equal(approval.body.success, true);
    assert.equal(database.getLoanState(), 'aprobado');

    const delivery = await request(loaded.app).post('/entrega-equipos/901/marcar-prestado').send({
      condicion_entrega: 'Equipo entregado en buen estado',
      identificador_inventario: '5005',
    });
    assert.equal(delivery.status, 200);
    assert.equal(delivery.body.success, true);
    assert.equal(database.getLoanState(), 'activo');
    assert.equal(database.getEquipmentState(), 'prestado');
    const deliveryRequestUpdate = database.events.find(
      ({ source, sql }) =>
        source === 'transaction' &&
        sql.includes('update solicitud_prestamo') &&
        sql.includes('jsonb_set')
    );
    assert.ok(deliveryRequestUpdate);
    assert.equal(JSON.parse(deliveryRequestUpdate.params[1]).valor, '5005');
    const deliveryLookup = database.events.find(
      ({ source, sql }) =>
        source === 'transaction' &&
        sql.includes('from solicitud_prestamo sp') &&
        sql.includes('ee.fecha_entrega')
    );
    assert.ok(deliveryLookup);
    assert.match(deliveryLookup.sql, /sp\.formato_payload->'solicitudgrupo'->>'laboratorio'/);
    assert.doesNotMatch(deliveryLookup.sql, /\brp\.laboratorio\b/);

    const returned = await request(loaded.app)
      .post('/entrega-equipos/901/recibir')
      .send({
        condicion_devolucion: 'Equipo recibido en buen estado',
        lista_componentes: ['Cable de poder', 'Manual'],
      });
    assert.equal(returned.status, 200, returned.body.message);
    assert.equal(returned.body.success, true);
    assert.equal(database.getLoanState(), 'finalizado');
    assert.equal(database.getEquipmentState(), 'disponible');
    const returnDeliveryInsert = database.events.find(
      ({ source, sql }) =>
        source === 'transaction' &&
        sql.includes('insert into entrega_equipo') &&
        sql.includes('fecha_devolucion_real')
    );
    assert.ok(returnDeliveryInsert);
    assert.match(returnDeliveryInsert.sql, /firma_digital/);
    assert.equal(returnDeliveryInsert.params[6], 'Acepto el reglamento');

    const transactions = database.events
      .filter(
        ({ source, sql }) => source === 'transaction' && (sql === 'begin' || sql === 'commit')
      )
      .map(({ sql }) => sql);
    assert.deepEqual(transactions, ['begin', 'commit', 'begin', 'commit', 'begin', 'commit']);
    assert.equal(database.getReleaseCount(), 3);
  } finally {
    loaded.restore();
  }
});

test('complementary-only loans move one quantity unit to circulation and restore it on return', async () => {
  const group = {
    id: 'group-complementary-only',
    codigo: 'MILAB-COMPONLY',
    tipo: 'interno',
    ualId: 743,
    laboratorio: 'Lab. Ciencias',
    facultad: 'Facultad de Ciencias',
    equipos: [],
    complementarios: [{ id: 6006, nombre: 'Cable HDMI', modoControl: 'cantidad', cantidad: 1 }],
    horario: { fecha: '2999-12-31', horaInicio: '10:00', horaFin: '11:00' },
  };
  const database = createLoanLifecycleDatabase({
    initialLoanState: 'aprobado',
    equipmentId: null,
    inventoryId: null,
    inventoryType: 'complementario',
    initialFormatPayload: { solicitudGrupo: group },
    additionalInventory: [
      {
        inventario_id: 6006,
        nombre: 'Cable HDMI',
        tipo_inventario: 'complementario',
        modo_control: 'cantidad',
        equipo_id: null,
        equipo_estado: null,
      },
    ],
    initialExistence: [
      {
        inventario_id: 6006,
        grado: 'NA',
        ubicacion: 'EXISTENCIA',
        cantidad: 2,
        unidad: 'unidad',
      },
    ],
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'laboratorista', roles: ['laboratorista'], documento: 'lab-1' },
  });

  try {
    const delivery = await request(loaded.app)
      .post('/entrega-equipos/901/marcar-prestado')
      .send({ condicion_entrega: 'Elemento entregado en buen estado' });

    assert.equal(delivery.status, 200);
    assert.equal(database.getLoanState(), 'activo');
    assert.deepEqual(
      database.getFormatPayload().entrega_equipos_adicionales[0].existencia_movimiento,
      { grado: 'NA', unidad: 'unidad' }
    );
    assert.deepEqual(
      database.getInventoryExistence().map(({ ubicacion, cantidad }) => ({ ubicacion, cantidad })),
      [
        { ubicacion: 'EXISTENCIA', cantidad: 1 },
        { ubicacion: 'CIRCULACION', cantidad: 1 },
      ]
    );

    const returned = await request(loaded.app).post('/entrega-equipos/901/recibir').send({
      condicion_devolucion: 'Elemento recibido en buen estado',
      lista_componentes: [],
    });

    assert.equal(returned.status, 200, returned.body.message);
    assert.equal(database.getLoanState(), 'finalizado');
    assert.deepEqual(
      database.getInventoryExistence().map(({ ubicacion, cantidad }) => ({ ubicacion, cantidad })),
      [
        { ubicacion: 'EXISTENCIA', cantidad: 2 },
        { ubicacion: 'CIRCULACION', cantidad: 0 },
      ]
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos requires a matching inventory identifier before delivering official equipment', async () => {
  const missingIdentifierDatabase = createLoanLifecycleDatabase({
    initialLoanState: 'aprobado',
  });
  const missingIdentifierApp = loadReservationApp({
    queryImpl: missingIdentifierDatabase.queryImpl,
    transactionClient: missingIdentifierDatabase.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(missingIdentifierApp.app)
      .post('/entrega-equipos/901/marcar-prestado')
      .send({ condicion_entrega: 'Equipo entregado en buen estado' });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /obligatorio/i);
    assert.equal(missingIdentifierDatabase.getLoanState(), 'aprobado');
  } finally {
    missingIdentifierApp.restore();
  }

  const mismatchedIdentifierDatabase = createLoanLifecycleDatabase({
    initialLoanState: 'aprobado',
    inventoryIdentifierMatches: false,
  });
  const mismatchedIdentifierApp = loadReservationApp({
    queryImpl: mismatchedIdentifierDatabase.queryImpl,
    transactionClient: mismatchedIdentifierDatabase.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(mismatchedIdentifierApp.app)
      .post('/entrega-equipos/901/marcar-prestado')
      .send({
        condicion_entrega: 'Equipo entregado en buen estado',
        identificador_inventario: 'BARCODE-OTHER-ITEM',
      });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /no corresponde al equipo solicitado/i);
    assert.equal(mismatchedIdentifierDatabase.getLoanState(), 'aprobado');
  } finally {
    mismatchedIdentifierApp.restore();
  }
});

test('prestamos permits complementary and reactive inventory delivery without an identifier', async () => {
  for (const inventoryType of ['complementario', 'reactivo']) {
    const database = createLoanLifecycleDatabase({
      initialLoanState: 'aprobado',
      inventoryType,
    });
    const loaded = loadReservationApp({
      queryImpl: database.queryImpl,
      transactionClient: database.transactionClient,
      user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
    });

    try {
      const response = await request(loaded.app)
        .post('/entrega-equipos/901/marcar-prestado')
        .send({ condicion_entrega: 'Inventario entregado' });

      assert.equal(response.status, 200);
      assert.equal(database.getLoanState(), 'activo');
    } finally {
      loaded.restore();
    }
  }
});

test('prestamos tracks individual complementary delivery additions without quantity movement', async () => {
  const database = createLoanLifecycleDatabase({
    initialLoanState: 'aprobado',
    additionalInventory: [
      {
        inventario_id: 6006,
        nombre: 'Cable HDMI',
        tipo_inventario: 'complementario',
        equipo_id: null,
        equipo_estado: null,
      },
    ],
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/entrega-equipos/901/marcar-prestado')
      .send({
        condicion_entrega: 'Equipo entregado',
        identificador_inventario: '5005',
        equipos_adicionales: [{ inventario_id: 6006 }],
      });

    assert.equal(response.status, 200);
    const requestUpdate = database.events.find(
      ({ source, sql }) => source === 'transaction' && sql.includes('update solicitud_prestamo')
    );
    assert.deepEqual(JSON.parse(requestUpdate.params[2]), [
      {
        inventario_id: 6006,
        equipo_id: null,
        nombre: 'Cable HDMI',
        tipo_inventario: 'complementario',
        identificador: null,
        existencia_movimiento: null,
      },
    ]);
    assert.equal(
      database.events.filter(
        ({ source, sql }) => source === 'transaction' && sql.includes('update equipo')
      ).length,
      1
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos marks additional official equipment as loaned after validating its identifier', async () => {
  const database = createLoanLifecycleDatabase({
    initialLoanState: 'aprobado',
    hojaVidaEquipmentIds: [5, 77],
    additionalInventory: [
      {
        inventario_id: 7007,
        nombre: 'Proyector',
        tipo_inventario: 'equipo_arka',
        equipo_id: 77,
        equipo_estado: 'disponible',
      },
    ],
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/entrega-equipos/901/marcar-prestado')
      .send({
        condicion_entrega: 'Equipos entregados',
        identificador_inventario: '5005',
        equipos_adicionales: [{ inventario_id: 7007, identificador_inventario: 'BARCODE-7007' }],
      });

    assert.equal(response.status, 200);
    const extraEquipmentUpdate = database.events.find(
      ({ source, sql, params }) =>
        source === 'transaction' && sql.includes('update equipo') && Number(params[0]) === 77
    );
    assert.ok(extraEquipmentUpdate);
    assert.equal(extraEquipmentUpdate.sql.includes("set estado = 'prestado'"), true);
    const historyEvents = database.events.filter(
      ({ source, sql }) =>
        source === 'transaction' && sql.includes('insert into hoja_vida_historial')
    );
    assert.deepEqual(
      historyEvents.map(({ params }) => Number(params[0])).sort((left, right) => left - right),
      [5, 77]
    );
    assert.ok(
      historyEvents.every(({ params }) => params[1] === 'Disponible' && params[2] === 'Prestado')
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos searches approved same-laboratory equipment for delivery additions', async () => {
  const database = createLoanLifecycleDatabase({
    initialLoanState: 'aprobado',
    additionalInventory: [
      {
        inventario_id: 7007,
        nombre: 'Proyector',
        tipo_inventario: 'equipo_arka',
        equipo_id: 77,
        codigo: 'ARKA-77',
      },
    ],
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const tooShort = await request(loaded.app).get(
      '/entrega-equipos/901/inventario-disponible?q=pr'
    );
    assert.equal(tooShort.status, 200);
    assert.deepEqual(tooShort.body.equipos, []);

    const results = await request(loaded.app).get(
      '/entrega-equipos/901/inventario-disponible?q=pro'
    );
    assert.equal(results.status, 200);
    assert.equal(results.body.equipos[0].inventario_id, 7007);
  } finally {
    loaded.restore();
  }
});

test('prestamos releases additional official equipment when receiving the loan', async () => {
  const database = createLoanLifecycleDatabase({
    initialLoanState: 'activo',
    initialEquipmentState: 'prestado',
    hojaVidaEquipmentIds: [5, 77],
    initialFormatPayload: {
      entrega_equipos_adicionales: [
        {
          inventario_id: 7007,
          equipo_id: 77,
          nombre: 'Proyector',
          tipo_inventario: 'equipo_arka',
        },
      ],
    },
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/entrega-equipos/901/recibir')
      .send({ condicion_devolucion: 'Equipos recibidos' });

    assert.equal(response.status, 200);
    assert.ok(
      database.events.some(
        ({ source, sql, params }) =>
          source === 'transaction' &&
          sql.includes('update equipo') &&
          sql.includes('id = any($1::int[])') &&
          Number(params[0]?.[0]) === 77
      )
    );
    const returnHistoryEvents = database.events.filter(
      ({ source, sql }) =>
        source === 'transaction' && sql.includes('insert into hoja_vida_historial')
    );
    assert.deepEqual(
      returnHistoryEvents
        .map(({ params }) => Number(params[0]))
        .sort((left, right) => left - right),
      [5, 77]
    );
    assert.ok(
      returnHistoryEvents.every(
        ({ params }) => params[1] === 'Prestado' && params[2] === 'Disponible'
      )
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos denies a reservation request when the student has active sanctions', async () => {
  const database = createLoanReservationDatabase({ activeSanctions: 1 });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 400);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /sanciones activas/i);
    assert.ok(!database.poolCalls.some((sql) => sql.includes('FROM equipo_catalogo')));
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('prestamos blocks a reservation when required training certifications are pending', async () => {
  const database = createLoanReservationDatabase();
  const loaded = loadReservationApp({
    ...database,
    validateCertificates: async () => {
      const error = new Error('Training is incomplete');
      error.bloqueoCert = {
        tipo: 'pendientes',
        mensaje: 'Debes completar los cursos requeridos.',
        cursos: [{ codigo_curso: 'COURSE-1', nombre_curso: 'Seguridad de laboratorio' }],
        cursos_todos: [{ codigo_curso: 'COURSE-1', nombre_curso: 'Seguridad de laboratorio' }],
      };
      throw error;
    },
  });

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 403);
    assert.equal(response.body.success, false);
    assert.equal(response.body.bloqueo_cert.tipo, 'pendientes');
    assert.equal(response.body.bloqueo_cert.cursos_pendientes.length, 1);
    assert.equal(database.transactionCalls.length, 0);
    assert.ok(!database.poolCalls.some((sql) => sql.includes('FROM equipo_catalogo')));
  } finally {
    loaded.restore();
  }
});

test('prestamos rejects a reservation that exceeds the monthly loan-hour limit', async () => {
  const database = createLoanReservationDatabase({
    maxMonthlyHours: 2,
    usedMonthlyHours: 2,
  });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /limite mensual/i);
    assert.ok(database.poolCalls.some((sql) => sql.includes('SUM(EXTRACT(EPOCH')));
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('prestamos rejects a valid date that does not match an available equipment slot', async () => {
  const database = createLoanReservationDatabase({
    scheduleStartTime: '11:00',
    scheduleEndTime: '12:00',
  });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/solicitudes/crear').send({
      equipo_id: '5',
      ambito_prestamo: 'interno',
      fecha_inicio: '2999-12-31T10:00',
      fecha_fin: '2999-12-31T10:45',
      justificacion_academica: 'Practica de laboratorio de ciencias',
      categoria_practica: 'academica',
      firma_digital: 'Acepto el reglamento',
    });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /horario seleccionado no coincide/i);
    assert.ok(database.poolCalls.some((sql) => sql.includes('FROM horario_equipo')));
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('prestamos cannot receive a return while an equipment incident is active', async () => {
  const database = createLoanLifecycleDatabase({
    initialLoanState: 'activo',
    initialEquipmentState: 'mantenimiento',
    activeIncident: true,
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/entrega-equipos/901/recibir')
      .send({ condicion_devolucion: 'Equipo recibido' });

    assert.equal(response.status, 409);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /incidencia activa/i);
    assert.equal(database.getLoanState(), 'activo');
    assert.equal(database.getEquipmentState(), 'mantenimiento');
    assert.ok(database.events.some(({ sql }) => sql === 'rollback'));
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos releases the approval connection when an overlapping request blocks approval', async () => {
  const database = createLoanLifecycleDatabase({ overlappingRequest: true });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app).post('/gestion-solicitudes/901/aprobar').send({});

    assert.equal(response.status, 409);
    assert.match(response.body.message, /otra solicitud aprobada o activa/i);
    assert.equal(database.getReleaseCount(), 1);
    assert.equal(
      database.events.some(({ source, sql }) => source === 'transaction' && sql === 'begin'),
      false
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos releases the rejection connection when a request was already processed', async () => {
  const database = createLoanLifecycleDatabase({ initialLoanState: 'finalizado' });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/gestion-solicitudes/901/rechazar')
      .send({ motivo_rechazo: 'Ya se resolvió' });

    assert.equal(response.status, 409);
    assert.match(response.body.message, /ya fue procesada/i);
    assert.equal(database.getReleaseCount(), 1);
    assert.equal(
      database.events.some(({ source, sql }) => source === 'transaction' && sql === 'begin'),
      false
    );
  } finally {
    loaded.restore();
  }
});

function createPracticeReservationDatabase({
  roomAvailable = true,
  failOnInsert = false,
  managedReservation = null,
  cancelableReservation = null,
  roomOverlapCount = 0,
  updateReservationSucceeded = true,
  bancos = { tiene_bancos: false, cantidad_bancos: 0, capacidad_por_banco: 0 },
  occupiedBanks = [],
} = {}) {
  const poolCalls = [];
  const transactionCalls = [];
  let releaseCount = 0;

  return {
    poolCalls,
    transactionCalls,
    getReleaseCount: () => releaseCount,
    queryImpl: async (sql, params = []) => {
      poolCalls.push({ sql, params });

      if (sql.includes('FROM usuario u')) {
        return {
          rows: [
            {
              id: 22,
              documento: '20241001',
              codigo: '1001',
              nombre: 'Estudiante Demo',
              correo: 'estudiante@udistrital.edu.co',
              roles: ['estudiante'],
            },
          ],
        };
      }
      if (sql.includes('FROM equipo_catalogo e')) {
        return {
          rows: (params[0] || []).map((id) => ({
            id: Number(id),
            codigo: `EQ-${id}`,
            nombre: `Equipo ${id}`,
            tipo: 'oficial',
          })),
        };
      }
      if (sql.includes('FROM prestamo_ual_configuracion')) {
        return { rows: [bancos] };
      }
      if (sql.includes('FROM reserva_practica rp') && sql.includes('JOIN usuario u')) {
        return { rows: managedReservation ? [managedReservation] : [] };
      }
      if (sql.includes('FROM ual u')) {
        return {
          rows: [
            {
              ual_id: 10,
              laboratorio: 'Lab. Ciencias',
              facultad: 'Facultad de Ciencias',
              facultad_id: 1,
            },
          ],
        };
      }
      if (sql.includes('FROM sala s')) {
        return {
          rows: [
            {
              id: 8,
              ual_id: 10,
              nombre: 'Sala 8',
              tipo_espacio: 'laboratorio',
              capacidad: 5,
              permite_practica_libre: true,
              permite_practica_docente: true,
              formato_practica_libre: 'PL_REGLAMENTO_GENERAL',
              formato_practica_docente: 'DOC_PRACTICA_DOCENTE',
              modalidad_libre: 'uno_a_uno',
              total_reservas: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM horario_sala hs')) {
        return {
          rows: [
            {
              hora_inicio: '10:00',
              hora_fin: '11:00',
              tipo_practica: 'libre',
              modalidad_libre: 'uno_a_uno',
            },
          ],
        };
      }
      if (sql.includes('FROM reserva_practica rp') && sql.includes('rp.fecha_inicio::time')) {
        return {
          rows: roomAvailable
            ? []
            : [
                {
                  hora_inicio: '10:00',
                  hora_fin: '11:00',
                  tipo_practica: 'libre',
                  total_participantes: 5,
                },
              ],
        };
      }
      if (sql.includes('FROM dependencia_facultad f')) {
        return { rows: [{ facultad_id: 1 }] };
      }
      if (sql.includes('FROM parametro_practica_facultad')) {
        return {
          rows: [
            {
              min_cancel_hours: 1,
              min_reserva_hours: 2,
              min_docente_reserva_days: 0,
              max_activas_estudiante: 2,
              dias_sancion_no_asistencia: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM parametrizacion')) {
        return {
          rows: [{ max_horas_mes_practica_libre: 0, max_horas_mes_prestamos: 0 }],
        };
      }
      if (sql.includes('SELECT COUNT(*)::int AS total') && sql.includes('WHERE id <> $1')) {
        return { rows: [{ total: roomOverlapCount }] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS total')) {
        return { rows: [{ total: 0 }] };
      }

      return { rows: [] };
    },
    transactionClient: {
      async query(sql, params = []) {
        transactionCalls.push({ sql, params });

        if (sql.includes('banco_numero')) {
          return {
            rows: occupiedBanks.map((numero) => ({ banco_numero: String(numero) })),
          };
        }
        if (sql.includes('INSERT INTO reserva_practica')) {
          if (failOnInsert) throw new Error('Practice reservation insert failed');
          return { rows: [{ id: 901 }] };
        }
        if (sql.includes('FROM reserva_practica rp') && sql.includes('AND rp.usuario_id = $2')) {
          return { rows: cancelableReservation ? [cancelableReservation] : [] };
        }
        if (sql.includes("SET estado = 'aprobada'")) {
          return {
            rows: updateReservationSucceeded ? [{ id: managedReservation?.id || 901 }] : [],
          };
        }
        if (sql.includes('SET estado = $2') && sql.includes('detalle_practica_json')) {
          return {
            rows: updateReservationSucceeded ? [{ id: managedReservation?.id || 901 }] : [],
          };
        }

        return { rows: [] };
      },
      release() {
        releaseCount += 1;
      },
    },
  };
}

function buildPracticeReservationPayload(overrides = {}) {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const requestDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(tomorrow);
  return {
    facultad: 'Facultad de Ciencias',
    laboratorio: 'Lab. Ciencias',
    sala_id: '8',
    fecha_inicio: `${requestDate}T10:00`,
    fecha_fin: `${requestDate}T11:00`,
    tipo_practica: 'libre',
    categoria_practica: 'otra',
    justificacion: 'Practica libre para evaluar instrumentos',
    firma_digital: 'Acepto el reglamento',
    modalidad_libre: 'uno_a_uno',
    modalidad_solicitud: 'uno_a_uno',
    codigos_companeros: [],
    equipos_solicitados: [{ tipo: 'oficial', id: '31' }],
    acepta_reglamento: true,
    ...overrides,
  };
}

function buildManagedPracticeReservation(overrides = {}) {
  return {
    id: 901,
    usuario_id: 22,
    sala_id: 8,
    fecha_inicio: '2999-12-31T10:00:00.000Z',
    fecha_fin: '2999-12-31T11:00:00.000Z',
    laboratorio: 'Lab. Ciencias',
    facultad: 'Facultad de Ciencias',
    tipo_practica: 'libre',
    categoria_practica: 'otra',
    estado: 'pendiente',
    ual_id: 10,
    sala_nombre: 'Sala 8',
    sala_capacidad: 5,
    detalle_practica_json: {},
    usuario_nombre: 'Estudiante Demo',
    usuario_correo: 'estudiante@udistrital.edu.co',
    ...overrides,
  };
}

function buildCancelablePracticeReservation(overrides = {}) {
  return buildManagedPracticeReservation(overrides);
}

test('laboratorista stores the optional UAL regulation PDF in its configuration row', async () => {
  const database = createPracticeReservationDatabase();
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });
  const pdf = Buffer.from('%PDF-1.7\nUAL regulation');

  try {
    const response = await request(loaded.app)
      .post('/salas?mode=ual_info&ual_id=10')
      .field('modo_ual_info', 'true')
      .field('ual_id', '10')
      .field('facultad', 'Facultad de Ciencias')
      .field('laboratorio', 'Lab. Ciencias')
      .field('tipo_espacio', 'Laboratorio')
      .field('capacidad', '10')
      .attach('reglamento_pdf', pdf, {
        filename: 'reglamento.pdf',
        contentType: 'application/pdf',
      });

    assert.equal(response.status, 200, response.body.message);
    const configurationUpsert = database.poolCalls.find(({ sql }) =>
      sql.includes('INSERT INTO prestamo_ual_configuracion')
    );
    assert.ok(configurationUpsert);
    assert.deepEqual(configurationUpsert.params[9], pdf);
    assert.equal(configurationUpsert.params[10], true);
  } finally {
    loaded.restore();
  }
});

test('laboratorista cannot upload a non-PDF file as the UAL regulation', async () => {
  const loaded = loadReservationApp({
    queryImpl: createPracticeReservationDatabase().queryImpl,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/salas?mode=ual_info&ual_id=10')
      .field('modo_ual_info', 'true')
      .field('ual_id', '10')
      .field('facultad', 'Facultad de Ciencias')
      .field('laboratorio', 'Lab. Ciencias')
      .field('tipo_espacio', 'Laboratorio')
      .field('capacidad', '10')
      .attach('reglamento_pdf', Buffer.from('not a PDF'), {
        filename: 'reglamento.pdf',
        contentType: 'application/pdf',
      });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /no contiene un PDF valido/i);
  } finally {
    loaded.restore();
  }
});

test('student loan requests receive the configured UAL regulation PDF', async () => {
  const database = createPracticeReservationDatabase();
  const pdf = Buffer.from('%PDF-1.7\nUAL regulation');
  const loaded = loadReservationApp({
    queryImpl: async (sql, params) => {
      if (sql.includes('SELECT reglamento_pdf')) {
        return { rows: [{ reglamento_pdf: pdf }] };
      }
      return database.queryImpl(sql, params);
    },
  });

  try {
    const response = await request(loaded.app)
      .get('/api/reglamento/descargar?ual_id=10')
      .buffer(true)
      .parse((res, callback) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /application\/pdf/);
    assert.deepEqual(response.body, pdf);
  } finally {
    loaded.restore();
  }
});

test('prestamos registers an available free practice reservation transactionally', async () => {
  const database = createPracticeReservationDatabase();
  const liveEvents = captureLiveRequestEvents(10);
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(buildPracticeReservationPayload());

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.en_cola, false);
    assert.equal(response.body.reservationId, 901);

    const insert = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO reserva_practica')
    );
    assert.ok(insert);
    assert.equal(insert.params[0], 22);
    assert.equal(insert.params[1], 8);
    assert.equal(insert.params[6], 'libre');
    assert.equal(insert.params[8], 'uno_a_uno');
    assert.equal(insert.params[9], 'pendiente');
    assert.equal(database.transactionCalls[0].sql, 'BEGIN');
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.getReleaseCount(), 1);
    assert.match(liveEvents.chunks[0], /"key":"practica:901"/);
  } finally {
    loaded.restore();
    liveEvents.unsubscribe();
  }
});

test('one student can request multiple practice equipments without adding participants', async () => {
  const database = createPracticeReservationDatabase();
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(
        buildPracticeReservationPayload({
          modalidad_solicitud: 'uno_a_varios',
          equipos_solicitados: [
            { tipo: 'oficial', id: '31' },
            { tipo: 'oficial', id: '32' },
          ],
        })
      );

    assert.equal(response.status, 200, response.body.message);
    const insert = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO reserva_practica')
    );
    assert.equal(insert.params[8], 'uno_a_varios');
    assert.equal(insert.params[18].solicitud_libre.estudiantes.length, 1);
    assert.equal(insert.params[18].solicitud_libre.equipos.length, 2);
  } finally {
    loaded.restore();
  }
});

test('student free-practice groups resolve peers through OATI and defer bank assignment to approval', async () => {
  const database = createPracticeReservationDatabase({
    bancos: { tiene_bancos: true, cantidad_bancos: 2, capacidad_por_banco: 3 },
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
  });

  try {
    const lookup = await request(loaded.app).get('/practicas/api/estudiantes/2002');
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.estudiante.nombre, 'Estudiante 2002');

    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(
        buildPracticeReservationPayload({
          modalidad_solicitud: 'varios_a_varios',
          codigos_companeros: ['2002', '2003'],
          equipos_solicitados: [
            { tipo: 'oficial', id: '31' },
            { tipo: 'oficial', id: '32' },
          ],
        })
      );

    assert.equal(response.status, 200, response.body.message);
    assert.match(response.body.message, /laboratorista asignara el banco/i);
    const insert = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO reserva_practica')
    );
    const requestDetails = insert.params[18].solicitud_libre;
    assert.equal(requestDetails.modalidad, 'varios_a_varios');
    assert.equal(requestDetails.estudiantes.length, 3);
    assert.deepEqual(
      requestDetails.equipos.map((equipment) => equipment.id),
      [31, 32]
    );
    assert.equal(requestDetails.banco, null);
  } finally {
    loaded.restore();
  }
});

test('student group free-practice request is allowed when the UAL has no banks', async () => {
  const database = createPracticeReservationDatabase({
    bancos: { tiene_bancos: false, cantidad_bancos: 0, capacidad_por_banco: 0 },
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(
        buildPracticeReservationPayload({
          modalidad_solicitud: 'varios_a_varios',
          codigos_companeros: ['2002'],
          equipos_solicitados: [
            { tipo: 'oficial', id: '31' },
            { tipo: 'oficial', id: '32' },
          ],
        })
      );

    assert.equal(response.status, 200, response.body.message);
    assert.match(response.body.message, /no tiene bancos configurados/i);
    const insert = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO reserva_practica')
    );
    assert.equal(insert.params[18].solicitud_libre.banco, null);
  } finally {
    loaded.restore();
  }
});

test('student free-practice group cannot exceed the configured bank capacity', async () => {
  const database = createPracticeReservationDatabase({
    bancos: { tiene_bancos: true, cantidad_bancos: 2, capacidad_por_banco: 2 },
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(
        buildPracticeReservationPayload({
          modalidad_solicitud: 'varios_a_varios',
          codigos_companeros: ['2002', '2003'],
          equipos_solicitados: [
            { tipo: 'oficial', id: '31' },
            { tipo: 'oficial', id: '32' },
          ],
        })
      );

    assert.equal(response.status, 400);
    assert.match(response.body.message, /cada banco admite hasta 2 estudiante/i);
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('laboratorista cannot assign a bank already in use at that time', async () => {
  const database = createPracticeReservationDatabase({
    bancos: { tiene_bancos: true, cantidad_bancos: 2, capacidad_por_banco: 3 },
    managedReservation: buildManagedPracticeReservation(),
    occupiedBanks: [1],
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/901/aprobar')
      .send({ banco_numero: '1' });

    assert.equal(response.status, 409);
    assert.match(response.body.message, /banco 1 ya esta asignado/i);
    assert.ok(
      database.transactionCalls.some(({ sql }) => sql === 'ROLLBACK'),
      'the bank allocation transaction is rolled back when no bank is available'
    );
    assert.equal(
      database.transactionCalls.some(({ sql }) => sql.includes("SET estado = 'aprobada'")),
      false
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos queues a free practice reservation when its room has no available capacity', async () => {
  const database = createPracticeReservationDatabase({ roomAvailable: false });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(buildPracticeReservationPayload());

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.en_cola, true);
    assert.match(response.body.message, /cola de espera/i);

    const reservationInsert = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO reserva_practica')
    );
    assert.equal(reservationInsert.params[9], 'en_cola');
    const queueInsert = database.transactionCalls.find(({ sql }) =>
      sql.includes('INSERT INTO cola_solicitud')
    );
    assert.ok(queueInsert);
    assert.equal(queueInsert.params[5], 901);
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos rejects student accounts from requesting a docente practice', async () => {
  const database = createPracticeReservationDatabase();
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(
        buildPracticeReservationPayload({
          tipo_practica: 'docente',
          categoria_practica: 'academica',
          practica_id: '15',
          asignatura_codigo: 'BIO101',
        })
      );

    assert.equal(response.status, 403);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /solo los docentes/i);
    assert.equal(database.transactionCalls.length, 0);
    assert.equal(
      database.poolCalls.some(({ sql }) => sql.includes('FROM sala s')),
      false
    );
  } finally {
    loaded.restore();
  }
});

test('prestamos rolls back and releases a failed free practice reservation', async () => {
  const database = createPracticeReservationDatabase({ failOnInsert: true });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app)
      .post('/practicas/reservar')
      .send(buildPracticeReservationPayload());

    assert.equal(response.status, 500);
    assert.equal(response.body.success, false);
    assert.equal(database.transactionCalls[0].sql, 'BEGIN');
    assert.ok(
      database.transactionCalls.some(({ sql }) => sql === 'ROLLBACK'),
      'a failed reservation insert rolls back its transaction'
    );
    assert.ok(!database.transactionCalls.some(({ sql }) => sql === 'COMMIT'));
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos approves a pending practice reservation transactionally', async () => {
  const database = createPracticeReservationDatabase({
    bancos: { tiene_bancos: true, cantidad_bancos: 2, capacidad_por_banco: 3 },
    managedReservation: buildManagedPracticeReservation(),
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/901/aprobar')
      .send({ banco_numero: '2' });

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.match(response.body.message, /Banco 2 asignado/i);
    const update = database.transactionCalls.find(({ sql }) =>
      sql.includes("SET estado = 'aprobada'")
    );
    assert.ok(update);
    assert.equal(update.params[0], 901);
    assert.deepEqual(JSON.parse(update.params[1]).gestion_practica.banco, { numero: 2 });
    assert.equal(database.transactionCalls[0].sql, 'BEGIN');
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos requires a bank selection when the UAL has configured banks', async () => {
  const database = createPracticeReservationDatabase({
    bancos: { tiene_bancos: true, cantidad_bancos: 2, capacidad_por_banco: 3 },
    managedReservation: buildManagedPracticeReservation(),
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app).post('/practicas/901/aprobar').send({});

    assert.equal(response.status, 400);
    assert.match(response.body.message, /selecciona un banco/i);
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('prestamos records attendance and only the equipment actually delivered', async () => {
  const database = createPracticeReservationDatabase({
    managedReservation: buildManagedPracticeReservation({
      estado: 'aprobada',
      detalle_practica_json: {
        solicitud_libre: {
          equipos: [
            { tipo: 'oficial', id: 31, nombre: 'Microscopio' },
            { tipo: 'complementario', id: 42, nombre: 'Cable de prueba' },
          ],
        },
      },
    }),
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/901/iniciar')
      .send({ equipos_entregados: ['oficial:31'] });

    assert.equal(response.status, 200, response.body.message);
    assert.match(response.body.message, /Se entregaron 1 equipo/i);
    const update = database.transactionCalls.find(
      ({ sql }) => sql.includes('SET estado = $2') && sql.includes('detalle_practica_json')
    );
    assert.equal(update.params[1], 'activa');
    const details = JSON.parse(update.params[2]);
    assert.deepEqual(
      details.gestion_practica.asistencia.equipos_entregados.map((equipment) => equipment.key),
      ['oficial:31']
    );
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
  } finally {
    loaded.restore();
  }
});

test('prestamos rejects attendance equipment that was not requested', async () => {
  const database = createPracticeReservationDatabase({
    managedReservation: buildManagedPracticeReservation({
      estado: 'aprobada',
      detalle_practica_json: {
        solicitud_libre: {
          equipos: [{ tipo: 'oficial', id: 31, nombre: 'Microscopio' }],
        },
      },
    }),
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app)
      .post('/practicas/901/iniciar')
      .send({ equipos_entregados: ['oficial:99'] });

    assert.equal(response.status, 400);
    assert.match(response.body.message, /solo equipos incluidos en la solicitud/i);
    assert.equal(database.transactionCalls.length, 0);
  } finally {
    loaded.restore();
  }
});

test('prestamos marks a queued practice request as attended when approving it', async () => {
  const database = createPracticeReservationDatabase({
    managedReservation: buildManagedPracticeReservation({ estado: 'en_cola' }),
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app).post('/practicas/901/aprobar').send({});

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    const queueUpdate = database.transactionCalls.find(({ sql }) =>
      sql.includes('UPDATE cola_solicitud')
    );
    assert.ok(queueUpdate);
    assert.deepEqual(queueUpdate.params, [901, 'atendida', 22]);
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos prevents practice approval when the room is at capacity', async () => {
  const database = createPracticeReservationDatabase({
    managedReservation: buildManagedPracticeReservation(),
    roomOverlapCount: 5,
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app).post('/practicas/901/aprobar').send({});

    assert.equal(response.status, 409);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /capacidad disponible/i);
    assert.equal(database.transactionCalls.length, 0);
    assert.equal(database.getReleaseCount(), 0);
  } finally {
    loaded.restore();
  }
});

test('prestamos rolls back and releases when a practice is processed concurrently during approval', async () => {
  const database = createPracticeReservationDatabase({
    managedReservation: buildManagedPracticeReservation(),
    updateReservationSucceeded: false,
  });
  const loaded = loadReservationApp({
    queryImpl: database.queryImpl,
    transactionClient: database.transactionClient,
    user: { tipo: 'admin', roles: ['admin'], id: 1, documento: 'admin-1' },
  });

  try {
    const response = await request(loaded.app).post('/practicas/901/aprobar').send({});

    assert.equal(response.status, 409);
    assert.match(response.body.message, /procesada por otro usuario/i);
    assert.ok(database.transactionCalls.some(({ sql }) => sql === 'ROLLBACK'));
    assert.ok(!database.transactionCalls.some(({ sql }) => sql === 'COMMIT'));
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos allows a student to cancel their own practice reservation transactionally', async () => {
  const database = createPracticeReservationDatabase({
    cancelableReservation: buildCancelablePracticeReservation(),
  });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/practicas/901/cancelar').send({});

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    const reservationLookup = database.transactionCalls.find(({ sql }) =>
      sql.includes('FROM reserva_practica rp')
    );
    assert.deepEqual(reservationLookup.params, ['901', 22]);
    const reservationUpdate = database.transactionCalls.find(({ sql }) =>
      sql.includes("SET estado = 'cancelada'")
    );
    assert.deepEqual(reservationUpdate.params, [901, 22]);
    assert.equal(database.transactionCalls[0].sql, 'BEGIN');
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos cancels the matching wait-queue entry with a queued practice reservation', async () => {
  const database = createPracticeReservationDatabase({
    cancelableReservation: buildCancelablePracticeReservation({ estado: 'en_cola' }),
  });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/practicas/901/cancelar').send({});

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    const queueUpdate = database.transactionCalls.find(({ sql }) =>
      sql.includes('UPDATE cola_solicitud')
    );
    assert.ok(queueUpdate);
    assert.deepEqual(queueUpdate.params, [901, 'cancelada', 22]);
    assert.equal(database.transactionCalls.at(-1).sql, 'COMMIT');
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos does not let a student cancel a practice reservation outside their account', async () => {
  const database = createPracticeReservationDatabase();
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/practicas/901/cancelar').send({});

    assert.equal(response.status, 404);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /no existe o ya no se puede cancelar/i);
    const reservationLookup = database.transactionCalls.find(({ sql }) =>
      sql.includes('FROM reserva_practica rp')
    );
    assert.deepEqual(reservationLookup.params, ['901', 22]);
    assert.equal(database.transactionCalls.at(-1).sql, 'ROLLBACK');
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});

test('prestamos enforces the minimum notice period when cancelling a practice', async () => {
  const startsSoon = new Date(Date.now() + 30 * 60 * 1000);
  const database = createPracticeReservationDatabase({
    cancelableReservation: buildCancelablePracticeReservation({
      fecha_inicio: startsSoon.toISOString(),
      fecha_fin: new Date(startsSoon.getTime() + 60 * 60 * 1000).toISOString(),
    }),
  });
  const loaded = loadReservationApp(database);

  try {
    const response = await request(loaded.app).post('/practicas/901/cancelar').send({});

    assert.equal(response.status, 400);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /al menos 1 hora/i);
    assert.ok(database.transactionCalls.some(({ sql }) => sql === 'ROLLBACK'));
    assert.ok(
      !database.transactionCalls.some(({ sql }) => sql.includes("SET estado = 'cancelada'"))
    );
    assert.equal(database.getReleaseCount(), 1);
  } finally {
    loaded.restore();
  }
});
