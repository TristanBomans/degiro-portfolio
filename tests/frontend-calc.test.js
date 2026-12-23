// The money logic of the browser app, run against its real code
// (src/static/js, loaded by helpers/loadApp.js) with small hand-checked data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/loadApp');

// Arrays made inside the sandbox belong to another realm; compare their contents.
const plain = (value) => JSON.parse(JSON.stringify(value));

const near = (actual, expected, digits = 6) => {
  assert.ok(Math.abs(actual - expected) < 10 ** -digits, `${actual} ≉ ${expected}`);
};

// Five closes around a new year: €500 added on Jan 5, then a switch on
// Jan 6 whose sale paid €45 more than the buy cost.
const PORTFOLIO = {
  dates: ['2025-12-30', '2025-12-31', '2026-01-02', '2026-01-05', '2026-01-06'],
  values: [1000, 1100, 1150, 1700, 1660],
  invested: [1000, 1000, 1000, 1500, 1455],
  open_cost: [1000, 1000, 1000, 1500, 1455],
};

test('a period return leaves out money added or taken out', () => {
  const { app } = loadApp();
  const added = app.periodReturn({ value: 1000, invested: 1000 }, { value: 1600, invested: 1500 });
  assert.equal(added.flow, 500);
  assert.equal(added.gain, 100);
  near(added.pct, (100 / 1500) * 100);

  const takenOut = app.periodReturn({ value: 1000, invested: 1000 }, { value: 700, invested: 700 });
  assert.equal(takenOut.gain, 0);
  assert.equal(takenOut.pct, 0);

  assert.equal(app.periodReturn({ value: 0, invested: 0 }, { value: 0, invested: 0 }).pct, null);
});

test('history builds months and years from month-end closes', () => {
  const { app } = loadApp();
  const { months, years } = app.buildHistory({
    dates: ['2025-11-28', '2025-12-31', '2026-01-30'],
    values: [1000, 1100, 1700],
    invested: [1000, 1000, 1500],
  });
  assert.deepEqual(plain(months.map((m) => m.key)), ['2025-11', '2025-12', '2026-01']);
  assert.deepEqual(plain(months.map((m) => m.gain)), [0, 100, 100]);
  assert.deepEqual(plain(months.map((m) => m.flow)), [1000, 0, 500]);
  near(months[2].pct, 6.25);
  assert.equal(months[2].partial, true);
  assert.equal(months[1].partial, false);

  assert.deepEqual(plain(years.map((y) => y.year)), [2025, 2026]);
  assert.equal(years[0].gain, 100);
  near(years[0].pct, 10);
  // A year starts where the previous one closed.
  assert.equal(years[1].start.value, 1100);
  assert.equal(years[1].gain, 100);
  assert.equal(years[1].partial, true);
});

test('this year on the portfolio: market result and the money behind it', () => {
  const { app, state } = loadApp();
  state.latestPortfolioHistoryData = PORTFOLIO;
  state.selectedChartRange = 'YTD';
  state.chartRangeOffset = 0;
  const win = app.graphWindow();
  assert.equal(win.baseline.date, '2025-12-31');

  const last = PORTFOLIO.dates.length - 1;
  const change = app.graphPeriodChange(last, win);
  // 1660 − 1100 − 455 added = 105, on the 1100 at work plus the 455 added.
  near(change.eur, 105);
  near(change.pct, (105 / 1555) * 100);

  const flows = app.periodFlows(last, win);
  assert.deepEqual(plain(flows.map((f) => f.date)), ['2026-01-05', '2026-01-06']);
  near(flows.reduce((sum, f) => sum + f.amount, 0), 455);
  near(flows[1].amount, -45);
});

test('a switch day splits into what was sold and what was bought', () => {
  const { app, state } = loadApp();
  state.performanceHoldings = [
    { name: 'ALPHA FUND', lots: [{ date: '2026-01-06', cost_eur: 1200 }] },
    { name: 'BETA FUND', lots: [{ date: '2025-06-01', sell_date: '2026-01-06', cost_eur: 1000 }] },
    { name: 'GAMMA FUND', lots: [{ date: '2025-06-01', cost_eur: 300 }] },
  ];
  const activity = app.flowActivity({ date: '2026-01-06', after: '2026-01-05', amount: -45 });
  assert.equal(activity.bought.length, 1);
  assert.equal(activity.sold.length, 1);
  assert.equal(activity.boughtEur, 1200);
  // The sale paid for the buy plus the €45 that left the market.
  assert.equal(activity.soldEur, 1245);
});

