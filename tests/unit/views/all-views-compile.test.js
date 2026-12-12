const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const viewsPath = path.resolve(__dirname, '../../../src/views');

function findEjsFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return findEjsFiles(entryPath);
    return entry.isFile() && entry.name.endsWith('.ejs') ? [entryPath] : [];
  });
}

test('all EJS pages and partials compile', () => {
  const templates = findEjsFiles(viewsPath);
  assert.ok(templates.length > 0, 'expected to find application EJS templates');

  templates.forEach((templatePath) => {
    assert.doesNotThrow(
      () => ejs.compile(fs.readFileSync(templatePath, 'utf8'), { filename: templatePath }),
      `EJS syntax error in ${path.relative(viewsPath, templatePath)}`
    );
  });
});

test('receipt block control is disabled when the sanction already has an SGA debt', () => {
  const partialPath = path.resolve(viewsPath, 'partials/sanction-receipt-block-cell.ejs');
  const html = ejs.render(fs.readFileSync(partialPath, 'utf8'), {
    sanction: {
      id: 42,
      sga_deuda_id: '84721',
      sga_deuda_estado: '1',
      canBloquearRecibo: false,
      canInactivarRecibo: true,
      periodo: 1,
    },
  });

  assert.match(html, /data-multa-id="42"[\s\S]*disabled/);
  assert.doesNotMatch(html, /app-sga-block-select/);
});

test('only administrators receive a recovery control for pending SGA reservations', () => {
  const partialPath = path.resolve(viewsPath, 'partials/sanction-receipt-block-cell.ejs');
  const sanction = {
    id: 342,
    sga_deuda_estado: 'pending',
    canBloquearRecibo: false,
    canInactivarRecibo: false,
    periodo: 2,
  };
  const adminHtml = ejs.render(fs.readFileSync(partialPath, 'utf8'), {
    sanction,
    adminReceiptDebug: true,
  });
  const nonAdminHtml = ejs.render(fs.readFileSync(partialPath, 'utf8'), {
    sanction,
    adminReceiptDebug: false,
  });

  assert.match(adminHtml, /app-sga-block-reconcile/);
  assert.doesNotMatch(nonAdminHtml, /app-sga-block-reconcile/);
});
