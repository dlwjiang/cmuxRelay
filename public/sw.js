const CACHE_PREFIX = 'cmux-remote-';
const CACHE_NAME = 'cmux-remote-v16';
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
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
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
