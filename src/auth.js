/**
 * Sign-in for the API. Clerk says who the user is; the account registry says
 * which portfolio that login opens, and with which role. Every /api request
 * then runs inside that portfolio's database (see runWithDb in database.js).
 */
const { runWithDb } = require('./database');
const { AccountError, SHARE_ROLES } = require('./accounts');

// Requests that need no account: health and the sign-in configuration.
const OPEN_ROUTES = new Set(['/api/ping', '/api/auth/config']);
// Requests that need a login but not yet an account: joining one.
const ACCOUNT_ROUTES = new Set(['/api/account', '/api/account/claim', '/api/account/claim-info']);
// What a view-only login may still send: fetching fresh prices changes no
// one's data, and notifications are per device.
const VIEWER_WRITES = [/^\/api\/refresh-live-prices$/, /^\/api\/update-market-data$/, /^\/api\/push\//];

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

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * getUserId(req) → the signed-in user id, or null.
 */
function createAccountGate({ accounts, getUserId, isOnVpn }) {
  // Runs before every /api route.
  function gate(req, res, next) {
    const route = req.path.replace(/\/+$/, '') || '/';
    const full = `/api${route === '/' ? '' : route}`;
    if (OPEN_ROUTES.has(full)) return next();

    const userId = getUserId(req);
    if (!userId) return sendError(res, new AccountError('signed_out', 'Sign in to open your portfolio.', 401));
    const account = accounts.forUser(userId);
    req.userId = userId;
    req.account = account;
    if (ACCOUNT_ROUTES.has(full)) return next();

    if (!account) {
      return sendError(res, new AccountError('no_account', 'No portfolio is linked to this login yet.', 403));
    }
    if (account.vpnOnly && !isOnVpn(req)) {
      return sendError(res, new AccountError('vpn_only', 'This portfolio can only be opened over the VPN.', 403));
    }
    if (account.role === 'viewer' && !READS.has(req.method) && !VIEWER_WRITES.some((re) => re.test(full))) {
      return sendError(res, new AccountError('read_only', 'You can view this portfolio, not change it.', 403));
    }
    return runWithDb(account.dbFile, next);
  }

  // Middleware that consumes the request stream (multer) calls next from a
  // stream callback, outside the request's database context: re-enter it.
  function rebind(req, _res, next) {
    if (!req.account) return next();
    return runWithDb(req.account.dbFile, next);
  }

  function requireOwner(req) {
    if (req.account?.role !== 'owner') throw new AccountError('not_owner', 'Only the owner can share this portfolio.', 403);
  }

  function accountRoutes(app, { getUserLabel = async () => null, publicUrl = '' } = {}) {
    const linkFor = (req, token) => {
      const base = publicUrl || `${req.protocol}://${req.get('host')}`;
      return new URL(`/claim/${token}`, base).toString();
    };

    app.get('/api/account', (req, res) => {
      const { account } = req;
      const onVpn = isOnVpn(req);
      res.json({
        signed_in: true,
        on_vpn: onVpn,
        account: account ? { id: account.id, name: account.name, vpn_only: account.vpnOnly, role: account.role } : null,
        blocked: Boolean(account && account.vpnOnly && !onVpn),
      });
    });

    app.post('/api/account/claim-info', (req, res) => {
      try {
        const target = accounts.inspectClaim(req.body?.token);
        const owner = accounts.owner(target.id);
        res.json({ account: { name: target.name, vpn_only: target.vpnOnly, role: target.role, shared_by: owner?.label || null } });
      } catch (err) {
        sendError(res, err);
      }
    });

    app.post('/api/account/claim', async (req, res) => {
      try {
        const label = await getUserLabel(req.userId).catch(() => null);
        const account = accounts.claim(req.body?.token, { userId: req.userId, label, onVpn: isOnVpn(req) });
        res.json({ account: { id: account.id, name: account.name, vpn_only: account.vpnOnly, role: account.role } });
      } catch (err) {
        sendError(res, err);
      }
    });

    // Sharing, for the owner: who has access, invite someone, take access away.
    app.get('/api/account/members', (req, res) => {
      try {
        requireOwner(req);
        res.json({
          members: accounts.members(req.account.id).map((m) => ({
            id: m.userId, label: m.label, role: m.role, added_at: m.addedAt, you: m.userId === req.userId,
          })),
        });
      } catch (err) {
        sendError(res, err);
      }
    });

    app.post('/api/account/invites', (req, res) => {
      try {
        requireOwner(req);
        const role = req.body?.role;
        if (!SHARE_ROLES.includes(role)) throw new AccountError('bad_role', 'Choose view only or full access.');
        const token = accounts.createClaimLink(req.account.id, { role });
        res.json({ url: linkFor(req, token), role, expires_in_days: 14 });
      } catch (err) {
        sendError(res, err);
      }
    });

    app.delete('/api/account/members/:userId', (req, res) => {
      try {
        requireOwner(req);
        accounts.removeMember(req.account.id, req.params.userId);
        res.json({ ok: true });
      } catch (err) {
        sendError(res, err);
      }
    });
  }

  return { gate, rebind, accountRoutes };
}

module.exports = { createAccountGate, createNetworkCheck, OPEN_ROUTES };
