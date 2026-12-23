/**
 * Email & Password Reset System
 *
 * 🟠 CRITICAL FIX: Previously, users who forgot their password were permanently
 * locked out — no reset mechanism existed. This module provides:
 *
 * 1. Password reset token generation & verification
 * 2. Email sending abstraction (configurable provider)
 * 3. Token expiry (15 minutes) + single-use enforcement
 *
 * Email Provider Options:
 * - Development: Console logger (prints emails to terminal)
 * - Production: SendGrid / Mailgun / AWS SES / Resend
 */

import crypto from "node:crypto";
import { users } from "@db/schema";
import { eq, sql } from "drizzle-orm";
import { RateLimiterMemory } from "rate-limiter-flexible";
// ✅ SECURITY FIX (pre-launch audit run-2): instant cache eviction after
// password reset revokes sessions (no 30s cache window for the old JWT).
// Import direction is safe: context.ts does not import email.ts.
import { evictUserAuthCache } from "../context.js";
import { getDb } from "../queries/connection";
import { buildResetEmail, buildVerificationEmail, resolveEmailLang } from "./email-templates.js";
import { env, getActiveFrontendUrl } from "./env";
import { logger, maskEmail } from "./logger.js";
import { generateOtpCode, hashOtpCode, isOtpFormat, OTP_MAX_ATTEMPTS, otpAttemptsExhaustedAfterFailure } from "./otp.js";

// ─── Configuration ───
const RESET_TOKEN_EXPIRY_MINUTES = 15;
const RESET_TOKEN_LENGTH = 32;
const EMAIL_VERIFICATION_EXPIRY_MINUTES = 30;
const EMAIL_VERIFICATION_TOKEN_LENGTH = 32;

// ✅ SECURITY FIX (audit run-3, forgot-password-no-per-recipient-send-budget):
// per-RECIPIENT send budget for password resets — bounds the operator's Resend
// spend and victim-inbox harassment independently of source-IP rotation.
// In-memory per process (documented single-pod deployment; the Redis-backed
// per-IP buckets remain the outer layer).
const PASSWORD_RESET_RECIPIENT_POINTS = 3;
const PASSWORD_RESET_RECIPIENT_WINDOW_SEC = 24 * 3600;
const passwordResetRecipientLimiter = new RateLimiterMemory({
  points: PASSWORD_RESET_RECIPIENT_POINTS,
  duration: PASSWORD_RESET_RECIPIENT_WINDOW_SEC,
});

interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  // ✅ EMAIL DELIVERY VISIBILITY (2026-11-26): a stable bucket key (e.g.
  // "approval-alert", "password-reset", "self-test") recorded in the
  // email_delivery_log ledger so the admin dashboard can show per-flow
  // delivery outcomes. Purely diagnostic — never affects sending.
  deliveryClass?: string;
}

function getFrontendUrl(headers?: Headers): string {
  if (!headers) return env.FRONTEND_URL;
  const forwardedHost = headers.get("x-forwarded-host");
  const host = forwardedHost || headers.get("host");
  if (!host) return env.FRONTEND_URL;
  // ✅ SECURITY FIX (audit run-1, email/getActiveFrontendUrl-x-forwarded-proto-http):
  // the scheme previously came verbatim from the client-forwardable
  // x-forwarded-proto header — a caller could mint http:// token-bearing reset
  // links for allowlisted hosts. The scheme is now decided by the HOST class
  // only: localhost keeps http (dev), every other host is pinned to https.
  // getActiveFrontendUrl still validates the hostname against the exact
  // operator allowlist.
  const protocol = host.includes("localhost") ? "http" : "https";
  return getActiveFrontendUrl(`${protocol}://${host}`);
}

/**
 * Send an email using the configured provider.
 * In development, just logs to console.
 * In production, use a real email service.
 *
 * Returns an object with `ok` + optional diagnostics so callers can surface
 * a useful error to the user (e.g. Resend sandbox limitation).
 */
export interface SendEmailResult {
  ok: boolean;
  /** Human-readable reason for failure (safe to log + show in dev mode). */
  reason?: string;
  /** True if the failure is due to Resend's sandbox / unverified domain. */
  needsDomainVerification?: boolean;
}

