/**
 * Accounts: who may sign in, and which portfolio database is theirs.
 *
 * The registry is its own small SQLite file next to the portfolio files.
 * An account is created by the operator (scripts/accounts.js) and gets an
 * owner when someone opens its claim link while signed in. Accounts marked
 * vpn_only answer only to requests that came in over the VPN.
 */
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { runWithDb } = require('./database');

const CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

class AccountError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function openAccounts(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'accounts.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      db_file TEXT NOT NULL UNIQUE,
      vpn_only INTEGER NOT NULL DEFAULT 0,
      owner_user_id TEXT UNIQUE,
      owner_label TEXT,
      claimed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS claim_links (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by TEXT
    );
  `);

  // Relative files live in the data folder; absolute ones stay where they are.
  const resolveFile = (file) => (path.isAbsolute(file) ? file : path.join(dir, file));
  const shape = (row) => row && {
    id: row.id,
    name: row.name,
    dbFile: resolveFile(row.db_file),
    vpnOnly: Boolean(row.vpn_only),
    ownerUserId: row.owner_user_id,
    ownerLabel: row.owner_label,
    claimedAt: row.claimed_at,
  };

  function get(id) {
    return shape(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id));
  }

  function byOwner(userId) {
    if (!userId) return null;
    return shape(db.prepare('SELECT * FROM accounts WHERE owner_user_id = ?').get(userId));
  }

  function list() {
    return db.prepare('SELECT * FROM accounts ORDER BY created_at').all().map(shape);
  }

  function add({ id, name, dbFile, vpnOnly = false }) {
    if (!ACCOUNT_ID.test(id || '')) throw new AccountError('bad_id', 'Account ids are lowercase letters, digits and dashes');
    if (get(id)) throw new AccountError('exists', `Account ${id} already exists`);
    const file = dbFile || path.join('accounts', `${id}.db`);
    db.prepare(`
      INSERT INTO accounts (id, name, db_file, vpn_only, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, name || id, file, vpnOnly ? 1 : 0, new Date().toISOString());
    return get(id);
  }

  function setVpnOnly(id, vpnOnly) {
    const info = db.prepare('UPDATE accounts SET vpn_only = ? WHERE id = ?').run(vpnOnly ? 1 : 0, id);
    if (!info.changes) throw new AccountError('not_found', `No account ${id}`, 404);
    return get(id);
  }

  // Detach the owner, so the account can be claimed again with a new link.
  function release(id) {
    const info = db.prepare('UPDATE accounts SET owner_user_id = NULL, owner_label = NULL, claimed_at = NULL WHERE id = ?').run(id);
    if (!info.changes) throw new AccountError('not_found', `No account ${id}`, 404);
    return get(id);
  }

  function createClaimLink(id, { ttlMs = CLAIM_TTL_MS, now = Date.now() } = {}) {
    if (!get(id)) throw new AccountError('not_found', `No account ${id}`, 404);
    const token = crypto.randomBytes(24).toString('base64url');
    db.prepare(`
      INSERT INTO claim_links (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)
    `).run(hashToken(token), id, new Date(now).toISOString(), new Date(now + ttlMs).toISOString());
    return token;
  }

  // What a claim link points at, without using it.
  function inspectClaim(token, { now = Date.now() } = {}) {
    const link = db.prepare('SELECT * FROM claim_links WHERE token_hash = ?').get(hashToken(token));
    if (!link) throw new AccountError('claim_invalid', 'This link is not valid.', 404);
    if (link.used_at) throw new AccountError('claim_used', 'This link was already used.', 410);
    if (Date.parse(link.expires_at) < now) throw new AccountError('claim_expired', 'This link has expired.', 410);
    const account = get(link.account_id);
    if (account.ownerUserId) throw new AccountError('claim_taken', 'This portfolio already belongs to an account.', 409);
    return account;
  }

  /**
   * Give the account behind a claim link to a signed-in user.
   * A VPN-only account can only be claimed over the VPN.
   */
  function claim(token, { userId, label = null, onVpn = false, now = Date.now() }) {
    if (!userId) throw new AccountError('signed_out', 'Sign in first.', 401);
    return db.transaction(() => {
      const account = inspectClaim(token, { now });
      const current = byOwner(userId);
      if (current) {
        throw new AccountError('has_account', `This login already opens the portfolio "${current.name}".`, 409);
      }
      if (account.vpnOnly && !onVpn) {
        throw new AccountError('vpn_only', 'This portfolio can only be opened over the VPN.', 403);
      }
      const at = new Date(now).toISOString();
      db.prepare('UPDATE accounts SET owner_user_id = ?, owner_label = ?, claimed_at = ? WHERE id = ?')
        .run(userId, label, at, account.id);
      db.prepare('UPDATE claim_links SET used_at = ?, used_by = ? WHERE token_hash = ?')
        .run(at, userId, hashToken(token));
      return get(account.id);
    })();
  }

  // Run fn once for every account, each inside its own database.
  async function forEachAccountDb(fn) {
    for (const account of list()) {
      // eslint-disable-next-line no-await-in-loop
      await runWithDb(account.dbFile, () => fn(account));
    }
  }

  return {
    get, byOwner, list, add, setVpnOnly, release, createClaimLink, inspectClaim, claim, forEachAccountDb,
    close: () => db.close(),
  };
}

module.exports = { openAccounts, AccountError, hashToken };
