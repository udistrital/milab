const express = require('express');
const multer = require('multer');
const path = require('path');

const pool = require('../../libs/db');
const { normalizeRoles } = require('../../libs/roles');
const { requireJsonRoles } = require('../middlewares/auth');
const { parseSigudExcel } = require('../../libs/hojas-vida-excel');
const {
  CAMPOS_HOJA_VIDA,
  NOMBRES_CAMPOS_HOJA_VIDA,
  serializarTipoUso,
  normalizarTipoUso,
} = require('../../libs/hojas-vida-campos');
const { esTipoEventoManual } = require('../../libs/hojas-vida-eventos');
const {
  esTipoMantenimientoValido,
  esFormatoRegistroMantenimientoValido,
  esEstadoMantenimientoValido,
  esEstadoEditableMantenimiento,
  etiquetaTipoMantenimiento,
  etiquetaEstadoMantenimiento,
  situacionMantenimiento,
  diasRestantesMantenimiento,
  CODIGOS_ESTADO_MANTENIMIENTO,
  ESTADO_MANTENIMIENTO_DEFAULT,
  DIAS_ALERTA_VENCIMIENTO_DEFAULT,
  SEVERIDAD_SITUACION,
} = require('../../libs/hojas-vida-mantenimientos');
const {
  esEstadoBajaHojaVidaValido,
  etiquetaEstadoBajaHojaVida,
  bloqueaPrestamoPorBaja,
} = require('../../libs/hojas-vida-bajas');
const { notificarMantenimientoProgramado } = require('../../libs/hojas-vida-alertas');

const router = express.Router();

const HV_ALLOWED_ROLES = ['admin', 'coordinador', 'coordinador_general', 'laboratorista'];
const requireHojasVidaAccess = requireJsonRoles(HV_ALLOWED_ROLES, {
  message: 'No tienes permisos para acceder al modulo de Hojas de Vida y Mantenimientos.',
});

router.use(requireHojasVidaAccess);

const HV_CARGA_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const HV_CARGA_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'application/vnd.ms-excel', // .xls
  'application/pdf',
]);
const HV_CARGA_EXT = new Set(['.xlsx', '.xls', '.pdf']);

const uploadCarga = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: HV_CARGA_MAX_BYTES, files: 1 },
  fileFilter: function (_req, file, cb) {
    const ext = (path.extname(file.originalname || '') || '').toLowerCase();
    if (HV_CARGA_MIMES.has(file.mimetype) || HV_CARGA_EXT.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Tipo de archivo inválido. Solo se aceptan .xlsx, .xls o .pdf.'));
    }
  },
});

const HV_FOTO_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const HV_FOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const uploadFoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: HV_FOTO_MAX_BYTES, files: 1 },
  fileFilter: function (_req, file, cb) {
    if (HV_FOTO_MIMES.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('La fotografía debe ser una imagen JPG, PNG o WEBP.'));
    }
  },
});

const CAMPOS_NUMERICOS_HOJA_VIDA = new Set(['cantidad', 'valor_compra']);
const CAMPOS_HOJA_VIDA_PERMITIDOS = new Set(NOMBRES_CAMPOS_HOJA_VIDA);

/**
 * Normaliza los campos de la hoja de vida recibidos en el body, dejando solo
 * los permitidos y convirtiendo vacios a null.
 */
function normalizarCamposHojaVida(body) {
  const datos = {};
  const fuente = body || {};
  Object.keys(fuente).forEach(function (nombre) {
    if (!CAMPOS_HOJA_VIDA_PERMITIDOS.has(nombre)) return;
    const valor = fuente[nombre];
    if (nombre === 'tipo_uso') {
      const claves = Array.isArray(valor) ? valor : String(valor == null ? '' : valor).split(',');
      const serializado = serializarTipoUso(claves, fuente.tipo_uso_otro);
      datos[nombre] = serializado === '' ? null : serializado;
      return;
    }
    if (valor == null) {
      datos[nombre] = null;
      return;
    }
    const texto = String(valor).trim();
    if (texto === '') {
      datos[nombre] = null;
      return;
    }
    if (CAMPOS_NUMERICOS_HOJA_VIDA.has(nombre)) {
      const num = Number(texto);
      datos[nombre] = Number.isFinite(num) ? num : null;
      return;
    }
    datos[nombre] = texto;
  });
  if (
    fuente.tipo_uso_grupo !== undefined &&
    !Object.prototype.hasOwnProperty.call(fuente, 'tipo_uso')
  ) {
    datos.tipo_uso = null;
  }
  return datos;
}

function sanitizeLikeValue(value) {
  const str = String(value || '').trim();
  if (!str) return '';
  return str.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function getHojasVidaUserRoles(req) {
  const user = req.session?.user;
  if (!user) return [];

  let roles = [];
  if (Array.isArray(user.roles) && user.roles.length > 0) {
    roles = user.roles;
  } else if (typeof user.roles === 'string' && user.roles.trim() !== '') {
    roles = user.roles;
  } else if (user.tipo) {
    roles = user.tipo;
  } else if (user.role) {
    roles = user.role;
  }

  return normalizeRoles(roles);
}

function getHojasVidaUserDocument(req) {
  return String(req.session?.user?.documento || '').trim();
}

function isGlobalHojasVidaViewer(req) {
  return getHojasVidaUserRoles(req).some((role) =>
    ['admin', 'administrador', 'coordinador_general', 'coordinador general'].includes(role)
  );
}

function isHojasVidaLaboratorista(req) {
  return getHojasVidaUserRoles(req).some((role) =>
    ['laboratorista', 'laboratorista_ud', 'laboratorista_ual'].includes(role)
  );
}

function isHojasVidaCoordinator(req) {
  return getHojasVidaUserRoles(req).some((role) =>
    ['coordinador', 'coordinador_facultad', 'coordinador de facultad'].includes(role)
  );
}

async function getAccessibleHojasVidaLaboratoryIds(req) {
  if (isGlobalHojasVidaViewer(req)) {
    return null;
  }

  const document = getHojasVidaUserDocument(req);
  if (!document) {
    return [];
  }

  const result = await pool.query(
    `
      SELECT DISTINCT u.ual_id
      FROM ual u
      WHERE u.activo = TRUE
        AND (
          (
            $1::boolean
            AND EXISTS (
              SELECT 1
              FROM laboratorista_ual lu
              WHERE lu.ual_id = u.ual_id
                AND lu.laboratorista_documento_id = $3
                AND lu.activo = TRUE
            )
          )
          OR (
            $2::boolean
            AND EXISTS (
              SELECT 1
              FROM coordinador_facultad_alcance ca
              JOIN coordinador c
                ON c.documento = ca.coordinador_documento_id
               AND c.activo = TRUE
              WHERE ca.facultad_id = u.facultad_id
                AND ca.coordinador_documento_id = $3
                AND ca.activo = TRUE
            )
          )
        )
    `,
    [isHojasVidaLaboratorista(req), isHojasVidaCoordinator(req), document]
  );

  return result.rows
    .map((row) => Number(row.ual_id))
    .filter((value) => Number.isInteger(value) && value > 0);
}

/**
 * Devuelve el texto recortado o null si viene vacio/no definido.
 */
function normalizarTextoOpcional(valor) {
  if (valor == null) return null;
  const texto = String(valor).trim();
  return texto === '' ? null : texto;
}

/**
 * Convierte una fecha (YYYY-MM-DD o ISO) a ISO completo, o null si es invalida.
 */
function normalizarFechaOpcional(valor) {
  if (valor == null) return null;
  const texto = String(valor).trim();
  if (texto === '') return null;
  const fecha = new Date(texto);
  if (Number.isNaN(fecha.getTime())) return null;
  return fecha.toISOString();
}

/** Mapa nombre de campo -> definicion del catalogo. */
const CAMPOS_HOJA_VIDA_POR_NOMBRE = new Map(CAMPOS_HOJA_VIDA.map((campo) => [campo.nombre, campo]));

function pad2(valor) {
  return String(valor).padStart(2, '0');
}

/**
 * Devuelve una fecha en formato 'YYYY-MM-DD' apta para columnas DATE.
 *
 * Las columnas DATE son devueltas por pg como Date a medianoche local, por lo
 * que se usan los getters locales; para cadenas se toma el prefijo de fecha
 * (evitando el desfase de zona horaria de `new Date('YYYY-MM-DD')`).
 */
function normalizarFechaDiaOpcional(valor) {
  if (valor == null) return null;
  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) return null;
    return `${valor.getFullYear()}-${pad2(valor.getMonth() + 1)}-${pad2(valor.getDate())}`;
  }
  const texto = String(valor).trim();
  if (texto === '') return null;
  const soloFecha = /^(\d{4})-(\d{2})-(\d{2})/.exec(texto);
  if (soloFecha) return `${soloFecha[1]}-${soloFecha[2]}-${soloFecha[3]}`;
  const fecha = new Date(texto);
  if (Number.isNaN(fecha.getTime())) return null;
  return `${fecha.getFullYear()}-${pad2(fecha.getMonth() + 1)}-${pad2(fecha.getDate())}`;
}

/**
 * Normaliza un valor para comparar el estado previo con el nuevo y detectar
 * cambios reales al editar la hoja de vida.
 */
function normalizarValorComparacion(valor, tipo) {
  if (valor === null || valor === undefined) return null;
  if (tipo === 'date') return normalizarFechaDiaOpcional(valor);
  if (tipo === 'number') {
    const num = Number(valor);
    return Number.isFinite(num) ? String(num) : null;
  }
  const texto = String(valor).trim();
  return texto === '' ? null : texto;
}

function normalizarCostoOpcional(valor) {
  if (valor == null) return null;
  const texto = String(valor).trim();
  if (texto === '') return null;
  const num = Number(texto.replace(/\s/g, '').replace(/,/g, ''));
  return Number.isFinite(num) && num >= 0 ? num : NaN;
}

function normalizarBooleanoOpcional(valor) {
  if (valor == null) return null;
  const texto = String(valor).trim().toLowerCase();
  if (texto === '') return null;
  if (['true', '1', 'si', 'sí', 'yes'].includes(texto)) return true;
  if (['false', '0', 'no'].includes(texto)) return false;
  return null;
}

function normalizarJsonOpcional(valor) {
  if (valor == null || valor === '') return null;
  if (typeof valor === 'object') return JSON.stringify(valor);
  try {
    return JSON.stringify(JSON.parse(String(valor)));
  } catch {
    return null;
  }
}

async function obtenerDiasAlertaVencimiento(cliente) {
  try {
    const result = await cliente.query(
      `
        SELECT dias_alerta_vencimiento
        FROM mantenimiento_config
        WHERE activo = TRUE
        ORDER BY id ASC
        LIMIT 1
      `
    );
    const dias = Number(result.rows[0]?.dias_alerta_vencimiento);
    return Number.isFinite(dias) ? dias : DIAS_ALERTA_VENCIMIENTO_DEFAULT;
  } catch {
    return DIAS_ALERTA_VENCIMIENTO_DEFAULT;
  }
}

async function sincronizarDisponibilidadEquipo(cliente, equipoId) {
  const ejecucionResult = await cliente.query(
    `
      SELECT COUNT(*)::int AS total
      FROM mantenimiento
      WHERE equipo_id = $1 AND activo = TRUE AND estado = 'EN_EJECUCION'
    `,
    [equipoId]
  );
  const enEjecucion = Number(ejecucionResult.rows[0]?.total || 0) > 0;

  const equipoResult = await cliente.query(
    `
      SELECT estado
      FROM equipo
      WHERE id = $1
      LIMIT 1
    `,
    [equipoId]
  );
  if (equipoResult.rows.length === 0) return null;

  const estadoActual = String(equipoResult.rows[0].estado || '');
  let estadoNuevo = estadoActual;

  if (enEjecucion) {
    if (estadoActual === 'disponible' || estadoActual === 'mantenimiento') {
      estadoNuevo = 'mantenimiento';
    }
  } else if (estadoActual === 'mantenimiento') {
    estadoNuevo = 'disponible';
  }

  if (estadoNuevo !== estadoActual) {
    await cliente.query(
      `
        UPDATE equipo
        SET estado = $2,
            fecha_modificacion = CURRENT_TIMESTAMP
        WHERE id = $1
      `,
      [equipoId, estadoNuevo]
    );
  }

  return estadoNuevo;
}

async function registrarEventoHistorial(
  cliente,
  hojaVidaId,
  equipoId,
  descripcion,
  usuario,
  opciones = {}
) {
  const tipoEvento = opciones.tipoEvento || 'MANTENIMIENTO';
  await cliente.query(
    `
      INSERT INTO hoja_vida_historial (
        hoja_vida_id, equipo_id, tipo_evento, descripcion, usuario, usuario_creacion,
        referencia_tipo, referencia_id
      ) VALUES ($1, $2, $3, $4, $5, $5, $6, $7)
    `,
    [
      hojaVidaId,
      equipoId,
      tipoEvento,
      descripcion,
      usuario,
      opciones.referenciaTipo || null,
      opciones.referenciaId || null,
    ]
  );
}

async function cargarHojaVidaContexto(cliente, hojaVidaId) {
  const result = await cliente.query(
    `
      SELECT
        hv.id,
        hv.equipo_id,
        hv.estado,
        ec.estado AS equipo_estado,
        ec.activo AS equipo_activo,
        ec.inventario_id,
        inv.activo AS inventario_activo,
        inv.disponible_prestamo AS inventario_disponible_prestamo,
        inv.laboratorio_ual_id AS ual_id
      FROM hoja_vida hv
      JOIN equipo_catalogo ec ON ec.id = hv.equipo_id
      LEFT JOIN inventario inv ON inv.id = ec.inventario_id
      WHERE hv.id = $1
        AND hv.activo = TRUE
      LIMIT 1
    `,
    [hojaVidaId]
  );

  return result.rows[0] || null;
}

async function cargarBajaHojaVidaActiva(cliente, hojaVidaId, { forUpdate = false } = {}) {
  try {
    const result = await cliente.query(
      `
        SELECT
          id,
          hoja_vida_id,
          equipo_id,
          motivo,
          fecha_baja,
          responsable,
          estado,
          observaciones,
          activo,
          fecha_creacion,
          fecha_modificacion,
          usuario_creacion,
          usuario_modificacion
        FROM hoja_vida_baja
        WHERE hoja_vida_id = $1
          AND activo = TRUE
        ORDER BY id DESC
        LIMIT 1
        ${forUpdate ? 'FOR UPDATE' : ''}
      `,
      [hojaVidaId]
    );
    return result.rows[0] || null;
  } catch (error) {
    if (error?.code === '42P01') {
      const schemaError = new Error(
        'La tabla hoja_vida_baja no existe. Ejecuta primero el script SQL de obsolescencia.'
      );
      schemaError.statusCode = 500;
      throw schemaError;
    }
    throw error;
  }
}

function normalizarDatosBajaHojaVida(body) {
  const motivo = normalizarTextoOpcional(body?.motivo);
  if (!motivo) {
    return {
      ok: false,
      message: 'El motivo de la baja es obligatorio.',
      details: { campos_faltantes: ['motivo'] },
    };
  }

  const fechaBaja = normalizarFechaDiaOpcional(body?.fecha_baja);
  if (!fechaBaja) {
    return {
      ok: false,
      message: 'La fecha de la baja es obligatoria y debe ser válida.',
      details: { campos_faltantes: ['fecha_baja'] },
    };
  }

  const responsable = normalizarTextoOpcional(body?.responsable);
  if (!responsable) {
    return {
      ok: false,
      message: 'El responsable de la baja es obligatorio.',
      details: { campos_faltantes: ['responsable'] },
    };
  }

  const estado = String(body?.estado || '')
    .trim()
    .toUpperCase();
  if (!esEstadoBajaHojaVidaValido(estado)) {
    return {
      ok: false,
      message: 'El estado de la baja no es válido.',
      details: { campos_faltantes: ['estado'] },
    };
  }

  return {
    ok: true,
    data: {
      motivo,
      fecha_baja: fechaBaja,
      responsable,
      estado,
      observaciones: normalizarTextoOpcional(body?.observaciones),
    },
  };
}

