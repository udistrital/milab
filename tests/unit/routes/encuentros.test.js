const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const ExcelJS = require('exceljs');
const { PDFDocument } = require('pdf-lib');
const request = require('supertest');
const {
  PARTICIPANT_EXPORT_HEADERS,
  previewHistoricalParticipationWorkbook,
} = require('../../../src/libs/encuentros');

const root = path.resolve(__dirname, '../../..');
const routePath = path.join(root, 'src/routes/api/encuentros.js');
const poolPath = path.join(root, 'src/libs/db.js');

function buildTestApp(query, { interceptPageRender = false } = {}) {
  const originalPool = require.cache[poolPath];
  delete require.cache[routePath];
  const pool = {
    query,
    async connect() {
      return { query, release() {} };
    },
  };
  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: pool,
  };
  const router = require(routePath);
  const app = express();
  app.set('views', path.join(root, 'src/views'));
  app.set('view engine', 'ejs');
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.csrfToken = 'test-csrf-token';
    res.locals.cspNonce = 'test-nonce';
    next();
  });
  app.use((req, _res, next) => {
    const role = req.get('x-test-role');
    req.session = role
      ? { user: { id: 12, documento: '12345', nombre: 'Operador', roles: [role], tipo: role } }
      : {};
    next();
  });
  if (interceptPageRender) {
    app.use((req, res, next) => {
      const render = res.render.bind(res);
      res.render = (view, options, callback) => {
        if (view === 'home/encuentros-gestion') {
          return res.json({ view, ...options });
        }
        return render(view, options, callback);
      };
      next();
    });
  }
  app.use('/encuentros', router);
  return {
    app,
    restore() {
      delete require.cache[routePath];
      if (originalPool) require.cache[poolPath] = originalPool;
      else delete require.cache[poolPath];
    },
  };
}

function publicQrQuery({
  evento = null,
  participante = null,
  asistencia = null,
  insertRow = null,
} = {}) {
  return async (sql) => {
    if (sql.includes('FROM encuentro_evento WHERE id')) return { rows: evento ? [evento] : [] };
    if (sql.includes('FROM encuentro_participante p'))
      return { rows: participante ? [participante] : [] };
    if (sql.includes('INSERT INTO encuentro_asistencia'))
      return { rows: insertRow ? [insertRow] : [] };
    if (sql.includes('FROM encuentro_asistencia') && sql.includes('FOR UPDATE')) {
      return { rows: asistencia ? [asistencia] : [] };
    }
    return { rows: [] };
  };
}

const evento_en_curso = {
  id: 7,
  nombre: 'Encuentro de prueba',
  fecha: '2026-10-20',
  lugar: 'Sede',
  estado: 'en_curso',
};

test('public QR registration page renders the document-only form while the event is in progress', async () => {
  const setup = buildTestApp(publicQrQuery({ evento: evento_en_curso }));
  try {
    const response = await request(setup.app).get('/encuentros/registro/ingreso/7');
    assert.equal(response.status, 200);
    assert.match(response.text, /id="registro-form"/);
    assert.match(response.text, /name="documento"/);
    assert.match(response.text, /name="csrf-token" content="test-csrf-token"/);
    assert.doesNotMatch(response.text, /name="nombre"|name="correo"/);
  } finally {
    setup.restore();
  }
});

test('public QR registration page blocks registration when the event is not in progress', async () => {
  const setup = buildTestApp(
    publicQrQuery({ evento: { ...evento_en_curso, estado: 'programado' } })
  );
  try {
    const response = await request(setup.app).get('/encuentros/registro/salida/7');
    assert.equal(response.status, 200);
    assert.match(response.text, /no se encuentra en curso/);
    assert.doesNotMatch(response.text, /id="registro-form"/);
  } finally {
    setup.restore();
  }
});

test('public QR links reject unknown types and unknown events', async () => {
  const setup = buildTestApp(publicQrQuery({ evento: null }));
  try {
    const invalidType = await request(setup.app).get('/encuentros/registro/otro/7');
    assert.equal(invalidType.status, 404);
    const unknownEvent = await request(setup.app).get('/encuentros/registro/ingreso/999');
    assert.equal(unknownEvent.status, 404);
    assert.match(unknownEvent.text, /Enlace no válido/);
  } finally {
    setup.restore();
  }
});

test('public QR registration reports documents that are not enrolled in the event', async () => {
  const setup = buildTestApp(publicQrQuery({ participante: null }));
  try {
    const response = await request(setup.app)
      .post('/encuentros/registro/ingreso/7')
      .send({ documento: '1020304050' });
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.status, 'not_enrolled');
    assert.match(response.body.message, /1020304050 no fue encontrado/);
    assert.match(response.body.message, /acérquese con los organizadores/);
  } finally {
    setup.restore();
  }
});

test('public QR ingreso registers attendance and answers with the uppercase name', async () => {
  const setup = buildTestApp(
    publicQrQuery({
      participante: { id: 21, nombre: 'Ana Pérez', estado_evento: 'en_curso' },
      insertRow: { entrada_en: new Date().toISOString() },
    })
  );
  try {
    const response = await request(setup.app)
      .post('/encuentros/registro/ingreso/7')
      .send({ documento: '1020304050' });
    assert.equal(response.body.ok, true);
    assert.equal(response.body.status, 'registered');
    assert.equal(response.body.message, 'ANA PÉREZ, su registro de ingreso fue exitoso.');
  } finally {
    setup.restore();
  }
});

test('public QR salida is rejected when the attendee has no ingreso yet', async () => {
  const setup = buildTestApp(
    publicQrQuery({
      participante: { id: 21, nombre: 'Ana Pérez', estado_evento: 'en_curso' },
      asistencia: null,
    })
  );
  try {
    const response = await request(setup.app)
      .post('/encuentros/registro/salida/7')
      .send({ documento: '1020304050' });
    assert.equal(response.body.ok, false);
    assert.equal(response.body.status, 'no_entry');
  } finally {
    setup.restore();
  }
});

test('public QR registration validates the document before querying', async () => {
  let queries = 0;
  const setup = buildTestApp(async () => {
    queries += 1;
    return { rows: [] };
  });
  try {
    const response = await request(setup.app)
      .post('/encuentros/registro/ingreso/7')
      .send({ documento: '' });
    assert.equal(response.status, 400);
    assert.equal(queries, 0);
  } finally {
    setup.restore();
  }
});

