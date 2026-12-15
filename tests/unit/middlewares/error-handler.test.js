const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createApplicationErrorHandler,
  renderApplicationError,
} = require('../../../src/routes/middlewares/error-handler');

function createHtmlResponse() {
  return {
    statusCode: 200,
    rendered: null,
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    render(view, payload) {
      this.rendered = { view, payload };
      return this;
    },
  };
}

function createJsonResponse() {
  return {
    statusCode: 200,
    payload: null,
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

test('renderApplicationError renders the shared error page with default payload', () => {
  const res = createHtmlResponse();

  renderApplicationError(res);

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.rendered, {
    view: 'home/message_error',
    payload: {
      message: 'No pudimos completar tu solicitud',
      message2:
        'Por favor inténtalo de nuevo. Si el problema persiste, contáctanos en milab@udistrital.edu.co.',
      limit: null,
    },
  });
});

test('renderApplicationError exposes diagnostics to the admin who started impersonation', () => {
  const res = createHtmlResponse();
  const req = {
    method: 'GET',
    originalUrl: '/milab/api/dashboard',
    session: {
      user: { tipo: 'laboratorista' },
      impersonationAdminUser: { tipo: 'admin' },
    },
  };

  renderApplicationError(res, {}, req, new Error('dashboard template failed'));

  assert.match(res.rendered.payload.adminErrorDetail, /dashboard template failed/);
  assert.match(res.rendered.payload.adminErrorDetail, /GET \/milab\/api\/dashboard/);
  assert.equal(Object.hasOwn(res.rendered.payload, 'error'), false);
});

test('renderApplicationError includes nested upstream causes in admin diagnostics', () => {
  const res = createHtmlResponse();
  const req = {
    method: 'POST',
    originalUrl: '/milab/api/aprobacion_multa/aplazar',
    session: { user: { tipo: 'admin' } },
  };
  const cause = Object.assign(new Error('Request failed with status code 500'), {
    code: 'ERR_BAD_RESPONSE',
    response: {
      status: 500,
      data: { Fault: { faultstring: 'El periodo enviado no es válido.' } },
    },
  });
  const error = Object.assign(new Error('No fue posible conectar con OATI.'), {
    code: 'OATI_UNAVAILABLE',
    oatiRequest: {
      method: 'PUT',
      url: 'https://oati.example.test/wso2eiserver/services/academica_pruebas/deudores/98765',
      body: {
        _putputdeudores_id: { estado: '2', fecha_pago: null, id: 98765, periodo: 3 },
      },
    },
    cause,
  });

  renderApplicationError(res, { status: 503 }, req, error);

  assert.match(res.rendered.payload.adminErrorDetail, /Codigo: OATI_UNAVAILABLE/);
  assert.match(
    res.rendered.payload.adminErrorDetail,
    /Causa 1: Error: Request failed with status code 500/
  );
  assert.match(res.rendered.payload.adminErrorDetail, /Codigo causa 1: ERR_BAD_RESPONSE/);
  assert.match(res.rendered.payload.adminErrorDetail, /Estado HTTP upstream 1: 500/);
  assert.match(
    res.rendered.payload.adminErrorDetail,
    /Detalle HTTP upstream 1: El periodo enviado no es válido\./
  );
  assert.match(res.rendered.payload.adminErrorDetail, /Estado HTTP: 503/);
  assert.match(res.rendered.payload.adminErrorDetail, /PUT https:\/\/oati\.example\.test/);
  assert.match(res.rendered.payload.adminErrorDetail, /Payload enviado:[\s\S]*"periodo": 3/);
});

test('renderApplicationError does not expose diagnostics to a non-admin user', () => {
  const res = createHtmlResponse();
  const req = { session: { user: { tipo: 'laboratorista' } } };

  const error = Object.assign(new Error('private diagnostic'), {
    oatiRequest: {
      method: 'PUT',
      url: 'https://oati.example.test/deudores/98765',
      body: { estado: '2' },
    },
  });
  renderApplicationError(res, {}, req, error);

  assert.equal(Object.hasOwn(res.rendered.payload, 'adminErrorDetail'), false);
  assert.equal(Object.hasOwn(res.rendered.payload, 'error'), false);
});

test('application error handler renders html error page for browser requests', () => {
  const logger = {
    errorCalls: [],
    error(...args) {
      this.errorCalls.push(args);
    },
  };
  const handler = createApplicationErrorHandler(logger);
  const req = {
    method: 'GET',
    originalUrl: '/milab/api/consulta-invit',
    xhr: false,
    accepts() {
      return 'html';
    },
  };
  const res = createHtmlResponse();
  let nextCalled = false;

  handler(new Error('relation "menu_item" does not exist'), req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 500);
  assert.equal(res.rendered.view, 'home/message_error');
  assert.equal(logger.errorCalls.length, 1);
});

test('application error handler returns json for api requests expecting json', () => {
  const logger = { error() {} };
  const handler = createApplicationErrorHandler(logger);
  const req = {
    method: 'GET',
    originalUrl: '/milab/api/check-services',
    xhr: false,
    accepts() {
      return 'json';
    },
  };
  const res = createJsonResponse();

  handler({ status: 503, message: 'db offline' }, req, res, () => {});

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.payload, {
    ok: false,
    message: 'No pudimos completar tu solicitud',
    message2:
      'Por favor inténtalo de nuevo. Si el problema persiste, contáctanos en milab@udistrital.edu.co.',
  });
});

