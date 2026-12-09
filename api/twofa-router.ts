import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { users } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { evictUserAuthCache } from "./context";
import {
  decryptTotpSecretAtRest,
  encryptTotpSecretAtRest,
} from "./lib/byok-crypto";
import { getClientIpFromHeaders } from "./lib/client-ip";
import { env } from "./lib/env";
import { rateLimitPerWindow } from "./lib/rate-limiter";
import { authMutation, authQuery, createRouter } from "./middleware";
import { getDb } from "./queries/connection";

const BASE32_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// ✅ SECURITY FIX (audit run-4, fp U4-totp-seed-plaintext-at-rest): TOTP seeds
// are password-equivalent second-factor material and used to rest as plaintext
// in users.totpSecret while BYOK keys in the same database are AES-256-GCM
// ciphertext. Seeds now persist under the dedicated "totp-v1" derivation
// domain (independent key from the BYOK domain), decrypted only in memory for
// verification. Legacy plaintext rows (no "v1." wire prefix) keep working via
// the decryptor's legacy fallback until the v24 boot migration re-encrypts
// them; a prefixed-but-undecryptable value denies verification (fail-closed —
// a tampered row can never silently DISABLE 2FA). Shared helpers live in
// byok-crypto (encryptTotpSecretAtRest / decryptTotpSecretAtRest).

function encryptTotpSecret(plaintext: string): string {
  return encryptTotpSecretAtRest(plaintext);
}

function decryptStoredTotpSecret(stored: string | null | undefined): string | null {
  return decryptTotpSecretAtRest(stored);
}

/** Verify a TOTP code against the STORED column value, decrypting first.
 * Fail-closed: null/undecryptable ⇒ false (never skips 2FA). */
function verifyStoredTotp(stored: string | null | undefined, code: string): boolean {
  if (!stored) return false;
  const plain = decryptStoredTotpSecret(stored);
  return plain !== null && verifyTotp(plain, code);
}

function generateSecret(): string {
  let secret = "";
  const bytes = randomBytes(20);
  for (let i = 0; i < 20; i++) {
    secret += BASE32_CHARS[bytes[i] & 31];
  }
  return secret;
}

function generateBackupCodes(count: number = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    // ✅ SECURITY FIX (audit run-4, hardening U4-H1): 32-bit codes → 64-bit.
    // Guessing is still throttled online, but 64 bits removes the dependence
    // on rate-limit quality entirely. Schema max widths widened to match.
    codes.push(randomBytes(8).toString("hex").toUpperCase());
  }
  return codes;
}

