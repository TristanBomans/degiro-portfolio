// Why the day went as it did, in figures first. A fund quoted in euro moves
// with its shares and with the currencies those trade in; measured over the
// same hours, from its close the day before to its last price, the two come
// apart. Around that: the shares inside that moved most over those hours, the
// markets, and the news. Nothing here belongs to one account, so what Yahoo
// answers is kept in memory for everyone.
const { getYahoo } = require('./priceFetcher');
const { exposureOf } = require('./exposure');

const HOUR_MS = 60 * 60 * 1000;
const HOLDINGS_MS = 24 * HOUR_MS;
const FAILED_MS = 10 * 60 * 1000;
const QUOTES_MS = 5 * 60 * 1000;
const NEWS_MS = 30 * 60 * 1000;
// Asked again by hand: not more often than this.
const FRESH_MS = 30 * 1000;
const NEWS_AGE_MS = 48 * HOUR_MS;
// A quote from before a long weekend still counts, an abandoned one does not.
const QUOTE_AGE_MS = 5 * 24 * HOUR_MS;
const MAX_MOVERS = 8;
const CHART_DAYS = 9;
const MAX_KEPT = 500;
const RAW = { validateResult: false };
// How the markets went over the same hours, for whoever explains it.
const BACKGROUND = [
  ['S&P 500 futures', 'ES=F'], ['Nasdaq futures', 'NQ=F'], ['European shares (Stoxx 600)', '^STOXX'], ['Nikkei', '^N225'], ['Brent oil', 'BZ=F'], ['Gold', 'GC=F'],
];
// Each search finds that market's own report. Asked only for the markets the
// shares on show trade in.
const MARKETS = [
  { region: 'America', query: 'stock market today' },
  { region: 'Europe', query: 'European shares', name: 'European' },
  { region: 'Asia', query: 'Asia stocks', name: 'Asia' },
];
const ASIA = /\.(T|TW|TWO|HK|KS|KQ|SS|SZ|NS|BO|SI|AX|JK|BK|KL)$/;

// By the exchange in the symbol: none for New York.
function regionOf(symbol) {
  if (!/\.[A-Z]{1,3}$/.test(symbol)) return 'America';
  return ASIA.test(symbol) ? 'Asia' : 'Europe';
}

// London quotes in pence.
const inPounds = (price, currency) => (currency === 'GBp' && price != null ? { price: price / 100, currency: 'GBP' } : { price: price ?? null, currency: currency || null });

// ─── Keeping what Yahoo said ─────────────────────────────────────────
const kept = new Map();
const running = new Map();

// One that fails counts as nothing found, and is tried again sooner.
function keep(key, maxAge, fetcher) {
  const entry = kept.get(key);
  if (entry && Date.now() - entry.at < (entry.failed ? Math.min(FAILED_MS, maxAge) : maxAge)) return Promise.resolve(entry.value);
  if (!running.has(key)) {
    running.set(key, fetcher()
      .then((value) => ({ value, at: Date.now() }))
      .catch((err) => {
        console.error(`[Movers] ${key}:`, err.message);
        return { value: entry?.value ?? null, at: Date.now(), failed: true };
      })
      .then((next) => {
        kept.delete(key);
        kept.set(key, next);
        if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
        return next.value;
      })
      .finally(() => running.delete(key)));
  }
  return running.get(key);
}

// ─── Names ───────────────────────────────────────────────────────────
const LEGAL = /[\s,]+(inc|corp|corporation|co|company|ltd|limited|plc|ag|se|sa|nv|n\.v|s\.a|ab|asa|spa|oyj|group|holdings?|manufacturing|adr|gdr|registered|ordinary|shares?|shs|reg|the)\.?$/i;

// What the news calls them.
const CALLED = { 'taiwan semiconductor': 'TSMC' };
const ALSO_CALLED = { Alphabet: ['Google'], Meta: ['Facebook'], TSMC: ['Taiwan Semiconductor'] };
// First words that do not name a company by themselves.
const COMMON = /^(advanced|american|applied|bank|bristol|china|commonwealth|cie|deutsche|eli|first|general|international|johnson|london|national|procter|royal|texas|union|united|western)$/i;

// "Taiwan Semiconductor Manufacturing Co Ltd" → "TSMC". The two share classes
// of one company come out the same.
function companyName(name) {
  let short = String(name || '').replace(/\.com\b/i, '')
    .replace(/\s+(class\s+[a-z]|participating preferred|ordinary shares|registered shares|preferred|pfd|non-voting|dividend right cert\.?)\b.*$/i, '').trim();
  for (let before = ''; before !== short;) {
    before = short;
    const next = short.replace(LEGAL, '').trim();
    if (next) short = next;
  }
  return CALLED[short.toLowerCase()] || short;
}

