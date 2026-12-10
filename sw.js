const CACHE_NAME = 'sbh-v3';
const GITHUB_BASE = 'https://raw.githubusercontent.com/exaucenapopolo/Social-Boost-Horizon-/refs/heads/main';

const APP_SHELL = [
  `${GITHUB_BASE}/`,
  `${GITHUB_BASE}/index.html`,
  `${GITHUB_BASE}/dashboard.html`,
  `${GITHUB_BASE}/commander.html`,
  `${GITHUB_BASE}/fonds.html`,
  `${GITHUB_BASE}/paid.html`,
  `${GITHUB_BASE}/manifest.json`,
  `${GITHUB_BASE}/assets/logos/android-chrome-192x192.png`,
  `${GITHUB_BASE}/assets/logos/android-chrome-512x512.png`
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .catch(error => console.warn('[PWA] Pré-cache incomplet :', error))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function fetchFresh(request) {
  const response = await fetch(request, { cache: 'no-store' });
  if (response && response.ok && response.type !== 'opaque') {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Les API ne doivent jamais être servies depuis le cache PWA.
  // En particulier, /api/availability doit toujours refléter le dernier réglage admin.
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request, { cache: 'no-store' }).catch(() => new Response(
        JSON.stringify({ success: false, error: 'Connexion impossible. Vérifiez votre réseau puis réessayez.' }),
        { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' } }
      ))
    );
    return;
  }

  const acceptsHtml = request.headers.get('accept')?.includes('text/html');
  if (request.mode === 'navigate' || acceptsHtml) {
    event.respondWith(
      fetch(request, { cache: 'no-store' })
        .then(async response => {
          if (response.status === 404) {
            return (await caches.match(`${GITHUB_BASE}/index.html`)) || response;
          }
          if (response.ok) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(request, response.clone());
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || (await caches.match(`${GITHUB_BASE}/index.html`)) || new Response('Hors connexion', { status: 503 }))
    );
    return;
  }

  // Les scripts, styles et manifestes sont actualisés depuis le réseau en priorité.
  // Le cache ne sert de secours qu'en cas de perte de connexion.
  const mutableAsset = request.destination === 'script'
    || request.destination === 'style'
    || request.destination === 'worker'
    || /\.(?:js|css|json)$/i.test(url.pathname);

  if (mutableAsset) {
    event.respondWith(
      fetchFresh(request).catch(async () => {
        const cached = await caches.match(request);
        return cached || new Response('', { status: 404, statusText: 'Not Found' });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(cached => {
      if (cached) return cached;
      return fetch(request).then(async response => {
        if (response && response.ok && response.type !== 'opaque') {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(request, response.clone());
        }
        return response;
      }).catch(() => new Response('', { status: 404, statusText: 'Not Found' }));
    })
  );
});
