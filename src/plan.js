// The monthly buy: how much and around which day of the month, read from the
// steps of the invested line, and whether this month's buy is in yet. Used by
// the Plan page (through /api/plan) and by the notifier.

const LOOKBACK_MONTHS = 6;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function shiftMonth(monthKey, delta) {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Money added per month: only steps up count, so a sale never cancels a buy.
function buysByMonth(history) {
  const months = new Map();
  const { dates = [], invested = [] } = history || {};
  for (let i = 1; i < dates.length; i++) {
    if (invested[i] == null || invested[i - 1] == null) continue;
    const amount = invested[i] - invested[i - 1];
    if (amount < 0.5) continue;
    const key = dates[i].slice(0, 7);
    if (!months.has(key)) months.set(key, { total: 0, firstDate: dates[i] });
    months.get(key).total += amount;
  }
  return months;
}

// Over the last six complete months: the usual amount (median of the months
// with a buy, so one large deposit does not move it) and the usual day.
function detectMonthlyBuy(history, today) {
  const months = buysByMonth(history);
  const current = today.slice(0, 7);
  const recent = [];
  for (let k = 1; k <= LOOKBACK_MONTHS; k++) {
    const month = months.get(shiftMonth(current, -k));
    if (month) recent.push(month);
  }
  if (recent.length < 3) return null;
  return {
    amount: Math.round(median(recent.map((m) => m.total)) * 100) / 100,
    day: Math.round(median(recent.map((m) => Number(m.firstDate.slice(8, 10))))),
    months: recent.length,
  };
}

// This month against the plan: done once at least half the usual amount is
// in; late from three days after the usual day.
function monthStatus(history, today, expected) {
  const month = buysByMonth(history).get(today.slice(0, 7));
  const bought = month ? Math.round(month.total * 100) / 100 : 0;
  const status = { month: today.slice(0, 7), bought, first_date: month?.firstDate || null, state: 'unknown' };
  if (!expected?.amount) return { ...status, state: bought > 0 ? 'done' : 'unknown' };
  if (bought >= expected.amount * 0.5) return { ...status, state: 'done' };
  const day = Number(today.slice(8, 10));
  return { ...status, state: expected.day && day > expected.day + 2 ? 'late' : 'upcoming' };
}

// What to buy with `amount` to move closest to the target mix: money goes to
// the positions furthest under their target, in whole shares at the latest
// price. positions: [{ key, value, price }] (EUR); targets: { key: weight }.
// By default the weights are shares of these positions together. With
// `outside` (the EUR value of everything else, kept as it is) they are
// percentages of the whole portfolio instead.
function suggestBuys(positions, targets, amount, { outside = null } = {}) {
  const weights = positions.map((p) => Math.max(0, Number(targets[p.key]) || 0));
  const weightSum = weights.reduce((s, w) => s + w, 0);
  if (!(amount > 0) || !(weightSum > 0)) return { buys: [], spent: 0, left: amount || 0 };
  const total = positions.reduce((s, p) => s + (p.value || 0), 0);
  const goal = outside == null
    ? positions.map((p, i) => ((total + amount) * weights[i]) / weightSum)
    : positions.map((p, i) => ((total + outside + amount) * weights[i]) / 100);
  const shares = positions.map(() => 0);
  let left = amount;
  // One share at a time to whichever position is furthest below its goal.
  for (;;) {
    let best = -1;
    let gap = 0;
    positions.forEach((p, i) => {
      if (!(p.price > 0) || p.price > left + 1e-9 || !weights[i]) return;
      const g = goal[i] - ((p.value || 0) + shares[i] * p.price);
      if (g > gap) { gap = g; best = i; }
    });
    if (best < 0) break;
    shares[best] += 1;
    left -= positions[best].price;
  }
  const buys = positions
    .map((p, i) => ({ key: p.key, shares: shares[i], eur: shares[i] * p.price }))
    .filter((b) => b.shares > 0);
  return { buys, spent: amount - left, left };
}

// How many monthly buys of `amount` it takes, at today's prices and without
// selling, until every position is within `tolerance` points of its target.
// null when it takes longer than `maxMonths` or cannot be done by buying.
function monthsToTarget(positions, targets, amount, { tolerance = 1.5, maxMonths = 240, outside = null } = {}) {
  const weights = positions.map((p) => Math.max(0, Number(targets[p.key]) || 0));
  const weightSum = weights.reduce((s, w) => s + w, 0);
  if (!(amount > 0) || !(weightSum > 0)) return null;
  const held = positions.map((p) => ({ ...p, value: p.value || 0 }));
  const goalPct = weights.map((w) => (outside == null ? (w / weightSum) * 100 : w));
  const offBy = () => {
    const total = held.reduce((s, p) => s + p.value, 0) + (outside || 0);
    if (!(total > 0)) return Infinity;
    return Math.max(...held.map((p, i) => Math.abs((p.value / total) * 100 - goalPct[i])));
  };
  let carry = 0;
  for (let month = 0; month <= maxMonths; month++) {
    if (offBy() <= tolerance) return month;
    const { buys, left } = suggestBuys(held, targets, amount + carry, { outside });
    if (!buys.length && left >= amount * 24) return null;
    buys.forEach((b) => { held.find((p) => p.key === b.key).value += b.eur; });
    carry = left;
  }
  return null;
}

// The usual buy day in a month, moved to Monday when it falls on a weekend
// (or back to Friday when that Monday is already next month).
function buyDayIn(monthKey, day) {
  const [y, m] = monthKey.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d = new Date(Date.UTC(y, m - 1, Math.min(Math.max(1, day), last)));
  const weekday = d.getUTCDay();
  if (weekday === 6 || weekday === 0) {
    const monday = new Date(d);
    monday.setUTCDate(d.getUTCDate() + (weekday === 6 ? 2 : 1));
    if (monday.getUTCMonth() === m - 1) return monday.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() - (weekday === 6 ? 1 : 2));
  }
  return d.toISOString().slice(0, 10);
}