// ─── The sum ─────────────────────────────────────────────────────────
// positions: [{ ticker, value }] in euro. holdings: { ticker: [{ symbol,
// name, weight }] }, empty for a share of its own. quotes: { symbol: { pct,
// price, currency, at } }. Currencies are left out: a share's move is the one on its exchange.
function sumMovers(positions, holdings, quotes, limit = MAX_MOVERS) {
  const companies = new Map();
  let total = 0;
  let covered = 0;
  for (const { ticker, value, name } of positions) {
    if (!(value > 0)) continue;
    total += value;
    const inside = holdings[ticker]?.length ? holdings[ticker] : [{ symbol: ticker, name, weight: holdings[ticker] ? 1 : 0 }];
    for (const share of inside) {
      const quote = quotes[share.symbol];
      if (!(share.weight > 0) || quote?.pct == null || quote.pct <= -100) continue;
      const held = value * share.weight;
      covered += held;
      const label = companyName(share.name) || share.symbol;
      const id = label.toLowerCase();
      const company = companies.get(id) || {
        name: label, symbol: quote.symbol || share.symbol, price: quote.price ?? null, currency: quote.currency ?? null, at: quote.at, eur: 0, held: 0, main: null,
      };
      company.eur += held * (quote.pct / (100 + quote.pct));
      company.held += held;
      // The fund it counts most in: its hours are the ones to measure over.
      if (!company.main || held > company.main.held) company.main = { ticker, held, weight: share.weight };
      companies.set(id, company);
    }
  }
  const movers = [...companies.values()]
    .filter((c) => Math.abs(c.eur) >= 0.05)
    .sort((a, b) => Math.abs(b.eur) - Math.abs(a.eur))
    .slice(0, limit)
    .map(({ held, eur, main, ...c }) => ({
      ...c, fund: main.ticker, weight: main.weight, eur: Math.round(eur * 100) / 100, pct: Math.round((eur / (held - eur)) * 10000) / 100,
    }));
  return { movers, covered: total > 0 ? Math.round((covered / total) * 100) : 0 };
}

// One line per fund, whichever brokers hold it, the biggest move first.
// positions: [{ ticker, name, value, before }], both in euro. `closed`: its
// exchange was, so it has no move to take apart.
function byTicker(positions) {
  const funds = new Map();
  for (const { ticker, name, value, before, currency, at, closed = false } of positions) {
    if (!ticker || !(value > 0)) continue;
    const fund = funds.get(ticker) || { ticker, name, value: 0, before: 0, currency, at, closed };
    fund.value += value;
    fund.before += before > 0 ? before : value;
    funds.set(ticker, fund);
  }
  return [...funds.values()].map((f) => ({
    ...f, eur: Math.round((f.value - f.before) * 100) / 100, pct: Math.round((f.value / f.before - 1) * 10000) / 100,
  })).sort((a, b) => Math.abs(b.eur) - Math.abs(a.eur));
}

