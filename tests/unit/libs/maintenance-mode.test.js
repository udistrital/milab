const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modulePath = path.resolve(__dirname, '../../../src/libs/maintenance-mode.js');
const dbPath = path.resolve(__dirname, '../../../src/libs/db.js');

function loadLib({ queryImpl = async () => ({ rows: [] }) } = {}) {
  const originals = new Map();
  const calls = [];

  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return queryImpl(sql, params);
    },
  };

  originals.set(dbPath, require.cache[dbPath]);
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: pool };
  delete require.cache[modulePath];

  const lib = require(modulePath);

  return {
    ...lib,
    calls,
    restore() {
      const original = originals.get(dbPath);
      if (original) require.cache[dbPath] = original;
      else delete require.cache[dbPath];
      delete require.cache[modulePath];
    },
  };
}

test('readState reports the window disabled with the default message when no row exists', async () => {
  const lib = loadLib({ queryImpl: async () => ({ rows: [] }) });

  try {
    const state = await lib.readState();

    assert.deepEqual(state, {
      enabled: false,
      message: lib.DEFAULT_MAINTENANCE_MESSAGE,
    });
    assert.equal(lib.calls.length, 1);
    assert.deepEqual(lib.calls[0].params, [lib.MAINTENANCE_MENU_ROUTE]);
  } finally {
    lib.restore();
  }
});

test('readState reports the window enabled and returns the stored message trimmed', async () => {
  const lib = loadLib({
    queryImpl: async () => ({
      rows: [{ mantenimiento_activo: true, mantenimiento_mensaje: '  Volvemos a las 8  ' }],
    }),
  });

  try {
    assert.deepEqual(await lib.readState(), { enabled: true, message: 'Volvemos a las 8' });
  } finally {
    lib.restore();
  }
});

test('readState falls back to the default message when the stored message is blank', async () => {
  const lib = loadLib({
    queryImpl: async () => ({
      rows: [{ mantenimiento_activo: true, mantenimiento_mensaje: '   ' }],
    }),
  });

  try {
    assert.deepEqual(await lib.readState(), {
      enabled: true,
      message: lib.DEFAULT_MAINTENANCE_MESSAGE,
    });
  } finally {
    lib.restore();
  }
});

test('readState caches the state so repeated calls do not hit the database', async () => {
  const lib = loadLib({
    queryImpl: async () => ({ rows: [{ mantenimiento_activo: true, mantenimiento_mensaje: 'x' }] }),
  });

  try {
    await lib.readState();
    await lib.readState();

    assert.equal(lib.calls.length, 1);
  } finally {
    lib.restore();
  }
});

test('resetCache forces the next read to query the database again', async () => {
  const lib = loadLib({
    queryImpl: async () => ({
      rows: [{ mantenimiento_activo: false, mantenimiento_mensaje: null }],
    }),
  });

  try {
    await lib.readState();
    lib.resetCache();
    await lib.readState();

    assert.equal(lib.calls.length, 2);
  } finally {
    lib.restore();
  }
});

test('readState fails safe (disabled) when the database query throws', async () => {
  const lib = loadLib({
    queryImpl: async () => {
      throw new Error('connection refused');
    },
  });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);

  try {
    assert.deepEqual(await lib.readState(), {
      enabled: false,
      message: lib.DEFAULT_MAINTENANCE_MESSAGE,
    });
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = originalWarn;
    lib.restore();
  }
});

test('writeState persists the new state and refreshes the cache', async () => {
  const lib = loadLib({ queryImpl: async () => ({ rowCount: 1 }) });

  try {
    const result = await lib.writeState({ enabled: true, message: 'Mantenimiento en curso' });

    assert.deepEqual(result, {
      updated: true,
      state: { enabled: true, message: 'Mantenimiento en curso' },
    });
    assert.deepEqual(lib.calls[0].params, [
      true,
      'Mantenimiento en curso',
      lib.MAINTENANCE_MENU_ROUTE,
    ]);

    await lib.readState();
    assert.equal(lib.calls.length, 1);
  } finally {
    lib.restore();
  }
});

test('writeState stores null and uses the default message when the message is empty', async () => {
  const lib = loadLib({ queryImpl: async () => ({ rowCount: 1 }) });

  try {
    const result = await lib.writeState({ enabled: false, message: '   ' });

    assert.equal(lib.calls[0].params[1], null);
    assert.deepEqual(result.state, { enabled: false, message: lib.DEFAULT_MAINTENANCE_MESSAGE });
  } finally {
    lib.restore();
  }
});

test('writeState truncates the stored message to the maximum length', async () => {
  const lib = loadLib({ queryImpl: async () => ({ rowCount: 1 }) });

  try {
    const result = await lib.writeState({ enabled: true, message: 'x'.repeat(1200) });

    assert.equal(lib.calls[0].params[1].length, lib.MAX_MESSAGE_LENGTH);
    assert.equal(result.state.message.length, lib.MAX_MESSAGE_LENGTH);
  } finally {
    lib.restore();
  }
});

test('writeState reports updated false when the menu item does not exist', async () => {
  const lib = loadLib({ queryImpl: async () => ({ rowCount: 0 }) });

  try {
    const result = await lib.writeState({ enabled: true, message: 'Mantenimiento' });

    assert.equal(result.updated, false);
  } finally {
    lib.restore();
  }
});