test('period windows: a calendar month, a past year, one market day', () => {
  const { app } = loadApp();
  const dates = ['2026-02-27', '2026-03-02', '2026-03-13', '2026-03-16'];
  const month = app.getChartWindowBounds('MONTH', dates, -1);
  assert.equal(month.start, '2026-02-01');
  assert.equal(month.end, '2026-02-28');
  assert.equal(month.label, 'February 2026');

  const year = app.getChartWindowBounds('YTD', dates, -1);
  assert.deepEqual(plain([year.start, year.end, year.label]), ['2025-01-01', '2025-12-31', '2025']);

  const day = app.getChartWindowBounds('1D', dates, 0);
  assert.equal(day.end, '2026-03-16');
  assert.equal(day.start, '2026-03-13');
  assert.equal(day.oneDay, true);
});

test('a position\'s change follows the chart period, without money added', () => {
  const { app, state } = loadApp();
  const holding = { key: 's-1', kind: 'tracker', gain_eur: 77, gain_pct: 7.7 };
  state.selectedPerfRange = 'YTD';

  // Held before the year: from 1000 to 1540 with 500 bought in between.
  state.lotChartData = {
    mode: 'position',
    dates: ['2025-12-31', '2026-01-05', '2026-01-06'],
    values: [1000, 1500, 1540],
    costs: [900, 1400, 1400],
  };
  let change = app.sheetChange(holding);
  near(change.eur, 40);
  near(change.pct, (40 / 1500) * 100);
  assert.equal(change.horizon, 'this year');

  // Bought inside the year: measured from nothing, like since purchase.
  state.lotChartData = { mode: 'position', dates: ['2026-01-05', '2026-01-06'], values: [500, 520], costs: [500, 500] };
  change = app.sheetChange(holding);
  near(change.eur, 20);
  near(change.pct, 4);

  // Since purchase is the position's own figure; a sold one shows its result.
  state.selectedPerfRange = 'MAX';
  assert.equal(app.sheetChange(holding).eur, 77);
  assert.equal(app.sheetChange({ ...holding, kind: 'closed' }).horizon, 'realised');

  // Before its chart is in, the figure waits instead of guessing.
  state.selectedPerfRange = '1M';
  state.lotChartData = null;
  assert.equal(app.sheetChange(holding).pending, true);
});

test('one fund at two brokers charts as one line', () => {
  const { app } = loadApp();
  const sum = app.sumSeries([
    { dates: ['2026-01-01', '2026-01-03'], values: [100, 110], costs: [90, 90] },
    { dates: ['2026-01-02', '2026-01-03'], values: [50, 55], costs: [40, 40] },
  ]);
  assert.deepEqual(plain(sum.dates), ['2026-01-01', '2026-01-02', '2026-01-03']);
  // Each series carries its last value over days the other has a price for.
  assert.deepEqual(plain(sum.values), [100, 150, 165]);
  assert.deepEqual(plain(sum.costs), [90, 130, 130]);
});

// ─── Capital gains tax (Belgian rules from 2026) ───────────────────────────

const RULES = {
  start: '2026-01-01', photoDate: '2025-12-31', rate: 0.1, exemption: 10000,
  exemptionCarryPerYear: 1000, exemptionMax: 15000, historicalUntilYear: 2030,
};

function taxApp(sales = [], positions = []) {
  const loaded = loadApp();
  loaded.state.capitalGains = { rules: RULES, sales, positions };
  return loaded;
}

test('tax basis: purchase, 31 Dec 2025 photo, or the higher purchase price', () => {
  const { app } = taxApp();
  const old = { acquired: '2024-05-01', qty: 10, cost_per_share_eur: 50, photo_per_share_eur: 40 };

  // Above the photo but below the purchase price: no gain, no loss.
  let piece = app.taxPiece(old, 10, 45, 2026);
  assert.equal(piece.method, 'historical');
  assert.equal(piece.gain_eur, 0);

  // Below the photo: a loss against the photo.
  piece = app.taxPiece(old, 10, 35, 2026);
  assert.equal(piece.method, 'photo');
  assert.equal(piece.gain_eur, -50);

  // The higher purchase price counts until 2030, the photo after.
  assert.equal(app.taxPiece(old, 10, 60, 2026).gain_eur, 100);
  assert.equal(app.taxPiece(old, 10, 60, 2031).gain_eur, 200);

  // Bought from 2026 on: the purchase price.
  const recent = { acquired: '2026-02-01', qty: 10, cost_per_share_eur: 50, photo_per_share_eur: null };
  assert.equal(app.taxPiece(recent, 10, 60, 2026).method, 'purchase');
  assert.equal(app.taxPiece(recent, 10, 60, 2026).gain_eur, 100);
});

