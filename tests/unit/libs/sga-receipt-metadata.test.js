const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getSanctionReceiptMetadata,
  parseSanctionObservation,
  serializeSanctionObservation,
  stripSanctionObservationMetadata,
  validateSanctionObservationLength,
} = require('../../../src/libs/sga-receipt-metadata');

test('sanction observation metadata preserves the original text and parses the SGA link', () => {
  const stored = serializeSanctionObservation('Observación de prueba', {
    periodo: 2,
    deudaId: '84721',
    estado: '2',
  });

  assert.equal(stored, 'Observación de prueba\n[[MILAB_SGA:v1;periodo=2;id=84721;estado=2]]');
  assert.deepEqual(parseSanctionObservation(stored), {
    observation: 'Observación de prueba',
    periodo: 2,
    deudaId: '84721',
    estado: '2',
    pending: false,
    hasMarker: true,
    markerLength: 44,
  });
  assert.equal(stripSanctionObservationMetadata(stored), 'Observación de prueba');
});

test('SGA state 4 remains recorded as ABONADA instead of being mistaken for PAGADA', () => {
  const stored = serializeSanctionObservation('Abono registrado', {
    periodo: 1,
    deudaId: '84722',
    estado: '4',
  });

  assert.equal(parseSanctionObservation(stored).estado, '4');
  assert.equal(getSanctionReceiptMetadata({ obs_multa: stored }).estado, '4');
});

test('period-only metadata supports new sanctions before creating their SGA debt', () => {
  const stored = serializeSanctionObservation('Detalle', { periodo: 3 });

  assert.equal(stored, 'Detalle\n[[MILAB_SGA:v1;periodo=3]]');
  assert.deepEqual(getSanctionReceiptMetadata({ obs_multa: stored }), {
    observation: 'Detalle',
    periodo: 3,
    deudaId: null,
    estado: null,
    pending: false,
    hasMarker: true,
  });
});

test('legacy SGA columns remain readable and legacy settled state maps to SGA state 5', () => {
  assert.deepEqual(
    getSanctionReceiptMetadata({
      obs_multa: 'Observación antigua',
      legacy_sga_deuda_id: '412',
      legacy_sga_deuda_estado: '4',
      legacy_periodo: '1',
    }),
    {
      observation: 'Observación antigua',
      periodo: 1,
      deudaId: '412',
      estado: '5',
      pending: false,
      hasMarker: false,
    }
  );
});

test('malformed marker-like text is kept as part of the original observation', () => {
  const observation = 'Texto [[MILAB_SGA:v1;periodo=9;id=1;estado=2]]';
  assert.equal(stripSanctionObservationMetadata(observation), observation);
});

test('observation and serialized metadata limits reject oversize values without truncation', () => {
  assert.equal(validateSanctionObservationLength('x'.repeat(350)), null);
  assert.match(validateSanctionObservationLength('x'.repeat(351)), /350 caracteres/);
  assert.throws(
    () => serializeSanctionObservation('x'.repeat(500), { periodo: 1, deudaId: '1', estado: '1' }),
    /demasiado larga/
  );
  assert.throws(
    () =>
      serializeSanctionObservation('ok', {
        periodo: 1,
        deudaId: '1'.repeat(121),
        estado: '1',
      }),
    /identificador/
  );
});
