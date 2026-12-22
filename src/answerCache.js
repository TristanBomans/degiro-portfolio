// Most GET answers follow from the database alone. They are computed once
// and kept until that database changes, or the day does ("today" is part of
// the numbers). Each account has its own database handle and so its own
// answers; nothing is ever shared between two accounts.
const { TextBody, sendText } = require('./httpText');

const MAX_ANSWERS = 300;
const JSON_TYPE = 'application/json; charset=utf-8';
// Kept by the browser, and asked again every time: a 304 when unchanged.
const REVALIDATE = 'private, no-cache';

// A compute function's way to answer with another status than 200.
class Refusal {
  constructor(status, body) {
    this.status = status;
    this.body = body;
  }
}

const refuse = (status, body) => new Refusal(status, body);

function createAnswerCache({ getDb, dayKey }) {
  const perDb = new WeakMap();

  // The answers for the database as it is now. total_changes() counts what
  // this process wrote, data_version moves when another one did.
  function current(db = getDb()) {
    let store = perDb.get(db);
    if (!store) {
      store = {
        changes: db.prepare('SELECT total_changes()').pluck(),
        version: db.prepare('PRAGMA data_version').pluck(),
        stamp: '',
        memo: new Map(),
        answers: new Map(),
        previous: new Map(),
      };
      perDb.set(db, store);
    }
    const stamp = `${store.version.get()}|${store.changes.get()}|${dayKey()}`;
    if (stamp !== store.stamp) {
      store.stamp = stamp;
      store.memo = new Map();
      // An answer that turns out the same keeps its compressed form.
      if (store.answers.size) store.previous = store.answers;
      store.answers = new Map();
    }
    return store;
  }

  // A value several answers share, such as the exchange rates. Read only.
  function memo(db, key, compute) {
    const { memo: values } = current(db);
    if (!values.has(key)) values.set(key, compute());
    return values.get(key);
  }

  // compute() returns the body, a refusal, or finished JSON text (asText).
  function answer(key, compute, { asText = false } = {}) {
    const store = current();
    const known = store.answers.get(key);
    if (known) {
      store.answers.delete(key);
      store.answers.set(key, known);
      return known;
    }
    const result = compute();
    const status = result instanceof Refusal ? result.status : 200;
    const value = result instanceof Refusal ? result.body : result;
    let body = new TextBody(asText ? value : JSON.stringify(value), JSON_TYPE);
    const before = store.previous.get(key);
    if (before?.body.version === body.version) body = before.body;
    const entry = { status, body };
    store.answers.set(key, entry);
    if (store.answers.size > MAX_ANSWERS) store.answers.delete(store.answers.keys().next().value);
    return entry;
  }

  function send(req, res, entry) {
    if (entry.status !== 200) return res.status(entry.status).type('json').send(entry.body.plain);
    return sendText(req, res, entry.body, REVALIDATE);
  }

  return { memo, answer, send };
}

module.exports = { createAnswerCache, refuse };
