require('dotenv').config();

const express = require('express');

const pool = require('../../libs/db');
const { isActiveSanctionCategory } = require('../../libs/sanction-categories');
const { resolveUsuarioIdForStudent } = require('../../libs/user-identity');
const { requireRoles } = require('../middlewares/auth');
const { isValidSanctionType, normalizeSanctionType } = require('../../libs/multa-config');
// const { resolveMultaConfigForUalId } = require('../../libs/multa-config');
const {
  resolveStudentContactByUsuarioId,
  sendSanctionActivationEmail,
} = require('../../libs/sanction-email');
const { buildSanctionPersonReturnPath } = require('../../libs/sanction-person-lookup');
const { renderModuleError } = require('../middlewares/error-handler');
const {
  serializeSanctionObservation,
  validateSanctionObservationLength,
} = require('../../libs/sga-receipt-metadata');

const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: false }));

const requireFineSubmissionAccess = requireRoles(['admin', 'laboratorista', 'coordinador'], {
  message: '¡Algo ha salido mal!',
  message2: 'Inténtalo nuevamente',
  limit: 'noSession',
});

const DUPLICATE_SUBMISSION_WINDOW_MS = 12000;

function buildSubmissionFingerprint(payload) {
  return [
    payload.actorDocument,
    payload.role,
    payload.usuarioId,
    payload.ualId,
    payload.fecha,
    payload.categoria,
    payload.observaciones,
    payload.estado,
    payload.tipoSancion,
  ]
    .map((value) => String(value || '').trim())
    .join('|');
}

function isDuplicateSubmission(req, fingerprint) {
  if (!req.session || !fingerprint) {
    return false;
  }

  const now = Date.now();
  const cache = req.session.recentFineSubmissions || {};

  Object.keys(cache).forEach((key) => {
    if (now - Number(cache[key] || 0) > DUPLICATE_SUBMISSION_WINDOW_MS) {
      delete cache[key];
    }
  });

  const previousTimestamp = Number(cache[fingerprint] || 0);
  if (previousTimestamp && now - previousTimestamp <= DUPLICATE_SUBMISSION_WINDOW_MS) {
    req.session.recentFineSubmissions = cache;
    return true;
  }

  cache[fingerprint] = now;
  req.session.recentFineSubmissions = cache;
  return false;
}

