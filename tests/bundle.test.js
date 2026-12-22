// Opening the app asks one address for everything (/api/bootstrap). Each part
// must be exactly what its own address answers, also right after a change.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/startServer');

let server;

const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

before(async () => {
  server = await startServer();
  const { db } = server;
  const stock = db.prepare('INSERT INTO stocks (symbol, name, isin, exchange, currency, yahoo_ticker) VALUES (?, ?, ?, ?, ?, ?)');
  const trade = db.prepare('INSERT INTO transactions (stock_id, date, time, quantity, price, currency, value_eur, total_eur, venue, exchange_rate, fees_eur, transaction_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, -1, ?)');
  const price = db.prepare('INSERT INTO stock_prices (stock_id, date, open, high, low, close, volume, currency) VALUES (?, ?, 1, 1, 1, ?, 1, ?)');
  ['AAA', 'BBB'].forEach((symbol, i) => {
    const id = stock.run(symbol, `${symbol} fund`, `IE000000000${i}`, 'XAMS', 'EUR', `${symbol}.AS`).lastInsertRowid;
    trade.run(id, day(-60), '10:00', 10, 100, 'EUR', -1000, -1001, 'XAMS', `t${i}-1`);
    trade.run(id, day(-20), '10:00', i ? 5 : -4, 110, 'EUR', i ? -550 : 440, i ? -551 : 439, 'XAMS', `t${i}-2`);
    for (let d = -60; d < 0; d += 1) price.run(id, day(d), 100 + (d + 60) / 3 + i, 'EUR');
  });
  // On its own this one first gets today's rates; the bundle does not wait for them.
  await server.get('/api/exchange-rates');
});

after(() => server.stop());

const bundle = async (query = '') => (await server.get(`/api/bootstrap?includeOtherBrokers=1${query}`)).json();

async function assertSameAsApart(answer) {
  for (const [route, part] of Object.entries(answer.parts)) {
    const apart = await (await server.get(`${route}?includeOtherBrokers=1`)).json();
    assert.deepEqual(part, apart, route);
  }
}

test('every part is what its own address answers', async () => {
  const span = `${day(-1)}:${day(-8)}`;
  const answer = await bundle(`&spans=${span}`);
  assert.ok(Object.keys(answer.parts).length >= 8);
  assert.equal(answer.parts['/api/holdings'].holdings?.length ?? answer.parts['/api/holdings'].length, 2);
  await assertSameAsApart(answer);
  const apart = await (await server.get(`/api/time-travel?date=${day(-1)}&from=${day(-8)}&includeOtherBrokers=1`)).json();
  assert.deepEqual(answer.snapshots[span], apart);
});

test('a change shows at once, and unchanged data costs a 304', async () => {
  const first = await server.get('/api/bootstrap?includeOtherBrokers=1');
  const { version } = await first.json();
  const etag = first.headers.get('etag');
  const again = await server.get('/api/bootstrap?includeOtherBrokers=1', { headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' } });
  assert.equal(again.status, 304);
  // Another process writes, as the command line tools do.
  server.db.prepare('INSERT INTO stock_prices (stock_id, date, open, high, low, close, volume, currency) VALUES (1, ?, 1, 1, 1, 200, 1, ?)').run(day(0), 'EUR');
  const changed = await bundle();
  assert.notEqual(changed.version, version);
  await assertSameAsApart(changed);
});

test('refreshing prices brings the new numbers along', async () => {
  const { version } = await bundle();
  const result = await (await server.get(`/api/refresh-live-prices?includeOtherBrokers=1&bundle=${version}`, { method: 'POST' })).json();
  assert.equal(result.success, true);
  assert.notEqual(result.bundle.version, version);
  await assertSameAsApart(result.bundle);
});

test('the page names the build the server reports', async () => {
  const html = await (await server.get('/')).text();
  const { build } = await (await server.get('/api/ping')).json();
  assert.ok(html.includes(`<meta name="portfolio-build" content="${build}">`));
  for (const [file] of html.matchAll(/\/static\/(?:app|auth|styles)\.\w+\?v=\w+/g)) {
    const res = await server.get(file);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /immutable/);
  }
});
