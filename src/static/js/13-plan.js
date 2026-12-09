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

  const MIX_COLORS = ['#8b7cf6', '#4aa3f0', '#e8a33d', '#e06c9f', '#56c7d6', '#10b981', '#f97316', '#94a3b8'];

  function mixColors(keys) {
    return new Map(keys.map((key, i) => [key, MIX_COLORS[i % MIX_COLORS.length]]));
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

  function renderPlan() {
    const el = $('plan-page');
    if (!el) return;
    const plan = state.plan;
    if (!plan?.today) {
      el.innerHTML = '';
      return;
    }
    const all = planPositions();
    const colors = mixColors(all.map((p) => p.key));
    if (!hasSavedMix()) {
      el.innerHTML = `
        ${planTopHtml(plan)}
        ${planHabitHtml(plan, { big: true })}
        ${planTodayHtml(all, colors)}
        ${planStartHtml(plan, all)}`;
      return;
    }
    const parts = mixParts(all, planHold(), planMixMode());
    const done = plan.this_month?.state === 'done';
    el.innerHTML = `
      ${planTopHtml(plan)}
      ${done ? planDoneHtml(plan, all, parts) : planBuyHtml(plan, all, parts)}
      ${planMixHtml(plan, all, parts, colors)}
      ${planHabitHtml(plan, { big: false })}`;
    const seg = $('plan-mix-view');
    if (seg) requestAnimationFrame(() => syncSegIndicator(seg));
  }

  function planTopHtml(plan) {
    const month = plan.this_month;
    let pill;
    let when = '';
    if (month?.state === 'done') {
      pill = `<span class="bp-pill is-done"><svg width="11" height="9" viewBox="0 0 11 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 4.5 4 7.5 10 1"/></svg>Done · ${month.first_date ? shortDate(month.first_date).replace(/^\w+ /, '') : ''}</span>`;
      if (plan.next_buy_day) when = `Next: ${shortDate(plan.next_buy_day)}`;
    } else {
      pill = `<span class="bp-pill"><i></i>${planMonthName(plan.today.slice(0, 7))} to do</span>`;
      if (plan.buy_day) {
        if (plan.buy_day === plan.today) when = 'Today is your usual day';
        else if (plan.buy_day > plan.today) when = `Usual day: ${shortDate(plan.buy_day)}`;
        else when = `Usual day was ${shortDate(plan.buy_day)}`;
      }
    }
    return `<div class="bp-top">${pill}<span>${when}</span></div>`;
  }

  // Before a mix: today's mix as one bar.
  function planTodayHtml(all, colors) {
    const total = all.reduce((s, p) => s + p.value, 0);
    if (!all.length || !(total > 0)) return '';
    return `
      <div class="bp-card">
        <div class="bp-eyebrow">Your mix today</div>
        ${mixBarHtml(all.map((p) => ({ key: p.key, w: p.value / total })), colors)}
        <div class="bp-legend is-two">
          ${all.map((p) => `<div><i style="background:${colors.get(p.key)}"></i><span>${escapeHtml(positionTitle(p.name))}</span><b>${pct((p.value / total) * 100)}</b></div>`).join('')}
        </div>
      </div>`;
  }

  function planStartHtml(plan, all) {
    if (!all.length) return '<div class="bp-card"><div class="muted-empty">Once you hold a position, you can set the mix you work toward here.</div></div>';
    const amount = plan.expected?.amount;
    const hasRecent = recentBuyWeights(all).size > 0;
    const preset = state.planPreset || (hasRecent ? 'recent' : 'equal');
    const chips = [
      hasRecent ? ['recent', 'Like my last 6 buys'] : null,
      ['equal', 'Equal split'],
      ['own', 'My own'],
    ].filter(Boolean);
    return `
      <div class="bp-card bp-start">
        <div class="bp-eyebrow">Next step</div>
        <div class="bp-title">Give your ${amount ? wholeEur(roundAmount(amount)) : 'monthly buy'} a direction.</div>
        <div class="bp-muted">Pick a target mix once. Each month you get one line: what to buy.</div>
        <div class="bp-chips" role="group" aria-label="Start from">
          ${chips.map(([key, label]) => `<button type="button" class="bp-chip${key === preset ? ' is-on' : ''}" data-plan-preset="${key}" aria-pressed="${key === preset}">${label}</button>`).join('')}
        </div>
        <button class="btn btn-primary bp-wide" type="button" data-mix-open>Set target mix</button>
        <div class="bp-foot">About a minute. Nothing gets sold.</div>
      </div>`;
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

  // The amount field. `label` says what the money is for; the note says the
  // monthly amount stays, with a way to make this the monthly amount.
  function planOnceEditorHtml(plan, label) {
    const once = planOnce(plan);
    const usual = plan.expected?.amount;
    let note = usual ? `Just this once. Your monthly ${wholeEur(roundAmount(usual))} stays.` : 'Just this once.';
    if (once && Math.round(once) !== Math.round(plan.monthly_amount || 0)) {
      note += ` <button class="bp-link" type="button" data-plan-monthly="${Math.round(once)}">Make ${wholeEur(once)} my monthly amount</button>`;
    } else if (!once && plan.monthly_amount) {
      note += ` <button class="bp-link" type="button" data-plan-monthly="">Follow my buys again</button>`;
    }
    return `
      <div class="bp-amount">
        <label for="plan-once">${label}</label>
        <span class="tax-adjust-field plan-amount-field">
          <em aria-hidden="true">€</em>
          <input id="plan-once" type="number" inputmode="decimal" min="1" step="50" value="${once ?? ''}" placeholder="${usual ? Math.round(usual) : '500'}">
        </span>
        <small>${note}</small>
      </div>`;
  }

  // What to buy for `amount`, with the cost line and why. null when nothing
  // on the list is below its target (or the money buys not one share).
  function suggestionParts(plan, parts, amount, leftNote) {
    const targets = state.plan.targets;
    const { buys, spent, left } = planMath.suggestBuys(parts.buy, targets, amount, { outside: parts.outside });
    if (!buys.length) return null;
    const byKey = new Map(parts.buy.map((p) => [p.key, p]));
    const scope = parts.whole ? 'everything you own' : 'the funds you buy';
    const fee = typicalOrderFee();
    const main = buys.reduce((a, b) => (b.eur > a.eur ? b : a));
    const p = byKey.get(main.key);
    const now = parts.base ? (p.value / parts.base) * 100 : 0;
    const why = buys.length === 1
      ? `<b>Why:</b> ${escapeHtml(positionTitle(p.name))} is ${pct(now)} of ${scope}. Your target is ${pct(targets[p.key] || 0)}.`
      : `<b>Why:</b> these are furthest below your targets. ${escapeHtml(positionTitle(p.name))} is ${pct(now)} of ${scope}, target ${pct(targets[p.key] || 0)}.`;
    return {
      many: buys.length > 1,
      lines: buys.map((b) => `<span>${formatShares(b.shares)} × ${escapeHtml(positionTitle(byKey.get(b.key).name))}</span>`).join(''),
      cost: `${formatEur(spent)}${fee != null ? ` + ${formatEur(fee * buys.length)} fee` : ''}${left >= 1 ? ` · ${leftNote(left)}` : ''}`,
      why,
    };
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

  function brokerBtn(cls = 'btn btn-primary') {
    const b = buyBroker();
    return `<a class="${cls}" href="${b.url}" target="_blank" rel="noopener">Open ${b.name}</a>`;
  }

  // Not bought yet this month: what to buy.
  function planBuyHtml(plan, all, parts) {
    const once = planOnce(plan);
    const amount = once || plan.expected?.amount;
    const current = plan.today.slice(0, 7);
    const amountBtn = `<button class="btn btn-outline" type="button" data-plan-amount>${state.planAmountOpen ? 'Done' : 'Other amount'}</button>`;
    const editor = state.planAmountOpen ? planOnceEditorHtml(plan, 'Amount this month') : '';
    const eyebrow = `<div class="bp-eyebrow">Buy this month${once ? ` · ${wholeEur(once)} this time` : ''}</div>`;
    if (!amount) {
      return `
        <div class="bp-card">
          ${eyebrow}
          <div class="bp-muted">After three months with a buy, the plan knows your usual amount. Or type what you want to put in.</div>
          <div class="bp-btns">${amountBtn}</div>
          ${editor}
        </div>`;
    }
    const s = suggestionParts(plan, parts, amount, (left) => `${wholeEur(left)} carries to ${planMonthName(planMath.shiftMonth(current, 1))}`);
    if (!s) {
      return `
        <div class="bp-card">
          ${eyebrow}
          <div class="bp-big">Nothing needed</div>
          <div class="bp-muted">${nothingNeededText(parts)}</div>
          <div class="bp-btns">${amountBtn}</div>
          ${editor}
        </div>`;
    }
    return `
      <div class="bp-card">
        ${eyebrow}
        <div class="bp-big${s.many ? ' is-list' : ''}">${s.lines}</div>
        <div class="bp-muted">${s.cost}</div>
        <div class="bp-why"><div>${s.why}</div></div>
        <div class="bp-btns">${brokerBtn()}${amountBtn}</div>
        ${editor}
      </div>`;
  }

  // After this month's buy: room for an extra one, on the same mix. Kept
  // quiet: one row with the amount, then a plain list of what to buy.
  function planExtraHtml(plan, parts) {
    const once = planOnce(plan);
    if (!state.planExtraOpen && !once) {
      return '<button class="bp-extra-open" type="button" data-plan-extra>+ Buy extra</button>';
    }
    let body = '<div class="bp-extra-hint">Type an amount to see what to buy.</div>';
    if (once) {
      const s = suggestionParts(plan, parts, once, (left) => `${wholeEur(left)} left over`);
      body = s
        ? `<div class="bp-extra-list">${s.lines}</div>
           <div class="bp-extra-foot">
             <span>${s.cost}</span>
             ${brokerBtn('bp-extra-go')}
           </div>`
        : `<div class="bp-extra-hint">${nothingNeededText(parts)}</div>`;
    }
    return `
      <div class="bp-extra">
        <div class="bp-extra-head">
          <span class="bp-eyebrow">Extra buy</span>
          <span class="tax-adjust-field plan-amount-field">
            <em aria-hidden="true">€</em>
            <input id="plan-once" type="number" inputmode="decimal" min="1" step="50" value="${once ?? ''}" placeholder="${Math.round(plan.expected?.amount || 500)}" aria-label="How much extra">
          </span>
          <button class="bp-extra-close" type="button" data-plan-extra aria-label="Close extra buy">×</button>
        </div>
        ${body}
      </div>`;
  }

  // Months with a buy since the mix was set (this one included once in).
  function buysSinceMix(plan) {
    const from = plan.set_at ? plan.set_at.slice(0, 7) : plan.today.slice(0, 7);
    return (plan.habit?.months || []).filter((m) => m.bought && m.month >= from).length;
  }

  // Bought this month: what went in, what it did, how far the road is.
  function planDoneHtml(plan, all, parts) {
    const month = plan.this_month;
    const current = month.month;
    const bought = plan.buys?.[current] || [];
    const total = bought.reduce((s, b) => s + b.eur, 0);
    const line = bought.length
      ? `${bought.map((b) => buyLine(b, all)).join(' + ')} · ${formatEur(total)} with fee`
      : `${formatEur(month.bought)} added`;
    const targets = state.plan.targets;
    const scope = parts.whole ? 'of everything you own' : 'of the funds you buy';

    // The fund this month's money went to most, before and after.
    let effect = '';
    const inBuy = bought
      .map((b) => ({ b, p: planPositionFor(b, parts.buy) }))
      .filter((x) => x.p);
    if (inBuy.length && parts.base > 0) {
      const added = inBuy.reduce((s, x) => s + (x.b.eur - x.b.fee), 0);
      const perKey = new Map();
      inBuy.forEach((x) => perKey.set(x.p.key, (perKey.get(x.p.key) || 0) + x.b.eur - x.b.fee));
      const [key, eur] = [...perKey.entries()].reduce((a, b) => (b[1] > a[1] ? b : a));
      const p = parts.buy.find((x) => x.key === key);
      const before = ((p.value - eur) / (parts.base - added)) * 100;
      const after = (p.value / parts.base) * 100;
      const fmt = Math.round(before) === Math.round(after) ? (v) => `${v.toFixed(1)}%` : pct;
      effect = `<div class="bp-between"><span><b>${escapeHtml(positionTitle(p.name))} ${fmt(before)} → ${fmt(after)}</b> ${scope}</span><span class="bp-nowrap">goal ${pct(targets[key] || 0)}</span></div>`;
    }

    const amount = plan.expected?.amount;
    const toGo = planMonthsToGo(parts, targets, amount);
    const done = Math.max(1, buysSinceMix(plan));
    let road = '';
    if (toGo === 0) {
      road = '<div class="bp-small">You are on your mix. Each buy keeps you there.</div>';
    } else if (toGo != null) {
      const totalSteps = done + toGo;
      const steps = totalSteps <= 24
        ? `<div class="bp-steps">${Array.from({ length: totalSteps }, (_, i) => `<span${i < done ? ' class="is-done"' : ''}></span>`).join('')}</div>`
        : `<div class="bp-steps is-bar"><span style="width:${(done / totalSteps) * 100}%"></span></div>`;
      road = `${steps}<div class="bp-between bp-small"><span>${done} of ${totalSteps} buys toward your mix</span><span class="bp-nowrap">around ${monthYear(planMath.shiftMonth(current, toGo))}</span></div>`;
    } else if (amount) {
      road = `<div class="bp-small">At ${wholeEur(amount)} a month your mix is more than 20 years away without selling.</div>`;
    }
    return `
      <div class="bp-card">
        <div class="bp-big">${planMonthName(current)} is in.</div>
        <div class="bp-muted">${line}</div>
        ${effect || road ? `<div class="bp-why">${effect}${road}</div>` : ''}
        ${planExtraHtml(plan, parts)}
      </div>`;
  }

  function mixBarHtml(segments, colors, { thin = false, hold = new Set() } = {}) {
    return `<div class="bp-bar${thin ? ' is-thin' : ''}" aria-hidden="true">${segments
      .filter((s) => s.w > 0.001)
      .map((s) => `<span class="${hold.has(s.key) ? 'is-hold' : ''}" style="flex:${s.w};background-color:${colors.get(s.key) || '#94a3b8'}"></span>`)
      .join('')}</div>`;
  }

  // The mix: now and where the buys take it. Shown over everything you own
  // or over the funds you buy; the targets are kept the way they were set.
  function planMixHtml(plan, all, parts, colors) {
    const targets = state.plan.targets;
    const hold = planHold();
    const amount = plan.expected?.amount;
    const months = planMonthsToGo(parts, targets, amount);
    const view = parts.held.length ? (state.planMixView || (parts.whole ? 'all' : 'buying')) : 'buying';
    const total = all.reduce((s, p) => s + p.value, 0);
    const setSum = parts.buy.reduce((s, p) => s + (Number(targets[p.key]) || 0), 0) || 100;

    let rows;
    if (view === 'buying') {
      rows = parts.buy.map((p) => ({
        p,
        now: parts.buyValue ? (p.value / parts.buyValue) * 100 : 0,
        goal: ((Number(targets[p.key]) || 0) / setSum) * 100,
      }));
    } else {
      // Funds on hold keep their value while the total grows by the buys.
      const future = total + (months && amount ? months * amount : 0);
      const heldGoal = parts.whole ? Math.max(0, 100 - setSum) : (parts.heldValue / future) * 100;
      rows = all.map((p) => {
        const held = hold.has(p.key);
        let goal;
        if (held) goal = parts.heldValue ? (p.value / parts.heldValue) * heldGoal : 0;
        else goal = parts.whole ? Number(targets[p.key]) || 0 : ((Number(targets[p.key]) || 0) / setSum) * (100 - heldGoal);
        return { p, now: total ? (p.value / total) * 100 : 0, goal, held };
      });
    }

    const current = plan.today.slice(0, 7);
    const done = plan.this_month?.state === 'done';
    let goalLabel = 'Target';
    let togo = '';
    if (mixNeedsSelling(parts, targets)) togo = 'needs a sale';
    else if (months === 0) togo = 'on target';
    else if (months != null) {
      goalLabel = `Target · around ${monthYear(planMath.shiftMonth(current, done ? months : months - 1))}`;
      togo = `${months} buy${months === 1 ? '' : 's'} to go`;
    } else if (amount) togo = '20+ years';

    const seg = parts.held.length ? `
      <div class="seg seg-compact bp-seg" id="plan-mix-view" role="group" aria-label="Show the mix of">
        <button type="button" class="${view === 'all' ? 'active' : ''}" data-plan-view="all">Everything</button>
        <button type="button" class="${view === 'buying' ? 'active' : ''}" data-plan-view="buying">Funds I buy</button>
      </div>` : '';
    return `
      <div class="bp-card">
        <div class="bp-between"><div class="bp-eyebrow">Your mix</div>${seg}</div>
        <div class="bp-barlabel"><span>Now</span></div>
        ${mixBarHtml(rows.map((r) => ({ key: r.p.key, w: r.now })), colors, { hold })}
        <div class="bp-barlabel"><span>${goalLabel}</span><span>${togo}</span></div>
        ${mixBarHtml(rows.map((r) => ({ key: r.p.key, w: r.goal })), colors, { thin: true, hold })}
        <div class="bp-legend">
          ${rows.map((r) => `
            <div>
              <i class="${r.held ? 'is-hold' : ''}" style="background-color:${colors.get(r.p.key)}"></i>
              <span>${escapeHtml(positionTitle(r.p.name))}</span>${r.held ? '<em class="bp-tag">hold</em>' : ''}
              <b>${pct(r.now)}${r.held ? '' : ` <small>→ ${pct(r.goal)}</small>`}</b>
            </div>`).join('')}
        </div>
        <div class="bp-between bp-mix-foot">
          <span>${view === 'buying' && parts.held.length ? `On hold, not counted here: ${parts.held.map((p) => escapeHtml(positionTitle(p.name))).join(', ')}.` : ''}</span>
          <button class="btn btn-ghost btn-tiny" type="button" data-mix-open>Edit mix</button>
        </div>
      </div>`;
  }

  // The next round number worth reaching: months bought, or euros added.
  function nextMark(plan) {
    const habit = plan.habit;
    if (!habit?.months?.length) return '';
    const current = plan.today.slice(0, 7);
    const doneNow = plan.this_month?.state === 'done';
    const when = (buys) => {
      const offset = doneNow ? buys : buys - 1;
      if (offset <= 0) return 'this month';
      const key = planMath.shiftMonth(current, offset);
      return `in ${offset >= 11 ? monthYear(key) : planMonthName(key)}`;
    };
    const marks = [3, 6, 12, 24, 36, 48, 60, 72, 84, 96, 108, 120, 150, 180, 240, 300];
    const count = marks.find((m) => m > habit.bought);
    let best = count ? { buys: count - habit.bought, text: `${count} months bought` } : null;
    const amount = plan.expected?.amount;
    if (amount && !state.hideAmounts) {
      const euros = [1000, 2500, 5000, 10000, 25000, 50000, 75000, 100000, 150000, 200000, 250000, 300000, 400000, 500000, 750000, 1000000];
      const goal = euros.find((e) => e > (plan.invested || 0));
      if (goal) {
        const buys = Math.ceil((goal - (plan.invested || 0)) / amount);
        if (!best || buys < best.buys) best = { buys, text: `${wholeEur(goal)} added` };
      }
    }
    return best ? `Next mark: ${best.text}, ${when(best.buys)}.` : '';
  }

  function habitGridHtml(plan, years) {
    const habit = plan.habit;
    const current = plan.today.slice(0, 7);
    const byMonth = new Map(habit.months.map((m) => [m.month, m]));
    const lastYear = Number(current.slice(0, 4));
    const firstYear = Math.max(Number(habit.first.slice(0, 4)), lastYear - years + 1);
    const letters = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
    let html = `<span></span>${letters.map((l) => `<span class="bp-h">${l}</span>`).join('')}`;
    for (let y = firstYear; y <= lastYear; y++) {
      html += `<span>${y}</span>`;
      for (let m = 1; m <= 12; m++) {
        const key = `${y}-${String(m).padStart(2, '0')}`;
        const info = byMonth.get(key);
        let cls = 'is-none';
        let label = planMonthName(key, { month: 'short', year: 'numeric' });
        if (key === current) {
          cls = info?.bought ? 'is-new' : 'is-now';
          label += info?.bought ? ' · bought' : ' · open';
        } else if (key >= habit.first && key < current) {
          cls = info?.bought ? '' : 'is-miss';
          label += info?.bought ? ' · bought' : ' · no buy';
        }
        html += `<span class="bp-d ${cls}" title="${label}"${cls === 'is-none' ? '' : ` data-plan-history="${key}"`}></span>`;
      }
    }
    return `<div class="bp-months">${html}</div>`;
  }

  function planHabitHtml(plan, { big }) {
    const habit = plan.habit;
    if (!habit?.months?.length) {
      return `
        <div class="bp-card">
          <div class="bp-eyebrow">Your habit</div>
          <div class="bp-muted">Your first monthly buy starts the habit. After three months the plan knows your usual amount and day.</div>
        </div>`;
    }
    const expected = plan.expected;
    const sentence = expected?.amount
      ? `You add about <em>${wholeEur(roundAmount(expected.amount))}</em> around the <em>${ordinalDay(expected.day)}</em> of each month.`
      : 'Once you buy three months running, the plan learns your amount and day.';
    const mark = nextMark(plan);
    const chevron = '<span class="bp-more">All buys<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></span>';
    if (big) {
      return `
        <div class="bp-card bp-habit" role="button" tabindex="0" data-plan-history="" aria-label="Your buys, month by month">
          <div class="bp-between"><div class="bp-eyebrow">Your habit</div>${chevron}</div>
          <div class="bp-habit-line">${sentence}</div>
          ${habitGridHtml(plan, 3)}
          <div class="bp-stats">
            <div><b>${habit.bought} of ${habit.of}</b>months bought</div>
            <div><b>${habit.streak}</b>in a row</div>
            <div><b>${wholeEur(plan.invested || 0)}</b>added by you</div>
          </div>
          ${mark ? `<div class="bp-foot is-left">${mark}</div>` : ''}
        </div>`;
    }
    return `
      <div class="bp-card bp-habit" role="button" tabindex="0" data-plan-history="" aria-label="Your buys, month by month">
        <div class="bp-between"><div class="bp-eyebrow">Your habit</div>${chevron}</div>
        <div class="bp-habit-line is-small">${sentence}</div>
        ${habitGridHtml(plan, 2)}
        <div class="bp-small bp-stat-line"><b>${habit.bought} of ${habit.of}</b> months bought · <b>${habit.streak}</b> in a row · ${wholeEur(plan.invested || 0)} added</div>
        ${mark ? `<div class="bp-foot is-left">${mark}</div>` : ''}
      </div>`;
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

    // Then and now, in today's colors (funds since sold in grey).
    let compare = '<div class="bp-card bp-then"><div class="bp-eyebrow">A year ago and now</div><div class="bp-muted">Loading…</div></div>';
    if (thenData) {
      const keys = all.map((p) => p.key);
      thenData.rows.forEach((r) => { if (!keys.includes(r.key)) keys.push(r.key); });
      const colors = mixColors(all.map((p) => p.key));
      thenData.rows.forEach((r) => { if (!colors.has(r.key)) colors.set(r.key, '#94a3b8'); });
      const thenTotal = thenData.rows.reduce((s, r) => s + r.value, 0);
      const nowTotal = all.reduce((s, p) => s + p.value, 0);
      const order = (rows) => keys.map((k) => rows.find((r) => r.key === k)).filter(Boolean);
      compare = `
        <div class="bp-card bp-then">
          <div class="bp-eyebrow">A year ago and now</div>
          <div class="bp-barlabel"><span>${formatDay(thenData.date)}</span><span>${wholeEur(thenTotal)}</span></div>
          ${mixBarHtml(order(thenData.rows).map((r) => ({ key: r.key, w: r.value })), colors)}
          <div class="bp-barlabel"><span>Today</span><span>${wholeEur(nowTotal)}</span></div>
          ${mixBarHtml(all.map((p) => ({ key: p.key, w: p.value })), colors)}
          <div class="bp-legend">
            ${keys.map((k) => {
              const t = thenData.rows.find((r) => r.key === k);
              const n = all.find((p) => p.key === k);
              const name = (n || t).name;
              return `<div><i style="background:${colors.get(k)}"></i><span>${escapeHtml(positionTitle(name))}</span><b>${t && thenTotal ? pct((t.value / thenTotal) * 100) : '—'} <small>→ ${n && nowTotal ? pct((n.value / nowTotal) * 100) : 'sold'}</small></b></div>`;
            }).join('')}
          </div>
        </div>`;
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
        const dot = open ? 'is-now' : m.bought ? '' : 'is-miss';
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
          <div class="bp-hist-row${m.bought ? '' : ' is-quiet'}" data-buys-month="${m.month}">
            <span class="bp-d ${dot}"></span>
            <span class="bp-hist-month">${planMonthName(m.month, { month: 'short' })}</span>
            <span class="bp-hist-what">${what}</span>
            <span class="bp-hist-eur">${figure}</span>
          </div>`;
      }).join('');
      return `
        <div class="bp-hist-year">
          <div class="bp-hist-head"><strong>${year}</strong><span>${bought} month${bought === 1 ? '' : 's'} bought · ${wholeEur(added)} added</span></div>
          <div class="bp-card bp-hist-list">${rows}</div>
        </div>`;
    }).join('');

    const body2 = body.closest('.dialog-body');
    const keep = body2 ? body2.scrollTop : 0;
    body.innerHTML = `
      <div class="bp-hist-summary"><b>${habit.bought} of ${habit.of}</b> months bought · <b>${habit.streak}</b> in a row · ${wholeEur(plan.invested || 0)} added by you</div>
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
      if (e.target.closest('[data-plan-amount]')) {
        state.planAmountOpen = !state.planAmountOpen;
        renderPlan();
        if (state.planAmountOpen) $('plan-once')?.focus();
        return;
      }
      if (e.target.closest('[data-plan-extra]')) {
        const open = !(state.planExtraOpen || planOnce(state.plan));
        state.planExtraOpen = open;
        if (!open) setPlanOnce(state.plan, null);
        renderPlan();
        if (open) $('plan-once')?.focus();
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
      const history = e.target.closest('[data-plan-history]');
      if (history) openBuysHistory(history.dataset.planHistory || null);
    });
    page.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.bp-habit')) {
        e.preventDefault();
        openBuysHistory(null);
      }
    });
    // Typing an amount and then tapping a button: the field's change comes
    // on pointerdown, before the click. Redrawing then would swallow the
    // click, so the redraw waits until the press is over.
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
    page.addEventListener('change', (e) => {
      if (e.target.id !== 'plan-once') return;
      const value = Number(e.target.value);
      setPlanOnce(state.plan, value > 0 ? value : null);
      if (pressing) redraw = true;
      else renderPlan();
    });
  }