function base32Decode(base32: string): Buffer {
  const cleaned = base32.toUpperCase().replaceAll("=", "").replaceAll(/[^A-Z2-7]/g, "");
  let bits = "";
  for (const char of cleaned) {
    const val = BASE32_CHARS.indexOf(char);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(Number.parseInt(bits.substring(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(secret: string, timeStep: number): string {
  const key = base32Decode(secret);
  const timeBuffer = Buffer.alloc(8);
  timeBuffer.writeBigUInt64BE(BigInt(timeStep), 0);
  const hmac = createHmac("sha1", key).update(timeBuffer).digest();
  const offset = (hmac.at(-1) ?? 0) & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (code % 1000000).toString().padStart(6, "0");
}

// ✅ SECURITY FIX (audit run-1): exported so local-auth-router can enforce the
// enrolled second factor at the login boundary (previously 2FA was enrollable
// but never checked at login — password alone issued a full session).
// ✅ AUDIT RUN-2 FIX: constant-time comparison (the 6-char string compare
// with '===' was a timing side-channel on the last matching byte).
export function verifyTotp(secret: string, token: string, window: number = 1): boolean {
  const timeStep = Math.floor(Date.now() / 30000);
  const cleanToken = token.replaceAll(/\s/g, "");
  if (cleanToken.length !== 6) return false;
  for (let i = -window; i <= window; i++) {
    const generated = generateTotpCode(secret, timeStep + i);
    try {
      if (timingSafeEqual(Buffer.from(generated), Buffer.from(cleanToken))) return true;
    } catch {
      return false; // unequal lengths — cannot match
    }
  }
  return false;
}

/**
 * ✅ AUDIT RUN-2 FIX (second-factor takeover): proof of the CURRENT factor is
 * required before any factor-mutating operation on an enrolled account
 * (setup-on-enabled, regenerateBackupCodes). Accepts a valid TOTP code OR a
 * backup code — a backup code used as proof is CONSUMED atomically via a
 * conditional UPDATE (JSON_CONTAINS predicate), so two concurrent
 * redemptions cannot both succeed and a stolen session alone proves nothing.
 */
/**
 * Parse stored 2FA backup code hashes.
 * Handles both proper JSON arrays written directly to Drizzle's `json()`
 * column AND legacy rows that were previously double-encoded via JSON.stringify().
 */
export function parseBackupCodes(raw: unknown): string[] {
  let value: unknown = raw;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/**
 * Atomically verify & consume a single-use 2FA backup code.
 * Uses conditional SQL JSON operations for native JSON arrays, and optimistic
 * compare-and-swap (plus automatic upgrade to native JSON array) for legacy
 * double-encoded rows so active users never lose access.
 */
export async function consumeBackupCodeRecord(
  userId: number,
  raw: unknown,
  code: string,
  extraSet?: { totpEnabled?: boolean },
): Promise<{ matched: boolean; remaining: number }> {
  if (!code) return { matched: false, remaining: 0 };
  const codes = parseBackupCodes(raw);
  const tokenHash = hashToken(code);
  const idx = codes.indexOf(tokenHash);
  if (idx === -1) return { matched: false, remaining: codes.length };

  if (Array.isArray(raw)) {
    const nextBackupExpr = sql`JSON_REMOVE(${users.totpBackupCodes}, JSON_UNQUOTE(JSON_SEARCH(${users.totpBackupCodes}, 'one', ${tokenHash})))`;
    const arraySet = extraSet ? { ...extraSet, totpBackupCodes: nextBackupExpr } : { totpBackupCodes: nextBackupExpr };
    const result = await getDb()
      .update(users)
      .set(arraySet)
      .where(and(eq(users.id, userId), sql`JSON_CONTAINS(${users.totpBackupCodes}, ${JSON.stringify(tokenHash)})`));
    const affected = Array.isArray(result) ? (result[0]?.affectedRows ?? 0) : 0;
    return affected > 0
      ? { matched: true, remaining: Math.max(0, codes.length - 1) }
      : { matched: false, remaining: Math.max(0, codes.length - 1) };
  }

  // Legacy scalar string row: atomically CAS against current raw string and upgrade to native JSON array
  const nextCodes = codes.filter((_, i) => i !== idx);
  const legacySet = extraSet ? { ...extraSet, totpBackupCodes: nextCodes } : { totpBackupCodes: nextCodes };
  const result = await getDb()
    .update(users)
    .set(legacySet)
    .where(and(eq(users.id, userId), sql`${users.totpBackupCodes} = CAST(${JSON.stringify(raw)} AS JSON)`));
  const affected = Array.isArray(result) ? (result[0]?.affectedRows ?? 0) : 0;
  return affected > 0
    ? { matched: true, remaining: nextCodes.length }
    : { matched: false, remaining: codes.length };
}

async function enforceTwoFaRateLimit(
  headers: Headers | Record<string, string | string[] | undefined> | undefined,
  userId: number,
  scope: string,
): Promise<void> {
  const ip = headers ? getClientIpFromHeaders(headers as Headers) : "unknown";
  try {
    await rateLimitPerWindow(`twofa-${scope}`, `${userId}:${ip}`, 10, 900);
    // ✅ SECURITY FIX (audit run-4, hardening U4-H2): the userId:ip bucket is
    // defeated by IP rotation for an attacker holding a stolen session. This
    // per-account bucket (no IP component) bounds total attempts regardless
    // of source address.
    await rateLimitPerWindow(`twofa-${scope}-user`, String(userId), 20, 900);
  } catch {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "محاولات كثيرة للمصادقة الثنائية. يرجى الانتظار قليلاً ثم المحاولة مرة أخرى.",
    });
  }
}

async function assertCurrentFactorProof(
  userId: number,
  totpSecret: string,
  backupCodesRaw: unknown,
  code: string,
): Promise<void> {
  if (verifyTotp(totpSecret, code)) return;

  const codes = parseBackupCodes(backupCodesRaw);
  const tokenHash = hashToken(code);
  if (!codes.includes(tokenHash)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "رمز المصادقة الحالي غير صحيح" });
  }
  const { matched } = await consumeBackupCodeRecord(userId, backupCodesRaw, code);
  if (!matched) {
    throw new TRPCError({ code: "FORBIDDEN", message: "رمز الاسترداد مستخدم بالفعل" });
  }
}

// 🔒 SECURITY FIX (Task ID 3): Use APP_SECRET (or a dedicated WATERMARK_SECRET) as the
// HMAC key for hashing 2FA backup codes. Previously this was a hardcoded string
// "elbaz-2fa-backup" — anyone with repo access could forge backup codes.
// We derive a 32-byte key from APP_SECRET so the hash is bound to the deployment.
function getBackupCodeHmacKey(): string {
  const base = env.APP_SECRET || env.WATERMARK_SECRET || "";
  if (!base) {
    // In dev with no APP_SECRET, fall back to a clearly-marked dev key.
    // env.ts would have already thrown in production if APP_SECRET was missing.
    return "dev-only-2fa-backup-key-not-for-production-use-32chars";
  }
  // Stretch with HKDF-like derivation (SHA-256 of "2fa-backup" || APP_SECRET)
  // to domain-separate from JWT signing (which also uses APP_SECRET directly).
  return createHmac("sha256", base).update("elbaz-2fa-backup-codes-v1").digest("hex");
}

export function hashToken(token: string): string {
  return createHmac("sha256", getBackupCodeHmacKey()).update(token.toLowerCase()).digest("hex").substring(0, 32);
}

export const twoFaRouter = createRouter({
  setup: authMutation
    .input(z.object({ currentCode: z.string().min(6).max(16).optional() }))
    .mutation(async ({ ctx, input }) => {
    await enforceTwoFaRateLimit(ctx.req?.headers, ctx.user.id, "setup");
    const db = getDb();
    // ✅ AUDIT RUN-2 FIX (second-factor takeover): re-enrolling on an
    // ALREADY-ENABLED account now requires proof of the CURRENT factor — a
    // bare stolen session can no longer silently replace the enrolled secret
    // and mint 8 fresh backup codes. First-time enrollment stays friction-free.
    const [current] = await db
      .select({ totpSecret: users.totpSecret, totpEnabled: users.totpEnabled, totpBackupCodes: users.totpBackupCodes })
      .from(users)
      .where(eq(users.id, ctx.user.id))
      .limit(1);
    if (current?.totpEnabled && current.totpSecret) {
      if (!input.currentCode) {
        throw new TRPCError({ code: "FORBIDDEN", message: "أدخل رمز المصادقة الحالي لإعادة تعيين المصادقة الثنائية" });
      }
      const currentPlain = decryptStoredTotpSecret(current.totpSecret);
      if (currentPlain === null) {
        // Stored seed unreadable (tampered ciphertext) — fail closed.
        throw new TRPCError({ code: "FORBIDDEN", message: "رمز المصادقة الحالي غير صحيح" });
      }
      await assertCurrentFactorProof(ctx.user.id, currentPlain, current.totpBackupCodes, input.currentCode);
    }

    const secret = generateSecret();
    const backupCodes = generateBackupCodes();
    const backupCodesHashed = backupCodes.map((code) => hashToken(code));

    await db
      .update(users)
      .set({
        // ✅ SECURITY FIX (audit run-4): seed stored encrypted at rest ("totp-v1"
        // domain); the plain value is returned exactly once for enrollment.
        totpSecret: encryptTotpSecret(secret),
        // Pass native array directly: Drizzle's MySqlJson column handles JSON.stringify once.
        totpBackupCodes: backupCodesHashed,
      })
      .where(eq(users.id, ctx.user.id));

    const otpauthUrl = `otpauth://totp/Elbaz%20Platform:${encodeURIComponent(ctx.user.username)}?secret=${secret}&issuer=Elbaz%20Platform&digits=6&period=30`;

    return { secret, otpauthUrl, backupCodes };
  }),

  verify: authMutation
    // ✅ SECURITY FIX (audit run-1): accept the 8-hex backup codes this system
    // itself issues (previously z.string().length(6) made them unredeemable).
    .input(z.object({ token: z.string().min(6).max(16) }))
    .mutation(async ({ ctx, input }) => {
      await enforceTwoFaRateLimit(ctx.req?.headers, ctx.user.id, "verify");
      const db = getDb();
      const [user] = await db
        .select({ totpSecret: users.totpSecret, totpBackupCodes: users.totpBackupCodes })
        .from(users)
        .where(eq(users.id, ctx.user.id))
        .limit(1);

      if (!user?.totpSecret) throw new TRPCError({ code: "BAD_REQUEST", message: "2FA not set up" });

      if (verifyStoredTotp(user.totpSecret, input.token)) {
        await db.update(users).set({ totpEnabled: true }).where(eq(users.id, ctx.user.id));
        return { success: true };
      }

      const consumed = await consumeBackupCodeRecord(ctx.user.id, user.totpBackupCodes, input.token, {
        totpEnabled: true,
      });
      if (consumed.matched) {
        return { success: true, usedBackup: true, remaining: consumed.remaining };
      }

      throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid 2FA code" });
    }),

  disable: authMutation
    .input(z.object({ token: z.string().min(6).max(16) }))
    .mutation(async ({ ctx, input }) => {
      await enforceTwoFaRateLimit(ctx.req?.headers, ctx.user.id, "disable");
      const db = getDb();
      const [user] = await db
        .select({ totpSecret: users.totpSecret })
        .from(users)
        .where(eq(users.id, ctx.user.id))
        .limit(1);

      if (!user?.totpSecret) throw new TRPCError({ code: "BAD_REQUEST", message: "2FA not set up" });
      if (!verifyStoredTotp(user.totpSecret, input.token)) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid 2FA code" });

      await db
        .update(users)
        .set({
          totpSecret: null,
          totpEnabled: false,
          totpBackupCodes: null,
          tokenVersion: sql`${users.tokenVersion} + 1`,
        })
        .where(eq(users.id, ctx.user.id));
      evictUserAuthCache(ctx.user.id);

      return { success: true };
    }),

  status: authQuery.query(async ({ ctx }) => {
    const db = getDb();
    const [user] = await db
      .select({ totpEnabled: users.totpEnabled })
      .from(users)
      .where(eq(users.id, ctx.user.id))
      .limit(1);
    return { enabled: user?.totpEnabled ?? false };
  }),

  regenerateBackupCodes: authMutation
    .input(z.object({ currentCode: z.string().min(6).max(16) }))
    .mutation(async ({ ctx, input }) => {
    await enforceTwoFaRateLimit(ctx.req?.headers, ctx.user.id, "regen");
    const db = getDb();
    const [user] = await db
      .select({ totpSecret: users.totpSecret, totpBackupCodes: users.totpBackupCodes })
      .from(users)
      .where(eq(users.id, ctx.user.id))
      .limit(1);

    if (!user?.totpSecret) throw new TRPCError({ code: "BAD_REQUEST", message: "2FA not set up" });

    // ✅ AUDIT RUN-2 FIX (second-factor takeover): minting 8 fresh login-valid
    // backup codes now requires proof of the CURRENT factor — a stolen
    // session token alone can no longer mint codes that survive password
    // change and revoke-all-sessions.
    const storedPlain = decryptStoredTotpSecret(user.totpSecret);
    if (storedPlain === null) {
      throw new TRPCError({ code: "FORBIDDEN", message: "رمز المصادقة الحالي غير صحيح" });
    }
    await assertCurrentFactorProof(ctx.user.id, storedPlain, user.totpBackupCodes, input.currentCode);

    const backupCodes = generateBackupCodes();
    const backupCodesHashed = backupCodes.map((code) => hashToken(code));

    await db
      .update(users)
      .set({ totpBackupCodes: backupCodesHashed })
      .where(eq(users.id, ctx.user.id));

    return { backupCodes };
  }),

  // 🔒 SECURITY FIX (Task ID 6): Removed `verifyForLogin` procedure.
  // It was (a) declared as authMutation so 2FA users couldn't actually log in
  // through it (no way to issue a JWT after successful verification), (b) accepted
  // a client-supplied userId (IDOR — any user could test 2FA codes against any
  // other user's account), and (c) had no rate limit (allowed TOTP brute-force).
  // 2FA login verification is now handled inline in local-auth-router.ts
  // (login procedure) which already verifies credentials first, then asks for
  // the TOTP code with the same 30s window + brute-force protection.
});
