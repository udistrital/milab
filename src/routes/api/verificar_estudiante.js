const express = require('express');
const pool = require('../../libs/db');
const { getAcademicServicePath, requestOati } = require('../../libs/oati-client');
const { sgaDebtService } = require('../../libs/oati-debts');
const { ensurePerfilEstudiante, resolveUsuarioIdForStudent } = require('../../libs/user-identity');
const {
  collectStudentCodigos,
  selectStudentRecordForDocumento,
} = require('../../libs/oati-student-record');
const { requireRoles } = require('../middlewares/auth');
const { respondOatiUnavailable } = require('../middlewares/error-handler');
const { registerPazYSalvoAuditEntry } = require('../../libs/paz-y-salvo-audit');
const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: false }));

const requireVerificationAccess = requireRoles(['admin', 'laboratorista', 'coordinador'], {
  message: '¡Acceso denegado!',
  message2: 'No tienes permisos para ver esta página',
  limit: 'noSession',
});

const requireVerificationAction = requireRoles(['admin', 'laboratorista', 'coordinador'], {
  message: '¡Acceso denegado!',
  message2: 'No tienes permisos para realizar esta acción',
  limit: 'noSession',
});

function normalizeAcademicStatus(value) {
  return (value || '').toString().trim().toUpperCase();
}

function isEgresadoStatus(value) {
  return normalizeAcademicStatus(value) === 'EGRESADO';
}

function isTestEnvironment() {
  return (
    String(process.env.NODE_ENV || '')
      .trim()
      .toLowerCase() === 'test'
  );
}

function extractOasStudentRecords(payload) {
  if (!payload) return [];

  const nested = payload?.datosEstudianteCollection?.datosBasicosEstudiante;
  if (Array.isArray(nested)) return nested;
  if (nested) return [nested];

  const flat = payload?.datosBasicosEstudiante;
  if (Array.isArray(flat)) return flat;
  if (flat) return [flat];

  return [];
}

async function resolveStudentEmail(documento, codigo) {
  const codigoParam = codigo ? String(codigo) : null;

  const result = await pool.query(
    `
      SELECT correo
      FROM (
        SELECT u.correo, u.documento, 1 AS priority
        FROM usuario u
        WHERE ($1::text <> '0' AND u.documento = $1::text)
          OR ($2::text IS NOT NULL AND u.codigo::text = $2::text)
      ) candidates
      WHERE correo IS NOT NULL
        AND correo <> ''
        AND LOWER(correo) <> LOWER(documento::text || '@udistrital.edu.co')
        AND LOWER(correo) NOT LIKE 'no-email+%@placeholder.milab.local'
      ORDER BY priority
      LIMIT 1
    `,
    [documento, codigoParam]
  );

  return result.rows[0]?.correo || '';
}

router.get('/', requireVerificationAccess, (req, res) => {
  res.render('home/verificar_estudiante', { error: null });
});

