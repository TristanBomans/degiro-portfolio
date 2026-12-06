// Sign-in in front of the app. Loaded before app.js; the app starts once
// window.portfolioAuthReady resolves. Without accounts on the server it
// resolves at once and nothing here shows.
(() => {
  const nativeFetch = window.fetch.bind(window);
  let clerk = null;
  let gate = null;

  const isApi = (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    return url.origin === location.origin && url.pathname.startsWith('/api/');
  };

  // Every API call carries the session token.
  window.fetch = async (input, init = {}) => {
    if (!clerk?.session || !isApi(input)) return nativeFetch(input, init);
    const token = await clerk.session.getToken().catch(() => null);
    const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const res = await nativeFetch(input, { ...init, headers });
    if (res.status === 401 || res.status === 403) recheck(res.clone());
    return res;
  };

  // A session that ended, or an account that lost access, shows the gate again.
  let rechecking = false;
  async function recheck(res) {
    if (rechecking) return;
    const body = await res.json().catch(() => ({}));
    if (!['signed_out', 'no_account', 'vpn_only'].includes(body.error)) return;
    rechecking = true;
    location.reload();
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function showGate(html) {
    if (!gate) {
      gate = document.createElement('div');
      gate.className = 'auth-gate';
      gate.setAttribute('role', 'dialog');
      gate.setAttribute('aria-modal', 'true');
      document.body.appendChild(gate);
      document.documentElement.classList.add('auth-gated');
    }
    gate.innerHTML = `
      <div class="auth-card">
        <div class="auth-brand">
          <div class="brand-mark" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><path d="M2 12.5L5.5 8.2 8.4 10.4 14 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
          <span>Portfolio</span>
        </div>
        ${html}
      </div>`;
    return gate;
  }

  function hideGate() {
    gate?.remove();
    gate = null;
    document.documentElement.classList.remove('auth-gated');
  }

  function message(title, text, { signOut = true, action = '' } = {}) {
    const el = showGate(`
      <h1 class="auth-title">${esc(title)}</h1>
      <p class="auth-text">${text}</p>
      <div class="auth-actions">
        ${action}
        ${signOut ? '<button class="btn" type="button" data-auth-signout>Use another account</button>' : ''}
      </div>`);
    el.querySelector('[data-auth-signout]')?.addEventListener('click', () => clerk.signOut({ redirectUrl: location.href }));
    return el;
  }

  function loadScript(src, attrs = {}) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.crossOrigin = 'anonymous';
      for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function api(path, body) {
    const res = await fetch(path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  const userLabel = () => clerk.user?.primaryEmailAddress?.emailAddress || clerk.user?.fullName || 'this login';
  const claimToken = () => (location.pathname.match(/^\/claim\/([A-Za-z0-9_-]+)$/) || [])[1] || null;

  function signIn() {
    const el = showGate('<div class="auth-signin" id="auth-signin"></div><p class="auth-hint">Opening this from WhatsApp or another app? Use Safari or Chrome: Google blocks sign-in inside apps.</p>');
    clerk.mountSignIn(el.querySelector('#auth-signin'), {
      forceRedirectUrl: location.href,
      signUpForceRedirectUrl: location.href,
      withSignUp: true,
    });
    return new Promise((resolve) => {
      const off = clerk.addListener(({ session }) => {
        if (session) { off(); resolve(); }
      });
    });
  }

  // A claim link: link the portfolio behind it to this login.
  async function claim(token) {
    const info = await api('/api/account/claim-info', { token });
    if (!info.ok) {
      message('This link does not work', esc(info.data.message || 'Ask for a new link.'), { signOut: false, action: '<a class="btn btn-primary" href="/">Continue</a>' });
      return new Promise(() => {});
    }
    const { name, vpn_only: vpnOnly, role, shared_by: sharedBy } = info.data.account;
    const vpnNote = vpnOnly ? ' It only opens over the VPN.' : '';
    const el = role === 'owner'
      ? message(`Open “${name}” with this login?`,
        `The portfolio <strong>${esc(name)}</strong> moves to <strong>${esc(userLabel())}</strong>. From now on you open it by signing in with this account.${vpnNote}`,
        { action: '<button class="btn btn-primary" type="button" data-auth-claim>Link portfolio</button>' })
      : message(`Join “${name}”?`,
        `${sharedBy ? `<strong>${esc(sharedBy)}</strong> shares` : 'You were invited to'} the portfolio <strong>${esc(name)}</strong>${sharedBy ? ' with you' : ''}, ${role === 'viewer' ? 'to view' : 'with full access'}. You open it by signing in as <strong>${esc(userLabel())}</strong>.${vpnNote}`,
        { action: '<button class="btn btn-primary" type="button" data-auth-claim>Open portfolio</button>' });
    return new Promise((resolve) => {
      el.querySelector('[data-auth-claim]').addEventListener('click', async (event) => {
        event.currentTarget.disabled = true;
        const res = await api('/api/account/claim', { token });
        if (!res.ok) {
          message('Could not link this portfolio', esc(res.data.message || 'Try again.'));
          return;
        }
        history.replaceState(null, '', '/');
        resolve();
      });
    });
  }

  const ROLE_LABEL = { owner: 'Owner', full: 'Full access', viewer: 'View only' };
  const PERSON_ICON = '<svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5"/></svg>';

  // Settings opens with who you are (like the Apple ID row on iOS); the
  // account page behind it has sign-out and, for the owner, sharing.
  function accountSettings(account) {
    const slot = document.getElementById('settings-account-slot');
    const page = document.getElementById('settings-account-page');
    if (!slot || !page || page.childElementCount) return;
    const roleNote = account.role === 'owner' ? '' : ` · ${ROLE_LABEL[account.role]}`;
    const meta = `${esc(account.name)}${roleNote}${account.vpn_only ? ' · VPN only' : ''}`;
    const initial = esc((clerk.user?.firstName || userLabel()).trim().charAt(0).toUpperCase() || '?');
    slot.innerHTML = `
      <section class="settings-section">
        <div class="settings-group">
          <button class="settings-row settings-nav settings-profile" type="button" data-settings-open="account">
            <span class="settings-avatar" aria-hidden="true">${initial}</span>
            <span><strong>${esc(userLabel())}</strong><small>${meta}${account.role === 'owner' ? ' · Sharing' : ''}</small></span>
            <span class="settings-value"></span>
            <svg class="settings-row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
          </button>
        </div>
      </section>`;
    const section = document.createElement('div');
    section.innerHTML = `
      <section class="settings-section">
        <div class="settings-group">
          <div class="settings-row settings-row-static">
            ${PERSON_ICON}
            <span><strong>${esc(userLabel())}</strong><small>${meta}</small></span>
            <button class="btn btn-ghost" type="button" id="settings-signout">Sign out</button>
          </div>
        </div>
      </section>
      ${account.role === 'owner' ? `
      <section class="settings-section">
      <div class="settings-kicker">Shared with</div>
      <div class="settings-group">
        <div id="share-people"></div>
        <div class="settings-row settings-row-static">
          <svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 19c1.2-3 3.6-4.5 6.5-4.5s5.3 1.5 6.5 4.5"/><path d="M19 8v6M16 11h6"/></svg>
          <span><strong>Invite someone</strong><small>One person, valid 14 days</small></span>
          <div class="seg seg-compact" id="share-role" role="group" aria-label="Access">
            <button type="button" data-share-role="viewer" class="active" aria-pressed="true">View</button>
            <button type="button" data-share-role="full" aria-pressed="false">Full</button>
          </div>
        </div>
        <button class="settings-row share-create" id="share-create" type="button">
          <svg class="settings-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>
          <span><strong id="share-create-title">Create invite link</strong><small id="share-create-meta">View only</small></span>
          <svg class="settings-row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
        </button>
      </div>
      <p class="settings-hint">View only sees everything but changes nothing. Full access can also import, scan mail and change settings.${account.vpn_only ? ' Everyone opens this portfolio over the VPN only.' : ''}</p>
      </section>` : ''}`;
    page.append(...section.children);
    page.querySelector('#settings-signout').addEventListener('click', () => clerk.signOut({ redirectUrl: '/' }));
    if (account.role === 'owner') shareSettings(page);
  }

  function shareSettings(section) {
    const people = section.querySelector('#share-people');
    const create = section.querySelector('#share-create');
    const title = section.querySelector('#share-create-title');
    const meta = section.querySelector('#share-create-meta');
    let role = 'viewer';
    let url = null;

    function reset() {
      url = null;
      create.classList.remove('is-ready');
      title.textContent = 'Create invite link';
      meta.textContent = ROLE_LABEL[role];
    }

    async function loadPeople() {
      const { ok, data } = await api('/api/account/members');
      if (!ok) return;
      const others = data.members.filter((m) => !m.you);
      people.innerHTML = others.length ? others.map((m) => `
        <div class="settings-row settings-row-static">
          ${PERSON_ICON}
          <span><strong>${esc(m.label || 'Someone')}</strong><small>${ROLE_LABEL[m.role]}</small></span>
          <button class="share-remove" type="button" data-share-remove="${esc(m.id)}" data-share-name="${esc(m.label || 'this person')}">Remove</button>
        </div>`).join('') : `
        <div class="settings-row settings-row-static">
          ${PERSON_ICON}
          <span><strong>Only you</strong><small>Nobody else can open this portfolio</small></span>
        </div>`;
      // The group draws lines between its rows; this wrapper holds some of them.
      people.style.display = 'contents';
    }

    section.querySelector('#share-role').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-share-role]');
      if (!btn) return;
      role = btn.dataset.shareRole;
      for (const b of section.querySelectorAll('[data-share-role]')) {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      }
      reset();
    });

    create.addEventListener('click', async () => {
      if (url) {
        // A link is ready: share it (phones) or copy it.
        if (navigator.share) {
          navigator.share({ title: 'Portfolio', text: 'Open my portfolio with this link:', url }).catch(() => {});
        } else {
          await navigator.clipboard?.writeText(url).catch(() => {});
          title.textContent = 'Copied';
        }
        return;
      }
      create.disabled = true;
      title.textContent = 'Creating link…';
      const { ok, data } = await api('/api/account/invites', { role });
      create.disabled = false;
      if (!ok) {
        title.textContent = 'Could not create a link';
        meta.textContent = data.message || 'Try again.';
        return;
      }
      url = data.url;
      create.classList.add('is-ready');
      title.textContent = navigator.share ? 'Share invite link' : 'Copy invite link';
      meta.textContent = url.replace(/^https?:\/\//, '');
    });

    people.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-share-remove]');
      if (!btn || !confirm(`Remove ${btn.dataset.shareName}? They can no longer open this portfolio.`)) return;
      btn.disabled = true;
      const res = await fetch(`/api/account/members/${encodeURIComponent(btn.dataset.shareRemove)}`, { method: 'DELETE' });
      if (res.ok) loadPeople(); else btn.disabled = false;
    });

    reset();
    loadPeople();
  }

  async function start() {
    const config = await nativeFetch('/api/auth/config').then((r) => r.json()).catch(() => ({ accounts: false }));
    if (!config.accounts) return;

    showGate('<div class="auth-loading" aria-label="Loading"></div>');
    const key = config.publishable_key;
    const host = atob(key.split('_')[2]).slice(0, -1);
    await loadScript(`https://${host}/npm/@clerk/ui@1/dist/ui.browser.js`);
    await loadScript(`https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, { 'data-clerk-publishable-key': key });
    clerk = window.Clerk;
    await clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });

    if (!clerk.isSignedIn) await signIn();
    const token = claimToken();
    if (token) await claim(token);

    const { ok, data } = await api('/api/account');
    if (!ok) {
      message('Could not sign in', esc(data.message || 'Try again later.'));
      return new Promise(() => {});
    }
    if (!data.account) {
      message('No portfolio yet', `There is no portfolio linked to <strong>${esc(userLabel())}</strong>. Ask for the link to yours.`);
      return new Promise(() => {});
    }
    if (data.blocked) {
      message('Only over the VPN', `<strong>${esc(data.account.name)}</strong> can only be opened over the VPN. Connect to it and reload.`,
        { action: '<button class="btn btn-primary" type="button" onclick="location.reload()">Reload</button>' });
      return new Promise(() => {});
    }
    hideGate();
    // View only: the controls that change data are hidden (the server refuses them anyway).
    document.documentElement.classList.toggle('role-viewer', data.account.role === 'viewer');
    accountSettings(data.account);
  }

  window.portfolioAuthReady = start().catch((err) => {
    console.error(err);
    showGate(`<h1 class="auth-title">Sign-in is unavailable</h1><p class="auth-text">${esc(err.message)}</p>`);
    return new Promise(() => {});
  });
})();
