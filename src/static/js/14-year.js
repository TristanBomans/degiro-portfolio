  // ─── Year overview ───────────────────────────────────────────────────
  // One calendar year in two sides. The year: what it did, month by month and
  // fund by fund. Tax return: what to do, and every sale and open lot behind
  // it, folded per fund. A print has both, unfolded.

  let yearReviewToken = 0;

  function yearReviewHistory() {
    const data = state.latestPortfolioHistoryData;
    return data?.dates?.length ? buildHistory(data) : null;
  }

  function openYearReview(year, tab = 'year') {
    const history = yearReviewHistory();
    if (!history?.years.length) return;
    const years = history.years.map((y) => y.year);
    const pick = years.includes(year) ? year : years[years.length - 1];
    state.yearReview = yearReviewFromHere(pick)
      || { year: pick, trades: null, snapshot: null, books: null, error: false };
    state.yearTab = tab;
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
      snapshot,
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
    const tab = state.yearTab === 'tax' ? 'tax' : 'year';
    const months = history.months.filter((m) => m.year === span.year);
    const pick = (attr, value, text, on) => `<button type="button" ${attr}="${value}" class="${on ? 'active' : ''}" aria-pressed="${on}">${text}</button>`;
    // Both sides are always there, so a print has everything.
    $('year-body').innerHTML = `
      <div class="year-switches">
        <div class="seg" role="group" aria-label="Show">
          ${pick('data-year-tab', 'year', 'The year', tab === 'year')}
          ${pick('data-year-tab', 'tax', 'Tax return', tab === 'tax')}
        </div>
        ${years.length > 1 ? `<div class="seg seg-compact" role="group" aria-label="Year">${years.map((y) => pick('data-year-review-year', y, y, y === span.year)).join('')}</div>` : ''}
      </div>
      <div class="year-side${tab === 'year' ? '' : ' is-off'}">
        ${yearHeroHtml(span, review)}
        ${yearMonthsHtml(span, months)}
        ${yearFundsHtml(span, review)}
        ${yearTradesHtml(review)}
      </div>
      <div class="year-side${tab === 'tax' ? '' : ' is-off'}">
        ${yearAnswerHtml(span, review)}
        ${yearChecklistHtml(span.year)}
        ${yearSalesHtml(span.year, review)}
        ${yearLotsHtml(span, review)}
      </div>
      <p class="year-foot">Made ${formatDate(new Date(), { day: 'numeric', month: 'long', year: 'numeric' }, 'en-GB')} from your DEGIRO transactions${state.includeOtherBrokers ? ' and other brokers' : ''}. Market result leaves money added out.</p>`;
    $('year-body').querySelectorAll('.seg').forEach(syncSegIndicator);
  }

  const yearWaiting = (title) => `<section class="year-part"><h4>${title}</h4><div class="settings-group year-loading" aria-busy="true"><span></span><span></span></div></section>`;

  // ── The year ──

  // What it became, and the three things that made it.
  function yearHeroHtml(span, review) {
    const parts = [
      [span.start.date ? 'You started with' : 'Before', span.start.value, 'is-start', formatEur(span.start.value)],
      [span.flow >= 0 ? 'You added' : 'You took out', span.flow, 'is-flow', `${span.flow >= 0 ? '+' : '−'}${formatEur(Math.abs(span.flow))}`],
      [`The market ${span.gain >= 0 ? 'added' : 'took'}`, span.gain, span.gain >= 0 ? 'is-gain' : 'is-loss', formatSignedEur(span.gain)],
    ].filter(([, value], i) => i || value > 0);
    const largest = Math.max(...parts.map(([, value]) => Math.abs(value)), 1);
    return `
      <section class="year-hero">
        <div>
          <span class="summary-label">${yearDateRange(span)}</span>
          <strong class="${numberClass(span.gain)}">${span.pct != null ? formatPct(span.pct) : formatSignedEur(span.gain)}</strong>
          <span>${span.pct != null ? `<b class="${numberClass(span.gain)}">${formatSignedEur(span.gain)}</b> ` : ''}from the market</span>
          <span>${review.snapshot ? yearPricesText(review.snapshot) : '&nbsp;'}</span>
        </div>
        <div>
          <span class="summary-label">${span.partial ? 'Worth now' : 'Worth at the end'}</span>
          <strong>${formatEurHtml(span.end.value)}</strong>
        </div>
      </section>
      <div class="year-made">
        ${parts.map(([label, value, cls, text]) => `
          <div class="${cls}"><span>${label}</span><span class="year-track" aria-hidden="true"><i style="width:${(Math.abs(value) / largest) * 100}%"></i></span><b>${text}</b></div>`).join('')}
      </div>`;
  }

  function yearMonthsHtml(span, months) {
    if (!months.length) return '';
    const metric = (m) => (state.holdingChangeMode === 'eur' ? m.gain : (m.pct ?? 0));
    const scale = Math.max(...months.map((m) => Math.abs(metric(m))), 1e-9);
    const byKey = new Map(months.map((m) => [m.key, m]));
    const full = months.filter((m) => !m.partial && m.pct != null);
    const ranked = (full.length > 1 ? full : months).slice().sort((a, b) => metric(b) - metric(a));
    const [best, worst] = ranked.length > 1 ? [ranked[0], ranked[ranked.length - 1]] : [];
    const up = months.filter((m) => m.gain > 0).length;
    // The best and the worst carry their figure; the rest tell it on hover.
    const bars = Array.from({ length: 12 }, (_, i) => {
      const key = `${span.year}-${String(i + 1).padStart(2, '0')}`;
      const m = byKey.get(key);
      const label = `<small>${monthName(key, 'narrow')}</small>`;
      if (!m) return `<span class="year-month"><span></span>${label}</span>`;
      const v = metric(m);
      return `
        <span class="year-month ${v < 0 ? 'is-down' : 'is-up'}${m.partial ? ' is-partial' : ''}" title="${monthName(key)}: ${historyFigure(m.gain, m.pct)}">
          <span><i style="--h:${Math.max(1.5, (Math.abs(v) / scale) * 50)}%">${m === best || m === worst ? `<b class="${numberClass(v)}">${historyFigure(m.gain, m.pct)}</b>` : ''}</i></span>${label}
        </span>`;
    }).join('');
    return `
      <section class="year-part">
        <h4>Month by month <small>${up} of ${months.length} went up</small></h4>
        <div class="year-months">${bars}</div>
      </section>`;
  }

  // Next to your own return: what the funds you hold did, each counted for
  // what you have in it.
  function yearPricesText(snapshot) {
    const held = yearFunds(snapshot).filter((f) => f.value > 0.5 && f.pricePct != null);
    const value = held.reduce((sum, f) => sum + f.value, 0);
    // Without a price from before the year for most of it, it says nothing.
    if (!value || value < snapshot.total_value_eur * 0.9) return '';
    const pct = held.reduce((sum, f) => sum + f.pricePct * f.value, 0) / value;
    return `The funds you hold: <b class="${numberClass(pct)}">${formatPct(pct)}</b>`;
  }

  // Per fund: what its price did, next to what it made you. Held and sold
  // together, over every broker.
  function yearFunds(snapshot) {
    const tickers = tickerIndex();
    // Also what was sold since: its ticker joins it to the same fund elsewhere.
    for (const h of state.performanceHoldings) {
      const key = h.key.replace(/-sold$/, '');
      if (h.yahoo_ticker && !tickers.has(key)) tickers.set(key, h.yahoo_ticker);
    }
    const funds = new Map();
    for (const h of snapshot?.holdings || []) {
      const id = tickers.get(holdingKey(h)) || h.isin || holdingKey(h);
      if (!funds.has(id)) funds.set(id, { name: h.name, keys: [], value: 0, gain: 0, base: 0, pricePct: null, price: null, currency: h.currency });
      const fund = funds.get(id);
      fund.keys.push(holdingKey(h));
      fund.value += h.closed ? 0 : h.total_value_eur || 0;
      fund.pricePct = fund.pricePct ?? h.price_change_pct ?? null;
      fund.price = fund.price ?? h.price ?? null;
      fund.gain += (h.period_change_eur || 0) + (h.period_sold?.eur || 0);
      // Percentages add up through the amounts they were taken of.
      fund.base += (h.period_base_eur || 0) + (h.period_sold?.base_eur || 0);
    }
    return [...funds.values()]
      .map((f) => ({ ...f, pct: f.base > 0 ? (f.gain / f.base) * 100 : null }))
      .sort((a, b) => b.gain - a.gain);
  }

  function yearFundsHtml(span, review) {
    const title = 'Fund by fund';
    if (review.error) return `<section class="year-part"><h4>${title}</h4><div class="muted-empty">Could not load the funds.</div></section>`;
    if (!review.snapshot) return yearWaiting(title);
    const funds = yearFunds(review.snapshot);
    if (!funds.length) return '';
    const largest = Math.max(...funds.map((f) => Math.abs(f.gain)), 1);
    return `
      <section class="year-part">
        <h4>${title} <small>what the price did, and what it made you</small></h4>
        <div class="year-funds">
          <div class="year-funds-head"><span></span><span>Price</span><span>Your result</span></div>
          ${funds.map((f) => {
            // One line: what it is worth, or why it went the other way.
            const against = f.value > 0.5 && f.pricePct * f.gain < 0;
            const meta = (against && boughtText(fundOrders(f.keys, span.start.date || '', span.end.date), f.price, f.currency))
              || (f.value > 0.5 ? `${formatEur(f.value)} ${span.partial ? 'now' : 'at the end'}` : 'All sold');
            return `
              <div>
                <span class="year-fund-name"><strong title="${escapeHtml(f.name)}">${escapeHtml(positionTitle(f.name))}</strong><small>${meta}</small></span>
                <b class="year-fund-price ${numberClass(f.pricePct)}"><small>Price</small>${f.pricePct != null ? formatPct(f.pricePct) : '—'}</b>
                <span class="year-track${f.gain < 0 ? ' is-loss' : ' is-gain'}" aria-hidden="true"><i style="width:${(Math.abs(f.gain) / largest) * 100}%"></i></span>
                <b class="${numberClass(f.gain)}">${formatSignedEur(f.gain)}${f.pct != null ? `<small>${formatPct(f.pct)}</small>` : ''}</b>
              </div>`;
          }).join('')}
        </div>
      </section>`;
  }

  function yearTradesHtml(review) {
    const t = review.trades;
    if (!t || (!t.buys.count && !t.sells.count)) return '';
    const orders = (n) => `${n} order${n === 1 ? '' : 's'}`;
    const item = (label, value, note) => `<div><span class="summary-label">${label}</span><strong>${value}</strong><small>${note}</small></div>`;
    return `
      <section class="year-part">
        <h4>Your orders at DEGIRO</h4>
        <div class="year-orders">
          ${item('Bought', formatEur(t.buys.eur), orders(t.buys.count))}
          ${item('Sold', formatEur(t.sells.eur), orders(t.sells.count))}
          ${item('Fees', formatEur(t.fees), `${formatEur(t.fees / (t.buys.count + t.sells.count))} an order`)}
        </div>
      </section>`;
  }

  // ── For the return: the answer, what to do, and the proof (FIFO) ──

  function isTaxedYear(year) {
    return Boolean(state.capitalGains) && year >= Number(state.capitalGains.rules.start.slice(0, 4));
  }

  function yearAnswerHtml(span) {
    const { year } = span;
    if (!isTaxedYear(year)) return '';
    const t = taxTotals(year);
    const due = t.tax > 0.005;
    const text = due
      ? `${formatEur(t.net)} net gain, ${formatEur(t.taxable)} of it above the ${formatCompactEur(t.exemption.amount)} exemption.`
      : t.net > 0.005 ? `${formatEur(t.net)} net gain stays under the ${formatCompactEur(t.exemption.amount)} exemption.`
        : t.gains || t.losses ? `Your sales ended ${formatEur(Math.abs(t.net))} in the red, so there is nothing to tax.` : 'You sold nothing, so there is nothing to tax.';
    return `
      <section class="year-hero">
        <div>
          <span class="summary-label">Tax on gains${span.partial ? ' so far' : ''}</span>
          <strong class="${due ? 'is-due' : ''}">${formatEurHtml(t.tax)}</strong>
          <span>${text}</span>
        </div>
      </section>`;
  }

  function perShareEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    return `€${formatNumber(Number(value), 2, 4)}`;
  }

  function yearSales(review, year) {
    return (review.books?.sales || []).filter((s) => s.year === year)
      .slice().sort((a, b) => a.date.localeCompare(b.date));
  }

  const csvButton = (kind) => `<button type="button" class="btn btn-outline btn-tiny" data-year-csv="${kind}">Download CSV</button>`;

  function yearProofHtml({ name, isin, note, figure, figureClass = '', figureNote, table, open = false }) {
    return `
      <details class="year-proof"${open ? ' open' : ''}>
        <summary>
          ${CHEVRON_SVG}
          <span><strong title="${escapeHtml(name)}">${escapeHtml(positionTitle(name))}</strong><small>${note}</small></span>
          <span class="year-proof-figure"><strong class="${figureClass}">${figure}</strong><small>${figureNote}</small></span>
        </summary>
        <div class="year-table">${isin ? `<p>${escapeHtml(isin)}</p>` : ''}${table}</div>
      </details>`;
  }

  const yearTable = (head, rows) => `
    <table>
      <thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((row) => `<tr>${row.map((cell, i) => `<td data-label="${head[i]}">${cell}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>`;

  function yearSalesHtml(year, review) {
    if (!isTaxedYear(year)) return '';
    const title = 'Your sales';
    if (!review.books) return review.error ? '' : yearWaiting(title);
    const sales = yearSales(review, year);
    if (!sales.length) return '';
    const byFund = new Map();
    for (const sale of sales) byFund.set(sale.key, [...(byFund.get(sale.key) || []), sale]);
    const sum = (list, key) => list.reduce((s, x) => s + (x[key] || 0), 0);
    const gain = sum(sales, 'gain_eur');
    const funds = [...byFund.values()].map((list) => {
      const rows = list.flatMap((sale) => sale.pieces.map((p) => [
        `${formatDay(sale.date)}<small>at ${formatPrice(sale.price, sale.currency)}</small>`,
        formatShares(p.qty),
        formatDay(p.acquired),
        `${formatEur(p.basis_eur)}<small>${perShareEur(p.qty ? p.basis_eur / p.qty : 0)} · ${escapeHtml(TAX_BASIS_LABELS[p.method] || p.method)}${p.method === 'historical' && p.gain_eur === 0 ? ', gain capped at €0' : ''}</small>`,
        formatEur(p.proceeds_eur),
        `<b class="${numberClass(p.gain_eur)}">${formatSignedEur(p.gain_eur)}</b>`,
      ]));
      const total = sum(list, 'gain_eur');
      return yearProofHtml({
        name: list[0].name,
        isin: list[0].isin,
        note: `${list.length} sale${list.length === 1 ? '' : 's'} · ${formatShareCount(sum(list, 'quantity'))}`,
        figure: formatSignedEur(total),
        figureClass: numberClass(total),
        figureNote: `sold for ${formatEur(sum(list, 'proceeds_eur'))}`,
        table: yearTable(['Sold', 'Shares', 'Bought', 'Tax basis', 'Sold for', 'Result'], rows),
      });
    }).join('');
    return `
      <section class="year-part">
        <h4>${title} <small>oldest shares first, before fees</small>${csvButton('sales')}</h4>
        <div class="year-proofs">
          ${funds}
          <div class="year-proof-total"><span>Sold for ${formatEur(sum(sales, 'proceeds_eur'))}, tax basis ${formatEur(sum(sales, 'basis_eur'))}</span><strong class="${numberClass(gain)}">${formatSignedEur(gain)}</strong></div>
        </div>
      </section>`;
  }

  function yearLotsHtml(span, review) {
    const books = review.books;
    if (!books?.positions?.length) return '';
    const photoYear = state.capitalGains && span.year === Number(state.capitalGains.rules.start.slice(0, 4)) - 1;
    const rows = books.positions.filter((p) => p.lots?.length).map((p) => {
      const photo = p.lots.some((lot) => lot.photo_per_share_eur != null);
      return yearProofHtml({
        name: p.name,
        isin: p.isin,
        note: `${formatShareCount(p.shares)} · ${p.lots.length} purchase${p.lots.length === 1 ? '' : 's'}`,
        figure: p.price_eur != null ? formatEur(p.shares * p.price_eur) : '—',
        figureNote: p.price_eur != null ? `${perShareEur(p.price_eur)} a share` : '',
        table: yearTable(['Bought', 'Shares', 'Paid a share', ...(photo ? ['On 31 Dec 2025'] : []), 'Paid'], p.lots.map((lot) => [
          formatDay(lot.acquired),
          formatShares(lot.qty),
          perShareEur(lot.cost_per_share_eur),
          ...(photo ? [lot.photo_per_share_eur != null ? perShareEur(lot.photo_per_share_eur) : '—'] : []),
          formatEur(lot.qty * lot.cost_per_share_eur),
        ])),
      });
    }).join('');
    return `
      <section class="year-part">
        <h4>${photoYear ? 'What you held on 31 Dec 2025' : span.partial ? 'What you still hold' : `What you held on 31 Dec ${span.year}`} <small>at DEGIRO</small>${csvButton('lots')}</h4>
        <div class="year-proofs">${rows}</div>
        ${photoYear ? '<p class="year-note">The capital gains tax starts from these values. Keep them: shares bought before 2026 count at this value or, until 2030, at their purchase price when that was higher.</p>' : ''}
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
  // usually has to look at for the return of this income year. One line
  // each; the why unfolds.
  function yearChecklistHtml(year) {
    const totals = isTaxedYear(year) ? taxTotals(year) : null;
    const due = totals?.tax > 0.005;
    const items = [
      {
        state: 'do', label: 'Do this', title: 'Mention your foreign account',
        text: 'DEGIRO holds your account abroad. Mention the foreign account in your return, and report it once to the National Bank’s Central Point of Contact if you have not yet.',
      },
      totals && {
        state: due ? 'do' : 'ok', label: due ? 'Do this' : 'Nothing to pay', title: due ? `Declare ${formatEur(totals.taxable)} of gains` : 'Capital gains',
        text: totals.net > 0.005
          ? `${formatEur(totals.net)} net gain realised in ${year}${due ? `, ${formatEur(totals.taxable)} above the exemption: about ${formatEur(totals.tax)} tax. Unless DEGIRO withheld the tax, the gain goes in your return. Your sales below are the detail behind it.` : ', within the exemption.'}`
          : `No net gain realised in ${year}, so no tax. An unused exemption can carry over to next year; check in your return how to claim it.`,
      },
      {
        state: 'check', label: 'Check', title: 'Did anything pay a dividend?',
        text: 'Accumulating funds pay none. If anything did pay a dividend, DEGIRO withholds no Belgian tax on it, so it goes in your return.',
      },
      {
        state: 'ok', label: 'Done for you', title: 'Stock exchange tax',
        text: 'DEGIRO pays the TOB for Belgian customers on every order.',
      },
    ].filter(Boolean);
    return `
      <section class="year-part">
        <h4>For your ${year + 1} return <small>a reminder, not tax advice</small></h4>
        <div class="year-todo">
          ${items.map((item) => `
            <details>
              <summary><i class="is-${item.state}">${item.state === 'ok' ? TICK_SVG : ''}</i><strong>${item.title}</strong><span class="is-${item.state}">${item.label}</span>${CHEVRON_SVG}</summary>
              <p>${item.text}</p>
            </details>`).join('')}
        </div>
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
      const tab = e.target.closest('[data-year-tab]');
      if (tab) {
        state.yearTab = tab.dataset.yearTab;
        $('year-body').querySelectorAll('[data-year-tab]').forEach((btn) => {
          btn.classList.toggle('active', btn === tab);
          btn.setAttribute('aria-pressed', String(btn === tab));
        });
        $('year-body').querySelectorAll('.year-side').forEach((side, i) => side.classList.toggle('is-off', (i === 1) !== (state.yearTab === 'tax')));
        syncSegIndicator(tab.parentElement);
        return;
      }
      const pick = e.target.closest('[data-year-review-year]');
      if (!pick) return;
      const year = Number(pick.dataset.yearReviewYear);
      if (year === state.yearReview?.year) return;
      state.yearReview = yearReviewFromHere(year) || { year, trades: null, snapshot: null, books: null, error: false };
      renderYearReview();
      const body = $('year-body').closest('.dialog-body');
      if (body) body.scrollTop = 0;
      loadYearReview(year);
    });
    document.addEventListener('click', (e) => {
      const open = e.target.closest('[data-open-year-review]');
      if (!open) return;
      openYearReview(Number(open.dataset.openYearReview) || state.taxYear || null, open.dataset.yearSide);
    });
  }
