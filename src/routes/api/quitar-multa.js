// ...existing code...
const express = require('express');
const pool = require('../../libs/db');
const { fetchUserById } = require('../../libs/user-identity');
const { resolveCoordinatorScope } = require('../../libs/faculty-scope');
const { requireRoles } = require('../middlewares/auth');
// const { resolveMultaConfigForMultaId } = require('../../libs/multa-config');
const { renderModuleError } = require('../middlewares/error-handler');
const { buildSanctionPersonReturnPath } = require('../../libs/sanction-person-lookup');
const { buildSanctionListReturnPath } = require('../../libs/sanction-list-navigation');
const { settleSgaDebtForMultaId } = require('../../libs/sga-receipt-settlement');
const {
  getSanctionReceiptMetadata,
  serializeSanctionObservation,
} = require('../../libs/sga-receipt-metadata');

const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: true }));

const requireFineRemovalAccess = requireRoles(['admin', 'laboratorista', 'coordinador'], {
  message: '¡Algo ha salido mal!',
  message2: 'Inténtalo nuevamente',
  limit: 'noSession',
});

async function resolveLaboratoristaDocument(userDocument) {
  const result = await pool.query(
    'SELECT documento FROM laboratorista WHERE documento = $1 OR n_usuario = $1 LIMIT 1',
    [String(userDocument || '').trim()]
  );
  return result.rows[0]?.documento || null;
}

function getSessionDocument(req) {
  return req.session?.user?.documento_real || req.session?.user?.documento || null;
}

