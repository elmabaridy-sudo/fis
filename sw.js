// FIS service worker: caches the whole app shell so it runs with no network.
const VERSION = 'fis-v1.2.0';
const ASSETS = [
  './', 'index.html', 'css/app.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/state.js', 'js/ui.js', 'js/views.js', 'js/views-video.js',
  'js/views-analysis.js', 'js/views-coach.js', 'js/tracker.js', 'js/events.js', 'js/analyst.js', 'js/report.js',
  'js/integrations.js',
  'js/core/math.js', 'js/core/pitch.js', 'js/core/metrics.js', 'js/core/heatmap.js', 'js/core/tactical.js',
  'js/core/phases.js', 'js/core/ooxml.js',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Network-first for our own files so an update is picked up on the next load;
// falls back to the cache when offline, which keeps the app fully usable without network.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;   // leave third-party requests alone
  e.respondWith(
    fetch(e.request).then(res => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then(c => c.put(e.request, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(e.request).then(hit => hit || caches.match('index.html')))
  );
});
