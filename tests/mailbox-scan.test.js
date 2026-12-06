const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The scan route in the real server, with the mailbox faked: it once
// referred to a variable that had moved into a helper and failed every scan.
test('scanning the mailbox answers with what it found', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'degiro-scan-test-'));
  const port = 39000 + Math.floor(Math.random() * 1000);
  const server = spawn(process.execPath, ['-r', path.join(__dirname, 'helpers', 'fakeMailbox.js'), path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, DEGIRO_PORTFOLIO_DB_DIR: dir, DEGIRO_PORTFOLIO_PORT: String(port), DEGIRO_PORTFOLIO_HOST: '127.0.0.1', CLERK_PUBLISHABLE_KEY: '', CLERK_SECRET_KEY: '' },
    stdio: 'ignore',
  });
  t.after(() => server.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/api/ping`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const res = await fetch(`${base}/api/gmail/scan`, { method: 'POST' });
  const body = await res.json();
  assert.equal(res.status, 200, body.message);
  assert.equal(body.success, true);
  assert.equal(body.emailsFound, 1);
  assert.equal(body.emailsFailed, 1);
  assert.equal(body.newCount, 0);
});
