const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'degiro-saxo-test-'));
process.env.DEGIRO_PORTFOLIO_DB_DIR = dir;
const { initDb, getDb } = require('../src/database');
const { col } = require('../src/config');
const { rowsFromLines, parseSaxoRows, saxoTradesToCanonical } = require('../src/saxo');
const { importSaxoReport, clearDegiroTrades } = require('../src/importData');

// Positioned text the way the PDF gives it: one array per line, x per cell.
const HEADER = [[28, 'Type'], [183, 'Instrument'], [377, 'Acties'], [656, 'Aantal'], [777, 'Cash']];
const line = (...cells) => cells.map(([x, text]) => ({ x, text }));
const day = (date, amount, cash) => line([28, date], [650, amount], [770, cash]);
const trade = (name, action, amount) => line([28, 'Transactie'], [183, name], [377, action], [650, amount], [797, '-']);
const move = (action, amount) => line([28, 'Storting/opname'], [377, action], [650, amount], [797, '-']);

const REPORT = [
  line([40, 'Transacties, EUR']),
  line(...HEADER),
  day('02-dec-2026', '1.230,00', '1.250,00'),
  trade('Sofina SA', 'Verkoop 5 @ 250,00 EUR', '1.240,00'),
  line([28, 'Dividend'], [183, 'Sofina SA'], [377, 'Uitkering'], [650, '-10,00'], [797, '-']),
  day('14-mrt-2026', '-1.990,00', '20,00'),
  trade('iShares Core MSCI EM IMI UCITS ETF', 'Koop 20 @ 49,50 EUR', '-991,00'),
  // The day runs on over a page break, with the page header in between.
  line([35, 'Saxo Bank A/S BE Branch / Italiëlei 124'], [622, 'Pagina 2 van 6']),
  line(...HEADER),
  trade('iShares Core MSCI EM IMI UCITS', 'Koop 20 @ 49,50 EUR', '-999,00'),
  line([183, 'ETF']),
  day('10-mrt-2026', '2.010,00', '2.010,00'),
  move('Storting', '2.000,00'),
  move('Storting', '2.000,00'),
  move('Opname', '-1.990,00'),
];

test('a Saxo report reads into trades, deposits and skipped rows', () => {
  const { trades, cash, skipped } = parseSaxoRows(rowsFromLines(REPORT));
  assert.equal(trades.length, 3);
  assert.deepEqual(trades[0], {
    date: '2026-12-02', name: 'Sofina SA', isin: 'BE0003717312',
    quantity: -5, price: 250, currency: 'EUR', amount: 1240,
  });
  // A name that wraps onto a second line is joined back.
  assert.equal(trades[2].name, 'iShares Core MSCI EM IMI UCITS ETF');
  assert.equal(trades[2].isin, 'IE00BKM4GZ66');
  assert.deepEqual(cash.map((c) => [c.date, c.amount]), [['2026-03-10', 2000], ['2026-03-10', 2000], ['2026-03-10', -1990]]);
  assert.deepEqual(skipped.map((s) => s.type), ['Dividend']);
});

test('a day whose rows do not add up is refused', () => {
  const broken = REPORT.map((l) => (l[1]?.text === 'Sofina SA' && l[0].text === 'Transactie'
    ? trade('Sofina SA', 'Verkoop 5 @ 250,00 EUR', '1.200,00') : l));
  assert.throws(() => parseSaxoRows(rowsFromLines(broken)), /2026-12-02 add up to 1190\.00, not 1230\.00/);
});

test('Saxo trades carry fees and a stable ID per fill', () => {
  const { trades } = parseSaxoRows(rowsFromLines(REPORT));
  const [sell, buyA, buyB] = saxoTradesToCanonical(trades, col);
  assert.equal(sell[col('value_eur')], 1250);
  assert.equal(sell[col('fees_eur')], -10);
  assert.equal(buyA[col('value_eur')], -990);
  assert.equal(buyA[col('fees_eur')], -1);
  // Two equal fills on one day stay two fills.
  assert.notEqual(buyA[col('transaction_id')], buyB[col('transaction_id')]);
  assert.equal(buyB[col('fees_eur')], -9);
});

test('importing the same Saxo report twice adds nothing the second time', async () => {
  initDb();
  const db = getDb();
  const report = parseSaxoRows(rowsFromLines(REPORT));
  const first = await importSaxoReport(report);
  assert.equal(first.newTransactions, 3);
  assert.equal(first.newMovements, 3);
  const again = await importSaxoReport(parseSaxoRows(rowsFromLines(REPORT)));
  assert.equal(again.newTransactions, 0);
  assert.equal(again.newMovements, 0);
  assert.equal(db.prepare('SELECT SUM(quantity) q FROM transactions').get().q, 35);
  assert.equal(db.prepare("SELECT SUM(amount) a FROM cash_movements WHERE type = 'deposit'").get().a, 4000);
  assert.equal(db.prepare("SELECT yahoo_ticker FROM stocks WHERE isin = 'BE0003717312'").get().yahoo_ticker, 'SOF.BR');
});

test('reading a DEGIRO export in again keeps the Saxo trades', async () => {
  initDb();
  const db = getDb();
  await importSaxoReport(parseSaxoRows(rowsFromLines(REPORT)));
  const saxoQty = db.prepare("SELECT SUM(quantity) q FROM transactions WHERE venue = 'Saxo'").get().q;
  // A DEGIRO-only fund, and a DEGIRO buy of a fund Saxo holds too.
  db.prepare("INSERT INTO stocks (symbol, name, isin, exchange, currency) VALUES ('IWDA', 'ISHARES CORE MSCI WORLD', 'IE00B4L5Y983', 'EAM', 'EUR')").run();
  const world = db.prepare("SELECT id FROM stocks WHERE isin = 'IE00B4L5Y983'").get().id;
  const em = db.prepare("SELECT id FROM stocks WHERE isin = 'IE00BKM4GZ66'").get().id;
  const insert = db.prepare("INSERT INTO transactions (stock_id, date, quantity, price, currency, total_eur, venue, transaction_id) VALUES (?, '2026-01-05T10:00:00', ?, 10, 'EUR', -100, 'XAMS', ?)");
  insert.run(world, 10, 'degiro-1');
  insert.run(em, 4, 'degiro-2');
  db.prepare("INSERT INTO stock_prices (stock_id, date, close) VALUES (?, '2026-01-05', 80)").run(world);

  assert.equal(clearDegiroTrades(), 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions WHERE venue != 'Saxo'").get().n, 0);
  assert.equal(db.prepare("SELECT SUM(quantity) q FROM transactions").get().q, saxoQty);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM stocks WHERE isin = 'IE00B4L5Y983'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_prices WHERE stock_id = ?').get(world).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM stocks WHERE isin = 'IE00BKM4GZ66'").get().n, 1);
});
