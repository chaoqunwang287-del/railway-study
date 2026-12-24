/* 铁路货运学习站 Service Worker — 离线缓存 + 刷新即更新 */
const CACHE_PREFIX = 'railway-study-';
const APP_ASSET_VERSION = '1.26.0';
const CACHE = CACHE_PREFIX + 'v' + APP_ASSET_VERSION;
const VERSIONED_ASSETS = [
  './v118.css?v=' + APP_ASSET_VERSION,
  './v118.js?v=' + APP_ASSET_VERSION,
  './v118-ai.js?v=' + APP_ASSET_VERSION
];
const CORE = [
  './',
  './index.html',
  ...VERSIONED_ASSETS,
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './pdf.min.js',
  './pdf-worker-src.js'
];
const STATIC_NAMES = ['v118.css', 'v118.js', 'v118-ai.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'pdf.min.js', 'pdf-worker-src.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(CORE.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function cachePut(request, response) {
  if (!response || !response.ok) return;
  const copy = response.clone();
  caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // AI / GitHub API calls go straight to the network.

  // 页面与同源静态资源都走 network-first：在线刷新即可拿到新版本，
  // 断网时再回退到当前版本缓存，避免新 HTML 配旧 CSS/JS 的错位。
  const isDocument = req.mode === 'navigate' || req.destination === 'document';
  const isStatic = STATIC_NAMES.some((name) => url.pathname.endsWith('/' + name));
  if (!isDocument && !isStatic) return;
  // 导航请求的 Request.mode 是 navigate，不能带着非空 init 重新 fetch；
  // 用 URL 新建普通请求，确保在线刷新真的绕过旧缓存。
  const networkFetch = isDocument
    ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
    : fetch(req, { cache: 'no-cache' });
  event.respondWith(
    networkFetch
      .then((res) => {
        if (isDocument && res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put('./index.html', copy)).catch(() => {});
        } else if (isStatic) {
          cachePut(req, res);
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => {
        if (hit) return hit;
        if (isDocument) return caches.match('./index.html').then((page) => page || caches.match('./'));
        return undefined;
      }))
  );
});
