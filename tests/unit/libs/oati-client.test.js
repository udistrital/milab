const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modulePath = path.resolve(__dirname, '../../../src/libs/oati-client.js');
const axiosPath = require.resolve('axios');
const configPath = path.resolve(__dirname, '../../../src/config/config.js');

function loadOatiClient({ postImpl, getImpl, configOverrides = {} }) {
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
        oatiServiceName: 'servicios_academicos_produccion',
        oatiProductionServiceName: 'servicios_academicos_produccion',
        env: 'production',
        oatiRejectUnauthorized: false,
        ...configOverrides,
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

test('getAcademicServicePath uses the service namespace configured for the environment', () => {
  const loaded = loadOatiClient({
    postImpl: async () => ({ data: {} }),
    getImpl: async () => ({ data: {} }),
    configOverrides: {
      oatiServiceName: 'academica_pruebas',
    },
  });

  try {
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('carrera/0'),
      'wso2eiserver/services/academica_pruebas/carrera/0'
    );
  } finally {
    loaded.restore();
  }
});

test('test environment sends student lookup and state paths to the production namespace', () => {
  const loaded = loadOatiClient({
    postImpl: async () => ({ data: {} }),
    getImpl: async () => ({ data: {} }),
    configOverrides: {
      env: 'test',
      oatiServiceName: 'academica_pruebas',
      oatiProductionServiceName: 'servicios_academicos_produccion',
    },
  });

  try {
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('datos_basicos_activos_cedula/12345'),
      'wso2eiserver/services/servicios_academicos_produccion/datos_basicos_activos_cedula/12345'
    );
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('consultar_estado_docente/12345'),
      'wso2eiserver/services/academica_pruebas/consultar_estado_docente/12345'
    );
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('estados_codigo/A'),
      'wso2eiserver/services/servicios_academicos_produccion/estados_codigo/A'
    );
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('carrera/0'),
      'wso2eiserver/services/academica_pruebas/carrera/0'
    );
  } finally {
    loaded.restore();
  }
});

test('production environment keeps student lookup and state paths in its configured namespace', () => {
  const loaded = loadOatiClient({
    postImpl: async () => ({ data: {} }),
    getImpl: async () => ({ data: {} }),
    configOverrides: {
      env: 'production',
      oatiServiceName: 'academica_pruebas',
      oatiProductionServiceName: 'servicios_academicos_produccion',
    },
  });

  try {
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('datos_basicos_activos_cedula/12345'),
      'wso2eiserver/services/academica_pruebas/datos_basicos_activos_cedula/12345'
    );
    assert.equal(
      loaded.oatiClient.getAcademicServicePath('estados_codigo/A'),
      'wso2eiserver/services/academica_pruebas/estados_codigo/A'
    );
  } finally {
    loaded.restore();
  }
});
