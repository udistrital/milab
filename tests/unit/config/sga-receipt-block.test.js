const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const configPath = path.resolve(__dirname, '../../../src/config/config.js');

function getReceiptBlockEnabled(environment, override) {
  const previousEnvironment = process.env.NODE_ENV;
  const previousOverride = process.env.SGA_RECEIPT_BLOCK_ENABLED;

  process.env.NODE_ENV = environment;
  process.env.SGA_RECEIPT_BLOCK_ENABLED = override;
  delete require.cache[configPath];

  try {
    return require(configPath).config.sgaReceiptBlockEnabled;
  } finally {
    delete require.cache[configPath];
    if (previousEnvironment === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousEnvironment;
    }
    if (previousOverride === undefined) {
      delete process.env.SGA_RECEIPT_BLOCK_ENABLED;
    } else {
      process.env.SGA_RECEIPT_BLOCK_ENABLED = previousOverride;
    }
  }
}

test('receipt blocking is enabled by default in production', () => {
  assert.equal(getReceiptBlockEnabled('production', ''), true);
});

test('receipt blocking can still be explicitly disabled', () => {
  assert.equal(getReceiptBlockEnabled('production', 'false'), false);
});
