// The price history of one table, kept in memory per holding, oldest first.
// Price rows are only ever added or removed, never edited: after a refresh
// only the new rows are read, and anything else reads the table again.
function byDate(a, b) {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

function createPriceBook(db, table, idColumn) {
  const dataVersion = db.prepare('PRAGMA data_version').pluck();
  const size = db.prepare(`SELECT COUNT(*) AS count, COALESCE(MAX(id), 0) AS last FROM ${table}`);
  const rowsAfter = db.prepare(`SELECT ${idColumn}, date, close, currency FROM ${table} WHERE id > ? ORDER BY id`).raw();

  let series = new Map();
  let count = 0;
  let last = 0;
  let version = null;

  function add(rows) {
    const unsorted = new Set();
    for (const [id, date, close, currency] of rows) {
      if (!date) continue;
      const row = { date, day: date.slice(0, 10), close, currency };
      const list = series.get(id);
      if (!list) {
        series.set(id, [row]);
        continue;
      }
      if (byDate(list[list.length - 1], row) > 0) unsorted.add(list);
      list.push(row);
    }
    for (const list of unsorted) list.sort(byDate);
  }

  // The up-to-date Map of holding id → prices. Read only.
  return function read() {
    const now = size.get();
    const nowVersion = dataVersion.get();
    if (nowVersion === version && now.last === last && now.count === count) return series;
    const added = nowVersion === version && now.last > last ? rowsAfter.all(last) : null;
    if (added && count + added.length === now.count) {
      add(added);
    } else {
      series = new Map();
      add(rowsAfter.all(0));
    }
    ({ count, last } = now);
    version = nowVersion;
    return series;
  };
}

module.exports = { createPriceBook };
