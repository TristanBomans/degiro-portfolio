  // ─── What moved it ───────────────────────────────────────────────────
  // "Why?" beside today's change: how much the shares did and how much the
  // dollar, over everything and per fund (src/movers.js). Where it is switched
  // on, with the explanation above it (src/newsSummary.js). A position has its own.
  const MOVERS_KEEP_MS = 5 * 60 * 1000;
  const MOVERS_RETRY_MS = 60 * 1000;
  const movers = new Map();
  let openMovers = null;

  function moversEntry(query) {
    if (!movers.has(query)) movers.set(query, { data: null, at: 0, loading: null, summary: null, writing: null });
    return movers.get(query);
  }

  const portfolioMoversQuery = () => brokersQuery();
  const positionMoversQuery = (holding) => `?${new URLSearchParams({ keys: (holding.members || [holding]).map((h) => h.key).join(',') })}`;

  async function askMovers(query, { fresh = false } = {}) {
    const entry = moversEntry(query);
    if (entry.loading) return entry.loading;
    if (!fresh && Date.now() - entry.at < (entry.data ? MOVERS_KEEP_MS : MOVERS_RETRY_MS)) return undefined;
    entry.loading = (async () => {
      try {
        const resp = await fetch(`/api/day-movers${query}${fresh ? '&fresh=1' : ''}`);
        if (!resp.ok) throw new Error(`answered ${resp.status}`);
        entry.data = await resp.json();
      } catch (err) {
        console.error('Failed to load what moved', err);
      }
      entry.at = Date.now();
      entry.loading = null;
    })();
    drawMovers();
    await entry.loading;
    drawMovers();
    return undefined;
  }

  // Asked after the figures; without an answer they speak for themselves.
  async function askSummary(query, { fresh = false } = {}) {
    const entry = moversEntry(query);
    if (!entry.data?.ai || !entry.data.funds.length || entry.writing) return;
    if (!fresh && entry.summaryFor === entry.at) return;
    entry.summaryFor = entry.at;
    entry.writing = (async () => {
      try {
        const resp = await fetch(`/api/day-movers/summary${query}${fresh ? '&fresh=1' : ''}`);
        if (!resp.ok) throw new Error(`answered ${resp.status}`);
        entry.summary = (await resp.json()).summary;
        entry.summaryFailed = !entry.summary;
      } catch (err) {
        entry.summaryFailed = true;
        console.error('Failed to load the summary', err);
      }
      entry.writing = null;
    })();
    drawMovers();
    await entry.writing;
    drawMovers();
  }

  async function loadMovers(query, options) {
    await askMovers(query, options);
    await askSummary(query, options);
  }

  function drawMovers() {
    if (openMovers && $('movers-overlay').classList.contains('show')) renderMoversSheet();
  }

  const formatMove = (pct) => `${pct > 0 ? '+' : pct < 0 ? '-' : ''}${formatNumber(Math.abs(pct), 1)}%`;

  // ── The way in ──

  const whyHtml = (query, title = '') => `<button class="why-btn" type="button" data-movers="${escapeHtml(query)}" data-movers-title="${escapeHtml(title)}">Why<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>`;

  // Only today has news. A day further back has none that is still to be found.
  function portfolioWhyHtml(win) {
    return win.oneDay && win.end && isLatestSelection(win) && state.holdings.length ? whyHtml(portfolioMoversQuery()) : '';
  }

  function positionWhyHtml(holding) {
    if (holding.kind === 'closed' || state.selectedLotId || state.selectedPerfRange !== '1D') return '';
    // Its exchange was closed: nothing to explain.
    if (positionDayChange(holding)?.eur === 0) return '';
    return whyHtml(positionMoversQuery(holding), positionTitle(holding.name));
  }

  // ── The sheet ──

  function openMoversSheet(query, title) {
    openMovers = { query, title };
    renderMoversSheet();
    openOverlay('movers-overlay');
    loadMovers(query);
  }

  const moveEur = (eur) => (state.hideAmounts ? HIDDEN_EUR : `${eur > 0 ? '+' : eur < 0 ? '-' : ''}${wholeEur(eur)}`);

  const moveBar = (eur, most) => `<div class="mover-bar ${numberClass(eur)}"><i style="width:${Math.max(1, (Math.abs(eur) / most) * 100).toFixed(1)}%"></i></div>`;

  const CAUSES = [['shares', 'Shares'], ['dollar', 'Dollar'], ['other', 'Other currencies']];
  // Too small to see is left out, the shares always stay.
  const causesOf = (split, part) => CAUSES.filter(([key]) => key === 'shares' || Math.abs(split[key].pct) >= 0.05)
    .map(([key, name]) => ({ key, name: key === 'shares' && part ? part : name, ...split[key] }));
  const hasCurrency = (split) => Boolean(split) && causesOf(split).length > 1;

  function causesHtml(causes, part) {
    const rows = causesOf(causes, part).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct));
    const most = Math.max(...rows.map((r) => Math.abs(r.eur)), 0.01);
    return `<h4 class="movers-kicker">Where it came from</h4>${rows.map((r) => `
      <div class="mover">
        <div class="mover-head"><strong>${r.name}</strong><span class="${numberClass(r.pct)}">${formatMove(r.pct)}</span><b>${moveEur(r.eur)}</b></div>
        ${moveBar(r.eur, most)}
      </div>`).join('')}`;
  }

  function fundsHtml(funds) {
    return `<h4 class="movers-kicker">Your funds</h4><div class="mover-funds">${funds.map((f) => `
      <div class="mover-fund">
        <div class="mover-head"><strong>${escapeHtml(positionTitle(f.name))}</strong><span class="${numberClass(f.pct)}">${formatMove(f.pct)}</span><b>${moveEur(f.eur)}</b></div>
        ${hasCurrency(f.split) ? `<small>${causesOf(f.split, f.part).map((c) => `${c.name} ${formatMove(c.pct)}`).join(' · ')}</small>` : ''}
      </div>`).join('')}</div>`;
  }

  const sourcesHtml = (sources) => (sources.length ? `<p class="movers-sources">${sources.map((a) => `<a class="movers-source" href="${escapeHtml(a.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(a.title)}">${escapeHtml(a.publisher)}</a>`).join('')}</p>` : '');

  function renderMoversSheet() {
    const { query, title } = openMovers;
    const entry = moversEntry(query);
    $('movers-title').textContent = title ? `Why ${title} moved` : 'Why it moved';
    const refresh = $('movers-refresh');
    const busy = Boolean(entry.loading || entry.writing);
    refresh.disabled = busy;
    refresh.classList.toggle('is-busy', busy);
    const { data } = entry;
    if (!data) {
      setHtml($('movers-body'), `<p class="movers-note">${entry.loading ? 'Looking at your funds…' : 'Could not load this right now.'}</p>`);
      return;
    }
    const summary = data.ai ? entry.summary : null;
    const top = summary ? `<div class="movers-lead"><h4>${escapeHtml(summary.headline)}</h4><p>${escapeHtml(summary.text)}</p>${sourcesHtml(summary.sources)}</div>`
      : data.ai && entry.writing ? '<div class="movers-lead movers-waiting" aria-label="Loading"><i class="summary-pending"></i><i class="summary-pending"></i></div>' : '';
    const [only] = data.funds.length === 1 ? data.funds : [];
    setHtml($('movers-body'), `
      ${top}
      ${data.causes ? causesHtml(data.causes, only?.part) : ''}
      ${only ? '' : fundsHtml(data.funds)}
      <p class="movers-note">Updated ${formatClock(data.at)}.${hasCurrency(data.causes) ? ' The currency part is an estimate.' : ''}${summary ? ' Explained by Claude.' : ''}</p>`);
  }

  function bindMoversEvents() {
    ['tt-header-display', 'position-hero'].forEach((id) => $(id).addEventListener('click', (e) => {
      const why = e.target.closest('[data-movers]');
      if (why) openMoversSheet(why.dataset.movers, why.dataset.moversTitle);
    }));
    $('movers-refresh').addEventListener('click', () => loadMovers(openMovers.query, { fresh: true }));
  }