function mismaBajaHojaVida(actual, siguiente) {
  if (!actual) return false;
  return (
    normalizarTextoOpcional(actual.motivo) === siguiente.motivo &&
    normalizarFechaDiaOpcional(actual.fecha_baja) === siguiente.fecha_baja &&
    normalizarTextoOpcional(actual.responsable) === siguiente.responsable &&
    String(actual.estado || '')
      .trim()
      .toUpperCase() === siguiente.estado &&
    normalizarTextoOpcional(actual.observaciones) === siguiente.observaciones
  );
}

async function aplicarRestriccionesBajaHojaVida(cliente, contexto, estadoAnterior, estadoNuevo) {
  const bloqueabaAntes = bloqueaPrestamoPorBaja(estadoAnterior);
  const bloqueaAhora = bloqueaPrestamoPorBaja(estadoNuevo);

  let equipoEstado =
    String(contexto.equipo_estado || '')
      .trim()
      .toLowerCase() || null;
  let inventarioDisponible =
    contexto.inventario_disponible_prestamo === null ||
    contexto.inventario_disponible_prestamo === undefined
      ? null
      : Boolean(contexto.inventario_disponible_prestamo);

  if (bloqueaAhora) {
    if (equipoEstado === 'prestado') {
      const conflict = new Error('No se puede aplicar la baja mientras el equipo está prestado.');
      conflict.statusCode = 409;
      throw conflict;
    }

    if (contexto.equipo_activo !== false) {
      await cliente.query(
        `
          UPDATE equipo
          SET estado = 'fuera_servicio',
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [contexto.equipo_id]
      );
      equipoEstado = 'fuera_servicio';
    }

    if (contexto.inventario_id && contexto.inventario_activo !== false) {
      await cliente.query(
        `
          UPDATE inventario
          SET disponible_prestamo = FALSE,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [contexto.inventario_id]
      );
      inventarioDisponible = false;
    }

    return { equipoEstado, inventarioDisponible };
  }

  if (bloqueabaAntes && !bloqueaAhora) {
    const ejecucionResult = await cliente.query(
      `
        SELECT COUNT(*)::int AS total
        FROM mantenimiento
        WHERE equipo_id = $1
          AND activo = TRUE
          AND estado = 'EN_EJECUCION'
      `,
      [contexto.equipo_id]
    );
    const tieneMantenimientoEnEjecucion = Number(ejecucionResult.rows[0]?.total || 0) > 0;
    equipoEstado = tieneMantenimientoEnEjecucion ? 'mantenimiento' : 'disponible';

    if (contexto.equipo_activo !== false) {
      await cliente.query(
        `
          UPDATE equipo
          SET estado = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [contexto.equipo_id, equipoEstado]
      );
    }

    if (contexto.inventario_id && contexto.inventario_activo !== false) {
      inventarioDisponible = equipoEstado === 'disponible';
      await cliente.query(
        `
          UPDATE inventario
          SET disponible_prestamo = $2,
              fecha_modificacion = CURRENT_TIMESTAMP
          WHERE id = $1
        `,
        [contexto.inventario_id, inventarioDisponible]
      );
    }
  }

  return { equipoEstado, inventarioDisponible };
}

const ESTADOS_PRESTAMO_COMPUTABLES = ['aprobado', 'activo', 'finalizado'];

async function construirResumenEquipos(cliente, equipoIds, diasAlerta) {
  const resumen = {};
  if (!Array.isArray(equipoIds) || equipoIds.length === 0) return resumen;

  equipoIds.forEach(function (id) {
    resumen[id] = {
      alerta: null,
      costo_total: 0,
      prestamos_total: 0,
      mantenimientos_total: 0,
    };
  });

  const mantenimientosResult = await cliente.query(
    `
      SELECT equipo_id, estado, fecha_realizacion, costo
      FROM mantenimiento
      WHERE equipo_id = ANY($1::int[]) AND activo = TRUE
    `,
    [equipoIds]
  );

  mantenimientosResult.rows.forEach(function (fila) {
    const id = Number(fila.equipo_id);
    const item = resumen[id];
    if (!item) return;
    item.mantenimientos_total += 1;
    item.costo_total += Number(fila.costo || 0);

    const estado = String(fila.estado || '').toUpperCase();
    if (estado === 'CUMPLIDO' || estado === 'CANCELADO' || estado === 'VENCIDO') return;
    const situacion = situacionMantenimiento(
      { estado: estado, fecha_realizacion: fila.fecha_realizacion },
      diasAlerta
    );
    if (situacion.codigo === 'CUMPLIDO' || situacion.codigo === 'CANCELADO') return;
    const severidad = SEVERIDAD_SITUACION[situacion.codigo] || 0;
    if (!item.alerta || severidad > (SEVERIDAD_SITUACION[item.alerta.codigo] || 0)) {
      item.alerta = {
        codigo: situacion.codigo,
        etiqueta: situacion.etiqueta,
        clase: situacion.clase,
        dias_restantes: diasRestantesMantenimiento(
          { estado: estado, fecha_realizacion: fila.fecha_realizacion },
          new Date()
        ),
      };
    }
  });

  const prestamosResult = await cliente.query(
    `
      WITH prestamos_por_equipo AS (
        SELECT sp.id, sp.equipo_id
        FROM solicitud_prestamo sp
        WHERE sp.equipo_id = ANY($1::int[])

        UNION

        SELECT sp.id, (adicional->>'equipo_id')::int AS equipo_id
        FROM solicitud_prestamo sp
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(sp.formato_payload->'entrega_equipos_adicionales') = 'array'
              THEN sp.formato_payload->'entrega_equipos_adicionales'
            ELSE '[]'::jsonb
          END
        ) adicional
        WHERE adicional->>'tipo_inventario' = 'equipo_arka'
          AND adicional->>'equipo_id' ~ '^[0-9]+$'
          AND (adicional->>'equipo_id')::int = ANY($1::int[])
      )
      SELECT ppe.equipo_id, COUNT(*)::int AS total
      FROM prestamos_por_equipo ppe
      JOIN solicitud_prestamo sp ON sp.id = ppe.id
      WHERE sp.activo = TRUE
        AND sp.estado = ANY($2::text[])
      GROUP BY ppe.equipo_id
    `,
    [equipoIds, ESTADOS_PRESTAMO_COMPUTABLES]
  );

  prestamosResult.rows.forEach(function (fila) {
    const id = Number(fila.equipo_id);
    if (resumen[id]) resumen[id].prestamos_total = Number(fila.total || 0);
  });

  return resumen;
}

router.get('/equipos', async function buscarEquiposHV(req, res) {
  try {
    const params = [];
    const conditions = [];
    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);

    const codigoInventario = sanitizeLikeValue(req.query.codigo_inventario);
    const codigoInterno = sanitizeLikeValue(req.query.codigo_interno);
    const numeroSerie = sanitizeLikeValue(req.query.numero_serie);
    const nombreEquipo = sanitizeLikeValue(req.query.nombre_equipo);
    const marca = sanitizeLikeValue(req.query.marca);
    const referenciaModelo = sanitizeLikeValue(req.query.referencia_modelo);
    const buscar = sanitizeLikeValue(req.query.buscar);

    if (codigoInventario) {
      params.push(`%${codigoInventario}%`);
      conditions.push(`inv.placa ILIKE $${params.length} ESCAPE '\\'`);
    }

    if (codigoInterno) {
      params.push(`%${codigoInterno}%`);
      conditions.push(`ec.codigo ILIKE $${params.length} ESCAPE '\\'`);
    }

    if (numeroSerie) {
      params.push(`%${numeroSerie}%`);
      conditions.push(`inv.serie ILIKE $${params.length} ESCAPE '\\'`);
    }

    if (nombreEquipo) {
      params.push(`%${nombreEquipo}%`);
      conditions.push(
        `(ec.nombre ILIKE $${params.length} ESCAPE '\\' OR inv.nombre_bien ILIKE $${params.length} ESCAPE '\\')`
      );
    }

    if (marca) {
      params.push(`%${marca}%`);
      conditions.push(`hv.marca ILIKE $${params.length} ESCAPE '\\'`);
    }

    if (referenciaModelo) {
      params.push(`%${referenciaModelo}%`);
      conditions.push(`hv.referencia_modelo ILIKE $${params.length} ESCAPE '\\'`);
    }

    if (buscar) {
      params.push(`%${buscar}%`);
      const idx = params.length;
      conditions.push(
        `(ec.codigo ILIKE $${idx} ESCAPE '\\' OR ec.nombre ILIKE $${idx} ESCAPE '\\' OR ` +
          `inv.placa ILIKE $${idx} ESCAPE '\\' OR inv.serie ILIKE $${idx} ESCAPE '\\' OR ` +
          `inv.nombre_bien ILIKE $${idx} ESCAPE '\\' OR hv.marca ILIKE $${idx} ESCAPE '\\' OR ` +
          `hv.referencia_modelo ILIKE $${idx} ESCAPE '\\')`
      );
    }

    if (Array.isArray(accessibleLaboratoryIds)) {
      if (accessibleLaboratoryIds.length === 0) {
        return res.json({ ok: true, data: [] });
      }
      params.push(accessibleLaboratoryIds);
      conditions.push(`inv.laboratorio_ual_id = ANY($${params.length}::int[])`);
    }

    const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

    const sql = `
      SELECT
        ec.id AS equipo_id,
        ec.codigo AS codigo_interno,
        ec.nombre AS nombre_equipo,
        ec.categoria,
        ec.estado AS estado_equipo,
        ec.ubicacion,
        ec.facultad,
        ec.laboratorio,
        inv.placa AS codigo_inventario,
        inv.serie AS numero_serie,
        inv.nombre_bien AS nombre_bien_inventario,
        hv.id AS hoja_vida_id,
        hv.estado AS hoja_vida_estado,
        COALESCE(hv.marca, NULL) AS marca,
        COALESCE(hv.referencia_modelo, NULL) AS referencia_modelo,
        EXISTS (
          SELECT 1 FROM hoja_vida hv2
          WHERE hv2.equipo_id = ec.id AND hv2.activo = TRUE
        ) AS tiene_hoja_vida,
        EXISTS (
          SELECT 1 FROM mantenimiento m
          JOIN hoja_vida hv3 ON hv3.id = m.hoja_vida_id
          WHERE hv3.equipo_id = ec.id AND m.activo = TRUE
        ) AS tiene_mantenimientos
      FROM equipo_catalogo ec
      LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
      LEFT JOIN hoja_vida hv ON hv.equipo_id = ec.id AND hv.activo = TRUE
      WHERE ec.activo = TRUE ${whereClause}
      ORDER BY ec.fecha_creacion DESC NULLS LAST, ec.id DESC
    `;

    const result = await pool.query(sql, params);

    const equipoIds = result.rows.map((row) => Number(row.equipo_id));
    const diasAlerta = await obtenerDiasAlertaVencimiento(pool);
    const resumenPorEquipo = await construirResumenEquipos(pool, equipoIds, diasAlerta);

    const data = result.rows.map((row) => ({
      equipo_id: Number(row.equipo_id),
      codigo_inventario: row.codigo_inventario || null,
      codigo_interno: row.codigo_interno || null,
      numero_serie: row.numero_serie || null,
      nombre_equipo: row.nombre_equipo || row.nombre_bien_inventario || null,
      marca: row.marca || null,
      referencia_modelo: row.referencia_modelo || null,
      categoria: row.categoria || null,
      estado_equipo: row.estado_equipo || null,
      ubicacion: row.ubicacion || null,
      facultad: row.facultad || null,
      laboratorio: row.laboratorio || null,
      hoja_vida_id: row.hoja_vida_id ? Number(row.hoja_vida_id) : null,
      hoja_vida_estado: row.hoja_vida_estado || null,
      tiene_hoja_vida: Boolean(row.tiene_hoja_vida),
      tiene_mantenimientos: Boolean(row.tiene_mantenimientos),
      alerta: resumenPorEquipo[Number(row.equipo_id)]?.alerta || null,
      costo_mantenimiento_acumulado: resumenPorEquipo[Number(row.equipo_id)]?.costo_total || 0,
      prestamos_total: resumenPorEquipo[Number(row.equipo_id)]?.prestamos_total || 0,
    }));

    return res.json({
      ok: true,
      data,
      count: data.length,
      dias_alerta_vencimiento: diasAlerta,
    });
  } catch (error) {
    console.error('[hojas-vida] Error buscando equipos:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible consultar los equipos.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

function aplicarAlcanceLaboratorios(accessibleLaboratoryIds, params, conditions) {
  if (!Array.isArray(accessibleLaboratoryIds)) return true;
  if (accessibleLaboratoryIds.length === 0) {
    conditions.push('1 = 0');
    return false;
  }
  params.push(accessibleLaboratoryIds);
  conditions.push(`inv.laboratorio_ual_id = ANY($${params.length}::int[])`);
  return true;
}

router.get('/reportes/mantenimientos', async function reporteMantenimientosHV(req, res) {
  try {
    const params = [];
    const conditions = [];

    const tipo = String(req.query.tipo_mantenimiento || '')
      .trim()
      .toUpperCase();
    if (tipo) {
      if (!esTipoMantenimientoValido(tipo)) {
        return res
          .status(400)
          .json({ ok: false, message: 'El tipo de mantenimiento no es valido.' });
      }
      params.push(tipo);
      conditions.push(`m.tipo_mantenimiento = $${params.length}`);
    }

    const estado = String(req.query.estado || '')
      .trim()
      .toUpperCase();
    if (estado) {
      if (!esEstadoMantenimientoValido(estado)) {
        return res
          .status(400)
          .json({ ok: false, message: 'El estado del mantenimiento no es valido.' });
      }
      params.push(estado);
      conditions.push(`m.estado = $${params.length}`);
    }

    const equipoId = Number(req.query.equipo_id);
    if (Number.isInteger(equipoId) && equipoId > 0) {
      params.push(equipoId);
      conditions.push(`m.equipo_id = $${params.length}`);
    }

    const fechaDesde = normalizarFechaDiaOpcional(req.query.fecha_desde);
    if (fechaDesde) {
      params.push(fechaDesde);
      conditions.push(`m.fecha_realizacion >= $${params.length}`);
    }

    const fechaHasta = normalizarFechaDiaOpcional(req.query.fecha_hasta);
    if (fechaHasta) {
      params.push(fechaHasta);
      conditions.push(`m.fecha_realizacion <= $${params.length}`);
    }

    const facultad = sanitizeLikeValue(req.query.facultad);
    if (facultad) {
      params.push(`%${facultad}%`);
      conditions.push(`ec.facultad ILIKE $${params.length} ESCAPE '\\'`);
    }

    const laboratorio = sanitizeLikeValue(req.query.laboratorio);
    if (laboratorio) {
      params.push(`%${laboratorio}%`);
      conditions.push(`ec.laboratorio ILIKE $${params.length} ESCAPE '\\'`);
    }

    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    aplicarAlcanceLaboratorios(accessibleLaboratoryIds, params, conditions);

    const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `
        SELECT m.id, m.equipo_id, m.tipo_mantenimiento, m.estado, m.fecha_realizacion, m.costo,
               ec.codigo AS equipo_codigo, ec.nombre AS equipo_nombre,
               ec.laboratorio AS laboratorio, ec.facultad AS facultad
        FROM mantenimiento m
        JOIN equipo_catalogo ec ON ec.id = m.equipo_id
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE m.activo = TRUE AND ec.activo = TRUE ${whereClause}
        ORDER BY m.fecha_realizacion DESC NULLS LAST, m.id DESC
      `,
      params
    );

    const filas = result.rows;
    const porEstado = {};
    CODIGOS_ESTADO_MANTENIMIENTO.forEach(function (codigo) {
      porEstado[codigo] = 0;
    });
    let costoTotal = 0;
    const porEquipoMap = new Map();
    const porLaboratorioMap = new Map();
    const porPeriodoMap = new Map();
    const porTipoMap = new Map();

    filas.forEach(function (fila) {
      const estadoFila = String(fila.estado || '').toUpperCase();
      porEstado[estadoFila] = (porEstado[estadoFila] || 0) + 1;
      const costo = Number(fila.costo || 0);
      costoTotal += costo;

      const eqKey = Number(fila.equipo_id);
      if (!porEquipoMap.has(eqKey)) {
        porEquipoMap.set(eqKey, {
          equipo_id: eqKey,
          equipo_codigo: fila.equipo_codigo,
          equipo_nombre: fila.equipo_nombre,
          laboratorio: fila.laboratorio,
          facultad: fila.facultad,
          total: 0,
          costo: 0,
        });
      }
      const eq = porEquipoMap.get(eqKey);
      eq.total += 1;
      eq.costo += costo;

      const labKey = fila.laboratorio || 'Sin laboratorio';
      if (!porLaboratorioMap.has(labKey)) {
        porLaboratorioMap.set(labKey, {
          laboratorio: labKey,
          facultad: fila.facultad,
          total: 0,
          costo: 0,
        });
      }
      const lab = porLaboratorioMap.get(labKey);
      lab.total += 1;
      lab.costo += costo;

      const periodo = fila.fecha_realizacion
        ? String(fila.fecha_realizacion).slice(0, 7)
        : 'Sin fecha';
      if (!porPeriodoMap.has(periodo)) {
        porPeriodoMap.set(periodo, { periodo: periodo, total: 0, costo: 0 });
      }
      const periodoItem = porPeriodoMap.get(periodo);
      periodoItem.total += 1;
      periodoItem.costo += costo;

      const tipoFila = String(fila.tipo_mantenimiento || '').toUpperCase();
      if (!porTipoMap.has(tipoFila)) {
        porTipoMap.set(tipoFila, {
          tipo: tipoFila,
          etiqueta: etiquetaTipoMantenimiento(tipoFila),
          total: 0,
          costo: 0,
        });
      }
      const tipoItem = porTipoMap.get(tipoFila);
      tipoItem.total += 1;
      tipoItem.costo += costo;
    });

    return res.json({
      ok: true,
      data: {
        resumen: {
          total: filas.length,
          costo_total: costoTotal,
          costo_promedio: filas.length ? costoTotal / filas.length : 0,
          por_estado: porEstado,
        },
        por_equipo: Array.from(porEquipoMap.values()),
        por_laboratorio: Array.from(porLaboratorioMap.values()),
        por_periodo: Array.from(porPeriodoMap.values()),
        por_tipo: Array.from(porTipoMap.values()),
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error generando reporte de mantenimientos:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible generar el reporte de mantenimientos.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

router.get('/reportes/alertas', async function reporteAlertasHV(req, res) {
  try {
    const params = [];
    const conditions = [];
    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    aplicarAlcanceLaboratorios(accessibleLaboratoryIds, params, conditions);
    const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

    const diasAlerta = await obtenerDiasAlertaVencimiento(pool);

    const result = await pool.query(
      `
        SELECT m.id, m.equipo_id, m.tipo_mantenimiento, m.estado, m.fecha_realizacion,
               ec.codigo AS equipo_codigo, ec.nombre AS equipo_nombre,
               ec.laboratorio AS laboratorio, ec.facultad AS facultad
        FROM mantenimiento m
        JOIN equipo_catalogo ec ON ec.id = m.equipo_id
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE m.activo = TRUE AND ec.activo = TRUE
          AND m.estado NOT IN ('CUMPLIDO', 'CANCELADO')
          ${whereClause}
        ORDER BY m.fecha_realizacion ASC NULLS LAST, m.id ASC
      `,
      params
    );

    const filas = [];
    result.rows.forEach(function (fila) {
      const situacion = situacionMantenimiento(
        { estado: fila.estado, fecha_realizacion: fila.fecha_realizacion },
        diasAlerta
      );
      if (situacion.codigo === 'VIGENTE') return;
      filas.push({
        mantenimiento_id: Number(fila.id),
        equipo_id: Number(fila.equipo_id),
        equipo_codigo: fila.equipo_codigo,
        equipo_nombre: fila.equipo_nombre,
        codigo_inventario: fila.equipo_codigo,
        laboratorio: fila.laboratorio,
        facultad: fila.facultad,
        tipo_mantenimiento: fila.tipo_mantenimiento,
        tipo_mantenimiento_etiqueta: etiquetaTipoMantenimiento(fila.tipo_mantenimiento),
        fecha_programada: fila.fecha_realizacion,
        estado: fila.estado,
        estado_etiqueta: etiquetaEstadoMantenimiento(fila.estado),
        situacion: situacion.codigo,
        situacion_etiqueta: situacion.etiqueta,
        situacion_clase: situacion.clase,
        dias_restantes: diasRestantesMantenimiento(
          { estado: fila.estado, fecha_realizacion: fila.fecha_realizacion },
          new Date()
        ),
      });
    });

    const conteoPorSituacion = {};
    filas.forEach(function (fila) {
      conteoPorSituacion[fila.situacion] = (conteoPorSituacion[fila.situacion] || 0) + 1;
    });

    return res.json({
      ok: true,
      data: {
        dias_alerta_vencimiento: diasAlerta,
        total: filas.length,
        por_situacion: conteoPorSituacion,
        alertas: filas,
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error generando reporte de alertas:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible generar el reporte de alertas.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

router.get('/reportes/utilizacion', async function reporteUtilizacionHV(req, res) {
  try {
    const params = [];
    const conditions = [];

    const equipoId = Number(req.query.equipo_id);
    if (Number.isInteger(equipoId) && equipoId > 0) {
      params.push(equipoId);
      conditions.push(`ec.id = $${params.length}`);
    }

    const facultad = sanitizeLikeValue(req.query.facultad);
    if (facultad) {
      params.push(`%${facultad}%`);
      conditions.push(`ec.facultad ILIKE $${params.length} ESCAPE '\\'`);
    }

    const laboratorio = sanitizeLikeValue(req.query.laboratorio);
    if (laboratorio) {
      params.push(`%${laboratorio}%`);
      conditions.push(`ec.laboratorio ILIKE $${params.length} ESCAPE '\\'`);
    }

    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    aplicarAlcanceLaboratorios(accessibleLaboratoryIds, params, conditions);

    const fechaDesde = normalizarFechaDiaOpcional(req.query.fecha_desde);
    const fechaHasta = normalizarFechaDiaOpcional(req.query.fecha_hasta);

    params.push(fechaDesde, fechaHasta);
    const idxDesde = params.length - 1;
    const idxHasta = params.length;
    params.push(ESTADOS_PRESTAMO_COMPUTABLES);
    const idxEstados = params.length;

    const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `
        SELECT ec.id AS equipo_id, ec.codigo, ec.nombre,
               ec.laboratorio AS laboratorio, ec.facultad AS facultad,
               COUNT(sp.id)::int AS prestamos
        FROM equipo_catalogo ec
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        LEFT JOIN solicitud_prestamo sp
          ON (
            sp.equipo_id = ec.id
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(sp.formato_payload->'entrega_equipos_adicionales') = 'array'
                    THEN sp.formato_payload->'entrega_equipos_adicionales'
                  ELSE '[]'::jsonb
                END
              ) adicional
              WHERE adicional->>'tipo_inventario' = 'equipo_arka'
                AND adicional->>'equipo_id' = ec.id::text
            )
          )
         AND sp.activo = TRUE
         AND sp.estado = ANY($${idxEstados}::text[])
         AND ($${idxDesde}::date IS NULL OR sp.fecha_inicio::date >= $${idxDesde}::date)
         AND ($${idxHasta}::date IS NULL OR sp.fecha_inicio::date <= $${idxHasta}::date)
        WHERE ec.activo = TRUE ${whereClause}
        GROUP BY ec.id, ec.codigo, ec.nombre, ec.laboratorio, ec.facultad
        ORDER BY prestamos DESC, ec.nombre ASC
      `,
      params
    );

    const equipos = result.rows.map(function (fila) {
      return {
        equipo_id: Number(fila.equipo_id),
        codigo: fila.codigo,
        nombre: fila.nombre,
        laboratorio: fila.laboratorio,
        facultad: fila.facultad,
        prestamos: Number(fila.prestamos || 0),
      };
    });

    const totalPrestamos = equipos.reduce(function (acc, eq) {
      return acc + eq.prestamos;
    }, 0);

    return res.json({
      ok: true,
      data: {
        resumen: {
          equipos_total: equipos.length,
          prestamos_total: totalPrestamos,
          promedio_prestamos: equipos.length ? totalPrestamos / equipos.length : 0,
          equipos_sin_prestamos: equipos.filter((eq) => eq.prestamos === 0).length,
        },
        mas_utilizados: equipos.slice(0, 10),
        menos_utilizados: equipos.slice(-10).reverse(),
        por_equipo: equipos,
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error generando reporte de utilizacion:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible generar el reporte de utilización.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

async function obtenerOpcionesFiltroDashboardHojasVida(accessibleLaboratoryIds) {
  const params = [];
  let scopeCondition = '';
  if (Array.isArray(accessibleLaboratoryIds)) {
    if (accessibleLaboratoryIds.length === 0) {
      return { faculties: [], dependencies: [] };
    }
    params.push(accessibleLaboratoryIds);
    scopeCondition = `AND u.ual_id = ANY($${params.length}::int[])`;
  }

  const result = await pool.query(
    `
      SELECT u.ual_id AS dependency_id,
             u.nombre AS dependency_name,
             u.facultad_id AS faculty_id,
             f.nombre AS faculty_name
      FROM ual u
      JOIN dependencia_facultad f
        ON f.dependencia_facultad_id = u.facultad_id
       AND f.activo = TRUE
      WHERE u.activo = TRUE ${scopeCondition}
      ORDER BY f.nombre, u.nombre
    `,
    params
  );
  const facultiesById = new Map();
  const dependencies = result.rows
    .map((row) => {
      const facultyId = Number(row.faculty_id);
      const dependencyId = Number(row.dependency_id);
      const facultyName = String(row.faculty_name || '').trim();
      const dependencyName = String(row.dependency_name || '').trim();
      if (
        !Number.isSafeInteger(facultyId) ||
        facultyId <= 0 ||
        !Number.isSafeInteger(dependencyId) ||
        dependencyId <= 0 ||
        !facultyName ||
        !dependencyName
      ) {
        return null;
      }
      facultiesById.set(facultyId, { id: facultyId, nombre: facultyName });
      return { id: dependencyId, nombre: dependencyName, facultad_id: facultyId };
    })
    .filter(Boolean);

  return {
    faculties: Array.from(facultiesById.values()).sort((a, b) =>
      a.nombre.localeCompare(b.nombre, 'es')
    ),
    dependencies,
  };
}

function parseDashboardFilterId(value) {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : NaN;
}

router.get('/dashboard/opciones', async function dashboardHojasVidaFilterOptions(req, res) {
  try {
    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    const opciones = await obtenerOpcionesFiltroDashboardHojasVida(accessibleLaboratoryIds);
    return res.json({ ok: true, data: opciones });
  } catch (error) {
    console.error('[hojas-vida] Error cargando opciones de filtros del dashboard:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible cargar las facultades y dependencias de tu alcance.',
    });
  }
});

router.get('/dashboard', async function dashboardHojasVidaHV(req, res) {
  try {
    const params = [];
    const conditions = [];

    const tipo = String(req.query.tipo_mantenimiento || '')
      .trim()
      .toUpperCase();
    if (tipo) {
      if (!esTipoMantenimientoValido(tipo)) {
        return res
          .status(400)
          .json({ ok: false, message: 'El tipo de mantenimiento no es valido.' });
      }
      params.push(tipo);
      conditions.push(`m.tipo_mantenimiento = $${params.length}`);
    }

    const estado = String(req.query.estado || '')
      .trim()
      .toUpperCase();
    if (estado) {
      if (!esEstadoMantenimientoValido(estado)) {
        return res
          .status(400)
          .json({ ok: false, message: 'El estado del mantenimiento no es valido.' });
      }
      params.push(estado);
      conditions.push(`m.estado = $${params.length}`);
    }

    const fechaDesde = normalizarFechaDiaOpcional(req.query.fecha_desde);
    if (fechaDesde) {
      params.push(fechaDesde);
      conditions.push(`m.fecha_realizacion >= $${params.length}`);
    }

    const fechaHasta = normalizarFechaDiaOpcional(req.query.fecha_hasta);
    if (fechaHasta) {
      params.push(fechaHasta);
      conditions.push(`m.fecha_realizacion <= $${params.length}`);
    }

    const facultad = sanitizeLikeValue(req.query.facultad);
    if (facultad) {
      params.push(`%${facultad}%`);
      conditions.push(`ec.facultad ILIKE $${params.length} ESCAPE '\\'`);
    }

    const laboratorio = sanitizeLikeValue(req.query.laboratorio);
    if (laboratorio) {
      params.push(`%${laboratorio}%`);
      conditions.push(`ec.laboratorio ILIKE $${params.length} ESCAPE '\\'`);
    }

    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    aplicarAlcanceLaboratorios(accessibleLaboratoryIds, params, conditions);
    const facultadId = parseDashboardFilterId(req.query.facultad_id);
    const ualId = parseDashboardFilterId(req.query.ual_id);
    if (Number.isNaN(facultadId) || Number.isNaN(ualId)) {
      return res.status(400).json({
        ok: false,
        message: 'La facultad o dependencia seleccionada no es válida.',
      });
    }

    if (facultadId || ualId) {
      const opciones = await obtenerOpcionesFiltroDashboardHojasVida(accessibleLaboratoryIds);
      const facultadPermitida = facultadId
        ? opciones.faculties.find((item) => item.id === facultadId)
        : null;
      const dependenciaPermitida = ualId
        ? opciones.dependencies.find((item) => item.id === ualId)
        : null;
      if ((facultadId && !facultadPermitida) || (ualId && !dependenciaPermitida)) {
        return res.status(403).json({
          ok: false,
          message: 'La facultad o dependencia seleccionada está fuera de tu alcance.',
        });
      }
      if (facultadId && ualId && dependenciaPermitida.facultad_id !== facultadId) {
        return res.status(400).json({
          ok: false,
          message: 'La dependencia seleccionada no pertenece a la facultad indicada.',
        });
      }
      if (facultadId) {
        params.push(facultadId);
        conditions.push(
          `inv.laboratorio_ual_id IN (SELECT u.ual_id FROM ual u WHERE u.facultad_id = $${params.length} AND u.activo = TRUE)`
        );
      }
      if (ualId) {
        params.push(ualId);
        conditions.push(`inv.laboratorio_ual_id = $${params.length}`);
      }
    }
    const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

    const diasAlerta = await obtenerDiasAlertaVencimiento(pool);

    const mantenimientosResult = await pool.query(
      `
        SELECT m.id, m.equipo_id, m.tipo_mantenimiento, m.estado, m.fecha_realizacion, m.costo,
               ec.codigo AS equipo_codigo, ec.nombre AS equipo_nombre,
               ec.laboratorio AS laboratorio, ec.facultad AS facultad
        FROM mantenimiento m
        JOIN equipo_catalogo ec ON ec.id = m.equipo_id
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE m.activo = TRUE AND ec.activo = TRUE ${whereClause}
        ORDER BY m.fecha_realizacion DESC NULLS LAST, m.id DESC
      `,
      params
    );

    const porEstado = {};
    CODIGOS_ESTADO_MANTENIMIENTO.forEach(function (codigo) {
      porEstado[codigo] = 0;
    });
    const porTipoMap = new Map();
    const porPeriodoMap = new Map();
    const porLaboratorioMap = new Map();
    const porEquipoMap = new Map();
    const porSituacionMap = new Map();
    let costoTotal = 0;

    mantenimientosResult.rows.forEach(function (fila) {
      const estadoFila = String(fila.estado || '').toUpperCase();
      porEstado[estadoFila] = (porEstado[estadoFila] || 0) + 1;
      const costo = Number(fila.costo || 0);
      costoTotal += costo;

      const tipoFila = String(fila.tipo_mantenimiento || '').toUpperCase();
      if (!porTipoMap.has(tipoFila)) {
        porTipoMap.set(tipoFila, {
          tipo: tipoFila,
          etiqueta: etiquetaTipoMantenimiento(tipoFila),
          total: 0,
          costo: 0,
        });
      }
      const tipoItem = porTipoMap.get(tipoFila);
      tipoItem.total += 1;
      tipoItem.costo += costo;

      const periodo = fila.fecha_realizacion
        ? String(fila.fecha_realizacion).slice(0, 7)
        : 'Sin fecha';
      if (!porPeriodoMap.has(periodo)) {
        porPeriodoMap.set(periodo, { periodo: periodo, total: 0, costo: 0 });
      }
      const periodoItem = porPeriodoMap.get(periodo);
      periodoItem.total += 1;
      periodoItem.costo += costo;

      const labKey = fila.laboratorio || 'Sin laboratorio';
      if (!porLaboratorioMap.has(labKey)) {
        porLaboratorioMap.set(labKey, {
          laboratorio: labKey,
          facultad: fila.facultad,
          total: 0,
          costo: 0,
        });
      }
      const labItem = porLaboratorioMap.get(labKey);
      labItem.total += 1;
      labItem.costo += costo;

      const eqKey = Number(fila.equipo_id);
      if (!porEquipoMap.has(eqKey)) {
        porEquipoMap.set(eqKey, {
          equipo_id: eqKey,
          equipo_codigo: fila.equipo_codigo,
          equipo_nombre: fila.equipo_nombre,
          laboratorio: fila.laboratorio,
          facultad: fila.facultad,
          total: 0,
          costo: 0,
        });
      }
      const eqItem = porEquipoMap.get(eqKey);
      eqItem.total += 1;
      eqItem.costo += costo;

      const situacion =
        estadoFila === 'CUMPLIDO' || estadoFila === 'CANCELADO'
          ? null
          : situacionMantenimiento(
              { estado: fila.estado, fecha_realizacion: fila.fecha_realizacion },
              diasAlerta
            );
      if (situacion && situacion.codigo !== 'VIGENTE') {
        const situacionActual = porSituacionMap.get(situacion.codigo);
        porSituacionMap.set(situacion.codigo, {
          situacion: situacion.codigo,
          etiqueta: situacion.etiqueta,
          total: situacionActual ? situacionActual.total + 1 : 1,
        });
      }
    });

    const equipoParams = [];
    const equipoConditions = [];
    if (facultad) {
      equipoParams.push(`%${facultad}%`);
      equipoConditions.push(`ec.facultad ILIKE $${equipoParams.length} ESCAPE '\\'`);
    }
    if (laboratorio) {
      equipoParams.push(`%${laboratorio}%`);
      equipoConditions.push(`ec.laboratorio ILIKE $${equipoParams.length} ESCAPE '\\'`);
    }
    if (facultadId) {
      equipoParams.push(facultadId);
      equipoConditions.push(
        `inv.laboratorio_ual_id IN (SELECT u.ual_id FROM ual u WHERE u.facultad_id = $${equipoParams.length} AND u.activo = TRUE)`
      );
    }
    if (ualId) {
      equipoParams.push(ualId);
      equipoConditions.push(`inv.laboratorio_ual_id = $${equipoParams.length}`);
    }
    if (Array.isArray(accessibleLaboratoryIds)) {
      if (accessibleLaboratoryIds.length === 0) {
        equipoConditions.push('1 = 0');
      } else {
        equipoParams.push(accessibleLaboratoryIds);
        equipoConditions.push(`inv.laboratorio_ual_id = ANY($${equipoParams.length}::int[])`);
      }
    }
    const equipoWhere = equipoConditions.length ? `AND ${equipoConditions.join(' AND ')}` : '';

    const hojasResult = await pool.query(
      `
        SELECT
          COUNT(DISTINCT hv.id) FILTER (WHERE UPPER(hv.estado) = 'ACTIVA')::int AS hojas_activas
        FROM equipo_catalogo ec
        JOIN hoja_vida hv ON hv.equipo_id = ec.id AND hv.activo = TRUE
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE ec.activo = TRUE ${equipoWhere}
      `,
      equipoParams
    );

    const bajasResult = await pool.query(
      `
        SELECT COUNT(*)::int AS total
        FROM hoja_vida_baja b
        JOIN equipo_catalogo ec ON ec.id = b.equipo_id
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE b.activo = TRUE AND UPPER(b.estado) = 'APLICADA' ${equipoWhere}
      `,
      equipoParams
    );

    const equiposResult = await pool.query(
      `
        SELECT
          ec.id AS equipo_id,
          hv.id AS hoja_vida_id,
          hv.estado AS hoja_vida_estado,
          m.id AS mantenimiento_id,
          m.estado AS mantenimiento_estado,
          m.fecha_realizacion AS mantenimiento_fecha
        FROM equipo_catalogo ec
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        LEFT JOIN hoja_vida hv ON hv.equipo_id = ec.id AND hv.activo = TRUE
        LEFT JOIN mantenimiento m ON m.equipo_id = ec.id AND m.activo = TRUE
        WHERE ec.activo = TRUE ${equipoWhere}
        ORDER BY ec.id
      `,
      equipoParams
    );

    const equiposResumen = new Map();
    equiposResult.rows.forEach(function (fila) {
      const equipoId = Number(fila.equipo_id);
      if (!equiposResumen.has(equipoId)) {
        equiposResumen.set(equipoId, {
          tieneHojaVida: false,
          hojaPendiente: false,
          tieneMantenimientoCumplido: false,
          situacion: null,
          severidad: -1,
        });
      }

      const equipo = equiposResumen.get(equipoId);
      if (fila.hoja_vida_id) {
        equipo.tieneHojaVida = true;
        if (String(fila.hoja_vida_estado || '').toUpperCase() === 'PENDIENTE_CONFIRMACION') {
          equipo.hojaPendiente = true;
        }
      }

      if (!fila.mantenimiento_id) return;

      const estadoMantenimiento = String(fila.mantenimiento_estado || '').toUpperCase();
      if (estadoMantenimiento === 'CUMPLIDO') {
        equipo.tieneMantenimientoCumplido = true;
        return;
      }
      if (estadoMantenimiento === 'CANCELADO') return;

      const situacion = situacionMantenimiento(
        { estado: estadoMantenimiento, fecha_realizacion: fila.mantenimiento_fecha },
        diasAlerta
      ).codigo;
      const severidad = SEVERIDAD_SITUACION[situacion] || 0;
      if (severidad > equipo.severidad) {
        equipo.situacion = situacion;
        equipo.severidad = severidad;
      }
    });

    const mantenimientoPorSituacion = {
      VENCIDO: 0,
      PROXIMO_VENCER: 0,
      EN_EJECUCION: 0,
      VIGENTE: 0,
      CUMPLIDO: 0,
      SIN_MANTENIMIENTO: 0,
    };
    let equiposConHojaVida = 0;
    let equiposSinHojaVida = 0;
    let hojasPendientes = 0;
    equiposResumen.forEach(function (equipo) {
      if (equipo.tieneHojaVida) equiposConHojaVida += 1;
      else equiposSinHojaVida += 1;
      if (equipo.hojaPendiente) hojasPendientes += 1;

      const situacion =
        equipo.situacion || (equipo.tieneMantenimientoCumplido ? 'CUMPLIDO' : 'SIN_MANTENIMIENTO');
      mantenimientoPorSituacion[situacion] += 1;
    });

    const hojasRow = hojasResult.rows[0] || {};
    const bajasRow = bajasResult.rows[0] || {};

    return res.json({
      ok: true,
      data: {
        alcance: Array.isArray(accessibleLaboratoryIds) ? 'restringido' : 'global',
        dias_alerta_vencimiento: diasAlerta,
        resumen: {
          equipos_total: equiposResumen.size,
          equipos_con_hoja_vida: equiposConHojaVida,
          equipos_sin_hoja_vida: equiposSinHojaVida,
          hojas_activas: Number(hojasRow.hojas_activas || 0),
          hojas_pendientes: hojasPendientes,
          mantenimientos_total: mantenimientosResult.rows.length,
          mantenimiento_por_situacion: mantenimientoPorSituacion,
          costo_total: costoTotal,
          costo_promedio: mantenimientosResult.rows.length
            ? costoTotal / mantenimientosResult.rows.length
            : 0,
          bajas_aplicadas: Number(bajasRow.total || 0),
        },
        por_estado: CODIGOS_ESTADO_MANTENIMIENTO.map(function (codigo) {
          return {
            estado: codigo,
            etiqueta: etiquetaEstadoMantenimiento(codigo),
            total: porEstado[codigo] || 0,
          };
        }),
        por_tipo: Array.from(porTipoMap.values()),
        por_periodo: Array.from(porPeriodoMap.values()).sort(function (a, b) {
          return String(a.periodo).localeCompare(String(b.periodo));
        }),
        por_laboratorio: Array.from(porLaboratorioMap.values()).sort(function (a, b) {
          return b.total - a.total;
        }),
        top_equipos_costo: Array.from(porEquipoMap.values())
          .sort(function (a, b) {
            return b.costo - a.costo;
          })
          .slice(0, 8),
        alertas_por_situacion: Array.from(porSituacionMap.values()),
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error generando el dashboard:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible generar el dashboard.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

router.get('/programacion', async function programacionMantenimientosHV(req, res) {
  try {
    const diasAlerta = await obtenerDiasAlertaVencimiento(pool);
    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);

    const resumenVacio = {
      total: 0,
      programados: 0,
      en_ejecucion: 0,
      proximos: 0,
      vencidos: 0,
    };

    if (Array.isArray(accessibleLaboratoryIds) && accessibleLaboratoryIds.length === 0) {
      return res.json({
        ok: true,
        data: [],
        resumen: resumenVacio,
        alertas: [],
        dias_alerta_vencimiento: diasAlerta,
      });
    }

    const params = [];
    const conditions = ['m.activo = TRUE', "m.estado IN ('PENDIENTE','EN_EJECUCION')"];

    const equipoId = Number(req.query?.equipo_id);
    if (Number.isInteger(equipoId) && equipoId > 0) {
      params.push(equipoId);
      conditions.push(`m.equipo_id = $${params.length}`);
    }

    const laboratorio = Number(req.query?.laboratorio);
    if (Number.isInteger(laboratorio) && laboratorio > 0) {
      params.push(laboratorio);
      conditions.push(`inv.laboratorio_ual_id = $${params.length}`);
    }

    const buscar = sanitizeLikeValue(req.query?.buscar);
    if (buscar) {
      params.push(`%${buscar}%`);
      const idx = params.length;
      conditions.push(
        `(ec.codigo ILIKE $${idx} ESCAPE '\\' OR ec.nombre ILIKE $${idx} ESCAPE '\\' OR ` +
          `inv.placa ILIKE $${idx} ESCAPE '\\' OR m.item ILIKE $${idx} ESCAPE '\\')`
      );
    }

    const fechaDesde = normalizarFechaDiaOpcional(req.query?.fecha_desde);
    if (fechaDesde) {
      params.push(fechaDesde);
      conditions.push(`m.fecha_realizacion >= $${params.length}::date`);
    }

    const fechaHasta = normalizarFechaDiaOpcional(req.query?.fecha_hasta);
    if (fechaHasta) {
      params.push(fechaHasta);
      conditions.push(`m.fecha_realizacion <= $${params.length}::date`);
    }

    if (Array.isArray(accessibleLaboratoryIds)) {
      params.push(accessibleLaboratoryIds);
      conditions.push(`inv.laboratorio_ual_id = ANY($${params.length}::int[])`);
    }

    const situacionFiltro = String(req.query?.situacion || '')
      .trim()
      .toUpperCase();

    const result = await pool.query(
      `
        SELECT
          m.id AS mantenimiento_id,
          m.equipo_id,
          m.item,
          m.tipo_mantenimiento,
          m.fecha_realizacion,
          m.estado,
          m.responsable,
          m.formato_registro,
          ec.codigo AS codigo_interno,
          ec.nombre AS nombre_equipo,
          ec.laboratorio,
          ec.facultad,
          inv.placa AS codigo_inventario
        FROM mantenimiento m
        JOIN hoja_vida hv ON hv.id = m.hoja_vida_id AND hv.activo = TRUE
        JOIN equipo_catalogo ec ON ec.id = m.equipo_id
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE ${conditions.join(' AND ')}
        ORDER BY m.fecha_realizacion ASC NULLS LAST, m.id ASC
      `,
      params
    );

    const resumen = {
      total: 0,
      programados: 0,
      en_ejecucion: 0,
      proximos: 0,
      vencidos: 0,
    };

    const data = [];
    const alertas = [];

    // Cada item derivado se normaliza con la fecha de referencia para que el
    // indicador de dias restantes sea consistente con el reporte de alertas.
    result.rows.forEach(function (fila) {
      const estado = String(fila.estado || '').toUpperCase();
      const mantenimiento = { estado: estado, fecha_realizacion: fila.fecha_realizacion };
      const situacion = situacionMantenimiento(mantenimiento, diasAlerta);
      const diasRestantes = diasRestantesMantenimiento(mantenimiento, new Date());

      const item = {
        mantenimiento_id: Number(fila.mantenimiento_id),
        equipo_id: Number(fila.equipo_id),
        codigo_interno: fila.codigo_interno || null,
        codigo_inventario: fila.codigo_inventario || null,
        nombre_equipo: fila.nombre_equipo || null,
        laboratorio: fila.laboratorio || null,
        facultad: fila.facultad || null,
        item: fila.item || null,
        tipo_mantenimiento: fila.tipo_mantenimiento || null,
        tipo_mantenimiento_etiqueta: etiquetaTipoMantenimiento(fila.tipo_mantenimiento),
        fecha_programada: fila.fecha_realizacion || null,
        estado: estado,
        estado_etiqueta: etiquetaEstadoMantenimiento(estado),
        responsable: fila.responsable || null,
        formato_registro: fila.formato_registro || null,
        situacion: {
          codigo: situacion.codigo,
          etiqueta: situacion.etiqueta,
          clase: situacion.clase,
        },
        dias_restantes: diasRestantes,
      };

      resumen.total += 1;
      if (estado === 'PENDIENTE') resumen.programados += 1;
      if (estado === 'EN_EJECUCION') resumen.en_ejecucion += 1;
      if (situacion.codigo === 'PROXIMO_VENCER') resumen.proximos += 1;
      if (situacion.codigo === 'VENCIDO') resumen.vencidos += 1;

      if (situacion.codigo === 'PROXIMO_VENCER' || situacion.codigo === 'VENCIDO') {
        alertas.push(item);
      }

      if (!situacionFiltro || situacion.codigo === situacionFiltro) {
        data.push(item);
      }
    });

    return res.json({
      ok: true,
      data,
      resumen,
      alertas,
      dias_alerta_vencimiento: diasAlerta,
    });
  } catch (error) {
    console.error('[hojas-vida] Error consultando la programacion de mantenimientos:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible consultar la programacion de mantenimientos.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

router.post('/programacion', async function programarMantenimientoHV(req, res) {
  try {
    const equipoId = Number(req.body?.equipo_id);
    if (!Number.isInteger(equipoId) || equipoId <= 0) {
      return res.status(400).json({
        ok: false,
        message: 'El identificador del equipo es invalido.',
      });
    }

    const fechaProgramada = normalizarFechaDiaOpcional(req.body?.fecha_realizacion);
    if (!fechaProgramada) {
      return res.status(400).json({
        ok: false,
        message: 'La fecha programada del mantenimiento es obligatoria.',
        details: { campos_faltantes: ['fecha_realizacion'] },
      });
    }

    const hoy = normalizarFechaDiaOpcional(new Date());
    if (hoy && fechaProgramada < hoy) {
      return res.status(400).json({
        ok: false,
        message: 'La fecha programada no puede ser anterior al dia de hoy.',
        details: { campos_faltantes: ['fecha_realizacion'] },
      });
    }

    const normalizado = normalizarDatosMantenimiento({
      ...req.body,
      estado: ESTADO_MANTENIMIENTO_DEFAULT,
    });
    if (normalizado.error) {
      return res.status(400).json({
        ok: false,
        message: normalizado.error.message,
        details: { campos_faltantes: normalizado.error.campos },
      });
    }
    const datos = normalizado.datos;

    const equipoResult = await pool.query(
      `
        SELECT
          ec.id AS equipo_id,
          ec.codigo AS codigo_interno,
          ec.nombre AS nombre_equipo,
          ec.laboratorio,
          ec.facultad,
          inv.placa AS codigo_inventario,
          inv.laboratorio_ual_id AS ual_id
        FROM equipo_catalogo ec
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE ec.id = $1 AND ec.activo = TRUE
      `,
      [equipoId]
    );
    if (equipoResult.rows.length === 0) {
      return res.status(404).json({
        ok: false,
        message: 'El equipo no existe en Inventario.',
      });
    }
    const equipo = equipoResult.rows[0];

    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    if (
      Array.isArray(accessibleLaboratoryIds) &&
      (!equipo.ual_id || !accessibleLaboratoryIds.includes(Number(equipo.ual_id)))
    ) {
      return res.status(403).json({
        ok: false,
        message: 'No tienes acceso al laboratorio del equipo seleccionado.',
      });
    }

    const hvResult = await pool.query(
      `
        SELECT id, equipo_id, estado
        FROM hoja_vida
        WHERE equipo_id = $1 AND activo = TRUE
        ORDER BY id DESC
        LIMIT 1
      `,
      [equipoId]
    );
    if (hvResult.rows.length === 0) {
      return res.status(404).json({
        ok: false,
        message: 'El equipo no tiene una hoja de vida registrada.',
      });
    }
    const hojaVida = hvResult.rows[0];
    if (String(hojaVida.estado || '').toUpperCase() !== 'ACTIVA') {
      return res.status(409).json({
        ok: false,
        message: 'La hoja de vida del equipo aun no ha sido confirmada.',
      });
    }

    const bajaResult = await pool.query(
      `
        SELECT 1
        FROM hoja_vida_baja
        WHERE hoja_vida_id = $1 AND activo = TRUE AND estado = 'APLICADA'
        LIMIT 1
      `,
      [hojaVida.id]
    );
    if (bajaResult.rows.length > 0) {
      return res.status(409).json({
        ok: false,
        message: 'El equipo esta dado de baja; no se pueden programar mantenimientos.',
      });
    }

    const usuario = req.session?.user?.id || null;

    const cliente = await pool.connect();
    let mantenimientoId;
    try {
      await cliente.query('BEGIN');

      const insertResult = await cliente.query(
        `
          INSERT INTO mantenimiento (
            hoja_vida_id, equipo_id, item, formato_registro, tipo_mantenimiento, fecha_realizacion,
            datos_empresa_contratada, tiempo_garantia, especificaciones_mantenimiento, responsable,
            observaciones_repuestos, costo, estado, usuario_creacion
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10,
            $11, $12, $13, $14
          )
          RETURNING id, estado
        `,
        [
          hojaVida.id,
          equipoId,
          datos.item,
          datos.formato_registro,
          datos.tipo_mantenimiento,
          fechaProgramada,
          datos.datos_empresa_contratada,
          datos.tiempo_garantia,
          datos.especificaciones_mantenimiento,
          datos.responsable,
          datos.observaciones_repuestos,
          datos.costo,
          ESTADO_MANTENIMIENTO_DEFAULT,
          usuario,
        ]
      );

      mantenimientoId = Number(insertResult.rows[0].id);

      await registrarEventoHistorial(
        cliente,
        hojaVida.id,
        equipoId,
        `Mantenimiento programado (${etiquetaTipoMantenimiento(datos.tipo_mantenimiento)}): "${datos.item}" para ${fechaProgramada}.`,
        usuario,
        { referenciaTipo: 'MANTENIMIENTO', referenciaId: mantenimientoId }
      );

      await cliente.query('COMMIT');
    } catch (txError) {
      await cliente.query('ROLLBACK');
      throw txError;
    } finally {
      cliente.release();
    }

    await notificarMantenimientoProgramado({
      equipo: equipo,
      usuario: usuario,
      mantenimiento: {
        id: mantenimientoId,
        tipo_mantenimiento: datos.tipo_mantenimiento,
        fecha_realizacion: fechaProgramada,
        item: datos.item,
        responsable: datos.responsable,
      },
    });

    return res.status(201).json({
      ok: true,
      message: 'Mantenimiento programado correctamente.',
      data: {
        mantenimiento_id: mantenimientoId,
        hoja_vida_id: Number(hojaVida.id),
        equipo_id: equipoId,
        estado: ESTADO_MANTENIMIENTO_DEFAULT,
        fecha_programada: fechaProgramada,
        listado_url: `/milab/inventarios/hojas-vida/${equipoId}/mantenimientos`,
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error programando mantenimiento:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible programar el mantenimiento.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

router.get('/:equipoId/resumen', async function resumenEquipoHV(req, res) {
  try {
    const equipoId = Number(req.params?.equipoId);
    if (!Number.isInteger(equipoId) || equipoId <= 0) {
      return res.status(400).json({
        ok: false,
        message: 'El identificador del equipo es invalido.',
      });
    }

    const acceso = await pool.query(
      `
        SELECT ec.id, inv.laboratorio_ual_id AS ual_id
        FROM equipo_catalogo ec
        LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
        WHERE ec.id = $1 AND ec.activo = TRUE
      `,
      [equipoId]
    );
    if (acceso.rows.length === 0) {
      return res.status(404).json({
        ok: false,
        message: 'El equipo no existe en Inventario.',
      });
    }
    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    if (
      Array.isArray(accessibleLaboratoryIds) &&
      (!acceso.rows[0].ual_id || !accessibleLaboratoryIds.includes(Number(acceso.rows[0].ual_id)))
    ) {
      return res.status(403).json({
        ok: false,
        message: 'No tienes acceso al laboratorio seleccionado.',
      });
    }

    const diasAlerta = await obtenerDiasAlertaVencimiento(pool);
    const fechaDesde = normalizarFechaDiaOpcional(req.query.fecha_desde);
    const fechaHasta = normalizarFechaDiaOpcional(req.query.fecha_hasta);

    const mantenimientosResult = await pool.query(
      `
        SELECT id, tipo_mantenimiento, estado, fecha_realizacion, costo
        FROM mantenimiento
        WHERE equipo_id = $1 AND activo = TRUE
        ORDER BY fecha_realizacion DESC NULLS LAST, id DESC
      `,
      [equipoId]
    );

    const porEstado = {};
    CODIGOS_ESTADO_MANTENIMIENTO.forEach(function (codigo) {
      porEstado[codigo] = 0;
    });
    let costoTotal = 0;
    const porTipoMap = new Map();
    const porPeriodoMap = new Map();
    let alerta = null;

    mantenimientosResult.rows.forEach(function (fila) {
      const estado = String(fila.estado || '').toUpperCase();
      porEstado[estado] = (porEstado[estado] || 0) + 1;
      const costo = Number(fila.costo || 0);
      costoTotal += costo;

      const tipo = String(fila.tipo_mantenimiento || '').toUpperCase();
      if (!porTipoMap.has(tipo)) {
        porTipoMap.set(tipo, {
          tipo: tipo,
          etiqueta: etiquetaTipoMantenimiento(tipo),
          total: 0,
          costo: 0,
        });
      }
      const tipoItem = porTipoMap.get(tipo);
      tipoItem.total += 1;
      tipoItem.costo += costo;

      const periodo = fila.fecha_realizacion
        ? String(fila.fecha_realizacion).slice(0, 7)
        : 'Sin fecha';
      if (!porPeriodoMap.has(periodo)) {
        porPeriodoMap.set(periodo, { periodo: periodo, total: 0, costo: 0 });
      }
      const periodoItem = porPeriodoMap.get(periodo);
      periodoItem.total += 1;
      periodoItem.costo += costo;

      if (estado === 'CUMPLIDO' || estado === 'CANCELADO') return;
      const situacion = situacionMantenimiento(
        { estado: estado, fecha_realizacion: fila.fecha_realizacion },
        diasAlerta
      );
      const severidad = SEVERIDAD_SITUACION[situacion.codigo] || 0;
      if (!alerta || severidad > (SEVERIDAD_SITUACION[alerta.codigo] || 0)) {
        alerta = {
          codigo: situacion.codigo,
          etiqueta: situacion.etiqueta,
          clase: situacion.clase,
          dias_restantes: diasRestantesMantenimiento(
            { estado: estado, fecha_realizacion: fila.fecha_realizacion },
            new Date()
          ),
        };
      }
    });

    const prestamosResult = await pool.query(
      `
        SELECT COUNT(*)::int AS total
        FROM solicitud_prestamo sp
        WHERE sp.activo = TRUE
          AND sp.estado = ANY($2::text[])
          AND ($3::date IS NULL OR sp.fecha_inicio::date >= $3::date)
          AND ($4::date IS NULL OR sp.fecha_inicio::date <= $4::date)
          AND (
            sp.equipo_id = $1
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(sp.formato_payload->'entrega_equipos_adicionales') = 'array'
                    THEN sp.formato_payload->'entrega_equipos_adicionales'
                  ELSE '[]'::jsonb
                END
              ) adicional
              WHERE adicional->>'tipo_inventario' = 'equipo_arka'
                AND adicional->>'equipo_id' = $1::text
            )
          )
      `,
      [equipoId, ESTADOS_PRESTAMO_COMPUTABLES, fechaDesde, fechaHasta]
    );
    const prestamosTotal = Number(prestamosResult.rows[0]?.total || 0);

    return res.json({
      ok: true,
      data: {
        equipo_id: equipoId,
        dias_alerta_vencimiento: diasAlerta,
        alerta: alerta,
        mantenimientos: {
          total: mantenimientosResult.rows.length,
          por_estado: porEstado,
          costo_total: costoTotal,
          por_tipo: Array.from(porTipoMap.values()),
          por_periodo: Array.from(porPeriodoMap.values()),
        },
        prestamos: {
          total: prestamosTotal,
          fecha_desde: fechaDesde || null,
          fecha_hasta: fechaHasta || null,
        },
        relacion: {
          prestamos: prestamosTotal,
          mantenimientos: mantenimientosResult.rows.length,
          costo_mantenimiento: costoTotal,
        },
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error generando resumen del equipo:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible generar el resumen del equipo.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

router.post('/', async function validarUnicidadHV(req, res) {
  try {
    const equipoId = Number(req.body?.equipo_id);

    if (!Number.isInteger(equipoId) || equipoId <= 0) {
      return res.status(400).json({
        ok: false,
        message: 'El identificador del equipo es invalido.',
      });
    }

    const existencia = await pool.query(
      `
        SELECT COUNT(*)::int AS total
        FROM hoja_vida
        WHERE equipo_id = $1 AND activo = TRUE
      `,
      [equipoId]
    );

    const total = Number(existencia.rows[0]?.total || 0);

    if (total > 0) {
      return res.status(409).json({
        ok: false,
        message: 'El equipo ya tiene una hoja de vida registrada.',
        details: { equipo_id: equipoId, hojas_vida_existentes: total },
      });
    }

    return res.status(200).json({
      ok: true,
      message: 'El equipo no tiene hoja de vida. Creacion real en proxima HU.',
      data: { equipo_id: equipoId, puede_crear: true },
    });
  } catch (error) {
    console.error('[hojas-vida] Error validando unicidad HV:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible validar la hoja de vida del equipo.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

/**
 * Determina el tipo de documento según la extensión del archivo.
 */
function determinarTipoDocumento(originalname) {
  const ext = (path.extname(originalname || '') || '').toLowerCase();
  if (ext === '.pdf') return 'PDF_ORIGEN';
  if (ext === '.xlsx' || ext === '.xls') return 'EXCEL_ORIGEN';
  return null;
}

/**
 * POST /:equipoId/cargar
 * Carga un archivo Excel/PDF y crea una hoja de vida en estado
 * PENDIENTE_CONFIRMACION con los campos extraídos del formato SIGUD.
 */
router.post(
  '/:equipoId/cargar',
  uploadCarga.single('archivo'),
  async function cargarHojaVida(req, res) {
    try {
      const equipoId = Number(req.params?.equipoId);
      if (!Number.isInteger(equipoId) || equipoId <= 0) {
        return res.status(400).json({
          ok: false,
          message: 'El identificador del equipo es invalido.',
        });
      }

      if (!req.file) {
        return res.status(400).json({
          ok: false,
          message: 'No se recibió ningún archivo.',
        });
      }

      const equipoResult = await pool.query(
        `
          SELECT
            ec.id,
            ec.codigo,
            ec.nombre,
            ec.estado,
            ec.ubicacion,
            ec.facultad,
            ec.laboratorio,
            inv.placa AS codigo_inventario,
            inv.serie AS numero_serie,
            inv.nombre_bien,
            inv.laboratorio_ual_id AS ual_id
          FROM equipo_catalogo ec
          LEFT JOIN inventario inv ON inv.id = ec.inventario_id AND inv.activo = TRUE
          WHERE ec.id = $1 AND ec.activo = TRUE
        `,
        [equipoId]
      );

      if (equipoResult.rows.length === 0) {
        return res.status(404).json({
          ok: false,
          message: 'El equipo no existe en Inventario.',
        });
      }

      const equipo = equipoResult.rows[0];
      const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
      if (
        Array.isArray(accessibleLaboratoryIds) &&
        (!equipo.ual_id || !accessibleLaboratoryIds.includes(Number(equipo.ual_id)))
      ) {
        return res.status(403).json({
          ok: false,
          message: 'No tienes acceso al laboratorio seleccionado.',
        });
      }

      const hvExistente = await pool.query(
        `
          SELECT id, estado
          FROM hoja_vida
          WHERE equipo_id = $1 AND activo = TRUE
          ORDER BY id DESC
          LIMIT 1
        `,
        [equipoId]
      );

      if (hvExistente.rows.length > 0) {
        const hv = hvExistente.rows[0];
        return res.status(409).json({
          ok: false,
          message:
            hv.estado === 'PENDIENTE_CONFIRMACION'
              ? 'El equipo ya tiene una hoja de vida pendiente de confirmación.'
              : 'El equipo ya tiene una hoja de vida registrada.',
          details: {
            hoja_vida_id: Number(hv.id),
            estado: hv.estado,
            view_url: `/milab/inventarios/hojas-vida/${equipoId}`,
            edit_url: `/milab/inventarios/hojas-vida/${equipoId}/editar`,
          },
        });
      }

      const file = req.file;
      const tipoDocumento = determinarTipoDocumento(file.originalname);

      if (!tipoDocumento) {
        return res.status(400).json({
          ok: false,
          message: 'Formato de archivo no soportado. Solo se aceptan .xlsx, .xls o .pdf.',
        });
      }

      if (file.size === 0) {
        return res.status(400).json({
          ok: false,
          message: 'El archivo está vacío.',
        });
      }

      if (file.size > HV_CARGA_MAX_BYTES) {
        return res.status(413).json({
          ok: false,
          message: `El archivo excede el tamaño máximo permitido (${Math.round(
            HV_CARGA_MAX_BYTES / (1024 * 1024)
          )} MB).`,
        });
      }

      let camposExtraidos = {};
      let camposReconocidos = [];
      let camposNoReconocidos = [];
      let advertenciaEstructura = null;

      if (tipoDocumento === 'EXCEL_ORIGEN') {
        const buf = file.buffer;
        const esXlsx = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b; // PK
        const esXls =
          buf.length >= 8 &&
          buf[0] === 0xd0 &&
          buf[1] === 0xcf &&
          buf[2] === 0x11 &&
          buf[3] === 0xe0;

        if (!esXlsx && !esXls) {
          return res.status(400).json({
            ok: false,
            message:
              'El archivo no tiene la estructura esperada de un Excel. Verifica que no esté corrupto.',
          });
        }

        if (esXls) {
          advertenciaEstructura =
            'El formato .xls no se puede parsear automáticamente. Se conservará el archivo como evidencia, pero deberás ingresar los campos manualmente.';
        } else {
          try {
            const resultado = await parseSigudExcel(file.buffer);
            camposExtraidos = resultado.campos_extraidos;
            camposReconocidos = resultado.campos_reconocidos;
            camposNoReconocidos = resultado.campos_no_reconocidos;
          } catch (err) {
            return res.status(400).json({
              ok: false,
              message: 'No se pudo leer el archivo Excel. Verifica que no esté corrupto.',
              details:
                process.env.NODE_ENV === 'production' ? undefined : String(err && err.message),
            });
          }
        }
      } else {
        // PDF: validar cabecera %PDF-
        const cabecera = file.buffer.slice(0, 5).toString('ascii');
        if (cabecera !== '%PDF-') {
          return res.status(400).json({
            ok: false,
            message: 'El archivo PDF está dañado o no es válido. Verifica que sea un PDF real.',
          });
        }
        advertenciaEstructura =
          'Los PDFs no se pueden parsear automáticamente. Se conservará el archivo como evidencia, pero deberás ingresar los campos manualmente.';
      }

      const cliente = await pool.connect();
      try {
        await cliente.query('BEGIN');

        const insertHV = await cliente.query(
          `
            INSERT INTO hoja_vida (
              equipo_id, dependencia, ubicacion, nombre_equipo, marca,
              numero_serie, codigo_inventario, codigo_interno,
              fecha_adquisicion, anio, cantidad, responsable, supervisor,
              funcion, tipo_uso, descripcion_fisica, especificaciones_tecnicas,
              instrucciones_uso, condiciones_seguridad, protocolo_limpieza,
              foto_descripcion, estado, usuario_creacion
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $8,
              $9, $10, $11, $12, $13,
              $14, $15, $16, $17,
              $18, $19, $20, $21,
              $22, $23
            )
            RETURNING id, estado
          `,
          [
            equipoId,
            camposExtraidos.dependencia || equipo.facultad || null,
            camposExtraidos.ubicacion || equipo.ubicacion || equipo.laboratorio || null,
            camposExtraidos.nombre_equipo || equipo.nombre || equipo.nombre_bien || null,
            camposExtraidos.marca || null,
            camposExtraidos.numero_serie || equipo.numero_serie || null,
            camposExtraidos.codigo_inventario || equipo.codigo_inventario || null,
            equipo.codigo || null,
            camposExtraidos.fecha_adquisicion || null,
            camposExtraidos.anio || null,
            camposExtraidos.cantidad || null,
            camposExtraidos.responsable || null,
            camposExtraidos.supervisor || null,
            camposExtraidos.funcion || null,
            normalizarTipoUso(camposExtraidos.tipo_uso),
            camposExtraidos.descripcion_fisica || null,
            camposExtraidos.especificaciones_tecnicas || null,
            camposExtraidos.instrucciones_uso || null,
            camposExtraidos.condiciones_seguridad || null,
            camposExtraidos.protocolo_limpieza || null,
            camposExtraidos.foto_descripcion || null,
            'PENDIENTE_CONFIRMACION',
            req.session?.user?.id || null,
          ]
        );

        const hojaVidaId = Number(insertHV.rows[0].id);

        const documentoInsert = await cliente.query(
          `
            INSERT INTO hoja_vida_documento (
              hoja_vida_id, tipo_documento, nombre_archivo, tipo_mime, archivo,
              fecha_carga, usuario_carga
            ) VALUES ($1, $2, $3, $4, $5, NOW(), $6)
            RETURNING id
          `,
          [
            hojaVidaId,
            tipoDocumento,
            file.originalname,
            file.mimetype,
            file.buffer,
            req.session?.user?.id || null,
          ]
        );

        await registrarEventoHistorial(
          cliente,
          hojaVidaId,
          equipoId,
          `Hoja de vida creada a partir de la carga del archivo "${file.originalname}" (estado: Pendiente de confirmación).`,
          req.session?.user?.id || null,
          {
            tipoEvento: 'CREACION',
            referenciaTipo: 'DOCUMENTO',
            referenciaId: documentoInsert.rows[0].id,
          }
        );

        await cliente.query('COMMIT');

        return res.status(201).json({
          ok: true,
          message: 'Archivo cargado. Hoja de vida creada en estado Pendiente de confirmación.',
          data: {
            hoja_vida_id: hojaVidaId,
            estado: insertHV.rows[0].estado,
            tipo_documento: tipoDocumento,
            campos_extraidos: camposExtraidos,
            campos_reconocidos: camposReconocidos,
            campos_no_reconocidos: camposNoReconocidos,
            advertencia_estructura: advertenciaEstructura,
            confirmar_url: `/milab/inventarios/hojas-vida/${hojaVidaId}/confirmar`,
          },
        });
      } catch (txError) {
        await cliente.query('ROLLBACK');
        throw txError;
      } finally {
        cliente.release();
      }
    } catch (error) {
      // Errores de multer (tamaño, tipo)
      if (error && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          ok: false,
          message: `El archivo excede el tamaño máximo permitido (${Math.round(
            HV_CARGA_MAX_BYTES / (1024 * 1024)
          )} MB).`,
        });
      }
      if (error && error.message && error.message.includes('Tipo de archivo inválido')) {
        return res.status(400).json({
          ok: false,
          message: error.message,
        });
      }
      console.error('[hojas-vida] Error cargando hoja de vida:', error);
      return res.status(500).json({
        ok: false,
        message: 'No fue posible cargar la hoja de vida.',
        details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
      });
    }
  }
);

router.post(
  '/:hojaVidaId/confirmar',
  uploadFoto.single('foto'),
  async function confirmarHojaVida(req, res) {
    try {
      const hojaVidaId = Number(req.params?.hojaVidaId);
      if (!Number.isInteger(hojaVidaId) || hojaVidaId <= 0) {
        return res.status(400).json({
          ok: false,
          message: 'El identificador de la hoja de vida es invalido.',
        });
      }

      const hvResult = await pool.query(
        `
          SELECT *
          FROM hoja_vida
          WHERE id = $1 AND activo = TRUE
        `,
        [hojaVidaId]
      );

      if (hvResult.rows.length === 0) {
        return res.status(404).json({
          ok: false,
          message: 'La hoja de vida no existe.',
        });
      }

      const hvActual = hvResult.rows[0];

      if (hvActual.estado === 'ACTIVA') {
        return res.status(409).json({
          ok: false,
          message: 'La hoja de vida ya está confirmada.',
          details: { hoja_vida_id: hojaVidaId, estado: hvActual.estado },
        });
      }

      const datos = normalizarCamposHojaVida(req.body || {});

      // Validar campos obligatorios definidos en la parametrizacion
      const configResult = await pool.query(
        `
          SELECT nombre_campo
          FROM hoja_vida_config_campos
          WHERE activo = TRUE AND obligatorio = TRUE
        `
      );

      const faltantes = [];
      configResult.rows.forEach(function (row) {
        const campo = row.nombre_campo;
        const valor = Object.prototype.hasOwnProperty.call(datos, campo)
          ? datos[campo]
          : hvActual[campo];
        if (valor == null || String(valor).trim() === '') {
          faltantes.push(campo);
        }
      });

      if (faltantes.length > 0) {
        return res.status(400).json({
          ok: false,
          message: 'Faltan campos obligatorios para confirmar la hoja de vida.',
          details: { campos_faltantes: faltantes },
        });
      }

      const usuario = req.session?.user?.id || null;
      const equipoId = Number(hvActual.equipo_id);

      const cliente = await pool.connect();
      try {
        await cliente.query('BEGIN');

        const setParts = [];
        const values = [];
        let idx = 1;
        Object.keys(datos).forEach(function (campo) {
          setParts.push(`${campo} = $${idx++}`);
          values.push(datos[campo]);
        });
        setParts.push("estado = 'ACTIVA'");
        setParts.push('fecha_modificacion = CURRENT_TIMESTAMP');
        setParts.push(`usuario_modificacion = $${idx++}`);
        values.push(usuario);
        values.push(hojaVidaId);

        const updateResult = await cliente.query(
          `
            UPDATE hoja_vida
            SET ${setParts.join(', ')}
            WHERE id = $${idx}
            RETURNING id, estado
          `,
          values
        );

        if (req.file) {
          const fotoInsert = await cliente.query(
            `
              INSERT INTO hoja_vida_documento (
                hoja_vida_id, tipo_documento, nombre_archivo, tipo_mime, archivo,
                fecha_carga, usuario_carga
              ) VALUES ($1, 'FOTOGRAFIA_EQUIPO', $2, $3, $4, NOW(), $5)
              RETURNING id
            `,
            [hojaVidaId, req.file.originalname, req.file.mimetype, req.file.buffer, usuario]
          );

          await cliente.query(
            `
              INSERT INTO hoja_vida_historial (
                hoja_vida_id, equipo_id, tipo_evento, campo_modificado,
                valor_anterior, valor_nuevo, descripcion, usuario, usuario_creacion,
                referencia_tipo, referencia_id
              ) VALUES ($1, $2, 'FOTOGRAFIA', 'fotografia', $3, $4, $5, $6, $6, 'DOCUMENTO', $7)
            `,
            [
              hojaVidaId,
              equipoId,
              'Sin fotografia',
              req.file.originalname,
              'Carga de la fotografía del equipo durante la confirmación de la hoja de vida.',
              usuario,
              fotoInsert.rows[0].id,
            ]
          );
        }

        await cliente.query(
          `
            INSERT INTO hoja_vida_historial (
              hoja_vida_id, equipo_id, tipo_evento, campo_modificado,
              valor_anterior, valor_nuevo, descripcion, usuario
            ) VALUES ($1, $2, 'CONFIRMACION', 'estado', $3, 'ACTIVA', $4, $5)
          `,
          [
            hojaVidaId,
            equipoId,
            hvActual.estado,
            'Confirmación de la hoja de vida (creación oficial).',
            usuario,
          ]
        );

        await cliente.query('COMMIT');

        return res.status(200).json({
          ok: true,
          message: 'Hoja de vida confirmada correctamente.',
          data: {
            hoja_vida_id: Number(updateResult.rows[0].id),
            estado: updateResult.rows[0].estado,
            tiene_fotografia: Boolean(req.file),
            view_url: `/milab/inventarios/hojas-vida/${equipoId}`,
          },
        });
      } catch (txError) {
        await cliente.query('ROLLBACK');
        throw txError;
      } finally {
        cliente.release();
      }
    } catch (error) {
      if (error && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          ok: false,
          message: `La fotografía excede el tamaño máximo permitido (${Math.round(
            HV_FOTO_MAX_BYTES / (1024 * 1024)
          )} MB).`,
        });
      }
      if (error && error.message && error.message.includes('La fotografía debe ser')) {
        return res.status(400).json({
          ok: false,
          message: error.message,
        });
      }
      console.error('[hojas-vida] Error confirmando hoja de vida:', error);
      return res.status(500).json({
        ok: false,
        message: 'No fue posible confirmar la hoja de vida.',
        details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
      });
    }
  }
);

/**
 * POST /:hojaVidaId/editar
 * Actualiza los campos de una hoja de vida ACTIVA, reemplaza la fotografia si
 * se envia una nueva y registra un evento EDICION por cada campo modificado
 * (campo, valor anterior y valor nuevo) para mantener la trazabilidad.
 */
router.post(
  '/:hojaVidaId/editar',
  uploadFoto.single('foto'),
  async function editarHojaVida(req, res) {
    try {
      const hojaVidaId = Number(req.params?.hojaVidaId);
      if (!Number.isInteger(hojaVidaId) || hojaVidaId <= 0) {
        return res.status(400).json({
          ok: false,
          message: 'El identificador de la hoja de vida es invalido.',
        });
      }

      const hvResult = await pool.query(
        `
          SELECT *
          FROM hoja_vida
          WHERE id = $1 AND activo = TRUE
        `,
        [hojaVidaId]
      );

      if (hvResult.rows.length === 0) {
        return res.status(404).json({
          ok: false,
          message: 'La hoja de vida no existe.',
        });
      }

      const hvActual = hvResult.rows[0];

      if (hvActual.estado !== 'ACTIVA') {
        return res.status(409).json({
          ok: false,
          message: 'Solo se puede editar una hoja de vida confirmada (estado Activa).',
          details: { hoja_vida_id: hojaVidaId, estado: hvActual.estado },
        });
      }

      const datos = normalizarCamposHojaVida(req.body || {});

      // Validar campos obligatorios definidos en la parametrizacion
      const configResult = await pool.query(
        `
          SELECT nombre_campo
          FROM hoja_vida_config_campos
          WHERE activo = TRUE AND obligatorio = TRUE
        `
      );

      const faltantes = [];
      configResult.rows.forEach(function (row) {
        const campo = row.nombre_campo;
        const valor = Object.prototype.hasOwnProperty.call(datos, campo)
          ? datos[campo]
          : hvActual[campo];
        if (valor == null || String(valor).trim() === '') {
          faltantes.push(campo);
        }
      });

      if (faltantes.length > 0) {
        return res.status(400).json({
          ok: false,
          message: 'Faltan campos obligatorios para guardar la hoja de vida.',
          details: { campos_faltantes: faltantes },
        });
      }

      const fotoResult = await pool.query(
        `
          SELECT id, nombre_archivo
          FROM hoja_vida_documento
          WHERE hoja_vida_id = $1
            AND tipo_documento = 'FOTOGRAFIA_EQUIPO'
            AND activo = TRUE
          ORDER BY fecha_carga DESC NULLS LAST, id DESC
          LIMIT 1
        `,
        [hojaVidaId]
      );
      const fotoActiva = fotoResult.rows[0] || null;
      const valorEliminarFoto = String(req.body?.eliminar_foto || '')
        .trim()
        .toLowerCase();
      const eliminarFoto =
        (valorEliminarFoto === '1' || valorEliminarFoto === 'true') &&
        !req.file &&
        Boolean(fotoActiva);

      // Detectar cambios reales comparando valor anterior y nuevo
      const cambios = [];
      Object.keys(datos).forEach(function (campo) {
        const definicion = CAMPOS_HOJA_VIDA_POR_NOMBRE.get(campo) || {};
        const anterior = normalizarValorComparacion(hvActual[campo], definicion.tipo);
        const nuevo = normalizarValorComparacion(datos[campo], definicion.tipo);
        if (anterior !== nuevo) {
          cambios.push({ campo, anterior, nuevo });
        }
      });

      const usuario = req.session?.user?.id || null;
      const equipoId = Number(hvActual.equipo_id);
      const tieneCambios = cambios.length > 0 || Boolean(req.file) || eliminarFoto;

      if (!tieneCambios) {
        return res.status(200).json({
          ok: true,
          message: 'No se detectaron cambios en la hoja de vida.',
          data: { hoja_vida_id: hojaVidaId, sin_cambios: true, cambios: [] },
        });
      }

      const cliente = await pool.connect();
      try {
        await cliente.query('BEGIN');

        const setParts = [];
        const values = [];
        let idx = 1;
        Object.keys(datos).forEach(function (campo) {
          setParts.push(`${campo} = $${idx++}`);
          values.push(datos[campo]);
        });
        setParts.push('fecha_modificacion = CURRENT_TIMESTAMP');
        setParts.push(`usuario_modificacion = $${idx++}`);
        values.push(usuario);
        values.push(hojaVidaId);

        await cliente.query(
          `
            UPDATE hoja_vida
            SET ${setParts.join(', ')}
            WHERE id = $${idx}
          `,
          values
        );

        if (req.file || eliminarFoto) {
          await cliente.query(
            `
              UPDATE hoja_vida_documento
              SET activo = FALSE,
                  fecha_modificacion = CURRENT_TIMESTAMP,
                  usuario_modificacion = $2
              WHERE hoja_vida_id = $1
                AND tipo_documento = 'FOTOGRAFIA_EQUIPO'
                AND activo = TRUE
            `,
            [hojaVidaId, usuario]
          );
        }

        if (req.file) {
          const fotoInsert = await cliente.query(
            `
              INSERT INTO hoja_vida_documento (
                hoja_vida_id, tipo_documento, nombre_archivo, tipo_mime, archivo,
                fecha_carga, usuario_carga
              ) VALUES ($1, 'FOTOGRAFIA_EQUIPO', $2, $3, $4, NOW(), $5)
              RETURNING id
            `,
            [hojaVidaId, req.file.originalname, req.file.mimetype, req.file.buffer, usuario]
          );

          cambios.push({
            campo: 'fotografia',
            anterior: fotoActiva ? fotoActiva.nombre_archivo : 'Sin fotografia',
            nuevo: req.file.originalname,
            descripcion: 'Actualizacion de la fotografia del equipo.',
            tipoEvento: 'FOTOGRAFIA',
            referenciaTipo: 'DOCUMENTO',
            referenciaId: fotoInsert.rows[0].id,
          });
        } else if (eliminarFoto) {
          cambios.push({
            campo: 'fotografia',
            anterior: fotoActiva ? fotoActiva.nombre_archivo : 'Sin fotografia',
            nuevo: 'Sin fotografia',
            descripcion: 'Eliminacion de la fotografia del equipo.',
            tipoEvento: 'FOTOGRAFIA',
            referenciaTipo: 'DOCUMENTO',
            referenciaId: fotoActiva ? fotoActiva.id : null,
          });
        }

        for (const cambio of cambios) {
          const definicion = CAMPOS_HOJA_VIDA_POR_NOMBRE.get(cambio.campo) || {};
          const etiqueta = definicion.etiqueta || cambio.campo;
          const descripcion =
            cambio.descripcion || `Edición de la hoja de vida: campo "${etiqueta}" actualizado.`;
          await cliente.query(
            `
              INSERT INTO hoja_vida_historial (
                hoja_vida_id, equipo_id, tipo_evento, campo_modificado,
                valor_anterior, valor_nuevo, descripcion, usuario, usuario_creacion,
                referencia_tipo, referencia_id
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10)
            `,
            [
              hojaVidaId,
              equipoId,
              cambio.tipoEvento || 'EDICION',
              cambio.campo,
              cambio.anterior,
              cambio.nuevo,
              descripcion,
              usuario,
              cambio.referenciaTipo || null,
              cambio.referenciaId || null,
            ]
          );
        }

        await cliente.query('COMMIT');

        return res.status(200).json({
          ok: true,
          message: `Hoja de vida actualizada correctamente (${cambios.length} cambio(s)).`,
          data: {
            hoja_vida_id: hojaVidaId,
            cambios: cambios.map((cambio) => cambio.campo),
            total_cambios: cambios.length,
            tiene_fotografia: Boolean(req.file),
            view_url: `/milab/inventarios/hojas-vida/${equipoId}`,
          },
        });
      } catch (txError) {
        await cliente.query('ROLLBACK');
        throw txError;
      } finally {
        cliente.release();
      }
    } catch (error) {
      if (error && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          ok: false,
          message: `La fotografía excede el tamaño máximo permitido (${Math.round(
            HV_FOTO_MAX_BYTES / (1024 * 1024)
          )} MB).`,
        });
      }
      if (error && error.message && error.message.includes('La fotografía debe ser')) {
        return res.status(400).json({
          ok: false,
          message: error.message,
        });
      }
      console.error('[hojas-vida] Error editando hoja de vida:', error);
      return res.status(500).json({
        ok: false,
        message: 'No fue posible actualizar la hoja de vida.',
        details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
      });
    }
  }
);

router.post('/:equipoId/mantenimientos', async function registrarMantenimientoHV(req, res) {
  try {
    const equipoId = Number(req.params?.equipoId);
    if (!Number.isInteger(equipoId) || equipoId <= 0) {
      return res.status(400).json({
        ok: false,
        message: 'El identificador del equipo es invalido.',
      });
    }

    const hvResult = await pool.query(
      `
        SELECT id, equipo_id, estado
        FROM hoja_vida
        WHERE equipo_id = $1 AND activo = TRUE
        ORDER BY id DESC
        LIMIT 1
      `,
      [equipoId]
    );

    if (hvResult.rows.length === 0) {
      return res.status(404).json({
        ok: false,
        message: 'El equipo no tiene una hoja de vida registrada.',
      });
    }

    const hojaVida = hvResult.rows[0];
    const normalizado = normalizarDatosMantenimiento(req.body || {});
    if (normalizado.error) {
      return res.status(400).json({
        ok: false,
        message: normalizado.error.message,
        details: { campos_faltantes: normalizado.error.campos },
      });
    }
    const datos = normalizado.datos;

    const usuario = req.session?.user?.id || null;
    const esCierreDirecto = datos.estado === 'CUMPLIDO';

    const cliente = await pool.connect();
    try {
      await cliente.query('BEGIN');

      const insertResult = await cliente.query(
        `
          INSERT INTO mantenimiento (
            hoja_vida_id, equipo_id, item, formato_registro, tipo_mantenimiento, fecha_realizacion,
            datos_empresa_contratada, tiempo_garantia, especificaciones_mantenimiento,
            responsable, observaciones_repuestos, costo, estado,
            descripcion_falla, responsable_verificar, firma_responsable_verificar,
            firma_proveedor, diligenciado_por, cargo_diligenciado_por,
            sede, area_especifica, descripcion_accion_verificacion,
            registro_mantenimiento, cumple_mantenimiento, justificacion_ausencia_mantenimiento,
            firma_responsable, encargado_elaboracion, descripcion_actividad,
            meses_programados, verificado_por, firma_verificacion, observaciones_generales,
            fecha_cierre, usuario_cierre, usuario_creacion
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9,
            $10, $11, $12, $13,
            $14, $15, $16,
            $17, $18, $19,
            $20, $21, $22,
            $23, $24, $25,
            $26, $27, $28, $29,
            $30, $31, $32, $33, $34, $35
          )
          RETURNING id, estado
        `,
        [
          hojaVida.id,
          equipoId,
          datos.item,
          datos.formato_registro,
          datos.tipo_mantenimiento,
          datos.fecha_realizacion,
          datos.datos_empresa_contratada,
          datos.tiempo_garantia,
          datos.especificaciones_mantenimiento,
          datos.responsable,
          datos.observaciones_repuestos,
          datos.costo,
          datos.estado,
          datos.descripcion_falla,
          datos.responsable_verificar,
          datos.firma_responsable_verificar,
          datos.firma_proveedor,
          datos.diligenciado_por,
          datos.cargo_diligenciado_por,
          datos.sede,
          datos.area_especifica,
          datos.descripcion_accion_verificacion,
          datos.registro_mantenimiento,
          datos.cumple_mantenimiento,
          datos.justificacion_ausencia_mantenimiento,
          datos.firma_responsable,
          datos.encargado_elaboracion,
          datos.descripcion_actividad,
          datos.meses_programados,
          datos.verificado_por,
          datos.firma_verificacion,
          datos.observaciones_generales,
          esCierreDirecto ? new Date() : null,
          esCierreDirecto ? usuario : null,
          usuario,
        ]
      );

      const mantenimientoId = Number(insertResult.rows[0].id);

      await registrarEventoHistorial(
        cliente,
        hojaVida.id,
        equipoId,
        `Mantenimiento ${etiquetaTipoMantenimiento(datos.tipo_mantenimiento)} registrado: "${datos.item}".`,
        usuario,
        { referenciaTipo: 'MANTENIMIENTO', referenciaId: mantenimientoId }
      );

      await sincronizarDisponibilidadEquipo(cliente, equipoId);

      await cliente.query('COMMIT');

      return res.status(201).json({
        ok: true,
        message: 'Mantenimiento registrado correctamente.',
        data: {
          mantenimiento_id: mantenimientoId,
          hoja_vida_id: Number(hojaVida.id),
          estado: insertResult.rows[0].estado,
          costo: datos.costo,
          listado_url: `/milab/inventarios/hojas-vida/${equipoId}/mantenimientos`,
        },
      });
    } catch (txError) {
      await cliente.query('ROLLBACK');
      throw txError;
    } finally {
      cliente.release();
    }
  } catch (error) {
    console.error('[hojas-vida] Error registrando mantenimiento:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible registrar el mantenimiento.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

/**
 * Carga un mantenimiento activo del equipo indicado. Devuelve null cuando no
 * existe o no pertenece al equipo.
 */
async function cargarMantenimientoDeEquipo(cliente, equipoId, mantenimientoId) {
  const result = await cliente.query(
    `
      SELECT m.*
      FROM mantenimiento m
      JOIN hoja_vida hv ON hv.id = m.hoja_vida_id
      WHERE m.id = $1 AND m.equipo_id = $2 AND hv.equipo_id = $2
        AND m.activo = TRUE AND hv.activo = TRUE
      LIMIT 1
    `,
    [mantenimientoId, equipoId]
  );
  return result.rows[0] || null;
}

/**
 * Valida y normaliza los campos editables de un mantenimiento. Devuelve
 * { error } cuando hay un problema de validacion o { datos } con el resultado.
 */
function normalizarDatosMantenimiento(body) {
  const item = normalizarTextoOpcional(body.item);
  if (!item) {
    return {
      error: {
        message: 'El ítem o descripción del mantenimiento es obligatorio.',
        campos: ['item'],
      },
    };
  }

  const tipoMantenimiento = String(body.tipo_mantenimiento || '')
    .trim()
    .toUpperCase();
  if (!esTipoMantenimientoValido(tipoMantenimiento)) {
    return {
      error: {
        message: 'El tipo de mantenimiento no es valido.',
        campos: ['tipo_mantenimiento'],
      },
    };
  }

  const estado = String(body.estado || ESTADO_MANTENIMIENTO_DEFAULT)
    .trim()
    .toUpperCase();
  if (!esEstadoMantenimientoValido(estado)) {
    return {
      error: {
        message: 'El estado del mantenimiento no es valido.',
        campos: ['estado'],
      },
    };
  }

  const fechaRealizacion = normalizarFechaDiaOpcional(body.fecha_realizacion);
  if (normalizarTextoOpcional(body.fecha_realizacion) && !fechaRealizacion) {
    return {
      error: { message: 'La fecha de realización no es válida.', campos: ['fecha_realizacion'] },
    };
  }

  const costo = normalizarCostoOpcional(body.costo);
  if (Number.isNaN(costo)) {
    return {
      error: {
        message: 'El costo del mantenimiento debe ser un valor numérico mayor o igual a cero.',
        campos: ['costo'],
      },
    };
  }

  const formatoRegistro = normalizarTextoOpcional(body.formato_registro);
  if (formatoRegistro && !esFormatoRegistroMantenimientoValido(formatoRegistro)) {
    return {
      error: {
        message: 'El formato del mantenimiento no es valido.',
        campos: ['formato_registro'],
      },
    };
  }

  const registroMantenimiento = normalizarJsonOpcional(body.registro_mantenimiento);
  if (body.registro_mantenimiento && !registroMantenimiento) {
    return {
      error: {
        message: 'El registro mensual del mantenimiento preventivo no es válido.',
        campos: ['registro_mantenimiento'],
      },
    };
  }

  const mesesProgramados = normalizarJsonOpcional(body.meses_programados);
  if (body.meses_programados && !mesesProgramados) {
    return {
      error: {
        message: 'La programación mensual del cronograma no es válida.',
        campos: ['meses_programados'],
      },
    };
  }

  return {
    datos: {
      item,
      formato_registro: formatoRegistro,
      tipo_mantenimiento: tipoMantenimiento,
      estado,
      fecha_realizacion: fechaRealizacion,
      costo,
      datos_empresa_contratada: normalizarTextoOpcional(body.datos_empresa_contratada),
      tiempo_garantia: normalizarTextoOpcional(body.tiempo_garantia),
      especificaciones_mantenimiento: normalizarTextoOpcional(body.especificaciones_mantenimiento),
      responsable: normalizarTextoOpcional(body.responsable),
      observaciones_repuestos: normalizarTextoOpcional(body.observaciones_repuestos),
      descripcion_falla: normalizarTextoOpcional(body.descripcion_falla),
      responsable_verificar: normalizarTextoOpcional(body.responsable_verificar),
      firma_responsable_verificar: normalizarTextoOpcional(body.firma_responsable_verificar),
      firma_proveedor: normalizarTextoOpcional(body.firma_proveedor),
      diligenciado_por: normalizarTextoOpcional(body.diligenciado_por),
      cargo_diligenciado_por: normalizarTextoOpcional(body.cargo_diligenciado_por),
      sede: normalizarTextoOpcional(body.sede),
      area_especifica: normalizarTextoOpcional(body.area_especifica),
      descripcion_accion_verificacion: normalizarTextoOpcional(
        body.descripcion_accion_verificacion
      ),
      registro_mantenimiento: registroMantenimiento,
      cumple_mantenimiento: normalizarBooleanoOpcional(body.cumple_mantenimiento),
      justificacion_ausencia_mantenimiento: normalizarTextoOpcional(
        body.justificacion_ausencia_mantenimiento
      ),
      firma_responsable: normalizarTextoOpcional(body.firma_responsable),
      encargado_elaboracion: normalizarTextoOpcional(body.encargado_elaboracion),
      descripcion_actividad: normalizarTextoOpcional(body.descripcion_actividad),
      meses_programados: mesesProgramados,
      verificado_por: normalizarTextoOpcional(body.verificado_por),
      firma_verificacion: normalizarTextoOpcional(body.firma_verificacion),
      observaciones_generales: normalizarTextoOpcional(body.observaciones_generales),
    },
  };
}

/**
 * PUT /:equipoId/mantenimientos/:mantenimientoId
 * CA04: edicion ordinaria de un mantenimiento mientras este en estado
 * Programado (PENDIENTE) o En ejecucion.
 */
router.put(
  '/:equipoId/mantenimientos/:mantenimientoId',
  async function editarMantenimientoHV(req, res) {
    try {
      const equipoId = Number(req.params?.equipoId);
      const mantenimientoId = Number(req.params?.mantenimientoId);
      if (
        !Number.isInteger(equipoId) ||
        equipoId <= 0 ||
        !Number.isInteger(mantenimientoId) ||
        mantenimientoId <= 0
      ) {
        return res.status(400).json({
          ok: false,
          message: 'Los identificadores del equipo o del mantenimiento son invalidos.',
        });
      }

      const normalizado = normalizarDatosMantenimiento(req.body || {});
      if (normalizado.error) {
        return res.status(400).json({
          ok: false,
          message: normalizado.error.message,
          details: { campos_faltantes: normalizado.error.campos },
        });
      }
      const datos = normalizado.datos;

      const usuario = req.session?.user?.id || null;
      const cliente = await pool.connect();
      try {
        await cliente.query('BEGIN');

        const mantenimiento = await cargarMantenimientoDeEquipo(cliente, equipoId, mantenimientoId);
        if (!mantenimiento) {
          await cliente.query('ROLLBACK');
          return res.status(404).json({
            ok: false,
            message: 'El mantenimiento no existe para el equipo indicado.',
          });
        }

        if (!esEstadoEditableMantenimiento(String(mantenimiento.estado || '').toUpperCase())) {
          await cliente.query('ROLLBACK');
          return res.status(409).json({
            ok: false,
            message:
              'El mantenimiento no puede modificarse porque ya fue cerrado. Solo los mantenimientos Programados o En ejecución admiten edición.',
          });
        }

        const esCierre = datos.estado === 'CUMPLIDO';
        const updateResult = await cliente.query(
          `
            UPDATE mantenimiento
            SET item = $3,
                formato_registro = $4,
                tipo_mantenimiento = $5,
                fecha_realizacion = $6,
                datos_empresa_contratada = $7,
                tiempo_garantia = $8,
                especificaciones_mantenimiento = $9,
                responsable = $10,
                observaciones_repuestos = $11,
                costo = $12,
                estado = $13,
                descripcion_falla = $14,
                responsable_verificar = $15,
                firma_responsable_verificar = $16,
                firma_proveedor = $17,
                diligenciado_por = $18,
                cargo_diligenciado_por = $19,
                sede = $20,
                area_especifica = $21,
                descripcion_accion_verificacion = $22,
                registro_mantenimiento = $23,
                cumple_mantenimiento = $24,
                justificacion_ausencia_mantenimiento = $25,
                firma_responsable = $26,
                encargado_elaboracion = $27,
                descripcion_actividad = $28,
                meses_programados = $29,
                verificado_por = $30,
                firma_verificacion = $31,
                observaciones_generales = $32,
                fecha_cierre = CASE WHEN $33 THEN COALESCE(fecha_cierre, CURRENT_TIMESTAMP) ELSE fecha_cierre END,
                usuario_cierre = CASE WHEN $33 THEN COALESCE(usuario_cierre, $34) ELSE usuario_cierre END,
                usuario_modificacion = $34,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1 AND equipo_id = $2 AND activo = TRUE
            RETURNING id, estado, fecha_cierre, usuario_cierre
          `,
          [
            mantenimientoId,
            equipoId,
            datos.item,
            datos.formato_registro,
            datos.tipo_mantenimiento,
            datos.fecha_realizacion,
            datos.datos_empresa_contratada,
            datos.tiempo_garantia,
            datos.especificaciones_mantenimiento,
            datos.responsable,
            datos.observaciones_repuestos,
            datos.costo,
            datos.estado,
            datos.descripcion_falla,
            datos.responsable_verificar,
            datos.firma_responsable_verificar,
            datos.firma_proveedor,
            datos.diligenciado_por,
            datos.cargo_diligenciado_por,
            datos.sede,
            datos.area_especifica,
            datos.descripcion_accion_verificacion,
            datos.registro_mantenimiento,
            datos.cumple_mantenimiento,
            datos.justificacion_ausencia_mantenimiento,
            datos.firma_responsable,
            datos.encargado_elaboracion,
            datos.descripcion_actividad,
            datos.meses_programados,
            datos.verificado_por,
            datos.firma_verificacion,
            datos.observaciones_generales,
            esCierre,
            usuario,
          ]
        );

        await registrarEventoHistorial(
          cliente,
          mantenimiento.hoja_vida_id,
          equipoId,
          `Mantenimiento #${mantenimientoId} actualizado por ${usuario || 'usuario'}. Estado: ${etiquetaEstadoMantenimiento(datos.estado)}.`,
          usuario,
          { referenciaTipo: 'MANTENIMIENTO', referenciaId: mantenimientoId }
        );

        await sincronizarDisponibilidadEquipo(cliente, equipoId);

        await cliente.query('COMMIT');

        return res.json({
          ok: true,
          message: 'Mantenimiento actualizado correctamente.',
          data: {
            mantenimiento_id: Number(updateResult.rows[0].id),
            estado: updateResult.rows[0].estado,
            fecha_cierre: updateResult.rows[0].fecha_cierre,
            listado_url: `/milab/inventarios/hojas-vida/${equipoId}/mantenimientos`,
          },
        });
      } catch (txError) {
        await cliente.query('ROLLBACK');
        throw txError;
      } finally {
        cliente.release();
      }
    } catch (error) {
      console.error('[hojas-vida] Error editando mantenimiento:', error);
      return res.status(500).json({
        ok: false,
        message: 'No fue posible actualizar el mantenimiento.',
        details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
      });
    }
  }
);