// ─── The news ────────────────────────────────────────────────────────
const NEWSROOMS = /reuters|bloomberg|cnbc|wall street journal|wsj|financial times|associated press|\bap\b|barron|marketwatch|yahoo finance|investing\.com|mt newswires|dow jones|investopedia|thestreet|fortune|business insider/i;
// Tips, stock picks and press releases: rarely why a share moved today.
const NOISE = /motley fool|tikr|gurufocus|stocktwits|cnw group|prediction markets|24\/7 wall|insider monkey|zacks|simply wall|trefis|globenewswire|accesswire|access newswire|business wire|pr newswire|marketbeat|benzinga insights/i;
const TIPS = /\b(should (you|investors)|stocks? to (buy|watch)|could be worth|market (forecast|report|opportunity)|better (value|buy)|price prediction|here's what it could mean|millionaire|retirees?|forget )\b/i;
const MOVES = /\b(shares?|stocks?|rall(y|ies)|falls?|fell|drops?|dropped|jumps?|gains?|slides?|slump|surges?|soars?|climbs?|rises?|rose|tumbles?|sell-?off|earnings|guidance|upgrades?|downgrades?|deal|bill|tariffs?|ban|probe|lawsuit|results?|sales)\b/i;

const ROSE = /\b(rises?|rose|rall(y|ies)|jumps?|gains?|surges?|soars?|climbs?|higher|rebounds?|pops?)\b/i;
const FELL = /\b(falls?|fell|drops?|dropped|slides?|slips?|slump(s|ed)?|tumbles?|sinks?|plunges?|lower|sell-?off)\b/i;

// The other direction than the share went: about another day, or another share.
function contradicts(title, pct) {
  if (!pct) return false;
  return pct > 0 ? FELL.test(title) && !ROSE.test(title) : ROSE.test(title) && !FELL.test(title);
}

// The articles that are about this share, the likeliest reason first.
function pickNews(articles, { name = '', symbols = [], pct = 0, now = Date.now(), limit = 6 } = {}) {
  const first = name.split(' ')[0];
  const words = [name, COMMON.test(first) ? '' : first, ...(ALSO_CALLED[name] || []), ...symbols.map((s) => s.split('.')[0])].filter((w) => w && w.length > 2 && !/^\d+$/.test(w));
  const named = words.length ? new RegExp(`\\b(${words.map((w) => w.replace(/[^\w ]/g, '\\$&')).join('|')})\\b`, 'i') : null;
  const own = new Set(symbols);
  const seen = new Set();
  return (articles || []).map((a) => {
    const at = new Date(a.providerPublishTime).getTime();
    const inTitle = Boolean(named?.test(a.title));
    const place = (a.relatedTickers || []).findIndex((t) => own.has(t));
    if (!/^https:\/\//.test(a.link || '') || !a.title || !(now - at < NEWS_AGE_MS)) return null;
    if (named && !inTitle && place !== 0) return null;
    const score = (inTitle ? 3 : 0) + (place === 0 ? 1 : 0) + (NEWSROOMS.test(a.publisher) ? 3 : 0) + (MOVES.test(a.title) ? 2 : 0)
      - (NOISE.test(a.publisher) ? 3 : 0) - (TIPS.test(a.title) ? 4 : 0) - (contradicts(a.title, pct) ? 4 : 0) - (now - at) / (12 * HOUR_MS);
    return { title: a.title, publisher: a.publisher || '', url: a.link, at: new Date(at).toISOString(), score };
  }).filter((a) => a && a.score > -2 && !seen.has(a.title) && seen.add(a.title))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score, ...a }) => a);
}

// ─── Asking Yahoo ────────────────────────────────────────────────────
// [] for a share of its own, null when Yahoo does not say.
const fundHoldings = (ticker) => keep(`holdings|${ticker}`, HOLDINGS_MS, async () => {
  const yahoo = await getYahoo();
  const answer = await yahoo.quoteSummary(ticker, { modules: ['quoteType', 'topHoldings'] }, RAW);
  const list = (answer?.topHoldings?.holdings || [])
    .filter((h) => h.symbol && h.holdingPercent > 0)
    .map((h) => ({ symbol: h.symbol, name: h.holdingName, weight: h.holdingPercent }));
  if (!list.length && answer?.quoteType?.quoteType !== 'EQUITY') return null;
  return list;
});

async function shareQuotes(symbols, maxAge) {
  // Yahoo's fund lists put shares from Seoul on the wrong exchange (.KQ).
  const seoul = (s) => (/^\d{6}\.KQ$/.test(s) ? [s, s.replace('.KQ', '.KS')] : [s]);
  const wanted = [...new Set(symbols.flatMap(seoul))].sort();
  if (!wanted.length) return {};
  return await keep(`quotes|${wanted.join(',')}`, maxAge, async () => {
    const yahoo = await getYahoo();
    const quotes = await yahoo.quote(wanted, {}, RAW);
    const recent = new Map(quotes
      .filter((q) => q.regularMarketChangePercent != null && Date.now() - new Date(q.regularMarketTime).getTime() < QUOTE_AGE_MS)
      .map((q) => [q.symbol, { symbol: q.symbol, ...inPounds(q.regularMarketPrice, q.currency), pct: q.regularMarketChangePercent, at: new Date(q.regularMarketTime).toISOString() }]));
    return Object.fromEntries(symbols.map((s) => [s, seoul(s).map((name) => recent.get(name)).find(Boolean)]).filter(([, q]) => q));
  }) || {};
}

// By name: under its own ticker a share outside the US has next to nothing.
const searchNews = (query, maxAge) => keep(`news|${query}`, maxAge, async () => {
  const yahoo = await getYahoo();
  const answer = await yahoo.search(query, { newsCount: 20, quotesCount: 3 }, RAW);
  return { articles: answer.news || [], symbols: (answer.quotes || []).map((q) => q.symbol).filter(Boolean) };
});

