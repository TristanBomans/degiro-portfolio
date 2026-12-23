// The monthly buy (src/plan.js): what it reads from the invested line and
// what it suggests buying. Shared by the server and the Plan page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buysByMonth, detectMonthlyBuy, monthStatus, suggestBuys, monthsToTarget, buyDayIn, buyHabit, projectValue, monthsToValue, addedByYear } = require('../src/plan');

// One buy around the 2nd of every month, a sale in March that must not
// cancel March's buy, a bigger one-off in April.
function history() {
  const dates = [];
  const invested = [];
  let total = 0;
  const step = (date, amount) => { total += amount; dates.push(date); invested.push(total); };
  step('2026-05-29', 0);
  step('2026-06-02', 500);
  step('2026-07-03', 480);
  step('2026-08-02', 520);
  step('2026-08-20', -300);
  step('2026-09-01', 500);
  step('2026-10-02', 5000);
  step('2026-11-04', 500);
  step('2026-12-01', 0);
  return { dates, invested };
}

test('money added per month counts buys only', () => {
  const months = buysByMonth(history());
  assert.equal(months.get('2026-08').total, 520);
  assert.equal(months.get('2026-08').firstDate, '2026-08-02');
  assert.equal(months.has('2026-12'), false);
});

test('the usual buy is the median month and day, not a one-off', () => {
  const plan = detectMonthlyBuy(history(), '2026-12-06');
  assert.equal(plan.months, 6);
  assert.equal(plan.amount, 500);
  assert.equal(plan.day, 2);
  // Fewer than three months with a buy: no plan to read.
  assert.equal(detectMonthlyBuy({ dates: ['2026-11-01', '2026-11-02'], invested: [0, 500] }, '2026-12-06'), null);
});

test('this month: done, still to come, or late', () => {
  const h = history();
  const expected = { amount: 500, day: 2 };
  assert.equal(monthStatus(h, '2026-12-03', expected).state, 'upcoming');
  assert.equal(monthStatus(h, '2026-12-06', expected).state, 'late');
  const bought = { dates: [...h.dates, '2026-12-05'], invested: [...h.invested, h.invested.at(-1) + 260] };
  const status = monthStatus(bought, '2026-12-06', expected);
  assert.equal(status.state, 'done');
  assert.equal(status.bought, 260);
});

test('buys go to whatever is furthest under its target, in whole shares', () => {
  const positions = [
    { key: 'a', value: 7000, price: 100 },
    { key: 'b', value: 3000, price: 50 },
  ];
  const { buys, spent, left } = suggestBuys(positions, { a: 60, b: 40 }, 500);
  // After €500 the goal for b is 40% of 10,500 = 4,200: all of it goes to b.
  assert.deepEqual(buys, [{ key: 'b', shares: 10, eur: 500 }]);
  assert.equal(spent, 500);
  assert.equal(left, 0);

  // A share dearer than the money buys nothing; no targets, no suggestion.
  assert.deepEqual(suggestBuys([{ key: 'a', value: 0, price: 900 }], { a: 1 }, 500).buys, []);
  assert.deepEqual(suggestBuys(positions, {}, 500).buys, []);
});

test('how long monthly buys take to reach the mix, without selling', () => {
  const positions = [
    { key: 'a', value: 8000, price: 10 },
    { key: 'b', value: 2000, price: 10 },
  ];
  // 50/50 needs b to catch up 6,000 at 500 a month: twelve months.
  assert.equal(monthsToTarget(positions, { a: 50, b: 50 }, 500, { tolerance: 0.5 }), 12);
  assert.equal(monthsToTarget(positions, { a: 80, b: 20 }, 500), 0);
  // Far off with little money: not within the horizon.
  assert.equal(monthsToTarget(positions, { a: 1, b: 99 }, 10, { maxMonths: 24 }), null);
});

