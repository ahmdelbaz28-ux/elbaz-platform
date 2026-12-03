import { randomBytes } from "node:crypto";
import { certificates, enrollments, lessonProgress, payments, supportTickets, users } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { parse as parseCookieHeader } from "cookie";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
// ✅ SECURITY FIX (pre-launch audit run-2): instant auth-cache eviction on
// every revocation site (logout / password change) — closes the 30s window.
import { AuthMeOutput, evictUserAuthCache } from "./context.js";
// ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): server-side gate on
// login + the owner alert fan-out on registration.
import { getApprovalGateConfig } from "./lib/approval-gate-config";
import { approvalGateVerdict, notifyAdminsOfRegistration, type ApprovalGateMode } from "./lib/approval.js";
import { getClientIpFromHeaders } from "./lib/client-ip";
// ✅ SECURITY FIX: Import auth cookie helpers for httpOnly cookie auth
import { AUTH_COOKIE_NAME, clearAuthCookies, serializeAuthCookie, serializeAuthFlagCookie } from "./lib/cookies";
import { augmentAdminEmailMessage, completeEmailVerification, completePasswordReset, initiateEmailVerification, initiatePasswordReset, sendEmailWithDiagnostics } from "./lib/email";
import { env } from "./lib/env";
import { createToken } from "./lib/jwt";
import { logger, maskEmail } from "./lib/logger";
import { hashPassword, verifyPassword } from "./lib/password";
// Growth features: referral rewards + educational email drip.
import { applyReferral } from "./lib/referral";
import { authedQuery, authRateLimit, checkRateLimit, clearRateLimit, createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";
// ✅ SECURITY FIX (audit run-1): enforce the enrolled second factor at login.
import { hashToken, verifyTotp } from "./twofa-router";

// ─── Dummy hash for constant-time login ───────────────────────────────────────
// To prevent username enumeration via response timing, when a login attempt
// targets a user that does not exist we still run bcrypt against a valid hash.
// We deliberately do NOT hard-code any real hash here (SonarCloud S8215):
// instead we generate a fresh hash for a random nonce on first use. The hash
// is process-local, never persisted, and unique per cold start, so it cannot
// be used to authenticate even if leaked.
let _dummyHashPromise: Promise<string> | null = null;

/**
 * ✅ SECURITY FIX (audit run-1, native-client-detection-token-disclosure):
 * The JWT-in-body channel is reserved for genuine native shells. A web page
 * can trivially attach an `x-capacitor-platform` header, but it ALSO
 * automatically attaches the ambient HttpOnly auth cookie on same-origin
 * fetches — a real native shell never has one. Gate the body token on
 * header presence AND the absence of the auth cookie.
 */
export function isNativeTokenRequest(req: Request): boolean {
  if (!req.headers.get("x-capacitor-platform")) return false;
  const cookies = parseCookieHeader(req.headers.get("cookie") || "");
  if (cookies[AUTH_COOKIE_NAME]) return false; // web session present → never expose the JWT in the body
  return true;
}
function getDummyHash(): Promise<string> {
  if (!_dummyHashPromise) {
    const nonce = randomBytes(16).toString("hex");
    _dummyHashPromise = hashPassword(`dummy-${nonce}`).catch((err) => {
      logger.error("Failed to compute dummy bcrypt hash", { error: (err as Error).message });
      // Best-effort fallback: a clearly-invalid sentinel. verifyPassword will
      // throw, which we catch in the login flow, returning the same generic
      // "Invalid username or password" error the user would see anyway.
      return "$2a$12$invalidsentinel.invalidsentinel.invalidsentinel.invalidsentinel.invalidsentinel";
    });
  }
  return _dummyHashPromise;
}

// ─── Per-account login throttle (pre-launch audit run-2) ────────────────────
// The IP-keyed login bucket (10/15min) is defeated by a distributed or
// IP-rotating attacker who gets a fresh bucket per IP. This second, USERNAME-
// keyed bucket bounds failures per account regardless of source IP. The
// threshold is deliberately generous (20/15min) so it never locks out a real
// user, but makes online password stuffing uneconomical. The same message is
// returned for existing and non-existing usernames (both accumulate), so the
// throttle itself leaks no account existence. In-memory is fine: single-pod
// deployment, and a restart merely resets a soft throttle.
const ACCOUNT_LOGIN_WINDOW_MS = 15 * 60_000;
const ACCOUNT_LOGIN_MAX_FAILURES = 20;
// ✅ ANTI-KOSHARY AUDIT FIX: the map is keyed by CLIENT-SUPPLIED usernames,
// so a distributed attacker can mint unlimited keys inside one window. The
// time-only cleanup (below) cannot bound that growth — the same unbounded-map
// class already fixed in chatbot-router (run-2, "chatbot.map-bounds"),
// chatbot-feedback-route (VOTES_MAP_MAX_SIZE) and shield (RATE_LIMIT_MAP_MAX_SIZE).
// Same MAX_SIZE pattern: evict expired entries first, then the oldest-inserted
// key (Map iteration order = insertion). No legitimate user is affected — real
// users have at most a handful of usernames.
const ACCOUNT_LOGIN_MAP_MAX_SIZE = 5000;
const accountLoginFailures = new Map<string, { count: number; resetAt: number }>();

function recordAccountLoginFailure(username: string): void {
  const key = username.trim().toLowerCase().slice(0, 120);
  if (!key) return;
  const now = Date.now();
  if (accountLoginFailures.size >= ACCOUNT_LOGIN_MAP_MAX_SIZE) {
    for (const [k, entry] of accountLoginFailures) {
      if (now > entry.resetAt) accountLoginFailures.delete(k);
    }
    // Absolute fallback: evict the oldest inserted key (Map order = insertion).
    if (accountLoginFailures.size >= ACCOUNT_LOGIN_MAP_MAX_SIZE) {
      const oldest = accountLoginFailures.keys().next().value;
      if (oldest !== undefined) accountLoginFailures.delete(oldest);
    }
  }
  const entry = accountLoginFailures.get(key);
  if (!entry || now > entry.resetAt) {
    accountLoginFailures.set(key, { count: 1, resetAt: now + ACCOUNT_LOGIN_WINDOW_MS });
    return;
  }
  entry.count++;
}

function isAccountLoginThrottled(username: string): boolean {
  const key = username.trim().toLowerCase().slice(0, 120);
  if (!key) return false;
  const entry = accountLoginFailures.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    accountLoginFailures.delete(key);
    return false;
  }
  return entry.count >= ACCOUNT_LOGIN_MAX_FAILURES;
}

