  // ─── Monthly buy ──────────────────────────────────────────────────
  // One page that answers "what do I do this month?": the buy that moves you
  // toward your mix, the mix itself, and the habit of buying every month.
  // The usual amount and day come from your buys (src/plan.js, shared with
  // the server's reminders).

  async function loadPlan() {
    try {
      const plan = await fetchJson(`/api/plan${otherBrokersQueryParam()}`);
      state.plan = plan?.today ? plan : null;
    } catch (err) {
      console.error('Failed to load plan', err);
    }
    renderPlan();
  }

  async function savePlan(changes) {
    const resp = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
    });
    const data = await resp.json();
    if (!data.success) throw new Error(data.message || 'Could not save the plan');
    await loadPlan();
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
    return `€${Math.round(Math.abs(value)).toLocaleString('en-US')}`;
  }

  // €500.57 a month reads as "about €500".
  function roundAmount(value) {
    return value >= 100 ? Math.round(value / 10) * 10 : Math.round(value);
  }

  function planMonthName(key, opts = { month: 'long' }) {
    return new Date(`${key}-01T00:00:00`).toLocaleDateString('en-US', opts);
  }

  function monthYear(key) {
    return planMonthName(key, { month: 'long', year: 'numeric' });
  }

  // "Wed 2 Dec"
  function shortDate(date) {
    const d = new Date(`${date}T00:00:00`);
    return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'short' })}`;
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

  function planMonthsToGo(parts, targets, amount) {
    return amount ? planMath.monthsToTarget(parts.buy, targets, amount, { outside: parts.outside }) : null;
  }

  // ─── The page ──────────────────────────────────────────────────────
  // One dial and what it moves: the amount for this month, the orders it
  // buys, where that leaves the mix, and the marks your buys work toward.

  const PLAN_CHEVRON = '<svg class="settings-row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';

  function planIcon(paths) {
    return `<svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  }

  const PLAN_ICONS = {
    out: planIcon('<path d="M14 5h5v5M19 5l-8 8"/><path d="M19 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h4"/>'),
    mix: planIcon('<path d="M4 7h10M4 17h6"/><circle cx="17" cy="7" r="2.5"/><circle cx="13" cy="17" r="2.5"/><path d="M19.5 7H20M15.5 17H20"/>'),
    list: planIcon('<path d="M8 7h11M8 12h11M8 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01"/>'),
    mark: planIcon('<path d="M6 21V4.5M6 4.5h11l-2.2 3.75L17 12H6"/>'),
    reached: planIcon('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  };

  function sharesText(n) {
    return `${formatShares(n)} share${n === 1 ? '' : 's'}`;
  }

  // "2 Dec"
  function dayMonth(date) {
    return shortDate(date).replace(/^\w+ /, '');
  }

  // A one-off amount: for this month's buy, or for an extra one after it.
  // Kept on this device until the month's buys change, so it survives a trip
  // to DEGIRO and back but never carries over to the next buy.
  const ONCE_KEY = 'bp-once';

  function planOnce(plan) {
    try {
      const v = JSON.parse(localStorage.getItem(ONCE_KEY) || 'null');
      if (v && v.month === plan.today.slice(0, 7) && v.bought === (plan.this_month?.bought || 0) && v.amount > 0) return v.amount;
    } catch {
      /* nothing stored */
    }
    return null;
  }

  function setPlanOnce(plan, amount) {
    if (amount > 0) {
      localStorage.setItem(ONCE_KEY, JSON.stringify({ month: plan.today.slice(0, 7), bought: plan.this_month?.bought || 0, amount }));
    } else {
      localStorage.removeItem(ONCE_KEY);
    }
  }

  // The dial: this month's amount before the buy (starting on your usual
  // amount), an extra amount after it (starting on nothing).
  function planDial(plan) {
    const done = plan.this_month?.state === 'done';
    const usual = plan.expected?.amount || 0;
    const base = done ? 0 : roundAmount(usual);
    const value = state.planDraft ?? planOnce(plan) ?? base;
    const changed = Math.round(value) !== Math.round(base);
    return {
      done,
      usual,
      base,
      value,
      changed,
      max: Math.max(2000, Math.ceil((usual * 4) / 500) * 500, Math.ceil(value / 500) * 500),
      // Untouched, the buy works with your exact usual amount.
      amount: done || changed ? value : usual,
    };
  }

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

  // How much of the mix sits where the target wants it: 100 is on target.
  function mixScore(rows, field) {
    return Math.max(0, 100 - rows.reduce((s, r) => s + Math.abs(r[field] - r.goal), 0) / 2);
  }

  // Everything the dial moves, worked out once per draw. `parts` is null
  // until a mix is set.
  function planModel(plan, all, parts) {
    const dial = planDial(plan);
    const targets = state.plan.targets;
    let sug = null;
    if (parts && dial.amount > 0) {
      const r = planMath.suggestBuys(parts.buy, targets, dial.amount, { outside: parts.outside });
      if (r.buys.length) sug = r;
    }
    const added = sug ? new Map(sug.buys.map((b) => [b.key, b.eur])) : null;
    // The marks look ahead at what you put in each month.
    const monthly = dial.done ? dial.usual : dial.amount || dial.usual;
    const months = parts ? planMonthsToGo(parts, targets, monthly) : null;
    let score = null;
    let scoreAfter = null;
    if (parts) {
      const rows = mixRows(all, parts, parts.whole ? 'all' : 'buying', { months, amount: monthly, added });
      score = mixScore(rows, 'now');
      if (added) scoreAfter = mixScore(rows, 'after');
    }
    return { dial, sug, added, monthly, months, score, scoreAfter };
  }

  function planDraw() {
    const plan = state.plan;
    const all = planPositions();
    const saved = hasSavedMix();
    const parts = saved ? mixParts(all, planHold(), planMixMode()) : null;
    return { plan, all, parts, m: planModel(plan, all, parts) };
  }

  function renderPlan() {
    const el = $('plan-page');
    if (!el) return;
    renderHistoryBuysRow();
    if (!state.plan?.today) {
      el.innerHTML = '';
      return;
    }
    const { plan, all, parts, m } = planDraw();
    const focused = document.activeElement?.id === 'plan-amount';
    const marks = planMarksHtml(plan, m);
    el.innerHTML = `
      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-kicker">${monthYear(plan.today.slice(0, 7))}</div>
            <h2>This month's buy</h2>
          </div>
        </div>
        <div class="panel-body" id="plan-hero">${planHeroHtml(plan, m)}</div>
        ${planDialHtml(plan, m)}
        <div id="plan-orders">${planOrdersHtml(plan, all, parts, m)}</div>
      </div>
      ${parts ? `<div class="panel" id="plan-mix">${planMixHtml(plan, all, parts, m)}</div>` : planStartHtml(plan, all)}
      <div class="panel" id="plan-marks"${marks ? '' : ' hidden'}>${marks}</div>`;
    if (focused) $('plan-amount')?.focus();
    requestAnimationFrame(() => el.querySelectorAll('.seg').forEach(syncSegIndicator));
  }

  // While the dial moves: everything around it follows, the dial stays.
  function renderPlanLive() {
    if (!state.plan?.today) return;
    const { plan, all, parts, m } = planDraw();
    const set = (id, html) => {
      const node = $(id);
      if (node) node.innerHTML = html;
      return node;
    };
    set('plan-hero', planHeroHtml(plan, m));
    set('plan-dial-note', planDialNoteHtml(plan, m));
    set('plan-orders', planOrdersHtml(plan, all, parts, m));
    if (parts) {
      const mix = set('plan-mix', planMixHtml(plan, all, parts, m));
      mix?.querySelectorAll('.seg').forEach(syncSegIndicator);
    }
    const marks = planMarksHtml(plan, m);
    const node = set('plan-marks', marks);
    if (node) node.hidden = !marks;
    $('plan-amount')?.style.setProperty('--v', `${(m.dial.value / m.dial.max) * 100}%`);
  }

  // The figure: what goes in this month (or went in), your run of months,
  // and how close the mix is to its target.
  function planHeroHtml(plan, m) {
    const month = plan.this_month;
    const name = planMonthName(plan.today.slice(0, 7));
    const d = m.dial;
    let label;
    let value;
    let status;
    if (d.done) {
      label = `Bought in ${name}`;
      value = formatEurHtml(month.bought);
      status = `<span class="tax-status">Done${month.first_date ? ` ${dayMonth(month.first_date)}` : ''}</span>${plan.next_buy_day ? `<span class="summary-horizon">next buy ${shortDate(plan.next_buy_day)}</span>` : ''}`;
    } else {
      let when = 'no usual day yet';
      let late = false;
      if (plan.buy_day) {
        if (plan.buy_day === plan.today) when = 'today is your usual day';
        else if (plan.buy_day > plan.today) when = `usual day ${shortDate(plan.buy_day)}`;
        else {
          when = `usual day was ${shortDate(plan.buy_day)}`;
          late = true;
        }
      }
      label = `To buy in ${name}`;
      value = d.value > 0 ? formatEurHtml(d.value) : '—';
      status = `<span class="${late ? 'tax-status is-due' : ''}">Not bought yet</span><span class="summary-horizon">${when}</span>`;
    }
    const item = (itemLabel, text, delta = '') => `
      <span class="summary-item">
        <span class="summary-item-label">${itemLabel}</span>
        <span class="summary-item-figures"><span class="summary-item-value">${text}</span>${delta}</span>
      </span>`;
    const streak = plan.habit?.streak;
    let delta = '';
    if (m.scoreAfter != null) {
      const diff = m.scoreAfter - m.score;
      delta = `<span class="summary-item-delta ${numberClass(Math.abs(diff) < 0.05 ? 0 : diff)}">${diff >= 0 ? '+' : '−'}${Math.abs(diff).toFixed(1)}</span>`;
    }
    const side = streak != null || m.score != null
      ? `<div class="summary-secondary tax-secondary">
          ${streak != null ? item('In a row', `${streak} month${streak === 1 ? '' : 's'}`) : ''}
          ${m.score != null ? item('Mix on target', `${m.score.toFixed(0)}%`, delta) : ''}
        </div>`
      : '';
    return `
      <div class="summary">
        <div class="summary-main">
          <div class="summary-label">${label}</div>
          <div class="summary-value">${value}</div>
          <div class="summary-change">${status}</div>
        </div>
        ${side}
      </div>`;
  }

  function planDialNoteHtml(plan, m) {
    const d = m.dial;
    const link = (attr, text) => `<button class="plan-link" type="button" ${attr}>${text}</button>`;
    if (d.done) {
      return d.value > 0
        ? `<b>${wholeEur(d.value)}</b> on top of this month · ${link('data-plan-reset', 'Clear')}`
        : 'Drag to see what more would buy';
    }
    if (d.changed) {
      return `Just this once${d.base ? ` · ${link('data-plan-reset', `Back to ${wholeEur(d.base)}`)}` : ''}${d.value > 0 ? ` · ${link(`data-plan-monthly="${Math.round(d.value)}"`, 'Make it monthly')}` : ''}`;
    }
    if (plan.monthly_amount) return `Your monthly amount · ${link('data-plan-monthly=""', 'Follow my buys again')}`;
    return d.base ? 'Your usual amount' : 'Drag to an amount';
  }

  function planDialHtml(plan, m) {
    const d = m.dial;
    return `
      <div class="plan-dial">
        <div class="plan-dial-top">
          <label for="plan-amount">${d.done ? 'Buy extra' : 'Amount'}</label>
          <span id="plan-dial-note">${planDialNoteHtml(plan, m)}</span>
        </div>
        <div class="mix-slider">
          <input class="mix-range" id="plan-amount" type="range" min="0" max="${d.max}" step="${d.max > 5000 ? 50 : 10}" value="${Math.round(d.value)}" style="--v:${(d.value / d.max) * 100}%">
          ${!d.done && d.base ? `<span class="mix-now" style="--p:${d.base / d.max}" aria-hidden="true" title="Your usual amount"></span>` : ''}
        </div>
      </div>`;
  }

  function nothingNeededText(parts) {
    return mixNeedsSelling(parts, state.plan.targets)
      ? 'Your targets leave less for the funds on hold than they already are. Buying alone cannot get there: lower a target or buy a held fund again.'
      : 'Everything is on or above its target. Buy what you like, or keep the money for later.';
  }

  // Where the next buy happens: Saxo once it is connected (or all you hold
  // is there), DEGIRO otherwise.
  function buyBroker() {
    const brokers = new Set((state.holdings || []).filter((h) => !h.is_manual).map((h) => h.broker || 'DEGIRO'));
    if (state.saxo?.connected || (brokers.size && [...brokers].every((b) => b === 'Saxo'))) {
      return { name: 'Saxo', url: 'https://www.saxotrader.com/' };
    }
    return { name: 'DEGIRO', url: 'https://trader.degiro.nl/' };
  }

  // The orders: what went in this month, and what the dial's amount buys.
  function planOrdersHtml(plan, all, parts, m) {
    const current = plan.today.slice(0, 7);
    const d = m.dial;
    const note = (text) => `<div class="plan-note"><span>${text}</span></div>`;
    let html = '';
    if (d.done) {
      const bought = plan.buys?.[current] || [];
      if (bought.length) {
        html += `<div class="panel-body tax-list-body plan-orders">${bought.map((b) => taxListRow({
          name: planPositionFor(b, all)?.name || b.name,
          meta: `${sharesText(b.shares)} · ${dayMonth(b.date)}`,
          value: formatEur(b.eur),
          sub: b.fee ? `incl. ${formatEur(b.fee)} fee` : '',
        })).join('')}</div>`;
      }
      if (!parts || !(d.value > 0)) return html;
      html += `<div class="plan-subhead">Extra, with ${wholeEur(d.value)}</div>`;
    } else if (!parts) {
      return all.length ? note('Set a target mix below to see what to buy with it.') : '';
    } else if (!(d.amount > 0)) {
      return note('Drag to an amount to see what it buys.');
    }
    if (!m.sug) return html + note(nothingNeededText(parts));

    const targets = state.plan.targets;
    const { buys, spent, left } = m.sug;
    const byKey = new Map(parts.buy.map((p) => [p.key, p]));
    const fee = typicalOrderFee();
    const fees = fee != null ? fee * buys.length : null;
    const rows = buys.map((b) => {
      const p = byKey.get(b.key);
      const now = parts.base ? (p.value / parts.base) * 100 : 0;
      return taxListRow({
        name: p.name,
        meta: `${sharesText(b.shares)} · ${pct(now)} now, target ${pct(targets[p.key] || 0)}`,
        value: formatEur(b.eur),
      });
    }).join('');
    const broker = buyBroker();
    return `${html}
      <div class="panel-body tax-list-body plan-orders">${rows}</div>
      <div class="plan-note">
        <span>${formatEur(spent)}${fees != null ? ` + ${formatEur(fees)} fee${spent > 0 && !state.hideAmounts ? ` (${((fees / spent) * 100).toFixed(1)}%)` : ''}` : ''}</span>
        <span>${left >= 1 ? (d.done ? `${wholeEur(left)} left over` : `${wholeEur(left)} carries to ${planMonthName(planMath.shiftMonth(current, 1))}`) : ''}</span>
      </div>
      <div class="tax-actions">
        <a class="settings-row" href="${broker.url}" target="_blank" rel="noopener">
          ${PLAN_ICONS.out}
          <span><strong>Open ${broker.name}</strong><small>Place the order${buys.length === 1 ? '' : 's'} there</small></span>
          ${PLAN_CHEVRON}
        </a>
      </div>`;
  }

  // The mix as one picture: a bar for now, one for after the buy on the
  // dial, and a thinner one for the target. One colour per fund (largest
  // first), with the funds listed under it. Green and red stay out: they
  // mean gain and loss everywhere else. Funds on hold are grey.
  const MIX_COLORS = ['var(--primary)', '#f59e0b', '#a78bfa', '#22d3ee', '#f472b6', '#94a3b8'];

  function mixBodyHtml(rows, { nowLabel = 'Now', afterLabel = '', goalLabel = '' } = {}) {
    let n = 0;
    const shaded = rows.map((r) => ({
      ...r,
      color: r.held
        ? 'color-mix(in srgb, var(--muted-foreground) 32%, var(--card))'
        : MIX_COLORS[Math.min(n++, MIX_COLORS.length - 1)],
    }));
    const hasGoal = shaded.some((r) => r.goal != null);
    const hasAfter = shaded.some((r) => r.after != null);
    const bar = (field, thin) => `<div class="plan-bar${thin ? ' is-thin' : ''}" aria-hidden="true">${shaded
      .filter((r) => r[field] > 0.1)
      .map((r) => `<span style="flex:${r[field].toFixed(2)};background:${r.color}"></span>`)
      .join('')}</div>`;
    return `
      <div class="panel-body plan-mix">
        <div class="plan-bar-label"><span>${nowLabel}</span></div>
        ${bar('now', false)}
        ${hasAfter ? `<div class="plan-bar-label"><span>After this buy</span><span>${afterLabel}</span></div>${bar('after', false)}` : ''}
        ${hasGoal ? `<div class="plan-bar-label"><span>Target</span><span>${goalLabel}</span></div>${bar('goal', true)}` : ''}
        <div class="plan-legend">
          ${shaded.map((r) => `
            <div class="${r.held ? 'is-hold' : ''}">
              <i style="background:${r.color}"></i>
              <span title="${escapeHtml(r.p.name)}">${escapeHtml(positionTitle(r.p.name))}</span>
              ${r.held ? '<em>hold</em>' : ''}
              <b>${pct(r.now)}${r.goal != null ? ` <small>→ ${pct(r.goal)}</small>` : ''}</b>
            </div>`).join('')}
        </div>
      </div>`;
  }

  // The mix: each fund now, after the buy on the dial, and at the target.
  // Shown over everything you own or over the funds you buy; the targets
  // are kept the way they were set.
  function planMixHtml(plan, all, parts, m) {
    const view = parts.held.length ? (state.planMixView || (parts.whole ? 'all' : 'buying')) : 'buying';
    const rows = mixRows(all, parts, view, { months: m.months, amount: m.monthly, added: m.added });
    let road = '';
    if (mixNeedsSelling(parts, state.plan.targets)) road = 'needs a sale';
    else if (m.months === 0) road = 'on target';
    else if (m.months != null) road = `${m.months} buy${m.months === 1 ? '' : 's'} to go`;
    else if (m.monthly) road = '20+ years';
    const after = m.scoreAfter != null ? `${m.score.toFixed(1)}% → ${m.scoreAfter.toFixed(1)}% on target` : '';

    const seg = parts.held.length ? `
      <div class="seg seg-compact" id="plan-mix-view" role="group" aria-label="Show the mix of">
        <button type="button" class="${view === 'all' ? 'active' : ''}" data-plan-view="all">Everything</button>
        <button type="button" class="${view === 'buying' ? 'active' : ''}" data-plan-view="buying">Funds I buy</button>
      </div>` : '';
    const note = view === 'buying' && parts.held.length
      ? `<div class="plan-note"><span>On hold, not counted here: ${parts.held.map((p) => escapeHtml(positionTitle(p.name))).join(', ')}.</span></div>`
      : '';
    return `
      <div class="panel-header">
        <div>
          <div class="panel-kicker">Where your monthly buy goes</div>
          <h2>Target mix</h2>
        </div>
        ${seg}
      </div>
      ${mixBodyHtml(rows, { afterLabel: after, goalLabel: road })}
      ${note}
      <div class="tax-actions">
        <button class="settings-row" type="button" data-mix-open>
          ${PLAN_ICONS.mix}
          <span><strong>Edit mix</strong><small>Buy or hold per fund, and the share of each</small></span>
          ${PLAN_CHEVRON}
        </button>
      </div>`;
  }

  // The marks your buys work toward, nearest first: the mix on target, a
  // round number of months, a round sum added. They follow the dial: more
  // each month brings them closer.
  function planMarksHtml(plan, m) {
    const habit = plan.habit;
    const current = plan.today.slice(0, 7);
    const done = m.dial.done;
    const marks = [];
    const next = (list, value) => list.find((x) => x > value);
    if (m.months != null) {
      marks.push(m.months === 0
        ? { buys: 0, title: 'Mix on target', sub: 'Each buy keeps you there' }
        : { buys: m.months, title: 'Mix on target', sub: `${m.score.toFixed(0)}% there now` });
    }
    if (habit?.months?.length) {
      const count = next([3, 6, 12, 24, 36, 48, 60, 72, 84, 96, 108, 120, 150, 180, 240, 300], habit.bought);
      if (count) marks.push({ buys: count - habit.bought, title: `${count} months bought`, sub: `${habit.bought} so far` });
      const run = next([3, 6, 12, 18, 24, 30, 36, 48, 60, 72, 84, 96, 108, 120], habit.streak);
      if (run && run !== count) marks.push({ buys: run - habit.streak, title: `${run} months in a row`, sub: `${habit.streak} now` });
    }
    if (m.monthly > 0 && !state.hideAmounts) {
      const invested = plan.invested || 0;
      const goal = next([1000, 2500, 5000, 10000, 25000, 50000, 75000, 100000, 150000, 200000, 250000, 300000, 400000, 500000, 750000, 1000000], invested);
      if (goal) marks.push({ buys: Math.ceil((goal - invested) / m.monthly), title: `${wholeEur(goal)} added`, sub: `${wholeEur(invested)} so far` });
    }
    if (!marks.length) return '';
    const when = (buys) => {
      if (buys === 0) return 'Reached';
      const offset = done ? buys : buys - 1;
      return offset <= 0 ? 'This month' : planMonthName(planMath.shiftMonth(current, offset), { month: 'short', year: 'numeric' });
    };
    return `
      <div class="panel-header">
        <div>
          <div class="panel-kicker">${m.monthly > 0 ? `At ${wholeEur(roundAmount(m.monthly))} a month` : 'One buy a month'}</div>
          <h2>Next marks</h2>
        </div>
      </div>
      <div class="plan-marks">
        ${marks.sort((a, b) => a.buys - b.buys).map((mark) => `
          <div class="settings-row settings-row-static">
            ${mark.buys === 0 ? PLAN_ICONS.reached : PLAN_ICONS.mark}
            <span><strong>${mark.title}</strong><small>${mark.sub}${mark.buys > 0 ? ` · ${mark.buys} buy${mark.buys === 1 ? '' : 's'} to go` : ''}</small></span>
            <span class="plan-mark-when">${when(mark.buys)}</span>
          </div>`).join('')}
      </div>`;
  }

  // Before a mix: what you hold today, and the way to set one.
  function planStartHtml(plan, all) {
    if (!all.length) {
      return `
        <div class="panel">
          <div class="panel-header"><div><div class="panel-kicker">Not set yet</div><h2>Target mix</h2></div></div>
          <div class="panel-body"><div class="muted-empty">Once you hold a position, you can set the mix you work toward here.</div></div>
        </div>`;
    }
    const total = all.reduce((s, p) => s + p.value, 0);
    const hasRecent = recentBuyWeights(all).size > 0;
    const preset = state.planPreset || (hasRecent ? 'recent' : 'equal');
    const presets = [
      hasRecent ? ['recent', 'Like my last 6 buys'] : null,
      ['equal', 'Equal split'],
      ['own', 'My own'],
    ].filter(Boolean);
    return `
      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-kicker">Not set yet</div>
            <h2>Target mix</h2>
          </div>
        </div>
        ${mixBodyHtml(all.map((p) => ({ p, now: total ? (p.value / total) * 100 : 0 })), { nowLabel: 'Today' })}
        <div class="bp-start plan-start">
          <div>
            <strong>Pick a target mix once</strong>
            <small>Each month you then see here what to buy. Nothing gets sold.</small>
          </div>
          <div class="seg seg-compact" role="group" aria-label="Start from">
            ${presets.map(([key, text]) => `<button type="button" class="${key === preset ? 'active' : ''}" data-plan-preset="${key}">${text}</button>`).join('')}
          </div>
          <button class="btn btn-primary" type="button" data-mix-open>Set target mix</button>
        </div>
      </div>`;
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

  let buysHistoryToken = 0;

  async function openBuysHistory(focusMonth) {
    const plan = state.plan;
    if (!plan?.habit) return;
    renderBuysHistory(focusMonth, null);
    openOverlay('buys-overlay');
    const token = ++buysHistoryToken;
    try {
      const date = shiftIsoDate(plan.today, { months: -12 });
      const params = new URLSearchParams({ date, includeOtherBrokers: state.includeOtherBrokers ? '1' : '0' });
      const snapshot = await fetchJson(`/api/time-travel?${params}`);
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
      const then = [...byKey.values()];
      renderBuysHistory(null, { date, rows: then });
    } catch (err) {
      console.error('Failed to load the mix a year ago', err);
    }
  }

  function renderBuysHistory(focusMonth, thenData) {
    const plan = state.plan;
    const body = $('buys-body');
    if (!plan?.habit || !body) return;
    const all = planPositions();
    const habit = plan.habit;
    const current = plan.today.slice(0, 7);

    // Then and now: each fund's share a year ago and today.
    const then = (inner, figure = '') => `
      <div class="plan-hist-year">
        <div class="plan-hist-head"><strong>A year ago and now</strong><span>${figure}</span></div>
        <div class="plan-hist-list">${inner}</div>
      </div>`;
    let compare = then('<div class="plan-hist-row is-quiet"><span class="plan-hist-what">Loading…</span></div>');
    if (thenData) {
      const keys = all.map((p) => p.key);
      thenData.rows.forEach((r) => { if (!keys.includes(r.key)) keys.push(r.key); });
      const thenTotal = thenData.rows.reduce((s, r) => s + r.value, 0);
      const nowTotal = all.reduce((s, p) => s + p.value, 0);
      compare = then(keys.map((k) => {
        const t = thenData.rows.find((r) => r.key === k);
        const n = all.find((p) => p.key === k);
        return `
          <div class="plan-hist-row is-share">
            <span class="plan-hist-what">${escapeHtml(positionTitle((n || t).name))}</span>
            <span class="plan-hist-eur"><small>${t && thenTotal ? pct((t.value / thenTotal) * 100) : '—'} →</small> ${n && nowTotal ? pct((n.value / nowTotal) * 100) : 'sold'}</span>
          </div>`;
      }).join(''), `${wholeEur(thenTotal)} → ${wholeEur(nowTotal)}`);
    }

    const byYear = new Map();
    [...habit.months].reverse().forEach((m) => {
      if (m.month > current) return;
      const y = m.month.slice(0, 4);
      if (!byYear.has(y)) byYear.set(y, []);
      byYear.get(y).push(m);
    });
    const years = [...byYear.entries()].map(([year, months]) => {
      const bought = months.filter((m) => m.bought).length;
      const added = months.reduce((s, m) => s + (m.added || 0), 0);
      const rows = months.map((m) => {
        const buys = plan.buys?.[m.month] || [];
        const open = m.month === current && !m.bought;
        const dot = open ? 'is-open' : m.bought ? '' : 'is-miss';
        let what;
        let figure = '';
        if (buys.length) {
          what = buys.map((b) => buyLine(b, all)).join('<br>');
          figure = formatEur(buys.reduce((s, b) => s + b.eur, 0));
        } else if (m.bought) {
          what = 'Money added';
          figure = formatEur(m.added || 0);
        } else {
          what = open ? 'Still open' : 'No buy';
        }
        return `
          <div class="plan-hist-row${m.bought ? '' : ' is-quiet'}" data-buys-month="${m.month}">
            <span class="plan-dot ${dot}"></span>
            <span class="plan-hist-month">${planMonthName(m.month, { month: 'short' })}</span>
            <span class="plan-hist-what">${what}</span>
            <span class="plan-hist-eur">${figure}</span>
          </div>`;
      }).join('');
      return `
        <div class="plan-hist-year">
          <div class="plan-hist-head"><strong>${year}</strong><span>${bought} month${bought === 1 ? '' : 's'} bought · ${wholeEur(added)} added</span></div>
          <div class="plan-hist-list">${rows}</div>
        </div>`;
    }).join('');

    const body2 = body.closest('.dialog-body');
    const keep = body2 ? body2.scrollTop : 0;
    body.innerHTML = `
      <div class="plan-hist-summary"><b>${habit.bought} of ${habit.of}</b> months bought · <b>${habit.streak}</b> in a row · ${wholeEur(plan.invested || 0)} added by you</div>
      ${years}
      ${compare}`;
    if (focusMonth) {
      requestAnimationFrame(() => body.querySelector(`[data-buys-month="${focusMonth}"]`)?.scrollIntoView({ block: 'center' }));
    } else if (body2) {
      body2.scrollTop = keep;
    }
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
      requestAnimationFrame(() => body.querySelectorAll('.mix-role').forEach(syncSegIndicator));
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
    if (parts.held.length) requestAnimationFrame(() => syncSegIndicator($('mix-mode')));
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
    el.textContent = mixProjectionText(parts, targets, state.plan?.expected?.amount);
  }

  // How far a mix is: buys to go, when, and what the funds on hold do
  // meanwhile.
  function mixProjectionText(parts, targets, amount) {
    if (mixNeedsSelling(parts, targets)) return 'These targets leave less for the funds on hold than they already are, so only selling gets you there. Lower a target, or buy a held fund again.';
    if (!amount) return 'Once the plan knows your monthly amount, it says how long the road is.';
    const months = planMonthsToGo(parts, targets, amount);
    if (months === 0) return 'You are on this mix already. Each buy keeps you there.';
    if (months == null) return `At ${wholeEur(amount)} a month this takes more than 20 years without selling. A smaller step toward it is more practical.`;
    const plan = state.plan;
    const current = plan.today.slice(0, 7);
    const first = plan.this_month?.state === 'done' ? 1 : 0;
    const when = monthYear(planMath.shiftMonth(current, months - 1 + first));
    let drift = '';
    if (parts.held.length && !parts.whole) {
      const total = parts.buyValue + parts.heldValue;
      const big = parts.held[0];
      const now = (big.value / total) * 100;
      const then = (big.value / (total + months * amount)) * 100;
      if (now - then >= 1) drift = ` ${positionTitle(big.name)} drifts from ${pct(now)} to about ${pct(then)} of everything on its own.`;
    }
    return `Reached in about ${months} buy${months === 1 ? '' : 's'}, around ${when}. Nothing gets sold.${drift}`;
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
      state.planMixView = null;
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

  function bindPlanEvents() {
    bindMixEvents();
    const page = $('plan-page');
    page.addEventListener('click', (e) => {
      const preset = e.target.closest('[data-plan-preset]')?.dataset.planPreset;
      if (preset) {
        state.planPreset = preset;
        renderPlan();
        return;
      }
      const view = e.target.closest('[data-plan-view]')?.dataset.planView;
      if (view) {
        state.planMixView = view;
        renderPlan();
        return;
      }
      if (e.target.closest('[data-plan-reset]')) {
        state.planDraft = null;
        setPlanOnce(state.plan, null);
        renderPlan();
        return;
      }
      const monthly = e.target.closest('[data-plan-monthly]');
      if (monthly) {
        // The field may have changed in this same tap; the stored amount is current.
        const value = monthly.dataset.planMonthly === '' ? '' : String(Math.round(planOnce(state.plan) || Number(monthly.dataset.planMonthly)));
        savePlan({ monthly_amount: value === '' ? null : Number(value) })
          .then(() => {
            setPlanOnce(state.plan, null);
            renderPlan();
            showToast(value === '' ? 'Monthly amount follows your buys again' : `Monthly amount is now ${wholeEur(Number(value))}`, true);
          })
          .catch((err) => showToast(err.message, false));
        return;
      }
    });
    $('history-buys')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-plan-history]')) openBuysHistory(null);
    });
    // The dial: everything follows while it moves; letting go keeps the
    // amount on this device. The full redraw waits until the press is over,
    // so it never swallows a tap that started on the dial.
    let pressing = false;
    let redraw = false;
    page.addEventListener('pointerdown', () => { pressing = true; }, true);
    const release = () => setTimeout(() => {
      pressing = false;
      if (redraw) {
        redraw = false;
        renderPlan();
      }
    }, 0);
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    page.addEventListener('input', (e) => {
      if (e.target.id !== 'plan-amount') return;
      state.planDraft = Number(e.target.value);
      renderPlanLive();
    });
    page.addEventListener('change', (e) => {
      if (e.target.id !== 'plan-amount') return;
      const value = Number(e.target.value);
      const dial = planDial(state.plan);
      state.planDraft = null;
      setPlanOnce(state.plan, value > 0 && Math.round(value) !== Math.round(dial.base) ? value : null);
      if (pressing) redraw = true;
      else renderPlan();
    });
  }
