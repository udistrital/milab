# Gua de instalacion BD (DBA)

Este documento describe como instalar el esquema y la precarga base de MILab en PostgreSQL.

Las instalaciones nuevas usan exclusivamente el esquema de aplicación `milab`. El código fija
`search_path=milab`; `DB_SEARCH_PATH` y `DB_SCHEMA` no habilitan otros esquemas. Este cambio no
migra bases existentes: si una base aún usa esquemas modulares, no ejecutes esta secuencia en
ella hasta completar una migración independiente, respaldada y validada.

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
- [sql/20261008_hotfix_sanciones_dependencias.sql](../sql/20261008_hotfix_sanciones_dependencias.sql): actualiza categorías, reclamaciones y jerarquía de dependencias en bases que ya usan `milab`.
- [sql/20261010_hotfix_monitor_schema_permissions.sql](../sql/20261010_hotfix_monitor_schema_permissions.sql): provisiona monitor y asignaciones operativas cuando faltan en una base existente.
- [sql/20261021_encuentros_permissions.sql](../sql/20261021_encuentros_permissions.sql): concede permisos de Encuentros a los roles que ya acceden a sanciones, dentro de `milab`.
- [sql/20261021_gestor_laboratorio.sql](../sql/20261021_gestor_laboratorio.sql): inicializa el rol, su acceso administrativo y la gestión global de encuentros en bases existentes.
- `sql/20261021_coordinador_ual_encargado.sql`: migración histórica; su creación y recuperación de asignaciones ya están incluidas en `preprod/db_structure_inventarios.sql`. No ejecutar después del DDL canónico.
- [sql/20261023_encuentros_app_permissions.sql](../sql/20261023_encuentros_app_permissions.sql): garantiza permisos de lectura y escritura para el usuario PostgreSQL `milab_app` en las tablas de Encuentros en `milab`.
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

## Modelo y consideraciones actuales

- Las tablas, vistas, secuencias, restricciones e índices de la aplicación se crean y consultan en el único esquema PostgreSQL `milab`. `public` y los esquemas internos de PostgreSQL no son esquemas de aplicación.
- La configuración fija `search_path=milab`. `DB_SEARCH_PATH` y `DB_SCHEMA` no seleccionan otros esquemas.
- El orden de instalación anterior instala primero las estructuras `prod` y luego las estructuras y semillas `preprod`. `db_structure_inventarios.sql` normaliza restricciones e índices únicamente en `milab`; no crea esquemas de módulos, mueve objetos ni elimina `milab`.
- Este cambio actualiza el repositorio para instalaciones futuras y no migra ninguna base existente. Una base que todavía tenga objetos en esquemas modulares requiere una migración independiente, respaldada y probada; no ejecutes estos scripts sobre esa base ni despliegues esta versión hasta completar y validar dicha migración.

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
- `multa.categoria_sancion_id` referencia `categoria_sancion.id` mediante
  `fk_multa_categoria_sancion`. La migración asocia solo descripciones coincidentes
  tras normalizar mayúsculas y espacios; conserva `cat_multa` como texto histórico y
  deja el FK nulo cuando el valor no se puede asociar con seguridad.
- En una base existente, aplique `sql/20261021_gestor_laboratorio.sql` antes de
  desplegar la aplicacion. El script de instalacion completa ya crea el rol y su
  opcion administrativa desde `db_seed_system.sql`.
- equipo conserva su id y solo los datos operativos; consultas descriptivas deben usar
  la vista equipo_catalogo, que proyecta la informacion canonica de inventario.
- En una base existente, detenga la aplicacion antes de ejecutar la migracion y despliegue la
  versión de aplicación correspondiente antes de reanudarla; la fase 2 cambia nombres de
  columnas en sitio y no contempla coexistencia entre versiones. El script conserva los ids y
  migrará los equipos sin vínculo a registros tipo legado.
- Esta estructura crea coordinador_ual_encargado, requerido por inventarios, facultades,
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
