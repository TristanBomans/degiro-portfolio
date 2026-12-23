  // ─── The fund and your money ──────────────────────────────────────────
  // A fund can rise while your money in it falls: most of it came in later,
  // at a higher price. Wherever a result is shown over a longer period, what
  // one share did stands next to it, with the orders that made the gap.

  function firstBuy(holding) {
    return (holding.lots || []).reduce((first, lot) => (lot.buy_price > 0 && (!first || lot.date < first.date) ? lot : first), null);
  }

  // Since purchase, a price is measured from what the first shares cost.
  function priceSinceFirstBuy(holding) {
    const first = firstBuy(holding);
    if (!first || holding.latest_price == null || first.currency !== holding.currency) return null;
    return (holding.latest_price / first.buy_price - 1) * 100;
  }

  // From the last close before the period, like every other change.
  function priceMove(series, start, end) {
    if (!series?.dates.length) return null;
    const b = lastIndexWhere(series.dates, (d) => d < start);
    const e = lastIndexWhere(series.dates, (d) => d <= end);
    if (b < 0 || e < 0 || !(series.values[b] > 0)) return null;
    return (series.values[e] / series.values[b] - 1) * 100;
  }

  // Every order in these positions after `from`, up to and with `to`: the
  // lots still open and those sold since, put back together per day.
  function fundOrders(keys, from = '', to = '9999') {
    const own = new Set(keys.map((key) => key.replace(/-sold$/, '')));
    const orders = new Map();
    const add = (sell, date, qty, eur, price) => {
      const day = String(date || '').slice(0, 10);
      if (!day || !(qty > 0) || day <= from || day > to) return;
      const id = `${day}${sell}`;
      const order = orders.get(id) || { date: day, sell, qty: 0, eur: 0, paid: 0 };
      order.qty += qty;
      order.eur += eur || 0;
      order.paid += qty * price;
      orders.set(id, order);
    };
    for (const h of state.performanceHoldings) {
      if (!own.has(h.key.replace(/-sold$/, ''))) continue;
      for (const lot of h.lots || []) {
        const qty = Number(lot.remaining_qty) || 0;
        add(false, lot.date, qty, lot.cost_eur, lot.buy_price ?? lot.cost_eur / qty);
        if (lot.sell_date) add(true, lot.sell_date, qty, lot.value_eur, lot.value_eur / qty);
      }
    }
    return [...orders.values()].map(({ paid, ...order }) => ({ ...order, price: paid / order.qty }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // Bought or sold in the period, or since the first purchase: only then the
  // price and your money part ways.
  function tradedIn(keys, from, to) {
    const orders = fundOrders(keys, from || '', to || undefined);
    return from ? orders.length > 0 : orders.length > 1;
  }

  // The months most of the money moved in: from the biggest one outwards, as
  // long as the month next to it carries real weight too. Spread out evenly,
  // there is no such moment.
  function mainOrders(orders) {
    const total = orders.reduce((sum, o) => sum + o.eur, 0);
    if (!(total > 0)) return null;
    const monthOf = (o) => Number(o.date.slice(0, 4)) * 12 + Number(o.date.slice(5, 7));
    const months = new Map();
    for (const o of orders) months.set(monthOf(o), (months.get(monthOf(o)) || 0) + o.eur);
    const heavy = (m) => (months.get(m) || 0) >= total * 0.15;
    let [first] = [...months.entries()].sort((a, b) => b[1] - a[1])[0];
    let last = first;
    while (heavy(first - 1)) first -= 1;
    while (heavy(last + 1)) last += 1;
    const inside = orders.filter((o) => monthOf(o) >= first && monthOf(o) <= last);
    const eur = inside.reduce((sum, o) => sum + o.eur, 0);
    const lump = eur >= total * 0.5;
    const used = lump ? inside : orders;
    const qty = used.reduce((sum, o) => sum + o.qty, 0);
    return {
      lump,
      whole: inside.length === orders.length,
      price: used.reduce((sum, o) => sum + o.qty * o.price, 0) / qty,
      from: used[0].date,
      to: used[used.length - 1].date,
    };
  }

  // "Oct", "Sep – Oct", and the year when it is not this one.
  function monthsText({ from, to }) {
    const month = (date) => formatDayAs(date, { month: 'short' });
    const year = to.slice(0, 4) === String(new Date().getFullYear()) ? '' : ` ${to.slice(0, 4)}`;
    if (from.slice(0, 7) === to.slice(0, 7)) return `${month(to)}${year}`;
    return `${month(from)}${from.slice(0, 4) === to.slice(0, 4) ? '' : ` ${from.slice(0, 4)}`} – ${month(to)}${year}`;
  }

  // "Bought mostly in Apr – May at €50.00, now €45.00"
  function boughtText(orders, now, currency) {
    const main = mainOrders(orders.filter((o) => !o.sell));
    if (!main) return '';
    const when = main.lump ? `${main.whole ? '' : 'mostly '}in ${monthsText(main)} at ${formatPrice(main.price, currency)}` : `over time at ${formatPrice(main.price, currency)} on average`;
    return `Bought ${when}${now != null ? `, now ${formatPrice(now, currency)}` : ''}`;
  }

  const isFundName = (name) => /\b(etf|ucits|fund|index|tracker)\b/i.test(name || '');

  // On the position: both over the period of the chart, and why they differ.
  // Nothing when they do not.
  function fundCompare(holding, change) {
    const range = state.selectedPerfRange;
    const ctx = state.positionContext;
    const data = state.lotChartData;
    const dates = data?.dates?.length ? data.dates : graphDates();
    if (!dates.length) return null;
    const [start, end] = getPeriodBounds(range, dates);
    const from = range === 'MAX' ? '' : shiftIsoDate(start, { days: -1 });
    if (!tradedIn((holding.members || [holding]).map((h) => h.key), from, end)) return null;
    const price = range === '1D' ? change.price ?? null : range === 'MAX' ? priceSinceFirstBuy(oldestMember(holding))
      : ctx?.key === holding.key && ctx.range === range && ctx.pricePct != null ? ctx.pricePct
        : priceMove(data?.price, start, end);
    return { price, mine: change.pct ?? null, from, to: end };
  }

  function fundCompareHtml(holding, { price, mine, from, to }) {
    const largest = Math.max(Math.abs(price || 0), Math.abs(mine || 0), 0.01);
    const row = (label, value) => `
      <div class="fund-compare-row ${value < 0 ? 'is-loss' : 'is-gain'}">
        <span>${label}</span>
        <span class="year-track" aria-hidden="true"><i style="width:${(Math.abs(value || 0) / largest) * 100}%"></i></span>
        <b class="${numberClass(value)}">${value != null ? formatPct(value) : '—'}</b>
      </div>`;
    const what = holding.kind === 'tracker' || isFundName(holding.name) ? 'fund' : 'stock';
    return `
      <div class="fund-compare">
        ${row(`The ${what} itself`, price)}
        ${row('Your money', mine)}
        <p>${price != null && mine != null ? fundGapText(holding, from, to) : ''}</p>
      </div>`;
  }

  function oldestMember(holding) {
    return (holding.members || [holding]).reduce((a, b) => ((firstBuy(b)?.date || '9') < (firstBuy(a)?.date || '9') ? b : a));
  }

  // Your result is that of the shares you hold, so only what bought those.
  function fundGapText(holding, from, to) {
    const bought = (holding.lots || []).map((lot) => ({
      date: lot.date, qty: Number(lot.remaining_qty) || 0, eur: lot.cost_eur || 0, price: lot.buy_price ?? lot.cost_eur / lot.remaining_qty,
    })).filter((o) => o.qty > 0 && o.date > from && o.date <= to).sort((a, b) => a.date.localeCompare(b.date));
    return boughtText(bought, holding.latest_price, holding.currency) || 'Nothing bought in this period';
  }

  // The price chart: one share, your average, and every order on it.
  function priceChartData(holding, answers) {
    const fund = answers.map((data) => data.fund).filter((f) => f?.dates.length)
      .sort((a, b) => a.dates[0].localeCompare(b.dates[0]))[0];
    if (!fund) return null;
    return {
      ...fund,
      mode: 'price',
      cost: fund.currency === 'EUR' && holding.shares > 0 && holding.kind !== 'closed' ? holding.cost_eur / holding.shares : null,
      orders: fundOrders((holding.members || [holding]).map((m) => m.key)),
    };
  }
