/**
 * Saxo OpenAPI → portfolio: trades and deposits from /hist/v1/transactions.
 *
 * Like the PDF report, nothing goes in unless it adds up. Each transaction
 * must take the cash from its "before" to its "after" balance, and the
 * shares per fund (what is stored plus what is new) must equal what Saxo
 * holds now. Anything else Saxo books (dividends, interest, fees) is listed
 * as skipped. Today's trades are not booked yet: they come in with the
 * costs on their position and get Saxo's booked amounts on a later sync.
 */
const { getDb } = require('./database');
const { col } = require('./config');
const { isinFor, KNOWN_INSTRUMENTS } = require('./saxo');

// Saxo symbols end in the exchange's MIC: IMIE:xpar is IMIE.PA at Yahoo.
const MIC_SUFFIX = {
  xpar: '.PA', xams: '.AS', xbru: '.BR', xlis: '.LS', xetr: '.DE', xfra: '.F', xmil: '.MI',
  xmad: '.MC', xswx: '.SW', xvtx: '.SW', xlon: '.L', xwbo: '.VI', xhel: '.HE', xsto: '.ST',
  xcse: '.CO', xosl: '.OL', xdub: '.IR', xnas: '', xnys: '', arcx: '', bats: '', xase: '',
  xtse: '.TO', xasx: '.AX', xhkg: '.HK',
};
const HISTORY_FROM_YEAR = 2015;
const RECENT_DAYS = 45;
const ASSET_TYPES = 'Stock,Etf,Etc,Etn,Fund,MutualFund';

function round2(n) {
  return Math.round(n * 100) / 100;
}

function yahooFromSymbol(symbol) {
  const m = String(symbol || '').match(/^([^:]+):([a-z0-9]+)$/i);
  if (!m || !(m[2].toLowerCase() in MIC_SUFFIX)) return null;
  return `${m[1].toUpperCase().replace(/_/g, '-')}${MIC_SUFFIX[m[2].toLowerCase()]}`;
}

// "2026-12-10T08:31:05Z" → "2026-12-10T09:31:05", Brussels time like DEGIRO.
function brusselsTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

function isSell(event, trade = {}) {
  return /sell|sold/i.test(`${event || ''} ${trade.TradeEventType || ''}`) || Number(trade.TradedQuantity) < 0;
}

function instrumentOf(tx, trade) {
  const i = trade?.Instrument || tx.Instrument || {};
  return {
    uic: i.Uic ?? null,
    assetType: i.AssetType || null,
    symbol: i.Symbol || '',
    name: i.Description || i.Symbol || 'Saxo instrument',
    currency: (i.Currency || i.PriceCurrency || tx.Currency || 'EUR').toUpperCase(),
    isin: i.ISINCode || null,
  };
}

/**
 * Transactions → { fills, cash, skipped, waiting, problems }. Pure: the
 * instrument's ISIN is filled in later (see resolveIsins).
 *
 * Today's trades are not booked yet: no booked amount, no costs. A buy
 * still comes in, priced with the costs Saxo puts on its position
 * (openPositions: PositionId → { openPriceInclCosts, currency }), and
 * marked estimated; the booked version replaces those amounts later.
 */
