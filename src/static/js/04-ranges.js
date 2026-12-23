  function addMonthsToDate(y, m, d, months) {
    const totalMonths = y * 12 + (m - 1) + months;
    const newYear = Math.floor(totalMonths / 12);
    const newMonth = totalMonths % 12;
    const newDay = Math.min(d, new Date(newYear, newMonth + 1, 0).getDate());
    return `${newYear}-${String(newMonth + 1).padStart(2, '0')}-${String(newDay).padStart(2, '0')}`;
  }

  function addDaysToDate(y, m, d, days) {
    const date = new Date(y, m - 1, d);
    date.setDate(date.getDate() + days);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  const CHART_RANGES = ['1W', '1M', 'YTD', '1Y', '3Y', '5Y', 'MAX'];
  const ALWAYS_PERF_RANGES = new Set(['1W', '1M', 'YTD', 'MAX']);
  const PORTFOLIO_RANGES = ['1D', ...CHART_RANGES];
  const ALWAYS_PORTFOLIO_RANGES = new Set(['1D', '1W', '1M', 'YTD', '1Y', 'MAX']);

  // What a range measures, in words: the header's change and the list's
  // figures both read "… this year", "… since purchase".
  const RANGE_HORIZON = {
    '1D': 'today', '1W': 'past week', '1M': 'past month', MONTH: 'this month', YTD: 'this year',
    '1Y': 'past year', '3Y': 'past 3 years', '5Y': 'past 5 years', MAX: 'since start',
  };
  const LIST_LENS = { ...RANGE_HORIZON, MAX: 'since purchase' };

  function rangeLabel(key) {
    return key === 'MAX' ? 'All' : key;
  }

  const DAY_MS = 86400000;

  function isTradingDay(date) {
    // 1 January 1970 was a Thursday.
    const weekday = (Math.floor(Date.parse(date) / DAY_MS) + 4) % 7;
    return weekday !== 0 && weekday !== 6;
  }

  // The history carries today even on a weekend (a copy of Friday); a day
  // window steps over market days only.
  let tradingDaysCache = { dates: null, days: [] };
  function tradingDays(dates) {
    if (tradingDaysCache.dates !== dates) tradingDaysCache = { dates, days: dates.filter(isTradingDay) };
    return tradingDaysCache.days;
  }

  function getChartRangeBounds(rangeKey, dates) {
    if (!dates?.length) return [null, null];
    const lastDate = dates[dates.length - 1];
    const [lastY, lastM, lastD] = lastDate.split('-').map(Number);
    if (rangeKey === 'MAX') return [dates[0], lastDate];
    if (rangeKey === '1D') return [tradingDays(dates).at(-1) || lastDate, lastDate];
    if (rangeKey === '1W') return [addDaysToDate(lastY, lastM, lastD, -7), lastDate];
    if (rangeKey === '1M') return [addMonthsToDate(lastY, lastM, lastD, -1), lastDate];
    if (rangeKey === 'YTD') return [`${lastY}-01-01`, lastDate];
    const yearOffsets = { '1Y': -1, '3Y': -3, '5Y': -5 };
    if (yearOffsets[rangeKey]) {
      return [`${lastY + yearOffsets[rangeKey]}-${String(lastM).padStart(2, '0')}-${String(lastD).padStart(2, '0')}`, lastDate];
    }
    return [dates[0], lastDate];
  }

  // The first and last day that count. A rolling period is measured from the
  // close on the day it starts, a calendar one from the close before it: the
  // same as the portfolio's windows, so a position's figures match its row.
  function getPeriodBounds(rangeKey, dates) {
    const [start, end] = getChartRangeBounds(rangeKey, dates);
    return [start && RANGE_SPANS[rangeKey] ? shiftIsoDate(start, { days: 1 }) : start, end];
  }

  const RANGE_SPANS = { '1W': { days: 7 }, '1M': { months: 1 }, '1Y': { months: 12 }, '3Y': { months: 36 }, '5Y': { months: 60 } };

  function shiftIsoDate(date, { days = 0, months = 0 }) {
    const [y, m, d] = date.split('-').map(Number);
    return months ? addMonthsToDate(y, m, d, months) : addDaysToDate(y, m, d, days);
  }

  // A graph window is the selected range moved back `offset` whole periods
  // (offset <= 0). Rolling ranges tile end to end; YTD steps through calendar years.
  function getChartWindowBounds(rangeKey, dates, offset = 0) {
    if (!dates?.length) return { start: null, end: null, label: rangeKey, shiftable: false };
    const lastDate = dates[dates.length - 1];
    if (rangeKey === '1D') {
      // One market day against the close before it; the chart shows the week
      // leading up to it so the day has context.
      const days = tradingDays(dates);
      if (days.length < 2) return { start: dates[0], end: lastDate, label: '1D', oneDay: true, shiftable: false };
      const endPos = Math.max(1, days.length - 1 + offset);
      return {
        start: days[endPos - 1],
        end: days[endPos],
        chartStart: days[Math.max(0, endPos - 5)],
        label: '1D',
        oneDay: true,
        shiftable: true,
      };
    }
    if (rangeKey === 'MONTH') {
      // A calendar month, opened from History; the arrows step month by month.
      const [lastY, lastM] = lastDate.split('-').map(Number);
      const first = addMonthsToDate(lastY, lastM, 1, offset);
      const monthEnd = addDaysToDate(...addMonthsToDate(lastY, lastM, 1, offset + 1).split('-').map(Number), -1);
      return {
        start: first,
        end: offset === 0 ? lastDate : monthEnd,
        label: formatDayAs(first, { month: 'long', year: 'numeric' }),
        calendar: true,
        shiftable: true,
      };
    }
    if (rangeKey === 'YTD') {
      const year = Number(lastDate.slice(0, 4)) + offset;
      return {
        start: `${year}-01-01`,
        end: offset === 0 ? lastDate : `${year}-12-31`,
        label: offset === 0 ? 'YTD' : String(year),
        calendar: true,
        shiftable: true,
      };
    }
    const span = RANGE_SPANS[rangeKey];
    if (!span) {
      return { start: dates[0], end: lastDate, label: 'All', zeroBaseline: true, shiftable: false };
    }
    const end = offset === 0
      ? lastDate
      : shiftIsoDate(lastDate, { days: (span.days || 0) * offset, months: (span.months || 0) * offset });
    const start = shiftIsoDate(end, { days: -(span.days || 0), months: -(span.months || 0) });
    return { start, end, label: rangeKey, shiftable: true };
  }

  function availablePerfRanges(dates) {
    if (!dates?.length) return CHART_RANGES.filter((key) => ALWAYS_PERF_RANGES.has(key));
    const first = dates[0];
    return CHART_RANGES.filter((key) => {
      if (ALWAYS_PERF_RANGES.has(key)) return true;
      const [start] = getChartRangeBounds(key, dates);
      return Boolean(start && first < start);
    });
  }

  // Segmented controls draw one indicator that glides to the active button.
  // Where that button is takes a measurement, so all that ask for it are
  // placed together, once, right before the next frame is drawn.
  const observedSegs = new WeakSet();
  const movedSegs = new Set();

  function syncSegIndicator(seg) {
    if (!seg) return;
    if (!observedSegs.has(seg)) {
      observedSegs.add(seg);
      // Tells its size as soon as it has one, and again when that changes.
      new ResizeObserver(() => placeSegIndicators([seg])).observe(seg);
    }
    if (!movedSegs.size) {
      requestAnimationFrame(() => {
        const segs = [...movedSegs];
        movedSegs.clear();
        placeSegIndicators(segs);
      });
    }
    movedSegs.add(seg);
  }

  function placeSegIndicators(segs) {
    const places = segs.map((seg) => {
      const active = seg.querySelector('button.active');
      return { seg, active, x: active?.offsetLeft, width: active?.offsetWidth };
    });
    for (const { seg, active, x, width } of places) {
      if (!active) {
        // Nothing selected (a month opened from History): no indicator.
        seg.classList.remove('has-indicator', 'is-ready');
        continue;
      }
      if (!width) continue;
      const first = !seg.classList.contains('has-indicator');
      seg.classList.add('has-indicator');
      seg.style.setProperty('--seg-x', `${x}px`);
      seg.style.setProperty('--seg-w', `${width}px`);
      if (first) requestAnimationFrame(() => seg.classList.add('is-ready'));
    }
  }

  // 3Y and 5Y appear once the history reaches that far back.
  function portfolioRanges(dates = graphDates()) {
    return PORTFOLIO_RANGES.filter((key) => {
      if (ALWAYS_PORTFOLIO_RANGES.has(key)) return true;
      const [start] = getChartRangeBounds(key, dates);
      return Boolean(dates.length && start && dates[0] < start);
    });
  }

  function renderChartRangeButtons() {
    const ranges = portfolioRanges();
    if (!ranges.includes(state.selectedChartRange) && state.selectedChartRange !== 'MONTH') state.selectedChartRange = 'MAX';
    renderRangeButtons($('chart-range-selector'), ranges, state.selectedChartRange);
  }

  function renderLotRangeButtons() {
    const ranges = [...(openPositionDayUrl() ? ['1D'] : []), ...availablePerfRanges(state.lotChartData?.dates)];
    if (!ranges.includes(state.selectedPerfRange)) {
      state.selectedPerfRange = ranges.includes('MAX') ? 'MAX' : (ranges.includes('YTD') ? 'YTD' : ranges[0]);
    }
    renderRangeButtons($('lot-range-selector'), ranges, state.selectedPerfRange);
  }

  // The buttons stay; only which one is active moves.
  function renderRangeButtons(el, ranges, selected) {
    setHtml(el, ranges.map((key) => `<button type="button" data-range="${key}">${rangeLabel(key)}</button>`).join(''));
    for (const btn of el.children) {
      const active = btn.dataset.range === selected;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    syncSegIndicator(el);
  }

  function applyChartRange() {
    valuationChart.draw();
  }

  function updateScaleButton() {
    const btn = $('chart-scale-btn');
    const label = state.chartAutoScale ? 'Scale: fit to data (tap to start from zero)' : 'Scale: from zero (tap to fit to data)';
    btn.classList.toggle('is-active', !state.chartAutoScale);
    btn.setAttribute('aria-pressed', String(!state.chartAutoScale));
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
