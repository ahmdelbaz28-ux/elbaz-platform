// @vitest-environment jsdom
/**
 * NotificationPollerBridge — the RENDER GATE tests (owner directive
 * 2026-12-09): a non-admin must NEVER see an admin-only event — no toast, no
 * chime, no buzz, no device notification — even if a stale cached stream or a
 * future server bug ever delivers one. The admin's break-through alert path
 * (chime + buzz + device alert + 12s action toast) is pinned too.
 */
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const showNotificationSpy = vi.fn();
const playApprovalChime = vi.fn();
const vibrateApproval = vi.fn();
const showDeviceNotification = vi.fn();
const navigateSpy = vi.fn();
const windowOpenSpy = vi.fn();

let capturedOnNewEvent: ((event: {
  id: string;
  type: string;
  title: string;
  message: string;
  url?: string;
  channelUrl?: string;
  data?: unknown;
}) => void) | null = null;

const authState = { isAdmin: false };
const locations: string[] = [];

vi.mock("@/components/NotificationCenter", () => ({
  useShowNotification: () => ({ showNotification: showNotificationSpy }),
  useRealtimeNotifications: (config: { onNewEvent?: typeof capturedOnNewEvent }) => {
    capturedOnNewEvent = config.onNewEvent ?? null;
    return { isActive: true, lastPollTime: null, error: null, pollNow: vi.fn() };
  },
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/lib/approval-chime", () => ({
  playApprovalChime: () => playApprovalChime(),
  vibrateApproval: () => vibrateApproval(),
  showDeviceNotification: (...args: unknown[]) => showDeviceNotification(...args),
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useNavigate: () => navigateSpy,
    useLocation: actual.useLocation,
  };
});

import NotificationPollerBridge from "@/components/NotificationPollerBridge";

function LocationProbe(): null {
  const loc = useLocation();
  locations.push(loc.pathname);
  return null;
}

beforeEach(() => {
  capturedOnNewEvent = null;
  locations.length = 0;
  document.documentElement.dir = "ltr";
  vi.stubGlobal("open", windowOpenSpy);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mountBridge(): void {
  render(
    createElement(MemoryRouter, { initialEntries: ["/"], children: [
      createElement(LocationProbe),
      createElement(NotificationPollerBridge),
    ] }),
  );
}

const joinRequestEvent = {
  id: "evt-join-1",
  type: "enrollment",
  title: "طلب انضمام",
  message: "new user",
  data: { approvalRequest: { username: "newuser", name: "New User" } },
};

describe("NotificationPollerBridge render gate (admin-only events)", () => {
  it("drops a misrouted join request for a NON-admin — no toast, no chime, no buzz, no device alert", () => {
    authState.isAdmin = false;
    mountBridge();
    expect(capturedOnNewEvent).toBeTypeOf("function");
    capturedOnNewEvent!(joinRequestEvent);
    expect(showNotificationSpy).not.toHaveBeenCalled();
    expect(playApprovalChime).not.toHaveBeenCalled();
    expect(vibrateApproval).not.toHaveBeenCalled();
    expect(showDeviceNotification).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("an ADMIN receives the full break-through alert + the 12s review-request toast", () => {
    authState.isAdmin = true;
    mountBridge();
    capturedOnNewEvent!(joinRequestEvent);
    expect(playApprovalChime).toHaveBeenCalledTimes(1);
    expect(vibrateApproval).toHaveBeenCalledTimes(1);
    expect(showDeviceNotification).toHaveBeenCalledTimes(1);
    const toast = showNotificationSpy.mock.calls[0][0] as {
      type: string;
      duration: number;
      action?: { label: string };
      url?: string;
    };
    expect(toast.type).toBe("enrollment");
    expect(toast.duration).toBe(12_000);
    expect(toast.action?.label).toBe("Review request");
    // join requests are guaranteed a destination — the admin queue
    expect(typeof toast.url).toBe("string");
    expect(toast.url!.startsWith("/admin")).toBe(true);
    authState.isAdmin = false;
  });

  it("a non-admin still receives PLATFORM events normally (toast + forwarded url)", () => {
    mountBridge();
    capturedOnNewEvent!({ id: "evt-2", type: "lesson", title: "New lesson", message: "m", url: "/courses/etap-21" });
    expect(showNotificationSpy).toHaveBeenCalledTimes(1);
    const toast = showNotificationSpy.mock.calls[0][0] as { type: string; url?: string; onOpen?: () => void };
    expect(toast.type).toBe("lesson");
    expect(toast.url).toBe("/courses/etap-100".replace("100", "21"));
    expect(typeof toast.onOpen).toBe("function");
    // relative destinations navigate inside the SPA
    toast.onOpen!();
    expect(navigateSpy).toHaveBeenCalledWith("/courses/etap-21");
    expect(windowOpenSpy).not.toHaveBeenCalled();
  });

  it("media events map onto their toast taxonomy and verbs (youtube)", () => {
    mountBridge();
    capturedOnNewEvent!({ id: "evt-3", type: "youtube", title: "t", message: "m", url: "https://youtube.com/watch?v=x" });
    const toast = showNotificationSpy.mock.calls[0][0] as { type: string; duration: number; action?: { label: string } };
    expect(toast.type).toBe("youtube");
    expect(toast.duration).toBe(9_000);
    expect(toast.action?.label).toBe("Watch now");
    // absolute http(s) destinations open a new tab
    toast.action!.onClick();
    expect(windowOpenSpy).toHaveBeenCalledWith("https://youtube.com/watch?v=x", "_blank", "noopener,noreferrer");
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("unknown event types degrade to an info toast with no invented action", () => {
    mountBridge();
    capturedOnNewEvent!({ id: "evt-4", type: "weird", title: "t", message: "m" });
    const toast = showNotificationSpy.mock.calls[0][0] as { type: string; action?: unknown; url?: string };
    expect(toast.type).toBe("info");
    expect(toast.action).toBeUndefined();
    expect(toast.url).toBeUndefined();
  });

  it("unsafe schemes never become click targets (no window.open, no navigate)", () => {
    mountBridge();
    capturedOnNewEvent!({ id: "evt-5", type: "info", title: "t", message: "m", url: "javascript:alert(1)" });
    const toast = showNotificationSpy.mock.calls[0][0] as { url?: string; onOpen?: () => void };
    expect(toast.onOpen).toBeUndefined();
    expect(windowOpenSpy).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });
});
