const CACHE_NAME = 'agy-nexus-shell-v18';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/css/tokens.css',
  '/css/layout.css',
  '/css/components.css',
  '/js/app.mjs',
  '/js/api.mjs',
  '/js/dom.mjs',
  '/js/markdown.mjs',
  '/js/state.mjs',
  '/js/components/modal.mjs',
  '/js/views/login.mjs',
  '/js/views/chat.mjs',
  '/js/views/fleet.mjs',
  '/js/views/monitor.mjs',
  '/js/views/files.mjs',
  '/js/views/settings.mjs',
];
const SHELL_ASSET_SET = new Set(SHELL_ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((assetUrl) =>
            fetch(new Request(assetUrl, { cache: 'reload' }))
              .then((res) => (res && res.ok ? cache.put(assetUrl, res) : null))
              .catch(() => null)
          )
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
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;

  const isShellAsset = SHELL_ASSET_SET.has(url.pathname);
  if (!isShellAsset) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        const cc = (response?.headers?.get('cache-control') || '').toLowerCase();
        const allowCache =
          response &&
          response.status === 200 &&
          response.type === 'basic' &&
          !cc.includes('no-store');
        if (allowCache) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || caches.match('/index.html')))
  );
});
