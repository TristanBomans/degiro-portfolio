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

test('chart lines are read back exactly where they were drawn', () => {
  const { app } = loadApp();
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 0 }];
  const ys = app.sampleLine(pts, [0, 10, 20, 30]);
  near(ys[0], 0);
  near(ys[1], 10);
  near(ys[2], 0);
  assert.ok(Number.isNaN(ys[3]));
  near(app.sampleLine(pts, [5], true)[0], 5);
  // A line that starts late holds its first value to the left.
  assert.deepEqual(plain([...app.extendEdges(Float64Array.from([NaN, 3, 4, NaN]))]), [3, 3, 4, 4]);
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
