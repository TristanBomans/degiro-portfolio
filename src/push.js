// Web push straight from this server to the phones that turned it on, the
// same way as TasKatya: VAPID keys made once and kept in the database, one
// subscription per phone, nothing to set up beyond allowing notifications.
const { createHash, timingSafeEqual } = require('crypto');
const webpush = require('web-push');

const PUSH_HOSTS = [
  (h) => h === 'fcm.googleapis.com' || h === 'android.googleapis.com',
  (h) => h === 'updates.push.services.mozilla.com' || h.endsWith('.push.services.mozilla.com'),
  (h) => h.endsWith('.push.apple.com'),
  (h) => h.endsWith('.notify.windows.com'),
];

// Only real browser push services, never an arbitrary server.
function validSubscription(input) {
  if (!input || typeof input !== 'object' || typeof input.endpoint !== 'string' || input.endpoint.length > 4096) return false;
  try {
    const url = new URL(input.endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
    if (!PUSH_HOSTS.some((ok) => ok(url.hostname))) return false;
  } catch {
    return false;
  }
  const keys = input.keys;
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return false;
  if (!/^[A-Za-z0-9_-]{87}$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(keys.auth)) return false;
  const p256dh = Buffer.from(keys.p256dh, 'base64url');
  return p256dh.length === 65 && p256dh[0] === 4 && Buffer.from(keys.auth, 'base64url').length === 16;
}

const validToken = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

function vapidKeys(db) {
  const row = db.prepare("SELECT value FROM user_preferences WHERE key = 'push_vapid'").get();
  if (row) return JSON.parse(row.value);
  const keys = webpush.generateVAPIDKeys();
  db.prepare("INSERT OR IGNORE INTO user_preferences (key, value) VALUES ('push_vapid', ?)").run(JSON.stringify(keys));
  return JSON.parse(db.prepare("SELECT value FROM user_preferences WHERE key = 'push_vapid'").get().value);
}

function subscriptions(db) {
  return db.prepare('SELECT endpoint, subscription, token_hash FROM push_subscriptions').all()
    .map((row) => ({ endpoint: row.endpoint, subscription: JSON.parse(row.subscription), tokenHash: row.token_hash }));
}

function findOwned(db, endpoint, token) {
  if (typeof endpoint !== 'string' || !validToken(token)) return null;
  const row = db.prepare('SELECT endpoint, subscription, token_hash FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
  return row && same(row.token_hash, hash(token)) ? { endpoint: row.endpoint, subscription: JSON.parse(row.subscription) } : null;
}

// "ok", or "conflict" when the endpoint belongs to another device token.
function register(db, subscription, token) {
  const existing = db.prepare('SELECT token_hash FROM push_subscriptions WHERE endpoint = ?').get(subscription.endpoint);
  if (existing && !same(existing.token_hash, hash(token))) return 'conflict';
  const count = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n;
  if (!existing && count >= 50) return 'full';
  db.prepare(`
    INSERT INTO push_subscriptions (endpoint, subscription, token_hash) VALUES (?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET subscription = excluded.subscription
  `).run(subscription.endpoint, JSON.stringify({ endpoint: subscription.endpoint, keys: subscription.keys }), hash(token));
  return 'ok';
}

function unregister(db, endpoint, token) {
  if (!findOwned(db, endpoint, token)) return false;
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  return true;
}

function createPush({ subject = process.env.VAPID_SUBJECT || 'mailto:portfolio@localhost', send } = {}) {
  const deliverRaw = send || ((db, subscription, payload) => {
    const keys = vapidKeys(db);
    return webpush.sendNotification(subscription, JSON.stringify(payload), {
      vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
      TTL: 6 * 3600,
      urgency: 'normal',
      timeout: 10000,
    });
  });

  // No endpoints or keys in the logs: they grant access to a phone.
  async function deliver(db, subscription, payload) {
    try {
      await deliverRaw(db, subscription, payload);
      return 'sent';
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(subscription.endpoint);
        return 'expired';
      }
      return 'failed';
    }
  }

  const lastTests = new Map();

  return {
    publicKey: (db) => vapidKeys(db).publicKey,
    register,
    unregister,
    isActive: (db, endpoint, token) => Boolean(findOwned(db, endpoint, token)),
    hasSubscribers: (db) => db.prepare('SELECT 1 FROM push_subscriptions LIMIT 1').get() != null,
    async test(db, endpoint, token) {
      const found = findOwned(db, endpoint, token);
      if (!found) return 'missing';
      const now = Date.now();
      if (now - (lastTests.get(endpoint) || 0) < 15000) return 'limited';
      lastTests.set(endpoint, now);
      return deliver(db, found.subscription, {
        title: 'Portfolio',
        body: 'Notifications work on this phone.',
        tag: 'portfolio-test',
        url: '/',
      });
    },
    // Sequential, to keep the homeserver calm.
    async broadcast(db, payload) {
      const results = { sent: 0, expired: 0, failed: 0 };
      for (const { subscription } of subscriptions(db)) results[await deliver(db, subscription, payload)] += 1;
      return results;
    },
  };
}

module.exports = { createPush, validSubscription, validToken };
