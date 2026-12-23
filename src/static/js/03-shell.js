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
  // (13 on a phone, 14 wider), shown as a percentage, kept per device. The root
  // scale does the rest (styles.css, where 100% itself follows the screen);
  // index.html sets it before the first paint too.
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
    const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
    return root ? root / (compactScreen.matches ? 15 : 16) : 1;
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
    // Every width where styles.css changes what 100% is.
    [compactScreen, window.matchMedia('(min-width: 1200px)'), window.matchMedia('(min-width: 2400px)')]
      .forEach((screen) => screen.addEventListener?.('change', applyTextSize));
  }

  function applyThemeToChart() {
    chartStyleMemo = null;
    valuationChart.draw();
    lotChart.draw();
  }

  function activeView() {
    return document.querySelector('.view.active')?.id?.replace(/^view-/, '');
  }

  function setView(name, { drill = false } = {}) {
    const current = activeView();
    if (!VIEW_META[name]) return;
    // Any other way out of a drill-down puts Portfolio back as it was.
    const leftDrill = state.drill && !drill ? leaveDrill() : null;
    // Leaving Settings, or tapping its tab again, goes back to its first page.
    if (state.settingsPage && (name !== 'settings' || current === 'settings')) closeSettingsPage({ animate: current === name });
    if (current === name) {
      setSidebarOpen(false);
      return;
    }
    // A drill-down stays inside the tab it came from.
    const navName = drill ? state.drill.from : name;
    rememberView(navName);
    renderPage(name);
    document.querySelectorAll('.nav-item[data-view], .mobile-tab[data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === navName);
    });
    document.querySelectorAll('.view').forEach((view) => {
      view.classList.toggle('active', view.id === `view-${name}`);
    });
    setText($('view-title'), VIEW_META[name].title);
    setText($('view-subtitle'), VIEW_META[name].subtitle);
    // Another page starts at its top, not where the last one was scrolled.
    scrollToTop();
    // Tabs switch at once, like a phone's own. Going deeper (a month from
    // History) and coming back fades over.
    if (drill || leftDrill) fadeIn($(`view-${name}`));
    setSidebarOpen(false);
    if (name === 'settings') onSettingsShown();
    freshenUp();
    updateCompactHeader();
  }

  function fadeIn(page) {
    if (!isCompactView() || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    page.classList.add('view-enter');
    page.addEventListener('animationend', () => page.classList.remove('view-enter'), { once: true });
  }

  // Once the big value scrolls under the top bar, the bar takes over a compact
  // copy of it (value and change), like iOS large titles collapsing.
  const compactHeaders = {};

  function setCompactHeader(view, value, change) {
    compactHeaders[view] = { value, change };
    updateCompactHeader();
  }

  // How far the page is scrolled, as the last scroll event said: asking the
  // page itself makes the browser lay it out first.
  let pageScroll = 0;
  let compactHeaderFrame = 0;

  function scrollToTop() {
    if (!pageScroll) return;
    window.scrollTo({ top: 0 });
    pageScroll = 0;
  }

  // Once per frame, however often it is asked for.
  function updateCompactHeader() {
    compactHeaderFrame ||= requestAnimationFrame(() => {
      compactHeaderFrame = 0;
      placeCompactHeader();
    });
  }

  function placeCompactHeader() {
    const topbar = document.querySelector('.topbar');
    const view = document.querySelector('.view.active');
    const name = view?.id?.replace(/^view-/, '');
    const info = compactHeaders[name];
    const rect = info && pageScroll > 0 ? view.querySelector('.summary-value')?.getBoundingClientRect() : null;
    const compact = Boolean(rect?.height && rect.bottom < topbar.getBoundingClientRect().bottom);
    if (compact) {
      const whole = `${info.signed && info.value < 0 ? '-' : ''}${formatEur(info.value).replace(/\.\d+$/, '')}`;
      setHtml($('topbar-compact'), `<span class="topbar-compact-value">${whole}</span>${info.change?.pct != null
        ? `<span class="topbar-compact-change ${numberClass(info.change.eur)}">${formatPct(info.change.pct)}${info.change.horizon && !(state.drill && name === 'portfolio') ? ` <em>${escapeHtml(info.change.horizon)}</em>` : ''}</span>`
        : ''}`);
    }
    topbar.classList.toggle('is-compact', compact);
  }

  window.addEventListener('scroll', () => {
    pageScroll = window.scrollY;
    updateCompactHeader();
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

  // Written into the page; the server names the one it serves now, so a
  // different one means a deploy.
  const APP_BUILD = document.querySelector('meta[name="portfolio-build"]')?.content || null;

  // The page and its files as the service worker keeps them.
  const SHELL_CACHE = 'portfolio-shell';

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
      if (document.hidden) {
        keepSnapshots();
        return;
      }
      checkServerStatus();
      refreshStalePrices();
      freshenUp();
    });
    window.addEventListener('online', () => checkServerStatus());
  }

  // Only a new version on the server reloads the page; the tab comes back
  // with it. Never under your hands: with a sheet open or while typing the
  // next check tries again. Once per version, whatever a cache in between
  // still serves.
  function openNewVersion(build) {
    if (!build || !APP_BUILD || build === APP_BUILD) return false;
    const typing = document.activeElement?.matches?.('input:not([type="checkbox"]), textarea, select');
    if (typing || state.perfOverlayOpen || state.uploadInProgress || document.querySelector('.overlay.show')) return false;
    try {
      if (sessionStorage.getItem('degiro-reloaded-for') === build) return false;
      sessionStorage.setItem('degiro-reloaded-for', build);
    } catch {
      return false;
    }
    const dropShell = window.caches ? caches.delete(SHELL_CACHE).catch(() => {}) : Promise.resolve();
    dropShell.then(() => window.location.reload());
    return true;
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
      if (openNewVersion(build)) return true;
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
