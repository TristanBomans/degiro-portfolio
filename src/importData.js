/**
 * Import transaction data from DEGIRO Excel files.
 */
const XLSX = require('xlsx');
const { getDb } = require('./database');
const { config, col } = require('./config');
const { parseConfirmationEmail, validateConfirmationRow } = require('./parseConfirmationEmail');
const { getTickerForStock } = require('./tickerResolver');
const { parseSaxoPdf, saxoTradesToCanonical } = require('./saxo');

/**
 * Normalize DEGIRO column headers to canonical names by position.
 */
function normalizeColumns(headers) {
  const ncols = headers.length;

  if (ncols === 14) {
    // 14-column format: map by position
    const mapping = {};
    for (let i = 0; i < 14; i++) {
      mapping[headers[i]] = config.DEGIRO_COLUMN_ORDER[i];
    }
    return mapping;
  }

  if (ncols >= 17 && ncols <= 19) {
    // 17/18/19-column format: same positions; newer exports drop the
    // trailing empty column, older ones carry one or two extra.
    const mapping = {};
    for (const [pos, canonical] of Object.entries(config.DEGIRO_18COL_POSITIONS)) {
      mapping[headers[parseInt(pos)]] = canonical;
    }
    return mapping;
  }

  throw new Error(
    `Expected 14 or 17–19 columns in DEGIRO export, got ${ncols}. Columns: ${headers.join(', ')}`
  );
}

/**
 * Parse a date + time string into an ISO datetime string.
 */
