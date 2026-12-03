CREATE SCHEMA IF NOT EXISTS milab;

BEGIN;

DO $$
DECLARE
    schema_owner TEXT;
    target_schema TEXT;
BEGIN
    SELECT pg_get_userbyid(nspowner)
    INTO schema_owner
    FROM pg_namespace
    WHERE nspname = 'milab';

    schema_owner := COALESCE(schema_owner, current_user);

    FOREACH target_schema IN ARRAY ARRAY[
        'core', 'inventarios', 'prestamos', 'capacitacion', 'certificados',
        'encuentros', 'hojas_vida', 'sanciones', 'auditoria'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_namespace WHERE nspname = target_schema
        ) THEN
            EXECUTE format('CREATE SCHEMA %I AUTHORIZATION %I', target_schema, schema_owner);
        END IF;
    END LOOP;
END
$$;

SET search_path TO core, inventarios, prestamos, capacitacion, certificados,
    encuentros, hojas_vida, sanciones, auditoria, milab;
SET TIME ZONE 'America/Bogota';

DO $$
DECLARE
    relation_row RECORD;
    target_schema TEXT;
    grant_row RECORD;
    grantee_sql TEXT;
BEGIN
    FOR relation_row IN
        SELECT c.relname, c.relkind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'milab'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        ORDER BY c.relkind, c.relname
    LOOP
        target_schema := CASE
            WHEN relation_row.relname IN (
                'usuario', 'rol', 'usuario_rol', 'perfil_estudiante',
                'perfil_docente', 'menu_item', 'rol_permiso',
                'dependencia_facultad', 'facultad', 'ual', 'laboratorista',
                'monitor', 'coordinador', 'coordinador_facultad',
                'laboratorista_ual', 'usuario_ual_rol_operativo',
                'periodo_academico_historial', 'coordinador_facultad_alcance'
            ) THEN 'core'
            WHEN relation_row.relname LIKE 'encuentro_%' THEN 'encuentros'
            WHEN relation_row.relname LIKE 'hoja_vida%'
              OR relation_row.relname LIKE 'mantenimiento%' THEN 'hojas_vida'
            WHEN relation_row.relname LIKE 'inventario%'
              OR relation_row.relname LIKE 'arka_conciliacion_%'
              OR relation_row.relname IN ('equipo', 'coordinador_ual_encargado', 'equipo_catalogo')
                THEN 'inventarios'
            WHEN relation_row.relname IN (
                'curso', 'cursos', 'curso_laboratorio', 'equipo_especializado',
                'solicitud_capacitacion', 'sesion_capacitacion',
                'inscripcion_sesion_capacitacion', 'asistencia_capacitacion',
                'certificacion_usuario'
            ) THEN 'capacitacion'
            WHEN relation_row.relname IN ('certificado_estudiante', 'certificado_docente')
                THEN 'certificados'
            WHEN relation_row.relname IN (
                'multa', 'reclamacion_sancion', 'categoria_sancion',
                'config_facultad_multas'
            ) THEN 'sanciones'
            WHEN relation_row.relname IN (
                'solicitud_prestamo', 'cola_solicitud', 'entrega_equipo',
                'incidencia', 'horario_equipo', 'parametrizacion',
                'parametro_practica_facultad', 'esquema_practica_ual',
                'asignatura', 'practica', 'asignatura_practica',
                'facultad_modulo_acceso', 'reserva_practica',
                'email_notification', 'sala', 'horario_sala',
                'prestamo_ual_configuracion', 'prestamo_laboratorista_medalla',
                'prestamo_activacion_laboratorio', 'festivo_colombia'
            ) THEN 'prestamos'
            WHEN relation_row.relname = 'log' THEN 'auditoria'
        END;

        IF target_schema IS NULL THEN
            RAISE EXCEPTION 'No existe un dominio asignado para milab.%', relation_row.relname;
        END IF;

        IF to_regclass(format('%I.%I', target_schema, relation_row.relname)) IS NOT NULL THEN
            RAISE EXCEPTION 'La relación %.% ya existe; no se moverá milab.% automáticamente.',
                target_schema, relation_row.relname, relation_row.relname;
        END IF;

        IF relation_row.relkind IN ('r', 'p') THEN
            EXECUTE format(
                'ALTER TABLE milab.%I SET SCHEMA %I',
                relation_row.relname,
                target_schema
            );
        ELSIF relation_row.relkind = 'v' THEN
            EXECUTE format(
                'ALTER VIEW milab.%I SET SCHEMA %I',
                relation_row.relname,
                target_schema
            );
        ELSIF relation_row.relkind = 'f' THEN
            EXECUTE format(
                'ALTER FOREIGN TABLE milab.%I SET SCHEMA %I',
                relation_row.relname,
                target_schema
            );
        ELSE
            EXECUTE format(
                'ALTER MATERIALIZED VIEW milab.%I SET SCHEMA %I',
                relation_row.relname,
                target_schema
            );
        END IF;
    END LOOP;

    FOR grant_row IN
        SELECT DISTINCT acl.grantee, acl.privilege_type, acl.is_grantable
        FROM pg_namespace n
        CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) acl
        WHERE n.nspname = 'milab'
          AND acl.privilege_type IN ('USAGE', 'CREATE')
    LOOP
        grantee_sql := CASE
            WHEN grant_row.grantee = 0 THEN 'PUBLIC'
            ELSE quote_ident(pg_get_userbyid(grant_row.grantee))
        END;

        FOREACH target_schema IN ARRAY ARRAY[
            'core', 'inventarios', 'prestamos', 'capacitacion', 'certificados',
            'encuentros', 'hojas_vida', 'sanciones', 'auditoria'
        ] LOOP
            EXECUTE format(
                'GRANT %s ON SCHEMA %I TO %s%s',
                grant_row.privilege_type,
                target_schema,
                grantee_sql,
                CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
            );
        END LOOP;
    END LOOP;
END
$$;

-- Encuentros conserva las rutas antiguas y guarda en BYTEA las cargas nuevas.
ALTER TABLE encuentro_evento
    ADD COLUMN IF NOT EXISTS plantilla_pdf_data BYTEA,
    ADD COLUMN IF NOT EXISTS banner_data BYTEA;

ALTER TABLE encuentro_evento
    ALTER COLUMN plantilla_pdf_path DROP NOT NULL;

ALTER TABLE sala
    DROP CONSTRAINT IF EXISTS ck_tipo_espacio_sala;

ALTER TABLE sala
    ADD CONSTRAINT ck_tipo_espacio_sala
    CHECK (tipo_espacio IN ('Aula', 'Laboratorio', 'Sala', 'Auditorio', 'Sala Multiple', 'Otro'));

ALTER TABLE horario_sala
    ADD COLUMN IF NOT EXISTS asignatura VARCHAR(255);

ALTER TABLE horario_sala
    ADD COLUMN IF NOT EXISTS docente VARCHAR(255);

