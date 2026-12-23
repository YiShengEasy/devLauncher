// Only the public application shell is reusable. API, pairing, images,
// desktop and other pages always go directly to the live service.
const entries = []
const prefix = "codex-mobile-shell-"
const version = prefix + entries.join(",")
if (entries.length) {
  self.addEventListener("install", event => event.waitUntil((async () => {
    const page = await fetch("/", { cache: "no-store", credentials: "omit", redirect: "error" })
    const html = await page.clone().text()
    if (!page.ok || !entries.every(path => html.includes('"' + path + '"'))) throw Error("Incomplete shell")
    const cache = await caches.open(version)
    await cache.addAll(entries.map(path => new Request(path, { credentials: "omit", redirect: "error" })))
    await cache.put("/", page)
    await self.skipWaiting()
  })()))
  self.addEventListener("activate", event => event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== version) await caches.delete(key)
    }
    await self.clients.claim()
  })()))
  self.addEventListener("fetch", event => {
    const request = event.request
    const url = new URL(request.url)
    if (request.method !== "GET" || url.origin !== self.location.origin || url.search) return
    const home = request.mode === "navigate" && ["/", "/index.html"].includes(url.pathname)
    if (!home && !entries.includes(url.pathname)) return
    event.respondWith((async () => {
      const cached = await caches.match(home ? "/" : url.pathname, { cacheName: version }).catch(() => null)
      if (!cached) return fetch(request)
      // An explicit reload can pick up a deployment immediately, but never
      // wait indefinitely for a sleeping tunnel when we have a working shell.
      if (home && ["reload", "no-cache"].includes(request.cache)) {
        const live = fetch(request).then(r => r.ok ? r : cached).catch(() => cached)
        return Promise.race([live, new Promise(resolve => setTimeout(() => resolve(cached), 800))])
      }
      return cached
    })())
  })
}

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const threadId = event.notification.data?.threadId;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (windows.length) {
      await windows[0].focus();
      windows[0].postMessage({ threadId });
    } else {
      await self.clients.openWindow(threadId ? "/#thread=" + encodeURIComponent(threadId) : "/");
    }
  })());
});
