const { XMLParser } = require('fast-xml-parser');

const { config } = require('../config/config');
const {
  getAcademicServicePath,
  requestOati,
  requestOatiPost,
  requestOatiPut,
} = require('./oati-client');

// Full SGA concept catalog. Only the codes classified as LABORATORIO count as lab sanctions.
const SGA_DEBT_CONCEPT_NAMES = Object.freeze({
  1: 'BIBLIOTECA INGENIERÍA',
  2: 'LAB. TOPOGRAFIA (MAC.A)',
  3: 'LABORATORIO DE FISICA',
  4: 'LABORATORIO DE QUIMICA',
  5: 'LABORATORIO DE BIOLOGIA',
  6: 'LAB. ELECTRON. (SED. CENTRAL)',
  7: 'AUDIOVISUALES',
  8: 'LABORATORIO DE FOTOGAMETRIA (VIVERO)',
  9: 'BIENESTAR UNIVERSITARIO',
  10: 'BIBLIOTECA VIVERO',
  11: 'BIBLIOTECA MAC. A',
  12: 'BIBLIOTECA MAC B',
  13: 'BIBLIOTECA TECNOLOGICA',
  14: 'CENTRO INVEST. GEOG. CIIGER',
  15: 'BIBLIOTECA ILUD',
  16: 'LAB. INVERNADERO -VIVERO-',
  17: 'LAB. TOPOGRAFIA -VIVERO-',
  18: 'LAB. BIOLOGIA -VIVERO-',
  19: 'CALIDAD DE AGUAS -VIVERO-',
  20: 'FOTOINTERPRETACION -VIVERO-',
  21: 'DEPORTES - VIVERO',
  22: 'BIBLIOTECA CIENCIAS MATEMÁTICAS Y EDUCACIÓN',
  23: 'CENTRO DE DOCUMENTACIÓN DE ARTES',
  24: 'LAB. INGENIERÍA',
  30: 'COORD. LABORATORIO VIVERO',
  31: 'LAB. MICROBIOLOGIA-VIVERO',
  32: 'LAB. SILVICULTURA VIVERO',
  33: 'LAB. SUELOS VIVERO',
  34: 'LAB. CARPINTERIA VIVERO',
  35: 'XILOTECA VIVERO',
  36: 'BIBLIOTECA ASAB',
  37: 'SALAS GEOMATICA - VIVERO',
  38: 'SALA CARTOGRAFIA - VIVERO',
  39: 'LAB. TECNOLOGIA EN MADERAS VIV',
  40: 'LABORATORIO CIVILES - TECNO',
  41: 'LAB. SANIDAD FORESTAL - VIVERO',
  42: 'LAB. SERVICIOS PUBLICOS - VIV.',
  43: 'LAB. QUIMICA - VIVERO',
  44: 'AUDIOVISUALES - VIVERO',
  45: 'HERBARIO - FORESTAL VIVERO',
  46: 'LAB. ELECTRONICA (TECNO)',
  47: 'LAB. ELECTRICIDAD (TECNO)',
  48: 'LAB. INDUSTRIAL (TECNO)',
  49: 'LAB. SISTEMAS (TECNO)',
  50: 'LAB. MECANICA (TECNO)',
  51: 'LAB. CIENCIAS BASICAS (TECNO)',
  52: 'BIBLIOTECA ADUANILLA DE PAIBA',
  53: 'LABORATORIO DE TECNOLOGIAS LIMPIAS (FAMARENA)',
  54: 'LABORATORIO CALIDAD DE AIRE (FAMARENA)',
  55: 'ZOONOSIS (FAMARENA)',
  56: 'CENTRO DE DOCUMENTACION SOCIALES',
  57: 'BIBLIOTECA POSGRADOS',
  58: 'BIBLIOTECA PORVENIR',
  59: 'LABORATORIO DE BIOLOGIA MOLECULAR (VIVERO)',
  60: 'LAB. CALIDAD DEL AGUA (BOSA)',
  61: 'LAB. CALIDAD DEL AIRE (BOSA)',
  62: 'LAB. SERVICIOS PUBLICOS (BOSA)',
  63: 'LAB. QUIMICA GENERAL (BOSA)',
  64: 'LAB. BIOLOGIA (BOSA)',
  65: 'LAB. ECOLOGIA Y ZOONOSIS (BOSA)',
  66: 'LAB. MICROBIOLOGIA (BOSA)',
  67: 'LAB. BIOTECNOLOGIA (BOSA)',
  68: 'LAB. FISICA (BOSA)',
  69: 'LAB. MODELACION AMBIENTAL (BOSA)',
  70: 'LAB. HIDRAULICA (BOSA)',
  71: 'LAB. TOPOGRAFIA (BOSA)',
  72: 'LAB. QUÍMICA ORGÁNICA (BOSA)',
  73: 'MILAB LABORATORIO',
});

const SGA_LABORATORY_CONCEPT_CODES = new Set([
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '14',
  '16',
  '17',
  '18',
  '19',
  '20',
  '21',
  '23',
  '24',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '37',
  '38',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
  '46',
  '47',
  '48',
  '49',
  '50',
  '51',
  '53',
  '54',
  '55',
  '56',
  '59',
  '60',
  '61',
  '62',
  '63',
  '64',
  '65',
  '66',
  '67',
  '68',
  '69',
  '70',
  '71',
  '72',
  '73',
]);