test('public QR projection renders a centered QR image for the registration link', async () => {
  const setup = buildTestApp(publicQrQuery({ evento: evento_en_curso }));
  try {
    const response = await request(setup.app).get('/encuentros/proyeccion/ingreso/7');
    assert.equal(response.status, 200);
    assert.match(response.text, /src="data:image\/png;base64,/);
    assert.match(response.text, /Escanea el código con tu celular/);
  } finally {
    setup.restore();
  }
});

test('pending certificates endpoint lists attendees with attendance but no sent certificate', async () => {
  const setup = buildTestApp(async (sql) => {
    if (sql.includes("c.email_estado <> 'enviado'") || sql.includes("email_estado <> 'enviado'")) {
      return {
        rows: [
          {
            participante_id: 21,
            nombre: 'Ana Pérez',
            correo: 'ana@example.com',
            certificado_id: null,
            email_estado: null,
          },
        ],
      };
    }
    return { rows: [] };
  });
  try {
    const response = await request(setup.app)
      .get('/encuentros/api/eventos/7/certificados/pendientes')
      .set('x-test-role', 'gestor_laboratorio');
    assert.equal(response.status, 200);
    assert.equal(response.body.total, 1);
    assert.equal(response.body.participantes[0].participante_id, 21);

    const student = await request(setup.app)
      .get('/encuentros/api/eventos/7/certificados/pendientes')
      .set('x-test-role', 'estudiante');
    assert.equal(student.status, 403);
  } finally {
    setup.restore();
  }
});

test('Encuentros management endpoints reject unauthenticated and unauthorized users', async () => {
  let queries = 0;
  const setup = buildTestApp(async () => {
    queries += 1;
    return { rows: [] };
  });

  try {
    const unauthenticated = await request(setup.app).get('/encuentros/api/eventos');
    assert.equal(unauthenticated.status, 401);
    const student = await request(setup.app)
      .get('/encuentros/api/eventos')
      .set('x-test-role', 'estudiante');
    assert.equal(student.status, 403);
    assert.equal(queries, 0);
  } finally {
    setup.restore();
  }
});

test('Gestor de laboratorio can open encounter management without certificate annulment access', async () => {
  const setup = buildTestApp(async () => ({ rows: [] }), { interceptPageRender: true });

  try {
    const response = await request(setup.app)
      .get('/encuentros/gestion')
      .set('x-test-role', 'gestor_laboratorio');

    assert.equal(response.status, 200);
    assert.equal(response.body.view, 'home/encuentros-gestion');
    assert.equal(response.body.canAnnulCertificates, false);
  } finally {
    setup.restore();
  }
});

test('Gestor de laboratorio can list events globally with database-backed pagination', async () => {
  let listQuery;
  const setup = buildTestApp(async (sql) => {
    if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 1 }] };
    listQuery = sql;
    return {
      rows: [
        {
          id: 3,
          nombre: 'Encuentro de prueba',
          fecha: '2026-10-20',
          hora_inicio: '09:00',
          hora_fin: '10:00',
          lugar: 'Sede',
          organizador: 'MiLab',
          estado: 'programado',
          participantes: 0,
        },
      ],
    };
  });

  try {
    const response = await request(setup.app)
      .get('/encuentros/api/eventos')
      .set('x-test-role', 'gestor_laboratorio');
    assert.equal(response.status, 200);
    assert.equal(response.body.eventos[0].nombre, 'Encuentro de prueba');
    assert.equal(response.body.paginacion.total, 1);
    assert.doesNotMatch(listQuery, /ual_id|laboratorio/i);
  } finally {
    setup.restore();
  }
});

test('event list returns technical diagnostics only to administrators', async () => {
  const setup = buildTestApp(async () => {
    const error = new Error('Database operation failed');
    error.code = 'XX000';
    throw error;
  });

  try {
    const adminResponse = await request(setup.app)
      .get('/encuentros/api/eventos')
      .set('x-test-role', 'admin');
    assert.equal(adminResponse.status, 500);
    assert.match(adminResponse.body.adminErrorDetail, /Database operation failed/);

    const managerResponse = await request(setup.app)
      .get('/encuentros/api/eventos')
      .set('x-test-role', 'gestor_laboratorio');
    assert.equal(managerResponse.status, 500);
    assert.equal(managerResponse.body.adminErrorDetail, undefined);
  } finally {
    setup.restore();
  }
});

test('Gestor de laboratorio cannot correct attendance or annul certificates', async () => {
  let queries = 0;
  const setup = buildTestApp(async () => {
    queries += 1;
    return { rows: [] };
  });

  try {
    const attendance = await request(setup.app)
      .patch('/encuentros/api/eventos/14/asistencia/12345/corregir')
      .set('x-test-role', 'gestor_laboratorio')
      .send({
        motivo: 'Corrección de prueba',
        entrada_en: null,
        salida_en: null,
      });
    const certificate = await request(setup.app)
      .patch('/encuentros/api/certificados/7/anular')
      .set('x-test-role', 'gestor_laboratorio')
      .send({ motivo: 'Anulación de prueba' });

    assert.equal(attendance.status, 403);
    assert.equal(certificate.status, 403);
    assert.equal(queries, 0);
  } finally {
    setup.restore();
  }
});

test('authorized manager can revise a started event certificate template without changing issued certificates', async () => {
  const statements = [];
  let eventState = 'en_curso';
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('SELECT id, estado FROM encuentro_evento')) {
      return { rows: [{ id: 14, estado: eventState }] };
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .patch('/encuentros/api/eventos/14/plantilla')
      .set('x-test-role', 'admin')
      .field(
        'plantilla_config',
        JSON.stringify({
          nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
          qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
        })
      );

    assert.equal(response.status, 200);
    assert.match(response.body.message, /certificados emitidos no cambian/i);
    const update = statements.find(({ sql }) => sql.includes('UPDATE encuentro_evento'));
    assert.ok(update);
    assert.match(update.sql, /plantilla_config = \$4::jsonb/);
    assert.match(
      update.sql,
      /plantilla_pdf_path = CASE WHEN \$2::bytea IS NOT NULL THEN NULL ELSE plantilla_pdf_path END/
    );
    assert.match(update.sql, /plantilla_pdf_data = COALESCE\(\$2::bytea, plantilla_pdf_data\)/);
    assert.match(update.sql, /banner_data = COALESCE\(\$6::bytea, banner_data\)/);
    assert.equal(update.values[1], null);
    assert.equal(update.values[5], null);
    assert.deepEqual(JSON.parse(update.values[3]), {
      nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
      qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
    });
    assert.ok(statements.some(({ sql }) => sql.includes('INSERT INTO log')));
    assert.equal(
      statements.some(({ sql }) => /encuentro_certificado|archivo_actual/.test(sql)),
      false
    );

    eventState = 'programado';
    const beforeRejectedUpdateCount = statements.filter(({ sql }) =>
      sql.includes('UPDATE encuentro_evento')
    ).length;
    const notStarted = await request(setup.app)
      .patch('/encuentros/api/eventos/14/plantilla')
      .set('x-test-role', 'admin')
      .field(
        'plantilla_config',
        JSON.stringify({
          qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
        })
      );
    assert.equal(notStarted.status, 409);
    assert.equal(
      statements.filter(({ sql }) => sql.includes('UPDATE encuentro_evento')).length,
      beforeRejectedUpdateCount
    );
  } finally {
    setup.restore();
  }
});

test('certificate template editing remains manager-only', async () => {
  let queries = 0;
  const setup = buildTestApp(async () => {
    queries += 1;
    return { rows: [] };
  });

  try {
    const unauthenticated = await request(setup.app).patch('/encuentros/api/eventos/14/plantilla');
    const student = await request(setup.app)
      .patch('/encuentros/api/eventos/14/plantilla')
      .set('x-test-role', 'estudiante');

    assert.equal(unauthenticated.status, 401);
    assert.equal(student.status, 403);
    assert.equal(queries, 0);
  } finally {
    setup.restore();
  }
});

