const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const { appBundle } = require('./appBundle');
const { detectMonthlyBuy, monthStatus, buyHabit, buyDayIn, addedByYear } = require('./plan');
const notifierLib = require('./notifier');
const { createPush, validSubscription, validToken } = require('./push');

const { brusselsNow } = notifierLib;
const path = require('path');
const multer = require('multer');
const packageJson = require('../package.json');
const { config, col } = require('./config');
const { getDb, initDb, statement, setRequireContext, runWithDb, currentDbFile } = require('./database');
const { openAccounts } = require('./accounts');
const { createAccountGate, createNetworkCheck } = require('./auth');
const { createAnswerCache, refuse } = require('./answerCache');
const { TextBody, sendText } = require('./httpText');
const { createPriceBook } = require('./priceBook');
const { createClerkKeys } = require('./clerkKeys');
const { resolveTickerFromIsin } = require('./tickerResolver');
const { dayPrices, dayValues } = require('./dayPrices');
const { dayMovers, dayBackground } = require('./movers');
const { createSummaries } = require('./newsSummary');
const { getYahoo, fetchStockPrices, fetchManualHoldingPrices, fetchIndexPrices, fetchLiveQuotes, persistManualLivePriceSnapshot } = require('./priceFetcher');
const { clearDegiroTrades, processTransactionFile, processSaxoPdf, processAccountFile, processConfirmationRows, previewConfirmationRows, listImportBatches, undoImportBatch, importBatch, addSaxoCashMovements } = require('./importData');
const { createSaxoClient } = require('./saxoApi');
const { syncSaxo, syncMessage } = require('./saxoSync');
const gmail = require('./gmail');
const { parseConfirmationEmail } = require('./parseConfirmationEmail');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const SERVER_START_TIME = Date.now();
const HOURLY_LIVE_REFRESH_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
let hourlyLiveRefreshInterval = null;
let hourlyLiveRefreshRunning = false;

app.set('trust proxy', config.TRUST_PROXY);

function getHostname(hostHeader) {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch (_err) {
    return hostHeader.split(':')[0];
  }
}

function redirectCanonicalOrigin(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    next();
    return;
  }

  if (config.PUBLIC_URL) {
    const publicUrl = new URL(config.PUBLIC_URL);
    const expectedProtocol = publicUrl.protocol.slice(0, -1);
    const expectedHost = publicUrl.host;

    if (req.protocol !== expectedProtocol || req.get('host') !== expectedHost) {
      const target = new URL(req.originalUrl, publicUrl);
      res.redirect(308, target.toString());
      return;
    }
  } else {
    const hostname = getHostname(req.get('host'));

    if (hostname === '0.0.0.0' || hostname === '::') {
      const target = new URL(req.originalUrl, `${req.protocol}://localhost:${config.PORT}`);
      res.redirect(308, target.toString());
      return;
    }
  }

  next();
}

app.use(redirectCanonicalOrigin);

// Static files. The page asks for its script and styles by the hash of their
// contents (?v=, see indexHtml), so that exact file may stay in the browser
// for good; without the hash it is checked every time.
const FOREVER = 'public, max-age=31536000, immutable';
const STATIC_DIR = path.join(__dirname, 'static');
app.get('/static/:name(app.js|auth.js|styles.css)', (req, res) => {
  const asset = versionedAsset(req.params.name);
  sendText(req, res, asset.body, req.query.v === asset.hash ? FOREVER : 'no-cache');
});
app.use('/static', express.static(STATIC_DIR, {
  setHeaders(res, file) {
    if (file.endsWith('.woff2')) res.setHeader('Cache-Control', FOREVER);
    else if (/\.(png|svg|ico|webp)$/.test(file)) res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  },
}));
app.use(express.json());

// ─── Accounts ────────────────────────────────────────────────────────
// With Clerk keys set, every /api request needs a login, and runs inside the
// database of the account that login owns. Without them the app serves its
// one database to anyone who can reach it, as before.
const accountsEnabled = Boolean(config.CLERK_SECRET_KEY && config.CLERK_PUBLISHABLE_KEY);
const accounts = accountsEnabled ? openAccounts(config.DB_DIR) : null;
const isOnVpn = createNetworkCheck({ header: config.VPN_HEADER, value: config.VPN_HEADER_VALUE });
let accountGate = null;

app.get('/api/auth/config', (req, res) => {
  res.json({
    accounts: accountsEnabled,
    publishable_key: accountsEnabled ? config.CLERK_PUBLISHABLE_KEY : null,
    // How the proxy says this request came in; also lets the setup be checked.
    on_vpn: isOnVpn(req),
  });
});

if (accountsEnabled) {
  setRequireContext(true);
  const { clerkMiddleware, getAuth, clerkClient } = require('@clerk/express');
  accountGate = createAccountGate({
    accounts,
    isOnVpn,
    getUserId: (req) => getAuth(req).userId || null,
  });
  const clerkKeys = createClerkKeys({ fetchKeys: () => clerkClient.jwks.getJwks() });
  clerkKeys.refresh();
  setInterval(clerkKeys.refresh, 45 * 60 * 1000).unref();
  const clerkOptions = config.PUBLIC_URL ? { authorizedParties: [new URL(config.PUBLIC_URL).origin] } : {};
  app.use('/api', clerkMiddleware((req) => {
    const jwtKey = clerkKeys.keyFor(req);
    return jwtKey ? { ...clerkOptions, jwtKey } : clerkOptions;
  }));
  app.use('/api', accountGate.gate);
  // Invite-only: logins that never got a portfolio are removed after a day.
  const { pruneStrangers } = require('./strangers');
  const pruneJob = () => pruneStrangers({ clerk: clerkClient, accounts })
    .then((removed) => removed.length && console.log(`[Accounts] Removed ${removed.length} login(s) without a portfolio`))
    .catch((err) => console.error('[Accounts] Prune failed:', err.message));
  setInterval(pruneJob, 6 * 60 * 60 * 1000).unref();
  setTimeout(pruneJob, 60 * 1000).unref();
  accountGate.accountRoutes(app, {
    publicUrl: config.PUBLIC_URL,
    getUserLabel: async (userId) => {
      const user = await clerkClient.users.getUser(userId);
      return user.primaryEmailAddress?.emailAddress || [user.firstName, user.lastName].filter(Boolean).join(' ') || null;
    },
  });
}

// File uploads finish in a stream callback; put the request back in its account.
const uploadFile = [
  upload.single('file'),
  (req, res, next) => (accountGate ? accountGate.rebind(req, res, next) : next()),
];

// Runs fn once per account database, or once on the single database.
async function forEachDatabase(fn) {
  if (accounts) return accounts.forEachAccountDb(fn);
  return fn(null);
}

// ─── Computed answers ────────────────────────────────────────────────
// A GET whose answer follows from the database: computed once, then kept
// until the database or the day changes (answerCache.js). compute() gets
// { query, params } and returns the body, or refuse(status, body).
let dayKeyMinute = 0;
let dayKeyValue = '';
function dayKey() {
  const minute = Math.floor(Date.now() / 60000);
  if (minute !== dayKeyMinute) {
    const now = new Date();
    dayKeyMinute = minute;
    dayKeyValue = `${now.toISOString().slice(0, 10)}|${now.getFullYear()}-${now.getMonth()}-${now.getDate()}|${brusselsNow(now).date}`;
  }
  return dayKeyValue;
}

const answers = createAnswerCache({ getDb, dayKey });
const computes = new Map();

function answerOf(route, { query = {}, params = {} } = {}) {
  const key = `${route}|${JSON.stringify(params)}|${JSON.stringify(Object.entries(query).sort(([a], [b]) => (a < b ? -1 : 1)))}`;
  return answers.answer(key, () => computes.get(route)({ query, params }));
}

function computed(route, compute, onError = null) {
  computes.set(route, compute);
  app.get(route, (req, res, next) => {
    try {
      answers.send(req, res, answerOf(route, { query: req.query, params: req.params }));
    } catch (err) {
      if (!onError) return next(err);
      onError(res, err);
    }
  });
}

