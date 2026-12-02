# Reportes de Préstamos

El módulo ofrece dos descargas PDF con el encabezado, pie de página y paleta institucional del reporte de Encuentros:

- **Gestión del laboratorista**: reúne acciones de Préstamos y Paz y Salvos (`log`), auditoría de Inventario (`inventario_auditoria`) e historial de Hojas de Vida y Mantenimiento (`hoja_vida_historial`). El periodo inicia en el mes actual; se pueden indicar otras fechas o descargar todo el histórico. El laboratorista solo puede consultar su propia actividad. Coordinadores quedan limitados al personal asignado exclusivamente a UAL de su alcance.
- **Estado del laboratorio**: genera una fotografía actual de aprobaciones y elementos de inventario, equipos, solicitudes y préstamos, mantenimientos, Paz y Salvos/sanciones y cargas de inventario. Coordinadores solo pueden elegir UAL de sus facultades.

Las verificaciones y emisiones de Paz y Salvos se registran para atribución futura. Los registros históricos que no contienen una identidad de actor verificable no se atribuyen retroactivamente. El historial de Hojas de Vida se atribuye mediante `usuario_creacion`; no se confía en el campo de usuario ingresado por el cliente.

Las rutas están protegidas por `prestamos.reports.view`; ver [route-access-map.md](route-access-map.md). Las opciones de exportación CSV existentes se mantienen en el backend por compatibilidad, pero ya no se presentan en la pantalla de reportes.
