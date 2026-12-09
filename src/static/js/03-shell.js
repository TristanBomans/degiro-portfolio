  // The theme follows the device unless Settings pins light or dark.
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)');

  // A new key: the old toggle stored whatever was showing, which was not a choice.
  const THEME_KEY = 'degiro-theme-mode';

  function themeMode() {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'dark' || saved === 'light' ? saved : 'system';
  }

  function initTheme() {
    applyTheme(false);
    systemDark?.addEventListener?.('change', () => {
      if (themeMode() === 'system') applyTheme();
    });
  }

  function applyTheme(relayout = true) {
    const mode = themeMode();
    const dark = mode === 'dark' || (mode === 'system' && Boolean(systemDark?.matches));
    document.documentElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#18181b' : '#ffffff');
    document.querySelectorAll('#theme-mode [data-theme-mode]').forEach((btn) => {
      const active = btn.dataset.themeMode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    syncSegIndicator($('theme-mode'));
    if (relayout) applyThemeToChart();
  }

  function setThemeMode(mode) {
    localStorage.removeItem('degiro-theme');
    if (mode === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, mode);
    applyTheme();
  }

  // Text size: a step of 1px up or down from the body size of this screen
  // (13 on a phone, 14 wider), shown as a percentage, kept per device. The root scale does the rest
  // (styles.css); index.html sets it before the first paint too.
  const TEXT_SIZE_KEY = 'degiro-text-size';
  const TEXT_SIZE_STEPS = { min: -3, max: 5 };
  const compactScreen = window.matchMedia('(max-width: 860px)');

  function textSizeStep() {
    try {
      const step = Math.round(Number(localStorage.getItem(TEXT_SIZE_KEY)) || 0);
      return Math.min(TEXT_SIZE_STEPS.max, Math.max(TEXT_SIZE_STEPS.min, step));
    } catch {
      return 0;
    }
  }

  function textScale() {
    const base = compactScreen.matches ? 13 : 14;
    return (base + textSizeStep()) / base;
  }

  function applyTextSize() {
    const step = textSizeStep();
    const base = compactScreen.matches ? 13 : 14;
    document.documentElement.style.setProperty('--text-scale', String((base + step) / base));
    const input = $('text-size');
    if (input) {
      input.value = String(step);
      input.style.setProperty('--v', `${((step - TEXT_SIZE_STEPS.min) / (TEXT_SIZE_STEPS.max - TEXT_SIZE_STEPS.min)) * 100}%`);
      $('text-size-value').textContent = `${Math.round(((base + step) / base) * 100)}%`;
    }
    // Sliding pills and the charts measure text: lay them out again.
    document.querySelectorAll('.seg').forEach((seg) => syncSegIndicator(seg));
    applyThemeToChart();
  }

  function setTextSize(step) {
    try {
      if (step) localStorage.setItem(TEXT_SIZE_KEY, String(step));
      else localStorage.removeItem(TEXT_SIZE_KEY);
    } catch { /* private mode: for this visit only */ }
    applyTextSize();
  }

  function bindTextSize() {
    applyTextSize();
    $('text-size').addEventListener('input', (e) => setTextSize(Number(e.target.value)));
    compactScreen.addEventListener?.('change', applyTextSize);
  }

  function applyThemeToChart() {
    valuationChart.draw();
    lotChart.draw();
  }

  function setView(name, { drill = false } = {}) {
    const current = document.querySelector('.view.active')?.id?.replace(/^view-/, '');
    if (!VIEW_META[name]) return;
    // Any other way out of a drill-down puts Portfolio back as it was.
    if (state.drill && !drill) leaveDrill();
    // Leaving Settings, or tapping its tab again, goes back to its first page.
    if (state.settingsPage && (name !== 'settings' || current === 'settings')) closeSettingsPage({ animate: current === name });
    if (current === name) {
      setSidebarOpen(false);
      return;
    }
    const direction = drill || VIEW_ORDER.indexOf(name) >= VIEW_ORDER.indexOf(current) ? 'forward' : 'back';
    // A drill-down stays inside the tab it came from.
    const navName = drill ? state.drill.from : name;
    rememberView(navName);
    const activateView = () => {
      document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === navName);
      });
      document.querySelectorAll('.mobile-tab[data-view]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === navName);
      });
      document.querySelectorAll('.view').forEach((view) => {
        view.classList.toggle('active', view.id === `view-${name}`);
      });
      const meta = VIEW_META[name];
      $('view-title').textContent = meta.title;
      $('view-subtitle').textContent = meta.subtitle;
    };

    const mobileMotion = window.matchMedia('(max-width: 860px)').matches
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    activateView();
    // Another page starts at its top, not where the last one was scrolled.
    window.scrollTo({ top: 0 });
    const activeView = $(`view-${name}`);
    if (mobileMotion) {
      const enterClass = direction === 'forward' ? 'view-enter-forward' : 'view-enter-back';
      activeView.classList.add(enterClass);
      activeView.addEventListener('animationend', () => activeView.classList.remove(enterClass), { once: true });
    }
    setSidebarOpen(false);
    if (name === 'settings') onSettingsShown();
    if (name === 'portfolio') {
      requestAnimationFrame(() => valuationChart.draw());
    }
    if (name === 'plan') loadPlan();
    requestAnimationFrame(updateCompactHeader);
  }

  // Once the big value scrolls under the top bar, the bar takes over a compact
  // copy of it (value and change), like iOS large titles collapsing.
  const compactHeaders = {};

  function setCompactHeader(view, value, change) {
    compactHeaders[view] = { value, change };
    updateCompactHeader();
  }

  function updateCompactHeader() {
    const topbar = document.querySelector('.topbar');
    const view = document.querySelector('.view.active');
    const name = view?.id?.replace(/^view-/, '');
    const info = compactHeaders[name];
    const valueEl = view?.querySelector('.summary-value');
    const rect = valueEl?.getBoundingClientRect();
    const compact = Boolean(info && rect?.height && rect.bottom < topbar.getBoundingClientRect().bottom);
    if (compact) {
      const whole = `${info.signed && info.value < 0 ? '-' : ''}${formatEur(info.value).replace(/\.\d+$/, '')}`;
      $('topbar-compact').innerHTML = `<span class="topbar-compact-value">${whole}</span>${info.change?.pct != null
        ? `<span class="topbar-compact-change ${numberClass(info.change.eur)}">${formatPct(info.change.pct)}${info.change.horizon && !(state.drill && name === 'portfolio') ? ` <em>${escapeHtml(info.change.horizon)}</em>` : ''}</span>`
        : ''}`;
    }
    topbar.classList.toggle('is-compact', compact);
  }

  let compactHeaderFrame = 0;
  window.addEventListener('scroll', () => {
    if (compactHeaderFrame) return;
    compactHeaderFrame = requestAnimationFrame(() => {
      compactHeaderFrame = 0;
      updateCompactHeader();
    });
  }, { passive: true });

  function setConnectionStatus(online) {
    const button = $('live-refresh-btn');
    button.classList.toggle('is-offline', !online);
    const label = online ? 'Sync status' : 'Out of sync — reconnecting automatically';
    button.title = label;
    button.setAttribute('aria-label', label);
    if (syncSheetOpen()) renderSyncSheet();
  }

  // The open tab, so coming back to the app after the phone dropped it (or
  // after a deploy reloaded it) lands where you were, not on Portfolio.
  const LAST_VIEW_KEY = 'degiro-last-view';
  const LAST_VIEW_TTL_MS = 30 * 60 * 1000;

  function rememberView(name) {
    try {
      localStorage.setItem(LAST_VIEW_KEY, JSON.stringify({ name, at: Date.now() }));
    } catch { /* private mode: start on Portfolio */ }
  }

  function restoreLastView() {
    try {
      const saved = JSON.parse(localStorage.getItem(LAST_VIEW_KEY) || 'null');
      if (saved && VIEW_META[saved.name] && Date.now() - saved.at < LAST_VIEW_TTL_MS) setView(saved.name);
    } catch { /* nothing saved */ }
  }

  // The script was asked for as app.js?v=<hash>; the server names the hash
  // it serves now, so a different one means a deploy.
  const APP_BUILD = (() => {
    try {
      return new URL(document.currentScript?.src || '', window.location.href).searchParams.get('v');
    } catch {
      return null;
    }
  })();

  // Checks the server once a minute while the app is on screen, and at once
  // when it comes back to the front or the network returns. Never while it
  // is in the background: a phone cuts the network there, and a failed check
  // is not the server being down.
  const SERVER_CHECK_MS = 60 * 1000;

  // Live prices: on opening (initialize), then again once they are this old
  // while the app is on screen or when it comes back to the front.
  const LIVE_PRICES_MAX_AGE_MS = 15 * 60 * 1000;

  function refreshStalePrices() {
    if (!state.initialized || document.hidden) return;
    if (Date.now() - (state.livePricesAt || 0) >= LIVE_PRICES_MAX_AGE_MS) refreshLivePrices();
  }

  function startServerChecks() {
    setInterval(() => {
      if (document.hidden) return;
      checkServerStatus();
      refreshStalePrices();
    }, SERVER_CHECK_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      checkServerStatus();
      refreshStalePrices();
    });
    window.addEventListener('online', () => checkServerStatus());
  }

  async function checkServerStatus() {
    if (state.uploadInProgress) return true;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      const resp = await fetch('/api/ping', { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timeout);
      const ok = resp.ok;
      setConnectionStatus(ok);
      if (!ok) {
        state.serverWasOffline = true;
        return false;
      }
      const { build } = await resp.json().catch(() => ({}));
      // Only a new version reloads the page; the tab comes back with it.
      if (build && APP_BUILD && build !== APP_BUILD) {
        window.location.reload();
        return true;
      }
      if (state.serverWasOffline) {
        state.serverWasOffline = false;
        // Never got its data: start over. Otherwise fetch what may have changed.
        if (!state.initialized) window.location.reload();
        else reloadAllData();
      }
      return true;
    } catch {
      setConnectionStatus(false);
      state.serverWasOffline = true;
      return false;
    }
  }

  async function fetchServerConfig() {
    try {
      const resp = await fetch('/api/config');
      state.serverConfig = await resp.json();
    } catch {
      state.serverConfig = { include_other_brokers_default: true };
    }
  }

  function initIncludeOtherBrokers() {
    const saved = localStorage.getItem('includeOtherBrokers');
    if (saved !== null) state.includeOtherBrokers = saved === 'true';
    else if (state.serverConfig) state.includeOtherBrokers = !!state.serverConfig.include_other_brokers_default;
    $('include-other-brokers').checked = state.includeOtherBrokers;
  }

  async function loadUserPreferences() {
    try {
      const resp = await fetch('/api/user-preferences');
      const data = await resp.json();
      if (data?.summary_cards) {
        state.summaryCardVisibility = { ...state.summaryCardVisibility, ...data.summary_cards };
      }
    } catch (err) {
      console.error('Failed to load preferences', err);
    }
  }

  async function saveUserPreferences(updates) {
    state.summaryCardVisibility = { ...state.summaryCardVisibility, ...updates };
    try {
      await fetch('/api/user-preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary_cards: state.summaryCardVisibility }),
      });
      await loadPortfolioSummary();
    } catch (err) {
      console.error('Failed to save preferences', err);
    }
  }

  async function fetchExchangeRates() {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const data = await fetchJson('/api/exchange-rates', { signal: controller.signal });
      clearTimeout(timeout);
      if (data?.rates) state.exchangeRates = { ...state.exchangeRates, ...data.rates };
    } catch (err) {
      console.error('Failed to load exchange rates', err);
    }
  }

  // The summary feeds the header's day change and the note under the list.
  function renderSummary(summary) {
    if (!summary) return;
    renderGraphHeader();
    renderPortfolioNote();
    if (positionsSource() === 'performance') renderPositions();
  }

  async function loadPortfolioSummary({ fromCache = false } = {}) {
    try {
      const url = `/api/portfolio-summary${otherBrokersQueryParam()}`;
      const summary = fromCache ? readCache(url) : await fetchJson(url);
      if (!summary) return null;
      state.latestPortfolioSummary = summary;
      renderSummary(summary);
      return summary;
    } catch (err) {
      console.error('Failed to load summary', err);
      await checkServerStatus();
      return null;
    }
  }

  function renderHoldingChangeMode() {
    // Every %/€ switch follows the one preference.
    document.querySelectorAll('.change-mode').forEach((seg) => {
      seg.querySelectorAll('[data-mode]').forEach((btn) => {
        const active = btn.dataset.mode === state.holdingChangeMode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      syncSegIndicator(seg);
    });
  }

  async function loadHoldings({ fromCache = false } = {}) {
    try {
      const url = `/api/holdings${otherBrokersQueryParam()}`;
      let data;
      if (fromCache) {
        data = readCache(url);
        const rates = readCache('/api/exchange-rates');
        if (rates?.rates) state.exchangeRates = { ...state.exchangeRates, ...rates.rates };
        if (!data) return;
      } else {
        [, data] = await Promise.all([fetchExchangeRates(), fetchJson(url)]);
      }
      state.holdings = data.holdings || [];
      renderGraphHeader();
      renderPositions();
      renderBrokers();
    } catch (err) {
      console.error('Failed to load holdings', err);
      await checkServerStatus();
    }
  }
