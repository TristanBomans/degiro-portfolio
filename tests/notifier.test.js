// What the notifier sends and when (src/notifier.js), with a fake push.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const notifier = require('../src/notifier');

const WEEK = {
  dates: ['2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
  values: [1000, 1010, 1020, 1530, 1540, 1600],
  invested: [1000, 1000, 1000, 1500, 1500, 1500],
};
const at = (date, weekday, hour) => ({ date, weekday, hour, minute: 0 });

test('a big day: weekday evening, at least 2% from the market', () => {
  const friday = at('2026-12-04', 'Fri', 19);
  const message = notifier.bigMoveMessage(WEEK, friday);
  assert.equal(message.key, 'move:2026-12-04');
  assert.match(message.title, /\+3\.90%/);
  assert.doesNotMatch(message.body, /€/);
  assert.equal(notifier.bigMoveMessage(WEEK, at('2026-12-04', 'Fri', 15)), null);
  assert.equal(notifier.bigMoveMessage(WEEK, at('2026-12-05', 'Sat', 19)), null);
  assert.equal(notifier.bigMoveMessage(WEEK, friday, 5), null);
});

test('the week leaves the money added out', () => {
  const message = notifier.weeklyMessage(WEEK, at('2026-12-04', 'Fri', 18));
  // 1600 − 1000 − 500 added = 100 on 1000 + 500 at work.
  assert.match(message.title, /\+6\.67%/);
  assert.equal(message.key, 'weekly:2026-W49');
  assert.equal(notifier.weeklyMessage(WEEK, at('2026-12-03', 'Thu', 18)), null);
});

test('buy day: the morning of the usual day, unless the buy is in', () => {
  const plan = { detected: { amount: 500, day: 2 }, monthly_amount: null };
  const quiet = { dates: ['2026-11-30', '2026-12-01'], values: [1, 1], invested: [1000, 1000] };
  const message = notifier.buyDayMessage(quiet, at('2026-12-02', 'Wed', 9), plan);
  assert.equal(message.key, 'buyday:2026-12');
  assert.equal(message.url, '/#plan');
  assert.doesNotMatch(message.body, /€/);
  assert.equal(notifier.buyDayMessage(quiet, at('2026-12-02', 'Wed', 8), plan), null);
  assert.equal(notifier.buyDayMessage(quiet, at('2026-12-03', 'Thu', 10), plan), null);
  // The 2nd of May 2027 is a Sunday: the buy day moves to Monday the 3rd.
  assert.equal(notifier.buyDayMessage(quiet, at('2027-05-02', 'Sun', 10), plan), null);
  assert.equal(notifier.buyDayMessage(quiet, at('2027-05-03', 'Mon', 10), plan).key, 'buyday:2027-05');
  const bought = { dates: ['2026-12-01', '2026-12-02'], values: [1000, 1500], invested: [1000, 1500] };
  assert.equal(notifier.buyDayMessage(bought, at('2026-12-02', 'Wed', 10), plan), null);
});

test('a missed monthly buy, five days after the buy day', () => {
  const plan = { detected: { amount: 500, day: 2 }, monthly_amount: null };
  const history = { dates: ['2026-11-30', '2026-12-01'], values: [1, 1], invested: [1000, 1000] };
  assert.equal(notifier.missedBuyMessage(history, at('2026-12-06', 'Sun', 10), plan), null);
  const late = notifier.missedBuyMessage(history, at('2026-12-07', 'Mon', 10), plan);
  assert.equal(late.key, 'missed:2026-12');
  assert.equal(late.url, '/#plan');
});

test('a message goes out once, and only when a phone took it', async () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE notification_log (key TEXT PRIMARY KEY, sent_at TEXT)');
  const sent = [];
  let accept = false;
  const push = {
    hasSubscribers: () => true,
    broadcast: async (_db, payload) => { if (accept) sent.push(payload); return { sent: accept ? 1 : 0, failed: accept ? 0 : 1 }; },
  };
  const run = notifier.createNotifier({
    getDb: () => db,
    push,
    computeHistory: () => WEEK,
    readPlan: () => ({ detected: null, monthly_amount: null }),
    log: { log() {}, error() {} },
  });
  // Friday 4 Dec 2026, 19:00 in Brussels.
  const RealDate = Date;
  global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : ['2026-12-04T18:00:00Z'])); }
    static now() { return new RealDate('2026-12-04T18:00:00Z').getTime(); }
  };
  try {
    await run.tick();
    assert.equal(sent.length, 0);
    accept = true;
    await run.tick();
    assert.deepEqual(sent.map((m) => m.tag).sort(), ['portfolio-move', 'portfolio-week']);
    await run.tick();
    assert.equal(sent.length, 2);
  } finally {
    global.Date = RealDate;
  }
});
