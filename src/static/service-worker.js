self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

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
