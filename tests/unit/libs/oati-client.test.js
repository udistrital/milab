const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modulePath = path.resolve(__dirname, '../../../src/libs/oati-client.js');
const axiosPath = require.resolve('axios');
const configPath = path.resolve(__dirname, '../../../src/config/config.js');

function loadOatiClient({ postImpl, getImpl, putImpl, maxRetries }) {
  const originalAxios = require.cache[axiosPath];
  const originalConfig = require.cache[configPath];

  delete require.cache[modulePath];
  require.cache[axiosPath] = {
    id: axiosPath,
    filename: axiosPath,
    loaded: true,
    exports: {
      post: postImpl,
      get: getImpl,
      put: putImpl || (async () => ({ data: {} })),
    },
  };
  require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: {
      config: {
        oatiClientId: 'client-id',
        oatiSecret: 'secret',
        oatiBaseUrl: 'https://oati.test',
        oatiTokenUrl: 'https://oati.test/oauth2/token',
        oatiRejectUnauthorized: false,
        ...(maxRetries === undefined ? {} : { oatiMaxRetries: maxRetries }),
      },
    },
  };

  return {
    oatiClient: require(modulePath),
    restore() {
      if (originalAxios) {
        require.cache[axiosPath] = originalAxios;
      } else {
        delete require.cache[axiosPath];
      }

      if (originalConfig) {
        require.cache[configPath] = originalConfig;
      } else {
        delete require.cache[configPath];
      }

      delete require.cache[modulePath];
    },
  };
}

test('requestOati retries transient ECONNREFUSED errors and returns the next successful response', async () => {
  let postCalls = 0;
  let getCalls = 0;
  const loaded = loadOatiClient({
    postImpl: async () => {
      postCalls += 1;
      return {
        data: {
          access_token: 'token-123',
          expires_in: 300,
        },
      };
    },
    getImpl: async () => {
      getCalls += 1;

      if (getCalls < 4) {
        const error = new Error('connect ECONNREFUSED 172.30.5.103:443');
        error.code = 'ECONNREFUSED';
        throw error;
      }

      return {
        data: {
          ok: true,
        },
      };
    },
  });

  try {
    const response = await loaded.oatiClient.requestOati('wso2eiserver/services/test');

    assert.deepEqual(response, { ok: true });
    assert.equal(postCalls, 1);
    assert.equal(getCalls, 4);
  } finally {
    loaded.restore();
  }
});

test('requestOati does not retry non-retryable 404 responses', async () => {
  let getCalls = 0;
  const loaded = loadOatiClient({
    postImpl: async () => ({
      data: {
        access_token: 'token-123',
        expires_in: 300,
      },
    }),
    getImpl: async () => {
      getCalls += 1;
      const error = new Error('not found');
      error.response = { status: 404 };
      throw error;
    },
  });

  try {
    await assert.rejects(loaded.oatiClient.requestOati('wso2eiserver/services/test'), /not found/);
    assert.equal(getCalls, 1);
  } finally {
    loaded.restore();
  }
});

test('requestOati forwards the same cancellation signal to token and academic requests', async () => {
  const signal = new AbortController().signal;
  const loaded = loadOatiClient({
    postImpl: async (url, body, options) => {
      assert.equal(options.signal, signal);
      return { data: { access_token: 'test-token', expires_in: 300 } };
    },
    getImpl: async (url, options) => {
      assert.equal(options.signal, signal);
      return { data: { ok: true } };
    },
  });

  try {
    assert.deepEqual(await loaded.oatiClient.requestOati('test', { signal }), { ok: true });
  } finally {
    loaded.restore();
  }
});

test('requestOati cancels retry backoff within the caller deadline', async () => {
  let getCalls = 0;
  const loaded = loadOatiClient({
    postImpl: async () => ({ data: { access_token: 'test-token', expires_in: 300 } }),
    getImpl: async () => {
      getCalls += 1;
      const error = new Error('OATI timeout');
      error.code = 'ECONNABORTED';
      throw error;
    },
  });

  try {
    const started = Date.now();
    await assert.rejects(
      loaded.oatiClient.requestOati('test', { signal: AbortSignal.timeout(30) }),
      { name: 'AbortError' }
    );
    assert.equal(getCalls, 1);
    assert.ok(Date.now() - started < 500, 'must cancel before the first retry delay completes');
  } finally {
    loaded.restore();
  }
});

test('requestOati marks OATI unavailable and fails fast during cooldown window', async () => {
  let postCalls = 0;
  let getCalls = 0;
  const loaded = loadOatiClient({
    postImpl: async () => {
      postCalls += 1;
      return { data: { access_token: 'test-token', expires_in: 300 } };
    },
    getImpl: async () => {
      getCalls += 1;
      const error = new Error('connect ETIMEDOUT');
      error.code = 'ETIMEDOUT';
      throw error;
    },
  });

  try {
    await assert.rejects(loaded.oatiClient.requestOati('test'), { code: 'OATI_UNAVAILABLE' });
    await assert.rejects(loaded.oatiClient.requestOati('test'), { code: 'OATI_UNAVAILABLE' });
    assert.equal(postCalls, 1);
    assert.equal(getCalls, 4);
  } finally {
    loaded.restore();
  }
});

test('requestOatiPut reports upstream HTTP errors instead of a connection failure', async () => {
  let putCalls = 0;
  const upstreamError = Object.assign(new Error('Request failed with status code 500'), {
    code: 'ERR_BAD_RESPONSE',
    response: { status: 500, data: { fault: { message: 'No se pudo actualizar la deuda.' } } },
  });
  const loaded = loadOatiClient({
    maxRetries: 0,
    postImpl: async () => ({ data: { access_token: 'test-token', expires_in: 300 } }),
    putImpl: async () => {
      putCalls += 1;
      throw upstreamError;
    },
  });

  try {
    await assert.rejects(
      loaded.oatiClient.requestOatiPut('wso2eiserver/services/test/deudores/1', {}),
      (error) => {
        assert.equal(error.code, 'OATI_UNAVAILABLE');
        assert.equal(error.message, 'OATI respondió con HTTP 500.');
        assert.equal(error.cause, upstreamError);
        return true;
      }
    );
    assert.equal(putCalls, 1);
    assert.equal(loaded.oatiClient.isOatiCircuitOpen(), true);
  } finally {
    loaded.restore();
  }
});
