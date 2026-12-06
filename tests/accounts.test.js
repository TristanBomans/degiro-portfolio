// Accounts: claim links, VPN-only accounts, and every request landing in
// the database of the account that is signed in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const multer = require('multer');

const { openAccounts } = require('../src/accounts');
const { createAccountGate, createNetworkCheck } = require('../src/auth');
const { getDb, setRequireContext, closeAll } = require('../src/database');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-accounts-'));
}

test('a claim link gives an account to the first login that uses it, once', () => {
  const accounts = openAccounts(tempDir());
  accounts.add({ id: 'family', name: 'Family' });
  const token = accounts.createClaimLink('family');

  assert.equal(accounts.inspectClaim(token).name, 'Family');
  const claimed = accounts.claim(token, { userId: 'user_a', label: 'a@example.com' });
  assert.equal(claimed.ownerUserId, 'user_a');
  assert.equal(accounts.byOwner('user_a').id, 'family');

  assert.throws(() => accounts.claim(token, { userId: 'user_b' }), { code: 'claim_used' });
  // A fresh link for an owned account cannot take it over.
  const second = accounts.createClaimLink('family');
  assert.throws(() => accounts.claim(second, { userId: 'user_b' }), { code: 'claim_taken' });
  assert.throws(() => accounts.claim('nope', { userId: 'user_b' }), { code: 'claim_invalid' });
  accounts.close();
});

test('links expire, and one login opens one portfolio', () => {
  const accounts = openAccounts(tempDir());
  accounts.add({ id: 'one' });
  accounts.add({ id: 'two' });
  const old = accounts.createClaimLink('one', { ttlMs: 1000, now: 0 });
  assert.throws(() => accounts.claim(old, { userId: 'user_a' }), { code: 'claim_expired' });

  accounts.claim(accounts.createClaimLink('one'), { userId: 'user_a' });
  assert.throws(() => accounts.claim(accounts.createClaimLink('two'), { userId: 'user_a' }), { code: 'has_account' });
  accounts.close();
});

test('a VPN-only account is claimed over the VPN only', () => {
  const accounts = openAccounts(tempDir());
  accounts.add({ id: 'private', vpnOnly: true });
  const token = accounts.createClaimLink('private');
  assert.throws(() => accounts.claim(token, { userId: 'user_a', onVpn: false }), { code: 'vpn_only' });
  // The failed attempt did not use up the link.
  assert.equal(accounts.claim(token, { userId: 'user_a', onVpn: true }).id, 'private');
  accounts.close();
});

// A small server with the real gate in front, signed in by a test header.
async function serve(t) {
  const dir = tempDir();
  const accounts = openAccounts(dir);
  setRequireContext(true);
  t.after(() => { setRequireContext(false); closeAll(); accounts.close(); });

  const isOnVpn = createNetworkCheck();
  const gate = createAccountGate({ accounts, isOnVpn, getUserId: (req) => req.get('x-test-user') || null });
  const app = express();
  app.use(express.json());
  app.use('/api', gate.gate);
  gate.accountRoutes(app);
  app.get('/api/ping', (_req, res) => res.json({ ok: true }));
  app.post('/api/note', (req, res) => {
    getDb().prepare('INSERT OR REPLACE INTO user_preferences (key, value) VALUES (?, ?)').run('note', req.body.note);
    res.json({ ok: true });
  });
  app.get('/api/note', (_req, res) => {
    res.json({ note: getDb().prepare('SELECT value FROM user_preferences WHERE key = ?').get('note')?.value ?? null });
  });
  const upload = multer({ storage: multer.memoryStorage() });
  app.post('/api/upload', upload.single('file'), gate.rebind, (req, res) => {
    getDb().prepare('INSERT OR REPLACE INTO user_preferences (key, value) VALUES (?, ?)').run('upload', req.file.buffer.toString());
    res.json({ ok: true });
  });

  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (route, { user, vpn, body, form } = {}) => {
    const headers = {};
    if (user) headers['x-test-user'] = user;
    if (vpn) headers['x-portfolio-entry'] = 'tailnet';
    let payload;
    if (form) payload = form;
    else if (body) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    return fetch(base + route, { method: payload ? 'POST' : 'GET', headers, body: payload })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
  };
  return { accounts, call, dir };
}

