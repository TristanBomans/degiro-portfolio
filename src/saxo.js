/**
 * Saxo Bank "Transactierapport" (PDF): trades and deposits, grouped by day.
 *
 * Each day has a header row with the day's net amount and the cash balance,
 * then one row per trade ("Transactie") or cash move ("Storting/opname").
 * The rows of a day must add up to its header, so a misread row fails loudly
 * instead of importing a wrong portfolio. Saxo prints names, no ISINs: known
 * names map to their ISIN, others get a name-based key and a ticker search.
 */

const MONTHS = {
  jan: 1, feb: 2, mrt: 3, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7,
  aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, dec: 12,
};

// Checked against Yahoo closes on the fill dates.
const KNOWN_INSTRUMENTS = {
  'ishares core msci em imi ucits etf': 'IE00BKM4GZ66',
  'ishares msci world small cap ucits etf': 'IE00BF4RFH31',
  'ishares core msci europe eur (acc) ucits etf': 'IE00B4K48X80',
  'ishares core euro stoxx 50 ucits etf': 'IE00B53L3W79',
  'ishares core msci world ucits etf': 'IE00B4L5Y983',
  'ishares core s&p 500 ucits etf': 'IE00B5BMR087',
  'vanguard ftse all-world ucits etf (acc)': 'IE00BK5BQT80',
  'spdr msci acwi imi ucits etf': 'IE00B3YLTY66',
  // How the Saxo OpenAPI names it.
  'state st spdr msci allcntrywrld im (acc) ucits etf': 'IE00B3YLTY66',
  'ackermans & van haaren nv': 'BE0003764785',
  'sofina sa': 'BE0003717312',
};

const MONEY = /^-?\d{1,3}(?:\.\d{3})*,\d{2}$/;
const DAY = /^(\d{1,2})-([a-z]{3})-(\d{4})$/i;
const TRADE = /^(Koop|Verkoop|Buy|Sell)\s+([\d.]+(?:,\d+)?)\s+@\s+([\d.]+(?:,\d+)?)\s+([A-Z]{3})$/i;

function number(text) {
  return Number(String(text).replace(/\./g, '').replace(',', '.'));
}