const SGA_OTHER_CONCEPT_TYPES = Object.freeze({
  1: 'BIBLIOTECA',
  9: 'BIENESTAR',
  10: 'BIBLIOTECA',
  11: 'BIBLIOTECA',
  12: 'BIBLIOTECA',
  13: 'BIBLIOTECA',
  15: 'BIBLIOTECA',
  22: 'BIBLIOTECA',
  36: 'BIBLIOTECA',
  52: 'BIBLIOTECA',
  57: 'BIBLIOTECA',
  58: 'BIBLIOTECA',
});

// Código de concepto usado al crear deudas de bloqueo desde MILab.

const SGA_MILAB_CONCEPT_CODE = 73;
const SGA_ACTIVE_DEBT_STATE = '1';
const SGA_INACTIVE_DEBT_STATE = '2';
const SGA_SETTLED_DEBT_STATE = '5';
// const SGA_ACADEMIC_PERIOD_SEGMENT = 'A'; // Se usaba en fetchAcademicPeriod (desactivado).

// Helpers usados por fetchAcademicPeriod (desactivado). Se mantienen comentados
// por si se vuelve a consultar el período académico directamente a SGA.
// function normalizeSgaScalar(value) {
//   if (value === null || value === undefined) return '';
//   if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
//   if (typeof value === 'string') return value.trim();
//   return '';
// }
//
// function findSgaScalarByKeyPattern(node, pattern, depth = 0) {
//   if (depth > 3 || node === null || node === undefined) return '';
//   if (Array.isArray(node)) {
//     for (const item of node) {
//       const found = findSgaScalarByKeyPattern(item, pattern, depth + 1);
//       if (found) return found;
//     }
//     return '';
//   }
//   if (typeof node !== 'object') return '';
//
//   for (const [key, value] of Object.entries(node)) {
//     if (!pattern.test(key)) continue;
//     const scalar = normalizeSgaScalar(value);
//     if (scalar) return scalar;
//   }
//   for (const value of Object.values(node)) {
//     const found = findSgaScalarByKeyPattern(value, pattern, depth + 1);
//     if (found) return found;
//   }
//   return '';
// }

function parseSgaJsonResponse(response) {
  if (typeof response !== 'string') return response;
  try {
    return JSON.parse(response);
  } catch {
    return null;
  }
}

function extractSgaDebtSequence(payload) {
  const idNode = payload?.deudores?.id;
  const records = Array.isArray(idNode) ? idNode : idNode ? [idNode] : [];
  for (const record of records) {
    const sequence = normalizeNumericIdentifier(
      record?.P_RESULTADO_SECUENCIA ?? record?.p_resultado_secuencia
    );
    if (sequence) return sequence;
  }
  return '';
}

function normalizeSgaConceptCode(rawCode) {
  const code = String(rawCode ?? '').trim();
  if (!code) return '';
  return /^\d+$/.test(code) ? String(Number(code)) : code;
}

function resolveSgaConceptName(rawCode) {
  const code = normalizeSgaConceptCode(rawCode);
  if (!code) return null;
  return SGA_DEBT_CONCEPT_NAMES[code] || null;
}

function resolveSgaLaboratoryConceptName(rawCode) {
  const code = normalizeSgaConceptCode(rawCode);
  if (!SGA_LABORATORY_CONCEPT_CODES.has(code)) return null;
  return SGA_DEBT_CONCEPT_NAMES[code] || null;
}

function resolveSgaConceptType(rawCode) {
  const code = normalizeSgaConceptCode(rawCode);
  if (!code) return null;
  if (SGA_LABORATORY_CONCEPT_CODES.has(code)) return 'LABORATORIO';
  return SGA_OTHER_CONCEPT_TYPES[code] || null;
}

function normalizeNumericIdentifier(value) {
  const normalized = String(value ?? '').trim();
  return /^\d+$/.test(normalized) ? normalized : '';
}

function extractStudentRecords(payload) {
  if (Array.isArray(payload)) return payload;

  const records = payload?.datosEstudianteCollection?.datosBasicosEstudiante;
  if (Array.isArray(records)) return records;
  if (records) return [records];

  const flatRecords = payload?.datosBasicosEstudiante;
  if (Array.isArray(flatRecords)) return flatRecords;
  return flatRecords ? [flatRecords] : [];
}

function getStudentRecordDocument(record) {
  return normalizeNumericIdentifier(record?.documento || record?.numero_documento_identificacion);
}

function getSgaConceptName(debt) {
  return String(debt?.CPTO_NOMBRE || debt?.DEU_CPTO_NOMBRE || '').trim();
}

function isLaboratoryConceptName(value) {
  const normalizedName = String(value ?? '')
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const words = normalizedName.match(/[A-Z0-9]+/g) || [];
  return words.includes('LABORATORIO') || words.includes('LAB');
}

