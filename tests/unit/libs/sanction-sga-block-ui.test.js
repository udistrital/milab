const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(
  path.resolve(__dirname, '../../../src/public/js/sanction-sga-block.js'),
  'utf8'
);

function createElement() {
  const listeners = new Map();
  return {
    children: [],
    className: '',
    dataset: {},
    disabled: false,
    hidden: false,
    open: false,
    textContent: '',
    addEventListener(eventName, listener) {
      listeners.set(eventName, listener);
    },
    append(...items) {
      this.children.push(...items);
    },
    appendChild(item) {
      this.children.push(item);
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
    setAttribute() {},
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      listeners.get('close')?.();
    },
    click() {
      listeners.get('click')?.();
    },
  };
}

function createHarness({ active, serverResponse, adminDebug = false }) {
  const listeners = new Map();
  const requests = [];
  const confirmations = [];
  const notifications = [];
  let reloadCount = 0;
  const debugElements = adminDebug
    ? {
        dialog: createElement(),
        summary: createElement(),
        working: createElement(),
        steps: createElement(),
        detailContainer: createElement(),
        detail: createElement(),
        close: createElement(),
      }
    : null;
  const toggle = {
    dataset: { multaId: '342', sgaBlockActive: String(active) },
    disabled: false,
    addEventListener(eventName, listener) {
      listeners.set(eventName, listener);
    },
  };
  const window = {
    location: {
      reload() {
        reloadCount += 1;
      },
    },
  };
  const document = {
    querySelector(selector) {
      if (selector === 'meta[name="csrf-token"]') return { content: 'token' };
      if (!debugElements) return null;
      const debugSelectors = {
        '[data-sga-block-debug]': 'dialog',
        '[data-sga-block-debug-summary]': 'summary',
        '[data-sga-block-debug-working]': 'working',
        '[data-sga-block-debug-steps]': 'steps',
        '[data-sga-block-debug-detail-container]': 'detailContainer',
        '[data-sga-block-debug-detail]': 'detail',
        '[data-sga-block-debug-close]': 'close',
      };
      return debugElements[debugSelectors[selector]] || null;
    },
    querySelectorAll(selector) {
      return selector.includes('app-sga-block-toggle') ? [toggle] : [];
    },
    createElement,
  };
  const fetch = async (url, options) => {
    requests.push({ url, options });
    return serverResponse || { ok: true, json: async () => ({}) };
  };

  vm.runInNewContext(script, { document, window, fetch });
  window.MiLabDialogs = {
    confirm: async (message) => {
      confirmations.push(message);
      return true;
    },
    alert: async (message) => notifications.push(message),
  };

  return {
    click: () => listeners.get('click')(),
    confirmations,
    notifications,
    requests,
    getReloadCount: () => reloadCount,
    toggle,
    debugElements,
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

test('admin processing popup shows server steps and the stage that failed', async () => {
  const harness = createHarness({
    active: false,
    adminDebug: true,
    serverResponse: {
      ok: false,
      status: 502,
      json: async () => ({
        ok: false,
        message: 'No fue posible generar el bloqueo de recibo de pago en SGA.',
        adminErrorDetail: 'SGA upstream connection failed (ECONNRESET)',
        adminTrace: [
          { label: 'Conectar con la base de datos de MILab', status: 'completed' },
          { label: 'Crear la deuda en el servicio SGA', status: 'failed' },
        ],
      }),
    },
  });

  await harness.click();

  assert.equal(harness.debugElements.dialog.open, true);
  assert.match(harness.debugElements.summary.textContent, /No fue posible generar el bloqueo/);
  assert.match(harness.debugElements.steps.children[1].children[1].textContent, /Crear la deuda/);
  assert.match(harness.debugElements.steps.children[1].children[1].textContent, /Falló/);
  assert.equal(
    harness.debugElements.detail.textContent,
    'SGA upstream connection failed (ECONNRESET)'
  );
  assert.equal(harness.debugElements.working.hidden, true);
  assert.equal(harness.getReloadCount(), 0);
});

test('admin processing popup waits for close before reloading after success', async () => {
  const harness = createHarness({
    active: false,
    adminDebug: true,
    serverResponse: {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        adminTrace: [{ label: 'Bloqueo de recibo completado', status: 'completed' }],
      }),
    },
  });

  await harness.click();

  assert.equal(harness.debugElements.dialog.open, true);
  assert.equal(harness.getReloadCount(), 0);
  assert.match(harness.debugElements.steps.children[0].children[1].textContent, /Completado/);
  harness.debugElements.close.click();
  assert.equal(harness.getReloadCount(), 1);
});
