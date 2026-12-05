// 缓存公开静态应用外壳，账号、画板、对局和插件内容始终由服务端鉴权并提供。
const cachePrefix = 'moew-recovery-shell-'
const cacheName = cachePrefix + '__RECOVERY_CACHE_REVISION__'
const shellPaths = __RECOVERY_SHELL_PATHS__

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName)
    await cache.addAll(shellPaths.map(path => new Request(path, { cache: 'reload', credentials: 'omit' })))
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(key => key.startsWith(cachePrefix) && key !== cacheName).map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || request.method !== 'GET') return
  if (request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith((async () => {
      try { return await fetch(request) } catch {
        const cache = await caches.open(cacheName)
        return await cache.match('/') ?? Response.error()
      }
    })())
  } else if (shellPaths.includes(url.pathname) && url.pathname !== '/') {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName)
      return await cache.match(url.pathname) ?? await fetch(request)
    })())
  }
})