CREATE TABLE IF NOT EXISTS prestamos.festivo_colombia (
    fecha DATE PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL,
    fuente VARCHAR(20) NOT NULL DEFAULT 'manual'
        CHECK (fuente IN ('manual', 'Nager.Date')),
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_modificacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS core.periodo_academico_historial (
    id BIGSERIAL PRIMARY KEY,
    codigo_periodo VARCHAR(100) NOT NULL,
    periodo_anterior VARCHAR(100),
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    fecha_activacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_desactivacion TIMESTAMPTZ,
    consultado_por_documento VARCHAR(50),
    CONSTRAINT ck_periodo_academico_historial_fechas
        CHECK ((activo AND fecha_desactivacion IS NULL)
            OR (NOT activo AND fecha_desactivacion IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_periodo_academico_historial_activo
    ON periodo_academico_historial (activo)
    WHERE activo = TRUE;

CREATE TABLE IF NOT EXISTS inventarios.inventario_carga (
    id BIGSERIAL PRIMARY KEY,
    ual_id INT NOT NULL REFERENCES ual(ual_id) ON DELETE RESTRICT,
    tipo_inventario VARCHAR(30) NOT NULL
        CHECK (tipo_inventario IN ('equipo_arka', 'complementario', 'reactivo')),
    archivo_nombre VARCHAR(255) NOT NULL,
    creada_por_documento VARCHAR(50) NOT NULL,
    coordinador_documento VARCHAR(50) REFERENCES coordinador(documento) ON DELETE RESTRICT,
    estado VARCHAR(30) NOT NULL DEFAULT 'previsualizada'
        CHECK (estado IN ('previsualizada', 'pendiente_aprobacion', 'devuelta', 'aprobada', 'rechazada', 'cancelada')),
    declaracion_sin_inventario BOOLEAN NOT NULL DEFAULT FALSE,
    total_filas INT NOT NULL DEFAULT 0 CHECK (total_filas >= 0),
    filas_exitosas INT NOT NULL DEFAULT 0 CHECK (filas_exitosas >= 0),
    filas_fallidas INT NOT NULL DEFAULT 0 CHECK (filas_fallidas >= 0),
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_confirmacion TIMESTAMPTZ,
    fecha_resolucion TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS inventarios.coordinador_ual_encargado (
    ual_id INT PRIMARY KEY REFERENCES ual(ual_id) ON DELETE RESTRICT,
    coordinador_documento VARCHAR(50) NOT NULL REFERENCES coordinador(documento) ON DELETE RESTRICT,
    inventario_carga_id BIGINT NOT NULL REFERENCES inventario_carga(id) ON DELETE RESTRICT,
    fecha_asignacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.coordinador_ual_encargado'::regclass
          AND attname = 'carga_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.coordinador_ual_encargado'::regclass
              AND attname = 'inventario_carga_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'coordinador_ual_encargado contiene carga_id e inventario_carga_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE inventarios.coordinador_ual_encargado
            RENAME COLUMN carga_id TO inventario_carga_id;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_coordinador_ual_encargado_coordinador_documento
    ON coordinador_ual_encargado(coordinador_documento);

COMMENT ON TABLE coordinador_ual_encargado IS
    'Encargado único de cada UAL, fijado por su primera carga de inventario aprobada.';

INSERT INTO coordinador_ual_encargado (ual_id, coordinador_documento, inventario_carga_id, fecha_asignacion)
SELECT DISTINCT ON (ual_id)
       ual_id, coordinador_documento, id,
       COALESCE(fecha_resolucion, fecha_confirmacion, fecha_creacion)
FROM inventario_carga
WHERE estado = 'aprobada'
  AND coordinador_documento IS NOT NULL
ORDER BY ual_id, COALESCE(fecha_resolucion, fecha_confirmacion, fecha_creacion), id
ON CONFLICT (ual_id) DO NOTHING;

UPDATE inventario_carga carga
SET coordinador_documento = encargado.coordinador_documento
FROM coordinador_ual_encargado encargado
WHERE carga.ual_id = encargado.ual_id
  AND carga.estado = 'pendiente_aprobacion'
  AND carga.coordinador_documento IS DISTINCT FROM encargado.coordinador_documento;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.inventario'::regclass
          AND attname = 'carga_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.inventario'::regclass
              AND attname = 'inventario_carga_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'inventario contiene carga_id e inventario_carga_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE inventario
            RENAME COLUMN carga_id TO inventario_carga_id;
    END IF;
END
$$;

ALTER TABLE inventario_carga
    DROP CONSTRAINT IF EXISTS inventario_carga_estado_check,
    DROP CONSTRAINT IF EXISTS ck_estado_inventario_carga;

ALTER TABLE inventario_carga
    ADD CONSTRAINT ck_estado_inventario_carga
    CHECK (estado IN ('previsualizada', 'pendiente_aprobacion', 'devuelta', 'aprobada', 'rechazada', 'cancelada'));

ALTER TABLE inventario
    ADD COLUMN IF NOT EXISTS tipo_inventario VARCHAR(30) NOT NULL DEFAULT 'legado',
    ADD COLUMN IF NOT EXISTS laboratorio_ual_id INT REFERENCES ual(ual_id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS estado_aprobacion VARCHAR(30) NOT NULL DEFAULT 'aprobado',
    ADD COLUMN IF NOT EXISTS modo_control VARCHAR(30) NOT NULL DEFAULT 'individual',
    ADD COLUMN IF NOT EXISTS atributos JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS inventario_carga_id BIGINT REFERENCES inventario_carga(id) ON DELETE SET NULL;

ALTER TABLE inventario
    DROP CONSTRAINT IF EXISTS uq_serie_inventario,
    DROP CONSTRAINT IF EXISTS uq_placa_inventario;

CREATE UNIQUE INDEX IF NOT EXISTS idx_inventario_serie
    ON inventario(serie)
    WHERE serie IS NOT NULL AND estado_aprobacion <> 'rechazado';
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventario_placa
    ON inventario(placa)
    WHERE placa IS NOT NULL AND estado_aprobacion <> 'rechazado';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN ('ck_inventario_tipo_inventario', 'ck_tipo_inventario_inventario')
          AND conrelid = 'inventarios.inventario'::regclass
    ) THEN
        ALTER TABLE inventario
            ADD CONSTRAINT ck_tipo_inventario_inventario
            CHECK (tipo_inventario IN ('legado', 'equipo_arka', 'complementario', 'reactivo'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN ('ck_inventario_estado_aprobacion', 'ck_estado_aprobacion_inventario')
          AND conrelid = 'inventarios.inventario'::regclass
    ) THEN
        ALTER TABLE inventario
            ADD CONSTRAINT ck_estado_aprobacion_inventario
            CHECK (estado_aprobacion IN ('pendiente', 'aprobado', 'rechazado'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN ('ck_inventario_modo_control', 'ck_modo_control_inventario')
          AND conrelid = 'inventarios.inventario'::regclass
    ) THEN
        ALTER TABLE inventario
            ADD CONSTRAINT ck_modo_control_inventario
            CHECK (modo_control IN ('individual', 'cantidad'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN (
            'ck_inventario_requisitos_por_tipo',
            'ck_placa_nombre_bien_tipo_inventario_atributos_inventario'
        )
          AND conrelid = 'inventarios.inventario'::regclass
    ) THEN
        ALTER TABLE inventario
            ADD CONSTRAINT ck_placa_nombre_bien_tipo_inventario_atributos_inventario
            CHECK (
                tipo_inventario = 'legado'
                OR (
                    BTRIM(nombre_bien) <> ''
                    AND (
                        tipo_inventario <> 'equipo_arka'
                        OR (
                            BTRIM(COALESCE(placa, '')) <> ''
                            AND CHAR_LENGTH(placa) <= 50
                        )
                    )
                    AND (
                        tipo_inventario <> 'reactivo'
                        OR BTRIM(COALESCE(atributos->>'referencia', '')) <> ''
                    )
                )
            ) NOT VALID;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN (
            'ck_inventario_atributos_longitudes',
            'ck_tipo_inventario_atributos_inventario'
        )
          AND conrelid = 'inventarios.inventario'::regclass
    ) THEN
        ALTER TABLE inventario
            ADD CONSTRAINT ck_tipo_inventario_atributos_inventario
            CHECK (
                tipo_inventario = 'legado'
                OR (
                    CHAR_LENGTH(COALESCE(atributos->>'marca', '')) <= 255
                    AND CHAR_LENGTH(COALESCE(atributos->>'modelo', '')) <= 255
                    AND CHAR_LENGTH(COALESCE(atributos->>'proveedor', '')) <= 255
                    AND CHAR_LENGTH(COALESCE(atributos->>'referencia', '')) <= 255
                    AND CHAR_LENGTH(COALESCE(atributos->>'codigoInterno', '')) <= 255
                    AND CHAR_LENGTH(COALESCE(atributos->>'observaciones', '')) <= 2000
                )
            ) NOT VALID;
    END IF;

END
$$;

CREATE TABLE IF NOT EXISTS inventarios.inventario_carga_fila (
    id BIGSERIAL PRIMARY KEY,
    inventario_carga_id BIGINT NOT NULL REFERENCES inventario_carga(id) ON DELETE CASCADE,
    numero_fila INT NOT NULL CHECK (numero_fila > 0),
    estado VARCHAR(30) NOT NULL
        CHECK (estado IN ('exitosa', 'fallida', 'pendiente_aprobacion', 'aprobada', 'rechazada')),
    payload JSONB NOT NULL,
    datos_originales JSONB NOT NULL DEFAULT '{}'::jsonb,
    errores JSONB NOT NULL DEFAULT '[]'::jsonb,
    inventario_id INT REFERENCES inventario(id) ON DELETE SET NULL,
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (inventario_carga_id, numero_fila)
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.inventario_carga_fila'::regclass
          AND attname = 'carga_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.inventario_carga_fila'::regclass
              AND attname = 'inventario_carga_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'inventario_carga_fila contiene carga_id e inventario_carga_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE inventario_carga_fila
            RENAME COLUMN carga_id TO inventario_carga_id;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS inventarios.inventario_identificador (
    id BIGSERIAL PRIMARY KEY,
    inventario_id INT NOT NULL REFERENCES inventario(id) ON DELETE CASCADE,
    ual_id INT NOT NULL REFERENCES ual(ual_id) ON DELETE RESTRICT,
    tipo VARCHAR(40) NOT NULL,
    valor VARCHAR(255) NOT NULL,
    valor_normalizado VARCHAR(255) NOT NULL,
    etiqueta TEXT,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE inventario_identificador
    ADD COLUMN IF NOT EXISTS etiqueta TEXT;

ALTER TABLE inventario_identificador
    DROP CONSTRAINT IF EXISTS ck_inventario_identificador_tipo,
    DROP CONSTRAINT IF EXISTS ck_tipo_etiqueta_inventario_identificador,
    ADD CONSTRAINT ck_tipo_etiqueta_inventario_identificador
        CHECK (
            tipo IN (
                'placa_arka',
                'codigo_interno',
                'identificador_id',
                'codigo_barras',
                'qr',
                'placa_local',
                'etiquetado',
                'serie',
                'nomenclatura_adicional'
            )
            AND (
                tipo <> 'nomenclatura_adicional'
                OR NULLIF(BTRIM(etiqueta), '') IS NOT NULL
            )
        ) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_inventario_identificador_ual_id_valor_normalizado
    ON inventario_identificador(ual_id, valor_normalizado)
    WHERE activo = TRUE;

CREATE TABLE IF NOT EXISTS inventarios.inventario_existencia (
    id BIGSERIAL PRIMARY KEY,
    inventario_id INT NOT NULL REFERENCES inventario(id) ON DELETE CASCADE,
    grado VARCHAR(10) NOT NULL,
    ubicacion VARCHAR(20) NOT NULL,
    cantidad NUMERIC(14, 3) NOT NULL CHECK (cantidad >= 0),
    unidad VARCHAR(50) NOT NULL,
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_inventario_existencia UNIQUE (inventario_id, grado, ubicacion),
    CONSTRAINT ck_inventario_existencia_grado CHECK (grado IN ('GT', 'RA', 'NA')),
    CONSTRAINT ck_inventario_existencia_ubicacion
        CHECK (ubicacion IN ('STOCK', 'CIRCULACION', 'EXISTENCIA'))
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN ('ck_inventario_existencia_unidad_no_vacia', 'ck_unidad_inventario_existencia')
          AND conrelid = 'inventarios.inventario_existencia'::regclass
    ) THEN
        ALTER TABLE inventario_existencia
            ADD CONSTRAINT ck_unidad_inventario_existencia
            CHECK (BTRIM(unidad) <> '') NOT VALID;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS inventarios.inventario_estado_laboratorio (
    ual_id INT NOT NULL REFERENCES ual(ual_id) ON DELETE CASCADE,
    tipo_inventario VARCHAR(30) NOT NULL
        CHECK (tipo_inventario IN ('equipo_arka', 'complementario', 'reactivo')),
    estado VARCHAR(30) NOT NULL DEFAULT 'pendiente'
        CHECK (estado IN ('pendiente', 'pendiente_aprobacion', 'devuelta', 'aprobado', 'rechazado')),
    sin_inventario BOOLEAN NOT NULL DEFAULT FALSE,
    inventario_carga_id BIGINT REFERENCES inventario_carga(id) ON DELETE SET NULL,
    aprobado_por_documento VARCHAR(50) REFERENCES coordinador(documento) ON DELETE SET NULL,
    fecha_aprobacion TIMESTAMPTZ,
    fecha_modificacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (ual_id, tipo_inventario)
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.inventario_estado_laboratorio'::regclass
          AND attname = 'carga_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.inventario_estado_laboratorio'::regclass
              AND attname = 'inventario_carga_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'inventario_estado_laboratorio contiene carga_id e inventario_carga_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE inventario_estado_laboratorio
            RENAME COLUMN carga_id TO inventario_carga_id;
    END IF;
END
$$;

ALTER TABLE inventario_estado_laboratorio
    DROP CONSTRAINT IF EXISTS inventario_estado_laboratorio_estado_check,
    DROP CONSTRAINT IF EXISTS ck_inventario_estado_laboratorio_estado,
    DROP CONSTRAINT IF EXISTS ck_estado_inventario_estado_laboratorio;

ALTER TABLE inventario_estado_laboratorio
    ADD CONSTRAINT ck_estado_inventario_estado_laboratorio
    CHECK (estado IN ('pendiente', 'pendiente_aprobacion', 'devuelta', 'aprobado', 'rechazado'));

CREATE TABLE IF NOT EXISTS inventarios.inventario_auditoria (
    id BIGSERIAL PRIMARY KEY,
    inventario_carga_id BIGINT REFERENCES inventario_carga(id) ON DELETE SET NULL,
    inventario_id INT REFERENCES inventario(id) ON DELETE SET NULL,
    ual_id INT REFERENCES ual(ual_id) ON DELETE SET NULL,
    actor_documento VARCHAR(50),
    actor_rol VARCHAR(50),
    accion VARCHAR(80) NOT NULL,
    detalle JSONB NOT NULL DEFAULT '{}'::jsonb,
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.inventario_auditoria'::regclass
          AND attname = 'carga_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.inventario_auditoria'::regclass
              AND attname = 'inventario_carga_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'inventario_auditoria contiene carga_id e inventario_carga_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE inventario_auditoria
            RENAME COLUMN carga_id TO inventario_carga_id;
    END IF;
END
$$;

DROP VIEW IF EXISTS inventarios.equipo_catalogo;

ALTER TABLE inventario
    ALTER COLUMN nombre_bien TYPE VARCHAR(1000),
    ALTER COLUMN espacio_fisico TYPE VARCHAR(255);

ALTER TABLE equipo
    ADD COLUMN IF NOT EXISTS inventario_id INT;

ALTER TABLE equipo
    DROP CONSTRAINT IF EXISTS equipo_inventario_id_fkey,
    DROP CONSTRAINT IF EXISTS fk_equipo_inventario;

ALTER TABLE equipo
    ADD CONSTRAINT fk_equipo_inventario
    FOREIGN KEY (inventario_id) REFERENCES inventario(id) ON DELETE CASCADE;

DO $$
DECLARE
    has_legacy_equipment_columns BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = ANY(current_schemas(false))
          AND table_name = 'equipo'
          AND column_name = 'codigo'
    ) INTO has_legacy_equipment_columns;

    IF has_legacy_equipment_columns THEN
        IF EXISTS (
            SELECT e.id
            FROM equipo e
            JOIN inventario i
              ON UPPER(REGEXP_REPLACE(BTRIM(CASE
                    WHEN i.tipo_inventario = 'equipo_arka' THEN i.placa
                    ELSE COALESCE(NULLIF(i.atributos->>'codigoEquipo', ''), i.placa)
                 END), '[[:space:]]', '', 'g'))
               = UPPER(REGEXP_REPLACE(BTRIM(e.codigo), '[[:space:]]', '', 'g'))
             AND i.tipo_inventario IN ('legado', 'equipo_arka')
             AND i.estado_aprobacion <> 'rechazado'
            WHERE e.inventario_id IS NULL
            GROUP BY e.id
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION
                'No se puede normalizar equipo: hay códigos asociados a varios registros de inventario.';
        END IF;

        IF EXISTS (
            SELECT i.id
            FROM equipo e
            JOIN inventario i
              ON UPPER(REGEXP_REPLACE(BTRIM(CASE
                    WHEN i.tipo_inventario = 'equipo_arka' THEN i.placa
                    ELSE COALESCE(NULLIF(i.atributos->>'codigoEquipo', ''), i.placa)
                 END), '[[:space:]]', '', 'g'))
               = UPPER(REGEXP_REPLACE(BTRIM(e.codigo), '[[:space:]]', '', 'g'))
             AND i.tipo_inventario IN ('legado', 'equipo_arka')
             AND i.estado_aprobacion <> 'rechazado'
            WHERE e.inventario_id IS NULL
            GROUP BY i.id
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION
                'No se puede normalizar equipo: un registro de inventario coincide con varios equipos.';
        END IF;

        WITH matches AS (
            SELECT e.id AS equipo_id, MIN(i.id) AS inventario_id
            FROM equipo e
            JOIN inventario i
              ON UPPER(REGEXP_REPLACE(BTRIM(CASE
                    WHEN i.tipo_inventario = 'equipo_arka' THEN i.placa
                    ELSE COALESCE(NULLIF(i.atributos->>'codigoEquipo', ''), i.placa)
                 END), '[[:space:]]', '', 'g'))
               = UPPER(REGEXP_REPLACE(BTRIM(e.codigo), '[[:space:]]', '', 'g'))
             AND i.tipo_inventario IN ('legado', 'equipo_arka')
             AND i.estado_aprobacion <> 'rechazado'
            WHERE e.inventario_id IS NULL
            GROUP BY e.id
            HAVING COUNT(*) = 1
        )
        UPDATE equipo e
        SET inventario_id = matches.inventario_id
        FROM matches
        WHERE e.id = matches.equipo_id;

        UPDATE inventario i
        SET espacio_fisico = COALESCE(i.espacio_fisico, e.ubicacion),
            laboratorio_ual_id = COALESCE(i.laboratorio_ual_id, laboratorio.laboratorio_ual_id),
            activo = i.activo AND e.activo,
            atributos = (
                CASE
                    WHEN i.tipo_inventario = 'equipo_arka'
                    THEN COALESCE(i.atributos, '{}'::jsonb) - 'codigoEquipo'
                    ELSE COALESCE(i.atributos, '{}'::jsonb)
                END
            )
            || jsonb_strip_nulls(jsonb_build_object(
                'codigoEquipo',
                    CASE
                        WHEN i.tipo_inventario <> 'equipo_arka'
                        THEN COALESCE(i.atributos->'codigoEquipo', to_jsonb(e.codigo))
                    END,
                'descripcionEquipo',
                    COALESCE(i.atributos->'descripcionEquipo', to_jsonb(e.descripcion)),
                'especificaciones',
                    COALESCE(
                        i.atributos->'especificaciones',
                        NULLIF(COALESCE(e.especificaciones, '{}'::jsonb)
                            - ARRAY['marca', 'modelo', 'proveedor', 'observaciones'], '{}'::jsonb)
                    ),
                'categoria', COALESCE(i.atributos->'categoria', to_jsonb(e.categoria)),
                'laboratorioLegacy',
                    COALESCE(i.atributos->'laboratorioLegacy', to_jsonb(e.laboratorio)),
                'facultadLegacy',
                    COALESCE(i.atributos->'facultadLegacy', to_jsonb(e.facultad)),
                'area_conocimiento',
                    COALESCE(i.atributos->'area_conocimiento', to_jsonb(e.area_conocimiento)),
                'marca', COALESCE(i.atributos->'marca', e.especificaciones->'marca'),
                'modelo', COALESCE(i.atributos->'modelo', e.especificaciones->'modelo'),
                'proveedor', COALESCE(i.atributos->'proveedor', e.especificaciones->'proveedor'),
                'observaciones',
                    COALESCE(i.atributos->'observaciones', e.especificaciones->'observaciones')
            ))
        FROM equipo e
        LEFT JOIN LATERAL (
            SELECT MIN(u.ual_id) AS laboratorio_ual_id
            FROM ual u
            WHERE UPPER(BTRIM(u.nombre)) = UPPER(BTRIM(e.laboratorio))
            HAVING COUNT(*) = 1
        ) laboratorio ON TRUE
        WHERE e.inventario_id = i.id;

        WITH legacy_inventory AS (
            INSERT INTO inventario (
                serie,
                placa,
                nombre_bien,
                fecha_registro,
                dependencia,
                espacio_fisico,
                disponible_prestamo,
                activo,
                fecha_creacion,
                fecha_modificacion,
                tipo_inventario,
                laboratorio_ual_id,
                estado_aprobacion,
                modo_control,
                atributos
            )
            SELECT
                NULL,
                NULL,
                e.nombre,
                COALESCE(e.fecha_creacion::date, CURRENT_DATE),
                NULL,
                e.ubicacion,
                e.estado IN ('disponible', 'prestado'),
                e.activo,
                COALESCE(e.fecha_creacion, CURRENT_TIMESTAMP),
                COALESCE(e.fecha_modificacion, e.fecha_creacion, CURRENT_TIMESTAMP),
                'legado',
                laboratorio.laboratorio_ual_id,
                'aprobado',
                'individual',
                jsonb_strip_nulls(jsonb_build_object(
                    'codigoEquipo', e.codigo,
                    'descripcionEquipo', e.descripcion,
                    'especificaciones',
                        NULLIF(COALESCE(e.especificaciones, '{}'::jsonb)
                            - ARRAY['marca', 'modelo', 'proveedor', 'observaciones'], '{}'::jsonb),
                    'categoria', e.categoria,
                    'laboratorioLegacy', e.laboratorio,
                    'facultadLegacy', e.facultad,
                    'area_conocimiento', e.area_conocimiento,
                    'marca', e.especificaciones->'marca',
                    'modelo', e.especificaciones->'modelo',
                    'proveedor', e.especificaciones->'proveedor',
                    'observaciones', e.especificaciones->'observaciones'
                ))
            FROM equipo e
            LEFT JOIN LATERAL (
                SELECT MIN(u.ual_id) AS laboratorio_ual_id
                FROM ual u
                WHERE UPPER(BTRIM(u.nombre)) = UPPER(BTRIM(e.laboratorio))
                HAVING COUNT(*) = 1
            ) laboratorio ON TRUE
            WHERE e.inventario_id IS NULL
            RETURNING id, atributos->>'codigoEquipo' AS codigo_equipo
        )
        UPDATE equipo e
        SET inventario_id = legacy_inventory.id
        FROM legacy_inventory
        WHERE e.codigo = legacy_inventory.codigo_equipo;
    END IF;
END
$$;

DO $$
DECLARE
    course_table TEXT := 'capacitacion.curso';
    legacy_course_table TEXT := 'capacitacion.cursos';
BEGIN
    IF to_regclass(course_table) IS NULL AND to_regclass(legacy_course_table) IS NULL THEN
        RAISE EXCEPTION 'No existe curso ni cursos; aplique primero la estructura de Certificacion.';
    ELSIF to_regclass(course_table) IS NULL THEN
        ALTER TABLE cursos RENAME TO curso;
    ELSIF to_regclass(legacy_course_table) IS NOT NULL THEN
        RAISE EXCEPTION 'Existen las tablas curso y cursos; resuelva la duplicidad antes de continuar.';
    END IF;
END
$$;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso'::regclass
          AND conname = 'pk_cursos'
          AND contype = 'p'
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso'::regclass
          AND conname = 'pk_curso'
          AND contype = 'p'
    ) THEN
        ALTER TABLE curso RENAME CONSTRAINT pk_cursos TO pk_curso;
    END IF;
END
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM equipo WHERE inventario_id IS NULL) THEN
        RAISE EXCEPTION
            'No se puede normalizar equipo: hay extensiones operativas sin registro de inventario.';
    END IF;
END
$$;

ALTER TABLE equipo
    ALTER COLUMN inventario_id SET NOT NULL,
    DROP COLUMN IF EXISTS codigo,
    DROP COLUMN IF EXISTS nombre,
    DROP COLUMN IF EXISTS descripcion,
    DROP COLUMN IF EXISTS especificaciones,
    DROP COLUMN IF EXISTS categoria,
    DROP COLUMN IF EXISTS laboratorio,
    DROP COLUMN IF EXISTS facultad,
    DROP COLUMN IF EXISTS area_conocimiento,
    DROP COLUMN IF EXISTS ubicacion,
    DROP COLUMN IF EXISTS activo;

CREATE UNIQUE INDEX IF NOT EXISTS idx_equipo_inventario_id
    ON equipo(inventario_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_inventario_aux
    ON inventario ((
        CASE
            WHEN tipo_inventario = 'equipo_arka' THEN placa
            ELSE COALESCE(NULLIF(atributos->>'codigoEquipo', ''), placa)
        END
    ))
    WHERE tipo_inventario IN ('legado', 'equipo_arka')
      AND estado_aprobacion <> 'rechazado'
      AND activo = TRUE
      AND CASE
            WHEN tipo_inventario = 'equipo_arka' THEN placa
            ELSE COALESCE(NULLIF(atributos->>'codigoEquipo', ''), placa)
          END IS NOT NULL;

CREATE OR REPLACE VIEW inventarios.equipo_catalogo AS
SELECT
    e.id,
    CASE
        WHEN i.tipo_inventario = 'equipo_arka' THEN i.placa
        ELSE COALESCE(NULLIF(i.atributos->>'codigoEquipo', ''), i.placa)
    END AS codigo,
    i.nombre_bien AS nombre,
    COALESCE(
        NULLIF(i.atributos->>'descripcionEquipo', ''),
        NULLIF(BTRIM(CONCAT_WS(
            ' ',
            NULLIF(i.atributos->>'marca', ''),
            NULLIF(i.atributos->>'modelo', '')
        )), '')
    ) AS descripcion,
    COALESCE(i.atributos->'especificaciones', '{}'::jsonb)
        || jsonb_strip_nulls(jsonb_build_object(
            'marca', i.atributos->'marca',
            'modelo', i.atributos->'modelo',
            'proveedor', i.atributos->'proveedor',
            'observaciones', i.atributos->'observaciones'
        )) AS especificaciones,
    COALESCE(
        i.atributos->>'categoria',
        CASE WHEN i.tipo_inventario = 'equipo_arka' THEN 'Equipo oficial ARKA' ELSE 'Inventario' END
    ) AS categoria,
    COALESCE(u.nombre, i.atributos->>'laboratorioLegacy') AS laboratorio,
    COALESCE(df.nombre, i.atributos->>'facultadLegacy') AS facultad,
    i.atributos->>'area_conocimiento' AS area_conocimiento,
    e.estado,
    i.espacio_fisico AS ubicacion,
    e.ubicacion_prestamo,
    i.activo,
    i.fecha_creacion,
    GREATEST(i.fecha_modificacion, e.fecha_modificacion) AS fecha_modificacion,
    e.inventario_id
FROM equipo e
JOIN inventario i ON i.id = e.inventario_id
LEFT JOIN ual u ON u.ual_id = i.laboratorio_ual_id
LEFT JOIN dependencia_facultad df ON df.dependencia_facultad_id = u.facultad_id;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname IN (
            'ck_inventario_equipo_atributos_longitudes',
            'ck_tipo_inventario_atributos_inventario_aux_2'
        )
          AND conrelid = 'inventarios.inventario'::regclass
    ) THEN
        ALTER TABLE inventario
            ADD CONSTRAINT ck_tipo_inventario_atributos_inventario_aux_2
            CHECK (
                tipo_inventario <> 'legado'
                OR (
                    CHAR_LENGTH(COALESCE(atributos->>'codigoEquipo', '')) <= 50
                    AND CHAR_LENGTH(COALESCE(atributos->>'categoria', '')) <= 100
                    AND CHAR_LENGTH(COALESCE(atributos->>'area_conocimiento', '')) <= 100
                    AND CHAR_LENGTH(COALESCE(atributos->>'laboratorioLegacy', '')) <= 255
                    AND CHAR_LENGTH(COALESCE(atributos->>'facultadLegacy', '')) <= 255
                )
            ) NOT VALID;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_inventario_laboratorio_ual_id_tipo_inventario_estado_aproba
    ON inventario(laboratorio_ual_id, tipo_inventario, estado_aprobacion);
CREATE INDEX IF NOT EXISTS idx_inventario_carga_ual_id_estado_fecha_creacion
    ON inventario_carga(ual_id, estado, fecha_creacion DESC);
CREATE INDEX IF NOT EXISTS idx_inventario_carga_fila_inventario_carga_id_estado
    ON inventario_carga_fila(inventario_carga_id, estado);
CREATE INDEX IF NOT EXISTS idx_inventario_identificador_inventario_id
    ON inventario_identificador(inventario_id);
CREATE INDEX IF NOT EXISTS idx_inventario_existencia_inventario_id
    ON inventario_existencia(inventario_id);
CREATE INDEX IF NOT EXISTS idx_inventario_auditoria_ual_id_fecha_creacion
    ON inventario_auditoria(ual_id, fecha_creacion DESC);

COMMENT ON TABLE inventario_auditoria IS
    'Auditoría detallada de cargas, cambios y aprobaciones del módulo de inventarios.';
COMMENT ON COLUMN equipo.inventario_id IS
    'Vínculo obligatorio 1:1 con inventario; equipo conserva únicamente identidad y estado operativo.';
COMMENT ON VIEW equipo_catalogo IS
    'Proyección de compatibilidad de equipos; los datos descriptivos provienen exclusivamente de inventario.';
COMMENT ON COLUMN inventario_identificador.etiqueta IS
    'Encabezado de Excel asociado a un identificador de nomenclatura adicional, cuando aplica.';

CREATE TABLE IF NOT EXISTS inventarios.arka_conciliacion_corrida (
    id BIGSERIAL PRIMARY KEY,
    coordinador_documento VARCHAR(50) NOT NULL
        REFERENCES coordinador(documento) ON DELETE RESTRICT,
    tipo VARCHAR(20) NOT NULL CHECK (tipo IN ('manual', 'mensual')),
    periodo_mensual DATE,
    estado VARCHAR(20) NOT NULL DEFAULT 'en_cola'
        CHECK (estado IN ('en_cola', 'procesando', 'completado', 'fallido')),
    solicitada_por_documento VARCHAR(50),
    fecha_solicitud TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_inicio TIMESTAMPTZ,
    fecha_fin TIMESTAMPTZ,
    lease_token UUID,
    lease_hasta TIMESTAMPTZ,
    total_arka INT NOT NULL DEFAULT 0 CHECK (total_arka >= 0),
    total_alertas INT NOT NULL DEFAULT 0 CHECK (total_alertas >= 0),
    codigo_error VARCHAR(80),
    mensaje_error TEXT,
    error_correo TEXT,
    CONSTRAINT ck_arka_conciliacion_periodo_mensual
        CHECK ((tipo = 'mensual' AND periodo_mensual IS NOT NULL)
            OR (tipo = 'manual' AND periodo_mensual IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_arka_conciliacion_corrida_coordinador_documento
    ON arka_conciliacion_corrida(coordinador_documento)
    WHERE estado IN ('en_cola', 'procesando');
CREATE UNIQUE INDEX IF NOT EXISTS idx_arka_conciliacion_corrida_coordinador_documento_periodo_men
    ON arka_conciliacion_corrida(coordinador_documento, periodo_mensual)
    WHERE tipo = 'mensual';
CREATE INDEX IF NOT EXISTS idx_arka_conciliacion_corrida_coordinador_documento_estado_fech
    ON arka_conciliacion_corrida(coordinador_documento, estado, fecha_fin DESC);
CREATE INDEX IF NOT EXISTS idx_arka_conciliacion_corrida_estado_fecha_solicitud_id
    ON arka_conciliacion_corrida(estado, fecha_solicitud, id);

CREATE TABLE IF NOT EXISTS inventarios.arka_conciliacion_ual (
    arka_conciliacion_corrida_id BIGINT NOT NULL
        REFERENCES arka_conciliacion_corrida(id) ON DELETE CASCADE,
    ual_id INT NOT NULL REFERENCES ual(ual_id) ON DELETE RESTRICT,
    total_milab INT NOT NULL DEFAULT 0 CHECK (total_milab >= 0),
    total_coincidencias INT NOT NULL DEFAULT 0 CHECK (total_coincidencias >= 0),
    total_no_coincidentes INT NOT NULL DEFAULT 0 CHECK (total_no_coincidentes >= 0),
    PRIMARY KEY (arka_conciliacion_corrida_id, ual_id)
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.arka_conciliacion_ual'::regclass
          AND attname = 'corrida_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.arka_conciliacion_ual'::regclass
              AND attname = 'arka_conciliacion_corrida_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'arka_conciliacion_ual contiene corrida_id y arka_conciliacion_corrida_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE arka_conciliacion_ual
            RENAME COLUMN corrida_id TO arka_conciliacion_corrida_id;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS inventarios.arka_conciliacion_detalle (
    id BIGSERIAL PRIMARY KEY,
    arka_conciliacion_corrida_id BIGINT NOT NULL
        REFERENCES arka_conciliacion_corrida(id) ON DELETE CASCADE,
    indice_arka INT,
    arka_id BIGINT,
    arka_elemento_acta_id BIGINT,
    arka_placa VARCHAR(255),
    arka_serie VARCHAR(255),
    arka_nombre TEXT,
    arka_marca VARCHAR(255),
    inventario_id INT,
    ual_id INT REFERENCES ual(ual_id) ON DELETE SET NULL,
    inventario_placa VARCHAR(255),
    inventario_serie VARCHAR(255),
    inventario_nombre TEXT,
    tipo_coincidencia VARCHAR(20),
    estado VARCHAR(20) NOT NULL
        CHECK (estado IN ('coincide', 'solo_arka', 'solo_milab', 'ambiguo')),
    clave_alerta VARCHAR(700),
    CONSTRAINT uq_arka_conciliacion_detalle_indice
        UNIQUE (arka_conciliacion_corrida_id, indice_arka),
    CONSTRAINT ck_arka_conciliacion_detalle_coincidencia
        CHECK (tipo_coincidencia IS NULL OR tipo_coincidencia IN ('id_arka', 'placa', 'serie'))
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.arka_conciliacion_detalle'::regclass
          AND attname = 'corrida_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.arka_conciliacion_detalle'::regclass
              AND attname = 'arka_conciliacion_corrida_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'arka_conciliacion_detalle contiene corrida_id y arka_conciliacion_corrida_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE arka_conciliacion_detalle
            RENAME COLUMN corrida_id TO arka_conciliacion_corrida_id;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_arka_conciliacion_detalle_arka_conciliacion_corrida_id_ual_
    ON arka_conciliacion_detalle(arka_conciliacion_corrida_id, ual_id, estado);
CREATE INDEX IF NOT EXISTS idx_arka_conciliacion_detalle_arka_conciliacion_corrida_id_esta
    ON arka_conciliacion_detalle(arka_conciliacion_corrida_id, estado)
    WHERE estado <> 'coincide';

CREATE TABLE IF NOT EXISTS inventarios.arka_conciliacion_alerta (
    id BIGSERIAL PRIMARY KEY,
    coordinador_documento VARCHAR(50) NOT NULL
        REFERENCES coordinador(documento) ON DELETE RESTRICT,
    clave_alerta VARCHAR(700) NOT NULL,
    arka_conciliacion_corrida_id BIGINT NOT NULL
        REFERENCES arka_conciliacion_corrida(id) ON DELETE RESTRICT,
    ual_id INT REFERENCES ual(ual_id) ON DELETE SET NULL,
    estado VARCHAR(20) NOT NULL CHECK (estado IN ('activa', 'resuelta')),
    primera_aparicion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ultima_aparicion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_resolucion TIMESTAMPTZ,
    UNIQUE (coordinador_documento, clave_alerta)
);

CREATE INDEX IF NOT EXISTS idx_arka_conciliacion_alerta_coordinador_documento_ual_id_ultim
    ON arka_conciliacion_alerta(coordinador_documento, ual_id, ultima_aparicion DESC)
    WHERE estado = 'activa';

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'inventarios.arka_conciliacion_alerta'::regclass
          AND attname = 'corrida_id'
          AND NOT attisdropped
    ) THEN
        IF EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = 'inventarios.arka_conciliacion_alerta'::regclass
              AND attname = 'arka_conciliacion_corrida_id'
              AND NOT attisdropped
        ) THEN
            RAISE EXCEPTION 'arka_conciliacion_alerta contiene corrida_id y arka_conciliacion_corrida_id; revise los datos antes de continuar.';
        END IF;
        ALTER TABLE arka_conciliacion_alerta
            RENAME COLUMN corrida_id TO arka_conciliacion_corrida_id;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS prestamos.prestamo_ual_configuracion (
    ual_id INT NOT NULL,
    tiene_bancos BOOLEAN NOT NULL DEFAULT FALSE,
    cantidad_bancos INT NOT NULL DEFAULT 0,
    capacidad_por_banco INT NOT NULL DEFAULT 0,
    max_minutos_solicitud_despues_inicio INT NOT NULL DEFAULT 15,
    minutos_antes_fin_segundo_bloque INT NOT NULL DEFAULT 15,
    prestamo_equipos_clase BOOLEAN NOT NULL DEFAULT TRUE,
    prestamo_equipos_interno BOOLEAN NOT NULL DEFAULT TRUE,
    prestamo_equipos_externo BOOLEAN NOT NULL DEFAULT TRUE,
    reglamento_pdf BYTEA,
    fecha_creacion TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    fecha_modificacion TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_prestamo_ual_configuracion PRIMARY KEY (ual_id),
    CONSTRAINT fk_prestamo_ual_configuracion_ual FOREIGN KEY (ual_id) REFERENCES ual(ual_id) ON DELETE CASCADE,
    CONSTRAINT ck_cantidad_bancos_prestamo_ual_configuracion CHECK (cantidad_bancos >= 0),
    CONSTRAINT ck_capacidad_por_banco_prestamo_ual_configuracion CHECK (capacidad_por_banco >= 0),
    CONSTRAINT ck_max_minutos_solicitud_despues_inicio_prestamo_ual_configurac
        CHECK (max_minutos_solicitud_despues_inicio BETWEEN 1 AND 60),
    CONSTRAINT ck_minutos_antes_fin_segundo_bloque_prestamo_ual_configuracion
        CHECK (minutos_antes_fin_segundo_bloque BETWEEN 1 AND 60),
    CONSTRAINT ck_tiene_bancos_cantidad_bancos_prestamo_ual_configuracion CHECK (
        (tiene_bancos = FALSE AND cantidad_bancos = 0) OR
        (tiene_bancos = TRUE AND cantidad_bancos > 0)
    )
);

ALTER TABLE prestamo_ual_configuracion
    ADD COLUMN IF NOT EXISTS capacidad_por_banco INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_minutos_solicitud_despues_inicio INT NOT NULL DEFAULT 15,
    ADD COLUMN IF NOT EXISTS minutos_antes_fin_segundo_bloque INT NOT NULL DEFAULT 15,
    ADD COLUMN IF NOT EXISTS prestamo_equipos_clase BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS prestamo_equipos_interno BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS prestamo_equipos_externo BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS reglamento_pdf BYTEA;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname IN (
            'ck_prestamo_ual_capacidad_por_banco',
            'ck_capacidad_por_banco_prestamo_ual_configuracion'
        )
          AND conrelid = 'prestamo_ual_configuracion'::regclass
    ) THEN
        ALTER TABLE prestamo_ual_configuracion
            ADD CONSTRAINT ck_capacidad_por_banco_prestamo_ual_configuracion
            CHECK (capacidad_por_banco >= 0);
    END IF;
END $$;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_name = 'prestamo_ual_configuracion'
          AND column_name = 'prestamo_equipos_ambito'
    ) THEN
        ALTER TABLE prestamo_ual_configuracion
            DROP CONSTRAINT IF EXISTS ck_prestamo_ual_equipos_ambito,
            DROP CONSTRAINT IF EXISTS ck_prestamo_equipos_ambito_prestamo_ual_configuracion;
        EXECUTE '
            UPDATE prestamo_ual_configuracion
            SET prestamo_equipos_interno = prestamo_equipos_ambito IN (''interno'', ''ambos''),
                prestamo_equipos_externo = prestamo_equipos_ambito IN (''externo'', ''ambos'')
        ';
        ALTER TABLE prestamo_ual_configuracion DROP COLUMN prestamo_equipos_ambito;
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass('solicitud_prestamo') IS NOT NULL THEN
        ALTER TABLE solicitud_prestamo
            ALTER COLUMN equipo_id DROP NOT NULL;

        ALTER TABLE solicitud_prestamo
            ADD COLUMN IF NOT EXISTS ambito_prestamo VARCHAR(10) NOT NULL DEFAULT 'interno';

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname IN ('ck_solicitud_prestamo_ambito', 'ck_ambito_prestamo_solicitud_prestamo')
              AND conrelid = 'solicitud_prestamo'::regclass
        ) THEN
            ALTER TABLE solicitud_prestamo
                ADD CONSTRAINT ck_ambito_prestamo_solicitud_prestamo
                CHECK (ambito_prestamo IN ('interno', 'externo'));
        END IF;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname IN (
            'ck_prestamo_ual_solicitud_despues_inicio_minutos',
            'ck_max_minutos_solicitud_despues_inicio_prestamo_ual_configurac'
        )
          AND conrelid = 'prestamo_ual_configuracion'::regclass
    ) THEN
        ALTER TABLE prestamo_ual_configuracion
            ADD CONSTRAINT ck_max_minutos_solicitud_despues_inicio_prestamo_ual_configurac
            CHECK (max_minutos_solicitud_despues_inicio BETWEEN 1 AND 60);
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname IN (
            'ck_prestamo_ual_anticipacion_devolucion_minutos',
            'ck_minutos_antes_fin_segundo_bloque_prestamo_ual_configuracion'
        )
          AND conrelid = 'prestamo_ual_configuracion'::regclass
    ) THEN
        ALTER TABLE prestamo_ual_configuracion
            ADD CONSTRAINT ck_minutos_antes_fin_segundo_bloque_prestamo_ual_configuracion
            CHECK (minutos_antes_fin_segundo_bloque BETWEEN 1 AND 60);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS prestamos.prestamo_laboratorista_medalla (
    usuario_id BIGINT NOT NULL REFERENCES usuario(id) ON DELETE CASCADE,
    ual_id INT NOT NULL REFERENCES ual(ual_id) ON DELETE CASCADE,
    fecha_obtencion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_prestamo_laboratorista_medalla PRIMARY KEY (usuario_id, ual_id)
);

ALTER TABLE config_facultad_multas
    ADD COLUMN IF NOT EXISTS activo BOOLEAN,
    ADD COLUMN IF NOT EXISTS fecha_creacion TIMESTAMPTZ;

UPDATE config_facultad_multas
SET activo = COALESCE(activo, TRUE),
    fecha_creacion = COALESCE(fecha_creacion, fecha_ultima_modificacion, CURRENT_TIMESTAMP)
WHERE activo IS NULL OR fecha_creacion IS NULL;

ALTER TABLE config_facultad_multas
    ALTER COLUMN activo SET DEFAULT TRUE,
    ALTER COLUMN activo SET NOT NULL,
    ALTER COLUMN fecha_creacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_creacion SET NOT NULL;

COMMENT ON COLUMN config_facultad_multas.fecha_ultima_modificacion IS
    'Marca de modificación heredada; se conserva sin duplicarla mientras se migra su nombre de forma compatible.';

ALTER TABLE reclamacion_sancion
    ADD COLUMN IF NOT EXISTS activo BOOLEAN,
    ADD COLUMN IF NOT EXISTS fecha_modificacion TIMESTAMPTZ;

UPDATE reclamacion_sancion
SET activo = COALESCE(activo, TRUE),
    fecha_modificacion = COALESCE(
        fecha_modificacion,
        fecha_lectura,
        fecha_respuesta,
        fecha_creacion,
        CURRENT_TIMESTAMP
    )
WHERE activo IS NULL OR fecha_modificacion IS NULL;

ALTER TABLE reclamacion_sancion
    ALTER COLUMN activo SET DEFAULT TRUE,
    ALTER COLUMN activo SET NOT NULL,
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

ALTER TABLE festivo_colombia
    ADD COLUMN IF NOT EXISTS activo BOOLEAN;

UPDATE festivo_colombia
SET activo = COALESCE(activo, TRUE)
WHERE activo IS NULL;

ALTER TABLE festivo_colombia
    ALTER COLUMN activo SET DEFAULT TRUE,
    ALTER COLUMN activo SET NOT NULL;

ALTER TABLE inventario_carga
    ADD COLUMN IF NOT EXISTS activo BOOLEAN,
    ADD COLUMN IF NOT EXISTS fecha_modificacion TIMESTAMPTZ;

UPDATE inventario_carga
SET activo = COALESCE(activo, TRUE),
    fecha_modificacion = COALESCE(fecha_modificacion, fecha_creacion, CURRENT_TIMESTAMP)
WHERE activo IS NULL OR fecha_modificacion IS NULL;

ALTER TABLE inventario_carga
    ALTER COLUMN activo SET DEFAULT TRUE,
    ALTER COLUMN activo SET NOT NULL,
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

ALTER TABLE inventario_carga_fila
    ADD COLUMN IF NOT EXISTS fecha_modificacion TIMESTAMPTZ;

UPDATE inventario_carga_fila
SET fecha_modificacion = COALESCE(fecha_modificacion, fecha_creacion, CURRENT_TIMESTAMP)
WHERE fecha_modificacion IS NULL;

ALTER TABLE inventario_carga_fila
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

ALTER TABLE inventario_identificador
    ADD COLUMN IF NOT EXISTS fecha_modificacion TIMESTAMPTZ;

UPDATE inventario_identificador
SET fecha_modificacion = COALESCE(fecha_modificacion, fecha_creacion, CURRENT_TIMESTAMP)
WHERE fecha_modificacion IS NULL;

ALTER TABLE inventario_identificador
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

ALTER TABLE inventario_existencia
    ADD COLUMN IF NOT EXISTS fecha_modificacion TIMESTAMPTZ;

UPDATE inventario_existencia
SET fecha_modificacion = COALESCE(fecha_modificacion, fecha_creacion, CURRENT_TIMESTAMP)
WHERE fecha_modificacion IS NULL;

ALTER TABLE inventario_existencia
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

ALTER TABLE inventario_estado_laboratorio
    ADD COLUMN IF NOT EXISTS fecha_creacion TIMESTAMPTZ;

UPDATE inventario_estado_laboratorio estado
SET fecha_creacion = COALESCE(
    estado.fecha_creacion,
    estado.fecha_aprobacion,
    (
        SELECT carga.fecha_creacion
        FROM inventario_carga carga
        WHERE carga.id = estado.inventario_carga_id
    ),
    estado.fecha_modificacion,
    CURRENT_TIMESTAMP
)
WHERE estado.fecha_creacion IS NULL;

ALTER TABLE inventario_estado_laboratorio
    ALTER COLUMN fecha_creacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_creacion SET NOT NULL;

ALTER TABLE arka_conciliacion_corrida
    ADD COLUMN IF NOT EXISTS fecha_modificacion TIMESTAMPTZ;

UPDATE arka_conciliacion_corrida
SET fecha_modificacion = COALESCE(
    fecha_modificacion,
    fecha_fin,
    fecha_inicio,
    fecha_solicitud,
    CURRENT_TIMESTAMP
)
WHERE fecha_modificacion IS NULL;

ALTER TABLE arka_conciliacion_corrida
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

UPDATE prestamo_ual_configuracion
SET fecha_creacion = COALESCE(fecha_creacion, fecha_modificacion, CURRENT_TIMESTAMP),
    fecha_modificacion = COALESCE(fecha_modificacion, fecha_creacion, CURRENT_TIMESTAMP)
WHERE fecha_creacion IS NULL OR fecha_modificacion IS NULL;

ALTER TABLE prestamo_ual_configuracion
    ALTER COLUMN fecha_creacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_creacion SET NOT NULL,
    ALTER COLUMN fecha_modificacion SET DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN fecha_modificacion SET NOT NULL;

CREATE OR REPLACE FUNCTION oati_actualizar_fecha_modificacion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.fecha_modificacion := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON reclamacion_sancion;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON reclamacion_sancion
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON festivo_colombia;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON festivo_colombia
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON inventario_carga;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON inventario_carga
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON inventario_carga_fila;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON inventario_carga_fila
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON inventario_identificador;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON inventario_identificador
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON inventario_existencia;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON inventario_existencia
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON inventario_estado_laboratorio;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON inventario_estado_laboratorio
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON arka_conciliacion_corrida;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON arka_conciliacion_corrida
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

DROP TRIGGER IF EXISTS trg_oati_fecha_modificacion ON prestamo_ual_configuracion;
CREATE TRIGGER trg_oati_fecha_modificacion
    BEFORE UPDATE ON prestamo_ual_configuracion
    FOR EACH ROW EXECUTE FUNCTION oati_actualizar_fecha_modificacion();

ALTER TABLE curso
    ADD COLUMN IF NOT EXISTS id BIGINT GENERATED BY DEFAULT AS IDENTITY;

DO $$
DECLARE
    codigo_attnum SMALLINT;
    unique_constraint_name TEXT;
BEGIN
    SELECT attnum
    INTO codigo_attnum
    FROM pg_attribute
    WHERE attrelid = 'capacitacion.curso'::regclass
      AND attname = 'codigo_curso'
      AND NOT attisdropped;

    SELECT conname
    INTO unique_constraint_name
    FROM pg_constraint
    WHERE conrelid = 'capacitacion.curso'::regclass
      AND contype = 'u'
      AND conkey = ARRAY[codigo_attnum]::SMALLINT[]
    LIMIT 1;

    IF unique_constraint_name IS NULL THEN
        ALTER TABLE curso
            ADD CONSTRAINT uq_codigo_curso_curso UNIQUE (codigo_curso);
    ELSIF unique_constraint_name <> 'uq_codigo_curso_curso' THEN
        EXECUTE format(
            'ALTER TABLE curso RENAME CONSTRAINT %I TO uq_codigo_curso_curso',
            unique_constraint_name
        );
    END IF;
END
$$;

DO $$
DECLARE
    id_attnum SMALLINT;
    primary_key_name TEXT;
    dependency RECORD;
BEGIN
    SELECT attnum
    INTO id_attnum
    FROM pg_attribute
    WHERE attrelid = 'capacitacion.curso'::regclass
      AND attname = 'id'
      AND NOT attisdropped;

    IF id_attnum IS NULL THEN
        RAISE EXCEPTION 'No se encontró curso.id para normalizar su clave primaria.';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso'::regclass
          AND contype = 'p'
          AND conkey = ARRAY[id_attnum]::SMALLINT[]
    ) THEN
        FOR dependency IN
            SELECT conrelid, conname
            FROM pg_constraint
            WHERE contype = 'f'
              AND confrelid = 'capacitacion.curso'::regclass
              AND conrelid IN (
                  'capacitacion.curso_laboratorio'::regclass,
                  'capacitacion.equipo_especializado'::regclass,
                  'capacitacion.solicitud_capacitacion'::regclass
              )
        LOOP
            EXECUTE format(
                'ALTER TABLE %s DROP CONSTRAINT %I',
                dependency.conrelid::regclass,
                dependency.conname
            );
        END LOOP;

        SELECT conname
        INTO primary_key_name
        FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso'::regclass
          AND contype = 'p';

        IF primary_key_name IS NOT NULL THEN
            EXECUTE format('ALTER TABLE curso DROP CONSTRAINT %I', primary_key_name);
        END IF;

        ALTER TABLE curso
            ADD CONSTRAINT pk_curso PRIMARY KEY (id);
    END IF;
END
$$;

DO $$
DECLARE
    dependency RECORD;
BEGIN
    FOR dependency IN
        SELECT conrelid, conname
        FROM pg_constraint
        WHERE contype = 'f'
          AND confrelid = 'capacitacion.curso'::regclass
          AND conrelid IN (
              'capacitacion.curso_laboratorio'::regclass,
              'capacitacion.equipo_especializado'::regclass,
              'capacitacion.solicitud_capacitacion'::regclass
          )
    LOOP
        EXECUTE format(
            'ALTER TABLE %s DROP CONSTRAINT %I',
            dependency.conrelid::regclass,
            dependency.conname
        );
    END LOOP;
END
$$;

DO $$
DECLARE
    primary_key_name TEXT;
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'capacitacion.curso_laboratorio'::regclass
          AND attname = 'codigo_curso'
          AND NOT attisdropped
    ) THEN
        ALTER TABLE curso_laboratorio
            ADD COLUMN IF NOT EXISTS curso_id BIGINT,
            ADD COLUMN IF NOT EXISTS ual_id INT;

        UPDATE curso_laboratorio cl
        SET curso_id = curso.id
        FROM curso curso
        WHERE cl.codigo_curso = curso.codigo_curso
          AND cl.curso_id IS NULL;
        UPDATE curso_laboratorio
        SET ual_id = id_laboratorio
        WHERE ual_id IS NULL;

        IF EXISTS (
            SELECT 1 FROM curso_laboratorio
            WHERE curso_id IS NULL OR ual_id IS NULL
        ) THEN
            RAISE EXCEPTION 'No fue posible mapear todas las referencias de curso_laboratorio.';
        END IF;

        FOR primary_key_name IN
            SELECT conname
            FROM pg_constraint
            WHERE conrelid = 'capacitacion.curso_laboratorio'::regclass
              AND contype = 'p'
        LOOP
            EXECUTE format(
                'ALTER TABLE curso_laboratorio DROP CONSTRAINT %I',
                primary_key_name
            );
        END LOOP;

        ALTER TABLE curso_laboratorio
            ALTER COLUMN curso_id SET NOT NULL,
            ALTER COLUMN ual_id SET NOT NULL,
            DROP COLUMN codigo_curso,
            DROP COLUMN id_laboratorio;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso_laboratorio'::regclass
          AND conname = 'pk_curso_laboratorio'
          AND contype = 'p'
    ) THEN
        ALTER TABLE curso_laboratorio
            ADD CONSTRAINT pk_curso_laboratorio PRIMARY KEY (curso_id, ual_id);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso_laboratorio'::regclass
          AND conname = 'fk_curso_laboratorio_curso'
    ) THEN
        ALTER TABLE curso_laboratorio
            ADD CONSTRAINT fk_curso_laboratorio_curso
            FOREIGN KEY (curso_id) REFERENCES curso(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.curso_laboratorio'::regclass
          AND conname = 'fk_curso_laboratorio_ual'
    ) THEN
        ALTER TABLE curso_laboratorio
            ADD CONSTRAINT fk_curso_laboratorio_ual
            FOREIGN KEY (ual_id) REFERENCES ual(ual_id) ON DELETE RESTRICT;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_curso_laboratorio_curso_id
    ON curso_laboratorio(curso_id);
CREATE INDEX IF NOT EXISTS idx_curso_laboratorio_ual_id
    ON curso_laboratorio(ual_id);

DO $$
DECLARE
    primary_key_name TEXT;
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'capacitacion.equipo_especializado'::regclass
          AND attname = 'codigo_curso'
          AND NOT attisdropped
    ) THEN
        ALTER TABLE equipo_especializado
            ADD COLUMN IF NOT EXISTS curso_id BIGINT,
            ADD COLUMN IF NOT EXISTS equipo_id INT;

        UPDATE equipo_especializado asociacion
        SET curso_id = curso.id
        FROM curso curso
        WHERE asociacion.codigo_curso = curso.codigo_curso
          AND asociacion.curso_id IS NULL;
        UPDATE equipo_especializado
        SET equipo_id = id_equipo
        WHERE equipo_id IS NULL;

        IF EXISTS (
            SELECT 1 FROM equipo_especializado
            WHERE curso_id IS NULL OR equipo_id IS NULL
        ) THEN
            RAISE EXCEPTION 'No fue posible mapear todas las referencias de equipo_especializado.';
        END IF;

        FOR primary_key_name IN
            SELECT conname
            FROM pg_constraint
            WHERE conrelid = 'capacitacion.equipo_especializado'::regclass
              AND contype = 'p'
        LOOP
            EXECUTE format(
                'ALTER TABLE equipo_especializado DROP CONSTRAINT %I',
                primary_key_name
            );
        END LOOP;

        ALTER TABLE equipo_especializado
            ALTER COLUMN curso_id SET NOT NULL,
            ALTER COLUMN equipo_id SET NOT NULL,
            DROP COLUMN codigo_curso,
            DROP COLUMN id_equipo;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.equipo_especializado'::regclass
          AND conname = 'pk_equipo_especializado'
          AND contype = 'p'
    ) THEN
        ALTER TABLE equipo_especializado
            ADD CONSTRAINT pk_equipo_especializado PRIMARY KEY (curso_id, equipo_id);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.equipo_especializado'::regclass
          AND conname = 'fk_equipo_especializado_curso'
    ) THEN
        ALTER TABLE equipo_especializado
            ADD CONSTRAINT fk_equipo_especializado_curso
            FOREIGN KEY (curso_id) REFERENCES curso(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.equipo_especializado'::regclass
          AND conname = 'fk_equipo_especializado_equipo'
    ) THEN
        ALTER TABLE equipo_especializado
            ADD CONSTRAINT fk_equipo_especializado_equipo
            FOREIGN KEY (equipo_id) REFERENCES equipo(id) ON DELETE RESTRICT;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_equipo_especializado_curso_id
    ON equipo_especializado(curso_id);
CREATE INDEX IF NOT EXISTS idx_equipo_especializado_equipo_id
    ON equipo_especializado(equipo_id);

ALTER TABLE solicitud_capacitacion
    ADD COLUMN IF NOT EXISTS curso_id BIGINT;

DO $$
DECLARE
    codigo_attnum SMALLINT;
    foreign_key_name TEXT;
BEGIN
    SELECT attnum
    INTO codigo_attnum
    FROM pg_attribute
    WHERE attrelid = 'capacitacion.solicitud_capacitacion'::regclass
      AND attname = 'codigo_curso'
      AND NOT attisdropped;

    IF codigo_attnum IS NOT NULL THEN
        UPDATE solicitud_capacitacion solicitud
        SET curso_id = curso.id
        FROM curso curso
        WHERE solicitud.codigo_curso = curso.codigo_curso
          AND solicitud.curso_id IS NULL;
    END IF;

    IF EXISTS (
        SELECT 1 FROM solicitud_capacitacion
        WHERE curso_id IS NULL
    ) THEN
        RAISE EXCEPTION 'No fue posible mapear todas las referencias de solicitud_capacitacion.';
    END IF;

    ALTER TABLE solicitud_capacitacion
        ALTER COLUMN curso_id SET NOT NULL;

    FOR foreign_key_name IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'capacitacion.solicitud_capacitacion'::regclass
          AND contype = 'f'
          AND confrelid = 'capacitacion.curso'::regclass
          AND conkey = ARRAY[codigo_attnum]::SMALLINT[]
    LOOP
        EXECUTE format(
            'ALTER TABLE solicitud_capacitacion DROP CONSTRAINT %I',
            foreign_key_name
        );
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'capacitacion.solicitud_capacitacion'::regclass
          AND conname = 'fk_solicitud_capacitacion_curso'
          AND contype = 'f'
    ) THEN
        ALTER TABLE solicitud_capacitacion
            ADD CONSTRAINT fk_solicitud_capacitacion_curso
            FOREIGN KEY (curso_id) REFERENCES curso(id) ON DELETE CASCADE;
    END IF;
END
$$;

DROP INDEX IF EXISTS uq_solicitante_documento_codigo_curso_estado_solicitud_capacita;
DROP INDEX IF EXISTS uq_solicitante_documento_curso_estado_solicitud_capacitacion;
CREATE UNIQUE INDEX IF NOT EXISTS idx_solicitud_capacitacion_solicitante_documento_curso_id_estad
    ON solicitud_capacitacion(solicitante_documento, curso_id, estado)
    WHERE estado IN ('pendiente','notificado','notificado_programada');

-- Fase 3 OATI: normaliza nombres sin modificar las definiciones de restricciones ni índices.
CREATE TEMP TABLE _oati_constraint_renames ON COMMIT DROP AS
WITH raw AS (
    SELECT
        constraint_row.oid AS constraint_oid,
        constraint_row.conrelid AS table_oid,
        schema_row.oid AS namespace_oid,
        schema_row.nspname::TEXT AS schema_name,
        table_row.relname::TEXT AS table_name,
        constraint_row.conname::TEXT AS old_name,
        constraint_row.contype,
        constraint_row.conindid AS constraint_index_oid,
        COALESCE(
            (
                SELECT string_agg(attribute_row.attname::TEXT, '_' ORDER BY key_column.ordinality)
                FROM unnest(constraint_row.conkey) WITH ORDINALITY AS key_column(attnum, ordinality)
                JOIN pg_attribute attribute_row
                    ON attribute_row.attrelid = constraint_row.conrelid
                   AND attribute_row.attnum = key_column.attnum
                   AND NOT attribute_row.attisdropped
            ),
            'regla'
        ) AS column_names,
        referenced_table.relname::TEXT AS referenced_table
    FROM pg_constraint constraint_row
    JOIN pg_class table_row ON table_row.oid = constraint_row.conrelid
    JOIN pg_namespace schema_row ON schema_row.oid = table_row.relnamespace
    LEFT JOIN pg_class referenced_table ON referenced_table.oid = constraint_row.confrelid
    WHERE schema_row.nspname IN (
        'core', 'inventarios', 'prestamos', 'capacitacion', 'certificados',
        'encuentros', 'hojas_vida', 'sanciones', 'auditoria'
    )
      AND constraint_row.contype IN ('p', 'f', 'u', 'c')
),
named AS (
    SELECT
        raw.*,
        CASE raw.contype
            WHEN 'p' THEN LEFT('pk_' || raw.table_name, 63)
            WHEN 'f' THEN LEFT('fk_' || raw.table_name || '_' || raw.referenced_table, 63)
            WHEN 'u' THEN LEFT('uq_' || raw.column_names || '_' || raw.table_name, 63)
            WHEN 'c' THEN LEFT('ck_' || raw.column_names || '_' || raw.table_name, 63)
        END AS base_name
    FROM raw
),
ranked AS (
    SELECT
        named.*,
        COUNT(*) OVER (
            PARTITION BY
                CASE WHEN named.contype IN ('p', 'u') THEN named.namespace_oid ELSE named.table_oid END,
                CASE WHEN named.contype IN ('p', 'u') THEN 'namespace' ELSE 'table' END,
                named.base_name
        ) AS candidate_count,
        ROW_NUMBER() OVER (
            PARTITION BY
                CASE WHEN named.contype IN ('p', 'u') THEN named.namespace_oid ELSE named.table_oid END,
                CASE WHEN named.contype IN ('p', 'u') THEN 'namespace' ELSE 'table' END,
                named.base_name
            ORDER BY (named.old_name = named.base_name) DESC, named.table_oid, named.old_name
        ) AS candidate_rank
    FROM named
)
SELECT
    ranked.constraint_oid,
    ranked.table_oid,
    ranked.namespace_oid,
    ranked.schema_name,
    ranked.table_name,
    ranked.old_name,
    ranked.contype,
    ranked.constraint_index_oid,
    CASE
        WHEN ranked.candidate_rank > 1 THEN
            LEFT(
                ranked.base_name,
                63 - LENGTH('_aux_' || ranked.candidate_rank::TEXT)
            ) || '_aux_' || ranked.candidate_rank::TEXT
        ELSE ranked.base_name
    END AS new_name,
    'oati_tmp_c_' || SUBSTRING(MD5(ranked.table_oid::TEXT || ':' || ranked.old_name), 1, 24) AS temp_name
FROM ranked;

CREATE TEMP TABLE _oati_index_renames ON COMMIT DROP AS
WITH raw AS (
    SELECT
        index_row.indexrelid AS index_oid,
        index_row.indrelid AS table_oid,
        schema_row.oid AS namespace_oid,
        schema_row.nspname::TEXT AS schema_name,
        table_row.relname::TEXT AS table_name,
        index_relation.relname::TEXT AS old_name,
        COALESCE(
            (
                SELECT string_agg(
                    CASE
                        WHEN key_column.attnum = 0 THEN 'aux'
                        ELSE attribute_row.attname::TEXT
                    END,
                    '_' ORDER BY key_column.ordinality
                )
                FROM unnest(index_row.indkey) WITH ORDINALITY AS key_column(attnum, ordinality)
                LEFT JOIN pg_attribute attribute_row
                    ON attribute_row.attrelid = index_row.indrelid
                   AND attribute_row.attnum = key_column.attnum
                   AND NOT attribute_row.attisdropped
                WHERE key_column.ordinality <= index_row.indnkeyatts
            ),
            'aux'
        ) AS column_names,
        pg_get_indexdef(index_row.indexrelid) AS index_definition
    FROM pg_index index_row
    JOIN pg_class table_row ON table_row.oid = index_row.indrelid
    JOIN pg_class index_relation ON index_relation.oid = index_row.indexrelid
    JOIN pg_namespace schema_row ON schema_row.oid = table_row.relnamespace
    WHERE schema_row.nspname IN (
        'core', 'inventarios', 'prestamos', 'capacitacion', 'certificados',
        'encuentros', 'hojas_vida', 'sanciones', 'auditoria'
    )
      AND NOT EXISTS (
          SELECT 1
          FROM pg_constraint constraint_row
          WHERE constraint_row.conindid = index_row.indexrelid
      )
),
named AS (
    SELECT
        raw.*,
        LEFT('idx_' || raw.table_name || '_' || raw.column_names, 63) AS base_name
    FROM raw
),
ranked AS (
    SELECT
        named.*,
        COUNT(*) OVER (
            PARTITION BY named.namespace_oid, named.base_name
        ) AS candidate_count,
        ROW_NUMBER() OVER (
            PARTITION BY named.namespace_oid, named.base_name
            ORDER BY
                (named.old_name = named.base_name) DESC,
                named.table_oid,
                named.index_definition,
                named.old_name
        ) AS candidate_rank
    FROM named
)
SELECT
    ranked.index_oid,
    ranked.table_oid,
    ranked.namespace_oid,
    ranked.schema_name,
    ranked.table_name,
    ranked.old_name,
    CASE
        WHEN ranked.candidate_rank > 1 THEN
            LEFT(
                ranked.base_name,
                63 - LENGTH('_aux_' || ranked.candidate_rank::TEXT)
            ) || '_aux_' || ranked.candidate_rank::TEXT
        ELSE ranked.base_name
    END AS new_name,
    'oati_tmp_i_' || SUBSTRING(MD5(ranked.index_oid::TEXT || ':' || ranked.old_name), 1, 24) AS temp_name
FROM ranked;

DO $$
DECLARE
    conflict RECORD;
BEGIN
    SELECT table_name, new_name
    INTO conflict
    FROM _oati_constraint_renames
    GROUP BY table_oid, table_name, new_name
    HAVING COUNT(*) > 1
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Colisión de nombres OATI para restricciones en %.%', conflict.table_name, conflict.new_name;
    END IF;

    SELECT new_name
    INTO conflict
    FROM _oati_constraint_renames
    WHERE contype IN ('p', 'u')
    GROUP BY namespace_oid, new_name
    HAVING COUNT(*) > 1
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Colisión de nombres OATI para índices de restricciones: %', conflict.new_name;
    END IF;

    SELECT new_name
    INTO conflict
    FROM _oati_index_renames
    GROUP BY namespace_oid, new_name
    HAVING COUNT(*) > 1
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Colisión de nombres OATI para índices: %', conflict.new_name;
    END IF;

    SELECT constraint_map.table_name, constraint_map.new_name
    INTO conflict
    FROM _oati_constraint_renames constraint_map
    JOIN pg_constraint existing_constraint
        ON existing_constraint.conrelid = constraint_map.table_oid
       AND existing_constraint.conname::TEXT = constraint_map.new_name
       AND existing_constraint.oid <> constraint_map.constraint_oid
    WHERE NOT EXISTS (
        SELECT 1
        FROM _oati_constraint_renames planned_constraint
        WHERE planned_constraint.constraint_oid = existing_constraint.oid
          AND planned_constraint.old_name <> planned_constraint.new_name
    )
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'El nombre de restricción OATI %.% ya está ocupado.', conflict.table_name, conflict.new_name;
    END IF;

    SELECT constraint_map.new_name
    INTO conflict
    FROM _oati_constraint_renames constraint_map
    JOIN pg_class existing_relation
        ON existing_relation.relnamespace = constraint_map.namespace_oid
       AND existing_relation.relname::TEXT = constraint_map.new_name
       AND existing_relation.oid <> constraint_map.constraint_index_oid
    WHERE constraint_map.contype IN ('p', 'u')
      AND NOT EXISTS (
          SELECT 1
          FROM _oati_constraint_renames planned_constraint
          WHERE planned_constraint.constraint_index_oid = existing_relation.oid
            AND planned_constraint.old_name <> planned_constraint.new_name
      )
      AND NOT EXISTS (
          SELECT 1
          FROM _oati_index_renames planned_index
          WHERE planned_index.index_oid = existing_relation.oid
            AND planned_index.old_name <> planned_index.new_name
      )
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'El nombre de índice OATI para una restricción ya está ocupado: %', conflict.new_name;
    END IF;

    SELECT index_map.new_name
    INTO conflict
    FROM _oati_index_renames index_map
    JOIN pg_class existing_relation
        ON existing_relation.relnamespace = index_map.namespace_oid
       AND existing_relation.relname::TEXT = index_map.new_name
       AND existing_relation.oid <> index_map.index_oid
    WHERE NOT EXISTS (
        SELECT 1
        FROM _oati_index_renames planned_index
        WHERE planned_index.index_oid = existing_relation.oid
          AND planned_index.old_name <> planned_index.new_name
    )
      AND NOT EXISTS (
          SELECT 1
          FROM _oati_constraint_renames planned_constraint
          WHERE planned_constraint.constraint_index_oid = existing_relation.oid
            AND planned_constraint.old_name <> planned_constraint.new_name
      )
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'El nombre de índice OATI ya está ocupado: %', conflict.new_name;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM _oati_constraint_renames constraint_map
        JOIN pg_constraint existing_constraint
            ON existing_constraint.conrelid = constraint_map.table_oid
           AND existing_constraint.conname::TEXT = constraint_map.temp_name
    ) OR EXISTS (
        SELECT 1
        FROM _oati_constraint_renames constraint_map
        JOIN pg_class existing_relation
            ON existing_relation.relnamespace = constraint_map.namespace_oid
           AND existing_relation.relname::TEXT = constraint_map.temp_name
        WHERE constraint_map.contype IN ('p', 'u')
    ) THEN
        RAISE EXCEPTION 'Un nombre temporal de restricción OATI ya está ocupado.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM _oati_index_renames index_map
        JOIN pg_class existing_relation
            ON existing_relation.relnamespace = index_map.namespace_oid
           AND existing_relation.relname::TEXT = index_map.temp_name
    ) THEN
        RAISE EXCEPTION 'Un nombre temporal de índice OATI ya está ocupado.';
    END IF;
