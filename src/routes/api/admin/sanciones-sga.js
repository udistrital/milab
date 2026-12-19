const express = require('express');
const { sgaDebtService, normalizeSgaDebt } = require('../../../libs/oati-debts');
const {
  SGA_DEBT_ACTIVE_STATE,
  SGA_DEBT_INACTIVE_STATE,
  SGA_DEBT_SETTLED_STATE,
  todayInBogota,
} = require('../../../libs/sga-receipt-settlement');
const { requireRoles, getUserRoles, renderAuthError } = require('../../middlewares/auth');

const router = express.Router();
router.use(express.urlencoded({ extended: true }));
router.use(
  requireRoles('admin', {
    message: 'Acceso denegado',
    message2: 'Solo los administradores pueden gestionar sanciones del SGA.',
    limit: 'loginOnly',
  })
);
router.use((req, res, next) => {
  const isAdmin = getUserRoles(req.session?.user).some((role) =>
    ['admin', 'administrador', 'administradora'].includes(String(role).trim().toLowerCase())
  );
  if (!isAdmin) {
    return renderAuthError(res, {
      message: 'Acceso denegado',
      message2: 'Solo los administradores pueden gestionar sanciones del SGA.',
      limit: 'loginOnly',
    });
  }
  return next();
});

function normalizeStudentCode(value) {
  const code = String(value ?? '').trim();
  return /^\d{1,20}$/.test(code) ? code : null;
}

function hasMismatchedStudentCode(debts, code) {
  return debts.some((debt) => {
    const debtCode = String(debt?.DEU_EST_COD ?? '').trim();
    return debtCode && debtCode !== code;
  });
}

function getSettlementArgs(debt, code) {
  const debtId = String(debt?.DEU_ID ?? '').trim();
  const state = String(debt?.DEU_ESTADO ?? '').trim();
  const yearValue = String(debt?.DEU_ANO ?? debt?.DEU_FECHA ?? '').trim();
  const year = /^\d{4}/.exec(yearValue)?.[0];
  const period = Number(debt?.DEU_PER);
  if (
    !/^\d+$/.test(debtId) ||
    !Number.isSafeInteger(Number(debtId)) ||
    ![SGA_DEBT_ACTIVE_STATE, SGA_DEBT_INACTIVE_STATE].includes(state) ||
    !year ||
    Number(year) <= 0 ||
    !Number.isInteger(period) ||
    period < 1 ||
    period > 3
  ) {
    return null;
  }

  return {
    deudaId: Number(debtId),
    codigo: code,
    fechaSancion: `${year}-01-01`,
    periodo: period,
  };
}

function mapDebtForView(debt, code) {
  const normalized = normalizeSgaDebt(debt, code);
  const settlementArgs = getSettlementArgs(debt, code);
  const concept =
    normalized.nombre_concepto ||
    debt.CPTO_NOMBRE ||
    debt.DEU_CPTO_NOMBRE ||
    (normalized.codigo_concepto ? `Concepto ${normalized.codigo_concepto}` : 'No disponible');

  return {
    id: String(debt.DEU_ID ?? '').trim(),
    concept,
    material: normalized.categoria || 'No disponible',
    amount: normalized.valor ?? 'No disponible',
    date: String(normalized.fecha || '').slice(0, 10) || 'No disponible',
    state: String(normalized.estado || '').trim(),
    year: normalized.anio || 'No disponible',
    period: normalized.periodo || 'No disponible',
    paymentDate: String(normalized.fecha_pago || '').slice(0, 10) || 'No disponible',
    canSettle: Boolean(settlementArgs),
  };
}

function renderPage(req, res, { status = 200, code = '', debts = [], error = null } = {}) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).render('home/admin_sanciones_sga', {
    code,
    debts: debts.map((debt) => mapDebtForView(debt, code)),
    configured: sgaDebtService.isConfigured(),
    error,
    success: req.query.success === 'saldada',
  });
}

