const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { config } = require('./config');

// Each account has its own SQLite file. A request (or a background job) runs
// inside runWithDb(file, …), and every getDb() in that call chain resolves to
// that file. Without accounts there is one file, config.DB_PATH.
const dbContext = new AsyncLocalStorage();
const handles = new Map();
let requireContext = false;

function openDb(file) {
  let d = handles.get(file);
  if (!d) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    d = new Database(file);
    d.pragma('journal_mode = WAL');
    d.pragma('foreign_keys = ON');
    d.pragma('cache_size = -16000');
    d.pragma('temp_store = MEMORY');
    applySchema(d);
    handles.set(file, d);
  }
  return d;
}

function getDb() {
  const file = dbContext.getStore();
  if (file) return openDb(file);
  // With accounts on, there is no shared database to fall back to.
  if (requireContext) throw new Error('No account database for this request');
  return openDb(config.DB_PATH);
}

// A compiled query, kept per database: for lookups that run many times over.
const statements = new WeakMap();

function statement(d, sql) {
  let known = statements.get(d);
  if (!known) statements.set(d, known = new Map());
  let compiled = known.get(sql);
  if (!compiled) known.set(sql, compiled = d.prepare(sql));
  return compiled;
}

function runWithDb(file, fn) {
  return dbContext.run(file, fn);
}

function currentDbFile() {
  return dbContext.getStore() || null;
}

function setRequireContext(value) {
  requireContext = Boolean(value);
}

function closeAll() {
  for (const d of handles.values()) d.close();
  handles.clear();
}

function initDb() {
  if (!requireContext) getDb();
}

function applySchema(d) {

  d.exec(`
    CREATE TABLE IF NOT EXISTS stocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT UNIQUE,
      name TEXT,
      isin TEXT UNIQUE,
      exchange TEXT,
      currency TEXT DEFAULT 'EUR',
      yahoo_ticker TEXT,
      data_provider TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_stocks_isin ON stocks(isin);
    CREATE INDEX IF NOT EXISTS idx_stocks_symbol ON stocks(symbol);

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stock_id INTEGER REFERENCES stocks(id),
      date TEXT,
      time TEXT,
      quantity INTEGER,
      price REAL,
      currency TEXT,
      value_eur REAL,
      total_eur REAL,
      venue TEXT,
      exchange_rate REAL,
      fees_eur REAL,
      transaction_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
    CREATE INDEX IF NOT EXISTS idx_transactions_stock ON transactions(stock_id);

    CREATE TABLE IF NOT EXISTS stock_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stock_id INTEGER REFERENCES stocks(id),
      date TEXT,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume INTEGER,
      currency TEXT DEFAULT 'EUR'
    );
    CREATE INDEX IF NOT EXISTS idx_stock_prices_date ON stock_prices(date);
    CREATE INDEX IF NOT EXISTS idx_stock_prices_stock ON stock_prices(stock_id);

    CREATE TABLE IF NOT EXISTS indices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT UNIQUE,
      name TEXT
    );

    CREATE TABLE IF NOT EXISTS index_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      index_id INTEGER REFERENCES indices(id),
      date TEXT,
      close REAL
    );
    CREATE INDEX IF NOT EXISTS idx_index_prices_date ON index_prices(date);

    CREATE TABLE IF NOT EXISTS exchange_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT,
      from_currency TEXT,
      to_currency TEXT DEFAULT 'EUR',
      rate REAL
    );
    CREATE INDEX IF NOT EXISTS idx_exchange_rates_date ON exchange_rates(date);

    CREATE TABLE IF NOT EXISTS cash_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT,
      time TEXT,
      value_date TEXT,
      description TEXT,
      currency TEXT DEFAULT 'EUR',
      amount REAL,
      balance REAL,
      type TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cash_movements_date ON cash_movements(date);
    CREATE INDEX IF NOT EXISTS idx_cash_movements_type ON cash_movements(type);

    -- User preferences
    CREATE TABLE IF NOT EXISTS user_preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- Notifications already sent (one row per message key)
    CREATE TABLE IF NOT EXISTS notification_log (
      key TEXT PRIMARY KEY,
      sent_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- Phones that receive web push (endpoint, keys and a hashed device token)
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      subscription TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS gmail_imports (
      message_id TEXT PRIMARY KEY,
      subject TEXT,
      imported_at TEXT,
      transaction_count INTEGER DEFAULT 0
    );

    -- Manual / other-broker holdings
    CREATE TABLE IF NOT EXISTS manual_holdings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL,
      yahoo_ticker TEXT NOT NULL,
      quantity REAL NOT NULL,
      cost_basis_eur REAL NOT NULL,
      purchase_date TEXT,
      currency TEXT DEFAULT 'EUR',
      broker TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_manual_holdings_ticker ON manual_holdings(yahoo_ticker);

    CREATE TABLE IF NOT EXISTS manual_holding_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      manual_holding_id INTEGER REFERENCES manual_holdings(id) ON DELETE CASCADE,
      date TEXT,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume INTEGER,
      currency TEXT DEFAULT 'EUR'
    );
    CREATE INDEX IF NOT EXISTS idx_manual_holding_prices_holding ON manual_holding_prices(manual_holding_id);
    CREATE INDEX IF NOT EXISTS idx_manual_holding_prices_date ON manual_holding_prices(date);

    -- One row per mailbox import, so it can be undone as a whole.
    CREATE TABLE IF NOT EXISTS import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      label TEXT,
      transaction_count INTEGER DEFAULT 0
    );
  `);

  const transactionColumns = d.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name);
  if (!transactionColumns.includes('import_batch_id')) {
    d.exec('ALTER TABLE transactions ADD COLUMN import_batch_id INTEGER');
  }
  d.exec('CREATE INDEX IF NOT EXISTS idx_transactions_import_batch ON transactions(import_batch_id)');

  // "The last price of this holding on or before a day" is the question
  // nearly every page asks: one step in these, instead of a scan.
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_stock_prices_stock_date ON stock_prices(stock_id, date);
    CREATE INDEX IF NOT EXISTS idx_manual_prices_holding_date ON manual_holding_prices(manual_holding_id, date);
    CREATE INDEX IF NOT EXISTS idx_exchange_rates_currency_date ON exchange_rates(from_currency, date);
  `);
}

module.exports = { getDb, initDb, openDb, statement, runWithDb, currentDbFile, setRequireContext, closeAll };
