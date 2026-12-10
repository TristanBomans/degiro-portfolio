const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'degiro-saxo-api-test-'));
process.env.DEGIRO_PORTFOLIO_DB_DIR = dir;
const { initDb, getDb, runWithDb } = require('../src/database');
const { createSaxoClient, saxoConfig } = require('../src/saxoApi');
const { mapTransactions, syncSaxo, yahooFromSymbol, brusselsTime } = require('../src/saxoSync');
const { importBatch, addSaxoCashMovements, importSaxoReport } = require('../src/importData');

const IMIE = { Uic: 46645, AssetType: 'Etf', Symbol: 'IMIE:xpar', Description: 'SPDR MSCI ACWI IMI UCITS ETF', Currency: 'EUR', ISINCode: '' };

const deposit = (date, amount, before) => ({
  TransactionType: 'CashTransfer', Event: 'Deposit', Date: date, BookedAmount: amount, Currency: 'EUR',
  Cash: { Before: { Balance: before }, After: { Balance: before + amount } },
});
const buy = (date, id, qty, price, booked, before, extra = {}) => ({
  TransactionType: 'Trade', Event: 'Buy', Date: date, TradeId: id, BookedAmount: booked, TotalCost: -(Math.abs(booked) - qty * price),
  Currency: 'EUR', Instrument: IMIE,
  Cash: { Before: { Balance: before }, After: { Balance: before + booked } },
  Trades: [{ TradeId: id, TradedQuantity: qty, Price: price, TradedValue: qty * price, TradeExecutionTime: `${date}T09:31:05Z`, Instrument: IMIE }],
  ...extra,
});

// A stand-in for Saxo's auth server and gateway.
function fakeSaxo({ transactions = [], positions = [], refreshStatus = 200 } = {}) {
  const calls = [];
  let tokenN = 0;
  const json = (body, status = 200) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) });
  async function fetch(url, opts = {}) {
    const u = new URL(url);
    calls.push({ url: u, opts });
    if (u.pathname === '/token') {
      const form = new URLSearchParams(opts.body);
      if (form.get('grant_type') === 'refresh_token' && refreshStatus !== 200) return json({ error: 'invalid_grant' }, refreshStatus);
      tokenN++;
      return json({ access_token: `access-${tokenN}`, refresh_token: `refresh-${tokenN}`, expires_in: 1200, refresh_token_expires_in: 2400, token_type: 'Bearer' });
    }
    if (u.pathname.endsWith('/port/v1/clients/me')) return json({ ClientKey: 'ck-1', ClientId: '23061174', Name: 'Test Client', DefaultCurrency: 'EUR' });
    if (u.pathname.endsWith('/hist/v1/transactions')) {
      const from = u.searchParams.get('FromDate');
      const to = u.searchParams.get('ToDate');
      return json({ Data: transactions.filter((t) => t.Date >= from && t.Date <= to) });
    }
    if (u.pathname.endsWith('/port/v1/positions/me')) return json({ Data: positions });
    if (u.pathname.endsWith('/ref/v1/instruments')) return json({ Data: u.searchParams.get('Keywords') === 'IE00B3YLTY66' ? [{ Identifier: IMIE.Uic }] : [] });
    return json({ Message: 'not found' }, 404);
  }
  return { fetch, calls };
}

function client(fake, clock) {
  const config = saxoConfig({ SAXO_APP_KEY: 'key', SAXO_APP_SECRET: 'secret', DEGIRO_PORTFOLIO_PUBLIC_URL: 'https://invest.example' });
  return createSaxoClient({ config, fetch: fake.fetch, now: () => clock.t });
}

function freshDb(name) {
  const file = path.join(dir, `${name}.db`);
  return (fn) => runWithDb(file, fn);
}

async function connect(saxo) {
  const url = new URL(saxo.startSignIn());
  const entry = saxo.takeState(url.searchParams.get('state'));
  await saxo.finishSignIn('the-code', entry);
}

const importers = { importBatch, addCash: addSaxoCashMovements };

test('Saxo symbols map to Yahoo listings and times to Brussels', () => {
  assert.equal(yahooFromSymbol('IMIE:xpar'), 'IMIE.PA');
  assert.equal(yahooFromSymbol('AAPL:xnas'), 'AAPL');
  assert.equal(yahooFromSymbol('ODAX/X13C8950:xeur'), null);
  assert.equal(brusselsTime('2026-12-10T09:31:05Z'), '2026-12-10T10:31:05');
  assert.equal(brusselsTime('2026-07-10T09:31:05Z'), '2026-07-10T11:31:05');
});

