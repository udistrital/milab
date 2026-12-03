# Gua de instalacion BD (DBA)

Este documento describe como instalar el esquema y la precarga base de MILab en PostgreSQL.

## Requisitos

- PostgreSQL 13+ (se ha usado postgres:latest en Docker)
- Permisos para CREATE EXTENSION pgcrypto
- Un usuario con permisos de crear tablas, indices y claves foraneas

## Archivos

- `prod/db_structure.sql`: estructura completa, ajustes idempotentes, constraints e indices.
- `prod/db_seed_system.sql`: catalogos base y bootstrap del modelo RBAC.
- `prod/db_structure_prestamos.sql` / `prod/db_seed_prestamos.sql`: estructura y menus del modulo de prestamos.
- `prod/db_structure_certificacion.sql` / `prod/db_seed_certificacion.sql`: estructura y catalogos de certificacion.
- `preprod/db_structure_inventarios.sql` / `preprod/db_seed_inventarios.sql`: estructura y menus/permisos del modulo de inventarios.
- `preprod/db_structure_hojas_vida.sql` / `preprod/db_seed_hojas_vida.sql`: estructura y datos base de hojas de vida.
- [sql/20261008_hotfix_sanciones_dependencias.sql](../sql/20261008_hotfix_sanciones_dependencias.sql): actualiza categorías, reclamaciones y jerarquía de dependencias en bases existentes con los esquemas funcionales creados.
- [sql/20261010_hotfix_monitor_schema_permissions.sql](../sql/20261010_hotfix_monitor_schema_permissions.sql): provisiona monitor y asignaciones operativas cuando faltan en una base existente.
- [sql/20261021_encuentros_permissions.sql](../sql/20261021_encuentros_permissions.sql): concede permisos de Encuentros a los roles que ya acceden a sanciones.
- [sql/20261021_gestor_laboratorio.sql](../sql/20261021_gestor_laboratorio.sql): inicializa el rol, su acceso administrativo y la gestión global de encuentros en bases existentes.
- `sql/20261021_coordinador_ual_encargado.sql`: migración histórica; su creación y recuperación de asignaciones ya están incluidas en `preprod/db_structure_inventarios.sql`. No ejecutar después del DDL canónico.
- [sql/20261023_encuentros_app_permissions.sql](../sql/20261023_encuentros_app_permissions.sql): garantiza permisos de lectura y escritura para el usuario PostgreSQL `milab_app` en las tablas de Encuentros.
- `preprod/db_seed_pruebas_ofuscado.sql`: datos de prueba derivados del libro ofuscado; se ejecuta solo al reconstruir el ambiente de pruebas, nunca en producción.
- scripts/generate_ofuscado_seed.py: regenera el seed anterior desde el libro ofuscado y el catalogo del sistema.
- db_seed_pruebas_local.sql: precarga local de pruebas (NO usar en produccion).

## Orden de ejecucion

Ejecutar en este orden:

1. `prod/db_structure.sql`
2. `prod/db_structure_prestamos.sql`
3. `prod/db_structure_certificacion.sql`
4. `preprod/db_structure_inventarios.sql`
5. `preprod/db_structure_hojas_vida.sql`
6. `prod/db_seed_system.sql`
7. `prod/db_seed_prestamos.sql`
8. `prod/db_seed_certificacion.sql`
9. `preprod/db_seed_inventarios.sql`
10. `preprod/db_seed_hojas_vida.sql`
11. `preprod/db_seed_pruebas_ofuscado.sql` (solo al reconstruir el ambiente de pruebas)
12. `preprod/db_structure_inventarios.sql` (normalización final OATI después de todos los DDL y seeds)

## Comandos recomendados (psql)

Reemplazar variables de conexion segun el ambiente.

1. Estructura base y permisos:

