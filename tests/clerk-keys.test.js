// Clerk's signing keys at hand (src/clerkKeys.js): only used when they are
// fresh and clearly the ones this request needs; else Clerk's SDK asks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { createClerkKeys, REFRESH_MS, MAX_AGE_MS } = require('../src/clerkKeys');

const jwk = (kid) => ({ kid, ...generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' }) });
const token = (kid) => `${Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url')}.e30.x`;
const request = (headers) => ({ headers });
const bearer = (kid) => request({ authorization: `Bearer ${token(kid)}` });

async function setup() {
  const at = { now: 1000, asked: 0, keys: [jwk('one')], fail: false };
  const keys = createClerkKeys({
    now: () => at.now,
    log: { error() {} },
    fetchKeys: async () => {
      at.asked += 1;
      if (at.fail) throw new Error('down');
      return { keys: at.keys };
    },
  });
  await keys.refresh();
  return { at, keys };
}

test('a known key is used, from the header or the cookie', async () => {
  const { keys } = await setup();
  assert.match(keys.keyFor(bearer('one')), /BEGIN PUBLIC KEY/);
  assert.match(keys.keyFor(request({ cookie: `a=1; __session=${token('one')}; __session_x=${token('one')}` })), /BEGIN PUBLIC KEY/);
});

test('anything else is left to Clerk', async () => {
  const { keys } = await setup();
  assert.equal(keys.keyFor(bearer('two')), null);
  assert.equal(keys.keyFor(request({})), null);
  assert.equal(keys.keyFor(request({ authorization: 'Bearer nonsense' })), null);
  assert.equal(keys.keyFor(request({ authorization: `Bearer ${token('one')}`, cookie: `__session=${token('two')}` })), null);
  assert.equal(keys.keyFor(request({ authorization: `Bearer ${token('one')}`, cookie: '__clerk_handshake=x' })), null);
});

test('older keys are refreshed behind the request, too old ones are not used', async () => {
  const { at, keys } = await setup();
  at.now += REFRESH_MS + 1;
  assert.ok(keys.keyFor(bearer('one')));
  await keys.refresh();
  assert.equal(at.asked, 2);
  at.fail = true;
  at.now += MAX_AGE_MS + 1;
  assert.equal(keys.keyFor(bearer('one')), null);
  await keys.refresh();
  assert.equal(keys.keyFor(bearer('one')), null);
});
