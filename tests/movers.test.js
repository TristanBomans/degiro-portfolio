// What moved the day (src/movers.js) and the summary of its news
// (src/newsSummary.js). Made-up figures; nothing goes over the network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sumMovers, sumCauses, splitMove, currencyMove, hoursOf, byTicker, regionOf, inPounds, pickNews, companyName } = require('../src/movers');
const { exposureOf } = require('../src/exposure');
const { createSummaries, promptFor } = require('../src/newsSummary');
const { openAccounts } = require('../src/accounts');

const NOW = Date.parse('2026-03-04T15:00:00Z');
const at = (hoursAgo) => new Date(NOW - hoursAgo * 3600 * 1000);
const article = (title, more = {}) => ({ title, publisher: 'Reuters', link: 'https://example.com/a', providerPublishTime: at(2), relatedTickers: [], ...more });

test('names lose their legal tail, share classes fall together', () => {
  assert.equal(companyName('NVIDIA Corp'), 'NVIDIA');
  assert.equal(companyName('Taiwan Semiconductor Manufacturing Co Ltd'), 'TSMC');
  assert.equal(companyName('Alphabet Inc Class A'), companyName('Alphabet Inc Class C'));
  assert.equal(companyName('Samsung Electronics Co Ltd Participating Preferred'), companyName('Samsung Electronics Co Ltd'));
  assert.equal(companyName('Amazon.com Inc'), 'Amazon');
  assert.equal(companyName('Roche Holding AG Ordinary Shares new'), 'Roche');
});

test('a share counts for its weight in every fund, against its value before the move', () => {
  const { movers, covered } = sumMovers(
    [{ ticker: 'F1', value: 1000 }, { ticker: 'F2', value: 2000 }],
    { F1: [{ symbol: 'AAA', name: 'Aaa Inc', weight: 0.22 }], F2: [{ symbol: 'AAA', name: 'Aaa Inc', weight: 0.11 }, { symbol: 'BBB', name: 'Bbb', weight: 0.1 }] },
    { AAA: { pct: 10, price: 12.5, currency: 'USD', at: 'x' }, BBB: { pct: -20, at: 'x' } },
  );
  assert.deepEqual(movers.map((m) => [m.name, m.eur, m.pct]), [['Bbb', -50, -20], ['Aaa', 40, 10]]);
  assert.deepEqual([movers[1].price, movers[1].currency], [12.5, 'USD']);
  assert.equal(covered, 21);
});

test('a share of its own counts whole, an unknown fund and a missing price not at all', () => {
  const { movers, covered } = sumMovers(
    [{ ticker: 'OWN', name: 'Own NV', value: 100 }, { ticker: 'GOLD', name: 'Gold', value: 100 }, { ticker: 'F', value: 100 }],
    { OWN: [], GOLD: null, F: [{ symbol: 'CCC', name: 'Ccc', weight: 0.5 }] },
    { OWN: { pct: 25, at: 'x' }, GOLD: { pct: 5, at: 'x' } },
  );
  assert.deepEqual(movers.map((m) => [m.name, m.eur]), [['Own', 20]]);
  assert.equal(covered, 33);
});

test('a share is of the market it trades on, and London is in pounds', () => {
  assert.deepEqual(['ABC', 'BRK-B', 'ABC.DE', 'ABC.L', '1234.TW', '0001.HK'].map(regionOf), ['America', 'America', 'Europe', 'Europe', 'Asia', 'Asia']);
  assert.deepEqual(inPounds(250, 'GBp'), { price: 2.5, currency: 'GBP' });
  assert.deepEqual(inPounds(250, 'USD'), { price: 250, currency: 'USD' });
});