psql -h <host> -p <port> -U <user> -d <db> -f prod/db_structure.sql
psql -h <host> -p <port> -U <user> -d <db> -f prod/db_structure_prestamos.sql
psql -h <host> -p <port> -U <user> -d <db> -f prod/db_structure_certificacion.sql
psql -h <host> -p <port> -U <user> -d <db> -f preprod/db_structure_inventarios.sql
psql -h <host> -p <port> -U <user> -d <db> -f preprod/db_structure_hojas_vida.sql

2. Catalogos y RBAC:

psql -h <host> -p <port> -U <user> -d <db> -f prod/db_seed_system.sql
psql -h <host> -p <port> -U <user> -d <db> -f prod/db_seed_prestamos.sql
psql -h <host> -p <port> -U <user> -d <db> -f prod/db_seed_certificacion.sql
psql -h <host> -p <port> -U <user> -d <db> -f preprod/db_seed_inventarios.sql
psql -h <host> -p <port> -U <user> -d <db> -f preprod/db_seed_hojas_vida.sql
psql -v ON_ERROR_STOP=1 -h <host> -p <port> -U <user> -d <db> -f preprod/db_seed_pruebas_ofuscado.sql
psql -v ON_ERROR_STOP=1 -h <host> -p <port> -U <user> -d <db> -f preprod/db_structure_inventarios.sql
```

Para actualizar una base existente con el rol Gestor de laboratorio y habilitar su gestión
global de encuentros, aplicar antes del despliegue:

```sh
psql -v ON_ERROR_STOP=1 -h <host> -p <port> -U <user> -d <db> -f sql/20261021_gestor_laboratorio.sql
```

Después del despliegue, un administrador también puede abrir **Configuración → Roles** y usar
**Verificar y configurar**. La acción reutiliza el rol `gestor_laboratorio`, completa de forma
transaccional los permisos de menú faltantes y puede repetirse sin duplicar registros; no asigna
el rol a cuentas. Si el usuario de conexión de la aplicación no tiene permisos de escritura sobre
`rol`, `menu_item` y `rol_permiso`, debe aplicarse la migración con una cuenta DBA.

Si el monitoreo muestra `relation "coordinador_ual_encargado" does not exist`, detener la
aplicación y volver a aplicar el DDL canónico de inventarios, que crea la tabla y recupera las
asignaciones desde las cargas aprobadas:

```sh
psql -v ON_ERROR_STOP=1 -h <host> -p <port> -U <user> -d <db> -f preprod/db_structure_inventarios.sql
```

Si el usuario de conexión de la aplicación no puede crear o actualizar eventos de Encuentros,
aplique esta migración como DBA o propietario de los objetos. Concede `SELECT`, `INSERT` y
`UPDATE` sobre sus tablas y `USAGE`/`SELECT` sobre las secuencias `id`; no concede `DELETE`
ni privilegios de propietario. El nombre `milab_app` debe coincidir con el usuario que muestra
el diagnóstico de producción:

```sh
psql -v ON_ERROR_STOP=1 -h <host> -p <port> -U <user> -d <db> -f sql/20261023_encuentros_app_permissions.sql
```

La estructura de `horario_sala` usada por Horarios UAL incluye las columnas `asignatura` y
`docente`, y la configuración de festivos utiliza la tabla `festivo_colombia`. Ambos cambios se
declaran en `preprod/db_structure_inventarios.sql` junto con los demás cambios de esquema de
inventarios. En bases existentes, volver a aplicar ese archivo después de
`prod/db_structure_prestamos.sql`; los horarios previamente importados deben cargarse de nuevo
para registrar esos datos.

El submenú de Festivos colombianos y su permiso exclusivo para el rol `admin` se declaran en
`preprod/db_seed_inventarios.sql`. La configuración permite importar festivos nacionales de
Colombia desde Nager.Date (`https://date.nager.at/api/v3/PublicHolidays/{año}/CO`) y agregar o
desactivar fechas manualmente. Las fechas desactivadas se conservan para historial y no se usan
en la validación de horarios.