function clearAccountLoginFailures(username: string): void {
  const key = username.trim().toLowerCase().slice(0, 120);
  if (key) accountLoginFailures.delete(key);
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of accountLoginFailures) {
    if (now > entry.resetAt) accountLoginFailures.delete(key);
  }
}, 5 * 60_000).unref();

// ─── 2FA backup-code consumption (audit run-1) ───────────────────────────────
// Single-use redemption of an 8-hex backup code during login. Mirrors the
// hashing used by twofa-router (HMAC with an APP_SECRET-derived key) and
// removes the used code so it can never be replayed.
// ✅ AUDIT RUN-2 FIX (backup-code race): the removal is now a conditional
// UPDATE — the JSON_CONTAINS predicate makes concurrent redemptions of the
// same code mutually exclusive (the loser affects 0 rows and is rejected).
async function consumeTotpBackupCode(userId: number, stored: unknown, code: string): Promise<boolean> {
  if (!code) return false;
  const codes = Array.isArray(stored) ? (stored as string[]) : [];
  const tokenHash = hashToken(code);
  if (!codes.includes(tokenHash)) return false;
  const result = await getDb()
    .update(users)
    .set({
      totpBackupCodes: sql`JSON_REMOVE(${users.totpBackupCodes}, JSON_UNQUOTE(JSON_SEARCH(${users.totpBackupCodes}, 'one', ${tokenHash})))`,
    })
    .where(and(eq(users.id, userId), sql`JSON_CONTAINS(${users.totpBackupCodes}, ${JSON.stringify(tokenHash)})`));
  const affected = Array.isArray(result) ? (result[0]?.affectedRows ?? 0) : 0;
  return affected > 0;
}

// ─── Shared Response Types ─────────────────────────────────────────────────────

interface AuthUser {
  id: number;
  username: string;
  name: string | null;
  email?: string | null;
  role?: string;
  avatar?: string | null;
}

interface AuthResponse {
  user: AuthUser;
  token?: string;
  /** ADMIN APPROVAL GATE: true when the account was created but needs the
   *  owner's approval before it can sign in (no session was issued). */
  pendingApproval?: boolean;
}

// ─── Helper: convert a registration DB error into the appropriate TRPCError ───
function toRegistrationTRPCError(err: unknown): TRPCError {
  if (err instanceof TRPCError) return err;
  const errMsg = (err as Error).message || String(err);
  logger.error("[Auth] DB insert error during registration", { error: errMsg });
  if (errMsg.includes("Duplicate") || errMsg.includes("UNIQUE") || errMsg.includes("unique")) {
    return new TRPCError({
      code: "CONFLICT",
      message: "Username or email already exists. Please choose different credentials.",
    });
  }
  if (errMsg.includes("ER_TOO_MANY") || errMsg.includes("max_connections") || errMsg.includes("Pool")) {
    return new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Server is busy. Please try again in a moment.",
    });
  }
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "Registration failed due to a server error. Please try again.",
  });
}

// ─── Helper: verify email uniqueness, throws CONFLICT TRPCError on collision ───
async function assertEmailUnique(db: ReturnType<typeof getDb>, safeEmail: string): Promise<void> {
  try {
    const existingEmail = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, safeEmail))
      .limit(1);

    if (existingEmail.length > 0) {
      throw new TRPCError({ code: "CONFLICT", message: "Email already registered" });
    }
  } catch (err) {
    if (err instanceof TRPCError) throw err;
    logger.error("[Auth] DB error checking email uniqueness", { error: (err as Error).message });
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not verify email. Please try again.",
    });
  }
}

// ─── Helper: send verification email (non-blocking; logs failures) ───
async function sendVerificationEmailIfEligible(userId: number, safeEmail: string, headers: Headers): Promise<void> {
  try {
    const result = await initiateEmailVerification(userId, safeEmail, headers);
    if (result.success) {
      logger.info("Verification email sent", { userId, email: maskEmail(safeEmail) });
    } else {
      logger.warn("Verification email not sent", { userId, email: maskEmail(safeEmail), reason: result.message });
    }
  } catch (emailErr) {
    logger.error("Failed to send verification email", { userId, error: (emailErr as Error).message });
  }
}

// ─── Helper: referral attribution + reward coupons ──────────────────────────
// MUST NOT block registration: any referral failure only costs the
// reward, never the account.
async function applyReferralBestEffort(refCode: string, userId: number): Promise<void> {
  try {
    await applyReferral(refCode, userId);
  } catch (refErr) {
    logger.warn("[Auth] referral attribution failed (registration continues)", {
      userId,
      error: refErr instanceof Error ? refErr.message : String(refErr),
    });
  }
}

