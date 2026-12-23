  // ─── Monthly buy ──────────────────────────────────────────────────
  // The plan behind the Buy page (16-buy.js draws it): your positions as it sees
  // them, the mix you work toward and how to set it, and every buy so far.
  // The usual amount and day come from your buys (src/plan.js, shared with
  // the server's reminders).

  async function savePlan(changes) {
    const resp = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
    });
    const data = await resp.json();
    if (!data.success) throw new Error(data.message || 'Could not save the plan');
    await reloadAllData();
  }

  // Open positions as the list shows them (one fund at two brokers is one).
  function planPositions() {
    return mergeRows(rowsFromPerformance())
      .filter((row) => row.value > 0 && row.shares > 0)
      .map((row) => ({ ...row, price: row.value / row.shares }))
      .sort((a, b) => b.value - a.value);
  }

  // Positions kept as they are: no buys, never a sale.
  function planHold() {
    return new Set(state.plan?.hold || []);
  }

  function hasSavedMix() {
    const saved = state.plan?.targets || {};
    return Object.values(saved).some((w) => w > 0);
  }

  function ordinalDay(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
  }

  // What one order costs at DEGIRO, from your purchases of the last year.
  function typicalOrderFee() {
    const since = shiftIsoDate(new Date().toISOString().slice(0, 10), { months: -12 });
    const fees = state.performanceHoldings
      .flatMap((h) => h.lots || [])
      .filter((lot) => lot.date >= since && lot.costs_eur != null)
      .map((lot) => Number(lot.costs_eur));
    return fees.length ? planMath.median(fees) : null;
  }

  function wholeEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    return `€${formatNumber(Math.round(Math.abs(value)), 0)}`;
  }

  // €500.57 a month reads as "about €500".
  function roundAmount(value) {
    return value >= 100 ? Math.round(value / 10) * 10 : Math.round(value);
  }

  function planMonthName(key, opts = { month: 'long' }) {
    return formatDayAs(`${key}-01`, opts);
  }

  function monthYear(key) {
    return planMonthName(key, { month: 'long', year: 'numeric' });
  }

  // "Wed 2 Dec"
  function shortDate(date) {
    const d = new Date(`${date}T00:00:00`);
    return `${formatDate(d, { weekday: 'short' })} ${d.getDate()} ${formatDate(d, { month: 'short' })}`;
  }

  function pct(value) {
    return `${Math.round(value)}%`;
  }

  // The position a DEGIRO buy went into (a fund at two brokers is one row).
  function planPositionFor(buy, all) {
    const ticker = tickerIndex().get(buy.key) || buy.ticker;
    return all.find((p) => p.key === buy.key)
      || (ticker ? all.find((p) => p.key === `g:${ticker}` || p.ticker === ticker) : null)
      || null;
  }

  // Euros put into each position over the last few months of buys.
  function recentBuyWeights(all, months = 6) {
    const plan = state.plan;
    const out = new Map();
    if (!plan?.buys || !plan.today) return out;
    const current = plan.today.slice(0, 7);
    for (let i = 0; i < months; i++) {
      for (const buy of plan.buys[planMath.shiftMonth(current, -i)] || []) {
        const p = planPositionFor(buy, all);
        if (p) out.set(p.key, (out.get(p.key) || 0) + buy.eur);
      }
    }
    return out;
  }

  function buyLine(buy, all) {
    const p = planPositionFor(buy, all);
    return `${formatShares(buy.shares)} × ${escapeHtml(positionTitle(p?.name || buy.name))}`;
  }

  // The mix as the plan works with it. In 'portfolio' mode targets are
  // percentages of everything you own and the funds on hold make up the
  // rest; in 'buying' mode they split only the funds you keep buying.
  function planMixMode() {
    return state.plan?.mix_mode === 'portfolio' ? 'portfolio' : 'buying';
  }

  function mixParts(all, hold, mode) {
    const buy = all.filter((p) => !hold.has(p.key));
    const held = all.filter((p) => hold.has(p.key));
    const heldValue = held.reduce((s, p) => s + p.value, 0);
    const buyValue = buy.reduce((s, p) => s + p.value, 0);
    const whole = mode === 'portfolio' && held.length > 0;
    return {
      buy,
      held,
      heldValue,
      buyValue,
      whole,
      base: whole ? buyValue + heldValue : buyValue,
      outside: whole ? heldValue : null,
    };
  }

  // Targets that leave the funds on hold less than they already are can
  // only be reached by selling.
  function mixNeedsSelling(parts, targets) {
    if (!parts.whole || !(parts.base > 0)) return false;
    const set = parts.buy.reduce((s, p) => s + (Number(targets[p.key]) || 0), 0);
    return (parts.heldValue / parts.base) * 100 < 100 - set - 1.5;
  }

  // `yearly` euros a year, spread over its months.
  function planMonthsToGo(parts, targets, yearly) {
    return yearly ? planMath.monthsToTarget(parts.buy, targets, yearly / 12, { outside: parts.outside }) : null;
  }

  const roundYear = (value) => Math.round(value / 100) * 100;

  // The years to choose from: only the monthly buys, or what really went in,
  // large buys included.
  function planYears(plan = state.plan) {
    const monthly = (plan.expected?.amount || 0) * 12;
    const { years = [], past_year: past } = plan.added || {};
    return [
      monthly ? { name: 'Monthly only', like: 'your monthly buys', value: roundYear(monthly) } : null,
      ...years.map((y) => ({ name: String(y.year), like: `like ${y.year}`, value: roundYear(y.added), real: true })),
      past != null ? { name: 'Past year', like: 'like the past year', value: roundYear(past), real: true } : null,
    ].filter(Boolean);
  }

  // What to count on: your slowest year, and never less than the monthly buys.
  function planPace(plan = state.plan) {
    const years = planYears(plan);
    const real = years.filter((y) => y.real);
    const slowest = real.length ? real.reduce((a, b) => (b.value < a.value ? b : a)) : null;
    const monthly = years.find((y) => !y.real);
    if (slowest && slowest.value >= (monthly?.value || 0)) return slowest;
    return monthly || { like: '', value: 0 };
  }

  const PLAN_CHEVRON = '<svg class="settings-row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';

  function planIcon(paths) {
    return `<svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  }

  const PLAN_ICONS = {
    out: planIcon('<path d="M14 5h5v5M19 5l-8 8"/><path d="M19 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h4"/>'),
    list: planIcon('<path d="M8 7h11M8 12h11M8 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01"/>'),
  };

  // Each fund's share now, at the target, and (with `added` euros per fund)
  // after a buy. Over the funds you buy, or over everything you own.
  function mixRows(all, parts, view, { months = null, amount = 0, added = null } = {}) {
    const targets = state.plan.targets;
    const hold = planHold();
    const setSum = parts.buy.reduce((s, p) => s + (Number(targets[p.key]) || 0), 0) || 100;
    const extra = (p) => added?.get(p.key) || 0;
    const addedSum = added ? [...added.values()].reduce((s, v) => s + v, 0) : 0;
    const share = (value, total) => (total > 0 ? (value / total) * 100 : 0);
    if (view === 'buying') {
      return parts.buy.map((p) => ({
        p,
        now: share(p.value, parts.buyValue),
        after: added ? share(p.value + extra(p), parts.buyValue + addedSum) : null,
        goal: ((Number(targets[p.key]) || 0) / setSum) * 100,
      }));
    }
    // Funds on hold keep their value while the total grows by the buys.
    const total = all.reduce((s, p) => s + p.value, 0);
    const future = total + (months && amount ? months * amount : 0);
    const heldGoal = parts.whole ? Math.max(0, 100 - setSum) : share(parts.heldValue, future);
    return all.map((p) => {
      const held = hold.has(p.key);
      let goal;
      if (held) goal = parts.heldValue ? (p.value / parts.heldValue) * heldGoal : 0;
      else goal = parts.whole ? Number(targets[p.key]) || 0 : ((Number(targets[p.key]) || 0) / setSum) * (100 - heldGoal);
      return { p, held, goal, now: share(p.value, total), after: added ? share(p.value + extra(p), total + addedSum) : null };
    });
  }

  // The buys month by month live in History: one row there opens the sheet.
  function renderHistoryBuysRow() {
    const slot = $('history-buys');
    if (!slot) return;
    const plan = state.plan;
    const habit = plan?.habit;
    if (!habit?.months?.length) {
      slot.innerHTML = '';
      return;
    }
    const expected = plan.expected;
    slot.innerHTML = `
      <button class="settings-row" type="button" data-plan-history="">
        ${PLAN_ICONS.list}
        <span><strong>Your buys</strong><small>${habit.bought} of ${habit.of} months · ${habit.streak} in a row${expected?.amount ? ` · about ${wholeEur(roundAmount(expected.amount))} around the ${ordinalDay(expected.day)}` : ''}</small></span>
        ${PLAN_CHEVRON}
      </button>`;
  }

  // ─── Every buy, month by month ─────────────────────────────────────

  // One year at a time, a month per line; a line opens its buys. The mix a
  // year ago against now is the other side of the sheet.
  let buysHistoryToken = 0;
  let buysYear = null;
  let buysTab = 'months';
  let buysThen = null;

  async function openBuysHistory(focusMonth) {
    const plan = state.plan;
    if (!plan?.habit) return;
    buysYear = (focusMonth || plan.today).slice(0, 4);
    buysTab = 'months';
    buysThen = null;
    renderBuysHistory(focusMonth);
    openOverlay('buys-overlay');
    $('buys-body').querySelectorAll('.seg').forEach(syncSegIndicator);
    const token = ++buysHistoryToken;
    try {
      const date = shiftIsoDate(plan.today, { months: -12 });
      const snapshot = await ask(`/api/time-travel${brokersQuery({ date })}`);
      if (token !== buysHistoryToken) return;
      // A fund held elsewhere a year ago is the same fund today when the
      // name matches.
      const all = planPositions();
      const byKey = new Map();
      mergeRows(rowsFromSnapshot(snapshot)).filter((r) => r.value > 0).forEach((r) => {
        const same = all.find((p) => p.key === r.key) || all.find((p) => positionTitle(p.name) === positionTitle(r.name));
        const key = same ? same.key : r.key;
        const prev = byKey.get(key);
        byKey.set(key, { key, name: r.name, value: (prev?.value || 0) + r.value });
      });
      buysThen = [...byKey.values()];
      if (buysTab === 'mix') renderBuysHistory();
    } catch (err) {
      console.error('Failed to load the mix a year ago', err);
    }
  }

  // A month's buys: parts of one order are one line, and the names on the
  // month's own line come with the largest buy first.
  function monthBuys(month, all) {
    const buys = new Map();
    const funds = new Map();
    for (const buy of state.plan.buys?.[month] || []) {
      const name = positionTitle(planPositionFor(buy, all)?.name || buy.name);
      const id = `${buy.date}|${name}`;
      const line = buys.get(id) || { date: buy.date, name, shares: 0, eur: 0 };
      line.shares += buy.shares;
      line.eur += buy.eur;
      buys.set(id, line);
      funds.set(name, (funds.get(name) || 0) + buy.eur);
    }
    return {
      buys: [...buys.values()],
      names: [...funds.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name),
      eur: [...funds.values()].reduce((sum, v) => sum + v, 0),
    };
  }

  // The amount is the money you added. Sales can pay for part of the buys:
  // that part has its own line, so an open month adds up.
  function buysMonthHtml(m, all, open) {
    const month = `<span class="buys-month">${planMonthName(m.month, { month: 'short' })}</span>`;
    if (!m.bought) {
      const now = m.month === state.plan.today.slice(0, 7);
      return `<div class="buys-row is-quiet">${month}<span>${now ? 'Still open' : 'No buy'}</span></div>`;
    }
    const { buys, names, eur } = monthBuys(m.month, all);
    const added = m.added || 0;
    if (!buys.length) return `<div class="buys-row">${month}<span>Money added</span><b>${wholeEur(added)}</b></div>`;
    const paid = eur - added;
    const swap = paid > Math.max(1, eur * 0.01);
    return `
      <details class="buys-item" data-buys-month="${m.month}"${open ? ' open' : ''}>
        <summary class="buys-row">${month}<span>${escapeHtml(names.join(', '))}</span><b>${wholeEur(added)}</b>${PLAN_CHEVRON}</summary>
        <div class="buys-detail">
          ${buys.map((b) => `<div><span>${formatDayAs(b.date, { month: 'short', day: 'numeric' })}</span><span>${formatShares(b.shares)} × ${escapeHtml(b.name)}</span><span>${formatEur(b.eur)}</span></div>`).join('')}
          ${swap ? `<div><span></span><span>Paid by what you sold</span><span>${formatSignedEur(-paid)}</span></div>` : ''}
        </div>
      </details>`;
  }

  function buysYearHtml(all, focusMonth) {
    const { habit, today } = state.plan;
    const months = habit.months.filter((m) => m.month.startsWith(buysYear)).reverse();
    const counted = months.filter((m) => m.bought || m.month < today.slice(0, 7));
    const added = months.reduce((sum, m) => sum + (m.added || 0), 0);
    const thisYear = buysYear === today.slice(0, 4);
    return `
      <div class="summary buys-hero">
        <div class="summary-label">Added in ${buysYear}</div>
        <div class="summary-value">${wholeEur(added)}</div>
        <div class="buys-sub">Bought ${counted.filter((m) => m.bought).length} of ${counted.length} months${thisYear && habit.streak > 1 ? ` · ${habit.streak} in a row` : ''}</div>
      </div>
      <div class="buys-list">${months.map((m) => buysMonthHtml(m, all, m.month === focusMonth)).join('')}</div>`;
  }

  // Per fund two bars on one scale: its share now, and a year ago under it.
  function buysMixHtml(all) {
    if (!buysThen) return '<div class="buys-list buys-waiting" aria-busy="true">Loading…</div>';
    const thenTotal = buysThen.reduce((sum, r) => sum + r.value, 0);
    const nowTotal = all.reduce((sum, p) => sum + p.value, 0);
    const keys = [...new Set([...all.map((p) => p.key), ...buysThen.map((r) => r.key)])];
    const rows = keys.map((key) => {
      const then = buysThen.find((r) => r.key === key);
      const now = all.find((p) => p.key === key);
      return {
        name: positionTitle((now || then).name),
        then: then && thenTotal ? (then.value / thenTotal) * 100 : 0,
        now: now && nowTotal ? (now.value / nowTotal) * 100 : 0,
      };
    }).sort((a, b) => b.now - a.now || b.then - a.then);
    const top = Math.max(1, ...rows.map((r) => Math.max(r.then, r.now)));
    const share = (value) => (value > 0 && value < 1 ? '<1%' : pct(value));
    const bar = (value, kind) => `<i class="${kind}" style="width:${((value / top) * 100).toFixed(1)}%"></i>`;
    return `
      <div class="buys-legend"><span><i class="is-now"></i>Now <b>${wholeEur(nowTotal)}</b></span><span><i class="is-then"></i>A year ago <b>${wholeEur(thenTotal)}</b></span></div>
      <div class="buys-mix">${rows.map((r) => `
        <div>
          <div class="buys-mix-head"><span>${escapeHtml(r.name)}</span><span>${r.then ? `<small>${share(r.then)} →</small>` : '<small>new</small>'} <b>${r.now ? share(r.now) : 'sold'}</b></span></div>
          <div class="buys-bars">${bar(r.now, 'is-now')}${bar(r.then, 'is-then')}</div>
        </div>`).join('')}
      </div>`;
  }

  function renderBuysHistory(focusMonth = null) {
    const body = $('buys-body');
    if (!state.plan?.habit || !body) return;
    const all = planPositions();
    const years = [...new Set(state.plan.habit.months.map((m) => m.month.slice(0, 4)))].reverse();
    if (!years.includes(buysYear)) [buysYear] = years;
    const pick = (attr, value, text, on) => `<button type="button" ${attr}="${value}" class="${on ? 'active' : ''}" aria-pressed="${on}">${text}</button>`;
    body.innerHTML = `
      <div class="year-switches">
        <div class="seg" role="group" aria-label="Show">
          ${pick('data-buys-tab', 'months', 'By month', buysTab === 'months')}
          ${pick('data-buys-tab', 'mix', 'Your mix', buysTab === 'mix')}
        </div>
        ${buysTab === 'months' && years.length > 1 ? `<div class="seg seg-compact" role="group" aria-label="Year">${years.map((y) => pick('data-buys-year', y, y, y === buysYear)).join('')}</div>` : ''}
      </div>
      ${buysTab === 'mix' ? buysMixHtml(all) : buysYearHtml(all, focusMonth)}`;
    body.querySelectorAll('.seg').forEach(syncSegIndicator);
    if (focusMonth) {
      requestAnimationFrame(() => body.querySelector(`[data-buys-month="${focusMonth}"]`)?.scrollIntoView({ block: 'nearest' }));
    }
  }

  function bindBuysEvents() {
    $('buys-body').addEventListener('click', (e) => {
      const pick = e.target.closest('[data-buys-tab], [data-buys-year]');
      if (!pick) return;
      if (pick.dataset.buysTab) buysTab = pick.dataset.buysTab;
      else buysYear = pick.dataset.buysYear;
      renderBuysHistory();
    });
  }

  // ─── Setting the mix: what to do with each fund, then how much ─────

  function openMixSetup(preset) {
    const all = planPositions();
    if (!all.length) return;
    const saved = hasSavedMix();
    let hold = new Set([...planHold()].filter((key) => all.some((p) => p.key === key)));
    const recent = recentBuyWeights(all);
    // A first mix: funds you have not bought in six months start on hold.
    if (!saved && recent.size) hold = new Set(all.filter((p) => !recent.has(p.key)).map((p) => p.key));
    state.mixDraft = {
      step: 'roles',
      hold,
      mode: saved ? planMixMode() : 'buying',
      weights: saved ? { ...state.plan.targets } : {},
      fresh: !saved,
      preset: saved ? null : (preset || state.planPreset || (recent.size ? 'recent' : 'equal')),
    };
    renderMixSetup();
    openOverlay('mix-overlay');
  }

  function draftParts() {
    const draft = state.mixDraft;
    return mixParts(planPositions(), draft.hold, draft.mode);
  }

  // Today's shares, as percentages of what the targets are measured on.
  function todayMixWeights(parts = draftParts()) {
    return Object.fromEntries(parts.buy.map((p) => [p.key, parts.base ? (p.value / parts.base) * 100 : 0]));
  }

  // Sliders that must add up to 100 (funds-I-buy mode, or nothing on hold)
  // move each other; percentages of the whole portfolio move freely, up to
  // what is left beside the others.
  function draftLinked(parts = draftParts()) {
    return !parts.whole;
  }

  // Starting shares: today's mix, an equal split, or what your last six
  // months of buys went to.
  function presetWeights(preset, parts = draftParts()) {
    const today = todayMixWeights(parts);
    const share = parts.whole ? 100 - (parts.heldValue / parts.base) * 100 : 100;
    if (preset === 'equal') return Object.fromEntries(parts.buy.map((p) => [p.key, share / parts.buy.length]));
    if (preset === 'recent') {
      const recent = recentBuyWeights(planPositions());
      const sum = parts.buy.reduce((s, p) => s + (recent.get(p.key) || 0), 0);
      if (sum > 0) return Object.fromEntries(parts.buy.map((p) => [p.key, ((recent.get(p.key) || 0) / sum) * share]));
    }
    return today;
  }

  function prepareMixWeights() {
    const draft = state.mixDraft;
    const parts = draftParts();
    const start = presetWeights(draft.preset || 'today', parts);
    parts.buy.forEach((p) => {
      if (!(draft.weights[p.key] >= 0)) draft.weights[p.key] = start[p.key];
    });
    if (draftLinked(parts)) {
      const sum = parts.buy.reduce((s, p) => s + (draft.weights[p.key] || 0), 0);
      parts.buy.forEach((p) => {
        draft.weights[p.key] = sum > 0 ? ((draft.weights[p.key] || 0) / sum) * 100 : 100 / parts.buy.length;
      });
    } else {
      const sum = parts.buy.reduce((s, p) => s + (draft.weights[p.key] || 0), 0);
      if (sum > 100) parts.buy.forEach((p) => { draft.weights[p.key] = (draft.weights[p.key] / sum) * 100; });
    }
  }

  function renderMixSetup() {
    const draft = state.mixDraft;
    if (!draft) return;
    const all = planPositions();
    const allTotal = all.reduce((s, p) => s + p.value, 0);
    $('mix-back').hidden = draft.step === 'roles';
    const body = $('mix-body');
    if (draft.step === 'roles') {
      $('mix-title').textContent = 'Your mix';
      const buyCount = all.filter((p) => !draft.hold.has(p.key)).length;
      body.innerHTML = `
        <p class="mix-lead"><strong>What do you do with each fund?</strong><span>Step 1 of 2</span></p>
        <div class="settings-group">
          ${all.map((p) => {
            const held = draft.hold.has(p.key);
            return `
              <div class="mix-role-row">
                ${positionAvatar(p.name)}
                <span><strong>${escapeHtml(positionTitle(p.name))}</strong><small>${formatEur(p.value)} · ${allTotal ? ((p.value / allTotal) * 100).toFixed(1) : 0}% now</small></span>
                <div class="seg seg-compact mix-role" role="group" aria-label="${escapeHtml(positionTitle(p.name))}">
                  <button type="button" class="${held ? '' : 'active'}" data-mix-role="${escapeHtml(p.key)}" data-role="buy">Buy</button>
                  <button type="button" class="${held ? 'active' : ''}" data-mix-role="${escapeHtml(p.key)}" data-role="hold">Hold</button>
                </div>
              </div>`;
          }).join('')}
        </div>
        <p class="settings-hint"><strong>Buy</strong>: your monthly buy goes here, toward the share you set next. <strong>Hold</strong>: you keep it, the plan never adds to it and never sells it.</p>
        <button class="btn btn-primary mix-next" type="button" data-mix-step="weights" ${buyCount ? '' : 'disabled'}>${buyCount ? 'Next: how much of each' : 'Pick at least one fund to buy'}</button>`;
      body.querySelectorAll('.mix-role').forEach(syncSegIndicator);
      return;
    }

    $('mix-title').textContent = 'How much of each?';
    prepareMixWeights();
    const parts = draftParts();
    const today = todayMixWeights(parts);
    const linked = draftLinked(parts);
    body.innerHTML = `
      ${parts.held.length ? `
        <div class="mix-mode">
          <span>Percent of</span>
          <div class="seg seg-compact" id="mix-mode" role="group" aria-label="Percent of">
            <button type="button" class="${draft.mode === 'buying' ? 'active' : ''}" data-mix-mode="buying">Funds I buy</button>
            <button type="button" class="${draft.mode === 'portfolio' ? 'active' : ''}" data-mix-mode="portfolio">Everything</button>
          </div>
        </div>` : ''}
      <p class="mix-lead"><strong>Drag to the share you want</strong><span>Step 2 of 2 · ${parts.whole
        ? 'of everything you own; the funds on hold are the rest'
        : parts.held.length ? 'of the funds you buy, together 100%' : 'together 100%'}</span></p>
      <div class="mix-presets">
        ${recentBuyWeights(all).size ? '<button class="btn btn-outline btn-tiny" type="button" data-mix-preset="recent">Like my last 6 buys</button>' : ''}
        <button class="btn btn-outline btn-tiny" type="button" data-mix-preset="equal">Equal</button>
        <button class="btn btn-outline btn-tiny" type="button" data-mix-preset="today">Today's mix</button>
      </div>
      <div class="settings-group mix-sliders">
        ${parts.buy.map((p) => {
          const weight = draft.weights[p.key] || 0;
          return `
            <div class="mix-slider-row">
              <div class="mix-slider-top">
                ${positionAvatar(p.name)}
                <span><strong>${escapeHtml(positionTitle(p.name))}</strong><small>today ${today[p.key].toFixed(1)}%</small></span>
                <strong class="mix-value" data-mix-value="${escapeHtml(p.key)}">${Math.round(weight)}%</strong>
              </div>
              <div class="mix-slider">
                <input class="mix-range" type="range" min="0" max="100" step="1" value="${Math.round(weight)}" style="--v:${weight}%" data-mix-weight="${escapeHtml(p.key)}" aria-label="Share of ${escapeHtml(positionTitle(p.name))}">
                <span class="mix-now" style="--p:${today[p.key] / 100}" aria-hidden="true" title="Today"></span>
              </div>
            </div>`;
        }).join('')}
        ${parts.whole ? `
          <div class="mix-slider-row mix-rest">
            <div class="mix-slider-top">
              <span class="position-avatar mix-rest-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="7" y="5" width="3.5" height="14" rx="1"/><rect x="13.5" y="5" width="3.5" height="14" rx="1"/></svg></span>
              <span><strong>On hold</strong><small>${escapeHtml(parts.held.map((p) => positionTitle(p.name)).join(', '))} · today ${((parts.heldValue / parts.base) * 100).toFixed(1)}%</small></span>
              <strong class="mix-value" id="mix-rest-value"></strong>
            </div>
          </div>` : ''}
      </div>
      ${!parts.whole && parts.held.length ? `<p class="settings-hint">Kept as they are: ${parts.held.map((p) => escapeHtml(positionTitle(p.name))).join(', ')}.</p>` : ''}
      <p class="mix-projection" id="mix-projection"></p>
      <button class="btn btn-primary mix-next" type="button" data-mix-save>Save my mix</button>`;
    if (parts.held.length) syncSegIndicator($('mix-mode'));
    body.dataset.linked = linked ? '1' : '0';
    updateMixProjection();
  }

  // Whole percents; linked sliders still add up to exactly 100.
  function roundedMixWeights(parts = draftParts()) {
    const draft = state.mixDraft;
    const out = Object.fromEntries(parts.buy.map((p) => [p.key, Math.round(draft.weights[p.key] || 0)]));
    if (draftLinked(parts) && parts.buy.length) {
      const sum = Object.values(out).reduce((s, v) => s + v, 0);
      const largest = parts.buy.reduce((a, b) => (out[b.key] > out[a.key] ? b : a));
      out[largest.key] += 100 - sum;
    }
    return out;
  }

  function updateMixProjection() {
    const el = $('mix-projection');
    if (!el) return;
    const parts = draftParts();
    const targets = roundedMixWeights(parts);
    const rest = $('mix-rest-value');
    if (rest) rest.textContent = `${Math.max(0, 100 - Object.values(targets).reduce((s, v) => s + v, 0))}%`;
    el.textContent = mixProjectionText(parts, targets, state.plan ? planPace().value : 0);
  }

  // How far a mix is: buys to go, when, and what the funds on hold do
  // meanwhile.
  function mixProjectionText(parts, targets, yearly) {
    if (mixNeedsSelling(parts, targets)) return 'These targets leave less for the funds on hold than they already are, so only selling gets you there. Lower a target, or buy a held fund again.';
    if (!yearly) return 'Once the plan knows your monthly amount, it says how long the road is.';
    const months = planMonthsToGo(parts, targets, yearly);
    if (months === 0) return 'You are on this mix already. Each buy keeps you there.';
    if (months == null) return `At ${wholeEur(yearly)} a year this takes more than 20 years without selling. A smaller step toward it is more practical.`;
    const plan = state.plan;
    const current = plan.today.slice(0, 7);
    const first = plan.this_month?.state === 'done' ? 1 : 0;
    const when = monthYear(planMath.shiftMonth(current, months - 1 + first));
    let drift = '';
    if (parts.held.length && !parts.whole) {
      const total = parts.buyValue + parts.heldValue;
      const big = parts.held[0];
      const now = (big.value / total) * 100;
      const then = (big.value / (total + (months * yearly) / 12)) * 100;
      if (now - then >= 1) drift = ` ${positionTitle(big.name)} drifts from ${pct(now)} to about ${pct(then)} of everything on its own.`;
    }
    return `At ${wholeEur(yearly)} a year you reach it in about ${months} month${months === 1 ? '' : 's'}, around ${when}. Nothing gets sold.${drift}`;
  }

  function setMixWeight(key, value) {
    const draft = state.mixDraft;
    const parts = draftParts();
    const others = parts.buy.filter((p) => p.key !== key);
    let v = Math.max(0, Math.min(100, value));
    if (draftLinked(parts)) {
      draft.weights[key] = others.length ? v : 100;
      const rest = 100 - draft.weights[key];
      const otherSum = others.reduce((s, p) => s + (draft.weights[p.key] || 0), 0);
      others.forEach((p) => {
        draft.weights[p.key] = otherSum > 1e-6 ? ((draft.weights[p.key] || 0) / otherSum) * rest : rest / others.length;
      });
    } else {
      // Free sliders stop where the others leave no room.
      const room = 100 - others.reduce((s, p) => s + Math.round(draft.weights[p.key] || 0), 0);
      v = Math.min(v, room);
      draft.weights[key] = v;
    }
    const shown = roundedMixWeights(parts);
    $('mix-body').querySelectorAll('[data-mix-weight]').forEach((input) => {
      const k = input.dataset.mixWeight;
      if (k !== key || Number(input.value) !== shown[k]) input.value = String(shown[k]);
      input.style.setProperty('--v', `${draft.weights[k]}%`);
    });
    $('mix-body').querySelectorAll('[data-mix-value]').forEach((label) => {
      label.textContent = `${shown[label.dataset.mixValue]}%`;
    });
    updateMixProjection();
  }

  async function saveMix() {
    const draft = state.mixDraft;
    const parts = draftParts();
    try {
      await savePlan({ targets: roundedMixWeights(parts), hold: [...draft.hold], mix_mode: parts.held.length ? draft.mode : 'buying' });
      closeOverlay('mix-overlay');
      state.mixDraft = null;
      showToast('Mix saved', true);
    } catch (err) {
      showToast(err.message, false);
    }
  }

  function bindMixEvents() {
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-mix-open]')) openMixSetup(state.planPreset);
    });
    $('mix-back').addEventListener('click', () => {
      if (!state.mixDraft) return;
      state.mixDraft.step = 'roles';
      renderMixSetup();
    });
    $('mix-body').addEventListener('click', (e) => {
      const draft = state.mixDraft;
      if (!draft) return;
      const role = e.target.closest('[data-mix-role]');
      if (role) {
        const key = role.dataset.mixRole;
        if (role.dataset.role === 'hold') draft.hold.add(key);
        else draft.hold.delete(key);
        // A different set of funds: start the shares from today's mix.
        draft.weights = {};
        renderMixSetup();
        return;
      }
      if (e.target.closest('[data-mix-step]')) {
        draft.step = 'weights';
        renderMixSetup();
        const body = $('mix-body').closest('.dialog-body');
        if (body) body.scrollTop = 0;
        return;
      }
      const mode = e.target.closest('[data-mix-mode]')?.dataset.mixMode;
      if (mode && mode !== draft.mode) {
        draft.mode = mode;
        draft.weights = {};
        renderMixSetup();
        return;
      }
      const preset = e.target.closest('[data-mix-preset]')?.dataset.mixPreset;
      if (preset) {
        draft.preset = preset;
        draft.weights = presetWeights(preset);
        renderMixSetup();
        return;
      }
      if (e.target.closest('[data-mix-save]')) saveMix();
    });
    $('mix-body').addEventListener('input', (e) => {
      const input = e.target.closest('[data-mix-weight]');
      if (input && state.mixDraft) setMixWeight(input.dataset.mixWeight, Number(input.value));
    });
  }
