const express = require('express');
const { requireRoles } = require('../../middlewares/auth');
const { renderApplicationError } = require('../../middlewares/error-handler');
const {
  DEFAULT_MAINTENANCE_MESSAGE,
  readState,
  writeState,
} = require('../../../libs/maintenance-mode');

const router = express.Router();

router.use(express.json());
router.use(express.urlencoded({ extended: true }));

const requireAdmin = requireRoles('admin', {
  message: 'Acceso denegado',
  message2: 'Solo los administradores pueden gestionar la ventana de mantenimiento.',
  limit: 'loginOnly',
});

function normalizeEnabled(value) {
  return ['on', 'true', '1', 'yes'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase()
  );
}

async function renderMaintenancePage(res, { error = null, success = null } = {}) {
  const state = await readState();

  return res.render('home/admin_ventana_mantenimiento', {
    maintenanceEnabled: state.enabled,
    maintenanceMessage: state.message,
    defaultMessage: DEFAULT_MAINTENANCE_MESSAGE,
    error,
    success,
  });
}

router.get('/', requireAdmin, async (req, res) => {
  try {
    return await renderMaintenancePage(res);
  } catch (error) {
    console.error('Error cargando la ventana de mantenimiento:', error);
    return renderApplicationError(
      res,
      {
        message: '¡Algo ha salido mal!',
        message2: 'No fue posible cargar la ventana de mantenimiento.',
        limit: null,
      },
      req,
      error
    );
  }
});

router.post('/', requireAdmin, async (req, res) => {
  const enabled = normalizeEnabled(req.body?.enabled);
  const message = req.body?.message;

  try {
    const result = await writeState({ enabled, message });

    if (!result.updated) {
      return await renderMaintenancePage(res, {
        error:
          'No se encontró el ítem de menú "Ventana de mantenimiento". Ejecuta la migración SQL antes de guardar.',
      });
    }

    return await renderMaintenancePage(res, {
      success: enabled
        ? 'Ventana de mantenimiento activada. Solo los administradores pueden acceder.'
        : 'Ventana de mantenimiento desactivada. El acceso quedó restablecido.',
    });
  } catch (error) {
    console.error('Error guardando la ventana de mantenimiento:', error);
    return renderApplicationError(
      res,
      {
        message: '¡Algo ha salido mal!',
        message2: 'No fue posible guardar la ventana de mantenimiento.',
        limit: null,
      },
      req,
      error
    );
  }
});

module.exports = router;
