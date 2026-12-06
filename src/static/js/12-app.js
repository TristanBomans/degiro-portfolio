  function setSidebarOpen(open) {
    $('sidebar').classList.toggle('open', open);
    const backdrop = $('sidebar-backdrop');
    if (backdrop) backdrop.hidden = !open;
  }

  function setMobileMoreOpen(open) {
    const menu = $('mobile-more');
    const button = $('mobile-more-btn');
    if (!menu || !button) return;
    clearTimeout(Number(menu.dataset.closeTimer));
    if (open) {
      resetSheetSwipe(menu.querySelector('.mobile-more-sheet'));
      menu.hidden = false;
      menu.classList.remove('is-closing');
    } else if (!menu.hidden && !menu.classList.contains('is-closing')) {
      menu.classList.add('is-closing');
      const timer = setTimeout(() => {
        menu.hidden = true;
        menu.classList.remove('is-closing');
        resetSheetSwipe(menu.querySelector('.mobile-more-sheet'));
        delete menu.dataset.closeTimer;
      }, 190);
      menu.dataset.closeTimer = String(timer);
    }
    menu.setAttribute('aria-hidden', String(!open));
    button.setAttribute('aria-expanded', String(open));
    button.classList.toggle('is-open', open);
    document.body.classList.toggle('mobile-more-open', open);
    if (open) {
      requestAnimationFrame(() => menu.querySelector('.mobile-more-item:not([hidden])')?.focus({ preventScroll: true }));
    }
  }

  function bindTouchFeedback() {
    if (!window.matchMedia('(pointer: coarse)').matches) return;
    document.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse') return;
      const target = event.target.closest('.btn, .mobile-tab, .mobile-more-item, .holding-row.is-clickable, .history-row.is-clickable, .history-bar, .position-tax-row.is-clickable, .flows-row, .sold-toggle, [data-lot-id], [data-lot-now], .seg button');
      if (!target || target.matches(':disabled')) return;
      const rect = target.getBoundingClientRect();
      const ripple = document.createElement('span');
      ripple.className = 'tap-ripple';
      ripple.style.left = `${event.clientX - rect.left}px`;
      ripple.style.top = `${event.clientY - rect.top}px`;
      target.appendChild(ripple);
      ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
    }, { passive: true });
  }

  function bindEvents() {
    document.querySelectorAll('.nav-item[data-view], .mobile-tab[data-view], .mobile-more-item[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });
    $('menu-btn').addEventListener('click', () => {
      setSidebarOpen(!$('sidebar').classList.contains('open'));
    });
    $('sidebar-backdrop').addEventListener('click', () => setSidebarOpen(false));
    $('mobile-more-btn').addEventListener('click', () => setMobileMoreOpen($('mobile-more').hidden));
    $('mobile-more-backdrop').addEventListener('click', () => setMobileMoreOpen(false));
    $('theme-mode').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-theme-mode]');
      if (btn) setThemeMode(btn.dataset.themeMode);
    });
    $('settings-btn').addEventListener('click', openSettings);
    $('mobile-settings-btn').addEventListener('click', () => {
      setMobileMoreOpen(false);
      openSettings();
    });
    $('settings-close').addEventListener('click', () => closeOverlay('settings-overlay'));
    $('settings-overlay').addEventListener('click', (e) => {
      if (e.target === $('settings-overlay')) closeOverlay('settings-overlay');
    });
    $('gmail-save-credentials').addEventListener('click', saveGmailCredentials);
    $('mail-imports').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-undo-import]');
      if (btn) undoMailImport(Number(btn.dataset.undoImport), Number(btn.dataset.count));
    });
    document.querySelectorAll('[data-mail-preset]').forEach((btn) => {
      btn.addEventListener('click', () => applyMailboxPreset(btn.dataset.mailPreset));
    });
    $('gmail-scan-btn').addEventListener('click', () => scanGmailConfirmations());
    $('sidebar-scan-btn').addEventListener('click', () => scanGmailConfirmations());
    $('mobile-scan-btn').addEventListener('click', () => {
      setMobileMoreOpen(false);
      scanGmailConfirmations();
    });
    $('gmail-disconnect-btn').addEventListener('click', async () => {
      try {
        const resp = await fetch('/api/gmail/disconnect', { method: 'POST' });
        const result = await resp.json();
        showToast(result.message || 'Mailbox disconnected', result.success);
        if (result.success) await loadGmailStatus();
      } catch (err) {
        showToast(`Disconnect failed: ${err.message}`, false);
      }
    });
    $('live-refresh-btn').addEventListener('click', () => refreshLivePrices(true));
    $('hide-amounts').addEventListener('change', (e) => setHideAmounts(e.target.checked));
    $('hide-amounts-btn').addEventListener('click', () => setHideAmounts(!state.hideAmounts));
    $('include-other-brokers').addEventListener('change', async (e) => {
      state.includeOtherBrokers = e.target.checked;
      localStorage.setItem('includeOtherBrokers', String(state.includeOtherBrokers));
      await Promise.all([
        loadPortfolioSummary(),
        loadPortfolioValuationChart(),
        loadHoldings(),
        loadPerformance(),
      ]);
    });
    bindHistoryEvents();
    $('chart-range-selector').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-range]');
      if (!btn) return;
      setGraphWindow(btn.dataset.range, 0);
    });
    $('lot-range-selector').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-range]');
      if (!btn) return;
      state.selectedPerfRange = btn.dataset.range;
      renderLotRangeButtons();
      if (!state.selectedLotId) renderPositionHero();
      lotChart.hoverIndex = null;
      startChartReveal(lotChart);
      lotChart.draw();
    });
    $('position-close-btn').addEventListener('click', () => closePerformanceOverlay());
    $('performance-overlay-sheet').addEventListener('click', (e) => {
      if (e.target.closest('[data-lot-now]')) {
        if (state.selectedLotId) selectPosition(state.selectedHoldingKey);
        return;
      }
      const lotBtn = e.target.closest('[data-lot-id]');
      if (lotBtn) return selectLot(lotBtn.dataset.lotId);
      const simulate = e.target.closest('[data-sheet-simulate]');
      if (simulate) return openTaxSimFor(simulate.dataset.sheetSimulate);
      const sale = e.target.closest('[data-sheet-sale]');
      if (sale) {
        renderTaxSale(Number(sale.dataset.sheetSale));
        openOverlay('tax-sale-overlay');
        return;
      }
      if (e.target.closest('[data-sheet-tax]')) {
        closePerformanceOverlay();
        setView('tax');
        window.scrollTo({ top: 0 });
      }
    });
    $('performance-overlay').addEventListener('click', (e) => {
      if (e.target === $('performance-overlay')) closePerformanceOverlay();
    });
    window.addEventListener('popstate', () => {
      if (state.perfOverlayOpen) {
        closePerformanceOverlay({ fromHistory: true });
        return;
      }
      if (state.drill && !history.state?.drill) backFromDrill();
    });
    $('topbar-back').addEventListener('click', () => backFromDrill());
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-open-flows]')) openFlows();
    });
    $('flows-body').addEventListener('click', (e) => {
      const row = e.target.closest('[data-flow-date]');
      if (!row) return;
      closeOverlay('flows-overlay');
      selectGraphDate(row.dataset.flowDate, { immediate: true });
    });
    window.matchMedia('(max-width: 860px)').addEventListener('change', () => {
      if (state.perfOverlayOpen) requestAnimationFrame(() => lotChart.draw());
    });
    $('chart-scale-btn').addEventListener('click', () => {
      state.chartAutoScale = !state.chartAutoScale;
      updateScaleButton();
      startChartReveal(valuationChart);
      applyChartRange();
    });
    $('tt-prev').addEventListener('click', () => shiftGraphPeriod(-1));
    $('tt-next').addEventListener('click', () => shiftGraphPeriod(1));
    $('tt-date').addEventListener('change', () => jumpToGraphDate($('tt-date').value));
    $('tt-date').addEventListener('click', () => {
      try { $('tt-date').showPicker?.(); } catch { /* picker opens natively */ }
    });
    const openRow = (e) => {
      const row = e.target.closest('[data-perf-key]');
      if (row) openHoldingPerformance(row.dataset.perfKey, row);
      return Boolean(row);
    };
    $('positions-list').addEventListener('click', (e) => {
      openRow(e);
    });
    $('positions-sold').addEventListener('click', (e) => {
      if (openRow(e)) return;
      if (e.target.closest('[data-sold-toggle]')) {
        state.soldExpanded = !state.soldExpanded;
        renderSoldPositions();
      }
    });
    ['positions-list', 'positions-sold'].forEach((id) => $(id).addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-perf-key]')) {
        e.preventDefault();
        openHoldingPerformance(e.target.dataset.perfKey, e.target);
      }
    }));
    $('file-input').addEventListener('change', () => uploadFile($('file-input'), '/api/upload-transactions', 'Uploading transactions…'));
    const clickUploadTx = () => { closeOverlay('settings-overlay'); $('file-input').click(); };
    $('upload-tx-btn').addEventListener('click', clickUploadTx);
    $('empty-upload-tx').addEventListener('click', clickUploadTx);
    $('update-market-btn').addEventListener('click', updateMarketData);
    $('purge-btn').addEventListener('click', () => {
      closeOverlay('settings-overlay');
      openConfirm('Purge all data', 'This deletes stocks, transactions, prices, cash movements, and manual holdings.', 'Delete everything', purgeDatabase);
    });
    $('add-holding-btn').addEventListener('click', openManualModal);
    $('manual-overlay').addEventListener('click', (e) => {
      if (e.target === $('manual-overlay') || e.target.closest('[data-close-manual]')) closeOverlay('manual-overlay');
      if (e.target.matches('input[name="mh-price-mode"]')) {
        $('mh-price-label').textContent = e.target.value === 'total' ? 'Total amount (€)' : 'Price per share (€)';
      }
      if (e.target.id === 'mh-submit') submitManualHolding();
    });
    $('confirm-overlay').addEventListener('click', (e) => {
      if (e.target === $('confirm-overlay') || e.target.closest('[data-close-confirm]')) closeOverlay('confirm-overlay');
    });
    $('scan-overlay').addEventListener('click', (e) => {
      if (e.target === $('scan-overlay') || e.target.closest('[data-close-scan]')) closeOverlay('scan-overlay');
    });
    $('other-brokers-content').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-delete-holding]');
      if (!btn) return;
      openConfirm('Delete holding', 'Remove this other-broker holding?', 'Delete', () => deleteManualHolding(btn.dataset.deleteHolding));
    });
    document.querySelectorAll('.change-mode').forEach((seg) => seg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (btn) setChangeMode(btn.dataset.mode);
    }));
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-toggle-change-mode]')) setChangeMode(state.holdingChangeMode === 'eur' ? 'pct' : 'eur');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('mobile-more').hidden) {
          setMobileMoreOpen(false);
          $('mobile-more-btn').focus({ preventScroll: true });
          return;
        }
        const taxOverlay = TAX_OVERLAYS.find((id) => $(id).classList.contains('show'));
        if (taxOverlay && state.perfOverlayOpen) {
          closeOverlay(taxOverlay);
          return;
        }
        if (state.perfOverlayOpen) {
          closePerformanceOverlay();
          return;
        }
        if (state.drill && !document.querySelector('.overlay.show')) {
          backFromDrill();
          return;
        }
        if ($('sidebar').classList.contains('open')) {
          setSidebarOpen(false);
          return;
        }
        closeOverlay('settings-overlay');
        closeOverlay('manual-overlay');
        closeOverlay('confirm-overlay');
        closeOverlay('scan-overlay');
        TAX_OVERLAYS.forEach(closeOverlay);
      }
    });
  }

  // A tapped notification opens the app on its page: #plan, or #scan for
  // new fills (Settings, where the mailbox scan lives).
  function openFromHash() {
    const target = window.location.hash.slice(1);
    if (!target) return;
    history.replaceState(history.state, '', window.location.pathname + window.location.search);
    if (target === 'plan') setView('plan');
    if (target === 'scan') openSettings();
  }

  async function initialize() {
    initTheme();
    syncHideAmountsControls();
    bindEvents();
    bindTaxEvents();
    bindPlanEvents();
    bindNotifyEvents();
    bindYearReviewEvents();
    bindDialogScrollEdges();
    bindTouchFeedback();
    bindSheetSwipes();
    renderHoldingChangeMode();
    renderLotRangeButtons();
    setInterval(checkServerStatus, 5000);
    window.addEventListener('hashchange', openFromHash);

    initIncludeOtherBrokers();
    const [cachedSummary, cachedChart] = await Promise.all([
      loadPortfolioSummary({ fromCache: true }),
      loadPortfolioValuationChart({ fromCache: true }),
      loadHoldings({ fromCache: true }),
      loadPerformance({ fromCache: true }),
      loadCapitalGains({ fromCache: true }),
    ]);
    const hydrated = Boolean(cachedSummary || cachedChart);
    if (hydrated) {
      state.hasData = true;
      updateEmptyState();
      setLoading('', false);
    }

    const online = await checkServerStatus();
    if (!online) {
      setLoading('', false);
      return;
    }

    await fetchServerConfig();
    initIncludeOtherBrokers();
    await loadUserPreferences();
    if (!hydrated) setLoading('Loading holdings, summary, and history…', true);

    const [summary, chartOk] = await Promise.all([
      loadPortfolioSummary(),
      loadPortfolioValuationChart(),
      loadHoldings(),
      loadPerformance(),
      loadOtherBrokersPanel(),
      loadGmailStatus(),
      loadCapitalGains(),
      loadPlan(),
    ]);

    state.hasData = Boolean(
      (summary && (summary.total_holdings > 0 || summary.current_value > 0))
      || chartOk
      || state.holdings.length
    );
    updateEmptyState();
    setLoading('', false);

    openFromHash();
    await refreshLivePrices(false);
    if (state.livePricesInterval) clearInterval(state.livePricesInterval);
    state.livePricesInterval = setInterval(() => refreshLivePrices(false), 60 * 60 * 1000);
  }
