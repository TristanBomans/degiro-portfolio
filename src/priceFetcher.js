/**
 * Fetch historical price data from Yahoo Finance.
 */
let yahooFinance;
async function getYahoo() {
  if (!yahooFinance) {
    const mod = await import('yahoo-finance2');
    const YahooFinance = mod.default;
    yahooFinance = new YahooFinance({ queue: { concurrency: 1 } });
  }
  return yahooFinance;
}
const { getDb } = require('./database');
const { getTickerForStock } = require('./tickerResolver');

// Simple rate limiter
let lastRequestTime = 0;
const MIN_INTERVAL = 5000; // 5 seconds between requests

async function rateLimitWait() {
  const now = Date.now();
  const elapsed = now - lastRequestTime;
  if (elapsed < MIN_INTERVAL) {
    await new Promise((r) => setTimeout(r, MIN_INTERVAL - elapsed));
  }
  lastRequestTime = Date.now();
}

const MAX_RETRIES = 3;

/**
 * Fetch historical prices for a manual/other-broker holding and store them.
 * Returns the number of new price records added.
 */
async function fetchManualHoldingPrices(manualHolding) {
  const db = getDb();
  const ticker = manualHolding.yahoo_ticker;
  if (!ticker) return 0;

  const latestDaily = db.prepare(
    'SELECT date FROM manual_holding_prices WHERE manual_holding_id = ? AND date GLOB ? ORDER BY date DESC LIMIT 1'
  ).get(manualHolding.id, '????-??-??');

  let startDate;
  if (latestDaily?.date) {
    startDate = new Date(`${latestDaily.date}T00:00:00Z`);
    startDate.setUTCDate(startDate.getUTCDate() - 7);
  } else {
    const now = new Date();
    const yearStart = new Date(now.getFullYear(), 0, 1);
    if (manualHolding.purchase_date) {
      const purchaseDate = new Date(manualHolding.purchase_date);
      startDate = purchaseDate < yearStart ? purchaseDate : yearStart;
    } else {
      startDate = yearStart;
    }
  }

  const endDate = new Date();

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await rateLimitWait();

    try {
      const yf = await getYahoo();
      const result = await yf.chart(ticker, {
        period1: startDate,
        period2: endDate,
        interval: '1d',
      });

      if (!result?.quotes?.length) break;

      let actualCurrency = manualHolding.currency;
      if (result.meta?.currency) {
        actualCurrency = result.meta.currency;
      }

      const insert = db.prepare(`
        INSERT OR IGNORE INTO manual_holding_prices (manual_holding_id, date, open, high, low, close, volume, currency)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const existing = db.prepare(
        'SELECT id FROM manual_holding_prices WHERE manual_holding_id = ? AND date = ?'
      );
      // One transaction: years of prices are one write, not one per day.
      const count = db.transaction((quotes) => {
        let added = 0;
        for (const q of quotes) {
          if (q.close == null) continue;
          const dateStr = q.date.toISOString().split('T')[0];
          if (existing.get(manualHolding.id, dateStr)) continue;
          insert.run(
            manualHolding.id, dateStr,
            q.open, q.high, q.low, q.close,
            q.volume || 0, actualCurrency
          );
          added++;
        }
        return added;
      })(result.quotes);

      if (actualCurrency && actualCurrency !== manualHolding.currency) {
        db.prepare('UPDATE manual_holdings SET currency = ? WHERE id = ?').run(actualCurrency, manualHolding.id);
      }

      return count;
    } catch (err) {
      const isRateLimit = err.message && (err.message.includes('Too Many Requests') || err.message.includes('429'));
      if (isRateLimit && attempt < MAX_RETRIES) {
        const delay = RETRY_BASE_DELAY * (attempt + 1);
        console.warn(`Rate limited fetching ${ticker}, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${MAX_RETRIES})`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      console.error(`Error fetching prices for manual holding ${manualHolding.display_name} (${ticker}):`, err.message);
      break;
    }
  }

  return 0;
}

/**
 * Persist a live quote snapshot for a manual holding.
 */
function persistManualLivePriceSnapshot(db, manualHolding, quote) {
  if (!quote || quote.price == null) return null;

  const timestamp = quote.timestamp || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const existing = db.prepare(
    'SELECT id FROM manual_holding_prices WHERE manual_holding_id = ? AND date = ?'
  ).get(manualHolding.id, timestamp);
  if (existing) return timestamp;
  db.prepare(`
    INSERT INTO manual_holding_prices (manual_holding_id, date, open, high, low, close, volume, currency)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    manualHolding.id,
    timestamp,
    quote.open ?? quote.price,
    quote.high ?? quote.price,
    quote.low ?? quote.price,
    quote.price,
    quote.volume || 0,
    quote.currency || manualHolding.currency
  );

  return timestamp;
}

const RETRY_BASE_DELAY = 10000; // 10 seconds base delay for retries

/**
 * Fetch historical prices for a stock and store them in the database.
 * Returns the number of new price records added.
 */
