// Phone notifications, pushed by this server (see push.js). Every ten minutes
// the notifier looks at the portfolio and sends what is due: a big day, the
// week's result, your usual buy day, a monthly buy that has not come in five
// days later (so at most two plan messages a month), new DEGIRO fills in the
// mailbox. Each message goes out once (notification_log). Only percentages
// reach the lock screen, never amounts.
const { monthStatus, buyDayIn } = require('./plan');

const TICK_MS = 10 * 60 * 1000;
const TIME_ZONE = 'Europe/Brussels';
const MOVE_THRESHOLD = 2;

// ─── Log ────────────────────────────────────────────────────────────────

function alreadySent(db, key) {
  return Boolean(db.prepare('SELECT 1 FROM notification_log WHERE key = ?').get(key));
}

function markSent(db, key) {
  db.prepare('INSERT OR IGNORE INTO notification_log (key) VALUES (?)').run(key);
}

// ─── Time ───────────────────────────────────────────────────────────────

function brusselsNow(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: parts.weekday, // Mon … Sun
  };
}

function isoWeekKey(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function mondayOf(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// ─── Wording ────────────────────────────────────────────────────────────

const pct = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}%`;

// What the market did between two closes, without money added.
function marketChange(history, fromIdx, toIdx) {
  const flow = history.invested[toIdx] - history.invested[fromIdx];
  const eurChange = history.values[toIdx] - history.values[fromIdx] - flow;
  const base = history.values[fromIdx] + Math.max(0, flow);
  return { eur: eurChange, pct: base > 0 ? (eurChange / base) * 100 : 0, flow, value: history.values[toIdx] };
}

// ─── What is due ────────────────────────────────────────────────────────

function bigMoveMessage(history, now, threshold = MOVE_THRESHOLD) {
  if (!['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(now.weekday) || now.hour < 18) return null;
  const last = history.dates.length - 1;
  if (last < 1 || history.dates[last] !== now.date) return null;
  const change = marketChange(history, last - 1, last);
  if (Math.abs(change.pct) < threshold) return null;
  return {
    key: `move:${now.date}`,
    title: `Portfolio ${pct(change.pct)} today`,
    body: `A bigger day than usual: ${pct(change.pct)} from the market.`,
    tag: 'portfolio-move',
  };
}

function weeklyMessage(history, now) {
  if (now.weekday !== 'Fri' || now.hour < 18) return null;
  const monday = mondayOf(now.date);
  let from = -1;
  for (let i = history.dates.length - 1; i >= 0; i--) {
    if (history.dates[i] < monday) { from = i; break; }
  }
  const to = history.dates.length - 1;
  if (from < 0 || to <= from) return null;
  const change = marketChange(history, from, to);
  return {
    key: `weekly:${isoWeekKey(now.date)}`,
    title: `Your week: ${pct(change.pct)}`,
    body: `The market moved your portfolio ${pct(change.pct)} this week${change.flow >= 1 ? ', money added left out' : ''}.`,
    tag: 'portfolio-week',
  };
}

function expectedBuy(plan) {
  const expected = plan.monthly_amount ? { ...plan.detected, amount: plan.monthly_amount } : plan.detected;
  return expected?.amount && expected.day ? expected : null;
}

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The morning of your usual buy day (a weekday), unless it is already in.
function buyDayMessage(history, now, plan) {
  if (now.hour < 9) return null;
  const expected = expectedBuy(plan);
  if (!expected) return null;
  const month = now.date.slice(0, 7);
  if (now.date !== buyDayIn(month, expected.day)) return null;
  if (monthStatus(history, now.date, expected).state === 'done') return null;
  return {
    key: `buyday:${month}`,
    title: 'Buy day',
    body: 'Your monthly buy is due today. Open the app to see what to buy.',
    tag: 'portfolio-plan',
    url: '/#plan',
  };
}

// Five days after the buy day, if nothing came in.
function missedBuyMessage(history, now, plan) {
  if (now.hour < 9) return null;
  const expected = expectedBuy(plan);
  if (!expected) return null;
  const month = now.date.slice(0, 7);
  if (now.date < addDays(buyDayIn(month, expected.day), 5)) return null;
  const status = monthStatus(history, now.date, expected);
  if (status.state === 'done') return null;
  const name = new Date(`${now.date}T00:00:00`).toLocaleDateString('en-US', { month: 'long' });
  return {
    key: `missed:${month}`,
    title: `No monthly buy yet in ${name}`,
    body: `You usually buy around the ${ordinal(expected.day)}. Open the app to see what to buy.`,
    tag: 'portfolio-plan',
    url: '/#plan',
  };
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

// ─── The loop ───────────────────────────────────────────────────────────

// runEach runs a check once per database (one per account), or once.
function createNotifier({ getDb, push, computeHistory, readPlan, scanMailbox, runEach = (fn) => fn(), log = console }) {
  let timer = null;
  let running = false;

  async function deliver(db, message) {
    if (alreadySent(db, message.key)) return false;
    const { key, ...payload } = message;
    const result = await push.broadcast(db, { url: '/', ...payload });
    // Logged as sent only once a phone took it, so a failure tries again.
    if (!result.sent) return false;
    markSent(db, key);
    log.log(`[Notify] Sent ${key} to ${result.sent} phone(s)`);
    return true;
  }

  async function checkMailbox(db, now) {
    if (!scanMailbox || now.hour < 8 || now.hour >= 22) return;
    // Twice a day: in the morning and after the close.
    const slot = now.hour >= 18 ? 'pm' : 'am';
    const scanKey = `scan:${now.date}:${slot}`;
    if (alreadySent(db, scanKey)) return;
    const result = await scanMailbox();
    markSent(db, scanKey);
    if (!result) return;
    const fillKey = (f) => `fill:${f.messageId}:${f.transactionId || `${f.date}:${f.quantity}:${f.price}`}`;
    const fresh = result.fills.filter((f) => !f.duplicate && !alreadySent(db, fillKey(f)));
    if (!fresh.length) return;
    const lines = fresh.slice(0, 4).map((f) => `${Number(f.quantity) < 0 ? 'Sold' : 'Bought'} ${f.product || f.symbol || 'a position'}`);
    const sent = await push.broadcast(db, {
      title: `${fresh.length} new DEGIRO fill${fresh.length === 1 ? '' : 's'} to import`,
      body: `${lines.join('\n')}${fresh.length > 4 ? `\n+${fresh.length - 4} more` : ''}`,
      tag: 'portfolio-fills',
      url: '/#scan',
    });
    if (!sent.sent) return;
    fresh.forEach((f) => markSent(db, fillKey(f)));
    log.log(`[Notify] Sent ${fresh.length} new fill(s)`);
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const db = getDb();
      if (!push.hasSubscribers(db)) return;
      const now = brusselsNow();
      const history = computeHistory();
      if (history?.dates?.length > 1) {
        const plan = readPlan(history, now.date);
        const due = [
          bigMoveMessage(history, now),
          weeklyMessage(history, now),
          buyDayMessage(history, now, plan),
          missedBuyMessage(history, now, plan),
        ].filter(Boolean);
        for (const message of due) await deliver(db, message);
      }
      await checkMailbox(db, now);
    } catch (err) {
      log.error('[Notify] Failed:', err.message);
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      const checkAll = () => runEach(() => tick()).catch((err) => log.error('[Notify] Failed:', err.message));
      timer = setInterval(checkAll, TICK_MS);
      setTimeout(checkAll, 60 * 1000);
      log.log('[Notify] Checking every 10 minutes');
    },
    tick,
  };
}

module.exports = {
  createNotifier,
  brusselsNow,
  isoWeekKey,
  marketChange,
  bigMoveMessage,
  weeklyMessage,
  buyDayMessage,
  missedBuyMessage,
};
