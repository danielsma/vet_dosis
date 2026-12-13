/* =====================================================================
   Dosis PiaVet — Service Worker (cache-first)
   IMPORTANTE: cada vez que modifiques un archivo de la app, cambia
   CACHE_VERSION para que los teléfonos descarguen la nueva versión.
   ===================================================================== */
// IMPORTANTE: debe coincidir con APP_VERSION de app.js (el APK lo verifica al construir).
const CACHE_VERSION = 'vetdosis-v1.4.0';

const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './docs.js',
  './manifest.json',
  './servicios.csv',
  './icons/icon.svg',
  './icons/icon-maskable.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

/* Instalación: precachea todos los archivos locales (saltando la caché HTTP). */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

/* Activación: elimina cachés de versiones anteriores. */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* Fetch: cache-first. Solo GET del mismo origen. */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Navegación (abrir la app): siempre responder con index.html cacheado.
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match(req, { ignoreSearch: true })
        .then((r) => r || caches.match('./index.html'))
        .then((r) => r || fetch(req))
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
        }
        return res;
      });
    })
  );
});

/* Permite a la página consultar la versión activa. */
self.addEventListener('message', (event) => {
  if (event.data === 'GET_VERSION' && event.source) {
    event.source.postMessage({ type: 'VERSION', version: CACHE_VERSION });
  }
});