function day(text) {
  const m = String(text).trim().match(DAY);
  const month = m && MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

function instrumentKey(name) {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function isinFor(name) {
  return KNOWN_INSTRUMENTS[instrumentKey(name)] || null;
}

/**
 * Rows as { type, instrument, action, amount } from positioned text lines:
 * each line is [{ x, text }] left to right. Column starts come from the
 * "Type Instrument Acties Aantal Cash" header; amounts are the first money
 * value right of the action column.
 */
function rowsFromLines(lines) {
  let columns = null;
  const rows = [];
  for (const items of lines) {
    const texts = items.map((i) => i.text.trim());
    if (texts[0] === 'Type' && texts.includes('Instrument')) {
      const at = (label) => items.find((i) => i.text.trim() === label)?.x;
      columns = { instrument: at('Instrument') - 5, action: at('Acties') - 5 };
      continue;
    }
    if (!columns) continue;
    const money = items.filter((i) => i.x > columns.action && MONEY.test(i.text.trim()));
    const first = items[0];
    if (!money.length) {
      // A name that wrapped onto a second line belongs to the row above.
      const last = rows[rows.length - 1];
      if (last && first.x >= columns.instrument && first.x < columns.action && last.type) {
        last.instrument = `${last.instrument} ${texts.filter((_, n) => items[n].x < columns.action).join(' ')}`.trim();
      }
      continue;
    }
    if (first.x >= columns.instrument) continue;
    const pick = (from, to) => items
      .filter((i) => i.x >= from && i.x < to && !money.includes(i))
      .map((i) => i.text.trim()).join(' ').trim();
    const head = first.text.trim();
    const date = day(head);
    rows.push(date
      ? { date, amount: number(money[0].text) }
      : {
        type: head,
        instrument: pick(columns.instrument, columns.action),
        action: pick(columns.action, Infinity).replace(/\s*-$/, ''),
        amount: number(money[0].text),
      });
  }
  return rows;
}

/**
 * Trades, cash moves and anything else (skipped) from report rows, checked
 * day by day against the header totals.
 */
function parseSaxoRows(rows) {
  const trades = [];
  const cash = [];
  const skipped = [];
  let current = null;
  const days = [];

  for (const row of rows) {
    if (row.date) {
      current = { date: row.date, total: row.amount, sum: 0 };
      days.push(current);
      continue;
    }
    if (!current) throw new Error('Saxo report: a row came before its date');
    current.sum += row.amount;
    const trade = row.action.match(TRADE);
    if (/^Transact/i.test(row.type) && trade) {
      const sell = /^(Verkoop|Sell)$/i.test(trade[1]);
      const quantity = number(trade[2]);
      trades.push({
        date: current.date,
        name: row.instrument,
        isin: isinFor(row.instrument),
        quantity: sell ? -quantity : quantity,
        price: number(trade[3]),
        currency: trade[4].toUpperCase(),
        amount: row.amount,
      });
    } else if (/^(Storting|Opname|Deposit|Withdrawal)/i.test(row.action) && /storting|deposit|withdraw/i.test(row.type)) {
      cash.push({ date: current.date, description: `Saxo ${row.action.toLowerCase()}`, amount: row.amount });
    } else {
      skipped.push({ date: current.date, type: row.type, action: row.action, amount: row.amount });
    }
  }

  for (const d of days) {
    if (Math.abs(d.sum - d.total) > 0.011) {
      throw new Error(`Saxo report: the rows of ${d.date} add up to ${d.sum.toFixed(2)}, not ${d.total.toFixed(2)}`);
    }
  }
  if (!days.length) throw new Error('No Saxo transactions found in this PDF');
  return { trades, cash, skipped };
}

/**
 * Trades in the shape importCanonicalRows takes. The same fill twice on one
 * day gets its own ID, so a full report can be imported again safely.
 */
function saxoTradesToCanonical(trades, col) {
  const seen = new Map();
  return trades.map((t) => {
    const key = `saxo:${t.date}:${instrumentKey(t.name)}:${t.quantity}@${t.price}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    const eur = t.currency === 'EUR';
    const value = eur ? Math.round(-t.quantity * t.price * 100) / 100 : t.amount;
    return {
      [col('date')]: t.date,
      [col('time')]: '',
      [col('product')]: t.name,
      [col('isin')]: t.isin || `SAXO:${instrumentKey(t.name)}`,
      [col('exchange')]: 'Saxo',
      [col('venue')]: 'Saxo',
      [col('quantity')]: t.quantity,
      [col('price')]: t.price,
      [col('currency')]: t.currency,
      [col('value_eur')]: value,
      [col('total_eur')]: t.amount,
      [col('fees_eur')]: Math.round((t.amount - value) * 100) / 100,
      [col('exchange_rate')]: eur ? 1 : Math.abs(t.quantity * t.price / t.amount),
      [col('transaction_id')]: `${key}#${n}`,
    };
  });
}

async function pdfLines(buffer) {
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buffer), { verbosity: 0 });
  const lines = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const { items } = await (await pdf.getPage(p)).getTextContent();
    const byY = new Map();
    for (const item of items) {
      if (!item.str.trim()) continue;
      const y = Math.round(item.transform[5]);
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y).push({ x: item.transform[4], text: item.str });
    }
    for (const y of [...byY.keys()].sort((a, b) => b - a)) {
      lines.push(byY.get(y).sort((a, b) => a.x - b.x));
    }
  }
  return lines;
}

async function parseSaxoPdf(buffer) {
  return parseSaxoRows(rowsFromLines(await pdfLines(buffer)));
}

module.exports = { parseSaxoPdf, parseSaxoRows, rowsFromLines, saxoTradesToCanonical, isinFor, KNOWN_INSTRUMENTS };