export async function sendEmail(message: EmailMessage): Promise<boolean> {
  const result = await sendEmailWithDiagnostics(message);
  return result.ok;
}

// ✅ EMAIL DELIVERY VISIBILITY (owner report 2026-11-26): record every send
// outcome into a bounded ledger (migration v22) so the admin dashboard can
// answer "did the alert email actually go out — and if not, why" from the UI.
// Best-effort by construction: a logging failure must NEVER affect the send
// itself (the ledger may not exist yet on a racing boot — swallow silently).
async function recordDeliveryOutcome(
  message: EmailMessage,
  ok: boolean,
  providerStatus: string | null,
  reason: string | null,
): Promise<void> {
  try {
    const db = getDb();
    const cls = (message.deliveryClass || "other").slice(0, 40);
    const reasonBounded = reason ? reason.replace(/\s+/g, " ").trim().slice(0, 300) : null;
    await db.execute(
      // sql template binds the values — no string interpolation of user data.
      sql`INSERT INTO email_delivery_log (class, toMasked, ok, providerStatus, reason)
          VALUES (${cls}, ${maskEmail(message.to)}, ${ok ? 1 : 0}, ${providerStatus}, ${reasonBounded})`
    );
    // Bounded ledger: drop rows older than 14 days (cheap, indexed by at).
    await db.execute(sql`DELETE FROM email_delivery_log WHERE at < NOW() - INTERVAL 14 DAY`);
  } catch {
    // Diagnostic write failed (table missing on a racing boot, DB hiccup…).
    // Never propagate — sending already reported its own result.
  }
}

