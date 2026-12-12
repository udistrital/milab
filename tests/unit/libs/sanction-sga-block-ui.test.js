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
    checked: false,
    textContent: '',
    addEventListener(eventName, listener) {
      listeners.set(eventName, listener);
    },
    removeEventListener(eventName, listener) {
      if (listeners.get(eventName) === listener) listeners.delete(eventName);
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
    focus() {},
    close() {
      this.open = false;
      listeners.get('close')?.();
    },
    click() {
      return listeners.get('click')?.();
    },
  };
}

function createHarness({
  active,
  serverResponse,
  adminDebug = false,
  pendingRecovery = false,
  storedPeriod = '2',
}) {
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
        requestContainer: createElement(),
        requestService: createElement(),
        requestMethod: createElement(),
        requestUrl: createElement(),
        requestContentType: createElement(),
        requestPayload: createElement(),
        close: createElement(),
      }
    : null;
  const periodElements = {
    dialog: createElement(),
    context: createElement(),
    error: createElement(),
    confirm: createElement(),
    cancel: createElement(),
    options: ['1', '2', '3'].map((value) => Object.assign(createElement(), { value })),
  };
  const toggle = {
    dataset: {
      multaId: '342',
      sgaBlockActive: String(active),
      sgaBlockPeriod: storedPeriod,
    },
    disabled: false,
    addEventListener(eventName, listener) {
      listeners.set(eventName, listener);
    },
  };
  const pendingRecoveryButton = pendingRecovery
    ? Object.assign(createElement(), { dataset: { multaId: '342' } })
    : null;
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
      const debugSelectors = {
        '[data-sga-block-debug]': 'dialog',
        '[data-sga-block-debug-summary]': 'summary',
        '[data-sga-block-debug-working]': 'working',
        '[data-sga-block-debug-steps]': 'steps',
        '[data-sga-block-debug-detail-container]': 'detailContainer',
        '[data-sga-block-debug-detail]': 'detail',
        '[data-sga-block-debug-request-container]': 'requestContainer',
        '[data-sga-block-debug-service]': 'requestService',
        '[data-sga-block-debug-method]': 'requestMethod',
        '[data-sga-block-debug-url]': 'requestUrl',
        '[data-sga-block-debug-content-type]': 'requestContentType',
        '[data-sga-block-debug-payload]': 'requestPayload',
        '[data-sga-block-debug-close]': 'close',
      };
      if (debugElements?.[debugSelectors[selector]]) return debugElements[debugSelectors[selector]];
      const periodSelectors = {
        '[data-sga-block-period-dialog]': 'dialog',
        '[data-sga-block-period-context]': 'context',
        '[data-sga-block-period-error]': 'error',
        '[data-sga-block-period-confirm]': 'confirm',
        '[data-sga-block-period-cancel]': 'cancel',
      };
      return periodElements[periodSelectors[selector]] || null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-sga-block-period-option]') return periodElements.options;
      if (selector === '.app-sga-block-reconcile') {
        return pendingRecoveryButton ? [pendingRecoveryButton] : [];
      }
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
    clickRecovery: () => pendingRecoveryButton?.click(),
    confirmations,
    notifications,
    requests,
    getReloadCount: () => reloadCount,
    toggle,
    debugElements,
    periodElements,
    pendingRecoveryButton,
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

test('legacy sanction asks the actor for a period and sends it to the API', async () => {
  const harness = createHarness({ active: false, storedPeriod: '' });
  const request = harness.click();

  assert.equal(harness.periodElements.dialog.open, true);
  assert.match(harness.periodElements.context.textContent, /sanción 342/);
  harness.periodElements.options[0].checked = true;
  harness.periodElements.confirm.click();
  await request;

  assert.match(harness.confirmations[0], /Se usará el período 1/);
  assert.deepEqual(JSON.parse(harness.requests[0].options.body), { periodo: '1' });
  assert.equal(harness.getReloadCount(), 1);
});

test('period picker requires a choice and displays an inline validation message', async () => {
  const harness = createHarness({ active: false, storedPeriod: '' });
  const request = harness.click();

  harness.periodElements.confirm.click();
  assert.equal(harness.periodElements.error.hidden, false);
  assert.match(harness.periodElements.error.textContent, /Selecciona el período académico/);
  assert.equal(harness.periodElements.dialog.open, true);

  harness.periodElements.options.forEach((option) => {
    option.checked = false;
  });
  harness.periodElements.options[1].checked = true;
  harness.periodElements.confirm.click();
  await request;

  assert.deepEqual(JSON.parse(harness.requests[0].options.body), { periodo: '2' });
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
});

test('an uncertain receipt creation reloads the list after the admin closes its diagnostic', async () => {
  const harness = createHarness({
    active: false,
    adminDebug: true,
    serverResponse: {
      ok: false,
      status: 503,
      json: async () => ({
        ok: false,
        message: 'Servicios académicos no disponibles',
        refreshAfterClose: true,
        adminTrace: [{ label: 'Crear la deuda en el servicio SGA', status: 'failed' }],
      }),
    },
  });

  await harness.click();

  assert.equal(harness.getReloadCount(), 0);
  assert.equal(harness.toggle.disabled, false);
  harness.debugElements.close.click();
  assert.equal(harness.getReloadCount(), 1);
});

test('admin processing popup renders the exact service endpoint and payload safely as text', async () => {
  const request = {
    serviceName: 'academica_pruebas',
    method: 'POST',
    url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores',
    contentType: 'application/json',
    body: {
      _postdeudores: {
        DEU_EST_COD: 2024100001,
        DEU_MATERIAL: '<dato de prueba>',
      },
    },
  };
  const harness = createHarness({
    active: false,
    adminDebug: true,
    serverResponse: {
      ok: false,
      status: 503,
      json: async () => ({
        ok: false,
        message: 'Servicios académicos no disponibles',
        adminRequest: request,
      }),
    },
  });

  await harness.click();

  assert.equal(harness.debugElements.requestContainer.hidden, false);
  assert.equal(harness.debugElements.requestService.textContent, 'academica_pruebas');
  assert.equal(harness.debugElements.requestMethod.textContent, 'POST');
  assert.equal(harness.debugElements.requestUrl.textContent, request.url);
  assert.equal(harness.debugElements.requestContentType.textContent, 'application/json');
  assert.deepEqual(JSON.parse(harness.debugElements.requestPayload.textContent), request.body);
});

test('admin can reconcile a pending receipt reservation through the server', async () => {
  const harness = createHarness({
    active: false,
    adminDebug: true,
    pendingRecovery: true,
    serverResponse: {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        message: 'SGA no reportó una deuda compatible. Se liberó la reserva.',
        reservationCleared: true,
        adminTrace: [
          { label: 'Consultar deudas actuales del estudiante en SGA', status: 'completed' },
          { label: 'Actualizar la reserva en MILAB', status: 'completed' },
        ],
      }),
    },
  });

  await harness.clickRecovery();

  assert.match(harness.confirmations[0], /Si se encuentra una deuda compatible/);
  assert.equal(harness.requests[0].url, '/milab/api/get_list_multas/342/revisar-recibo-pendiente');
  assert.equal(harness.requests[0].options.method, 'POST');
  assert.equal(
    harness.debugElements.summary.textContent,
    'SGA no reportó una deuda compatible. Se liberó la reserva.'
  );
  assert.equal(
    harness.debugElements.steps.children[0].children[1].textContent,
    'Consultar deudas actuales del estudiante en SGA — Completado'
  );
  assert.equal(harness.getReloadCount(), 0);

  harness.debugElements.close.click();
  assert.equal(harness.getReloadCount(), 1);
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
