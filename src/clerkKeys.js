// Clerk's public signing keys, kept ready. Its own SDK forgets them after
// five minutes, and the first request after that waits for a round trip to
// Clerk: exactly the moment someone opens the app. Here a request uses the
// keys at hand, and older ones are refreshed behind it. A token signed with a
// key that is not here is left to the SDK, which then asks Clerk itself.
const { createPublicKey } = require('crypto');

const REFRESH_MS = 5 * 60 * 1000;
// Past this the keys are not trusted without asking Clerk first.
const MAX_AGE_MS = 60 * 60 * 1000;

function keyIdOf(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')).kid || null;
  } catch {
    return null;
  }
}

// Every session token on the request: the header, and Clerk's cookies.
function tokensOf(req) {
  const tokens = [];
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  if (bearer) tokens.push(bearer[1]);
  for (const [, , value] of String(req.headers.cookie || '').matchAll(/(?:^|;\s*)__session(_[^=;]+)?=([^;]+)/g)) tokens.push(value);
  return tokens;
}

function createClerkKeys({ fetchKeys, now = Date.now, log = console }) {
  let pems = new Map();
  let fetchedAt = 0;
  let refreshing = null;

  function refresh() {
    if (!refreshing) {
      refreshing = Promise.resolve()
        .then(fetchKeys)
        .then(({ keys }) => {
          if (!keys?.length) return;
          pems = new Map(keys.filter((key) => key.kid).map((key) => [
            key.kid,
            createPublicKey({ key, format: 'jwk' }).export({ type: 'spki', format: 'pem' }),
          ]));
          fetchedAt = now();
        })
        .catch((err) => log.error('[Clerk] Could not refresh the signing keys:', err.message))
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  // The key for this request, or null when Clerk's SDK should find it.
  function keyFor(req) {
    const age = now() - fetchedAt;
    if (age > REFRESH_MS) refresh();
    if (age > MAX_AGE_MS || String(req.headers.cookie || '').includes('__clerk_handshake')) return null;
    const ids = new Set(tokensOf(req).map(keyIdOf));
    return ids.size === 1 ? pems.get([...ids][0]) || null : null;
  }

  return { refresh, keyFor };
}

module.exports = { createClerkKeys, REFRESH_MS, MAX_AGE_MS };
