/**
 * Per-identity notification history — pure helpers.
 *
 * ✅ ROOT CURE (owner directive 2026-12-09, "اشعارات الادمن ممنوع تظهر لأي
 * مستخدم في المنصة تماما"): the bell history lived in ONE shared localStorage
 * key, so admin-only notifications (join requests) that arrived during an
 * admin session stayed visible to every account later signed in on the same
 * device. This module owns the identity-scoping contract, mirroring the
 * established `elbaz_chat_history:` per-identity pattern:
 *   1. Storage keys are PER-IDENTITY (`…:u{userId}`) — two accounts on one
 *      device can never share a history.
 *   2. The legacy shared key is a purge target only — it is NEVER read again,
 *      so every existing device self-heals on the first load after deploy.
 *   3. Admin-only destinations (`/admin…`) are invisible to non-admins —
 *      defense-in-depth against any record that predates the cure.
 *
 * Zero side effects beyond the explicit legacy-key purge helper: safe to
 * unit-test and reuse from any surface (bell hook, poller bridge, logout).
 */

/** Pre-identity shared key — the leak. Purged once, never read again. */
export const LEGACY_NOTIFICATION_HISTORY_KEY = "elbaz_notification_history";

/** Per-identity key prefix: `elbaz_notification_history:u{userId}`. */
export const NOTIFICATION_HISTORY_KEY_PREFIX = "elbaz_notification_history:u";

/** The signed-in identity whose key owns a bell history. `null` = guest / auth in flight. */
export type NotificationUserId = number | string | null;

/** Retention window for stored history records (existing 7-day contract). */
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Storage key for ONE identity. `null` userId (guest / auth still resolving)
 * means "no persistence" — the caller keeps history in memory only and never
 * reads or writes localStorage.
 */
export function notificationHistoryKey(userId: number | string | null | undefined): string | null {
  if (userId === null || userId === undefined) return null;
  const id = String(userId).trim();
  if (id === "") return null;
  return `${NOTIFICATION_HISTORY_KEY_PREFIX}${id}`;
}

/**
 * True for every key this domain ever used for notification history — the
 * logout purge walks localStorage and removes exactly these.
 */
export function isNotificationHistoryKey(key: string): boolean {
  if (key === LEGACY_NOTIFICATION_HISTORY_KEY) return true;
  return key.startsWith(NOTIFICATION_HISTORY_KEY_PREFIX);
}

/**
 * Admin-only destination guard. The admin fan-out deep-links (join requests
 * and every other admin-only action) always target `/admin` paths; platform
 * notifications never do. A non-admin device must never render or persist a
 * record carrying such a destination — see the owner directive above.
 */
export function isAdminOnlyNotificationUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && url.startsWith("/admin");
}

/**
 * The visibility contract for a stored history list: drop anything older
 * than `maxAgeMs` (the pre-existing 7-day window) AND drop admin-only
 * records unless the viewer is an admin.
 */
export function visibleHistoryItems<T extends { url?: string; timestamp: number }>(
  items: readonly T[],
  isAdmin: boolean,
  now: number,
  maxAgeMs: number,
): T[] {
  return items.filter(
    (item) => now - item.timestamp < maxAgeMs && (isAdmin || !isAdminOnlyNotificationUrl(item.url)),
  );
}

/**
 * One-time legacy-key purge — removes the pre-cure SHARED history key so no
 * device can keep serving admin events across identities. Idempotent and
 * cheap; every load path calls it.
 */
export function purgeLegacyNotificationHistory(): void {
  try {
    localStorage.removeItem(LEGACY_NOTIFICATION_HISTORY_KEY);
  } catch {
    // storage unavailable — nothing to purge
  }
}

/**
 * Removes EVERY notification-history key on this device (legacy shared key +
 * all per-identity keys). Called from the logout path — the identity is
 * ending, so its (and every other account's) bell history must not survive
 * into the next session on a shared browser. Mirrors the
 * `elbaz_chat_history:*` logout purge.
 */
export function purgeAllNotificationHistories(): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && isNotificationHistoryKey(key)) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    // storage unavailable — nothing to purge
  }
}

/**
 * Load ONE identity's persisted history — per-identity key, retention window,
 * and the admin-only visibility filter (defense-in-depth against stale
 * pre-cure records). No identity (guest / auth in flight) → empty list.
 *
 * ✅ ROOT CURE (owner directive 2026-12-09): the pre-cure SHARED key must
 * never be read again — it is removed on every load so every device that
 * ever stored admin notifications under it self-heals immediately.
 *
 * The record parser is injected so this pure module never depends on the
 * component module that owns the full record shape.
 */
export function readStoredNotificationHistory<
  T extends { url?: string; timestamp: number },
>(
  userId: NotificationUserId,
  isAdmin: boolean,
  parseStored: (parsed: unknown) => T[],
): T[] {
  purgeLegacyNotificationHistory();
  const key = notificationHistoryKey(userId);
  if (!key || typeof globalThis === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    // ✅ react-best-practices client-* (localStorage versioning): accept both
    // the { v, items } envelope and the legacy bare array so the upgrade
    // path is lossless.
    const parsed: unknown = JSON.parse(raw);
    const list = parseStored(parsed);
    return visibleHistoryItems(list, isAdmin, Date.now(), SEVEN_DAYS_MS);
  } catch {
    // corrupt payload / storage unavailable → start from an empty history
    return [];
  }
}
