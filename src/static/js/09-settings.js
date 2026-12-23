  function openOverlay(id) {
    const overlay = $(id);
    clearTimeout(Number(overlay.dataset.closeTimer));
    overlay.classList.remove('is-closing');
    const dialog = overlay.querySelector('.dialog');
    resetSheetSwipe(dialog);
    const body = dialog?.querySelector(':scope > .dialog-body');
    if (body) body.scrollTop = 0;
    dialog?.classList.remove('is-scrolled');
    overlay.classList.add('show');
  }

  // A hairline under a sheet's fixed head once its body scrolls.
  function bindDialogScrollEdges() {
    document.querySelectorAll('.dialog > .dialog-body').forEach((body) => {
      body.addEventListener('scroll', () => {
        body.parentElement.classList.toggle('is-scrolled', body.scrollTop > 2);
      }, { passive: true });
    });
  }

  function closeOverlay(id) {
    const overlay = $(id);
    if (!overlay.classList.contains('show') || overlay.classList.contains('is-closing')) return;
    overlay.classList.add('is-closing');
    const timer = setTimeout(() => {
      overlay.classList.remove('show', 'is-closing');
      resetSheetSwipe(overlay.querySelector('.dialog'));
      delete overlay.dataset.closeTimer;
    }, isCompactView() ? 150 : 100);
    overlay.dataset.closeTimer = String(timer);
  }

  // Settings is a page with topics, each topic its own page, like iOS: the
  // top bar takes the topic's title and a back button to the list.
  function openSettings(page = null) {
    setView('settings');
    if (page) openSettingsPage(page);
  }

  function onSettingsShown() {
    renderSettingsSummary();
    loadGmailStatus();
    loadSaxoStatus();
    loadMailImports();
    loadPushSettings();
  }

  function settingsPages() {
    return [...document.querySelectorAll('#view-settings [data-settings-page]')];
  }

  function showSettingsPage(name, enterClass) {
    for (const page of settingsPages()) {
      const active = page.dataset.settingsPage === name;
      page.hidden = !active;
      page.classList.toggle('is-active', active);
      page.classList.remove('settings-enter-forward', 'settings-enter-back');
      if (active && enterClass && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        page.classList.add(enterClass);
        page.addEventListener('animationend', () => page.classList.remove(enterClass), { once: true });
      }
    }
  }

  function openSettingsPage(name) {
    const page = document.querySelector(`#view-settings [data-settings-page="${name}"]`);
    if (!page || state.settingsPage === name) return;
    if (!state.settingsPage) state.settingsRootScroll = window.scrollY;
    state.settingsPage = name;
    showSettingsPage(name, 'settings-enter-forward');
    $('view-title').textContent = page.dataset.title;
    $('view-subtitle').textContent = page.dataset.subtitle || '';
    $('topbar-back-label').textContent = 'Settings';
    $('topbar-back').hidden = false;
    document.querySelector('.topbar').classList.add('has-back');
    history.pushState({ ...(history.state && typeof history.state === 'object' ? history.state : {}), settingsPage: name }, '');
    scrollToTop();
    if (name === 'display') syncSegIndicator($('theme-mode'));
    updateCompactHeader();
  }

  function closeSettingsPage({ fromHistory = false, animate = true } = {}) {
    if (!state.settingsPage) return;
    state.settingsPage = null;
    showSettingsPage('root', animate ? 'settings-enter-back' : null);
    $('view-title').textContent = VIEW_META.settings.title;
    $('view-subtitle').textContent = VIEW_META.settings.subtitle;
    $('topbar-back').hidden = true;
    $('topbar-back-label').textContent = 'History';
    document.querySelector('.topbar').classList.remove('has-back');
    renderSettingsSummary();
    if (!fromHistory && history.state?.settingsPage) history.back();
    const top = state.settingsRootScroll || 0;
    requestAnimationFrame(() => window.scrollTo({ top }));
  }

  // The values on the right of the topic rows, like iOS shows them.
  function renderSettingsSummary() {
    const theme = { system: 'Auto', light: 'Light', dark: 'Dark' }[themeMode()];
    $('settings-value-display').textContent = state.hideAmounts ? `${theme} · Hidden` : theme;
    $('settings-value-notify').textContent = pushState.active ? 'On' : 'Off';
    renderBrokers();
    loadAnalysisStatus();
  }

  // Switched on per account by whoever runs the server: shown, not changed here.
  async function loadAnalysisStatus() {
    try {
      const resp = await fetch('/api/day-movers/status');
      if (!resp.ok) throw new Error(`answered ${resp.status}`);
      const { ai } = await resp.json();
      $('settings-value-ai').textContent = ai ? 'Enabled' : 'Disabled';
      $('analysis-title').textContent = ai ? 'This was enabled for you' : 'Not enabled for you';
      $('analysis-text').textContent = ai
        ? 'Tap Why? next to today\u2019s change to read what moved it.'
        : 'Contact the admin to get access.';
    } catch (err) {
      console.error('Failed to load the analysis status', err);
    }
  }

  // ─── Brokers: how each one is linked ─────────────────────────────

  // "08:00" today, "Yesterday", "2 Dec" before that.
  function freshness(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return formatDate(d, { hour: '2-digit', minute: '2-digit' }, 'en-GB');
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'yesterday';
    return formatDate(d, { day: 'numeric', month: 'short' }, 'en-GB');
  }

  // One entry per broker: dot (live, synced, manual, warn), the word on the
  // Portfolio line, the pill and the line under its name in Settings.
  function brokerStatuses() {
    const mail = state.mailbox;
    const saxo = state.saxo;
    const brokers = new Set((state.holdings || []).filter((h) => !h.is_manual).map((h) => h.broker || 'DEGIRO'));
    const held = (name) => [...brokers].some((b) => b.includes(name));

    const degiro = mail?.connected
      ? { dot: 'synced', word: freshness(mail.lastScan) || 'mail', pill: 'Mail', meta: `Mailbox${mail.lastScan ? ` · scanned ${freshness(mail.lastScan)}` : ''}` }
      : { dot: 'manual', word: 'export', pill: 'Export', meta: 'Excel export · no mailbox' };

    let sx;
    if (saxo?.connected && saxo.last_sync?.error) {
      sx = { dot: 'warn', word: 'check', pill: 'Check', meta: 'The last sync stopped: tap for why' };
    } else if (saxo?.connected) {
      const at = saxo.last_sync?.ok_at;
      sx = { dot: 'live', word: 'live', pill: 'Live', meta: at ? `Synced ${freshness(at)}` : 'Connected' };
    } else if (saxo?.lost) {
      sx = { dot: 'warn', word: 'reconnect', pill: 'Reconnect', meta: `Session ended ${freshness(saxo.lost.at)}` };
    } else if (held('Saxo')) {
      // Saxo positions from an uploaded PDF report: kept up to date by hand.
      sx = { dot: 'manual', word: 'PDF', pill: 'PDF', meta: 'PDF report · not linked' };
    } else {
      sx = { dot: 'off', word: 'off', pill: 'Off', meta: saxo && !saxo.configured ? 'Not set up on this server' : 'Not connected' };
    }

    const n = state.manualCount || 0;
    const other = { dot: 'manual', word: 'manual', pill: 'Manual', meta: n ? `${n} ${n === 1 ? 'holding' : 'holdings'} by hand` : 'None yet' };

    return [
      { key: 'degiro', name: 'DEGIRO', page: 'degiro', show: held('DEGIRO') || Boolean(mail?.connected), ...degiro },
      { key: 'saxo', name: 'Saxo', page: 'saxo', show: held('Saxo') || Boolean(saxo?.connected || saxo?.lost), ...sx },
      { key: 'other', name: 'Other', page: 'brokers', show: n > 0, ...other },
    ];
  }

  function renderBrokers() {
    const all = brokerStatuses();
    for (const b of all) {
      const pill = $(`broker-${b.key}-pill`);
      if (!pill) continue;
      pill.className = `broker-pill is-${b.dot}`;
      setHtml(pill, `<i class="broker-dot is-${b.dot}"></i>${escapeHtml(b.pill)}`);
      setText($(`broker-${b.key}-meta`), b.meta);
    }
    renderSyncButton();
    const line = $('broker-line');
    if (!line) return;
    const shown = all.filter((b) => b.show);
    line.hidden = !state.showBrokerLine || !shown.length;
    setHtml(line, shown.map((b) => `
      <button type="button" class="broker-chip" data-broker-open="${b.page}" title="${escapeHtml(`${b.name}: ${b.meta}`)}">
        <i class="broker-dot is-${b.dot}"></i><b>${escapeHtml(b.name)}</b>${escapeHtml(b.word)}
      </button>`).join(''));
  }

  function setShowBrokerLine(on) {
    state.showBrokerLine = on;
    try { localStorage.setItem('showBrokerLine', on ? '1' : '0'); } catch { /* private mode */ }
    renderBrokers();
  }

  async function loadMailImports() {
    try {
      const data = await (await fetch('/api/imports')).json();
      const imports = data.imports || [];
      setHtml($('mail-imports'), imports.length ? imports.map((batch) => `
        <div class="settings-row settings-row-static">
          <svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M4 8l8 6 8-6"/></svg>
          <span><strong title="${escapeHtml(batch.label || '')}">${escapeHtml(batch.label || 'Mail import')}</strong><small>${shortWhen(batch.created_at)} · ${batch.transaction_count} ${batch.transaction_count === 1 ? 'fill' : 'fills'}</small></span>
          <button class="btn btn-outline btn-tiny" type="button" data-undo-import="${batch.id}" data-count="${batch.transaction_count}">Undo</button>
        </div>`).join('') : `
        <div class="settings-row settings-row-static">
          <svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>
          <span><strong>No imports to undo</strong><small>Fills you add from a scan will show up here</small></span>
          <span></span>
        </div>`);
    } catch (err) {
      console.error('Failed to load mail imports', err);
    }
  }

  function undoMailImport(id, count) {
    openConfirm(
      'Undo mail import',
      `Remove the ${count} ${count === 1 ? 'fill' : 'fills'} this import added? Scan mail again to add them back.`,
      'Undo import',
      async () => {
        try {
          const result = await (await fetch(`/api/imports/${id}/undo`, { method: 'POST' })).json();
          if (result.success) await Promise.all([reloadAllData(), loadMailImports()]);
          showToast(result.message || (result.success ? 'Import undone' : 'Undo failed'), result.success);
        } catch (err) {
          showToast(`Undo failed: ${err.message}`, false);
        }
      },
    );
  }

  async function loadGmailStatus() {
    try {
      const resp = await fetch('/api/gmail/status');
      const status = await resp.json();
      if (!status.success) throw new Error(status.message || 'Failed to load Gmail status');
      renderGmailStatus(status);
      return status;
    } catch (err) {
      $('gmail-status-copy').textContent = `Could not load Gmail status: ${err.message}`;
      return null;
    }
  }

  function renderGmailStatus(status) {
    state.mailbox = status;
    const copy = $('gmail-status-copy');
    const setup = $('gmail-setup');
    const account = $('gmail-account');
    const scanBtn = $('gmail-scan-btn');
    const sidebarScan = $('sidebar-scan-btn');
    const disconnectBtn = $('gmail-disconnect-btn');

    setup.hidden = Boolean(status.connected);
    account.hidden = !status.connected;
    scanBtn.hidden = !status.connected;
    if (sidebarScan) sidebarScan.hidden = !status.connected;
    disconnectBtn.hidden = !status.connected;
    $('mail-imports-block').hidden = !status.connected;

    if (status.connected) {
      $('gmail-account-email').textContent = status.email || 'Connected mailbox';
      const proto = status.secure ? 'SSL/TLS' : 'STARTTLS';
      $('gmail-account-meta').textContent = `${status.host}:${status.port} · ${proto}`;
      $('gmail-scan-meta').textContent = status.lastScan
        ? `Last scan ${shortWhen(status.lastScan)}`
        : 'Not scanned yet';
      copy.textContent = 'Scans add new DEGIRO confirmation fills without replacing history.';
    } else {
      copy.textContent = 'Gmail address plus an app password. The inbox is read over IMAP.';
    }
    renderSettingsSummary();
  }

  // ─── Saxo ─────────────────────────────────────────────────────────

  function shortWhen(iso) {
    return formatDate(new Date(iso), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }, 'en-GB');
  }

  async function loadSaxoStatus() {
    try {
      const status = await (await fetch('/api/saxo/status')).json();
      if (!status.success) throw new Error(status.message || 'Failed to load Saxo status');
      const wasConnected = Boolean(state.saxo?.connected);
      state.saxo = status;
      renderSaxoStatus(status);
      if (wasConnected !== Boolean(status.connected)) renderPlan();
    } catch (err) {
      $('saxo-status-copy').textContent = `Could not load Saxo status: ${err.message}`;
    }
  }

  function renderSaxoStatus(status) {
    const last = status.last_sync;
    $('saxo-account').hidden = !status.connected;
    $('saxo-sync-btn').hidden = !status.connected;
    $('saxo-disconnect-btn').hidden = !status.connected;
    $('saxo-connect-btn').hidden = status.connected;
    $('saxo-connect-btn').disabled = !status.configured;
    $('saxo-connect-meta').textContent = status.lost ? 'The session ended: sign in again' : 'Sign in at Saxo once';
    let copy = 'Trades and deposits then come in by themselves a few times a day, and only when they match what Saxo holds.';
    if (status.connected) {
      $('saxo-account-name').textContent = status.client_id ? `Saxo account ${status.client_id}` : 'Saxo account';
      $('saxo-account-meta').textContent = `${status.environment === 'sim' ? 'Simulation · ' : ''}Since ${shortWhen(status.connected_at)}`;
      $('saxo-sync-meta').textContent = last?.ok_at ? `Last sync ${shortWhen(last.ok_at)}` : 'Not synced yet';
      copy = last?.error
        ? `The last sync added nothing: ${last.error}`
        : 'New trades and deposits come in by themselves a few times a day. Saxo books a trade overnight; its costs are then checked to the cent.';
    } else if (!status.configured) {
      copy = 'Saxo is not set up on this server yet: it needs a Saxo app key.';
    } else if (status.lost) {
      copy = `The Saxo session ended ${shortWhen(status.lost.at)}. Connect again to keep syncing; nothing that came in is lost.`;
    }
    $('saxo-status-copy').textContent = copy;
    renderSettingsSummary();
  }

  async function connectSaxo() {
    try {
      const result = await (await fetch('/api/saxo/connect', { method: 'POST' })).json();
      if (!result.success) {
        showToast(result.message || 'Could not start the Saxo sign-in', false);
        return;
      }
      window.location.href = result.url;
    } catch (err) {
      showToast(`Could not start the Saxo sign-in: ${err.message}`, false);
    }
  }

  async function syncSaxoNow() {
    state.uploadInProgress = true;
    showProgress('Reading your Saxo account…');
    try {
      const result = await (await fetch('/api/saxo/sync', { method: 'POST' })).json();
      await Promise.all([
        loadSaxoStatus(),
        result.success && (result.added || result.movements) ? reloadAllData() : null,
      ]);
      hideProgress();
      showToast(result.message || 'Saxo sync failed', result.success);
    } catch (err) {
      hideProgress();
      showToast(`Saxo sync failed: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
    }
  }

  function disconnectSaxo() {
    openConfirm(
      'Disconnect Saxo',
      'Stop syncing with Saxo? The trades and deposits already in stay.',
      'Disconnect',
      async () => {
        try {
          const result = await (await fetch('/api/saxo/disconnect', { method: 'POST' })).json();
          showToast(result.message || 'Saxo disconnected', result.success);
          await loadSaxoStatus();
        } catch (err) {
          showToast(`Disconnect failed: ${err.message}`, false);
        }
      },
    );
  }

  async function saveGmailCredentials() {
    const user = $('mailbox-user')?.value.trim();
    const password = $('mailbox-password')?.value.trim();
    const host = $('mailbox-host')?.value.trim();
    const port = parseInt($('mailbox-port')?.value, 10);
    const secure = $('mailbox-secure')?.checked !== false;
    if (!user || !password) {
      showToast('Email and app password are required.', false);
      return;
    }
    const btn = $('gmail-save-credentials');
    btn.classList.add('loading');
    try {
      const resp = await fetch('/api/gmail/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user, password, host, port, secure }),
      });
      const result = await resp.json();
      if (!result.success) {
        showToast(result.message || 'Could not connect mailbox', false);
        return;
      }
      $('mailbox-password').value = '';
      renderGmailStatus(result);
      showToast(`Connected ${result.email}`, true);
    } catch (err) {
      showToast(`Could not connect mailbox: ${err.message}`, false);
    } finally {
      btn.classList.remove('loading');
    }
  }

  function applyMailboxPreset(name) {
    if (name === 'outlook') {
      $('mailbox-host').value = 'outlook.office365.com';
      $('mailbox-port').value = '993';
      $('mailbox-secure').checked = true;
      return;
    }
    $('mailbox-host').value = 'imap.gmail.com';
    $('mailbox-port').value = '993';
    $('mailbox-secure').checked = true;
  }

  async function scanGmailConfirmations() {
    setSidebarOpen(false);
    state.uploadInProgress = true;
    showProgress('Reading DEGIRO confirmation emails…');
    try {
      const resp = await fetch('/api/gmail/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const result = await resp.json();
      hideProgress();
      if (!result.success) {
        showToast(result.message || 'Mailbox scan failed', false);
        return;
      }
      if (!result.fills?.length) {
        showToast(result.message || 'No DEGIRO confirmation emails found', true);
        return;
      }
      openScanPreview(result);
    } catch (err) {
      hideProgress();
      showToast(`Mailbox scan failed: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
    }
  }

  function fillSideLabel(quantity) {
    return Number(quantity) < 0 ? 'Sell' : 'Buy';
  }

  function formatScanWhen(fill) {
    const match = String(fill.date || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    const date = match ? `${match[3]}-${match[2]}-${match[1]}` : (fill.date || '');
    const time = fill.time ? String(fill.time).slice(0, 8) : '';
    return [date, time].filter(Boolean).join(' ');
  }

  function fillTimestamp(fill) {
    return `${fill.date || ''}T${fill.time || '00:00:00'}`;
  }

  function openScanPreview(result) {
    const fills = [...(result.fills || [])].sort((a, b) => fillTimestamp(b).localeCompare(fillTimestamp(a)));
    const newFills = fills.filter((fill) => !fill.duplicate);
    const rows = fills.map((fill) => {
      const qty = Math.abs(Number(fill.quantity) || 0);
      const side = fillSideLabel(fill.quantity);
      const when = formatScanWhen(fill);
      const checkbox = fill.duplicate
        ? '<input type="checkbox" disabled>'
        : `<input type="checkbox" data-fill-id="${escapeHtml(fill.id)}" checked>`;
      const flag = fill.duplicate ? '<div class="scan-fill-flag">Already in portfolio</div>' : '';
      return `
        <label class="scan-fill${fill.duplicate ? ' is-duplicate' : ''}">
          ${checkbox}
          <div class="scan-fill-copy">
            <div class="scan-fill-title">${escapeHtml(fill.product || 'Unknown product')}</div>
            <div class="scan-fill-meta">${escapeHtml(side)} ${qty} · ${escapeHtml(fill.isin)} · ${escapeHtml(when)}</div>
            ${flag}
          </div>
          <div class="scan-fill-amount">${formatSignedEur(Number(fill.totalEur) || 0)}</div>
        </label>
      `;
    }).join('');

    const summary = result.newCount
      ? `I found ${result.newCount} fill${result.newCount === 1 ? '' : 's'} that can be added.${result.duplicateCount ? ` ${result.duplicateCount} already in the portfolio.` : ''} Confirm to import the selected ones.`
      : 'Everything I found is already in the portfolio.';

    $('scan-overlay').innerHTML = `
      <div class="dialog dialog-scan" role="dialog" aria-labelledby="scan-title">
        <div class="dialog-handle" aria-hidden="true"></div>
        <h3 id="scan-title">Mailbox scan</h3>
        <p class="scan-summary">${escapeHtml(summary)}</p>
        <div class="scan-fills">${rows}</div>
        <div class="dialog-actions">
          <button class="btn btn-outline" data-close-scan type="button">Cancel</button>
          <button class="btn btn-primary" id="scan-import-btn" type="button" ${result.newCount ? '' : 'disabled'}>Add selected</button>
        </div>
      </div>
    `;
    openOverlay('scan-overlay');
    const importBtn = $('scan-import-btn');
    if (importBtn && result.newCount) {
      importBtn.onclick = () => confirmScanImport(result.token);
    }
  }

  async function confirmScanImport(token) {
    const fillIds = [...document.querySelectorAll('#scan-overlay [data-fill-id]:checked')].map((el) => el.dataset.fillId);
    if (!fillIds.length) {
      showToast('Select at least one fill to add.', false);
      return;
    }
    closeOverlay('scan-overlay');
    state.uploadInProgress = true;
    showProgress('Adding selected fills…');
    try {
      const resp = await fetch('/api/gmail/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, fillIds }),
      });
      const result = await resp.json();
      if (!result.success) {
        hideProgress();
        showToast(result.message || 'Import failed', false);
        return;
      }
      if (result.newTransactions > 0) await Promise.all([reloadAllData(), loadMailImports()]);
      hideProgress();
      showToast(result.message, true);
    } catch (err) {
      hideProgress();
      showToast(`Import failed: ${err.message}`, false);
    } finally {
      state.uploadInProgress = false;
    }
  }

  function openConfirm(title, message, confirmLabel, onConfirm) {
    $('confirm-overlay').innerHTML = `
      <div class="dialog" role="dialog">
        <div class="dialog-handle" aria-hidden="true"></div>
        <h3>${title}</h3>
        <p class="muted-empty" style="text-align:left;padding:0 0 0.5rem;">${message}</p>
        <div class="dialog-actions">
          <button class="btn btn-outline" data-close-confirm type="button">Cancel</button>
          <button class="btn btn-destructive" id="confirm-action" type="button">${confirmLabel}</button>
        </div>
      </div>
    `;
    openOverlay('confirm-overlay');
    $('confirm-action').onclick = () => {
      closeOverlay('confirm-overlay');
      onConfirm();
    };
  }

  function openManualModal() {
    const today = new Date().toISOString().split('T')[0];
    $('manual-overlay').innerHTML = `
      <div class="dialog" role="dialog">
        <div class="dialog-handle" aria-hidden="true"></div>
        <h3>Add other-broker holding</h3>
        <div class="form-group"><label for="mh-name">Name</label><input id="mh-name" type="text" placeholder="e.g. Vanguard FTSE All-World"></div>
        <div class="form-group"><label for="mh-ticker">Yahoo ticker</label><input id="mh-ticker" type="text" placeholder="e.g. VWCE.DE"></div>
        <div class="form-group"><label for="mh-quantity">Quantity</label><input id="mh-quantity" type="number" step="0.001" min="0" placeholder="10"></div>
        <div class="form-group">
          <label>Price input</label>
          <div class="radio-row">
            <label><input type="radio" name="mh-price-mode" value="total" checked> Total amount</label>
            <label><input type="radio" name="mh-price-mode" value="per-share"> Per share</label>
          </div>
        </div>
        <div class="form-group"><label for="mh-price" id="mh-price-label">Total amount (€)</label><input id="mh-price" type="number" step="0.01" min="0" placeholder="10000"></div>
        <div class="form-group"><label for="mh-date">Purchase date</label><input id="mh-date" type="date" value="${today}"></div>
        <div class="form-group"><label for="mh-broker">Broker (optional)</label><input id="mh-broker" type="text" placeholder="e.g. Bolero"></div>
        <div class="dialog-actions">
          <button class="btn btn-outline" data-close-manual type="button">Cancel</button>
          <button class="btn btn-primary" id="mh-submit" type="button">Add holding</button>
        </div>
      </div>
    `;
    openOverlay('manual-overlay');
  }

  async function submitManualHolding() {
    const name = $('mh-name')?.value.trim();
    const ticker = $('mh-ticker')?.value.trim();
    const quantity = parseFloat($('mh-quantity')?.value);
    const price = parseFloat($('mh-price')?.value);
    const date = $('mh-date')?.value;
    const broker = $('mh-broker')?.value.trim();
    const mode = document.querySelector('input[name="mh-price-mode"]:checked')?.value || 'total';
    if (!name || !ticker || !quantity || quantity <= 0 || !price || price <= 0 || !date) {
      showToast('Fill in all required fields.', false);
      return;
    }
    const body = { display_name: name, yahoo_ticker: ticker, quantity, purchase_date: date, broker: broker || undefined };
    if (mode === 'total') body.purchase_price_total = price;
    else body.purchase_price_per_share = price;
    try {
      const resp = await fetch('/api/manual-holdings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await resp.json();
      if (!result.success) {
        showToast(result.message || 'Failed to add holding', false);
        return;
      }
      closeOverlay('manual-overlay');
      await reloadAllData();
      showToast('Holding added', true);
    } catch (err) {
      showToast(`Error adding holding: ${err.message}`, false);
    }
  }

  async function deleteManualHolding(id) {
    try {
      const resp = await fetch(`/api/manual-holdings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const result = await resp.json();
      if (!result.success) {
        showToast(result.message || 'Failed to delete holding', false);
        return;
      }
      await reloadAllData();
    } catch (err) {
      showToast(`Error deleting holding: ${err.message}`, false);
    }
  }

  async function purgeDatabase() {
    try {
      const resp = await fetch('/api/purge-database', { method: 'POST' });
      const result = await resp.json();
      if (result.success) {
        clearCache();
        showToast('Database purged — reloading…', true);
        setTimeout(() => window.location.reload(), 1200);
      } else {
        showToast(result.message, false);
      }
    } catch (err) {
      showToast(`Error purging: ${err.message}`, false);
    }
  }

  // ─── Phone notifications (web push) ───────────────────────────────────
  // Like TasKatya: allow notifications once and the server pushes to this
  // phone. A random device token proves the subscription is this phone's.

  const pushState = { config: null, subscription: null, active: false, busy: false };

  function pushDeviceToken() {
    let token = localStorage.getItem('pushDeviceToken');
    if (!token) {
      token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) => n.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('pushDeviceToken', token);
    }
    return token;
  }

  function pushSupport() {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    const supported = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (!window.isSecureContext) return { ok: false, why: 'Needs the HTTPS address of the app.' };
    if (ios && !standalone) return { ok: false, why: 'On iPhone: Share → Add to Home Screen, open it from there and turn this on.' };
    if (!supported) return { ok: false, why: 'This browser cannot receive notifications. Try Safari or Chrome.' };
    return { ok: true };
  }

  async function pushRequest(path, body) {
    const resp = await fetch(`/api/push/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await resp.json().catch(() => ({}));
    if (!resp.ok) throw Object.assign(new Error(result.message || 'That did not work, try again'), { status: resp.status });
    return result;
  }

  function urlBase64ToBytes(value) {
    const padded = `${value}${'='.repeat((4 - (value.length % 4)) % 4)}`.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  }

  function renderPushSettings() {
    const support = pushSupport();
    const toggle = $('notify-toggle');
    toggle.checked = pushState.active;
    toggle.disabled = !support.ok || pushState.busy;
    renderSettingsSummary();
    $('notify-row').classList.toggle('is-disabled', !support.ok);
    $('notify-test-btn').hidden = !pushState.active;
    const hint = $('notify-hint');
    const secureUrl = pushState.config?.publicUrl;
    if (!window.isSecureContext && secureUrl?.startsWith('https://')) {
      hint.innerHTML = `Open <a href="${escapeHtml(secureUrl)}">${escapeHtml(new URL(secureUrl).host)}</a> to turn this on.`;
      return;
    }
    hint.textContent = support.ok
      ? 'Percentages only, never amounts on your lock screen.'
      : support.why;
  }

  // Keeps the page itself on this device (service-worker.js), so the next
  // visit starts without waiting for the network, and receives notifications.
  async function registerWorker() {
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return null;
    return navigator.serviceWorker.register('/service-worker.js', { scope: '/' });
  }

  async function loadPushSettings() {
    const support = pushSupport();
    renderPushSettings();
    try {
      if (!pushState.config) pushState.config = await (await fetch('/api/push/config')).json();
    } catch { /* the hint stays generic */ }
    if (!support.ok) {
      renderPushSettings();
      return;
    }
    try {
      const registration = await registerWorker();
      await navigator.serviceWorker.ready;
      pushState.subscription = await registration.pushManager.getSubscription();
      pushState.active = false;
      if (pushState.subscription && localStorage.getItem('pushDeviceToken')) {
        const status = await pushRequest('status', { endpoint: pushState.subscription.endpoint, token: pushDeviceToken() });
        pushState.active = Boolean(status.active);
      }
    } catch (err) {
      console.error('Failed to load push status', err);
    }
    renderPushSettings();
  }

  async function subscribePush() {
    const registration = await navigator.serviceWorker.ready;
    const options = { userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(pushState.config.publicKey) };
    let subscription = await registration.pushManager.getSubscription() || await registration.pushManager.subscribe(options);
    try {
      await pushRequest('subscribe', { subscription: subscription.toJSON(), token: pushDeviceToken() });
    } catch (err) {
      if (err.status !== 409) throw err;
      // Signed up under another token before: start over with a fresh one.
      await subscription.unsubscribe();
      subscription = await registration.pushManager.subscribe(options);
      await pushRequest('subscribe', { subscription: subscription.toJSON(), token: pushDeviceToken() });
    }
    return subscription;
  }

  async function togglePush() {
    if (pushState.busy) return;
    const turnOn = !pushState.active;
    // Ask in the tap itself: Safari only allows it inside the user gesture.
    const permission = turnOn ? Notification.requestPermission() : Promise.resolve('granted');
    pushState.busy = true;
    renderPushSettings();
    try {
      if (turnOn) {
        if (await permission !== 'granted') throw new Error('Notifications are blocked. Allow them in the phone settings.');
        if (!pushState.config?.publicKey) pushState.config = await (await fetch('/api/push/config')).json();
        pushState.subscription = await subscribePush();
        pushState.active = true;
        showToast('Notifications on for this phone', true);
      } else if (pushState.subscription) {
        await pushRequest('unsubscribe', { endpoint: pushState.subscription.endpoint, token: pushDeviceToken() });
        await pushState.subscription.unsubscribe();
        pushState.subscription = null;
        pushState.active = false;
        showToast('Notifications off for this phone', true);
      }
    } catch (err) {
      showToast(err.message, false);
    } finally {
      pushState.busy = false;
      renderPushSettings();
    }
  }

  function bindNotifyEvents() {
    $('notify-toggle').addEventListener('change', (e) => {
      e.target.checked = pushState.active;
      togglePush();
    });
    $('notify-test-btn').addEventListener('click', async () => {
      if (!pushState.subscription) return;
      try {
        await pushRequest('test', { endpoint: pushState.subscription.endpoint, token: pushDeviceToken() });
        showToast('Test sent, check your phone', true);
      } catch (err) {
        if (err.status === 404) {
          pushState.active = false;
          renderPushSettings();
        }
        showToast(err.message, false);
      }
    });
  }
