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

test('loan option view renders without equipment-selection locals', () => {
  const templatePath = path.join(viewsPath, 'home/prestamos/solicitudes/solicitar-opciones.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../../../partials/header'); -%>", '')
    .replace("<%- include('../../../partials/footer'); -%>", '');

  const html = ejs.render(template, {
    facultad: 'Facultad de prueba',
    laboratorio: 'Laboratorio de prueba',
    errorMessage: '',
    sancionesActivas: 0,
    solicitudOpciones: [],
  });

  assert.match(html, /Gestiona tus actividades de laboratorio/);
  assert.match(html, /href="\/milab\/inicio"/);
});

test('student home renders the four requested dashboard shortcuts', () => {
  const templatePath = path.join(viewsPath, 'home/inicio.ejs');
  const template = fs
    .readFileSync(templatePath, 'utf8')
    .replace("<%- include('../partials/header'); -%>", '')
    .replace("<%- include('../partials/footer'); -%>", '');

  const html = ejs.render(template, {
    locals: {
      nombre: 'Estudiante de prueba',
      tipo: 'estudiante',
      roles: ['estudiante'],
      sessionRoleLabel: 'Estudiante',
      appNavigation: {},
    },
    cspNonce: 'test-nonce',
  });

  assert.match(html, /Solicitar un préstamo/);
  assert.match(html, /href="\/milab\/prestamos\/solicitar"/);
  assert.match(html, /href="\/milab\/prestamos\/mis-solicitudes"/);
  assert.match(html, /href="\/milab\/api\/sanciones\/mis-sanciones\?accion=reclamar"/);
  assert.match(html, /href="\/milab\/api\/sanciones\/mis-sanciones"/);
  for (const image of [
    'student-dashboard-loan.svg',
    'student-dashboard-requests.svg',
    'student-dashboard-claims.svg',
    'student-dashboard-sanctions.svg',
  ]) {
    assert.match(html, new RegExp(`/milab/public/img/${image}`));
    assert.match(fs.readFileSync(path.join(viewsPath, '../public/img', image), 'utf8'), /<svg\b/);
  }
  assert.equal(
    (html.match(/class="app-home-student-card app-home-student-card--/g) || []).length,
    4
  );
});