export async function sendEmailWithDiagnostics(message: EmailMessage): Promise<SendEmailResult> {
  if (!env.isProduction) {
    // Development: Log email to console
    // ✅ SECURITY FIX (audit run-4, hardening U4-H7 / rejected-finding hygiene):
    // the dev preview used to log the raw recipient plus the first 200 chars of
    // the body — which for password-reset/verification mail contains the LIVE
    // OTP code and part of the reset link. Log a masked recipient and a
    // redacted preview instead, matching the maskEmail discipline used at
    // every sibling log site. (The DB ledger already stored the masked
    // address; the console was the only raw surface.)
    logger.info("📧 Email (dev mode — not sent)", {
      to: maskEmail(message.to),
      subject: message.subject,
      textLength: message.text.length,
      containsOtp: /رمز إعادة التعيين|Reset code|رمز التحقق|verification code/i.test(message.text),
    });
    await recordDeliveryOutcome(message, true, "dev", "dev mode — not sent");
    return { ok: true };
  }

  // Production: Use configured email provider
  if (!env.RESEND_API_KEY) {
    logger.error("No email provider configured (RESEND_API_KEY not set)");
    await recordDeliveryOutcome(message, false, "config", "Email service not configured (RESEND_API_KEY missing)");
    return { ok: false, reason: "Email service not configured" };
  }

  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000), // ✅ LOAD-SAFETY: bounded send — a hung Resend connection no longer stalls login/reset/approval request handlers for minutes.
      headers: {
        "Authorization": `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `AhmedEtap - Eng. Ahmed Elbaz <${env.RESEND_FROM_EMAIL}>`,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        // ✅ DELIVERABILITY (2026-11-25 audit): a monitored Reply-To raises
        // mailbox-provider trust (users can answer — "no-reply" domains with no
        // reply path score worse in spam filters) and routes real replies to the
        // owner's alert inbox. Resend's reply_to accepts a bare address.
        ...(env.ADMIN_ALERT_EMAIL ? { reply_to: env.ADMIN_ALERT_EMAIL } : {}),
      }),
    });
  } catch (err) {
    // Network/DNS/TLS failure reaching Resend — previously an unhandled
    // rejection crashed the caller's best-effort flow; now a classified,
    // logged, LEDGERED outcome. Retryable (transient) by nature.
    const msg = err instanceof Error ? err.message : String(err);
    logger.error("[Email/Resend] network failure", { error: msg.slice(0, 200) });
    await recordDeliveryOutcome(message, false, "network", `network failure: ${msg}`);
    return { ok: false, reason: `Resend unreachable: ${msg.slice(0, 120)}` };
  }

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    // Bound the upstream payload before it enters the log stream — never
    // dump an unbounded provider response (PII/secret hygiene).
    logger.error("[Email/Resend] Error", { status: response.status, body: errBody.slice(0, 300) });

    // Detect Resend's "sandbox / unverified domain" 403 error so the caller
    // can tell the user the actual reason instead of a generic "email sent".
    // Example Resend 403 body:
    //   {"statusCode":403,"name":"validation_error",
    //    "message":"You can only send testing emails to your own email
    //    address (you@example.com). To send emails to other recipients,
    //    please verify a domain at resend.com/domains"}
    const isSandboxBlock =
      response.status === 403 &&
      (errBody.includes("testing emails") || errBody.includes("verify a domain"));

    // 🩺 ADMIN DIAGNOSTICS (2026-11-16: live probe captured `422`): include a
    // SHORT, sanitized slice of the provider's own error message so the
    // admin self-test shows the exact validation cause (e.g. "Invalid from
    // field"). Bounded + whitespace-flattened — never a raw dump, and it is
    // rendered to the ADMIN only.
    const bodySnippet = errBody.replace(/\s+/g, " ").trim().slice(0, 200);

    const statusSuffix = bodySnippet ? `: ${bodySnippet}` : "";
    const reason = isSandboxBlock
      ? "Resend domain not verified — sandbox mode only allows sending to the account owner's email."
      : `Resend API error ${response.status}${statusSuffix}`;
    await recordDeliveryOutcome(message, false, String(response.status), reason);

    return {
      ok: false,
      reason,
      needsDomainVerification: isSandboxBlock,
    };
  }

  await recordDeliveryOutcome(message, true, String(response.status), null);
  return { ok: true };
}

/**
 * Generate a password reset token and send it to the user's email.
 * The token is stored in the database with an expiry time.
 */
export async function initiatePasswordReset(rawEmail: string, headers?: Headers): Promise<{
  success: boolean;
  message: string;
  /** Present only when the email couldn't actually be delivered (e.g. Resend
   *  sandbox mode). Frontend can show this as a warning to the user. */
  deliveryWarning?: string;
  /** Present only when email delivery failed. Contains the actual reset URL
   *  so the user can reset their password directly without email. This is
   *  a pragmatic fallback for when email isn't set up — the link is
   *  single-use and expires in 15 minutes. */
  recoveryLink?: string;
}> {
  const db = getDb();

  // ✅ ROOT CURE (2026-11-22 owner report "reset code never arrives"): emails
  // are compared case-insensitively everywhere. The MySQL collation is ci, but
  // the contract must not depend on the collation — the owner's account (id=5)
  // stores its email UPPERCASE since 2026-05-03, and any exact-byte match in a
  // future cs/bin-collated column would silently no-send. Normalize the input;
  // the stored address is sent to verbatim (providers fold case themselves).
  const email = rawEmail.trim().toLowerCase();

  // Find user by email (case-insensitive by contract). preferredLanguage is
  // read too: the reset email must speak the language the user works with.
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name, username: users.username, preferredLanguage: users.preferredLanguage })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  // ✅ SECURITY: Always return the same message whether email exists or not
  // This prevents email enumeration attacks
  const genericMessage = "If an account with this email exists, a reset link has been sent.";

  if (!user?.email) {
    // Don't reveal whether the email exists
    return { success: true, message: genericMessage };
  }

  // ✅ SECURITY FIX (audit run-3, forgot-password-no-per-recipient-send-budget):
  // the per-IP forgotPassword bucket alone bounds one source; a distributed
  // caller could still bombard ONE victim inbox from the operator's Resend
  // account (each call also resets the victim's pending reset token). Add a
  // per-RECIPIENT budget: 3 resets / 24h / email address. Suppressed requests
  // return the SAME generic message (no enumeration oracle) and are logged
  // server-side for the operator.
  try {
    await passwordResetRecipientLimiter.consume(email, 1);
  } catch (rlErr) {
    const msBeforeNext = (rlErr as { msBeforeNext?: number })?.msBeforeNext;
    logger.warn("[Email] password-reset send suppressed — per-recipient budget exhausted", {
      recipient: maskEmail(email),
      retryAfterSec: typeof msBeforeNext === "number" ? Math.ceil(msBeforeNext / 1000) : null,
    });
    return { success: true, message: genericMessage };
  }

   // ✅ SECURITY: Clear any existing reset tokens before creating a new one
   // Ensures only the latest reset token is valid (prevents old tokens from being used)
   await db
     .update(users)
     .set({
       passwordResetToken: null,
       passwordResetExpiresAt: null,
       updatedAt: new Date(),
     })
     .where(eq(users.id, user.id));

   // Generate a secure reset token + a 6-digit confirmation code.
   // Both lead to the same completion path: the link carries the token, the
   // UI accepts the code — hash-only storage for either.
   const resetToken = crypto.randomBytes(RESET_TOKEN_LENGTH).toString("hex");
   const resetTokenExpiry = new Date(Date.now() + RESET_TOKEN_EXPIRY_MINUTES * 60 * 1000);
   const otpCode = generateOtpCode();

   // Store the token hash (not the raw token) in the database
   // This way, even if the DB is compromised, tokens can't be used
   const tokenHash = crypto.createHash("sha256").update(resetToken).digest("hex");

   // ✅ FIXED: Use dedicated passwordResetToken column — don't overwrite avatar!
   await db
     .update(users)
     .set({
       passwordResetToken: tokenHash,
       passwordResetExpiresAt: resetTokenExpiry,
       passwordOtpCode: hashOtpCode(otpCode),
       passwordOtpAttempts: 0,
       updatedAt: new Date(),
     })
     .where(eq(users.id, user.id));

  // Build reset URL
  const resetUrl = `${getFrontendUrl(headers)}/reset-password?token=${resetToken}&uid=${user.id}`;

  // Send the reset email — language follows the user's UI language (ar/en,
  // bilingual when unknown): big 6-digit code + one-click link + spam-folder
  // guidance in the SAME language (2026-11-22 owner requirement).
  const name = user.name || user.username || "";
  const template = buildResetEmail(name, resetUrl, otpCode, RESET_TOKEN_EXPIRY_MINUTES, resolveEmailLang(user.preferredLanguage));
  const sendResult = await sendEmailWithDiagnostics({
    to: user.email,
    subject: template.subject,
    html: template.html,
    text: template.text,
  });

  if (!sendResult.ok) {
    // ✅ SECURITY FIX (pre-launch audit run-2, logs.reset-token): the recovery
    // log previously printed the LIVE reset URL — a working account-takeover
    // link readable by anyone with log access during a mail outage. Only a
    // short, non-functional reference is logged now: hash prefix + expiry.
    // Operator recovery: use the admin password-reset tool, or extend this
    // helper to re-send via a second channel.
    logger.error("[Email] Failed to send password reset email", { to: maskEmail(user.email), reason: sendResult.reason });
    // 🔒 SECURITY FIX (Task ID 3): NEVER surface the reset URL in the API response.
    // Previously this returned `recoveryLink: resetUrl` which allowed anyone who
    // knows a user's email to trigger a reset and immediately receive the live
    // reset token in the JSON response — a complete account-takeover primitive.
    // The reset link is now ONLY delivered via email.
    logger.warn(`[Email/Recovery] Password reset email FAILED — a reset token was minted and is valid for ${RESET_TOKEN_EXPIRY_MINUTES} minutes (token hash prefix logged for correlation only)`, { to: maskEmail(user.email), tokenHashPrefix: tokenHash.slice(0, 8) });
    // ✅ SECURITY FIX (audit run-1, fp-auth:forgot-password-delivery-warning-enumeration):
    // the uniform-response invariant stated above (identical shape whether the
    // email exists or not) must hold on the delivery-failure branch too — the
    // extra deliveryWarning field existed ONLY on the registered-email path,
    // giving an anonymous caller a registered-vs-unknown oracle during any
    // delivery-failure state (missing key, unverified domain, provider outage).
    // The failure is logged server-side (above) instead of differentiated in
    // the response.
    return { success: true, message: genericMessage };
  }

  return { success: true, message: genericMessage };
}

/**
 * 🩺 Admin-only message augmentation: appends the safe, curated provider
 * failure reason to the generic user-facing message. Regular users NEVER see
 * the provider reason (no operational intel leaks); the admin — who must be
 * able to fix delivery — does.
 */
export function augmentAdminEmailMessage(baseMessage: string, providerReason?: string): string {
  if (!providerReason) return baseMessage;
  return `${baseMessage} [provider: ${providerReason}]`;
}

/** ✅ Sonar S3776: the 6-digit-code path of completePasswordReset (attempt
 *  budget, timing-safe compare, failed-attempt penalty write) extracted from
 *  the main flow. Returns true when the code is valid; false otherwise
 *  (all writes and ordering identical to the previous inline branches). */
async function verifyPasswordResetOtp(
  userId: number,
  tokenOrCode: string,
  storedOtpHash: string,
  otpAttempts: number,
): Promise<boolean> {
  const db = getDb();
  if (otpAttempts >= OTP_MAX_ATTEMPTS) {
    // Attempt budget spent — invalidate the code (the link stays valid).
    await db.update(users).set({ passwordOtpCode: null, passwordOtpAttempts: 0 }).where(eq(users.id, userId));
    return false;
  }
  const incomingHash = hashOtpCode(tokenOrCode);
  const a = Buffer.from(incomingHash, "utf8");
  const b = Buffer.from(storedOtpHash, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const exhausted = otpAttemptsExhaustedAfterFailure(otpAttempts);
    const otpPenalty = exhausted
      ? { passwordOtpCode: null, passwordOtpAttempts: 0 }
      : { passwordOtpAttempts: otpAttempts + 1 };
    await db.update(users).set(otpPenalty).where(eq(users.id, userId));
    return false;
  }
  return true;
}

/**
 * Verify a password reset token OR 6-digit code and update the user's password.
 * `tokenOrCode` is the 64-hex token from the email link, or the 6-digit code
 * typed into the UI. Both fail with the SAME generic message (no probing).
 */
export async function completePasswordReset(
  userId: number,
  tokenOrCode: string,
  newPassword: string,
): Promise<{ success: boolean; message: string }> {
  const db = getDb();

  // Find the user
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  // ✅ FIXED: All failures return the same generic message to prevent enumeration
  const genericError = "This reset link is invalid or has expired";

  if (!user) {
    return { success: false, message: genericError };
  }

  // Check expiry (token and code share the same window)
  if (!user.passwordResetExpiresAt || Date.now() > user.passwordResetExpiresAt.getTime()) {
    return { success: false, message: genericError };
  }

  if (isOtpFormat(tokenOrCode)) {
    // ── 6-digit code path ──
    if (!user.passwordOtpCode) return { success: false, message: genericError };
    const otpValid = await verifyPasswordResetOtp(userId, tokenOrCode, user.passwordOtpCode, user.passwordOtpAttempts);
    if (!otpValid) return { success: false, message: genericError };
  } else {
    // ── Link-token path ──
    // Verify token hash
    const tokenHash = crypto.createHash("sha256").update(tokenOrCode).digest("hex");
    // ✅ SECURITY FIX (pre-launch audit run-2, reset.timing-safe-compare): use
    // timingSafeEqual for the stored-hash comparison, matching verifyEmail's
    // hardened path. The hash is of a 256-bit random token so the practical
    // risk was nil, but consistency costs nothing.
    const a = Buffer.from(tokenHash, "utf8");
    const b = Buffer.from(user.passwordResetToken ?? "", "utf8");
    if (!user.passwordResetToken || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { success: false, message: genericError };
    }
  }

  // ✅ Hash the new password
  const { hashPassword } = await import("./password");
  const newHash = await hashPassword(newPassword);

  // Update password and clear the reset credentials (don't touch avatar!)
  await db
    .update(users)
    .set({
      passwordHash: newHash,
      tokenVersion: sql`${users.tokenVersion} + 1`, // Revoke all existing sessions
      passwordResetToken: null, // Clear reset token
      passwordResetExpiresAt: null,
      passwordOtpCode: null, // Clear reset code
      passwordOtpAttempts: 0,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));

  // ✅ SECURITY FIX (pre-launch audit run-2): evict the auth cache so the
  // tokenVersion bump is honored on the very next request, not up to 30s later.
  evictUserAuthCache(userId);

  return { success: true, message: "Password has been reset successfully. Please log in with your new password." };
}

/**
 * ✅ FIX: Support both initial verification AND email change verification.
 * When `newEmail` is provided, the verification email is sent to the new address
 * and the pending email is stored separately until confirmed.
 */
export async function initiateEmailVerification(userId: number, newEmail?: string, headers?: Headers): Promise<{
  success: boolean;
  message: string;
  /** True when the provider refused because the sending domain is not
   *  verified (Resend sandbox). Surfaced so the UI can tell the truth. */
  needsDomainVerification?: boolean;
  /** Safe, curated provider-failure reason (never a raw upstream body).
   *  Rendered ONLY to admins — regular users get the generic message. */
  providerReason?: string;
}> {
  const db = getDb();

  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name, username: users.username, preferredLanguage: users.preferredLanguage })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    return { success: false, message: "User not found." };
  }

  const targetEmail = newEmail || user.email;

  if (!targetEmail) {
    return { success: false, message: "No email address associated with this account." };
  }

  const verificationToken = crypto.randomBytes(EMAIL_VERIFICATION_TOKEN_LENGTH).toString("hex");
  // ✅ FIX: Store SHA-256 hash of token in DB (never store raw tokens)
  const tokenHash = crypto.createHash("sha256").update(verificationToken).digest("hex");
  const tokenExpiry = new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MINUTES * 60 * 1000);
  const otpCode = generateOtpCode();

  const verificationUrl = `${getFrontendUrl(headers)}/verify-email?token=${verificationToken}&uid=${userId}`;

  const name = user.name || user.username || "";

  const template = buildVerificationEmail(name, verificationUrl, otpCode, EMAIL_VERIFICATION_EXPIRY_MINUTES, Boolean(newEmail), resolveEmailLang(user.preferredLanguage));

  const sendResult = await sendEmailWithDiagnostics({
    to: targetEmail,
    subject: template.subject,
    html: template.html,
    text: template.text,
  });

  if (!sendResult.ok) {
    // ✅ SECURITY FIX (pre-launch audit run-2, logs.verify-token): same rule as
    // the reset link — never log the live verification URL. Hash prefix only.
    logger.error("[Email] Failed to send verification email", { to: maskEmail(targetEmail), reason: sendResult.reason });
    // ✅ ROOT FIX (profile email-flow review, 2026-11-22): the DB write moved
    // AFTER the send. A failed send is now a NO-OP — no credential pair, and
    // crucially no pendingEmail, is ever armed for a message that never left
    // the server. Previously the write ran BEFORE the send, so a provider
    // outage left a "pending" email change that a later, unrelated plain
    // verification (code to the CURRENT address) would silently APPLY.
    logger.warn("[Email/Recovery] Verification email FAILED — nothing was armed (credentials are written only after a successful send)", { to: maskEmail(targetEmail), userId });
    return {
      success: false,
      message: "Could not send verification email. Please try again later.",
      // 🩺 OWNER DIAGNOSTIC (2026-11-16: "verification email never arrives"):
      // classify the provider failure so the UI can be truthful and the
      // ADMIN can see the exact cause (invalid API key vs unverified domain
      // vs provider outage) instead of a dead-end generic message.
      needsDomainVerification: sendResult.needsDomainVerification ?? false,
      providerReason: sendResult.reason ?? "unknown provider error",
    };
  }

  // ✅ ROOT FIX (profile email-flow review): credentials + pendingEmail are
  // persisted ONLY after the provider accepted the message. Invariant kept
  // from here on: pendingEmail is live IF AND ONLY IF the stored credential
  // is the one delivered to the NEW address — so a pending change can only
  // ever be confirmed by a code/link the new address actually received.
  // A PLAIN verification send (no newEmail) clears any lingering pendingEmail:
  // the confirmation code it carries proves the CURRENT address, so it must
  // never be able to apply an email change.
  await db
    .update(users)
    .set({
      emailVerificationToken: tokenHash,
      emailVerificationExpiry: tokenExpiry,
      emailOtpCode: hashOtpCode(otpCode),
      emailOtpAttempts: 0,
      // plain send: drop any stale pending change; change send: arm it.
      // ✅ normalized: the confirmed change lands lowercase going forward.
      pendingEmail: newEmail ? newEmail.trim().toLowerCase() : null,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));

  return { success: true, message: "Verification email sent. Please check your inbox." };
}

/** ✅ Sonar S3776: the 6-digit-code path of completeEmailVerification (attempt
 *  budget, timing-safe compare, failed-attempt penalty write) extracted from
 *  the main flow. Returns true when the code is valid. */
async function verifyEmailOtpCredential(
  userId: number,
  tokenOrCode: string,
  storedOtpHash: string | null,
  otpAttempts: number,
): Promise<boolean> {
  const db = getDb();
  if (!storedOtpHash) return false;
  if (otpAttempts >= OTP_MAX_ATTEMPTS) {
    // Attempt budget spent — invalidate the code (the link stays valid).
    await db.update(users).set({ emailOtpCode: null, emailOtpAttempts: 0 }).where(eq(users.id, userId));
    return false;
  }
  const incomingHash = hashOtpCode(tokenOrCode);
  let isValid = false;
  try {
    isValid = crypto.timingSafeEqual(
      Buffer.from(incomingHash, "utf8"),
      Buffer.from(storedOtpHash, "utf8"),
    );
  } catch {
    return false;
  }
  if (!isValid) {
    const exhausted = otpAttemptsExhaustedAfterFailure(otpAttempts);
    const otpPenalty = exhausted
      ? { emailOtpCode: null, emailOtpAttempts: 0 }
      : { emailOtpAttempts: otpAttempts + 1 };
    await db.update(users).set(otpPenalty).where(eq(users.id, userId));
  }
  return isValid;
}

/** ✅ Sonar S3776: link-token timing-safe comparison of completeEmailVerification
 *  extracted (throws inside timingSafeEqual collapse to "invalid"). */
function verifyEmailTokenCredential(tokenOrCode: string, storedTokenHash: string): boolean {
  const incomingHash = crypto.createHash("sha256").update(tokenOrCode).digest("hex");
  try {
    return crypto.timingSafeEqual(
      Buffer.from(incomingHash, "hex"),
      Buffer.from(storedTokenHash, "hex"),
    );
  } catch {
    return false;
  }
}

/** Shared approval-gate predicate — verified ≠ approved (see ROOT-CURE note
 *  at the end of completeEmailVerification). */
function isApprovalPending(user: typeof users.$inferSelect): boolean {
  return user.role !== "admin" && user.approvalStatus !== "approved";
}

/** ✅ Sonar S3776: post-verification finalization of completeEmailVerification
 *  (idempotency for already-verified users, completion-time uniqueness re-check
 *  for a pending email change, persistence, truthful approval-gate response)
 *  extracted; ordering, writes and response shapes unchanged. */
async function finalizeEmailVerification(
  userId: number,
  user: typeof users.$inferSelect,
  pendingEmail: string | null,
  genericError: string,
): Promise<{ success: boolean; message: string; emailChanged: boolean; approvalPending?: boolean }> {
  const db = getDb();

  // ✅ ROOT FIX (profile email-flow review): idempotency ONLY when there is no
  // pending change. A verified user confirming an email change MUST fall
  // through — this is the exact fix that un-breaks email changes for users
  // who verify first and change their address afterwards (the normal order).
  if (user.emailVerifiedAt && !pendingEmail) {
    return {
      success: true,
      message: "Email already verified.",
      emailChanged: false,
      approvalPending: isApprovalPending(user),
    };
  }

  const updateData: Record<string, unknown> = {
    emailVerificationToken: null, // ✅ Single-use: clear token immediately
    emailVerificationExpiry: null,
    emailOtpCode: null, // ✅ Single-use: clear code immediately
    emailOtpAttempts: 0,
    emailVerifiedAt: new Date(),
    // ✅ SECURITY FIX (audit run-3, google-link-email-provenance): this stamp
    // comes from a DELIVERED code/link completed by the address holder — mark
    // the provenance so Google linking by email match accepts it.
    emailVerificationSource: "delivered",
    updatedAt: new Date(),
  };

  if (pendingEmail) {
    // ✅ ROOT FIX: re-check uniqueness at completion time — the check ran when
    // the change was REQUESTED, but completion may happen minutes later and
    // another account may have claimed the address in between. Without this,
    // users_email_unique turns the update into a raw 500.
    const [claimed] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, pendingEmail))
      .limit(1);
    if (claimed && claimed.id !== userId) {
      // Someone else owns the address now — disarm the change, tell the truth.
      await db.update(users).set({ pendingEmail: null }).where(eq(users.id, userId));
      logger.warn("[Email] pending email change aborted — address claimed by another account", { userId });
      return {
        success: false,
        message: "This email address can no longer be used. Please start the change again from your profile.",
        emailChanged: false,
      };
    }
    updateData.email = pendingEmail;
    updateData.pendingEmail = null;
  }

  try {
    await db.update(users).set(updateData).where(eq(users.id, userId));
  } catch (updateErr) {
    // users_email_unique belt-and-braces for the same completion-time race.
    logger.error("[Email] verification completion update failed", { userId, error: (updateErr as Error).message });
    return { success: false, message: genericError, emailChanged: false };
  }

  // ✅ ROOT-CURE (owner report 2026-11-26): a pending account completing email
  // verification must NOT be told it is "fully secured" — email confirmation
  // and the ADMIN APPROVAL GATE are two independent milestones, and the old
  // message actively fed the "the admin confirmed my email, why can't I log
  // in?" confusion. The response now carries the REAL gate state so every
  // UI surface (VerifyEmail page, profile OTP flow) can say the truth:
  // verified ≠ approved; sign-in unlocks ONLY after the admin approves.
  const approvalPending = isApprovalPending(user);

  let message: string;
  if (pendingEmail) {
    message = "Email address updated and verified successfully.";
  } else if (approvalPending) {
    message = "Email verified successfully. Your account is now awaiting admin approval — sign-in unlocks once it is approved.";
  } else {
    message = "Email verified successfully. Your account is now fully secured.";
  }

  return { success: true, message, emailChanged: Boolean(pendingEmail), approvalPending };
}

export async function completeEmailVerification(
  userId: number,
  tokenOrCode: string,
): Promise<{ success: boolean; message: string; emailChanged: boolean; approvalPending?: boolean }> {
  const db = getDb();

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const genericError = "Invalid or expired verification link. Please request a new one.";

  if (!user) {
    return { success: false, message: genericError, emailChanged: false };
  }

  // ✅ ROOT FIX (profile email-flow review): read the pending change up front —
  // the "already verified" idempotency check below must NOT run before the
  // pending email is honored. The old order (check → return) made an email
  // change IMPOSSIBLE for already-verified users: the change-confirmation
  // code "succeeded" while pendingEmail was silently never applied.
  const pendingEmail = user.pendingEmail || null;

  // ✅ FIX: Validate credential exists and not expired (token and code share the window)
  if (!user.emailVerificationToken || !user.emailVerificationExpiry) {
    // stale pending change with no live credential can never complete — clear it
    await db.update(users).set({ emailOtpCode: null, emailOtpAttempts: 0, pendingEmail: null }).where(eq(users.id, userId));
    return { success: false, message: genericError, emailChanged: false };
  }

  if (Date.now() > user.emailVerificationExpiry.getTime()) {
    // Clear expired credentials (and the pending change they carried)
    await db.update(users).set({ emailVerificationToken: null, emailVerificationExpiry: null, emailOtpCode: null, emailOtpAttempts: 0, pendingEmail: null }).where(eq(users.id, userId));
    return { success: false, message: "Verification link has expired. Please request a new one.", emailChanged: false };
  }

  let isValid = false;
  if (isOtpFormat(tokenOrCode)) {
    // ── 6-digit code path ──
    isValid = await verifyEmailOtpCredential(userId, tokenOrCode, user.emailOtpCode, user.emailOtpAttempts);
  } else {
    // ── Link-token path ──
    // ✅ FIX: Timing-safe comparison using SHA-256 hash
    isValid = verifyEmailTokenCredential(tokenOrCode, user.emailVerificationToken);
  }

  if (!isValid) {
    return { success: false, message: genericError, emailChanged: false };
  }

  return finalizeEmailVerification(userId, user, pendingEmail, genericError);
}
