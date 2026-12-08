// FIS service worker: caches the whole app shell so it runs with no network.
const VERSION = 'fis-v1.6.10';
// The AI runtime and the model are large, so they are not precached with the shell:
// they are cached the first time the detection screen actually loads them, and kept
// across app updates so the feature keeps working offline afterwards.
const CDN_CACHE = 'fis-cdn-v1';
const CDN_HOSTS = ['cdn.jsdelivr.net', 'huggingface.co', 'cdn-lfs.huggingface.co', 'cdn-lfs-us-1.huggingface.co'];
const ASSETS = [
  './', 'index.html', 'css/app.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/state.js', 'js/ui.js', 'js/views.js', 'js/views-video.js',
  'js/views-analysis.js', 'js/views-coach.js', 'js/tracker.js', 'js/events.js', 'js/analyst.js', 'js/report.js',
  'js/integrations.js', 'js/detect.js', 'js/views-detect.js', 'js/views-access.js', 'js/clip.js', 'js/access.js', 'js/pipeline.js', 'js/views-live.js', 'js/core/yolo.js',
  'js/core/math.js', 'js/core/pitch.js', 'js/core/metrics.js', 'js/core/heatmap.js', 'js/core/tactical.js',
  'js/core/phases.js', 'js/core/ooxml.js', 'js/core/cammotion.js', 'js/core/balltrack.js', 'js/core/ballpath.js', 'js/core/eventeng.js', 'js/core/qcheck.js', 'js/core/groundtruth.js', 'js/views-groundtruth.js', 'js/core/eventheat.js', 'js/core/playertrack.js', 'js/core/xg.js', 'js/core/overlayfit.js',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== CDN_CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Network-first for our own files so an update is picked up on the next load;
// falls back to the cache when offline, which keeps the app fully usable without network.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (CDN_HOSTS.includes(url.hostname)) {
    e.respondWith(caches.open(CDN_CACHE).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      try {
        const res = await fetch(e.request);
        if (res && (res.ok || res.type === 'opaque')) c.put(e.request, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return hit || Response.error();
      }
    }));
    return;
  }
  if (url.origin !== location.origin) return;   // leave other third-party requests alone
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
