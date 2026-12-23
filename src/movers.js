// What moved the day: the shares inside the funds. A fund has no news of its
// own, but Yahoo says which ten shares weigh the most in it. Their move times
// their weight, over every fund together, is what each did to the money; the
// news is then about those shares. Nothing here belongs to one account, so
// what Yahoo answers is kept in memory for everyone.
const { getYahoo } = require('./priceFetcher');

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
const MAX_MOVERS = 5;
const MOVERS_PER_FUND = 3;
const MAX_KEPT = 500;
const RAW = { validateResult: false };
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
        name: label, symbol: share.symbol, price: quote.price ?? null, currency: quote.currency ?? null, at: quote.at, eur: 0, held: 0,
      };
      company.eur += held * (quote.pct / (100 + quote.pct));
      company.held += held;
      companies.set(id, company);
    }
  }
  const movers = [...companies.values()]
    .filter((c) => Math.abs(c.eur) >= 0.05)
    .sort((a, b) => Math.abs(b.eur) - Math.abs(a.eur))
    .slice(0, limit)
    .map(({ held, eur, ...c }) => ({
      ...c, eur: Math.round(eur * 100) / 100, pct: Math.round((eur / (held - eur)) * 10000) / 100,
    }));
  return { movers, covered: total > 0 ? Math.round((covered / total) * 100) : 0 };
}

// One line per fund, whichever brokers hold it, the biggest move first.
// positions: [{ ticker, name, value, before }], both in euro.
function byTicker(positions) {
  const funds = new Map();
  for (const { ticker, name, value, before } of positions) {
    if (!ticker || !(value > 0)) continue;
    const fund = funds.get(ticker) || { ticker, name, value: 0, before: 0 };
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
      .map((q) => [q.symbol, { ...inPounds(q.regularMarketPrice, q.currency), pct: q.regularMarketChangePercent, at: new Date(q.regularMarketTime).toISOString() }]));
    return Object.fromEntries(symbols.map((s) => [s, seoul(s).map((name) => recent.get(name)).find(Boolean)]).filter(([, q]) => q));
  }) || {};
}

// By name: under its own ticker a share outside the US has next to nothing.
const searchNews = (query, maxAge) => keep(`news|${query}`, maxAge, async () => {
  const yahoo = await getYahoo();
  const answer = await yahoo.search(query, { newsCount: 20, quotesCount: 3 }, RAW);
  return { articles: answer.news || [], symbols: (answer.quotes || []).map((q) => q.symbol).filter(Boolean) };
});

// Each fund with its own day and the shares that did it. A share in several
// funds is one share, with its news once.
async function dayMovers(positions, { fresh = false } = {}) {
  const funds = byTicker(positions);
  const tickers = funds.map((f) => f.ticker);
  const holdings = Object.fromEntries(await Promise.all(tickers.map(async (t) => [t, await fundHoldings(t)])));
  const symbols = tickers.flatMap((t) => (holdings[t]?.length ? holdings[t].map((h) => h.symbol) : holdings[t] ? [t] : []));
  const quotes = await shareQuotes(symbols, fresh ? FRESH_MS : QUOTES_MS);
  const all = sumMovers(funds, holdings, quotes, Infinity);
  const perFund = funds.length > 1 ? MOVERS_PER_FUND : MAX_MOVERS;
  const shown = funds.map((f) => ({
    name: f.name, eur: f.eur, pct: f.pct,
    movers: sumMovers([f], holdings, quotes, perFund).movers.map((m) => all.movers.find((a) => a.name === m.name)?.symbol).filter(Boolean),
  }));
  const wanted = new Set(shown.flatMap((f) => f.movers));
  const movers = all.movers.filter((m) => wanted.has(m.symbol));
  const newsAge = fresh ? FRESH_MS : NEWS_MS;
  const regions = new Set(movers.map((m) => regionOf(m.symbol)));
  const reports = MARKETS.filter((m) => regions.has(m.region));
  const [markets, found] = await Promise.all([
    Promise.all(reports.map((m) => searchNews(m.query, newsAge))),
    Promise.all(movers.map((m) => searchNews(m.name, newsAge))),
  ]);
  return {
    covered: all.covered,
    funds: shown,
    movers: movers.map((m, i) => ({
      ...m, news: pickNews(found[i]?.articles, { name: m.name, pct: m.pct, symbols: [m.symbol, ...(found[i]?.symbols || []).slice(0, 2)] }),
    })),
    market: reports.flatMap(({ region, name }, i) => pickNews(markets[i]?.articles, { name, limit: 3 }).map((a) => ({ region, ...a }))),
    at: new Date().toISOString(),
  };
}

module.exports = { dayMovers, sumMovers, byTicker, regionOf, inPounds, pickNews, companyName };