function mapTransactions(transactions, { openPositions = new Map() } = {}) {
  const fills = [];
  const cash = [];
  const skipped = [];
  const waiting = [];
  const problems = [];

  for (const tx of transactions) {
    const type = String(tx.TransactionType || '');
    const booked = Number(tx.BookedAmount);
    const day = String(tx.Date || tx.ValueDate || '').slice(0, 10);

    // Saxo leaves Before and After at 0 on some booked rows (a deposit of
    // 500 reads 0 → 0): both zero means "not given", not a balance.
    const before = tx.Cash?.Before?.Balance;
    const after = tx.Cash?.After?.Balance;
    const given = before != null && after != null && !(before === 0 && after === 0);
    if (given && Number.isFinite(booked) && Math.abs(before + booked - after) > 0.011) {
      problems.push(`${day} ${tx.TransactionTypeDisplay || type}: ${before} + ${booked} is not ${after}`);
    }

    if (/^trade$/i.test(type)) {
      const trades = (tx.Trades || []).filter((t) => Number(t.TradedQuantity));
      const ids = trades.length && trades.every((t) => t.TradeId || tx.TradeId);
      const intraday = tx.IsIntradayData || !Number.isFinite(booked);
      const open = openPositions.get(String(tx.PositionId || ''));
      const euro = (instrumentOf(tx, trades[0]).currency === 'EUR') && (!open?.currency || open.currency === 'EUR');
      if (!ids || (intraday && !euro)) {
        for (const t of trades.length ? trades : [{}]) {
          const instrument = instrumentOf(tx, t);
          const qty = Math.abs(Number(t.TradedQuantity) || 0);
          waiting.push({ day, instrument, quantity: isSell(tx.Event, t) ? -qty : qty });
        }
        continue;
      }
      if (intraday) {
        for (const t of trades) {
          const instrument = instrumentOf(tx, t);
          const qty = Math.abs(Number(t.TradedQuantity));
          const quantity = isSell(tx.Event, t) ? -qty : qty;
          const price = Math.abs(Number(t.Price));
          const value = round2(-quantity * price);
          // One trade, one position: its open price includes the costs.
          const withCosts = quantity > 0 && trades.length === 1 && Number(open?.openPriceInclCosts) > 0;
          const total = withCosts ? round2(-quantity * open.openPriceInclCosts) : value;
          fills.push({
            tradeId: String(t.TradeId || tx.TradeId),
            date: brusselsTime(t.TradeExecutionTime) || `${day}T00:00:00`,
            instrument, quantity, price, value, total,
            fees: round2(total - value),
            exchangeRate: 1,
            estimated: true,
          });
        }
        continue;
      }
      // Partial fills share the booked amount by traded value.
      const weights = trades.map((t) => Math.abs(Number(t.TradedValue) || Number(t.TradedQuantity) * Number(t.Price)) || 1);
      const weightSum = weights.reduce((a, b) => a + b, 0);
      trades.forEach((t, n) => {
        const instrument = instrumentOf(tx, t);
        const qty = Math.abs(Number(t.TradedQuantity));
        const quantity = isSell(tx.Event, t) ? -qty : qty;
        const price = Math.abs(Number(t.Price));
        const total = round2(booked * (weights[n] / weightSum));
        const cost = Math.abs(Number(tx.TotalCost) || 0) * (weights[n] / weightSum);
        const eur = instrument.currency === 'EUR';
        // Costs make a buy dearer and a sale smaller: gross is net plus costs.
        // Saxo's TradedValue is the gross as booked (43 × 11.525 → -495.58,
        // where the product rounds to -495.57).
        const traded = Math.abs(Number(t.TradedValue));
        const gross = Number.isFinite(traded) && traded > 0 ? -Math.sign(quantity) * traded : -quantity * price;
        const value = eur ? round2(gross) : round2(total + cost);
        fills.push({
          tradeId: String(t.TradeId || tx.TradeId),
          date: brusselsTime(t.TradeExecutionTime) || `${day}T00:00:00`,
          instrument,
          quantity,
          price,
          value,
          total,
          fees: round2(total - value),
          exchangeRate: eur ? 1 : Math.abs((quantity * price) / (value || 1)),
        });
      });
      continue;
    }

    const transfer = /cash\s*transfer|deposit|withdraw/i.test(`${type} ${tx.Event || ''} ${tx.TransactionTypeDisplay || ''}`);
    // Today's deposit has only an IntradayAmount, which is its amount.
    const amount = Number.isFinite(booked) ? booked : Number(tx.IntradayAmount);
    if (transfer && Number.isFinite(amount) && amount !== 0) {
      cash.push({ date: day, description: amount < 0 ? 'Saxo opname' : 'Saxo storting', amount: round2(amount) });
      continue;
    }

    skipped.push({ date: day, type: tx.TransactionTypeDisplay || type, event: tx.EventDisplay || tx.Event || '', amount: booked });
  }

  return { fills, cash, skipped, waiting, problems };
}

function readJson(key, fallback) {
  const row = getDb().prepare('SELECT value FROM user_preferences WHERE key = ?').get(key);
  try { return row ? JSON.parse(row.value) : fallback; } catch { return fallback; }
}