test('an unused exemption carries €1,000 a year, up to €15,000', () => {
  const sale = (year, gain) => ({ year, pieces: [{ gain_eur: gain }] });
  assert.equal(taxApp().app.taxExemption(2026).amount, 10000);
  assert.equal(taxApp().app.taxExemption(2027).amount, 11000);
  assert.equal(taxApp().app.taxExemption(2032).amount, 15000);
  // Only what was left unused carries over.
  assert.equal(taxApp([sale(2026, 9500)]).app.taxExemption(2027).amount, 10500);
  assert.equal(taxApp([sale(2026, 12000)]).app.taxExemption(2027).amount, 10000);
});

test('the tax-free amount is the most you can sell without paying tax', () => {
  const position = {
    key: 's-9', is_manual: false, shares: 2000, price_eur: 60,
    lots: [{ acquired: '2026-02-01', qty: 2000, cost_per_share_eur: 50, photo_per_share_eur: null }],
  };
  const { app } = taxApp([], [position]);
  // €10 gain a share against a €10,000 exemption.
  assert.equal(app.taxFreeQty('s-9', [], 2026), 1000);

  const atLimit = app.taxTotals(2026, app.simulateTaxSales([{ key: 's-9', qty: 1000 }], 2026));
  assert.equal(atLimit.tax, 0);
  const over = app.taxTotals(2026, app.simulateTaxSales([{ key: 's-9', qty: 1001 }], 2026));
  near(over.taxable, 10);
  near(over.tax, 1);

  // Planned sales use up the room for the next one.
  assert.equal(app.taxFreeQty('s-9', [{ key: 's-9', qty: 400 }], 2026), 600);
});

test('fund names read the same from every broker', () => {
  const { app } = loadApp();
  const titles = {
    'ISHARES S&P 500 INFO TECHNOLG SCTR UCITS ETF USD A': 'S&P 500 Information Technology',
    'ISHARES CORE MSCI WORLD UCITS ETF USD (ACC)': 'Core MSCI World',
    'AMUNDI STOXX EUROPE 600 ESG UCITS ETF ACC': 'STOXX Europe 600 ESG',
    'State St SPDR MSCI AllCntryWrld IM (Acc) UCITS ETF': 'MSCI All Country World IMI',
    'iShares Automation & Robotics UCITS ETF USD A': 'Automation & Robotics',
    'ISHARES STOXX 50': 'STOXX 50',
    'iShares Core MSCI Europe EUR (Acc) UCITS ETF': 'Core MSCI Europe',
    'iShares Core EURO STOXX 50 UCITS ETF': 'Core Euro STOXX 50',
    'ISHARES CORE EURO STOXX 50 UCITS ETF EUR (ACC)': 'Core Euro STOXX 50',
    'iShares MSCI World Small Cap UCITS ETF': 'MSCI World Small Cap',
    'Ackermans & Van Haaren NV': 'Ackermans & Van Haaren',
    'Sofina SA': 'Sofina',
    'ASML HOLDING N.V.': 'ASML HOLDING',
  };
  for (const [name, title] of Object.entries(titles)) assert.equal(app.positionTitle(name), title, name);
});

test('what-if sales: one per position, however they were stored', () => {
  const { app } = loadApp();
  const sims = [{ key: 'a', qty: 2 }, { key: 'b', qty: 1 }, { key: 'a', qty: 3 }, { key: 'c', qty: 0 }, null];
  assert.deepEqual(plain(app.mergedSims(sims)), [{ key: 'a', qty: 5 }, { key: 'b', qty: 1 }]);
});

test('sales of a year read per fund, the largest result first', () => {
  const { app, state } = loadApp();
  const sale = (key, year, gain) => ({ key, name: key, year, gain_eur: gain, proceeds_eur: 100, quantity: 2 });
  state.capitalGains = { sales: [sale('a', 2026, 10), sale('b', 2026, -50), sale('a', 2026, 15), sale('a', 2027, 99)] };
  const funds = plain(app.taxSalesByFund(2026));
  assert.deepEqual(funds.map((f) => [f.key, f.gain, f.quantity, f.sales.map((s) => s.index)]), [['b', -50, 2, [1]], ['a', 25, 4, [0, 2]]]);
});

