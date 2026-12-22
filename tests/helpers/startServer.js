// The real server on a free port, over a throwaway database folder.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..', '..');

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-server-'));
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DEGIRO_PORTFOLIO_|CLERK_)/.test(key)));
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'fakeYahoo.js'), 'src/server.js'], {
    cwd: ROOT,
    env: { ...env, NODE_ENV: 'production', DEGIRO_PORTFOLIO_HOST: '127.0.0.1', DEGIRO_PORTFOLIO_PORT: String(port), DEGIRO_PORTFOLIO_DB_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const read = (chunk) => { log += chunk; if (log.includes('running on')) resolve(); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', () => reject(new Error(`The server stopped: ${log}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const db = new Database(path.join(dir, 'degiro_portfolio.db'));
  return {
    db,
    get: (url, options) => fetch(base + url, options),
    async stop() {
      db.close();
      child.kill();
      await new Promise((resolve) => { child.once('exit', resolve); });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { startServer };
