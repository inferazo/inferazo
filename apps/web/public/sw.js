/*
 * Inferazo service worker. Caches only the app shell (the offline page and icons), never workspace data: API
 * answers, pages and documents always come from the network, and nothing from /api/ is ever stored. Shows Web Push
 * notifications, which carry only a count ("1 approval waiting") and where to open.
 */
// v3: the koala logo (Dec 2026). v2 served the old orange chip forever, because shell files were cache-first and
// the rebrand changed them without changing this file, so the browser never installed a new worker.
const SHELL = "iz-shell-v3";
const SHELL_FILES = ["/offline.html", "/icons/logo-128.png", "/icons/logo-256.png", "/icons/logo-512.png", "/logo.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(SHELL_FILES))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    // Pages: always the network; the offline page only when there is no network at all.
    e.respondWith(fetch(req).catch(() => caches.match("/offline.html")));
    return;
  }
  // Shell files: the network first (a changed logo shows at once), the copy cached at install only when offline.
  if (SHELL_FILES.includes(url.pathname)) e.respondWith(fetch(req).catch(() => caches.match(req)));
});

self.addEventListener("push", (e) => {
  let m = { title: "Inferazo", body: "Something needs you", url: "/approvals" };
  try {
    if (e.data) m = { ...m, ...e.data.json() };
  } catch {}
  e.waitUntil(
    self.registration.showNotification(m.title, {
      body: m.body,
      icon: "/icons/logo-256.png",
      badge: "/icons/logo-128.png",
      tag: "inferazo",
      renotify: true,
      data: { url: m.url },
    }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const path = (e.notification.data && e.notification.data.url) || "/approvals";
  const target = new URL(path.startsWith("/") ? path : "/approvals", self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && "focus" in c) {
          c.navigate(target);
          return c.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
