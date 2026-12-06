// Web push sign-ups (src/push.js): only real push services, one owner each.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, createECDH } = require('node:crypto');
const Database = require('better-sqlite3');
const { createPush, validSubscription } = require('../src/push');

function memoryDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE user_preferences (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL, token_hash TEXT NOT NULL, created_at TEXT);
  `);
  return db;
}

function subscription(host = 'fcm.googleapis.com') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/fcm/send/${randomBytes(8).toString('hex')}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}
const token = () => randomBytes(32).toString('hex');

test('only browser push services are accepted', () => {
  assert.equal(validSubscription(subscription()), true);
  assert.equal(validSubscription(subscription('web.push.apple.com')), true);
  assert.equal(validSubscription(subscription('evil.example.com')), false);
  assert.equal(validSubscription({ ...subscription(), keys: { p256dh: 'x', auth: 'y' } }), false);
});

test('a phone owns its subscription through its device token', async () => {
  const db = memoryDb();
  const payloads = [];
  const push = createPush({ send: async (_db, _sub, payload) => { payloads.push(payload); } });
  assert.match(push.publicKey(db), /^[A-Za-z0-9_-]{87}$/);
  assert.equal(push.publicKey(db), push.publicKey(db));

  const sub = subscription();
  const mine = token();
  assert.equal(push.register(db, sub, mine), 'ok');
  assert.equal(push.register(db, sub, token()), 'conflict');
  assert.equal(push.isActive(db, sub.endpoint, mine), true);
  assert.equal(await push.test(db, sub.endpoint, token()), 'missing');
  assert.equal(await push.test(db, sub.endpoint, mine), 'sent');
  assert.equal(await push.test(db, sub.endpoint, mine), 'limited');

  assert.deepEqual(await push.broadcast(db, { title: 'Hi' }), { sent: 1, expired: 0, failed: 0 });
  assert.equal(payloads.at(-1).title, 'Hi');
  assert.equal(push.unregister(db, sub.endpoint, mine), true);
  assert.equal(push.hasSubscribers(db), false);
});

test('a gone subscription is removed, a hiccup keeps it', async () => {
  const db = memoryDb();
  let status = 500;
  const push = createPush({ send: async () => { throw Object.assign(new Error('no'), { statusCode: status }); } });
  push.register(db, subscription(), token());
  assert.deepEqual(await push.broadcast(db, { title: 'x' }), { sent: 0, expired: 0, failed: 1 });
  status = 410;
  assert.deepEqual(await push.broadcast(db, { title: 'x' }), { sent: 0, expired: 1, failed: 0 });
  assert.equal(push.hasSubscribers(db), false);
});
