  function titleWord(word) {
    const upper = word.toUpperCase();
    if (upper in NAME_WORDS) return NAME_WORDS[upper];
    if (NAME_ACRONYMS.has(upper) || /\d/.test(word)) return upper;
    return upper.charAt(0) + upper.slice(1).toLowerCase();
  }

  // Every list and sheet writes the same few names, so each is worked out once.
  const positionTitles = new Map();

  function positionTitle(name) {
    let title = positionTitles.get(name);
    if (title === undefined) positionTitles.set(name, title = shortName(name));
    return title;
  }

  function shortName(name) {
    const text = String(name || '').trim();
    let title = ISSUER_MARKS.some(([pattern]) => pattern.test(text)) ? text.replace(ISSUER_PREFIX, '') : text;
    title = title.replace(SHARE_CLASS, '');
    const fund = title.match(/^(.*?)\s+(UCITS|ETF)\b/i);
    if (fund?.[1]) {
      title = fund[1];
      const words = title.split(/\s+/);
      // All capitals (DEGIRO): every word gets its case back. Mixed case
      // (Saxo, Yahoo): the known squeezed words are written out, and a word
      // in capitals that is no acronym ("EURO") reads as DEGIRO's does.
      title = (title === title.toUpperCase()
        ? words.map(titleWord)
        : words.map((word) => {
          const upper = word.toUpperCase();
          if (upper in NAME_WORDS) return NAME_WORDS[upper];
          return word === upper && /^[A-Z]{4,}$/.test(word) && !NAME_ACRONYMS.has(upper) ? titleWord(word) : word;
        })
      ).filter(Boolean).join(' ').replace(NAME_CURRENCY, '');
    }
    title = title.replace(LEGAL_FORM, '');
    return title || text;
  }

  function positionAvatar(name) {
    const text = String(name || '');
    const known = ISSUER_MARKS.find(([pattern]) => pattern.test(text));
    let mark;
    let hue;
    let sat;
    if (known) {
      [, mark, hue, sat] = known;
    } else {
      const words = text.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
      mark = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
      hue = [...text].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
      sat = 45;
    }
    return `<span class="position-avatar" style="--avatar-h: ${hue}; --avatar-s: ${sat}%" aria-hidden="true">${escapeHtml(mark)}</span>`;
  }

  // ─── Positions ─────────────────────────────────────────────────────
  // One list for every period. The figure next to each position is what it
  // made over the selected range: today from the live prices, "since purchase"
  // from the performance data, any other period from a server snapshot.
  function positionsSource(win = graphWindow()) {
    if (!isLatestSelection(win)) return 'snapshot';
    if (state.selectedChartRange === '1D' && state.holdings.length) return 'holdings';
    if (state.selectedChartRange === 'MAX' && state.performanceHoldings.length) return 'performance';
    return 'snapshot';
  }

  function holdingKey(h) {
    return `${h.is_manual ? 'm' : 's'}-${h.id}`;
  }

  function brokerOf(h) {
    return h.is_manual ? (h.broker || h.exchange || 'Other broker') : (h.broker || 'DEGIRO');
  }

  // Yahoo tickers tie a DEGIRO position to the same fund held elsewhere.
  function tickerIndex() {
    const map = new Map();
    for (const h of state.holdings) if (h.yahoo_ticker) map.set(holdingKey(h), h.yahoo_ticker);
    for (const h of state.performanceHoldings) {
      if (h.kind !== 'closed' && h.yahoo_ticker && !map.has(h.key)) map.set(h.key, h.yahoo_ticker);
    }
    return map;
  }

  function shortTicker(ticker) {
    return String(ticker || '').split('.')[0];
  }

  function rowsFromHoldings() {
    return state.holdings.map((h) => {
      const rate = state.exchangeRates[h.currency] || 1;
      const value = h.latest_price != null ? h.shares * h.latest_price * rate : null;
      return {
        key: holdingKey(h), name: h.name, ticker: h.yahoo_ticker || h.symbol, broker: brokerOf(h),
        shares: h.shares, price: h.latest_price, currency: h.currency, value,
        changeEur: holdingDayChangeEur(h, value), changePct: h.price_change_pct ?? null,
      };
    });
  }

  function rowsFromPerformance() {
    return state.performanceHoldings.filter((h) => h.kind !== 'closed').map((h) => ({
      key: h.key, name: h.name, ticker: h.yahoo_ticker || h.symbol, broker: brokerOf(h),
      shares: h.shares, price: h.latest_price, currency: h.currency, value: h.value_eur,
      changeEur: h.gain_eur ?? null, changePct: h.gain_pct ?? null, base: h.cost_eur ?? null,
      priceSince: firstBuy(h)?.date, pricePct: priceSinceFirstBuy(h),
    }));
  }

  function rowsFromSnapshot(data) {
    const tickers = tickerIndex();
    return (data?.holdings || []).filter((h) => !h.closed).map((h) => ({
      key: holdingKey(h), name: h.name, ticker: tickers.get(holdingKey(h)) || h.symbol, broker: brokerOf(h),
      shares: h.shares, price: h.price, currency: h.currency, value: h.total_value_eur,
      changeEur: data.from ? h.period_change_eur ?? null : h.daily_change_eur ?? null,
      changePct: data.from ? h.period_change_pct ?? null : h.daily_change_pct ?? null,
      ...(data.from && h.period_base_eur != null ? { base: h.period_base_eur } : {}),
      pricePct: data.from ? h.price_change_pct ?? null : null,
    }));
  }

  // What was sold, measured like the rest of the list: since purchase for
  // All, inside the period for any other range (the header counts it too).
  // A day at the latest date has no sales to show.
  function soldForSource(source, data) {
    if (source === 'performance') {
      return state.performanceHoldings.filter((h) => h.kind === 'closed')
        .sort((a, b) => lastSellDate(b).localeCompare(lastSellDate(a)))
        .map((h) => ({
          key: h.key, name: h.name, eur: h.gain_eur, pct: h.gain_pct, value: h.value_eur,
          meta: `Sold ${formatDay(lastSellDate(h))} · ${h.lots.length} purchase${h.lots.length === 1 ? '' : 's'}`,
        }));
    }
    if (source !== 'snapshot' || !data?.from) return null;
    const keys = new Set(state.performanceHoldings.map((h) => h.key));
    return (data.holdings || []).filter((h) => h.period_sold).map((h) => {
      const own = holdingKey(h);
      return {
        key: keys.has(`${own}-sold`) ? `${own}-sold` : own,
        name: h.name,
        eur: h.period_sold.eur,
        pct: h.period_sold.pct,
        value: h.period_sold.proceeds_eur,
        meta: `${formatShareCount(h.period_sold.qty)} sold${h.closed ? ' · all' : ''}`,
      };
    }).sort((a, b) => Math.abs(b.eur) - Math.abs(a.eur));
  }

  // The same fund at two brokers is one position; its sheet splits it again.
  const positionGroups = new Map();

  function mergeRows(rows) {
    const tickers = tickerIndex();
    const groups = new Map();
    for (const row of rows) {
      const ticker = tickers.get(row.key);
      const id = ticker ? `g:${ticker}` : row.key;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(row);
    }
    return [...groups.entries()].map(([id, members]) => {
      if (members.length === 1) return members[0];
      positionGroups.set(id, members.map((m) => m.key));
      const sum = (field) => members.reduce((total, m) => total + (m[field] || 0), 0);
      const withChange = members.filter((m) => m.changeEur != null);
      const changeEur = withChange.length ? withChange.reduce((total, m) => total + m.changeEur, 0) : null;
      // Percentages add up through the amounts they were taken of.
      const base = withChange.reduce((total, m) => total + (m.base ?? (m.changePct ? m.changeEur / (m.changePct / 100) : 0)), 0);
      return {
        ...members[0],
        key: id,
        broker: [...new Set(members.map((m) => m.broker))].join(' + '),
        brokerCount: new Set(members.map((m) => m.broker)).size,
        shares: sum('shares'),
        value: sum('value'),
        changeEur,
        changePct: base ? (changeEur / base) * 100 : null,
        // The same fund, so the same price; since purchase, from the first one.
        pricePct: [...members].sort((a, b) => (a.priceSince || '').localeCompare(b.priceSince || ''))[0].pricePct,
      };
    });
  }

  function changeText(eur, pct) {
    if (state.holdingChangeMode === 'eur' || pct == null) return eur != null ? formatSignedEur(eur) : '—';
    return formatPct(pct);
  }

  const CHEVRON_SVG = '<svg class="holding-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';

  function renderPositions() {
    const list = $('positions-list');
    if (!list) return;
    const win = graphWindow();
    const source = positionsSource(win);
    const data = source === 'snapshot' ? state.timeTravelData : null;
    if (source === 'snapshot' && !data) return;
    const lens = isLatestSelection(win) ? LIST_LENS[state.selectedChartRange] : horizonLabel(win);
    // The period the figures cover, small above the title like the other
    // sections' kickers: "Today", "Past week", "March 2026".
    setText($('positions-lens'), lens ? lens.charAt(0).toUpperCase() + lens.slice(1) : '');

    const raw = source === 'holdings' ? rowsFromHoldings()
      : source === 'performance' ? rowsFromPerformance()
        : rowsFromSnapshot(data);
    positionGroups.clear();
    // Without an order in the period the price did what your money did: said once.
    const after = source === 'performance' ? null : baselineFor(graphDates().indexOf(state.selectedHistoryDate), win)?.date;
    const rows = mergeRows(raw).map((r) => (
      r.pricePct != null && tradedIn(positionGroups.get(r.key) || [r.key], after, state.selectedHistoryDate) ? r : { ...r, pricePct: null }
    )).sort((a, b) => (b.value || 0) - (a.value || 0));
    const total = rows.reduce((sum, r) => sum + (r.value || 0), 0);
    const manyBrokers = new Set(raw.map((r) => r.broker)).size > 1;
    const showsPrice = rows.some((r) => r.pricePct != null);
    // Rows remember what they showed, so the sheet opens on the same figure.
    state.positionRows = new Map(rows.map((r) => [r.key, r]));

    if (!rows.length) {
      setHtml(list, '<div class="muted-empty">No positions on this date.</div>');
    } else {
      setHtml(list, `
        <div class="holdings-list">
          <div class="holdings-head">
            <span>Position</span>
            <span style="text-align:right">Price${showsPrice ? ` <small>${escapeHtml(lens || '')}</small>` : ''}</span>
            <span style="text-align:right">${showsPrice ? 'Your money' : 'Value'} <small>${escapeHtml(lens || '')}</small></span>
          </div>
          ${rows.map((r) => {
            const weight = total > 0 && r.value ? (r.value / total) * 100 : 0;
            const ticker = escapeHtml(shortTicker(r.ticker));
            const held = [
              `${formatShares(r.shares)} sh`,
              manyBrokers ? escapeHtml(r.brokerCount > 1 ? `${r.brokerCount} brokers` : r.broker) : '',
            ].filter(Boolean).join(' · ');
            // A phone has no price column: there the price takes the place of
            // what you hold.
            const meta = r.pricePct == null ? `${ticker} · ${held}`
              : `${ticker} · <span class="meta-held">${held}</span><span class="meta-price">Price <b class="${numberClass(r.pricePct)}">${formatPct(r.pricePct)}</b></span>`;
            return `
              <div class="holding-row is-clickable" data-perf-key="${escapeHtml(r.key)}" role="button" tabindex="0" style="--weight: ${weight.toFixed(2)}%" title="${weight.toFixed(1)}% of portfolio">
                <div class="holding-info with-avatar">
                  ${positionAvatar(r.name)}
                  <div class="with-avatar-text">
                    <div class="holding-name" title="${escapeHtml(r.name)}">${escapeHtml(positionTitle(r.name))}</div>
                    <div class="holding-meta">${meta}</div>
                  </div>
                </div>
                <div class="holding-price">
                  <div class="price-main">${r.price != null ? formatPrice(r.price, r.currency) : '—'}</div>
                  ${r.pricePct != null ? `<span class="price-change ${numberClass(r.pricePct)}">${formatPct(r.pricePct)}</span>` : ''}
                </div>
                <div class="holding-value">
                  <div class="value-main">${r.value != null ? formatEur(r.value) : '—'}</div>
                  <span class="holding-change ${numberClass(r.changeEur ?? r.changePct)}">${changeText(r.changeEur, r.changePct)}</span>
                </div>
                ${CHEVRON_SVG}
              </div>`;
          }).join('')}
        </div>`);
    }

    state.soldRows = soldForSource(source, data);
    state.soldLens = lens;
    renderSoldPositions();
  }

  function renderSoldPositions() {
    const container = $('positions-sold');
    if (!container) return;
    const sold = state.soldRows || [];
    if (!sold.length) {
      setHtml(container, '');
      return;
    }
    const total = sold.reduce((sum, r) => sum + (r.eur || 0), 0);
    const open = state.soldExpanded;
    setHtml(container, `
      <button class="sold-toggle${open ? ' is-open' : ''}" type="button" data-sold-toggle aria-expanded="${open}">
        <span>Sold <span class="sold-toggle-lens">· ${escapeHtml(state.soldLens || '')}</span></span>
        <span class="sold-toggle-meta">
          <span class="${numberClass(total)}">${formatSignedEur(total)}</span>
          <span class="perf-group-count">${sold.length}</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </span>
      </button>
      ${open ? `<div class="holdings-list sold-list">${sold.map((r) => `
        <div class="holding-row is-clickable is-closed" data-perf-key="${escapeHtml(r.key)}" role="button" tabindex="0">
          <div class="holding-info with-avatar">
            ${positionAvatar(r.name)}
            <div class="with-avatar-text">
              <div class="holding-name" title="${escapeHtml(r.name)}">${escapeHtml(positionTitle(r.name))}</div>
              <div class="holding-meta">${r.meta}</div>
            </div>
          </div>
          <div class="holding-price"></div>
          <div class="holding-value">
            <div class="value-main">${r.value != null ? formatEur(r.value) : '—'}</div>
            <span class="holding-change ${numberClass(r.eur)}">${changeText(r.eur, r.pct)}</span>
          </div>
          ${CHEVRON_SVG}
        </div>`).join('')}</div>` : ''}`);
  }

  function lastSellDate(h) {
    return (h.lots || []).reduce((latest, lot) => (lot.sell_date && lot.sell_date > latest ? lot.sell_date : latest), '');
  }

