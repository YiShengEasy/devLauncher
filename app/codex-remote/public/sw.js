// Only handle clicks. All data and app assets stay subject to the server's cache headers.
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
