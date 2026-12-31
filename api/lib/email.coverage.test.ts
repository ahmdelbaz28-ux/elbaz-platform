/**
 * COVERAGE SUITE (task wave D, test 4-d) — email.ts REST lanes.
 *
 * Covers the send/ledger/reset/verification flows the sibling suites don't:
 *   - sendEmailWithDiagnostics: dev mode, missing provider key, network
 *     failure, Resend 403 sandbox detection, generic API errors, success
 *   - the email_delivery_log ledger (best-effort, masked recipient)
 *   - initiatePasswordReset: enumeration-safe generic responses, per-recipient
 *     send budget, hash-only token storage, no recoveryLink in the response
 *   - completePasswordReset: link-token + 6-digit-code paths, attempt budget,
 *     cache eviction on success
 *   - initiateEmailVerification: write-AFTER-send invariant, pendingEmail arming
 *   - completeEmailVerification: expiry/credential clears, OTP penalties,
 *     pending-change completion (uniqueness re-check + idempotency root fix)
 *
 * DB via a queue-keyed fake; Resend via vi.stubGlobal fetch; templates and
 * password hashing mocked. No network, no real database, no secrets.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";

// ── hoisted state shared with the mocks ────────────────────────────────────
const envState = vi.hoisted(() => ({
  isProduction: false,
  resendKey: null as string | null,
}));
const dbState = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  updates: [] as { table: unknown; patch: Record<string, unknown> }[],
  executes: [] as unknown[],
  dbThrows: false,
}));

vi.mock("../queries/connection.js", () => ({
  getDb: () => {
    if (dbState.dbThrows) throw new Error("pool closed");
    return {
      select: () => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        from: (_table: unknown) => ({
          // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
          where: (_c: unknown) => {
            const rows = dbState.selectQueue.shift() ?? [];
            return {
              then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) => Promise.resolve(rows).then(res, rej),
              limit: async () => rows,
              orderBy: async () => rows,
            };
          },
        }),
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => {
          dbState.updates.push({ table, patch });
          return { where: async () => [] };
        },
      }),
      execute: (query: unknown) => {
        dbState.executes.push(query);
        return Promise.resolve([]);
      },
    };
  },
}));
vi.mock("../context.js", () => ({ evictUserAuthCache: vi.fn() }));
vi.mock("./env.js", () => ({
  env: {
    get isProduction() {
      return envState.isProduction;
    },
    get RESEND_API_KEY() {
      return envState.resendKey;
    },
    RESEND_FROM_EMAIL: "noreply@example.test",
    FRONTEND_URL: "https://app.example.test",
    ADMIN_ALERT_EMAIL: "",
  },
  getActiveFrontendUrl: (url: string) => url,
}));
vi.mock("./email-templates.js", () => ({
  resolveEmailLang: (preferred?: string | null) => (preferred === "en" ? "en" : "ar"),
  buildResetEmail: vi.fn(() => ({ subject: "reset-subject", html: "<p>reset</p>", text: "reset text" })),
  buildVerificationEmail: vi.fn(() => ({ subject: "verify-subject", html: "<p>verify</p>", text: "verify text" })),
}));
vi.mock("./password.js", () => ({
  hashPassword: vi.fn(async (pw: string) => `hashed:${pw}`),
}));

import { evictUserAuthCache } from "../context.js";
import { users } from "@db/schema";
import {
  augmentAdminEmailMessage,
  completeEmailVerification,
  completePasswordReset,
  initiateEmailVerification,
  initiatePasswordReset,
  sendEmail,
  sendEmailWithDiagnostics,
} from "./email.js";
import { hashOtpCode, OTP_MAX_ATTEMPTS } from "./otp.js";

// ── helpers ────────────────────────────────────────────────────────────────

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

type UserRow = Record<string, unknown>;

function userRow(partial: Partial<UserRow> & { id: number; email: string }): UserRow {
  return {
    name: "Ahmed",
    username: "ahmed",
    preferredLanguage: "ar",
    passwordResetToken: null,
    passwordResetExpiresAt: null,
    passwordOtpCode: null,
    passwordOtpAttempts: 0,
    emailVerificationToken: null,
    emailVerificationExpiry: null,
    emailOtpCode: null,
    emailOtpAttempts: 0,
    emailVerifiedAt: null,
    pendingEmail: null,
    role: "user",
    approvalStatus: "approved",
    ...partial,
  };
}

function userUpdates(): Record<string, unknown>[] {
  return dbState.updates.filter((u) => u.table === users).map((u) => u.patch);
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => {
    throw new Error("no fetch registered");
  });
  vi.stubGlobal("fetch", fetchMock);
  envState.isProduction = false;
  envState.resendKey = null;
  dbState.selectQueue.length = 0;
  dbState.updates.length = 0;
  dbState.executes.length = 0;
  dbState.dbThrows = false;
  vi.mocked(evictUserAuthCache).mockClear();
});

// ════════════════════════════════════════════════════════════════════════
// sendEmailWithDiagnostics + delivery ledger
// ════════════════════════════════════════════════════════════════════════

const MSG = { to: "user@example.com", subject: "s", html: "<p>x</p>", text: "x", deliveryClass: "password-reset" };

describe("sendEmailWithDiagnostics", () => {
  it("dev mode reports ok, never dials the provider, and ledgers the masked outcome", async () => {
    const out = await sendEmailWithDiagnostics(MSG);
    expect(out).toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dbState.executes).toHaveLength(2); // INSERT ledger + 14-day cleanup
  });

  it("production without a provider key fails with the config reason", async () => {
    envState.isProduction = true;
    envState.resendKey = null;
    const out = await sendEmailWithDiagnostics(MSG);
    expect(out.ok).toBe(false);
    expect(out.reason).toBe("Email service not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("network failures are classified, bounded and retryable — never thrown", async () => {
    envState.isProduction = true;
    envState.resendKey = "re_,key";
    fetchMock.mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND api.resend.com"));
    const out = await sendEmailWithDiagnostics(MSG);
    expect(out.ok).toBe(false);
    expect(out.reason).toContain("Resend unreachable");
    expect(out.reason).toContain("ENOTFOUND");
  });

  it("a Resend 403 sandbox rejection sets needsDomainVerification for truthful UI", async () => {
    envState.isProduction = true;
    envState.resendKey = "re_key";
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: "You can only send testing emails to your own email address. To send emails to other recipients, please verify a domain at resend.com/domains" }), { status: 403 }));
    const out = await sendEmailWithDiagnostics(MSG);
    expect(out.ok).toBe(false);
    expect(out.needsDomainVerification).toBe(true);
    expect(out.reason).toContain("domain not verified");
  });

  it("generic provider errors carry the status + a sanitized body snippet", async () => {
    envState.isProduction = true;
    envState.resendKey = "re_key";
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: "Invalid from field" }), { status: 422 }));
    const out = await sendEmailWithDiagnostics(MSG);
    expect(out.ok).toBe(false);
    expect(out.needsDomainVerification).toBe(false);
    expect(out.reason).toContain("Resend API error 422");
    expect(out.reason).toContain("Invalid from field");
  });

  it("an accepted send is ok and posts the provider payload with reply_to when configured", async () => {
    envState.isProduction = true;
    envState.resendKey = "re_key";
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: "mail-1" }), { status: 200 }));
    const out = await sendEmailWithDiagnostics(MSG);
    expect(out).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    const body = JSON.parse(String(init.body)) as { from: string; to: string; reply_to?: string };
    expect(body.from).toContain("noreply@example.test");
    expect(body.to).toBe("user@example.com");
    expect(body.reply_to).toBeUndefined(); // ADMIN_ALERT_EMAIL empty in the mock
  });

  it("sendEmail collapses the diagnostics result to a boolean", async () => {
    expect(await sendEmail(MSG)).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════
// initiatePasswordReset
// ════════════════════════════════════════════════════════════════════════

describe("initiatePasswordReset", () => {
  const GENERIC = "If an account with this email exists, a reset link has been sent.";

  it("unknown emails get the same generic answer (no enumeration oracle, no writes)", async () => {
    dbState.selectQueue.push([]); // no user row
    const out = await initiatePasswordReset("Ghost@Example.com");
    expect(out).toEqual({ success: true, message: GENERIC });
    expect(out.recoveryLink).toBeUndefined();
    expect(userUpdates()).toHaveLength(0);
    expect(dbState.executes).toHaveLength(0); // nothing was sent → nothing to ledger
  });

  it("mints a hashed token + OTP, clears stale credentials, and never leaks the link", async () => {
    dbState.selectQueue.push([userRow({ id: 7, email: "User@Example.com" })]);
    const out = await initiatePasswordReset("  User@Example.COM  ");
    expect(out).toEqual({ success: true, message: GENERIC });
    expect(out.recoveryLink).toBeUndefined();
    expect(out.deliveryWarning).toBeUndefined();

    const patches = userUpdates();
    expect(patches).toHaveLength(2);
    // step 1: stale credentials cleared
    expect(patches[0]).toMatchObject({ passwordResetToken: null, passwordResetExpiresAt: null });
    // step 2: HASH-only token storage + zeroed OTP attempts
    const tokenHash = patches[1]!.passwordResetToken as string;
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(patches[1]).toMatchObject({ passwordOtpAttempts: 0 });
    expect(patches[1]!.passwordOtpCode).toMatch(/^[0-9a-f]{64}$/);
    // dev mode "sent" the template
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the per-recipient budget suppresses the 4th reset within 24h WITHOUT writing anything", async () => {
    const email = "BudgetUser@example.com";
    for (let i = 0; i < 3; i++) {
      dbState.selectQueue.push([userRow({ id: 8, email })]);
      await initiatePasswordReset(email);
    }
    const updatesBefore = dbState.updates.length;
    const executesBefore = dbState.executes.length;
    dbState.selectQueue.push([userRow({ id: 8, email })]);
    const out = await initiatePasswordReset(email);
    expect(out).toEqual({ success: true, message: GENERIC });
    expect(dbState.updates).toHaveLength(updatesBefore); // no token churn on suppressed calls
    expect(dbState.executes).toHaveLength(executesBefore);
  });

  it("a delivery failure still answers generically (no registered-vs-unknown oracle)", async () => {
    envState.isProduction = true;
    envState.resendKey = "re_key";
    dbState.selectQueue.push([userRow({ id: 9, email: "FailUser@example.com" })]);
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    const out = await initiatePasswordReset("FailUser@example.com");
    expect(out).toEqual({ success: true, message: GENERIC });
    expect(out.deliveryWarning).toBeUndefined();
    expect(out.recoveryLink).toBeUndefined();
  });
});

// ════════════════════════════════════════════════════════════════════════
// completePasswordReset
// ════════════════════════════════════════════════════════════════════════

describe("completePasswordReset", () => {
  const GENERIC = "This reset link is invalid or has expired";
  const TOKEN = "a".repeat(64);

  it("fails generically for unknown users", async () => {
    dbState.selectQueue.push([]);
    const out = await completePasswordReset(1, TOKEN, "new-pass-123");
    expect(out).toEqual({ success: false, message: GENERIC });
  });

  it("fails generically once the 15-minute window elapsed", async () => {
    dbState.selectQueue.push([userRow({ id: 7, email: "u@x.com", passwordResetExpiresAt: new Date(Date.now() - 1000) })]);
    const out = await completePasswordReset(7, TOKEN, "new-pass-123");
    expect(out.message).toBe(GENERIC);
  });

  it("the link-token path hashes, updates the password, bumps tokenVersion and evicts the auth cache", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      passwordResetToken: sha256(TOKEN),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
    })]);
    const out = await completePasswordReset(7, TOKEN, "new-pass-123");
    expect(out.success).toBe(true);
    expect(out.message).toContain("Password has been reset");
    const patch = userUpdates()[0]!;
    expect(patch.passwordHash).toBe("hashed:new-pass-123");
    expect(patch.passwordResetToken).toBeNull();
    expect(patch.passwordOtpCode).toBeNull();
    expect(patch.passwordOtpAttempts).toBe(0);
    expect(evictUserAuthCache).toHaveBeenCalledWith(7);
  });

  it("a wrong token fails generically without any write", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      passwordResetToken: sha256(TOKEN),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
    })]);
    const out = await completePasswordReset(7, "b".repeat(64), "new-pass-123");
    expect(out.message).toBe(GENERIC);
    expect(userUpdates()).toHaveLength(0);
  });

  it("the 6-digit-code path verifies the stored OTP hash and completes", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      passwordResetToken: sha256(TOKEN),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
      passwordOtpCode: hashOtpCode("123456"),
      passwordOtpAttempts: 0,
    })]);
    const out = await completePasswordReset(7, "123456", "new-pass-123");
    expect(out.success).toBe(true);
    expect(evictUserAuthCache).toHaveBeenCalledWith(7);
  });

  it("a wrong code increments the attempt counter (penalty write) and fails generically", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
      passwordOtpCode: hashOtpCode("123456"),
      passwordOtpAttempts: 1,
    })]);
    const out = await completePasswordReset(7, "654321", "new-pass-123");
    expect(out.message).toBe(GENERIC);
    expect(userUpdates()[0]).toMatchObject({ passwordOtpAttempts: 2 });
  });

  it("an exhausted attempt budget invalidates the code but keeps the link usable", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
      passwordOtpCode: hashOtpCode("123456"),
      passwordOtpAttempts: OTP_MAX_ATTEMPTS,
    })]);
    const out = await completePasswordReset(7, "123456", "new-pass-123");
    expect(out.message).toBe(GENERIC);
    expect(userUpdates()[0]).toMatchObject({ passwordOtpCode: null, passwordOtpAttempts: 0 });
  });
});

// ════════════════════════════════════════════════════════════════════════
// initiateEmailVerification
// ════════════════════════════════════════════════════════════════════════

describe("initiateEmailVerification", () => {
  it("fails cleanly for unknown users", async () => {
    dbState.selectQueue.push([]);
    const out = await initiateEmailVerification(1);
    expect(out).toEqual({ success: false, message: "User not found." });
  });

  it("a failed send is a NO-OP — no credential pair and no pendingEmail is ever armed", async () => {
    envState.isProduction = true;
    envState.resendKey = null;
    dbState.selectQueue.push([userRow({ id: 7, email: "u@x.com" })]);
    const out = await initiateEmailVerification(7);
    expect(out.success).toBe(false);
    expect(out.providerReason).toBe("Email service not configured");
    expect(out.needsDomainVerification).toBe(false);
    expect(userUpdates()).toHaveLength(0);
  });

  it("a plain verification send clears any lingering pending change", async () => {
    dbState.selectQueue.push([userRow({ id: 7, email: "u@x.com" })]);
    const out = await initiateEmailVerification(7);
    expect(out.success).toBe(true);
    const patch = userUpdates()[0]!;
    expect(patch.emailVerificationToken).toMatch(/^[0-9a-f]{64}$/);
    expect(patch.pendingEmail).toBeNull();
    expect(patch.emailOtpAttempts).toBe(0);
  });

  it("an email-CHANGE send arms the normalized pending address", async () => {
    dbState.selectQueue.push([userRow({ id: 7, email: "u@x.com" })]);
    const out = await initiateEmailVerification(7, "  New@Example.COM ");
    expect(out.success).toBe(true);
    expect(userUpdates()[0]!.pendingEmail).toBe("new@example.com");
  });
});

// ════════════════════════════════════════════════════════════════════════
// completeEmailVerification
// ════════════════════════════════════════════════════════════════════════

describe("completeEmailVerification", () => {
  const GENERIC = "Invalid or expired verification link. Please request a new one.";
  const TOKEN = "c".repeat(64);

  it("fails generically for unknown users", async () => {
    dbState.selectQueue.push([]);
    const out = await completeEmailVerification(1, TOKEN);
    expect(out).toEqual({ success: false, message: GENERIC, emailChanged: false });
  });

  it("a stale credential clears the pending change and fails generically", async () => {
    dbState.selectQueue.push([userRow({ id: 7, email: "u@x.com", pendingEmail: "stale@x.com" })]);
    const out = await completeEmailVerification(7, TOKEN);
    expect(out.message).toBe(GENERIC);
    expect(userUpdates()[0]).toMatchObject({ pendingEmail: null, emailOtpCode: null });
  });

  it("an expired credential is wiped and reported as expired", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() - 1000),
    })]);
    const out = await completeEmailVerification(7, TOKEN);
    expect(out.message).toBe("Verification link has expired. Please request a new one.");
    expect(userUpdates()[0]!.emailVerificationToken).toBeNull();
  });

  it("the link-token path verifies and finalizes with the approval-gate-aware message", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() + 60_000),
    })]);
    const out = await completeEmailVerification(7, TOKEN);
    expect(out).toEqual({ success: true, emailChanged: false, approvalPending: false, message: "Email verified successfully. Your account is now fully secured." });
    const patch = userUpdates()[0]!;
    expect(patch.emailVerifiedAt).toBeTruthy();
    expect(patch.emailVerificationSource).toBe("delivered");
    expect(patch.emailVerificationToken).toBeNull();
  });

  it("pending accounts are told verification ≠ approval (approval gate contract)", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      role: "user",
      approvalStatus: "pending",
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() + 60_000),
    })]);
    const out = await completeEmailVerification(7, TOKEN);
    expect(out.approvalPending).toBe(true);
    expect(out.message).toContain("awaiting admin approval");
  });

  it("a wrong code applies the attempt penalty and fails generically", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() + 60_000),
      emailOtpCode: hashOtpCode("123456"),
      emailOtpAttempts: 0,
    })]);
    const out = await completeEmailVerification(7, "111111");
    expect(out.message).toBe(GENERIC);
    expect(userUpdates()[0]).toMatchObject({ emailOtpAttempts: 1 });
  });

  it("an already-verified user gets the idempotent answer (no pending change)", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      emailVerifiedAt: new Date(),
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() + 60_000),
    })]);
    const out = await completeEmailVerification(7, TOKEN);
    expect(out).toEqual({ success: true, emailChanged: false, approvalPending: false, message: "Email already verified." });
  });

  it("an email change completes for an ALREADY-verified user (the pending-email root fix)", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      emailVerifiedAt: new Date(),
      pendingEmail: "new@x.com",
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() + 60_000),
    })]);
    dbState.selectQueue.push([]); // uniqueness re-check: address not claimed
    const out = await completeEmailVerification(7, TOKEN);
    expect(out.emailChanged).toBe(true);
    expect(out.message).toBe("Email address updated and verified successfully.");
    const patch = userUpdates().find((p) => p.email === "new@x.com");
    expect(patch).toBeTruthy();
    expect(patch!.pendingEmail).toBeNull();
  });

  it("a change whose address got claimed by ANOTHER account is disarmed and reported", async () => {
    dbState.selectQueue.push([userRow({
      id: 7,
      email: "u@x.com",
      pendingEmail: "claimed@x.com",
      emailVerificationToken: sha256(TOKEN),
      emailVerificationExpiry: new Date(Date.now() + 60_000),
    })]);
    dbState.selectQueue.push([{ id: 999 }]); // claimed by a different user id
    const out = await completeEmailVerification(7, TOKEN);
    expect(out.success).toBe(false);
    expect(out.message).toContain("no longer be used");
    expect(userUpdates()[0]).toMatchObject({ pendingEmail: null });
  });
});

// ════════════════════════════════════════════════════════════════════════
// admin message augmentation
// ════════════════════════════════════════════════════════════════════════

describe("augmentAdminEmailMessage", () => {
  it("appends the provider reason only for admins that receive one", () => {
    expect(augmentAdminEmailMessage("base")).toBe("base");
    expect(augmentAdminEmailMessage("base", "Resend API error 422: bad from")).toBe("base [provider: Resend API error 422: bad from]");
  });
});