test('the next buy: this month until it is in, what is left of it, then next month', () => {
  const { app } = loadApp();
  const plan = (month, today = '2026-12-06') => ({
    today, this_month: month, expected: { amount: 500 }, buy_day: '2026-12-02', next_buy_day: '2027-01-04',
  });
  const pick = (p) => { const n = app.nextBuy(p); return [n.month, n.day, n.amount, n.counts]; };
  assert.deepEqual(pick(plan({ state: 'open', bought: 0 })), ['2026-12', '2026-12-02', 500, true]);
  assert.deepEqual(pick(plan({ state: 'part', bought: 200 })), ['2026-12', '2026-12-02', 300, false]);
  assert.deepEqual(pick(plan({ state: 'done', bought: 500 })), ['2027-01', '2027-01-04', 500, true]);
});

test('a year per fund: held and sold together, over every broker', () => {
  const { app, state } = loadApp();
  // The same fund: sold out at DEGIRO, still held elsewhere (no ISIN there).
  state.performanceHoldings = [
    { key: 's-1-sold', kind: 'closed', yahoo_ticker: 'EU.AS' },
    { key: 'm-3', kind: 'manual', yahoo_ticker: 'EU.AS' },
  ];
  const snapshot = {
    holdings: [
      { id: 1, is_manual: false, name: 'Europe', isin: 'IE1', closed: true, total_value_eur: 0, price_change_pct: 12, period_change_eur: null, period_sold: { eur: 20 } },
      { id: 3, is_manual: true, name: 'Europe', isin: null, closed: false, total_value_eur: 500, period_change_eur: 30 },
      { id: 2, is_manual: false, name: 'World', isin: 'IE2', closed: false, total_value_eur: 900, price_change_pct: 8, period_change_eur: -80, period_sold: { eur: 10 } },
    ],
  };
  const funds = plain(app.yearFunds(snapshot)).map((f) => [f.name, f.keys, f.value, f.gain, f.pricePct]);
  assert.deepEqual(funds, [['Europe', ['s-1', 'm-3'], 500, 50, 12], ['World', ['s-2'], 900, -70, 8]]);
});

test('the orders of a fund: open and sold parts of one buy together again', () => {
  const { app, state } = loadApp();
  state.performanceHoldings = [
    { key: 's-1', lots: [{ date: '2025-10-30', remaining_qty: 20, buy_price: 10, cost_eur: 200 }, { date: '2026-09-29', remaining_qty: 50, buy_price: 20, cost_eur: 1000 }] },
    { key: 's-1-sold', lots: [{ date: '2025-10-30', sell_date: '2026-02-04', remaining_qty: 80, buy_price: 10, cost_eur: 800, value_eur: 720 }] },
    { key: 's-2', lots: [{ date: '2026-01-05', remaining_qty: 1, buy_price: 5, cost_eur: 5 }] },
  ];
  const all = plain(app.fundOrders(['s-1']));
  assert.deepEqual(all.map((o) => [o.date, o.sell, o.qty, o.eur, o.price]), [
    ['2025-10-30', false, 100, 1000, 10], ['2026-02-04', true, 80, 720, 9], ['2026-09-29', false, 50, 1000, 20],
  ]);
  // The day a period starts from belongs to the one before it.
  assert.equal(app.fundOrders(['s-1'], '2026-02-04').length, 1);
});

test('when most of the money went in, if there was such a moment', () => {
  const { app } = loadApp();
  const buy = (date, eur, price) => ({ date, eur, price, qty: eur / price });
  const main = app.mainOrders([buy('2026-01-06', 500, 35), buy('2026-04-29', 4000, 40), buy('2026-05-07', 5000, 50)]);
  assert.deepEqual([main.lump, main.whole, main.from, main.to], [true, false, '2026-04-29', '2026-05-07']);
  near(main.price, 9000 / 200);
  const even = app.mainOrders(['01', '03', '05', '07'].map((m) => buy(`2026-${m}-02`, 500, 10)));
  assert.deepEqual([even.lump, even.price], [false, 10]);
  assert.equal(app.mainOrders([]), null);
  assert.equal(app.boughtText([buy('2026-01-06', 500, 35), buy('2026-05-07', 5000, 50)], 42, 'EUR'), 'Bought mostly in May at €50.00, now €42.00');
});