router.post('/', requireFineSubmissionAccess, async (req, res) => {
  const requestBody = req.body || {};
  const {
    cat_multa: rawCategory,
    cod_multado,
    identificador,
    numero_documento_identificacion,
    tipo_busqueda,
    ual_id,
    fecha_multa,
    obs_multa,
    periodo,
    lookup_token: rawLookupToken,
  } = requestBody;
  const lookupToken = String(rawLookupToken || '').trim();
  // const { con_estado_multa } = requestBody; // Se usaba con el flujo anterior por facultad.
  const cat_multa = typeof rawCategory === 'string' ? rawCategory.trim() : '';

  const tipoBusqueda = String(tipo_busqueda || '')
    .trim()
    .toLowerCase();
  const rawIdentificador = String(identificador || cod_multado || '').trim();
  const documentoCapturado = String(numero_documento_identificacion || '').trim();
  const hasDocumento = documentoCapturado !== '';
  let effectiveTipo = 'codigo';

  if (['codigo', 'documento'].includes(tipoBusqueda)) {
    effectiveTipo = tipoBusqueda;
  } else if (hasDocumento) {
    effectiveTipo = 'documento';
  }
  const rawDocumento = documentoCapturado || null;
  const rawCodigo = rawIdentificador || null;
  const documentoMultado = effectiveTipo === 'documento' ? rawDocumento || rawCodigo : null;
  const codigoMultado = effectiveTipo === 'codigo' ? rawCodigo : null;
  const referenciaSancionado = documentoMultado || rawCodigo || rawDocumento || '';
  const observacion = typeof obs_multa === 'string' ? obs_multa : '';
  const today = new Date().toISOString().slice(0, 10);
  try {
    const observationError = validateSanctionObservationLength(observacion);
    if (observationError) {
      return res.render('home/message_error', {
        message: 'Observación demasiado larga.',
        message2: observationError,
        limit: null,
      });
    }

    if (!fecha_multa) {
      return res.render('home/message_error', {
        message: 'Fecha de sancion obligatoria.',
        message2: 'Selecciona una fecha valida antes de registrar la sancion.',
        limit: null,
      });
    }

    if (fecha_multa > today) {
      return res.render('home/message_error', {
        message: 'La fecha de la sancion no puede ser futura.',
        message2: 'Selecciona una fecha igual o anterior al dia de hoy.',
        limit: null,
      });
    }

    const periodoNumero = Number(periodo);
    if (![1, 2, 3].includes(periodoNumero)) {
      return res.render('home/message_error', {
        message: 'Periodo academico invalido.',
        message2: 'Selecciona un periodo academico valido (1, 2 o 3).',
        limit: null,
      });
    }
    const storedObservation = serializeSanctionObservation(observacion, {
      periodo: periodoNumero,
    });

    const usuarioIdSancionado = await resolveUsuarioIdForStudent({
      documento: documentoMultado,
      codigo: codigoMultado,
    });

    if (!usuarioIdSancionado) {
      return res.render('home/message_error', {
        message: 'No se encontró el estudiante para registrar la sanción.',
        message2: 'Verifica el documento o código e intenta nuevamente.',
        limit: null,
      });
    }

    const actorRole = String(req.session.user.tipo || '').toLowerCase();
    const sessionDocumento = req.session.user.documento_real || req.session.user.documento;

    let laboratorista;
    if (actorRole === 'laboratorista') {
      const laboratoristaResult = await pool.query(
        'SELECT documento FROM laboratorista WHERE documento = $1 OR n_usuario = $1',
        [sessionDocumento]
      );

      if (laboratoristaResult.rows.length === 0) {
        return res.render('home/message_error', {
          message: 'No se encontró laboratorista asociado a la sesión.',
          message2: 'Verifica tu cuenta e intenta nuevamente.',
          limit: null,
        });
      }

      laboratorista = laboratoristaResult.rows[0];
    } else {
      const delegateDocumento = String(requestBody.actuar_como_laboratorista || '').trim();

      if (!delegateDocumento) {
        return res.render('home/message_error', {
          message: 'Selecciona un laboratorista.',
          message2: 'Elige el laboratorista en cuyo nombre se registrará la sanción.',
          limit: null,
        });
      }

      const delegateResult = await pool.query(
        'SELECT documento FROM laboratorista WHERE documento = $1',
        [delegateDocumento]
      );

      if (delegateResult.rows.length === 0) {
        return res.render('home/message_error', {
          message: 'Laboratorista inválido.',
          message2: 'El laboratorista seleccionado no existe o no está activo.',
          limit: null,
        });
      }

      laboratorista = delegateResult.rows[0];
    }

    const idUal = Number(ual_id);

    if (!Number.isInteger(idUal)) {
      return res.render('home/message_error', {
        message: 'UAL inválida.',
        message2: 'Selecciona una UAL válida antes de registrar la sanción.',
        limit: null,
      });
    }

    const ualResult = await pool.query(
      'SELECT 1 FROM laboratorista_ual WHERE laboratorista_documento_id = $1 AND ual_id = $2',
      [laboratorista.documento, idUal]
    );

    if (ualResult.rows.length === 0) {
      return res.render('home/message_error', {
        message: 'UAL no autorizada para este laboratorista.',
        message2: 'Selecciona una UAL de tu facultad.',
        limit: null,
      });
    }

    if (actorRole === 'coordinador') {
      const coordinadorResult = await pool.query(
        'SELECT facultad_id FROM coordinador WHERE documento = $1',
        [sessionDocumento]
      );
      const ualFacultadResult = await pool.query('SELECT facultad_id FROM ual WHERE ual_id = $1', [
        idUal,
      ]);
      const facultadCoordinador = coordinadorResult.rows[0]?.facultad_id;
      const facultadUal = ualFacultadResult.rows[0]?.facultad_id;

      if (
        !facultadCoordinador ||
        !facultadUal ||
        Number(facultadCoordinador) !== Number(facultadUal)
      ) {
        return res.render('home/message_error', {
          message: 'No autorizado',
          message2: 'No puedes registrar sanciones en una UAL fuera de tu facultad.',
          limit: null,
        });
      }
    }

    /*
    const cfg = await resolveMultaConfigForUalId(idUal);
    const permiteCrearActivaDirecta = Boolean(cfg && cfg.permite_crear_multas_activas_directas);

    let finalEstado = con_estado_multa;
    let tipoSancionFinal = null;
    let accionLog = 'Multa pendiente a estudiante';
    let mensajeSuccessExtra = '';
    let multaIdNueva = null;

    if (permiteCrearActivaDirecta) {
      const rawTipo = requestBody.tipo_sancion;
      if (!isValidSanctionType(rawTipo)) {
        return res.render('home/message_error', {
          message: 'Tipo de sanción inválido para creación directa.',
          message2: 'Selecciona una opción válida de tipo de sanción antes de continuar.',
          limit: null,
        });
      }
      tipoSancionFinal = normalizeSanctionType(rawTipo);
      finalEstado = 'ACTIVA';
      accionLog = 'Multa activa directa a estudiante';
      mensajeSuccessExtra =
        'La sanción fue activada inmediatamente y el correo de notificación fue enviado.';
    }

    if (permiteCrearActivaDirecta) {
      const inserted = await pool.query(
        'INSERT INTO multa (cat_multa, laboratorista_documento_id, usuario_sancionado_id, ual_id, fecha_multa, con_estado_multa, obs_multa, tipo_sancion) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
        [cat_multa, laboratorista.documento, usuarioIdSancionado, idUal, fecha_multa, finalEstado, obs_multa, tipoSancionFinal]
      );
      multaIdNueva = inserted.rows && inserted.rows[0] ? inserted.rows[0].id : null;
    } else {
      await pool.query(
        'INSERT INTO multa (cat_multa, laboratorista_documento_id, usuario_sancionado_id, ual_id, fecha_multa, con_estado_multa, obs_multa) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [cat_multa, laboratorista.documento, usuarioIdSancionado, idUal, fecha_multa, finalEstado, obs_multa]
      );
    }
    */

    const rawTipo = requestBody.tipo_sancion;
    if (!isValidSanctionType(rawTipo)) {
      return res.render('home/message_error', {
        message: 'Tipo de sanción inválido.',
        message2: 'Selecciona una opción válida de tipo de sanción antes de continuar.',
        limit: null,
      });
    }
    const finalEstado = 'ACTIVA';
    const tipoSancionFinal = normalizeSanctionType(rawTipo);
    const accionLog = 'Multa activa directa a estudiante';
    const mensajeSuccessExtra =
      'La sanción fue activada inmediatamente y el correo de notificación fue enviado.';
    let multaIdNueva = null;

    if (!(await isActiveSanctionCategory(cat_multa, pool))) {
      return res.render('home/message_error', {
        message: 'Categoría de sanción no disponible.',
        message2: 'Selecciona una categoría activa del catálogo y vuelve a intentarlo.',
        limit: null,
      });
    }

    const submissionFingerprint = buildSubmissionFingerprint({
      actorDocument: sessionDocumento,
      role: actorRole,
      usuarioId: usuarioIdSancionado,
      ualId: idUal,
      fecha: fecha_multa,
      categoria: cat_multa,
      observaciones: observacion,
      estado: finalEstado,
      tipoSancion: tipoSancionFinal,
    });

    if (isDuplicateSubmission(req, submissionFingerprint)) {
      return res.render('home/message_success', {
        message: 'La solicitud ya estaba siendo procesada',
        message2: 'Detectamos un doble clic y evitamos registrar la sanción dos veces.',
        returnUrl: '/milab/api/get-info-multa/get',
        returnLabel: 'Volver a gestión de sanciones estudiantiles',
      });
    }

    const inserted = await pool.query(
      'INSERT INTO multa (cat_multa, laboratorista_documento_id, usuario_sancionado_id, ual_id, fecha_multa, con_estado_multa, obs_multa, tipo_sancion) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
      [
        cat_multa,
        laboratorista.documento,
        usuarioIdSancionado,
        idUal,
        fecha_multa,
        finalEstado,
        storedObservation,
        tipoSancionFinal,
      ]
    );
    multaIdNueva = inserted.rows && inserted.rows[0] ? inserted.rows[0].id : null;

    if (multaIdNueva) {
      try {
        const contacto = await resolveStudentContactByUsuarioId(usuarioIdSancionado);
        if (contacto && contacto.correo) {
          const ualRes = await pool.query(
            `SELECT u.nombre,
                    COALESCE(facultad.nombre, unidad.nombre) AS facultad,
                    CASE WHEN unidad.padre_id IS NULL THEN NULL ELSE unidad.nombre END AS dependencia
             FROM ual u
             LEFT JOIN dependencia_facultad unidad ON unidad.dependencia_facultad_id = u.facultad_id
             LEFT JOIN dependencia_facultad facultad ON facultad.dependencia_facultad_id = unidad.padre_id
             WHERE u.ual_id = $1`,
            [idUal]
          );
          await sendSanctionActivationEmail({
            multaId: multaIdNueva,
            correo: contacto.correo,
            nombre: contacto.nombre,
            codigo: contacto.codigo || contacto.documento || referenciaSancionado,
            tipoSancion: tipoSancionFinal,
            observaciones: observacion,
            laboratorio: ualRes.rows[0]?.nombre,
            facultad: ualRes.rows[0]?.facultad,
            dependencia: ualRes.rows[0]?.dependencia,
            fecha: fecha_multa,
          });
        }
      } catch (emailErr) {
        console.error('Error enviando correo de activación directa estudiante:', emailErr);
      }
    }

    const logActorDocumento =
      actorRole === 'laboratorista' ? laboratorista.documento : sessionDocumento;
    const accionLogFinal =
      actorRole === 'laboratorista'
        ? accionLog
        : `${accionLog} (registrada por ${actorRole} en nombre de laboratorista ${laboratorista.documento})`;

    await pool.query(
      'INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)',
      [req.session.user.tipo, logActorDocumento, accionLogFinal, referenciaSancionado]
    );

    const personReturnPath = buildSanctionPersonReturnPath(lookupToken, 'registrada');
    if (personReturnPath) {
      return res.redirect(303, personReturnPath);
    }

    return res.render('home/message_success', {
      message: 'Multa registrada correctamente',
      message2: mensajeSuccessExtra || `Sancionado registrado: ${referenciaSancionado}`,
      returnUrl: '/milab/api/get-info-multa/get',
      returnLabel: 'Volver a gestión de sanciones estudiantiles',
    });
  } catch (error) {
    console.error('Error registrando multa:', error);
    return renderModuleError(
      req,
      res,
      {
        message: 'Error al registrar la sanción.',
        message2: 'Inténtalo nuevamente.',
      },
      error
    );
  }
});

module.exports = router;
