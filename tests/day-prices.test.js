// How a day is put together from five-minute prices (src/dayPrices.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dayValues } = require('../src/dayPrices');

const at = (minute) => Date.parse('2026-12-22T08:00:00Z') + minute * 60000;
const seconds = (minute) => at(minute) / 1000;

test('a day adds up what is held, each fund at its last price', () => {
  const held = [
    { ticker: 'A', qty: 10, rate: 1, previous: 9, last: 12 },
    { ticker: 'B', qty: 1, rate: 0.5, previous: 100, last: 110 },
    // Nothing known during the day: it keeps its last price.
    { ticker: null, qty: 2, rate: 1, previous: 4, last: 5 },
  ];
  const prices = {
    A: { prices: [[at(0), 10], [at(5), 11], [at(10), 12]], close: null },
    B: { prices: [[at(5), 110]], close: null },
  };
  const day = dayValues(held, prices, { final: 187, finalAt: at(12) });
  assert.deepEqual(day.times, [0, 5, 10, 12].map(seconds));
  assert.deepEqual(day.values, [100 + 55 + 10, 110 + 55 + 10, 120 + 55 + 10, 187]);
  assert.equal(day.previous, 90 + 50 + 8);
  assert.equal(day.close, null);
});

test('a fund that first trades well after the opening starts at the close before', () => {
  const held = [{ ticker: 'A', qty: 1, rate: 1, previous: 9, last: 11 }, { ticker: 'B', qty: 1, rate: 1, previous: 5, last: 8 }];
  const day = dayValues(held, { A: { prices: [[at(0), 10], [at(60), 11]] }, B: { prices: [[at(60), 8]] } });
  assert.deepEqual(day.values, [15, 19]);
});

test('while the market is open the day says when it closes', () => {
  const held = [{ ticker: 'A', qty: 1, rate: 1, previous: 9, last: 11 }];
  const day = dayValues(held, { A: { prices: [[at(0), 10], [at(5), 11]], close: at(510) } }, { final: 11 });
  assert.equal(day.close, seconds(510));
  assert.deepEqual(day.values, [10, 11]);
});

test('without prices there is no day to show', () => {
  assert.deepEqual(dayValues([{ ticker: 'A', qty: 1, rate: 1, previous: 9, last: 9 }], {}, { final: 9 }).times, []);
});
