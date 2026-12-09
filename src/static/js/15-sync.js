  // The sync button in the top bar opens one sheet: how the last round of
  // Yahoo prices went, and how each broker is linked (the same statuses as
  // Settings → Brokers). Opening it also fetches prices that are a minute old.

  const SYNC_REFRESH_ON_OPEN_MS = 60 * 1000;
  // A last trade older than this means the markets are closed, not that the
  // fetch failed.
  const MARKET_QUIET_MS = 30 * 60 * 1000;

  function syncSheetOpen() {
    return $('sync-overlay').classList.contains('show');
  }

  function openSyncSheet() {
    renderSyncSheet();
    openOverlay('sync-overlay');
    const sync = state.priceSync;
    if (sync.status !== 'running' && Date.now() - (sync.at || 0) >= SYNC_REFRESH_ON_OPEN_MS) refreshLivePrices();
  }

  // Prices: what the last fetch brought, in one line and a pill, plus every
  // holding Yahoo had nothing for.
  function priceSyncStatus() {
    const sync = state.priceSync;
    if (sync.status === 'running') {
      return { dot: 'synced', pill: 'Updating', meta: 'Asking Yahoo Finance for the latest prices…' };
    }
    if (sync.status === 'failed') {
      return { dot: 'warn', pill: 'Failed', meta: sync.message || 'Could not reach Yahoo Finance' };
    }
    if (sync.status !== 'ok') {
      return { dot: 'off', pill: 'Not yet', meta: 'No prices fetched since the app opened' };
    }
    const when = freshness(new Date(sync.at).toISOString());
    const counted = sync.total ? `${sync.count} of ${sync.total} prices` : `${sync.count} prices`;
    const missing = sync.total - sync.count;
    return missing > 0
      ? { dot: 'warn', pill: `${missing} missing`, meta: `${counted} · ${when}` }
      : { dot: 'live', pill: 'Up to date', meta: `${counted} · ${when}` };
  }

  // "Last trade 17:35" today, "Last trade Fri 17:35" before: when the newest
  // price is that old, the markets are closed.
  function lastTradeNote(iso) {
    if (!iso) return null;
    const at = new Date(iso);
    if (Number.isNaN(at.getTime()) || Date.now() - at.getTime() < MARKET_QUIET_MS) return null;
    const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const sameDay = at.toDateString() === new Date().toDateString();
    const day = sameDay ? '' : `${at.toLocaleDateString('en-GB', { weekday: 'short' })} `;
    return `Markets closed · last trade ${day}${time}`;
  }

  function syncRowHtml({ tile, tileColor, title, meta, dot, pill, page }) {
    const tag = page ? 'button' : 'div';
    const attrs = page
      ? `class="settings-row settings-nav broker-nav" type="button" data-sync-open="${page}"`
      : 'class="settings-row settings-row-static settings-nav broker-nav"';
    return `<${tag} ${attrs}>
      <span class="settings-tile broker-mark" style="--tile: ${tileColor}" aria-hidden="true">${tile}</span>
      <span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(meta)}</small></span>
      <span class="broker-pill is-${dot}"><i class="broker-dot is-${dot}"></i>${escapeHtml(pill)}</span>
      ${page ? '<svg class="settings-row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>' : '<span class="sync-chevron-space" aria-hidden="true"></span>'}
    </${tag}>`;
  }

  function renderSyncSheet() {
    const sync = state.priceSync;
    const prices = priceSyncStatus();
    const offline = $('live-refresh-btn').classList.contains('is-offline');
    const running = sync.status === 'running';
    const notes = [
      lastTradeNote(sync.latestTrade),
      sync.backfill ? 'Filling in missing daily closes in the background' : null,
    ].filter(Boolean);

    const brokers = brokerStatuses();
    const shown = brokers.filter((b) => b.show);
    const tiles = {
      degiro: { tile: 'D', tileColor: 'var(--broker-degiro)' },
      saxo: { tile: 'S', tileColor: 'var(--broker-saxo)' },
      other: { tile: '+', tileColor: 'var(--broker-other)' },
    };

    $('sync-body').innerHTML = `
      ${offline ? `<p class="sync-offline">Can't reach the server. It tries again by itself; what you see is the last data it sent.</p>` : ''}
      <section class="settings-section">
        <div class="settings-kicker">Prices</div>
        <div class="settings-group">
          ${syncRowHtml({ tile: 'Y', tileColor: 'var(--broker-yahoo)', title: 'Yahoo Finance', ...prices })}
          ${(sync.errors || []).map((error) => `
            <div class="settings-row settings-row-static sync-error">
              <span><small>${escapeHtml(error)}</small></span>
            </div>`).join('')}
          <button class="settings-row sync-refresh" type="button" data-sync-refresh ${running || offline ? 'disabled' : ''}>
            <span><strong>${running ? 'Updating…' : 'Refresh prices now'}</strong></span>
          </button>
        </div>
        ${notes.length ? `<p class="settings-hint">${notes.map(escapeHtml).join('<br>')}</p>` : ''}
      </section>
      <section class="settings-section">
        <div class="settings-kicker">Brokers</div>
        <div class="settings-group">
          ${(shown.length ? shown : brokers).map((b) => syncRowHtml({ ...tiles[b.key], title: b.key === 'other' ? 'Other brokers' : b.name, ...b })).join('')}
        </div>
        <p class="settings-hint">Tap a broker for its settings.</p>
      </section>`;
  }

  // The button carries a dot when something needs a look: prices that did
  // not come in, or a broker that stopped syncing.
  function renderSyncButton() {
    const btn = $('live-refresh-btn');
    const sync = state.priceSync;
    const pricesOff = sync.status === 'failed' || (sync.status === 'ok' && sync.count < sync.total);
    const brokerOff = brokerStatuses().some((b) => b.show && b.dot === 'warn');
    btn.classList.toggle('needs-look', pricesOff || brokerOff);
    if (syncSheetOpen()) renderSyncSheet();
  }

  function bindSyncEvents() {
    $('live-refresh-btn').addEventListener('click', openSyncSheet);
    $('sync-body').addEventListener('click', (e) => {
      if (e.target.closest('[data-sync-refresh]')) {
        refreshLivePrices();
        return;
      }
      const row = e.target.closest('[data-sync-open]');
      if (row) {
        closeOverlay('sync-overlay');
        openSettings(row.dataset.syncOpen);
      }
    });
  }
