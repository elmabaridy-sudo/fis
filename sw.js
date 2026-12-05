// FIS service worker: caches the whole app shell so it runs with no network.
const VERSION = 'fis-v1.0.0';
const ASSETS = [
  './', 'index.html', 'css/app.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/state.js', 'js/ui.js', 'js/views.js', 'js/views-video.js',
  'js/views-analysis.js', 'js/tracker.js', 'js/events.js', 'js/analyst.js', 'js/report.js',
  'js/integrations.js',
  'js/core/math.js', 'js/core/pitch.js', 'js/core/metrics.js', 'js/core/heatmap.js', 'js/core/tactical.js',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(VERSION).then(c => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match('index.html')))
  );
});
