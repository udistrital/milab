ALTER TABLE sanciones.multa
  ADD COLUMN IF NOT EXISTS sga_deuda_id VARCHAR(50);

COMMENT ON COLUMN sanciones.multa.sga_deuda_id IS
  'Identificador de la deuda creada en SGA (P_RESULTADO_SECUENCIA). NULL = sin bloqueo de recibo de pago.';
