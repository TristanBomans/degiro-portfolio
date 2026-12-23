  // ─── Capital gains tax ─────────────────────────────────────────────
  // The server walks every sale FIFO against its tax basis; the saldo, the
  // exemption and what-if sales are worked out here so they react instantly.
  // The page has two sides: Actual (what you sold and what it costs) and What
  // if, where you pull shares out of a position and watch the tax move.
  const TAX_ADJUST_KEY = 'taxAdjustments';
  const TAX_SIMS_KEY = 'taxSimulations';

  function readStored(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writeStored(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch { /* storage full or unavailable */ }
  }

  const TAX_BASIS_LABELS = {
    purchase: 'purchase price',
    photo: 'value on 31 Dec 2025',
    historical: 'higher purchase price',
    'no-photo': 'purchase price (no 31 Dec 2025 price)',
  };

  function currentTaxYear() {
    return new Date().getFullYear();
  }

  function taxYears() {
    const data = state.capitalGains;
    if (!data) return [];
    const first = Number(data.rules.start.slice(0, 4));
    const last = Math.max(currentTaxYear(), ...data.sales.map((s) => s.year));
    const years = [];
    for (let y = first; y <= last; y += 1) years.push(y);
    return years;
  }

  // Mirrors capitalGainPiece on the server for a what-if sale at `priceEur`.
  function taxPiece(lot, qty, priceEur, year) {
    const { rules } = state.capitalGains;
    const proceeds = qty * priceEur;
    const historical = qty * lot.cost_per_share_eur;
    const piece = { acquired: lot.acquired, qty, proceeds_eur: proceeds, historical_basis_eur: historical, photo_basis_eur: null };
    if (lot.acquired >= rules.start) return { ...piece, basis_eur: historical, method: 'purchase', gain_eur: proceeds - historical };
    if (lot.photo_per_share_eur == null) return { ...piece, basis_eur: historical, method: 'no-photo', gain_eur: proceeds - historical };
    const photo = qty * lot.photo_per_share_eur;
    piece.photo_basis_eur = photo;
    if (proceeds <= photo) return { ...piece, basis_eur: photo, method: 'photo', gain_eur: proceeds - photo };
    if (historical > photo && year <= rules.historicalUntilYear) {
      return { ...piece, basis_eur: historical, method: 'historical', gain_eur: Math.max(0, proceeds - historical) };
    }
    return { ...piece, basis_eur: photo, method: 'photo', gain_eur: proceeds - photo };
  }

  function taxPosition(key) {
    return state.capitalGains?.positions.find((p) => p.key === key) || null;
  }

  function wholeShares(position) {
    return !position.is_manual || Number.isInteger(position.shares);
  }

  // What-if sales run one after another over the open lots, oldest first.
  function simulateTaxSales(sims, year) {
    const lotsByKey = new Map();
    return sims.map((sim) => {
      const position = taxPosition(sim.key);
      if (!position || position.price_eur == null) return { ...sim, position, pieces: [], qty: 0, proceeds_eur: 0, basis_eur: 0, gain_eur: 0 };
      if (!lotsByKey.has(sim.key)) lotsByKey.set(sim.key, position.lots.map((lot) => ({ ...lot })));
      const lots = lotsByKey.get(sim.key);
      const pieces = [];
      let left = sim.qty;
      for (const lot of lots) {
        if (left <= 1e-8) break;
        if (lot.qty <= 1e-8) continue;
        const take = Math.min(lot.qty, left);
        pieces.push(taxPiece(lot, take, position.price_eur, year));
        lot.qty -= take;
        left -= take;
      }
      const sum = (k) => pieces.reduce((s, p) => s + p[k], 0);
      return { ...sim, position, pieces, qty: sim.qty - Math.max(0, left), proceeds_eur: sum('proceeds_eur'), basis_eur: sum('basis_eur'), gain_eur: sum('gain_eur') };
    });
  }

  function remainingLots(key, sims) {
    const position = taxPosition(key);
    if (!position) return [];
    const lots = position.lots.map((lot) => ({ ...lot }));
    for (const sim of sims.filter((s) => s.key === key)) {
      let left = sim.qty;
      for (const lot of lots) {
        if (left <= 1e-8) break;
        const take = Math.min(lot.qty, left);
        lot.qty -= take;
        left -= take;
      }
    }
    return lots.filter((lot) => lot.qty > 1e-8);
  }

  function realisedTaxResult(year) {
    const pieces = (state.capitalGains?.sales || []).filter((s) => s.year === year).flatMap((s) => s.pieces);
    return {
      gains: pieces.reduce((s, p) => s + Math.max(0, p.gain_eur), 0),
      losses: pieces.reduce((s, p) => s + Math.min(0, p.gain_eur), 0),
    };
  }

  // The same sales per fund: a hundred partial fills read as one line.
  function taxSalesByFund(year) {
    const funds = new Map();
    (state.capitalGains?.sales || []).forEach((sale, index) => {
      if (sale.year !== year) return;
      if (!funds.has(sale.key)) funds.set(sale.key, { key: sale.key, name: sale.name, gain: 0, proceeds: 0, quantity: 0, sales: [] });
      const fund = funds.get(sale.key);
      fund.gain += sale.gain_eur;
      fund.proceeds += sale.proceeds_eur;
      fund.quantity += sale.quantity;
      fund.sales.push({ sale, index });
    });
    return [...funds.values()].sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain));
  }

  function taxAdjustment(year) {
    return Number(readStored(TAX_ADJUST_KEY, {})[year]) || 0;
  }

  // €1,000 of an unused exemption carries over per year, up to €15,000 in total.
  function taxExemption(year) {
    const { rules } = state.capitalGains;
    let carry = 0;
    for (let y = Number(rules.start.slice(0, 4)); y < year; y += 1) {
      const exemption = rules.exemption + carry;
      const { gains, losses } = realisedTaxResult(y);
      const used = Math.min(exemption, Math.max(0, gains + losses + taxAdjustment(y)));
      carry = Math.min(rules.exemptionMax - rules.exemption, Math.min(exemption - used, carry + rules.exemptionCarryPerYear));
    }
    return { amount: rules.exemption + carry, carry };
  }

  function taxTotals(year, simulated = []) {
    const { rules } = state.capitalGains;
    const realised = realisedTaxResult(year);
    const simPieces = simulated.flatMap((s) => s.pieces);
    const gains = realised.gains + simPieces.reduce((s, p) => s + Math.max(0, p.gain_eur), 0);
    const losses = realised.losses + simPieces.reduce((s, p) => s + Math.min(0, p.gain_eur), 0);
    const adjustment = taxAdjustment(year);
    const net = gains + losses + adjustment;
    const exemption = taxExemption(year);
    const taxable = Math.max(0, net - exemption.amount);
    return {
      gains,
      losses,
      adjustment,
      net,
      exemption,
      exemptionLeft: Math.max(0, exemption.amount - net),
      taxable,
      tax: taxable * rules.rate,
    };
  }

  // Largest quantity of `key` that still keeps the year's tax at zero.
  function taxFreeQty(key, sims, year) {
    const position = taxPosition(key);
    if (!position || position.price_eur == null) return 0;
    const room = taxTotals(year, simulateTaxSales(sims, year)).exemptionLeft;
    let best = 0;
    let soldBefore = 0;
    let gainBefore = 0;
    for (const lot of remainingLots(key, sims)) {
      const slope = taxPiece(lot, 1, position.price_eur, year).gain_eur;
      const gainAll = gainBefore + slope * lot.qty;
      if (gainAll <= room + 1e-9) best = soldBefore + lot.qty;
      else if (slope > 0 && gainBefore <= room) best = soldBefore + (room - gainBefore) / slope;
      soldBefore += lot.qty;
      gainBefore = gainAll;
    }
    return wholeShares(position) ? Math.floor(best + 1e-9) : Math.floor(best * 1e4) / 1e4;
  }

  function roundSimQty(position, qty) {
    return wholeShares(position) ? Math.floor(qty + 1e-9) : Math.floor(qty * 1e4 + 1e-6) / 1e4;
  }

  // €860 · €9.6k · €60.3k
  function formatShortEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    const amount = Math.abs(value);
    if (amount < 1000) return `€${formatNumber(Math.round(amount), 0)}`;
    const [divisor, suffix] = amount >= 1e6 ? [1e6, 'M'] : [1e3, 'k'];
    return `€${formatNumber(amount / divisor, 0, 1)}${suffix}`;
  }

  function formatBasis(piece) {
    const perShare = piece.qty ? piece.basis_eur / piece.qty : 0;
    return `€${formatNumber(perShare, 2, 4)}`;
  }

  function taxPieceRow(piece, _index, pieces) {
    const capped = piece.method === 'historical' && piece.gain_eur === 0;
    const label = TAX_BASIS_LABELS[piece.method].replace(/^./, (c) => c.toUpperCase());
    return `
      <div class="settings-row settings-row-static tax-row">
        <span><strong>${formatShareCount(piece.qty)} · bought ${formatDay(piece.acquired)}</strong><small>Basis ${formatBasis(piece)} · ${escapeHtml(label)}${capped ? ', gain capped at €0' : ''}</small></span>
        ${pieces.length > 1 ? `<span class="tax-num ${numberClass(piece.gain_eur)}">${formatSignedEur(piece.gain_eur)}</span>` : '<span></span>'}
      </div>`;
  }

  function renderTaxRules() {
    const { rules } = state.capitalGains;
    const pct = Math.round(rules.rate * 100);
    $('tax-rules-list').innerHTML = [
      `${pct}% on the net result of sales from ${formatDay(rules.start)}. Unrealised gains are not taxed.`,
      `The first ${formatCompactEur(rules.exemption)} of net gains per person per year are exempt. An unused exemption adds up to ${formatCompactEur(rules.exemptionCarryPerYear)} to the next year, up to ${formatCompactEur(rules.exemptionMax)}.`,
      `Shares bought before ${formatDay(rules.start)} use their price on ${formatDay(rules.photoDate)} as purchase value. Until ${rules.historicalUntilYear} a higher original purchase price may be used instead; it can bring a gain down to €0 but never creates a loss.`,
      'Losses are offset against gains of the same year only; they do not carry over.',
      'Gross prices: fees and TOB do not lower the gain. Shares leave oldest first (FIFO).',
      'DEGIRO withholds nothing: a gain above the exemption is declared in your tax return.',
      'An estimate from the data in this app, not tax advice.',
    ].map((text) => `<li>${escapeHtml(text)}</li>`).join('');
  }

  function renderTaxSale(index) {
    const sale = state.capitalGains.sales[index];
    if (!sale) return;
    const positionKey = positionKeyForTax(sale.key);
    const openBtn = $('tax-sale-open');
    openBtn.hidden = !positionKey || (state.perfOverlayOpen && findHolding(state.selectedHoldingKey)
      && taxKeysOf(findHolding(state.selectedHoldingKey)).some((k) => k.key === sale.key));
    openBtn.dataset.key = positionKey || '';
    $('tax-sale-title').textContent = positionTitle(sale.name);
    $('tax-sale-body').innerHTML = `
      <div class="summary tax-sale-summary">
        <div class="summary-main">
          <div class="summary-label">${formatDay(sale.date)} · ${formatShareCount(sale.quantity)} @ ${formatPrice(sale.price, sale.currency)}</div>
          <div class="summary-value ${numberClass(sale.gain_eur)}">${formatSignedEur(sale.gain_eur)}</div>
        </div>
      </div>
      <div class="settings-group">
        <div class="settings-row settings-row-static tax-row"><span><strong>Sold for</strong><small>Gross, before fees</small></span><span class="tax-num">${formatEur(sale.proceeds_eur)}</span></div>
        <div class="settings-row settings-row-static tax-row"><span><strong>Tax basis</strong><small>Oldest shares first</small></span><span class="tax-num">−${formatEur(sale.basis_eur)}</span></div>
        <div class="settings-row settings-row-static tax-row is-total"><span><strong>Result</strong></span><span class="tax-num ${numberClass(sale.gain_eur)}">${formatSignedEur(sale.gain_eur)}</span></div>
      </div>
      <section class="settings-section">
        <div class="settings-kicker">Shares sold, by purchase</div>
        <div class="settings-group">${sale.pieces.map(taxPieceRow).join('')}</div>
      </section>`;
  }

  // ── The page ──

  // One sale per position; the oldest shares go first either way.
  function mergedSims(sims) {
    const byKey = new Map();
    for (const sim of sims) {
      if (sim?.key && sim.qty > 0) byKey.set(sim.key, (byKey.get(sim.key) || 0) + sim.qty);
    }
    return [...byKey].map(([key, qty]) => ({ key, qty }));
  }

  function simQty(key) {
    return state.taxSims.find((sim) => sim.key === key)?.qty || 0;
  }

  function simsWithout(key) {
    return state.taxSims.filter((sim) => sim.key !== key);
  }

  function taxMode() {
    return state.taxMode === 'what' && state.taxYear === currentTaxYear() ? 'what' : 'actual';
  }

  // Where you stand on the way to the first taxed euro: a loss lies left of
  // zero, everything past the exemption is taxed.
  function taxRulerHtml(id) {
    return `
      <div class="tax-ruler" id="${id}">
        <div class="tax-ruler-track" aria-hidden="true">
          <i class="tax-ruler-over"></i><i class="tax-ruler-fill"></i>
          <em class="is-zero"></em><em class="is-limit"></em>
          <b class="is-now"></b><b class="is-what"></b>
        </div>
        <div class="tax-ruler-marks"><span class="is-zero">€0</span><span class="is-limit"></span></div>
      </div>`;
  }

  function placeTaxRuler(id, now, what = null) {
    const el = $(id);
    if (!el) return;
    const limit = now.exemption.amount;
    const nets = [now.net, what?.net ?? now.net];
    const low = Math.min(0, ...nets);
    const high = Math.max(limit * 1.15, Math.max(...nets) * 1.06);
    const from = low < 0 ? low - (high - low) * 0.04 : 0;
    const at = (value) => `${((value - from) / (high - from)) * 100}%`;
    const shown = what || now;
    const set = (name, value) => el.style.setProperty(name, value);
    set('--zero', at(0));
    set('--limit', at(limit));
    set('--now', at(now.net));
    set('--what', at(shown.net));
    set('--limit-n', parseFloat(at(limit)));
    set('--what-n', parseFloat(at(shown.net)));
    set('--fill-from', at(Math.min(0, shown.net)));
    set('--fill-to', at(Math.max(0, Math.min(shown.net, limit))));
    el.classList.toggle('is-loss', shown.net < 0);
    el.classList.toggle('is-over', shown.net > limit);
    el.classList.toggle('has-what', Boolean(what));
    el.classList.toggle('is-far', parseFloat(at(now.net)) > 60);
    el.querySelector('.tax-ruler-marks .is-limit').textContent = `tax starts at ${formatCompactEur(limit)}`;
  }

  function renderTax() {
    const page = $('tax-page');
    if (!page) return;
    if (!state.capitalGains) {
      page.innerHTML = '<div class="panel"><div class="panel-body"><div class="muted-empty">Capital gains appear once transactions are imported.</div></div></div>';
      return;
    }
    // Under your finger or while you type nothing is drawn again; it follows
    // when you let go.
    const typing = page.contains(document.activeElement) && document.activeElement.type === 'text';
    if (state.taxPulling || typing) {
      state.taxStale = true;
      return;
    }
    const years = taxYears();
    if (!years.includes(state.taxYear)) state.taxYear = years.includes(currentTaxYear()) ? currentTaxYear() : years[years.length - 1];
    state.taxSims = mergedSims(state.taxSims)
      .map((sim) => ({ key: sim.key, qty: Math.min(sim.qty, taxPosition(sim.key)?.price_eur == null ? 0 : taxHeld(sim.key)) }))
      .filter((sim) => sim.qty > 0);
    const mode = taxMode();
    const canSell = state.taxYear === currentTaxYear();
    // The switches stay in place, so their pill can slide.
    if (!$('tax-body')) page.innerHTML = '<div class="tax-top" id="tax-top"></div><div id="tax-body"></div>';
    const top = $('tax-top');
    setHtml(top, `
      <div class="seg" id="tax-mode" role="group" aria-label="Show">
        <button type="button" data-tax-mode="actual">Actual</button>
        <button type="button" data-tax-mode="what">What if</button>
      </div>
      <p id="tax-lead"></p>
      ${years.length > 1 ? `<div class="seg seg-compact" id="tax-year" role="group" aria-label="Tax year">${years.map((y) => `<button type="button" data-tax-year="${y}">${y}</button>`).join('')}</div>` : ''}`);
    top.querySelectorAll('[data-tax-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.taxMode === mode);
      btn.disabled = btn.dataset.taxMode === 'what' && !canSell;
    });
    top.querySelectorAll('[data-tax-year]').forEach((btn) => btn.classList.toggle('active', Number(btn.dataset.taxYear) === state.taxYear));
    top.querySelectorAll('.seg').forEach(syncSegIndicator);
    $('tax-lead').textContent = mode === 'what'
      ? 'Pull shares out of a position and see the tax before you sell. Nothing here is a real order.'
      : 'You pay tax on gains you cashed in, and only above the exemption.';
    $('tax-body').innerHTML = mode === 'what' ? taxWhatHtml() : taxActualHtml(state.taxYear);
    renderTaxRules();
    if (mode === 'what') updateTaxWhat();
    else updateTaxActual();
  }

  // ── Actual ──

  function taxActualHtml(year) {
    const row = (attrs, icon, title, text) => `
      <button class="settings-row" type="button" ${attrs}>${planIcon(icon)}<span><strong>${title}</strong><small>${text}</small></span>${PLAN_CHEVRON}</button>`;
    const warnings = (state.capitalGains.warnings || []).map((w) => `<p class="tax-warning">${escapeHtml(w)}</p>`).join('');
    return `
      <div class="panel">
        <div class="panel-body">
          <div id="tax-hero"></div>
          ${taxRulerHtml('tax-ruler')}
        </div>
      </div>
      <div class="tax-columns">
        <div class="panel">
          <div class="panel-header"><div><div class="panel-kicker">Where the result comes from</div><h2>Sold in ${year}</h2></div></div>
          <div class="panel-body tax-funds">${warnings}${taxFundsHtml(year)}</div>
        </div>
        <div>
          <div class="panel">
            <div class="panel-header"><div><div class="panel-kicker">From result to tax</div><h2>The sum</h2></div></div>
            <div class="tax-sum">
              <div><span>Result of your sales</span><b id="tax-sum-sales"></b></div>
              <label><span>Result at other brokers<small>A loss with a minus</small></span><span class="tax-adjust-field"><em>€</em><input id="tax-adjust" type="text" inputmode="text" autocomplete="off" placeholder="0" value="${taxAdjustment(year) || ''}" aria-label="Realised result at other brokers"></span></label>
              <div><span>Exemption<small id="tax-sum-carry"></small></span><b id="tax-sum-exemption"></b></div>
              <div class="is-total"><span>Taxed</span><b id="tax-sum-taxable"></b></div>
              <div class="is-total"><span>Tax, ${Math.round(state.capitalGains.rules.rate * 100)}%</span><b id="tax-sum-tax"></b></div>
            </div>
          </div>
          <div class="panel tax-links">
            ${row(`data-open-year-review="${year}" data-year-side="tax"`, '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>', 'For your tax return', `Every sale of ${year}, to print or export`)}
            ${row('data-tax-rules', '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>', 'The rules', 'What counts, what does not')}
          </div>
        </div>
      </div>`;
  }

  function taxFundsHtml(year) {
    const funds = taxSalesByFund(year);
    if (!funds.length) {
      return `<div class="muted-empty">You sold nothing in ${year}, so there is nothing to tax. Gains you have not cashed in do not count.</div>`;
    }
    const largest = Math.max(...funds.map((f) => Math.abs(f.gain)), 1);
    return funds.map((fund) => {
      const one = fund.sales.length === 1;
      const open = state.taxOpenFunds?.has(fund.key);
      return `
        <div class="tax-fund${open ? ' is-open' : ''}">
          <button type="button" ${one ? `data-tax-sale="${fund.sales[0].index}"` : `data-tax-fund="${escapeHtml(fund.key)}" aria-expanded="${Boolean(open)}"`}>
            <span class="tax-fund-top"><strong title="${escapeHtml(fund.name)}">${escapeHtml(positionTitle(fund.name))}</strong><b class="${numberClass(fund.gain)}">${formatSignedEur(fund.gain)}</b></span>
            <span class="tax-fund-bar" aria-hidden="true"><i class="${fund.gain < 0 ? 'is-loss' : ''}" style="width:${(Math.abs(fund.gain) / largest) * 100}%"></i></span>
            <span class="tax-fund-meta"><small>${formatShareCount(fund.quantity)} for ${formatEur(fund.proceeds)}</small><small>${one ? formatDay(fund.sales[0].sale.date) : `${fund.sales.length} sales`}${CHEVRON_SVG}</small></span>
          </button>
          ${open && !one ? `<div class="tax-fund-sales">${fund.sales.map(({ sale, index }) => `
            <button type="button" data-tax-sale="${index}"><span>${formatDay(sale.date)}</span><span>${formatShareCount(sale.quantity)}</span><b class="${numberClass(sale.gain_eur)}">${formatSignedEur(sale.gain_eur)}</b></button>`).join('')}</div>` : ''}
        </div>`;
    }).join('');
  }

  // What the year comes down to: the hero, the ruler and the sum.
  function updateTaxActual() {
    const year = state.taxYear;
    const { rules } = state.capitalGains;
    const t = taxTotals(year);
    const due = t.tax > 0.005;
    const running = year === currentTaxYear();
    // What the next year gets of the exemption left unused in this one.
    const unused = Math.max(0, t.exemption.amount - Math.max(0, t.net));
    const moves = Math.max(0, Math.min(rules.exemptionMax - rules.exemption, unused, t.exemption.carry + rules.exemptionCarryPerYear));
    const item = (label, value, cls = '') => `
      <span class="summary-item">
        <span class="summary-item-label">${label}</span>
        <span class="summary-item-figures"><span class="summary-item-value ${cls}">${value}</span></span>
      </span>`;
    $('tax-hero').innerHTML = `
      <div class="summary">
        <div class="summary-main">
          <div class="summary-label">Tax ${running ? 'so far ' : ''}for ${year}</div>
          <div class="summary-value">${formatEurHtml(t.tax)}</div>
          <div class="summary-change">${due
            ? `<span class="tax-status is-due">To declare yourself</span><span class="summary-horizon">${formatEur(t.taxable)} is over the exemption</span>`
            : `<span class="tax-status">Nothing to pay</span>${running && moves > 0 ? `<span class="summary-horizon">${formatCompactEur(moves)} of the unused exemption moves to ${year + 1}</span>` : ''}`}</div>
        </div>
        <div class="summary-secondary tax-secondary">
          ${item('Result', formatNetHtml(t.net), numberClass(t.net))}
          ${item(running ? 'Still tax-free' : 'Left tax-free', formatEurHtml(t.exemptionLeft))}
        </div>
      </div>`;
    placeTaxRuler('tax-ruler', t);
    const sales = t.gains + t.losses;
    $('tax-sum-sales').textContent = formatSignedEur(sales);
    $('tax-sum-sales').className = numberClass(sales);
    $('tax-sum-exemption').textContent = `−${formatEur(t.exemption.amount)}`;
    $('tax-sum-carry').textContent = t.exemption.carry ? `${formatCompactEur(rules.exemption)} + ${formatCompactEur(t.exemption.carry)} from earlier years` : 'Per person, every year';
    $('tax-sum-taxable').textContent = formatEur(t.taxable);
    $('tax-sum-tax').textContent = formatEur(t.tax);
    $('tax-sum-tax').className = due ? 'is-due' : '';
    compactHeaders.tax = { value: t.tax, change: null };
    updateCompactHeader();
  }

  // ── What if ──

  function taxHeld(key) {
    const held = (taxPosition(key)?.lots || []).reduce((s, lot) => s + lot.qty, 0);
    return roundSimQty(taxPosition(key), held);
  }

  function taxWhatHtml() {
    const positions = state.capitalGains.positions
      .filter((p) => p.price_eur != null && taxHeld(p.key) > 0)
      .sort((a, b) => taxHeld(b.key) * b.price_eur - taxHeld(a.key) * a.price_eur);
    if (!positions.length) return '<div class="panel"><div class="panel-body"><div class="muted-empty">No open positions with a price, so nothing to try out.</div></div></div>';
    return `
      <div class="tax-what">
        <div class="panel tax-versus">
          <div class="panel-body">
            <div class="tax-sides">
              <div class="is-now"><span><i></i>Actual</span><strong id="versus-now"></strong><small id="versus-now-note"></small></div>
              <div class="is-what"><span><i></i>What if</span><strong id="versus-what"></strong><small id="versus-what-note"></small></div>
            </div>
            ${taxRulerHtml('versus-ruler')}
            <div class="tax-versus-rows" id="versus-rows"></div>
          </div>
        </div>
        <div class="panel tax-pull">
          <div class="panel-header">
            <div><div class="panel-kicker">Each block is one purchase, oldest first</div><h2>Pull to sell</h2></div>
            <button class="btn btn-ghost btn-tiny" id="tax-clear" type="button" data-tax-clear>Put everything back</button>
          </div>
          <div class="pull-key" aria-hidden="true"><span><i class="is-gain"></i>gain</span><span><i class="is-loss"></i>loss</span><span><i class="is-sold is-gain"></i><i class="is-sold is-loss"></i>pulled out</span><span class="is-free"><i></i>tax starts</span></div>
          ${positions.map(pullRowHtml).join('')}
        </div>
      </div>`;
  }

  function pullRowHtml(position) {
    const held = taxHeld(position.key);
    const year = state.taxYear;
    let before = 0;
    const total = position.lots.reduce((s, lot) => s + lot.qty, 0);
    const blocks = position.lots.map((lot) => {
      const gain = taxPiece(lot, lot.qty, position.price_eur, year).gain_eur;
      const width = (lot.qty / total) * 100;
      const html = `<span class="${gain < 0 ? 'is-loss' : 'is-gain'}" style="left:${(before / total) * 100}%;width:${width}%" data-from="${before}" data-qty="${lot.qty}" title="${formatDay(lot.acquired)} · ${formatShareCount(lot.qty)} · ${formatSignedEur(gain)}"><u></u><small><b>${formatDayAs(lot.acquired, { month: 'short', year: 'numeric' })}</b>${formatShortSignedEur(gain)}</small></span>`;
      before += lot.qty;
      return html;
    }).join('');
    const key = escapeHtml(position.key);
    const name = escapeHtml(positionTitle(position.name));
    return `
      <div class="pull-row" data-pull="${key}" id="pull-${key}">
        <div class="pull-head">
          ${positionAvatar(position.name)}
          <span class="pull-name"><strong title="${escapeHtml(position.name)}">${name}</strong><small>${formatShareCount(held)}${position.broker ? ` · ${escapeHtml(position.broker)}` : ''} · ${formatEur(held * position.price_eur)}</small></span>
          <span class="pull-result"></span>
        </div>
        <div class="pull-lots">
          <div class="pull-blocks" aria-hidden="true">${blocks}</div>
          <input type="range" min="0" max="${held}" step="${wholeShares(position) ? 1 : 'any'}" value="0" aria-label="Shares of ${name} to sell">
          <span class="pull-grip" aria-hidden="true"></span>
        </div>
        <div class="pull-foot">
          <label>Sell <input type="text" inputmode="decimal" autocomplete="off" aria-label="Number of shares of ${name} to sell"> of ${formatShares(held)}</label>
          <span class="pull-quick"></span>
        </div>
      </div>`;
  }

  // Everything a pull changes: its own row, both sides, and what the other
  // positions can still sell tax-free.
  function updateTaxWhat() {
    const year = state.taxYear;
    const now = taxTotals(year);
    const sims = simulateTaxSales(state.taxSims, year);
    const what = taxTotals(year, sims);
    const byKey = new Map(sims.map((sim) => [sim.key, sim]));
    const used = sims.length > 0;
    $('tax-page').querySelectorAll('[data-pull]').forEach((row) => updatePullRow(row, byKey.get(row.dataset.pull), year));

    const due = what.tax - now.tax > 0.005;
    const cash = sims.reduce((s, sim) => s + sim.proceeds_eur, 0);
    const gain = what.net - now.net;
    $('versus-now').innerHTML = formatEurHtml(now.tax);
    $('versus-what').innerHTML = formatEurHtml(what.tax);
    $('versus-what').className = due ? 'is-due' : '';
    const note = (t) => `tax on <b class="${numberClass(t.net)}">${formatSignedEur(t.net)}</b>`;
    $('versus-now-note').innerHTML = note(now);
    $('versus-what-note').innerHTML = note(what);
    placeTaxRuler('versus-ruler', now, used ? what : null);
    const line = (label, a, b, cls = '') => `<div class="${cls}"><span>${label}</span><span>${a}</span><b>${b}</b></div>`;
    $('versus-rows').innerHTML = [
      line('Still tax-free', formatEur(now.exemptionLeft), formatEur(what.exemptionLeft)),
      used ? line('You sell for', '', formatEur(cash), 'is-cash') : '',
      used ? line(gain < 0 ? 'Loss on it' : 'Gain on it', '', `<span class="${numberClass(gain)}">${formatSignedEur(gain)}</span>`) : '',
      used ? line('Left after tax', '', formatEur(cash - (what.tax - now.tax)), 'is-total') : '',
      used ? '' : '<p>Grab a handle and pull it to the right.</p>',
    ].join('');
    $('tax-clear').hidden = !used;
  }

  function updatePullRow(row, sim, year) {
    const { pull: key } = row.dataset;
    const position = taxPosition(key);
    const held = taxHeld(key);
    const qty = sim?.qty || 0;
    const [range] = row.querySelectorAll('input[type="range"]');
    const field = row.querySelector('.pull-foot input');
    const lots = row.querySelector('.pull-lots');
    if (Math.abs(Number(range.value) - qty) > 1e-8) range.value = String(qty);
    range.setAttribute('aria-valuetext', formatShareCount(qty));
    field.readOnly = state.hideAmounts;
    if (document.activeElement !== field || state.hideAmounts) field.value = formatShares(qty);
    lots.style.setProperty('--at', String(held ? qty / held : 0));
    row.classList.toggle('is-used', qty > 0);
    row.querySelectorAll('.pull-blocks > span').forEach((block) => {
      const out = Math.max(0, Math.min(1, (qty - Number(block.dataset.from)) / Number(block.dataset.qty)));
      block.style.setProperty('--out', String(out));
      block.classList.toggle('is-out', out > 0.999);
      block.classList.toggle('is-lit', out > 0.4);
    });

    const all = simulateTaxSales([{ key, qty: held }], year)[0];
    const others = simsWithout(key);
    const free = Math.min(held, taxFreeQty(key, others, year));
    row.querySelector('.pull-result').innerHTML = qty > 0
      ? `<strong class="${numberClass(sim.gain_eur)}">${formatSignedEur(sim.gain_eur)}</strong><small>for ${formatEur(sim.proceeds_eur)}</small>`
      : `<strong class="is-quiet">${formatSignedEur(all.gain_eur)}</strong><small>if you sell all</small>`;
    const quick = [
      ['Half', roundSimQty(position, held / 2)],
      ...(free > 0 && free < held ? [['Most without tax', free]] : []),
      ['All', held],
    ].filter(([, n]) => n > 0);
    const html = quick.map(([label, n]) => `<button type="button" class="${Math.abs(n - qty) < 1e-8 ? 'active' : ''}" data-pull-to="${n}">${label}</button>`).join('')
      + (qty > 0 ? '<button type="button" data-pull-to="0">None</button>' : '');
    setHtml(row.querySelector('.pull-quick'), html);
    lots.style.setProperty('--free', String(held ? free / held : 1));
    lots.classList.toggle('has-free', free > 0 && free < held);
  }

  function setPull(key, qty) {
    const position = taxPosition(key);
    if (!position) return;
    const next = Math.max(0, Math.min(taxHeld(key), roundSimQty(position, qty)));
    const others = simsWithout(key);
    const free = taxFreeQty(key, others, state.taxYear);
    if ((simQty(key) <= free) !== (next <= free)) navigator.vibrate?.(8);
    // In place, so the other positions keep their order.
    const at = state.taxSims.findIndex((sim) => sim.key === key);
    if (at < 0) state.taxSims.push({ key, qty: next });
    else state.taxSims[at] = { key, qty: next };
    state.taxSims = state.taxSims.filter((sim) => sim.qty > 0);
    writeStored(TAX_SIMS_KEY, state.taxSims);
    updateTaxWhat();
  }

  function setTaxMode(mode) {
    state.taxMode = mode;
    renderTax();
  }

  // From a position: What if, at that position.
  function openTaxWhatIf(key) {
    if (!taxPosition(key)) return;
    state.taxYear = currentTaxYear();
    state.taxMode = 'what';
    setView('tax');
    renderTax();
    requestAnimationFrame(() => {
      const row = $(`pull-${key}`);
      row?.scrollIntoView({ block: 'center' });
      row?.classList.add('is-target');
      row?.querySelector('input[type="range"]')?.focus({ preventScroll: true });
    });
  }

  const TAX_OVERLAYS = ['tax-calc-overlay', 'tax-sale-overlay', 'flows-overlay', 'movers-overlay', 'year-overlay', 'mix-overlay', 'buys-overlay', 'sync-overlay'];

  function bindTaxEvents() {
    const stored = readStored(TAX_SIMS_KEY, []);
    state.taxSims = Array.isArray(stored) ? mergedSims(stored) : [];

    TAX_OVERLAYS.forEach((id) => $(id).addEventListener('click', (e) => {
      if (e.target === $(id) || e.target.closest('[data-close-tax]')) closeOverlay(id);
    }));
    $('tax-sale-open').addEventListener('click', () => {
      const key = $('tax-sale-open').dataset.key;
      closeOverlay('tax-sale-overlay');
      if (key) openHoldingPerformance(key, $('tax-sale-open'));
    });

    const page = $('tax-page');
    page.addEventListener('click', (e) => {
      const hit = (selector) => e.target.closest(selector);
      const mode = hit('[data-tax-mode]');
      if (mode) return setTaxMode(mode.dataset.taxMode);
      const year = hit('[data-tax-year]');
      if (year) {
        state.taxYear = Number(year.dataset.taxYear);
        return renderTax();
      }
      const sale = hit('[data-tax-sale]');
      if (sale) {
        renderTaxSale(Number(sale.dataset.taxSale));
        return openOverlay('tax-sale-overlay');
      }
      const fund = hit('[data-tax-fund]');
      if (fund) {
        const open = state.taxOpenFunds ||= new Set();
        if (!open.delete(fund.dataset.taxFund)) open.add(fund.dataset.taxFund);
        return renderTax();
      }
      if (hit('[data-tax-rules]')) return openOverlay('tax-calc-overlay');
      const to = hit('[data-pull-to]');
      if (to) return setPull(to.closest('[data-pull]').dataset.pull, Number(to.dataset.pullTo));
      if (hit('[data-tax-clear]')) {
        state.taxSims = [];
        writeStored(TAX_SIMS_KEY, []);
        updateTaxWhat();
      }
      return undefined;
    });
    page.addEventListener('input', (e) => {
      if (e.target.id === 'tax-adjust') {
        const all = readStored(TAX_ADJUST_KEY, {});
        const value = Number(e.target.value.replace(',', '.').replace('−', '-'));
        if (value) all[state.taxYear] = value;
        else delete all[state.taxYear];
        writeStored(TAX_ADJUST_KEY, all);
        updateTaxActual();
        return;
      }
      const row = e.target.closest('[data-pull]');
      if (!row) return;
      if (e.target.type === 'range') setPull(row.dataset.pull, Number(e.target.value));
      else if (!state.hideAmounts) setPull(row.dataset.pull, Number(e.target.value.replace(',', '.')) || 0);
    });
    page.addEventListener('focusout', (e) => {
      if (e.target.type !== 'text') return;
      setTimeout(() => {
        if (state.taxStale) drawStale();
        else if (taxMode() === 'what' && $('versus-now')) updateTaxWhat();
      });
    });
    const drawStale = () => {
      state.taxStale = false;
      renderTax();
    };
    page.addEventListener('pointerdown', (e) => {
      if (e.target.matches('.pull-lots input')) state.taxPulling = true;
    });
    const letGo = () => {
      if (!state.taxPulling) return;
      state.taxPulling = false;
      if (state.taxStale) setTimeout(drawStale);
    };
    document.addEventListener('pointerup', letGo, true);
    document.addEventListener('pointercancel', letGo, true);
  }
