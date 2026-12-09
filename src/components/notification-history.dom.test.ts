// @vitest-environment jsdom
/**
 * Identity-scoped notification history — DOM-level behavior tests.
 *
 * Complements the pure-lib suite (notification-history.test.ts): these cover
 * the REACT layer the owner's fix touched — the identity-scoped history hook,
 * the persistence write gate, the identity switch, and the drop-in
 * useShowNotification that inherits the scoping.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_NOTIFICATION_HISTORY_KEY,
  NOTIFICATION_HISTORY_KEY_PREFIX,
  readStoredNotificationHistory,
} from "@/lib/notification-history";
import type { NotificationRecord } from "@/components/NotificationCenter";

const showNotificationSpy = vi.fn();

vi.mock("@/components/NotificationToast", () => ({
  useNotification: () => ({ showNotification: showNotificationSpy }),
}));

const authState = { user: { id: 7 } as { id: number }, isAdmin: false };

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

import { useNotificationHistory, useShowNotification } from "@/components/NotificationCenter";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

function record(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: overrides.id ?? `rec-${Math.random().toString(36).slice(2, 9)}`,
    displayType: "system",
    sourceType: "info",
    title: "t",
    message: "m",
    timestamp: Date.now(),
    read: false,
    ...overrides,
  };
}

describe("readStoredNotificationHistory (jsdom storage semantics)", () => {
  it("returns [] for a guest (no identity) and touches no storage", () => {
    localStorage.setItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`, JSON.stringify({ v: 1, items: [record()] }));
    const parser = (parsed: unknown) =>
      (parsed as { items?: NotificationRecord[] })?.items ?? (parsed as NotificationRecord[] ?? []);
    expect(readStoredNotificationHistory<NotificationRecord>(null, false, parser)).toEqual([]);
  });

  it("reads the identity's own key through the parser and applies the visibility filter", () => {
    localStorage.setItem(
      `${NOTIFICATION_HISTORY_KEY_PREFIX}7`,
      JSON.stringify({ v: 1, items: [record({ url: "/courses" }), record({ url: "/admin?tab=users" })] }),
    );
    const parser = (parsed: unknown) => (parsed as { items: NotificationRecord[] }).items;
    const out = readStoredNotificationHistory<NotificationRecord>("7", false, parser);
    expect(out).toHaveLength(1);
    expect(out[0].url).toBe("/courses");
    // admin sees both
    expect(readStoredNotificationHistory<NotificationRecord>("7", true, parser)).toHaveLength(2);
  });

  it("purges the legacy shared key on every read (self-heal, never read)", () => {
    localStorage.setItem(
      LEGACY_NOTIFICATION_HISTORY_KEY,
      JSON.stringify([record({ url: "/admin?tab=users", title: "leaked" })]),
    );
    const parser = (parsed: unknown) => (Array.isArray(parsed) ? parsed : []) as NotificationRecord[];
    expect(readStoredNotificationHistory<NotificationRecord>("7", true, parser)).toEqual([]);
    expect(localStorage.getItem(LEGACY_NOTIFICATION_HISTORY_KEY)).toBeNull();
  });

  it("returns [] for a corrupt payload (caught, never thrown)", () => {
    localStorage.setItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`, "{not-json");
    const parser = (parsed: unknown) => (parsed as { items: NotificationRecord[] }).items;
    expect(readStoredNotificationHistory<NotificationRecord>("7", false, parser)).toEqual([]);
  });

  it("drops records older than the retention window", () => {
    const stale = record({ timestamp: Date.now() - 8 * 24 * 60 * 60 * 1000 });
    localStorage.setItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`, JSON.stringify({ v: 1, items: [stale] }));
    const parser = (parsed: unknown) => (parsed as { items: NotificationRecord[] }).items;
    expect(readStoredNotificationHistory<NotificationRecord>("7", false, parser)).toEqual([]);
  });
});

describe("useNotificationHistory — identity-scoped bell history", () => {
  it("persists to the SIGNED-IN identity's key", () => {
    const { result } = renderHook(() => useNotificationHistory(7, false));
    act(() => result.current.addNotification({ displayType: "system", sourceType: "info", title: "a", message: "b" }));
    expect(result.current.notifications).toHaveLength(1);
    const raw = localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as { v: number; items: NotificationRecord[] };
    expect(parsed.v).toBe(1);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].title).toBe("a");
  });

  it("guest history stays memory-only (nothing written, nothing leaked)", () => {
    const { result } = renderHook(() => useNotificationHistory(null, false));
    act(() => result.current.addNotification({ displayType: "system", sourceType: "info", title: "a", message: "b" }));
    expect(result.current.notifications).toHaveLength(1);
    expect(localStorage.length).toBe(0);
  });

  it("WRITE GATE: an admin-only destination is never persisted for a non-admin", () => {
    const { result } = renderHook(() => useNotificationHistory(7, false));
    act(() =>
      result.current.addNotification({
        displayType: "system",
        sourceType: "info",
        title: "join request",
        message: "m",
        url: "/admin?tab=users",
      }),
    );
    expect(result.current.notifications).toHaveLength(0);
    expect(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)).toBeNull();
  });

  it("admins DO persist admin-only destinations", () => {
    const { result } = renderHook(() => useNotificationHistory(7, true));
    act(() =>
      result.current.addNotification({
        displayType: "system",
        sourceType: "info",
        title: "join request",
        message: "m",
        url: "/admin?tab=users",
      }),
    );
    expect(result.current.notifications).toHaveLength(1);
    expect(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)).toBeTruthy();
  });

  it("identity switch swaps the in-memory history to the NEW identity's list", () => {
    localStorage.setItem(
      `${NOTIFICATION_HISTORY_KEY_PREFIX}8`,
      JSON.stringify({ v: 1, items: [record({ title: "from-8" })] }),
    );
    const { result, rerender } = renderHook(({ userId, admin }) => useNotificationHistory(userId, admin), {
      initialProps: { userId: 7 as number | null, admin: false },
    });
    act(() => result.current.addNotification({ displayType: "system", sourceType: "info", title: "from-7", message: "" }));
    rerender({ userId: 8, admin: false });
    expect(result.current.notifications.map((n) => n.title)).toEqual(["from-8"]);
    rerender({ userId: null, admin: false });
    expect(result.current.notifications).toEqual([]);
  });

  it("dedupes polled server events by eventId (no double bell entries)", () => {
    const { result } = renderHook(() => useNotificationHistory(7, false));
    act(() =>
      result.current.addNotification({ displayType: "system", sourceType: "info", title: "x", message: "", eventId: "evt-1" }),
    );
    act(() =>
      result.current.addNotification({ displayType: "system", sourceType: "info", title: "x", message: "", eventId: "evt-1" }),
    );
    expect(result.current.notifications).toHaveLength(1);
  });

  it("trims the persisted history to the 50-record cap", () => {
    const { result } = renderHook(() => useNotificationHistory(7, false));
    for (let i = 0; i < 52; i++) {
      act(() =>
        result.current.addNotification({ displayType: "system", sourceType: "info", title: `n${i}`, message: "" }),
      );
    }
    expect(result.current.notifications).toHaveLength(50);
    const parsed = JSON.parse(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)!) as {
      items: NotificationRecord[];
    };
    expect(parsed.items).toHaveLength(50);
  });

  it("read-state transitions persist and drive unreadCount", () => {
    const { result } = renderHook(() => useNotificationHistory(7, false));
    act(() => result.current.addNotification({ displayType: "system", sourceType: "info", title: "1", message: "" }));
    act(() => result.current.addNotification({ displayType: "system", sourceType: "info", title: "2", message: "" }));
    expect(result.current.unreadCount).toBe(2);
    const firstId = result.current.notifications[0].id;
    act(() => result.current.markAsRead(firstId));
    expect(result.current.unreadCount).toBe(1);
    act(() => result.current.markAllAsRead());
    expect(result.current.unreadCount).toBe(0);
    act(() => result.current.clearAll());
    expect(result.current.notifications).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)!).items).toHaveLength(0);
  });
});

describe("useShowNotification — drop-in toast + scoped history", () => {
  it("fires the toast AND persists a platform notification to the identity key", () => {
    const { result } = renderHook(() => useShowNotification());
    act(() => result.current.showNotification({ type: "info", title: "welcome", message: "m", url: "/courses" }));
    expect(showNotificationSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)!) as {
      items: NotificationRecord[];
    };
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].displayType).toBe("system");
    expect(parsed.items[0].url).toBe("/courses");
  });

  it("WRITE GATE: an admin-only toast for a non-admin shows the toast but persists NOTHING", () => {
    const { result } = renderHook(() => useShowNotification());
    act(() =>
      result.current.showNotification({
        type: "info",
        title: "join request",
        message: "m",
        url: "/admin?tab=users",
        eventId: "evt-9",
      }),
    );
    expect(showNotificationSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)).toBeNull();
  });

  it("an admin's admin-only toast persists to their own key", () => {
    authState.isAdmin = true;
    try {
      const { result } = renderHook(() => useShowNotification());
      act(() =>
        result.current.showNotification({ type: "info", title: "join", message: "m", url: "/admin?tab=users" }),
      );
      const parsed = JSON.parse(localStorage.getItem(`${NOTIFICATION_HISTORY_KEY_PREFIX}7`)!) as {
        items: NotificationRecord[];
      };
      expect(parsed.items).toHaveLength(1);
    } finally {
      authState.isAdmin = false;
    }
  });
});
