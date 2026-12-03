ALTER TABLE sanciones.multa
  ADD COLUMN IF NOT EXISTS sga_deuda_estado VARCHAR(1);

COMMENT ON COLUMN sanciones.multa.sga_deuda_estado IS
  'Estado de la deuda en SGA: 1 = activa (bloqueo vigente), 4 = saldada (bloqueo retirado). NULL = sin bloqueo.';
