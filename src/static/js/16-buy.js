  // ─── The Buy page ─────────────────────────────────────────────────
  // Four panels, each with one job: the next buy, ready to place, and what it
  // brings; the run of months; where a year of buying leads, with a dot to
  // pull; and the mix the buys work toward. A phone gets the figures and leaves
  // out what explains them (.buy-more in styles.css). The frame is written once and its
  // pieces are filled, so typing or pulling is never cut off by new prices.

  // A one-off amount for the next buy. Kept on this device until the month's
  // buys change, so it survives a trip to the broker and back but never
  // carries over to the buy after it.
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

  function daysBetween(from, to) {
    return Math.round((parseDayMs(to) - parseDayMs(from)) / 86400000);
  }

  // The buy to prepare: this month's while it is open, next month's once it
  // is in.
  function nextBuy(plan) {
    const current = plan.today.slice(0, 7);
    const month = plan.this_month || {};
    const done = month.state === 'done';
    const partly = !done && month.bought > 0;
    const usual = plan.expected?.amount || 0;
    const base = roundAmount(partly ? Math.max(0, usual - month.bought) : usual);
    // A draft belongs to the buys it was typed after.
    const since = `${current} ${month.bought || 0}`;
    const amount = (state.buyDraft?.since === since ? state.buyDraft.amount : null) ?? planOnce(plan) ?? base;
    return {
      done,
      partly,
      since,
      usual,
      base,
      amount,
      changed: Math.round(amount) !== Math.round(base),
      month: done ? planMath.shiftMonth(current, 1) : current,
      day: done ? plan.next_buy_day : plan.buy_day,
      // This month only counts once: a second buy in it adds no month.
      counts: done || !partly,
    };
  }

  function buyModel() {
    const plan = state.plan;
    const all = planPositions();
    const parts = hasSavedMix() ? mixParts(all, planHold(), planMixMode()) : null;
    const next = nextBuy(plan);
    let order = null;
    if (parts && next.amount > 0) order = planMath.suggestBuys(parts.buy, plan.targets, next.amount, { outside: parts.outside });
    const added = order?.buys.length ? new Map(order.buys.map((b) => [b.key, b.eur])) : null;
    const pace = planPace(plan).value;
    const months = parts ? planMonthsToGo(parts, plan.targets, pace) : null;
    const rows = parts ? mixRows(all, parts, parts.whole ? 'all' : 'buying', { months, amount: pace / 12, added }) : [];
    return { plan, all, parts, next, order, added, months, rows };
  }

  // ── The frame ──

  function buyFrameHtml() {
    const seg = (id, label, options) => `
      <div class="buy-choice"><span>${label}</span><div class="seg seg-compact" id="${id}" role="group" aria-label="${label}">
        ${options.map(([value, text]) => `<button type="button" data-value="${value}">${text}</button>`).join('')}
      </div></div>`;
    return `
      <div class="buy-top">
        <div class="panel buy-next" id="buy-next">
          <div class="panel-header" id="buy-head"></div>
          <div id="buy-done"></div>
          <div class="panel-body">
            <div class="buy-amount">
              ${stepperHtml('buy-amount', 'Amount for this buy')}
              <span class="buy-note" id="buy-note"></span>
            </div>
            <div id="buy-orders"></div>
          </div>
          <div class="buy-does" id="buy-does"></div>
          <div class="buy-foot" id="buy-foot"></div>
        </div>
        <div class="panel" id="buy-run"></div>
      </div>
      <div class="panel" id="buy-future">
        <div class="panel-header">
          <div>
            <div class="panel-kicker">If you keep buying every year</div>
            <h2>Where it takes you</h2>
          </div>
        </div>
        <div class="panel-body">
          <div class="buy-compare">
            <div class="buy-side" id="future-now"></div>
            <div class="buy-side is-what">
              <div class="buy-side-label"><i></i>What if</div>
              <div class="buy-side-value" id="future-what"></div>
              <div class="buy-side-sub">${stepperHtml('future-amount', 'What-if amount a year')}<span class="buy-more">a year</span></div>
            </div>
            <div class="buy-side-actions" id="future-actions"></div>
          </div>
          <div class="future-like"><span>What if every year is like</span><div id="future-like"></div></div>
          <div class="future-chart" id="future-chart">
            <svg id="future-svg" aria-hidden="true"></svg>
            <div class="future-dot" id="future-dot" role="slider" tabindex="0" aria-label="What-if amount a year" aria-valuemin="0" aria-valuemax="${FUTURE_MAX}"><span>Pull me</span></div>
            <div class="chart-tooltip future-tip" id="future-tip" hidden></div>
          </div>
          <div class="buy-choices">
            ${seg('future-years', 'Look ahead', [[5, '5y'], [10, '10y'], [20, '20y']])}
            ${seg('future-growth', 'Growth a year', [[0, '0%'], [3, '3%'], [5, '5%'], [7, '7%']])}
          </div>
        </div>
        <div class="buy-goals" id="buy-goals"></div>
      </div>
      <div class="panel" id="buy-mix"></div>`;
  }

  function stepperHtml(id, label) {
    const sign = (d, text, path) => `<button class="stepper-btn" type="button" data-step="${d}" data-step-for="${id}" aria-label="${text}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="${path}"/></svg></button>`;
    return `<span class="stepper">${sign(-1, 'Less', 'M6 12h12')}<label class="stepper-field"><em>€</em><input id="${id}" type="text" inputmode="numeric" autocomplete="off" aria-label="${label}"></label>${sign(1, 'More', 'M6 12h12M12 6v12')}</span>`;
  }

  function fillStepper(id, amount) {
    const input = $(id);
    input.readOnly = state.hideAmounts;
    if (document.activeElement !== input || state.hideAmounts) input.value = state.hideAmounts ? HIDDEN_QTY : formatNumber(Math.round(amount), 0);
    input.style.width = `${Math.max(2, input.value.length) + 0.1}ch`;
  }

  function renderPlan() {
    const el = $('plan-page');
    if (!el) return;
    renderHistoryBuysRow();
    if (!state.plan?.today) {
      el.innerHTML = '';
      return;
    }
    if (!$('buy-next')) {
      el.innerHTML = buyFrameHtml();
      futureSize.observe($('future-chart'));
      bindFutureDot();
    }
    renderNextBuy();
    renderFuture();
  }

  // ── The next buy ──

  const TICK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

  // Everything the amount changes: the order, what it brings, and the mix.
  function renderNextBuy() {
    const m = buyModel();
    const { plan, next } = m;
    setHtml($('buy-head'), nextHeadHtml(plan, next));
    setHtml($('buy-done'), doneHtml(plan, m.all, next));
    fillStepper('buy-amount', next.amount);
    setHtml($('buy-note'), nextNoteHtml(plan, next));
    setHtml($('buy-orders'), ordersHtml(m));
    setHtml($('buy-does'), bringsHtml(m));
    setHtml($('buy-foot'), nextFootHtml(m));
    setHtml($('buy-run'), runHtml(plan, next));
    if (setHtml($('buy-mix'), m.parts ? mixHtml(m) : startHtml(m.all))) $('buy-mix').querySelectorAll('.seg').forEach(syncSegIndicator);
  }

  function nextHeadHtml(plan, next) {
    let when = '';
    if (next.day) {
      const days = daysBetween(plan.today, next.day);
      if (days > 1) when = `in ${days} days`;
      else if (days === 1) when = 'tomorrow';
      else if (days === 0) when = 'today';
      else when = `<span class="is-late">${-days} day${days === -1 ? '' : 's'} late</span>`;
    }
    return `
      <div>
        <div class="panel-kicker">${monthYear(next.month)}</div>
        <h2>Your next buy</h2>
      </div>
      ${when ? `<div class="buy-when"><strong>${when}</strong><small>${shortDate(next.day)}</small></div>` : ''}`;
  }

  function doneHtml(plan, all, next) {
    if (!next.done && !next.partly) return '';
    const current = plan.today.slice(0, 7);
    const buys = plan.buys?.[current] || [];
    return `
      <button class="buy-done" type="button" data-plan-history="${current}">
        <span class="buy-tick">${TICK_SVG}</span>
        <span><strong>${planMonthName(current)} is ${next.done ? 'in' : 'partly in'}</strong> <span class="buy-more">${buys.map((b) => buyLine(b, all)).join(', ')}</span></span>
        <b>${formatEur(plan.this_month.bought)}</b>
      </button>`;
  }

  function nextNoteHtml(plan, next) {
    if (next.changed) return `Just this once${next.base ? ` · <button class="plan-link" type="button" data-buy-reset>back to ${wholeEur(next.base)}</button>` : ''}${next.amount > 0 && !next.partly ? `<span class="buy-monthly"> · <button class="plan-link" type="button" data-plan-monthly="${Math.round(next.amount)}">every month</button></span>` : ''}`;
    if (!next.base) return 'Type what you want to put in';
    if (next.partly) return 'What is left of your usual amount';
    if (plan.monthly_amount) return 'Your monthly amount<span class="buy-monthly"> · <button class="plan-link" type="button" data-plan-monthly="">follow my buys</button></span>';
    return '<span class="buy-more">What you usually put in</span>';
  }

  function nothingNeededText(parts) {
    return mixNeedsSelling(parts, state.plan.targets)
      ? 'Your targets leave less for the funds on hold than they already are. Buying alone cannot get there: lower a target or buy a held fund again.'
      : 'Everything is on or above its target. Buy what you like, or keep the money for later.';
  }

  function ordersHtml({ parts, next, order, all }) {
    const note = (text) => `<p class="buy-empty">${text}</p>`;
    if (!all.length) return note('Once you hold a fund, this shows what to buy.');
    if (!parts) return note('Choose your mix below and this shows exactly what to buy.');
    if (!(next.amount > 0)) return note('Set an amount to see what it buys.');
    if (!order?.buys.length) {
      const cheapest = Math.min(...parts.buy.filter((p) => state.plan.targets[p.key] > 0 && p.price > 0).map((p) => p.price));
      return note(Number.isFinite(cheapest) && cheapest > next.amount
        ? `Not enough for one share yet: that takes ${formatEur(cheapest)}.`
        : nothingNeededText(parts));
    }
    const fee = typicalOrderFee();
    const rest = [
      fee != null ? `about ${formatEur(fee * order.buys.length)} in fees` : '',
      order.left >= 1 ? `${wholeEur(order.left)} stays over` : '',
    ].filter(Boolean).join(' · ');
    return `
      <div class="buy-orders">
        ${order.buys.map((b) => {
          const p = parts.buy.find((x) => x.key === b.key);
          return `
            <div class="buy-order">
              <b class="buy-order-qty">${formatShares(b.shares)}<i>×</i></b>
              <span><strong title="${escapeHtml(p.name)}">${escapeHtml(positionTitle(p.name))}</strong><small>${[shortTicker(p.ticker), `${formatEur(p.price)} a share`].filter(Boolean).map(escapeHtml).join(' · ')}</small></span>
              <b>${formatEur(b.eur)}</b>
            </div>`;
        }).join('')}
      </div>
      ${rest ? `<p class="buy-rest">${rest.replace(/^./, (c) => c.toUpperCase())}</p>` : ''}`;
  }

  const ROUND_SUMS = [1000, 2500, 5000, 10000, 25000, 50000, 75000, 100000, 150000, 200000, 250000, 300000, 400000, 500000, 750000, 1000000, 1500000, 2000000, 3000000, 5000000];

  // What this buy brings, each as before → after on its way to a mark.
  function bringsHtml({ plan, parts, next, order, rows }) {
    if (!(next.amount > 0)) return '';
    const part = (value, from, to) => Math.max(0, Math.min(100, ((value - from) / (to - from)) * 100));
    const item = (label, before, after, mark, now, then) => `
      <div>
        <span class="buy-does-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
        <span class="buy-does-value">${before} <i>→</i> <b>${after}</b></span>
        <span class="buy-does-bar" aria-hidden="true"><i class="is-gain" style="width:${then}%"></i><i style="width:${now}%"></i></span>
        <small>${mark}</small>
      </div>`;
    const items = [];
    const streak = plan.habit?.streak;
    if (streak != null) {
      const after = streak + (next.counts ? 1 : 0);
      const { last, goal } = runLevel(streak);
      items.push(item('Months in a row', streak, after, `next level at ${goal}`, part(streak, last, goal), part(after, last, goal)));
    }
    if (parts && order?.buys.length) {
      const top = order.buys.reduce((a, b) => (b.eur > a.eur ? b : a));
      const row = rows.find((r) => r.p.key === top.key);
      const scale = Math.max(row.goal, row.after, 1);
      items.push(item(positionTitle(row.p.name), `${row.now.toFixed(1)}%`, `${row.after.toFixed(1)}%`, `target ${pct(row.goal)}`, part(row.now, 0, scale), part(row.after, 0, scale)));
    }
    const invested = plan.invested || 0;
    const goal = ROUND_SUMS.find((v) => v > invested);
    if (goal && !state.hideAmounts) {
      const from = ROUND_SUMS[ROUND_SUMS.indexOf(goal) - 1] || 0;
      const after = invested + (order?.buys.length ? order.spent : next.amount);
      items.push(item('Put in by you', wholeEur(invested), wholeEur(after), `next mark ${wholeEur(goal)}`, part(invested, from, goal), part(after, from, goal)));
    }
    return items.join('');
  }

  const BROKER_SITES = { Saxo: 'https://www.saxotrader.com/', DEGIRO: 'https://trader.degiro.nl/' };

  // Where to place it: the broker that holds the fund, else Saxo once it is
  // connected, else DEGIRO.
  function buyBroker(parts, order) {
    const brokers = new Set((order?.buys || []).map((b) => parts.buy.find((p) => p.key === b.key)?.broker));
    const [only] = brokers;
    const held = new Set((state.holdings || []).filter((h) => !h.is_manual).map((h) => h.broker || 'DEGIRO'));
    const name = brokers.size === 1 && BROKER_SITES[only] ? only
      : state.saxo?.connected || (held.size && [...held].every((b) => b === 'Saxo')) ? 'Saxo' : 'DEGIRO';
    return { name, url: BROKER_SITES[name] };
  }

  function nextFootHtml({ parts, order }) {
    if (!order?.buys.length) return '';
    const broker = buyBroker(parts, order);
    return `
      <a class="btn btn-outline" href="${broker.url}" target="_blank" rel="noopener">Open ${broker.name}${PLAN_ICONS.out}</a>
      <small>You place the order there. It shows up here once it is imported.</small>`;
  }

  // ── The run of months ──

  const RUN_LEVELS = [3, 6, 12, 24, 36, 48, 60, 84, 120, 180, 240, 360];

  function runLevel(streak) {
    const i = RUN_LEVELS.findIndex((n) => n > streak);
    return i < 0
      ? { last: streak, goal: streak + 12 }
      : { last: RUN_LEVELS[i - 1] || 0, goal: RUN_LEVELS[i] };
  }

  function runName(n) {
    if (n < 12) return `${n} months`;
    return n === 12 ? '1 year' : `${n / 12} years`;
  }

  // Twelve arcs, one per month of the current year in the run, over a tint
  // once a full year is behind it; the next one to earn breathes.
  function runRingHtml(streak) {
    const lap = streak > 0 && streak % 12 === 0 ? 12 : streak % 12;
    const r = 50;
    const point = (deg) => {
      const a = ((deg - 90) * Math.PI) / 180;
      return `${(60 + r * Math.cos(a)).toFixed(2)} ${(60 + r * Math.sin(a)).toFixed(2)}`;
    };
    const arcs = Array.from({ length: 12 }, (_, i) => {
      const cls = i < lap ? 'is-in' : i === lap ? 'is-next' : '';
      return `<path class="${cls}" d="M${point(i * 30 + 6)}A${r} ${r} 0 0 1 ${point(i * 30 + 24)}"/>`;
    }).join('');
    return `
      <div class="run-ring${streak > 12 ? ' has-lap' : ''}">
        <svg viewBox="0 0 120 120" aria-hidden="true">${arcs}</svg>
        <span><strong>${streak}</strong><small>month${streak === 1 ? '' : 's'} in a row</small></span>
      </div>`;
  }

  function runHtml(plan, next) {
    const habit = plan.habit;
    const streak = habit?.streak || 0;
    const longest = Math.max(habit?.longest || 0, streak);
    const { goal } = runLevel(streak);
    const togo = goal - streak;
    const there = planMath.shiftMonth(next.month, togo - (next.counts ? 1 : 0));
    const at = RUN_LEVELS.findIndex((n) => n >= goal);
    const shown = RUN_LEVELS.slice(Math.max(0, Math.min(at - 3, RUN_LEVELS.length - 5)), Math.max(5, Math.min(at + 2, RUN_LEVELS.length)));
    const levels = shown.map((n) => {
      const cls = n <= streak ? 'is-in' : n === goal ? 'is-next' : '';
      return `<li class="${cls}"><span>${n <= streak ? TICK_SVG : n < 12 ? n : n / 12}</span><small>${runName(n)}</small></li>`;
    }).join('');
    const record = !longest ? 'Your first buy starts the run'
      : streak >= longest ? 'Your longest run so far' : `Your longest run was ${longest} months`;
    return `
      <div class="panel-header">
        <div>
          <div class="panel-kicker">${record}</div>
          <h2>Your run</h2>
        </div>
        ${habit?.months?.length ? '<button class="btn btn-ghost btn-tiny" type="button" data-plan-history="">All buys</button>' : ''}
      </div>
      <div class="panel-body run-body">
        ${runRingHtml(streak)}
        <div class="run-goal">
          <strong>${togo} more for ${runName(goal)}</strong>
          <small>You get there in ${monthYear(there)}.<span class="buy-more"> How much you buy does not matter, only that you do.</span></small>
        </div>
      </div>
      <ol class="run-levels">${levels}</ol>`;
  }

  // ── Where it takes you ──

  // Euros a year.
  const FUTURE_MAX = 120000;
  const FUTURE_STEP = 500;
  const FUTURE_PAD = { top: 26, right: 26, bottom: 24, left: 46 };

  function futureSetting(key, allowed, fallback) {
    const value = Number(readStored(key, fallback));
    return allowed.includes(value) ? value : fallback;
  }

  function futureModel() {
    const plan = state.plan;
    const years = futureSetting('bp-years', [5, 10, 20], 10);
    const growth = futureSetting('bp-growth', [0, 3, 5, 7], 5);
    const start = planPositions().reduce((s, p) => s + p.value, 0);
    const pace = planPace(plan);
    const now = pace.value;
    const what = state.buyWhat ?? now;
    const months = years * 12;
    return {
      plan, years, growth, months, start, pace, now, what,
      changed: what !== now,
      lineNow: planMath.projectValue(start, now / 12, growth, months),
      lineWhat: planMath.projectValue(start, what / 12, growth, months),
      end: planMath.shiftMonth(plan.today.slice(0, 7), months),
    };
  }

  // €182k, or €1.24M: a figure this far ahead has no use for cents.
  function farEur(value) {
    if (state.hideAmounts) return HIDDEN_EUR;
    if (value >= 1e6) return `€${formatNumber(value / 1e6, 2)}M`;
    return value >= 10000 ? `€${formatNumber(Math.round(value / 1000), 0)}k` : wholeEur(value);
  }

  function renderFuture() {
    if (!$('buy-future')) return;
    const f = futureModel();
    const endNow = f.lineNow[f.months];
    const endWhat = f.lineWhat[f.months];
    const diff = endWhat - endNow;
    setHtml($('future-now'), `
      <div class="buy-side-label"><i></i>Safe guess</div>
      <div class="buy-side-value">${farEur(endNow)}</div>
      <div class="buy-side-sub"><span><b>${wholeEur(f.now)}</b> a year${f.pace.like ? `, ${f.pace.like}` : ''}</span></div>`);
    setHtml($('future-what'), `${farEur(endWhat)}${f.changed ? `<small class="${numberClass(diff)}">${diff < 0 ? '−' : '+'}${farEur(Math.abs(diff))}</small>` : ''}`);
    fillStepper('future-amount', f.what);
    // Your own years, as an answer to "how much will it be".
    const years = planYears(f.plan);
    const chosen = years.find((y) => y.name === state.buyWhatLike && y.value === f.what) || (f.changed ? years.find((y) => y.value === f.what) : f.pace);
    setHtml($('future-like'), years.map((y) => `
      <button type="button" data-future-like="${escapeHtml(y.name)}" aria-pressed="${y === chosen || y.name === chosen?.name}">${y.name}<b>${farEur(y.value)}</b></button>`).join(''));
    // Back is a tap on the year the guess comes from; without years, a button.
    const pick = years.length > 1;
    $('future-like').parentElement.hidden = !pick;
    setHtml($('future-actions'), f.changed && !pick ? '<button class="btn btn-ghost btn-tiny" type="button" data-future-reset>Reset</button>' : '');
    for (const [id, value] of [['future-years', f.years], ['future-growth', f.growth]]) {
      $(id).querySelectorAll('button').forEach((btn) => btn.classList.toggle('active', Number(btn.dataset.value) === value));
      syncSegIndicator($(id));
    }
    setHtml($('buy-goals'), goalsHtml(f));
    drawFuture(f);
  }

  // How long each goal takes, as now and with the what-if amount.
  function goalsHtml(f) {
    const current = f.plan.today.slice(0, 7);
    const goals = ROUND_SUMS.filter((v) => v > f.start * 1.01).slice(0, 3).map((sum) => ({
      name: state.hideAmounts ? HIDDEN_EUR : `${wholeEur(sum)} in total`,
      now: planMath.monthsToValue(f.start, f.now / 12, f.growth, sum),
      what: planMath.monthsToValue(f.start, f.what / 12, f.growth, sum),
    }));
    if (hasSavedMix()) {
      const parts = mixParts(planPositions(), planHold(), planMixMode());
      const now = f.now ? planMonthsToGo(parts, f.plan.targets, f.now) : null;
      goals.push({ name: 'Your mix on target', now, what: f.changed ? planMonthsToGo(parts, f.plan.targets, f.what) : now });
    }
    if (!goals.length) return '';
    const longest = Math.max(12, ...goals.flatMap((g) => [g.now, g.what]).filter((v) => v != null));
    const span = (n) => {
      if (n < 12) return `${n} month${n === 1 ? '' : 's'}`;
      return `${Math.floor(n / 12)}y${n % 12 ? ` ${n % 12}m` : ''}`;
    };
    const bar = (n, cls) => `
      <div class="goal-bar ${cls}">
        <span class="goal-track"><i style="width:${n == null ? 100 : (n / longest) * 100}%"${n == null ? ' class="is-far"' : ''}></i></span>
        <span class="goal-when">${n == null ? 'not in sight' : n === 0 ? 'there now' : `<b>${planMonthName(planMath.shiftMonth(current, n), { month: 'short', year: 'numeric' })}</b> ${span(n)}`}</span>
      </div>`;
    return `
      <h3>When you get there</h3>
      ${goals.map((g) => {
        const sooner = f.changed && g.now != null && g.what != null ? g.now - g.what : 0;
        return `
          <div class="goal">
            <div class="goal-name"><strong>${g.name}</strong>${sooner ? `<small class="${sooner > 0 ? 'positive' : 'negative'}">${span(Math.abs(sooner))} ${sooner > 0 ? 'sooner' : 'later'}</small>` : ''}</div>
            <div>${bar(g.now, '')}${f.changed ? bar(g.what, 'is-what') : ''}</div>
          </div>`;
      }).join('')}
      <p class="buy-rest">${f.growth}% growth a year is an assumption<span class="buy-more">: some years give more, some take it back. The mix is counted at today's prices</span>.</p>`;
  }

  // Where things sit in the chart. While the dot is held the scale stands
  // still, so it stays under the finger.
  let futureScale = null;
  let futureHeld = false;

  function futureLayout(f) {
    const box = $('future-chart');
    const width = box.clientWidth;
    const height = box.clientHeight;
    if (!futureHeld || !futureScale) {
      const past = futurePast(f);
      const top = Math.max(f.lineNow[f.months], f.lineWhat[f.months], ...past.map((p) => p.value));
      const rough = (top * 1.25) / 4;
      const unit = 10 ** Math.floor(Math.log10(Math.max(1, rough)));
      const step = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10].map((n) => n * unit).find((n) => n >= rough);
      futureScale = { past, step, max: step * 4, from: past.length ? past[0].at : 0 };
    }
    const { max, from } = futureScale;
    const plotW = width - FUTURE_PAD.left - FUTURE_PAD.right;
    const plotH = height - FUTURE_PAD.top - FUTURE_PAD.bottom;
    return {
      ...futureScale, width, height, plotW, plotH,
      x: (at) => FUTURE_PAD.left + ((at - from) / (f.months - from)) * plotW,
      y: (value) => FUTURE_PAD.top + (1 - value / max) * plotH,
    };
  }

  // The way here, about one point a month, as months before today; at most
  // half as long as the look ahead.
  function futurePast(f) {
    const data = state.latestPortfolioHistoryData;
    if (!data?.dates?.length) return [];
    const today = parseDayMs(f.plan.today);
    const out = [];
    for (let i = 0; i < data.dates.length; i++) {
      const at = (parseDayMs(data.dates[i]) - today) / (86400000 * 30.4375);
      if (at < -f.months / 2 || at >= 0 || data.values[i] == null) continue;
      if (!out.length || at - out[out.length - 1].at >= 0.9) out.push({ at, value: data.values[i] });
    }
    return out;
  }

  function drawFuture(f = futureModel()) {
    const box = $('future-chart');
    if (!box?.clientWidth) return;
    const l = futureLayout(f);
    const path = (points) => points.map((p, i) => `${i ? 'L' : 'M'}${l.x(p.at).toFixed(1)} ${l.y(p.value).toFixed(1)}`).join('');
    const ahead = (line) => line.map((value, at) => ({ at, value }));
    const base = l.y(0);
    const grid = [0, 1, 2, 3, 4].map((n) => {
      const y = l.y(n * l.step);
      return `<line class="future-grid" x1="${FUTURE_PAD.left}" x2="${l.width - FUTURE_PAD.right}" y1="${y}" y2="${y}"/>${n ? `<text x="${FUTURE_PAD.left - 8}" y="${y + 4}" text-anchor="end">${formatAxisEur(n * l.step, l.step)}</text>` : ''}`;
    }).join('');
    // January of every so many years.
    const [y0, m0] = f.plan.today.split('-').map(Number);
    const every = Math.max(1, Math.ceil((f.months - l.from) / 12 / Math.max(2, l.plotW / 70)));
    let ticks = '';
    for (let y = y0 + Math.ceil(l.from / 12); y <= y0 + f.years + 1; y++) {
      const at = (y - y0) * 12 - (m0 - 1);
      const x = l.x(at);
      if ((y - y0) % every || at < l.from || at > f.months || Math.abs(x - l.x(0)) < 34) continue;
      ticks += `<text x="${x}" y="${l.height - 6}" text-anchor="middle">${y}</text>`;
    }
    const what = path(ahead(f.lineWhat));
    const past = [...l.past, { at: 0, value: f.start }];
    const svg = $('future-svg');
    svg.setAttribute('viewBox', `0 0 ${l.width} ${l.height}`);
    svg.innerHTML = `
      ${grid}${ticks}
      <line class="future-today" x1="${l.x(0)}" x2="${l.x(0)}" y1="${FUTURE_PAD.top - 8}" y2="${base}"/>
      <text x="${l.x(0)}" y="${l.height - 6}" text-anchor="middle" class="is-today">Today</text>
      <linearGradient id="future-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0"/><stop offset="1"/></linearGradient>
      <path class="future-area" d="${path([...past, ...ahead(f.lineWhat)])}L${l.x(f.months)} ${base}L${l.x(past[0].at)} ${base}Z"/>
      <path class="future-past" d="${path(past)}"/>
      <path class="future-now" d="${path(ahead(f.lineNow))}"/>
      <path class="future-what" d="${what}"/>`;
    const dot = $('future-dot');
    dot.style.transform = `translate(${l.x(f.months)}px, ${l.y(f.lineWhat[f.months])}px)`;
    dot.classList.toggle('is-used', f.changed);
    dot.setAttribute('aria-valuenow', String(f.what));
    dot.setAttribute('aria-valuetext', `${wholeEur(f.what)} a year`);
  }

  const futureSize = new ResizeObserver(() => { if (state.plan?.today) drawFuture(); });

  function setFutureAmount(amount) {
    state.buyWhat = Math.max(0, Math.min(FUTURE_MAX, Math.round(amount)));
    renderFuture();
  }

  // Pulling the dot: the amount that makes the line end where the finger is.
  function bindFutureDot() {
    const dot = $('future-dot');
    const box = $('future-chart');
    const tip = $('future-tip');
    let offset = 0;
    dot.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault();
      dot.focus({ preventScroll: true });
      dot.setPointerCapture(e.pointerId);
      futureHeld = true;
      const f = futureModel();
      offset = e.clientY - box.getBoundingClientRect().top - futureLayout(f).y(f.lineWhat[f.months]);
      dot.classList.add('is-held');
      tip.hidden = true;
    });
    dot.addEventListener('pointermove', (e) => {
      if (!futureHeld) return;
      const f = futureModel();
      const l = futureLayout(f);
      const y = e.clientY - box.getBoundingClientRect().top - offset;
      const value = Math.max(0, (1 - (y - FUTURE_PAD.top) / l.plotH) * l.max);
      const idle = planMath.projectValue(f.start, 0, f.growth, f.months)[f.months];
      const perEuro = planMath.projectValue(0, 1 / 12, f.growth, f.months)[f.months];
      const amount = Math.round((value - idle) / perEuro / FUTURE_STEP) * FUTURE_STEP;
      if (Math.max(0, amount) !== f.what) setFutureAmount(amount);
    });
    const letGo = () => {
      if (!futureHeld) return;
      futureHeld = false;
      dot.classList.remove('is-held');
      renderFuture();
    };
    dot.addEventListener('pointerup', letGo);
    dot.addEventListener('pointercancel', letGo);
    dot.addEventListener('lostpointercapture', letGo);
    dot.addEventListener('keydown', (e) => {
      const by = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[e.key];
      if (!by) return;
      e.preventDefault();
      setFutureAmount(futureModel().what + by * FUTURE_STEP);
    });
    // Any month ahead, read off the lines.
    box.addEventListener('pointermove', (e) => {
      if (futureHeld || e.pointerType === 'touch' || e.target.closest('#future-dot')) {
        tip.hidden = true;
        return;
      }
      const f = futureModel();
      const l = futureLayout(f);
      const left = e.clientX - box.getBoundingClientRect().left;
      const at = Math.round(l.from + ((left - FUTURE_PAD.left) / l.plotW) * (f.months - l.from));
      tip.hidden = at < 0 || at > f.months;
      if (tip.hidden) return;
      tip.innerHTML = `<strong>${monthYear(planMath.shiftMonth(f.plan.today.slice(0, 7), at))}</strong><span>Safe guess <b>${farEur(f.lineNow[at])}</b></span>${f.changed ? `<span>What if <b>${farEur(f.lineWhat[at])}</b></span>` : ''}`;
      tip.style.left = `${Math.min(l.x(at) + 10, l.width - tip.offsetWidth - 4)}px`;
      tip.style.top = `${Math.max(4, l.y(f.lineWhat[at]) - tip.offsetHeight - 12)}px`;
    });
    box.addEventListener('pointerleave', () => { tip.hidden = true; });
  }

  // ── The mix ──

  // Each fund as a bar: its share now, what the next buy adds, and a tick at
  // the target.
  function mixBarsHtml(rows, scale) {
    const at = (value) => `${Math.min(100, (value / scale) * 100)}%`;
    return rows.map((r) => `
      <div class="mix-bar${r.held ? ' is-held' : ''}">
        <span class="mix-bar-name" title="${escapeHtml(r.p.name)}">${escapeHtml(positionTitle(r.p.name))}</span>
        <span class="mix-bar-track" aria-hidden="true">
          ${r.after != null && r.after > r.now ? `<i class="is-after" style="width:${at(r.after)}"></i>` : ''}
          <i style="width:${at(r.now)}"></i>
          ${r.goal != null ? `<em style="left:${at(r.goal)}"></em>` : ''}
        </span>
        <span class="mix-bar-value"><b>${r.now < 10 ? r.now.toFixed(1) : Math.round(r.now)}%</b>${r.goal != null ? ` → ${pct(r.goal)}` : ''}</span>
      </div>`).join('');
  }

  function mixHtml({ plan, parts, rows, months, next }) {
    const scale = Math.max(...rows.flatMap((r) => [r.now, r.goal, r.after || 0])) * 1.02 || 1;
    const buying = rows.filter((r) => !r.held);
    const held = rows.filter((r) => r.held);
    const current = plan.today.slice(0, 7);
    let road;
    if (mixNeedsSelling(parts, plan.targets)) road = 'Needs a sale to get there';
    else if (months === 0) road = 'On target';
    else if (months != null) road = `On target around ${monthYear(planMath.shiftMonth(current, months - (next.done ? 0 : 1)))}`;
    else road = planPace(plan).value ? 'More than 20 years away' : 'What your buys work toward';
    const names = parts.held.map((p) => escapeHtml(positionTitle(p.name))).join(', ');
    return `
      <div class="panel-header">
        <div>
          <div class="panel-kicker">${road}</div>
          <h2>Your mix</h2>
        </div>
        <button class="btn btn-outline btn-tiny" type="button" data-mix-open>Edit</button>
      </div>
      <div class="panel-body mix-bars">
        <h3>You buy</h3>
        ${mixBarsHtml(buying, scale)}
        ${held.length ? `<h3>You hold <small class="buy-more">never bought or sold, so their share shrinks as the rest grows</small></h3>${mixBarsHtml(held, scale)}` : ''}
        ${!held.length && names ? `<p class="buy-rest">On hold and not counted: ${names}.</p>` : ''}
      </div>`;
  }

  // Before a mix: what you hold today, and the way to set one.
  function startHtml(all) {
    const head = '<div class="panel-header"><div><div class="panel-kicker">Not set yet</div><h2>Your mix</h2></div></div>';
    if (!all.length) return `${head}<div class="panel-body"><div class="muted-empty">Once you hold a position, you can set the mix you work toward here.</div></div>`;
    const total = all.reduce((s, p) => s + p.value, 0) || 1;
    const rows = all.map((p) => ({ p, held: true, now: (p.value / total) * 100, goal: null, after: null }));
    const hasRecent = recentBuyWeights(all).size > 0;
    const preset = state.planPreset || (hasRecent ? 'recent' : 'equal');
    const presets = [
      hasRecent ? ['recent', 'Like my last 6 buys'] : null,
      ['equal', 'Equal split'],
      ['own', 'My own'],
    ].filter(Boolean);
    return `
      ${head}
      <div class="bp-start plan-start">
        <div>
          <strong>Pick a target mix once</strong>
          <small>From then on the next buy is worked out for you. Nothing gets sold.</small>
        </div>
        <div class="seg seg-compact" role="group" aria-label="Start from">
          ${presets.map(([key, text]) => `<button type="button" class="${key === preset ? 'active' : ''}" data-plan-preset="${key}">${text}</button>`).join('')}
        </div>
        <button class="btn btn-primary" type="button" data-mix-open>Set target mix</button>
      </div>
      <div class="panel-body mix-bars"><h3>Today</h3>${mixBarsHtml(rows, Math.max(...rows.map((r) => r.now)))}</div>`;
  }

  // ── Taps and typing ──

  function saveMonthlyAmount(value) {
    savePlan({ monthly_amount: value })
      .then(() => {
        state.buyWhat = null;
        state.buyDraft = null;
        setPlanOnce(state.plan, null);
        renderPlan();
        showToast(value == null ? 'Monthly amount follows your buys again' : `Monthly amount is now ${wholeEur(value)}`, true);
      })
      .catch((err) => showToast(err.message, false));
  }

  function setNextAmount(amount) {
    const value = Math.max(0, Math.min(1e6, Math.round(amount)));
    const { since, base } = nextBuy(state.plan);
    state.buyDraft = { since, amount: value };
    setPlanOnce(state.plan, value !== base ? value : null);
    renderNextBuy();
  }

  function bindPlanEvents() {
    bindMixEvents();
    bindBuysEvents();
    const page = $('plan-page');
    page.addEventListener('click', (e) => {
      const step = e.target.closest('[data-step]');
      if (step) {
        const buy = step.dataset.stepFor === 'buy-amount';
        const size = buy ? 50 : FUTURE_STEP;
        const by = Number(step.dataset.step) * size;
        const to = (amount) => (by > 0 ? Math.floor(amount / size) : Math.ceil(amount / size)) * size + by;
        if (buy) setNextAmount(to(nextBuy(state.plan).amount));
        else setFutureAmount(to(futureModel().what));
        return;
      }
      if (e.target.closest('[data-buy-reset]')) {
        state.buyDraft = null;
        setPlanOnce(state.plan, null);
        renderNextBuy();
        return;
      }
      if (e.target.closest('[data-future-reset]')) {
        state.buyWhat = null;
        renderFuture();
        return;
      }
      const like = e.target.closest('[data-future-like]');
      if (like) {
        const year = planYears().find((y) => y.name === like.dataset.futureLike);
        state.buyWhatLike = year.name;
        setFutureAmount(year.value);
        return;
      }
      const monthly = e.target.closest('[data-plan-monthly]');
      if (monthly) {
        saveMonthlyAmount(monthly.dataset.planMonthly === '' ? null : Number(monthly.dataset.planMonthly));
        return;
      }
      const choice = e.target.closest('#future-years [data-value], #future-growth [data-value]');
      if (choice) {
        writeStored(choice.parentElement.id === 'future-years' ? 'bp-years' : 'bp-growth', Number(choice.dataset.value));
        renderFuture();
        return;
      }
      const preset = e.target.closest('[data-plan-preset]')?.dataset.planPreset;
      if (preset) {
        state.planPreset = preset;
        renderNextBuy();
        return;
      }
      const history = e.target.closest('[data-plan-history]');
      if (history) openBuysHistory(history.dataset.planHistory || null);
    });
    page.addEventListener('input', (e) => {
      if (state.hideAmounts || !['buy-amount', 'future-amount'].includes(e.target.id)) return;
      const value = Number(e.target.value.replace(/[^\d]/g, '')) || 0;
      if (e.target.id === 'buy-amount') setNextAmount(value);
      else setFutureAmount(value);
    });
    page.addEventListener('focusout', (e) => {
      if (e.target.id === 'buy-amount') setTimeout(renderNextBuy);
      if (e.target.id === 'future-amount') setTimeout(renderFuture);
    });
    page.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('.stepper-field input')) e.target.blur();
    });
    $('history-buys')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-plan-history]')) openBuysHistory(null);
    });
  }
