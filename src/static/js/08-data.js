  // ─── Data from the server ──────────────────────────────────────────
  // Everything the app shows comes in one answer (/api/bootstrap): a version,
  // and a part per page. What came last is kept on this device, so the next
  // visit opens on it at once and is brought up to date behind it. An answer
  // with the version already on screen changes nothing.
  // at: when the server made it. checkedAt: when it was last asked for, here.
  const loaded = { version: null, at: 0, checkedAt: 0 };

  async function fetchJson(url, options) {
    const resp = await fetch(url, options);
    if (!resp.ok) throw new Error(`${url} answered ${resp.status}`);
    return resp.json();
  }

  // Which brokers to count was chosen here before, or the server decides.
  function savedBrokersChoice() {
    const saved = localStorage.getItem('includeOtherBrokers');
    return saved === null ? null : saved === 'true';
  }

  function brokersQuery(more = {}) {
    const chosen = loaded.version || savedBrokersChoice() !== null;
    return `?${new URLSearchParams({ ...(chosen ? { includeOtherBrokers: state.includeOtherBrokers ? '1' : '0' } : {}), ...more })}`;
  }

  const bundleKey = (brokers) => `bundle:${brokers ? 1 : 0}`;

  function applyBundle(bundle, { fromCache = false, at = 0 } = {}) {
    if (!bundle?.parts || (!fromCache && at < loaded.at)) return;
    const choice = savedBrokersChoice();
    // The switch was turned while this was on its way.
    if (choice !== null && bundle.other_brokers !== choice) return;
    if (!fromCache) Object.assign(loaded, { at, checkedAt: Date.now() });
    for (const [span, data] of Object.entries(bundle.snapshots || {})) {
      keepSnapshot(snapshotKey(span, bundle.other_brokers), data, bundle.version);
    }
    if (bundle.version === loaded.version) {
      showPositions(true);
      return;
    }
    loaded.version = bundle.version;
    state.includeOtherBrokers = bundle.other_brokers;
    $('include-other-brokers').checked = state.includeOtherBrokers;

    const part = (route) => bundle.parts[route];
    const history = part('/api/portfolio-valuation-history');
    const gains = part('/api/capital-gains');
    const plan = part('/api/plan');
    state.exchangeRates = { ...state.exchangeRates, ...part('/api/exchange-rates')?.rates };
    state.holdings = part('/api/holdings')?.holdings || [];
    state.performanceHoldings = part('/api/performance')?.holdings || [];
    if (gains?.rules) state.capitalGains = gains;
    state.plan = plan?.today ? plan : null;
    state.manualHoldings = part('/api/manual-holdings')?.holdings || [];
    state.manualCount = state.manualHoldings.length;
    if (part('/api/gmail/status')?.success) state.mailbox = part('/api/gmail/status');
    if (part('/api/saxo/status')?.success) state.saxo = part('/api/saxo/status');
    state.hasData = Boolean(history?.dates?.length || state.holdings.length);

    updateEmptyState();
    showHistory(history, { fromCache });
    if (state.mailbox) renderGmailStatus(state.mailbox);
    if (state.saxo) renderSaxoStatus(state.saxo);
    renderLater('history', 'plan', 'tax', 'settings');
    syncPositionSheet();
  }

  // The chart, on the day that was selected: the latest one moves along.
  function showHistory(data, { fromCache = false } = {}) {
    if (!data?.dates?.length) {
      state.latestPortfolioHistoryData = null;
      renderGraphHeader();
      renderPositions();
      return;
    }
    const previous = state.latestPortfolioHistoryData;
    const followLatest = !previous
      || (state.chartRangeOffset === 0 && state.selectedHistoryDate === previous.dates[previous.dates.length - 1]);
    state.latestPortfolioHistoryData = data;
    valuationChart.init();
    renderChartRangeButtons();
    updateScaleButton();
    const date = followLatest || !data.dates.includes(state.selectedHistoryDate)
      ? windowEndDate()
      : state.selectedHistoryDate;
    // Numbers that were here already do not make an entrance.
    if (!previous && !fromCache) startChartReveal(valuationChart);
    selectGraphDate(date, { immediate: true });
  }

  // What was on screen last time, before anything is asked of the server.
  function applyCachedBundle(brokers = savedBrokersChoice()) {
    const last = brokers === null
      ? readCache(bundleKey(true)) || readCache(bundleKey(false))
      : readCache(bundleKey(brokers));
    if (!last?.parts) return false;
    const days = readCache(`snapshots:${last.other_brokers ? 1 : 0}:${last.version}`) || {};
    applyBundle({ ...last, snapshots: { ...days, ...last.snapshots } }, { fromCache: true });
    return loaded.version === last.version;
  }

  // Kept as the text it came in, once nobody is waiting for the page.
  function keepBundle(text, bundle) {
    idle(() => {
      if (bundle.version !== loaded.version) return;
      writeCache(bundleKey(bundle.other_brokers), text);
    });
  }

  // Written as you leave: it takes a moment nobody should wait for.
  function keepSnapshots() {
    const { version } = loaded;
    if (!version) return;
    const brokers = state.includeOtherBrokers ? 1 : 0;
    const items = {};
    for (const [key, entry] of snapshots) {
      if (entry.version === version && key.startsWith(`${brokers}|`)) items[key.slice(2)] = entry.data;
    }
    clearCache((key) => key.startsWith(`snapshots:${brokers}:`));
    writeCache(`snapshots:${brokers}:${version}`, JSON.stringify(items));
  }

  // Once the page has settled: what a tap away needs is fetched now.
  function warmUp() {
    idle(() => {
      warmSnapshots();
      warmDayChart();
      warmPositions();
    });
  }

  async function loadEverything() {
    try {
      const span = selectedSpan();
      const resp = await fetch(`/api/bootstrap${brokersQuery(span ? { spans: span } : {})}`);
      if (!resp.ok) throw new Error(`The server answered ${resp.status}`);
      const text = await resp.text();
      const bundle = JSON.parse(text);
      if (openNewVersion(bundle.build)) return true;
      applyBundle(bundle, { at: Number(resp.headers.get('X-Answer-Time')) });
      keepBundle(text, bundle);
      warmUp();
      return true;
    } catch (err) {
      console.error('Failed to load the portfolio', err);
      await checkServerStatus();
      return false;
    }
  }

  // After something changed the data (an import, a sync, an undo): fetch it
  // all again in place, so you stay on the page you were on.
  function reloadAllData() {
    return loadEverything();
  }

  // Another device, or the server's own jobs, may have changed something:
  // asked again when you come back or change page. Mostly the answer is that
  // nothing did, which costs a few hundred bytes.
  const FRESH_FOR_MS = 60 * 1000;

  function freshenUp() {
    if (state.initialized && !document.hidden && Date.now() - loaded.checkedAt > FRESH_FOR_MS) loadEverything();
  }

  // Other brokers in or out: what was here for that choice shows at once.
  async function setIncludeOtherBrokers(on) {
    localStorage.setItem('includeOtherBrokers', String(on));
    state.includeOtherBrokers = on;
    applyCachedBundle(on);
    await loadEverything();
  }

  async function refreshLivePrices() {
    const btn = $('live-refresh-btn');
    if (state.priceSync.status === 'running') return;
    btn.classList.add('loading');
    state.priceSync = { ...state.priceSync, status: 'running' };
    renderSyncButton();
    try {
      const span = selectedSpan();
      const resp = await fetch(`/api/refresh-live-prices${brokersQuery({ bundle: loaded.version || '', ...(span ? { spans: span } : {}) })}`, { method: 'POST' });
      const result = await resp.json();
      if (!result.success) throw new Error(result.message || `The server answered ${resp.status}`);
      const quotes = result.quotes || [];
      const errors = result.errors || [];
      state.livePricesAt = Date.now();
      state.priceSync = {
        status: 'ok',
        at: Date.now(),
        count: quotes.length,
        total: quotes.length + errors.length,
        errors,
        latestTrade: quotes.map((q) => q.timestamp).filter(Boolean).sort().pop() || null,
        message: null,
        backfill: Boolean(result.backfill?.started || result.backfill?.running),
      };
      if (result.bundle) {
        applyBundle(result.bundle, { at: Number(resp.headers.get('X-Answer-Time')) });
        keepBundle(JSON.stringify(result.bundle), result.bundle);
        warmUp();
      }
    } catch (err) {
      state.priceSync = { ...state.priceSync, status: 'failed', at: Date.now(), message: err.message };
      await checkServerStatus();
    } finally {
      btn.classList.remove('loading');
      renderSyncButton();
    }
  }

  function updateEmptyState() {
    const empty = !state.hasData;
    $('empty-state').style.display = empty ? 'flex' : 'none';
    $('portfolio-content').style.display = empty ? 'none' : 'block';
    updateCompactHeader();
  }

  // ─── Pages behind the tabs ─────────────────────────────────────────
  // New data draws the page on screen. The others follow once there is time,
  // or the moment they are opened.
  const PAGES = {
    history() {
      renderHistory();
      renderHistoryBuysRow();
    },
    plan: () => renderPlan(),
    tax: () => renderTax(),
    settings: () => renderOtherBrokers(),
  };
  const stalePages = new Set();
  let pagesPlanned = false;

  function renderLater(...names) {
    const open = activeView();
    for (const name of names) {
      stalePages.add(name);
      if (name === open) renderPage(name);
    }
    planPages();
  }

  function renderPage(name) {
    if (stalePages.delete(name)) PAGES[name]();
  }

  function planPages() {
    if (pagesPlanned || !stalePages.size) return;
    pagesPlanned = true;
    idle(() => {
      pagesPlanned = false;
      const [next] = stalePages;
      if (next) renderPage(next);
      planPages();
    });
  }

  // ─── Answers kept for this visit ───────────────────────────────────
  // Charts and year overviews are asked for by address. One that is here
  // shows at once; when the portfolio changed since, it is asked again.
  const keptAnswers = new Map();

  function answerHere(url) {
    return keptAnswers.get(url)?.data ?? null;
  }

  function isCurrent(url) {
    const entry = keptAnswers.get(url);
    return Boolean(entry?.data) && entry.version === loaded.version;
  }

  function ask(url) {
    let entry = keptAnswers.get(url);
    if (!entry) keptAnswers.set(url, entry = { data: null, text: null, version: null, request: null });
    if (isCurrent(url)) return Promise.resolve(entry.data);
    if (!entry.request) {
      const { version } = loaded;
      entry.request = fetch(url)
        .then(async (resp) => {
          if (!resp.ok) throw new Error(`${url} answered ${resp.status}`);
          const text = await resp.text();
          // The same answer stays the same object: nothing is drawn again.
          if (text !== entry.text) Object.assign(entry, { text, data: JSON.parse(text) });
          entry.version = version;
          return entry.data;
        })
        .finally(() => { entry.request = null; });
    }
    return entry.request;
  }

  function prefetch(urls) {
    for (const url of urls) if (!isCurrent(url)) ask(url).catch(() => { /* asked again when it is needed */ });
  }

  // Holdings at other brokers, entered by hand (Settings → Brokers).
  function renderOtherBrokers() {
    const holdings = state.manualHoldings || [];
    setHtml($('other-brokers-content'), !holdings.length
      ? '<div class="muted-empty">No other-broker holdings yet.</div>'
      : `<div class="broker-list">${holdings.map((h) => {
        const change = h.gain_loss_eur != null
          ? `<div class="broker-change ${numberClass(h.gain_loss_eur)}">${formatSignedEur(h.gain_loss_eur)} (${formatPct(h.gain_loss_percent || 0)})</div>`
          : '';
        const day = h.price_change_pct != null
          ? `<div class="broker-change ${numberClass(h.price_change_pct)}">1d ${formatPct(h.price_change_pct)}</div>`
          : '';
        return `
          <div class="broker-row">
            <div class="broker-main">
              <div class="broker-name">${escapeHtml(h.name)}</div>
              <div class="broker-meta">${escapeHtml(h.symbol)} · ${h.shares} shares · Cost ${formatEur(h.cost_basis_eur)} · ${escapeHtml(h.broker || 'Other')}</div>
            </div>
            <div class="broker-right">
              <div class="broker-value">${h.total_value_eur != null ? formatEur(h.total_value_eur) : '—'}</div>
              ${change}${day}
              <button class="btn btn-ghost" data-delete-holding="${h.id}" type="button">Delete</button>
            </div>
          </div>
        `;
      }).join('')}</div>`);
  }

  async function uploadFile(input, endpoint, startMessage) {
    const file = input.files[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('file', file);
    state.uploadInProgress = true;
    showProgress(startMessage);
    try {
      const resp = await fetch(endpoint, { method: 'POST', body: formData });
      const result = await resp.json();
      if (result.success) {
        showProgress('Loading the new data…');
        await reloadAllData();
        hideProgress();
        showToast(result.message, true);
      } else {
        hideProgress();
        showToast(result.message, false);
      }
    } catch (err) {
      hideProgress();
      showToast(`Upload failed: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
      input.value = '';
    }
  }

  async function updateMarketData() {
    state.uploadInProgress = true;
    showProgress('Fetching latest market data…');
    try {
      const resp = await fetch('/api/update-market-data', { method: 'POST' });
      const result = await resp.json();
      if (result.success) await reloadAllData();
      hideProgress();
      showToast(result.message, result.success);
    } catch (err) {
      hideProgress();
      showToast(`Error updating market data: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
    }
  }
