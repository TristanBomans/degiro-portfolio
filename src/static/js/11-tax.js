  // ─── Capital gains tax ─────────────────────────────────────────────
  // The server walks every sale FIFO against its tax basis; the saldo, the
  // exemption and what-if sales are worked out here so they react instantly.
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

  function taxAvailable(key, sims = state.taxSims) {
    return remainingLots(key, sims).reduce((s, lot) => s + lot.qty, 0);
  }

  function roundSimQty(position, qty) {
    return wholeShares(position) ? Math.floor(qty + 1e-9) : Math.floor(qty * 1e4 + 1e-6) / 1e4;
  }

  function draftTaxSim() {
    const position = taxPosition(state.taxSimKey);
    if (!position || position.price_eur == null) return null;
    const qty = Math.min(state.taxDraftQty || 0, taxAvailable(position.key));
    return qty > 0 ? { key: position.key, qty } : null;
  }

  // €860 · €9.6k · €60.3k
  function formatShortEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    const amount = Math.abs(value);
    if (amount < 1000) return `€${Math.round(amount).toLocaleString('en-US')}`;
    const [divisor, suffix] = amount >= 1e6 ? [1e6, 'M'] : [1e3, 'k'];
    return `€${(amount / divisor).toLocaleString('en-US', { maximumFractionDigits: 1 })}${suffix}`;
  }

  function formatBasis(piece) {
    const perShare = piece.qty ? piece.basis_eur / piece.qty : 0;
    return `€${perShare.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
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

  function renderTaxYearButtons(years) {
    const seg = $('tax-year');
    seg.hidden = years.length < 2;
    seg.innerHTML = years.map((y) => `<button type="button" data-tax-year="${y}" class="${y === state.taxYear ? 'active' : ''}">${y}</button>`).join('');
    syncSegIndicator(seg);
  }

  function renderTaxSummary(year, realised, withPlan, hasPlan) {
    const { rules } = state.capitalGains;
    const shown = hasPlan ? withPlan : realised;
    const exemption = shown.exemption.amount;
    const share = (value) => Math.min(100, Math.max(0, (value / exemption) * 100));
    const real = share(Math.max(0, realised.net));
    const planned = Math.max(0, share(Math.max(0, withPlan.net)) - real);
    const due = shown.tax > 0.005;
    const status = due
      ? `<span class="tax-status is-due">${formatEur(shown.tax)} tax</span><span class="summary-horizon">on ${formatEur(shown.taxable)} over the exemption</span>`
      : `<span class="tax-status">No tax due</span><span class="summary-horizon">${formatEur(shown.exemptionLeft)} tax-free left</span>`;
    const item = (label, value, cls = '') => `
      <span class="summary-item">
        <span class="summary-item-label">${label}</span>
        <span class="summary-item-figures"><span class="summary-item-value ${cls}">${formatNetHtml(value)}</span></span>
      </span>`;
    $('tax-summary').innerHTML = `
      <div class="summary">
        <div class="summary-main">
          <div class="summary-label">Net result ${year}${hasPlan ? ' · with plan' : ''}</div>
          <div class="summary-value${shown.net < 0 ? ' negative' : ''}" data-num="tax-net" data-format="netHtml" data-value="${shown.net}">${formatNetHtml(shown.net)}</div>
          <div class="summary-change">${status}</div>
        </div>
        <div class="summary-secondary tax-secondary">
          ${item('Realised', realised.net, numberClass(realised.net))}
          ${item(`Tax ${Math.round(rules.rate * 100)}%`, shown.tax)}
        </div>
        <div class="tax-meter${due ? ' is-over' : ''}" role="img" aria-label="${Math.round(share(Math.max(0, shown.net)))}% of the exemption used">
          <span class="tax-meter-real" style="width:${real}%"></span>
          <span class="tax-meter-plan" style="left:${real}%;width:${hasPlan ? planned : 0}%"></span>
        </div>
        <div class="tax-meter-scale"><span>Exemption used</span><span>${formatEur(Math.min(exemption, Math.max(0, shown.net)))} of ${formatCompactEur(exemption)}</span></div>
      </div>`;
    compactHeaders.tax = { value: shown.net, change: null, signed: true };
  }

  function renderTaxBreakdown(realised, withPlan, hasPlan) {
    const { rules } = state.capitalGains;
    const shown = hasPlan ? withPlan : realised;
    const money = (value, signed) => (signed ? formatSignedEur(value) : formatEur(value));
    const row = (label, value, before, { signed = true, sign = '', note = '', cls = '' } = {}) => {
      const changed = hasPlan && Math.abs(value - before) > 0.005;
      return `
        <div class="settings-row settings-row-static tax-row ${cls}">
          <span><strong>${label}</strong>${note ? `<small>${note}</small>` : ''}</span>
          <span class="tax-row-value">
            <span class="tax-num ${signed ? numberClass(value) : ''}">${sign}${money(value, signed)}</span>
            ${changed ? `<small>was ${sign}${money(before, signed)}</small>` : ''}
          </span>
        </div>`;
    };
    const carry = shown.exemption.carry;
    $('tax-breakdown').innerHTML = `
      ${row('Gains on sales', shown.gains, realised.gains)}
      ${row('Losses on sales', shown.losses, realised.losses, { note: 'Offset against gains of the same year' })}
      ${shown.adjustment ? row('Other brokers', shown.adjustment, realised.adjustment) : ''}
      ${row('Net result', shown.net, realised.net, { cls: 'is-total' })}
      ${row('Exemption', shown.exemption.amount, realised.exemption.amount, { signed: false, sign: '−', note: carry ? `${formatCompactEur(rules.exemption)} + ${formatCompactEur(carry)} carried over` : 'Per person, per year' })}
      ${row('Taxable', shown.taxable, realised.taxable, { signed: false })}
      ${row(`Tax at ${Math.round(rules.rate * 100)}%`, shown.tax, realised.tax, { signed: false, cls: `is-total${shown.tax > 0.005 ? ' is-due' : ''}` })}`;
  }

  function taxListRow({ name, meta, value, valueCls = '', sub = '', attrs = '', trailing = '', cls = '' }) {
    return `
      <div class="tax-list-row ${cls}" ${attrs}>
        <div class="with-avatar">
          ${positionAvatar(name)}
          <div class="with-avatar-text">
            <div class="holding-name" title="${escapeHtml(name)}">${escapeHtml(positionTitle(name))}</div>
            <div class="holding-meta">${meta}</div>
          </div>
        </div>
        <div class="tax-list-value">
          <div class="value-main tax-num ${valueCls}">${value}</div>
          ${sub ? `<span class="holding-shares">${sub}</span>` : ''}
        </div>
        ${trailing}
      </div>`;
  }

  function renderTaxSales(year) {
    const sales = state.capitalGains.sales.filter((s) => s.year === year);
    $('tax-sales-title').textContent = `Sales in ${year}`;
    const warnings = (state.capitalGains.warnings || []).map((w) => `<p class="tax-warning">${escapeHtml(w)}</p>`).join('');
    $('tax-sales').innerHTML = warnings + (sales.length
      ? sales.map((sale) => taxListRow({
        name: sale.name,
        meta: `${formatDay(sale.date)} · ${formatShareCount(sale.quantity)}`,
        value: formatSignedEur(sale.gain_eur),
        valueCls: numberClass(sale.gain_eur),
        sub: `sold ${formatShortEur(sale.proceeds_eur)}`,
        attrs: `data-tax-sale="${state.capitalGains.sales.indexOf(sale)}" role="button" tabindex="0"`,
        cls: 'is-clickable',
      })).join('')
      : `<div class="muted-empty">No DEGIRO sales in ${year}.</div>`);
  }

  function renderTaxPlan() {
    const isCurrent = state.taxYear === currentTaxYear();
    const simulated = isCurrent ? simulateTaxSales(state.taxSims, state.taxYear) : [];
    $('tax-plan-panel').hidden = !simulated.length;
    $('tax-plan').innerHTML = simulated.map((sim, i) => taxListRow({
      name: sim.position?.name || sim.key,
      meta: `Sell ${formatShareCount(sim.qty)} · ${formatShortEur(sim.proceeds_eur)}`,
      value: formatSignedEur(sim.gain_eur),
      valueCls: numberClass(sim.gain_eur),
      cls: i === state.taxPlanEnter ? 'is-entering' : '',
      attrs: `data-tax-plan-row="${i}"`,
      trailing: `<button class="btn btn-ghost btn-icon tax-plan-remove" type="button" data-tax-sim-remove="${i}" aria-label="Remove from plan">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>`,
    })).join('');
    state.taxPlanEnter = -1;
    $('tax-open-sim').hidden = !isCurrent;
    $('tax-open-sim-meta').textContent = simulated.length
      ? `${simulated.length} planned ${simulated.length === 1 ? 'sale' : 'sales'} · add another`
      : 'See the tax before you sell';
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

  // ── Simulate flow: pick a position, then an amount. ──
  function renderTaxPositions() {
    const year = state.taxYear;
    const positions = state.capitalGains.positions.filter((p) => p.price_eur != null);
    $('tax-sim-positions').innerHTML = positions.length ? positions.map((p) => {
      const left = taxAvailable(p.key);
      const free = left > 1e-8 ? Math.min(left, taxFreeQty(p.key, state.taxSims, year)) : 0;
      const hint = left <= 1e-8 ? 'All in your plan'
        : free >= left - 1e-8 ? 'All tax-free' : `${formatShares(free)} tax-free`;
      return `
        <button class="settings-row tax-pick-row" type="button" data-tax-key="${p.key}"${left <= 1e-8 ? ' disabled' : ''}>
          ${positionAvatar(p.name)}
          <span><strong>${escapeHtml(positionTitle(p.name))}</strong><small>${formatShares(roundSimQty(p, left))} shares · ${formatShortEur(left * p.price_eur)}${p.broker ? ` · ${escapeHtml(p.broker)}` : ''}</small></span>
          <span class="tax-pick-hint${free > 0 ? ' is-free' : ''}">${hint}</span>
        </button>`;
    }).join('') : '<div class="muted-empty">No open positions with a price.</div>';
  }

  function showTaxStep(step, { back = false } = {}) {
    const pick = step === 'pick';
    const target = $(pick ? 'tax-step-pick' : 'tax-step-amount');
    $('tax-step-pick').hidden = !pick;
    $('tax-step-amount').hidden = pick;
    $('tax-sim-back').hidden = pick;
    const position = taxPosition(state.taxSimKey);
    $('tax-sim-title').textContent = pick || !position ? 'Simulate a sale' : positionTitle(position.name);
    const body = target.closest('.dialog-body');
    if (body) body.scrollTop = 0;
    target.classList.remove('step-in-forward', 'step-in-back');
    void target.offsetWidth;
    target.classList.add(back ? 'step-in-back' : 'step-in-forward');
    if (!pick) {
      requestAnimationFrame(() => syncSegIndicator($('tax-sim-mode')));
      updateTaxSim();
    }
  }

  function openTaxSim() {
    if (!state.capitalGains) return;
    state.taxDraftQty = 0;
    $('tax-sim-amount').value = '';
    renderTaxPositions();
    showTaxStep('pick');
    openOverlay('tax-sim-overlay');
  }

  function syncTaxAmountInput() {
    const position = taxPosition(state.taxSimKey);
    const eur = state.taxSimMode === 'eur';
    $('tax-qty-prefix').hidden = !eur;
    $('tax-qty-unit').textContent = eur ? '' : (Math.abs(state.taxDraftQty - 1) < 1e-8 ? 'share' : 'shares');
    const input = $('tax-sim-amount');
    if (document.activeElement !== input) {
      if (!state.taxDraftQty || !position) input.value = '';
      else input.value = eur ? (state.taxDraftQty * position.price_eur).toFixed(2) : String(state.taxDraftQty);
    }
    input.style.width = `${Math.max(1, (input.value || input.placeholder).length) + 0.4}ch`;
    $('tax-sim-mode').querySelectorAll('[data-sim-mode]').forEach((btn) => btn.classList.toggle('active', btn.dataset.simMode === state.taxSimMode));
    syncSegIndicator($('tax-sim-mode'));
  }

  function updateTaxSim({ instant = false } = {}) {
    const year = state.taxYear;
    const position = taxPosition(state.taxSimKey);
    if (!position) return;
    const available = taxAvailable(position.key);
    const max = wholeShares(position) ? Math.floor(available + 1e-9) : available;
    const freeQty = Math.min(max, taxFreeQty(position.key, state.taxSims, year));
    state.taxFreeQty = freeQty;
    const range = $('tax-sim-range');
    range.max = String(max || 1);
    range.step = wholeShares(position) ? '1' : 'any';
    if (Number(range.value) !== state.taxDraftQty) range.value = String(state.taxDraftQty);
    const pct = (q) => (max > 0 ? Math.min(100, (q / max) * 100) : 0);
    const slider = $('tax-slider');
    slider.style.setProperty('--fill', `${pct(state.taxDraftQty)}%`);
    slider.style.setProperty('--free', `${pct(freeQty)}%`);
    slider.style.setProperty('--split', `${state.taxDraftQty > 0 ? Math.min(100, (freeQty / state.taxDraftQty) * 100) : 100}%`);
    slider.classList.toggle('is-over', state.taxDraftQty > freeQty + 1e-9);
    $('tax-slider-mark').hidden = !(freeQty > 0 && freeQty < max);
    $('tax-slider-max').textContent = formatShares(max);
    $('tax-slider-free-label').textContent = freeQty >= max - 1e-9 ? 'All tax-free' : freeQty > 0 ? `Tax-free up to ${formatShares(freeQty)}` : 'No tax-free room left';

    const quick = [
      ['25%', roundSimQty(position, max * 0.25)],
      ['50%', roundSimQty(position, max * 0.5)],
      ...(freeQty > 0 && freeQty < max ? [['Tax-free', freeQty]] : []),
      ['All', max],
    ];
    $('tax-quick').innerHTML = quick.map(([label, qty]) => `<button type="button" data-tax-qty="${qty}" class="${qty > 0 && Math.abs(qty - state.taxDraftQty) < 1e-8 ? 'active' : ''}">${label}</button>`).join('');
    syncSegIndicator($('tax-quick'));

    const draft = draftTaxSim();
    const before = taxTotals(year, simulateTaxSales(state.taxSims, year));
    const simulated = draft ? simulateTaxSales([...state.taxSims, draft], year) : [];
    const sim = simulated[simulated.length - 1];
    const after = draft ? taxTotals(year, simulated) : before;
    const due = after.tax - before.tax > 0.005;
    const row = (label, value, note = '') => `<div class="settings-row settings-row-static tax-row"><span><strong>${label}</strong>${note ? `<small>${note}</small>` : ''}</span>${value}</div>`;
    $('tax-sim-result').innerHTML = [
      row('Proceeds', `<span class="tax-num" data-num="tax-sim-proceeds" data-format="eur" data-value="${sim?.proceeds_eur || 0}">${formatEur(sim?.proceeds_eur || 0)}</span>`, `@ ${formatPrice(position.price_eur, 'EUR')}`),
      row('Capital gain', `<span class="tax-num ${numberClass(sim?.gain_eur || 0)}" data-num="tax-sim-gain" data-format="signedEur" data-value="${sim?.gain_eur || 0}">${formatSignedEur(sim?.gain_eur || 0)}</span>`),
      row('Tax this year', `<span class="tax-num tax-before-after">${draft && due ? `<s>${formatEur(before.tax)}</s>` : ''}<span class="${due ? 'tax-status is-due' : ''}" data-num="tax-sim-tax" data-format="eur" data-value="${after.tax}">${formatEur(after.tax)}</span></span>`, draft ? (due ? `+${formatEur(after.tax - before.tax)} from this sale` : `${formatEur(after.exemptionLeft)} tax-free left after`) : `${formatEur(before.exemptionLeft)} tax-free left`),
    ].join('');
    const lots = sim?.pieces || [];
    $('tax-sim-basis').textContent = lots.length
      ? `Basis ${lots.map((p) => `${formatBasis(p)} (${TAX_BASIS_LABELS[p.method]}) for ${formatShareCount(p.qty)} bought ${formatDay(p.acquired)}`).join('; ')}.`
      : '';
    $('tax-sim-add').disabled = !draft;
    $('tax-sim-add').textContent = draft ? `Add to plan · ${formatShareCount(draft.qty)}` : 'Add to plan';
    syncTaxAmountInput();
    animateNumbers($('tax-sim-result'), { instant });
  }

  function setTaxDraftQty(qty, { from = '' } = {}) {
    const position = taxPosition(state.taxSimKey);
    if (!position) return;
    const max = taxAvailable(position.key);
    const next = Math.max(0, Math.min(max, roundSimQty(position, qty)));
    const crossed = (state.taxDraftQty <= state.taxFreeQty) !== (next <= state.taxFreeQty);
    state.taxDraftQty = next;
    if (from === 'range' && crossed) navigator.vibrate?.(8);
    updateTaxSim({ instant: from === 'range' || from === 'input' });
  }

  function updateTaxResults() {
    const data = state.capitalGains;
    if (!data) return;
    const year = state.taxYear;
    const plan = year === currentTaxYear() ? simulateTaxSales(state.taxSims, year) : [];
    const realised = taxTotals(year);
    const withPlan = taxTotals(year, plan);
    renderTaxSummary(year, realised, withPlan, plan.length > 0);
    renderTaxBreakdown(realised, withPlan, plan.length > 0);
    renderTaxPlan();
    animateNumbers($('tax-summary'));
    updateCompactHeader();
  }

  function renderTax() {
    const data = state.capitalGains;
    if (!data) {
      $('tax-summary').innerHTML = '<div class="muted-empty">Capital gains appear once transactions are imported.</div>';
      return;
    }
    const years = taxYears();
    if (!years.includes(state.taxYear)) state.taxYear = years.includes(currentTaxYear()) ? currentTaxYear() : years[years.length - 1];
    $('tax-summary-title').textContent = `Capital gains ${state.taxYear}`;
    if (document.activeElement !== $('tax-adjust')) $('tax-adjust').value = taxAdjustment(state.taxYear) || '';
    state.taxSims = state.taxSims.filter((sim) => taxPosition(sim.key));
    renderTaxYearButtons(years);
    renderTaxRules();
    renderTaxSales(state.taxYear);
    updateTaxResults();
  }

  function saveTaxSims() {
    writeStored(TAX_SIMS_KEY, state.taxSims);
  }

  async function loadCapitalGains({ fromCache = false } = {}) {
    try {
      const url = '/api/capital-gains';
      const data = fromCache ? readCache(url) : await fetchJson(url);
      if (!data?.rules) return;
      state.capitalGains = data;
      renderTax();
      if (state.perfOverlayOpen) renderPositionSheet();
    } catch (err) {
      console.error('Failed to load capital gains', err);
    }
  }

  const TAX_OVERLAYS = ['tax-sim-overlay', 'tax-calc-overlay', 'tax-sale-overlay', 'flows-overlay', 'year-overlay', 'mix-overlay', 'buys-overlay', 'sync-overlay'];

  function bindTaxEvents() {
    const storedSims = readStored(TAX_SIMS_KEY, []);
    state.taxSims = Array.isArray(storedSims) ? storedSims.filter((sim) => sim?.key && sim.qty > 0) : [];
    state.taxSimMode = readStored('taxSimMode', 'shares') === 'eur' ? 'eur' : 'shares';

    TAX_OVERLAYS.forEach((id) => $(id).addEventListener('click', (e) => {
      if (e.target === $(id) || e.target.closest('[data-close-tax]')) closeOverlay(id);
    }));
    $('tax-year').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tax-year]');
      if (!btn) return;
      state.taxYear = Number(btn.dataset.taxYear);
      renderTax();
    });
    $('tax-open-sim').addEventListener('click', openTaxSim);
    $('tax-sale-open').addEventListener('click', () => {
      const key = $('tax-sale-open').dataset.key;
      closeOverlay('tax-sale-overlay');
      if (key) openHoldingPerformance(key, $('tax-sale-open'));
    });
    $('tax-open-calc').addEventListener('click', () => openOverlay('tax-calc-overlay'));
    const openSale = (row) => {
      renderTaxSale(Number(row.dataset.taxSale));
      openOverlay('tax-sale-overlay');
    };
    $('tax-sales').addEventListener('click', (e) => {
      const row = e.target.closest('[data-tax-sale]');
      if (row) openSale(row);
    });
    $('tax-sales').addEventListener('keydown', (e) => {
      const row = e.target.closest('[data-tax-sale]');
      if (row && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        openSale(row);
      }
    });
    $('tax-sim-positions').addEventListener('click', (e) => {
      const row = e.target.closest('[data-tax-key]');
      if (!row || row.disabled) return;
      state.taxSimKey = row.dataset.taxKey;
      state.taxDraftQty = 0;
      $('tax-sim-amount').value = '';
      showTaxStep('amount');
    });
    $('tax-sim-back').addEventListener('click', () => {
      renderTaxPositions();
      showTaxStep('pick', { back: true });
    });
    $('tax-sim-mode').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sim-mode]');
      if (!btn || btn.dataset.simMode === state.taxSimMode) return;
      state.taxSimMode = btn.dataset.simMode;
      writeStored('taxSimMode', state.taxSimMode);
      $('tax-sim-amount').blur();
      syncTaxAmountInput();
    });
    $('tax-sim-range').addEventListener('input', () => {
      $('tax-sim-amount').blur();
      setTaxDraftQty(Number($('tax-sim-range').value), { from: 'range' });
    });
    $('tax-sim-amount').addEventListener('input', () => {
      const position = taxPosition(state.taxSimKey);
      const amount = Number($('tax-sim-amount').value) || 0;
      if (!position?.price_eur) return;
      setTaxDraftQty(state.taxSimMode === 'eur' ? amount / position.price_eur : amount, { from: 'input' });
    });
    $('tax-sim-amount').addEventListener('blur', syncTaxAmountInput);
    $('tax-sim-amount').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('tax-sim-add').click();
    });
    $('tax-quick').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tax-qty]');
      if (!btn) return;
      $('tax-sim-amount').blur();
      setTaxDraftQty(Number(btn.dataset.taxQty));
    });
    $('tax-sim-add').addEventListener('click', () => {
      const draft = draftTaxSim();
      if (!draft) return;
      state.taxSims.push(draft);
      state.taxPlanEnter = state.taxSims.length - 1;
      state.taxDraftQty = 0;
      saveTaxSims();
      closeOverlay('tax-sim-overlay');
      updateTaxResults();
      if (state.perfOverlayOpen) renderPositionSheet();
    });
    $('tax-plan-clear').addEventListener('click', () => {
      $('tax-plan').querySelectorAll('.tax-list-row').forEach((row) => row.classList.add('is-leaving'));
      setTimeout(() => {
        state.taxSims = [];
        saveTaxSims();
        updateTaxResults();
      }, 200);
    });
    $('tax-plan').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tax-sim-remove]');
      if (!btn) return;
      btn.closest('.tax-list-row').classList.add('is-leaving');
      setTimeout(() => {
        state.taxSims.splice(Number(btn.dataset.taxSimRemove), 1);
        saveTaxSims();
        updateTaxResults();
      }, 200);
    });
    $('tax-adjust').addEventListener('input', () => {
      const all = readStored(TAX_ADJUST_KEY, {});
      const value = Number($('tax-adjust').value);
      if (value) all[state.taxYear] = value;
      else delete all[state.taxYear];
      writeStored(TAX_ADJUST_KEY, all);
      updateTaxResults();
    });
  }