test('a fund is known by its index: hedged has no dollar, a share has its own currency', () => {
  const of = (name, ...more) => exposureOf(name, null, ...more)?.weights;
  assert.deepEqual(of('Some S&P 500 UCITS ETF'), { USD: 1 });
  assert.deepEqual(of('Some S&P 500 EUR Hedged UCITS ETF'), {});
  assert.ok(of('Core MSCI World').USD > 0.6 && of('Core MSCI World').USD < 0.8);
  assert.equal(of('MSCI EM IMI').USD, undefined);
  assert.equal(exposureOf('Some S&P 500 Information Technology ETF', null).kind, 'American technology shares');
  assert.equal(of('Nobody knows'), undefined);
  assert.deepEqual(exposureOf('Own NV', [], 'EUR').weights, {});
  assert.deepEqual(exposureOf('Odd fund', [{ symbol: 'AAA', name: 'A', weight: 0.3 }, { symbol: 'B.PA', name: 'B', weight: 0.1 }]).weights, { USD: 0.3 / 0.4 });
});

test('the hours of a day run from the last trade before it to its price', () => {
  const t = (s) => Date.parse(s);
  const chart = { offset: 0, points: [[t('2026-03-03T09:00Z'), 1], [t('2026-03-03T16:30Z'), 1], [t('2026-03-04T08:00Z'), 1], [t('2026-03-04T10:00Z'), 1]] };
  const from = t('2026-03-03T16:30Z');
  assert.deepEqual(hoursOf(chart, '2026-03-04T09:00:00Z'), { from, to: t('2026-03-04T09:00Z') });
  assert.deepEqual(hoursOf(chart, '2026-03-04'), { from, to: t('2026-03-04T10:00Z') });
  assert.equal(hoursOf(chart, '2026-03-03'), null);
});

test('a stronger dollar lifts a fund in euro, not one in dollars; the parts add up', () => {
  const hours = { from: 10, to: 20 };
  const rates = { USD: [[5, 1.1], [15, 1.0]], JPY: [[5, 100], [15, 100]] };
  const moves = currencyMove({ USD: 0.5, JPY: 0.5 }, 'EUR', rates, hours);
  assert.ok(Math.abs(moves.USD - 5) < 1e-9 && Math.abs(moves.JPY) < 1e-9);
  assert.ok(Math.abs(currencyMove({ USD: 1 }, 'USD', rates, hours).USD) < 1e-9);
  assert.equal(currencyMove({ GBP: 0.5 }, 'EUR', rates, hours), null);

  const fund = { before: 1000, eur: 30, split: null };
  const split = splitMove(fund, moves);
  assert.deepEqual([split.dollar.eur, split.other.eur, split.shares.eur], [50, 0, -20]);
  const { total, causes } = sumCauses([{ ...fund, split }, { before: 1000, eur: 10, split: null }]);
  assert.deepEqual([total.eur, causes.dollar.eur, causes.shares.eur], [40, 50, -10]);
  assert.equal(sumCauses([fund]).causes, null);
});

test('a fund at two brokers is one, the biggest move first', () => {
  const funds = byTicker([
    { ticker: 'A', name: 'A', value: 110, before: 100 },
    { ticker: 'B', name: 'B', value: 150, before: 200 },
    { ticker: 'A', name: 'A', value: 110, before: 100 },
    { ticker: 'C', name: 'C', value: 50, before: 0 },
    { ticker: null, name: 'No ticker', value: 50, before: 40 },
  ]);
  assert.deepEqual(funds.map((f) => [f.ticker, f.eur, f.pct]), [['B', -50, -25], ['A', 20, 10], ['C', 0, 0]]);
});

test('news is about the share, recent, and not about a move the other way', () => {
  const picked = pickNews([
    article('Acme shares fall after recall'),
    article('Acme shares jump on record sales'),
    article('Acme shares rise', { providerPublishTime: at(80) }),
    article('Somebody else entirely', { relatedTickers: ['OTHER', 'ACM'] }),
    article('Acme wins a large order', { link: 'javascript:alert(1)' }),
    article('Should you buy Acme? 3 stocks to watch', { publisher: 'Motley Fool' }),
  ], { name: 'Acme', symbols: ['ACM'], pct: 4, now: NOW });
  assert.equal(picked[0].title, 'Acme shares jump on record sales');
  assert.deepEqual(picked.map((a) => a.title).filter((t) => /rise$|Somebody|order|Should/.test(t)), []);
});