test('each login reads and writes only its own portfolio', async (t) => {
  const { accounts, call } = await serve(t);
  accounts.add({ id: 'alice' });
  accounts.add({ id: 'bob' });
  accounts.claim(accounts.createClaimLink('alice'), { userId: 'user_alice' });
  accounts.claim(accounts.createClaimLink('bob'), { userId: 'user_bob' });

  assert.equal((await call('/api/note', { user: 'user_alice', body: { note: 'from alice' } })).status, 200);
  assert.equal((await call('/api/note', { user: 'user_bob', body: { note: 'from bob' } })).status, 200);
  assert.equal((await call('/api/note', { user: 'user_alice' })).body.note, 'from alice');
  assert.equal((await call('/api/note', { user: 'user_bob' })).body.note, 'from bob');

  // Uploads finish outside the request's context; they still land right.
  const form = new FormData();
  form.append('file', new Blob(['bob file']), 'x.xlsx');
  assert.equal((await call('/api/upload', { user: 'user_bob', form })).status, 200);
  const bobDb = accounts.get('bob').dbFile;
  const aliceDb = accounts.get('alice').dbFile;
  const Database = require('better-sqlite3');
  const read = (file) => new Database(file, { readonly: true }).prepare("SELECT value FROM user_preferences WHERE key = 'upload'").get()?.value;
  assert.equal(read(bobDb), 'bob file');
  assert.equal(read(aliceDb), undefined);
});

test('no login, no portfolio, or off the VPN: the API says why', async (t) => {
  const { accounts, call } = await serve(t);
  accounts.add({ id: 'mine', name: 'Mine', vpnOnly: true });
  accounts.claim(accounts.createClaimLink('mine'), { userId: 'user_me', onVpn: true });

  assert.equal((await call('/api/ping')).status, 200);
  assert.deepEqual([(await call('/api/note')).status, (await call('/api/note')).body.error], [401, 'signed_out']);
  const stranger = await call('/api/note', { user: 'user_stranger' });
  assert.deepEqual([stranger.status, stranger.body.error], [403, 'no_account']);

  const offVpn = await call('/api/note', { user: 'user_me' });
  assert.deepEqual([offVpn.status, offVpn.body.error], [403, 'vpn_only']);
  assert.equal((await call('/api/note', { user: 'user_me', vpn: true })).status, 200);

  // The account endpoint answers off the VPN, so the app can say what to do.
  const me = await call('/api/account', { user: 'user_me' });
  assert.equal(me.status, 200);
  assert.equal(me.body.blocked, true);
  assert.equal(me.body.account.name, 'Mine');
});

test('a claim link works through the API for a signed-in user', async (t) => {
  const { accounts, call } = await serve(t);
  accounts.add({ id: 'sib', name: 'Sibling' });
  const token = accounts.createClaimLink('sib');

  const info = await call('/api/account/claim-info', { user: 'user_new', body: { token } });
  assert.equal(info.body.account.name, 'Sibling');
  const done = await call('/api/account/claim', { user: 'user_new', body: { token } });
  assert.equal(done.status, 200);
  assert.equal((await call('/api/account', { user: 'user_new' })).body.account.id, 'sib');
  const again = await call('/api/account/claim', { user: 'user_other', body: { token } });
  assert.equal(again.body.error, 'claim_used');
});

test('logins without a portfolio are removed after a day; owners never', async () => {
  const { pruneStrangers, DAY_MS } = require('../src/strangers');
  const accounts = openAccounts(tempDir());
  accounts.add({ id: 'owned' });
  accounts.claim(accounts.createClaimLink('owned'), { userId: 'user_owner' });

  const now = 10 * DAY_MS;
  const users = [
    { id: 'user_owner', createdAt: 0 },
    { id: 'user_old_stranger', createdAt: now - 2 * DAY_MS, primaryEmailAddress: { emailAddress: 'x@example.com' } },
    { id: 'user_new_stranger', createdAt: now - 60 * 1000 },
  ];
  const deleted = [];
  const clerk = {
    users: {
      getUserList: async ({ offset }) => ({ data: offset ? [] : users }),
      deleteUser: async (id) => { deleted.push(id); },
    },
  };

  const preview = await pruneStrangers({ clerk, accounts, now, dryRun: true });
  assert.deepEqual(plainIds(preview), ['user_old_stranger']);
  assert.deepEqual(deleted, []);

  await pruneStrangers({ clerk, accounts, now });
  assert.deepEqual(deleted, ['user_old_stranger']);
  accounts.close();
});

function plainIds(list) {
  return list.map((u) => u.id);
}
