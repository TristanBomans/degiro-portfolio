// Which currencies the shares in a fund trade in. A fund quoted in euro moves
// with the dollar when what it holds is American. Yahoo does not say how a
// fund is divided, so the known indexes are written down here, by the name
// they carry; roughly, which is close enough for one day. What is missing from
// 1 trades in euro or in something too small to matter.
const KNOWN = [
  // Hedged: the currencies are taken out.
  { name: /hedged/i, not: /unhedged/i, kind: 'shares hedged to euro', weights: {} },
  { name: /\b(gold|silver|precious metals?|commodit(y|ies)|bitcoin|crypto|ethereum)\b/i, not: /min(er|ing)/i, kind: 'gold, commodities or crypto', part: 'Price', weights: { USD: 1 } },
  { name: /\b(emerging|EM IMI|EMIM)\b/i, kind: 'shares from emerging markets', weights: { HKD: 0.25, TWD: 0.2, INR: 0.16, KRW: 0.13, BRL: 0.045, ZAR: 0.035 } },
  { name: /\b(all[- ]world|all country|ACWI)\b/i, kind: 'shares from the whole world', weights: { USD: 0.63, JPY: 0.05, GBP: 0.035, HKD: 0.03, CAD: 0.03 } },
  { name: /\b(S&P ?500|S&P U\.?S|nasdaq|dow jones|russell|USA|U\.S\.|US|america)\b.*\b(tech\w*|information technology)\b/i, kind: 'American technology shares', weights: { USD: 1 } },
  { name: /\bnasdaq\b/i, kind: 'American shares, mostly technology', weights: { USD: 1 } },
  { name: /\b(S&P ?500|S&P U\.?S|dow jones|russell|USA|U\.S\.|US equit\w*|north america)\b/i, kind: 'American shares', weights: { USD: 1 } },
  { name: /\bjapan|nikkei|topix\b/i, kind: 'Japanese shares', weights: { JPY: 1 } },
  { name: /\bchina\b/i, kind: 'Chinese shares', weights: { HKD: 1 } },
  { name: /\bindia\b/i, kind: 'Indian shares', weights: { INR: 1 } },
  { name: /\b(FTSE 100|united kingdom|UK)\b/i, kind: 'British shares', weights: { GBP: 1 } },
  { name: /\b(EMU|eurozone|euro stoxx|AEX|BEL ?20|DAX|CAC ?40)\b/i, kind: 'shares from the eurozone', weights: {} },
  { name: /\b(europe\w*|stoxx)\b/i, kind: 'European shares', weights: { GBP: 0.23, CHF: 0.15, SEK: 0.05, DKK: 0.04 } },
  { name: /\bworld\b/i, kind: 'shares from developed countries, about 70% American', weights: { USD: 0.72, JPY: 0.055, GBP: 0.037, CAD: 0.033 } },
];

const BY_SUFFIX = {
  T: 'JPY', L: 'GBP', HK: 'HKD', TW: 'TWD', TWO: 'TWD', KS: 'KRW', KQ: 'KRW', NS: 'INR', BO: 'INR', SW: 'CHF', TO: 'CAD', ST: 'SEK', CO: 'DKK', AX: 'AUD', SA: 'BRL', JO: 'ZAR',
};
function currencyOf(symbol) {
  const suffix = /\.([A-Z]{1,3})$/.exec(symbol)?.[1];
  return suffix ? BY_SUFFIX[suffix] || 'EUR' : 'USD';
}

// holdings: its largest shares, [] for a share of its own, null when unknown.
// Null when nothing can be said about it.
function exposureOf(name, holdings, currency = 'EUR') {
  if (holdings && !holdings.length) return { kind: 'share', part: 'Share', weights: currency === 'EUR' ? {} : { [currency]: 1 } };
  const known = KNOWN.find((k) => k.name.test(name || '') && !k.not?.test(name));
  if (known) return { part: 'Shares', ...known };
  const total = (holdings || []).reduce((sum, h) => sum + h.weight, 0);
  if (!(total > 0)) return null;
  // Not one we know: as its largest shares are divided.
  const weights = {};
  for (const h of holdings) {
    const c = currencyOf(h.symbol);
    if (c !== 'EUR') weights[c] = (weights[c] || 0) + h.weight / total;
  }
  return { kind: `a fund with ${holdings.slice(0, 3).map((h) => h.name).join(', ')}`, part: 'Shares', weights };
}

module.exports = { exposureOf, currencyOf };