router.post('/', requireFineRemovalAccess, async (req, res) => {
  const conId = Number(req.body?.con_id);

  if (!Number.isInteger(conId) || conId <= 0) {
    return res.render('home/message_error', {
      message: 'Sanción inválida',
      message2: 'No se pudo identificar la sanción a retirar.',
      limit: null,
    });
  }

  /*
  let con_estado_saldado = 'POR SALDAR';
  let accionLog = 'Cambiar estado de multa a SALDADO';
  let mensajeSuccess = 'Multa actualizada correctamente';
  let mensajeSuccess2 = '';
  */
  const con_estado_saldado = 'SALDADA';
  const accionLog = 'Cambiar estado de multa a SALDADA';
  const mensajeSuccess = 'Multa saldada directamente';
  const source = String(req.body?.source || '')
    .trim()
    .toLowerCase();
  const personaReturnPath =
    source === 'get-info-multa-persona'
      ? buildSanctionPersonReturnPath(String(req.body?.lookup_token || '').trim())
      : null;
  const returnToListFlow = source === 'listado';
  const returnToTeacherFlow = source === 'docente';
  const successReturnUrl = returnToListFlow
    ? buildSanctionListReturnPath(req.body)
    : returnToTeacherFlow
      ? '/milab/api/get-info-multa-docente/get'
      : personaReturnPath || '/milab/api/get-info-multa/get';
  const successReturnLabel = returnToListFlow
    ? 'Volver al listado de sanciones'
    : returnToTeacherFlow
      ? 'Volver a gestión de sanciones docentes'
      : 'Volver a gestión de sanciones estudiantiles';

  try {
    // Primero obtenemos la información base y alcance de la multa
    const multaResult = await pool.query(
      `
        SELECT m.usuario_sancionado_id, m.con_estado_multa, m.obs_multa, m.ual_id, u.facultad_id,
               to_jsonb(m)->>'sga_deuda_id' AS legacy_sga_deuda_id,
               to_jsonb(m)->>'sga_deuda_estado' AS legacy_sga_deuda_estado,
               to_jsonb(m)->>'periodo' AS legacy_periodo
        FROM multa m
        INNER JOIN ual u ON u.ual_id = m.ual_id
        WHERE m.id = $1
        LIMIT 1
      `,
      [conId]
    );

    if (multaResult.rows.length === 0) {
      return res.render('home/message_error', {
        message: '¡Multa no encontrada!',
        message2: 'Inténtalo nuevamente',
        limit: 'noSession',
      });
    }

    const multaActual = multaResult.rows[0];
    const userType = String(req.session?.user?.tipo || '').toLowerCase();
    const receiptMetadata = getSanctionReceiptMetadata(multaActual);
    if (receiptMetadata.pending) {
      return res.render('home/message_error', {
        message: 'No se puede saldar la sanción.',
        message2: 'La deuda SGA está pendiente de verificación. Intenta nuevamente más tarde.',
        limit: null,
      });
    }

    if (userType === 'coordinador') {
      const coordinatorScope = await resolveCoordinatorScope(pool, getSessionDocument(req));
      if (!coordinatorScope.coordinatorDocument || coordinatorScope.facultyIds.length === 0) {
        return res.render('home/message_error', {
          message: 'No autorizado',
          message2: 'La cuenta de coordinador no tiene facultades asociadas.',
          limit: null,
        });
      }

      const facultadId = Number(multaActual.facultad_id);
      if (!Number.isFinite(facultadId) || !coordinatorScope.facultyIds.includes(facultadId)) {
        return res.render('home/message_error', {
          message: 'No autorizado',
          message2: 'No puedes retirar sanciones de una facultad fuera de tu alcance.',
          limit: null,
        });
      }
    }

    if (userType === 'laboratorista') {
      const laboratoristaDocument = await resolveLaboratoristaDocument(getSessionDocument(req));
      if (!laboratoristaDocument) {
        return res.render('home/message_error', {
          message: 'No autorizado',
          message2: 'No se encontró un laboratorista asociado a la sesión activa.',
          limit: null,
        });
      }

      const asignacionResult = await pool.query(
        `
          SELECT 1
          FROM laboratorista_ual
          WHERE laboratorista_documento_id = $1
            AND ual_id = $2
          LIMIT 1
        `,
        [laboratoristaDocument, multaActual.ual_id]
      );

      if (!asignacionResult.rows.length) {
        return res.render('home/message_error', {
          message: 'No autorizado',
          message2: 'La sanción no pertenece a una UAL asignada al laboratorista.',
          limit: null,
        });
      }
    }

    if (
      multaActual.con_estado_multa === 'SALDADA' ||
      multaActual.con_estado_multa === 'POR SALDAR'
    ) {
      return res.render('home/message_error', {
        message: 'La sanción ya está en proceso de retiro o saldada.',
        message2: 'Verifica el estado de la sanción e intenta nuevamente.',
        limit: 'noSession',
      });
    }

    /*
    const cfg = await resolveMultaConfigForMultaId(conId);
    const permiteSaldarDirecto = Boolean(cfg && cfg.permite_saldar_multas_directas);
    if (permiteSaldarDirecto) {
      con_estado_saldado = 'SALDADA';
      accionLog = 'Cambiar estado de multa a SALDADA';
      mensajeSuccess = 'Multa saldada directamente';
      mensajeSuccess2 =
        'La facultad cuenta con autorización para saldar sin aprobación del coordinador.';
    }
    // Sin autorización, la sanción quedaba en POR SALDAR para aprobación del coordinador.
    */

    const usuarioSancionadoId = multaActual.usuario_sancionado_id;
    const usuarioSancionado = await fetchUserById(usuarioSancionadoId);
    const referenciaSancionado = usuarioSancionado?.documento || 'desconocido';

    // Si la sanción tiene deuda activa en SGA, la saldamos antes de marcarla en MILAB.
    let expectedObservation = multaActual.obs_multa;
    try {
      const settlement = await settleSgaDebtForMultaId(pool, conId);
      if (settlement?.updated && receiptMetadata.deudaId && receiptMetadata.periodo) {
        expectedObservation = serializeSanctionObservation(multaActual.obs_multa, {
          periodo: receiptMetadata.periodo,
          deudaId: receiptMetadata.deudaId,
          estado: '5',
        });
      }
    } catch (error) {
      if (error?.code === 'OATI_UNAVAILABLE') {
        return res.render('home/message_error', {
          message: 'No se pudo saldar en SGA.',
          message2: 'Los servicios SGA no están disponibles temporalmente. Intenta nuevamente.',
          limit: null,
        });
      }
      console.error('Error al saldar la deuda en SGA:', error);
      return res.render('home/message_error', {
        message: 'No se pudo saldar la deuda en SGA.',
        message2: error?.message || 'Verifica que la sanción tenga período académico válido.',
        limit: null,
      });
    }

    // Actualizamos el estado de la multa
    const stateUpdate = await pool.query(
      `UPDATE multa
          SET con_estado_multa = $1,
              fecha_modificacion = CURRENT_TIMESTAMP
        WHERE id = $2
          AND obs_multa IS NOT DISTINCT FROM $3`,
      [con_estado_saldado, conId, expectedObservation]
    );
    if (!stateUpdate.rowCount) {
      return res.render('home/message_error', {
        message: 'No se pudo saldar la sanción.',
        message2:
          'La sanción cambió durante la operación. Vuelve a consultar e inténtalo nuevamente.',
        limit: null,
      });
    }

    let documentoReal = getSessionDocument(req);
    if (userType === 'laboratorista') {
      documentoReal = (await resolveLaboratoristaDocument(documentoReal)) || documentoReal;
    }
    if (userType === 'coordinador') {
      const coordinatorScope = await resolveCoordinatorScope(pool, documentoReal);
      documentoReal = coordinatorScope.coordinatorDocument || documentoReal;
    }

    await pool.query(
      'INSERT INTO log (nombre, documento, accion, persona) VALUES ($1, $2, $3, $4)',
      [req.session.user.tipo, documentoReal, accionLog, referenciaSancionado]
    );

    if (returnToListFlow || personaReturnPath) {
      const successParam = con_estado_saldado === 'SALDADA' ? 'success=saldada' : '';
      if (!successParam) {
        return res.redirect(successReturnUrl);
      }
      const separator = successReturnUrl.includes('?') ? '&' : '?';
      return res.redirect(`${successReturnUrl}${separator}${successParam}`);
    }

    /*
    message2: mensajeSuccess2 || `Sancionado registrado: ${referenciaSancionado}`,
    */
    return res.render('home/message_success', {
      message: mensajeSuccess,
      message2: `Sancionado registrado: ${referenciaSancionado}`,
      returnUrl: successReturnUrl,
      returnLabel: successReturnLabel,
    });
  } catch (error) {
    console.error('Error:', error);
    return renderModuleError(
      req,
      res,
      {
        message: '¡Error en la operación!',
        message2: 'Inténtalo nuevamente',
        limit: 'noSession',
      },
      error
    );
  }
});

module.exports = router;
