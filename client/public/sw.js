/* NiK Smart Count service worker — offline shell + push + sync triggers.
 *
 * Security rules:
 *  - /api/* is NEVER cached (no sensitive business data in Cache Storage).
 *  - Only static shell assets (same-origin GET, non-/api) are cached.
 *  - Offline drafts live in the page's queue (localStorage), not here; this
 *    worker only signals the app to flush when connectivity returns.
 */
const VERSION = 'nsync-v1';
const SHELL = ['/', '/index.html', '/manifest.json', '/favicon.png', '/logo-app.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => undefined), // partial precache must not block install
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // network-only: never cache API data

  // navigations: network first, fall back to cached shell for offline
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          void caches.open(VERSION).then((c) => c.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html').then((r) => r || Response.error())),
    );
    return;
  }

  // static assets: cache first, refresh in background
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            void caches.open(VERSION).then((c) => c.put(event.request, copy));
          }
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    }),
  );
});

/* Update notification: a new worker is waiting → tell open pages. */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') void self.skipWaiting();
});

self.addEventListener('controllerchange', () => {
  void self.clients.matchAll().then((clients) => {
    for (const client of clients) client.postMessage({ type: 'SW_UPDATED' });
  });
});

/* Connectivity restored → ask the page to flush the offline queue. */
self.addEventListener('sync', (event) => {
  if (event.tag === 'flush-queue') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window' }).then((clients) => {
        for (const client of clients) client.postMessage({ type: 'FLUSH_QUEUE' });
      }),
    );
  }
});

/* Push notifications (only when the browser supports push + VAPID configured) */
self.addEventListener('push', (event) => {
  let payload = { title: 'NiK Smart Count', body: '' };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    payload.body = event.data ? event.data.text() : '';
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/logo-app.png',
      badge: '/favicon.png',
      data: { url: payload.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
