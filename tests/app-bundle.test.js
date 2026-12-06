// The app parts share one scope (src/appBundle.js): a name declared in two
// parts silently replaces the first, so each top-level name is used once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appParts, buildAppBundle } = require('../src/appBundle');

test('no top-level name is declared in two app parts', () => {
  const seen = new Map();
  const clashes = [];
  for (const { file, code } of appParts()) {
    for (const match of code.matchAll(/^ {2}(?:async\s+)?(?:function\*?\s+|const\s+|let\s+|class\s+)([A-Za-z_$][\w$]*)/gm)) {
      const name = match[1];
      if (seen.has(name) && seen.get(name) !== file) clashes.push(`${name}: ${seen.get(name)} and ${file}`);
      seen.set(name, file);
    }
  }
  assert.deepEqual(clashes, []);
});

test('the bundle parses', () => {
  assert.doesNotThrow(() => new Function(buildAppBundle()));
});