async function fetchStockPrices(stock) {
  let ticker = stock.yahoo_ticker || await getTickerForStock(stock.isin, stock.name, stock.currency);
  if (!ticker) return 0;

  const db = getDb();

  // Incremental updates: if we already have daily history, fetch only a recent window
  // to backfill missed days and absorb minor provider corrections.
  const latestDaily = db.prepare(
    'SELECT date FROM stock_prices WHERE stock_id = ? AND date GLOB ? ORDER BY date DESC LIMIT 1'
  ).get(stock.id, '????-??-??');

  // Year-to-date figures measure from last year's final close, so history
  // always reaches a couple of weeks before January 1.
  const now = new Date();
  const yearStart = new Date(now.getFullYear(), 0, 1);
  yearStart.setDate(yearStart.getDate() - 14);
  const earliestDaily = db.prepare(
    'SELECT MIN(date) as min_date FROM stock_prices WHERE stock_id = ? AND date GLOB ?'
  ).get(stock.id, '????-??-??');
  const missesYearBaseline = earliestDaily?.min_date >= `${now.getFullYear()}-01-01`;

  let startDate;
  if (latestDaily?.date && !missesYearBaseline) {
    startDate = new Date(`${latestDaily.date}T00:00:00Z`);
    startDate.setUTCDate(startDate.getUTCDate() - 7);
  } else {
    const earliest = db.prepare(
      'SELECT MIN(date) as min_date FROM transactions WHERE stock_id = ?'
    ).get(stock.id);
    const earliestDate = earliest?.min_date ? new Date(earliest.min_date) : null;
    if (earliestDate) {
      startDate = earliestDate < yearStart ? earliestDate : yearStart;
    } else {
      startDate = yearStart;
    }
  }

  const endDate = new Date();

  const tickersToTry = [ticker];

  for (const currentTicker of tickersToTry) {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      await rateLimitWait();

      try {
        const yf = await getYahoo();
        const result = await yf.chart(currentTicker, {
          period1: startDate,
          period2: endDate,
          interval: '1d',
        });

        if (!result?.quotes?.length) break; // try next ticker

        // Try to get actual currency from the result metadata
        let actualCurrency = stock.currency;
        if (result.meta?.currency) {
          actualCurrency = result.meta.currency;
        }

        const insert = db.prepare(`
          INSERT OR IGNORE INTO stock_prices (stock_id, date, open, high, low, close, volume, currency)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertMany = db.transaction((quotes) => {
          let count = 0;
          for (const q of quotes) {
            if (q.close == null) continue;
            const dateStr = q.date.toISOString().split('T')[0];

            // Check if already exists
            const existing = db.prepare(
              'SELECT id FROM stock_prices WHERE stock_id = ? AND date = ?'
            ).get(stock.id, dateStr);

            if (!existing) {
              insert.run(
                stock.id, dateStr,
                q.open, q.high, q.low, q.close,
                q.volume || 0, actualCurrency
              );
              count++;
            }
          }
          return count;
        });

        const count = insertMany(result.quotes);

        // Update ticker if we used a fallback
        if (currentTicker !== ticker) {
          db.prepare('UPDATE stocks SET yahoo_ticker = ? WHERE id = ?').run(currentTicker, stock.id);
          console.log(`Updated ticker for ${stock.name}: ${ticker} -> ${currentTicker}`);
        }

        // Update data provider
        if (stock.data_provider !== 'yahoo') {
          db.prepare('UPDATE stocks SET data_provider = ? WHERE id = ?').run('yahoo', stock.id);
        }

        return count;
      } catch (err) {
        const isRateLimit = err.message && (err.message.includes('Too Many Requests') || err.message.includes('429'));
        if (isRateLimit && attempt < MAX_RETRIES) {
          const delay = RETRY_BASE_DELAY * (attempt + 1);
          console.warn(`Rate limited fetching ${stock.name} (${currentTicker}), retrying in ${delay / 1000}s (attempt ${attempt + 1}/${MAX_RETRIES})`);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }

        const isDelisted = err.message && (err.message.includes('No data found') || err.message.includes('delisted'));
        if (isDelisted && tickersToTry.length === 1 && stock.isin) {
          // Try to find an alternative ticker by searching Yahoo with the ISIN
          console.warn(`Ticker ${currentTicker} failed for ${stock.name}, searching by ISIN ${stock.isin}...`);
          const altTicker = await searchTickerByIsin(stock.isin);
          if (altTicker && altTicker !== currentTicker) {
            console.log(`Found alternative ticker for ${stock.name}: ${altTicker}`);
            tickersToTry.push(altTicker);
          }
        }

        console.error(`Error fetching prices for ${stock.name} (${currentTicker}):`, err.message);
        break; // move to next ticker
      }
    }
  }
  return 0;
}

/**
 * Search Yahoo Finance for a ticker by ISIN as a fallback.
 */
async function searchTickerByIsin(isin) {
  try {
    await rateLimitWait();
    const yf = await getYahoo();
    const result = await yf.search(isin);
    if (result?.quotes?.length) {
      const match = result.quotes.find((q) => q.isYahooFinance);
      return match?.symbol || null;
    }
  } catch (err) {
    console.error(`Error searching for ISIN ${isin}:`, err.message);
  }
  return null;
}

/**
 * Fetch index historical data.
 */
async function fetchIndexPrices(symbol, indexId, period = '5y') {
  const db = getDb();

  await rateLimitWait();

  try {
    const endDate = new Date();
    const startDate = new Date();
    if (period === '5y') startDate.setFullYear(startDate.getFullYear() - 5);
    else if (period === '7d') startDate.setDate(startDate.getDate() - 7);

    const yf = await getYahoo();
    const result = await yf.chart(symbol, {
      period1: startDate,
      period2: endDate,
      interval: '1d',
    });

    if (!result?.quotes?.length) return 0;

    const insert = db.prepare(`
      INSERT OR IGNORE INTO index_prices (index_id, date, close)
      VALUES (?, ?, ?)
    `);

    let count = 0;
    const insertMany = db.transaction((quotes) => {
      for (const q of quotes) {
        if (q.close == null) continue;
        const dateStr = q.date.toISOString().split('T')[0];
        const existing = db.prepare(
          'SELECT id FROM index_prices WHERE index_id = ? AND date = ?'
        ).get(indexId, dateStr);
        if (!existing) {
          insert.run(indexId, dateStr, q.close);
          count++;
        }
      }
    });

    insertMany(result.quotes);
    return count;
  } catch (err) {
    console.error(`Error fetching index ${symbol}:`, err.message);
    return 0;
  }
}

/**
 * Fetch a live quote for a single ticker.
 */
// Snapshots are stamped with the time the price traded, not when it was
// fetched: a Saturday fetch returns Friday's close and must count as Friday,
// otherwise the day change compares Friday with itself.
function marketTimestamp(regularMarketTime) {
  let ms = NaN;
  if (regularMarketTime instanceof Date) ms = regularMarketTime.getTime();
  else if (typeof regularMarketTime === 'number') ms = regularMarketTime < 1e11 ? regularMarketTime * 1000 : regularMarketTime;
  const now = Date.now();
  if (!Number.isFinite(ms) || ms > now + 5 * 60 * 1000) ms = now;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function liveQuoteFrom(quote) {
  if (!quote) return null;
  return {
    price: quote.regularMarketPrice,
    change: quote.regularMarketChange,
    change_percent: quote.regularMarketChangePercent,
    open: quote.regularMarketOpen,
    high: quote.regularMarketDayHigh,
    low: quote.regularMarketDayLow,
    volume: quote.regularMarketVolume,
    timestamp: marketTimestamp(quote.regularMarketTime),
    currency: quote.currency,
  };
}

// Quotes fetched in the last half minute are used again, for every account:
// two refreshes in a row, or two people holding the same fund, ask Yahoo once.
const QUOTE_CACHE_MS = 30 * 1000;
const quoteCache = new Map();
// One batch is one request, so it waits only a second after the previous
// batch rather than the 5 seconds history downloads keep between them.
const MIN_BATCH_INTERVAL = 1000;
let lastBatchTime = 0;

// Every ticker in one request, instead of one request (and one 5-second
// wait) per holding. Returns { ticker: quote | null }. If Yahoo refuses the
// batch, e.g. over one bad symbol, it asks for them one by one.
async function fetchLiveQuotes(tickers) {
  const unique = [...new Set(tickers.filter(Boolean))];
  const quotes = {};
  const now = Date.now();
  const missing = [];
  for (const ticker of unique) {
    const hit = quoteCache.get(ticker);
    if (hit && now - hit.at < QUOTE_CACHE_MS) quotes[ticker] = hit.quote;
    else missing.push(ticker);
  }
  if (!missing.length) return quotes;

  const wait = lastBatchTime + MIN_BATCH_INTERVAL - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastBatchTime = Date.now();
  let fetched = null;
  try {
    const yf = await getYahoo();
    const result = await yf.quote(missing, { return: 'object' });
    fetched = Object.fromEntries(missing.map((ticker) => [ticker, liveQuoteFrom(result?.[ticker])]));
  } catch (err) {
    console.error(`Batch quote failed (${missing.join(', ')}), fetching one by one:`, err.message);
    fetched = {};
    for (const ticker of missing) fetched[ticker] = await fetchLiveQuote(ticker);
  }
  for (const [ticker, quote] of Object.entries(fetched)) {
    quotes[ticker] = quote;
    if (quote) quoteCache.set(ticker, { quote, at: Date.now() });
  }
  return quotes;
}

async function fetchLiveQuote(ticker) {
  await rateLimitWait();
  try {
    const yf = await getYahoo();
    return liveQuoteFrom(await yf.quote(ticker));
  } catch (err) {
    console.error(`Error fetching quote for ${ticker}:`, err.message);
    return null;
  }
}

module.exports = {
  getYahoo,
  fetchStockPrices,
  fetchManualHoldingPrices,
  fetchIndexPrices,
  fetchLiveQuote,
  fetchLiveQuotes,
  persistManualLivePriceSnapshot,
  rateLimitWait,
};
