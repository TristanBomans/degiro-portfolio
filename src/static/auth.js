// Sign-in in front of the app. Loaded before app.js, which starts at once and
// looks at three things here (window.portfolioAuth):
//   mayShowCache  whether this device may show the last known numbers before
//                 the sign-in is checked
//   ready         resolves when the server can be asked for data: right away
//                 without accounts, else once there is a session
//   keepNothing   true once signed out: no more numbers are kept here
// The server decides who gets data either way. What this file remembers only
// decides whether numbers already on this device show a second earlier.
(() => {
  const nativeFetch = window.fetch.bind(window);
  let clerk = null;
  let gate = null;

  // ── What this device remembers of the last sign-in ──
  const REMEMBER_KEY = 'degiro-signed-in';
  const CACHE_PREFIX = 'pm-cache:';
  const REMEMBER_FOR_MS = 7 * 24 * 60 * 60 * 1000;

  function readRemembered() {
    try {
      return JSON.parse(localStorage.getItem(REMEMBER_KEY));
    } catch {
      return null;
    }
  }

  function remember(entry) {
    try {
      localStorage.setItem(REMEMBER_KEY, JSON.stringify({ ...entry, at: Date.now() }));
    } catch { /* private mode: the sign-in is checked first every time */ }
  }

  function clearNumbers() {
    try {
      Object.keys(localStorage).filter((key) => key.startsWith(CACHE_PREFIX)).forEach((key) => localStorage.removeItem(key));
    } catch { /* nothing was kept */ }
  }

  // Signed out, or access gone: no numbers stay behind on this device, and
  // the page that is still open keeps none either.
  async function forget() {
    window.portfolioAuth.keepNothing = true;
    clearNumbers();
    try { localStorage.removeItem(REMEMBER_KEY); } catch { /* nothing was kept */ }
    await window.caches?.delete('portfolio-shell').catch(() => {});
  }

  // Clerk keeps when the user last signed in in a cookie; 0 is signed out.
  const hasSessionCookie = () => document.cookie.split(';')
    .some((part) => /^\s*__client_uat[\w-]*=[1-9]/.test(part));

  const isRecent = (entry) => Date.now() - entry.at < REMEMBER_FOR_MS;

  // ── The settings of this server, written into the page (indexHtml) ──
  // Asked for when they are not, or when it matters how this visit comes in.
  const pageSettings = (() => {
    try {
      return JSON.parse(document.querySelector('meta[name="portfolio-auth"]').content);
    } catch {
      return null;
    }
  })();
  let configRequest = null;
  const askConfig = () => {
    configRequest ||= nativeFetch('/api/auth/config').then((r) => r.json());
    return configRequest;
  };

  // ── API calls ──
  const OPEN_PATHS = new Set(['/api/ping', '/api/auth/config']);
  const apiPath = (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    return url.origin === location.origin && url.pathname.startsWith('/api/') ? url.pathname : null;
  };

  let openApi;
  const apiOpen = new Promise((resolve) => { openApi = resolve; });

  // Every API call waits for the session and carries its token.
  window.fetch = async (input, init = {}) => {
    const path = apiPath(input);
    if (!path || OPEN_PATHS.has(path)) return nativeFetch(input, init);
    await apiOpen;
    if (!clerk?.session) {
      const res = await nativeFetch(input, init);
      if (res.status === 401) retrySignIn();
      return res;
    }
    const token = await clerk.session.getToken().catch(() => null);
    const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const res = await nativeFetch(input, { ...init, headers });
    if (res.status === 401 || res.status === 403) recheck(res.clone());
    return res;
  };

  // The page opened without a connection, on the last known numbers. Now the
  // server answers: with the sign-in back too it starts over, else it says so.
  let missedSignIn = null;
  async function retrySignIn() {
    const key = missedSignIn;
    missedSignIn = null;
    if (!key) return;
    try {
      if (!window.Clerk) await loadClerk(key);
      await window.Clerk.load();
      location.reload();
    } catch (err) {
      showUnavailable(err);
    }
  }

  // A session that ended, or an account that lost access, shows the gate
  // again. Only once inside: before that the gate is there, and says why.
  let inside = false;
  let rechecking = false;
  async function recheck(res) {
    if (rechecking || !inside) return;
    const body = await res.json().catch(() => ({}));
    if (!['signed_out', 'no_account', 'vpn_only'].includes(body.error)) return;
    startOver();
  }

  // From the top, without what was remembered: that way shows what is wrong.
  async function startOver() {
    rechecking = true;
    await forget();
    location.reload();
    return new Promise(() => {});
  }

  async function signOut(redirectUrl) {
    await forget();
    clerk.signOut({ redirectUrl });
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

  function showUnavailable(err) {
    showGate(`<h1 class="auth-title">Sign-in is unavailable</h1><p class="auth-text">${esc(err.message)}</p>
      <div class="auth-actions"><button class="btn btn-primary" type="button" onclick="location.reload()">Try again</button></div>`);
  }

  function message(title, text, { signOut = true, action = '' } = {}) {
    const el = showGate(`
      <h1 class="auth-title">${esc(title)}</h1>
      <p class="auth-text">${text}</p>
      <div class="auth-actions">
        ${action}
        ${signOut ? '<button class="btn" type="button" data-auth-signout>Use another account</button>' : ''}
      </div>`);
    el.querySelector('[data-auth-signout]')?.addEventListener('click', () => signOut(location.href));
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
    page.querySelector('#settings-signout').addEventListener('click', () => signOut('/'));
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

  // Clerk's scripts come from its own address, which is written in the key.
  function clerkScript(key, file) {
    const host = atob(key.split('_')[2]).slice(0, -1);
    return `https://${host}/npm/${file}`;
  }

  const loadClerk = (key) => loadScript(clerkScript(key, '@clerk/clerk-js@6/dist/clerk.browser.js'), { 'data-clerk-publishable-key': key });
  const loadClerkUi = (key) => loadScript(clerkScript(key, '@clerk/ui@1/dist/ui.browser.js'));

  function sessionStarted() {
    clerk = window.Clerk;
    openApi();
  }

  function enter(account) {
    inside = true;
    remember({ userId: clerk.user.id, accountId: account.id, vpnOnly: account.vpn_only, role: account.role });
    // View only: the controls that change data are hidden (the server refuses them anyway).
    document.documentElement.classList.toggle('role-viewer', account.role === 'viewer');
    accountSettings(account);
  }

  // Someone who was here before: the session is picked up behind the numbers
  // already on screen, without the sign-in screen's own script.
  async function resume(key, known) {
    document.documentElement.classList.toggle('role-viewer', known.role === 'viewer');
    try {
      await loadClerk(key);
      await window.Clerk.load();
    } catch (err) {
      // No connection: the app says so itself, and starts over once there is.
      console.error(err);
      missedSignIn = key;
      openApi();
      return;
    }
    if (!window.Clerk.isSignedIn || window.Clerk.user.id !== known.userId) return startOver();
    inside = true;
    sessionStarted();
    api('/api/account').then(({ ok, data }) => {
      if (!ok) return null;
      if (data.account?.id !== known.accountId || data.blocked) return startOver();
      return enter(data.account);
    }).catch((err) => console.error(err));
    return undefined;
  }

  async function signInFirst(key, known) {
    showGate('<div class="auth-loading" aria-label="Loading"></div>');
    await Promise.all([loadClerk(key), loadClerkUi(key)]);
    await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    clerk = window.Clerk;

    if (!clerk.isSignedIn) await signIn();
    sessionStarted();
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
    // Numbers another login left on this device are not shown to this one.
    if (known?.userId !== clerk.user.id || known.accountId !== data.account.id) clearNumbers();
    enter(data.account);
    hideGate();
    return undefined;
  }

  async function start(allowCache) {
    const known = readRemembered();
    const settings = pageSettings || await askConfig().catch(() => null);
    if (!settings?.accounts) {
      // No accounts, or no answer: the app opens on what it has.
      allowCache(true);
      openApi();
      return undefined;
    }
    const cameBack = Boolean(known?.userId) && !claimToken() && isRecent(known) && hasSessionCookie();
    // A portfolio for the VPN only shows nothing before it is clear that this
    // visit comes in over it.
    const mayResume = cameBack && (!known.vpnOnly || (await askConfig().catch(() => null))?.on_vpn === true);
    allowCache(mayResume);
    return mayResume ? resume(settings.publishable_key, known) : signInFirst(settings.publishable_key, known);
  }

  // Signed out in another tab.
  window.addEventListener('storage', (event) => {
    if (event.key === REMEMBER_KEY && !event.newValue) window.portfolioAuth.keepNothing = true;
  });

  let allowCache;
  const mayShowCache = new Promise((resolve) => { allowCache = resolve; });
  window.portfolioAuth = { mayShowCache, keepNothing: false };
  window.portfolioAuth.ready = start(allowCache).catch((err) => {
    console.error(err);
    showUnavailable(err);
    return new Promise(() => {});
  });
})();