test('sign-in sends the code with the app secret, keeps the client, and a state works once', async () => {
  await freshDb('signin')(async () => {
    initDb();
    const fake = fakeSaxo();
    const clock = { t: Date.parse('2026-12-10T08:00:00Z') };
    const saxo = client(fake, clock);
    const url = new URL(saxo.startSignIn());
    assert.equal(url.origin, 'https://live.logonvalidation.net');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://invest.example/saxo/callback');
    const state = url.searchParams.get('state');
    const entry = saxo.takeState(state);
    assert.throws(() => saxo.takeState(state), /expired/);
    await saxo.finishSignIn('the-code', entry);

    const tokenCall = fake.calls.find((c) => c.url.pathname === '/token');
    assert.equal(tokenCall.opts.headers.Authorization, `Basic ${Buffer.from('key:secret').toString('base64')}`);
    assert.equal(new URLSearchParams(tokenCall.opts.body).get('code'), 'the-code');
    const status = saxo.status();
    assert.equal(status.connected, true);
    assert.equal(status.client_id, '23061174');
    assert.equal(saxo.storedTokens().client_key, 'ck-1');
  });
});

test('without a secret the sign-in uses PKCE and refreshes with the same verifier', async () => {
  await freshDb('pkce')(async () => {
    initDb();
    const fake = fakeSaxo();
    const clock = { t: Date.parse('2026-12-10T08:00:00Z') };
    const config = saxoConfig({ SAXO_APP_KEY: 'key', SAXO_REDIRECT_URI: 'http://localhost:3000/saxo/callback', SAXO_ENV: 'sim' });
    const saxo = createSaxoClient({ config, fetch: fake.fetch, now: () => clock.t });
    const url = new URL(saxo.startSignIn());
    assert.equal(url.origin, 'https://sim.logonvalidation.net');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    await saxo.finishSignIn('c', saxo.takeState(url.searchParams.get('state')));
    clock.t += 16 * 60 * 1000;
    await saxo.keepAlive();
    const [first, second] = fake.calls.filter((c) => c.url.pathname === '/token').map((c) => new URLSearchParams(c.opts.body));
    assert.equal(first.get('client_id'), 'key');
    assert.ok(first.get('code_verifier'));
    assert.equal(second.get('grant_type'), 'refresh_token');
    assert.equal(second.get('code_verifier'), first.get('code_verifier'));
  });
});

test('tokens refresh before they run out, once at a time, and a refused refresh ends the connection', async () => {
  await freshDb('refresh')(async () => {
    initDb();
    const fake = fakeSaxo();
    const clock = { t: Date.parse('2026-12-10T08:00:00Z') };
    const saxo = client(fake, clock);
    await connect(saxo);
    assert.deepEqual(await saxo.keepAlive(), { refreshed: false });

    clock.t += 15 * 60 * 1000;
    // Two callers at once spend one refresh token, not two.
    await Promise.all([saxo.keepAlive(), saxo.get('/port/v1/clients/me')]);
    const refreshes = fake.calls.filter((c) => c.url.pathname === '/token' && /refresh_token/.test(c.opts.body));
    assert.equal(refreshes.length, 1);
    assert.equal(new URLSearchParams(refreshes[0].opts.body).get('refresh_token'), 'refresh-1');
    assert.equal(saxo.storedTokens().refresh_token, 'refresh-2');

    const refused = client(fakeSaxo({ refreshStatus: 400 }), clock);
    clock.t += 15 * 60 * 1000;
    await assert.rejects(refused.keepAlive(), /refused the token request \(400\)/);
    const status = refused.status();
    assert.equal(status.connected, false);
    assert.equal(status.lost.reason, 'refused');
  });
});

test('transactions map to fills, deposits and skipped rows, and today waits', () => {
  const mapped = mapTransactions([
    deposit('2026-12-09', 500, 0),
    buy('2026-12-10', 'T1', 43, 11.525, -498.16, 500),
    { TransactionType: 'CashAmount', EventDisplay: 'Custody fee', Date: '2026-12-31', BookedAmount: -1.2 },
    buy('2026-12-11', null, 2, 11.6, -25.79, 1.84, { IsIntradayData: true, TradeId: null }),
  ]);
  assert.equal(mapped.problems.length, 0);
  assert.deepEqual(mapped.cash, [{ date: '2026-12-09', description: 'Saxo storting', amount: 500 }]);
  assert.equal(mapped.fills.length, 1);
  const [fill] = mapped.fills;
  assert.equal(fill.quantity, 43);
  assert.equal(fill.total, -498.16);
  // 43 × 11.525 plus €2.00 commission and €0.59 tax.
  assert.equal(fill.value, -495.57);
  assert.equal(fill.fees, -2.59);
  assert.equal(fill.date, '2026-12-10T10:31:05');
  assert.equal(mapped.skipped.length, 1);
  assert.deepEqual(mapped.waiting.map((w) => w.quantity), [2]);
});

