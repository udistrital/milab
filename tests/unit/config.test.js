const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const configPath = path.resolve(__dirname, '../../src/config/config.js');

function loadConfigWithDatabasePath(databasePath, legacySchema) {
  const previousDatabasePath = process.env.DB_SEARCH_PATH;
  const previousLegacySchema = process.env.DB_SCHEMA;
  const previousConfigModule = require.cache[configPath];

  if (databasePath === undefined) {
    process.env.DB_SEARCH_PATH = '';
  } else {
    process.env.DB_SEARCH_PATH = databasePath;
  }
  if (legacySchema === undefined) {
    delete process.env.DB_SCHEMA;
  } else {
    process.env.DB_SCHEMA = legacySchema;
  }
  delete require.cache[configPath];

  try {
    return require(configPath).config;
  } finally {
    if (previousDatabasePath === undefined) {
      delete process.env.DB_SEARCH_PATH;
    } else {
      process.env.DB_SEARCH_PATH = previousDatabasePath;
    }

    if (previousLegacySchema === undefined) {
      delete process.env.DB_SCHEMA;
    } else {
      process.env.DB_SCHEMA = previousLegacySchema;
    }

    if (previousConfigModule) {
      require.cache[configPath] = previousConfigModule;
    } else {
      delete require.cache[configPath];
    }
  }
}

test('database search path is trimmed and deduplicated', () => {
  const config = loadConfigWithDatabasePath(' core, inventarios,core ');

  assert.deepEqual(config.dbSchemas, ['core', 'inventarios']);
  assert.equal(config.options, '-c search_path=core,inventarios');
});

test('retired DB_SCHEMA is ignored when DB_SEARCH_PATH is absent', () => {
  const config = loadConfigWithDatabasePath(undefined, 'milab');

  assert.deepEqual(config.dbSchemas, [
    'core',
    'inventarios',
    'prestamos',
    'capacitacion',
    'certificados',
    'encuentros',
    'hojas_vida',
    'sanciones',
    'auditoria',
  ]);
  assert.doesNotMatch(config.options, /milab/);
});

test('default database search path excludes the retired milab schema', () => {
  const config = loadConfigWithDatabasePath(undefined);

  assert.deepEqual(config.dbSchemas, [
    'core',
    'inventarios',
    'prestamos',
    'capacitacion',
    'certificados',
    'encuentros',
    'hojas_vida',
    'sanciones',
    'auditoria',
  ]);
  assert.doesNotMatch(config.options, /milab/);
});
