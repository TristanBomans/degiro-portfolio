  function formatPortfolioMonth(date) {
    return formatDayAs(date, { month: 'short', year: 'numeric' });
  }

  function monthName(monthKey, style = 'long') {
    return formatDayAs(`${monthKey}-01`, { month: style });
  }

  // Gain excludes money moved in or out: a month where €1,000 is invested
  // and the value rises by €1,000 gained nothing. Returns use the capital at
  // work (opening value plus new money), the same measure as the graph.
  function periodReturn(start, end) {
    const flow = end.invested - start.invested;
    const gain = end.value - start.value - flow;
    const base = start.value + Math.max(0, flow);
    return { flow, gain, pct: base > 0 ? (gain / base) * 100 : null };
  }

  // Every month and year as start → end snapshots: what was added, what the
  // market did, and where the portfolio closed.
  function buildHistory(data) {
    const monthEnd = new Map();
    data.dates.forEach((date, index) => {
      monthEnd.set(date.slice(0, 7), { date, value: data.values[index] || 0, invested: data.invested[index] || 0 });
    });
    const sorted = Array.from(monthEnd.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    const latest = data.dates[data.dates.length - 1];
    const months = [];
    const years = new Map();
    sorted.forEach(([key, end], i) => {
      const start = i > 0 ? sorted[i - 1][1] : { value: 0, invested: 0 };
      const year = Number(key.slice(0, 4));
      months.push({ key, year, start, end, partial: end.date === latest && key === latest.slice(0, 7), ...periodReturn(start, end) });
      if (!years.has(year)) years.set(year, { year, start });
      years.get(year).end = end;
    });
    for (const y of years.values()) {
      Object.assign(y, periodReturn(y.start, y.end), { partial: y.end.date === latest });
    }
    return { months, years: [...years.values()] };
  }

  function historyFigure(eur, pct) {
    if (state.holdingChangeMode === 'eur' || pct == null) return formatSignedEur(eur);
    return formatPct(pct);
  }

  function flowText(flow) {
    if (Math.abs(flow) < 0.5) return '';
    return flow > 0 ? `added ${formatEur(flow)}` : `taken out ${formatEur(-flow)}`;
  }

  // One list, newest year first. A year is a row like a month, with its
  // twelve months drawn under it; open it to read them. A chevron pointing
  // right always leads to Portfolio for that period.
  function renderHistory(data = state.latestPortfolioHistoryData) {
    const list = $('history-list');
    if (!list) return;
    if (!data?.dates?.length) {
      setHtml(list, '<div class="muted-empty">No history yet.</div>');
      return;
    }
    const history = buildHistory(data);
    // Every year starts closed: its bars already show the months, and a tap
    // on the year (or a bar) opens them.
    if (!state.historyOpen) state.historyOpen = new Set();
    const metric = (p) => (state.holdingChangeMode === 'eur' ? p.gain : (p.pct ?? 0));

    setHtml(list, history.years.slice().reverse().map((year) => {
      const months = history.months.filter((m) => m.year === year.year);
      const open = state.historyOpen.has(year.year);
      const scale = Math.max(...months.map((m) => Math.abs(metric(m))), 1e-9);
      const byKey = new Map(months.map((m) => [m.key, m]));
      const bars = Array.from({ length: 12 }, (_, i) => {
        const key = `${year.year}-${String(i + 1).padStart(2, '0')}`;
        const m = byKey.get(key);
        const label = monthName(key, 'short');
        if (!m) return `<span class="history-bar is-empty"><span class="history-bar-plot"></span><span class="history-bar-label">${label}</span></span>`;
        const v = metric(m);
        return `
          <button type="button" class="history-bar ${v < 0 ? 'is-down' : 'is-up'}${m.partial ? ' is-partial' : ''}" data-history-month="${key}"
            title="${monthName(key)} ${year.year}: ${historyFigure(m.gain, m.pct)}">
            <span class="history-bar-plot"><span class="history-bar-fill" style="--h:${Math.max(1.5, (Math.abs(v) / scale) * 50)}%"></span></span>
            <span class="history-bar-label">${label}</span>
          </button>`;
      }).join('');
      const row = (p, name, attrs) => `
        <div class="history-row is-clickable" role="button" tabindex="0" ${attrs}>
          <span class="history-period">${name}</span>
          <span class="history-gain ${numberClass(p.gain)}">${historyFigure(p.gain, p.pct)}</span>
          <span class="history-sub">${formatEur(p.end.value)}</span>
          <span class="history-added">${Math.abs(p.flow) >= 0.5
            ? `<button type="button" class="history-added-link" data-history-flows="${p.key}" title="What was added in ${monthName(p.key)}"><i aria-hidden="true"></i>${flowText(p.flow)}</button>`
            : ''}</span>
          ${CHEVRON_SVG}
        </div>`;
      return `
        <section class="history-year${open ? ' is-open' : ''}">
          <button type="button" class="history-row history-year-head" data-history-toggle="${year.year}" aria-expanded="${open}">
            <span class="history-period">${year.year}${year.partial ? ' <small>so far</small>' : ''}</span>
            <span class="history-gain ${numberClass(year.gain)}">${historyFigure(year.gain, year.pct)}</span>
            <span class="history-sub">${formatEur(year.end.value)}</span>
            <span class="history-added">${flowText(year.flow)}</span>
            <svg class="history-expand" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          </button>
          <div class="history-bars">${bars}</div>
          ${open ? `<div class="history-months">
            ${months.slice().reverse().map((m) => row(m, `${monthName(m.key)}${m.partial ? ' <small>so far</small>' : ''}`, `data-history-month="${m.key}"`)).join('')}
            <div class="history-year-links">
              <button type="button" class="history-open-year" data-open-year-review="${year.year}">Year overview ${CHEVRON_SVG}</button>
              <button type="button" class="history-open-year" data-history-open-year="${year.year}">${year.partial ? 'This year' : `All of ${year.year}`} in Portfolio ${CHEVRON_SVG}</button>
            </div>
          </div>` : ''}
        </section>`;
    }).join(''));
  }

  // A month or year in History opens Portfolio on that period as a step
  // deeper inside History: the tab stays History, a back button returns to
  // the same spot, and Portfolio's own range is left as it was.
  function drillIntoPortfolio(rangeKey, offset) {
    if (!graphDates().length) return;
    if (!state.drill) {
      state.drill = {
        from: 'history',
        range: state.selectedChartRange,
        offset: state.chartRangeOffset,
        date: state.selectedHistoryDate,
        scrollY: window.scrollY,
      };
      history.pushState({ ...(history.state && typeof history.state === 'object' ? history.state : {}), drill: true }, '');
    }
    $('view-portfolio').classList.add('is-drill');
    $('topbar-back').hidden = false;
    document.querySelector('.topbar').classList.add('has-back');
    setView('portfolio', { drill: true });
    setGraphWindow(rangeKey, Math.min(0, offset), { remember: false });
    scrollToTop();
  }

  // How many months (or years) before the latest one.
  function monthOffset(monthKey, latest = graphDates().at(-1)) {
    return (Number(monthKey.slice(0, 4)) - Number(latest.slice(0, 4))) * 12
      + (Number(monthKey.slice(5, 7)) - Number(latest.slice(5, 7)));
  }

  const yearOffset = (year) => year - Number(graphDates().at(-1).slice(0, 4));

  function openHistoryMonth(monthKey) {
    if (graphDates().length) drillIntoPortfolio('MONTH', monthOffset(monthKey));
  }

  function openHistoryYear(year) {
    if (graphDates().length) drillIntoPortfolio('YTD', yearOffset(year));
  }

  // The finger is down on a period: its positions are on their way before it
  // lifts.
  function prefetchHistoryPeriod(target) {
    if (!graphDates().length) return;
    const month = target.closest('[data-history-month], [data-history-flows]');
    const year = target.closest('[data-history-open-year]');
    const review = target.closest('[data-open-year-review]');
    if (review) prefetch(yearReviewUrls(Number(review.dataset.openYearReview)) || []);
    else if (month) prefetchSpans([windowSpan('MONTH', monthOffset(month.dataset.historyMonth || month.dataset.historyFlows))]);
    else if (year) prefetchSpans([windowSpan('YTD', yearOffset(Number(year.dataset.historyOpenYear)))]);
  }

  // Undo the drill-down: Portfolio gets its range back, the top bar its title.
  function leaveDrill() {
    const drill = state.drill;
    if (!drill) return null;
    state.drill = null;
    $('view-portfolio').classList.remove('is-drill');
    $('topbar-back').hidden = true;
    document.querySelector('.topbar').classList.remove('has-back');
    state.selectedChartRange = drill.range;
    state.chartRangeOffset = drill.offset;
    renderChartRangeButtons();
    valuationChart.hoverIndex = null;
    selectGraphDate(drill.date || windowEndDate(), { immediate: true });
    if (history.state?.drill) history.back();
    return drill;
  }

  function backFromDrill() {
    const drill = state.drill;
    if (!drill) return;
    setView(drill.from);
    requestAnimationFrame(() => window.scrollTo({ top: drill.scrollY }));
  }

  function bindHistoryEvents() {
    const activate = (e) => {
      // "added €…" opens the month with its money-in list on top.
      const flows = e.target.closest('[data-history-flows]');
      if (flows) {
        openHistoryMonth(flows.dataset.historyFlows);
        openFlows();
        return;
      }
      const month = e.target.closest('[data-history-month]');
      if (month) return openHistoryMonth(month.dataset.historyMonth);
      const toggle = e.target.closest('[data-history-toggle]');
      if (toggle) {
        const year = Number(toggle.dataset.historyToggle);
        if (state.historyOpen.has(year)) state.historyOpen.delete(year);
        else state.historyOpen.add(year);
        renderHistory();
        return;
      }
      const openYear = e.target.closest('[data-history-open-year]');
      if (openYear) openHistoryYear(Number(openYear.dataset.historyOpenYear));
    };
    const view = $('view-history');
    view.addEventListener('click', activate);
    view.addEventListener('pointerdown', (e) => prefetchHistoryPeriod(e.target), { passive: true });
    view.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.history-row.is-clickable')) {
        e.preventDefault();
        activate(e);
      }
    });
  }