function parseDate(dateVal, timeStr) {
  if (dateVal == null || dateVal === '' || String(dateVal).toLowerCase() === 'nan') {
    return null;
  }

  // If it's already a Date object (from xlsx)
  if (dateVal instanceof Date) {
    if (typeof timeStr === 'string' && timeStr.includes(':')) {
      const parts = timeStr.split(':');
      dateVal.setHours(parseInt(parts[0]), parseInt(parts[1]));
    }
    return dateVal.toISOString();
  }

  const dateStr = String(dateVal);

  const timePart = formatTimePart(timeStr);

  // Try DD-MM-YYYY or DD/MM/YYYY format (DEGIRO day-first)
  const dayFirstMatch = dateStr.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dayFirstMatch) {
    const [, day, month, year] = dayFirstMatch;
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}${timePart}`;
  }

  // Try YYYY-MM-DD
  const isoMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    return `${dateStr}${timePart}`;
  }

  // Fallback: try native parsing
  const parsed = new Date(`${dateStr} ${timeStr || ''}`);
  if (isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function formatTimePart(timeStr) {
  if (typeof timeStr !== 'string' || !timeStr.includes(':')) return 'T00:00:00';
  const parts = timeStr.split(':');
  const hours = (parts[0] || '00').padStart(2, '0');
  const minutes = (parts[1] || '00').padStart(2, '0');
  const seconds = (parts[2] || '00').replace(/\D/g, '').padStart(2, '0').slice(0, 2);
  return `T${hours}:${minutes}:${seconds}`;
}

/**
 * Determine native currency for a product from the transaction data.
 */
function determineNativeCurrency(rows, product) {
  const currencyCounts = {};
  for (const row of rows) {
    if (row[col('product')] === product) {
      const c = row[col('currency')];
      currencyCounts[c] = (currencyCounts[c] || 0) + 1;
    }
  }
  let best = 'EUR';
  let bestCount = 0;
  for (const [c, count] of Object.entries(currencyCounts)) {
    if (count > bestCount) { best = c; bestCount = count; }
  }
  return best;
}

/**
 * Process an uploaded DEGIRO Excel file buffer.
 * Returns { newTransactions, updatedStocks, stockIdsToFetch }.
 */
async function processTransactionFile(buffer, filename) {
  // Read workbook
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null });

  if (rawRows.length === 0) {
    return { newTransactions: 0, updatedStocks: 0, errors: ['File is empty'] };
  }

  // Normalize column names
  const originalHeaders = Object.keys(rawRows[0]);
  const columnMapping = normalizeColumns(originalHeaders);

  // Remap rows to canonical column names
  const rows = rawRows.map((row) => {
    const mapped = {};
    for (const [origKey, canonKey] of Object.entries(columnMapping)) {
      mapped[canonKey] = row[origKey];
    }
    return mapped;
  });

  const scales = detectImpliedDecimalScales(rows);
  return importCanonicalRows(rows, scales);
}

function detectImpliedDecimalScales(rows) {
  let priceScale = 1;
  let eurScale = 1;
  let fxScale = 1;
  const sampleRates = rows
    .map((r) => parseFloat(r[col('exchange_rate')]))
    .filter((v) => v && !isNaN(v) && v !== 0);
  const samplePrices = rows
    .map((r) => parseFloat(r[col('price')]))
    .filter((v) => v && !isNaN(v) && v !== 0);
  const hasScaledRates = sampleRates.length > 0 && sampleRates.every((v) => Math.abs(v) > 100);
  const hasScaledPrices = samplePrices.length > 0 && samplePrices.every((v) => Number.isInteger(v) && Math.abs(v) > 10000);
  if (hasScaledRates || hasScaledPrices) {
    priceScale = 10000;
    eurScale = 100;
    fxScale = 10000;
  }
  return { priceScale, eurScale, fxScale };
}

// One order can fill in parts that share its order ID (10 + 20 shares at the
// same second), so each incoming fill claims one stored row of that order ID
// with the same quantity; a row is new only when none is left to claim. The
// price only picks between stored fills: it must not decide on its own, since
// stored prices can differ from the file by rounding or an implied-decimal
// scale, and then every row of a full export would be imported again.
function storedFills(db, seen, stockId, transactionId) {
  const key = `${stockId ?? ''}|${transactionId}`;
  if (!seen.has(key)) {
    const sql = `SELECT quantity, price FROM transactions
      WHERE transaction_id = ? ${stockId != null ? 'AND stock_id = ?' : ''}`;
    const params = stockId != null ? [transactionId, stockId] : [transactionId];
    seen.set(key, db.prepare(sql).all(...params));
  }
  return seen.get(key);
}

function isKnownFill(db, seen, { stockId = null, transactionId, quantity, price }) {
  const unclaimed = storedFills(db, seen, stockId, transactionId);
  const sameQty = unclaimed
    .map((f, i) => ({ i, diff: Math.abs(Number(f.price || 0) - Number(price || 0)) }))
    .filter(({ i }) => unclaimed[i].quantity === quantity);
  if (!sameQty.length) return false;
  const closest = sameQty.reduce((a, b) => (b.diff < a.diff ? b : a));
  unclaimed.splice(closest.i, 1);
  return true;
}

/**
 * Insert canonical DEGIRO rows without wiping existing data.
 */
async function importCanonicalRows(rows, scales = { priceScale: 1, eurScale: 1, fxScale: 1 }, { batchId = null } = {}) {
  const db = getDb();
  const { priceScale, eurScale, fxScale } = scales;
  let newTransactions = 0;
  let updatedStocks = 0;
  let skippedDuplicates = 0;
  const stockIdsToFetch = new Set();

  const tickerCache = new Map();
  for (const row of rows) {
    const isin = row[col('isin')];
    if (!isin || config.IGNORED_STOCKS.has(isin) || tickerCache.has(isin)) continue;
    const existing = db.prepare('SELECT id FROM stocks WHERE isin = ?').get(isin);
    if (!existing) {
      const productName = row[col('product')] || '';
      const nativeCurrency = determineNativeCurrency(rows, productName);
      // Saxo's API names the listing (IMIE:xpar): better than a name search.
      const hint = row.yahoo_ticker_hint || null;
      tickerCache.set(isin, (isin.startsWith('SAXO:') && hint)
        || await getTickerForStock(isin, productName, nativeCurrency) || hint);
    }
  }

  const insertStock = db.prepare(`
    INSERT INTO stocks (symbol, name, isin, exchange, currency, yahoo_ticker)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const insertTransaction = db.prepare(`
    INSERT INTO transactions (stock_id, date, time, quantity, price, currency, value_eur, total_eur, venue, exchange_rate, fees_eur, transaction_id, import_batch_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertedLabels = [];

  const seenFills = new Map();
  const importAll = db.transaction(() => {
    for (const row of rows) {
      const dateVal = row[col('date')];
      if (dateVal == null || String(dateVal).toLowerCase() === 'nan') continue;

      const isin = row[col('isin')];
      if (!isin || config.IGNORED_STOCKS.has(isin)) continue;

      let stock = db.prepare('SELECT * FROM stocks WHERE isin = ?').get(isin);

      if (!stock) {
        const productName = row[col('product')] || '';
        const nativeCurrency = determineNativeCurrency(rows, productName);
        let symbol = productName.split(/\s+/)[0]?.toUpperCase() || isin;

        const existingSymbol = db.prepare('SELECT id FROM stocks WHERE symbol = ?').get(symbol);
        if (existingSymbol) symbol = isin;

        const yahooTicker = tickerCache.get(isin) || null;

        insertStock.run(symbol, productName, isin, row[col('exchange')] || '', nativeCurrency, yahooTicker);
        stock = db.prepare('SELECT * FROM stocks WHERE isin = ?').get(isin);
        updatedStocks++;
      }

      stockIdsToFetch.add(stock.id);

      const transDate = parseDate(dateVal, String(row[col('time')] ?? ''));
      if (!transDate) continue;

      const quantity = parseInt(row[col('quantity')], 10) || 0;
      const price = (parseFloat(row[col('price')]) || 0) / priceScale;
      const exchangeRate = row[col('exchange_rate')];
      const feesEur = row[col('fees_eur')];
      const valueEur = (parseFloat(row[col('value_eur')]) || 0) / eurScale;
      const totalEur = (parseFloat(row[col('total_eur')]) || 0) / eurScale;
      const parsedFeesEur = feesEur != null && !isNaN(parseFloat(feesEur)) ? parseFloat(feesEur) / eurScale : null;
      const transactionId = String(row[col('transaction_id')] ?? '');

      const existing = transactionId
        && isKnownFill(db, seenFills, { stockId: stock.id, transactionId, quantity, price });

      if (!existing) {
        insertTransaction.run(
          stock.id,
          transDate,
          String(row[col('time')] ?? ''),
          quantity,
          price,
          row[col('currency')] || 'EUR',
          valueEur,
          totalEur,
          row[col('venue')] || '',
          exchangeRate != null && !isNaN(parseFloat(exchangeRate)) ? parseFloat(exchangeRate) / fxScale : null,
          parsedFeesEur,
          transactionId,
          batchId
        );
        insertedLabels.push({ side: quantity < 0 ? 'Sell' : 'Buy', quantity: Math.abs(quantity), product: row[col('product')] || stock.name || isin });
        newTransactions++;
      } else {
        skippedDuplicates++;
      }
    }
  });

  importAll();

  return {
    newTransactions,
    updatedStocks,
    skippedDuplicates,
    stockIdsToFetch: [...stockIdsToFetch],
    insertedLabels,
  };
}

// "Sell 10 + 20 Amundi Stoxx Europe 600 · Buy 5 Core MSCI World"
function importLabel(fills) {
  const groups = new Map();
  for (const { side, quantity, product } of fills) {
    const key = `${side} ${product}`;
    if (!groups.has(key)) groups.set(key, { side, product, quantities: [] });
    groups.get(key).quantities.push(quantity);
  }
  return [...groups.values()].map((g) => `${g.side} ${g.quantities.join(' + ')} ${g.product}`).join(' · ');
}

// Mailbox fills land in their own batch so the import can be undone later.
async function processConfirmationRows(rows) {
  if (!rows.length) {
    return { newTransactions: 0, updatedStocks: 0, skippedDuplicates: 0, stockIdsToFetch: [] };
  }
  rows.forEach(validateConfirmationRow);
  return importBatch(rows, 'mail');
}

// Rows from one mail scan or one Saxo sync, as one batch that can be undone.
async function importBatch(rows, source) {
  if (!rows.length) {
    return { newTransactions: 0, updatedStocks: 0, skippedDuplicates: 0, stockIdsToFetch: [], insertedLabels: [], batchId: null };
  }
  const db = getDb();
  const batchId = db.prepare('INSERT INTO import_batches (source, created_at) VALUES (?, ?)')
    .run(source, new Date().toISOString()).lastInsertRowid;
  try {
    const result = await importCanonicalRows(rows, { priceScale: 1, eurScale: 1, fxScale: 1 }, { batchId });
    if (result.newTransactions) {
      db.prepare('UPDATE import_batches SET label = ?, transaction_count = ? WHERE id = ?')
        .run(importLabel(result.insertedLabels), result.newTransactions, batchId);
    } else {
      db.prepare('DELETE FROM import_batches WHERE id = ?').run(batchId);
    }
    return { ...result, batchId: result.newTransactions ? batchId : null };
  } catch (err) {
    db.prepare('DELETE FROM import_batches WHERE id = ?').run(batchId);
    throw err;
  }
}

function listImportBatches(limit = 10) {
  return getDb().prepare(`
    SELECT b.id, b.source, b.created_at, b.label, COUNT(t.id) AS transaction_count
    FROM import_batches b JOIN transactions t ON t.import_batch_id = b.id
    GROUP BY b.id ORDER BY b.created_at DESC LIMIT ?
  `).all(limit);
}

function undoImportBatch(batchId) {
  const db = getDb();
  return db.transaction(() => {
    const removed = db.prepare('DELETE FROM transactions WHERE import_batch_id = ?').run(batchId).changes;
    db.prepare('DELETE FROM import_batches WHERE id = ?').run(batchId);
    return removed;
  })();
}

// Pass one `seen` map across all emails of a scan so a fill sent twice is
// only offered once.
function previewConfirmationRows(rows, seen = new Map()) {
  const db = getDb();
  return rows.map((row) => {
    const transactionId = String(row[col('transaction_id')] ?? '');
    const quantity = parseInt(row[col('quantity')], 10) || 0;
    const price = parseFloat(row[col('price')]) || 0;
    const duplicate = Boolean(transactionId) && isKnownFill(db, seen, { transactionId, quantity, price });
    return { row, duplicate };
  });
}

async function processConfirmationEmail(buffer, filename) {
  const rows = parseConfirmationEmail(buffer, filename);
  if (!rows.length) {
    throw new Error('No transactions found in this confirmation email');
  }
  return processConfirmationRows(rows);
}

/**
 * A Saxo transaction report (PDF): trades join the portfolio and deposits
 * the cash movements. Nothing is wiped, and what is already there is
 * skipped, so the latest full report can be uploaded each time.
 */
async function processSaxoPdf(buffer) {
  return importSaxoReport(await parseSaxoPdf(buffer));
}

async function importSaxoReport({ trades, cash, skipped }) {
  const result = await importCanonicalRows(saxoTradesToCanonical(trades, col));
  return { ...result, newMovements: addSaxoCashMovements(cash), skipped };
}

/**
 * Saxo deposits and withdrawals ({ date, description, amount }) that are not
 * stored yet. Shared by the PDF report and the API, so either finds the
 * other's rows.
 */
function addSaxoCashMovements(cash) {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO cash_movements (date, time, value_date, description, currency, amount, balance, type)
    VALUES (?, '', ?, ?, 'EUR', ?, NULL, ?)
  `);
  const count = db.prepare('SELECT COUNT(*) AS n FROM cash_movements WHERE date = ? AND amount = ? AND description = ?');
  // Two equal deposits on one day are two rows: keep as many as the report has.
  const inReport = new Map();
  let newMovements = 0;
  db.transaction(() => {
    for (const move of cash) {
      const date = `${move.date}T00:00:00`;
      const key = `${date}|${move.amount}|${move.description}`;
      inReport.set(key, (inReport.get(key) || 0) + 1);
      if (count.get(date, move.amount, move.description).n >= inReport.get(key)) continue;
      insert.run(date, date, move.description, move.amount, move.amount < 0 ? 'withdrawal' : 'deposit');
      newMovements++;
    }
  })();
  return newMovements;
}

