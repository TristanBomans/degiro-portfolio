// The browser app is one script, written as ordered parts in static/js/.
// Each part is a piece of the same closure: the server joins them in file
// order inside one function, so they share their names without globals and
// without a build step. Tests load the same parts (tests/helpers/loadApp.js).
const fs = require('fs');
const path = require('path');

const PARTS_DIR = path.join(__dirname, 'static', 'js');

function appParts() {
  return fs.readdirSync(PARTS_DIR)
    .filter((file) => file.endsWith('.js'))
    .sort()
    .map((file) => ({ file, code: fs.readFileSync(path.join(PARTS_DIR, file), 'utf8') }));
}

function joinParts(parts) {
  return parts.map(({ file, code }) => `  // ── ${file} ──\n${code}`).join('\n');
}

function buildAppBundle() {
  return `(() => {\n${joinParts(appParts())}\n  // Starts after sign-in (static/auth.js); at once without accounts.\n  (window.portfolioAuthReady || Promise.resolve()).then(initialize);\n})();\n`;
}

let cached = null;

// Joined once in production; on every request otherwise, so edits show up
// on reload.
function appBundle() {
  if (process.env.NODE_ENV !== 'production') return buildAppBundle();
  if (!cached) cached = buildAppBundle();
  return cached;
}

module.exports = { appParts, joinParts, buildAppBundle, appBundle };