function normalizeSgaDebt(debt, queriedCode) {
  const conceptCode = String(debt?.DEU_CPTO_COD || '').trim();
  const conceptName = resolveSgaConceptName(conceptCode) || getSgaConceptName(debt) || null;

  return {
    ...debt,
    origen: 'SGA',
    id_sga: debt?.DEU_ID ? String(debt.DEU_ID).trim() : null,
    codigo_estudiante: normalizeNumericIdentifier(debt?.DEU_EST_COD) || queriedCode,
    codigo_concepto: conceptCode || null,
    nombre_concepto: conceptName,
    tipo_concepto: debt?.CPTO_TIPO || debt?.DEU_CPTO_TIPO || resolveSgaConceptType(conceptCode),
    categoria: debt?.DEU_MATERIAL || null,
    valor: debt?.DEU_MULTA ?? null,
    fecha: debt?.DEU_FECHA || null,
    estado: String(debt?.DEU_ESTADO ?? '').trim() || null,
    anio: debt?.DEU_ANO || null,
    periodo: debt?.DEU_PER || null,
    fecha_pago: debt?.DEU_FECHA_PAGO || null,
  };
}

function getSgaDebtFingerprint(debt) {
  const id = String(debt?.DEU_ID ?? '').trim();
  if (id) return `id:${id}`;

  const fields = [
    'DEU_CPTO_COD',
    'CPTO_NOMBRE',
    'DEU_CPTO_NOMBRE',
    'DEU_MATERIAL',
    'DEU_MULTA',
    'DEU_FECHA',
    'DEU_ANO',
    'DEU_PER',
    'DEU_ESTADO',
    'DEU_FECHA_PAGO',
  ];
  return JSON.stringify(fields.map((field) => String(debt?.[field] ?? '').trim()));
}

function getSgaQueryMessage(result) {
  const errorMessage = result.errors?.map((error) => error.message).find(Boolean);
  if (errorMessage) return errorMessage;

  if (result.status === 'not_configured') {
    return 'El servicio SGA no está configurado en este ambiente.';
  }
  if (result.status === 'unresolved') {
    return 'No fue posible identificar de forma verificable los códigos académicos del estudiante.';
  }
  if (result.status === 'error') {
    return 'No fue posible consultar las multas del estudiante en SGA.';
  }
  if (result.status === 'partial') {
    return 'La consulta de SGA quedó incompleta; el resultado no es concluyente.';
  }
  if (result.status === 'found') {
    return 'Se encontraron multas activas asociadas a conceptos de laboratorio.';
  }
  return 'Consulta SGA completa: no se encontraron multas activas de laboratorio.';
}

class SgaDebtService {
  constructor({
    serviceConfig = config,
    academicServicePath = getAcademicServicePath,
    requestAcademicData = requestOati,
    requestPost = requestOatiPost,
    requestPut = requestOatiPut,
  } = {}) {
    this.config = serviceConfig;
    this.academicServicePath = academicServicePath;
    this.requestAcademicData = requestAcademicData;
    this.requestPost = requestPost;
    this.requestPut = requestPut;
    this.xmlParser = new XMLParser({
      ignoreAttributes: true,
      parseTagValue: false,
      removeNSPrefix: true,
      trimValues: true,
    });
  }

  isConfigured() {
    return Boolean(String(this.config.oatiDebtorsServiceName || '').trim());
  }

  isActiveDebt(debt) {
    const state = String(debt?.DEU_ESTADO ?? '').trim();
    return state === '1' || state === '2';
  }

  // Some records with laboratory codes describe library items and must not block lab workflows.
  isLibraryDebt(debt) {
    const detail = String(debt?.DEU_MATERIAL || '')
      .normalize('NFD')
      .replaceAll(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    return detail.includes('biblioteca');
  }

  isLaboratoryDebt(debt) {
    const conceptCode = normalizeSgaConceptCode(debt?.DEU_CPTO_COD);
    return (
      Boolean(resolveSgaLaboratoryConceptName(conceptCode)) &&
      (conceptCode === String(SGA_MILAB_CONCEPT_CODE) || !this.isLibraryDebt(debt))
    );
  }

  isBlockingDebt(debt) {
    return this.isActiveDebt(debt) && this.isLaboratoryDebt(debt);
  }

  buildDebtorsPath(suffix = '') {
    const serviceName = String(this.config.oatiDebtorsServiceName || '').trim();
    if (!serviceName) {
      throw new Error('El servicio SGA de deudores no está configurado para este ambiente.');
    }
    if (!/^[a-z0-9_-]+$/i.test(serviceName)) {
      throw new Error('El nombre del servicio SGA de deudores no es válido.');
    }

    const basePath = `wso2eiserver/services/${serviceName}`;
    return suffix ? `${basePath}/${suffix}` : basePath;
  }

  buildServicePath(codigoEstudiante) {
    const normalizedCode = String(codigoEstudiante || '').trim();
    if (!/^\d+$/.test(normalizedCode)) {
      throw new Error('El código de estudiante no es válido para consultar multas en SGA.');
    }

    return `${this.buildDebtorsPath('deudores')}/${encodeURIComponent(normalizedCode)}`;
  }

  // NOTA: la consulta de período académico a SGA quedó desactivada.
  // El período (1, 2 o 3) se conserva en metadata de obs_multa y se envía como DEU_PER.
  // async fetchAcademicPeriod() {
  //   if (!this.isConfigured()) {
  //     throw new Error('El servicio SGA no está configurado en este ambiente.');
  //   }
  //
  //   const response = await this.requestAcademicData(
  //     this.buildDebtorsPath(`periodo_academico/${SGA_ACADEMIC_PERIOD_SEGMENT}`)
  //   );
  //   const period = findSgaScalarByKeyPattern(response, /(^|_)(per|periodo)(_|$)/i);
  //   if (!/^\d+$/.test(period)) {
  //     throw new Error('No fue posible determinar el período académico vigente en SGA.');
  //   }
  //   return period;
  // }

  // Arma el cuerpo _postdeudores a partir de la sanción local.
  buildDebtRegistrationPayload({ codigo, documento, nombre, observacion, fecha, periodo } = {}) {
    const codigoEstudiante = normalizeNumericIdentifier(codigo);
    if (!codigoEstudiante) {
      throw new Error('La sanción no tiene un código de estudiante válido para SGA.');
    }

    const documentoIdentidad = normalizeNumericIdentifier(documento);
    if (!documentoIdentidad) {
      throw new Error('La sanción no tiene un documento válido para SGA.');
    }

    const fechaSancion = String(fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaSancion)) {
      throw new Error('La sanción no tiene una fecha válida para SGA.');
    }

    const periodoAcademico = Number(periodo);
    if (!Number.isInteger(periodoAcademico) || periodoAcademico <= 0) {
      throw new Error('El período académico no es válido para SGA.');
    }

    return {
      DEU_EST_COD: Number(codigoEstudiante),
      DEU_CPTO_COD: SGA_MILAB_CONCEPT_CODE,
      DEU_MATERIAL: String(observacion || '').trim(),
      DEU_ANO: Number(fechaSancion.slice(0, 4)),
      DEU_PER: periodoAcademico,
      DEU_ESTADO: SGA_ACTIVE_DEBT_STATE,
      DEU_FECHA: fechaSancion,
      DEU_MULTA: 1000,
      DEU_USUARIO: documentoIdentidad,
      DEU_DEUDOR_NOMBRE: String(nombre || '').trim(),
      DEU_DEUDOR_ID: documentoIdentidad,
    };
  }

