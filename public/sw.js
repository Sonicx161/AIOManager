/* Cache-first for proxied images and versioned assets only; all APIs stay network-only. */
const ASSETS_CACHE = 'aiomanager-assets-v1'
const IMAGES_CACHE = 'aiomanager-images-v1'
const MAX_IMAGE_ENTRIES = 250
const MAX_ASSET_ENTRIES = 300

async function trimCache(cache, maxEntries) {
  const keys = await cache.keys()
  const excess = keys.length - maxEntries
  if (excess <= 0) return
  // Slice the oldest entries once instead of O(n^2) repeated keys.shift().
  await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)))
}

// Cache failures must never fail a valid network response (private mode, quota, denial).
async function cacheFirst(request, cacheName, maxEntries) {
  let cache = null
  try {
    cache = await caches.open(cacheName)
  } catch { /* fall through to network */ }
  if (cache) {
    try {
      const cached = await cache.match(request)
      if (cached) return cached
    } catch { /* fall through to network */ }
  }
  const response = await fetch(request)
  const cacheable = response.ok || response.type === 'opaque'
  if (cache && cacheable && request.method === 'GET') {
    try {
      await cache.put(request, response.clone())
      if (maxEntries) await trimCache(cache, maxEntries)
    } catch { /* caching is best-effort */ }
  }
  return response
}

// Signed avatar URLs are per-user, expiring credentials: they must never be stored or served from Cache Storage.
function isSignedAvatarUrl(url) {
  if (url.pathname !== '/api/proxy-image') return false
  return url.searchParams.get('kind') === 'avatar' || (url.searchParams.has('sig') && url.searchParams.has('exp'))
}

function isSignedAvatarRequest(request) {
  try {
    return isSignedAvatarUrl(new URL(request.url))
  } catch {
    return false
  }
}

function cacheNameForRequest(request) {
  if (request.method !== 'GET') return null
  if (request.headers && typeof request.headers.get === 'function' && request.headers.get('range')) return null
  let url
  try {
    url = new URL(request.url)
  } catch {
    return null
  }
  if (url.origin !== self.location.origin) return null
  if (request.mode === 'navigate') return null
  const path = url.pathname
  if (path === '/' || path === '/index.html') return null
  if (path === '/api/proxy-image') return isSignedAvatarUrl(url) ? null : IMAGES_CACHE
  if (path.startsWith('/assets/')) return ASSETS_CACHE
  return null
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const names = await caches.keys()
      // Drop every old cache including ASSETS_CACHE: hashed assets repopulate
      // on demand from the HTTP immutable cache instead of growing forever.
      await Promise.all(
        names
          .filter((name) => name.startsWith('aiomanager-') && name !== IMAGES_CACHE)
          .map((name) => caches.delete(name).catch(() => {}))
      )
      // Drop signed avatars retained by an older worker so an upgrade purges them from Cache Storage.
      if (names.includes(IMAGES_CACHE)) {
        try {
          const cache = await caches.open(IMAGES_CACHE)
          const keys = await cache.keys()
          await Promise.all(keys.filter(isSignedAvatarRequest).map((key) => cache.delete(key)))
        } catch { /* purge is best-effort */ }
      }
    } catch { /* activation cleanup is best-effort */ }
    try {
      await self.clients.claim()
    } catch { /* claim is best-effort */ }
  })())
})

self.addEventListener('fetch', (event) => {
  const cacheName = cacheNameForRequest(event.request)
  if (cacheName) {
    const maxEntries = cacheName === IMAGES_CACHE ? MAX_IMAGE_ENTRIES : MAX_ASSET_ENTRIES
    event.respondWith(cacheFirst(event.request, cacheName, maxEntries))
  }
})
