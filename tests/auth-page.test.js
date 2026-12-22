// static/auth.js decides whether the last known numbers may show before the
// sign-in is checked, and leaves nothing behind when access ends.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'src', 'static', 'auth.js'), 'utf8');
const KEY = `pk_test_${Buffer.from('clerk.test$').toString('base64')}`;
const DAY = 86400000;
const REMEMBERED = { userId: 'user_1', accountId: 'a', vpnOnly: false, role: 'owner', at: Date.now() - DAY };

function element() {
  const el = {
    style: {}, dataset: {}, childElementCount: 1,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, addEventListener() {}, append() {}, appendChild() {}, remove() {},
    querySelector: () => element(), querySelectorAll: () => [],
  };
  return el;
}

// Opens the page. Clerk's scripts load, and find `user` signed in (or fail).
function open({ accounts = true, remembered = null, cookie = '__client_uat=1700000000', path: at = '/', onVpn = false, user = 'user_1', account = { id: 'a', name: 'A', role: 'owner', vpn_only: false }, clerkDown = false } = {}) {
  const store = new Map([['pm-cache:bundle:1', '{}'], ['portfolioRange', '1M']]);
  if (remembered) store.set('degiro-signed-in', JSON.stringify(remembered));
  const localStorage = new Proxy({
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k),
  }, { ownKeys: () => [...store.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });
  const page = { store, scripts: [], reloads: 0, gates: 0 };
  const settings = { accounts, publishable_key: accounts ? KEY : null };
  const window = {
    addEventListener() {},
    caches: { delete: async () => true },
    fetch: async (url) => {
      const body = url === '/api/auth/config' ? { ...settings, on_vpn: onVpn } : { account, blocked: Boolean(account?.vpn_only) && !onVpn };
      return { ok: true, status: 200, json: async () => body, clone() { return this; } };
    },
  };
  const document = {
    cookie,
    documentElement: element(),
    querySelector: () => ({ content: JSON.stringify(settings) }),
    getElementById: () => null,
    createElement: () => element(),
    body: { appendChild() { page.gates += 1; } },
    head: {
      appendChild(script) {
        page.scripts.push(script.src);
        if (clerkDown) return script.onerror();
        window.Clerk = {
          isSignedIn: Boolean(user), user: { id: user, fullName: 'X' }, session: { getToken: async () => 't' },
          load: async () => {}, mountSignIn() {}, addListener: () => () => {},
        };
        return script.onload();
      },
    },
  };
  const location = { href: `https://app.test${at}`, origin: 'https://app.test', pathname: at, reload() { page.reloads += 1; } };
  vm.runInNewContext(SOURCE, {
    window, fetch: (...args) => window.fetch(...args), document, location, localStorage, history: {}, navigator: {}, atob, URL, Headers, Request, console: { error() {} },
  });
  page.auth = window.portfolioAuth;
  page.kept = () => [...store.keys()].filter((key) => key.startsWith('pm-cache:'));
  return page;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

test('numbers show at once only for someone who was signed in here', async () => {
  assert.equal(await open({ remembered: REMEMBERED }).auth.mayShowCache, true);
  assert.equal(await open({ accounts: false }).auth.mayShowCache, true);
  assert.equal(await open().auth.mayShowCache, false);
  assert.equal(await open({ remembered: REMEMBERED, cookie: '__client_uat=0' }).auth.mayShowCache, false);
  assert.equal(await open({ remembered: { ...REMEMBERED, at: Date.now() - 8 * DAY } }).auth.mayShowCache, false);
  assert.equal(await open({ remembered: REMEMBERED, path: '/claim/abc' }).auth.mayShowCache, false);
});

test('a portfolio for the VPN only waits until this visit is on it', async () => {
  const remembered = { ...REMEMBERED, vpnOnly: true };
  assert.equal(await open({ remembered, onVpn: false }).auth.mayShowCache, false);
  assert.equal(await open({ remembered, onVpn: true }).auth.mayShowCache, true);
});

test('coming back needs neither the gate nor the sign-in screen', async () => {
  const page = open({ remembered: REMEMBERED });
  await page.auth.ready;
  assert.equal(page.gates, 0);
  assert.equal(page.scripts.length, 1);
  assert.equal(page.reloads, 0);
  assert.equal(page.kept().length, 1);
});

for (const [why, options] of [
  ['signed out', { user: '' }],
  ['someone else', { user: 'user_2' }],
  ['access gone', { account: null }],
  ['another portfolio', { account: { id: 'b', name: 'B', role: 'owner', vpn_only: false } }],
]) {
  test(`${why}: starts over with no numbers left`, async () => {
    const page = open({ remembered: REMEMBERED, ...options });
    await settle();
    assert.equal(page.reloads, 1);
    assert.deepEqual(page.kept(), []);
    assert.equal(page.store.has('degiro-signed-in'), false);
    assert.equal(page.auth.keepNothing, true);
    assert.equal(page.store.get('portfolioRange'), '1M');
  });
}

test('without a connection the last numbers stay, without a gate', async () => {
  const page = open({ remembered: REMEMBERED, clerkDown: true });
  await page.auth.ready;
  assert.equal(page.gates, 0);
  assert.equal(page.reloads, 0);
  assert.equal(page.kept().length, 1);
});
