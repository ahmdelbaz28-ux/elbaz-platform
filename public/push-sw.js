/**
 * Web Push handlers — imported INTO the generated Workbox service worker
 * (vite.config.ts → workbox.importScripts). Loaded at SW startup, so these
 * top-level listeners are registered every time the browser wakes the worker,
 * including the closed-tab cold start that delivers the push.
 *
 * Message contract with the page (NotificationCenter.tsx):
 *   SW → page: { type: 'PUSH_RECEIVED', payload } when a client is visible —
 *   the page shows its in-app toast; the SW then SKIPS the system notification
 *   to avoid the user seeing the same event twice.
 */
 

self.addEventListener('push', (event) => {
  let payload = null;
  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch (_) {
    // Malformed payload — fall through to the generic notification below.
  }

  const title = payload?.title || '🔔 إشعار جديد من منصة أحمد الباز';
  const body = payload?.message || 'حلقة أو ملف جديد بانت لك — افتح المنصة وشوف كل جديد.';
  const data = {
    // ✅ DEEP-LINK FIX (owner report 2026-12-01): legacy payloads may carry
    // the pre-path-routing admin links ("/admin?tab=users") — normalize so an
    // OS-level click lands on the RIGHT tab, not the dashboard.
    url: normalizeNotificationUrl(payload?.url) || '/',
    channelUrl: payload?.channelUrl || null,
    eventId: payload?.eventId || String(Date.now()),
  };

  event.waitUntil(
    (async () => {
      // Visible, focused client? Let the page render its own toast instead of
      // stacking an OS notification on top of an open app.
      try {
        const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const visibleClient = clientList.find((client) => client.visibilityState === 'visible');
        if (visibleClient) {
          visibleClient.postMessage({ type: 'PUSH_RECEIVED', payload });
          return;
        }
      } catch (_) {
        // Client probe failed — show the system notification (safe default).
      }

      await self.registration.showNotification(title, {
        body,
        icon: '/logo.png',
        badge: '/logo.png',
        tag: data.eventId, // same event never stacks twice
        renotify: true,
        dir: 'rtl',
        lang: 'ar',
        requireInteraction: false,
        data,
        actions: [
          { action: 'open', title: 'افتح' },
          { action: 'close', title: 'إغلاق' },
        ],
      });
    })()
  );
});

/**
 * ✅ DEEP-LINK FIX (owner report 2026-12-01): mirror of the client-side
 * normalizeNotificationUrl (src/lib/notification-link.ts) — the SW cannot
 * import the TS module, so the SAME rewrite lives here (kept in lockstep).
 * Unsafe schemes (javascript:/data:…) resolve to null → the default '/'.
 */

/** /admin?tab=<id>[/query][#hash] → /admin/<id>[query][#hash]. */
const LEGACY_ADMIN_TAB_RE = /^\/admin\?(?:[^#]*&)?tab=([a-z0-9-]+)(?:&([^#]*))?(#.*)?$/i;
function normalizeNotificationUrl(url) {
  if (typeof url !== 'string') return null;
  const isSafe = url.startsWith('/') || /^https?:\/\//i.test(url);
  if (!isSafe) return null;
  const legacy = LEGACY_ADMIN_TAB_RE.exec(url);
  if (legacy) {
    const [, tab, rest, hash] = legacy;
    // ✅ Biome useTemplate + Sonar S4624: plain template strings without nesting.
    let link = `/admin/${tab}`;
    if (rest) link += `?${rest}`;
    if (hash) link += hash;
    return link;
  }
  return url;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  if (event.action === 'close') return;

  let target = normalizeNotificationUrl(event.notification.data?.url) || '/';
  // Absolute YouTube links open as-is; site paths resolve against the origin.
  if (target.startsWith('/')) {
    target = new URL(target, self.location.origin).href;
  }
  // ✅ SECURITY FIX (audit run-1, notification-url.window-open
  // .missing-scheme-policy): legacy payloads could carry any scheme — only
  // same-origin paths and http(s) URLs are ever opened by the SW.
  let sameOriginPath = '/';
  try {
    const parsed = new URL(target, self.location.origin);
    const sameOrigin = parsed.origin === self.location.origin;
    if (!sameOrigin && !/^https?:$/.test(parsed.protocol)) {
      target = `${self.location.origin}/`;
    } else if (sameOrigin) {
      target = parsed.href;
    }
    // ✅ SPA CLICK-THROUGH FIX (owner report 2026-12-01): the page's
    // NOTIFICATION_CLICKED handler navigates with the react-router, which
    // only accepts site paths — an absolute URL used to be silently DROPPED
    // (tab focused, nothing opened). postMessage the path form for the
    // router; openWindow below still receives the absolute form.
    if (parsed.origin === self.location.origin) {
      sameOriginPath = parsed.pathname + parsed.search + parsed.hash;
    }
  } catch {
    target = `${self.location.origin}/`;
  }

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Reuse an open tab of the app instead of spawning a duplicate.
      for (const client of clientList) {
        if (client.focus) {
          await client.focus();
          client.postMessage({ type: 'NOTIFICATION_CLICKED', url: sameOriginPath });
          return;
        }
      }
      await self.clients.openWindow(target);
    })()
  );
});
