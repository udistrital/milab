-- Ventana de mantenimiento: bloquea el acceso a MiLab para todos los usuarios
-- excepto los administradores. El estado se guarda en el propio ítem de menú
-- para no depender del sistema de archivos (los ambientes EC2 no lo conservan).

ALTER TABLE milab.menu_item
  ADD COLUMN IF NOT EXISTS mantenimiento_activo BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE milab.menu_item
  ADD COLUMN IF NOT EXISTS mantenimiento_mensaje TEXT;

COMMENT ON COLUMN milab.menu_item.mantenimiento_activo IS
  'Cuando es TRUE en el ítem "Ventana de mantenimiento", bloquea el acceso a MiLab para todos los usuarios excepto los administradores.';

COMMENT ON COLUMN milab.menu_item.mantenimiento_mensaje IS
  'Mensaje mostrado a los usuarios mientras la ventana de mantenimiento está activa. Vacío = mensaje por defecto.';

-- Ítem de menú dentro del grupo "Configuración" (solo administradores).
INSERT INTO milab.menu_item (section, parent_id, label, route, icon, order_index, activo)
SELECT
  'secondary',
  parent.id,
  'Ventana de mantenimiento',
  '/milab/api/admin/ventana-mantenimiento',
  'bi-cone-striped',
  4,
  TRUE
FROM milab.menu_item parent
WHERE parent.section = 'secondary'
  AND parent.label = 'Configuración'
  AND parent.parent_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM milab.menu_item
    WHERE route = '/milab/api/admin/ventana-mantenimiento'
  );

-- Permiso de visualización/uso para el rol admin.
INSERT INTO milab.rol_permiso (rol_id, menu_item_id, can_view, can_use, activo)
SELECT r.id, mi.id, TRUE, TRUE, TRUE
FROM milab.rol r
CROSS JOIN milab.menu_item mi
WHERE r.nombre = 'admin'
  AND mi.route = '/milab/api/admin/ventana-mantenimiento'
ON CONFLICT (rol_id, menu_item_id) DO UPDATE
  SET can_view = TRUE,
      can_use = TRUE,
      activo = TRUE,
      fecha_modificacion = CURRENT_TIMESTAMP;
