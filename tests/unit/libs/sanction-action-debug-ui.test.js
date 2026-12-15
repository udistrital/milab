const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(
  path.resolve(__dirname, '../../../src/public/js/sanction-action-debug.js'),
  'utf8'
);

function createElement() {
  const listeners = new Map();
  return {
    children: [],
    className: '',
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
      return listeners.get('click')?.();
    },
    submit(event) {
      return listeners.get('submit')?.(event);
    },
  };
}

function createHarness(serverResponse) {
  const selectors = new Map();
  const requests = [];
  const navigation = [];
  const form = Object.assign(createElement(), {
    action: '/milab/api/aprobacion_multa/aplazar',
    fields: [
      ['_csrf', 'test-token'],
      ['multa_id', '33'],
      ['source', 'listado'],
      ['facultad_id', '10'],
    ],
  });
  const submitButton = createElement();
  form.querySelector = (selector) => (selector === 'button[type="submit"]' ? submitButton : null);
  const dialog = createElement();
  const summary = createElement();
  const working = createElement();
  const steps = createElement();
  const detailContainer = createElement();
  const detail = createElement();
  const closeButton = createElement();
  [
    ['[data-sanction-action-form="defer"]', form],
    ['[data-sanction-action-debug]', dialog],
    ['[data-sanction-action-debug-summary]', summary],
    ['[data-sanction-action-debug-working]', working],
    ['[data-sanction-action-debug-steps]', steps],
    ['[data-sanction-action-debug-detail-container]', detailContainer],
    ['[data-sanction-action-debug-detail]', detail],
    ['[data-sanction-action-debug-close]', closeButton],
  ].forEach(([selector, element]) => selectors.set(selector, element));

  class MockFormData {
    constructor(formElement) {
      this.entries = formElement.fields;
    }

    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  const document = {
    querySelector: (selector) => selectors.get(selector) || null,
    createElement,
  };
  const window = {
    location: {
      href: 'https://milab.example.test/milab/api/get_list_multas',
      assign(url) {
        navigation.push(url);
      },
    },
  };
  const fetch = async (url, options) => {
    requests.push({ url, options });
    if (serverResponse instanceof Error) throw serverResponse;
    return serverResponse;
  };

  vm.runInNewContext(script, {
    document,
    window,
    fetch,
    FormData: MockFormData,
    URLSearchParams,
    console,
  });

  return {
    closeButton,
    detail,
    detailContainer,
    dialog,
    form,
    navigation,
    requests,
    steps,
    submitButton,
    summary,
    working,
  };
}

test('admin defer diagnostic submits the form and displays OATI request details', async () => {
  const request = {
    serviceName: 'academica_pruebas',
    method: 'PUT',
    url: 'https://oati.example.test/deudores/98765',
    contentType: 'application/json',
    body: { _putputdeudores_id: { estado: '2', fecha_pago: null, id: 98765 } },
  };
  const harness = createHarness({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      message: 'Aplazamiento completado.',
      redirectTo: '/milab/api/get_list_multas?success=aplazada',
      adminTrace: [
        { label: 'Actualizar la deuda en SGA a estado 2', status: 'completed' },
        { label: 'Preparar endpoint y payload de OATI', status: 'completed' },
      ],
      adminRequest: request,
    }),
  });

  await harness.form.submit({ preventDefault() {} });

  assert.equal(harness.dialog.open, true);
  assert.equal(harness.requests[0].url, harness.form.action);
  assert.equal(harness.requests[0].options.method, 'POST');
  assert.equal(harness.requests[0].options.headers.Accept, 'application/json');
  assert.equal(
    harness.requests[0].options.body.toString(),
    '_csrf=test-token&multa_id=33&source=listado&facultad_id=10'
  );
  assert.match(harness.summary.textContent, /Aplazamiento completado/);
  assert.equal(harness.working.hidden, true);
  assert.equal(harness.detailContainer.hidden, true);
  const requestStep = harness.steps.children.find((item) =>
    item.children[1].children[0].textContent.startsWith('Preparar endpoint')
  );
  assert.ok(requestStep);
  assert.match(requestStep.children[1].children[1].children[4].textContent, /estado/);

  harness.closeButton.click();
  assert.deepEqual(harness.navigation, ['/milab/api/get_list_multas?success=aplazada']);
});

test('admin defer diagnostic leaves the form available after an SGA error', async () => {
  const harness = createHarness({
    ok: false,
    status: 503,
    json: async () => ({
      ok: false,
      message: 'No se pudo aplazar la sanción en SGA.',
      adminErrorDetail: 'HTTP upstream 500: invalid period',
      adminTrace: [
        { label: 'Actualizar la deuda en SGA a estado 2 y sincronizar MILab', status: 'failed' },
      ],
    }),
  });

  await harness.form.submit({ preventDefault() {} });

  assert.equal(harness.dialog.open, true);
  assert.match(harness.summary.textContent, /No se pudo aplazar/);
  assert.equal(harness.detail.textContent, 'HTTP upstream 500: invalid period');
  assert.equal(harness.detailContainer.hidden, false);
  assert.equal(harness.submitButton.disabled, false);
  harness.closeButton.click();
  assert.deepEqual(harness.navigation, []);
});
