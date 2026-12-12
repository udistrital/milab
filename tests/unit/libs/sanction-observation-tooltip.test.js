const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const scriptPath = path.join(__dirname, '../../../src/public/js/sanction-detail-modal.js');

test('sanction observation tooltips are initialized outside the scrollable table', () => {
  const triggers = [{ id: 'observation-trigger' }];
  const instances = [];

  class Tooltip {
    constructor(trigger, options) {
      instances.push({ trigger, options });
    }

    static getInstance() {
      return null;
    }
  }

  const document = {
    addEventListener() {},
    getElementById() {
      return null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-sanction-observation-tooltip]');
      return triggers;
    },
  };
  const window = { bootstrap: { Tooltip } };

  vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), {
    document,
    window,
    Option: function Option() {},
  });

  assert.equal(instances.length, 1);
  assert.equal(instances[0].trigger, triggers[0]);
  assert.deepEqual(
    { ...instances[0].options },
    {
      container: 'body',
      customClass: 'app-sanction-observation-tooltip',
      placement: 'top',
      trigger: 'hover focus',
    }
  );
});
