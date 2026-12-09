/**
 * Unit tests — per-identity notification history contract.
 *
 * ✅ ROOT CURE (owner directive 2026-12-09, "اشعارات الادمن ممنوع تظهر لأي
 * مستخدم في المنصة تماما"): the bell history used to live in ONE shared
 * localStorage key (`elbaz_notification_history`), so admin-only
 * notifications (join requests) that arrived during an admin session stayed
 * visible to every account later signed in on the same device — the exact
 * leak the owner reported from the field. These tests pin the cure:
 *   1. Storage keys are PER-IDENTITY (`…:u{userId}`) — two accounts on one
 *      device can never share a history.
 *   2. The legacy shared key is recognized for the one-time purge (and is
 *      NEVER read again).
 *   3. Admin-only destinations (`/admin…`) are invisible to non-admins —
 *      defense-in-depth filter for any stale record that predates the cure.
 */
import { describe, expect, it } from "vitest";
import {
  isAdminOnlyNotificationUrl,
  isNotificationHistoryKey,
  LEGACY_NOTIFICATION_HISTORY_KEY,
  notificationHistoryKey,
  NOTIFICATION_HISTORY_KEY_PREFIX,
  visibleHistoryItems,
} from "./notification-history";

describe("notificationHistoryKey", () => {
  it("scopes the history to ONE identity", () => {
    expect(notificationHistoryKey(7)).toBe(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`);
    expect(notificationHistoryKey("e2e-user-1")).toBe(
      `${NOTIFICATION_HISTORY_KEY_PREFIX}e2e-user-1`,
    );
  });

  it("gives two accounts on the same device DIFFERENT keys", () => {
    expect(notificationHistoryKey(7)).not.toBe(notificationHistoryKey(8));
    expect(notificationHistoryKey("user-a")).not.toBe(notificationHistoryKey("user-b"));
  });

  it("treats the same id across representations as ONE identity", () => {
    // The real server emits numeric ids; the E2E stub emits strings — the
    // same account must land on the same key either way.
    expect(notificationHistoryKey(7)).toBe(notificationHistoryKey("7"));
  });

  it("is stable for the same identity (persist across sessions)", () => {
    expect(notificationHistoryKey(42)).toBe(notificationHistoryKey(42));
  });

  it("never persists for an unresolved identity (guest / auth in flight)", () => {
    expect(notificationHistoryKey(null)).toBeNull();
    expect(notificationHistoryKey(undefined)).toBeNull();
    expect(notificationHistoryKey("")).toBeNull();
  });
});

describe("isNotificationHistoryKey", () => {
  it("matches the legacy shared key (purge target)", () => {
    expect(isNotificationHistoryKey(LEGACY_NOTIFICATION_HISTORY_KEY)).toBe(true);
  });

  it("matches every per-identity key", () => {
    expect(isNotificationHistoryKey(`${NOTIFICATION_HISTORY_KEY_PREFIX}1`)).toBe(true);
    expect(isNotificationHistoryKey(`${NOTIFICATION_HISTORY_KEY_PREFIX}e2e-user-1`)).toBe(true);
  });

  it("never claims unrelated keys", () => {
    expect(isNotificationHistoryKey("elbaz_chat_history:1")).toBe(false);
    expect(isNotificationHistoryKey("ELBAZ_QUERY_CACHE")).toBe(false);
    expect(isNotificationHistoryKey("elbaz_notification_history_backup")).toBe(false);
  });
});

describe("isAdminOnlyNotificationUrl", () => {
  it("flags the join-request deep link", () => {
    expect(isAdminOnlyNotificationUrl("/admin/users?approvals=1")).toBe(true);
  });

  it("flags every legacy /admin destination", () => {
    expect(isAdminOnlyNotificationUrl("/admin?tab=users")).toBe(true);
    expect(isAdminOnlyNotificationUrl("/admin")).toBe(true);
    expect(isAdminOnlyNotificationUrl("/admin/payments")).toBe(true);
  });

  it("never flags user-facing destinations", () => {
    expect(isAdminOnlyNotificationUrl("/dashboard")).toBe(false);
    expect(isAdminOnlyNotificationUrl("/courses/etap")).toBe(false);
    expect(isAdminOnlyNotificationUrl(undefined)).toBe(false);
    expect(isAdminOnlyNotificationUrl(null)).toBe(false);
    expect(isAdminOnlyNotificationUrl("https://youtube.com/watch?v=x")).toBe(false);
    // A foreign path that merely CONTAINS "admin" is not an admin destination.
    expect(isAdminOnlyNotificationUrl("/articles/admin-tips")).toBe(false);
  });
});

describe("visibleHistoryItems", () => {
  const NOW = 1_800_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  const record = (over: { url?: string; timestamp: number; title: string }) => over;

  it("hides admin-only records from non-admins (stale pre-cure data)", () => {
    const items = [
      record({ url: "/admin/users?approvals=1", timestamp: NOW, title: "طلب انضمام جديد" }),
      record({ url: "/dashboard", timestamp: NOW, title: "تم قبول انضمامك" }),
    ];
    const visible = visibleHistoryItems(items, false, NOW, 7 * DAY);
    expect(visible).toHaveLength(1);
    expect(visible[0].title).toBe("تم قبول انضمامك");
  });

  it("keeps admin-only records for admins (they are the audience)", () => {
    const items = [
      record({ url: "/admin/users?approvals=1", timestamp: NOW, title: "طلب انضمام جديد" }),
    ];
    expect(visibleHistoryItems(items, true, NOW, 7 * DAY)).toHaveLength(1);
  });

  it("drops records older than the retention window (existing 7-day contract)", () => {
    const items = [
      record({ url: "/courses/etap", timestamp: NOW - 8 * DAY, title: "قديم" }),
      record({ url: "/courses/etap", timestamp: NOW - 1 * DAY, title: "حديث" }),
    ];
    const visible = visibleHistoryItems(items, false, NOW, 7 * DAY);
    expect(visible).toHaveLength(1);
    expect(visible[0].title).toBe("حديث");
  });

  it("keeps link-less records for non-admins (platform announcements)", () => {
    const items = [record({ timestamp: NOW, title: "إعلان جديد" })];
    expect(visibleHistoryItems(items, false, NOW, 7 * DAY)).toHaveLength(1);
  });
});