// ─── Helper: enforce the enrolled second factor at login ────────────────────
// ✅ SECURITY FIX (audit run-1): ENFORCE THE ENROLLED SECOND FACTOR.
// Previously login issued the session JWT without ever reading
// users.totpEnabled — password alone granted a full 7-day session even
// for accounts that completed 2FA enrollment. The same generic
// "Invalid username or password" is returned when a code is missing or
// wrong so this endpoint does not become a 2FA-state oracle.
async function assertSecondFactorOk(
  user: typeof users.$inferSelect,
  totpCode: string | undefined,
  username: string,
): Promise<void> {
  if (!user.totpEnabled) return;
  const code = totpCode?.replaceAll(/\s/g, "") ?? "";
  const totpOk = code.length > 0 && !!user.totpSecret && verifyTotp(user.totpSecret, code);
  const backupOk = totpOk ? false : await consumeTotpBackupCode(user.id, user.totpBackupCodes, code);
  if (!totpOk && !backupOk) {
    recordAccountLoginFailure(username);
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Invalid username or password",
    });
  }
}

// ─── Helper: email change with verification (prevents account hijacking) ────
// ✅ SECURITY FIX: Email change requires verification — instead of changing
// the email directly, we store a pending email and send a verification link.
// The email is only updated after the user clicks the link. Returns null when
// the email is unchanged (caller falls through to the plain profile update).
async function changeEmailWithVerification(
  db: ReturnType<typeof getDb>,
  userId: number,
  currentEmail: string | null | undefined,
  isAdmin: boolean,
  headers: Headers,
  input: { email: string; name?: string; preferredLanguage?: "en" | "ar" },
): Promise<{ success: boolean; emailVerificationRequired: boolean; message: string } | null> {
  const existingEmail = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, input.email))
    .limit(1);

  if (existingEmail.length > 0 && existingEmail[0].id !== userId) {
    throw new TRPCError({ code: "CONFLICT", message: "Email already in use by another account" });
  }

  if (input.email.toLowerCase() === (currentEmail || "").toLowerCase()) {
    return null; // unchanged email — plain profile update path
  }

  // ✅ ROOT FIX (profile email-flow review, 2026-11-22): the email-change
  // branch triggers a REAL provider send to an arbitrary address with no
  // per-IP limiter — an email-bombing vector. The plain verification
  // button was already capped; the change path now shares the same
  // sendVerification bucket (5 sends / 15 min / IP).
  const ip = getClientIpFromHeaders(headers);
  await checkRateLimit(ip, "sendVerification");

  // ✅ ROOT FIX: apply name/language FIRST — the old code returned
  // early here and silently DROPPED the name (and preferredLanguage)
  // the user saved together with the email change.
  if (input.name !== undefined || input.preferredLanguage !== undefined) {
    await db
      .update(users)
      .set({
        ...(input.name !== undefined && { name: input.name }),
        ...(input.preferredLanguage !== undefined && { preferredLanguage: input.preferredLanguage }),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  }

  // ✅ ROOT FIX: check the send result — the old code ignored it and
  // returned "a verification link has been sent" even when the
  // provider refused, hiding the outage from the user (and admin).
  // initiateEmailVerification now arms credentials/pendingEmail ONLY
  // after a successful send, so failure here leaves nothing pending.
  const result = await initiateEmailVerification(userId, input.email, headers);
  if (!result.success) {
    if (isAdmin) {
      return { success: false, emailVerificationRequired: false, message: augmentAdminEmailMessage(result.message, result.providerReason) };
    }
    // regular users: CLEANED result — no diagnostics fields (no operational intel)
    return { success: false, emailVerificationRequired: false, message: result.message };
  }
  return { success: true, emailVerificationRequired: true, message: result.message };
}

// ───────────────────────────────────────────────────────────────────────────────

// ✅ S3776 (Sonar): the register mutation carried cognitive complexity 17
// (> 15 allowed) — the pipeline is split into flat single-purpose steps.

type InitialApprovalFields =
  | { approvalStatus: "pending" }
  | { approvalStatus: "approved"; approvalDecidedAt: Date };

/** Create the account row and return the new user id. Throws TRPCError
 *  CONFLICT when the username is taken; storage failures map through
 *  toRegistrationTRPCError; a bad insertId fails closed. */
async function insertRegistrationUser(
  username: string,
  passwordHash: string,
  displayName: string,
  email: string | null,
  initialApprovalFields: InitialApprovalFields,
): Promise<number> {
  const db = getDb();
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, username))
    .limit(1);
  if (existing.length > 0) {
    throw new TRPCError({ code: "CONFLICT", message: "Username already taken" });
  }
  try {
    const insertResult = await db.insert(users).values({
      username,
      passwordHash,
      name: displayName,
      email,
      // ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): every
      // self-service registration starts pending — the owner approves
      // or rejects from the dashboard / approval email BEFORE any
      // session can exist. The column default grandfathers pre-gate
      // accounts; only this explicit insert creates pending ones.
      // ✅ OWNER SWITCH: the pending/approved pair is driven by the LIVE
      // gate mode (see initialApprovalFields above).
      ...initialApprovalFields,
    });
    const resultArr = Array.isArray(insertResult) ? insertResult : [insertResult];
    const userId = Number(resultArr[0]?.insertId);
    if (!userId || userId === 0 || !Number.isFinite(userId)) {
      logger.error("[Auth] Insert succeeded but insertId is invalid", { result: resultArr[0] });
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Registration failed. User was created but session could not be started. Please try logging in.",
      });
    }
    return userId;
  } catch (err) {
    throw toRegistrationTRPCError(err);
  }
}