/**
 * Descriptions that indicate deposits/withdrawals in DEGIRO account statements.
 */
const CASH_MOVEMENT_PATTERNS = {
  deposit: ['flatex Deposit'],
  withdrawal: ['Processed Flatex Withdrawal', 'flatex terugstorting'],
};

/**
 * Process an uploaded DEGIRO Account Excel file.
 * Returns { newMovements, errors }.
 */
function processAccountFile(buffer) {
  const db = getDb();

  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: true });
  const sheetName = workbook.SheetNames[0];
  const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null, raw: true });

  if (rawRows.length === 0) {
    return { newMovements: 0, errors: ['File is empty'] };
  }

  // Excel columns: Datum, Tijd, Valutadatum, Product, ISIN, Omschrijving, FX,
  // Mutatie (currency), __EMPTY (amount), Saldo (currency), __EMPTY_1 (balance), Order Id
  const allPatterns = [
    ...CASH_MOVEMENT_PATTERNS.deposit,
    ...CASH_MOVEMENT_PATTERNS.withdrawal,
  ];

  let newMovements = 0;
  const errors = [];

  const insertMovement = db.prepare(`
    INSERT INTO cash_movements (date, time, value_date, description, currency, amount, balance, type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const importAll = db.transaction(() => {
    for (const row of rawRows) {
      const description = String(row['Omschrijving'] || '');

      const matched = allPatterns.find((p) => description === p);
      if (!matched) continue;

      const amount = row['__EMPTY'];
      if (amount == null || typeof amount !== 'number') continue;

      const isDeposit = CASH_MOVEMENT_PATTERNS.deposit.includes(matched);
      let type;
      if (isDeposit) {
        type = 'deposit';
      } else {
        type = amount < 0 ? 'withdrawal' : 'deposit';
      }

      const dateStr = String(row['Datum'] || '');
      const timeStr = String(row['Tijd'] || '');
      const valueDateStr = String(row['Valutadatum'] || '');
      const currency = String(row['Mutatie'] || 'EUR');
      const balance = typeof row['__EMPTY_1'] === 'number' ? row['__EMPTY_1'] : null;

      const parsedDate = parseDate(dateStr, timeStr);
      const parsedValueDate = parseDate(valueDateStr);
      if (!parsedDate) continue;

      const existing = db.prepare(
        'SELECT id FROM cash_movements WHERE date = ? AND amount = ? AND description = ?'
      ).get(parsedDate, amount, description);

      if (!existing) {
        insertMovement.run(
          parsedDate,
          timeStr,
          parsedValueDate || parsedDate,
          description,
          currency,
          amount,
          balance,
          type
        );
        newMovements++;
      }
    }
  });

  importAll();

  return { newMovements, errors };
}

/**
 * Before a DEGIRO export is read in again: remove what DEGIRO brought (the
 * export holds all of it), keep what came from Saxo, by report or by API.
 * Products no trade points at any more go, with their prices.
 */
function clearDegiroTrades() {
  const db = getDb();
  return db.transaction(() => {
    const removed = db.prepare("DELETE FROM transactions WHERE venue IS NULL OR venue != 'Saxo'").run().changes;
    // Mail imports are DEGIRO fills: their batches went with them.
    db.prepare('DELETE FROM import_batches WHERE id NOT IN (SELECT import_batch_id FROM transactions WHERE import_batch_id IS NOT NULL)').run();
    db.prepare('DELETE FROM stock_prices WHERE stock_id NOT IN (SELECT stock_id FROM transactions)').run();
    db.prepare('DELETE FROM stocks WHERE id NOT IN (SELECT stock_id FROM transactions)').run();
    return removed;
  })();
}

module.exports = { clearDegiroTrades, processTransactionFile, processSaxoPdf, importSaxoReport, importBatch, addSaxoCashMovements, processAccountFile, processConfirmationEmail, processConfirmationRows, previewConfirmationRows, listImportBatches, undoImportBatch, parseDate };
