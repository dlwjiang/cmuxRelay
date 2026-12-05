const CACHE_PREFIX = 'cmux-remote-';
const CACHE_NAME = 'cmux-remote-v25';
const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.webmanifest',
  '/icon.svg',
  '/apple-touch-icon.png',
];
const SHELL_ALLOWLIST = new Set([...PRECACHE_ASSETS, '/icon-512.png']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          PRECACHE_ASSETS.map(async (assetUrl) => {
            const res = await fetch(new Request(assetUrl, { cache: 'no-cache' }));
            if (res.ok) {
              await cache.put(assetUrl, res);
            }
          })
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    event.request.method !== 'GET' ||
    url.pathname.startsWith('/api/') ||
    !SHELL_ALLOWLIST.has(url.pathname) ||
    url.search !== ''
  ) {
    return;
  }

  // Stale-while-revalidate for static shell assets: instant warm opens while refreshing in background.
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(event.request);
      const revalidate = fetch(event.request, { cache: 'no-cache' })
        .then(async (response) => {
          if (response.ok) {
            await cache.put(event.request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(revalidate);
        return cached;
      }

      const fresh = await revalidate;
      if (fresh) return fresh;
      return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
    })
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json() || {};
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Relay';
  const body =
    typeof payload.body === 'string' && payload.body.trim()
      ? payload.body.trim()
      : 'An agent is ready.';
  const tag =
    typeof payload.tag === 'string' && payload.tag.trim() ? payload.tag.trim() : 'relay-alert';
  const workspace =
    typeof payload.workspace === 'string' && payload.workspace.trim()
      ? payload.workspace.trim()
      : undefined;
  const surface =
    typeof payload.surface === 'string' && payload.surface.trim()
      ? payload.surface.trim()
      : undefined;
  const badge =
    typeof payload.badge === 'number' && Number.isFinite(payload.badge)
      ? Math.max(0, Math.floor(payload.badge))
      : null;

  const params = new URLSearchParams();
  if (workspace) params.set('workspace', workspace);
  if (surface) params.set('surface', surface);
  const query = params.toString();
  const targetUrl = query ? `/?${query}` : '/';

  const tasks = [];

  if (badge !== null && self.navigator) {
    if (badge > 0 && typeof self.navigator.setAppBadge === 'function') {
      tasks.push(self.navigator.setAppBadge(badge).catch(() => {}));
    } else if (badge === 0 && typeof self.navigator.clearAppBadge === 'function') {
      tasks.push(self.navigator.clearAppBadge().catch(() => {}));
    }
  }

  // Always show a visible notification so iOS Safari keeps the Web Push subscription active
  tasks.push(
    self.registration.showNotification(title, {
      body,
      icon: '/icon-512.png',
      badge: '/icon-512.png',
      tag,
      renotify: true,
      data: {
        workspace,
        surface,
        url: targetUrl,
      },
    })
  );

  event.waitUntil(Promise.all(tasks));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const workspace = typeof data.workspace === 'string' ? data.workspace : undefined;
  const surface = typeof data.surface === 'string' ? data.surface : undefined;
  const targetUrl = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        try {
          if (new URL(client.url).origin !== self.location.origin) continue;
        } catch {
          continue;
        }
        if (typeof client.focus === 'function') {
          await client.focus().catch(() => {});
        }
        if (workspace || surface) {
          client.postMessage({
            type: 'relay_open_target',
            workspace,
            surface,
          });
        }
        return;
      }
      if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })
  );
});