// The shape Saxo really sends for a same-day buy and deposit.
test('today\'s buy and deposit come in, the buy with the costs on its position', () => {
  const openPositions = new Map([['7852812996', { openPriceInclCosts: 11.585232558139534, currency: 'EUR' }]]);
  const mapped = mapTransactions([
    {
      TransactionType: 'Trade', Event: 'Buy', Date: '2026-12-09', IsIntradayData: true, IntradayAmount: 43, TradeId: '5470871050', PositionId: '7852812996',
      Instrument: { AssetType: 'Etf', Description: 'State St SPDR MSCI AllCntryWrld IM (Acc) UCITS ETF', Symbol: 'IMIE:xpar', Uic: 448830 },
      Trades: [{ TradeId: '5470871050', TradedQuantity: 43, Price: 11.525, TradedValue: 495.575, TradeEventType: 'Bought', TradeExecutionTime: '2026-12-09T16:23:15.346666Z' }],
    },
    {
      TransactionType: 'CashTransfer', Event: 'Deposit', FundingSubType: 'DepositFromExternal', Date: '2026-12-09',
      IsIntradayData: true, IntradayAmount: 500, Currency: 'EUR', Instrument: { AssetType: 'Cash', Uic: 0 },
    },
  ], { openPositions });
  assert.deepEqual(mapped.waiting, []);
  assert.deepEqual(mapped.skipped, []);
  assert.deepEqual(mapped.cash, [{ date: '2026-12-09', description: 'Saxo storting', amount: 500 }]);
  const [fill] = mapped.fills;
  assert.equal(fill.estimated, true);
  assert.equal(fill.quantity, 43);
  assert.equal(fill.value, -495.57);
  // What Saxo booked the next day: €2.00 commission and €0.59 tax.
  assert.equal(fill.total, -498.16);
  assert.equal(fill.date, '2026-12-09T17:23:15');
});

test('once Saxo books a trade stored the same day, its amounts replace the estimate', async () => {
  await freshDb('booked-later')(async () => {
    initDb();
    const instrument = { ...IMIE, ISINCode: 'IE00B3YLTY66' };
    const intraday = {
      TransactionType: 'Trade', Event: 'Buy', Date: '2026-12-10', IsIntradayData: true, TradeId: 'T9', PositionId: 'P9', Instrument: instrument,
      Trades: [{ TradeId: 'T9', TradedQuantity: 43, Price: 11.525, TradedValue: 495.575, TradeExecutionTime: '2026-12-10T09:31:05Z' }],
    };
    const positions = [{ PositionId: 'P9', PositionBase: { Uic: IMIE.Uic, AssetType: 'Etf', Amount: 43, OpenPriceIncludingCosts: 11.59 } }];
    const fake = fakeSaxo({ transactions: [intraday], positions });
    const clock = { t: Date.parse('2026-12-10T12:00:00Z') };
    const saxo = client(fake, clock);
    await connect(saxo);
    const first = await syncSaxo(saxo, { ...importers, now: clock.t });
    assert.equal(first.added, 1);
    const db = getDb();
    assert.equal(db.prepare("SELECT total_eur FROM transactions WHERE transaction_id = 'saxo:T9'").get().total_eur, -498.37);

    const booked = { ...buy('2026-12-10', 'T9', 43, 11.525, -498.16, 0), Instrument: instrument };
    booked.Trades[0].Instrument = instrument;
    const later = client(fakeSaxo({ transactions: [booked], positions }), clock);
    await connect(later);
    const second = await syncSaxo(later, { ...importers, now: clock.t });
    assert.equal(second.added, 0);
    assert.equal(second.corrected, 1);
    const row = db.prepare("SELECT total_eur, fees_eur FROM transactions WHERE transaction_id = 'saxo:T9'").get();
    assert.deepEqual([row.total_eur, row.fees_eur], [-498.16, -2.59]);
  });
});

test('a transaction that does not move the balance as it says is a problem', () => {
  const tx = buy('2026-12-10', 'T1', 43, 11.525, -498.16, 500);
  tx.Cash.After.Balance = 10;
  assert.match(mapTransactions([tx]).problems[0], /500 \+ -498\.16 is not 10/);
});

test('booked rows with both balances at 0 are not checked (Saxo leaves them empty)', () => {
  // As Saxo returned them on 10 Dec 2026 for the day before.
  const zero = { Before: { Balance: 0 }, After: { Balance: 0 } };
  const dep = { ...deposit('2026-12-09', 500, 0), Cash: zero };
  const trade = { ...buy('2026-12-09', 'T1', 43, 11.525, -498.17, 0), Cash: zero };
  const mapped = mapTransactions([dep, trade]);
  assert.deepEqual(mapped.problems, []);
  assert.equal(mapped.fills.length, 1);
  assert.equal(mapped.cash.length, 1);
});