function persistLivePriceSnapshot(db, stock, quote) {
  if (!quote || quote.price == null) return null;

  // Stamped with the quote's market time (see marketTimestamp); refetching an
  // unchanged quote, e.g. over the weekend, must not add a new row.
  const timestamp = quote.timestamp || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const existing = db.prepare('SELECT id FROM stock_prices WHERE stock_id = ? AND date = ?').get(stock.id, timestamp);
  if (existing) return timestamp;
  db.prepare(`
    INSERT INTO stock_prices (stock_id, date, open, high, low, close, volume, currency)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    stock.id,
    timestamp,
    quote.open ?? quote.price,
    quote.high ?? quote.price,
    quote.low ?? quote.price,
    quote.price,
    quote.volume || 0,
    quote.currency || stock.currency
  );

  return timestamp;
}

function includeOtherBrokers(req) {
  const val = req.query.includeOtherBrokers;
  if (val === '1' || val === 'true') return true;
  if (val === '0' || val === 'false') return false;
  return config.INCLUDE_OTHER_BROKERS_DEFAULT;
}

function loadExchangeRates(db) {
  return answers.memo(db, 'exchange-rates', () => readExchangeRates(db));
}

function readExchangeRates(db) {
  const rateRows = db.prepare('SELECT * FROM exchange_rates').all();
  const globalRates = { EUR: 1.0 };
  const historicalRates = {};
  for (const r of rateRows) {
    globalRates[r.from_currency] = r.rate;
    if (!historicalRates[r.from_currency]) historicalRates[r.from_currency] = [];
    historicalRates[r.from_currency].push([r.date.split('T')[0], r.rate]);
  }
  for (const arr of Object.values(historicalRates)) arr.sort((a, b) => byText(a[0], b[0]));
  return { globalRates, historicalRates };
}

function getRateOnDate(currency, date, globalRates, historicalRates) {
  if (currency === 'EUR') return 1.0;
  const arr = historicalRates[currency];
  if (!arr || arr.length === 0) return globalRates[currency] ?? fallbacks[currency] ?? 1.0;
  // Sorted by day: the last rate on or before the date.
  let low = 0;
  let high = arr.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (arr[mid][0] <= date) low = mid + 1;
    else high = mid;
  }
  return arr[Math.max(0, low - 1)][1];
}

const fallbacks = { USD: 0.85, SEK: 0.093, GBP: 1.18 };

// Stored daily EUR rates win; before the first stored rate for a currency, use
// the most recent DEGIRO fill rate of that stock (foreign currency per EUR).
function buildStockRateResolver(transactions, globalRates, historicalRates) {
  const degiroRatesByStock = {};
  for (const t of transactions) {
    if (!(t.exchange_rate > 0) || !t.currency || t.currency === 'EUR') continue;
    (degiroRatesByStock[t.stock_id] = degiroRatesByStock[t.stock_id] || [])
      .push([(t.date || '').split('T')[0], t.exchange_rate]);
  }
  for (const arr of Object.values(degiroRatesByStock)) arr.sort((a, b) => byText(a[0], b[0]));

  return (stockId, currency, date) => {
    if (!currency || currency === 'EUR') return 1.0;
    const stored = historicalRates[currency];
    if (stored?.length && stored[0][0] <= date) {
      return getRateOnDate(currency, date, globalRates, historicalRates);
    }
    let degiroRate = null;
    for (const [d, r] of degiroRatesByStock[stockId] || []) {
      if (d <= date) degiroRate = r;
      else break;
    }
    if (degiroRate) return 1 / degiroRate;
    return getRateOnDate(currency, date, globalRates, historicalRates);
  };
}

// Prices are dated by day (YYYY-MM-DD) or, for live ones, by the second
// (YYYY-MM-DDTHH:MM:SSZ). Compared as text, everything on or before a day
// sorts below endOfDay(day), so the date index does the work.
const endOfDay = (day) => `${day}~`;

function getManualHoldings(db) {
  return db.prepare('SELECT * FROM manual_holdings ORDER BY display_name').all();
}

function getManualHoldingLatestPrice(db, manualHoldingId) {
  return statement(db,
    'SELECT * FROM manual_holding_prices WHERE manual_holding_id = ? ORDER BY date DESC LIMIT 1'
  ).get(manualHoldingId);
}

function getManualHoldingPriceOnDate(db, manualHoldingId, date) {
  return statement(db,
    `SELECT * FROM manual_holding_prices
     WHERE manual_holding_id = ? AND date < ?
     ORDER BY date DESC
     LIMIT 1`
  ).get(manualHoldingId, endOfDay(date));
}

function getStockPrevDayPrice(db, stockId, priceDay) {
  return statement(db,
    `SELECT * FROM stock_prices
     WHERE stock_id = ? AND date < ?
     ORDER BY date DESC
     LIMIT 1`
  ).get(stockId, priceDay);
}

function getManualHoldingPrevDayPrice(db, manualHoldingId, priceDay) {
  return statement(db,
    `SELECT * FROM manual_holding_prices
     WHERE manual_holding_id = ? AND date < ?
     ORDER BY date DESC
     LIMIT 1`
  ).get(manualHoldingId, priceDay);
}

function getStockPriceOnOrAfterDate(db, stockId, date) {
  return statement(db,
    'SELECT * FROM stock_prices WHERE stock_id = ? AND date >= ? ORDER BY date LIMIT 1'
  ).get(stockId, date);
}

function getStockPriceOnDate(db, stockId, date) {
  return getStockPrevDayPrice(db, stockId, endOfDay(date));
}

// The last price of a stock, and the last one with a close.
function getStockLatestPrice(db, stockId) {
  return statement(db, 'SELECT * FROM stock_prices WHERE stock_id = ? ORDER BY date DESC LIMIT 1').get(stockId);
}

function getStockLatestClose(db, stockId) {
  return statement(db,
    'SELECT * FROM stock_prices WHERE stock_id = ? AND close IS NOT NULL ORDER BY date DESC LIMIT 1'
  ).get(stockId);
}

const priceDayOf = (row) => (row?.date || '').slice(0, 10);

// The last day anything held got a price. A day's change is about that day: a
// fund whose exchange was closed did not move then, so what it did the session
// before is not counted again.
function lastSessionDay(db, includeManual = true) {
  return answers.memo(db, `last-session|${includeManual}`, () => {
    const held = db.prepare('SELECT stock_id AS id FROM transactions GROUP BY stock_id HAVING SUM(quantity) > 1e-8').all();
    const days = held.map((s) => priceDayOf(getStockLatestPrice(db, s.id)));
    if (includeManual) days.push(...getManualHoldings(db).map((m) => priceDayOf(getManualHoldingLatestPrice(db, m.id))));
    return days.reduce((last, day) => (day > last ? day : last), '');
  });
}

// Every price of every holding: Map of holding id → [{ date, day, close, currency }].
const priceBooks = new WeakMap();

function pricesOf(db, kind) {
  let books = priceBooks.get(db);
  if (!books) {
    books = {
      stock: createPriceBook(db, 'stock_prices', 'stock_id'),
      manual: createPriceBook(db, 'manual_holding_prices', 'manual_holding_id'),
    };
    priceBooks.set(db, books);
  }
  return answers.memo(db, `prices|${kind}`, books[kind]);
}

// Every trade, oldest day first. Shared by several answers: read only.
function allTransactionsOf(db) {
  return answers.memo(db, 'transactions', () => db.prepare('SELECT * FROM transactions ORDER BY date').all());
}

function getManualHoldingPriceOnOrAfterDate(db, manualHoldingId, date) {
  return statement(db,
    `SELECT * FROM manual_holding_prices
     WHERE manual_holding_id = ? AND date >= ?
     ORDER BY date
     LIMIT 1`
  ).get(manualHoldingId, date);
}

function enrichManualHoldings(db) {
  return answers.memo(db, 'manual-holdings', () => readManualHoldings(db));
}

function readManualHoldings(db) {
  const holdings = getManualHoldings(db);
  if (!holdings.length) return [];

  const { globalRates, historicalRates } = loadExchangeRates(db);
  const currentYear = new Date().getFullYear();
  const ytdStartDate = `${currentYear}-01-01`;
  const session = lastSessionDay(db);

  return holdings.map((h) => {
    const latest = getManualHoldingLatestPrice(db, h.id);
    const latestDay = latest ? (latest.date || '').split('T')[0] : null;
    const prev = latestDay && latestDay < session ? latest : latestDay ? getManualHoldingPrevDayPrice(db, h.id, latestDay) : null;

    const currency = latest?.currency || h.currency || 'EUR';
    const rate = globalRates[currency] ?? fallbacks[currency] ?? 1.0;
    const price = latest?.close ?? null;
    const prevPrice = prev?.close ?? null;

    const totalValueEur = price != null ? h.quantity * price * rate : null;
    const costBasis = h.cost_basis_eur || 0;
    const gainLoss = totalValueEur != null ? totalValueEur - costBasis : null;
    const gainLossPct = costBasis > 0 && gainLoss != null ? (gainLoss / costBasis) * 100 : null;

    let dailyChangePct = null;
    if (price != null && prevPrice != null && prevPrice > 0) {
      dailyChangePct = ((price - prevPrice) / prevPrice) * 100;
    }

    let ytdChangeEur = null;
    let ytdChangePct = null;
    if (price != null && latestDay) {
      const ytdStartRow = getManualHoldingPriceOnOrAfterDate(db, h.id, ytdStartDate);
      if (ytdStartRow?.close != null && ytdStartRow.close > 0) {
        const ytdStartDay = (ytdStartRow.date || '').split('T')[0];
        const ytdCurrency = ytdStartRow.currency || currency;
        const ytdRate = getRateOnDate(ytdCurrency, ytdStartDay, globalRates, historicalRates);
        const latestRate = getRateOnDate(ytdCurrency, latestDay, globalRates, historicalRates);
        const latestEur = price * latestRate;
        const ytdStartEur = ytdStartRow.close * ytdRate;
        ytdChangeEur = (latestEur - ytdStartEur) * h.quantity;
        ytdChangePct = ((latestEur - ytdStartEur) / ytdStartEur) * 100;
      }
    }

    return {
      id: h.id,
      is_manual: true,
      symbol: h.yahoo_ticker,
      name: h.display_name,
      isin: null,
      exchange: h.broker || 'Other',
      currency,
      shares: h.quantity,
      latest_price: price,
      price_change_pct: dailyChangePct,
      price_date: latest?.date ?? null,
      yahoo_ticker: h.yahoo_ticker,
      cost_basis_eur: Math.round(costBasis * 100) / 100,
      total_value_eur: totalValueEur != null ? Math.round(totalValueEur * 100) / 100 : null,
      gain_loss_eur: gainLoss != null ? Math.round(gainLoss * 100) / 100 : null,
      gain_loss_percent: gainLossPct != null ? Math.round(gainLossPct * 100) / 100 : null,
      ytd_change_eur: ytdChangeEur != null ? Math.round(ytdChangeEur * 100) / 100 : null,
      ytd_change_pct: ytdChangePct != null ? Math.round(ytdChangePct * 100) / 100 : null,
      purchase_date: h.purchase_date,
      broker: h.broker,
    };
  });
}

const TRACKER_KEYWORDS = ['ETF', 'UCITS', 'Tracker', 'iShares', 'Vanguard', 'SPDR', 'Amundi', 'Xtrackers', 'Lyxor'];

function isTrackerName(name) {
  const n = (name || '').toLowerCase();
  return TRACKER_KEYWORDS.some((kw) => n.includes(kw.toLowerCase()));
}

function round2(n) {
  if (n == null || Number.isNaN(n)) return null;
  return Math.round(n * 100) / 100;
}

function roundQty(n) {
  return Math.round(n * 1e6) / 1e6;
}

// Dates and times are ISO text, so plain text order is their order.
function byText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortTransactions(transactions) {
  return [...transactions].sort((a, b) => (
    byText(a.date || '', b.date || '') || byText(a.time || '', b.time || '') || (a.id || 0) - (b.id || 0)
  ));
}

// Walks a position FIFO through a period that starts after the close of
// `from`. Shares held at that close start at their value then (`fromShareEur`
// each), later buys at their cost; sales inside the period realise their
// proceeds against that basis. Returns null when shares were held at `from`
// without a price to value them.
function periodLotSplit(transactions, from, fromShareEur) {
  const lots = [];
  let started = false;
  let soldQty = 0;
  let soldBasis = 0;
  let proceeds = 0;
  const start = () => {
    started = true;
    if (!lots.length) return true;
    if (fromShareEur == null) return false;
    for (const lot of lots) lot.basis = lot.qty * fromShareEur;
    return true;
  };

  for (const t of sortTransactions(transactions || [])) {
    const day = (t.date || '').split('T')[0];
    if (!started && day > from && !start()) return null;
    const qty = Number(t.quantity) || 0;
    const eur = Math.abs(Number(t.total_eur) || 0);
    if (qty > 0) {
      lots.push({ qty, basis: eur });
    } else if (qty < 0) {
      let left = -qty;
      for (const lot of lots) {
        if (left <= 1e-8) break;
        if (lot.qty <= 1e-8) continue;
        const take = Math.min(lot.qty, left);
        const takeBasis = lot.basis * (take / lot.qty);
        if (started) {
          soldQty += take;
          soldBasis += takeBasis;
          proceeds += eur * (take / -qty);
        }
        lot.qty -= take;
        lot.basis -= takeBasis;
        left -= take;
      }
    }
  }
  if (!started && !start()) return null;

  const openLots = lots.filter((lot) => lot.qty > 1e-8);
  return {
    openQty: openLots.reduce((s, lot) => s + lot.qty, 0),
    openBasis: openLots.reduce((s, lot) => s + lot.basis, 0),
    soldQty,
    soldBasis,
    proceeds,
  };
}

function splitLotsFromTransactions(transactions) {
  const lots = [];

  for (const t of sortTransactions(transactions)) {
    const qty = Number(t.quantity) || 0;
    const day = (t.date || '').split('T')[0];
    if (qty > 0) {
      const transactionValue = Math.abs(Number(t.value_eur) || 0);
      const statedCosts = Math.abs(Number(t.fees_eur) || 0);
      const cost = Math.abs(Number(t.total_eur) || 0) || transactionValue + statedCosts;
      const purchaseValue = transactionValue || Math.max(0, cost - statedCosts);
      const costs = Math.max(0, cost - purchaseValue);
      lots.push({
        transaction_id: t.id,
        date: day,
        original_qty: qty,
        remaining_qty: qty,
        buy_price: t.price,
        currency: t.currency,
        remaining_cost_eur: cost,
        original_cost_eur: cost,
        remaining_purchase_value_eur: purchaseValue,
        original_purchase_value_eur: purchaseValue,
        remaining_costs_eur: costs,
        original_costs_eur: costs,
        sold_qty: 0,
        proceeds_eur: 0,
        sell_date: null,
      });
    } else if (qty < 0) {
      let left = Math.abs(qty);
      const sellQty = Math.abs(qty);
      const sellProceeds = Math.abs(Number(t.total_eur) || 0);
      for (const lot of lots) {
        if (left <= 0) break;
        if (lot.remaining_qty <= 0) continue;
        const take = Math.min(lot.remaining_qty, left);
        const takeCost = lot.remaining_qty > 0 ? lot.remaining_cost_eur * (take / lot.remaining_qty) : 0;
        const takePurchaseValue = lot.remaining_qty > 0 ? lot.remaining_purchase_value_eur * (take / lot.remaining_qty) : 0;
        const takeCosts = lot.remaining_qty > 0 ? lot.remaining_costs_eur * (take / lot.remaining_qty) : 0;
        const takeProceeds = sellQty > 0 ? sellProceeds * (take / sellQty) : 0;
        lot.remaining_qty -= take;
        lot.remaining_cost_eur -= takeCost;
        lot.remaining_purchase_value_eur -= takePurchaseValue;
        lot.remaining_costs_eur -= takeCosts;
        lot.sold_qty += take;
        lot.proceeds_eur += takeProceeds;
        lot.sell_date = day;
        left -= take;
      }
    }
  }

  const remaining = lots
    .filter((lot) => lot.remaining_qty > 1e-8)
    .map((lot) => ({
      transaction_id: lot.transaction_id,
      date: lot.date,
      original_qty: lot.original_qty,
      remaining_qty: roundQty(lot.remaining_qty),
      buy_price: lot.buy_price,
      currency: lot.currency,
      cost_eur: round2(lot.remaining_cost_eur) || 0,
      purchase_value_eur: round2(lot.remaining_purchase_value_eur) || 0,
      costs_eur: round2(lot.remaining_costs_eur) || 0,
    }));

  const realized = lots
    .filter((lot) => lot.sold_qty > 1e-8)
    .map((lot) => {
      const cost = round2(lot.original_cost_eur - lot.remaining_cost_eur) || 0;
      const purchaseValue = round2(lot.original_purchase_value_eur - lot.remaining_purchase_value_eur) || 0;
      const costs = round2(lot.original_costs_eur - lot.remaining_costs_eur) || 0;
      const proceeds = round2(lot.proceeds_eur) || 0;
      const gain = round2(proceeds - cost);
      const gainPct = cost > 0 ? round2((gain / cost) * 100) : null;
      return {
        transaction_id: lot.transaction_id,
        date: lot.date,
        sell_date: lot.sell_date,
        original_qty: lot.original_qty,
        remaining_qty: roundQty(lot.sold_qty),
        sold_qty: roundQty(lot.sold_qty),
        buy_price: lot.buy_price,
        currency: lot.currency,
        cost_eur: cost,
        purchase_value_eur: purchaseValue,
        costs_eur: costs,
        value_eur: proceeds,
        gain_eur: gain,
        gain_pct: gainPct,
        realized: true,
      };
    });

  return { remaining, realized };
}

function decorateLots(lots, { holdingKeyPrefix, price, rate }) {
  return lots.map((lot) => {
    if (lot.realized) {
      return {
        id: `${holdingKeyPrefix}-${lot.transaction_id}`,
        transaction_id: lot.transaction_id,
        date: lot.date,
        sell_date: lot.sell_date,
        remaining_qty: lot.remaining_qty,
        original_qty: lot.original_qty,
        sold_qty: lot.sold_qty ?? lot.remaining_qty,
        buy_price: lot.buy_price,
        currency: lot.currency,
        cost_eur: lot.cost_eur,
        purchase_value_eur: lot.purchase_value_eur,
        costs_eur: lot.costs_eur,
        break_even_price: null,
        price_move_eur: null,
        fx_impact_eur: null,
        value_eur: lot.value_eur,
        gain_eur: lot.gain_eur,
        gain_pct: lot.gain_pct,
        realized: true,
      };
    }
    const value = price != null ? lot.remaining_qty * price * rate : null;
    const purchaseValue = Number(lot.purchase_value_eur) || 0;
    const costs = Number(lot.costs_eur) || 0;
    const purchaseRate = lot.remaining_qty > 0 && lot.buy_price > 0 && purchaseValue > 0
      ? purchaseValue / (lot.remaining_qty * lot.buy_price)
      : null;
    const priceMove = price != null && purchaseRate != null
      ? lot.remaining_qty * (price - lot.buy_price) * purchaseRate
      : null;
    const valueAtPurchaseRate = price != null && purchaseRate != null
      ? lot.remaining_qty * price * purchaseRate
      : null;
    const fxImpact = lot.currency && lot.currency !== 'EUR' && value != null && valueAtPurchaseRate != null
      ? value - valueAtPurchaseRate
      : null;
    const breakEvenPrice = lot.remaining_qty > 0 && rate > 0
      ? lot.cost_eur / (lot.remaining_qty * rate)
      : null;
    const gain = value != null ? value - lot.cost_eur : null;
    const gainPct = lot.cost_eur > 0 && gain != null ? (gain / lot.cost_eur) * 100 : null;
    return {
      id: `${holdingKeyPrefix}-${lot.transaction_id}`,
      transaction_id: lot.transaction_id,
      date: lot.date,
      sell_date: null,
      remaining_qty: lot.remaining_qty,
      original_qty: lot.original_qty,
      buy_price: lot.buy_price,
      currency: lot.currency,
      cost_eur: round2(lot.cost_eur),
      purchase_value_eur: round2(purchaseValue),
      costs_eur: round2(costs),
      break_even_price: round2(breakEvenPrice),
      price_move_eur: round2(priceMove),
      fx_impact_eur: round2(fxImpact),
      value_eur: round2(value),
      gain_eur: round2(gain),
      gain_pct: round2(gainPct),
      realized: false,
    };
  });
}

function summarizeLots(lots, extra) {
  const cost = lots.reduce((sum, lot) => sum + (lot.cost_eur || 0), 0);
  const value = lots.reduce((sum, lot) => sum + (lot.value_eur || 0), 0);
  const gain = lots.every((lot) => lot.value_eur != null) ? value - cost : null;
  const gainPct = cost > 0 && gain != null ? (gain / cost) * 100 : null;
  return {
    ...extra,
    shares: lots.reduce((sum, lot) => sum + (lot.remaining_qty || 0), 0),
    cost_eur: round2(cost) || 0,
    value_eur: round2(value),
    gain_eur: round2(gain),
    gain_pct: round2(gainPct),
    first_purchase_date: lots[0]?.date || extra.purchase_date || null,
    lots,
  };
}

function downsampleSeries(dates, values, extra = null, maxPoints = 900) {
  if (dates.length <= maxPoints) {
    const result = { dates, values };
    if (extra) result.costs = extra;
    return result;
  }
  const step = Math.ceil(dates.length / maxPoints);
  const outDates = [];
  const outValues = [];
  const outExtra = extra ? [] : null;
  for (let i = 0; i < dates.length; i += step) {
    outDates.push(dates[i]);
    outValues.push(values[i]);
    if (outExtra) outExtra.push(extra[i]);
  }
  const last = dates.length - 1;
  if (outDates[outDates.length - 1] !== dates[last]) {
    outDates.push(dates[last]);
    outValues.push(values[last]);
    if (outExtra) outExtra.push(extra[last]);
  }
  const result = { dates: outDates, values: outValues };
  if (outExtra) result.costs = outExtra;
  return result;
}

// Historical prices use one YYYY-MM-DD row per day, while live refreshes add
// timestamped snapshots. Keep the latest snapshot for each calendar day so a
// chart never receives multiple points with the same x-coordinate.
// `prices` come oldest first.
function latestPricesByDay(prices) {
  const daily = [];
  for (const price of prices || []) {
    const day = String(price.date || '').slice(0, 10);
    if (price.close == null || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const entry = { date: day, close: price.close, currency: price.currency };
    if (daily.length && daily[daily.length - 1].date === day) daily[daily.length - 1] = entry;
    else daily.push(entry);
  }
  return daily;
}

function buildPositionChartSeries(prices, transactions, rateFor) {
  const trans = sortTransactions(transactions);
  const dailyPrices = latestPricesByDay(prices);
  let ti = 0;
  const lots = [];
  let started = false;
  const dates = [];
  const values = [];
  const costs = [];

  const applyTx = (t) => {
    const qty = Number(t.quantity) || 0;
    const day = (t.date || '').split('T')[0];
    if (qty > 0) {
      const cost = Math.abs(Number(t.total_eur) || 0);
      lots.push({
        remaining_qty: qty,
        remaining_cost_eur: cost,
      });
    } else if (qty < 0) {
      let left = Math.abs(qty);
      for (const lot of lots) {
        if (left <= 0) break;
        if (lot.remaining_qty <= 0) continue;
        const take = Math.min(lot.remaining_qty, left);
        const takeCost = lot.remaining_qty > 0 ? lot.remaining_cost_eur * (take / lot.remaining_qty) : 0;
        lot.remaining_qty -= take;
        lot.remaining_cost_eur -= takeCost;
        left -= take;
      }
    }
  };

  const remaining = () => {
    let qty = 0;
    let cost = 0;
    for (const lot of lots) {
      if (lot.remaining_qty > 1e-8) {
        qty += lot.remaining_qty;
        cost += lot.remaining_cost_eur;
      }
    }
    return { qty, cost };
  };

  for (const p of dailyPrices) {
    const day = (p.date || '').split('T')[0];
    while (ti < trans.length && ((trans[ti].date || '').split('T')[0] <= day)) {
      applyTx(trans[ti]);
      ti++;
    }
    const { qty, cost } = remaining();
    if (!started && qty <= 0) continue;
    started = true;
    const rate = rateFor(p, day);
    dates.push(day);
    values.push(round2(qty * (p.close || 0) * rate));
    costs.push(round2(cost));
    if (qty <= 0 && ti >= trans.length) break;
  }

  return { ...downsampleSeries(dates, values, costs), fund: fundPriceSeries(dailyPrices, dates[0]) };
}

// What one share cost, in its own currency: from a year before the first
// purchase, so a year's range also shows what came before it.
function fundPriceSeries(dailyPrices, firstDay) {
  if (!firstDay) return { dates: [], values: [], currency: null };
  const from = `${Number(firstDay.slice(0, 4)) - 1}${firstDay.slice(4)}`;
  const currency = dailyPrices[dailyPrices.length - 1].currency || null;
  const days = dailyPrices.filter((p) => p.date >= from && (p.currency || null) === currency);
  return { ...downsampleSeries(days.map((p) => p.date), days.map((p) => p.close)), currency };
}

function nextCalendarDay(date) {
  const value = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(value.getTime())) return date;
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

function scopedPositionTransactions(transactions, mode) {
  if (!['open', 'sold'].includes(mode)) return transactions;
  const { remaining, realized } = splitLotsFromTransactions(transactions);
  const selected = mode === 'open' ? remaining : realized;
  const synthetic = selected.map((lot, index) => ({
    id: index * 2,
    date: lot.date,
    time: '',
    quantity: lot.remaining_qty,
    total_eur: lot.cost_eur,
  }));

  // The sold view reconstructs only the disposed FIFO quantities, then removes
  // them on their actual sale dates. Moving sales to the next calendar day
  // keeps the final pre-sale value visible in a daily chart.
  if (mode === 'sold') {
    for (const [index, transaction] of sortTransactions(transactions).filter((item) => Number(item.quantity) < 0).entries()) {
      synthetic.push({
        id: selected.length * 2 + index,
        date: nextCalendarDay((transaction.date || '').split('T')[0]),
        time: '',
        quantity: Number(transaction.quantity),
        total_eur: transaction.total_eur,
      });
    }
  }
  return synthetic;
}

async function collectAndPersistLiveQuotes() {
  const db = getDb();
  const holdings = db.prepare(`
    SELECT s.* FROM stocks s JOIN transactions t ON s.id = t.stock_id
    GROUP BY s.id HAVING SUM(t.quantity) > 0
  `).all();

  const manualHoldings = getManualHoldings(db);

  // Today's exchange rates travel in the same request when they are missing.
  const missingRates = currenciesWithoutRate(db);
  const live = await fetchLiveQuotes([
    ...[...holdings, ...manualHoldings].map((h) => h.yahoo_ticker),
    ...missingRates.map(rateTicker),
  ]);
  // One transaction, so one write to disk instead of one per holding.
  return db.transaction(() => {
    storeRates(db, missingRates, live);
    return persistLiveQuotes(db, holdings, manualHoldings, live);
  })();
}

function persistLiveQuotes(db, holdings, manualHoldings, live) {
  const quotes = [];
  const errors = [];

  for (const stock of holdings) {
    if (!stock.yahoo_ticker) {
      errors.push(`No ticker for ${stock.name}`);
      continue;
    }

    const quote = live[stock.yahoo_ticker];
    if (!quote) {
      errors.push(`No quote for ${stock.name}`);
      continue;
    }

    const persistedAt = persistLivePriceSnapshot(db, stock, quote);
    quotes.push({
      stock_id: stock.id,
      name: stock.name,
      symbol: stock.symbol,
      ticker: stock.yahoo_ticker,
      price: quote.price,
      change: quote.change || 0,
      change_percent: quote.change_percent || 0,
      open: quote.open || 0,
      high: quote.high || 0,
      low: quote.low || 0,
      volume: quote.volume || 0,
      timestamp: persistedAt || quote.timestamp,
      currency: quote.currency || stock.currency,
    });
  }

  for (const manual of manualHoldings) {
    if (!manual.yahoo_ticker) {
      errors.push(`No ticker for ${manual.display_name}`);
      continue;
    }

    const quote = live[manual.yahoo_ticker];
    if (!quote) {
      errors.push(`No quote for ${manual.display_name}`);
      continue;
    }

    const persistedAt = persistManualLivePriceSnapshot(db, manual, quote);
    quotes.push({
      manual_holding_id: manual.id,
      name: manual.display_name,
      symbol: manual.yahoo_ticker,
      ticker: manual.yahoo_ticker,
      price: quote.price,
      change: quote.change || 0,
      change_percent: quote.change_percent || 0,
      open: quote.open || 0,
      high: quote.high || 0,
      low: quote.low || 0,
      volume: quote.volume || 0,
      timestamp: persistedAt || quote.timestamp,
      currency: quote.currency || manual.currency,
    });
  }

  return { quotes, errors };
}

// One backfill at a time per database; a refresh while one runs joins it.
const runningBackfills = new Map();

function startBackgroundBackfill() {
  const key = currentDbFile() || 'default';
  if (runningBackfills.has(key)) return { started: false, running: true };
  const job = backfillHistoricalPricesIfNeeded()
    .then((result) => {
      if (result.performed) console.log(`[Backfill] ${result.rows_added} daily prices for ${result.stocks_updated} stocks${result.errors.length ? ` (${result.errors.length} errors)` : ''}`);
    })
    .catch((err) => console.error('[Backfill] Failed:', err.message))
    .finally(() => runningBackfills.delete(key));
  runningBackfills.set(key, job);
  return { started: true };
}

async function backfillHistoricalPricesIfNeeded() {
  const db = getDb();
  const today = new Date().toISOString().split('T')[0];

  const latestDaily = db.prepare(
    'SELECT date FROM stock_prices WHERE date GLOB ? ORDER BY date DESC LIMIT 1'
  ).get('????-??-??');

  let daysBehind = null;
  if (latestDaily?.date) {
    const latestTs = new Date(`${latestDaily.date}T00:00:00Z`).getTime();
    const todayTs = new Date(`${today}T00:00:00Z`).getTime();
    daysBehind = Math.floor((todayTs - latestTs) / DAY_MS);
  }

  // Skip unnecessary historical pulls when data is already current enough.
  if (latestDaily?.date && daysBehind != null && daysBehind < 2) {
    return {
      performed: false,
      days_behind: daysBehind,
      latest_daily_date: latestDaily.date,
      rows_added: 0,
      stocks_updated: 0,
      errors: [],
    };
  }

  const stocks = db.prepare(`
    SELECT s.* FROM stocks s JOIN transactions t ON s.id = t.stock_id
    GROUP BY s.id
  `).all();

  const manualHoldings = getManualHoldings(db);

  let rowsAdded = 0;
  let stocksUpdated = 0;
  let manualRowsAdded = 0;
  let manualUpdated = 0;
  const errors = [];

  for (const stock of stocks) {
    try {
      if (!stock.yahoo_ticker) {
        const ticker = await resolveTickerFromIsin(stock.isin, stock.currency);
        if (ticker) {
          db.prepare('UPDATE stocks SET yahoo_ticker = ? WHERE id = ?').run(ticker, stock.id);
          stock.yahoo_ticker = ticker;
        } else {
          errors.push(`No ticker for ${stock.name}`);
          continue;
        }
      }

      const count = await fetchStockPrices(stock);
      if (count > 0) {
        rowsAdded += count;
        stocksUpdated++;
      }
    } catch (err) {
      errors.push(`Error backfilling ${stock.name}: ${err.message}`);
    }
  }

  for (const manual of manualHoldings) {
    try {
      if (!manual.yahoo_ticker) {
        errors.push(`No ticker for ${manual.display_name}`);
        continue;
      }
      const count = await fetchManualHoldingPrices(manual);
      if (count > 0) {
        manualRowsAdded += count;
        manualUpdated++;
      }
    } catch (err) {
      errors.push(`Error backfilling ${manual.display_name}: ${err.message}`);
    }
  }

  return {
    performed: true,
    days_behind: daysBehind,
    latest_daily_date: latestDaily?.date ?? null,
    rows_added: rowsAdded,
    stocks_updated: stocksUpdated,
    manual_rows_added: manualRowsAdded,
    manual_updated: manualUpdated,
    errors,
  };
}

function startHourlyLiveRefreshJob() {
  if (hourlyLiveRefreshInterval) return;

  hourlyLiveRefreshInterval = setInterval(async () => {
    if (hourlyLiveRefreshRunning) return;

    hourlyLiveRefreshRunning = true;
    try {
      await forEachDatabase(async (account) => {
        const who = account ? ` for ${account.id}` : '';
        try {
          const { quotes, errors } = await collectAndPersistLiveQuotes();
          const errSuffix = errors.length ? ` (${errors.length} errors)` : '';
          console.log(`[HourlyLiveRefresh] Saved ${quotes.length} live quotes${who}${errSuffix}`);
        } catch (err) {
          console.error(`[HourlyLiveRefresh] Failed${who}:`, err.message);
        }
      });
    } finally {
      hourlyLiveRefreshRunning = false;
    }
  }, HOURLY_LIVE_REFRESH_MS);

  console.log(`[HourlyLiveRefresh] Started with ${HOURLY_LIVE_REFRESH_MS / 60000} minute interval`);
}

// ─── Health ──────────────────────────────────────────────────────────
app.get('/api/ping', (_req, res) => {
  const uptimeMs = Date.now() - SERVER_START_TIME;
  const s = Math.floor(uptimeMs / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  let uptime = `${sec}s`;
  if (m) uptime = `${m}m ${uptime}`;
  if (h) uptime = `${h}h ${uptime}`;
  if (d) uptime = `${d}d ${uptime}`;

  res.json({
    status: 'ok',
    server: 'DEGIRO Portfolio',
    version: packageJson.version,
    started: new Date(SERVER_START_TIME).toISOString(),
    uptime_seconds: s,
    uptime,
    // The page as it is served now: an open app made from another one
    // reloads (static/js/03-shell.js).
    build: appBuild(),
  });
});

// ─── Root ────────────────────────────────────────────────────────────
// The page names its script and styles with a hash of their contents, so a
// phone never runs a new app.js against an older styles.css: Cloudflare has
// browsers keep /static files for hours whatever the server says.
const VERSIONED_ASSETS = ['styles.css', 'auth.js', 'app.js'];
const IN_PRODUCTION = process.env.NODE_ENV === 'production';
const assetCache = new Map();

// { body, hash } of a script or stylesheet. Read once in production, on
// every request otherwise, so edits show up on reload.
function versionedAsset(name) {
  let asset = assetCache.get(name);
  if (asset && IN_PRODUCTION) return asset;
  const text = name === 'app.js' ? appBundle() : fs.readFileSync(path.join(STATIC_DIR, name));
  const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
  const body = new TextBody(text, type);
  if (asset?.body.version === body.version) return asset;
  asset = { body, hash: crypto.createHash('sha1').update(body.plain).digest('hex').slice(0, 10) };
  if (IN_PRODUCTION) body.compressBest();
  assetCache.set(name, asset);
  return asset;
}

// { body, build } of the page. The build covers the page itself and, by
// their hashes, its script and styles.
let indexPage = null;

function appBuild() {
  return indexHtml().build;
}

// What static/auth.js needs to know before it can start, and Clerk's script
// (fetched while the page is still being read).
function signInHead() {
  const settings = { accounts: accountsEnabled, publishable_key: accountsEnabled ? config.CLERK_PUBLISHABLE_KEY : null };
  const meta = `<meta name="portfolio-auth" content='${JSON.stringify(settings)}'>`;
  if (!accountsEnabled) return meta;
  const host = Buffer.from(config.CLERK_PUBLISHABLE_KEY.split('_')[2] || '', 'base64').toString().replace(/\$$/, '');
  return `${meta}\n  <link rel="preload" href="https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js" as="script" crossorigin>`;
}

function indexHtml() {
  if (indexPage && IN_PRODUCTION) return indexPage;
  let html = fs.readFileSync(path.join(STATIC_DIR, 'index.html'), 'utf8')
    .replace('</head>', `  ${signInHead()}\n</head>`);
  for (const name of VERSIONED_ASSETS) {
    html = html.replaceAll(`"/static/${name}"`, `"/static/${name}?v=${versionedAsset(name).hash}"`);
  }
  const build = crypto.createHash('sha1').update(html).digest('hex').slice(0, 10);
  if (indexPage?.build === build) return indexPage;
  const body = new TextBody(html.replace('</head>', `  <meta name="portfolio-build" content="${build}">\n</head>`), 'text/html; charset=utf-8');
  if (IN_PRODUCTION) body.compressBest();
  indexPage = { body, build };
  return indexPage;
}

app.get(['/', '/claim/:token'], (req, res) => {
  // The service worker may keep this page (static/service-worker.js).
  if (IN_PRODUCTION) res.set('X-App-Shell', 'keep');
  sendText(req, res, indexHtml().body, 'no-cache');
});

// ─── PWA assets ──────────────────────────────────────────────────────
app.get('/service-worker.js', (_req, res) => {
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'static', 'service-worker.js'));
});

app.get('/manifest.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'static', 'manifest.json'));
});

// ─── Config ──────────────────────────────────────────────────────────
computed('/api/config', () => ({
  include_other_brokers_default: config.INCLUDE_OTHER_BROKERS_DEFAULT,
}));

// ─── User preferences ────────────────────────────────────────────────
const SUMMARY_CARD_KEYS = ['current_value', 'net_invested', 'deposits', 'current_profit_loss', 'total_profit_loss'];

function getSummaryCardVisibility(db) {
  const rows = db.prepare('SELECT key, value FROM user_preferences WHERE key LIKE ?').all('summary_card_%');
  const prefs = {};
  for (const r of rows) prefs[r.key] = r.value;
  const result = {};
  for (const key of SUMMARY_CARD_KEYS) {
    result[key] = prefs[`summary_card_${key}`] !== 'false';
  }
  return result;
}

computed('/api/user-preferences', () => ({
  success: true,
  summary_cards: getSummaryCardVisibility(getDb()),
}), (res, err) => {
  console.error('Get user preferences error:', err);
  res.status(500).json({ success: false, message: `Error loading preferences: ${err.message}` });
});

app.post('/api/user-preferences', (req, res) => {
  try {
    const db = getDb();
    const { summary_cards } = req.body || {};
    if (summary_cards && typeof summary_cards === 'object') {
      const upsert = db.prepare(`
        INSERT INTO user_preferences (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `);
      for (const key of SUMMARY_CARD_KEYS) {
        if (summary_cards[key] !== undefined) {
          upsert.run(`summary_card_${key}`, String(!!summary_cards[key]));
        }
      }
    }
    res.json({ success: true, summary_cards: getSummaryCardVisibility(db) });
  } catch (err) {
    console.error('Save user preferences error:', err);
    res.status(500).json({ success: false, message: `Error saving preferences: ${err.message}` });
  }
});

// ─── Monthly plan ────────────────────────────────────────────────────
function readPref(db, key, fallback) {
  const row = db.prepare('SELECT value FROM user_preferences WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

function writePref(db, key, value) {
  db.prepare(`
    INSERT INTO user_preferences (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(key, JSON.stringify(value));
}

function readPlan(history, today) {
  const db = getDb();
  return {
    monthly_amount: readPref(db, 'plan_monthly_amount', null),
    targets: readPref(db, 'plan_targets', {}),
    hold: readPref(db, 'plan_hold', []),
    // Mixes saved before the choice existed split the funds you buy.
    mix_mode: readPref(db, 'plan_mix_mode', 'buying'),
    set_at: readPref(db, 'plan_set_at', null),
    detected: detectMonthlyBuy(history, today),
  };
}

function shiftMonthKey(monthKey, delta) {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// What was bought at DEGIRO each month: fund, shares, euros and fee.
function degiroBuysByMonth(db, months) {
  const since = `${shiftMonthKey(brusselsNow().date.slice(0, 7), -(months - 1))}-01`;
  const rows = db.prepare(`
    SELECT t.date, t.quantity, t.total_eur, t.value_eur, t.fees_eur, s.id AS stock_id, s.name, s.yahoo_ticker, s.symbol
    FROM transactions t JOIN stocks s ON s.id = t.stock_id
    WHERE t.quantity > 0 AND t.date >= ?
    ORDER BY t.date
  `).all(since);
  const out = {};
  for (const t of rows) {
    const key = t.date.slice(0, 7);
    (out[key] ||= []).push({
      date: t.date.slice(0, 10),
      key: `s-${t.stock_id}`,
      name: t.name,
      ticker: t.yahoo_ticker || t.symbol,
      shares: Number(t.quantity),
      eur: round2(Math.abs(Number(t.total_eur) || 0) || Math.abs(Number(t.value_eur) || 0)),
      fee: round2(Math.abs(Number(t.fees_eur) || 0)),
    });
  }
  return out;
}

computed('/api/plan', (req) => {
  const history = computeValuationHistory(includeOtherBrokers(req));
  const today = brusselsNow().date;
  const plan = readPlan(history, today);
  const expected = plan.monthly_amount
    ? { ...(plan.detected || {}), amount: plan.monthly_amount }
    : plan.detected;
  const month = today.slice(0, 7);
  return {
    ...plan,
    today,
    expected,
    this_month: monthStatus(history, today, expected),
    habit: buyHabit(history, today),
    added: addedByYear(history, today),
    invested: history.invested?.length ? history.invested[history.invested.length - 1] : 0,
    buy_day: expected?.day ? buyDayIn(month, expected.day) : null,
    next_buy_day: expected?.day ? buyDayIn(shiftMonthKey(month, 1), expected.day) : null,
    buys: degiroBuysByMonth(getDb(), 36),
  };
}, (res, err) => {
  console.error('Plan error:', err);
  res.status(500).json({ success: false, message: err.message });
});

app.post('/api/plan', (req, res) => {
  try {
    const db = getDb();
    const { monthly_amount: amount, targets, hold, mix_mode: mixMode } = req.body || {};
    if (mixMode !== undefined) {
      if (!['portfolio', 'buying'].includes(mixMode)) return res.status(400).json({ success: false, message: 'Mix mode is portfolio or buying' });
      writePref(db, 'plan_mix_mode', mixMode);
    }
    if (amount !== undefined) {
      const value = amount === null || amount === '' ? null : Number(amount);
      if (value !== null && !(value > 0 && value < 1e7)) return res.status(400).json({ success: false, message: 'Monthly amount must be a positive number' });
      writePref(db, 'plan_monthly_amount', value);
    }
    if (targets !== undefined) {
      if (!targets || typeof targets !== 'object') return res.status(400).json({ success: false, message: 'Targets must be an object' });
      const clean = {};
      for (const [key, weight] of Object.entries(targets)) {
        const w = Number(weight);
        if (typeof key === 'string' && key.length < 120 && w > 0 && w <= 100) clean[key] = Math.round(w * 100) / 100;
      }
      writePref(db, 'plan_targets', clean);
      // From here the plan counts the buys toward this mix.
      if (Object.keys(clean).length) writePref(db, 'plan_set_at', brusselsNow().date);
    }
    // Positions to keep as they are: no buys, and never a sale.
    if (hold !== undefined) {
      if (!Array.isArray(hold)) return res.status(400).json({ success: false, message: 'Hold must be a list' });
      writePref(db, 'plan_hold', [...new Set(hold.filter((key) => typeof key === 'string' && key.length < 120))].slice(0, 100));
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Save plan error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Notifications ───────────────────────────────────────────────────
// ─── Year overview ──────────────────────────────────────────────────────
// The trades of one calendar year: how many buys and sells, what they cost
// or paid, the fees, per product. The values and the market result come from
// the valuation history in the browser; holdings at year end from time-travel.
computed('/api/year-review/:year', (req) => {
  const year = Number(req.params.year);
  if (!Number.isInteger(year) || year < 1990 || year > 2100) {
    return refuse(400, { success: false, message: 'Invalid year' });
  }
  const rows = getDb().prepare(`
    SELECT t.date, t.quantity, t.total_eur, t.value_eur, t.fees_eur, s.id AS stock_id, s.name, s.isin
    FROM transactions t JOIN stocks s ON s.id = t.stock_id
    WHERE t.date >= ? AND t.date < ?
    ORDER BY t.date
  `).all(`${year}-01-01`, `${year + 1}-01-01`);
  const side = () => ({ count: 0, eur: 0, fees: 0 });
  const totals = { buys: side(), sells: side() };
  const products = new Map();
  const buyDays = new Set();
  for (const t of rows) {
    const qty = Number(t.quantity) || 0;
    if (!qty) continue;
    const key = qty > 0 ? 'buys' : 'sells';
    const eur = Math.abs(Number(t.total_eur) || 0) || Math.abs(Number(t.value_eur) || 0);
    const fees = Math.abs(Number(t.fees_eur) || 0);
    totals[key].count += 1;
    totals[key].eur += eur;
    totals[key].fees += fees;
    if (qty > 0) buyDays.add(t.date.slice(0, 10));
    if (!products.has(t.stock_id)) {
      products.set(t.stock_id, { stock_id: t.stock_id, name: t.name, isin: t.isin, buys: side(), sells: side() });
    }
    const product = products.get(t.stock_id)[key];
    product.count += 1;
    product.eur += eur;
    product.fees += fees;
  }
  const round = (o) => ({ count: o.count, eur: round2(o.eur), fees: round2(o.fees) });
  return {
    success: true,
    year,
    buys: round(totals.buys),
    sells: round(totals.sells),
    fees: round2(totals.buys.fees + totals.sells.fees),
    buy_days: buyDays.size,
    products: [...products.values()]
      .map((p) => ({ ...p, buys: round(p.buys), sells: round(p.sells) }))
      .sort((a, b) => (b.buys.eur + b.sells.eur) - (a.buys.eur + a.sells.eur)),
  };
});

// ─── Phone notifications (web push) ────────────────────────────────────
const push = createPush();

app.get('/api/push/config', (_req, res) => {
  res.json({ success: true, publicKey: push.publicKey(getDb()), publicUrl: config.PUBLIC_URL || null });
});

app.post('/api/push/subscribe', (req, res) => {
  const { subscription, token } = req.body || {};
  if (!validSubscription(subscription) || !validToken(token)) {
    return res.status(400).json({ success: false, message: 'Not a valid push subscription' });
  }
  const result = push.register(getDb(), subscription, token);
  if (result === 'conflict') return res.status(409).json({ success: false, message: 'Subscription belongs to another device' });
  if (result === 'full') return res.status(429).json({ success: false, message: 'Too many phones registered' });
  res.json({ success: true, active: true });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const { endpoint, token } = req.body || {};
  push.unregister(getDb(), endpoint, token);
  res.json({ success: true, active: false });
});

app.post('/api/push/status', (req, res) => {
  const { endpoint, token } = req.body || {};
  res.json({ success: true, active: push.isActive(getDb(), endpoint, token) });
});

app.post('/api/push/test', async (req, res) => {
  const { endpoint, token } = req.body || {};
  const result = await push.test(getDb(), endpoint, token);
  if (result === 'missing') return res.status(404).json({ success: false, message: 'This phone is not signed up' });
  if (result === 'limited') return res.status(429).json({ success: false, message: 'Wait a few seconds before the next test' });
  if (result !== 'sent') return res.status(502).json({ success: false, message: 'The push service did not take it, try again' });
  res.json({ success: true });
});

// ─── Manual / other-broker holdings ──────────────────────────────────
computed('/api/manual-holdings', () => ({ holdings: enrichManualHoldings(getDb()) }));

app.post('/api/manual-holdings', async (req, res) => {
  try {
    const { display_name, yahoo_ticker, quantity, purchase_price_total, purchase_price_per_share, purchase_date, broker } = req.body;

    if (!display_name || !yahoo_ticker || !quantity || quantity <= 0) {
      return res.status(400).json({ success: false, message: 'Name, ticker and a positive quantity are required' });
    }

    let costBasisEur;
    if (purchase_price_total != null && purchase_price_total > 0) {
      costBasisEur = purchase_price_total;
    } else if (purchase_price_per_share != null && purchase_price_per_share > 0) {
      costBasisEur = purchase_price_per_share * quantity;
    } else {
      return res.status(400).json({ success: false, message: 'Provide either purchase_price_total or purchase_price_per_share' });
    }

    const date = purchase_date || new Date().toISOString().split('T')[0];

    const db = getDb();
    const result = db.prepare(`
      INSERT INTO manual_holdings (display_name, yahoo_ticker, quantity, cost_basis_eur, purchase_date, broker)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(display_name, yahoo_ticker.trim().toUpperCase(), quantity, costBasisEur, date, broker || null);

    const manualHolding = db.prepare('SELECT * FROM manual_holdings WHERE id = ?').get(result.lastInsertRowid);

    fetchManualHoldingPrices(manualHolding).catch((err) => {
      console.error('Error backfilling new manual holding:', err.message);
    });

    res.json({ success: true, holding: enrichManualHoldings(db).find((h) => h.id === manualHolding.id) });
  } catch (err) {
    console.error('Create manual holding error:', err);
    res.status(500).json({ success: false, message: `Error creating holding: ${err.message}` });
  }
});

app.delete('/api/manual-holdings/:id', (req, res) => {
  try {
    const db = getDb();
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM manual_holdings WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ success: false, message: 'Holding not found' });

    db.prepare('DELETE FROM manual_holding_prices WHERE manual_holding_id = ?').run(id);
    db.prepare('DELETE FROM manual_holdings WHERE id = ?').run(id);

    res.json({ success: true, message: 'Holding deleted' });
  } catch (err) {
    console.error('Delete manual holding error:', err);
    res.status(500).json({ success: false, message: `Error deleting holding: ${err.message}` });
  }
});

// ─── Holdings ────────────────────────────────────────────────────────
computed('/api/holdings', (req) => {
  const db = getDb();
  const includeManual = includeOtherBrokers(req);

  const holdings = db.prepare(`
    SELECT s.*, SUM(t.quantity) as total_qty, COUNT(t.id) as trans_count
    FROM stocks s JOIN transactions t ON s.id = t.stock_id
    GROUP BY s.id HAVING total_qty > 0
  `).all();

  const result = [];

  if (holdings.length) {
    const { globalRates, historicalRates } = loadExchangeRates(db);
    const ytdStartDate = `${new Date().getFullYear()}-01-01`;
    const session = lastSessionDay(db, includeManual);

    for (const h of holdings) {
      const latest = getStockLatestPrice(db, h.id);
      const latestDay = latest ? (latest.date || '').split('T')[0] : null;
      const prev = latestDay && latestDay < session ? latest : latestDay ? getStockPrevDayPrice(db, h.id, latestDay) : null;
      let priceChangePct = null;
      if (latest?.close && prev?.close && prev.close > 0) {
        priceChangePct = ((latest.close - prev.close) / prev.close) * 100;
      }

      const currency = latest?.currency || h.currency;
      let ytdChangeEur = null;
      let ytdChangePct = null;
      if (latest?.close != null && latestDay) {
        const ytdStartRow = getStockPriceOnOrAfterDate(db, h.id, ytdStartDate);
        if (ytdStartRow?.close != null && ytdStartRow.close > 0) {
          const ytdStartDay = (ytdStartRow.date || '').split('T')[0];
          const ytdCurrency = ytdStartRow.currency || currency;
          const ytdRate = getRateOnDate(ytdCurrency, ytdStartDay, globalRates, historicalRates);
          const latestRate = getRateOnDate(ytdCurrency, latestDay, globalRates, historicalRates);
          const latestEur = latest.close * latestRate;
          const ytdStartEur = ytdStartRow.close * ytdRate;
          ytdChangeEur = (latestEur - ytdStartEur) * h.total_qty;
          ytdChangePct = ((latestEur - ytdStartEur) / ytdStartEur) * 100;
        }
      }

      result.push({
        id: h.id,
        is_manual: false,
        symbol: h.symbol,
        name: h.name,
        isin: h.isin,
        broker: brokerOfStock(db, h),
        currency,
        degiro_currency: h.currency,
        shares: h.total_qty,
        transactions_count: h.trans_count,
        latest_price: latest?.close ?? null,
        price_change_pct: priceChangePct,
        price_date: latest?.date ?? null,
        ytd_change_eur: ytdChangeEur != null ? Math.round(ytdChangeEur * 100) / 100 : null,
        ytd_change_pct: ytdChangePct != null ? Math.round(ytdChangePct * 100) / 100 : null,
        exchange: h.exchange,
        yahoo_ticker: h.yahoo_ticker,
      });
    }
  }

  if (includeManual) {
    const manual = enrichManualHoldings(db);
    result.push(...manual);
  }

  return { holdings: result };
});

// ─── Market data status ──────────────────────────────────────────────
computed('/api/market-data-status', () => {
  const latest = getDb().prepare('SELECT date FROM stock_prices ORDER BY date DESC LIMIT 1').get();
  return {
    latest_date: latest?.date ?? null,
    has_data: !!latest,
  };
});

// ─── Exchange rates ──────────────────────────────────────────────────
const RATE_CURRENCIES = ['USD', 'GBP', 'SEK'];
const rateTicker = (currency) => `${currency}EUR=X`;

function rateOfToday(db, currency) {
  const today = new Date().toISOString().split('T')[0];
  return db.prepare(
    'SELECT rate FROM exchange_rates WHERE from_currency = ? AND to_currency = ? AND date >= ?'
  ).get(currency, 'EUR', today)?.rate ?? null;
}

function currenciesWithoutRate(db) {
  return RATE_CURRENCIES.filter((currency) => rateOfToday(db, currency) == null);
}

function storeRates(db, currencies, quotes) {
  const today = new Date().toISOString().split('T')[0];
  const insert = db.prepare('INSERT INTO exchange_rates (date, from_currency, to_currency, rate) VALUES (?, ?, ?, ?)');
  for (const currency of currencies) {
    const rate = quotes[rateTicker(currency)]?.price;
    // Asked for again: another refresh may have stored it while this one waited.
    if (rate && rateOfToday(db, currency) == null) insert.run(today, currency, 'EUR', rate);
  }
}

// What is known now: today's rate, else the latest stored one.
computes.set('/api/exchange-rates', () => {
  const db = getDb();
  const { globalRates } = loadExchangeRates(db);
  const rates = { EUR: 1.0 };
  for (const currency of RATE_CURRENCIES) {
    rates[currency] = rateOfToday(db, currency) ?? globalRates[currency] ?? fallbacks[currency] ?? 1.0;
  }
  return { success: true, rates };
});

app.get('/api/exchange-rates', async (req, res) => {
  const db = getDb();
  const missing = currenciesWithoutRate(db);
  if (missing.length) {
    try {
      const quotes = await fetchLiveQuotes(missing.map(rateTicker));
      db.transaction(() => storeRates(db, missing, quotes))();
    } catch (err) {
      console.error('Exchange rates failed:', err.message);
    }
  }
  answers.send(req, res, answerOf('/api/exchange-rates'));
});

// ─── Stock prices ────────────────────────────────────────────────────
computed('/api/stock/:stockId/prices', (req) => {
  const db = getDb();
  const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(req.params.stockId);
  if (!stock) return refuse(404, { error: 'Stock not found' });

  const prices = db.prepare('SELECT * FROM stock_prices WHERE stock_id = ? ORDER BY date').all(stock.id);

  return {
    stock: { id: stock.id, name: stock.name, symbol: stock.symbol, currency: stock.currency },
    prices: prices.map((p) => ({
      date: p.date, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume, currency: p.currency,
    })),
  };
});

// ─── Stock transactions ──────────────────────────────────────────────
computed('/api/stock/:stockId/transactions', (req) => {
  const db = getDb();
  const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(req.params.stockId);
  if (!stock) return refuse(404, { error: 'Stock not found' });

  const transactions = db.prepare('SELECT * FROM transactions WHERE stock_id = ? ORDER BY date').all(stock.id);

  return {
    stock: { id: stock.id, name: stock.name, symbol: stock.symbol, currency: stock.currency },
    transactions: transactions.map((t) => ({
      id: t.id,
      date: t.date,
      quantity: t.quantity,
      price: t.price,
      currency: t.currency,
      total_eur: t.total_eur,
      fees_eur: t.fees_eur || 0,
      transaction_type: t.quantity > 0 ? 'buy' : 'sell',
    })),
  };
});

// ─── Chart data ──────────────────────────────────────────────────────
computed('/api/stock/:stockId/chart-data', (req) => {
  const db = getDb();
  const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(req.params.stockId);
  if (!stock) return refuse(404, { error: 'Stock not found' });

  const prices = db.prepare(
    'SELECT * FROM stock_prices WHERE stock_id = ? AND close IS NOT NULL ORDER BY date'
  ).all(stock.id);

  const transactions = db.prepare(
    'SELECT * FROM transactions WHERE stock_id = ? ORDER BY date'
  ).all(stock.id);

  // Running position
  let totalShares = 0;
  const runningPosition = transactions.map((t) => {
    totalShares += t.quantity;
    return {
      date: t.date?.split('T')[0] || t.date,
      shares: totalShares,
      transaction_type: t.quantity > 0 ? 'buy' : 'sell',
      quantity: Math.abs(t.quantity),
      price: t.price,
      currency: t.currency,
    };
  });

  // Index comparison
  const indicesData = [];
  if (prices.length) {
    const startDate = (prices[0].date || '').split('T')[0];
    const endDate = (prices[prices.length - 1].date || '').split('T')[0];
    const indices = db.prepare('SELECT * FROM indices').all();

    for (const index of indices) {
      const indexPrices = db.prepare(
        'SELECT * FROM index_prices WHERE index_id = ? AND date >= ? AND date <= ? ORDER BY date'
      ).all(index.id, startDate, endDate);

      if (indexPrices.length) {
        const basePrice = indexPrices[0].close;
        if (basePrice && basePrice > 0) {
          indicesData.push({
            name: index.name,
            symbol: index.symbol,
            data: indexPrices.map((ip) => ({
              date: ip.date,
              normalized: ((ip.close - basePrice) / basePrice) * 100,
            })),
          });
        }
      }
    }
  }

  // Stock normalized performance
  let stockNormalized = [];
  const validPrices = prices.filter((p) => p.close != null);
  if (validPrices.length && validPrices[0].close > 0) {
    const base = validPrices[0].close;
    stockNormalized = validPrices.map((p) => ({
      date: p.date,
      normalized: ((p.close - base) / base) * 100,
    }));
  }

  // Position percentage
  const positionPercentage = [];
  if (prices.length && transactions.length) {
    const toComparableTs = (value) => {
      if (!value) return Number.NEGATIVE_INFINITY;
      if (value.includes('T')) return new Date(value).getTime();
      return new Date(`${value}T23:59:59.999Z`).getTime();
    };

    const sortedTrans = [...transactions].sort((a, b) => a.date.localeCompare(b.date));
    let transIdx = 0;
    let cumShares = 0;
    let netInvested = 0;

    const exchangeRateByDate = {};
    let lastRate = null;
    for (const t of sortedTrans) {
      if (t.exchange_rate) lastRate = t.exchange_rate;
      exchangeRateByDate[(t.date || '').split('T')[0]] = lastRate;
    }

    for (const price of prices) {
      const priceDate = price.date;
      const priceTs = toComparableTs(priceDate || '');
      const priceDay = (priceDate || '').split('T')[0];

      while (transIdx < sortedTrans.length && toComparableTs(sortedTrans[transIdx].date || '') <= priceTs) {
        const t = sortedTrans[transIdx];
        cumShares += t.quantity;
        netInvested += t.quantity > 0 ? Math.abs(t.total_eur) : -Math.abs(t.total_eur);
        transIdx++;
      }

      if (netInvested > 0 && cumShares > 0 && price.close != null) {
        let priceEur = price.close;
        if (price.currency && price.currency !== 'EUR') {
          let exchangeRate = null;
          for (const td of Object.keys(exchangeRateByDate).sort().reverse()) {
            if (td <= priceDay && exchangeRateByDate[td]) {
              exchangeRate = exchangeRateByDate[td];
              break;
            }
          }
          if (exchangeRate) {
            priceEur = price.close / exchangeRate;
          } else {
            // Fallback: use exchange_rates table
            const rateRow = db.prepare(
              'SELECT rate FROM exchange_rates WHERE from_currency = ? ORDER BY date DESC LIMIT 1'
            ).get(price.currency);
            if (rateRow) priceEur = price.close * rateRow.rate;
          }
        }
        const currentValue = priceEur * cumShares;
        positionPercentage.push({
          date: priceDate,
          percentage: (currentValue / netInvested) * 100,
          invested: netInvested,
          value: currentValue,
        });
      }
    }
  }

  return {
    stock: {
      id: stock.id, name: stock.name, symbol: stock.symbol,
      currency: stock.currency, data_provider: stock.data_provider || 'unknown',
    },
    prices: prices.map((p) => ({
      date: p.date, close: p.close, high: p.high, low: p.low, open: p.open, currency: p.currency,
    })),
    transactions: runningPosition,
    indices: indicesData,
    stock_normalized: stockNormalized,
    position_percentage: positionPercentage,
  };
});

// ─── Portfolio summary ───────────────────────────────────────────────
computed('/api/portfolio-summary', (req) => {
  const db = getDb();
  const includeManual = includeOtherBrokers(req);

  const holdings = db.prepare(`
    SELECT s.id, s.currency, SUM(t.quantity) as total_qty
    FROM stocks s JOIN transactions t ON s.id = t.stock_id
    GROUP BY s.id HAVING total_qty > 0
  `).all();

  // Cash movements (deposits / withdrawals)
  const cashMovements = db.prepare('SELECT * FROM cash_movements').all();
  const totalDeposited = cashMovements
    .filter((m) => m.type === 'deposit')
    .reduce((s, m) => s + m.amount, 0);
  const totalWithdrawals = cashMovements
    .filter((m) => m.type === 'withdrawal')
    .reduce((s, m) => s + Math.abs(m.amount), 0);
  const netDeposited = totalDeposited - totalWithdrawals;

  // Match the valuation-history series: net cash into securities across all
  // transactions, including closed positions (sale proceeds reduce invested).
  let totalNetInvested = 0;
  for (const t of db.prepare('SELECT quantity, total_eur FROM transactions').all()) {
    totalNetInvested += t.quantity > 0 ? Math.abs(t.total_eur) : -Math.abs(t.total_eur);
  }

  // Open cost is the FIFO cost of the shares still held, the same basis the
  // Performance view uses, so open P/L equals the sum of open position gains.
  let openCost = 0;
  for (const h of holdings) {
    const trans = db.prepare('SELECT * FROM transactions WHERE stock_id = ?').all(h.id);
    const { remaining } = splitLotsFromTransactions(trans);
    openCost += remaining.reduce((s, lot) => s + (lot.cost_eur || 0), 0);
  }

  let currentValue = 0;

  if (holdings.length) {
    const { globalRates } = loadExchangeRates(db);

    for (const h of holdings) {
      const pr = getStockLatestClose(db, h.id);
      if (pr?.close) {
        const currency = pr.currency || h.currency;
        const rate = globalRates[currency] ?? fallbacks[currency] ?? 1.0;
        currentValue += h.total_qty * pr.close * rate;
      }
    }
  }

  let manualValue = 0;
  let manualInvested = 0;
  let manualCount = 0;

  if (includeManual) {
    const manual = enrichManualHoldings(db);
    for (const m of manual) {
      if (m.total_value_eur != null) manualValue += m.total_value_eur;
      manualInvested += m.cost_basis_eur || 0;
    }
    manualCount = manual.length;
  }

  const combinedNetInvested = totalNetInvested + manualInvested;
  const combinedOpenCost = openCost + manualInvested;
  const combinedCurrentValue = currentValue + manualValue;
  const gainLoss = combinedCurrentValue - combinedNetInvested;
  const gainLossPercent = combinedNetInvested > 0 ? (gainLoss / combinedNetInvested) * 100 : 0;
  const openGainLoss = combinedCurrentValue - combinedOpenCost;
  const openGainLossPercent = combinedOpenCost > 0 ? (openGainLoss / combinedOpenCost) * 100 : 0;
  const totalProfitLoss = combinedCurrentValue - netDeposited;
  const totalProfitLossPercent = netDeposited > 0 ? (totalProfitLoss / netDeposited) * 100 : 0;

  return {
    total_holdings: holdings.length + manualCount,
    net_invested: Math.round(combinedNetInvested * 100) / 100,
    open_cost: Math.round(combinedOpenCost * 100) / 100,
    current_value: Math.round(combinedCurrentValue * 100) / 100,
    gain_loss: Math.round(gainLoss * 100) / 100,
    gain_loss_percent: Math.round(gainLossPercent * 100) / 100,
    open_gain_loss: Math.round(openGainLoss * 100) / 100,
    open_gain_loss_percent: Math.round(openGainLossPercent * 100) / 100,
    total_deposited: Math.round(totalDeposited * 100) / 100,
    total_withdrawals: Math.round(totalWithdrawals * 100) / 100,
    net_deposited: Math.round(netDeposited * 100) / 100,
    total_profit_loss: Math.round(totalProfitLoss * 100) / 100,
    total_profit_loss_percent: Math.round(totalProfitLossPercent * 100) / 100,
    other_brokers_included: includeManual,
    other_brokers_value: Math.round(manualValue * 100) / 100,
    other_brokers_invested: Math.round(manualInvested * 100) / 100,
    other_brokers_count: manualCount,
  };
});

// ─── Portfolio valuation history ─────────────────────────────────────
// Daily value, net invested and open cost of the whole portfolio. Also read
// by the monthly plan and the notifier, not only by the chart.
function computeValuationHistory(includeManual) {
  const db = getDb();
  return answers.memo(db, `valuation-history|${includeManual}`, () => readValuationHistory(db, includeManual));
}

function readValuationHistory(db, includeManual) {
  const allTransactions = allTransactionsOf(db);
  const manualHoldings = includeManual ? db.prepare('SELECT * FROM manual_holdings').all() : [];

  if (!allTransactions.length && !manualHoldings.length) {
    return { dates: [], invested: [], open_cost: [], values: [] };
  }

  const today = new Date().toISOString().split('T')[0];
  const firstPurchase = manualHoldings.map((m) => m.purchase_date).filter(Boolean).sort()[0];
  const firstDate = allTransactions.length
    ? allTransactions[0].date?.split('T')[0] || allTransactions[0].date
    : firstPurchase || today;
  const manualFirstDate = firstPurchase || firstDate;

  // The days are those with a price anywhere, the purchase days and today.
  const days = new Set([today]);
  // Each series starts at its first price from `since` on.
  const seriesSince = (kind, since) => {
    const series = new Map();
    for (const [id, prices] of pricesOf(db, kind)) {
      let start = 0;
      while (start < prices.length && prices[start].date < since) start++;
      series.set(id, { prices, start });
      let last = '';
      for (let i = start; i < prices.length; i++) {
        if (prices[i].day !== last) days.add(last = prices[i].day);
      }
    }
    return series;
  };
  const stockPrices = allTransactions.length ? seriesSince('stock', firstDate) : new Map();
  const manualPrices = manualHoldings.length ? seriesSince('manual', manualFirstDate) : new Map();
  for (const m of manualHoldings) if (m.purchase_date) days.add(m.purchase_date);

  const { globalRates, historicalRates } = loadExchangeRates(db);
  const stockPriceToEur = buildStockRateResolver(allTransactions, globalRates, historicalRates);

  const events = sortTransactions(allTransactions).map((t) => ({
    date: t.date?.split('T')[0] || t.date,
    stockId: t.stock_id,
    qty: t.quantity,
    buyCost: Math.abs(Number(t.total_eur) || 0)
      || Math.abs(Number(t.value_eur) || 0) + Math.abs(Number(t.fees_eur) || 0),
    invested: t.quantity > 0 ? Math.abs(t.total_eur) : -Math.abs(t.total_eur),
  }));

  // The days run in order, so each price series keeps a cursor that only
  // moves forward: the last price on or before the day, without scanning
  // the whole series again for every day.
  const withCursor = ({ prices, start } = { prices: [], start: 0 }) => ({ prices, start, at: start - 1 });
  const priceOn = (cursor, day) => {
    const { prices, start } = cursor;
    while (cursor.at + 1 < prices.length && prices[cursor.at + 1].day <= day) cursor.at++;
    return cursor.at >= start && prices[cursor.at].close != null ? prices[cursor.at] : null;
  };
  const stockCursors = new Map();
  const manualCursors = manualHoldings.map((m) => withCursor(manualPrices.get(m.id)));

  const dates = [];
  const investedSeries = [];
  const openCostSeries = [];
  const valueSeries = [];
  const runningHoldings = {};
  const runningLotsByStock = {};
  let runningInvested = 0;
  // What is held and what it cost only changes on a day with a trade.
  let held = [];
  let openCost = 0;
  let eventIdx = 0;

  for (const day of [...days].sort()) {
    const firstEvent = eventIdx;
    while (eventIdx < events.length && events[eventIdx].date <= day) {
      const e = events[eventIdx];
      runningHoldings[e.stockId] = (runningHoldings[e.stockId] || 0) + e.qty;
      runningInvested += e.invested;
      const lots = (runningLotsByStock[e.stockId] = runningLotsByStock[e.stockId] || []);
      if (e.qty > 0) {
        lots.push({ qty: e.qty, cost: e.buyCost });
      } else if (e.qty < 0) {
        let left = Math.abs(e.qty);
        for (const lot of lots) {
          if (left <= 0) break;
          if (lot.qty <= 0) continue;
          const take = Math.min(lot.qty, left);
          lot.cost -= lot.cost * (take / lot.qty);
          lot.qty -= take;
          left -= take;
        }
      }
      eventIdx++;
    }
    if (eventIdx !== firstEvent) {
      held = [];
      openCost = 0;
      for (const [sid, qty] of Object.entries(runningHoldings)) {
        if (qty > 0) {
          if (!stockCursors.has(sid)) stockCursors.set(sid, withCursor(stockPrices.get(Number(sid))));
          held.push({ sid, qty, cursor: stockCursors.get(sid) });
        }
        if (qty <= 1e-8) continue;
        for (const lot of runningLotsByStock[sid]) {
          if (lot.qty > 1e-8) openCost += lot.cost;
        }
      }
    }

    let totalValueEur = 0;
    for (const { sid, qty, cursor } of held) {
      const price = priceOn(cursor, day);
      if (price) totalValueEur += qty * price.close * stockPriceToEur(sid, price.currency, day);
    }

    let manualInvested = 0;
    manualHoldings.forEach((m, i) => {
      if (!m.purchase_date || m.purchase_date > day) return;
      manualInvested += m.cost_basis_eur;
      const price = priceOn(manualCursors[i], day);
      if (!price) return;
      const rate = price.currency && price.currency !== 'EUR'
        ? getRateOnDate(price.currency, day, globalRates, historicalRates)
        : 1.0;
      totalValueEur += m.quantity * price.close * rate;
    });

    dates.push(day);
    investedSeries.push(Math.round((runningInvested + manualInvested) * 100) / 100);
    openCostSeries.push(Math.round((openCost + manualInvested) * 100) / 100);
    valueSeries.push(Math.round(totalValueEur * 100) / 100);
  }

  return { dates, invested: investedSeries, open_cost: openCostSeries, values: valueSeries };
}

computed('/api/portfolio-valuation-history', (req) => computeValuationHistory(includeOtherBrokers(req)));

// What was held at the end of a day, with its price then and the close before
// it. `wanted` picks positions by key (s-12, m-3).
function heldOnDay(db, day, { includeManual, wanted = () => true }) {
  const { globalRates, historicalRates } = loadExchangeRates(db);
  const stockRate = buildStockRateResolver(allTransactionsOf(db), globalRates, historicalRates);
  const line = (name, ticker, qty, now, before, rateFor) => ({
    name, ticker, qty, last: now?.close ?? null, previous: before?.close ?? null, at: now?.date, currency: now?.currency || 'EUR', rate: rateFor(now?.currency || 'EUR'),
  });
  const held = db.prepare(`
    SELECT s.id, s.name, s.yahoo_ticker, SUM(t.quantity) AS qty FROM stocks s JOIN transactions t ON t.stock_id = s.id
    WHERE t.date < ? GROUP BY s.id HAVING qty > 1e-8
  `).all(endOfDay(day)).filter((s) => wanted(`s-${s.id}`)).map((s) => line(
    s.name, s.yahoo_ticker, s.qty, getStockPriceOnDate(db, s.id, day), getStockPrevDayPrice(db, s.id, day), (currency) => stockRate(s.id, currency, day),
  ));
  for (const m of includeManual ? getManualHoldings(db) : []) {
    if ((m.purchase_date || '').slice(0, 10) > day || !wanted(`m-${m.id}`)) continue;
    held.push(line(
      m.display_name, m.yahoo_ticker, m.quantity, getManualHoldingPriceOnDate(db, m.id, day), getManualHoldingPrevDayPrice(db, m.id, day),
      (currency) => getRateOnDate(currency, day, globalRates, historicalRates),
    ));
  }
  return held;
}

// `keys` as sent (s-12,m-3): only those positions, whatever the broker.
function heldAsAsked(req, day) {
  const keys = req.query.keys ? new Set(String(req.query.keys).split(',')) : null;
  const includeManual = Boolean(keys) || includeOtherBrokers(req);
  return { keys, includeManual, held: heldOnDay(getDb(), day, { includeManual, wanted: (key) => !keys || keys.has(key) }) };
}

// One day, every five minutes: the shares held at its end, as if held all
// day, so a purchase does not show as a jump and only the market moves it.
// With `keys` (s-12,m-3) only those positions, and the price of one share.
app.get('/api/day-chart', async (req, res) => {
  const day = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'date required' });
  try {
    const { keys, includeManual, held } = heldAsAsked(req, day);
    // A live price is stamped to the second, a daily close with the day only.
    const stamps = held.map((h) => (String(h.at || '').startsWith(`${day}T`) ? Date.parse(h.at) : 0));
    const finalAt = Math.max(0, ...stamps);
    const prices = await dayPrices(held.map((h) => h.ticker), day);
    let final = null;
    let price = null;
    if (keys) {
      if (held.length && held.every((h) => h.last != null)) final = held.reduce((sum, h) => sum + h.qty * h.last * h.rate, 0);
      const share = held.find((h) => prices[h.ticker]);
      if (share) price = { ...dayValues([{ ...share, qty: 1, rate: 1 }], prices, { final: share.last, finalAt }), currency: share.currency };
    } else {
      const history = computeValuationHistory(includeManual);
      final = history.values[history.dates.indexOf(day)] ?? null;
    }
    res.set('Cache-Control', 'no-store').json({ date: day, ...dayValues(held, prices, { final, finalAt }), ...(price ? { price } : {}) });
  } catch (err) {
    console.error('[DayChart]', err.message);
    res.status(500).json({ error: 'Could not load the day' });
  }
});

// ─── What moved today ────────────────────────────────────────────────
// How much the shares did and how much the currencies, with the explanation.
// `fresh=1` is somebody asking for it again.
const summaries = createSummaries();

// The summaries are paid for with the operator's key: with accounts on, only
// where it is switched on (accountsCli.js ai).
const mayHaveSummary = (req) => Boolean(config.ANTHROPIC_API_KEY) && (!accountsEnabled || Boolean(req.account?.aiSummary));

function positionsAsAsked(req) {
  // Before the open and in the weekend: the last session, like the app itself.
  const day = lastSessionDay(getDb(), includeOtherBrokers(req)) || notifierLib.brusselsNow().date;
  const { held } = heldAsAsked(req, day);
  return held.map((h) => ({
    name: h.name, ticker: h.ticker, value: h.qty * (h.last || 0) * h.rate, before: h.qty * (h.previous || 0) * h.rate, currency: h.currency, at: h.at, closed: priceDayOf({ date: h.at }) < day,
  }));
}

app.get('/api/day-movers', async (req, res) => {
  try {
    const answer = await dayMovers(positionsAsAsked(req), { fresh: req.query.fresh === '1' });
    res.set('Cache-Control', 'no-store').json({ ...answer, ai: mayHaveSummary(req) });
  } catch (err) {
    console.error('[Movers]', err.message);
    res.status(500).json({ error: 'Could not load what moved' });
  }
});

app.get('/api/day-movers/status', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ai: mayHaveSummary(req) });
});

app.get('/api/day-movers/summary', async (req, res) => {
  if (!mayHaveSummary(req)) return res.status(403).json({ error: 'Summaries are off for this portfolio' });
  try {
    const news = await dayBackground(positionsAsAsked(req), { fresh: req.query.fresh === '1' });
    const summary = await summaries.summary({
      account: currentDbFile() || 'default',
      question: `${includeOtherBrokers(req)}|${String(req.query.keys || '')}`,
      day: notifierLib.brusselsNow().date,
      news,
      fresh: req.query.fresh === '1',
    });
    res.set('Cache-Control', 'no-store').json({ summary });
  } catch (err) {
    console.error('[Summary]', err.status || '', err.message);
    res.status(502).json({ error: 'Could not write the summary' });
  }
});

// Stocks come from DEGIRO unless a Saxo report brought them in.
// A fund bought at DEGIRO and at Saxo is one position: name both.
function brokerOfStock(db, stock) {
  const venues = answers.memo(db, 'venues', () => new Map(db.prepare(`
    SELECT stock_id, SUM(venue = 'Saxo') AS saxo, SUM(venue IS NULL OR venue != 'Saxo') AS other
    FROM transactions GROUP BY stock_id
  `).all().map((row) => [row.stock_id, row]))).get(stock.id);
  if (!venues?.saxo) return stock.exchange === 'Saxo' ? 'Saxo' : 'DEGIRO';
  return venues.other ? 'DEGIRO + Saxo' : 'Saxo';
}

// ─── Upload transactions ─────────────────────────────────────────────
app.post('/api/upload-transactions', uploadFile, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

    const filename = req.file.originalname.toLowerCase();
    if (filename.endsWith('.pdf')) return await importSaxoReport(req, res);
    if (!filename.match(/\.(xlsx|xls)$/)) {
      return res.status(400).json({ success: false, message: 'Please upload a DEGIRO Excel file (.xlsx or .xls) or a Saxo transaction report (.pdf)' });
    }
    const db = getDb();

    // The export replaces what DEGIRO brought before; Saxo's trades stay.
    clearDegiroTrades();

    const { newTransactions, updatedStocks, stockIdsToFetch } = await processTransactionFile(req.file.buffer, filename);

    // Fetch prices for all stocks
    let totalPrices = 0;
    let stocksWithPrices = 0;

    for (const stockId of stockIdsToFetch) {
      const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(stockId);
      if (!stock) continue;

      const count = await fetchStockPrices(stock);
      if (count > 0) { totalPrices += count; stocksWithPrices++; }
    }

    // Ensure indices exist and have data
    for (const [symbol, name] of Object.entries(config.INDICES)) {
      let index = db.prepare('SELECT * FROM indices WHERE symbol = ?').get(symbol);
      if (!index) {
        db.prepare('INSERT INTO indices (symbol, name) VALUES (?, ?)').run(symbol, name);
        index = db.prepare('SELECT * FROM indices WHERE symbol = ?').get(symbol);
      }
      const existingCount = db.prepare('SELECT COUNT(*) as cnt FROM index_prices WHERE index_id = ?').get(index.id);
      if (existingCount.cnt === 0) {
        await fetchIndexPrices(symbol, index.id, '5y');
      }
    }

    let message = `Successfully imported ${newTransactions} new transactions`;
    if (updatedStocks > 0) message += ` for ${updatedStocks} new stocks`;
    if (totalPrices > 0) message += `, fetched ${totalPrices} historical price records`;

    res.json({ success: true, message });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ success: false, message: `Error processing file: ${err.message}` });
  }
});

// Saxo adds to what is there (DEGIRO stays), so no purge first.
async function importSaxoReport(req, res) {
  const { newTransactions, updatedStocks, stockIdsToFetch, newMovements, skipped } = await processSaxoPdf(req.file.buffer);
  const totalPrices = await fetchPricesForStocks(stockIdsToFetch);
  await ensureIndexPrices();
  const parts = [`${newTransactions} new Saxo ${newTransactions === 1 ? 'trade' : 'trades'}`];
  if (newMovements) parts.push(`${newMovements} ${newMovements === 1 ? 'deposit' : 'deposits and withdrawals'}`);
  if (updatedStocks) parts.push(`${updatedStocks} new ${updatedStocks === 1 ? 'product' : 'products'}`);
  if (totalPrices) parts.push(`${totalPrices} price records`);
  let message = `Imported ${parts.join(', ')}`;
  if (skipped.length) message += ` (skipped ${skipped.length} other ${skipped.length === 1 ? 'row' : 'rows'})`;
  res.json({ success: true, message, newTransactions, newMovements, skipped });
}

async function ensureIndexPrices() {
  const db = getDb();
  for (const [symbol, name] of Object.entries(config.INDICES)) {
    let index = db.prepare('SELECT * FROM indices WHERE symbol = ?').get(symbol);
    if (!index) {
      db.prepare('INSERT INTO indices (symbol, name) VALUES (?, ?)').run(symbol, name);
      index = db.prepare('SELECT * FROM indices WHERE symbol = ?').get(symbol);
    }
    const existingCount = db.prepare('SELECT COUNT(*) as cnt FROM index_prices WHERE index_id = ?').get(index.id);
    if (existingCount.cnt === 0) await fetchIndexPrices(symbol, index.id, '5y');
  }
}

async function fetchPricesForStocks(stockIds) {
  const db = getDb();
  let totalPrices = 0;
  for (const stockId of stockIds) {
    const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(stockId);
    if (!stock) continue;
    const count = await fetchStockPrices(stock);
    if (count > 0) totalPrices += count;
  }
  return totalPrices;
}

const pendingMailboxImports = new Map();
const PENDING_IMPORT_TTL_MS = 30 * 60 * 1000;

function prunePendingImports() {
  const cutoff = Date.now() - PENDING_IMPORT_TTL_MS;
  for (const [token, pending] of pendingMailboxImports) {
    if (pending.createdAt < cutoff) pendingMailboxImports.delete(token);
  }
}

function serializeFill(messageId, emailSubject, row, duplicate, index) {
  return {
    // Partial fills of one order share its ID; the position keeps them apart.
    id: `${messageId}:${index}:${row[col('transaction_id')] || crypto.randomBytes(6).toString('hex')}`,
    messageId,
    emailSubject,
    product: row[col('product')] || '',
    isin: row[col('isin')] || '',
    date: String(row[col('date')] || '').slice(0, 10),
    time: row[col('time')] || '',
    quantity: row[col('quantity')],
    price: row[col('price')],
    currency: row[col('currency')] || 'EUR',
    valueEur: row[col('value_eur')],
    totalEur: row[col('total_eur')],
    feesEur: row[col('fees_eur')],
    transactionId: row[col('transaction_id')] || '',
    venue: row[col('venue')] || '',
    duplicate,
  };
}

computed('/api/gmail/status', () => ({ success: true, ...gmail.getStatus() }), (res, err) => {
  res.status(500).json({ success: false, message: err.message });
});

app.post('/api/gmail/credentials', async (req, res) => {
  try {
    const status = await gmail.saveMailboxCredentials({
      user: req.body?.user,
      password: req.body?.password,
      host: req.body?.host,
      port: req.body?.port,
      secure: req.body?.secure,
    });
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.post('/api/gmail/disconnect', (_req, res) => {
  try {
    gmail.disconnectMailbox();
    res.json({ success: true, message: 'Mailbox disconnected' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Reads the mailbox and previews every fill in it, marking the ones already
// in the portfolio. Shared by the Scan button and the notifier.
async function scanMailboxFills() {
  const emails = await gmail.fetchConfirmationEmails();

  const fills = [];
  const pendingFills = [];
  const seenFills = new Map();
  let emailsFailed = 0;
  const parseErrors = [];

  for (const email of emails) {
    try {
      const rows = parseConfirmationEmail(email.raw, `${email.id}.eml`);
      if (!rows.length) {
        emailsFailed++;
        parseErrors.push(`No transactions parsed from ${email.subject || email.id}`);
        continue;
      }
      for (const [index, { row, duplicate }] of previewConfirmationRows(rows, seenFills).entries()) {
        const fill = serializeFill(email.id, email.subject || '', row, duplicate, index);
        fills.push(fill);
        pendingFills.push({ ...fill, row });
      }
    } catch (err) {
      emailsFailed++;
      parseErrors.push(err.message);
      console.error(`Mailbox confirmation parse failed for ${email.id}:`, err.message);
    }
  }

  pendingFills.sort((a, b) => `${b.date || ''}T${b.time || ''}`.localeCompare(`${a.date || ''}T${a.time || ''}`));
  fills.sort((a, b) => `${b.date || ''}T${b.time || ''}`.localeCompare(`${a.date || ''}T${a.time || ''}`));
  return { fills, pendingFills, emailsFound: emails.length, emailsFailed, parseErrors };
}

app.post('/api/gmail/scan', async (req, res) => {
  try {
    prunePendingImports();
    const { fills, pendingFills, emailsFound, emailsFailed, parseErrors } = await scanMailboxFills();

    const token = crypto.randomBytes(16).toString('hex');
    pendingMailboxImports.set(token, { fills: pendingFills, createdAt: Date.now() });
    gmail.setLastScan();

    const newCount = fills.filter((fill) => !fill.duplicate).length;
    const duplicateCount = fills.length - newCount;
    let message = `Found ${newCount} new fill${newCount === 1 ? '' : 's'}`;
    if (duplicateCount > 0) message += ` · ${duplicateCount} already in the portfolio`;
    if (!fills.length) message = 'No DEGIRO confirmation emails found';

    res.json({
      success: true,
      token,
      message,
      fills,
      newCount,
      duplicateCount,
      emailsFound,
      emailsFailed,
      parseErrors: parseErrors.slice(0, 5),
    });
  } catch (err) {
    console.error('Mailbox scan error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/gmail/import', async (req, res) => {
  try {
    prunePendingImports();
    const token = String(req.body?.token || '');
    const pending = pendingMailboxImports.get(token);
    if (!pending) {
      return res.status(400).json({ success: false, message: 'Scan expired. Scan again to preview fills.' });
    }

    const requested = Array.isArray(req.body?.fillIds) ? req.body.fillIds.map(String) : null;
    const selected = pending.fills.filter((fill) => {
      if (fill.duplicate) return false;
      if (!requested) return true;
      return requested.includes(fill.id);
    });

    if (!selected.length) {
      pendingMailboxImports.delete(token);
      return res.json({ success: true, message: 'Nothing selected to add', newTransactions: 0 });
    }

    const imported = await processConfirmationRows(selected.map((fill) => fill.row));
    const importedMessageIds = new Set(selected.map((fill) => fill.messageId));
    for (const fill of selected) {
      gmail.markImported(fill.messageId, fill.emailSubject || fill.product, 1);
    }
    pendingMailboxImports.delete(token);

    let totalPrices = 0;
    if (imported.newTransactions > 0 && imported.stockIdsToFetch.length) {
      totalPrices = await fetchPricesForStocks(imported.stockIdsToFetch);
    }

    const parts = [`Added ${imported.newTransactions} transaction${imported.newTransactions === 1 ? '' : 's'}`];
    if (imported.updatedStocks > 0) parts.push(`${imported.updatedStocks} new holding${imported.updatedStocks === 1 ? '' : 's'}`);
    if (imported.skippedDuplicates > 0) parts.push(`${imported.skippedDuplicates} already in the portfolio`);
    if (importedMessageIds.size > 0) parts.push(`${importedMessageIds.size} email${importedMessageIds.size === 1 ? '' : 's'}`);
    if (totalPrices > 0) parts.push(`fetched ${totalPrices} prices`);

    res.json({
      success: true,
      message: parts.join(' · '),
      newTransactions: imported.newTransactions,
      skippedDuplicates: imported.skippedDuplicates,
    });
  } catch (err) {
    console.error('Mailbox import error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Saxo OpenAPI ────────────────────────────────────────────────────
const saxo = createSaxoClient();

function runSaxoSync() {
  return syncSaxo(saxo, { importBatch, addCash: addSaxoCashMovements, fetchPrices: fetchPricesForStocks });
}

function saxoError(res, err) {
  console.error('[Saxo]', err.message);
  res.status(err.status && err.status < 600 ? err.status : 500).json({ success: false, code: err.code || 'error', message: err.message });
}

computed('/api/saxo/status', () => ({ success: true, ...saxo.status() }));

// Starts the Saxo sign-in: the browser goes to Saxo and comes back on /saxo/callback.
app.post('/api/saxo/connect', (_req, res) => {
  try {
    res.json({ success: true, url: saxo.startSignIn() });
  } catch (err) {
    saxoError(res, err);
  }
});

app.post('/api/saxo/sync', async (_req, res) => {
  try {
    const result = await runSaxoSync();
    res.json({ success: true, message: syncMessage(result), added: result.added, movements: result.movements, waiting: result.waiting });
  } catch (err) {
    saxoError(res, err);
  }
});

app.post('/api/saxo/disconnect', (_req, res) => {
  saxo.disconnect();
  res.json({ success: true, message: 'Saxo disconnected' });
});

// Saxo sends the browser back here. Outside /api: the one-time state says
// which portfolio started the sign-in, so no login is needed to land.
app.get('/saxo/callback', async (req, res) => {
  const back = (hash) => res.redirect(`/#${hash}`);
  if (req.query.error) return back(`saxo-error=${encodeURIComponent(String(req.query.error_description || req.query.error))}`);
  let entry;
  try {
    entry = saxo.takeState(req.query.state);
  } catch (err) {
    return back(`saxo-error=${encodeURIComponent(err.message)}`);
  }
  return runWithDb(entry.dbFile, async () => {
    try {
      await saxo.finishSignIn(req.query.code, entry);
    } catch (err) {
      console.error('[Saxo] Sign-in failed:', err.message);
      return back(`saxo-error=${encodeURIComponent(err.message)}`);
    }
    try {
      await runSaxoSync();
    } catch (err) {
      // Connected all the same; Settings shows what the sync said.
      console.error('[Saxo] First sync failed:', err.message);
    }
    return back('saxo');
  });
});

const SAXO_KEEPALIVE_MS = 4 * 60 * 1000;
const SAXO_SYNC_EVERY_MS = 3 * 60 * 60 * 1000;
let saxoJobRunning = false;

// Keeps every Saxo session alive, and syncs a few times a day (07–23h).
// New trades go to the phones like new mail fills do.
async function saxoJob() {
  if (saxoJobRunning || !saxo.configured()) return;
  saxoJobRunning = true;
  try {
    await forEachDatabase(async (account) => {
      const who = account ? ` for ${account.id}` : '';
      try {
        await saxo.keepAlive();
        const status = saxo.status();
        if (!status.connected) return;
        const { hour } = brusselsNow();
        const lastAt = status.last_sync?.at ? Date.parse(status.last_sync.at) : 0;
        if (hour < 7 || hour >= 23 || Date.now() - lastAt < SAXO_SYNC_EVERY_MS) return;
        const result = await runSaxoSync();
        if (result.added) {
          console.log(`[Saxo] Added ${result.added} trade(s)${who}`);
          await push.broadcast(getDb(), {
            title: `${result.added} new Saxo ${result.added === 1 ? 'trade' : 'trades'}`,
            body: result.label,
            tag: 'portfolio-saxo',
            url: '/',
          }).catch(() => null);
        }
      } catch (err) {
        console.error(`[Saxo] Background job failed${who}:`, err.message);
      }
    });
  } finally {
    saxoJobRunning = false;
  }
}

computed('/api/imports', () => ({ success: true, imports: listImportBatches() }));

app.post('/api/imports/:id/undo', (req, res) => {
  try {
    const removed = undoImportBatch(Number(req.params.id));
    if (!removed) return res.status(404).json({ success: false, message: 'Import not found or already undone' });
    res.json({ success: true, removed, message: `Removed ${removed} transaction${removed === 1 ? '' : 's'}` });
  } catch (err) {
    console.error('Undo import failed:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Refresh live prices ─────────────────────────────────────────────
// With ?bundle=<version> the answer also carries everything that follows from
// the new prices (see bundleFor), or bundle: null when that changed nothing.
app.post('/api/refresh-live-prices', async (req, res) => {
  try {
    const { quotes, errors } = await collectAndPersistLiveQuotes();
    // Missing daily closes (after a weekend, or days without opening the
    // app) take a request and 5 seconds per holding: fetched after the
    // answer, so the live prices do not wait for them.
    const backfill = startBackgroundBackfill();
    const answer = JSON.stringify({
      success: true,
      quotes,
      count: quotes.length,
      errors,
      backfill,
      timestamp: new Date().toISOString(), provider: 'yahoo',
    });
    if (req.query.bundle === undefined) return res.type('json').send(answer);

    markTime(res);
    const bundle = bundleFor(req);
    const changed = bundle.version !== req.query.bundle;
    const text = `${answer.slice(0, -1)},"bundle":${changed ? bundleJson(req, bundle) : 'null'}}`;
    return sendText(req, res, new TextBody(text, 'application/json; charset=utf-8'), 'no-store');
  } catch (err) {
    res.status(500).json({ success: false, message: `Error fetching live prices: ${err.message}` });
  }
});

// ─── Update market data ──────────────────────────────────────────────
app.post('/api/update-market-data', async (_req, res) => {
  try {
    const db = getDb();
    let updatedStocks = 0;
    let updatedIndices = 0;
    let updatedManual = 0;
    const errors = [];

    // Update all stocks that have transactions (including sold positions, for history)
    const holdings = db.prepare(`
      SELECT s.* FROM stocks s JOIN transactions t ON s.id = t.stock_id
      GROUP BY s.id
    `).all();

    for (const stock of holdings) {
      try {
        if (!stock.yahoo_ticker) {
          const ticker = await resolveTickerFromIsin(stock.isin, stock.currency);
          if (ticker) {
            db.prepare('UPDATE stocks SET yahoo_ticker = ? WHERE id = ?').run(ticker, stock.id);
            stock.yahoo_ticker = ticker;
          } else {
            errors.push(`No ticker for ${stock.name}`);
            continue;
          }
        }

        const count = await fetchStockPrices(stock);
        if (count > 0) updatedStocks++;
      } catch (err) {
        errors.push(`Error updating ${stock.name}: ${err.message}`);
      }
    }

    // Update manual / other-broker holdings
    const manualHoldings = getManualHoldings(db);
    for (const manual of manualHoldings) {
      try {
        if (!manual.yahoo_ticker) {
          errors.push(`No ticker for ${manual.display_name}`);
          continue;
        }
        const count = await fetchManualHoldingPrices(manual);
        if (count > 0) updatedManual++;
      } catch (err) {
        errors.push(`Error updating ${manual.display_name}: ${err.message}`);
      }
    }

    // Update indices
    const indices = db.prepare('SELECT * FROM indices').all();
    for (const index of indices) {
      const count = await fetchIndexPrices(index.symbol, index.id, '7d');
      if (count > 0) updatedIndices++;
    }

    const message = `Updated ${updatedStocks} stocks, ${updatedManual} manual holdings and ${updatedIndices} indices using yahoo`;
    res.json({
      success: true, message,
      stocks_updated: updatedStocks,
      manual_updated: updatedManual,
      indices_updated: updatedIndices,
      errors,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: `Error updating market data: ${err.message}` });
  }
});

// ─── Portfolio performance ───────────────────────────────────────────
computed('/api/portfolio-performance', () => {
  const db = getDb();
  const stocks = db.prepare('SELECT * FROM stocks').all();
  const allTrans = db.prepare('SELECT * FROM transactions ORDER BY date').all();
  const allPrices = db.prepare('SELECT * FROM stock_prices ORDER BY date').all();

  const transByStock = {};
  const holdingsByStock = {};
  for (const t of allTrans) {
    (transByStock[t.stock_id] = transByStock[t.stock_id] || []).push(t);
    holdingsByStock[t.stock_id] = (holdingsByStock[t.stock_id] || 0) + t.quantity;
  }

  const pricesByStock = {};
  for (const p of allPrices) {
    (pricesByStock[p.stock_id] = pricesByStock[p.stock_id] || []).push(p);
  }

  const portfolioData = [];
  for (const stock of stocks) {
    const totalQty = holdingsByStock[stock.id] || 0;
    if (totalQty <= 0) continue;

    const trans = transByStock[stock.id] || [];
    const buys = trans.filter((t) => t.quantity > 0);
    if (!buys.length) continue;

    const totalSpent = buys.reduce((s, t) => s + Math.abs(t.total_eur), 0);
    const totalSharesBought = buys.reduce((s, t) => s + t.quantity, 0);
    if (!totalSharesBought) continue;

    const avgCost = totalSpent / totalSharesBought;
    const prices = pricesByStock[stock.id] || [];
    if (!prices.length) continue;

    const performance = prices.filter((p) => p.close != null).map((p) => ({
      date: p.date,
      return: ((p.close - avgCost) / avgCost) * 100,
    }));

    portfolioData.push({
      stock_id: stock.id, name: stock.name, symbol: stock.symbol,
      currency: stock.currency, shares: totalQty, performance,
    });
  }

  return { stocks: portfolioData };
});

// ─── Per-holding / per-purchase performance ──────────────────────────
computed('/api/performance', (req) => {
  const db = getDb();
  const includeManual = includeOtherBrokers(req);
  const { globalRates, historicalRates } = loadExchangeRates(db);
  const holdings = [];

  const stocks = db.prepare(`
    SELECT s.*, SUM(t.quantity) as total_qty
    FROM stocks s JOIN transactions t ON s.id = t.stock_id
    GROUP BY s.id
  `).all();

  if (stocks.length) {
    for (const stock of stocks) {
      const trans = db.prepare('SELECT * FROM transactions WHERE stock_id = ? ORDER BY date, time, id').all(stock.id);
      const { remaining, realized } = splitLotsFromTransactions(trans);
      const latest = getStockLatestClose(db, stock.id);
      const currency = latest?.currency || stock.currency || 'EUR';
      const latestDay = latest ? (latest.date || '').split('T')[0] : null;
      const rate = getRateOnDate(currency, latestDay || '9999-12-31', globalRates, historicalRates);
      const shared = {
        id: stock.id,
        is_manual: false,
        broker: brokerOfStock(db, stock),
        name: stock.name,
        symbol: stock.symbol,
        yahoo_ticker: stock.yahoo_ticker,
        exchange: stock.exchange,
        currency,
      };

      if (remaining.length) {
        const openLots = decorateLots(remaining, {
          holdingKeyPrefix: `s-${stock.id}`,
          price: latest?.close ?? null,
          rate,
        });
        holdings.push(summarizeLots(openLots, {
          ...shared,
          key: `s-${stock.id}`,
          open: true,
          kind: isTrackerName(stock.name) ? 'tracker' : 'stock',
          latest_price: latest?.close ?? null,
        }));
      }

      if (realized.length) {
        const soldLots = decorateLots(realized, {
          holdingKeyPrefix: `s-${stock.id}-sold`,
          price: null,
          rate,
        });
        holdings.push(summarizeLots(soldLots, {
          ...shared,
          key: `s-${stock.id}-sold`,
          open: false,
          kind: 'closed',
          latest_price: null,
        }));
      }
    }
  }

  if (includeManual) {
    for (const manual of enrichManualHoldings(db)) {
      const date = (manual.purchase_date || '').split('T')[0] || null;
      const rate = (manual.total_value_eur != null && manual.latest_price && manual.shares)
        ? (manual.total_value_eur / (manual.latest_price * manual.shares))
        : 1;
      // Manual holdings only store a EUR cost basis; express the buy price in
      // the quote currency so it is comparable with the live price.
      const rawLots = [{
        transaction_id: `manual-${manual.id}`,
        date,
        original_qty: manual.shares,
        remaining_qty: manual.shares,
        buy_price: manual.shares ? (manual.cost_basis_eur || 0) / (manual.shares * rate) : null,
        currency: manual.currency || 'EUR',
        cost_eur: manual.cost_basis_eur || 0,
        purchase_value_eur: manual.cost_basis_eur || 0,
        costs_eur: 0,
      }];
      const lots = decorateLots(rawLots, {
        holdingKeyPrefix: `m-${manual.id}`,
        price: manual.latest_price,
        rate,
      });
      holdings.push(summarizeLots(lots, {
        id: manual.id,
        key: `m-${manual.id}`,
        is_manual: true,
        open: true,
        kind: 'manual',
        name: manual.name,
        symbol: manual.symbol,
        yahoo_ticker: manual.yahoo_ticker,
        exchange: manual.broker || manual.exchange,
        currency: manual.currency,
        latest_price: manual.latest_price,
        purchase_date: date,
      }));
    }
  }

  holdings.sort((a, b) => (b.gain_pct ?? -Infinity) - (a.gain_pct ?? -Infinity));
  return { holdings };
});

// ─── Capital gains tax (Belgian meerwaardebelasting) ─────────────────
// 10% on realised gains from 1 Jan 2026. Holdings bought before then take
// their value on the fiscal photo date as acquisition value; until the end
// of 2030 a higher, provable purchase price may be used instead, which can
// reduce a gain to zero but never create a loss. Gains are gross: costs and
// TOB neither raise the basis nor lower the proceeds. Lots leave FIFO.
const CAPITAL_GAINS = {
  start: '2026-01-01',
  photoDate: '2025-12-31',
  rate: 0.10,
  exemption: 10000,
  exemptionCarryPerYear: 1000,
  exemptionMax: 15000,
  historicalUntilYear: 2030,
};

// A photo price is only trusted when it is from the last days of 2025.
const PHOTO_PRICE_MIN_DATE = '2025-12-15';

function photoPriceRow(db, table, idColumn, id) {
  const row = db.prepare(
    `SELECT close, currency, date FROM ${table}
     WHERE ${idColumn} = ? AND close IS NOT NULL AND date < ?
     ORDER BY date DESC
     LIMIT 1`
  ).get(id, endOfDay(CAPITAL_GAINS.photoDate));
  if (!row) return null;
  const day = (row.date || '').split('T')[0];
  return day >= PHOTO_PRICE_MIN_DATE ? { ...row, day } : null;
}

// Tax basis for `qty` shares of a lot sold for `proceeds` in `year`.
function capitalGainPiece(lot, qty, proceeds, year) {
  const historical = lot.costPerShare * qty;
  const piece = {
    acquired: lot.date,
    qty: roundQty(qty),
    proceeds_eur: round2(proceeds),
    historical_basis_eur: round2(historical),
    photo_basis_eur: null,
  };
  if (lot.date >= CAPITAL_GAINS.start) {
    return { ...piece, basis_eur: round2(historical), method: 'purchase', gain_eur: round2(proceeds - historical) };
  }
  if (lot.photoPerShare == null) {
    return { ...piece, basis_eur: round2(historical), method: 'no-photo', gain_eur: round2(proceeds - historical) };
  }
  const photo = lot.photoPerShare * qty;
  piece.photo_basis_eur = round2(photo);
  if (proceeds <= photo) {
    return { ...piece, basis_eur: round2(photo), method: 'photo', gain_eur: round2(proceeds - photo) };
  }
  if (historical > photo && year <= CAPITAL_GAINS.historicalUntilYear) {
    return { ...piece, basis_eur: round2(historical), method: 'historical', gain_eur: round2(Math.max(0, proceeds - historical)) };
  }
  return { ...piece, basis_eur: round2(photo), method: 'photo', gain_eur: round2(proceeds - photo) };
}

function sumPieces(pieces) {
  const sum = (key) => round2(pieces.reduce((s, p) => s + (p[key] || 0), 0));
  return { proceeds_eur: sum('proceeds_eur'), basis_eur: sum('basis_eur'), gain_eur: sum('gain_eur') };
}

// `until` (YYYY-MM-DD) stops the books at that close: the sales up to then
// and the lots still open, oldest first, as they stood that day.
function computeCapitalGains(db, { until = null } = {}) {
  const { globalRates, historicalRates } = loadExchangeRates(db);
  const allTransactions = db.prepare('SELECT * FROM transactions').all()
    .filter((t) => !until || (t.date || '').slice(0, 10) <= until);
  const rateFor = buildStockRateResolver(allTransactions, globalRates, historicalRates);
  const sales = [];
  const positions = [];
  const warnings = [];

  const stocks = db.prepare('SELECT * FROM stocks WHERE id IN (SELECT DISTINCT stock_id FROM transactions)').all();
  for (const stock of stocks) {
    const trans = sortTransactions(allTransactions.filter((t) => t.stock_id === stock.id));
    const photo = photoPriceRow(db, 'stock_prices', 'stock_id', stock.id);
    const photoPerShare = photo
      ? photo.close * rateFor(stock.id, photo.currency || stock.currency, photo.day)
      : null;
    const lots = [];

    for (const t of trans) {
      const qty = Number(t.quantity) || 0;
      const day = (t.date || '').split('T')[0];
      const gross = Math.abs(Number(t.value_eur) || 0) || Math.abs(Number(t.total_eur) || 0);
      if (qty > 0) {
        lots.push({ date: day, qty, costPerShare: gross / qty, photoPerShare: day < CAPITAL_GAINS.start ? photoPerShare : null });
        continue;
      }
      if (qty >= 0) continue;
      const sellQty = -qty;
      const year = Number(day.slice(0, 4));
      const taxed = day >= CAPITAL_GAINS.start;
      const pieces = [];
      let left = sellQty;
      for (const lot of lots) {
        if (left <= 1e-8) break;
        if (lot.qty <= 1e-8) continue;
        const take = Math.min(lot.qty, left);
        if (taxed) pieces.push(capitalGainPiece(lot, take, gross * (take / sellQty), year));
        lot.qty -= take;
        left -= take;
      }
      if (!taxed) continue;
      if (pieces.some((p) => p.method === 'no-photo')) {
        warnings.push(`${stock.name}: no price near ${CAPITAL_GAINS.photoDate}; the purchase price was used instead of the photo value.`);
      }
      sales.push({
        year,
        date: day,
        key: `s-${stock.id}`,
        name: stock.name,
        isin: stock.isin || null,
        symbol: stock.yahoo_ticker || stock.symbol,
        quantity: roundQty(sellQty),
        fees_eur: round2(Math.abs(Number(t.fees_eur) || 0)),
        price: t.price,
        currency: t.currency,
        ...sumPieces(pieces),
        pieces,
      });
    }

    const open = lots.filter((lot) => lot.qty > 1e-8);
    if (!open.length) continue;
    const latest = db.prepare(
      'SELECT close, currency, date FROM stock_prices WHERE stock_id = ? AND close IS NOT NULL AND date < ? ORDER BY date DESC LIMIT 1'
    ).get(stock.id, endOfDay(until || '9999-12-31'));
    const latestDay = latest ? (latest.date || '').split('T')[0] : null;
    positions.push({
      key: `s-${stock.id}`,
      is_manual: false,
      broker: brokerOfStock(db, stock),
      name: stock.name,
      isin: stock.isin || null,
      symbol: stock.yahoo_ticker || stock.symbol,
      shares: roundQty(open.reduce((s, lot) => s + lot.qty, 0)),
      price_eur: latest ? latest.close * rateFor(stock.id, latest.currency || stock.currency, latestDay) : null,
      price_date: latest?.date ?? null,
      photo_date: photo?.day ?? null,
      lots: open.map((lot) => ({
        acquired: lot.date,
        qty: roundQty(lot.qty),
        cost_per_share_eur: lot.costPerShare,
        photo_per_share_eur: lot.photoPerShare,
      })),
    });
  }

  // Other-broker holdings have no sale history; they are only offered to
  // the simulator as a single lot.
  for (const manual of until ? [] : enrichManualHoldings(db)) {
    if (!(manual.shares > 0)) continue;
    const acquired = (manual.purchase_date || '').split('T')[0] || null;
    const photo = photoPriceRow(db, 'manual_holding_prices', 'manual_holding_id', manual.id);
    const photoCurrency = photo?.currency || manual.currency || 'EUR';
    const beforeStart = !acquired || acquired < CAPITAL_GAINS.start;
    positions.push({
      key: `m-${manual.id}`,
      is_manual: true,
      name: manual.name,
      symbol: manual.symbol,
      broker: manual.broker,
      shares: manual.shares,
      price_eur: manual.total_value_eur != null ? manual.total_value_eur / manual.shares : null,
      price_date: manual.price_date,
      photo_date: photo?.day ?? null,
      lots: [{
        acquired: acquired || CAPITAL_GAINS.photoDate,
        qty: manual.shares,
        cost_per_share_eur: (manual.cost_basis_eur || 0) / manual.shares,
        photo_per_share_eur: beforeStart && photo
          ? photo.close * getRateOnDate(photoCurrency, photo.day, globalRates, historicalRates)
          : null,
      }],
    });
  }

  sales.sort((a, b) => b.date.localeCompare(a.date));
  positions.sort((a, b) => (b.shares * (b.price_eur || 0)) - (a.shares * (a.price_eur || 0)));
  return { rules: CAPITAL_GAINS, sales, positions, warnings: [...new Set(warnings)] };
}

computed('/api/capital-gains', (req) => {
  const until = /^\d{4}-\d{2}-\d{2}$/.test(req.query.until || '') ? req.query.until : null;
  return computeCapitalGains(getDb(), { until });
}, (res, err) => {
  console.error('Capital gains failed', err);
  res.status(500).json({ error: err.message });
});

computed('/api/stock/:stockId/lot-chart', (req) => {
  const db = getDb();
  const qty = Number(req.query.qty);
  const from = String(req.query.from || '').slice(0, 10);
  if (!from || !Number.isFinite(qty) || qty <= 0) {
    return refuse(400, { error: 'qty and from required' });
  }

  const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(req.params.stockId);
  if (!stock) return refuse(404, { error: 'Stock not found' });

  const to = String(req.query.to || '').slice(0, 10);
  const prices = (pricesOf(db, 'stock').get(stock.id) || []).filter((p) => p.day >= from && (!to || p.day <= to));

  const { globalRates, historicalRates } = loadExchangeRates(db);
  const dates = [];
  const values = [];
  for (const p of latestPricesByDay(prices)) {
    const day = (p.date || '').split('T')[0];
    const rate = getRateOnDate(p.currency || stock.currency || 'EUR', day, globalRates, historicalRates);
    dates.push(day);
    values.push(round2(qty * p.close * rate));
  }

  return downsampleSeries(dates, values);
});

computed('/api/manual-holdings/:id/lot-chart', (req) => {
  const db = getDb();
  const qty = Number(req.query.qty);
  const from = String(req.query.from || '').slice(0, 10);
  if (!from || !Number.isFinite(qty) || qty <= 0) {
    return refuse(400, { error: 'qty and from required' });
  }

  const holding = db.prepare('SELECT * FROM manual_holdings WHERE id = ?').get(req.params.id);
  if (!holding) return refuse(404, { error: 'Holding not found' });

  const prices = (pricesOf(db, 'manual').get(holding.id) || []).filter((p) => p.day >= from);

  const { globalRates, historicalRates } = loadExchangeRates(db);
  const dates = [];
  const values = [];
  for (const p of latestPricesByDay(prices)) {
    const day = (p.date || '').split('T')[0];
    const rate = getRateOnDate(p.currency || holding.currency || 'EUR', day, globalRates, historicalRates);
    dates.push(day);
    values.push(round2(qty * p.close * rate));
  }

  return downsampleSeries(dates, values);
});

computed('/api/stock/:stockId/position-chart', (req) => {
  const db = getDb();
  const stock = db.prepare('SELECT * FROM stocks WHERE id = ?').get(req.params.stockId);
  if (!stock) return refuse(404, { error: 'Stock not found' });

  const prices = pricesOf(db, 'stock').get(stock.id);
  const transactions = db.prepare('SELECT * FROM transactions WHERE stock_id = ?').all(stock.id);
  const mode = ['open', 'sold'].includes(req.query.mode) ? req.query.mode : 'all';
  const scopedTransactions = scopedPositionTransactions(transactions, mode);
  const { globalRates, historicalRates } = loadExchangeRates(db);

  return buildPositionChartSeries(prices, scopedTransactions, (p, day) => (
    getRateOnDate(p.currency || stock.currency || 'EUR', day, globalRates, historicalRates)
  ));
});

computed('/api/manual-holdings/:id/position-chart', (req) => {
  const db = getDb();
  const holding = db.prepare('SELECT * FROM manual_holdings WHERE id = ?').get(req.params.id);
  if (!holding) return refuse(404, { error: 'Holding not found' });

  const prices = pricesOf(db, 'manual').get(holding.id);
  const from = (holding.purchase_date || '').split('T')[0];
  const qty = Number(holding.quantity) || 0;
  const cost = Number(holding.cost_basis_eur) || 0;
  const synthetic = from && qty
    ? [{ id: 0, date: from, time: '', quantity: qty, total_eur: cost }]
    : [];
  const { globalRates, historicalRates } = loadExchangeRates(db);

  return buildPositionChartSeries(prices, synthetic, (p, day) => (
    getRateOnDate(p.currency || holding.currency || 'EUR', day, globalRates, historicalRates)
  ));
});

// ─── Cash movements ──────────────────────────────────────────────────
computed('/api/cash-movements', () => {
  const db = getDb();
  const movements = db.prepare('SELECT * FROM cash_movements ORDER BY date DESC').all();

  const totalDeposits = movements
    .filter((m) => m.type === 'deposit')
    .reduce((s, m) => s + m.amount, 0);
  const totalWithdrawals = movements
    .filter((m) => m.type === 'withdrawal')
    .reduce((s, m) => s + Math.abs(m.amount), 0);

  return {
    movements: movements.map((m) => ({
      id: m.id,
      date: m.date,
      time: m.time,
      value_date: m.value_date,
      description: m.description,
      currency: m.currency,
      amount: m.amount,
      balance: m.balance,
      type: m.type,
    })),
    summary: {
      total_deposits: Math.round(totalDeposits * 100) / 100,
      total_withdrawals: Math.round(totalWithdrawals * 100) / 100,
      net_deposits: Math.round((totalDeposits - totalWithdrawals) * 100) / 100,
      count: movements.length,
    },
  };
});

// ─── Upload account statement ────────────────────────────────────────
app.post('/api/upload-account', uploadFile, (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

    const filename = req.file.originalname.toLowerCase();
    if (!filename.match(/\.xlsx?$/)) {
      return res.status(400).json({ success: false, message: 'Please upload an Excel file (.xlsx or .xls)' });
    }

    const { newMovements, errors } = processAccountFile(req.file.buffer);

    let message = `Imported ${newMovements} new cash movements`;
    if (errors.length > 0) message += ` (${errors.length} errors)`;

    res.json({ success: true, message, newMovements, errors });
  } catch (err) {
    console.error('Account upload error:', err);
    res.status(500).json({ success: false, message: `Error processing file: ${err.message}` });
  }
});

// ─── Purge database ──────────────────────────────────────────────────
app.post('/api/purge-database', (_req, res) => {
  try {
    const db = getDb();
    const stockCount = db.prepare('SELECT COUNT(*) as c FROM stocks').get().c;
    const transCount = db.prepare('SELECT COUNT(*) as c FROM transactions').get().c;
    const priceCount = db.prepare('SELECT COUNT(*) as c FROM stock_prices').get().c;
    const indexCount = db.prepare('SELECT COUNT(*) as c FROM indices').get().c;
    const indexPriceCount = db.prepare('SELECT COUNT(*) as c FROM index_prices').get().c;
    const cashMovementCount = db.prepare('SELECT COUNT(*) as c FROM cash_movements').get().c;
    const manualCount = db.prepare('SELECT COUNT(*) as c FROM manual_holdings').get().c;
    const manualPriceCount = db.prepare('SELECT COUNT(*) as c FROM manual_holding_prices').get().c;

    db.prepare('DELETE FROM stock_prices').run();
    db.prepare('DELETE FROM transactions').run();
    db.prepare('DELETE FROM import_batches').run();
    db.prepare('DELETE FROM stocks').run();
    db.prepare('DELETE FROM index_prices').run();
    db.prepare('DELETE FROM indices').run();
    db.prepare('DELETE FROM cash_movements').run();
    db.prepare('DELETE FROM manual_holding_prices').run();
    db.prepare('DELETE FROM manual_holdings').run();

    res.json({
      success: true,
      message: 'Database purged successfully',
      deleted: {
        stocks: stockCount, transactions: transCount, stock_prices: priceCount,
        indices: indexCount, index_prices: indexPriceCount, cash_movements: cashMovementCount,
        manual_holdings: manualCount, manual_holding_prices: manualPriceCount,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: `Error purging database: ${err.message}` });
  }
});

// ─── Time Travel ─────────────────────────────────────────────────────
computed('/api/time-travel', (req) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return refuse(400, { error: 'Invalid date. Use YYYY-MM-DD format.' });
  }
  // Optional baseline for period change: holdings are compared with their value
  // at the close of `from`, net of buys and sells in between.
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') && req.query.from < date
    ? req.query.from
    : null;

  const db = getDb();
  const includeManual = includeOtherBrokers(req);

  const allTransactions = allTransactionsOf(db);
  const transactions = allTransactions.filter((t) => (t.date || '').split('T')[0] <= date);

  const holdingsMap = {};
  const transByStock = {};
  const soldInPeriod = new Set();
  for (const t of transactions) {
    holdingsMap[t.stock_id] = (holdingsMap[t.stock_id] || 0) + t.quantity;
    (transByStock[t.stock_id] = transByStock[t.stock_id] || []).push(t);
    if (from && t.quantity < 0 && (t.date || '').split('T')[0] > from) soldInPeriod.add(t.stock_id);
  }

  // Positions closed inside the period still carry a result for it, so they
  // stay in the list (as sold) until the window moves past their last sale.
  const activeStockIds = Object.entries(holdingsMap)
    .filter(([id, qty]) => qty > 1e-8 || soldInPeriod.has(Number(id)))
    .map(([id]) => Number(id));

  const manualHoldings = includeManual
    ? db.prepare('SELECT * FROM manual_holdings WHERE purchase_date <= ?').all(date)
    : [];

  if (!activeStockIds.length && !manualHoldings.length) {
    return {
      date,
      from,
      total_value_eur: 0,
      daily_change_eur: 0,
      daily_change_pct: 0,
      holdings: [],
    };
  }

  const { globalRates, historicalRates } = loadExchangeRates(db);
  const getRate = (currency, targetDate) => getRateOnDate(currency, targetDate, globalRates, historicalRates);
  const stockRate = answers.memo(db, 'stock-rates', () => (
    buildStockRateResolver(allTransactions, globalRates, historicalRates)
  ));

  const periodChange = (valueEur, fromValueEur, flowEur) => {
    if (!from || valueEur == null || fromValueEur == null) return { eur: null, pct: null, base: null };
    const gain = valueEur - fromValueEur - flowEur;
    const base = fromValueEur + Math.max(0, flowEur);
    return { eur: round2(gain), pct: base > 0 ? round2((gain / base) * 100) : null, base: round2(base) };
  };
  const pctOf = (gain, base) => (base > 0 ? round2((gain / base) * 100) : null);

  // As in lastSessionDay, on the day that is asked.
  const session = [
    ...activeStockIds.filter((id) => holdingsMap[id] > 1e-8).map((id) => getStockPriceOnDate(db, id, date)),
    ...manualHoldings.map((m) => getManualHoldingPriceOnDate(db, m.id, date)),
  ].map(priceDayOf).reduce((last, day) => (day > last ? day : last), '');

  const holdingsList = [];
  let totalValueEur = 0;
  let totalDailyChangeEur = 0;
  let totalPrevValueEur = 0;

  for (const stockId of activeStockIds) {
    const stock = statement(db, 'SELECT * FROM stocks WHERE id = ?').get(stockId);
    if (!stock) continue;

    const qty = Math.max(0, holdingsMap[stockId]);
    const priceRow = getStockPriceOnDate(db, stockId, date);

    let prevPriceRow = null;
    if (priceRow) {
      const priceDay = (priceRow.date || '').split('T')[0];
      prevPriceRow = priceDay < session ? priceRow : getStockPrevDayPrice(db, stockId, priceDay);
    }

    const price = priceRow?.close ?? null;
    const prevPrice = prevPriceRow?.close ?? null;
    const currency = priceRow?.currency || stock.currency;
    const rate = stockRate(stockId, currency, date);

    const totalValue = price != null ? price * qty : null;
    const totalValueInEur = totalValue != null ? totalValue * rate : null;

    let dailyChange = null;
    let dailyChangePct = null;
    if (price != null && prevPrice != null && prevPrice > 0) {
      dailyChange = (price - prevPrice) * qty * rate;
      dailyChangePct = ((price - prevPrice) / prevPrice) * 100;
    }

    // The shares still held are measured against their value at `from` (or
    // their cost when bought later); shares sold inside the period count as
    // realised against that same basis, FIFO, like the Performance tab.
    let open = { eur: null, pct: null, base: null };
    let sold = null;
    let priceChangePct = null;
    if (from) {
      const fromRow = getStockPriceOnDate(db, stockId, from);
      const fromShareEur = fromRow?.close != null
        ? fromRow.close * stockRate(stockId, fromRow.currency || currency, from)
        : null;
      const split = periodLotSplit(transByStock[stockId], from, fromShareEur);
      if (split) {
        if (totalValueInEur != null && qty > 0) {
          open = { eur: round2(totalValueInEur - split.openBasis), pct: pctOf(totalValueInEur - split.openBasis, split.openBasis), base: round2(split.openBasis) };
        }
        if (split.soldQty > 0) {
          sold = {
            qty: roundQty(split.soldQty),
            proceeds_eur: round2(split.proceeds),
            eur: round2(split.proceeds - split.soldBasis),
            pct: pctOf(split.proceeds - split.soldBasis, split.soldBasis),
            base_eur: round2(split.soldBasis),
          };
        }
      }
      // What the instrument itself did, in its own currency.
      if (fromRow?.close > 0 && price != null && (fromRow.currency || currency) === currency) {
        priceChangePct = round2(((price - fromRow.close) / fromRow.close) * 100);
      }
    }
    if (qty <= 0 && !sold) continue;

    if (totalValueInEur != null) totalValueEur += totalValueInEur;
    if (dailyChange != null) {
      totalDailyChangeEur += dailyChange;
      totalPrevValueEur += totalValueInEur - dailyChange;
    } else if (totalValueInEur != null) {
      totalPrevValueEur += totalValueInEur;
    }

    holdingsList.push({
      id: stock.id,
      is_manual: false,
      broker: brokerOfStock(db, stock),
      name: stock.name,
      symbol: stock.symbol,
      isin: stock.isin,
      exchange: stock.exchange,
      currency,
      shares: qty,
      price,
      price_date: priceRow?.date ?? null,
      total_value: totalValue != null ? round2(totalValue) : null,
      total_value_eur: totalValueInEur != null ? round2(totalValueInEur) : null,
      daily_change_eur: dailyChange != null ? round2(dailyChange) : null,
      daily_change_pct: dailyChangePct != null ? round2(dailyChangePct) : null,
      closed: qty <= 0,
      period_change_eur: open.eur,
      period_change_pct: open.pct,
      period_base_eur: open.base,
      period_sold: sold,
      price_change_pct: priceChangePct,
      kind: isTrackerName(stock.name) ? 'tracker' : 'stock',
    });
  }

  for (const m of manualHoldings) {
    const priceRow = getManualHoldingPriceOnDate(db, m.id, date);

    let prevPriceRow = null;
    if (priceRow) {
      const priceDay = (priceRow.date || '').split('T')[0];
      prevPriceRow = priceDay < session ? priceRow : getManualHoldingPrevDayPrice(db, m.id, priceDay);
    }

    const price = priceRow?.close ?? null;
    const prevPrice = prevPriceRow?.close ?? null;
    const currency = priceRow?.currency || m.currency || 'EUR';
    const rate = getRate(currency, date);

    const totalValue = price != null ? price * m.quantity : null;
    const totalValueInEur = totalValue != null ? totalValue * rate : null;

    let dailyChange = null;
    let dailyChangePct = null;
    if (price != null && prevPrice != null && prevPrice > 0) {
      dailyChange = (price - prevPrice) * m.quantity * rate;
      dailyChangePct = ((price - prevPrice) / prevPrice) * 100;
    }

    let fromValueEur = null;
    let flow = 0;
    let priceChangePct = null;
    if (from) {
      const purchaseDay = (m.purchase_date || '').split('T')[0];
      const fromRow = getManualHoldingPriceOnDate(db, m.id, from);
      if (purchaseDay > from) {
        fromValueEur = 0;
        flow = m.cost_basis_eur || 0;
      } else {
        fromValueEur = fromRow?.close != null
          ? m.quantity * fromRow.close * getRate(fromRow.currency || currency, from)
          : null;
      }
      if (fromRow?.close > 0 && price != null && (fromRow.currency || currency) === currency) {
        priceChangePct = round2(((price - fromRow.close) / fromRow.close) * 100);
      }
    }
    const period = periodChange(totalValueInEur, fromValueEur, flow);

    if (totalValueInEur != null) totalValueEur += totalValueInEur;
    if (dailyChange != null) {
      totalDailyChangeEur += dailyChange;
      totalPrevValueEur += totalValueInEur - dailyChange;
    } else if (totalValueInEur != null) {
      totalPrevValueEur += totalValueInEur;
    }

    holdingsList.push({
      id: m.id,
      is_manual: true,
      name: m.display_name,
      symbol: m.yahoo_ticker,
      isin: null,
      exchange: m.broker || 'Other',
      currency,
      shares: m.quantity,
      price,
      price_date: priceRow?.date ?? null,
      total_value: totalValue != null ? round2(totalValue) : null,
      total_value_eur: totalValueInEur != null ? round2(totalValueInEur) : null,
      daily_change_eur: dailyChange != null ? round2(dailyChange) : null,
      daily_change_pct: dailyChangePct != null ? round2(dailyChangePct) : null,
      closed: false,
      period_change_eur: period.eur,
      period_change_pct: period.pct,
      period_base_eur: period.base,
      period_sold: null,
      price_change_pct: priceChangePct,
      kind: 'manual',
    });
  }

  holdingsList.sort((a, b) => (b.total_value_eur || 0) - (a.total_value_eur || 0));

  return {
    date,
    from,
    total_value_eur: round2(totalValueEur),
    daily_change_eur: totalPrevValueEur > 0 ? round2(totalDailyChangeEur) : 0,
    daily_change_pct: totalPrevValueEur > 0 ? round2((totalDailyChangeEur / totalPrevValueEur) * 100) : 0,
    holdings: holdingsList,
  };
});

// ─── Time Travel date range ─────────────────────────────────────────
computed('/api/time-travel/range', () => {
  const db = getDb();
  const earliest = db.prepare('SELECT MIN(date) as min_date FROM transactions').get();
  const latest = db.prepare('SELECT MAX(date) as max_date FROM stock_prices').get();
  return {
    min_date: earliest?.min_date?.split('T')[0] || null,
    max_date: latest?.max_date?.split('T')[0] || null,
  };
});

// ─── Several answers at once ─────────────────────────────────────────
// Opening the app needs a dozen answers. One request brings them all, each
// under the address it also has on its own, so a phone pays for one round
// trip instead of three in a row.
const MAX_SPANS = 40;
const SPAN = /^(\d{4}-\d{2}-\d{2})(?::(\d{4}-\d{2}-\d{2}))?$/;

const brokersQuery = (req) => ({ includeOtherBrokers: includeOtherBrokers(req) ? '1' : '0' });

// Joins finished answers without parsing them: { key: answer, … }.
function joinAnswers(entries) {
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${entry.body.plain}`).join(',')}}`;
}

function snapshotAnswers(req, spans) {
  const wanted = [...new Set(String(spans || '').split(','))].filter((span) => SPAN.test(span)).slice(0, MAX_SPANS);
  return wanted.map((span) => {
    const [, date, from] = span.match(SPAN);
    return [span, answerOf('/api/time-travel', { query: { date, ...(from ? { from } : {}), ...brokersQuery(req) } })];
  });
}

function bundleFor(req) {
  const brokers = brokersQuery(req);
  const build = appBuild();
  const parts = [];
  for (const [route, query] of [
    ['/api/exchange-rates'],
    ['/api/portfolio-valuation-history', brokers],
    ['/api/holdings', brokers],
    ['/api/manual-holdings'],
    ['/api/performance', brokers],
    ['/api/capital-gains'],
    ['/api/plan', brokers],
    ['/api/gmail/status'],
    ['/api/saxo/status'],
  ]) {
    // One part that fails leaves the others standing.
    try {
      const entry = answerOf(route, { query });
      if (entry.status === 200) parts.push([route, entry]);
    } catch (err) {
      console.error(`[Bundle] ${route} failed:`, err.message);
    }
  }
  const version = crypto.createHash('sha1')
    .update([build, brokers.includeOtherBrokers, ...parts.map(([route, entry]) => `${route}=${entry.body.version}`)].join('|'))
    .digest('base64url').slice(0, 20);
  return { version, build, brokers, parts };
}

function bundleJson(req, { version, build, brokers, parts }) {
  return `{"version":${JSON.stringify(version)},"build":${JSON.stringify(build)},`
    + `"other_brokers":${brokers.includeOtherBrokers === '1'},"parts":${joinAnswers(parts)},`
    + `"snapshots":${joinAnswers(snapshotAnswers(req, req.query.spans))}}`;
}

// Two of these can be on their way at once, one with new prices: this tells
// the app which one is newer (applyBundle in js/08-data.js).
const markTime = (res) => res.set('X-Answer-Time', String(Date.now()));

app.get('/api/bootstrap', (req, res, next) => {
  try {
    markTime(res);
    const bundle = bundleFor(req);
    const key = `bundle|${bundle.version}|${req.query.spans || ''}`;
    answers.send(req, res, answers.answer(key, () => bundleJson(req, bundle), { asText: true }));
  } catch (err) {
    next(err);
  }
});

// The positions on several days, or over several periods: ?spans=day:from,…
app.get('/api/time-travel/batch', (req, res, next) => {
  try {
    const key = `snapshots|${includeOtherBrokers(req)}|${req.query.spans || ''}`;
    answers.send(req, res, answers.answer(key, () => `{"snapshots":${joinAnswers(snapshotAnswers(req, req.query.spans))}}`, { asText: true }));
  } catch (err) {
    next(err);
  }
});

// ─── Start ───────────────────────────────────────────────────────────
initDb();
app.listen(config.PORT, config.HOST, () => {
  console.log(`DEGIRO Portfolio running on http://${config.HOST}:${config.PORT}`);
  startHourlyLiveRefreshJob();
  // Loaded now rather than while the first visitor waits for prices.
  getYahoo().catch((err) => console.error('[Yahoo] Could not load:', err.message));
  setInterval(saxoJob, SAXO_KEEPALIVE_MS).unref();
  setTimeout(saxoJob, 5000).unref();
  notifierLib.createNotifier({
    getDb,
    push,
    computeHistory: () => computeValuationHistory(config.INCLUDE_OTHER_BROKERS_DEFAULT),
    readPlan,
    scanMailbox: () => (gmail.getStatus().connected ? scanMailboxFills() : null),
    runEach: forEachDatabase,
  }).start();
});