function writeJson(key, value) {
  getDb().prepare(`
    INSERT INTO user_preferences (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(key, JSON.stringify(value));
}

function nameKey(name) {
  return `SAXO:${String(name).toLowerCase().replace(/\s+/g, ' ').trim()}`;
}

// A PDF import keys a fund it cannot name by its Saxo name. Once the API
// knows the ISIN, that position moves to it, so both count as one.
function adoptNamedStock(key, isin) {
  const db = getDb();
  const named = db.prepare('SELECT id FROM stocks WHERE isin = ?').get(key);
  if (!named) return;
  const real = db.prepare('SELECT id FROM stocks WHERE isin = ?').get(isin);
  db.transaction(() => {
    if (real) {
      db.prepare('UPDATE transactions SET stock_id = ? WHERE stock_id = ?').run(real.id, named.id);
      db.prepare('DELETE FROM stock_prices WHERE stock_id = ?').run(named.id);
      db.prepare('DELETE FROM stocks WHERE id = ?').run(named.id);
      // The Buy page's mix names positions by stock id.
      for (const key of ['plan_targets', 'plan_hold']) {
        const row = db.prepare('SELECT value FROM user_preferences WHERE key = ?').get(key);
        if (row?.value.includes(`"s-${named.id}"`)) {
          db.prepare('UPDATE user_preferences SET value = ? WHERE key = ?').run(row.value.split(`"s-${named.id}"`).join(`"s-${real.id}"`), key);
        }
      }
    } else {
      db.prepare('UPDATE stocks SET isin = ? WHERE id = ?').run(isin, named.id);
    }
  })();
}

/**
 * Uic → ISIN. Saxo sends ISINs only to some apps; otherwise a known name
 * gives it, or a Saxo search for an ISIN the portfolio already holds finds
 * the same Uic. Failing all that the fund is keyed by its Saxo name, the
 * way PDF imports are.
 */
async function resolveIsins(client, instruments) {
  const known = readJson('saxo_uic_isin', {});
  const probed = readJson('saxo_isin_uics', {});
  const missing = [];
  for (const i of instruments) {
    if (i.uic == null) continue;
    if (i.isin) known[i.uic] = i.isin;
    else if (!known[i.uic] && isinFor(i.name)) known[i.uic] = isinFor(i.name);
    else if (!known[i.uic]) missing.push(i);
  }
  if (missing.length) {
    // Funds already in the portfolio, then funds Saxo is known to name.
    const held = getDb().prepare("SELECT isin FROM stocks WHERE isin NOT LIKE 'SAXO:%'").all().map((r) => r.isin);
    for (const isin of new Set([...held, ...Object.values(KNOWN_INSTRUMENTS)])) {
      if (!missing.some((i) => !known[i.uic])) break;
      if (!probed[isin]) {
        try {
          const found = await client.get('/ref/v1/instruments', { Keywords: isin, AssetTypes: ASSET_TYPES });
          probed[isin] = (found?.Data || []).map((d) => d.Identifier);
        } catch {
          continue;
        }
      }
      for (const i of missing) if (!known[i.uic] && probed[isin].includes(i.uic)) known[i.uic] = isin;
    }
  }
  writeJson('saxo_uic_isin', known);
  writeJson('saxo_isin_uics', probed);
  for (const i of instruments) if (known[i.uic]) adoptNamedStock(nameKey(i.name), known[i.uic]);
  // One key per Uic, named after the first description seen (transactions
  // come first; a position may only know its Uic).
  const byName = {};
  for (const i of instruments) {
    if (i.uic != null && !byName[i.uic]) byName[i.uic] = nameKey(i.name);
  }
  return (i) => known[i.uic] || i.isin || isinFor(i.name) || byName[i.uic] || nameKey(i.name);
}

async function fetchTransactions(client, { from, to }) {
  const clientKey = client.storedTokens?.()?.client_key;
  const rows = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    const fromDate = year === Number(from.slice(0, 4)) ? from : `${year}-01-01`;
    const toDate = year === Number(to.slice(0, 4)) ? to : `${year}-12-31`;
    // eslint-disable-next-line no-await-in-loop
    rows.push(...await client.getAll('/hist/v1/transactions', { ClientKey: clientKey, FromDate: fromDate, ToDate: toDate }));
  }
  return rows;
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Stored Saxo fills that match a new one: the same trade ID, or a fill from
 * a PDF report on the same day with the same shares and price.
 */
function knownFill(db, claimed, fill, isin) {
  const id = `saxo:${fill.tradeId}`;
  const exact = db.prepare('SELECT id, total_eur FROM transactions WHERE transaction_id = ?').get(id);
  if (exact) return exact;
  const candidates = db.prepare(`
    SELECT t.id, t.price, t.total_eur FROM transactions t JOIN stocks s ON s.id = t.stock_id
    WHERE s.isin = ? AND substr(t.date, 1, 10) = ? AND t.quantity = ? AND t.transaction_id LIKE 'saxo:%'
  `).all(isin, fill.date.slice(0, 10), fill.quantity);
  const match = candidates.find((c) => !claimed.has(c.id) && Math.abs(c.price - fill.price) <= Math.max(0.0005, fill.price * 0.0005));
  if (!match) return null;
  claimed.add(match.id);
  return match;
}

function storedSaxoShares(db, isin) {
  return db.prepare(`
    SELECT COALESCE(SUM(t.quantity), 0) AS q FROM transactions t JOIN stocks s ON s.id = t.stock_id
    WHERE s.isin = ? AND t.transaction_id LIKE 'saxo:%'
  `).get(isin).q;
}

/**
 * Reads Saxo and works out what is new. Throws when the numbers do not add
 * up, so a sync never stores a wrong portfolio. Returns the canonical rows to
 * import plus what was skipped and what waits for tomorrow.
 */
async function planSaxoSync(client, { now = Date.now(), from = null } = {}) {
  const db = getDb();
  const last = readJson('saxo_last_sync', null);
  const start = from || (last?.ok_at ? isoDay(Date.parse(last.ok_at) - RECENT_DAYS * 86400000) : `${HISTORY_FROM_YEAR}-01-01`);
  const transactions = await fetchTransactions(client, { from: start, to: isoDay(now) });

  // Names come with DisplayAndFormat; without it the Uic is enough.
  const positions = await client.getAll('/port/v1/positions/me', { FieldGroups: 'PositionBase,DisplayAndFormat' })
    .catch((err) => (err.status === 400 ? client.getAll('/port/v1/positions/me') : Promise.reject(err)));
  const openPositions = new Map(positions.map((p) => [String(p.PositionId), {
    openPriceInclCosts: p.PositionBase?.OpenPriceIncludingCosts,
    currency: p.DisplayAndFormat?.Currency || null,
  }]));

  const mapped = mapTransactions(transactions, { openPositions });
  if (mapped.problems.length) {
    throw new Error(`Saxo transactions do not add up: ${mapped.problems.slice(0, 3).join('; ')}`);
  }

  const held = new Map();
  for (const p of positions) {
    const base = p.PositionBase || {};
    if (!base.Uic || !/stock|etf|etc|etn|fund/i.test(base.AssetType || '')) continue;
    const entry = held.get(base.Uic) || {
      uic: base.Uic, assetType: base.AssetType, name: p.DisplayAndFormat?.Description || String(base.Uic),
      symbol: p.DisplayAndFormat?.Symbol || '', currency: p.DisplayAndFormat?.Currency || 'EUR', isin: null, quantity: 0,
    };
    entry.quantity += Number(base.Amount) || 0;
    held.set(base.Uic, entry);
  }

  const instruments = [...mapped.fills.map((f) => f.instrument), ...mapped.waiting.filter((w) => w.instrument).map((w) => w.instrument), ...held.values()];
  const isinOf = await resolveIsins(client, instruments);

  const claimed = new Set();
  const fresh = [];
  // A fill stored the day it was made carries estimated costs: once Saxo
  // has booked it, its amounts take their place.
  const corrections = [];
  for (const f of mapped.fills) {
    const stored = knownFill(db, claimed, f, isinOf(f.instrument));
    if (!stored) fresh.push(f);
    else if (!f.estimated && Math.abs((stored.total_eur ?? 0) - f.total) > 0.005) {
      corrections.push({ id: stored.id, value: f.value, total: f.total, fees: f.fees });
    }
  }

  // Shares per fund: stored + new + waiting must be what Saxo holds.
  const expected = new Map();
  const nameOf = new Map();
  const add = (isin, qty, name) => {
    expected.set(isin, (expected.get(isin) ?? storedSaxoShares(db, isin)) + qty);
    if (name) nameOf.set(isin, name);
  };
  for (const f of fresh) add(isinOf(f.instrument), f.quantity, f.instrument.name);
  for (const w of mapped.waiting) if (w.instrument) add(isinOf(w.instrument), w.quantity, w.instrument.name);
  const holding = new Map();
  for (const h of held.values()) {
    const isin = isinOf(h);
    holding.set(isin, (holding.get(isin) || 0) + h.quantity);
    nameOf.set(isin, nameOf.get(isin) || h.name);
    if (!expected.has(isin)) add(isin, 0);
  }
  for (const row of db.prepare(`
    SELECT s.isin, s.name, SUM(t.quantity) AS q FROM transactions t JOIN stocks s ON s.id = t.stock_id
    WHERE t.transaction_id LIKE 'saxo:%' GROUP BY s.isin HAVING q != 0
  `).all()) {
    if (!expected.has(row.isin)) add(row.isin, 0, row.name);
  }
  const mismatches = [...expected].filter(([isin, q]) => Math.abs(q - (holding.get(isin) || 0)) > 1e-9);
  if (mismatches.length) {
    const text = mismatches.slice(0, 3).map(([isin, q]) => `${nameOf.get(isin) || isin}: history says ${q}, Saxo holds ${holding.get(isin) || 0}`);
    throw new Error(`Saxo positions do not match the trades: ${text.join('; ')}`);
  }

  const rows = fresh.map((f) => ({
    [col('date')]: f.date.slice(0, 10),
    [col('time')]: f.date.slice(11, 19),
    [col('product')]: f.instrument.name,
    [col('isin')]: isinOf(f.instrument),
    [col('exchange')]: 'Saxo',
    [col('venue')]: 'Saxo',
    [col('quantity')]: f.quantity,
    [col('price')]: f.price,
    [col('currency')]: f.instrument.currency,
    [col('value_eur')]: f.value,
    [col('total_eur')]: f.total,
    [col('fees_eur')]: f.fees,
    [col('exchange_rate')]: f.exchangeRate,
    [col('transaction_id')]: `saxo:${f.tradeId}`,
    yahoo_ticker_hint: yahooFromSymbol(f.instrument.symbol),
  }));

  return {
    rows,
    corrections,
    cash: mapped.cash,
    skipped: mapped.skipped,
    waiting: mapped.waiting,
    seen: mapped.fills.length,
    from: start,
  };
}

module.exports = { mapTransactions, planSaxoSync, resolveIsins, yahooFromSymbol, brusselsTime };

// ─── Running a sync ─────────────────────────────────────────────────────

function label(rows) {
  return rows.slice(0, 3).map((r) => `${r[col('quantity')] < 0 ? 'Sold' : 'Bought'} ${Math.abs(r[col('quantity')])} ${r[col('product')]}`).join(' · ')
    + (rows.length > 3 ? ` · +${rows.length - 3} more` : '');
}

/**
 * One sync: read, check, store. importBatch and addCash are the importers
 * (injected so this file needs no import cycle); fetchPrices loads prices for
 * new funds. The outcome is kept for Settings, a failure too.
 */
async function syncSaxo(client, { importBatch, addCash, fetchPrices = async () => 0, now = Date.now() } = {}) {
  const previous = readJson('saxo_last_sync', null);
  const at = new Date(now).toISOString();
  try {
    const plan = await planSaxoSync(client, { now });
    const imported = await importBatch(plan.rows, 'saxo');
    const fix = getDb().prepare('UPDATE transactions SET value_eur = ?, total_eur = ?, fees_eur = ? WHERE id = ?');
    getDb().transaction(() => plan.corrections.forEach((c) => fix.run(c.value, c.total, c.fees, c.id)))();
    const newMovements = addCash(plan.cash);
    let prices = 0;
    if (imported.newTransactions && imported.stockIdsToFetch?.length) prices = await fetchPrices(imported.stockIdsToFetch);
    const outcome = {
      at,
      ok_at: at,
      added: imported.newTransactions,
      movements: newMovements,
      skipped: plan.skipped.length,
      waiting: plan.waiting.length,
      corrected: plan.corrections.length,
      label: imported.newTransactions ? label(plan.rows) : null,
      error: null,
    };
    writeJson('saxo_last_sync', outcome);
    return { ...outcome, prices, batchId: imported.batchId, rows: plan.rows };
  } catch (err) {
    writeJson('saxo_last_sync', { ...(previous || {}), at, error: err.message });
    throw err;
  }
}

function syncMessage(result) {
  const parts = [];
  if (result.added) parts.push(`${result.added} new Saxo ${result.added === 1 ? 'trade' : 'trades'}`);
  if (result.movements) parts.push(`${result.movements} ${result.movements === 1 ? 'deposit' : 'deposits and withdrawals'}`);
  let message = parts.length ? `Added ${parts.join(' and ')}` : 'Saxo is up to date';
  if (result.waiting) message += ` · ${result.waiting} not booked yet, next sync`;
  return message;
}

module.exports.syncSaxo = syncSaxo;
module.exports.syncMessage = syncMessage;