// Every five minutes over the last days: [[time, price]], oldest first.
const chartOf = (symbol, maxAge, { extended = true } = {}) => keep(`chart|${symbol}|${extended}`, maxAge, async () => {
  const yahoo = await getYahoo();
  const answer = await yahoo.chart(symbol, {
    period1: new Date(Date.now() - CHART_DAYS * 24 * HOUR_MS), interval: '5m', includePrePost: extended,
  }, RAW);
  const points = (answer?.quotes || []).filter((q) => q.close > 0).map((q) => [new Date(q.date).getTime(), q.close]);
  return points.length ? { points, offset: (answer.meta?.gmtoffset || 0) * 1000 } : null;
});

// ─── Taking a move apart ─────────────────────────────────────────────
// The last price at or before a moment.
function priceAt(points, time) {
  let price = null;
  for (const [t, p] of points || []) {
    if (t > time) break;
    price = p;
  }
  return price;
}

// In percent; null when either end is missing.
function moveOver(points, { from, to }) {
  const [a, b] = [priceAt(points, from), priceAt(points, to)];
  return a && b ? (b / a - 1) * 100 : null;
}

// The hours a day's move is about: from the last trade the day before to the
// price it stands at. `at` is a day, or a moment when the price is live.
function hoursOf(chart, at) {
  const day = String(at || '').slice(0, 10);
  const dayOf = (t) => new Date(t + chart.offset).toISOString().slice(0, 10);
  const from = chart.points.filter(([t]) => dayOf(t) < day).pop()?.[0];
  const last = chart.points.filter(([t]) => dayOf(t) === day).pop()?.[0];
  if (!from || !last) return null;
  const live = String(at).includes('T') ? Date.parse(at) : NaN;
  return { from, to: live > from && live < last ? live : last };
}

// How much of it the currencies did, in percent. `rates` are charts of what a
// euro costs, and the fund itself can be quoted in something else.
function currencyMove(weights, quoted, rates, hours) {
  const perEuro = (c) => (c === 'EUR' ? 0 : moveOver(rates[c], hours));
  const base = perEuro(quoted);
  if (base == null) return null;
  const moves = {};
  for (const [currency, weight] of Object.entries(weights)) {
    const move = perEuro(currency);
    // A rate that is missing leaves the split wrong only when it weighs.
    if (move == null) { if (weight >= 0.1) return null; continue; }
    moves[currency] = weight * (((1 + base / 100) / (1 + move / 100)) - 1) * 100;
  }
  return moves;
}

const round = (n) => Math.round(n * 100) / 100;

// The dollar by itself, the other currencies together, the rest is what the
// shares did.
function splitMove(fund, moves) {
  if (!moves) return null;
  const { USD: dollar = 0, ...rest } = moves;
  const other = Object.values(rest).reduce((sum, m) => sum + m, 0);
  const part = (pct) => ({ pct: round(pct), eur: round((fund.before * pct) / 100) });
  return { dollar: part(dollar), other: part(other), shares: part((fund.eur / fund.before) * 100 - dollar - other) };
}

// Over all of it. A fund that cannot be split counts with the shares.
function sumCauses(funds) {
  const before = funds.reduce((sum, f) => sum + f.before, 0);
  const of = (pick) => {
    const eur = funds.reduce((sum, f) => sum + pick(f), 0);
    return { eur: round(eur), pct: before > 0 ? round((eur / before) * 100) : 0 };
  };
  const split = funds.some((f) => f.split);
  return {
    total: of((f) => f.eur),
    causes: split ? {
      shares: of((f) => (f.split ? f.split.shares.eur : f.eur)), dollar: of((f) => f.split?.dollar.eur || 0), other: of((f) => f.split?.other.eur || 0),
    } : null,
  };
}

