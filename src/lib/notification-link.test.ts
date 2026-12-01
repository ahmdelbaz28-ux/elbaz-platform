/**
 * Unit tests for the notification deep-link engine (src/lib/notification-link.ts).
 *
 * Contract under test (owner directive 2026-12-01): clicking an actionable
 * notification must land on the screen the action happens on — join requests
 * on the approvals queue, approval greetings on the dashboard — with legacy
 * "/admin?tab=…" links rewritten and unsafe schemes rejected everywhere.
 */
import { describe, expect, it } from "vitest";
import {
  APPROVAL_QUEUE_URL,
  APPROVED_LANDING_URL,
  isSafeNotificationUrl,
  normalizeNotificationUrl,
  resolveNotificationTarget,
} from "./notification-link";

describe("isSafeNotificationUrl", () => {
  it("accepts site paths and http(s) absolute URLs", () => {
    for (const good of ["/courses/etap", "/admin/users", "https://www.youtube.com/watch?v=x", "http://example.com/a"]) {
      expect(isSafeNotificationUrl(good)).toBe(true);
    }
  });

  it("rejects executable/dangerous schemes", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,<script>", "vbscript:x", "file:///etc/passwd", "ws://x"]) {
      expect(isSafeNotificationUrl(bad)).toBe(false);
    }
  });
});

describe("normalizeNotificationUrl", () => {
  it("rewrites the legacy admin query-tab link to the path-based route", () => {
    expect(normalizeNotificationUrl("/admin?tab=users")).toBe("/admin/users");
  });

  it("preserves extra query pairs and hashes while rewriting", () => {
    expect(normalizeNotificationUrl("/admin?tab=payments&page=2")).toBe("/admin/payments?page=2");
    expect(normalizeNotificationUrl("/admin?tab=users&approvals=1")).toBe("/admin/users?approvals=1");
    expect(normalizeNotificationUrl("/admin?tab=users#frag")).toBe("/admin/users#frag");
  });

  it("passes modern URLs through untouched", () => {
    expect(normalizeNotificationUrl("/admin/users?approvals=1")).toBe("/admin/users?approvals=1");
    expect(normalizeNotificationUrl("/courses")).toBe("/courses");
    expect(normalizeNotificationUrl("https://www.youtube.com/watch?v=x")).toBe("https://www.youtube.com/watch?v=x");
  });

  it("returns null for unsafe schemes (the caller renders no link)", () => {
    expect(normalizeNotificationUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("resolveNotificationTarget", () => {
  it("join request → approvals queue via the server url (current server)", () => {
    const r = resolveNotificationTarget({
      url: "/admin/users?approvals=1",
      data: { approvalRequest: { userId: 7, username: "ahmed" } },
    });
    expect(r.url).toBe(APPROVAL_QUEUE_URL);
    expect(r.approvalRequest).toBe(true);
  });

  it("join request keeps working when only the legacy url is present", () => {
    const r = resolveNotificationTarget({
      url: "/admin?tab=users",
      data: { approvalRequest: { userId: 7 } },
    });
    expect(r.url).toBe("/admin/users");
    expect(r.approvalRequest).toBe(true);
  });

  it("join request NEVER loses its destination — payload fallback covers a stale server", () => {
    const r = resolveNotificationTarget({ data: { approvalRequest: { userId: 7 } } });
    expect(r.url).toBe(APPROVAL_QUEUE_URL);
  });

  it("join request ignores a foreign url — the decision screen is the ONLY destination", () => {
    const r = resolveNotificationTarget({
      url: "/courses",
      data: { approvalRequest: { userId: 7 } },
    });
    expect(r.url).toBe(APPROVAL_QUEUE_URL);
  });

  it("approval greeting → dashboard via the server url", () => {
    const r = resolveNotificationTarget({
      url: "/dashboard",
      data: { approvalAccepted: { username: "ahmed" } },
    });
    expect(r.url).toBe(APPROVED_LANDING_URL);
    expect(r.approvalAccepted).toBe(true);
  });

  it("approval greeting cached with the old /login target is re-pointed at the dashboard", () => {
    const r = resolveNotificationTarget({
      url: "/login",
      data: { approvalAccepted: { username: "ahmed" } },
    });
    expect(r.url).toBe(APPROVED_LANDING_URL);
  });

  it("approval greeting with no url still lands on the dashboard", () => {
    const r = resolveNotificationTarget({ data: { approvalAccepted: {} } });
    expect(r.url).toBe(APPROVED_LANDING_URL);
  });

  it("plain events keep their (normalized) url and no action flags", () => {
    const r = resolveNotificationTarget({ url: "/admin?tab=payments", data: null });
    expect(r.url).toBe("/admin/payments");
    expect(r.approvalRequest).toBe(false);
    expect(r.approvalAccepted).toBe(false);
  });

  it("plain event with no url resolves to null (rendered as non-linking)", () => {
    expect(resolveNotificationTarget({}).url).toBeNull();
  });
});