export const localAuthRouter = createRouter({
   register: publicQuery
     .use(authRateLimit('register'))
     .input(
       z.object({
         username: z.string()
           .min(3, "Username must be at least 3 characters")
           .max(30, "Username too long")
           .regex(/^[a-zA-Z0-9_\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+$/, "Username can only contain letters, numbers, and underscores (Arabic supported)"),
         password: z.string()
           .min(8, "Password must be at least 8 characters")
           .max(100)
           .regex(
             /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
             "Password must contain at least one uppercase letter, one lowercase letter, and one number"
           ),
         name: z.string().min(1).max(255).optional(),
         email: z.email("Invalid email format").optional().or(z.literal("")),
         /** Referral code from /register?ref=CODE — grants both parties coupons. */
         refCode: z.string().max(24).optional(),
       })
     )
     .mutation(async ({ ctx, input }): Promise<AuthResponse> => {
      // ✅ RATE-LIMIT DEDUPE (review 2026-12-02): the authRateLimit('register')
      // middleware on this procedure is the single enforcement point — the
      // previous duplicate in-handler checkRateLimit call made every attempt
      // burn 2 of the bucket's points (documented budgets were halved).

      // ✅ ROOT CURE (2026-11-22 owner report): store emails lowercase going
      // forward — reads are case-insensitive (ci collation), but writing the
      // typed case produced mixed-case rows (owner account: UPPER since May).
      const safeEmail = input.email?.trim() ? input.email.trim().toLowerCase() : null;

      try {
        // PERF: email uniqueness check and bcrypt hashing (~100ms) are
        // independent — run both in parallel off the critical path.
        const [, passwordHash] = await Promise.all([
          safeEmail ? assertEmailUnique(getDb(), safeEmail) : Promise.resolve(),
          hashPassword(input.password),
        ]);

        // ✅ OWNER SWITCH (2026-12-01): the approval-gate toggle decides the
        // initial status. Gate ON (default — the owner contract): the row lands
        // 'pending' exactly as before. Gate OFF: the account approves itself
        // immediately (stamp decidedAt) so it never sits in a queue the owner
        // explicitly switched off — and it stays approved when the gate returns.
        const gateCfg = await getApprovalGateConfig();
        const initialApprovalFields: InitialApprovalFields = gateCfg.enabled
          ? { approvalStatus: "pending" as const }
          : { approvalStatus: "approved" as const, approvalDecidedAt: new Date() };

        // ✅ ADMIN APPROVAL GATE: NO session is issued for a pending account —
        // no JWT, no cookies, no native token. The response only confirms the
        // request was received; the login gate enforces the rest server-side.
        // ✅ SECURITY FIX (audit run-3, register-success-clears-own-rate-bucket):
        // clearing the register bucket on success voided the 10/15min cap —
        // a scripted client sustained mass account creation (each minting an
        // admin fan-out + owner alert email). The per-account login throttle
        // pattern does not apply here: registration success must KEEP counting.
        const userId = await insertRegistrationUser(
          input.username,
          passwordHash,
          input.name || input.username,
          safeEmail,
          initialApprovalFields,
        );

        const responseData: AuthResponse = {
          user: { id: userId, username: input.username, name: input.name || input.username },
          // ✅ OWNER SWITCH: with the gate OFF the account is already approved —
          // the register page tells the user they can sign in right away.
          pendingApproval: gateCfg.enabled,
        };

        // ── Send email verification if user registered with an email ────────
        // This is non-blocking — if email sending fails, registration still
        // succeeds. The user can request a new verification link from their
        // profile page. We just log the failure for the operator.
        if (safeEmail) {
          await sendVerificationEmailIfEligible(userId, safeEmail, ctx.req.headers);
        }

        // ── Referral attribution + reward coupons ───────────────────────────
        // MUST NOT block registration: any referral failure only costs the
        // reward, never the account.
        if (input.refCode?.trim()) {
          await applyReferralBestEffort(input.refCode, userId);
        }

        // ── Educational drip: welcome email is DEFERRED to approval time ────
        // (the account cannot sign in yet — the drip lands when the owner
        // approves, see admin-users approveUser).

        logger.info(gateCfg.enabled ? "Registration successful — pending admin approval" : "Registration successful — gate open, account approved directly", { userId, username: input.username, email: maskEmail(safeEmail) });

        // ── ADMIN APPROVAL GATE: alert the owner (best-effort) ──────────────
        // In-app admin stream (toast + chime on the owner's open clients)
        // + the approval email with signed accept/reject links. Never blocks
        // the registration response.
        // ✅ OWNER SWITCH: with the gate OFF there is nothing to approve — a
        // "join request" alert would be a lie. Direct-entry registrations log
        // quietly instead.
        if (gateCfg.enabled) {
          void notifyAdminsOfRegistration({
            userId,
            username: input.username,
            name: input.name || input.username,
            email: safeEmail,
            frontendUrl: env.FRONTEND_URL,
          }).catch((notifyErr) => {
            logger.warn("[Auth] admin approval notification failed (best-effort)", {
              userId,
              error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
            });
          });
        }

        return responseData;
      } catch (err) {

        if (err instanceof TRPCError) throw err;
        logger.error("[Auth] Unexpected registration error", { error: err instanceof Error ? err.message : String(err) });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "An unexpected error occurred during registration. Please try again.",
        });
      }
    }),

  login: publicQuery
    .use(authRateLimit('login'))
    .input(
      z.object({
        username: z.string().min(1),
        password: z.string().min(1),
        // "Remember me" flag — when true (default), the auth cookie gets a
        // 30-day maxAge. When false, no maxAge is set so the cookie becomes
        // a session cookie that's deleted when the browser closes.
        remember: z.boolean().optional().default(true),
        // ✅ SECURITY FIX (audit run-1): second factor for users with 2FA enabled.
        // Accepts both the 6-digit TOTP and the 8-hex backup codes the system issues.
        totpCode: z.string().min(6).max(8).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // ✅ RATE-LIMIT DEDUPE (review 2026-12-02): the authRateLimit('login')
      // middleware on this procedure already consumed the same bucket with the
      // same friendly 429 — the in-handler call made every attempt cost 2 of
      // the 10 documented points. Middleware-only now (covers invalid-input
      // requests too, which never reach this body).
      // ✅ Sonar S3735 (cfskill run-3): the dead `void ip;` statement is gone —
      // the IP is simply no longer derived here.

      const db = getDb();

      // ✅ SECURITY FIX (pre-launch audit run-2): per-account throttle — see
      // recordAccountLoginFailure above. Runs BEFORE the lookup so a throttled
      // account burns zero DB/bcrypt work.
      if (isAccountLoginThrottled(input.username)) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Too many failed attempts. Please try again later.",
        });
      }

      let user: (typeof users.$inferSelect) | undefined;
      try {
        const results = await db
          .select()
          .from(users)
          .where(eq(users.username, input.username))
          .limit(1);
        user = results[0];
      } catch (err) {
        logger.error("[Auth] DB error during login lookup", { error: (err as Error).message });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not verify credentials. Please try again.",
        });
      }

      // ✅ SECURITY FIX: To equalise response timing and prevent username
      // enumeration, we run bcrypt against a *real* hash even when the user
      // does not exist. The hash is generated lazily for a random nonce at
      // first use (see getDummyHash above) so that no real password hash is
      // ever disclosed in source code (SonarCloud S8215).
      const dummyHash = await getDummyHash();
      let valid = false;
      try {
        // ✅ SECURITY FIX (security-audit 2026-11-30, google-only-account-500):
        // Google-only rows carry passwordHash = NULL, and bcryptjs rejects an
        // empty hash — which used to surface as HTTP 500: a distinct,
        // delay-free, unthrottled answer that (a) confirmed the username
        // exists AND has no local password and (b) skipped
        // recordAccountLoginFailure below. Treat NULL exactly like a missing
        // user: run the dummy-hash path and land in the same uniform 401 +
        // per-account throttle as every other credential failure.
        valid = user?.passwordHash
          ? await verifyPassword(input.password, user.passwordHash)
          : await verifyPassword(input.password, dummyHash).then(() => false);
      } catch (err) {
        logger.error("[Auth] Password verification error", { error: (err as Error).message });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not verify password. Please try again.",
        });
      }

      if (!user || !valid) {
        recordAccountLoginFailure(input.username);
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Invalid username or password",
        });
      }

      // ✅ SECURITY FIX (audit run-1): ENFORCE THE ENROLLED SECOND FACTOR —
      // see assertSecondFactorOk for the full rationale.
      await assertSecondFactorOk(user, input.totpCode, input.username);

      // ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): correct
      // credentials are NOT enough — the owner must have approved the
      // account. Placed AFTER credential + 2FA verification so the gate
      // reveals nothing to an attacker who does not already hold the
      // credentials, and BEFORE any session issuance. Distinct stable
      // message sentinels let the login page render the respectful
      // "under review" / "rejected" panels in the user's language —
      // while this response deliberately issues NO token and NO cookies.
      // A pending user retrying does NOT burn the per-account failure
      // throttle (this is not a credential failure).
      // ✅ OWNER SWITCH (2026-12-01): the gate verdict runs in the LIVE mode —
      // when the owner switched the gate OFF, pending accounts sign in
      // directly (rejected accounts stay blocked). The config read is
      // cache-backed and fails closed (gate ON) on any error.
      const gateMode: ApprovalGateMode = (await getApprovalGateConfig()).enabled ? "approval_required" : "open";
      const gate = approvalGateVerdict(user, gateMode);
      if (!gate.allowed) {
        logger.info("[Auth] login blocked by approval gate", { userId: user.id, gate: gate.gate });
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: gate.gate === "pending" ? "APPROVAL_PENDING" : "APPROVAL_REJECTED",
        });
      }

      // ✅ ROOT-CURE (2026-11-14, "Remember this device still asks for login"):
      // tokenVersion is a REVOCATION counter, not a session counter. Bumping it
      // on every ordinary login (the old "Single Device Policy") invalidated
      // every OTHER device's remembered session: a user signing in on the phone
      // force-logged-out the laptop and vice versa — and each forced re-login
      // bumped the counter again, cascading "why does it ask me to log in?!"
      // on devices the user never logged out of. The remembered-device promise
      // now wins: a fresh login NO LONGER revokes existing sessions.
      // Revocation semantics are UNCHANGED — every REAL revocation event still
      // bumps the counter and is honored by the auth boundary on its very next
      // request: logout (below), password change (updateProfile section),
      // password reset (lib/email.ts), admin/session revoke (sessions-router).
      await db
        .update(users)
        .set({
          lastSignInAt: new Date(),
        })
        .where(eq(users.id, user.id));

      const token = await createToken({
        userId: user.id,
        username: user.username,
        role: user.role,
        tokenVersion: user.tokenVersion,
      });

      // ✅ Clear rate limit on success
      const loginIp = getClientIpFromHeaders(ctx.req.headers);
      // clearRateLimit() is synchronous; no `await` needed (SonarCloud S4123).
      clearRateLimit(loginIp, "login");
      clearAccountLoginFailures(input.username);

      // ✅ SECURITY FIX: Set JWT in httpOnly cookie instead of returning only in body
      const remember = input.remember !== false; // default true
      const authCookie = serializeAuthCookie(ctx.req.headers, token, remember);
      const flagCookie = serializeAuthFlagCookie(ctx.req.headers, remember);
      ctx.resHeaders.append("set-cookie", authCookie);
      ctx.resHeaders.append("set-cookie", flagCookie);

       // ✅ SECURITY FIX: Only return token in body for Capacitor/mobile apps
       const isMobile = isNativeTokenRequest(ctx.req);
       const loginData: AuthResponse = {
         user: {
           id: user.id,
           username: user.username,
           name: user.name,
           email: user.email,
           role: user.role,
           avatar: user.avatar,
         },
       };
       if (isMobile) {
         loginData.token = token;
       }

      return loginData;
    }),

   // ✅ SECURITY FIX (audit run-2): .output(AuthMeOutput) — the runtime leak
   // fix. ctx.user itself is now a curated 7-field projection (see context.ts
   // SafeUser), and .output() strips anything unlisted at serialization time;
   // totpSecret/totpBackupCodes/OTP-token hashes/deviceFingerprint never leave
   // the server. The flag-cookie self-heal is preserved untouched.
   me: authedQuery.output(AuthMeOutput).query(({ ctx }) => {
    // ✅ ROOT-CURE (remember-device, 2026-11-14): keep the JS-readable flag
    // cookie in sync with the live session on EVERY successful auth.me. The
    // client gates auth.me on this flag; if the flag ever dies while the
    // HttpOnly session cookie lives (privacy tooling, a past false-401, cookie
    // eviction quirks), the app used to show the login page forever with a
    // perfectly valid session sitting in the browser and no way to recover.
    // Re-setting it here makes the flag self-healing: one successful auth.me
    // (including the client's one-time zombie probe) restores it for 30 more
    // days, so the session gate and the real session can never drift apart.
    ctx.resHeaders.append("set-cookie", serializeAuthFlagCookie(ctx.req.headers));
    return ctx.user;
  }),

  // ✅ SEO/BEST-PRACTICES (2026-11-20): console-silent session oracle.
  // The remember-device boot probe used to call auth.me (an AUTHED procedure)
  // for every fresh guest, and the browser logs every 4xx network response to
  // the DevTools console — one unavoidable "Failed to load resource: 401"
  // error per fresh visit that permanently capped Lighthouse Best Practices.
  // sessionProbe is a PUBLIC procedure that ALWAYS answers 200 with whether
  // the ambient cookie resolves to a live user — identical oracle semantics
  // (hidden-session detection, one roundtrip, same probe marks) with zero
  // console noise. auth.me stays the single source of truth for the user
  // object; this only decides WHETHER to fetch it.
  sessionProbe: publicQuery.query(({ ctx }) => {
    return { authenticated: !!ctx.user };
  }),

  updateProfile: authedQuery
    .input(
      z.object({
        name: z.string().min(1).max(255).optional(),
        email: z.email().optional(),
        preferredLanguage: z.enum(["en", "ar"]).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      // ✅ SECURITY FIX: Email change requires verification — prevents account hijacking
      // Instead of changing the email directly, we store a pending email and send a
      // verification link. The email is only updated after the user clicks the link.
      if (input.email) {
        const emailResult = await changeEmailWithVerification(
          db,
          ctx.user.id,
          ctx.user.email,
          ctx.user.role === "admin",
          ctx.req.headers,
          { email: input.email, name: input.name, preferredLanguage: input.preferredLanguage },
        );
        if (emailResult) return emailResult;
      }

      await db
        .update(users)
        .set({
          ...(input.name !== undefined && { name: input.name }),
          ...(input.preferredLanguage !== undefined && { preferredLanguage: input.preferredLanguage }),
          updatedAt: new Date(),
        })
        .where(eq(users.id, ctx.user.id));

      // ✅ CACHE CONSISTENCY (review 2026-12-02): name/language changes must
      // evict the 30s SafeUser auth cache — the avatar path (line ~841) already
      // did; without this the old name/language lingered up to 30s in
      // ctx.user and every auth.me read.
      evictUserAuthCache(ctx.user.id);

      // ✅ ROOT FIX: normalized response shape on every branch so the UI can
      // branch truthfully (emailVerificationRequired) without type unions.
      return { success: true, emailVerificationRequired: false, message: "Profile updated." };
    }),

  // ─── AVATAR (owner request 2026-11-26) ───
  // Profile photo self-service: the user's dashboard avatar box (initials
  // fallback) becomes an uploadable picture. The HF Space disk is EPHEMERAL
  // (rebuilt on every deploy), so the photo is stored in the users.avatar
  // column itself as a small base64 data URL — the client resizes/crops to a
  // 256px JPEG before it ever leaves the browser, and the column was widened
  // TEXT→MEDIUMTEXT by migration v20. Google OAuth pictures (http URLs) ride
  // the same column; both forms render as plain <img src>.
  updateAvatar: authedQuery
    .input(
      z.object({
        // null = remove the photo (falls back to the initials box)
        avatar: z.string().nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ip = getClientIpFromHeaders(ctx.req.headers);
      await checkRateLimit(ip, "avatarUpdate");

      const db = getDb();
      let value: string | null = null;

      if (input.avatar !== null) {
        // Strict shape validation: ONLY png/jpeg/webp data URLs. SVG is
        // rejected outright (script-bearing markup must never reach an <img>
        // field), and http(s) URLs are rejected here too — remote-image
        // writes stay the exclusive right of the Google OAuth callback.
        const MAX_AVATAR_CHARS = 400_000; // ~300KB binary after base64 expansion
        const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(input.avatar);
        if (!match) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "صورة غير مدعومة — استخدم صورة PNG أو JPG أو WEBP",
          });
        }
        if (input.avatar.length > MAX_AVATAR_CHARS) {
          throw new TRPCError({
            code: "PAYLOAD_TOO_LARGE",
            message: "حجم الصورة كبير جداً — الحد الأقصى 300KB بعد الضغط",
          });
        }
        value = input.avatar;
      }

      await db
        .update(users)
        .set({ avatar: value, updatedAt: new Date() })
        .where(eq(users.id, ctx.user.id));

      // The 30s SafeUser cache must not serve the old photo.
      evictUserAuthCache(ctx.user.id);

      logger.info("[Auth] avatar updated", { userId: ctx.user.id, removed: value === null });
      return { success: true, avatar: value };
    }),

  changePassword: authedQuery
    .input(
      z.object({
        currentPassword: z.string().min(1),
        newPassword: z.string()
          .min(8, "Password must be at least 8 characters")
          .max(100)
          .regex(
            /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
            "Password must contain at least one uppercase letter, one lowercase letter, and one number"
          ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [user] = await db
        .select({ passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, ctx.user.id))
        .limit(1);

      // ✅ ROBUSTNESS (review 2026-12-02): the row can vanish between auth
      // and this read (account deletion race) — user.passwordHash then threw
      // "Cannot read properties of undefined" → tRPC 500 instead of a clean 401.
      if (!user) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Account not found" });
      }
      const valid = await verifyPassword(input.currentPassword, user.passwordHash ?? "");
      if (!valid) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Current password is incorrect" });
      }

      const newHash = await hashPassword(input.newPassword);
      // ✅ SECURITY FIX: Increment tokenVersion on password change — invalidates all existing tokens
      await db
        .update(users)
        .set({
          passwordHash: newHash,
          tokenVersion: sql`${users.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, ctx.user.id));
      // ✅ SECURITY FIX (pre-launch audit run-2): drop the 30s cache window.
      evictUserAuthCache(ctx.user.id);

      return { success: true };
    }),

  // ═══════════════════════════════════════════════════════════
  // ✅ CRITICAL FIX: Password Reset Flow
  // Previously, users who forgot their password were permanently locked out!
  // ═══════════════════════════════════════════════════════════

  // Step 1: Request password reset (sends email with reset link)
  forgotPassword: publicQuery
    .use(authRateLimit('forgotPassword'))
    .input(z.object({ email: z.email() }))
    .mutation(async ({ ctx, input }) => {
      // ✅ FIXED: Use dedicated rate limit for forgotPassword (not shared with register)
      // ✅ RATE-LIMIT DEDUPE (review 2026-12-02): authRateLimit('forgotPassword')
      // middleware is the single enforcement point (the duplicate in-handler
      // call halved the documented bucket).
      const result = await initiatePasswordReset(input.email, ctx.req.headers);
      return result;
    }),

  // Step 2: Complete password reset (verify token OR 6-digit code + set new password)
  resetPassword: publicQuery
    .use(authRateLimit('resetPassword'))
    .input(z.object({
      userId: z.number().int().positive().optional(),
      email: z.email().optional(),
      token: z.string().min(1).optional(),
      code: z.string().regex(/^\d{6}$/, "Verification code must be 6 digits").optional(),
      newPassword: z.string()
          .min(8, "Password must be at least 8 characters")
          .max(100)
          .regex(
            /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
            "Password must contain at least one uppercase letter, one lowercase letter, and one number"
          ),
    }).refine((v) => v.userId !== undefined || v.email !== undefined, {
      message: "userId or email is required",
    }).refine((v) => v.token !== undefined || v.code !== undefined, {
      message: "token or code is required",
    }))
    .mutation(async ({ input }) => {
      // ✅ FIXED: Add rate limiting to resetPassword to prevent brute-force
      // ✅ RATE-LIMIT DEDUPE (review 2026-12-02): authRateLimit('resetPassword')
      // middleware is the single enforcement point (duplicate halved the bucket).

      // Resolve the target user: code-entry flow sends the email address
      // (the user never sees their numeric id); link flow sends the uid.
      let resolvedUserId: number;
      if (input.userId !== undefined) {
        resolvedUserId = input.userId;
      } else if (input.email) {
        const [row] = await getDb()
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, input.email.toLowerCase()))
          .limit(1);
        if (!row) {
          // Same generic message as an invalid token — no email enumeration.
          throw new TRPCError({ code: "BAD_REQUEST", message: "This reset link is invalid or has expired" });
        }
        resolvedUserId = row.id;
      } else {
        // Unreachable (input refine guarantees userId or email) — TS-safe guard.
        throw new TRPCError({ code: "BAD_REQUEST", message: "This reset link is invalid or has expired" });
      }

      const result = await completePasswordReset(
        resolvedUserId,
        input.code ?? input.token!,
        input.newPassword,
      );

      if (!result.success) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.message });
      }

      return result;
    }),


  // GDPR Data Export — allows users to download all their personal data
  exportUserData: authedQuery.mutation(async ({ ctx }) => {
    const db = getDb();
    const userId = ctx.user.id;

    // Collect all user-related data from every table
    // PERF: all six reads are keyed by userId and mutually independent —
    // run them in parallel (GDPR-style export path).
    const [[userData], userEnrollments, userProgress, userPayments, userCertificates, userTickets] = await Promise.all([
      db
        .select({ id: users.id, username: users.username, name: users.name, email: users.email, role: users.role, preferredLanguage: users.preferredLanguage, createdAt: users.createdAt, lastSignInAt: users.lastSignInAt })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
      db.select().from(enrollments).where(eq(enrollments.userId, userId)),
      db.select().from(lessonProgress).where(eq(lessonProgress.userId, userId)),
      db.select({ id: payments.id, courseId: payments.courseId, amount: payments.amount, currency: payments.currency, paymentMethod: payments.paymentMethod, status: payments.status, createdAt: payments.createdAt, paidAt: payments.paidAt }).from(payments).where(eq(payments.userId, userId)),
      db.select().from(certificates).where(eq(certificates.userId, userId)),
      db.select({ id: supportTickets.id, subject: supportTickets.subject, category: supportTickets.category, status: supportTickets.status, createdAt: supportTickets.createdAt }).from(supportTickets).where(eq(supportTickets.userId, userId)),
    ]);

    return {
      exportedAt: new Date().toISOString(),
      user: userData,
      enrollments: userEnrollments,
      lessonProgress: userProgress,
      payments: userPayments,
      certificates: userCertificates,
      supportTickets: userTickets,
    };
  }),

  // ✅ SECURITY FIX: Logout mutation — clears httpOnly auth cookie properly
  // Uses clearAuthCookies() which returns an array so each Set-Cookie is sent separately (RFC 7230)
  logout: authedQuery.mutation(async ({ ctx }) => {
    // ✅ SECURITY FIX (audit run-1): server-side invalidation. Clearing the
    // cookie alone left the JWT fully valid until its 7-day expiry (and
    // self-renewing) — logout must mutate the state the auth boundary checks.
    await getDb()
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
      .where(eq(users.id, ctx.user.id));
    // ✅ SECURITY FIX (pre-launch audit run-2): drop the 30s cache window.
    evictUserAuthCache(ctx.user.id);
    const clearedCookies = clearAuthCookies(ctx.req.headers);
    for (const c of clearedCookies) {
      ctx.resHeaders.append("set-cookie", c);
    }
    return { success: true };
  }),

  // ═══════════════════════════════════════════════════════════════════════
  // ✅ Email Verification Flow
  // Backend functions existed in email.ts but were dead code — no endpoints
  // ═══════════════════════════════════════════════════════════════════════

  // Step 1: Authenticated user requests a verification email
  sendVerificationEmail: authedQuery.mutation(async ({ ctx }) => {
    const ip = getClientIpFromHeaders(ctx.req.headers);
    await checkRateLimit(ip, "sendVerification");

    const result = await initiateEmailVerification(ctx.user.id, undefined, ctx.req.headers);
    // 🩺 OWNER DIAGNOSTIC (2026-11-16): the owner reported "the verification
    // email never arrives" while the provider was silently refusing every
    // send. For ADMINS ONLY, augment the failure with the exact provider
    // reason so the root cause is visible in the owner's own UI. Regular
    // users get a CLEANED result — no message augmentation AND no
    // diagnostics fields (zero operational intel leaves the server).
    if (!result.success) {
      if (ctx.user.role === "admin") {
        return { ...result, message: augmentAdminEmailMessage(result.message, result.providerReason) };
      }
      // CLEANED result — the two diagnostics fields are dropped, only the
      // truthy verdict + message travel to non-admin clients.
      return { success: result.success, message: result.message };
    }
    return result;
  }),

  // 🩺 OWNER TOOL: one-click live probe of the email provider (Resend).
  // Sends a real email to the admin's own address and returns the raw
  // delivery verdict — key configured? from address? ok? exact reason?
  // Answers "why do emails never arrive" from the owner's own UI without
  // any server-log access.
  sendEmailSelfTest: authedQuery.mutation(async ({ ctx }) => {
    if (ctx.user.role !== "admin") {
      throw new TRPCError({ code: "FORBIDDEN", message: "Admin only" });
    }
    const ip = getClientIpFromHeaders(ctx.req.headers);
    await checkRateLimit(ip, "sendVerification");

    const configured = !!env.RESEND_API_KEY;
    const fromEmail = env.RESEND_FROM_EMAIL;
    const to = ctx.user.email;
    if (!to) {
      return {
        ok: false,
        configured,
        fromEmail,
        to: null,
        needsDomainVerification: false,
        reason: "This admin account has no email address to send the self-test to.",
      };
    }
    const result = await sendEmailWithDiagnostics({
      to,
      subject: "Email Delivery Self-Test — Ahmed Elbaz Platform",
      html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;"><h2 style="color: #06b6d4;">Email delivery self-test</h2><p>If you received this email, the platform's email provider is delivering successfully.</p><p style="color:#64748b;font-size:12px;">Triggered from the admin profile at ${new Date().toISOString()}.</p></div>`,
      text: `Email delivery self-test — if you received this, the provider is delivering. (${new Date().toISOString()})`,
    });
    return {
      ok: result.ok,
      configured,
      fromEmail,
      to: maskEmail(to),
      needsDomainVerification: result.needsDomainVerification ?? false,
      reason: result.reason ?? null,
    };
  }),

  // Step 2: Anyone with a valid token OR 6-digit code completes verification
  // (from the email link, or typed into the profile / forgot-password UI)
  // ✅ FIX: Added rate limiting to prevent brute-force attacks
  verifyEmail: publicQuery
    .use(authRateLimit('verifyEmail'))
    .input(z.object({
      userId: z.number().int().positive(),
      token: z.string().min(1).optional(),
      code: z.string().regex(/^\d{6}$/, "Verification code must be 6 digits").optional(),
    }).refine((v) => v.token !== undefined || v.code !== undefined, {
      message: "token or code is required",
    }))
    .mutation(async ({ input }) => {
      // ✅ SECURITY FIX: Rate limit to prevent brute-force token guessing
      // ✅ RATE-LIMIT DEDUPE (review 2026-12-02): authRateLimit('verifyEmail')
      // middleware is the single enforcement point (duplicate halved the bucket).
      const result = await completeEmailVerification(input.userId, input.code ?? input.token!);

      if (!result.success) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.message });
      }

      return result;
    }),
});
