/**
 * Coverage suite for api/lib/approval-notify.ts — the acceptance-notice
 * channels (email + in-app stream) and their best-effort failure contract.
 *
 * Every boundary (email sender, template builder, in-app push, env, logger)
 * is mocked; the assertions pin the Outcome wire shape, the ONE transient
 * retry rule, and the never-throw contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pushNotificationEvent = vi.hoisted(() => vi.fn(async () => {}));
const sendEmailWithDiagnostics = vi.hoisted(() => vi.fn());
const buildAccountApprovedEmail = vi.hoisted(() =>
  vi.fn(() => ({ subject: "approved", html: "<p>approved</p>", text: "approved" })),
);
const resolveEmailLang = vi.hoisted(() =>
  vi.fn((preferredLanguage?: string | null) =>
    preferredLanguage === "en" ? "en" : preferredLanguage === "ar" ? "ar" : "both"),
);
const envState = vi.hoisted(() => ({ FRONTEND_URL: "https://frontend.example.com/" }));
const loggerInfo = vi.hoisted(() => vi.fn());
const loggerWarn = vi.hoisted(() => vi.fn());

vi.mock("../notification-poll-router.js", () => ({ pushNotificationEvent }));
vi.mock("./email.js", () => ({ sendEmailWithDiagnostics }));
vi.mock("./email-templates.js", () => ({ buildAccountApprovedEmail, resolveEmailLang }));
vi.mock("./env.js", () => ({ env: envState }));
vi.mock("./logger.js", () => ({
  logger: { info: loggerInfo, warn: loggerWarn, error: vi.fn() },
  maskEmail: (email: string | null | undefined) => (email ? "masked" : "none"),
}));

import {
  APPROVAL_ACCEPTED_DELIVERY_CLASS,
  approvalAcceptedLoginUrl,
  notifyUserOfApproval,
} from "./approval-notify";

const BASE = {
  userId: 42,
  username: "engineer99",
  name: "Eng. Ahmed",
  email: "engineer99@example.com",
  preferredLanguage: "en" as string | null,
};

describe("approvalAcceptedLoginUrl", () => {
  it("strips ALL trailing slashes from FRONTEND_URL before appending /login", () => {
    envState.FRONTEND_URL = "https://frontend.example.com///";
    expect(approvalAcceptedLoginUrl()).toBe("https://frontend.example.com/login");
  });

  it("keeps a clean origin untouched", () => {
    envState.FRONTEND_URL = "https://frontend.example.com";
    expect(approvalAcceptedLoginUrl()).toBe("https://frontend.example.com/login");
  });
});

describe("notifyUserOfApproval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envState.FRONTEND_URL = "https://frontend.example.com";
    sendEmailWithDiagnostics.mockResolvedValue({ ok: true });
    pushNotificationEvent.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the acceptance email and pushes the in-app event; outcome reports full success", async () => {
    const outcome = await notifyUserOfApproval(BASE);

    expect(outcome).toEqual({
      emailAttempted: true,
      emailOk: true,
      emailReason: null,
      inAppPushed: true,
    });
    // Template built with the explicit caller fields (zero extra SELECTs).
    expect(buildAccountApprovedEmail).toHaveBeenCalledWith({
      name: "Eng. Ahmed",
      username: "engineer99",
      loginUrl: "https://frontend.example.com/login",
      lang: "en",
    });
    expect(sendEmailWithDiagnostics).toHaveBeenCalledTimes(1);
    expect(sendEmailWithDiagnostics).toHaveBeenCalledWith({
      to: "engineer99@example.com",
      subject: "approved",
      html: "<p>approved</p>",
      text: "approved",
      deliveryClass: APPROVAL_ACCEPTED_DELIVERY_CLASS,
    });
    // In-app deep-links to the dashboard (not /login) and carries the identity data.
    expect(pushNotificationEvent).toHaveBeenCalledWith(
      "system",
      "Your join request was approved",
      expect.stringContaining("Welcome, Eng. Ahmed"),
      42,
      { url: "/dashboard", approvalAccepted: { username: "engineer99" } },
    );
    expect(loggerInfo).toHaveBeenCalledWith(
      "[Approval] acceptance email sent to the approved user",
      expect.objectContaining({ userId: 42 }),
    );
  });

  it("skips the email entirely when the account has no email address (emailOk stays null)", async () => {
    const outcome = await notifyUserOfApproval({ ...BASE, email: null });

    expect(outcome.emailAttempted).toBe(false);
    expect(outcome.emailOk).toBeNull();
    expect(outcome.emailReason).toBeNull();
    expect(outcome.inAppPushed).toBe(true);
    expect(sendEmailWithDiagnostics).not.toHaveBeenCalled();
    expect(loggerInfo).toHaveBeenCalledWith(
      "[Approval] approved account has no email — acceptance email skipped",
      { userId: 42 },
    );
  });

  it("retries ONCE for a transient unreachable-provider failure and recovers", async () => {
    vi.useFakeTimers();
    sendEmailWithDiagnostics
      .mockResolvedValueOnce({ ok: false, reason: "Resend unreachable: dns blip" })
      .mockResolvedValueOnce({ ok: true });

    const pending = notifyUserOfApproval(BASE);
    await vi.advanceTimersByTimeAsync(3000);
    const outcome = await pending;

    expect(sendEmailWithDiagnostics).toHaveBeenCalledTimes(2);
    expect(outcome.emailOk).toBe(true);
    expect(outcome.emailReason).toBeNull();
  });

  it("retries ONCE for a 5xx-class failure reason (error 5\\d\\d rule)", async () => {
    vi.useFakeTimers();
    sendEmailWithDiagnostics
      .mockResolvedValueOnce({ ok: false, reason: "provider error 503 overloaded" })
      .mockResolvedValueOnce({ ok: true });

    const pending = notifyUserOfApproval(BASE);
    await vi.advanceTimersByTimeAsync(3000);
    const outcome = await pending;

    expect(sendEmailWithDiagnostics).toHaveBeenCalledTimes(2);
    expect(outcome.emailOk).toBe(true);
  });

  it("never retries a non-transient failure (config/4xx would fail identically again)", async () => {
    sendEmailWithDiagnostics.mockResolvedValue({ ok: false, reason: "Invalid API key (401)" });

    const outcome = await notifyUserOfApproval(BASE);

    expect(sendEmailWithDiagnostics).toHaveBeenCalledTimes(1);
    expect(outcome.emailOk).toBe(false);
    expect(outcome.emailReason).toBe("Invalid API key (401)");
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Approval] acceptance email failed (best-effort)",
      { userId: 42, reason: "Invalid API key (401)" },
    );
    // In-app push still runs — the email failure never blocks the other channel.
    expect(outcome.inAppPushed).toBe(true);
  });

  it("falls back to the Arabic unknown-provider reason when the result carries no reason", async () => {
    sendEmailWithDiagnostics.mockResolvedValue({ ok: false });

    const outcome = await notifyUserOfApproval(BASE);

    expect(outcome.emailOk).toBe(false);
    expect(outcome.emailReason).toBe("سبب غير معروف من مزوّد البريد");
  });

  it("absorbs a throwing email send: emailReason carries the error text, emailOk stays null", async () => {
    sendEmailWithDiagnostics.mockRejectedValue(new Error("socket hung up"));

    const outcome = await notifyUserOfApproval(BASE);

    expect(outcome.emailAttempted).toBe(true);
    expect(outcome.emailOk).toBeNull();
    expect(outcome.emailReason).toBe("socket hung up");
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Approval] acceptance email threw (best-effort)",
      { userId: 42, error: "socket hung up" },
    );
    expect(outcome.inAppPushed).toBe(true);
  });

  it("stringifies non-Error throwables in emailReason", async () => {
    sendEmailWithDiagnostics.mockRejectedValue("plain string boom");

    const outcome = await notifyUserOfApproval(BASE);

    expect(outcome.emailReason).toBe("plain string boom");
  });

  it("in-app push failure never throws and reports inAppPushed=false", async () => {
    pushNotificationEvent.mockRejectedValue(new Error("cache down"));

    const outcome = await notifyUserOfApproval(BASE);

    expect(outcome.inAppPushed).toBe(false);
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Approval] in-app acceptance notification failed (best-effort)",
      { userId: 42, error: "cache down" },
    );
  });

  it("renders the Arabic title/message for Arabic-preferred users and falls back to username when name is null", async () => {
    await notifyUserOfApproval({ ...BASE, preferredLanguage: "ar", name: null });

    const [, title, message] = pushNotificationEvent.mock.calls[0] as unknown as [string, string, string];
    expect(title).toBe("تم قبول انضمامك إلى المنصة");
    expect(message).toContain("مرحبًا engineer99");
    expect(buildAccountApprovedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ name: null, lang: "ar" }),
    );
  });

  it("honors a caller-supplied loginUrl instead of deriving one", async () => {
    await notifyUserOfApproval({ ...BASE, loginUrl: "https://custom.example.org/login" });

    expect(buildAccountApprovedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ loginUrl: "https://custom.example.org/login" }),
    );
  });
});