El módulo **Configuración → Período académico** consulta `periodo_academico/A` en el servicio
OATI definido por `OATI_SERVICE_NAME` (por ejemplo, `academica_pruebas` en pruebas). El historial
y la alerta persistente para laboratoristas se derivan de `periodo_academico_historial`; no se
crea una tabla de notificaciones duplicada. La estructura y el permiso exclusivo para `admin`
se agregan mediante `preprod/db_structure_inventarios.sql` y `preprod/db_seed_inventarios.sql`.

El seed ofuscado se aplica como último paso únicamente durante la reconstrucción completa
del ambiente de pruebas. El pipeline no lo ejecuta en despliegues que conservan la base
existente; no debe aplicarse en producción.

Para regenerar el seed a partir del Excel ofuscado:

```sh
python3 scripts/generate_ofuscado_seed.py
```

El seed de pruebas es aditivo e idempotente; no borra tablas ni registros. Ajusta las
facultades del catalogo a los IDs del libro, crea dependencias de prueba según los
conteos del libro y distribuye UALs existentes de forma deterministica entre esas
dependencias, dejando algunos UALs directamente en cada facultad para probar ambos
alcances. Distribuye coordinadores entre alcance de facultad, dependencia o UAL;
asigna laboratoristas según las sanciones cuando existe esa relacion y completa los
que no tienen relacion explicita de manera deterministica. Los nombres de UAL de
sanciones sin coincidencia exacta se asignan a UALs ya existentes del seed del sistema.
Estas asignaciones son datos sinteticos para cubrir casos de prueba, no representan
asignaciones oficiales. No crea UALs nuevos.

## Consideraciones

- db_seed_system.sql crea roles, menus, permisos y dos usuarios admin por defecto.
  Se recomienda cambiar las credenciales y correos en produccion.
- Respete el orden indicado: cada seed se ejecuta despues de su estructura y el seed
  de inventarios necesita los roles y menus base creados por db_seed_system.sql.
- db_structure_inventarios.sql migra los campos descriptivos antiguos de equipo a
  inventario y crea equipo_catalogo. Debe ejecutarse antes de los seeds de Certificacion
  e Inventarios.
- Para una instalacion nueva, conserve el orden de ejecucion anterior. En una base existente
  que aun tenga cursos y relaciones por codigo, detenga la aplicacion y ejecute primero
  preprod/db_structure_inventarios.sql; despues ejecute prod/db_structure_certificacion.sql.
  Ejecute ambos seeds y despliegue la aplicacion nueva antes de reanudar el servicio. El DDL
  de Certificacion aborta explicitamente si detecta la estructura antigua sin migrar.
- En la fase OATI, db_structure_inventarios.sql agrega y completa metadatos estándar donde
  faltan, conserva fecha_ultima_modificacion de config_facultad_multas como equivalente
  existente y mantiene fecha_modificacion en las entidades modificables mediante triggers.
- La fase 2 usa curso.id como clave primaria, conserva codigo_curso como clave única y
  renombra cursos a curso. Las relaciones internas usan curso_id; curso_laboratorio usa
  ual_id y equipo_especializado usa equipo_id. Las solicitudes conservan codigo_curso
  como snapshot histórico, además de su FK curso_id.
- La fase 3 normaliza en sitio los nombres de restricciones e índices con prefijos pk_, fk_,
  uq_, ck_ e idx_. No cambia sus definiciones; detecta colisiones antes de renombrar y usa
  nombres temporales para permitir cambios sin conflictos. Ejecútela con la aplicación
  detenida y despliegue la versión correspondiente antes de reanudar el servicio. En una
  instalación completa, vuelva a ejecutar db_structure_inventarios.sql después de todos los
  scripts de estructura y seeds para normalizar también los objetos creados posteriormente.