// The habit since the first buy: every month with whether money went in,
// how many of the months so far had a buy, and the run up to now. This
// month only counts once its buy is in; until then it is still open.
function buyHabit(history, today) {
  const byMonth = buysByMonth(history);
  const keys = [...byMonth.keys()].sort();
  if (!keys.length) return null;
  const current = today.slice(0, 7);
  const months = [];
  for (let key = keys[0]; key <= current; key = shiftMonth(key, 1)) {
    const month = byMonth.get(key);
    months.push({ month: key, bought: Boolean(month), added: month ? Math.round(month.total * 100) / 100 : 0 });
  }
  const counted = months.filter((m) => m.month < current || m.bought);
  let streak = 0;
  for (let i = counted.length - 1; i >= 0 && counted[i].bought; i--) streak++;
  let longest = 0;
  let run = 0;
  for (const m of counted) {
    run = m.bought ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return { first: keys[0], months, bought: counted.filter((m) => m.bought).length, of: counted.length, streak, longest };
}

// What really went in per year, large buys included and sales taken off: the
// last three whole calendar years, and the twelve months up to today. Only
// years the history covers from their first day.
function addedByYear(history, today) {
  const { dates = [], invested = [] } = history || {};
  const upTo = (date) => {
    for (let i = dates.length - 1; i >= 0; i--) if (dates[i] <= date && invested[i] != null) return invested[i];
    return null;
  };
  const added = (after, until) => {
    const from = upTo(after);
    return from == null ? null : Math.max(0, Math.round((upTo(until) - from) * 100) / 100);
  };
  const current = Number(today.slice(0, 4));
  const years = [current - 3, current - 2, current - 1]
    .map((year) => ({ year, added: added(`${year - 1}-12-31`, `${year}-12-31`) }))
    .filter((y) => y.added != null);
  return { years, past_year: added(`${current - 1}${today.slice(4)}`, today) };
}

// What `start` euros become with `monthly` added at the end of each month and
// `growth` percent a year: one value per month, today first. An assumption
// drawn as a line, not a forecast.
function projectValue(start, monthly, growth, months) {
  const rate = (1 + growth / 100) ** (1 / 12);
  const values = [start];
  for (let i = 1; i <= months; i++) values.push(values[i - 1] * rate + monthly);
  return values;
}

// The first month in which that line reaches `goal`, or null within `maxMonths`.
function monthsToValue(start, monthly, growth, goal, maxMonths = 600) {
  const month = projectValue(start, monthly, growth, maxMonths).findIndex((v) => v >= goal);
  return month < 0 ? null : month;
}

module.exports = {
  buysByMonth, detectMonthlyBuy, monthStatus, suggestBuys, monthsToTarget, buyDayIn, buyHabit, shiftMonth, median,
  projectValue, monthsToValue, addedByYear,
};
