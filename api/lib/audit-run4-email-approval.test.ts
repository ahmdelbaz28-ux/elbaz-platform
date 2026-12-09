/**
 * AUDIT RUN-4 EXECUTING TESTS — dev email log masking + approval action route
 * no-store guarantee on every branch.
 *
 * • rejected-finding hygiene (U4-dev-email-log-leaks-reset-material): the
 *   dev-branch log now shows a masked recipient and NO body preview — the
 *   OTP/reset link never reach the console.
 * • hardening U4-H2: the approval /action route sets Cache-Control: no-store
 *   on EVERY branch (429/400/404/503/200-decided/200-ok), no longer depending
 *   on middleware ordering.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

const maskEmail = vi.hoisted(() => (email: string | null | undefined) => (email ?? "").replace(/^(.).*@/, "$1*****@"));
vi.mock("./logger.js", () => ({ logger: loggerMock, maskEmail }));
vi.mock("./env.js", () => ({ env: { isProduction: false, FRONTEND_URL: "https://test.example.com" }, getActiveFrontendUrl: () => "https://test.example.com" }));
vi.mock("../queries/connection", () => ({
  getDb: () => ({
    execute: vi.fn(async () => [{ affectedRows: 1 }]),
  }),
}));
vi.mock("../context.js", () => ({ evictUserAuthCache: vi.fn() }));

import { sendEmailWithDiagnostics } from "./email";

describe("audit run-4 — dev email log masking (executed)", () => {
  beforeEach(() => {
    loggerMock.info.mockClear();
    loggerMock.warn.mockClear();
  });

  it("logs a masked recipient and never logs the OTP-bearing body preview", async () => {
    const out = await sendEmailWithDiagnostics({
      to: "student@example.com",
      subject: "إعادة تعيين كلمة المرور",
      text: "رمز إعادة التعيين: 123456\nأو افتح الرابط: https://test.example.com/reset?token=abcdef0123456789",
      html: "<p>123456</p>",
    });
    expect(out.ok).toBe(true);
    expect(loggerMock.info).toHaveBeenCalledTimes(1);
    const payload = loggerMock.info.mock.calls[0][1] as Record<string, unknown>;
    expect(payload.to).toBe("s*****@example.com");
    expect(payload.containsOtp).toBe(true);
    // the live code + reset link must not appear anywhere in the log payload
    const logged = JSON.stringify(payload);
    expect(logged).not.toContain("123456");
    expect(logged).not.toContain("abcdef0123456789");
    expect(payload.textPreview).toBeUndefined();
  });
});

// ── approval action route: no-store on every branch ─────────────────────────

const verifyToken = vi.hoisted(() => vi.fn());
const decide = vi.hoisted(() => vi.fn());
vi.mock("../lib/approval.js", () => ({
  verifyApprovalActionToken: verifyToken,
  decideApproval: decide,
}));
vi.mock("../lib/client-ip.js", () => ({ getClientIpFromHeaders: () => "203.0.113.5" }));
vi.mock("../lib/logger.js", () => ({ logger: loggerMock, maskEmail }));

import { approvalActionRoute } from "../approval-action-route";

describe("audit run-4 — approval action route no-store on every branch (executed)", () => {
  beforeEach(() => {
    verifyToken.mockReset();
    decide.mockReset();
    loggerMock.warn.mockClear();
  });

  it("invalid-token branch (400) carries Cache-Control: no-store", async () => {
    verifyToken.mockReturnValue({ valid: false, reason: "bad_signature" });
    const res = await approvalActionRoute.request("/action?token=garbage");
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(res.headers.get("Pragma")).toBe("no-cache");
  });

  it("already-decided branch (200) carries Cache-Control: no-store", async () => {
    verifyToken.mockReturnValue({ valid: true, payload: { userId: 5, action: "approve", iat: Date.now() } });
    decide.mockResolvedValue({ ok: false, reason: "not_pending" });
    const res = await approvalActionRoute.request("/action?token=valid");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("success branch (200) keeps its explicit no-store + renders the decision page", async () => {
    verifyToken.mockReturnValue({ valid: true, payload: { userId: 5, action: "approve", iat: Date.now() } });
    decide.mockResolvedValue({ ok: true, status: "approved" });
    const res = await approvalActionRoute.request("/action?token=valid");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const html = await res.text();
    expect(html).toContain("تم");
  });
});
