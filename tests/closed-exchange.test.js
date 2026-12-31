// One exchange is open and another closed (Xetra on 31 December): the fund
// that did not trade must not bring its move of the day before into today.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/startServer');

let server;
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

before(async () => {
  server = await startServer();
  const { db } = server;
  const stock = db.prepare("INSERT INTO stocks (symbol, name, isin, exchange, currency, yahoo_ticker) VALUES (?, ?, ?, 'X', 'EUR', ?)");
  const trade = db.prepare("INSERT INTO transactions (stock_id, date, time, quantity, price, currency, value_eur, total_eur, venue, exchange_rate, fees_eur, transaction_id) VALUES (?, ?, '10:00', 10, 100, 'EUR', -1000, -1000, 'X', 1, 0, ?)");
  const price = db.prepare("INSERT INTO stock_prices (stock_id, date, close, currency) VALUES (?, ?, ?, 'EUR')");
  // The closed one rose 10 yesterday; the open one falls 1 today.
  [['SHUT', [100, 110]], ['OPEN', [100, 100, 99]]].forEach(([symbol, closes], i) => {
    const id = stock.run(symbol, `${symbol} fund`, `IE000000000${i}`, `${symbol}.X`).lastInsertRowid;
    trade.run(id, day(-30), `t${i}`);
    closes.forEach((close, d) => price.run(id, day(d - 2), close));
  });
  const manual = db.prepare("INSERT INTO manual_holdings (display_name, yahoo_ticker, quantity, cost_basis_eur, purchase_date, currency, broker) VALUES ('Shut elsewhere', 'SHUT2.X', 1, 100, ?, 'EUR', 'Other')").run(day(-30)).lastInsertRowid;
  const manualPrice = db.prepare("INSERT INTO manual_holding_prices (manual_holding_id, date, close, currency) VALUES (?, ?, ?, 'EUR')");
  manualPrice.run(manual, day(-2), 100);
  manualPrice.run(manual, day(-1), 120);
});

after(() => server.stop());

const get = async (url) => (await server.get(url)).json();
const by = (list, field) => Object.fromEntries(list.map((h) => [h.symbol, h[field]]));

test('today counts only what traded today', async () => {
  const { holdings } = await get('/api/holdings?includeOtherBrokers=1');
  assert.deepEqual(by(holdings, 'price_change_pct'), { SHUT: 0, OPEN: -1, 'SHUT2.X': 0 });
});

test('a day asked by date agrees with the value history', async () => {
  const today = await get(`/api/time-travel?date=${day(0)}&includeOtherBrokers=1`);
  assert.deepEqual(by(today.holdings, 'daily_change_eur'), { SHUT: 0, OPEN: -10, 'SHUT2.X': 0 });
  const history = await get('/api/portfolio-valuation-history?includeOtherBrokers=1');
  const [before, last] = history.values.slice(-2);
  assert.equal(today.daily_change_eur, last - before);
});

test('the day before still has its own move', async () => {
  const yesterday = await get(`/api/time-travel?date=${day(-1)}&includeOtherBrokers=1`);
  assert.deepEqual(by(yesterday.holdings, 'daily_change_eur'), { SHUT: 100, OPEN: 0, 'SHUT2.X': 20 });
});