// ─── The day ─────────────────────────────────────────────────────────
async function measured(positions, maxAge) {
  const funds = byTicker(positions).map((f) => ({ ...f, quoted: f.currency === 'GBp' ? 'GBP' : f.currency || 'EUR' }));
  const [holdings, charts] = await Promise.all([
    Promise.all(funds.map((f) => fundHoldings(f.ticker))), Promise.all(funds.map((f) => chartOf(f.ticker, maxAge, { extended: false }))),
  ]);
  const known = funds.map((f, i) => ({
    ...f, holdings: holdings[i], exposure: exposureOf(f.name, holdings[i], f.quoted), hours: charts[i] && !f.closed ? hoursOf(charts[i], f.at) : null,
  }));
  const currencies = [...new Set(known.filter((f) => f.exposure && f.hours).flatMap((f) => [f.quoted, ...Object.keys(f.exposure.weights)]))].filter((c) => c !== 'EUR');
  const rates = Object.fromEntries(await Promise.all(currencies.map(async (c) => [c, (await chartOf(`EUR${c}=X`, maxAge))?.points])));
  return known.map((f) => ({
    ...f, split: f.exposure && f.hours ? splitMove(f, currencyMove(f.exposure.weights, f.quoted, rates, f.hours)) : null,
  }));
}

// What the sheet shows: the total, what it came from, and each fund.
async function dayMovers(positions, { fresh = false } = {}) {
  const funds = await measured(positions, fresh ? FRESH_MS : QUOTES_MS);
  return {
    ...sumCauses(funds),
    funds: funds.map((f) => ({ name: f.name, eur: f.eur, pct: f.pct, part: f.exposure?.part || 'Shares', split: f.split })),
    at: new Date().toISOString(),
  };
}

// What it takes to explain it: the same figures, the shares and the markets
// over the same hours, and the news.
async function dayBackground(positions, { fresh = false } = {}) {
  const maxAge = fresh ? FRESH_MS : QUOTES_MS;
  const newsAge = fresh ? FRESH_MS : NEWS_MS;
  const all = await measured(positions, maxAge);
  // One that did not trade explains nothing; it only weighs in the total.
  const funds = all.filter((f) => !f.closed);
  const holdings = Object.fromEntries(funds.map((f) => [f.ticker, f.holdings]));
  const symbols = funds.flatMap((f) => (f.holdings?.length ? f.holdings.map((h) => h.symbol) : f.holdings ? [f.ticker] : []));
  const { movers } = sumMovers(funds, holdings, await shareQuotes(symbols, maxAge));
  const hours = [...funds].sort((a, b) => b.value - a.value).find((f) => f.hours)?.hours || null;
  const { total, causes } = sumCauses(all);
  const regions = new Set(movers.map((m) => regionOf(m.symbol)));
  const searches = [
    ...MARKETS.filter((m) => regions.has(m.region)).map((m) => ({ query: m.query, about: { name: m.name } })),
    { query: 'Treasury yields Fed', about: {} },
    ...(Math.abs(causes?.dollar.pct || 0) >= 0.05 ? [{ query: 'dollar euro', about: { name: 'dollar' } }] : []),
  ];
  const [shareCharts, marketCharts, reports, found] = await Promise.all([
    Promise.all(movers.map((m) => chartOf(m.symbol, maxAge))),
    Promise.all(BACKGROUND.map(([, symbol]) => chartOf(symbol, maxAge))),
    Promise.all(searches.map((s) => searchNews(s.query, newsAge))),
    Promise.all(movers.map((m) => searchNews(m.name, newsAge))),
  ]);
  const shares = movers.map((m, i) => {
    const over = funds.find((f) => f.ticker === m.fund)?.hours;
    return { name: m.name, fund: funds.findIndex((f) => f.ticker === m.fund), weight: m.weight, move: shareCharts[i] && over ? moveOver(shareCharts[i].points, over) : null, session: m.pct, traded: m.at };
  });
  const seen = new Set();
  return {
    total, causes, hours,
    funds: funds.map((f) => ({ kind: f.exposure?.kind === 'share' ? companyName(f.name) : f.exposure?.kind || 'a fund', eur: f.eur, pct: f.pct, split: f.split, share: total.eur ? f.eur / total.eur : 0 })),
    shares,
    markets: BACKGROUND.map(([name], i) => ({ name, move: marketCharts[i] && hours ? moveOver(marketCharts[i].points, hours) : null })).filter((m) => m.move != null),
    news: [
      ...searches.flatMap((s, i) => pickNews(reports[i]?.articles, { ...s.about, limit: 5 })),
      ...movers.flatMap((m, i) => pickNews(found[i]?.articles, { name: m.name, pct: shares[i].move ?? m.pct, symbols: [m.symbol, ...(found[i]?.symbols || []).slice(0, 2)], limit: 3 })),
    ].filter((a) => !seen.has(a.title) && seen.add(a.title)),
  };
}

module.exports = {
  dayMovers, dayBackground, sumMovers, sumCauses, splitMove, currencyMove, moveOver, hoursOf, byTicker, regionOf, inPounds, pickNews, companyName,
};
