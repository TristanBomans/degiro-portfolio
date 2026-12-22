  // ─── Year overview ───────────────────────────────────────────────────
  // One calendar year on a page: where it started and closed, what was added,
  // what the market did month by month, the trades and their fees, the
  // positions at the close, the capital gains tax and what to check for the
  // tax return. Printable, so it can go with the return as a PDF.

  let yearReviewToken = 0;

  function yearReviewHistory() {
    const data = state.latestPortfolioHistoryData;
    return data?.dates?.length ? buildHistory(data) : null;
  }

  function openYearReview(year) {
    const history = yearReviewHistory();
    if (!history?.years.length) return;
    const years = history.years.map((y) => y.year);
    const pick = years.includes(year) ? year : years[years.length - 1];
    state.yearReview = yearReviewFromHere(pick)
      || { year: pick, trades: null, holdings: null, books: null, error: false };
    renderYearReview();
    openOverlay('year-overlay');
    loadYearReview(pick);
  }

  // Its trades, the positions at the close, and the books as they stood on
  // 31 Dec: every sale with its FIFO pieces and the lots still open. Those
  // from the year of the 31 Dec 2025 photo on.
  function yearReviewUrls(year) {
    const span = yearReviewHistory()?.years.find((y) => y.year === year);
    if (!span) return null;
    const taxStart = state.capitalGains ? Number(state.capitalGains.rules.start.slice(0, 4)) : null;
    return [
      `/api/year-review/${year}`,
      `/api/time-travel${brokersQuery({ date: span.end.date, ...(span.start.date ? { from: span.start.date } : {}) })}`,
      ...(taxStart != null && year >= taxStart - 1 ? [`/api/capital-gains?until=${year}-12-31`] : []),
    ];
  }

  function yearReviewFromHere(year) {
    const urls = yearReviewUrls(year);
    if (!urls?.every(answerHere)) return null;
    const [trades, snapshot, books] = urls.map(answerHere);
    return {
      year,
      trades: trades.success ? trades : null,
      holdings: mergeRows(rowsFromSnapshot(snapshot)).sort((a, b) => (b.value || 0) - (a.value || 0)),
      books: books?.sales ? books : null,
      error: false,
    };
  }

  async function loadYearReview(year) {
    const token = ++yearReviewToken;
    const urls = yearReviewUrls(year);
    if (!urls || urls.every(isCurrent)) return;
    try {
      await Promise.all(urls.map(ask));
      if (token !== yearReviewToken) return;
      state.yearReview = yearReviewFromHere(year);
    } catch (err) {
      if (token !== yearReviewToken) return;
      console.error('Failed to load the year overview', err);
      state.yearReview = { ...state.yearReview, error: true };
    }
    renderYearReview();
  }

  function yearRow(label, value, { note = '', cls = '', valueCls = '' } = {}) {
    return `
      <div class="settings-row settings-row-static tax-row ${cls}">
        <span><strong>${label}</strong>${note ? `<small>${note}</small>` : ''}</span>
        <span class="tax-row-value"><span class="tax-num ${valueCls}">${value}</span></span>
      </div>`;
  }

  function yearDateRange(span) {
    const fmt = (date) => formatDayAs(date, { day: 'numeric', month: 'short' }, 'en-GB');
    const first = span.start.date ? `${span.year}-01-01` : null;
    return `${first ? fmt(first) : 'From the first buy'} – ${fmt(span.end.date)}`;
  }

  function renderYearReview() {
    const review = state.yearReview;
    const history = yearReviewHistory();
    const span = history?.years.find((y) => y.year === review?.year);
    if (!span) return;
    const years = history.years.map((y) => y.year);
    $('year-title').textContent = span.partial ? `${span.year} so far` : `${span.year} in review`;

    const months = history.months.filter((m) => m.year === span.year);
    const switcher = years.length > 1 ? `
      <div class="seg seg-compact year-switch" role="group" aria-label="Year">
        ${years.map((y) => `<button type="button" data-year-review-year="${y}" class="${y === span.year ? 'active' : ''}" aria-pressed="${y === span.year}">${y}</button>`).join('')}
      </div>` : '';

    $('year-body').innerHTML = `
      ${switcher}
      ${yearHeroHtml(span)}
      ${yearMonthsHtml(span, months)}
      ${yearTradesHtml(review)}
      ${yearHoldingsHtml(span, review)}
      ${yearTaxHtml(span.year)}
      ${yearSalesHtml(span.year, review)}
      ${yearLotsHtml(span, review)}
      ${yearChecklistHtml(span.year)}
      <p class="settings-hint year-foot">Made ${formatDate(new Date(), { day: 'numeric', month: 'long', year: 'numeric' }, 'en-GB')} from your DEGIRO transactions${state.includeOtherBrokers ? ' and other brokers' : ''}. Market result leaves money added out.</p>`;
    syncSegIndicator(document.querySelector('#year-body .year-switch'));
  }

  function yearHeroHtml(span) {
    const pct = span.pct != null ? ` · ${formatPct(span.pct)}` : '';
    return `
      <section class="year-hero">
        <span class="year-hero-kicker">${yearDateRange(span)}</span>
        <span class="year-hero-value">${formatEur(span.end.value)}</span>
        <span class="year-hero-change ${numberClass(span.gain)}">${formatSignedEur(span.gain)}${pct} from the market</span>
      </section>
      <div class="settings-group year-bridge">
        ${yearRow(span.start.date ? 'Start of the year' : 'Start', formatEur(span.start.value), { note: span.start.date ? `Close of ${formatDayAs(span.start.date, { day: 'numeric', month: 'short', year: 'numeric' }, 'en-GB')}` : '' })}
        ${yearRow(span.flow >= 0 ? 'Money added' : 'Money taken out', `${span.flow >= 0 ? '+' : '−'}${formatEur(Math.abs(span.flow))}`, { note: 'Buys minus what sales paid out' })}
        ${yearRow('Market result', formatSignedEur(span.gain), { valueCls: numberClass(span.gain), note: span.pct != null ? `${formatPct(span.pct)} on the money at work` : '' })}
        ${yearRow(span.partial ? 'Now' : 'End of the year', formatEur(span.end.value), { cls: 'is-total' })}
      </div>`;
  }

  function yearMonthsHtml(span, months) {
    if (!months.length) return '';
    const metric = (m) => (state.holdingChangeMode === 'eur' ? m.gain : (m.pct ?? 0));
    const scale = Math.max(...months.map((m) => Math.abs(metric(m))), 1e-9);
    const byKey = new Map(months.map((m) => [m.key, m]));
    const bars = Array.from({ length: 12 }, (_, i) => {
      const key = `${span.year}-${String(i + 1).padStart(2, '0')}`;
      const m = byKey.get(key);
      const label = monthName(key, 'narrow');
      if (!m) return `<span class="history-bar is-empty"><span class="history-bar-plot"></span><span class="history-bar-label">${label}</span></span>`;
      const v = metric(m);
      return `
        <span class="history-bar ${v < 0 ? 'is-down' : 'is-up'}${m.partial ? ' is-partial' : ''}" title="${monthName(key)}: ${historyFigure(m.gain, m.pct)}">
          <span class="history-bar-plot"><span class="history-bar-fill" style="--h:${Math.max(1.5, (Math.abs(v) / scale) * 50)}%"></span></span>
          <span class="history-bar-label">${label}</span>
        </span>`;
    }).join('');
    const full = months.filter((m) => !m.partial && m.pct != null);
    const ranked = (full.length ? full : months).slice().sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0));
    const best = ranked[0];
    const worst = ranked[ranked.length - 1];
    const up = months.filter((m) => m.gain > 0).length;
    const extremes = ranked.length > 1 ? `
      <div class="year-extremes">
        <span><small>Best month</small><strong>${monthName(best.key)}</strong><em class="${numberClass(best.gain)}">${historyFigure(best.gain, best.pct)}</em></span>
        <span><small>Worst month</small><strong>${monthName(worst.key)}</strong><em class="${numberClass(worst.gain)}">${historyFigure(worst.gain, worst.pct)}</em></span>
        <span><small>Months up</small><strong>${up} of ${months.length}</strong><em></em></span>
      </div>` : '';
    return `
      <section class="settings-section">
        <div class="settings-kicker">Month by month</div>
        <div class="settings-group year-months">
          <div class="history-bars">${bars}</div>
          ${extremes}
        </div>
      </section>`;
  }

  function yearTradesHtml(review) {
    const kicker = '<div class="settings-kicker">Buys and sells at DEGIRO</div>';
    if (review.error) return `<section class="settings-section">${kicker}<div class="muted-empty">Could not load the trades.</div></section>`;
    const t = review.trades;
    if (!t) return `<section class="settings-section">${kicker}<div class="settings-group year-loading" aria-busy="true"><span></span><span></span><span></span></div></section>`;
    if (!t.buys.count && !t.sells.count) return `<section class="settings-section">${kicker}<div class="muted-empty">No trades this year.</div></section>`;
    const orders = t.buys.count + t.sells.count;
    const products = t.products.map((p) => {
      const parts = [
        p.buys.count ? `bought ${formatEur(p.buys.eur)}` : '',
        p.sells.count ? `sold ${formatEur(p.sells.eur)}` : '',
      ].filter(Boolean).join(' · ');
      return `
        <div class="year-product">
          ${positionAvatar(p.name)}
          <span><strong title="${escapeHtml(p.name)}">${escapeHtml(positionTitle(p.name))}</strong><small>${parts}</small></span>
          <span class="tax-num">${p.buys.count + p.sells.count}×</span>
        </div>`;
    }).join('');
    return `
      <section class="settings-section">
        ${kicker}
        <div class="settings-group">
          ${yearRow('Bought', formatEur(t.buys.eur), { note: `${t.buys.count} order${t.buys.count === 1 ? '' : 's'} on ${t.buy_days} day${t.buy_days === 1 ? '' : 's'}` })}
          ${t.sells.count ? yearRow('Sold', formatEur(t.sells.eur), { note: `${t.sells.count} order${t.sells.count === 1 ? '' : 's'}` }) : ''}
          ${yearRow('Fees', formatEur(t.fees), { note: orders ? `${formatEur(t.fees / orders)} per order on average` : '' })}
        </div>
        ${products ? `<div class="settings-group year-products">${products}</div>` : ''}
      </section>`;
  }

  function yearHoldingsHtml(span, review) {
    const kicker = `<div class="settings-kicker">${span.partial ? 'Positions now' : `Positions on ${formatDayAs(span.end.date, { day: 'numeric', month: 'short' }, 'en-GB')}`}</div>`;
    if (review.error) return '';
    if (!review.holdings) return `<section class="settings-section">${kicker}<div class="settings-group year-loading" aria-busy="true"><span></span><span></span></div></section>`;
    if (!review.holdings.length) return '';
    const total = review.holdings.reduce((s, h) => s + (h.value || 0), 0);
    const rows = review.holdings.map((h) => {
      const share = total > 0 ? ((h.value || 0) / total) * 100 : 0;
      const change = h.changeEur != null
        ? `<small class="${numberClass(h.changeEur)}">${formatSignedEur(h.changeEur)}${h.changePct != null ? ` · ${formatPct(h.changePct)}` : ''}</small>`
        : '';
      return `
        <div class="year-product">
          ${positionAvatar(h.name)}
          <span><strong title="${escapeHtml(h.name)}">${escapeHtml(positionTitle(h.name))}</strong><small>${formatShares(h.shares)} shares · ${share.toFixed(1)}%</small></span>
          <span class="year-product-value"><strong class="tax-num">${formatEur(h.value)}</strong>${change}</span>
        </div>`;
    }).join('');
    return `
      <section class="settings-section">
        ${kicker}
        <div class="settings-group year-products">${rows}</div>
        <p class="settings-hint">The change is this year's market result per position, buys and sales left out.</p>
      </section>`;
  }

  function yearTaxHtml(year) {
    const data = state.capitalGains;
    if (!data || year < Number(data.rules.start.slice(0, 4))) return '';
    const totals = taxTotals(year);
    const { rules } = data;
    const carry = totals.exemption.carry;
    return `
      <section class="settings-section">
        <div class="settings-kicker">Capital gains tax</div>
        <div class="settings-group">
          ${yearRow('Gains on sales', formatSignedEur(totals.gains), { valueCls: numberClass(totals.gains) })}
          ${yearRow('Losses on sales', formatSignedEur(totals.losses), { valueCls: numberClass(totals.losses) })}
          ${totals.adjustment ? yearRow('Other brokers', formatSignedEur(totals.adjustment), { valueCls: numberClass(totals.adjustment) }) : ''}
          ${yearRow('Net result', formatSignedEur(totals.net), { cls: 'is-total', valueCls: numberClass(totals.net) })}
          ${yearRow('Exemption', `−${formatEur(totals.exemption.amount)}`, { note: carry ? `${formatCompactEur(rules.exemption)} + ${formatCompactEur(carry)} carried over` : 'Per person, per year' })}
          ${yearRow('Exemption used', formatEur(Math.min(totals.exemption.amount, Math.max(0, totals.net))), { note: `${formatEur(totals.exemptionLeft)} more in gains stays tax-free this year` })}
          ${yearRow(`Tax at ${Math.round(rules.rate * 100)}%`, formatEur(totals.tax), { cls: `is-total${totals.tax > 0.005 ? ' is-due' : ''}` })}
        </div>
      </section>`;
  }

  // ─── For the return: every sale and every open lot, FIFO ───────────

  function perShareEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    return `€${formatNumber(Number(value), 2, 4)}`;
  }

  function yearSales(review, year) {
    return (review.books?.sales || []).filter((s) => s.year === year)
      .slice().sort((a, b) => a.date.localeCompare(b.date));
  }

  function yearSalesHtml(year, review) {
    const data = state.capitalGains;
    if (!data || year < Number(data.rules.start.slice(0, 4))) return '';
    const kicker = `<div class="settings-kicker year-kicker-row"><span>Sales in ${year}, share by share</span>${review.books ? '<button type="button" class="btn btn-ghost btn-tiny" data-year-csv="sales">CSV</button>' : ''}</div>`;
    if (!review.books) {
      return review.error ? '' : `<section class="settings-section">${kicker}<div class="settings-group year-loading" aria-busy="true"><span></span><span></span></div></section>`;
    }
    const sales = yearSales(review, year);
    if (!sales.length) return `<section class="settings-section">${kicker}<div class="muted-empty">No sales in ${year}.</div></section>`;
    const cards = sales.map((sale) => {
      const pieces = sale.pieces.map((piece) => {
        const capped = piece.method === 'historical' && piece.gain_eur === 0;
        return `
          <div class="year-piece">
            <span class="year-piece-what">
              <strong>${formatShareCount(piece.qty)} bought ${formatDay(piece.acquired)}</strong>
              <small>Basis ${perShareEur(piece.qty ? piece.basis_eur / piece.qty : 0)} a share · ${escapeHtml(TAX_BASIS_LABELS[piece.method] || piece.method)}${capped ? ', gain capped at €0' : ''}</small>
              <small>Sold for ${formatEur(piece.proceeds_eur)} − basis ${formatEur(piece.basis_eur)}${piece.photo_basis_eur != null && piece.method !== 'photo' ? ` · 31 Dec 2025 value ${formatEur(piece.photo_basis_eur)}` : ''}</small>
            </span>
            <span class="tax-num ${numberClass(piece.gain_eur)}">${formatSignedEur(piece.gain_eur)}</span>
          </div>`;
      }).join('');
      return `
        <div class="year-sale">
          <div class="year-sale-head">
            ${positionAvatar(sale.name)}
            <span>
              <strong title="${escapeHtml(sale.name)}">${escapeHtml(positionTitle(sale.name))}</strong>
              <small>${formatDay(sale.date)} · ${formatShareCount(sale.quantity)} at ${formatPrice(sale.price, sale.currency)}${sale.isin ? ` · ${escapeHtml(sale.isin)}` : ''}</small>
            </span>
            <span class="year-product-value"><strong class="tax-num ${numberClass(sale.gain_eur)}">${formatSignedEur(sale.gain_eur)}</strong><small>${formatEur(sale.proceeds_eur)} sold</small></span>
          </div>
          ${pieces}
        </div>`;
    }).join('');
    const sum = (key) => sales.reduce((s, x) => s + (x[key] || 0), 0);
    const gains = sales.flatMap((x) => x.pieces).reduce((s, p) => s + Math.max(0, p.gain_eur), 0);
    const losses = sales.flatMap((x) => x.pieces).reduce((s, p) => s + Math.min(0, p.gain_eur), 0);
    return `
      <section class="settings-section">
        ${kicker}
        <div class="year-sales">${cards}</div>
        <div class="settings-group year-sales-total">
          ${yearRow(`${sales.length} sale${sales.length === 1 ? '' : 's'}`, formatEur(sum('proceeds_eur')), { note: 'Sold for, gross before fees' })}
          ${yearRow('Tax basis', `−${formatEur(sum('basis_eur'))}`, { note: 'Oldest shares first (FIFO)' })}
          ${yearRow('Gains', formatSignedEur(gains), { valueCls: numberClass(gains) })}
          ${yearRow('Losses', formatSignedEur(losses), { valueCls: numberClass(losses) })}
          ${yearRow('Net result', formatSignedEur(gains + losses), { cls: 'is-total', valueCls: numberClass(gains + losses) })}
        </div>
      </section>`;
  }

  function yearLotsHtml(span, review) {
    const books = review.books;
    if (!books?.positions?.length) return '';
    const day = `${span.year}-12-31`;
    const photoYear = state.capitalGains && span.year === Number(state.capitalGains.rules.start.slice(0, 4)) - 1;
    const positions = books.positions.filter((p) => p.lots?.length);
    const rows = positions.map((p) => {
      const value = p.price_eur != null ? p.shares * p.price_eur : null;
      const lots = p.lots.map((lot) => `
        <div class="year-piece">
          <span class="year-piece-what">
            <strong>${formatShareCount(lot.qty)} bought ${formatDay(lot.acquired)}</strong>
            <small>Paid ${perShareEur(lot.cost_per_share_eur)} a share${lot.photo_per_share_eur != null ? ` · 31 Dec 2025 value ${perShareEur(lot.photo_per_share_eur)}` : ''}</small>
          </span>
          <span class="tax-num">${formatEur(lot.qty * lot.cost_per_share_eur)}</span>
        </div>`).join('');
      return `
        <details class="year-sale year-lots" ${photoYear ? 'open' : ''}>
          <summary class="year-sale-head">
            ${positionAvatar(p.name)}
            <span>
              <strong title="${escapeHtml(p.name)}">${escapeHtml(positionTitle(p.name))}</strong>
              <small>${formatShareCount(p.shares)} in ${p.lots.length} lot${p.lots.length === 1 ? '' : 's'}${p.isin ? ` · ${escapeHtml(p.isin)}` : ''}</small>
            </span>
            <span class="year-product-value"><strong class="tax-num">${value != null ? formatEur(value) : '—'}</strong><small>${p.price_eur != null ? `at ${perShareEur(p.price_eur)}` : ''}</small></span>
          </summary>
          ${lots}
        </details>`;
    }).join('');
    return `
      <section class="settings-section">
        <div class="settings-kicker year-kicker-row"><span>${photoYear ? 'The 31 Dec 2025 photo' : span.partial ? 'Open lots today' : `Open lots on ${formatDay(day)}`}</span><button type="button" class="btn btn-ghost btn-tiny" data-year-csv="lots">CSV</button></div>
        <div class="year-sales">${rows}</div>
        <p class="settings-hint">${photoYear
          ? 'What you held when the capital gains tax started, oldest first. Shares bought before 2026 count at the higher of this value and, until 2030, their purchase price.'
          : 'Oldest first: the next sale takes the top lot of each position first. DEGIRO shares only, other brokers are not in these books.'}</p>
      </section>`;
  }

  function downloadYearCsv(kind) {
    const review = state.yearReview;
    if (!review?.books) return;
    const cell = (v) => {
      const text = v == null ? '' : String(v);
      return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const num = (v, digits = 2) => (v == null ? '' : Number(v).toFixed(digits));
    let rows;
    if (kind === 'sales') {
      rows = [['sale_date', 'product', 'isin', 'shares_sold_in_order', 'sale_price', 'currency', 'lot_bought', 'lot_shares', 'proceeds_eur', 'basis_per_share_eur', 'basis_eur', 'basis_method', 'purchase_basis_eur', 'photo_basis_eur', 'gain_eur']];
      yearSales(review, review.year).forEach((sale) => sale.pieces.forEach((p) => rows.push([
        sale.date, sale.name, sale.isin, sale.quantity, sale.price, sale.currency, p.acquired, p.qty,
        num(p.proceeds_eur), num(p.qty ? p.basis_eur / p.qty : 0, 4), num(p.basis_eur), TAX_BASIS_LABELS[p.method] || p.method,
        num(p.historical_basis_eur), num(p.photo_basis_eur), num(p.gain_eur),
      ])));
    } else {
      rows = [['product', 'isin', 'bought', 'shares', 'paid_per_share_eur', 'paid_eur', 'photo_31dec2025_per_share_eur', `price_${review.year}_12_31_eur`]];
      review.books.positions.forEach((p) => p.lots.forEach((lot) => rows.push([
        p.name, p.isin, lot.acquired, lot.qty, num(lot.cost_per_share_eur, 4), num(lot.qty * lot.cost_per_share_eur),
        num(lot.photo_per_share_eur, 4), num(p.price_eur, 4),
      ])));
    }
    const blob = new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\n')}\n`], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `portfolio-${review.year}-${kind === 'sales' ? 'sales-fifo' : 'open-lots'}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  // Reminders, not advice: what a Belgian resident with a DEGIRO account
  // usually has to look at for the return of this income year.
  function yearChecklistHtml(year) {
    const data = state.capitalGains;
    const gainsYear = data && year >= Number(data.rules.start.slice(0, 4));
    const totals = gainsYear ? taxTotals(year) : null;
    const items = [
      {
        title: 'Foreign account',
        text: 'DEGIRO holds your account abroad. Mention the foreign account in your return, and report it once to the National Bank’s Central Point of Contact if you have not yet.',
      },
      gainsYear && {
        title: 'Capital gains',
        text: totals.net > 0.005
          ? `${formatEur(totals.net)} net gain realised in ${year}${totals.tax > 0.005 ? `, ${formatEur(totals.taxable)} above the exemption: about ${formatEur(totals.tax)} tax` : ', within the exemption'}. Unless DEGIRO withheld the tax, the gain goes in your return. The sales above, share by share, are the detail behind it.`
          : `No net gain realised in ${year}, so no tax. An unused exemption can carry over to next year; check in your return how to claim it.`,
      },
      {
        title: 'Dividends',
        text: 'Accumulating funds pay none. If anything did pay a dividend, DEGIRO withholds no Belgian tax on it, so it goes in your return.',
      },
      {
        title: 'Stock exchange tax',
        text: 'DEGIRO pays the TOB for Belgian customers on every order. Nothing to do.',
      },
    ].filter(Boolean);
    return `
      <section class="settings-section">
        <div class="settings-kicker">For your ${year + 1} tax return</div>
        <ol class="year-checklist">
          ${items.map((item) => `<li><strong>${item.title}</strong><span>${item.text}</span></li>`).join('')}
        </ol>
        <p class="settings-hint">A reminder of what to look at, not tax advice. Check Tax-on-web or an accountant for your situation.</p>
      </section>`;
  }

  function printYearReview() {
    document.documentElement.classList.add('printing-year');
    // Every position's lots on paper, also the ones folded on screen.
    const folded = [...document.querySelectorAll('#year-body details:not([open])')];
    folded.forEach((d) => { d.open = true; });
    const done = () => {
      document.documentElement.classList.remove('printing-year');
      folded.forEach((d) => { d.open = false; });
      window.removeEventListener('afterprint', done);
    };
    window.addEventListener('afterprint', done);
    window.print();
  }

  function bindYearReviewEvents() {
    $('year-print').addEventListener('click', printYearReview);
    $('year-body').addEventListener('click', (e) => {
      const csv = e.target.closest('[data-year-csv]');
      if (csv) {
        downloadYearCsv(csv.dataset.yearCsv);
        return;
      }
      const pick = e.target.closest('[data-year-review-year]');
      if (!pick) return;
      const year = Number(pick.dataset.yearReviewYear);
      if (year === state.yearReview?.year) return;
      state.yearReview = yearReviewFromHere(year) || { year, trades: null, holdings: null, books: null, error: false };
      renderYearReview();
      const body = $('year-body').closest('.dialog-body');
      if (body) body.scrollTop = 0;
      loadYearReview(year);
    });
    document.addEventListener('click', (e) => {
      const open = e.target.closest('[data-open-year-review]');
      if (!open) return;
      openYearReview(Number(open.dataset.openYearReview) || state.taxYear || null);
    });
  }
