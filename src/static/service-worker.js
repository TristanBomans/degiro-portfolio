// ─── The page itself, kept on this device ────────────────────────────
// Opening the app shows the page kept from last time at once; the one on the
// server is fetched behind it, for the next visit. The page asks for its
// script and styles by the hash of their contents (?v=), so a kept page
// always runs with the files it was made with. When the server runs another
// version the app says so and reloads (openNewVersion in js/03-shell.js),
// after dropping this cache. Data never passes through here: /api is left to
// the network, and the app keeps its own last numbers.
const SHELL = 'portfolio-shell';
const FILES = /\/static\/[^"' ]+\?v=[0-9a-f]+/g;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  // Where the browser can, data requests do not wake this worker.
  try {
    event.addRoutes?.({ condition: { urlPattern: new URLPattern({ pathname: '/api/*' }) }, source: 'network' });
  } catch { /* they pass through instead */ }
  event.waitUntil(fetchPage(event, '/').catch(() => {}));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    if (url.pathname === '/') event.respondWith(openPage(event));
  } else if (url.pathname.startsWith('/static/') && url.searchParams.has('v')) {
    event.respondWith(openFile(request));
  }
});

async function openPage(event) {
  const kept = await (await caches.open(SHELL)).match('/', { ignoreVary: true });
  const fresh = fetchPage(event, event.request);
  if (!kept) return fresh;
  event.waitUntil(fresh.catch(() => {}));
  return kept;
}

async function openFile(request) {
  const kept = await (await caches.open(SHELL)).match(request, { ignoreVary: true });
  return kept || fetch(request);
}

// The page goes in last, once every file it names is there. Only a server
// that says so has its page kept: during development nothing is.
async function fetchPage(event, request) {
  const response = await fetch(request);
  if (!response.ok || response.redirected) return response;
  if (response.headers.get('X-App-Shell') !== 'keep') {
    await caches.delete(SHELL);
    return response;
  }
  event.waitUntil(keepPage(response.clone()).catch(() => {}));
  return response;
}

async function keepPage(page) {
  const cache = await caches.open(SHELL);
  const files = new Set((await page.clone().text()).match(FILES));
  await Promise.all([...files].map(async (file) => {
    if (await cache.match(file, { ignoreVary: true })) return;
    const response = await fetch(file);
    if (!response.ok) throw new Error(`${file} answered ${response.status}`);
    await cache.put(file, response);
  }));
  await cache.put('/', page);
  for (const request of await cache.keys()) {
    const { pathname, search } = new URL(request.url);
    if (pathname !== '/' && !files.has(pathname + search)) await cache.delete(request);
  }
}

// Phone notifications pushed by the server (src/push.js, src/notifier.js).
self.addEventListener('push', (event) => {
  let message = { title: 'Portfolio', body: 'Something changed in your portfolio.' };
  try {
    if (event.data) message = { ...message, ...event.data.json() };
  } catch { /* keep the default */ }
  event.waitUntil(self.registration.showNotification(message.title, {
    body: message.body,
    icon: '/static/icon-192.png',
    badge: '/static/badge-96.png',
    tag: message.tag,
    data: { url: message.url || '/' },
  }));
});

// Open the app on the page the message is about, only ever on this origin.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let target = new URL('/', self.location.origin);
  try {
    const url = new URL(event.notification.data?.url || '/', self.location.origin);
    if (url.origin === self.location.origin) target = url;
  } catch { /* stay on the home page */ }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      await existing.focus();
      if ('navigate' in existing) await existing.navigate(target.href);
      return;
    }
    await self.clients.openWindow(target.href);
  })());
});