test('targets as a share of the whole portfolio, with the rest on hold', () => {
  // 6,000 on hold, 2,000 + 2,000 bought. World should be 40% of everything.
  const positions = [
    { key: 'world', value: 2000, price: 100 },
    { key: 'europe', value: 2000, price: 100 },
  ];
  const { buys } = suggestBuys(positions, { world: 40, europe: 20 }, 1000, { outside: 6000 });
  // After €1,000 the whole is 11,000: world's goal is 4,400, europe's 2,200.
  assert.deepEqual(buys.map((b) => [b.key, b.shares]), [['world', 10]]);
  assert.equal(monthsToTarget(positions, { world: 40, europe: 20 }, 1000, { outside: 6000, tolerance: 0.5 }) > 0, true);
  // Leaving only 5% for the hold part means growing the whole ninefold: not within five years.
  assert.equal(monthsToTarget(positions, { world: 50, europe: 45 }, 1000, { outside: 6000, maxMonths: 60 }), null);
  // The hold part is already below what the targets leave it: buying never gets there.
  assert.equal(monthsToTarget(positions, { world: 30, europe: 20 }, 1000, { outside: 1000, maxMonths: 240 }), null);
});

test('the buy day moves off the weekend', () => {
  assert.equal(buyDayIn('2027-01', 2), '2027-01-04'); // Saturday → Monday
  assert.equal(buyDayIn('2026-08', 2), '2026-08-03'); // Sunday → Monday
  assert.equal(buyDayIn('2026-12', 2), '2026-12-02');
  assert.equal(buyDayIn('2026-02', 31), '2026-02-27'); // 28 Feb is a Saturday
});

test('the habit: months bought of months so far, and the run', () => {
  const habit = buyHabit(history(), '2026-12-06');
  // June to November all had a buy; December is still open.
  assert.equal(habit.first, '2026-06');
  assert.equal(habit.of, 6);
  assert.equal(habit.bought, 6);
  assert.equal(habit.streak, 6);
  assert.equal(habit.months.at(-1).month, '2026-12');
  assert.equal(habit.months.at(-1).bought, false);
  // A missed month breaks the run but not the count.
  const gap = { dates: ['2026-01-01', '2026-01-02', '2026-03-02', '2026-04-02'], invested: [0, 500, 1000, 1500] };
  const h = buyHabit(gap, '2026-04-20');
  assert.deepEqual([h.bought, h.of, h.streak, h.longest], [3, 4, 2, 2]);
});

test('the longest run outlives a missed month', () => {
  const dates = ['2026-01-01', '2026-01-02', '2026-02-02', '2026-03-02', '2026-05-04'];
  const h = buyHabit({ dates, invested: [0, 500, 1000, 1500, 2000] }, '2026-05-20');
  assert.deepEqual([h.streak, h.longest], [1, 3]);
});

test('a monthly amount as a line, and the month it reaches a goal', () => {
  assert.deepEqual(projectValue(1000, 100, 0, 3), [1000, 1100, 1200, 1300]);
  // Without buys, a year of growth is exactly the yearly rate.
  assert.ok(Math.abs(projectValue(1000, 0, 5, 12)[12] - 1050) < 1e-6);
  assert.equal(monthsToValue(1000, 100, 0, 1250), 3);
  assert.equal(monthsToValue(1000, 100, 0, 1000), 0);
  assert.equal(monthsToValue(1000, 0, 0, 2000), null);
});

test('what went in per year: large buys and sales included, whole years only', () => {
  const history = {
    dates: ['2023-12-20', '2024-06-01', '2024-12-31', '2025-08-01', '2025-12-30', '2026-03-01', '2026-06-01'],
    invested: [1000, 1500, 3000, 9000, 8000, 8500, 9500],
  };
  assert.deepEqual(addedByYear(history, '2026-06-10'), {
    years: [{ year: 2024, added: 2000 }, { year: 2025, added: 5000 }],
    past_year: 6500,
  });
  assert.deepEqual(addedByYear({ dates: ['2026-05-01'], invested: [100] }, '2026-06-10'), { years: [], past_year: null });
});
