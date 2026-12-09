/**
 * AUDIT RUN-4 REGRESSION TESTS — at-rest secret encryption (byok-crypto).
 *
 * Pins the wire-format contract introduced by:
 *   • fp U4-totp-seed-plaintext-at-rest      — users.totpSecret ("totp-v1")
 *   • fp U4-platform-ai-keys-plaintext-in-db — aiProviders.apiKey ("aiplatform-v1")
 *
 * Invariants:
 *  1. Round-trip: encrypt→decrypt returns the plaintext for every domain.
 *  2. Domain separation: ciphertexts encrypted under different domains are NOT
 *     cross-decryptable — a totp-v1 ciphertext fails under aiplatform-v1.
 *  3. Legacy fallback: a value WITHOUT the "v1." prefix is returned as-is
 *     (pre-migration rows keep working until the v24 boot backfill re-encrypts).
 *  4. Fail-closed: a "v1."-prefixed but tampered/corrupt value → null (never
 *     silently degrades to a wrong secret; 2FA denies, keyless provider).
 *  5. Ciphertext never equals the plaintext (actual encryption, not identity).
 *  6. Randomized IV: two encryptions of the same plaintext differ (so the
 *     db-init env→DB sync MUST compare decrypted values, not ciphertexts).
 *  7. isEncryptedSecretWireFormat is the v24 backfill's idempotency predicate.
 */
import { describe, expect, it } from "vitest";
import {
  decryptByokKey,
  decryptPlatformAiKeyAtRest,
  decryptSecretWithDomain,
  decryptTotpSecretAtRest,
  encryptByokKey,
  encryptPlatformAiKeyAtRest,
  encryptTotpSecretAtRest,
  isEncryptedSecretWireFormat,
} from "./byok-crypto";

const SEED = "JBSWY3DPEHPK3PXP"; // classic RFC 4231-style base32 test seed
const KEY = "sk-or-v1-abcdefghij0123456789";

describe("audit run-4 — at-rest secret encryption contract", () => {
  it("round-trips plaintext through every dedicated domain", () => {
    expect(decryptTotpSecretAtRest(encryptTotpSecretAtRest(SEED))).toBe(SEED);
    expect(decryptPlatformAiKeyAtRest(encryptPlatformAiKeyAtRest(KEY))).toBe(KEY);
    expect(decryptSecretWithDomain("x", "custom-domain-v9")).toBe("x");
  });

  it("never stores the plaintext and randomizes the IV per encryption", () => {
    const c1 = encryptTotpSecretAtRest(SEED);
    const c2 = encryptTotpSecretAtRest(SEED);
    expect(c1).not.toContain(SEED);
    expect(c1).not.toBe(c2); // AES-GCM random IV — ciphertext compare would never match
    expect(c1.startsWith("v1.")).toBe(true);
  });

  it("keeps domains isolated — a totp ciphertext does not decrypt as aiplatform", () => {
    const totpCt = encryptTotpSecretAtRest(SEED);
    expect(decryptPlatformAiKeyAtRest(totpCt)).toBeNull();
    expect(decryptSecretWithDomain(totpCt, "unrelated-v1")).toBeNull();
    // BYOK lane stays independent of the new domains.
    expect(decryptByokKey(totpCt)).toBeNull();
  });

  it("returns legacy plaintext rows as-is (pre-v24 fallback) only for non-prefixed values", () => {
    expect(decryptTotpSecretAtRest(SEED)).toBe(SEED);
    expect(decryptPlatformAiKeyAtRest(KEY)).toBe(KEY);
    expect(decryptSecretWithDomain("", "totp-v1")).toBeNull(); // empty = no secret
  });

  it("fails closed on tampered or malformed ciphertext (never invents a secret)", () => {
    const ct = encryptTotpSecretAtRest(SEED);
    const parts = ct.split(".");
    const tamperedTag = Buffer.from(parts[2], "base64url");
    tamperedTag[0] ^= 0xff;
    expect(decryptTotpSecretAtRest([parts[0], parts[1], tamperedTag.toString("base64url"), parts[3]].join("."))).toBeNull();
    expect(decryptTotpSecretAtRest("v1.notbase64!!.$$$.###")).toBeNull();
    expect(decryptTotpSecretAtRest(null)).toBeNull();
    expect(decryptPlatformAiKeyAtRest("v1.short")).toBeNull();
  });

  it("keeps the BYOK pair's original fail-closed semantics", () => {
    const ct = encryptByokKey(KEY);
    expect(decryptByokKey(ct)).toBe(KEY);
    expect(decryptByokKey(KEY)).toBeNull(); // prefix-less = corrupt for BYOK (wire format since introduction)
    expect(decryptByokKey(null)).toBeNull();
    expect(decryptByokKey("v1.a.b")).toBeNull();
  });

  it("isEncryptedSecretWireFormat is the v24 backfill's idempotency predicate", () => {
    expect(isEncryptedSecretWireFormat(encryptTotpSecretAtRest(SEED))).toBe(true);
    expect(isEncryptedSecretWireFormat(SEED)).toBe(false); // legacy → must be re-encrypted
    expect(isEncryptedSecretWireFormat("")).toBe(false);
    expect(isEncryptedSecretWireFormat(null)).toBe(false);
    expect(isEncryptedSecretWireFormat("v1.a.b")).toBe(false); // malformed segment count
  });
});
