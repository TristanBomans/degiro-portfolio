// How a day went, minute by minute. Yahoo has every five minutes of the last
// two months, so nothing of it is stored: it is asked when somebody looks at
// a day, and kept in memory for as long as that is useful.
const { getYahoo } = require('./priceFetcher');
const { brusselsNow } = require('./notifier');

const STEP_MS = 5 * 60 * 1000;
const DAY_MS = 86400000;
// Not every fund trades in the first minutes; its first price counts for
// those, or the opening would show a jump that never was.
const OPENING_MS = 20 * 60 * 1000;
// Yahoo keeps five-minute prices for 60 days; a little less, to stay inside.
const MAX_AGE_DAYS = 57;
// A week in one request: paging back a day then has it already.
const FETCH_DAYS = 7;
const TODAY_FRESH_MS = 60 * 1000;
const MAX_KEPT = 600;

const brusselsDay = (date) => brusselsNow(date).date;

// `${ticker}|${day}` → { prices: [[ms, price], …], currency, close, at }
const kept = new Map();
const running = new Map();

function keep(key, value) {
  kept.delete(key);
  kept.set(key, value);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
}

const isKept = (ticker, day, today) => {
  const entry = kept.get(`${ticker}|${day}`);
  return Boolean(entry) && (day < today || Date.now() - entry.at < TODAY_FRESH_MS);
};

// Every price of the answer under its own day.
function daysOf(result) {
  const days = new Map();
  for (const quote of result?.quotes || []) {
    if (quote.close == null) continue;
    const day = brusselsDay(quote.date);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push([quote.date.getTime(), quote.close]);
  }
  return days;
}

async function fetchTicker(ticker, day, today) {
  const first = day === today ? day : new Date(Date.parse(day) - (FETCH_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  const oldest = new Date(Date.now() - (MAX_AGE_DAYS + 1) * DAY_MS).toISOString().slice(0, 10);
  const from = first < oldest ? oldest : first;
  const yahoo = await getYahoo();
  const result = await yahoo.chart(ticker, {
    period1: new Date(`${from}T00:00:00Z`),
    period2: new Date(Math.min(Date.now(), Date.parse(day) + DAY_MS)),
    interval: '5m',
  });
  const days = daysOf(result);
  const session = result?.meta?.currentTradingPeriod?.regular?.end;
  const end = session ? new Date(session).getTime() : null;
  const close = end && brusselsDay(new Date(end)) === today ? end : null;
  for (let ms = Date.parse(from); ms <= Date.parse(day); ms += DAY_MS) {
    const each = new Date(ms).toISOString().slice(0, 10);
    keep(`${ticker}|${each}`, {
      prices: days.get(each) || [], currency: result?.meta?.currency || null, close: each === today ? close : null, at: Date.now(),
    });
  }
}

// { ticker: { prices, currency, close } } for one day; a ticker Yahoo has
// nothing for is left out. Two people on the same day ask once.
async function dayPrices(tickers, day) {
  const today = brusselsDay(new Date());
  if (day > today || Date.parse(today) - Date.parse(day) > MAX_AGE_DAYS * DAY_MS) return {};
  const unique = [...new Set(tickers.filter(Boolean))];
  await Promise.all(unique.filter((ticker) => !isKept(ticker, day, today)).map((ticker) => {
    const key = `${ticker}|${day}`;
    if (!running.has(key)) {
      running.set(key, fetchTicker(ticker, day, today)
        .catch((err) => console.error(`[DayPrices] ${ticker} on ${day}:`, err.message))
        .finally(() => running.delete(key)));
    }
    return running.get(key);
  }));
  return Object.fromEntries(unique.map((ticker) => [ticker, kept.get(`${ticker}|${day}`)]).filter(([, entry]) => entry?.prices.length));
}

// The value of what is held, every five minutes. `held` has per holding its
// quantity, the rate to euro, the close before the day and its last known
// price. Between two trades a fund keeps its last price; long before its
// first, yesterday's close. The last point is `final`, the value the rest of the app
// has for that day.
function dayValues(held, prices, { final = null, finalAt = null } = {}) {
  const lines = held.map((h) => ({ ...h, prices: prices[h.ticker]?.prices || [], at: -1 }));
  const slots = new Set();
  for (const line of lines) for (const [ms] of line.prices) slots.add(Math.floor(ms / STEP_MS) * STEP_MS);
  const times = [...slots].sort((a, b) => a - b);
  if (times.length < 2) return { times: [], values: [], previous: null, close: null };
  const worth = (line, price) => line.qty * (price ?? 0) * line.rate;
  const values = times.map((slot) => lines.reduce((sum, line) => {
    while (line.at + 1 < line.prices.length && line.prices[line.at + 1][0] < slot + STEP_MS) line.at++;
    // Nothing traded all day, or no intraday prices: its last known price.
    const [first] = line.prices;
    const opensLate = first && line.previous != null && first[0] - times[0] > OPENING_MS;
    const price = !first ? line.last : line.at >= 0 ? line.prices[line.at][1] : opensLate ? line.previous : first[1];
    return sum + worth(line, price);
  }, 0));
  const lastTrade = Math.max(...lines.map((line) => line.prices[line.prices.length - 1]?.[0] || 0), finalAt || 0);
  if (final != null) {
    if (lastTrade > times[times.length - 1]) { times.push(lastTrade); values.push(final); } else values[values.length - 1] = final;
  }
  const close = Math.max(...lines.map((line) => prices[line.ticker]?.close || 0));
  return {
    times: times.map((ms) => Math.round(ms / 1000)),
    values: values.map((v) => Math.round(v * 100) / 100),
    previous: Math.round(lines.reduce((sum, line) => sum + worth(line, line.previous ?? line.prices[0]?.[1] ?? line.last), 0) * 100) / 100,
    close: close > times[times.length - 1] ? Math.round(close / 1000) : null,
  };
}

module.exports = { dayPrices, dayValues };
