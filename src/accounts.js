/**
 * Accounts: who may sign in, and which portfolio database is theirs.
 *
 * The registry is its own small SQLite file next to the portfolio files.
 * An account (a portfolio) is created by the operator (accountsCli.js); its
 * owner takes it over by opening a claim link while signed in. The owner can
 * then share it: a share link adds another login, with full access or view
 * only. A login opens one portfolio. Accounts marked vpn_only answer only to
 * requests that came in over the VPN, whoever is signed in.
 */
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { runWithDb } = require('./database');

const CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
// owner: everything, and shares the portfolio. full: everything else. viewer: reads.
const ROLES = ['owner', 'full', 'viewer'];
const SHARE_ROLES = ['full', 'viewer'];

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

class AccountError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function migrate(db) {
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
    CREATE TABLE IF NOT EXISTS members (
      user_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      label TEXT,
      added_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_members_account ON members(account_id);
  `);
  const linkColumns = db.prepare('PRAGMA table_info(claim_links)').all().map((c) => c.name);
  if (!linkColumns.includes('role')) db.exec("ALTER TABLE claim_links ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'");
  const accountColumns = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
  if (!accountColumns.includes('ai_summary')) db.exec('ALTER TABLE accounts ADD COLUMN ai_summary INTEGER NOT NULL DEFAULT 0');
  // Owners used to live on the account row; they are members now.
  db.transaction(() => {
    db.prepare(`
      INSERT INTO members (user_id, account_id, role, label, added_at)
      SELECT owner_user_id, id, 'owner', owner_label, COALESCE(claimed_at, created_at)
      FROM accounts WHERE owner_user_id IS NOT NULL
    `).run();
    db.prepare('UPDATE accounts SET owner_user_id = NULL, owner_label = NULL, claimed_at = NULL WHERE owner_user_id IS NOT NULL').run();
  })();
}

function openAccounts(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'accounts.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);

  // Relative files live in the data folder; absolute ones stay where they are.
  const resolveFile = (file) => (path.isAbsolute(file) ? file : path.join(dir, file));
  const shape = (row) => row && {
    id: row.id,
    name: row.name,
    dbFile: resolveFile(row.db_file),
    vpnOnly: Boolean(row.vpn_only),
    aiSummary: Boolean(row.ai_summary),
  };
  const shapeMember = (row) => row && {
    userId: row.user_id, accountId: row.account_id, role: row.role, label: row.label, addedAt: row.added_at,
  };

  function get(id) {
    return shape(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id));
  }

  function list() {
    return db.prepare('SELECT * FROM accounts ORDER BY created_at').all().map(shape);
  }

  function members(accountId) {
    return db.prepare(`
      SELECT * FROM members WHERE account_id = ?
      ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, added_at
    `).all(accountId).map(shapeMember);
  }

  function owner(accountId) {
    return shapeMember(db.prepare("SELECT * FROM members WHERE account_id = ? AND role = 'owner'").get(accountId));
  }

  // The portfolio a login opens, with its role there.
  function forUser(userId) {
    if (!userId) return null;
    const member = shapeMember(db.prepare('SELECT * FROM members WHERE user_id = ?').get(userId));
    if (!member) return null;
    return { ...get(member.accountId), role: member.role };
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

  // Summaries cost money at the operator's key: off until switched on.
  function setAiSummary(id, on) {
    const info = db.prepare('UPDATE accounts SET ai_summary = ? WHERE id = ?').run(on ? 1 : 0, id);
    if (!info.changes) throw new AccountError('not_found', `No account ${id}`, 404);
    return get(id);
  }

  // Detach the owner, so the account can be claimed again with a new link.
  function release(id) {
    if (!get(id)) throw new AccountError('not_found', `No account ${id}`, 404);
    db.prepare("DELETE FROM members WHERE account_id = ? AND role = 'owner'").run(id);
    return get(id);
  }

  function removeMember(accountId, userId) {
    const member = shapeMember(db.prepare('SELECT * FROM members WHERE user_id = ? AND account_id = ?').get(userId, accountId));
    if (!member) throw new AccountError('not_found', 'No such person on this portfolio.', 404);
    if (member.role === 'owner') throw new AccountError('is_owner', 'The owner cannot be removed.', 400);
    db.prepare('DELETE FROM members WHERE user_id = ?').run(userId);
    return member;
  }

  /**
   * A single-use link. role 'owner' takes over an unowned account; 'full'
   * or 'viewer' adds a login to an account that has an owner.
   */
  function createClaimLink(id, { role = 'owner', ttlMs = CLAIM_TTL_MS, now = Date.now() } = {}) {
    if (!get(id)) throw new AccountError('not_found', `No account ${id}`, 404);
    if (!ROLES.includes(role)) throw new AccountError('bad_role', `Role is one of ${ROLES.join(', ')}`);
    if (role !== 'owner' && !owner(id)) throw new AccountError('no_owner', 'Only a portfolio with an owner can be shared.', 409);
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(now + ttlMs).toISOString();
    db.prepare(`
      INSERT INTO claim_links (token_hash, account_id, created_at, expires_at, role) VALUES (?, ?, ?, ?, ?)
    `).run(hashToken(token), id, new Date(now).toISOString(), expiresAt, role);
    return token;
  }

  // What a link opens and with which role, without using it.
  function inspectClaim(token, { now = Date.now() } = {}) {
    const link = db.prepare('SELECT * FROM claim_links WHERE token_hash = ?').get(hashToken(token));
    if (!link) throw new AccountError('claim_invalid', 'This link is not valid.', 404);
    if (link.used_at) throw new AccountError('claim_used', 'This link was already used.', 410);
    if (Date.parse(link.expires_at) < now) throw new AccountError('claim_expired', 'This link has expired.', 410);
    const account = get(link.account_id);
    if (link.role === 'owner' && owner(account.id)) {
      throw new AccountError('claim_taken', 'This portfolio already belongs to an account.', 409);
    }
    return { ...account, role: link.role };
  }

  /**
   * Use a link for a signed-in user. A VPN-only account can only be joined
   * over the VPN.
   */
  function claim(token, { userId, label = null, onVpn = false, now = Date.now() }) {
    if (!userId) throw new AccountError('signed_out', 'Sign in first.', 401);
    return db.transaction(() => {
      const target = inspectClaim(token, { now });
      const current = forUser(userId);
      if (current) {
        throw new AccountError('has_account', `This login already opens the portfolio "${current.name}".`, 409);
      }
      if (target.vpnOnly && !onVpn) {
        throw new AccountError('vpn_only', 'This portfolio can only be opened over the VPN.', 403);
      }
      const at = new Date(now).toISOString();
      db.prepare('INSERT INTO members (user_id, account_id, role, label, added_at) VALUES (?, ?, ?, ?, ?)')
        .run(userId, target.id, target.role, label, at);
      db.prepare('UPDATE claim_links SET used_at = ?, used_by = ? WHERE token_hash = ?')
        .run(at, userId, hashToken(token));
      return forUser(userId);
    })();
  }

  function memberIds() {
    return new Set(db.prepare('SELECT user_id FROM members').all().map((r) => r.user_id));
  }

  // Run fn once for every account, each inside its own database.
  async function forEachAccountDb(fn) {
    for (const account of list()) {
      // eslint-disable-next-line no-await-in-loop
      await runWithDb(account.dbFile, () => fn(account));
    }
  }

  return {
    get, list, members, owner, forUser, add, setVpnOnly, setAiSummary, release, removeMember,
    createClaimLink, inspectClaim, claim, memberIds, forEachAccountDb,
    close: () => db.close(),
  };
}

module.exports = { openAccounts, AccountError, hashToken, ROLES, SHARE_ROLES };
