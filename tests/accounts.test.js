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
  assert.equal(claimed.role, 'owner');
  assert.equal(accounts.forUser('user_a').id, 'family');
  assert.equal(accounts.owner('family').label, 'a@example.com');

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
  call.base = base;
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


test('an owner shares a portfolio: full access or view only', async (t) => {
  const { accounts, call } = await serve(t);
  accounts.add({ id: 'home', name: 'Home' });
  accounts.claim(accounts.createClaimLink('home'), { userId: 'user_owner', label: 'owner@example.com' });

  // Only the owner makes share links.
  const invite = await call('/api/account/invites', { user: 'user_owner', body: { role: 'viewer' } });
  assert.equal(invite.status, 200);
  const token = invite.body.url.split('/claim/')[1];
  const info = await call('/api/account/claim-info', { user: 'user_partner', body: { token } });
  assert.deepEqual([info.body.account.role, info.body.account.shared_by], ['viewer', 'owner@example.com']);
  assert.equal((await call('/api/account/claim', { user: 'user_partner', body: { token } })).status, 200);

  // Both logins open the same portfolio.
  await call('/api/note', { user: 'user_owner', body: { note: 'shared' } });
  assert.equal((await call('/api/note', { user: 'user_partner' })).body.note, 'shared');

  // A viewer reads, but cannot change anything or share further.
  const write = await call('/api/note', { user: 'user_partner', body: { note: 'nope' } });
  assert.deepEqual([write.status, write.body.error], [403, 'read_only']);
  assert.equal((await call('/api/account/invites', { user: 'user_partner', body: { role: 'full' } })).status, 403);
  assert.equal((await call('/api/account/members', { user: 'user_partner' })).status, 403);

  // Full access writes; the owner sees everyone and can take access away.
  const full = (await call('/api/account/invites', { user: 'user_owner', body: { role: 'full' } })).body.url.split('/claim/')[1];
  await call('/api/account/claim', { user: 'user_helper', body: { token: full } });
  assert.equal((await call('/api/note', { user: 'user_helper', body: { note: 'by helper' } })).status, 200);
  const people = (await call('/api/account/members', { user: 'user_owner' })).body.members;
  assert.deepEqual(people.map((m) => m.role), ['owner', 'viewer', 'full']);

  const res = await fetch(`${call.base}/api/account/members/user_partner`, { method: 'DELETE', headers: { 'x-test-user': 'user_owner' } });
  assert.equal(res.status, 200);
  assert.equal((await call('/api/note', { user: 'user_partner' })).body.error, 'no_account');
  // The owner stays.
  assert.throws(() => accounts.removeMember('home', 'user_owner'), { code: 'is_owner' });
});

test('sharing a VPN-only portfolio keeps it VPN-only for everyone', async (t) => {
  const { accounts, call } = await serve(t);
  accounts.add({ id: 'private', vpnOnly: true });
  accounts.claim(accounts.createClaimLink('private'), { userId: 'user_owner', onVpn: true });
  const token = accounts.createClaimLink('private', { role: 'full' });

  assert.equal((await call('/api/account/claim', { user: 'user_partner', body: { token } })).body.error, 'vpn_only');
  assert.equal((await call('/api/account/claim', { user: 'user_partner', vpn: true, body: { token } })).status, 200);
  assert.equal((await call('/api/note', { user: 'user_partner' })).body.error, 'vpn_only');
  assert.equal((await call('/api/note', { user: 'user_partner', vpn: true })).status, 200);
});

test('old registries move their owners into members', () => {
  const dir = tempDir();
  const Database = require('better-sqlite3');
  const old = new Database(path.join(dir, 'accounts.db'));
  old.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, db_file TEXT NOT NULL UNIQUE, vpn_only INTEGER NOT NULL DEFAULT 0,
      owner_user_id TEXT UNIQUE, owner_label TEXT, claimed_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE claim_links (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, used_by TEXT);
    INSERT INTO accounts VALUES ('me', 'Me', 'me.db', 1, 'user_me', 'me@example.com', '2026-12-06T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO accounts VALUES ('open', 'Open', 'open.db', 0, NULL, NULL, NULL, '2026-12-01T00:00:00Z');
  `);
  old.close();
  const accounts = openAccounts(dir);
  assert.deepEqual(accounts.forUser('user_me'), { ...accounts.get('me'), role: 'owner' });
  assert.equal(accounts.owner('me').label, 'me@example.com');
  assert.equal(accounts.owner('open'), undefined);
  // An owned portfolio takes share links; an unowned one only a claim link.
  assert.ok(accounts.createClaimLink('me', { role: 'viewer' }));
  assert.throws(() => accounts.createClaimLink('open', { role: 'viewer' }), { code: 'no_owner' });
  accounts.close();
});
