// Computed answers are kept until their own database or the day changes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const { createAnswerCache, refuse } = require('../src/answerCache');
const { TextBody } = require('../src/httpText');
const { createPriceBook } = require('../src/priceBook');

function setup() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE t (n)');
  const at = { db, day: 'monday' };
  const cache = createAnswerCache({ getDb: () => at.db, dayKey: () => at.day });
  let computed = 0;
  const count = () => cache.answer('count', () => {
    computed += 1;
    return { n: at.db.prepare('SELECT COUNT(*) FROM t').pluck().get() };
  });
  return { at, db, cache, count, computed: () => computed };
}

test('an answer is computed once until the database changes', () => {
  const { db, count, computed } = setup();
  assert.equal(count(), count());
  assert.equal(computed(), 1);
  db.exec('INSERT INTO t VALUES (1)');
  assert.equal(String(count().body.plain), '{"n":1}');
  assert.equal(computed(), 2);
});

test('a new day computes again; the same text keeps its compressed form', () => {
  const { at, count, computed } = setup();
  const { body } = count();
  at.day = 'tuesday';
  assert.equal(count().body, body);
  assert.equal(computed(), 2);
});

test('two accounts never share an answer', () => {
  const { at, count } = setup();
  count();
  at.db = new Database(':memory:');
  at.db.exec('CREATE TABLE t (n); INSERT INTO t VALUES (1), (2)');
  assert.equal(String(count().body.plain), '{"n":2}');
});

test('a refusal keeps its status', () => {
  const { cache } = setup();
  const entry = cache.answer('x', () => refuse(404, { error: 'none' }));
  assert.equal(entry.status, 404);
  assert.equal(String(entry.body.plain), '{"error":"none"}');
});

test('compressed text is the same text', () => {
  const text = JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ i, name: 'fund' })));
  const body = new TextBody(text, 'application/json');
  assert.equal(String(zlib.brotliDecompressSync(body.encoded('br'))), text);
  assert.equal(String(zlib.gunzipSync(body.encoded('gzip'))), text);
});

test('the price book follows added, late, removed and outside prices', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-prices-'));
  const file = path.join(dir, 'prices.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE prices (id INTEGER PRIMARY KEY AUTOINCREMENT, stock_id, date, close, currency)');
  const add = (to, stock, date, close) => to.prepare("INSERT INTO prices (stock_id, date, close, currency) VALUES (?, ?, ?, 'EUR')").run(stock, date, close);
  const read = createPriceBook(db, 'prices', 'stock_id');
  const closes = (stock) => (read().get(stock) || []).map((row) => row.close);
  add(db, 1, '2026-01-02', 2);
  add(db, 2, '2026-01-02', 20);
  assert.deepEqual(closes(1), [2]);
  add(db, 1, '2026-01-03', 3);
  add(db, 1, '2026-01-01', 1);
  assert.deepEqual(closes(1), [1, 2, 3]);
  db.prepare('DELETE FROM prices WHERE close = 2').run();
  assert.deepEqual(closes(1), [1, 3]);
  // One out, one in: the count is the same, the rows are not.
  db.prepare('DELETE FROM prices WHERE close = 3').run();
  add(db, 1, '2026-01-04', 4);
  assert.deepEqual(closes(1), [1, 4]);
  const other = new Database(file);
  add(other, 2, '2026-01-05', 25);
  other.close();
  assert.deepEqual(closes(2), [20, 25]);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
