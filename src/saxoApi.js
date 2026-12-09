/**
 * Saxo OpenAPI connection: OAuth sign-in, tokens per portfolio, and GETs.
 *
 * One Saxo app (key + secret from the environment) serves the server. Each
 * portfolio that connects keeps its own tokens in user_preferences. Access
 * tokens live about 20 minutes and refresh tokens a little longer; every
 * refresh hands out a new refresh token and voids the old one. So the server
 * refreshes in the background well before either runs out, one refresh at a
 * time per portfolio, and a connection only ends when a refresh is refused.
 */
const crypto = require('crypto');
const { getDb, currentDbFile } = require('./database');

const ENVIRONMENTS = {
  live: { auth: 'https://live.logonvalidation.net', gateway: 'https://gateway.saxobank.com/openapi' },
  sim: { auth: 'https://sim.logonvalidation.net', gateway: 'https://gateway.saxobank.com/sim/openapi' },
};

const TOKENS_KEY = 'saxo_tokens';
const LOST_KEY = 'saxo_lost';
// Refresh once the access token has less than this left.
const REFRESH_MARGIN_MS = 6 * 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;

class SaxoError extends Error {
  constructor(message, { status = 500, code = 'saxo_error', body = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function saxoConfig(env = process.env) {
  const environment = (env.SAXO_ENV || 'live').toLowerCase() === 'sim' ? 'sim' : 'live';
  const publicUrl = (env.DEGIRO_PORTFOLIO_PUBLIC_URL || '').replace(/\/+$/, '');
  return {
    appKey: env.SAXO_APP_KEY || '',
    appSecret: env.SAXO_APP_SECRET || '',
    environment,
    redirectUri: env.SAXO_REDIRECT_URI || (publicUrl ? `${publicUrl}/saxo/callback` : ''),
    ...ENVIRONMENTS[environment],
  };
}

function getPref(key) {
  const row = getDb().prepare('SELECT value FROM user_preferences WHERE key = ?').get(key);
  return row?.value ?? null;
}

function setPref(key, value) {
  getDb().prepare(`
    INSERT INTO user_preferences (key, value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(key, value);
}

function deletePref(key) {
  getDb().prepare('DELETE FROM user_preferences WHERE key = ?').run(key);
}

function readJsonPref(key) {
  try {
    return JSON.parse(getPref(key) || 'null');
  } catch {
    return null;
  }
}

/**
 * createSaxoClient({ config, fetch, now }) — fetch and now are swappable so
 * tests can stand in for Saxo.
 */
function createSaxoClient({ config = saxoConfig(), fetch: doFetch = globalThis.fetch, now = () => Date.now() } = {}) {
  // state → { dbFile, createdAt }: which portfolio a sign-in belongs to.
  const pendingStates = new Map();
  // dbFile → the refresh in flight, so two callers never spend one token.
  const refreshing = new Map();

  // A secret means the code grant; without one the app uses PKCE.
  const configured = () => Boolean(config.appKey && config.redirectUri);
  const pkce = () => !config.appSecret;

  function requireConfigured() {
    if (!configured()) {
      throw new SaxoError('Saxo is not set up on this server (SAXO_APP_KEY and a public URL).', { status: 503, code: 'saxo_not_configured' });
    }
  }

  function storedTokens() {
    return readJsonPref(TOKENS_KEY);
  }

  function saveTokens(body, extra = {}) {
    const at = now();
    const previous = storedTokens() || {};
    const tokens = {
      ...previous,
      ...extra,
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      access_expires_at: at + Number(body.expires_in || 1200) * 1000,
      refresh_expires_at: at + Number(body.refresh_token_expires_in || 2400) * 1000,
      refreshed_at: new Date(at).toISOString(),
      environment: config.environment,
    };
    setPref(TOKENS_KEY, JSON.stringify(tokens));
    deletePref(LOST_KEY);
    return tokens;
  }

  // The connection is gone (refused refresh, or ran out): remember why, so
  // Settings can ask to sign in again.
  function markLost(reason) {
    const tokens = storedTokens();
    deletePref(TOKENS_KEY);
    setPref(LOST_KEY, JSON.stringify({
      at: new Date(now()).toISOString(),
      reason,
      client_id: tokens?.client_id || null,
    }));
  }

  async function tokenRequest(form) {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (pkce()) {
      form = { ...form, client_id: config.appKey };
    } else {
      headers.Authorization = `Basic ${Buffer.from(`${config.appKey}:${config.appSecret}`).toString('base64')}`;
    }
    const resp = await doFetch(`${config.auth}/token`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(form).toString(),
    });
    const text = await resp.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (!resp.ok || !body?.access_token) {
      const detail = body?.error_description || body?.error || text.slice(0, 200) || resp.statusText;
      throw new SaxoError(`Saxo refused the token request (${resp.status}): ${detail}`, { status: resp.status, code: 'saxo_token', body });
    }
    return body;
  }

  function startSignIn() {
    requireConfigured();
    const cutoff = now() - STATE_TTL_MS;
    for (const [key, entry] of pendingStates) if (entry.createdAt < cutoff) pendingStates.delete(key);
    const state = crypto.randomBytes(24).toString('hex');
    const verifier = pkce() ? crypto.randomBytes(48).toString('base64url') : null;
    pendingStates.set(state, { dbFile: currentDbFile(), createdAt: now(), verifier });
    const params = {
      response_type: 'code',
      client_id: config.appKey,
      state,
      redirect_uri: config.redirectUri,
    };
    if (verifier) {
      params.code_challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      params.code_challenge_method = 'S256';
    }
    const url = new URL(`${config.auth}/authorize`);
    url.search = new URLSearchParams(params).toString();
    return url.toString();
  }

  // The callback carries no login of ours: the state says whose it is, once.
  function takeState(state) {
    const entry = pendingStates.get(String(state || ''));
    pendingStates.delete(String(state || ''));
    if (!entry || entry.createdAt < now() - STATE_TTL_MS) {
      throw new SaxoError('This Saxo sign-in expired. Start it again from Settings.', { status: 400, code: 'saxo_state' });
    }
    return entry;
  }

  // entry is what takeState returned for this sign-in.
  async function finishSignIn(code, entry = {}) {
    requireConfigured();
    const form = { grant_type: 'authorization_code', code: String(code || ''), redirect_uri: config.redirectUri };
    if (entry.verifier) form.code_verifier = entry.verifier;
    const body = await tokenRequest(form);
    // PKCE refreshes with the same verifier as the first token.
    saveTokens(body, { connected_at: new Date(now()).toISOString(), code_verifier: entry.verifier || null });
    // Who signed in: the client key opens the reports, the ID is for display.
    const client = await get('/port/v1/clients/me');
    const tokens = storedTokens();
    setPref(TOKENS_KEY, JSON.stringify({
      ...tokens,
      client_key: client.ClientKey,
      client_id: client.ClientId || null,
      client_name: client.Name || null,
      currency: client.DefaultCurrency || 'EUR',
    }));
    return status();
  }

  async function doRefresh() {
    const tokens = storedTokens();
    if (!tokens?.refresh_token) throw new SaxoError('Saxo is not connected.', { status: 409, code: 'saxo_not_connected' });
    if (tokens.refresh_expires_at <= now()) {
      markLost('expired');
      throw new SaxoError('The Saxo session ran out. Connect Saxo again.', { status: 401, code: 'saxo_lost' });
    }
    try {
      const form = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, redirect_uri: config.redirectUri };
      if (tokens.code_verifier) form.code_verifier = tokens.code_verifier;
      return saveTokens(await tokenRequest(form));
    } catch (err) {
      // A 4xx means Saxo voided the token; anything else may pass.
      if (err.status >= 400 && err.status < 500) markLost('refused');
      throw err;
    }
  }

  function refresh() {
    const key = currentDbFile() || '';
    if (!refreshing.has(key)) {
      refreshing.set(key, doRefresh().finally(() => refreshing.delete(key)));
    }
    return refreshing.get(key);
  }

  async function accessToken() {
    requireConfigured();
    let tokens = storedTokens();
    if (!tokens) throw new SaxoError('Saxo is not connected.', { status: 409, code: 'saxo_not_connected' });
    if (tokens.access_expires_at - now() < REFRESH_MARGIN_MS) tokens = await refresh();
    return tokens.access_token;
  }

  // Background: keep the session alive. Quiet when nothing is connected.
  async function keepAlive() {
    if (!configured()) return { refreshed: false };
    const tokens = storedTokens();
    if (!tokens) return { refreshed: false };
    if (tokens.access_expires_at - now() >= REFRESH_MARGIN_MS) return { refreshed: false };
    await refresh();
    return { refreshed: true };
  }

  async function get(path, query = {}, { retry = true } = {}) {
    const token = await accessToken();
    const url = new URL(`${config.gateway}${path}`);
    for (const [k, v] of Object.entries(query)) if (v != null && v !== '') url.searchParams.set(k, String(v));
    const resp = await doFetch(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    if (resp.status === 401 && retry) {
      await refresh();
      return get(path, query, { retry: false });
    }
    const text = await resp.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!resp.ok) {
      const detail = body?.Message || body?.ErrorCode || text.slice(0, 200) || resp.statusText;
      throw new SaxoError(`Saxo ${path} failed (${resp.status}): ${detail}`, { status: resp.status, code: 'saxo_request', body });
    }
    return body;
  }

  // Every page of a list endpoint ({ Data, __next }).
  async function getAll(path, query = {}) {
    const rows = [];
    let page = await get(path, { $top: 1000, ...query });
    rows.push(...(page?.Data || []));
    while (page?.__next) {
      const next = new URL(page.__next);
      const nextQuery = Object.fromEntries(next.searchParams.entries());
      page = await get(path, nextQuery);
      rows.push(...(page?.Data || []));
    }
    return rows;
  }

  function disconnect() {
    deletePref(TOKENS_KEY);
    deletePref(LOST_KEY);
  }

  function status() {
    const tokens = storedTokens();
    const lost = readJsonPref(LOST_KEY);
    return {
      configured: configured(),
      environment: config.environment,
      connected: Boolean(tokens),
      client_id: tokens?.client_id || null,
      client_name: tokens?.client_name || null,
      connected_at: tokens?.connected_at || null,
      lost: tokens ? null : lost,
      last_sync: readJsonPref('saxo_last_sync'),
    };
  }

  return {
    config, configured, startSignIn, takeState, finishSignIn, refresh, keepAlive,
    get, getAll, disconnect, status, storedTokens,
  };
}

module.exports = { createSaxoClient, saxoConfig, SaxoError, ENVIRONMENTS };