const part = (pct) => ({ pct, eur: pct * 1234.56 });
const news = (title = 'Acme shares jump', { shares = 1, dollar = 0.2 } = {}) => ({
  hours: { from: NOW - 3600e3, to: NOW },
  total: part(shares + dollar),
  causes: { shares: part(shares), dollar: part(dollar), other: part(0) },
  funds: [{ name: 'My World Fund', kind: 'shares from everywhere', eur: 1234.56, pct: 1.2, share: 1, split: null }],
  shares: [{ name: 'Acme', fund: 0, weight: 0.05, move: 4, session: 5, traded: at(1).toISOString() }],
  markets: [{ name: 'Oil', move: null }],
  news: [{ title, publisher: 'Reuters', url: 'https://example.com/a', at: at(2).toISOString() }],
});
const answer = (more) => ({ headline: 'Acme did it.', text: 'Sales.', sources: [1], ...more });

test('no amounts and no fund names leave the app', () => {
  assert.doesNotMatch(promptFor(news()), /1234|1481|eur"|€|My World/i);
});

test('the same day is paid for once, new headlines after an hour or on asking', async () => {
  let clock = NOW;
  let calls = 0;
  const { summary } = createSummaries({ now: () => clock, write: async () => answer({ text: `Written ${++calls}` }) });
  const ask = (more) => summary({ account: 'a', question: 'q', day: '2026-03-04', news: news(), ...more });

  const [first, same] = await Promise.all([ask(), ask()]);
  assert.deepEqual([first.headline, first.text, first.sources], ['Acme did it', 'Written 1', news().news]);
  assert.equal(same, first);
  clock += 6 * 60 * 1000;
  assert.equal((await ask({ news: news('Acme recalled') })).text, 'Written 1');
  assert.equal((await ask({ fresh: true })).text, 'Written 1');
  assert.equal((await ask({ news: news('Acme recalled'), fresh: true })).text, 'Written 2');
  clock += 61 * 60 * 1000;
  assert.equal((await ask({ news: news('Acme again') })).text, 'Written 3');
  assert.equal((await ask({ account: 'b' })).text, 'Written 4');
});

test('a day that turned is explained again, not every minute', async () => {
  let clock = NOW;
  let calls = 0;
  const { summary } = createSummaries({ now: () => clock, write: async () => answer({ text: `Written ${++calls}` }) });
  const ask = (day) => summary({ account: 'a', question: 'q', day: '2026-03-04', news: news('Same', day) });
  await ask();
  clock += 60 * 1000;
  assert.equal((await ask({ shares: -1 })).text, 'Written 1');
  clock += 5 * 60 * 1000;
  assert.equal((await ask({ shares: 1.1 })).text, 'Written 1');
  assert.equal((await ask({ shares: -1 })).text, 'Written 2');
  clock += 6 * 60 * 1000;
  assert.equal((await ask({ shares: -0.1, dollar: -1 })).text, 'Written 3');
});

test('only sources that exist are shown', async () => {
  const { summary } = createSummaries({ now: () => NOW, write: async () => answer({ sources: [0, 9, 1, 1] }) });
  assert.deepEqual((await summary({ account: 'a', question: 'q', day: '2026-03-04', news: news() })).sources, news().news);
});

test('a day has a limit, also when writing fails', async () => {
  let calls = 0;
  const { summary } = createSummaries({ now: () => NOW, write: async () => { calls++; throw new Error('down'); } });
  let last;
  for (let i = 0; i < 60; i++) {
    last = await summary({ account: 'a', question: 'q', day: '2026-03-04', news: news(`Title ${i}`) }).catch(() => 'failed');
  }
  assert.equal(calls, 40);
  assert.equal(last, null);
});

test('summaries are off for an account until switched on', () => {
  const accounts = openAccounts(fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-ai-')));
  accounts.add({ id: 'mine', name: 'Mine' });
  accounts.add({ id: 'other', name: 'Other' });
  assert.equal(accounts.get('mine').aiSummary, false);
  assert.equal(accounts.setAiSummary('mine', true).aiSummary, true);
  assert.equal(accounts.get('other').aiSummary, false);
  assert.throws(() => accounts.setAiSummary('nobody', true), { code: 'not_found' });
});