/**
 * POST /:equipoId/mantenimientos/:mantenimientoId/estado
 * CA05: cierre y cambios de estado del mantenimiento (En ejecucion, Cumplido,
 * Vencido, Cancelado). Al cerrar se registra fecha, hora y usuario responsable.
 */
router.post(
  '/:equipoId/mantenimientos/:mantenimientoId/estado',
  async function cambiarEstadoMantenimientoHV(req, res) {
    try {
      const equipoId = Number(req.params?.equipoId);
      const mantenimientoId = Number(req.params?.mantenimientoId);
      if (
        !Number.isInteger(equipoId) ||
        equipoId <= 0 ||
        !Number.isInteger(mantenimientoId) ||
        mantenimientoId <= 0
      ) {
        return res.status(400).json({
          ok: false,
          message: 'Los identificadores del equipo o del mantenimiento son invalidos.',
        });
      }

      const estadoNuevo = String(req.body?.estado || '')
        .trim()
        .toUpperCase();
      if (!esEstadoMantenimientoValido(estadoNuevo)) {
        return res.status(400).json({
          ok: false,
          message: 'El estado del mantenimiento no es valido.',
          details: { campos_faltantes: ['estado'] },
        });
      }

      const usuario = req.session?.user?.id || null;
      const cliente = await pool.connect();
      try {
        await cliente.query('BEGIN');

        const mantenimiento = await cargarMantenimientoDeEquipo(cliente, equipoId, mantenimientoId);
        if (!mantenimiento) {
          await cliente.query('ROLLBACK');
          return res.status(404).json({
            ok: false,
            message: 'El mantenimiento no existe para el equipo indicado.',
          });
        }

        const estadoActual = String(mantenimiento.estado || '').toUpperCase();
        if (estadoActual === estadoNuevo) {
          await cliente.query('ROLLBACK');
          return res.status(409).json({
            ok: false,
            message: `El mantenimiento ya se encuentra en estado ${etiquetaEstadoMantenimiento(estadoNuevo)}.`,
          });
        }
        if (estadoActual === 'CUMPLIDO' || estadoActual === 'CANCELADO') {
          await cliente.query('ROLLBACK');
          return res.status(409).json({
            ok: false,
            message: 'El mantenimiento ya fue cerrado y no admite cambios de estado.',
          });
        }

        const esCierre = estadoNuevo === 'CUMPLIDO';
        const updateResult = await cliente.query(
          `
            UPDATE mantenimiento
            SET estado = $3,
                fecha_cierre = CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE fecha_cierre END,
                usuario_cierre = CASE WHEN $4 THEN $5 ELSE usuario_cierre END,
                usuario_modificacion = $5,
                fecha_modificacion = CURRENT_TIMESTAMP
            WHERE id = $1 AND equipo_id = $2 AND activo = TRUE
            RETURNING id, estado, fecha_cierre, usuario_cierre
          `,
          [mantenimientoId, equipoId, estadoNuevo, esCierre, usuario]
        );

        await registrarEventoHistorial(
          cliente,
          mantenimiento.hoja_vida_id,
          equipoId,
          `Mantenimiento #${mantenimientoId} ${esCierre ? 'cerrado' : 'cambiado'} a estado ${etiquetaEstadoMantenimiento(estadoNuevo)} por ${usuario || 'usuario'}.`,
          usuario,
          { referenciaTipo: 'MANTENIMIENTO', referenciaId: mantenimientoId }
        );

        await sincronizarDisponibilidadEquipo(cliente, equipoId);

        await cliente.query('COMMIT');

        return res.json({
          ok: true,
          message: esCierre
            ? 'Mantenimiento cerrado como Cumplido.'
            : 'Estado del mantenimiento actualizado correctamente.',
          data: {
            mantenimiento_id: Number(updateResult.rows[0].id),
            estado: updateResult.rows[0].estado,
            fecha_cierre: updateResult.rows[0].fecha_cierre,
            usuario_cierre: updateResult.rows[0].usuario_cierre,
            listado_url: `/milab/inventarios/hojas-vida/${equipoId}/mantenimientos`,
          },
        });
      } catch (txError) {
        await cliente.query('ROLLBACK');
        throw txError;
      } finally {
        cliente.release();
      }
    } catch (error) {
      console.error('[hojas-vida] Error cambiando estado del mantenimiento:', error);
      return res.status(500).json({
        ok: false,
        message: 'No fue posible actualizar el estado del mantenimiento.',
        details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
      });
    }
  }
);