test('global error handler catches async route rejections and sync throws with a response', async () => {
  require('express-async-errors');
  const express = require('express');
  const request = require('supertest');
  const app = express();

  app.get('/async-fail', async () => {
    throw new Error('fallo async');
  });
  app.get('/sync-fail', () => {
    throw new Error('fallo sync');
  });
  app.use(createApplicationErrorHandler({ error() {} }));

  const asyncRes = await request(app).get('/async-fail').set('Accept', 'application/json');
  assert.equal(asyncRes.status, 500);
  assert.equal(asyncRes.body.ok, false);

  const syncRes = await request(app).get('/sync-fail');
  assert.equal(syncRes.status, 500);
  assert.notEqual(syncRes.text.trim(), 'Internal Server Error');
  assert.match(syncRes.text, /No pudimos completar tu solicitud/);
});

test('error page falls back to a static page when the error view cannot render', async () => {
  const express = require('express');
  const request = require('supertest');
  const app = express();

  app.use((req, res, next) => {
    req.requestId = 'ref-123';
    req.session = { user: { tipo: 'laboratorista' } };
    next();
  });
  app.get('/boom', (req, res, next) => {
    next(new Error('boom'));
  });
  app.use(createApplicationErrorHandler({ error() {} }));

  const res = await request(app).get('/boom');
  assert.equal(res.status, 500);
  assert.match(res.text, /No pudimos completar tu solicitud/);
  assert.match(res.text, /ref-123/);
  assert.doesNotMatch(res.text, /Detalle técnico|boom/);
});

test('error page fallback shows escaped diagnostics only to administrators', async () => {
  const express = require('express');
  const request = require('supertest');
  const app = express();

  app.use((req, res, next) => {
    req.requestId = 'ref-admin';
    req.session = { user: { tipo: 'admin' } };
    next();
  });
  app.get('/boom', (req, res, next) => {
    next(new Error('<script>secret</script>'));
  });
  app.use(createApplicationErrorHandler({ error() {} }));

  const res = await request(app).get('/boom');
  assert.equal(res.status, 500);
  assert.match(res.text, /Detalle técnico \(solo visible para administradores\)/);
  assert.match(res.text, /Mensaje: &lt;script&gt;secret&lt;\/script&gt;/);
  assert.match(res.text, /ref-admin/);
  assert.doesNotMatch(res.text, /<script>secret<\/script>/);
});
