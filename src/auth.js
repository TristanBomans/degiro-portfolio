/**
 * Sign-in for the API. Clerk says who the user is; the account registry says
 * which portfolio that user opens. Every /api request then runs inside that
 * portfolio's database (see runWithDb in database.js).
 */
const { runWithDb } = require('./database');
const { AccountError } = require('./accounts');

// Requests that need no account: health and the sign-in configuration.
const OPEN_ROUTES = new Set(['/api/ping', '/api/auth/config']);
// Requests that need a login but not yet an account: claiming one.
const ACCOUNT_ROUTES = new Set(['/api/account', '/api/account/claim', '/api/account/claim-info']);

/**
 * The reverse proxy marks how a request came in. Over the VPN it arrives on
 * the proxy's tailnet-only listener, which sets this header; the proxy
 * overwrites whatever a client sends, and the app has no other way in.
 */
function createNetworkCheck({ header = 'x-portfolio-entry', value = 'tailnet' } = {}) {
  return (req) => String(req.get(header) || '').toLowerCase() === value;
}

function sendError(res, err) {
  const status = err.status || 500;
  res.status(status).json({ error: err.code || 'error', message: err.message });
}

/**
 * getUserId(req) → the signed-in user id, or null.
 * getUserLabel(userId) → a readable name for the owner (optional, async).
 */
function createAccountGate({ accounts, getUserId, isOnVpn }) {
  function resolve(req) {
    const userId = getUserId(req);
    if (!userId) throw new AccountError('signed_out', 'Sign in to open your portfolio.', 401);
    const account = accounts.byOwner(userId);
    return { userId, account };
  }

  // Runs before every /api route.
  function gate(req, res, next) {
    const route = req.path.replace(/\/+$/, '') || '/';
    const full = `/api${route === '/' ? '' : route}`;
    if (OPEN_ROUTES.has(full)) return next();

    let who;
    try {
      who = resolve(req);
    } catch (err) {
      return sendError(res, err);
    }
    req.userId = who.userId;
    req.account = who.account;
    if (ACCOUNT_ROUTES.has(full)) return next();

    if (!who.account) {
      return sendError(res, new AccountError('no_account', 'No portfolio is linked to this login yet.', 403));
    }
    if (who.account.vpnOnly && !isOnVpn(req)) {
      return sendError(res, new AccountError('vpn_only', 'This portfolio can only be opened over the VPN.', 403));
    }
    return runWithDb(who.account.dbFile, next);
  }

  // Middleware that consumes the request stream (multer) calls next from a
  // stream callback, outside the request's database context: re-enter it.
  function rebind(req, _res, next) {
    if (!req.account) return next();
    return runWithDb(req.account.dbFile, next);
  }

  function accountRoutes(app, { getUserLabel = async () => null } = {}) {
    app.get('/api/account', (req, res) => {
      const { account } = req;
      const onVpn = isOnVpn(req);
      res.json({
        signed_in: true,
        on_vpn: onVpn,
        account: account ? { id: account.id, name: account.name, vpn_only: account.vpnOnly } : null,
        blocked: Boolean(account && account.vpnOnly && !onVpn),
      });
    });

    app.post('/api/account/claim-info', (req, res) => {
      try {
        const account = accounts.inspectClaim(req.body?.token);
        res.json({ account: { name: account.name, vpn_only: account.vpnOnly } });
      } catch (err) {
        sendError(res, err);
      }
    });

    app.post('/api/account/claim', async (req, res) => {
      try {
        const label = await getUserLabel(req.userId).catch(() => null);
        const account = accounts.claim(req.body?.token, { userId: req.userId, label, onVpn: isOnVpn(req) });
        res.json({ account: { id: account.id, name: account.name, vpn_only: account.vpnOnly } });
      } catch (err) {
        sendError(res, err);
      }
    });
  }

  return { gate, rebind, accountRoutes };
}

module.exports = { createAccountGate, createNetworkCheck, OPEN_ROUTES };
