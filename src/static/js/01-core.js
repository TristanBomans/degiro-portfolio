  const VIEW_META = {
    portfolio: { title: 'Portfolio', subtitle: 'Value, positions and return over any period' },
    history: { title: 'History', subtitle: 'Market result per year and month' },
    plan: { title: 'Monthly buy', subtitle: 'Your next buy, what it brings and where it leads' },
    tax: { title: 'Capital gains tax', subtitle: 'What you owe on what you sold, and what a sale would cost' },
    settings: { title: 'Settings', subtitle: 'Import, display, mailbox and data' },
  };

  const state = {
    holdings: [],
    saxo: null,
    // What the Brokers group and the Portfolio line show: mailbox status and
    // how many holdings are entered by hand.
    mailbox: null,
    manualCount: null,
    showBrokerLine: localStorage.getItem('showBrokerLine') === '1',
    // Open Settings topic (null on the topic list) and where that list was scrolled.
    settingsPage: null,
    settingsRootScroll: 0,
    includeOtherBrokers: true,
    hideAmounts: localStorage.getItem('hideAmounts') === '1',
    selectedChartRange: ['1D', '1W', '1M', 'YTD', '1Y', '3Y', '5Y', 'MAX'].includes(localStorage.getItem('portfolioRange'))
      ? localStorage.getItem('portfolioRange')
      : '1D',
    chartAutoScale: true,
    performanceHoldings: [],
    soldExpanded: false,
    selectedLotId: null,
    selectedHoldingKey: null,
    selectedPerfRange: 'MAX',
    positionContext: null,
    perfOverlayOpen: false,
    perfOverlayHistoryEntry: false,
    perfOverlayTrigger: null,
    lotChartData: null,
    dayMoment: null,
    lotChartView: 'money',
    latestPortfolioHistoryData: null,
    selectedHistoryDate: null,
    chartRangeOffset: 0,
    exchangeRates: { EUR: 1, USD: null, SEK: null, GBP: null },
    uploadInProgress: false,
    livePricesAt: 0,
    // The last round of Yahoo prices, for the sync sheet (15-sync.js).
    priceSync: { status: 'idle', at: 0, count: 0, total: 0, errors: [], latestTrade: null, message: null, backfill: false },
    hasData: false,
    serverWasOffline: false,
    initialized: false,
    holdingChangeMode: localStorage.getItem('holdingChangeMode') === 'eur' ? 'eur' : 'pct',
    capitalGains: null,
    taxYear: new Date().getFullYear(),
    taxSims: [],
    taxMode: 'actual',
    // A hand on a What-if handle: the page waits with drawing again.
    taxPulling: false,
    taxStale: false,
  };

  const $ = (id) => document.getElementById(id);

  // What the server last sent is kept locally (as the text it came in), so
  // the app opens on the last known numbers at once and refreshes them after.
  const CACHE_PREFIX = 'pm-cache:';

  function readCache(key) {
    try {
      return JSON.parse(localStorage.getItem(CACHE_PREFIX + key));
    } catch {
      return null;
    }
  }

  function writeCache(key, text) {
    if (window.portfolioAuth?.keepNothing) return;
    try {
      localStorage.setItem(CACHE_PREFIX + key, text);
    } catch { /* storage full or unavailable */ }
  }

  function clearCache(which = () => true) {
    Object.keys(localStorage)
      .filter((key) => key.startsWith(CACHE_PREFIX) && which(key.slice(CACHE_PREFIX.length)))
      .forEach((key) => localStorage.removeItem(key));
  }

  // Work nobody is waiting for: once the page has settled, one piece at a time.
  const idle = window.requestIdleCallback
    ? (fn) => window.requestIdleCallback(fn, { timeout: 2000 })
    : (fn) => setTimeout(fn, 120);

  // Once the next frame is on screen: what may follow a moment later.
  const afterFrame = (fn) => requestAnimationFrame(() => setTimeout(fn));

  // Writes markup only when it differs from what this wrote there before: an
  // unchanged list keeps its elements, and costs no layout.
  function setHtml(el, html) {
    if (el.shownHtml === html && el.childNodes.length) return false;
    el.shownHtml = html;
    el.innerHTML = html;
    return true;
  }

  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  // Building a number or date format takes far longer than using one, so each
  // is built once.
  const numberFormats = new Map();

  function formatNumber(value, minimumFractionDigits, maximumFractionDigits = minimumFractionDigits) {
    const key = minimumFractionDigits * 100 + maximumFractionDigits;
    let format = numberFormats.get(key);
    if (!format) {
      format = new Intl.NumberFormat('en-US', { minimumFractionDigits, maximumFractionDigits });
      numberFormats.set(key, format);
    }
    return format.format(value);
  }

  const dateFormats = new Map();

  function formatDate(date, options, locale = 'en-US') {
    const key = `${locale}${JSON.stringify(options)}`;
    let format = dateFormats.get(key);
    if (!format) {
      format = new Intl.DateTimeFormat(locale, options);
      dateFormats.set(key, format);
    }
    return format.format(date);
  }

  // A calendar day (YYYY-MM-DD) in words. The same few hundred days come back
  // on every render, so their text is kept.
  const dayTexts = new Map();

  function formatDayAs(date, options, locale = 'en-US') {
    const key = `${date}${locale}${options.weekday || ''}|${options.day || ''}|${options.month || ''}|${options.year || ''}`;
    let text = dayTexts.get(key);
    if (text === undefined) {
      text = formatDate(new Date(`${date}T00:00:00`), options, locale);
      dayTexts.set(key, text);
    }
    return text;
  }

  // Hidden amounts: euro figures and share counts read as dots, while
  // percentages, prices and dates stay, so the app can be shown to someone.
  const HIDDEN_EUR = '€•••';
  const HIDDEN_QTY = '•••';

  function formatEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    return `€${formatNumber(Math.abs(value), 2)}`;
  }

  function formatSignedEur(value) {
    const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
    return `${prefix}${formatEur(value)}`;
  }

  // Whole euros carry the figure; cents sit smaller and lighter behind them.
  function formatEurHtml(value) {
    const text = formatEur(value);
    const dot = text.lastIndexOf('.');
    return dot < 0 ? text : `${text.slice(0, dot)}<span class="cents">${text.slice(dot)}</span>`;
  }

  // Large amounts in narrow spots read as €11.9k; the exact amount stays in the title.
  function formatShortSignedEur(value) {
    const amount = Math.abs(value);
    if (amount < 10000 || state.hideAmounts) return formatSignedEur(value);
    const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
    const [divisor, suffix] = amount >= 1e6 ? [1e6, 'M'] : [1e3, 'k'];
    return `${prefix}€${formatNumber(amount / divisor, 0, 1)}${suffix}`;
  }

  function formatCompactEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    const amount = Math.round(Math.abs(Number(value) || 0) * 100) / 100;
    const minimumFractionDigits = Number.isInteger(amount) ? 0 : 2;
    return `€${formatNumber(amount, minimumFractionDigits, 2)}`;
  }

  function formatPct(value) {
    const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
    return `${prefix}${formatNumber(Math.abs(value), 2)}%`;
  }

  // One primary figure with its change, then quieter secondary metrics whose
  // delta follows the shared %/€ preference (tap them to switch).
  function summaryHtml({ label, value, change, secondary = [], note = '', animate = false }) {
    const numAttrs = (key, amount, format) => (animate
      ? ` data-num="${key}" data-value="${amount}" data-format="${format}"`
      : '');
    const changeHtml = change?.pending
      ? `<div class="summary-change is-pending"><span class="summary-pending" aria-label="Loading"></span>${change.horizon ? `<span class="summary-horizon">${escapeHtml(change.horizon)}</span>` : ''}</div>`
      : change?.eur != null
      ? `<div class="summary-change ${numberClass(change.eur)}">
          <span${numAttrs('change', change.eur, 'signedEur')}>${formatSignedEur(change.eur)}</span>
          ${change.pct != null ? `<span class="summary-change-pct">${formatPct(change.pct)}</span>` : ''}
          ${change.horizon ? `<span class="summary-horizon">${escapeHtml(change.horizon)}</span>` : ''}
          ${change.aside || ''}
        </div>`
      : '';
    const items = summarySecondaryHtml(secondary);
    return `
      <div class="summary">
        <div class="summary-main">
          <div class="summary-label">${label}</div>
          <div class="summary-value"${numAttrs('value', value, 'eurHtml')}>${formatEurHtml(value)}</div>
          ${changeHtml}
        </div>
        ${items}
        ${note ? `<div class="summary-note">${escapeHtml(note)}</div>` : ''}
      </div>`;
  }

  // Invested / Open with their delta; tapping switches the shared %/€ mode.
  function summarySecondaryHtml(secondary, extraClass = '') {
    if (!secondary.length) return '';
    const showEur = state.holdingChangeMode === 'eur';
    const narrow = isCompactView();
    const items = secondary.map((item) => {
      const delta = showEur ? item.eur : item.pct;
      const deltaText = delta == null ? '' : (showEur ? (narrow ? formatShortSignedEur(delta) : formatSignedEur(delta)) : formatPct(delta));
      const deltaTitle = showEur && delta != null ? ` title="${formatSignedEur(delta)}"` : '';
      return `
        <span class="summary-item">
          <span class="summary-item-label"><i class="legend-swatch ${item.kind}"></i>${item.label}</span>
          <span class="summary-item-figures">
            <span class="summary-item-value">${item.value != null ? formatEurHtml(item.value) : '—'}</span>
            <span class="summary-item-delta ${numberClass(delta)}"${deltaTitle}>${deltaText}</span>
          </span>
        </span>`;
    }).join('');
    return `<button class="summary-secondary ${extraClass}" type="button" data-toggle-change-mode title="Show gains in ${showEur ? 'percent' : 'euro'}">${items}</button>`;
  }

  const shownNumbers = new Map();

  // Numbers that changed since the last render roll to their new value.
  function formatNetHtml(value) {
    return `${value < 0 ? '-' : ''}${formatEurHtml(value)}`;
  }

  function animateNumbers(root, { instant = false } = {}) {
    const reduce = instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    root.querySelectorAll('[data-num]').forEach((el) => {
      const key = el.dataset.num;
      const to = Number(el.dataset.value);
      const from = shownNumbers.get(key);
      shownNumbers.set(key, to);
      el.dataset.tween = String((Number(el.dataset.tween) || 0) + 1);
      if (reduce || from == null || !Number.isFinite(to) || Math.abs(from - to) < 0.005) return;
      const format = { signedEur: formatSignedEur, eurHtml: formatEurHtml, netHtml: formatNetHtml }[el.dataset.format] || formatEur;
      const tween = el.dataset.tween;
      const paint = (amount) => {
        if (/Html$/.test(el.dataset.format || '')) el.innerHTML = format(amount);
        else el.textContent = format(amount);
      };
      const start = performance.now();
      const duration = 300;
      const step = (now) => {
        if (!el.isConnected || el.dataset.tween !== tween) return;
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - (1 - t) ** 3;
        paint(from + (to - from) * eased);
        if (t < 1) requestAnimationFrame(step);
      };
      paint(from);
      requestAnimationFrame(step);
    });
  }

  function setChangeMode(mode) {
    if (mode === state.holdingChangeMode) return;
    state.holdingChangeMode = mode;
    localStorage.setItem('holdingChangeMode', mode);
    renderHoldingChangeMode();
    renderGraphHeader();
    renderPositions();
    renderLater('history');
    if (state.perfOverlayOpen) renderPositionSheet();
  }

  function setHideAmounts(hidden) {
    state.hideAmounts = hidden;
    localStorage.setItem('hideAmounts', hidden ? '1' : '0');
    syncHideAmountsControls();
    renderGraphHeader();
    renderPositions();
    valuationChart.draw();
    if (state.perfOverlayOpen) {
      renderPositionSheet();
      lotChart.draw();
    }
    if ($('flows-overlay').classList.contains('show')) renderFlows();
    if ($('movers-overlay').classList.contains('show')) renderMoversSheet();
    if ($('year-overlay').classList.contains('show')) renderYearReview();
    renderLater('history', 'plan', 'tax', 'settings');
    updateCompactHeader();
  }

  function syncHideAmountsControls() {
    const hidden = state.hideAmounts;
    document.documentElement.classList.toggle('amounts-hidden', hidden);
    const btn = $('hide-amounts-btn');
    if (btn) {
      btn.setAttribute('aria-pressed', String(hidden));
      const label = hidden ? 'Show amounts' : 'Hide amounts';
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
    const toggle = $('hide-amounts');
    if (toggle) toggle.checked = hidden;
  }

  function holdingsDayChange() {
    let current = 0;
    let previous = 0;
    let hasChange = false;
    for (const stock of state.holdings) {
      const rate = state.exchangeRates[stock.currency] || 1;
      if (stock.latest_price == null || stock.shares == null) continue;
      const value = stock.shares * stock.latest_price * rate;
      current += value;
      if (stock.price_change_pct != null) {
        previous += value / (1 + stock.price_change_pct / 100);
        hasChange = true;
      } else {
        previous += value;
      }
    }
    if (!hasChange || previous <= 0) return null;
    const eur = current - previous;
    return { eur, pct: (eur / previous) * 100 };
  }

  function latestPriceMoment() {
    let latest = null;
    for (const stock of state.holdings) {
      const raw = String(stock.price_date || '');
      if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) continue;
      const moment = { day: raw.slice(0, 10), ms: raw.includes('T') ? Date.parse(raw) : null };
      if (!latest || moment.day > latest.day || (moment.day === latest.day && (moment.ms || 0) > (latest.ms || 0))) {
        latest = moment;
      }
    }
    return latest;
  }

  // Price days are UTC market days. When the latest prices are from an
  // earlier session (weekend, before the open) name that day instead of "1d".
  function dayChangeHorizon(latest = latestPriceMoment()) {
    if (!latest || latest.day === new Date().toISOString().slice(0, 10)) return '1d';
    return formatDate(new Date(`${latest.day}T12:00:00Z`), { weekday: 'short', timeZone: 'UTC' });
  }

  function holdingDayChangeEur(stock, valueEur) {
    if (valueEur == null || stock.price_change_pct == null) return null;
    return valueEur - valueEur / (1 + stock.price_change_pct / 100);
  }

  function formatShares(n) {
    if (n == null) return '—';
    if (state.hideAmounts) return HIDDEN_QTY;
    if (Number.isInteger(n)) return String(n);
    return formatNumber(n, 0, 4);
  }

  function formatShareCount(n) {
    const quantity = Number(n);
    return `${formatShares(n)} ${Math.abs(quantity - 1) < 1e-8 ? 'share' : 'shares'}`;
  }

  function formatDay(date) {
    if (!date) return '—';
    return formatDayAs(date, { day: 'numeric', month: 'short', year: 'numeric' });
  }

  const dayTimes = new Map();

  function parseDayMs(date) {
    let ms = dayTimes.get(date);
    if (ms === undefined) {
      // A moment of a day has its time with it (the day chart).
      ms = new Date(date.length > 10 ? date : `${date}T00:00:00`).getTime();
      dayTimes.set(date, ms);
    }
    return ms;
  }

  function xOfTime(date, dates, padLeft, plotW) {
    if (!dates?.length) return padLeft;
    const t0 = parseDayMs(dates[0]);
    const t1 = parseDayMs(dates[dates.length - 1]);
    if (t1 === t0) return padLeft;
    return padLeft + ((parseDayMs(date) - t0) / (t1 - t0)) * plotW;
  }

  function indexFromTimeX(x, dates, padLeft, plotW) {
    if (!dates?.length) return null;
    const t0 = parseDayMs(dates[0]);
    const t1 = parseDayMs(dates[dates.length - 1]);
    const span = t1 - t0 || 1;
    const u = Math.min(1, Math.max(0, (x - padLeft) / Math.max(1, plotW)));
    const target = t0 + u * span;
    let lo = 0;
    let hi = dates.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (parseDayMs(dates[mid]) < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(parseDayMs(dates[lo - 1]) - target) <= Math.abs(parseDayMs(dates[lo]) - target)) {
      return lo - 1;
    }
    return lo;
  }

  function axisTickDates(dates) {
    if (!dates?.length) return [];
    if (dates.length <= 4) return dates;
    const t0 = parseDayMs(dates[0]);
    const t1 = parseDayMs(dates[dates.length - 1]);
    if (dates[0].length > 10) {
      const hour = new Date(t0 + (t1 - t0) / 2);
      hour.setMinutes(0, 0, 0);
      return [dates[0], hour.toISOString(), dates[dates.length - 1]];
    }
    const mid = new Date(t0 + (t1 - t0) / 2);
    const midDate = `${mid.getFullYear()}-${String(mid.getMonth() + 1).padStart(2, '0')}-${String(mid.getDate()).padStart(2, '0')}`;
    return [dates[0], midDate, dates[dates.length - 1]];
  }

  function formatClock(time) {
    return new Date(time).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  // Short windows label days ("Nov 27"), longer ones months ("Nov 26").
  function formatAxisDate(date, dates) {
    if (date.length > 10) return formatClock(date);
    const spanDays = dates?.length > 1 ? (parseDayMs(dates[dates.length - 1]) - parseDayMs(dates[0])) / 86400000 : 0;
    const options = spanDays && spanDays < 120 ? { month: 'short', day: 'numeric' } : { month: 'short', year: '2-digit' };
    return formatDayAs(date, options);
  }

  function formatAxisEur(value, step) {
    if (state.hideAmounts) return value === 0 ? '€0' : HIDDEN_EUR;
    const sign = value < 0 ? '-' : '';
    const amount = Math.abs(value);
    const absStep = Math.abs(step) || 1;
    if (amount >= 1e6) {
      // €1M, €1.25M: a million in "k" is too wide for the axis.
      const compact = formatNumber(amount / 1e6, 0, absStep >= 1e5 ? 1 : 2);
      return `${sign}€${compact}M`;
    }
    if (amount >= 1000) {
      const fractionDigits = absStep >= 1000 ? 0 : absStep >= 100 ? 1 : 2;
      const compact = formatNumber(amount / 1000, fractionDigits);
      return `${sign}€${compact}k`;
    }
    const fractionDigits = absStep >= 1 ? 0 : 2;
    return `${sign}€${formatNumber(amount, fractionDigits)}`;
  }

  function numberClass(value) {
    if (value > 0) return 'positive';
    if (value < 0) return 'negative';
    return '';
  }

  function getCurrencySymbol(currency) {
    return ({ USD: '$', EUR: '€', GBP: '£', JPY: '¥', SEK: 'SEK', NOK: 'NOK', DKK: 'DKK', CHF: 'CHF', CAD: 'C$', AUD: 'A$' })[currency] || currency;
  }

  function formatPrice(price, currency, digits = 2) {
    if (price == null) return '—';
    const symbol = getCurrencySymbol(currency);
    const n = formatNumber(price, digits);
    return ['$', '€', '£', '¥', 'C$', 'A$'].includes(symbol) ? `${symbol}${n}` : `${n} ${symbol}`;
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  }

  let toastTimer = 0;

  function showToast(message, isSuccess) {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast show ${isSuccess ? 'success' : 'error'}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 4500);
  }

  // The server does not say how far along it is, so the bar only shows that
  // something is running.
  function showProgress(message) {
    $('progress-message').textContent = message;
    $('progress-toast').classList.add('show');
  }

  function hideProgress() {
    $('progress-toast').classList.remove('show');
  }

  function setLoading(text, visible) {
    const row = $('loading');
    if (text) $('loading-status').textContent = text;
    row.style.display = visible ? '' : 'none';
  }
