const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(
  path.resolve(__dirname, '../../../src/public/js/sanction-sga-block.js'),
  'utf8'
);

function createHarness({ active, serverResponse }) {
  const listeners = new Map();
  const requests = [];
  const confirmations = [];
  const notifications = [];
  let reloadCount = 0;
  const toggle = {
    dataset: { multaId: '342', sgaBlockActive: String(active) },
    disabled: false,
    addEventListener(eventName, listener) {
      listeners.set(eventName, listener);
    },
  };
  const window = {
    MiLabDialogs: {
      confirm: async (message) => {
        confirmations.push(message);
        return true;
      },
      alert: async (message) => notifications.push(message),
    },
    location: {
      reload() {
        reloadCount += 1;
      },
    },
  };
  const document = {
    querySelector(selector) {
      return selector === 'meta[name="csrf-token"]' ? { content: 'token' } : null;
    },
    querySelectorAll(selector) {
      return selector.includes('app-sga-block-toggle') ? [toggle] : [];
    },
  };
  const fetch = async (url, options) => {
    requests.push({ url, options });
    return serverResponse || { ok: true, json: async () => ({}) };
  };

  vm.runInNewContext(script, { document, window, fetch });

  return {
    click: () => listeners.get('click')(),
    confirmations,
    notifications,
    requests,
    getReloadCount: () => reloadCount,
    toggle,
  };
}

test('check action activates an inactive SGA receipt block', async () => {
  const harness = createHarness({ active: false });

  await harness.click();

  assert.match(harness.confirmations[0], /Activar el bloqueo/);
  assert.equal(harness.requests[0].url, '/milab/api/get_list_multas/342/bloquear-recibo');
  assert.equal(harness.requests[0].options.method, 'POST');
  assert.equal(harness.toggle.disabled, true);
  assert.equal(harness.getReloadCount(), 1);
});

test('X action inactivates an active SGA receipt block', async () => {
  const harness = createHarness({ active: true });

  await harness.click();

  assert.match(harness.confirmations[0], /Inactivar temporalmente/);
  assert.equal(harness.requests[0].url, '/milab/api/get_list_multas/342/inactivar-recibo');
  assert.equal(harness.requests[0].options.method, 'POST');
  assert.equal(harness.toggle.disabled, true);
  assert.equal(harness.getReloadCount(), 1);
});

test('receipt block displays server diagnostics when the API returns them', async () => {
  const harness = createHarness({
    active: false,
    serverResponse: {
      ok: false,
      json: async () => ({
        ok: false,
        message: 'No fue posible generar el bloqueo de recibo de pago en SGA.',
        adminErrorDetail:
          'Tipo: Error\nMensaje: SGA upstream connection failed\nCodigo: ECONNRESET',
      }),
    },
  });

  await harness.click();

  assert.match(harness.notifications[0], /No fue posible generar el bloqueo/);
  assert.match(harness.notifications[0], /Detalle técnico \(solo visible para administradores\)/);
  assert.match(harness.notifications[0], /SGA upstream connection failed/);
  assert.equal(harness.toggle.disabled, false);
  assert.equal(harness.getReloadCount(), 0);
});
