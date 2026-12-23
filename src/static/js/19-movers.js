  // ─── What moved it ───────────────────────────────────────────────────
  // "Why?" beside today's change: every fund with the shares inside it that
  // moved it, and their news (src/movers.js). Where it is switched on, with a
  // summary of that news (src/newsSummary.js). A position has its own.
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

  // Asked after the movers; without an answer the movers speak for themselves.
  async function askSummary(query, { fresh = false } = {}) {
    const entry = moversEntry(query);
    if (!entry.data?.ai || !entry.data.movers.length || entry.writing) return;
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

  const whyHtml = (query, title = '') => `<button class="why-btn" type="button" data-movers="${escapeHtml(query)}" data-movers-title="${escapeHtml(title)}">Why?</button>`;

  // Only today has news. A day further back has none that is still to be found.
  function portfolioWhyHtml(win) {
    return win.oneDay && win.end && isLatestSelection(win) && state.holdings.length ? whyHtml(portfolioMoversQuery()) : '';
  }

  function positionWhyHtml(holding) {
    if (holding.kind === 'closed' || state.selectedLotId || state.selectedPerfRange !== '1D') return '';
    return whyHtml(positionMoversQuery(holding), positionTitle(holding.name));
  }

  // ── The sheet ──

  function openMoversSheet(query, title) {
    openMovers = { query, title };
    renderMoversSheet();
    openOverlay('movers-overlay');
    loadMovers(query);
  }

  // A share in Asia closed this morning, one in New York yesterday evening.
  function moverDay(at) {
    const day = (time) => new Date(time).toDateString();
    return !at || day(at) === day(Date.now()) ? '' : new Date(at).toLocaleDateString('en-GB', { weekday: 'long' });
  }

  function newsAge(at) {
    const minutes = Math.max(1, Math.round((Date.now() - new Date(at).getTime()) / 60000));
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    return hours < 24 ? `${hours} h ago` : 'yesterday';
  }

  function newsLinkHtml(article) {
    return `<a class="movers-link" href="${escapeHtml(article.url)}" target="_blank" rel="noopener noreferrer">
      <span>${escapeHtml(article.title)}</span><small>${escapeHtml(article.publisher)} · ${newsAge(article.at)}</small></a>`;
  }

  // A reason and where it comes from: the headline would say the same again.
  const reasonHtml = ({ text, article }) => `<p>${escapeHtml(text)} <a class="movers-source" href="${escapeHtml(article.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(article.title)}">${escapeHtml(article.publisher)}</a></p>`;

  const moveEur = (eur) => (state.hideAmounts ? HIDDEN_EUR : `${eur > 0 ? '+' : eur < 0 ? '-' : ''}${wholeEur(eur)}`);

  const moveBar = (eur, most) => `<div class="mover-bar ${numberClass(eur)}"><i style="width:${Math.max(1, (Math.abs(eur) / most) * 100).toFixed(1)}%"></i></div>`;

  function moverNewsHtml(mover, reason, links) {
    return reason ? reasonHtml(reason) : mover.news.slice(0, links).map(newsLinkHtml).join('');
  }

  const moverFigures = (mover) => {
    const day = moverDay(mover.at);
    return `${mover.price != null ? `<small>${formatPrice(mover.price, mover.currency)}</small>` : ''}${day ? `<small>${day}</small>` : ''}`;
  };

  // One fund: its own day, then the shares in it. Told once, a share's news
  // is not told again in the next fund; a fund with nothing new only names them.
  function fundMoversHtml(fund, data, most, { summary, quiet, told, why }) {
    const shares = fund.movers.map((symbol) => data.movers.find((m) => m.symbol === symbol)).filter(Boolean);
    const again = shares.length > 0 && shares.every((m) => told.has(m.symbol));
    return `
      <section class="mover">
        <div class="mover-head"><strong>${escapeHtml(positionTitle(fund.name))}</strong><span class="${numberClass(fund.pct)}">${formatMove(fund.pct)}</span><b>${moveEur(fund.eur)}</b></div>
        ${moveBar(fund.eur, most)}
        ${why ? reasonHtml(why) : ''}
        ${again ? `<div class="mover-again">${shares.map((m) => escapeHtml(m.name)).join(', ')}</div>` : shares.map((m) => {
    const first = !told.has(m.symbol);
    told.add(m.symbol);
    return `<div class="mover-share">
            <div class="mover-share-head"><span>${escapeHtml(m.name)}</span>${moverFigures(m)}<b class="${numberClass(m.pct)}">${formatMove(m.pct)}</b></div>
            ${first ? moverNewsHtml(m, summary?.reasons?.[m.symbol], quiet ? 0 : 1) : ''}
          </div>`;
  }).join('')}
      </section>`;
  }

  // One position: its shares, each by what it did to the money in it.
  function shareMoversHtml(mover, most, { summary, quiet }) {
    return `
      <section class="mover">
        <div class="mover-head"><strong>${escapeHtml(mover.name)}</strong><span class="${numberClass(mover.pct)}">${formatMove(mover.pct)}</span>${moverFigures(mover)}<b>${moveEur(mover.eur)}</b></div>
        ${moveBar(mover.eur, most)}
        ${moverNewsHtml(mover, summary?.reasons?.[mover.symbol], quiet ? 0 : 2)}
      </section>`;
  }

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
    // The headlines wait for the summary: it brings the ones that matter.
    const writing = data.ai && !summary && Boolean(entry.writing);
    const quiet = Boolean(summary) || writing;
    const top = summary ? `<p class="movers-lead">${escapeHtml(summary.summary)}</p>`
      : writing ? '<div class="movers-lead movers-waiting" aria-label="Loading"><i class="summary-pending"></i><i class="summary-pending"></i></div>' : '';
    const list = title ? data.movers : data.funds;
    const most = Math.max(...list.map((m) => Math.abs(m.eur)), 1);
    const told = new Set();
    // Two funds on one market share its report: said at the first.
    const fundWhy = (i) => {
      const why = summary?.funds?.[i];
      if (!why || told.has(why.article.url)) return null;
      told.add(why.article.url);
      return why;
    };
    const markets = title || quiet ? [] : data.market.filter((a, i, all) => all.findIndex((b) => b.region === a.region) === i);
    setHtml($('movers-body'), `
      ${top}
      ${list.map((m, i) => (title ? shareMoversHtml(m, most, { summary, quiet }) : fundMoversHtml(m, data, most, { summary, quiet, told, why: fundWhy(i) }))).join('')}
      ${markets.length ? `<h4 class="movers-kicker">The markets</h4>${markets.map(newsLinkHtml).join('')}` : ''}
      <p class="movers-note">Updated ${formatClock(data.at)}. From the ten largest shares in ${title ? 'it' : 'each fund'}, together ${data.covered}% of ${title ? 'its value' : 'your money'}.${summary ? ' Summary and reasons are written by AI from the headlines.' : ''}</p>`);
  }

  function bindMoversEvents() {
    ['tt-header-display', 'position-hero'].forEach((id) => $(id).addEventListener('click', (e) => {
      const why = e.target.closest('[data-movers]');
      if (why) openMoversSheet(why.dataset.movers, why.dataset.moversTitle);
    }));
    $('movers-refresh').addEventListener('click', () => loadMovers(openMovers.query, { fresh: true }));
  }