async function fetchDebtsForCode(code) {
  const debts = await sgaDebtService.fetchDebtsByStudentCode(code);
  if (hasMismatchedStudentCode(debts, code)) {
    const error = new Error(
      'SGA devolvió sanciones asociadas a un código diferente al consultado.'
    );
    error.code = 'SGA_STUDENT_CODE_MISMATCH';
    throw error;
  }
  return debts;
}

router.get('/', async (req, res) => {
  const suppliedCode = String(req.query.codigo ?? '').trim();
  if (!suppliedCode) return renderPage(req, res);

  const code = normalizeStudentCode(suppliedCode);
  if (!code) {
    return renderPage(req, res, {
      status: 400,
      code: suppliedCode,
      error: 'Ingresa un código de estudiante válido, compuesto únicamente por números.',
    });
  }

  if (!sgaDebtService.isConfigured()) {
    return renderPage(req, res, {
      status: 503,
      code,
      error: 'El servicio SGA no está configurado en este ambiente.',
    });
  }

  try {
    const debts = await fetchDebtsForCode(code);
    return renderPage(req, res, { code, debts });
  } catch (error) {
    console.error('Error consultando sanciones SGA desde administración:', error);
    return renderPage(req, res, {
      status: 502,
      code,
      error:
        error.code === 'SGA_STUDENT_CODE_MISMATCH'
          ? error.message
          : 'No fue posible consultar las sanciones del estudiante en SGA.',
    });
  }
});

router.post('/saldar', async (req, res) => {
  const suppliedCode = String(req.body.codigo ?? '').trim();
  const code = normalizeStudentCode(suppliedCode);
  const debtId = String(req.body.deudaId ?? '').trim();
  if (!code || !/^\d+$/.test(debtId) || !Number.isSafeInteger(Number(debtId))) {
    return renderPage(req, res, {
      status: 400,
      code: code || suppliedCode,
      error: 'No fue posible validar el código y la sanción seleccionados.',
    });
  }

  if (!sgaDebtService.isConfigured()) {
    return renderPage(req, res, {
      status: 503,
      code,
      error: 'El servicio SGA no está configurado en este ambiente.',
    });
  }

  let debts;
  try {
    debts = await fetchDebtsForCode(code);
  } catch (error) {
    console.error('Error verificando sanción SGA antes de saldarla:', error);
    return renderPage(req, res, {
      status: 502,
      code,
      error: 'No fue posible verificar la sanción en SGA. No se realizó ningún cambio.',
    });
  }

  const matches = debts.filter((debt) => String(debt?.DEU_ID ?? '').trim() === debtId);
  if (matches.length !== 1) {
    return renderPage(req, res, {
      status: matches.length ? 409 : 404,
      code,
      debts,
      error: matches.length
        ? 'SGA devolvió más de una sanción con ese identificador; no se realizó ningún cambio.'
        : 'La sanción ya no aparece en SGA para el estudiante consultado.',
    });
  }

  const debt = matches[0];
  const state = String(debt?.DEU_ESTADO ?? '').trim();
  if (state === SGA_DEBT_SETTLED_STATE) {
    return renderPage(req, res, {
      status: 409,
      code,
      debts,
      error: 'La sanción ya aparece saldada en SGA.',
    });
  }

  const settlementArgs = getSettlementArgs(debt, code);
  if (!settlementArgs) {
    return renderPage(req, res, {
      status: 409,
      code,
      debts,
      error: 'La sanción no tiene un estado o período válido para saldarla en SGA.',
    });
  }

  try {
    await sgaDebtService.updateStudentDebtState({
      ...settlementArgs,
      estado: SGA_DEBT_SETTLED_STATE,
      fechaPago: todayInBogota(),
    });
    return res.redirect(
      303,
      `/milab/api/admin/sanciones-sga?codigo=${encodeURIComponent(code)}&success=saldada`
    );
  } catch (error) {
    console.error('Error saldando sanción SGA desde administración:', error);
    return renderPage(req, res, {
      status: 502,
      code,
      debts,
      error: 'No fue posible saldar la sanción en SGA. Verifica su estado e inténtalo nuevamente.',
    });
  }
});

module.exports = router;