/**
 * POST /:hojaVidaId/baja
 * Registra o actualiza la obsolescencia/baja del activo y sincroniza las
 * restricciones operativas derivadas del estado seleccionado.
 */
router.post('/:hojaVidaId/baja', async function registrarBajaHojaVida(req, res) {
  try {
    const hojaVidaId = Number(req.params?.hojaVidaId);
    if (!Number.isInteger(hojaVidaId) || hojaVidaId <= 0) {
      return res.status(400).json({
        ok: false,
        message: 'El identificador de la hoja de vida es invalido.',
      });
    }

    const validacion = normalizarDatosBajaHojaVida(req.body || {});
    if (!validacion.ok) {
      return res.status(400).json({
        ok: false,
        message: validacion.message,
        details: validacion.details,
      });
    }

    const datos = validacion.data;
    const contexto = await cargarHojaVidaContexto(pool, hojaVidaId);
    if (!contexto) {
      return res.status(404).json({
        ok: false,
        message: 'La hoja de vida no existe.',
      });
    }

    const accessibleLaboratoryIds = await getAccessibleHojasVidaLaboratoryIds(req);
    if (
      Array.isArray(accessibleLaboratoryIds) &&
      (!contexto.ual_id || !accessibleLaboratoryIds.includes(Number(contexto.ual_id)))
    ) {
      return res.status(403).json({
        ok: false,
        message: 'No tienes acceso al laboratorio seleccionado.',
      });
    }

    if (contexto.estado !== 'ACTIVA') {
      return res.status(409).json({
        ok: false,
        message: 'Solo se puede gestionar la baja de una hoja de vida confirmada.',
        details: { hoja_vida_id: hojaVidaId, estado: contexto.estado },
      });
    }

    const existente = await cargarBajaHojaVidaActiva(pool, hojaVidaId);
    if (!existente && datos.estado === 'REVERTIDA') {
      return res.status(409).json({
        ok: false,
        message: 'No existe una baja activa previa para marcarla como revertida.',
      });
    }

    if (existente && mismaBajaHojaVida(existente, datos)) {
      return res.status(200).json({
        ok: true,
        message: 'No se detectaron cambios en la gestión de baja.',
        data: {
          hoja_vida_id: hojaVidaId,
          equipo_id: Number(contexto.equipo_id),
          baja_id: Number(existente.id),
          estado: existente.estado,
          view_url: `/milab/inventarios/hojas-vida/${contexto.equipo_id}`,
          gestion_url: `/milab/inventarios/hojas-vida/${contexto.equipo_id}/baja`,
          sin_cambios: true,
        },
      });
    }

    const usuario = req.session?.user?.id || null;
    const cliente = await pool.connect();
    try {
      await cliente.query('BEGIN');

      const contextoTx = await cargarHojaVidaContexto(cliente, hojaVidaId);
      if (!contextoTx) {
        const missingError = new Error('La hoja de vida no existe.');
        missingError.statusCode = 404;
        throw missingError;
      }

      const bajaActual = await cargarBajaHojaVidaActiva(cliente, hojaVidaId, { forUpdate: true });
      if (!bajaActual && datos.estado === 'REVERTIDA') {
        const conflict = new Error(
          'No existe una baja activa previa para marcarla como revertida.'
        );
        conflict.statusCode = 409;
        throw conflict;
      }

      let bajaId;
      if (bajaActual) {
        const updateResult = await cliente.query(
          `
            UPDATE hoja_vida_baja
            SET motivo = $2,
                fecha_baja = $3,
                responsable = $4,
                estado = $5,
                observaciones = $6,
                fecha_modificacion = CURRENT_TIMESTAMP,
                usuario_modificacion = $7
            WHERE id = $1
            RETURNING id, estado
          `,
          [
            bajaActual.id,
            datos.motivo,
            datos.fecha_baja,
            datos.responsable,
            datos.estado,
            datos.observaciones,
            usuario,
          ]
        );
        bajaId = Number(updateResult.rows[0].id);
      } else {
        const insertResult = await cliente.query(
          `
            INSERT INTO hoja_vida_baja (
              hoja_vida_id, equipo_id, motivo, fecha_baja, responsable, estado,
              observaciones, usuario_creacion, usuario_modificacion
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
            RETURNING id, estado
          `,
          [
            hojaVidaId,
            contextoTx.equipo_id,
            datos.motivo,
            datos.fecha_baja,
            datos.responsable,
            datos.estado,
            datos.observaciones,
            usuario,
          ]
        );
        bajaId = Number(insertResult.rows[0].id);
      }

      const efectos = await aplicarRestriccionesBajaHojaVida(
        cliente,
        contextoTx,
        bajaActual?.estado || null,
        datos.estado
      );

      const descripcion = !bajaActual
        ? `Baja registrada con estado ${etiquetaEstadoBajaHojaVida(datos.estado)}. Motivo: ${datos.motivo}. Responsable: ${datos.responsable}.`
        : `Baja actualizada de ${etiquetaEstadoBajaHojaVida(bajaActual.estado)} a ${etiquetaEstadoBajaHojaVida(datos.estado)}. Motivo: ${datos.motivo}. Responsable: ${datos.responsable}.`;

      await cliente.query(
        `
          INSERT INTO hoja_vida_historial (
            hoja_vida_id, equipo_id, tipo_evento, campo_modificado,
            valor_anterior, valor_nuevo, descripcion, usuario, usuario_creacion,
            referencia_tipo, referencia_id
          ) VALUES ($1, $2, 'BAJA', 'estado_baja', $3, $4, $5, $6, $6, 'BAJA', $7)
        `,
        [
          hojaVidaId,
          contextoTx.equipo_id,
          bajaActual?.estado || 'SIN_BAJA',
          datos.estado,
          descripcion,
          usuario,
          bajaId,
        ]
      );

      await cliente.query('COMMIT');

      return res.status(bajaActual ? 200 : 201).json({
        ok: true,
        message: bajaActual
          ? 'La gestión de baja fue actualizada correctamente.'
          : 'La baja fue registrada correctamente.',
        data: {
          hoja_vida_id: hojaVidaId,
          equipo_id: Number(contextoTx.equipo_id),
          baja_id: bajaId,
          estado: datos.estado,
          estado_etiqueta: etiquetaEstadoBajaHojaVida(datos.estado),
          bloquea_prestamo: bloqueaPrestamoPorBaja(datos.estado),
          equipo_estado: efectos.equipoEstado,
          inventario_disponible_prestamo: efectos.inventarioDisponible,
          view_url: `/milab/inventarios/hojas-vida/${contextoTx.equipo_id}`,
          gestion_url: `/milab/inventarios/hojas-vida/${contextoTx.equipo_id}/baja`,
        },
      });
    } catch (txError) {
      await cliente.query('ROLLBACK');
      throw txError;
    } finally {
      cliente.release();
    }
  } catch (error) {
    console.error('[hojas-vida] Error registrando la baja:', error);
    return res.status(error.statusCode || 500).json({
      ok: false,
      message: error.statusCode ? error.message : 'No fue posible registrar la baja.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

/**
 * POST /:hojaVidaId/eventos
 * Registra un evento manual en el historial del ciclo de vida del activo.
 */
router.post('/:hojaVidaId/eventos', async function registrarEventoHojaVida(req, res) {
  try {
    const hojaVidaId = Number(req.params?.hojaVidaId);
    if (!Number.isInteger(hojaVidaId) || hojaVidaId <= 0) {
      return res.status(400).json({
        ok: false,
        message: 'El identificador de la hoja de vida es invalido.',
      });
    }

    const hvResult = await pool.query(
      `
        SELECT id, equipo_id, estado
        FROM hoja_vida
        WHERE id = $1 AND activo = TRUE
      `,
      [hojaVidaId]
    );

    if (hvResult.rows.length === 0) {
      return res.status(404).json({
        ok: false,
        message: 'La hoja de vida no existe.',
      });
    }

    const hojaVida = hvResult.rows[0];
    const body = req.body || {};

    const tipoEvento = String(body.tipo_evento || '')
      .trim()
      .toUpperCase();
    if (!esTipoEventoManual(tipoEvento)) {
      return res.status(400).json({
        ok: false,
        message: 'El tipo de evento no es valido.',
        details: { campos_faltantes: ['tipo_evento'] },
      });
    }

    const descripcion = normalizarTextoOpcional(body.descripcion);
    if (!descripcion) {
      return res.status(400).json({
        ok: false,
        message: 'La descripción del evento es obligatoria.',
        details: { campos_faltantes: ['descripcion'] },
      });
    }

    const fecha = normalizarFechaOpcional(body.fecha);
    if (normalizarTextoOpcional(body.fecha) && !fecha) {
      return res.status(400).json({
        ok: false,
        message: 'La fecha del evento no es válida.',
      });
    }

    const campoModificado = normalizarTextoOpcional(body.campo_modificado);
    const valorAnterior = normalizarTextoOpcional(body.valor_anterior);
    const valorNuevo = normalizarTextoOpcional(body.valor_nuevo);
    const usuario = normalizarTextoOpcional(body.usuario) || req.session?.user?.id || null;

    const insertResult = await pool.query(
      `
        INSERT INTO hoja_vida_historial (
          hoja_vida_id, equipo_id, tipo_evento, campo_modificado,
          valor_anterior, valor_nuevo, descripcion, usuario, fecha, usuario_creacion
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8,
          COALESCE($9::timestamptz, CURRENT_TIMESTAMP), $10
        )
        RETURNING id, tipo_evento, fecha
      `,
      [
        hojaVidaId,
        hojaVida.equipo_id,
        tipoEvento,
        campoModificado,
        valorAnterior,
        valorNuevo,
        descripcion,
        usuario,
        fecha,
        req.session?.user?.id || null,
      ]
    );

    return res.status(201).json({
      ok: true,
      message: 'Evento registrado correctamente.',
      data: {
        evento_id: Number(insertResult.rows[0].id),
        tipo_evento: insertResult.rows[0].tipo_evento,
        fecha: insertResult.rows[0].fecha,
      },
    });
  } catch (error) {
    console.error('[hojas-vida] Error registrando evento:', error);
    return res.status(500).json({
      ok: false,
      message: 'No fue posible registrar el evento.',
      details: process.env.NODE_ENV === 'production' ? undefined : String(error && error.message),
    });
  }
});

module.exports = router;
