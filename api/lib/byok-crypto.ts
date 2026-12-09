/**
 * BYOK CRYPTO — at-rest encryption for user-supplied provider API keys.
 *
 * Threat model: a user's BYOK key must never rest in the database as
 * plaintext and must never be readable back through the API (write-only,
 * masked last-4 preview only). The ciphertext is AES-256-GCM with a key
 * derived from the platform APP_SECRET via sha256 domain separation — no new
 * environment variable to provision on any deployment target (HF Spaces /
 * Vercel / local), while staying independent of the JWT signing usage.
 *
 * Ciphertext wire format: "v1.<iv b64url>.<tag b64url>.<ct b64url>"
 *   - v1 prefix lets the format evolve (key rotation) without ambiguity.
 *   - GCM authenticates confidentiality — a tampered row fails decryption
 *     and the BYOK lane simply falls back to platform models.
 */

import crypto from "node:crypto";
import { env } from "./env.js";

const CIPHER_PREFIX = "v1";
const DOMAIN = "byok-v1";

function derivedKey(domain: string = DOMAIN): Buffer {
  // sha256(APP_SECRET + domain) → 32 bytes for AES-256. Domain separation
  // keeps this key unrelated to any other APP_SECRET-derived key.
  return crypto.createHash("sha256").update(`${env.APP_SECRET}:${domain}`).digest();
}

/**
 * Encrypt arbitrary secret material (API keys, TOTP seeds, ...) to the storable
 * ciphertext wire format under a specific derivation domain.
 *
 * ✅ SECURITY FIX (audit run-4, fp U4-totp-seed-plaintext-at-rest /
 * U4-platform-ai-keys-plaintext-in-db): the BYOK-only encryption standard is
 * extended to the other secret classes resting in the same database. Callers
 * pick a dedicated domain (e.g. "totp-v1", "aiplatform-v1") so each class
 * keeps its own independent key — one compromised ciphertext class cannot be
 * replayed as another.
 */
export function encryptSecretWithDomain(plaintext: string, domain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey(domain), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    CIPHER_PREFIX,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ct.toString("base64url"),
  ].join(".");
}

/**
 * Decrypt ciphertext produced by encryptSecretWithDomain, with a deliberate
 * legacy-plaintext fallback: a value without the "v1." wire prefix is
 * returned as-is so rows written before the at-rest migration keep working
 * until the boot migration re-encrypts them. Values WITH the prefix that fail
 * decryption (tamper/corruption/key mismatch) return null — callers decide
 * the fail-closed behavior (BYOK falls back to platform models; TOTP denies
 * verification rather than silently disabling 2FA).
 */
export function decryptSecretWithDomain(stored: string | null | undefined, domain: string): string | null {
  if (!stored) return null;
  if (stored.startsWith(`${CIPHER_PREFIX}.`)) {
    // Anything claiming the wire format must decrypt — a malformed prefixed
    // value is CORRUPT (null), never the legacy fallback (audit run-4: the
    // first draft of this fallback would have handed the ciphertext string
    // itself back as the "plaintext" for malformed "v1.x" inputs).
    const parts = stored.split(".");
    if (parts.length !== 4) return null;
    try {
      const iv = Buffer.from(parts[1], "base64url");
      const tag = Buffer.from(parts[2], "base64url");
      const ct = Buffer.from(parts[3], "base64url");
      const decipher = crypto.createDecipheriv("aes-256-gcm", derivedKey(domain), iv);
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
      const out = pt.toString("utf8");
      return out.length > 0 ? out : null;
    } catch {
      return null;
    }
  }
  // Legacy plaintext row (pre-v24): returned as-is until the boot migration
  // re-encrypts it under this domain.
  return stored;
}

/** True when the stored value carries the encrypted wire-format prefix. */
export function isEncryptedSecretWireFormat(stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split(".");
  return parts.length === 4 && parts[0] === CIPHER_PREFIX;
}

// ── BYOK legacy aliases (kept for existing callers/tests) ──
// The BYOK lane's original encrypt/decrypt pair, now expressed through the
// domain-parameterized core with the original "byok-v1" domain. decryptByokKey
// keeps its original fail-closed null-on-legacy semantics (BYOK rows have
// carried the wire prefix since introduction, so a prefix-less value there is
// corrupt, not legacy).

/** Encrypt a plaintext API key → storable ciphertext string. */
export function encryptByokKey(plaintext: string): string {
  return encryptSecretWithDomain(plaintext, DOMAIN);
}

/**
 * Decrypt a stored BYOK ciphertext → plaintext key, or null when the value is
 * missing/corrupt/tampered (fail-closed: callers fall back to the platform
 * cascade instead of erroring the chat).
 */
export function decryptByokKey(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const parts = stored.split(".");
  if (parts.length !== 4 || parts[0] !== CIPHER_PREFIX) return null;
  return decryptSecretWithDomain(stored, DOMAIN);
}

// ── TOTP seed at-rest helpers (audit run-4, fp U4-totp-seed-plaintext-at-rest) ──
// Shared by twofa-router (enrollment/verify/disable/regen) and local-auth-router
// (login second factor). The "totp-v1" domain keeps the seed key independent of
// the BYOK key; legacy plaintext rows fall back until the v24 boot migration
// re-encrypts them; an undecryptable "v1." value returns null so callers fail
// closed (2FA is denied, never silently skipped).
export const TOTP_SECRET_DOMAIN = "totp-v1";

export function encryptTotpSecretAtRest(plaintext: string): string {
  return encryptSecretWithDomain(plaintext, TOTP_SECRET_DOMAIN);
}

export function decryptTotpSecretAtRest(stored: string | null | undefined): string | null {
  return decryptSecretWithDomain(stored, TOTP_SECRET_DOMAIN);
}

// ── Platform AI provider key at-rest helpers (audit run-4, fp U4-platform-ai-keys-plaintext-in-db) ──
// The shared, quota-bearing provider keys (kilocode/nvidia/openrouter/groq +
// admin-added custom providers) used to rest as plaintext in
// aiProviders.apiKey and replicate into daily DB dumps. They now persist under
// the dedicated "aiplatform-v1" domain; reads decrypt at the data-access
// boundary (ai-router.loadPool + admin list) so every downstream consumer —
// dispatch Authorization headers, discovery, masking, test-connection — keeps
// working on plaintext in-memory values, and writes (admin create/update +
// the db-init env→DB boot sync) encrypt.
export const AI_PLATFORM_KEY_DOMAIN = "aiplatform-v1";

export function encryptPlatformAiKeyAtRest(plaintext: string): string {
  return encryptSecretWithDomain(plaintext, AI_PLATFORM_KEY_DOMAIN);
}

export function decryptPlatformAiKeyAtRest(stored: string | null | undefined): string | null {
  return decryptSecretWithDomain(stored, AI_PLATFORM_KEY_DOMAIN);
}

/** Last-4 preview for the UI (mirrors ai-router.maskApiKey contract). */
export function maskByokKey(plaintext: string): string {
  const tail = plaintext.slice(-4);
  return `••••${tail}`;
}
