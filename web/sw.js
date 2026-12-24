// Offline cache for the hosted (https) copy, so it opens at a gig with no internet.
const CACHE = 'openpa2-v17';
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', 'index.html', 'css/app.css', 'js/app.js', 'js/client.js', 'js/codec.js',
    'js/catalog.js', 'js/transports.js', 'js/sim-core.js', 'js/afs-plan.js', 'js/afs-wizard.js', 'js/test-tone.js', 'js/contours.js', 'js/peq-range.js', 'js/safety.js', 'js/preset-order.js', 'js/preset-file.js', 'js/ui/widgets.js', 'js/ui/graphs.js', 'js/ui/views.js', 'js/ui/afs-test.js', 'icons/icon.svg',
    'fonts/barlow-latin-400-normal.woff2', 'fonts/barlow-latin-500-normal.woff2', 'fonts/barlow-latin-600-normal.woff2',
    'fonts/barlow-condensed-latin-500-normal.woff2', 'fonts/barlow-condensed-latin-600-normal.woff2', 'fonts/barlow-condensed-latin-700-normal.woff2'])));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))));
// Network first (revalidating, so a new deploy shows on the next load), cache as fallback offline.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
});
