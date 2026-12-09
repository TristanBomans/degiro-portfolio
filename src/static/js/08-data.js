  async function loadPortfolioValuationChart({ fromCache = false } = {}) {
    try {
      const url = `/api/portfolio-valuation-history${otherBrokersQueryParam()}`;
      const data = fromCache ? readCache(url) : await fetchJson(url);
      if (!data?.dates?.length) return false;

      const previous = state.latestPortfolioHistoryData;
      const followLatest = !previous
        || (state.chartRangeOffset === 0 && state.selectedHistoryDate === previous.dates[previous.dates.length - 1]);
      state.portfolioHistoryDates = data.dates;
      state.latestPortfolioHistoryData = data;
      renderHistory(data);
      renderPlan();

      valuationChart.init();
      renderChartRangeButtons();
      updateScaleButton();
      const win = graphWindow();
      const date = followLatest || !data.dates.includes(state.selectedHistoryDate)
        ? windowEndDate(win)
        : state.selectedHistoryDate;
      state.selectedHistoryDate = null;
      if (!previous) startChartReveal(valuationChart);
      selectGraphDate(date, { immediate: true });
      return true;
    } catch (err) {
      console.error('Failed to load chart', err);
      await checkServerStatus();
      return false;
    }
  }

  async function loadOtherBrokersPanel() {
    const container = $('other-brokers-content');
    try {
      const resp = await fetch('/api/manual-holdings');
      const data = await resp.json();
      const holdings = data.holdings || [];
      state.manualCount = holdings.length;
      renderBrokers();
      if (!holdings.length) {
        container.innerHTML = '<div class="muted-empty">No other-broker holdings yet.</div>';
        return;
      }
      container.innerHTML = `<div class="broker-list">${holdings.map((h) => {
        const change = h.gain_loss_eur != null
          ? `<div class="broker-change ${numberClass(h.gain_loss_eur)}">${formatSignedEur(h.gain_loss_eur)} (${formatPct(h.gain_loss_percent || 0)})</div>`
          : '';
        const day = h.price_change_pct != null
          ? `<div class="broker-change ${numberClass(h.price_change_pct)}">1d ${formatPct(h.price_change_pct)}</div>`
          : '';
        return `
          <div class="broker-row">
            <div class="broker-main">
              <div class="broker-name">${escapeHtml(h.name)}</div>
              <div class="broker-meta">${escapeHtml(h.symbol)} · ${h.shares} shares · Cost ${formatEur(h.cost_basis_eur)} · ${escapeHtml(h.broker || 'Other')}</div>
            </div>
            <div class="broker-right">
              <div class="broker-value">${h.total_value_eur != null ? formatEur(h.total_value_eur) : '—'}</div>
              ${change}${day}
              <button class="btn btn-ghost" data-delete-holding="${h.id}" type="button">Delete</button>
            </div>
          </div>
        `;
      }).join('')}</div>`;
    } catch (err) {
      console.error('Failed to load other brokers', err);
    }
  }

  async function refreshOtherBrokersData() {
    await Promise.all([loadOtherBrokersPanel(), loadCapitalGains()]);
    if (state.includeOtherBrokers) {
      await Promise.all([
        loadPortfolioSummary(),
        loadPortfolioValuationChart(),
        loadHoldings(),
        loadPerformance(),
      ]);
    }
  }

  async function refreshLivePrices() {
    const btn = $('live-refresh-btn');
    if (state.priceSync.status === 'running') return;
    btn.classList.add('loading');
    state.priceSync = { ...state.priceSync, status: 'running' };
    renderSyncButton();
    try {
      const resp = await fetch('/api/refresh-live-prices', { method: 'POST' });
      const result = await resp.json();
      if (!result.success) throw new Error(result.message || `The server answered ${resp.status}`);
      const quotes = result.quotes || [];
      const errors = result.errors || [];
      state.livePricesAt = Date.now();
      state.priceSync = {
        status: 'ok',
        at: Date.now(),
        count: quotes.length,
        total: quotes.length + errors.length,
        errors,
        latestTrade: quotes.map((q) => q.timestamp).filter(Boolean).sort().pop() || null,
        message: null,
        backfill: Boolean(result.backfill?.started || result.backfill?.running),
      };
      await Promise.all([
        loadPortfolioSummary(),
        loadPortfolioValuationChart(),
        loadHoldings(),
        loadPerformance(),
        loadOtherBrokersPanel(),
        loadCapitalGains(),
      ]);
    } catch (err) {
      state.priceSync = { ...state.priceSync, status: 'failed', at: Date.now(), message: err.message };
      await checkServerStatus();
    } finally {
      btn.classList.remove('loading');
      renderSyncButton();
    }
  }

  // After something changed the data (an import, a sync, an undo): fetch it
  // all again in place, so you stay on the page you were on.
  async function reloadAllData() {
    const [summary, chartOk] = await Promise.all([
      loadPortfolioSummary(),
      loadPortfolioValuationChart(),
      loadHoldings(),
      loadPerformance(),
      loadOtherBrokersPanel(),
      loadCapitalGains(),
      loadPlan(),
    ]);
    state.hasData = Boolean(
      (summary && (summary.total_holdings > 0 || summary.current_value > 0))
      || chartOk
      || state.holdings.length
    );
    updateEmptyState();
  }

  function updateEmptyState() {
    const empty = !state.hasData;
    $('empty-state').style.display = empty ? 'flex' : 'none';
    $('portfolio-content').style.display = empty ? 'none' : 'block';
    updateCompactHeader();
  }

  async function uploadFile(input, endpoint, startMessage) {
    const file = input.files[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('file', file);
    state.uploadInProgress = true;
    showProgress(startMessage);
    try {
      const resp = await fetch(endpoint, { method: 'POST', body: formData });
      const result = await resp.json();
      if (result.success) {
        showProgress('Loading the new data…');
        await reloadAllData();
        hideProgress();
        showToast(result.message, true);
      } else {
        hideProgress();
        showToast(result.message, false);
      }
    } catch (err) {
      hideProgress();
      showToast(`Upload failed: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
      input.value = '';
    }
  }

  async function updateMarketData() {
    state.uploadInProgress = true;
    showProgress('Fetching latest market data…');
    try {
      const resp = await fetch('/api/update-market-data', { method: 'POST' });
      const result = await resp.json();
      if (result.success) await reloadAllData();
      hideProgress();
      showToast(result.message, result.success);
    } catch (err) {
      hideProgress();
      showToast(`Error updating market data: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
    }
  }