- Fase 4 OATI: se aprobó como objetivo una sola base PostgreSQL (`dbmilab`) con esquemas
  funcionales. El inventario de la EC2 de pruebas encontró 79 tablas y 139 claves foráneas
  en `milab`; la siguiente matriz es una propuesta inicial de propiedad funcional:

  | Esquema propuesto | Tablas |
  | --- | --- |
  | `core` | `coordinador`, `coordinador_facultad`, `dependencia_facultad`, `laboratorista`, `laboratorista_ual`, `menu_item`, `monitor`, `perfil_docente`, `perfil_estudiante`, `periodo_academico_historial`, `rol`, `rol_permiso`, `ual`, `usuario`, `usuario_rol`, `usuario_ual_rol_operativo` |
  | `inventarios` | `arka_conciliacion_alerta`, `arka_conciliacion_corrida`, `arka_conciliacion_detalle`, `arka_conciliacion_ual`, `coordinador_ual_encargado`, `equipo`, `inventario`, `inventario_auditoria`, `inventario_carga`, `inventario_carga_fila`, `inventario_estado_laboratorio`, `inventario_existencia`, `inventario_identificador` |
  | `prestamos` | `asignatura`, `asignatura_practica`, `cola_solicitud`, `email_notification`, `entrega_equipo`, `esquema_practica_ual`, `facultad_modulo_acceso`, `festivo_colombia`, `horario_equipo`, `horario_sala`, `incidencia`, `parametrizacion`, `parametro_practica_facultad`, `practica`, `prestamo_activacion_laboratorio`, `prestamo_laboratorista_medalla`, `prestamo_ual_configuracion`, `reserva_practica`, `sala`, `solicitud_prestamo` |
  | `capacitacion` | `asistencia_capacitacion`, `certificacion_usuario`, `curso`, `curso_laboratorio`, `equipo_especializado`, `inscripcion_sesion_capacitacion`, `sesion_capacitacion`, `solicitud_capacitacion` |
  | `certificados` | `certificado_docente`, `certificado_estudiante` |
  | `encuentros` | `encuentro_asistencia`, `encuentro_asistencia_correccion`, `encuentro_certificado`, `encuentro_certificado_version`, `encuentro_envio_certificado`, `encuentro_evento`, `encuentro_logro`, `encuentro_participante` |
  | `hojas_vida` | `hoja_vida`, `hoja_vida_baja`, `hoja_vida_config_campos`, `hoja_vida_documento`, `hoja_vida_historial`, `mantenimiento`, `mantenimiento_config` |
  | `sanciones` | `categoria_sancion`, `config_facultad_multas`, `multa`, `reclamacion_sancion` |
  | `auditoria` | `log` |

  La matriz de propiedad sigue siendo propuesta y debe validarse con los responsables
  funcionales para cerrar formalmente la fase 4. En la clasificación actual, 75 de las 139
  claves foráneas cruzan dominios: Capacitación depende
  de Core (11), Inventarios (1) y Préstamos (2); Certificados de Core (2); Encuentros de
  Core (12); Hojas de Vida de Inventarios (4); Inventarios de Core (14); Préstamos de Core
  (19) e Inventarios (4); y Sanciones de Core (6). Mantener una sola base permite conservar
  esas claves foráneas entre esquemas; separarlas en bases distintas trasladaría esa
  integridad a la aplicación. `log` se propone como auditoría porque lo escriben varios
  módulos.

  La aplicación conserva una sola base y usa `DB_SEARCH_PATH` para resolver las consultas no
  cualificadas (`core,inventarios,prestamos,capacitacion,certificados,encuentros,hojas_vida,sanciones,auditoria`).
  El fallback antiguo `DB_SCHEMA` se retiró del código en el commit `3bd2e9d` y se desplegó y
  verificó en el ambiente de pruebas con el run #1390. La retirada en producción requiere un
  despliegue separado aprobado. La aplicación usa los esquemas funcionales por defecto y los scripts
  de estructura y semillas apuntan a esos esquemas; `db_structure_inventarios.sql` migra los
  objetos existentes desde `milab` y, al final de la secuencia completa, elimina el esquema
  vacío con `DROP SCHEMA ... RESTRICT`. Como otros scripts de instalación lo crean para
  compatibilidad, vuelva a aplicar `db_structure_inventarios.sql` después de todas las semillas.

  La fase 4 fue desplegada en el ambiente de pruebas. Los runs [#1385](https://github.com/udistrital/milab/actions/runs/47129121769)
  (recreación limpia y despliegue) y [#1386](https://github.com/udistrital/milab/actions/runs/47131181124)
  (migración incremental y despliegue) finalizaron correctamente. Esto valida el ambiente de
  pruebas, no es evidencia de respaldo/restauración ensayados en producción.

  **Fase 5 — cierre controlado:** antes de migrar una base con datos, detener escrituras,
  generar un respaldo PostgreSQL en formato custom fuera del repositorio y comprobar que el
  archivo se puede listar y restaurar en una base aislada:

  ```sh
  pg_dump --format=custom --file="$BACKUP_FILE" "$DATABASE_URL"
  pg_restore --list "$BACKUP_FILE" >/dev/null
  pg_restore --exit-on-error --dbname="$RESTORE_TEST_DATABASE_URL" "$BACKUP_FILE"
  ```

  Registrar conteos exactos de las tablas de negocio antes y después, considerando los
  renombres aprobados (`facultad` → `dependencia_facultad`, `cursos` → `curso`), y conservar
  el reporte con el respaldo. Después de la migración, verificar que `milab` no contenga
  objetos de relación, que no haya claves foráneas sin validar ni índices inválidos, y probar
  los flujos funcionales de cada módulo. El cambio de CI incluido en esta fase detiene el paso
  si encuentra objetos en `milab`, claves foráneas no validadas o índices inválidos.

  Para revertir, no ejecutar renombres inversos manualmente: detener la aplicación, restaurar
  el respaldo en una base aislada, validar sus conteos e integridad y volver a apuntar la
  aplicación a esa base con la versión anterior. Mantener el respaldo según la política aprobada
  por DBA.

  **Verificación de cierre en EC2 de pruebas (2026-12-03):** los runs [#1388](https://github.com/udistrital/milab/actions/runs/47137352170)
  (migración incremental) y [#1389](https://github.com/udistrital/milab/actions/runs/47138571963)
  (recreación limpia) finalizaron correctamente. La aplicación consultó `dbmilab` desde `core`
  con `DB_SEARCH_PATH` limitado a los nueve esquemas funcionales. Se verificaron los nueve
  esquemas, cero objetos en `milab`, cero FKs sin validar y cero índices inválidos/no listos.
  El respaldo custom se listó y restauró en una base aislada; coincidieron los conteos de las
  79 tablas y se repitieron correctamente las verificaciones de integridad. La base temporal
  de restauración fue eliminada. El respaldo se conserva fuera del repositorio en
  `/opt/milab-backups/phase5/milab_dbmilab_20261203_1031.dump` con permisos `0600`.

  El esquema vacío `milab` fue retirado físicamente de la EC2 de pruebas tras la aprobación
  registrada. La prueba HTTP pública redirigió a `/milab/`; los flujos funcionales autenticados
  por módulo siguen requiriendo validación de usuario. La matriz de propiedad funcional de las
  79 tablas y 139 FKs aún debe ser validada por los responsables de dominio para cerrar formalmente
  la fase 4. El run [#1390](https://github.com/udistrital/milab/actions/runs/47150022845), para el
  commit `3bd2e9d`, completó análisis, pruebas y despliegue incremental en pruebas. La verificación
  posterior confirmó ambos contenedores en ejecución y, usando el pool de la aplicación,
  `dbmilab|core`, el esquema `milab` ausente y 79 tablas funcionales; la auditoría directa registró
  139 FKs (75 entre esquemas), cero FKs sin validar y cero índices inválidos. Estas evidencias
  corresponden a pruebas; no certifican un despliegue en producción.
- El seed conserva ON CONFLICT (codigo_curso) en curso, pero inserta las relaciones por
  ID. db_structure_inventarios.sql migra en sitio los datos existentes y
  db_structure_certificacion.sql define o valida el esquema final. Aplique ambos scripts
  en el orden correspondiente al tipo de despliegue descrito arriba.
- En las tablas de Inventarios, las referencias a inventario_carga se llaman
  inventario_carga_id; en Conciliaciones ARKA, las referencias a la corrida se llaman
  arka_conciliacion_corrida_id. El script renombra esas columnas en sitio y la aplicación
  conserva los nombres anteriores sólo en las respuestas públicas que ya los exponen.
- db_seed_inventarios.sql amplía valor_compra y costo a NUMERIC(20,7); ejecútelo después de
  db_structure_hojas_vida.sql, conforme al orden indicado.
- db_seed_inventarios.sql se ejecuta despues de db_seed_certificacion.sql porque
  crea relaciones de equipo especializado para los cursos de prueba.
- En una base existente, aplique `sql/20261021_gestor_laboratorio.sql` antes de
  desplegar la aplicacion. El script de instalacion completa ya crea el rol y su
  opcion administrativa desde `db_seed_system.sql`.
- equipo conserva su id y solo los datos operativos; consultas descriptivas deben usar
  la vista equipo_catalogo, que proyecta la informacion canonica de inventario.
- En una base existente, detenga la aplicacion antes de ejecutar la migracion y despliegue la
  versión de aplicación correspondiente antes de reanudarla; la fase 2 cambia nombres de
  columnas en sitio y no contempla coexistencia entre versiones. El script conserva los ids y
  migrará los equipos sin vínculo a registros tipo legado.
- Este mismo script crea coordinador_ual_encargado, requerido por inventarios, facultades,
  coordinadores registrados y dashboard. Recupera el encargado de la primera carga aprobada
  de cada UAL (fecha de resolucion e ID), conserva relaciones existentes y dirige las cargas
  pendientes al encargado. Debe ejecutarse antes de iniciar la nueva version de la aplicacion.
- La misma estructura de inventarios crea las tablas de corridas, snapshots y alertas de
  Conciliaciones ARKA. Las corridas fallidas no reemplazan el ultimo snapshot exitoso.
- Para habilitar Conciliaciones ARKA, configura `OATI_CLIENT_ID` y `OATI_SECRET` en el entorno
  seguro de la aplicacion. El cliente reutiliza el token OAuth de OATI y su caché; nunca guardes
  las credenciales ni el token en el repositorio. `OATI_TOKEN_URL` conserva su valor por defecto
  salvo que el ambiente requiera uno distinto. Fuera de produccion se usan por defecto las URL
  de pruebas documentadas en la aplicacion. En produccion ambas URL (`ARKA_API_BASE_URL` y
  `ARKA_TERCEROS_API_BASE_URL`) deben configurarse explicitamente y el servicio nunca reutiliza
  las URL de pruebas.
- El worker procesa las corridas en segundo plano y programa la conciliacion mensual el dia 1
  a las 02:00, hora de Bogota. El proceso puede deshabilitarse con
  `ARKA_RECONCILIATION_ENABLED=false`.
- La creación de coordinador_ual_encargado y la recuperación de encargados desde cargas
  aprobadas están incluidas en db_structure_inventarios.sql. No ejecute después la migración
  histórica sql/20261021_coordinador_ual_encargado.sql: usa la columna carga_id antigua.
- Los scripts son idempotentes en la mayoria de operaciones, pero no sustituyen una
  migracion formal si hay cambios mayores.
- Si no se permite CREATE EXTENSION pgcrypto, ejecutar la extension como superusuario
  o pedir al DBA que la habilite.

## Verificacion rapida

Consultas sugeridas despues de ejecutar los scripts:

- Tablas base:
  SELECT COUNT(_) FROM rol;
  SELECT COUNT(_) FROM menu_item;
  SELECT COUNT(\*) FROM rol_permiso;

- Usuarios admin:
  SELECT u.documento, u.correo, r.nombre AS rol
  FROM usuario u
  JOIN usuario_rol ur ON ur.usuario_id = u.id
  JOIN rol r ON r.id = ur.rol_id
  WHERE r.nombre = 'admin';

## Alcance

Este flujo instala la base limpia con catalogos y menus de los modulos descritos. No
incluye datos piloto ni precargas locales (db_seed_pruebas_local.sql).