test('authorized manager can replace the certificate PDF after an event is finalized', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 200]);
  const pdfBuffer = Buffer.from(await pdf.save());
  let updateValues;
  let updateSql;
  let setup;

  try {
    setup = buildTestApp(async (sql, values) => {
      if (sql.includes('SELECT id, estado FROM encuentro_evento')) {
        return { rows: [{ id: 14, estado: 'finalizado' }] };
      }
      if (sql.includes('UPDATE encuentro_evento')) {
        updateValues = values;
        updateSql = sql;
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .patch('/encuentros/api/eventos/14/plantilla')
      .set('x-test-role', 'admin')
      .field(
        'plantilla_config',
        JSON.stringify({
          qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
        })
      )
      .attach('plantilla_pdf', pdfBuffer, {
        filename: 'plantilla-actualizada.pdf',
        contentType: 'application/pdf',
      });

    assert.equal(response.status, 200);
    assert.deepEqual(updateValues[1], pdfBuffer);
    assert.equal(updateValues[2], 'plantilla-actualizada.pdf');
    assert.match(updateSql, /plantilla_pdf_path = CASE WHEN \$2::bytea IS NOT NULL THEN NULL/);
    assert.match(updateSql, /plantilla_pdf_data = COALESCE\(\$2::bytea, plantilla_pdf_data\)/);
  } finally {
    setup?.restore();
  }
});

test('authorized manager can replace the event banner after an event is finalized', async () => {
  const pngBuffer = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  let updateValues;
  let updateSql;
  let setup;

  try {
    setup = buildTestApp(async (sql, values) => {
      if (sql.includes('SELECT id, estado FROM encuentro_evento')) {
        return { rows: [{ id: 14, estado: 'finalizado' }] };
      }
      if (sql.includes('UPDATE encuentro_evento')) {
        updateValues = values;
        updateSql = sql;
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .patch('/encuentros/api/eventos/14/plantilla')
      .set('x-test-role', 'admin')
      .field(
        'plantilla_config',
        JSON.stringify({
          qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
        })
      )
      .attach('banner', pngBuffer, {
        filename: 'banner.png',
        contentType: 'image/png',
      });

    assert.equal(response.status, 200);
    assert.match(response.body.message, /plantilla y el banner se actualizaron/i);
    assert.deepEqual(updateValues[5], pngBuffer);
    assert.match(updateSql, /banner_path = CASE WHEN \$6::bytea IS NOT NULL THEN NULL/);
    assert.match(updateSql, /banner_data = COALESCE\(\$6::bytea, banner_data\)/);
  } finally {
    setup?.restore();
  }
});

test('event file endpoints prefer database bytes and fall back to legacy files', async () => {
  const storageRoot = path.join(root, 'private', `encuentros-file-read-test-${process.pid}`);
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const databaseBanner = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const legacyBanner = Buffer.from('legacy banner');
  const databasePdfDocument = await PDFDocument.create();
  databasePdfDocument.addPage([300, 200]);
  const databasePdf = Buffer.from(await databasePdfDocument.save());
  const legacyPdfDocument = await PDFDocument.create();
  legacyPdfDocument.addPage([200, 100]);
  const legacyPdf = Buffer.from(await legacyPdfDocument.save());
  let setup;

  try {
    await fs.mkdir(path.join(storageRoot, 'banners'), { recursive: true });
    await fs.mkdir(path.join(storageRoot, 'templates'), { recursive: true });
    await fs.writeFile(path.join(storageRoot, 'banners', 'legacy.png'), legacyBanner);
    await fs.writeFile(path.join(storageRoot, 'templates', 'legacy.pdf'), legacyPdf);
    process.env.ENCUENTROS_STORAGE_DIR = storageRoot;
    setup = buildTestApp(async (sql, values) => {
      if (sql.includes('SELECT banner_data, banner_path')) {
        return {
          rows: [
            values[0] === 1
              ? { banner_data: databaseBanner, banner_path: null }
              : { banner_data: null, banner_path: 'banners/legacy.png' },
          ],
        };
      }
      if (sql.includes('SELECT plantilla_pdf_data, plantilla_pdf_path')) {
        return {
          rows: [
            values[0] === 1
              ? { plantilla_pdf_data: databasePdf, plantilla_pdf_path: null }
              : { plantilla_pdf_data: null, plantilla_pdf_path: 'templates/legacy.pdf' },
          ],
        };
      }
      return { rows: [] };
    });

    const databaseBannerResponse = await request(setup.app)
      .get('/encuentros/api/eventos/1/banner')
      .set('x-test-role', 'admin');
    const legacyBannerResponse = await request(setup.app)
      .get('/encuentros/api/eventos/2/banner')
      .set('x-test-role', 'admin');
    const databasePdfResponse = await request(setup.app)
      .get('/encuentros/api/eventos/1/plantilla-pdf')
      .set('x-test-role', 'admin');
    const legacyPdfResponse = await request(setup.app)
      .get('/encuentros/api/eventos/2/plantilla-pdf')
      .set('x-test-role', 'admin');

    assert.equal(databaseBannerResponse.status, 200);
    assert.equal(databaseBannerResponse.headers['content-type'], 'image/png');
    assert.deepEqual(databaseBannerResponse.body, databaseBanner);
    assert.equal(legacyBannerResponse.status, 200);
    assert.deepEqual(legacyBannerResponse.body, legacyBanner);
    assert.equal(databasePdfResponse.status, 200);
    assert.deepEqual(databasePdfResponse.body, databasePdf);
    assert.equal(legacyPdfResponse.status, 200);
    assert.deepEqual(legacyPdfResponse.body, legacyPdf);
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('event detail returns database-backed statistics for the visual summary', async () => {
  let participantsQuery;
  const setup = buildTestApp(async (sql) => {
    if (sql.includes('COUNT(DISTINCT p.id)')) {
      return {
        rows: [
          {
            id: 14,
            nombre: 'Encuentro de prueba',
            estado: 'en_curso',
            total_participantes: 4,
            entradas: 3,
            salidas: 2,
            sin_entrada: 1,
            dentro_sin_salida: 1,
            certificados_generados: 2,
            certificados_enviados: 1,
            certificados_pendientes: 0,
            certificados_con_error: 1,
          },
        ],
      };
    }
    if (sql.includes('FROM encuentro_participante p') && sql.includes('AS medalla_vinculada')) {
      participantsQuery = sql;
      return {
        rows: [
          {
            id: 31,
            nombre: 'Ana Pérez',
            documento: '000123',
            correo: 'ana@example.edu',
            rol: 'Docente',
            facultad: 'Ingeniería',
            laboratorio: 'Lab 1',
            entrada_en: new Date('2026-10-20T14:00:00.000Z'),
            salida_en: new Date('2026-10-20T16:00:00.000Z'),
            estado_asistencia: 'completada',
            certificado_id: 44,
            codigo_certificado: 'CERT-44',
            estado_certificado: 'enviado',
            validez_certificado: 'valido',
            tiene_usuario_milab: true,
            medalla_vinculada: false,
          },
        ],
      };
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .get('/encuentros/api/eventos/14')
      .set('x-test-role', 'admin');

    assert.equal(response.status, 200);
    assert.equal(response.body.estadisticas.total_participantes, 4);
    assert.equal(response.body.estadisticas.entradas, 3);
    assert.equal(response.body.estadisticas.salidas, 2);
    assert.equal(response.body.estadisticas.porcentaje_asistencia, 75);
    assert.equal(response.body.estadisticas.porcentaje_completado, 50);
    assert.equal(response.body.estadisticas.certificados_enviados, 1);
    assert.equal(response.body.estadisticas.certificados_con_error, 1);
    assert.equal(response.body.participantes[0].tiene_usuario_milab, true);
    assert.match(participantsQuery, /AS tiene_usuario_milab/);
  } finally {
    setup.restore();
  }
});

test('participant export includes attendance, certificate, and linked medal data', async () => {
  const setup = buildTestApp(async (sql) => {
    assert.match(sql, /LEFT JOIN encuentro_logro/);
    return {
      rows: [
        {
          nombre: 'Ana Pérez',
          documento: '000123',
          correo: 'ana@example.edu',
          rol: 'Docente',
          facultad: 'Ingeniería',
          laboratorio: 'Lab 1',
          fecha_inscripcion: new Date('2026-10-01T14:00:00.000Z'),
          entrada_en: new Date('2026-10-20T14:00:00.000Z'),
          salida_en: new Date('2026-10-20T16:00:00.000Z'),
          estado_asistencia: 'completada',
          codigo_certificado: 'CERT-123',
          estado_certificado: 'enviado',
          validez_certificado: 'valido',
          fecha_emision: new Date('2026-10-20T17:00:00.000Z'),
          email_enviado_en: new Date('2026-10-20T17:01:00.000Z'),
          medalla_vinculada: true,
        },
      ],
    };
  });

  try {
    const response = await request(setup.app)
      .get('/encuentros/api/eventos/14/participantes.xlsx')
      .set('x-test-role', 'gestor_laboratorio')
      .buffer(true)
      .parse((incoming, callback) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /spreadsheetml\.sheet/);
    assert.match(response.headers['content-disposition'], /participantes-encuentro-14\.xlsx/);
    assert.ok(Buffer.isBuffer(response.body));
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(response.body);
    const sheet = workbook.worksheets[0];
    const headers = sheet.getRow(1).values.slice(1);
    assert.ok(headers.includes('Entrada'));
    assert.ok(headers.includes('Salida'));
    assert.ok(headers.includes('Número de certificado'));
    assert.ok(headers.includes('Estado del certificado'));
    assert.ok(headers.includes('Medalla vinculada'));
    assert.equal(sheet.getRow(2).getCell(2).value, '000123');
    assert.equal(sheet.getRow(2).getCell(11).value, 'CERT-123');
    assert.equal(sheet.getRow(2).getCell(16).value, true);
    assert.deepEqual(headers, PARTICIPANT_EXPORT_HEADERS);
    assert.equal(sheet.getRow(2).getCell(7).value, '2026-10-01T14:00:00.000Z');
    assert.equal(sheet.getRow(2).getCell(8).value, '2026-10-20T14:00:00.000Z');
    const preview = await previewHistoricalParticipationWorkbook(response.body);
    assert.deepEqual(preview.errores_estructura, []);
    assert.equal(preview.filas[0].fecha_inscripcion, '2026-10-01T14:00:00.000Z');
    assert.equal(preview.filas[0].entrada_en, '2026-10-20T14:00:00.000Z');
    assert.equal(preview.filas[0].salida_en, '2026-10-20T16:00:00.000Z');
  } finally {
    setup.restore();
  }
});

test('historical participation import records timestamps only for finalized events', async () => {
  const statements = [];
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('SELECT estado FROM encuentro_evento')) {
      return { rows: [{ estado: 'finalizado' }] };
    }
    if (sql.includes('FROM usuario')) return { rows: [] };
    if (sql.includes('INSERT INTO encuentro_participante')) return { rows: [{ id: 31 }] };
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/participaciones/importar')
      .set('x-test-role', 'gestor_laboratorio')
      .send({
        filas: [
          {
            fila: 2,
            participante: {
              nombre: 'Ana Pérez',
              documento: '000123',
              correo: 'ana@example.edu',
              rol: 'Docente',
              facultad: 'Ingeniería',
              laboratorio: 'Lab 1',
            },
            fecha_inscripcion: '2026-10-01T14:00:00.000Z',
            entrada_en: '2026-10-20T14:00:00.000Z',
            salida_en: '2026-10-20T16:00:00.000Z',
          },
        ],
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.resumen.importados, 1);
    assert.equal(response.body.resumen.certificados_eligibles, 1);
    assert.deepEqual(response.body.participantes_importados, [
      { participante_id: 31, nombre: 'Ana Pérez', completada: true },
    ]);
    const attendanceInsert = statements.find(({ sql }) =>
      sql.includes('INSERT INTO encuentro_asistencia')
    );
    assert.deepEqual(attendanceInsert.values, [
      14,
      31,
      '2026-10-20T14:00:00.000Z',
      '2026-10-20T16:00:00.000Z',
      12,
    ]);
    assert.match(attendanceInsert.sql, /entrada_por_usuario_id, salida_por_usuario_id/);
    assert.match(attendanceInsert.sql, /\$5::bigint/);

    const participantInsert = statements.find(({ sql }) =>
      sql.includes('INSERT INTO encuentro_participante')
    );
    assert.equal(participantInsert.values[8], '2026-10-01T14:00:00.000Z');
    assert.equal(participantInsert.values[9], null);
    assert.equal(participantInsert.values[10], 12);
  } finally {
    setup.restore();
  }
});

test('manual participant registration is allowed for finalized events', async () => {
  const statements = [];
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('SELECT estado FROM encuentro_evento')) {
      return { rows: [{ estado: 'finalizado' }] };
    }
    if (sql.includes('FROM usuario')) return { rows: [] };
    if (sql.includes('INSERT INTO encuentro_participante')) return { rows: [{ id: 77 }] };
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/participantes')
      .set('x-test-role', 'gestor_laboratorio')
      .send({
        nombre: 'Participante finalizado',
        documento: '123456789',
        correo: 'participante@udistrital.edu.co',
        rol: 'Docente',
        facultad: 'Ingeniería',
        laboratorio: 'Lab principal',
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.participante_id, 77);

    const insertParticipant = statements.find(({ sql }) =>
      sql.includes('INSERT INTO encuentro_participante')
    );
    assert.ok(insertParticipant);
  } finally {
    setup.restore();
  }
});

test('manager can register a missing exit after finalization and issue the certificate separately', async () => {
  const statements = [];
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('SELECT p.id, e.estado AS estado_evento')) {
      return { rows: [{ id: 31, estado_evento: 'finalizado' }] };
    }
    if (sql.includes('UPDATE encuentro_asistencia')) {
      return {
        rows: [{ participante_id: 31, salida_en: '2026-10-24T20:00:00.000Z' }],
      };
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/asistencia/salida')
      .set('x-test-role', 'gestor_laboratorio')
      .send({ documento: '000123' });

    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.salida_registrada, true);
    assert.equal(response.body.certificado_generado, false);
    assert.match(response.body.message, /generar y enviar el certificado desde Acciones/i);
    assert.equal(
      statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_certificado')),
      false
    );
    assert.equal(
      statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_envio_certificado')),
      false
    );
  } finally {
    setup.restore();
  }
});

test('manager can register a missing entry after finalization', async () => {
  const statements = [];
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('SELECT p.id, e.estado AS estado_evento')) {
      return { rows: [{ id: 32, estado_evento: 'finalizado' }] };
    }
    if (sql.includes('INSERT INTO encuentro_asistencia')) {
      return { rows: [{ entrada_en: '2026-10-24T20:00:00.000Z' }] };
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/asistencia/entrada')
      .set('x-test-role', 'gestor_laboratorio')
      .send({ documento: '000124' });

    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.entrada_en, '2026-10-24T20:00:00.000Z');
    assert.ok(statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_asistencia')));
  } finally {
    setup.restore();
  }
});

test('historical event creation stores the event as finalized', async () => {
  const storageRoot = path.join(root, 'private', `encuentros-historical-event-test-${process.pid}`);
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const pdfDocument = await PDFDocument.create();
  pdfDocument.addPage([300, 200]);
  const pdfBuffer = Buffer.from(await pdfDocument.save());
  const bannerBuffer = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  let insertValues;
  let insertSql;
  let alreadyEnded = true;
  let insertCount = 0;
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql, values) => {
      if (sql.includes('AS ya_finalizado')) return { rows: [{ ya_finalizado: alreadyEnded }] };
      if (sql.includes('INSERT INTO encuentro_evento')) {
        insertValues = values;
        insertSql = sql;
        insertCount += 1;
        return { rows: [{ id: 55 }] };
      }
      return { rows: [] };
    });
    const submitEvent = () =>
      request(setup.app)
        .post('/encuentros/api/eventos')
        .set('x-test-role', 'admin')
        .field('nombre', 'Encuentro histórico')
        .field('organizador', 'MiLab')
        .field('fecha', '2026-10-20')
        .field('hora_inicio', '09:00')
        .field('hora_fin', '10:00')
        .field('lugar', 'Sede')
        .field('evento_historico', 'true')
        .field(
          'plantilla_config',
          JSON.stringify({ qr_verificacion: { type: 'qr', x: 12, y: 12, width: 40 } })
        )
        .attach('plantilla_pdf', pdfBuffer, {
          filename: 'certificado.pdf',
          contentType: 'application/pdf',
        })
        .attach('banner', bannerBuffer, {
          filename: 'banner.png',
          contentType: 'image/png',
        });
    const response = await submitEvent();

    assert.equal(response.status, 201);
    assert.equal(response.body.evento_id, 55);
    assert.equal(response.body.estado, 'finalizado');
    assert.equal(insertValues[11], true);
    assert.match(insertSql, /CASE WHEN \$12::boolean THEN 'finalizado' ELSE 'programado' END/);
    assert.equal(insertValues[7], null);
    assert.equal(insertValues[8], null);
    assert.deepEqual(insertValues[13], bannerBuffer);
    assert.deepEqual(insertValues[14], pdfBuffer);
    assert.match(insertSql, /banner_data, plantilla_pdf_data/);
    await assert.rejects(fs.access(storageRoot), { code: 'ENOENT' });

    alreadyEnded = false;
    const futureEvent = await submitEvent();
    assert.equal(futureEvent.status, 400);
    assert.match(futureEvent.body.message, /fecha y hora de finalización ya transcurridas/i);
    assert.equal(insertCount, 1);
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('scheduled event editing persists uploaded template and banner bytes', async () => {
  const pdfDocument = await PDFDocument.create();
  pdfDocument.addPage([300, 200]);
  const pdfBuffer = Buffer.from(await pdfDocument.save());
  const bannerBuffer = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  let updateValues;
  let updateSql;
  const setup = buildTestApp(async (sql, values) => {
    if (sql.includes('FROM encuentro_evento') && sql.includes('WHERE id = $1 AND activo = TRUE')) {
      return {
        rows: [
          {
            id: 14,
            estado: 'programado',
            nombre: 'Encuentro actual',
            descripcion: '',
            fecha: '2027-10-20',
            hora_inicio: '09:00',
            hora_fin: '10:00',
            lugar: 'Sede',
            organizador: 'MiLab',
            plantilla_config: { qr_verificacion: { type: 'qr', x: 12, y: 12, width: 40 } },
          },
        ],
      };
    }
    if (sql.includes('UPDATE encuentro_evento')) {
      updateValues = values;
      updateSql = sql;
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .put('/encuentros/api/eventos/14')
      .set('x-test-role', 'admin')
      .field('nombre', 'Encuentro actualizado')
      .field('descripcion', 'Descripción')
      .field('fecha', '2027-10-20')
      .field('hora_inicio', '09:00')
      .field('hora_fin', '10:00')
      .field('lugar', 'Sede')
      .field('organizador', 'MiLab')
      .field(
        'plantilla_config',
        JSON.stringify({ qr_verificacion: { type: 'qr', x: 12, y: 12, width: 40 } })
      )
      .attach('plantilla_pdf', pdfBuffer, {
        filename: 'certificado-actualizado.pdf',
        contentType: 'application/pdf',
      })
      .attach('banner', bannerBuffer, {
        filename: 'banner.png',
        contentType: 'image/png',
      });

    assert.equal(response.status, 200);
    assert.deepEqual(updateValues[8], bannerBuffer);
    assert.deepEqual(updateValues[9], pdfBuffer);
    assert.match(updateSql, /banner_data = COALESCE\(\$9::bytea, banner_data\)/);
    assert.match(updateSql, /plantilla_pdf_data = COALESCE\(\$10::bytea, plantilla_pdf_data\)/);
  } finally {
    setup.restore();
  }
});

test('certificate generation can omit email while still linking the participation medal', async () => {
  const storageRoot = path.join(root, 'private', `encuentros-no-email-test-${process.pid}`);
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const pdfDocument = await PDFDocument.create();
  pdfDocument.addPage([300, 200]);
  const templateBuffer = Buffer.from(await pdfDocument.save());
  const templateConfig = {
    qr_verificacion: { type: 'qr', x: 12, y: 12, width: 40 },
  };
  const participant = {
    participante_id: 31,
    evento_id: 14,
    nombre: 'Ana Pérez',
    documento: '000123',
    documento_normalizado: '000123',
    correo: 'ana@example.edu',
    rol: 'Docente',
    facultad: 'Ingeniería',
    laboratorio: 'Lab 1',
    evento: 'Encuentro histórico',
    fecha_evento: '2026-10-20',
    lugar: 'Sede',
    organizador: 'MiLab',
    plantilla_pdf_path: null,
    plantilla_pdf_data: templateBuffer,
    plantilla_config: templateConfig,
    entrada_en: new Date('2026-10-20T14:00:00.000Z'),
    salida_en: new Date('2026-10-20T16:00:00.000Z'),
  };
  const statements = [];
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql, values) => {
      statements.push({ sql, values });
      if (sql.includes('FOR UPDATE OF p, e')) return { rows: [participant] };
      if (sql.includes('SELECT 1') && sql.includes('FROM encuentro_participante p')) {
        return { rows: [{ id: 31 }] };
      }
      if (
        sql.includes('SELECT id, estado, email_estado FROM encuentro_certificado') &&
        !sql.includes('FOR UPDATE')
      ) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO encuentro_certificado')) {
        return { rows: [{ id: 88, estado: 'valido', email_estado: 'pendiente' }] };
      }
      if (sql.includes('FROM encuentro_certificado c') && sql.includes('FOR UPDATE OF c')) {
        return {
          rows: [
            {
              certificado_id: 88,
              evento_id: 14,
              participante_id: 31,
              documento_normalizado: '000123',
              entrada_en: participant.entrada_en,
              salida_en: participant.salida_en,
              certificado_estado: 'valido',
            },
          ],
        };
      }
      if (sql.includes('FROM usuario')) return { rows: [{ id: 12 }] };
      if (sql.includes('UPDATE encuentro_participante') && sql.includes('RETURNING usuario_id')) {
        return { rows: [{ usuario_id: 12 }] };
      }
      if (sql.includes('INSERT INTO encuentro_logro')) return { rows: [{ id: 77 }] };
      return { rows: [] };
    });

    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/participantes/31/certificado/generar')
      .set('x-test-role', 'admin')
      .send({ enviar_correo: false });

    assert.equal(response.status, 200);
    assert.equal(response.body.certificado_id, 88);
    assert.equal(response.body.correo_omitido, true);
    assert.equal(response.body.medalla_otorgada, true);
    assert.ok(statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_logro')));
    assert.ok(
      !statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_envio_certificado'))
    );
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('manual medal assignment does not trigger certificate email delivery', async () => {
  const statements = [];
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('c.id AS certificado_id') && sql.includes('FROM encuentro_participante p')) {
      return {
        rows: [
          {
            certificado_id: 88,
            certificado_estado: 'valido',
          },
        ],
      };
    }
    if (sql.includes('FROM encuentro_certificado c') && sql.includes('FOR UPDATE OF c')) {
      return {
        rows: [
          {
            certificado_id: 88,
            evento_id: 14,
            participante_id: 31,
            documento_normalizado: '000123',
            entrada_en: new Date('2026-10-20T14:00:00.000Z'),
            salida_en: new Date('2026-10-20T16:00:00.000Z'),
            certificado_estado: 'valido',
          },
        ],
      };
    }
    if (sql.includes('FROM usuario')) return { rows: [{ id: 12 }] };
    if (sql.includes('UPDATE encuentro_participante') && sql.includes('RETURNING usuario_id')) {
      return { rows: [{ usuario_id: 12 }] };
    }
    if (sql.includes('INSERT INTO encuentro_logro')) return { rows: [{ id: 77 }] };
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/participantes/31/medalla/asignar')
      .set('x-test-role', 'admin')
      .send({});

    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.certificado_id, 88);
    assert.equal(response.body.certificado_generado, false);
    assert.equal(response.body.correo_enviado, false);
    assert.equal(response.body.medalla_otorgada, true);
    assert.ok(statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_logro')));
    assert.equal(
      statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_envio_certificado')),
      false
    );
  } finally {
    setup.restore();
  }
});

test('certificate download rebuilds a missing file from stored snapshots', async () => {
  const storageRoot = path.join(root, 'private', `encuentros-download-rebuild-${process.pid}`);
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const certificateRelativePath = 'certificates/14/RECOVER-DOWNLOAD.pdf';
  const certificatePath = path.join(storageRoot, certificateRelativePath);
  const templateConfig = {
    nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
    qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
  };
  const templatePdf = await PDFDocument.create();
  templatePdf.addPage([400, 240]);
  const templateBuffer = Buffer.from(await templatePdf.save());
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql) => {
      if (sql.includes('SELECT plantilla_pdf_data FROM encuentro_evento')) {
        return { rows: [{ plantilla_pdf_data: templateBuffer }] };
      }
      if (sql.includes('c.token_verificacion') && sql.includes('FROM encuentro_certificado c')) {
        return {
          rows: [
            {
              archivo_actual: certificateRelativePath,
              codigo: 'RECOVER-DOWNLOAD',
              evento_id: 14,
              token_verificacion:
                '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
              plantilla_pdf_path: null,
              plantilla_config_snapshot: templateConfig,
              datos_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                correo: 'ana@example.edu',
                facultad: 'Ingeniería',
                laboratorio: 'Lab 1',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                rol: 'Docente',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'RECOVER-DOWNLOAD',
              },
            },
          ],
        };
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .get('/encuentros/api/certificados/84/descargar')
      .set('x-test-role', 'admin')
      .buffer(true)
      .parse((incoming, callback) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(response.status, 200);
    assert.ok(Buffer.isBuffer(response.body));
    assert.match(response.headers['content-disposition'], /certificado-RECOVER-DOWNLOAD\.pdf/i);
    assert.ok((await fs.stat(certificatePath)).size > 0);
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('certificate download returns unavailable when template file is missing', async () => {
  const storageRoot = path.join(root, 'private', `encuentros-download-fallback-${process.pid}`);
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const certificateRelativePath = 'certificates/14/FALLBACK-DOWNLOAD.pdf';
  const certificatePath = path.join(storageRoot, certificateRelativePath);
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql) => {
      if (sql.includes('c.token_verificacion') && sql.includes('FROM encuentro_certificado c')) {
        return {
          rows: [
            {
              archivo_actual: certificateRelativePath,
              codigo: 'FALLBACK-DOWNLOAD',
              token_verificacion:
                'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
              plantilla_pdf_path: 'templates/missing-template.pdf',
              plantilla_config: {
                nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
                qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
              },
              plantilla_config_snapshot: {
                nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
                qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
              },
              datos_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-DOWNLOAD',
              },
              datos_snapshot_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-DOWNLOAD',
              },
              latest_archivo_path: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .get('/encuentros/api/certificados/85/descargar')
      .set('x-test-role', 'admin');

    assert.equal(response.status, 404);
    assert.equal(response.body.ok, false);
    assert.match(response.body.message, /archivo del certificado no está disponible/i);
    await assert.rejects(fs.stat(certificatePath));
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('certificate download for attendees falls back to backup PDF when template is missing', async () => {
  const storageRoot = path.join(
    root,
    'private',
    `encuentros-download-attendee-fallback-${process.pid}`
  );
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const certificateRelativePath = 'certificates/14/FALLBACK-ATTENDEE.pdf';
  const certificatePath = path.join(storageRoot, certificateRelativePath);
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql) => {
      if (sql.includes('c.token_verificacion') && sql.includes('FROM encuentro_certificado c')) {
        return {
          rows: [
            {
              archivo_actual: certificateRelativePath,
              codigo: 'FALLBACK-ATTENDEE',
              token_verificacion:
                'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
              plantilla_pdf_path: 'templates/missing-template.pdf',
              plantilla_config: {
                nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
                qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
              },
              plantilla_config_snapshot: {
                nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
                qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
              },
              datos_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-ATTENDEE',
              },
              datos_snapshot_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-ATTENDEE',
              },
              latest_archivo_path: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .get('/encuentros/api/certificados/86/descargar')
      .set('x-test-role', 'estudiante')
      .buffer(true)
      .parse((incoming, callback) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(response.status, 200);
    assert.ok(Buffer.isBuffer(response.body));
    assert.match(response.headers['content-disposition'], /certificado-FALLBACK-ATTENDEE\.pdf/i);
    assert.ok((await fs.stat(certificatePath)).size > 0);
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('certificate download for owner admin session also falls back to backup PDF', async () => {
  const storageRoot = path.join(
    root,
    'private',
    `encuentros-download-owner-admin-fallback-${process.pid}`
  );
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const certificateRelativePath = 'certificates/14/FALLBACK-OWNER-ADMIN.pdf';
  const certificatePath = path.join(storageRoot, certificateRelativePath);
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql) => {
      if (sql.includes('c.token_verificacion') && sql.includes('FROM encuentro_certificado c')) {
        return {
          rows: [
            {
              archivo_actual: certificateRelativePath,
              codigo: 'FALLBACK-OWNER-ADMIN',
              token_verificacion:
                'abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
              plantilla_pdf_path: 'templates/missing-template.pdf',
              plantilla_config: {
                nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
                qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
              },
              plantilla_config_snapshot: {
                nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
                qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
              },
              datos_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-OWNER-ADMIN',
              },
              datos_snapshot_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-OWNER-ADMIN',
              },
              es_propietario: true,
              latest_archivo_path: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .get('/encuentros/api/certificados/87/descargar')
      .set('x-test-role', 'admin')
      .buffer(true)
      .parse((incoming, callback) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(response.status, 200);
    assert.ok(Buffer.isBuffer(response.body));
    assert.match(response.headers['content-disposition'], /certificado-FALLBACK-OWNER-ADMIN\.pdf/i);
    assert.ok((await fs.stat(certificatePath)).size > 0);
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('certificate download upgrades previously generated fallback when template is restored', async () => {
  const storageRoot = path.join(
    root,
    'private',
    `encuentros-download-upgrade-fallback-${process.pid}`
  );
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const templateRelativePath = 'templates/template-upgrade.pdf';
  const certificateRelativePath = 'certificates/14/FALLBACK-UPGRADE.pdf';
  const templatePath = path.join(storageRoot, templateRelativePath);
  const certificatePath = path.join(storageRoot, certificateRelativePath);
  const templateConfig = {
    nombre: { x: 120, y: 80, fontSize: 18, align: 'center' },
    qr_verificacion: { type: 'qr', x: 24, y: 24, width: 70 },
  };
  const templatePdf = await PDFDocument.create();
  templatePdf.addPage([400, 240]);
  const templateBuffer = Buffer.from(await templatePdf.save());
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    await fs.mkdir(path.dirname(templatePath), { recursive: true });
    await fs.writeFile(templatePath, templateBuffer);
    await fs.mkdir(path.dirname(certificatePath), { recursive: true });
    await fs.writeFile(
      certificatePath,
      Buffer.from(
        '%PDF-1.4\nEste archivo se reconstruyó desde el respaldo del certificado.\n%%EOF',
        'utf8'
      )
    );
    setup = buildTestApp(async (sql) => {
      if (sql.includes('c.token_verificacion') && sql.includes('FROM encuentro_certificado c')) {
        return {
          rows: [
            {
              archivo_actual: certificateRelativePath,
              codigo: 'FALLBACK-UPGRADE',
              token_verificacion:
                '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
              plantilla_pdf_path: templateRelativePath,
              plantilla_config_snapshot: templateConfig,
              datos_snapshot: {
                nombre: 'Ana Pérez',
                documento: '000123',
                evento: 'Encuentro',
                fecha_evento: '20/10/2026',
                lugar: 'Sede',
                organizador: 'MiLab',
                fecha_emision: '20 de octubre de 2026',
                codigo_certificado: 'FALLBACK-UPGRADE',
              },
              latest_archivo_path: null,
              es_propietario: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .get('/encuentros/api/certificados/88/descargar')
      .set('x-test-role', 'admin')
      .buffer(true)
      .parse((incoming, callback) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(response.status, 200);
    const regenerated = await fs.readFile(certificatePath);
    assert.equal(
      regenerated.includes(
        Buffer.from('Este archivo se reconstruyó desde el respaldo del certificado.', 'utf8')
      ),
      false
    );
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('manual medal assignment creates fallback certificate when template file is missing', async () => {
  const storageRoot = path.join(
    root,
    'private',
    `encuentros-medal-fallback-generation-${process.pid}`
  );
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const statements = [];
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql, values) => {
      statements.push({ sql, values });
      if (sql.includes('c.id AS certificado_id') && sql.includes('FROM encuentro_participante p')) {
        return { rows: [{ certificado_id: null, certificado_estado: null }] };
      }
      if (sql.includes('FOR UPDATE OF p, e')) {
        return {
          rows: [
            {
              participante_id: 31,
              evento_id: 14,
              nombre: 'Ana Pérez',
              documento: '000123',
              documento_normalizado: '000123',
              correo: 'ana@example.edu',
              rol: 'Docente',
              facultad: 'Ingeniería',
              laboratorio: 'Lab 1',
              entrada_en: new Date('2026-10-20T14:00:00.000Z'),
              salida_en: new Date('2026-10-20T16:00:00.000Z'),
              evento: 'Encuentro histórico',
              fecha_evento: '2026-10-20',
              lugar: 'Sede',
              organizador: 'MiLab',
              plantilla_pdf_path: 'templates/missing.pdf',
              plantilla_config: {
                qr_verificacion: { type: 'qr', x: 12, y: 12, width: 40 },
              },
            },
          ],
        };
      }
      if (
        sql.includes('SELECT id, estado, email_estado FROM encuentro_certificado') &&
        !sql.includes('FOR UPDATE')
      ) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO encuentro_certificado')) {
        return { rows: [{ id: 99, estado: 'valido', email_estado: 'pendiente' }] };
      }
      if (sql.includes('FROM encuentro_certificado c') && sql.includes('FOR UPDATE OF c')) {
        return {
          rows: [
            {
              certificado_id: 99,
              evento_id: 14,
              participante_id: 31,
              documento_normalizado: '000123',
              entrada_en: new Date('2026-10-20T14:00:00.000Z'),
              salida_en: new Date('2026-10-20T16:00:00.000Z'),
              certificado_estado: 'valido',
            },
          ],
        };
      }
      if (sql.includes('FROM usuario')) return { rows: [{ id: 12 }] };
      if (sql.includes('UPDATE encuentro_participante') && sql.includes('RETURNING usuario_id')) {
        return { rows: [{ usuario_id: 12 }] };
      }
      if (sql.includes('INSERT INTO encuentro_logro')) return { rows: [{ id: 77 }] };
      return { rows: [] };
    });

    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/participantes/31/medalla/asignar')
      .set('x-test-role', 'admin')
      .send({});

    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    const insertCertificate = statements.find(({ sql }) =>
      sql.includes('INSERT INTO encuentro_certificado')
    );
    assert.ok(insertCertificate);
    const certificateRelativePath = insertCertificate.values[4];
    assert.ok((await fs.stat(path.join(storageRoot, certificateRelativePath))).size > 0);
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('certificate generation reports a recoverable error when template file is missing', async () => {
  const storageRoot = path.join(root, 'private', `encuentros-missing-template-test-${process.pid}`);
  const previousStorageRoot = process.env.ENCUENTROS_STORAGE_DIR;
  const templateConfig = {
    qr_verificacion: { type: 'qr', x: 12, y: 12, width: 40 },
  };
  const participant = {
    participante_id: 31,
    evento_id: 14,
    nombre: 'Ana Pérez',
    documento: '000123',
    documento_normalizado: '000123',
    correo: 'ana@example.edu',
    rol: 'Docente',
    facultad: 'Ingeniería',
    laboratorio: 'Lab 1',
    evento: 'Encuentro histórico',
    fecha_evento: '2026-10-20',
    lugar: 'Sede',
    organizador: 'MiLab',
    plantilla_pdf_path: 'templates/missing.pdf',
    plantilla_config: templateConfig,
    entrada_en: new Date('2026-10-20T14:00:00.000Z'),
    salida_en: new Date('2026-10-20T16:00:00.000Z'),
  };
  const statements = [];
  let setup;
  process.env.ENCUENTROS_STORAGE_DIR = storageRoot;

  try {
    setup = buildTestApp(async (sql, values) => {
      statements.push({ sql, values });
      if (sql.includes('FOR UPDATE OF p, e')) return { rows: [participant] };
      if (sql.includes('SELECT 1') && sql.includes('FROM encuentro_participante p')) {
        return { rows: [{ id: 31 }] };
      }
      if (
        sql.includes('SELECT id, estado, email_estado FROM encuentro_certificado') &&
        !sql.includes('FOR UPDATE')
      ) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    const response = await request(setup.app)
      .post('/encuentros/api/eventos/14/participantes/31/certificado/generar')
      .set('x-test-role', 'admin')
      .send({ enviar_correo: false });

    assert.equal(response.status, 409);
    assert.match(response.body.message, /plantilla pdf del evento no está disponible/i);
    assert.equal(
      statements.some(({ sql }) => sql.includes('INSERT INTO encuentro_certificado')),
      false
    );
  } finally {
    setup?.restore();
    if (previousStorageRoot === undefined) delete process.env.ENCUENTROS_STORAGE_DIR;
    else process.env.ENCUENTROS_STORAGE_DIR = previousStorageRoot;
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});

test('finalized encounter report downloads an aggregate PDF grouped by faculty', async () => {
  const statements = [];
  const setup = buildTestApp(async (sql, values) => {
    statements.push({ sql, values });
    if (sql.includes('FROM encuentro_evento e')) {
      return {
        rows: [
          {
            id: 14,
            nombre: 'Encuentro de prueba',
            fecha: '2026-10-20',
            hora_inicio: '09:00',
            hora_fin: '10:00',
            lugar: 'Sede',
            organizador: 'MiLab',
            estado: 'finalizado',
            total_participantes: 70,
            entradas: 69,
            salidas: 50,
            sin_entrada: 1,
            dentro_sin_salida: 19,
            certificados_generados: 50,
            certificados_enviados: 45,
            certificados_pendientes: 2,
            certificados_con_error: 3,
            registros_post_cierre: 1,
            salidas_post_cierre: 1,
            certificados_enviados_post_cierre: 1,
            participantes_con_gestion_post_cierre: 2,
          },
        ],
      };
    }
    if (
      sql.includes('FROM encuentro_participante p') &&
      sql.includes('GROUP BY COALESCE(NULLIF(BTRIM(p.facultad)')
    ) {
      return {
        rows: [
          {
            facultad: 'Facultad de Ciencias Matemáticas, Naturales y Educación',
            registrados: 1,
            con_entrada: 1,
            completaron: 1,
          },
          {
            facultad: 'Facultad con mayor participación',
            registrados: 69,
            con_entrada: 68,
            completaron: 49,
          },
        ],
      };
    }
    if (sql.includes('FROM encuentro_participante p') && sql.includes('p.laboratorio')) {
      return {
        rows: [
          {
            nombre: 'Ana Pérez',
            documento: '000123',
            correo: 'ana@example.edu',
            facultad: 'Facultad de Ciencias Matemáticas, Naturales y Educación',
            laboratorio: 'Lab 1',
            estado_asistencia: 'completada',
            estado_certificado: 'enviado',
            registro_post_cierre: false,
            salida_post_cierre: true,
            certificado_enviado_post_cierre: true,
          },
          {
            nombre: 'Bruno Díaz',
            documento: '000124',
            correo: 'bruno@example.edu',
            facultad: 'Facultad con mayor participación',
            laboratorio: 'Lab 2',
            estado_asistencia: 'en_curso',
            estado_certificado: 'pendiente',
            registro_post_cierre: true,
            salida_post_cierre: false,
            certificado_enviado_post_cierre: false,
          },
          ...Array.from({ length: 68 }, (_, index) => ({
            nombre: `Participante ${index + 3}`,
            documento: `100${index + 1}`,
            correo: `participante${index + 3}@example.edu`,
            facultad: 'Facultad con mayor participación',
            laboratorio: `Lab ${(index % 3) + 1}`,
            estado_asistencia: index < 49 ? 'completada' : index < 67 ? 'en_curso' : 'sin_entrada',
            estado_certificado: index < 45 ? 'enviado' : index < 48 ? 'pendiente' : 'error',
            registro_post_cierre: false,
            salida_post_cierre: false,
            certificado_enviado_post_cierre: false,
          })),
        ],
      };
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .get('/encuentros/api/eventos/14/informe.pdf')
      .set('x-test-role', 'gestor_laboratorio');

    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /application\/pdf/);
    assert.match(response.headers['content-disposition'], /informe-encuentro-14\.pdf/);
    assert.ok(Buffer.isBuffer(response.body));
    assert.equal(response.body.subarray(0, 5).toString(), '%PDF-');
    const imageObjects = response.body.toString('latin1').match(/\/Subtype\s*\/Image/g) || [];
    assert.ok(imageObjects.length >= 2, 'PDF should embed the MiLab and university logos');
    assert.equal(statements.length, 3);
    const facultiesQuery = statements.find(({ sql }) =>
      /ORDER BY registrados ASC, facultad ASC/.test(sql)
    );
    assert.ok(facultiesQuery);
    const reportQuery = statements[0].sql;
    assert.match(reportQuery, /AT TIME ZONE 'America\/Bogota'/);

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await pdfjs.getDocument({
      data: new Uint8Array(response.body),
      verbosity: 0,
    }).promise;
    try {
      let reportText = '';
      let firstPageText = '';
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        const pageText = content.items.map((item) => item.str).join(' ');
        reportText += ` ${pageText}`;
        if (pageNumber === 1) firstPageText = pageText;
        const footer = content.items.find((item) =>
          item.str.includes('Reporte generado por MiLab')
        );
        const pageLabel = content.items.find((item) => item.str === `Página ${pageNumber}`);
        assert.ok(footer, `page ${pageNumber} should contain the report footer`);
        assert.ok(pageLabel, `page ${pageNumber} should contain its page number`);
        const footerY = footer.transform[5];
        const bodyYPositions = content.items
          .filter(
            (item) =>
              item.str.trim() &&
              !item.str.includes('Reporte generado por MiLab') &&
              !item.str.startsWith('Página ')
          )
          .map((item) => item.transform[5]);
        assert.ok(
          Math.min(...bodyYPositions) > footerY + 12,
          `page ${pageNumber} content should not overlap its footer`
        );
      }
      assert.ok(pdf.numPages >= 2, 'the report should paginate the full participant list');
      assert.match(reportText, /Informe del encuentro/);
      assert.match(reportText, /Registrados activos/);
      assert.match(reportText, /Resumen de participantes\s+por facultad/);
      assert.match(reportText, /Anexo\s+·\s+Listado/);
      assert.match(reportText, /Gestiones posteriores al cierre/);
      assert.match(reportText, /Post-cierre/);
      assert.doesNotMatch(
        reportText,
        /Siguientes mejoras|Agregar anexo opcional|Incluir comparativo|Destacar alertas operativas|ranking Top 5/i
      );
      assert.match(firstPageText, /Registrados activos/);
      assert.match(firstPageText, /Resumen de participantes\s+por facultad/);
      assert.match(firstPageText, /Gestiones posteriores al cierre/);
      assert.match(firstPageText, /Facultad de Ciencias Matemáticas, Naturales y\s+Educación/);
      assert.match(reportText, /Facultad con mayor participación/);
      assert.ok(
        reportText.indexOf('Facultad de Ciencias Matemáticas, Naturales y') <
          reportText.indexOf('Facultad con mayor participación')
      );
    } finally {
      await pdf.destroy();
    }
  } finally {
    setup.restore();
  }
});

test('encounter report is unavailable before the event is finalized', async () => {
  let queries = 0;
  const setup = buildTestApp(async (sql) => {
    queries += 1;
    if (sql.includes('FROM encuentro_evento e')) {
      return { rows: [{ id: 14, estado: 'en_curso' }] };
    }
    return { rows: [] };
  });

  try {
    const response = await request(setup.app)
      .get('/encuentros/api/eventos/14/informe.pdf')
      .set('x-test-role', 'gestor_laboratorio');

    assert.equal(response.status, 409);
    assert.match(response.body.message, /cuando el encuentro haya finalizado/i);
    assert.equal(queries, 1);
  } finally {
    setup.restore();
  }
});

test('public certificate verification exposes only required certificate data', async () => {
  let queryCount = 0;
  const setup = buildTestApp(async () => {
    queryCount += 1;
    return {
      rows: [
        {
          codigo: 'CERTIFICADO-123',
          estado: 'valido',
          fecha_emision: '2026-10-20T10:00:00.000Z',
          evento: 'Encuentro institucional',
          fecha_evento: '2026-10-20',
          participante: 'Participante de prueba',
        },
      ],
    };
  });

  try {
    const response = await request(setup.app).get(`/encuentros/verificar/${'a'.repeat(64)}`);
    assert.equal(response.status, 200);
    assert.match(response.text, /Encuentro institucional/);
    assert.match(response.text, /Participante de prueba/);
    assert.doesNotMatch(response.text, /documento|correo/i);
    assert.equal(queryCount, 1);

    const invalid = await request(setup.app).get('/encuentros/verificar/not-a-token');
    assert.equal(invalid.status, 200);
    assert.match(invalid.text, /no existe o no es válido/);
    assert.equal(queryCount, 1);
  } finally {
    setup.restore();
  }
});

test('personal achievements are scoped to the authenticated MiLab user', async () => {
  const queryCalls = [];
  const setup = buildTestApp(async (sql, values) => {
    queryCalls.push({ sql, values });
    if (sql.includes('FROM encuentro_logro')) {
      assert.match(sql, /WHERE l\.usuario_id = \$1/);
      return {
        rows: [{ id: 4, evento: 'Encuentro institucional', codigo_certificado: 'CERT-123' }],
      };
    }

    assert.match(sql, /FROM prestamo_laboratorista_medalla/);
    assert.match(sql, /WHERE medalla\.usuario_id = \$1/);
    return {
      rows: [
        { nivel: 2, laboratorios: 'Laboratorio A, Laboratorio B', fecha_obtencion: '2025-01-10' },
      ],
    };
  });

  try {
    const response = await request(setup.app)
      .get('/encuentros/api/mis-logros')
      .set('x-test-role', 'estudiante');
    assert.equal(response.status, 200);
    assert.equal(response.body.logros[0].codigo_certificado, 'CERT-123');
    assert.deepEqual(
      queryCalls.map((call) => call.values),
      [[12], [12]]
    );
    assert.deepEqual(response.body.medallas_laboratorios[0], {
      tipo: 'laboratorio',
      nivel: 2,
      titulo: 'Laboratorista MiLab · Nivel 2',
      descripcion: 'Configuraste y activaste 2 laboratorios: Laboratorio A, Laboratorio B.',
      fecha_obtencion: '2025-01-10',
    });
  } finally {
    setup.restore();
  }
});
