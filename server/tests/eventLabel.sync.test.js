/**
 * server/utils/eventLabel.js and mobile/utils/eventLabel.js are hand-kept copies (the app needs
 * the labels offline, and Metro does not bundle files outside mobile/). They may differ only in
 * the header comment and the module syntax (CommonJS here, `export` in the app). This test fails
 * when the label logic drifts, so a change to one copy must be made to the other.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER_FILE = path.join(ROOT, 'server', 'utils', 'eventLabel.js');
const MOBILE_FILE = path.join(ROOT, 'mobile', 'utils', 'eventLabel.js');

/** The code with the leading header comment, export syntax and blank lines removed. */
function logicOf(source) {
  return source
    .replace(/\r\n/g, '\n')
    .replace(/^\s*\/\*\*[\s\S]*?\*\/\s*/, '') // header comment only (the first block)
    .replace(/^export\s+(?=function|const|let|class)/gm, '')
    .replace(/^module\.exports\s*=\s*\{[^}]*\};?\s*$/gm, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .join('\n');
}

/** Load the mobile copy as a plain script and return its exported functions. */
function loadMobileCopy() {
  const source = fs.readFileSync(MOBILE_FILE, 'utf8');
  const exported = [...source.matchAll(/^export\s+function\s+(\w+)/gm)].map((m) => m[1]);
  const script = `${source.replace(/^export\s+/gm, '')}\n({ ${exported.join(', ')} })`;
  return { exported, api: vm.runInNewContext(script, {}) };
}

test('the mobile copy of eventLabel.js has the same logic as the server copy', () => {
  const server = logicOf(fs.readFileSync(SERVER_FILE, 'utf8'));
  const mobile = logicOf(fs.readFileSync(MOBILE_FILE, 'utf8'));
  assert.equal(
    mobile,
    server,
    'server/utils/eventLabel.js and mobile/utils/eventLabel.js differ. Apply the same change to both.'
  );
});

test('both copies export the same functions and give the same labels', () => {
  const serverApi = require('../utils/eventLabel');
  const { exported, api: mobileApi } = loadMobileCopy();
  assert.deepEqual([...exported].sort(), Object.keys(serverApi).sort());

  const cases = [
    { context: 'She had surgery last Friday and has a checkup Friday', personName: 'Katie', datePhrase: 'Friday' },
    { context: "Praying for Ella's mom's surgery", personName: 'Ella' },
    { context: null, summary: 'Josh has a job interview tomorrow morning', personName: 'Josh' },
    { context: 'recital', personName: 'Ana' },
  ];
  for (const input of cases) {
    assert.equal(mobileApi.fallbackEventLabel(input), serverApi.fallbackEventLabel(input), JSON.stringify(input));
  }
});