test('what the price did: from the close before the period, or from the first buy', () => {
  const { app } = loadApp();
  const series = { dates: ['2025-12-30', '2025-12-31', '2026-01-02', '2026-03-02'], values: [39, 40, 41, 50] };
  near(app.priceMove(series, '2026-01-01', '2026-03-02'), 25);
  assert.equal(app.priceMove(series, '2025-12-30', '2026-03-02'), null);
  const holding = { latest_price: 30, currency: 'EUR', lots: [{ date: '2026-05-01', buy_price: 40, currency: 'EUR' }, { date: '2026-01-01', buy_price: 20, currency: 'EUR' }] };
  near(app.priceSinceFirstBuy(holding), 50);
});

test('a day chart runs on to the close, and a moment is measured from the close before', () => {
  const { app } = loadApp();
  const slice = app.daySlice({ times: [1000, 1300], values: [101, 99], previous: 100, close: 2000 });
  assert.equal(slice.dates.length, 3);
  assert.deepEqual(plain(slice.values), [101, 99, null]);
  assert.deepEqual(plain(app.dayMove(101, 100)), { eur: 1, pct: 1 });
});

test('today for one position is what the list says, also when two brokers hold it', () => {
  const { app, state } = loadApp();
  state.exchangeRates = { EUR: 1 };
  state.holdings = [
    { id: 1, shares: 10, latest_price: 11, currency: 'EUR', price_change_pct: 10 },
    { id: 2, is_manual: true, shares: 20, latest_price: 11, currency: 'EUR', price_change_pct: 10 },
    { id: 3, shares: 1, latest_price: 50, currency: 'EUR', price_change_pct: -5 },
  ];
  const change = app.positionDayChange({ key: 'g:x', members: [{ key: 's-1' }, { key: 'm-2' }] });
  near(change.eur, 30);
  near(change.pct, 10);
  assert.equal(change.price, 10);
  assert.equal(app.positionDayChange({ key: 's-9' }), null);
});

test('a position opens on the period of the list; what is sold has no day', () => {
  const { app } = loadApp();
  assert.equal(app.sheetRangeFor('1D', { kind: 'tracker' }), '1D');
  assert.equal(app.sheetRangeFor('1D', { kind: 'closed' }), '1W');
  assert.equal(app.sheetRangeFor('MONTH', {}), '1M');
  // Sunday the 20th repeats Friday: the day is the last one the market was open.
  assert.deepEqual(plain(app.getChartRangeBounds('1D', ['2026-12-17', '2026-12-18', '2026-12-20'])), ['2026-12-18', '2026-12-20']);
});

test('what was added is told from a month on', () => {
  const { app, state } = loadApp();
  const shown = (range) => { state.selectedChartRange = range; return app.showsFlows(); };
  assert.deepEqual(['1D', '1W', '1M', 'MONTH', 'YTD', 'MAX'].map(shown), [false, false, true, true, true, true]);
});

test('the price only stands next to your money when an order set them apart', () => {
  const { app, state } = loadApp();
  const lot = (date) => ({ date, remaining_qty: 1, cost_eur: 10, buy_price: 10 });
  state.performanceHoldings = [{ key: 's-1', lots: [lot('2026-01-05'), lot('2026-06-01')] }, { key: 's-2', lots: [lot('2026-01-05')] }];
  assert.equal(app.tradedIn(['s-1'], '2026-05-31', '2026-06-30'), true);
  assert.equal(app.tradedIn(['s-1'], '2026-06-01', '2026-06-30'), false);
  assert.equal(app.tradedIn(['s-1'], null, '2026-06-30'), true);
  assert.equal(app.tradedIn(['s-2'], null, '2026-06-30'), false);
  assert.equal(app.tradedIn(['s-1', 's-2'], '2026-01-01', '2026-01-31'), true);
});

test('a guess for the years ahead: the slowest year, never under the monthly buys', () => {
  const { app } = loadApp();
  const pace = (amount, added) => { const p = app.planPace({ expected: amount ? { amount } : null, added }); return [p.value, p.like]; };
  const years = { years: [{ year: 2024, added: 9040 }, { year: 2025, added: 30000 }], past_year: 20000 };
  assert.deepEqual(pace(500, years), [9000, 'like 2024']);
  assert.deepEqual(pace(1000, years), [12000, 'your monthly buys']);
  assert.deepEqual(pace(500, undefined), [6000, 'your monthly buys']);
  assert.deepEqual(pace(0, { years: [], past_year: null }), [0, '']);
});