END
$$;

DO $$
DECLARE
    rename_row RECORD;
BEGIN
    FOR rename_row IN
        SELECT schema_name, table_name, old_name, temp_name
        FROM _oati_constraint_renames
        WHERE old_name <> new_name
        ORDER BY schema_name, table_name, old_name
    LOOP
        EXECUTE format(
            'ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I',
            rename_row.schema_name,
            rename_row.table_name,
            rename_row.old_name,
            rename_row.temp_name
        );
    END LOOP;

    FOR rename_row IN
        SELECT schema_name, old_name, temp_name
        FROM _oati_index_renames
        WHERE old_name <> new_name
        ORDER BY schema_name, old_name
    LOOP
        EXECUTE format(
            'ALTER INDEX %I.%I RENAME TO %I',
            rename_row.schema_name,
            rename_row.old_name,
            rename_row.temp_name
        );
    END LOOP;

    FOR rename_row IN
        SELECT schema_name, table_name, temp_name, new_name
        FROM _oati_constraint_renames
        WHERE old_name <> new_name
        ORDER BY schema_name, table_name, old_name
    LOOP
        EXECUTE format(
            'ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I',
            rename_row.schema_name,
            rename_row.table_name,
            rename_row.temp_name,
            rename_row.new_name
        );
    END LOOP;

    FOR rename_row IN
        SELECT schema_name, temp_name, new_name
        FROM _oati_index_renames
        WHERE old_name <> new_name
        ORDER BY schema_name, old_name
    LOOP
        EXECUTE format(
            'ALTER INDEX %I.%I RENAME TO %I',
            rename_row.schema_name,
            rename_row.temp_name,
            rename_row.new_name
        );
    END LOOP;
END
$$;

DROP SCHEMA IF EXISTS milab RESTRICT;

COMMIT;