  buildDebtRegistrationRequest(payload) {
    const path = this.buildDebtorsPath('deudores');
    const endpoint = new URL(path, `${this.config.oatiBaseUrl || config.oatiBaseUrl}/`);
    return {
      serviceName: this.config.oatiDebtorsServiceName,
      method: 'POST',
      url: `${endpoint.origin}${endpoint.pathname}`,
      path,
      contentType: 'application/json',
      body: { _postdeudores: payload },
    };
  }

  // Inserta la deuda en SGA y devuelve el identificador (P_RESULTADO_SECUENCIA).
  async registerStudentDebt(payload, request) {
    if (!this.isConfigured()) {
      throw new Error('El servicio SGA no está configurado en este ambiente.');
    }

    const registrationRequest = request || this.buildDebtRegistrationRequest(payload);
    const response = await this.requestPost(
      registrationRequest.path,
      registrationRequest.body,
      registrationRequest.contentType
    );
    const deudaId = extractSgaDebtSequence(parseSgaJsonResponse(response));
    if (!deudaId) {
      throw new Error('El servicio SGA no devolvió el identificador de la deuda creada.');
    }
    return deudaId;
  }

  buildDebtStatePayload({ deudaId, codigo, fechaSancion, periodo, estado, fechaPago } = {}) {
    const idDeuda = Number(deudaId);
    if (!Number.isInteger(idDeuda) || idDeuda <= 0) {
      throw new Error('La sanción no tiene un identificador de deuda válido para SGA.');
    }

    const debtState = String(estado ?? '').trim();
    if (
      ![SGA_ACTIVE_DEBT_STATE, SGA_INACTIVE_DEBT_STATE, SGA_SETTLED_DEBT_STATE].includes(debtState)
    ) {
      throw new Error('El estado solicitado para la deuda SGA no es válido.');
    }

    const codigoEstudiante = normalizeNumericIdentifier(codigo);
    if (!codigoEstudiante) {
      throw new Error('La sanción no tiene un código de estudiante válido para SGA.');
    }

    const anioSancion = Number(String(fechaSancion || '').slice(0, 4));
    if (!Number.isInteger(anioSancion) || anioSancion <= 0) {
      throw new Error('La sanción no tiene un año válido para SGA.');
    }

    const periodoAcademico = Number(periodo);
    if (!Number.isInteger(periodoAcademico) || periodoAcademico <= 0) {
      throw new Error('El período académico no es válido para SGA.');
    }

    let fechaDePago;
    if (debtState === SGA_SETTLED_DEBT_STATE) {
      fechaDePago = String(fechaPago || '').slice(0, 10);
      const parsedPaymentDate = new Date(`${fechaDePago}T00:00:00Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(fechaDePago) ||
        !Number.isFinite(parsedPaymentDate.getTime()) ||
        parsedPaymentDate.toISOString().slice(0, 10) !== fechaDePago
      ) {
        throw new Error('La fecha de pago no es válida para SGA.');
      }
    }

    return {
      estado: debtState,
      fecha_pago: fechaDePago ?? null,
      id: idDeuda,
      codigo_estudiante: Number(codigoEstudiante),
      anio: anioSancion,
      periodo: periodoAcademico,
    };
  }

  buildDebtStateRequest(args = {}) {
    return this.buildDebtUpdateRequest(this.buildDebtStatePayload(args));
  }

  buildDebtUpdateRequest(payload) {
    const path = `${this.buildDebtorsPath('deudores')}/${payload.id}`;
    const baseUrl = this.config.oatiBaseUrl || config.oatiBaseUrl;

    return {
      serviceName: this.config.oatiDebtorsServiceName,
      method: 'PUT',
      url: new URL(path, `${baseUrl}/`).toString(),
      path,
      contentType: 'application/json',
      body: { _putputdeudores_id: payload },
    };
  }

  // Arma el cuerpo _putputdeudores_id para saldar (desbloquear) la deuda en SGA.
  buildDebtSettlePayload({ deudaId, codigo, fechaSancion, periodo, fechaPago } = {}) {
    return this.buildDebtStatePayload({
      deudaId,
      codigo,
      fechaSancion,
      periodo,
      estado: SGA_SETTLED_DEBT_STATE,
      fechaPago,
    });
  }

  buildDebtPeriodPayload({ deudaId, codigo, fechaSancion, periodo, estado } = {}) {
    const idDeuda = Number(deudaId);
    if (!Number.isInteger(idDeuda) || idDeuda <= 0) {
      throw new Error('La sanción no tiene un identificador de deuda válido para SGA.');
    }

    const codigoEstudiante = normalizeNumericIdentifier(codigo);
    if (!codigoEstudiante) {
      throw new Error('La sanción no tiene un código de estudiante válido para SGA.');
    }

    const fecha = String(fechaSancion || '').slice(0, 10);
    const anioSancion = Number(fecha.slice(0, 4));
    const parsedDate = new Date(`${fecha}T00:00:00Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(fecha) ||
      !Number.isInteger(anioSancion) ||
      anioSancion <= 0 ||
      !Number.isFinite(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== fecha
    ) {
      throw new Error('La sanción no tiene una fecha válida para actualizar el período en SGA.');
    }

    const periodoAcademico = Number(periodo);
    if (![1, 2, 3].includes(periodoAcademico)) {
      throw new Error('El período académico no es válido para SGA.');
    }

    const debtState = String(estado ?? '').trim();
    if (!['1', '2', '3', '4', '5'].includes(debtState)) {
      throw new Error('El estado actual de la deuda SGA no es válido.');
    }

    return {
      estado: debtState,
      fecha_pago: null,
      id: idDeuda,
      codigo_estudiante: Number(codigoEstudiante),
      anio: anioSancion,
      periodo: periodoAcademico,
    };
  }

  async updateStudentDebtPeriod({ deudaId, codigo, fechaSancion, periodo, estado } = {}) {
    if (!this.isConfigured()) {
      throw new Error('El servicio SGA no está configurado en este ambiente.');
    }

    const idDeuda = Number(deudaId);
    const codigoEstudiante = normalizeNumericIdentifier(codigo);
    const payload = this.buildDebtPeriodPayload({
      deudaId,
      codigo,
      fechaSancion,
      periodo,
      estado,
    });

    const debts = await this.fetchDebtsByStudentCode(codigoEstudiante);
    const linkedDebt = debts.find((debt) => String(debt?.DEU_ID ?? '').trim() === String(idDeuda));
    if (!linkedDebt) {
      throw new Error('No fue posible verificar en SGA la deuda vinculada antes de actualizarla.');
    }

    const currentState = String(linkedDebt.DEU_ESTADO ?? '').trim();
    if (currentState !== payload.estado) {
      throw new Error(
        'El estado actual de la deuda SGA cambió; actualiza la sanción antes de editarla.'
      );
    }
    if (currentState === SGA_SETTLED_DEBT_STATE) {
      const fechaPago = String(linkedDebt.DEU_FECHA_PAGO || '').slice(0, 10);
      const parsedPaymentDate = new Date(`${fechaPago}T00:00:00Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(fechaPago) ||
        !Number.isFinite(parsedPaymentDate.getTime()) ||
        parsedPaymentDate.toISOString().slice(0, 10) !== fechaPago
      ) {
        throw new Error('SGA no devolvió una fecha de pago válida para preservar la deuda pagada.');
      }
      payload.fecha_pago = fechaPago;
    }

    const request = this.buildDebtUpdateRequest(payload);
    await this.requestPut(request.path, request.body, request.contentType);

    return idDeuda;
  }

  async updateStudentDebtState({
    deudaId,
    codigo,
    fechaSancion,
    periodo,
    estado,
    fechaPago,
    onRequest,
  } = {}) {
    if (!this.isConfigured()) {
      throw new Error('El servicio SGA no está configurado en este ambiente.');
    }

    const request = this.buildDebtStateRequest({
      deudaId,
      codigo,
      fechaSancion,
      periodo,
      estado,
      fechaPago,
    });

    onRequest?.(request);
    try {
      await this.requestPut(request.path, request.body, request.contentType);
    } catch (error) {
      if (error && typeof error === 'object') {
        error.oatiRequest = request;
      }
      throw error;
    }

    return request.body._putputdeudores_id.id;
  }

  // Salda (desbloquea) la deuda de la sanción en SGA. Devuelve el identificador saldado.
  async settleStudentDebt({ deudaId, codigo, fechaSancion, periodo, fechaPago } = {}) {
    return this.updateStudentDebtState({
      deudaId,
      codigo,
      fechaSancion,
      periodo,
      estado: SGA_SETTLED_DEBT_STATE,
      fechaPago,
    });
  }

  parseResponse(response) {
    if (!response || (typeof response !== 'string' && typeof response !== 'object')) {
      throw new Error('El servicio SGA devolvió una respuesta vacía o inválida.');
    }

    const parsedResponse = typeof response === 'string' ? this.xmlParser.parse(response) : response;
    if (!Object.hasOwn(parsedResponse, 'deudas')) {
      throw new Error('La respuesta del servicio SGA no contiene el resultado de deudas esperado.');
    }

    const records = parsedResponse.deudas?.estudiantes;
    if (!records) return [];
    return Array.isArray(records) ? records : [records];
  }

  async resolveStudentCode({ codigo, documento, identificador } = {}) {
    const normalizedCode = normalizeNumericIdentifier(codigo);
    if (normalizedCode && !documento) return normalizedCode;

    const identity = await this.resolveStudentCodesForQuery({
      codigo: normalizedCode,
      documento,
      identificador,
    });
    if (!identity.identityConfirmed || identity.ambiguous) return null;
    if (normalizedCode) return identity.codes.includes(normalizedCode) ? normalizedCode : null;
    return identity.codes.length === 1 ? identity.codes[0] : null;
  }

  async fetchDebtsByStudentCode(codigoEstudiante) {
    if (!this.isConfigured()) return [];

    const servicePath = this.buildServicePath(codigoEstudiante);
    const requestXml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<xs:_getdeudores_codigo_estudiante xmlns:xs="http://www.w3.org/2001/XMLSchema">` +
      `<xs:codigo_estudiante>${String(codigoEstudiante).trim()}</xs:codigo_estudiante>` +
      `</xs:_getdeudores_codigo_estudiante>`;
    const response = await this.requestPost(servicePath, requestXml, 'text/xml; charset=utf-8');

    return this.parseResponse(response);
  }

  async lookupStudentRecordsByDocument(documento) {
    const normalizedDocument = normalizeNumericIdentifier(documento);
    if (!normalizedDocument) return { records: [], codes: [] };

    const response = await this.requestAcademicData(
      this.academicServicePath(`datos_basicos_activos_cedula/${normalizedDocument}`)
    );
    const records = extractStudentRecords(response).filter((record) => {
      const recordDocument = getStudentRecordDocument(record);
      return !recordDocument || recordDocument === normalizedDocument;
    });
    const codes = [
      ...new Set(
        records.map((record) => normalizeNumericIdentifier(record?.codigo)).filter(Boolean)
      ),
    ];

    return { records, codes };
  }

  async lookupStudentRecordsByCode(codigo) {
    const normalizedCode = normalizeNumericIdentifier(codigo);
    if (!normalizedCode) return { records: [], codes: [] };

    const response = await this.requestAcademicData(
      this.academicServicePath(`datos_basicos_estudiante/${normalizedCode}`)
    );
    const records = extractStudentRecords(response).filter(
      (record) => normalizeNumericIdentifier(record?.codigo) === normalizedCode
    );

    return { records, codes: records.length ? [normalizedCode] : [] };
  }

  async resolveStudentCodesForQuery({ codigo, codigos = [], documento, identificador } = {}) {
    const suppliedCodes = [
      ...new Set([codigo, ...codigos].map(normalizeNumericIdentifier).filter(Boolean)),
    ];
    let codes = new Set();
    const errors = [];
    let normalizedDocument = normalizeNumericIdentifier(documento);
    let identityConfirmed = false;
    let ambiguous = false;
    let studentRecord = null;

    if (normalizedDocument) {
      try {
        const lookup = await this.lookupStudentRecordsByDocument(normalizedDocument);
        codes = new Set(lookup.codes);
        studentRecord =
          lookup.records.find((record) =>
            suppliedCodes.includes(normalizeNumericIdentifier(record?.codigo))
          ) ||
          lookup.records.at(-1) ||
          null;
        identityConfirmed = codes.size > 0;
        suppliedCodes
          .filter((code) => !codes.has(code))
          .forEach(() =>
            errors.push({
              stage: 'identity',
              code: 'STUDENT_CODE_DOCUMENT_ASSOCIATION_UNCONFIRMED',
              message: 'Uno o más códigos no aparecen asociados al documento en OAS.',
            })
          );
        if (!identityConfirmed) {
          errors.push({
            stage: 'identity',
            code: 'STUDENT_RECORD_NOT_FOUND',
            message: 'No fue posible confirmar códigos académicos asociados al documento.',
          });
        }
      } catch (error) {
        errors.push({
          stage: 'identity',
          code: error?.code || 'ACADEMIC_LOOKUP_FAILED',
          message: 'No fue posible verificar los códigos académicos asociados al documento.',
        });
      }
    } else if (suppliedCodes.length) {
      const discoveredDocuments = new Set();
      for (const code of suppliedCodes) {
        try {
          const lookup = await this.lookupStudentRecordsByCode(code);
          lookup.records
            .map(getStudentRecordDocument)
            .filter(Boolean)
            .forEach((recordDocument) => discoveredDocuments.add(recordDocument));
        } catch (error) {
          errors.push({
            stage: 'identity',
            code: error?.code || 'ACADEMIC_LOOKUP_FAILED',
            message: 'No fue posible verificar el documento asociado al código académico.',
          });
        }
      }

      if (discoveredDocuments.size > 1) {
        ambiguous = true;
        errors.push({
          stage: 'identity',
          code: 'AMBIGUOUS_STUDENT_IDENTITY',
          message: 'Los códigos consultados no corresponden a una única persona verificable.',
        });
      } else if (discoveredDocuments.size === 1) {
        [normalizedDocument] = discoveredDocuments;
        try {
          const lookup = await this.lookupStudentRecordsByDocument(normalizedDocument);
          codes = new Set(lookup.codes);
          studentRecord =
            lookup.records.find((record) =>
              suppliedCodes.includes(normalizeNumericIdentifier(record?.codigo))
            ) ||
            lookup.records.at(-1) ||
            null;
          identityConfirmed = codes.size > 0;
          suppliedCodes
            .filter((code) => !codes.has(code))
            .forEach(() =>
              errors.push({
                stage: 'identity',
                code: 'STUDENT_CODE_DOCUMENT_ASSOCIATION_UNCONFIRMED',
                message: 'Uno o más códigos no aparecen asociados al documento en OAS.',
              })
            );
          if (!identityConfirmed) {
            errors.push({
              stage: 'identity',
              code: 'STUDENT_RECORD_NOT_FOUND',
              message: 'No fue posible confirmar los códigos asociados al documento.',
            });
          }
        } catch (error) {
          errors.push({
            stage: 'identity',
            code: error?.code || 'ACADEMIC_LOOKUP_FAILED',
            message: 'No fue posible verificar los códigos académicos asociados al documento.',
          });
        }
      } else {
        errors.push({
          stage: 'identity',
          code: 'STUDENT_DOCUMENT_NOT_FOUND',
          message: 'No fue posible verificar el documento asociado al código académico.',
        });
      }
      if (!normalizedDocument) codes = new Set();
    } else {
      const lookupValue = normalizeNumericIdentifier(identificador);
      if (lookupValue) {
        const [codeLookup, documentLookup] = await Promise.allSettled([
          this.lookupStudentRecordsByCode(lookupValue),
          this.lookupStudentRecordsByDocument(lookupValue),
        ]);
        const codeRecords = codeLookup.status === 'fulfilled' ? codeLookup.value.records : [];
        const documentRecords =
          documentLookup.status === 'fulfilled' ? documentLookup.value.records : [];
        const candidateDocuments = new Set(
          codeRecords.map(getStudentRecordDocument).filter(Boolean)
        );
        documentRecords
          .map(getStudentRecordDocument)
          .filter(Boolean)
          .forEach((recordDocument) => candidateDocuments.add(recordDocument));
        if (documentRecords.length && !candidateDocuments.size) {
          candidateDocuments.add(lookupValue);
        }

        if (codeLookup.status === 'rejected' || documentLookup.status === 'rejected') {
          const failedLookup = codeLookup.status === 'rejected' ? codeLookup : documentLookup;
          errors.push({
            stage: 'identity',
            code: failedLookup.reason?.code || 'ACADEMIC_LOOKUP_FAILED',
            message: 'No fue posible completar la verificación de identidad en OAS.',
          });
        }

        if (candidateDocuments.size > 1) {
          ambiguous = true;
          errors.push({
            stage: 'identity',
            code: 'AMBIGUOUS_STUDENT_IDENTITY',
            message: 'El identificador coincide con más de una persona en OAS.',
          });
        } else if (candidateDocuments.size === 1 || documentRecords.length) {
          normalizedDocument = [...candidateDocuments][0] || lookupValue;
          try {
            const relatedLookup =
              documentLookup.status === 'fulfilled' &&
              normalizedDocument === lookupValue &&
              documentRecords.length
                ? documentLookup.value
                : await this.lookupStudentRecordsByDocument(normalizedDocument);
            const codeLookupCodes = new Set(
              codeRecords
                .map((record) => normalizeNumericIdentifier(record?.codigo))
                .filter(Boolean)
            );
            codes = new Set(relatedLookup.codes);
            studentRecord =
              relatedLookup.records.find((record) =>
                codeLookupCodes.has(normalizeNumericIdentifier(record?.codigo))
              ) ||
              relatedLookup.records.at(-1) ||
              null;
            identityConfirmed = codes.size > 0;
            if ([...codeLookupCodes].some((code) => !codes.has(code))) {
              errors.push({
                stage: 'identity',
                code: 'STUDENT_CODE_DOCUMENT_ASSOCIATION_UNCONFIRMED',
                message: 'El código no aparece asociado al documento en OAS.',
              });
            }
            if (!identityConfirmed) {
              errors.push({
                stage: 'identity',
                code: 'STUDENT_RECORD_NOT_FOUND',
                message: 'No se encontraron códigos académicos asociados al estudiante.',
              });
            }
          } catch (error) {
            errors.push({
              stage: 'identity',
              code: error?.code || 'ACADEMIC_LOOKUP_FAILED',
              message: 'No fue posible consultar los códigos asociados al documento.',
            });
          }
        } else {
          errors.push({
            stage: 'identity',
            code: 'STUDENT_RECORD_NOT_FOUND',
            message: 'No se encontró una asociación académica verificable para el identificador.',
          });
        }
      }
    }

    if (!normalizedDocument && !codes.size && !errors.length) {
      errors.push({
        stage: 'identity',
        code: 'STUDENT_IDENTIFIER_INVALID',
        message: 'No se recibió un código o documento válido para la consulta.',
      });
    }

    return {
      codes: [...codes],
      document: normalizedDocument || null,
      studentRecord,
      identityConfirmed,
      ambiguous,
      errors,
    };
  }

  async queryStudent({
    codigo,
    codigos = [],
    documento,
    identificador,
    onProgress,
    includeOtherDebts = false,
  } = {}) {
    const emptyResult = {
      status: 'not_configured',
      debts: [],
      otherDebts: [],
      codes: [],
      document: normalizeNumericIdentifier(documento) || null,
      studentRecord: null,
      nonLaboratoryCount: 0,
      unclassifiedCount: 0,
      errors: [],
      message: '',
    };
    if (!this.isConfigured()) {
      emptyResult.message = getSgaQueryMessage(emptyResult);
      return emptyResult;
    }

    onProgress?.({ stage: 'identity' });
    const identity = await this.resolveStudentCodesForQuery({
      codigo,
      codigos,
      documento,
      identificador,
    });
    const result = {
      ...emptyResult,
      status: 'unresolved',
      codes: identity.codes,
      document: identity.document,
      studentRecord: identity.studentRecord,
      errors: identity.errors,
    };

    if (identity.ambiguous || !identity.codes.length) {
      result.status = identity.errors.some(
        (error) => error.code === 'OATI_UNAVAILABLE' || error.code.endsWith('_FAILED')
      )
        ? 'error'
        : 'unresolved';
      result.message = getSgaQueryMessage(result);
      return result;
    }

    onProgress?.({
      stage: 'debts',
      document: identity.document,
      studentRecord: identity.studentRecord,
    });
    const queried = await Promise.all(
      identity.codes.map(async (code) => {
        try {
          return { code, debts: await this.fetchDebtsByStudentCode(code) };
        } catch (error) {
          return {
            code,
            error: {
              stage: 'sga',
              code: error?.code || 'SGA_QUERY_FAILED',
              message: 'No fue posible consultar las multas asociadas a un código académico.',
            },
          };
        }
      })
    );

    const debtFingerprints = new Set();
    const debts = [];
    const otherDebtFingerprints = new Set();
    const otherDebts = [];
    let successfulQueries = 0;
    let nonLaboratoryCount = 0;
    let unclassifiedCount = 0;
    const errors = [...identity.errors];

    queried.forEach(({ code, debts: codeDebts, error }) => {
      if (error) {
        errors.push(error);
        return;
      }
      successfulQueries += 1;

      codeDebts.forEach((debt) => {
        if (!this.isActiveDebt(debt)) return;
        const conceptCode = debt?.DEU_CPTO_COD;
        if (!resolveSgaConceptName(conceptCode)) return;
        const isLaboratoryDebt = this.isLaboratoryDebt(debt);
        if (!isLaboratoryDebt && !includeOtherDebts) return;

        const debtCode = normalizeNumericIdentifier(debt?.DEU_EST_COD);
        if (debtCode && debtCode !== code) {
          errors.push({
            stage: 'sga',
            code: 'SGA_STUDENT_CODE_MISMATCH',
            message: 'SGA devolvió una multa asociada a un código diferente al consultado.',
          });
          return;
        }

        if (isLaboratoryDebt) {
          const fingerprint = getSgaDebtFingerprint(debt);
          if (debtFingerprints.has(fingerprint)) return;
          debtFingerprints.add(fingerprint);
          debts.push(normalizeSgaDebt(debt, code));
          return;
        }

        const fingerprint = getSgaDebtFingerprint(debt);
        if (otherDebtFingerprints.has(fingerprint)) return;
        otherDebtFingerprints.add(fingerprint);
        otherDebts.push(normalizeSgaDebt(debt, code));
      });
    });

    const hasQueryFailures = successfulQueries < identity.codes.length;
    const hasIncompleteIdentity = !identity.identityConfirmed;
    const hasSgaDataErrors = errors.some((error) => error.stage === 'sga');
    result.debts = debts;
    result.otherDebts = otherDebts;
    result.nonLaboratoryCount = nonLaboratoryCount;
    result.unclassifiedCount = unclassifiedCount;
    result.errors = errors;
    if (successfulQueries === 0) {
      result.status = 'error';
    } else if (
      hasQueryFailures ||
      hasIncompleteIdentity ||
      hasSgaDataErrors ||
      identity.errors.length > 0
    ) {
      result.status = 'partial';
    } else {
      result.status = debts.length ? 'found' : 'clear';
    }

    result.message = getSgaQueryMessage(result);
    return result;
  }

  async getActiveDebts({ codigo, documento, identificador } = {}) {
    if (!this.isConfigured()) return [];

    const codigoEstudiante = await this.resolveStudentCode({ codigo, documento, identificador });
    if (!codigoEstudiante) {
      throw new Error('No fue posible obtener el código del estudiante para consultar multas SGA.');
    }

    const debts = await this.fetchDebtsByStudentCode(codigoEstudiante);
    return debts
      .filter((debt) => this.isBlockingDebt(debt))
      .map((debt) => {
        const conceptName = resolveSgaConceptName(debt?.DEU_CPTO_COD);
        return { ...debt, DEU_CPTO_NOMBRE: conceptName };
      });
  }
}

const sgaDebtService = new SgaDebtService();

module.exports = {
  SgaDebtService,
  SGA_MILAB_CONCEPT_CODE,
  getSgaConceptName,
  getSgaQueryMessage,
  isLaboratoryConceptName,
  normalizeSgaDebt,
  sgaDebtService,
  resolveSgaConceptName,
  resolveSgaConceptType,
  resolveSgaLaboratoryConceptName,
};
