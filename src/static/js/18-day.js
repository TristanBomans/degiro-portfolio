  // ─── One day, every five minutes ─────────────────────────────────────
  // 1D shows how the day went. The server asks the prices when somebody
  // looks (src/dayPrices.js), up to two months back; an older day, or one
  // without any, shows the week around it instead.
  const DAY_CHART_DAYS = 57;
  const missedDays = new Map();

  const dayChartUrl = (win) => `/api/day-chart${brokersQuery({ date: win.end })}`;

  // The latest day of one position, wherever it is held.
  function positionDayUrl(holding) {
    const { oneDay, end } = graphWindow('1D', 0);
    if (!holding || holding.kind === 'closed' || !oneDay || !end) return null;
    return `/api/day-chart?${new URLSearchParams({ date: end, keys: (holding.members || [holding]).map((h) => h.key).join(',') })}`;
  }

  function dayAnswer(url) {
    const data = url && answerHere(url);
    return data?.times?.length > 1 ? data : null;
  }

  function dayChart(win = graphWindow()) {
    if (!win.oneDay || !win.end) return null;
    return dayAnswer(dayChartUrl(win));
  }

  function canAskDay(win, url = win.end && dayChartUrl(win)) {
    if (!url || !win.oneDay || Date.now() - parseDayMs(win.end) > DAY_CHART_DAYS * DAY_MS) return false;
    return Date.now() - (missedDays.get(url) || 0) > 30000;
  }

  // One that fails is not asked again for a while: the week stands in for it.
  async function askDay(url) {
    try {
      await ask(url);
    } catch (err) {
      missedDays.set(url, Date.now());
      console.error('Failed to load the day', err);
    }
  }

  // On its way, and nothing of it here yet.
  function dayChartPending(win) {
    return canAskDay(win) && !answerHere(dayChartUrl(win));
  }

  async function loadDayChart() {
    const win = graphWindow();
    const url = dayChartUrl(win);
    if (!canAskDay(win) || isCurrent(url)) return;
    const before = dayChart(win);
    const waiting = !answerHere(url);
    const slide = state.daySlide || 0;
    await askDay(url);
    const now = graphWindow();
    if (!now.oneDay || dayChartUrl(now) !== url || dayChart(now) === before && !waiting) return;
    if (waiting) startChartReveal(valuationChart, slide);
    renderGraphHeader();
    valuationChart.draw();
    warmDayChart();
  }

  // The chart changes at once, or once the day it waits for is in.
  function revealWindow(slide = 0) {
    state.daySlide = slide;
    state.dayMoment = null;
    if (!dayChartPending(graphWindow())) startChartReveal(valuationChart, slide);
  }

  // The day a tap away: the latest one, or the one before the day on screen.
  function warmDayChart() {
    if (navigator.connection?.saveData) return;
    const win = graphWindow('1D', state.selectedChartRange === '1D' ? state.chartRangeOffset - 1 : 0);
    if (canAskDay(win) && !answerHere(dayChartUrl(win))) prefetch([dayChartUrl(win)]);
  }

  // ── The same for the position that is open ──

  const openPositionDayUrl = () => (state.selectedLotId ? null : positionDayUrl(findHolding(state.selectedHoldingKey)));

  function positionDay() {
    return state.selectedPerfRange === '1D' ? dayAnswer(openPositionDayUrl()) : null;
  }

  function positionDayPending() {
    if (state.selectedPerfRange !== '1D') return false;
    const url = openPositionDayUrl();
    return canAskDay(graphWindow('1D', 0), url) && !answerHere(url);
  }

  async function loadPositionDay() {
    const url = openPositionDayUrl();
    if (!canAskDay(graphWindow('1D', 0), url) || isCurrent(url)) return;
    const before = answerHere(url);
    await askDay(url);
    if (state.selectedPerfRange !== '1D' || openPositionDayUrl() !== url || (before && answerHere(url) === before)) return;
    if (!before) startChartReveal(lotChart);
    renderLotLegend();
    lotChart.draw();
  }

  // What the list says for today: from the live prices, not from the chart.
  function positionDayChange(holding) {
    const keys = new Set((holding.members || [holding]).map((h) => h.key));
    const rows = rowsFromHoldings().filter((r) => keys.has(r.key) && r.changeEur != null);
    if (!rows.length) return null;
    const eur = rows.reduce((sum, r) => sum + r.changeEur, 0);
    const base = rows.reduce((sum, r) => sum + r.value - r.changeEur, 0);
    return { eur, pct: base > 0 ? (eur / base) * 100 : null, price: rows[0].changePct };
  }

  // ── Drawing it ──

  // Above the close before it a day is green, under it red.
  function dayColor(slice, value) {
    return value < slice.previous ? chartStyles().error : chartStyles().colors.invested;
  }

  function dayTooltipHtml(slice, idx, label, format) {
    const { eur, pct } = dayMove(slice.values[idx], slice.previous);
    return `
      <div class="chart-tooltip-date">${formatClock(slice.dates[idx])}</div>
      <div class="chart-tooltip-row"><span>${label}</span><strong>${format(slice.values[idx])}</strong></div>
      <div class="chart-tooltip-row"><span>Since previous close</span><strong class="${numberClass(eur)}">${eur > 0 ? '+' : eur < 0 ? '−' : ''}${format(Math.abs(eur))} (${formatPct(pct)})</strong></div>`;
  }

  function dayMove(value, previous) {
    const eur = value - previous;
    return { eur, pct: previous > 0 ? (eur / previous) * 100 : 0 };
  }

  // As the chart reads its other series. While the market is open the line
  // stops at now and the axis runs on to the close.
  function daySlice(data) {
    const iso = (seconds) => new Date(seconds * 1000).toISOString();
    return {
      day: true,
      dates: [...data.times.map(iso), ...(data.close ? [iso(data.close)] : [])],
      values: data.close ? [...data.values, null] : data.values,
      previous: data.previous,
      currency: data.currency || null,
      invested: [],
      openCost: [],
    };
  }
