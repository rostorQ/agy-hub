/* Agy Hub Service Worker for Android / Web Push PWA */

const CACHE_NAME = "agy-hub-shell-v5";
const PRECACHE_URLS = [
  "/",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/badge-72.png",
  "/icon.svg",
];

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("agy-hub-shell-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(new Request(request, { cache: "no-cache" }))
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("/", copy)).catch(() => {});
          }
          return response;
        })
        .catch(() =>
          caches
            .match("/")
            .then((cached) => cached || caches.match("/index.html"))
            .then((res) => res || Response.error())
        )
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || Response.error()))
  );
});

async function syncBadgeCount(count) {
  if (typeof count !== "number" || !self.navigator) return;
  try {
    if (count > 0 && typeof self.navigator.setAppBadge === "function") {
      await self.navigator.setAppBadge(count);
    } else if (count === 0 && typeof self.navigator.clearAppBadge === "function") {
      await self.navigator.clearAppBadge();
    }
  } catch {
    // App Badging API unsupported or disallowed
  }
}

async function broadcastToClients(message) {
  const clientList = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of clientList) {
    client.postMessage(message);
  }
  return clientList;
}

self.addEventListener("push", (event) => {
  let data = {
    title: "Agy Hub",
    body: "새 알림이 도착했습니다.",
    url: "/",
    tag: "agy-hub",
    priority: "normal",
    message_id: null,
    topic_name: "",
    unread_count: null,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      data.body = event.data.text();
    }
  }

  const actions = data.message_id
    ? [
        { action: "open", title: "열기" },
        { action: "mark-read", title: "읽음 처리" },
      ]
    : [{ action: "open", title: "열기" }];

  const silent = Boolean(data.silent);
  const vibrateMode = data.vibrate_mode || "default";
  let vibratePattern;
  if (!silent) {
    if (vibrateMode === "short") {
      vibratePattern = [100];
    } else if (vibrateMode === "strong") {
      vibratePattern = [220, 100, 220, 100, 280];
    } else if (vibrateMode === "high_only") {
      vibratePattern = data.priority === "high" ? [200, 100, 200, 100, 250] : undefined;
    } else if (vibrateMode === "off") {
      vibratePattern = undefined;
    } else {
      vibratePattern = data.priority === "high" ? [200, 100, 200, 100, 250] : [140, 80, 140];
    }
  }

  const options = {
    body: data.body,
    icon: "/icon-192.png",
    badge: "/badge-72.png",
    tag: data.tag || "agy-hub",
    renotify: !silent,
    silent,
    requireInteraction: !silent && data.priority === "high",
    ...(vibratePattern ? { vibrate: vibratePattern } : {}),
    actions,
    data: {
      url: data.url || "/",
      message_id: data.message_id || null,
    },
  };

  event.waitUntil(
    Promise.allSettled([
      self.registration.showNotification(data.title || "Agy Hub", options),
      syncBadgeCount(data.unread_count),
      broadcastToClients({ type: "PUSH_RECEIVED", payload: data }),
    ])
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const targetUrl = notifData.url || "/";
  const messageId = notifData.message_id || null;

  if (event.action === "mark-read" && messageId) {
    event.waitUntil(
      fetch(`/api/messages/${messageId}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_read: true }),
      })
        .then(async (res) => {
          if (res.ok) {
            await broadcastToClients({ type: "MESSAGE_MARKED_READ", messageId });
            return;
          }
          if (self.clients.openWindow) {
            return self.clients.openWindow(targetUrl);
          }
        })
        .catch(() => {
          if (self.clients.openWindow) {
            return self.clients.openWindow(targetUrl);
          }
        })
    );
    return;
  }

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ("focus" in client) {
            client.focus();
            client.postMessage({
              type: "NOTIFICATION_CLICK",
              url: targetUrl,
              messageId,
            });
            return client;
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  const appServerKey =
    event.oldSubscription &&
    event.oldSubscription.options &&
    event.oldSubscription.options.applicationServerKey;

  if (!appServerKey) return;

  event.waitUntil(
    self.registration.pushManager
      .subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey,
      })
      .then((newSub) => {
        const subJson = newSub.toJSON();
        if (!subJson.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) {
          return;
        }
        return fetch("/api/push/subscribe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpoint: subJson.endpoint,
            keys: {
              p256dh: subJson.keys.p256dh,
              auth: subJson.keys.auth,
            },
            device_label: "Auto-renewed PWA Device",
          }),
        });
      })
      .catch(() => undefined)
  );
});
