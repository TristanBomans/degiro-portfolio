  function graphDates() {
    return state.latestPortfolioHistoryData?.dates || [];
  }

  function lastIndexWhere(dates, predicate) {
    for (let i = dates.length - 1; i >= 0; i--) {
      if (predicate(dates[i])) return i;
    }
    return -1;
  }

  function graphWindow() {
    const data = state.latestPortfolioHistoryData;
    const dates = data?.dates || [];
    const bounds = getChartWindowBounds(state.selectedChartRange, dates, state.chartRangeOffset);
    let startIdx = dates.findIndex((d) => d >= (bounds.chartStart || bounds.start));
    if (startIdx === -1) startIdx = 0;
    let endIdx = lastIndexWhere(dates, (d) => d <= bounds.end);
    if (endIdx < startIdx) endIdx = startIdx;

    // The period change is measured from the close before the window (YTD
    // starts from the last close of the previous year). Windows that start
    // before the first data point measure from zero, like the overview.
    let baselineIdx = -1;
    if (!bounds.zeroBaseline) {
      baselineIdx = bounds.calendar
        ? lastIndexWhere(dates, (d) => d < bounds.start)
        : lastIndexWhere(dates, (d) => d <= bounds.start);
    }
    const baseline = baselineIdx >= 0
      ? { date: dates[baselineIdx], value: data.values[baselineIdx] || 0, invested: data.invested[baselineIdx] || 0 }
      : { date: dates.length ? shiftIsoDate(dates[0], { days: -1 }) : null, value: 0, invested: 0 };

    return {
      ...bounds,
      startIdx,
      endIdx,
      baseline,
      baselineIdx,
      hasBaseline: baselineIdx >= 0,
      canPrev: bounds.shiftable && dates.length > 0 && bounds.start > dates[0],
      canNext: bounds.shiftable && state.chartRangeOffset < 0,
    };
  }

  // A day window measures each day against the market day before it, so
  // scrubbing through the week shows every day's own move.
  function baselineFor(idx, win = graphWindow()) {
    const data = state.latestPortfolioHistoryData;
    if (!win.oneDay || !data || idx == null) return win.baseline;
    for (let i = idx - 1; i >= 0; i--) {
      if (isTradingDay(data.dates[i])) {
        return { date: data.dates[i], value: data.values[i] || 0, invested: data.invested[i] || 0 };
      }
    }
    return win.baseline;
  }

  function graphPeriodChange(idx, win = graphWindow()) {
    const data = state.latestPortfolioHistoryData;
    if (!data || idx == null || idx < 0) return null;
    const baseline = baselineFor(idx, win);
    const value = data.values[idx] ?? 0;
    const invested = data.invested[idx] ?? 0;
    const flow = invested - baseline.invested;
    const eur = value - baseline.value - flow;
    const base = baseline.value + Math.max(0, flow);
    return { eur, pct: base > 0 ? (eur / base) * 100 : null };
  }

  function isLatestSelection(win = graphWindow()) {
    return state.chartRangeOffset === 0 && state.selectedHistoryDate === windowEndDate(win);
  }

  // How the selected change is named: "today", "this year", or the dates of
  // a window paged back in time.
  function horizonLabel(win = graphWindow()) {
    if (win.oneDay) {
      if (!isLatestSelection(win)) return formatPagerDate(state.selectedHistoryDate || win.end);
      const horizon = dayChangeHorizon();
      return horizon === '1d' ? 'today' : horizon;
    }
    if (state.chartRangeOffset !== 0) return win.label;
    return RANGE_HORIZON[state.selectedChartRange] || win.label;
  }

  function nearestHistoryDate(targetDate, dates = graphDates()) {
    if (!dates.length || !targetDate) return targetDate;
    if (dates.includes(targetDate)) return targetDate;
    let nearest = dates[0];
    let best = Math.abs(parseDayMs(nearest) - parseDayMs(targetDate));
    for (const d of dates) {
      const diff = Math.abs(parseDayMs(d) - parseDayMs(targetDate));
      if (diff < best) { nearest = d; best = diff; }
    }
    return nearest;
  }

  function windowEndDate(win = graphWindow()) {
    return graphDates()[win.endIdx] || null;
  }

  function isDateInWindow(date, win = graphWindow()) {
    const dates = graphDates();
    return Boolean(date && dates.length && date >= dates[win.startIdx] && date <= dates[win.endIdx]);
  }

  function selectGraphDate(date, { immediate = false } = {}) {
    const dates = graphDates();
    if (!date || !dates.length) return;
    const win = graphWindow();
    const snapped = nearestHistoryDate(date, dates.slice(win.startIdx, win.endIdx + 1));
    if (snapped === state.selectedHistoryDate && !immediate) return;
    state.selectedHistoryDate = snapped;
    renderGraphHeader();
    renderPeriodPager();
    valuationChart.draw();
    scheduleGraphSnapshot(immediate);
  }

  function setGraphWindow(rangeKey, offset, { remember = true } = {}) {
    state.selectedChartRange = rangeKey;
    state.chartRangeOffset = offset;
    if (remember && PORTFOLIO_RANGES.includes(rangeKey)) localStorage.setItem('portfolioRange', rangeKey);
    renderChartRangeButtons();
    valuationChart.hoverIndex = null;
    startChartReveal(valuationChart);
    selectGraphDate(windowEndDate(), { immediate: true });
  }

  function shiftGraphPeriod(delta) {
    const win = graphWindow();
    if ((delta < 0 && !win.canPrev) || (delta > 0 && !win.canNext)) return;
    state.chartRangeOffset = Math.min(0, state.chartRangeOffset + delta);
    valuationChart.hoverIndex = null;
    startChartReveal(valuationChart);
    selectGraphDate(windowEndDate(), { immediate: true });
  }

  function jumpToGraphDate(date) {
    const dates = graphDates();
    if (!date || !dates.length) return;
    const target = nearestHistoryDate(date, dates);
    let offset = 0;
    while (offset > -5000) {
      const bounds = getChartWindowBounds(state.selectedChartRange, dates, offset);
      if (!bounds.shiftable || target > bounds.start || (bounds.calendar && target >= bounds.start)) break;
      offset -= 1;
    }
    if (offset !== state.chartRangeOffset) startChartReveal(valuationChart);
    state.chartRangeOffset = offset;
    selectGraphDate(target, { immediate: true });
  }

  function renderGraphHeader() {
    const header = $('tt-header-display');
    const data = state.latestPortfolioHistoryData;
    const idx = data?.dates?.indexOf(state.selectedHistoryDate) ?? -1;
    if (idx < 0) {
      header.innerHTML = '';
      $('graph-legend').innerHTML = '';
      return;
    }
    const win = graphWindow();
    const value = data.values[idx] ?? 0;
    const invested = data.invested[idx];
    const openCost = (data.open_cost || [])[idx];
    // Today's move comes from the live prices, like the rows under it.
    const period = positionsSource(win) === 'holdings'
      ? (holdingsDayChange() || graphPeriodChange(idx, win))
      : graphPeriodChange(idx, win);
    // Opened from History, the title already names the period.
    const label = horizonLabel(win);
    const horizon = state.drill && label === win.label ? '' : label;
    const investedPnl = invested != null ? value - invested : null;
    const investedPct = invested > 0 ? (investedPnl / invested) * 100 : null;
    const openPnl = openCost != null ? value - openCost : null;
    const openPct = openCost > 0 ? (openPnl / openCost) * 100 : null;

    header.innerHTML = summaryHtml({
      label: 'Portfolio value',
      value,
      change: period ? { ...period, horizon } : null,
    });
    // The blue line is the value above; the legend names what else is drawn
    // (the two lines and the bars of money added) with their figures.
    $('graph-legend').innerHTML = graphLegendHtml([
      { kind: 'invested', label: 'Invested', value: invested, eur: investedPnl, pct: investedPct },
      { kind: 'open', label: 'Open', value: openCost, eur: openPnl, pct: openPct },
    ], periodFlows(idx, win));
    setCompactHeader('portfolio', value, period ? { ...period, horizon } : null);
  }

  // ─── Money in ─────────────────────────────────────────────────────
  // Money moved into or out of the market shows as the steps of the invested
  // line: buys add to it, sale proceeds take from it. The first day counts
  // everything bought before it.
  function flowsBetween(fromIdx, toIdx) {
    const data = state.latestPortfolioHistoryData;
    const flows = [];
    if (!data?.invested) return flows;
    for (let i = Math.max(0, fromIdx); i <= toIdx && i < data.dates.length; i++) {
      const now = data.invested[i];
      const before = i > 0 ? data.invested[i - 1] : 0;
      if (now == null || before == null) continue;
      const amount = now - before;
      if (Math.abs(amount) >= 0.5) {
        flows.push({ date: data.dates[i], after: i > 0 ? data.dates[i - 1] : null, amount });
      }
    }
    return flows;
  }

  function windowFlows(win = graphWindow()) {
    return flowsBetween(win.startIdx, win.endIdx);
  }

  // The flows behind the period's change: after its baseline, up to the
  // selected day.
  function periodFlows(idx = graphDates().indexOf(state.selectedHistoryDate), win = graphWindow()) {
    if (idx < 0) return [];
    const baseline = baselineFor(idx, win);
    const dates = graphDates();
    const fromIdx = baseline?.date && dates.includes(baseline.date) ? dates.indexOf(baseline.date) + 1 : 0;
    return flowsBetween(fromIdx, idx);
  }

  // Three equal columns under the header: each names a mark on the chart.
  // Invested and Open switch the shared %/€ mode; Added opens the list.
  function graphLegendHtml(lines, flows) {
    const showEur = state.holdingChangeMode === 'eur';
    const narrow = isCompactView();
    const lineItems = lines.map((item) => {
      const delta = showEur ? item.eur : item.pct;
      const deltaText = delta == null ? '' : (showEur ? (narrow ? formatShortSignedEur(delta) : formatSignedEur(delta)) : formatPct(delta));
      return `<button class="legend-stat" type="button" data-toggle-change-mode title="Show gains in ${showEur ? 'percent' : 'euro'}">
          <span class="summary-item-label"><i class="legend-swatch ${item.kind}"></i>${item.label}</span>
          <span class="legend-stat-value">${item.value != null ? formatEurHtml(item.value) : '—'}</span>
          <span class="legend-stat-sub ${numberClass(delta)}">${deltaText || '&nbsp;'}</span>
        </button>`;
    });
    const net = flows.reduce((sum, f) => sum + f.amount, 0);
    const has = flows.length > 0 && Math.abs(net) >= 1;
    const days = flows.length;
    lineItems.push(`<button class="legend-stat legend-stat-flow" type="button"${has ? ' data-open-flows' : ' disabled'}>
        <span class="summary-item-label"><i class="legend-swatch added"></i>${net < 0 ? 'Taken out' : 'Added'}</span>
        <span class="legend-stat-value">${has ? formatEurHtml(Math.abs(net)) : '€0'}</span>
        <span class="legend-stat-sub">${has ? `${days} ${days === 1 ? 'day' : 'days'}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>` : 'nothing'}</span>
      </button>`);
    return `<div class="legend-stats">${lineItems.join('')}</div>`;
  }

  // What changed hands on a flow's day, from the purchases and sales behind
  // the positions. What the sales paid is what the buys cost minus the flow,
  // so the two lines always add up to the amount shown.
  function flowActivity(flow) {
    const inDay = (date) => date && date <= flow.date && (!flow.after || date > flow.after);
    const bought = new Map();
    const sold = new Set();
    for (const holding of state.performanceHoldings || []) {
      const name = positionTitle(holding.name);
      for (const lot of holding.lots || []) {
        if (inDay(lot.date)) bought.set(name, (bought.get(name) || 0) + (lot.cost_eur || 0));
        if (inDay(lot.sell_date)) sold.add(name);
      }
    }
    const boughtEur = [...bought.values()].reduce((sum, v) => sum + v, 0);
    return {
      bought: [...bought.keys()],
      sold: [...sold],
      boughtEur,
      soldEur: sold.size ? Math.max(0, boughtEur - flow.amount) : 0,
    };
  }

  function flowActivityHtml(activity) {
    const line = (verb, names, eur) => `<small class="flows-line"><span>${verb} ${escapeHtml(names.join(', '))}</span><span>${formatEur(eur)}</span></small>`;
    if (!activity.sold.length) {
      return activity.bought.length ? `<small>Bought ${escapeHtml(activity.bought.join(', '))}</small>` : '';
    }
    return [
      line('Sold', activity.sold, activity.soldEur),
      activity.bought.length ? line('Bought', activity.bought, activity.boughtEur) : '',
    ].join('');
  }

  function renderFlows() {
    const win = graphWindow();
    const flows = periodFlows(undefined, win).slice().reverse();
    const horizon = horizonLabel(win);
    const added = flows.filter((f) => f.amount > 0).reduce((sum, f) => sum + f.amount, 0);
    const out = flows.filter((f) => f.amount < 0).reduce((sum, f) => sum - f.amount, 0);
    const net = added - out;
    $('flows-title').textContent = `Money in · ${horizon}`;
    const months = [];
    for (const flow of flows) {
      const key = flow.date.slice(0, 7);
      if (months[months.length - 1]?.key !== key) months.push({ key, flows: [], net: 0 });
      const month = months[months.length - 1];
      month.flows.push(flow);
      month.net += flow.amount;
    }
    $('flows-body').innerHTML = `
      <div class="summary tax-sale-summary">
        <div class="summary-main">
          <div class="summary-label">${net >= 0 ? 'Added' : 'Taken out'} ${escapeHtml(horizon)}</div>
          <div class="summary-value">${formatEurHtml(Math.abs(net))}</div>
          ${out > 0.5 ? `<div class="flows-split">${formatEur(added)} in · ${formatEur(out)} out</div>` : ''}
        </div>
      </div>
      ${months.map((month) => `
        <section class="settings-section">
          <div class="settings-kicker flows-kicker"><span>${escapeHtml(`${monthName(month.key, 'long')} ${month.key.slice(0, 4)}`)}</span><span>${formatSignedEur(month.net)}</span></div>
          <div class="settings-group">
            ${month.flows.map((flow) => {
              const activity = flowActivity(flow);
              const swap = activity.sold.length && activity.bought.length;
              return `<button class="settings-row tax-row flows-row${swap ? ' is-swap' : ''}" type="button" data-flow-date="${flow.date}">
                <span><strong>${formatDay(flow.date)}${swap ? '<em class="flows-tag">Switch</em>' : ''}</strong>${flowActivityHtml(activity)}</span>
                <span class="tax-num ${flow.amount > 0 ? 'flows-in' : 'flows-out'}">${formatSignedEur(flow.amount)}${activity.sold.length ? '<small class="flows-net">net</small>' : ''}</span>
              </button>`;
            }).join('')}
          </div>
        </section>`).join('')}
      <p class="flows-note">Buys minus what sales paid out: the steps in the green invested line. On a switch the sale pays for the buy, so only the difference counts. Tap a day to see it on the chart.</p>`;
  }

  function openFlows() {
    renderFlows();
    openOverlay('flows-overlay');
  }

  function formatPagerDate(date, withYear = true) {
    return new Date(`${date}T00:00:00`).toLocaleDateString('en-US', {
      month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}),
    });
  }

  function renderPeriodPager() {
    const dates = graphDates();
    const label = $('tt-period-label');
    const input = $('tt-date');
    if (!dates.length || !state.selectedHistoryDate) {
      label.textContent = '—';
      return;
    }
    const win = graphWindow();
    const fromDate = win.hasBaseline ? win.baseline.date : dates[win.startIdx];
    const sameYear = fromDate.slice(0, 4) === state.selectedHistoryDate.slice(0, 4);
    if (state.selectedChartRange === 'MONTH' && state.selectedHistoryDate === windowEndDate(win)) {
      label.textContent = win.label;
    } else if (win.oneDay) {
      label.textContent = new Date(`${state.selectedHistoryDate}T00:00:00`).toLocaleDateString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
      });
    } else {
      label.textContent = fromDate === state.selectedHistoryDate
        ? formatPagerDate(fromDate)
        : `${formatPagerDate(fromDate, !sameYear)} – ${formatPagerDate(state.selectedHistoryDate)}`;
    }
    input.min = dates[0];
    input.max = dates[dates.length - 1];
    if (input.value !== state.selectedHistoryDate) input.value = state.selectedHistoryDate;

    if (state.drill && $('view-portfolio').classList.contains('active')) {
      $('view-title').textContent = win.label === 'YTD' ? String(win.start.slice(0, 4)) : win.label;
      $('view-subtitle').textContent = 'Market result and the positions behind it';
    }

    const periodName = { '1D': 'day', '1W': 'week', '1M': 'month', MONTH: 'month', YTD: 'year', '1Y': 'year', '3Y': '3 years', '5Y': '5 years' }[state.selectedChartRange] || 'period';
    const prev = $('tt-prev');
    const next = $('tt-next');
    prev.disabled = !win.canPrev;
    next.disabled = !win.canNext;
    prev.hidden = !win.shiftable;
    next.hidden = !win.shiftable;
    prev.setAttribute('aria-label', `Previous ${periodName}`);
    next.setAttribute('aria-label', `Next ${periodName}`);
    prev.title = `Previous ${periodName}`;
    next.title = `Next ${periodName}`;
  }

  let graphSnapshotTimer = null;
  let graphSnapshotToken = 0;

  // Today and "since purchase" read from data already here; any other day or
  // period asks the server for a snapshot of that date against its baseline.
  function scheduleGraphSnapshot(immediate = false) {
    clearTimeout(graphSnapshotTimer);
    if (!state.selectedHistoryDate) return;
    if (positionsSource() !== 'snapshot') {
      graphSnapshotToken += 1;
      $('positions-list').classList.remove('is-loading');
      renderPositions();
      return;
    }
    graphSnapshotTimer = setTimeout(() => {
      const win = graphWindow();
      const idx = graphDates().indexOf(state.selectedHistoryDate);
      loadTimeTravel(state.selectedHistoryDate, baselineFor(idx, win).date);
    }, immediate ? 0 : 220);
  }

  async function loadTimeTravel(date, from) {
    const container = $('positions-list');
    const token = ++graphSnapshotToken;
    if (!container.children.length) container.innerHTML = '<div class="muted-empty">Loading positions…</div>';
    container.classList.add('is-loading');
    try {
      const params = new URLSearchParams({ date, includeOtherBrokers: state.includeOtherBrokers ? '1' : '0' });
      if (from) params.set('from', from);
      const resp = await fetch(`/api/time-travel?${params}`);
      const data = await resp.json();
      if (token !== graphSnapshotToken) return;
      state.timeTravelData = data;
      renderPositions();
    } catch (err) {
      if (token !== graphSnapshotToken) return;
      container.innerHTML = '<div class="muted-empty">Failed to load snapshot.</div>';
      console.error(err);
    } finally {
      if (token === graphSnapshotToken) container.classList.remove('is-loading');
    }
  }

  // Issuer mark for a position: known fund houses get their own tint and
  // short name, anything else its initials on a hue derived from the name.
  const ISSUER_MARKS = [
    [/ishares/i, 'iS', 215, 16],
    [/amundi|lyxor/i, 'Am', 205, 70],
    [/vanguard/i, 'V', 355, 60],
    [/xtrackers|db x-trackers/i, 'Xt', 160, 55],
    [/spdr/i, 'SP', 35, 75],
    [/invesco/i, 'In', 265, 55],
    [/wisdomtree/i, 'WT', 25, 70],
    [/vaneck/i, 'VE', 5, 60],
  ];

  // Fund names read the same wherever they come from: DEGIRO's capitals and
  // abbreviations ("ISHARES S&P 500 INFO TECHNOLG SCTR UCITS ETF USD A") and
  // a broker's own spelling both become "S&P 500 Information Technology".
  // Saxo's ("State St SPDR MSCI AllCntryWrld IM (Acc) UCITS ETF") is cut down
  // the same way, its squeezed words included: "MSCI All Country World IMI".
  // The issuer sits in the avatar next to it; the share class in the sheet.
  const NAME_ACRONYMS = new Set(['MSCI', 'ESG', 'EM', 'IMI', 'STOXX', 'S&P', 'ETF', 'USA', 'US', 'UK', 'EU', 'FTSE', 'SRI', 'ACWI', 'REIT', 'AEX', 'DAX', 'CAC', 'EMU', 'II', 'III']);
  const NAME_WORDS = { TECHNOLG: 'Technology', TECH: 'Tech', INFO: 'Information', SCTR: '', HLTHCR: 'Health Care', FINLS: 'Financials', ALLCNTRYWRLD: 'All Country World', IM: 'IMI' };
  // Fund houses as names start with them, with their parent company or not.
  const ISSUER_PREFIX = /^(?:(?:state\s+st(?:reet)?|ssga)\s+)?(?:ishares|amundi|lyxor|vanguard|db x-trackers|xtrackers|spdr|invesco|wisdomtree|vaneck)\b[\s-]*/i;
  // A share's legal form ("Sofina SA") and a fund's currency, which Saxo puts
  // before "UCITS" ("Core MSCI Europe EUR (Acc) UCITS ETF"), at the end of
  // a name: neither tells two positions apart.
  const LEGAL_FORM = /[\s,]+(?:N\.?V\.?|S\.?A\.?|S\.?E\.?|AG|PLC|INC\.?|LTD\.?|ASA|AB|OYJ|SPA|S\.?P\.?A\.?)$/i;
  const NAME_CURRENCY = /\s+(?:EUR|USD|GBP|CHF|JPY)$/i;
  // The share class shows in the sheet, not in the name.
  const SHARE_CLASS = /\s*\((?:acc|dist|inc|a|d)\)/gi;