router.post('/', requireVerificationAction, async (req, res) => {
  const requestBody = req.body || {};
  const { tipo_busqueda, valor_busqueda } = requestBody;

  if (!valor_busqueda) {
    return res.render('home/verificar_estudiante', {
      error: 'Por favor ingrese un número de documento o código',
    });
  }

  try {
    // 1. Consultar OAS para obtener datos del estudiante
    let servicePath;
    if (tipo_busqueda === 'codigo') {
      servicePath = getAcademicServicePath(`datos_basicos_estudiante/${valor_busqueda}`);
    } else {
      servicePath = getAcademicServicePath(`datos_basicos_activos_cedula/${valor_busqueda}`);
    }

    const datosEstudiante = await requestOati(servicePath);

    const studentRecords = extractOasStudentRecords(datosEstudiante);

    if (!studentRecords.length) {
      return res.render('home/verificar_estudiante', {
        error: 'Estudiante no encontrado en el sistema académico (OAS) o no activo.',
      });
    }

    let ultimoEstudiante;
    let codigosPersona = collectStudentCodigos(studentRecords);
    if (tipo_busqueda === 'codigo') {
      ultimoEstudiante = studentRecords.at(-1);
      const documentoRegistro = String(ultimoEstudiante?.documento || '').trim();
      if (!isTestEnvironment() && /^\d+$/.test(documentoRegistro) && documentoRegistro !== '0') {
        try {
          const registrosPorCedula = extractOasStudentRecords(
            await requestOati(
              getAcademicServicePath(`datos_basicos_activos_cedula/${documentoRegistro}`)
            )
          );
          if (registrosPorCedula.length) {
            codigosPersona = collectStudentCodigos(registrosPorCedula, ...codigosPersona);
            const seleccion = await selectStudentRecordForDocumento(
              registrosPorCedula,
              documentoRegistro
            );
            // Solo se reemplaza el registro buscado cuando MILab tiene un código asociado válido.
            if (seleccion.matchedAssociation) ultimoEstudiante = seleccion.record;
          }
        } catch (lookupError) {
          if (lookupError?.code === 'OATI_UNAVAILABLE') {
            throw lookupError;
          }
          console.error('Error consultando registros OATI por cédula del estudiante:', lookupError);
        }
      }
    } else {
      ultimoEstudiante = (await selectStudentRecordForDocumento(studentRecords, valor_busqueda))
        .record;
    }

    const con_codigo = ultimoEstudiante.codigo;
    const con_nombre = ultimoEstudiante.nombre;
    const con_carrera_code = ultimoEstudiante.carrera;
    const con_estado_code = ultimoEstudiante.estado;
    // Si buscamos por código, el documento viene en la respuesta. Si es por documento, es el valor de búsqueda (o el de la respuesta).
    // Si el documento es null, undefined o 'N/A', y la búsqueda fue por código, asignamos '0'.
    let documento =
      ultimoEstudiante.documento || (tipo_busqueda === 'documento' ? valor_busqueda : '0');
    if (!documento || documento === 'undefined' || documento === 'null') {
      documento = '0';
    }

    // Obtener nombre de la carrera y estado
    let con_carrera_nombre = con_carrera_code;
    let con_estado_nombre = con_estado_code;

    try {
      const carreraResponse = await requestOati(
        getAcademicServicePath(`carrera/${con_carrera_code}`)
      );
      if (carreraResponse?.carrerasCollection?.carrera) {
        con_carrera_nombre = carreraResponse.carrerasCollection.carrera[0].nombre;
      }
    } catch (apiError) {
      if (apiError?.code === 'OATI_UNAVAILABLE') {
        throw apiError;
      }
      console.error('Error consultando detalles de carrera:', apiError);
    }

    if (isTestEnvironment()) {
      console.warn(
        '[OATI] Se omite la consulta estados_codigo en pruebas; se conservará el código del estado.'
      );
    } else {
      try {
        const estadoResponse = await requestOati(
          getAcademicServicePath(`estados_codigo/${con_estado_code}`)
        );
        if (estadoResponse?.estado?.nombre) {
          con_estado_nombre = estadoResponse.estado.nombre;
        }
      } catch (apiError) {
        if (apiError?.code === 'OATI_UNAVAILABLE') {
          throw apiError;
        }
        console.error('Error consultando el detalle del estado académico:', apiError);
      }
    }

    if (isEgresadoStatus(con_estado_nombre)) {
      return res.render('home/message_error', {
        message: 'Estudiante egresado',
        message2: 'No es posible generar el certificado para estudiantes egresados.',
        limit: null,
      });
    }

    let usuarioId = null;
    if (documento && documento !== '0') {
      usuarioId = await ensurePerfilEstudiante({
        documento,
        nombre: con_nombre,
        codigo: con_codigo,
        programa: con_carrera_nombre,
        estado: con_estado_nombre,
        correo: null,
      });
    } else {
      usuarioId = await resolveUsuarioIdForStudent({ documento: null, codigo: con_codigo });
    }

    if (!usuarioId) {
      return res.render('home/verificar_estudiante', {
        error: 'No fue posible resolver el perfil del estudiante.',
      });
    }

    // 2. Consultar Multas en BD local
    const queryMultas =
      "SELECT m.*, us.documento AS documento_sancionado, u.nombre AS ual, COALESCE(facultad.nombre, unidad.nombre) AS laboratorio_facultad, CASE WHEN unidad.padre_id IS NULL THEN NULL ELSE unidad.nombre END AS laboratorio_dependencia, l.nombre AS nombre_laboratorista, l.documento AS cc_laboratorista FROM multa m LEFT JOIN usuario us ON us.id = m.usuario_sancionado_id LEFT JOIN ual u ON u.ual_id = m.ual_id LEFT JOIN dependencia_facultad unidad ON unidad.dependencia_facultad_id = u.facultad_id LEFT JOIN dependencia_facultad facultad ON facultad.dependencia_facultad_id = unidad.padre_id LEFT JOIN laboratorista l ON l.documento = m.laboratorista_documento_id WHERE m.usuario_sancionado_id = $1 AND m.con_estado_multa IN ('ACTIVA','Pendiente','POR SALDAR')";
    const resultMultas = await pool.query(queryMultas, [usuarioId]);
    let sgaMultaInfo = [];
    let sgaLookupError = null;

    if (sgaDebtService.isConfigured()) {
      try {
        const sgaResult = await sgaDebtService.queryStudent({
          codigo: con_codigo,
          codigos: codigosPersona.length ? codigosPersona : collectStudentCodigos([], con_codigo),
          documento,
          ...(isTestEnvironment() ? { skipAcademicIdentityValidation: true } : {}),
        });
        sgaMultaInfo = sgaResult.debts;
        if (!['found', 'clear'].includes(sgaResult.status)) {
          sgaLookupError = `${sgaResult.message} El certificado no podrá generarse hasta completar la consulta.`;
        }
      } catch (sgaError) {
        if (sgaError?.code === 'OATI_UNAVAILABLE') {
          return respondOatiUnavailable(req, res);
        }
        console.error('Error consultando multas del estudiante en SGA:', sgaError);
        sgaLookupError =
          'No fue posible verificar las multas en SGA. El estado SGA queda sin confirmar y el certificado no podrá generarse hasta que SGA responda; inténtalo nuevamente en unos minutos.';
      }
    } else {
      sgaLookupError =
        'El servicio SGA no está configurado en este ambiente. Puedes continuar con las multas registradas en MILab.';
    }

    const debtCount = resultMultas.rows.length + sgaMultaInfo.length;
    await registerPazYSalvoAuditEntry(req, {
      accion: 'Consultar paz y salvo estudiantil',
      detalle:
        debtCount > 0
          ? `Consulta con ${debtCount} deuda(s) registrada(s).`
          : sgaLookupError
            ? 'Sin deudas locales; estado SGA sin confirmar.'
            : 'Sin deudas locales ni SGA.',
    });

    if (resultMultas.rows.length > 0 || sgaMultaInfo.length > 0) {
      return res.render('home/alerta-multado', {
        multaInfo: resultMultas.rows,
        sgaMultaInfo,
        sgaLookupError,
      });
    }

    const correo = await resolveStudentEmail(documento, con_codigo);

    // No hay multas activas; cualquier incidencia SGA se muestra como aviso y no bloquea el flujo.
    return res.render('home/get-info2', {
      nombre: con_nombre,
      documento: documento,
      carrera: con_carrera_nombre,
      estado: con_estado_nombre,
      codigo: con_codigo,
      correo,
      correoAutoDetectado: Boolean(correo),
      sgaLookupWarning: sgaLookupError,
      tipo: req.session.user.tipo,
    });
  } catch (error) {
    if (error?.code === 'OATI_UNAVAILABLE') {
      return respondOatiUnavailable(req, res);
    }
    console.error('Error en verificar_estudiante:', error);
    return res.render('home/verificar_estudiante', {
      error: 'Ocurrió un error al verificar el estudiante. Por favor intente nuevamente.',
    });
  }
});

module.exports = router;
