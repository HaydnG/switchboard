const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// The page's scripts are plain classic scripts sharing one namespace, loaded
// in the order public/index.html gives. A script that reads, while it loads, a
// global that a later script creates throws and silently does nothing. This
// loads the real scripts in that order, without a window, to catch that.

const publicDir = path.resolve(__dirname, '..', 'public');

function pageScriptsInOrder() {
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const dom = new JSDOM(html);
  return [...dom.window.document.querySelectorAll('script[src]')]
    .map(script => script.getAttribute('src'))
    .filter(src => !src.startsWith('../'));
}

// Failures caused by the windowless environment rather than by script order.
// Each names the script and the start of the message it is known to produce.
const ENVIRONMENT_LIMITS = [
  [/^file-panel\.js$/, 'localStorage is not available'],
  [/^terminal-manager\.js$/, "Cannot read properties of undefined (reading 'platform')"],
  [/^grid-view\.js$/, 'localStorage is not available'],
];

function loadScriptsUntil(scriptLimit) {
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'file://' + path.join(publicDir, 'index.html') });
  const context = dom.getInternalVMContext();
  const failures = [];
  for (const src of pageScriptsInOrder()) {
    // app.js starts the app: it needs the preload bridge and live terminals.
    if (src === scriptLimit) break;
    const file = path.join(publicDir, src);
    if (!fs.existsSync(file)) continue;
    try {
      vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    } catch (error) {
      const known = ENVIRONMENT_LIMITS.some(([script, message]) => script.test(src) && String(error.message).startsWith(message));
      if (!known) failures.push({ script: src, message: String(error.message) });
    }
  }
  return failures;
}

test('every script before app.js loads without reading a global a later script creates', () => {
  assert.deepEqual(loadScriptsUntil('app.js'), []);
});

test('the load check itself catches a script that reads a later global', () => {
  // The fault in its simplest form: a script reads, at its top level, a name
  // that only a later script declares. Inside a function that never runs, the
  // same read throws nothing, which is why the check loads whole scripts.
  const dom = new JSDOM('<div id="target"></div>', { runScripts: 'outside-only' });
  const context = dom.getInternalVMContext();
  assert.throws(
    () => vm.runInContext("document.getElementById('target').addEventListener('click', () => {}); laterName.focus();", context),
    /laterName is not defined/,
  );
});