test('a booked EUR buy takes its gross from TradedValue, so the costs match Saxo to the cent', () => {
  const trade = buy('2026-12-09', 'T1', 43, 11.525, -498.17, 0, { TotalCost: -2.59 });
  trade.Trades[0].TradedValue = -495.58;
  const [fill] = mapTransactions([trade]).fills;
  assert.deepEqual([fill.value, fill.total, fill.fees], [-495.58, -498.17, -2.59]);
});

test('a sync adds new trades and deposits once, and finds the ISIN through a fund already held', async () => {
  await freshDb('sync')(async () => {
    initDb();
    const db = getDb();
    // IMIE already held at DEGIRO: the Saxo trade joins that position.
    db.prepare("INSERT INTO stocks (symbol, name, isin, exchange, currency, yahoo_ticker) VALUES ('IMIE', 'SPDR ACWI IMI', 'IE00B3YLTY66', 'EPA', 'EUR', 'IMIE.PA')").run();
    const fake = fakeSaxo({
      transactions: [deposit('2026-12-09', 500, 0), buy('2026-12-10', 'T1', 43, 11.525, -498.16, 500)],
      positions: [{ PositionBase: { Uic: IMIE.Uic, AssetType: 'Etf', Amount: 43 }, DisplayAndFormat: { Description: IMIE.Description } }],
    });
    const clock = { t: Date.parse('2026-12-11T08:00:00Z') };
    const saxo = client(fake, clock);
    await connect(saxo);

    const first = await syncSaxo(saxo, { ...importers, now: clock.t });
    assert.equal(first.added, 1);
    assert.equal(first.movements, 1);
    const row = db.prepare("SELECT t.*, s.isin FROM transactions t JOIN stocks s ON s.id = t.stock_id WHERE t.transaction_id = 'saxo:T1'").get();
    assert.equal(row.isin, 'IE00B3YLTY66');
    assert.equal(row.quantity, 43);
    assert.equal(row.venue, 'Saxo');
    assert.equal(db.prepare("SELECT source FROM import_batches WHERE id = ?").get(row.import_batch_id).source, 'saxo');

    const again = await syncSaxo(saxo, { ...importers, now: clock.t });
    assert.equal(again.added, 0);
    assert.equal(again.movements, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM cash_movements WHERE description = 'Saxo storting'").get().n, 1);
  });
});

test('a sync refuses when the trades do not add up to what Saxo holds', async () => {
  await freshDb('mismatch')(async () => {
    initDb();
    const fake = fakeSaxo({
      transactions: [deposit('2026-12-09', 500, 0), buy('2026-12-10', 'T1', 43, 11.525, -498.16, 500)],
      positions: [{ PositionBase: { Uic: IMIE.Uic, AssetType: 'Etf', Amount: 50 } }],
    });
    const clock = { t: Date.parse('2026-12-11T08:00:00Z') };
    const saxo = client(fake, clock);
    await connect(saxo);
    await assert.rejects(syncSaxo(saxo, { ...importers, now: clock.t }), /history says 43, Saxo holds 50/);
    assert.equal(getDb().prepare('SELECT COUNT(*) n FROM transactions').get().n, 0);
    assert.match(saxo.status().last_sync.error, /do not match/);
  });
});

test('trades from an earlier PDF report are not added again by the API', async () => {
  await freshDb('pdf-then-api')(async () => {
    initDb();
    await importSaxoReport({
      trades: [{ date: '2026-12-10', name: 'SPDR MSCI ACWI IMI UCITS ETF', isin: null, quantity: 43, price: 11.525, currency: 'EUR', amount: -498.16 }],
      cash: [{ date: '2026-12-09', description: 'Saxo storting', amount: 500 }],
      skipped: [],
    });
    const fake = fakeSaxo({
      transactions: [deposit('2026-12-09', 500, 0), buy('2026-12-10', 'T1', 43, 11.525, -498.16, 500)],
      positions: [{ PositionBase: { Uic: IMIE.Uic, AssetType: 'Etf', Amount: 43 } }],
    });
    const clock = { t: Date.parse('2026-12-11T08:00:00Z') };
    const saxo = client(fake, clock);
    await connect(saxo);
    const result = await syncSaxo(saxo, { ...importers, now: clock.t });
    assert.equal(result.added, 0);
    assert.equal(result.movements, 0);
    assert.equal(getDb().prepare('SELECT SUM(quantity) q FROM transactions').get().q, 43);
  });
});
