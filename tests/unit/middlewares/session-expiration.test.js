const test = require('node:test');
const assert = require('node:assert/strict');
const {
  expireSession,
  createSessionLifetimeMiddleware,
} = require('../../../src/routes/middlewares/session-expiration');

test('session destruction failures propagate without a success redirect or cookie clearing', () => {
  const failure = new Error('Session store unavailable');
  let forwarded;
  expireSession(
    { session: { destroy: (callback) => callback(failure) } },
    {
      clearCookie() {
        assert.fail('Cookie must not be cleared on failed destruction');
      },
      redirect() {
        assert.fail('Must not redirect after failed destruction');
      },
    },
    (error) => {
      forwarded = error;
    }
  );
  assert.equal(forwarded, failure);
});

test('expired by-request QR sessions preserve the selected lab through Microsoft authentication', () => {
  const req = {
    method: 'GET',
    originalUrl:
      '/milab/prestamos/solicitar?facultad=Facultad+de+Tecnologia&laboratorio=Laboratorio+de+Fisica&auto_consultar=1&origen=by_request',
    session: { destroy: (callback) => callback(null) },
    get: () => 'text/html',
  };
  const res = {
    clearCookie() {},
    set() {
      return this;
    },
    redirect(status, location) {
      this.statusCode = status;
      this.location = location;
      return this;
    },
  };

  expireSession(req, res, () => assert.fail('Session destruction should succeed'));

  assert.equal(res.statusCode, 303);
  assert.match(res.location, /^\/milab\/auth\/microsoft\?returnTo=/);
  assert.match(decodeURIComponent(res.location), /origen=by_request/);
  assert.match(decodeURIComponent(res.location), /laboratorio=Laboratorio\+de\+Fisica/);
});

test('expired root QR sessions return to the prestamos landing page after Microsoft authentication', () => {
  const req = {
    method: 'GET',
    originalUrl:
      '/milab/prestamos?facultad=Facultad+de+Tecnologia&laboratorio=Laboratorio+de+Fisica&origen=by_request',
    session: { destroy: (callback) => callback(null) },
    get: () => 'text/html',
  };
  const res = {
    clearCookie() {},
    set() {
      return this;
    },
    redirect(status, location) {
      this.statusCode = status;
      this.location = location;
      return this;
    },
  };

  expireSession(req, res, () => assert.fail('Session destruction should succeed'));

  assert.equal(res.statusCode, 303);
  assert.match(res.location, /^\/milab\/auth\/microsoft\?returnTo=/);
  assert.match(decodeURIComponent(res.location), /\/milab\/prestamos\?/);
  assert.match(decodeURIComponent(res.location), /origen=by_request/);
});

test('expired QR sessions preserve the stable UAL code through Microsoft authentication', () => {
  const {
    resolveByRequestLoanReturnTo,
  } = require('../../../src/routes/middlewares/session-expiration');

  assert.equal(
    resolveByRequestLoanReturnTo('/milab/prestamos?ual=UAL-3F&origen=by_request'),
    '/milab/prestamos?ual=UAL-3F&origen=by_request'
  );
});

test('by-request login return targets reject external or unrelated routes', () => {
  const {
    resolveByRequestLoanReturnTo,
  } = require('../../../src/routes/middlewares/session-expiration');

  assert.equal(
    resolveByRequestLoanReturnTo(
      'https://attacker.example/milab/prestamos/solicitar?auto_consultar=1&origen=by_request&facultad=x&laboratorio=y'
    ),
    ''
  );
  assert.equal(
    resolveByRequestLoanReturnTo(
      '/milab/prestamos/mis-solicitudes?auto_consultar=1&origen=by_request&facultad=x&laboratorio=y'
    ),
    ''
  );
  assert.equal(
    resolveByRequestLoanReturnTo(
      '/milab/prestamos?origen=by_request&facultad=Facultad+de+Tecnologia&laboratorio=Laboratorio+de+Fisica'
    ),
    '/milab/prestamos?facultad=Facultad+de+Tecnologia&laboratorio=Laboratorio+de+Fisica&origen=by_request'
  );
});

test('expired server sessions cannot be revived by a late activity request', () => {
  let destroyed = false;
  const req = {
    method: 'POST',
    originalUrl: '/milab/auth/session/activity',
    session: {
      user: { tipo: 'admin' },
      lifetime: { startedAt: 1, lastActivityAt: 1 },
      destroy(callback) {
        destroyed = true;
        callback(null);
      },
    },
    get: () => 'application/json',
  };
  const res = {
    locals: {},
    clearCookie() {},
    set() {
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
    },
  };
  createSessionLifetimeMiddleware({ idleTimeoutMs: 30, absoluteTimeoutMs: 80 }, () => 31)(
    req,
    res,
    () => assert.fail('Expired session must not reach activity handler')
  );
  assert.equal(destroyed, true);
  assert.equal(res.statusCode, 401);
  assert.equal(req.session.lifetime.lastActivityAt, 1);
});
