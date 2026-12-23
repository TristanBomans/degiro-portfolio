  // ─── Position sheet ────────────────────────────────────────────────
  // Tapping a position opens one sheet: what it is worth, a chart with its
  // purchases marked on it, and every purchase written out as a sum.
  function findHolding(key) {
    if (!key) return null;
    if (key.startsWith('g:')) return mergedHolding(key);
    return state.performanceHoldings.find((h) => h.key === key) || null;
  }

  function mergedHolding(key) {
    const members = (positionGroups.get(key) || [])
      .map((k) => state.performanceHoldings.find((h) => h.key === k))
      .filter(Boolean);
    if (!members.length) return null;
    if (members.length === 1) return members[0];
    const sum = (field) => members.reduce((total, h) => total + (Number(h[field]) || 0), 0);
    const cost = sum('cost_eur');
    const gain = sum('gain_eur');
    return {
      ...members[0],
      key,
      merged: true,
      members,
      shares: sum('shares'),
      cost_eur: cost,
      value_eur: sum('value_eur'),
      gain_eur: gain,
      gain_pct: cost > 0 ? (gain / cost) * 100 : null,
      lots: members.flatMap((h) => (h.lots || []).map((lot) => ({ ...lot, broker: brokerOf(h), owner: h }))),
    };
  }

  function findLot(lotId) {
    const current = findHolding(state.selectedHoldingKey);
    const own = current?.lots?.find((item) => item.id === lotId);
    if (own) return { holding: current, lot: own };
    for (const holding of state.performanceHoldings) {
      const lot = (holding.lots || []).find((item) => item.id === lotId);
      if (lot) return { holding, lot };
    }
    return null;
  }

  // The change under the value follows the chart's period, measured like the
  // portfolio: what the market did, without money added or taken out. When
  // the sheet opens on the period its row showed, it repeats the row's figure.
  function sheetChange(holding) {
    if (holding.kind === 'closed') return { eur: holding.gain_eur, pct: holding.gain_pct, horizon: 'realised' };
    const range = state.selectedPerfRange;
    if (range === 'MAX') return { eur: holding.gain_eur, pct: holding.gain_pct, horizon: 'since purchase' };
    if (range === '1D') {
      const horizon = dayChangeHorizon();
      return { ...(positionDayChange(holding) || { pending: true }), horizon: horizon === '1d' ? 'today' : horizon };
    }
    const horizon = RANGE_HORIZON[range] || rangeLabel(range);
    const ctx = state.positionContext;
    if (ctx && ctx.key === holding.key && ctx.range === range && ctx.eur != null) return { ...ctx, horizon };
    const data = state.lotChartData;
    if (!data || data.mode !== 'position' || !data.dates?.length) return { pending: true, horizon };
    const [start, end] = getPeriodBounds(range, data.dates);
    const b = lastIndexWhere(data.dates, (d) => d < start);
    const e = lastIndexWhere(data.dates, (d) => d <= end);
    if (e < 0) return { pending: true, horizon };
    // Bought inside the period: measured from nothing, like since purchase.
    const v0 = b >= 0 ? data.values[b] ?? 0 : 0;
    const c0 = b >= 0 ? data.costs?.[b] ?? 0 : 0;
    const flow = (data.costs?.[e] ?? 0) - c0;
    const eur = (data.values[e] ?? 0) - v0 - flow;
    const base = v0 + Math.max(0, flow);
    return { eur, pct: base > 0 ? (eur / base) * 100 : null, horizon };
  }

  function renderPositionHero() {
    const holding = findHolding(state.selectedHoldingKey);
    if (!holding) return;
    const closed = holding.kind === 'closed';
    const lot = state.selectedLotId ? findLot(state.selectedLotId)?.lot : null;
    const change = lot
      ? { eur: lot.gain_eur, pct: lot.gain_pct, horizon: lot.sell_date ? `${formatDay(lot.date)} → ${formatDay(lot.sell_date)}` : `since ${formatDay(lot.date)}` }
      : sheetChange(holding);
    const compare = lot || closed ? null : fundCompare(holding, change);
    setHtml($('position-hero'), summaryHtml({
      label: lot ? (lot.sell_date ? 'Purchase, sold for' : 'Purchase, worth now') : (closed ? 'Sold for' : 'Value'),
      value: (lot ? lot.value_eur : holding.value_eur) ?? 0,
      change: change.eur != null || change.pending ? { ...change, aside: positionWhyHtml(holding) } : null,
    }) + (compare ? fundCompareHtml(holding, compare) : ''));
    // A phone has no room for the bars: there the chart's two tabs carry the figures.
    $('position-hero').classList.toggle('has-compare', Boolean(compare));
    for (const [view, value] of [['money', compare?.mine], ['price', compare?.price]]) {
      setHtml($('lot-view-selector').querySelector(`[data-lot-view="${view}"] b`), value != null ? `<span class="${numberClass(value)}">${formatPct(value)}</span>` : '');
    }
  }

  function lotPurchaseCosts(lot) {
    const quantity = Number(lot.remaining_qty) || 0;
    const purchaseValue = lot.purchase_value_eur != null
      ? Number(lot.purchase_value_eur)
      : (lot.currency === 'EUR' && lot.buy_price != null ? quantity * Number(lot.buy_price) : null);
    const costs = lot.costs_eur != null
      ? Number(lot.costs_eur)
      : (purchaseValue != null ? Math.max(0, Number(lot.cost_eur || 0) - purchaseValue) : null);
    return { quantity, purchaseValue, costs };
  }

  // "253 × €49.34 + €1 fee = €12,484.02": figures carry the line, operators
  // stay quiet, the total is the answer. "Now" is written the same way.
  function lotFormula(quantity, price, currency, fee, total) {
    const op = (sign) => `<i class="perf-lot-op">${sign}</i>`;
    return [
      formatShares(quantity),
      ...(price != null ? [op('×'), formatPrice(price, currency)] : []),
      ...(fee != null && fee > 0.004 ? [op('+'), `<span class="perf-lot-result">${formatCompactEur(fee)} <span class="perf-lot-unit">fee</span></span>`] : []),
      `<wbr><span class="perf-lot-result">${op('=')}<span class="perf-lot-total">${formatEur(total || 0)}</span></span>`,
    ].join('');
  }

  function renderPositionSheet() {
    renderPositionTop();
    renderPositionRest();
  }

  // What is in view as the sheet comes up: name, value and key figures.
  function renderPositionTop() {
    const holding = findHolding(state.selectedHoldingKey);
    if (!holding) return;
    const closed = holding.kind === 'closed';
    const lot = state.selectedLotId ? findLot(state.selectedLotId)?.lot : null;
    const brokers = [...new Set(holding.merged ? holding.members.map(brokerOf) : [brokerOf(holding)])];

    $('lot-detail-avatar').innerHTML = positionAvatar(holding.name);
    const title = $('lot-detail-title');
    title.textContent = positionTitle(holding.name);
    title.title = holding.name;
    $('lot-detail-kicker').textContent = [
      shortTicker(holding.yahoo_ticker || holding.symbol),
      closed ? 'Sold' : null,
      brokers.join(' + '),
    ].filter(Boolean).join(' · ');

    renderPositionHero();

    $('lot-detail-meta').innerHTML = lot ? lotDetailHtml(holding, lot) : positionStatsHtml(holding);
    renderLotLegend();
  }

  // My money or the price of one share, and what is drawn for each.
  function renderLotLegend() {
    const lot = Boolean(state.selectedLotId);
    const price = !lot && state.lotChartView === 'price';
    const item = (swatch, text) => `<span class="legend-item"><i class="legend-swatch ${swatch}"></i> ${text}</span>`;
    const orders = state.lotChartData?.price?.orders || [];
    setHtml($('lot-chart-legend'), positionDay() ? item('previous', 'Previous close') : price
      ? [item('value', 'Price'), state.lotChartData?.price?.cost != null ? item('invested', 'Average') : '', item('buy', 'Bought'), orders.some((o) => o.sell) ? item('sell', 'Sold') : ''].join('')
      : [item('value', 'Value'), item('invested', 'Cost'), lot ? '' : item('buy', 'Purchase')].join(''));
    const view = $('lot-view-selector');
    view.hidden = lot;
    for (const btn of view.children) {
      const on = (btn.dataset.lotView === 'price') === price;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    syncSegIndicator(view);
  }

  function setLotChartView(view) {
    if (view === state.lotChartView) return;
    state.lotChartView = view;
    renderLotLegend();
    lotChart.hoverIndex = null;
    startChartReveal(lotChart);
    lotChart.draw();
  }

  // Under it: tax and every purchase.
  function renderPositionRest() {
    const holding = findHolding(state.selectedHoldingKey);
    if (!holding) return;
    const lot = state.selectedLotId ? findLot(state.selectedLotId)?.lot : null;
    renderPositionTax(lot ? null : holding);
    renderPositionLots(holding);
  }

  // ── Tax, from the position: what selling would cost, and what selling did. ──
  function taxKeysOf(holding) {
    const members = holding.merged ? holding.members : [holding];
    return members.map((m) => ({ key: String(m.key).replace(/-sold$/, ''), broker: brokerOf(m), merged: Boolean(holding.merged) }));
  }

  // One line, the rest is a tap away: What if opens on this position.
  function positionTaxSellHtml(holding) {
    const year = currentTaxYear();
    const lines = taxKeysOf(holding).map(({ key, broker }) => {
      const position = taxPosition(key);
      if (!position || position.price_eur == null) return null;
      const held = taxHeld(key);
      // As it stands today, whatever the What if page has pulled out.
      const free = Math.min(held, taxFreeQty(key, [], year));
      const answer = free >= held - 1e-8 ? 'All tax-free'
        : free > 0 ? `${formatShortEur(free * position.price_eur)} tax-free` : 'Taxed';
      return { key, broker, answer };
    }).filter(Boolean);
    // The same at every broker is said once.
    const same = lines.every((line) => line.answer === lines[0].answer);
    return (same ? lines.slice(0, 1) : lines).map(({ key, broker, answer }) => `
      <button class="position-sell" type="button" data-sheet-simulate="${escapeHtml(key)}">
        <span>If you sell in ${year}${same ? '' : ` · ${escapeHtml(broker)}`}</span>
        <strong>${answer}</strong>
        ${CHEVRON_SVG}
      </button>`).join('');
  }

  function positionTaxSalesHtml(holding) {
    const keys = new Set(taxKeysOf(holding).map((k) => k.key));
    const sales = (state.capitalGains?.sales || []).filter((sale) => keys.has(sale.key));
    if (!sales.length) return '';
    const total = sales.reduce((sum, sale) => sum + sale.gain_eur, 0);
    return `<div class="position-tax-head"><span>Taxed sales · <b class="${numberClass(total)}">${formatSignedEur(total)}</b></span><button class="btn btn-ghost btn-tiny" type="button" data-sheet-tax>Tax overview</button></div>
      ${sales.slice().reverse().map((sale) => `
        <button class="position-tax-row is-clickable" type="button" data-sheet-sale="${state.capitalGains.sales.indexOf(sale)}">
          <span>
            <strong>${formatDay(sale.date)} · ${formatShareCount(sale.quantity)}</strong>
            <small>Sold for ${formatEur(sale.proceeds_eur)} · counts for ${sale.year}</small>
          </span>
          <span class="tax-num ${numberClass(sale.gain_eur)}">${formatSignedEur(sale.gain_eur)}</span>
          ${CHEVRON_SVG}
        </button>`).join('')}`;
  }

  function renderPositionTax(holding) {
    const el = $('position-tax');
    const html = holding && state.capitalGains
      ? (holding.kind === 'closed' ? positionTaxSalesHtml(holding) : positionTaxSellHtml(holding))
      : '';
    el.innerHTML = html;
    el.hidden = !html;
    el.classList.toggle('is-plain', Boolean(html) && holding.kind !== 'closed');
  }

  // Back from Tax to the position: an open position if there still is one.
  function positionKeyForTax(key) {
    for (const [groupKey, members] of positionGroups) {
      if (members.includes(key)) return groupKey;
    }
    const open = state.performanceHoldings.find((h) => h.key === key);
    if (open) return key;
    return state.performanceHoldings.find((h) => h.key === `${key}-sold`)?.key || null;
  }

  function positionStatsHtml(holding) {
    const stat = (label, value) => `<div class="position-stat"><dt>${label}</dt><dd>${value}</dd></div>`;
    if (holding.kind === 'closed') {
      const first = (holding.lots || []).reduce((min, lot) => (!min || lot.date < min ? lot.date : min), '');
      return `<dl class="position-stats">
        ${stat('Bought', first ? formatDay(first) : '—')}
        ${stat('Sold', formatDay(lastSellDate(holding)))}
        ${stat('Cost', formatEur(holding.cost_eur || 0))}
      </dl>`;
    }
    const avg = holding.shares > 0 ? (holding.cost_eur || 0) / holding.shares : null;
    const split = holding.merged ? `<div class="position-brokers">${holding.members.map((m) => `
      <div class="position-broker">
        <strong>${escapeHtml(brokerOf(m))}</strong>
        <span>${formatShares(m.shares)} sh · ${m.value_eur != null ? formatEur(m.value_eur) : '—'}</span>
      </div>`).join('')}</div>` : '';
    return `<dl class="position-stats">
        ${stat('Shares', formatShares(holding.shares))}
        ${stat('Avg cost', avg != null ? formatPrice(avg, 'EUR') : '—')}
        ${stat('Price', holding.latest_price != null ? formatPrice(holding.latest_price, holding.currency) : '—')}
        ${stat('Cost', formatEur(holding.cost_eur || 0))}
      </dl>${split}`;
  }

  function lotDetailHtml(holding, lot) {
    const closed = holding.kind === 'closed' || lot.realized;
    const { quantity, purchaseValue, costs } = lotPurchaseCosts(lot);
    const breakEvenPrice = lot.break_even_price != null
      ? Number(lot.break_even_price)
      : (!closed && lot.currency === 'EUR' && quantity > 0 ? Number(lot.cost_eur || 0) / quantity : null);
    const latestPrice = lot.owner?.latest_price ?? holding.latest_price;
    const priceMove = lot.price_move_eur != null
      ? Number(lot.price_move_eur)
      : (!closed && lot.currency === 'EUR' && latestPrice != null && lot.buy_price != null
        ? quantity * (Number(latestPrice) - Number(lot.buy_price))
        : null);
    const fxImpact = lot.fx_impact_eur != null ? Number(lot.fx_impact_eur) : null;
    const remaining = lot.remaining_qty !== lot.original_qty
      ? `${formatShares(lot.remaining_qty)} of ${formatShareCount(lot.original_qty)} ${closed ? 'sold' : 'remaining'}`
      : formatShareCount(lot.remaining_qty);
    return `
      <div class="lot-cost-card">
        <div class="lot-cost-head">
          <span class="lot-cost-title">Purchase of ${formatDay(lot.date)}${lot.broker ? ` · ${escapeHtml(lot.broker)}` : ''}</span>
          <button class="btn btn-ghost btn-tiny" type="button" data-lot-now>Whole position</button>
        </div>
        <div class="lot-cost-grid">
          <div class="lot-cost-item"><span>Shares</span><strong>${remaining}</strong></div>
          <div class="lot-cost-item"><span>Buy / share</span><strong>${lot.buy_price != null ? formatPrice(lot.buy_price, lot.currency) : '—'}</strong></div>
          ${closed
            ? `<div class="lot-cost-item"><span>Purchase value</span><strong>${purchaseValue != null ? formatEur(purchaseValue) : '—'}</strong></div>`
            : `<div class="lot-cost-item"><span>Live / share</span><strong>${latestPrice != null ? formatPrice(latestPrice, holding.currency) : '—'}</strong></div>`}
          <div class="lot-cost-item"><span>Costs</span><strong>${costs != null ? formatEur(costs) : '—'}</strong></div>
          ${closed
            ? `<div class="lot-cost-item"><span>Sold</span><strong>${formatDay(lot.sell_date)}</strong></div>`
            : `<div class="lot-cost-item"><span>Break-even / share</span><strong>${breakEvenPrice != null ? formatPrice(breakEvenPrice, lot.currency) : '—'}</strong></div>`}
        </div>
        ${!closed && priceMove != null ? `
          <div class="lot-cost-equation">
            <span>Price move <strong class="${numberClass(priceMove)}">${formatSignedEur(priceMove)}</strong></span>
            ${fxImpact != null && Math.abs(fxImpact) >= 0.005 ? `<span>FX <strong class="${numberClass(fxImpact)}">${formatSignedEur(fxImpact)}</strong></span>` : ''}
            <span>Costs <strong class="negative">-${formatEur(costs || 0)}</strong></span>
            <span class="lot-cost-net">Net <strong class="${numberClass(lot.gain_eur)}">${lot.gain_eur != null ? formatSignedEur(lot.gain_eur) : '—'}</strong></span>
          </div>` : ''}
        ${closed ? '<div class="lot-closed-note">Realised result from this purchase through the sale.</div>' : ''}
      </div>`;
  }

  function renderPositionLots(holding) {
    const container = $('position-lots');
    const closed = holding.kind === 'closed';
    const lots = [...(holding.lots || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    if (!lots.length) {
      container.innerHTML = '';
      return;
    }
    const now = !closed && holding.latest_price != null ? `
      <button class="perf-lot perf-lot-now${state.selectedLotId ? '' : ' selected'}" type="button" data-lot-now>
        <div class="perf-lot-main">
          <div class="perf-lot-date">Now</div>
          <div class="perf-lot-meta">${lotFormula(holding.shares, holding.latest_price, holding.currency, null, holding.value_eur)}</div>
        </div>
        <div class="perf-lot-right">
          <div class="perf-lot-pct ${numberClass(holding.gain_eur)}">${holding.gain_pct != null ? formatPct(holding.gain_pct) : '—'}</div>
          <div class="perf-lot-gain ${numberClass(holding.gain_eur)}">${holding.gain_eur != null ? formatSignedEur(holding.gain_eur) : '—'}</div>
        </div>
      </button>` : '';
    container.innerHTML = `
      <div class="position-lots-head">
        <h3>Purchases</h3>
        <span>${lots.length} ${closed ? 'sold' : 'open'} lot${lots.length === 1 ? '' : 's'}</span>
      </div>
      <div class="perf-lots">
        ${now}
        ${lots.map((lot) => {
          const { costs } = lotPurchaseCosts(lot);
          const dateLabel = lot.sell_date ? `${formatDay(lot.date)} → ${formatDay(lot.sell_date)}` : formatDay(lot.date);
          return `
            <button class="perf-lot${state.selectedLotId === lot.id ? ' selected' : ''}" type="button" data-lot-id="${escapeHtml(lot.id)}">
              <div class="perf-lot-main">
                <div class="perf-lot-date">${dateLabel}${holding.merged && lot.broker ? `<span class="perf-lot-broker">${escapeHtml(lot.broker)}</span>` : ''}</div>
                <div class="perf-lot-meta">${lotFormula(lot.remaining_qty, lot.buy_price, lot.currency, costs, lot.cost_eur)}</div>
              </div>
              <div class="perf-lot-right">
                <div class="perf-lot-pct ${numberClass(lot.gain_pct)}">${lot.gain_pct != null ? formatPct(lot.gain_pct) : '—'}</div>
                <div class="perf-lot-gain ${numberClass(lot.gain_eur)}">${lot.gain_eur != null ? formatSignedEur(lot.gain_eur) : '—'}</div>
              </div>
            </button>`;
        }).join('')}
      </div>`;
  }

  // ── The chart's data: kept once it was here, and fetched ahead for the
  // positions you own (warmPositions) and the row under your finger.
  function lotChartUrl(holding, lot) {
    const owner = lot.owner || holding;
    const params = new URLSearchParams({ qty: String(lot.remaining_qty), from: lot.date });
    if (lot.sell_date) params.set('to', lot.sell_date);
    return `/api/${owner.is_manual ? 'manual-holdings' : 'stock'}/${owner.id}/lot-chart?${params}`;
  }

  function positionChartUrl(holding) {
    return holding.is_manual
      ? `/api/manual-holdings/${holding.id}/position-chart`
      : `/api/stock/${holding.id}/position-chart?mode=${holding.kind === 'closed' ? 'sold' : 'open'}`;
  }

  const positionChartUrls = (holding) => (holding.members || [holding]).map(positionChartUrl);

  let warmingPositions = false;

  // One after the other, so nothing you tap has to wait for these.
  async function warmPositions() {
    if (warmingPositions || navigator.connection?.saveData) return;
    warmingPositions = true;
    try {
      for (const holding of state.performanceHoldings.filter((h) => h.kind !== 'closed')) {
        const url = positionChartUrl(holding);
        if (!answerHere(url)) await ask(url);
      }
    } catch { /* asked again when a position opens */ }
    warmingPositions = false;
  }

  function prefetchPosition(key) {
    const holding = findHolding(key);
    if (!holding) return;
    prefetch(positionChartUrls(holding));
    const day = positionDayUrl(holding);
    if (state.selectedChartRange === '1D' && canAskDay(graphWindow('1D', 0), day)) prefetch([day]);
  }

  function prefetchLot(lotId) {
    const found = findLot(lotId);
    if (found) prefetch([lotChartUrl(found.holding, found.lot)]);
  }

  // Shows what is here at once, then what the server has now. stillWanted():
  // the sheet may have moved on to another purchase in between.
  async function loadChart(urls, build, stillWanted) {
    const show = () => {
      const answers = urls.map(answerHere);
      const before = state.lotChartData;
      if (before?.answers.length === answers.length && before.answers.every((answer, i) => answer === answers[i])) return;
      state.lotChartData = { ...build(answers), answers };
      renderLotRangeButtons();
      if (!state.selectedLotId) renderPositionHero();
      renderLotLegend();
      // A chart that is there from the start does not fade in as well.
      if (before || state.lotChartLoading) startChartReveal(lotChart);
      lotChart.draw();
    };
    if (urls.every(answerHere)) show();
    if (urls.every(isCurrent)) return;
    const request = {};
    state.lotChartLoading = request;
    syncLotChartLoading();
    try {
      await Promise.all(urls.map(ask));
      if (stillWanted()) show();
    } catch (err) {
      console.error('Failed to load the chart', err);
    } finally {
      if (state.lotChartLoading === request) state.lotChartLoading = null;
      syncLotChartLoading();
    }
  }

  function loadLotChart(holding, lot) {
    // The chart on screen stays until the new one is here, then makes way for it.
    if (!holding || !lot?.date) return Promise.resolve();
    return loadChart(
      [lotChartUrl(holding, lot)],
      ([data]) => ({ dates: data.dates || [], values: data.values || [], cost: lot.cost_eur, mode: 'lot' }),
      () => state.selectedLotId === lot.id,
    );
  }

  function loadPositionChart(holding) {
    return loadChart(
      positionChartUrls(holding),
      (answers) => ({
        ...sumSeries(answers.map((data) => ({ dates: data.dates || [], values: data.values || [], costs: data.costs || [] }))),
        mode: 'position',
        buys: (holding.lots || []).map((lot) => ({ date: lot.date, id: lot.id })),
        price: priceChartData(holding, answers),
      }),
      () => state.selectedHoldingKey === holding.key && !state.selectedLotId,
    );
  }

  // A fund held at two brokers charts as one line: both series added up,
  // each carried forward over days the other one has a price for.
  function sumSeries(list) {
    if (list.length === 1) return list[0];
    const dates = [...new Set(list.flatMap((series) => series.dates))].sort();
    const cursors = list.map(() => ({ i: 0, value: 0, cost: 0 }));
    const values = [];
    const costs = [];
    for (const date of dates) {
      let value = 0;
      let cost = 0;
      list.forEach((series, k) => {
        const cur = cursors[k];
        while (cur.i < series.dates.length && series.dates[cur.i] <= date) {
          cur.value = series.values[cur.i] ?? cur.value;
          cur.cost = series.costs[cur.i] ?? cur.cost;
          cur.i += 1;
        }
        value += cur.value;
        cost += cur.cost;
      });
      values.push(value);
      costs.push(cost);
    }
    return { dates, values, costs };
  }

  // An empty chart shows a soft placeholder while its first data loads.
  function syncLotChartLoading() {
    $('lot-chart-wrap')?.classList.toggle('is-loading', !state.lotChartData && Boolean(state.lotChartLoading));
  }

  function isCompactView() {
    return window.matchMedia('(max-width: 860px)').matches;
  }

  function selectLot(lotId) {
    const found = findLot(lotId);
    if (!found) return;
    state.selectedLotId = lotId;
    if (!state.selectedHoldingKey) state.selectedHoldingKey = found.holding.key;
    renderPositionSheet();
    loadLotChart(found.holding, found.lot);
  }

  function selectPosition(key) {
    const holding = findHolding(key);
    if (!holding) return;
    state.selectedHoldingKey = key;
    state.selectedLotId = null;
    renderPositionSheet();
    loadPositionChart(holding);
  }

  // On phones the detail is a bottom sheet that slides up over a dimmed page
  // and slides back down; swiping it down dismisses it (bindSheetSwipes). On
  // wider screens it settles in as a centred card.
  const SHEET_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
  let sheetClosing = null;

  function sheetMotionAllowed() {
    return !window.matchMedia('(prefers-reduced-motion: reduce)').matches && Boolean(Element.prototype.animate);
  }

  // How far the sheet travels: from its top edge to just below the screen.
  function sheetTravel(sheet) {
    return Math.max(0, window.innerHeight - sheet.getBoundingClientRect().top);
  }

  // The backdrop dims (and blurs, on wide screens) without fading the sheet.
  function backdropFrames(overlay) {
    const style = getComputedStyle(overlay);
    const blur = style.backdropFilter && style.backdropFilter !== 'none';
    return [
      { backgroundColor: 'rgb(0 0 0 / 0)', ...(blur ? { backdropFilter: 'blur(0px)' } : {}) },
      { backgroundColor: style.backgroundColor, ...(blur ? { backdropFilter: style.backdropFilter } : {}) },
    ];
  }

  function animateSheetIn(sheet, overlay) {
    if (!sheetMotionAllowed()) return null;
    overlay.animate(backdropFrames(overlay), { duration: 160, easing: 'ease-out' });
    if (isCompactView()) {
      return sheet.animate(
        [{ transform: `translateY(${sheetTravel(sheet)}px)` }, { transform: 'translateY(0)' }],
        { duration: 200, easing: SHEET_EASE },
      );
    }
    return sheet.animate(
      [{ opacity: 0, transform: 'translateY(14px) scale(0.985)' }, { opacity: 1, transform: 'none' }],
      { duration: 160, easing: SHEET_EASE },
    );
  }

  function animateSheetOut(sheet, overlay, dragOffset = 0) {
    if (!sheetMotionAllowed()) return null;
    overlay.animate(backdropFrames(overlay).reverse(), { duration: 110, easing: 'ease-in', fill: 'forwards' });
    if (isCompactView()) {
      // A swipe hands over at its offset and keeps its speed.
      return sheet.animate(
        [{ transform: `translateY(${dragOffset}px)` }, { transform: `translateY(${sheetTravel(sheet) + dragOffset}px)` }],
        { duration: 110, easing: dragOffset ? 'cubic-bezier(0.2, 0.6, 0.4, 1)' : 'cubic-bezier(0.4, 0, 0.8, 0.6)', fill: 'forwards' },
      );
    }
    return sheet.animate(
      [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(10px) scale(0.985)' }],
      { duration: 90, easing: 'ease-in', fill: 'forwards' },
    );
  }

  function finishSheetClose() {
    if (sheetClosing) sheetClosing();
  }

  function closePerformanceOverlay({ fromHistory = false, dragOffset = 0 } = {}) {
    if (!state.perfOverlayOpen) return;
    const shouldPopHistory = state.perfOverlayHistoryEntry && !fromHistory;
    const trigger = state.perfOverlayTrigger;
    const overlay = $('performance-overlay');
    const sheet = $('performance-overlay-sheet');

    state.perfOverlayOpen = false;
    state.perfOverlayHistoryEntry = false;
    state.perfOverlayTrigger = null;
    if (shouldPopHistory) history.back();

    let done = false;
    const teardown = () => {
      if (done) return;
      done = true;
      sheetClosing = null;
      sheet.getAnimations().forEach((anim) => anim.cancel());
      overlay.getAnimations().forEach((anim) => anim.cancel());
      sheet.style.transform = '';
      sheet.style.transition = '';
      overlay.classList.remove('show');
      overlay.setAttribute('aria-hidden', 'true');
      document.body.classList.remove('performance-overlay-open');
      document.querySelector('.app').inert = false;
      state.selectedHoldingKey = null;
      state.selectedLotId = null;
      state.positionContext = null;
      state.lotChartData = null;
      $('position-tax').innerHTML = '';
      $('position-lots').innerHTML = '';
      requestAnimationFrame(() => trigger?.focus?.({ preventScroll: true }));
    };

    sheet.style.transition = '';
    sheet.style.transform = '';
    const anim = animateSheetOut(sheet, overlay, dragOffset);
    if (!anim) {
      teardown();
      return;
    }
    sheetClosing = teardown;
    anim.finished.then(teardown, teardown);
  }

  // Every bottom sheet on a phone follows the same gesture: a downward swipe
  // drags it and a long or quick enough one dismisses it. The swipe can start
  // anywhere on the sheet, as long as the content under the finger is scrolled
  // to the top; controls that need their own drag (inputs, sliders, charts)
  // keep it. Touch events, not pointer events, so the swipe can claim the
  // gesture before the browser starts scrolling or pull-to-refresh.
  function bindSheetSwipe(container, { sheet: getSheet, isOpen, dismiss }) {
    let drag = null;
    const scrolledBetween = (el, root) => {
      for (let node = el; node; node = node.parentElement) {
        if (node.scrollTop > 0) return true;
        if (node === root) return false;
      }
      return false;
    };
    container.addEventListener('touchstart', (e) => {
      drag = null;
      const sheet = getSheet();
      if (!sheet || e.touches.length !== 1 || !isOpen() || !isCompactView()) return;
      if (!sheet.contains(e.target)) return;
      if (e.target.closest('input, textarea, select, canvas, [contenteditable], [data-no-sheet-swipe]')) return;
      const t = e.touches[0];
      drag = { sheet, x0: t.clientX, y0: t.clientY, dy: 0, active: false, samples: [[performance.now(), t.clientY]] };
    }, { passive: true });
    container.addEventListener('touchmove', (e) => {
      if (!drag) return;
      const t = e.touches[0];
      const dx = t.clientX - drag.x0;
      const dy = t.clientY - drag.y0;
      if (!drag.active) {
        if (!dx && !dy) return;
        if (dy <= 0 || Math.abs(dx) > dy || scrolledBetween(e.target, container)) {
          drag = null;
          return;
        }
        drag.active = true;
        drag.sheet.style.transition = 'none';
      }
      if (e.cancelable) e.preventDefault();
      drag.dy = dy > 0 ? dy : dy / 6;
      drag.sheet.style.translate = `0 ${drag.dy}px`;
      drag.samples.push([performance.now(), t.clientY]);
      if (drag.samples.length > 5) drag.samples.shift();
    }, { passive: false });
    const end = () => {
      if (!drag) return;
      const { sheet, dy, active, samples } = drag;
      drag = null;
      if (!active) return;
      const [t0, y0] = samples[0];
      const [t1, y1] = samples[samples.length - 1];
      const velocity = (y1 - y0) / Math.max(1, t1 - t0);
      if (dy > Math.min(140, sheet.offsetHeight * 0.3) || (dy > 24 && velocity > 0.5)) {
        dismiss(dy, sheet);
        return;
      }
      sheet.style.transition = 'translate 160ms var(--motion-spring)';
      sheet.style.translate = '';
    };
    container.addEventListener('touchend', end);
    container.addEventListener('touchcancel', end);
  }

  function resetSheetSwipe(sheet) {
    if (!sheet) return;
    sheet.style.translate = '';
    sheet.style.transition = '';
  }

  function bindSheetSwipes() {
    const perfOverlay = $('performance-overlay');
    bindSheetSwipe(perfOverlay, {
      sheet: () => $('performance-overlay-sheet'),
      isOpen: () => state.perfOverlayOpen,
      dismiss: (dy, sheet) => {
        // The close animation picks up from the drag offset as a transform.
        resetSheetSwipe(sheet);
        closePerformanceOverlay({ dragOffset: dy });
      },
    });

    ['manual-overlay', 'confirm-overlay', 'scan-overlay', ...TAX_OVERLAYS].forEach((id) => {
      const overlay = $(id);
      if (!overlay) return;
      bindSheetSwipe(overlay, {
        sheet: () => overlay.querySelector('.dialog'),
        isOpen: () => overlay.classList.contains('show') && !overlay.classList.contains('is-closing'),
        dismiss: () => closeOverlay(id),
      });
    });
  }

  // The sheet's chart starts on the range the list shows. What is sold has no
  // day of its own.
  function sheetRangeFor(range, holding) {
    if (range === '1D' && holding?.kind === 'closed') return '1W';
    return range === 'MONTH' ? '1M' : range;
  }

  async function openHoldingPerformance(key, trigger = null) {
    if (!findHolding(key)) await loadEverything();
    if (!findHolding(key)) return;
    finishSheetClose();

    const row = state.positionRows?.get(key);
    state.positionContext = row && isLatestSelection()
      ? { key, eur: row.changeEur, pct: row.changePct, pricePct: row.pricePct, range: state.selectedChartRange }
      : null;
    state.selectedPerfRange = sheetRangeFor(state.selectedChartRange, findHolding(key));
    state.perfOverlayTrigger = trigger || document.activeElement;
    state.perfOverlayOpen = true;
    const overlay = $('performance-overlay');
    const sheet = $('performance-overlay-sheet');
    overlay.classList.add('show');
    overlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('performance-overlay-open');
    const historyState = history.state && typeof history.state === 'object' ? history.state : {};
    history.pushState({ ...historyState, performanceOverlay: true }, '');
    state.perfOverlayHistoryEntry = true;

    // Moving within the tap itself: the next frame already shows the sheet
    // coming up. Its chart and purchases, still under the edge of the screen
    // then, are filled in right after.
    state.lotChartData = null;
    state.lotChartView = 'money';
    lotChart.reset();
    state.selectedHoldingKey = key;
    state.selectedLotId = null;
    renderPositionTop();
    afterFrame(() => {
      if (!state.perfOverlayOpen || state.selectedHoldingKey !== key || state.selectedLotId) return;
      renderPositionRest();
      loadPositionChart(findHolding(key));
      loadPositionDay();
    });
    overlay.scrollTop = 0;
    sheet.querySelector('.panel-body').scrollTop = 0;
    const settled = () => {
      if (!state.perfOverlayOpen) return;
      document.querySelector('.app').inert = true;
      sheet.focus({ preventScroll: true });
    };
    const motion = animateSheetIn(sheet, overlay);
    if (motion) motion.finished.then(settled, () => {});
    else settled();
  }

  // New data while a position is open: its figures and chart follow.
  function syncPositionSheet() {
    if (!state.perfOverlayOpen) return;
    const holding = findHolding(state.selectedHoldingKey);
    if (!holding) {
      closePerformanceOverlay();
      return;
    }
    const lot = state.selectedLotId ? findLot(state.selectedLotId) : null;
    if (!lot) state.selectedLotId = null;
    renderPositionSheet();
    if (lot) loadLotChart(lot.holding, lot.lot);
    else {
      loadPositionChart(holding);
      loadPositionDay();
    }
  }
