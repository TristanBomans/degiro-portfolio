// What moved the day (src/movers.js) and the summary of its news
// (src/newsSummary.js). Made-up figures; nothing goes over the network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sumMovers, byTicker, regionOf, inPounds, pickNews, companyName } = require('../src/movers');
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

const news = (title = 'Acme shares jump', pct = 4) => ({
  funds: [{ name: 'My World Fund', eur: 1234.56, pct: 1, movers: ['ACM'] }],
  movers: [{ symbol: 'ACM', name: 'Acme', eur: 1234.56, pct, at: at(1).toISOString(), news: [{ title, publisher: 'Reuters', url: 'https://example.com/a', at: at(2).toISOString() }] }],
  market: [],
});

test('no amounts and no fund names leave the app', () => {
  assert.doesNotMatch(promptFor(news()), /1234|eur|€|My World/i);
});

test('the same headlines are paid for once, new ones after an hour or on asking', async () => {
  let clock = NOW;
  let calls = 0;
  const { summary } = createSummaries({
    now: () => clock,
    write: async () => ({ summary: `Written ${++calls}`, reasons: [{ symbol: 'ACM', headline: 1, reason: 'Sales.' }, { symbol: 'NOPE', headline: 1, reason: 'x' }] }),
  });
  const ask = (more) => summary({ account: 'a', question: 'q', day: '2026-03-04', news: news(), ...more });

  const [first, same] = await Promise.all([ask(), ask()]);
  assert.equal(first.summary, 'Written 1');
  assert.equal(same, first);
  assert.deepEqual(first.reasons, { ACM: { text: 'Sales.', article: news().movers[0].news[0] } });
  clock += 5 * 60 * 1000;
  assert.equal((await ask({ news: news('Acme recalled') })).summary, 'Written 1');
  assert.equal((await ask({ fresh: true })).summary, 'Written 1');
  assert.equal((await ask({ news: news('Acme recalled'), fresh: true })).summary, 'Written 2');
  clock += 61 * 60 * 1000;
  assert.equal((await ask({ news: news('Acme again') })).summary, 'Written 3');
  assert.equal((await ask({ account: 'b' })).summary, 'Written 4');
});

test('a reason needs the headline it came from', async () => {
  for (const headline of [null, 0, 9]) {
    const { summary } = createSummaries({ now: () => NOW, write: async () => ({ summary: 'x', funds: [{ headline, reason: 'Made up.' }], reasons: [{ symbol: 'ACM', headline, reason: 'Made up.' }] }) });
    const answer = await summary({ account: 'a', question: 'q', day: '2026-03-04', news: news() });
    assert.deepEqual([answer.reasons, answer.funds], [{}, [null]]);
  }
});

test('a day has a limit, also when writing fails', async () => {
  let calls = 0;
  const { summary } = createSummaries({ now: () => NOW, write: async () => { calls++; throw new Error('down'); } });
  let answer;
  for (let i = 0; i < 60; i++) {
    answer = await summary({ account: 'a', question: 'q', day: '2026-03-04', news: news(`Title ${i}`) }).catch(() => 'failed');
  }
  assert.equal(calls, 40);
  assert.equal(answer, null);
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
