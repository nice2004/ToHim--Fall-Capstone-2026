/**
 * Every `userRepo.<name>` the server calls must be exported by postgres.js. A missing one only
 * fails at runtime (e.g. `userRepo.getGroupsForPerson is not a function` in Ask ToHim), so this
 * reads the source instead of connecting to a database.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SERVER = path.join(__dirname, '..');

function jsFilesIn(dir) {
  return fs
    .readdirSync(path.join(SERVER, dir))
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(SERVER, dir, f));
}

function exportedNames() {
  const source = fs.readFileSync(path.join(SERVER, 'postgres.js'), 'utf8');
  const block = source.slice(source.lastIndexOf('module.exports = {'));
  return new Set([...block.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*[,:]/gm)].map((m) => m[1]));
}

test('postgres.js exports every userRepo function the server calls', () => {
  const exported = exportedNames();
  assert.ok(exported.size > 10, 'module.exports block was parsed');

  const files = [...jsFilesIn('routes'), ...jsFilesIn('services'), ...jsFilesIn('utils')];
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    if (!/require\(['"]\.\.\/postgres['"]\)/.test(source)) continue;
    for (const [, name] of source.matchAll(/\buserRepo\.([A-Za-z_$][\w$]*)/g)) {
      if (!exported.has(name)) missing.push(`${path.relative(SERVER, file)}: userRepo.${name}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

test('getGroupsForPerson is exported (Ask ToHim includes a person\'s groups)', () => {
  assert.ok(exportedNames().has('getGroupsForPerson'));
});
