/**
 * AUDIT RUN-4 EXECUTING TESTS — 2FA at-rest encryption (twofa-router).
 *
 * fp U4-totp-seed-plaintext-at-rest: TOTP seeds now persist AES-256-GCM
 * encrypted ("totp-v1" domain), decrypted only in memory, fail-closed on
 * tampered ciphertext. These tests execute the real router bodies (middleware
 * mocked to passthrough builders) with real byok-crypto:
 *   • setup stores a wire-format ciphertext — never the plain seed — and still
 *     returns the plain seed exactly once for authenticator enrollment;
 *   • verify/disable/regen decrypt the stored seed before verifying;
 *   • a tampered seed DENIES (fail-closed — 2FA is never silently skipped);
 *   • backup codes are 64-bit (16 hex chars) and the per-account throttle
 *     bucket fires alongside the userId:ip bucket.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { decryptTotpSecretAtRest, encryptTotpSecretAtRest } from "./lib/byok-crypto";
import { generateTotpCode } from "./twofa-router";
import "./twofa-router"; // import registers the router into the mocked createRouter

const handlers = vi.hoisted(
  () => ({}) as Record<string, (args: { ctx: unknown; input: unknown; req?: { headers: Headers } }) => Promise<unknown>>,
);

vi.mock("./middleware", () => {
  const passthrough = (kind: "mutation" | "query") => {
    // supports both `authQuery.query(fn)` and `authMutation.input(s).mutation(fn)`
    const terminal = (fn: (args: never) => Promise<unknown>) => ({ __kind: kind, __handler: fn });
    return { [kind]: terminal, input: () => ({ [kind]: terminal }) };
  };
  return {
    authMutation: passthrough("mutation"),
    authQuery: passthrough("query"),
    createRouter: (procedures: Record<string, { __handler?: unknown }>) => {
      for (const [name, proc] of Object.entries(procedures)) {
        if (proc?.__handler) handlers[name] = proc.__handler as never;
      }
      return procedures;
    },
  };
});

const rateLimitPerWindow = vi.hoisted(() => vi.fn());
vi.mock("./lib/rate-limiter", () => ({ rateLimitPerWindow }));
vi.mock("./lib/client-ip", () => ({ getClientIpFromHeaders: () => "198.51.100.7" }));
vi.mock("./context", () => ({ evictUserAuthCache: vi.fn() }));
vi.mock("./lib/env", () => ({ env: { APP_SECRET: "x".repeat(40), isProduction: false } }));

type Row = Record<string, unknown> | undefined;
let selectRows: Row[] = [];
const updates: { set: Record<string, unknown> }[] = [];
vi.mock("./queries/connection", () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => selectRows }) }) }),
    update: () => ({ set: (patch: Record<string, unknown>) => { updates.push({ set: patch }); return { where: async () => [{ affectedRows: 1 }] }; } }),
  }),
}));

const USER_ID = 42;
const ctx = { user: { id: USER_ID, username: "student" }, req: { headers: new Headers() } };
const call = (name: string, input: Record<string, unknown>) => handlers[name]({ ctx, input } as never);

beforeEach(() => {
  selectRows = [];
  updates.length = 0;
  rateLimitPerWindow.mockReset().mockResolvedValue(undefined);
});

describe("audit run-4 — 2FA seed at-rest encryption (executed)", () => {
  it("setup stores an encrypted seed (never plaintext) and returns the plain seed once", async () => {
    selectRows = [{}]; // first-time enrollment — no current factor
    const out = (await call("setup", {})) as { secret: string; otpauthUrl: string; backupCodes: string[] };
    // enrollment contract: the caller still receives the PLAIN seed once
    expect(out.secret).toMatch(/^[A-Z2-7]{20}$/);
    expect(out.otpauthUrl).toContain(`secret=${out.secret}`);
    // 64-bit backup codes (16 hex chars) — was 32-bit (8 chars)
    for (const code of out.backupCodes) {
      expect(code).toMatch(/^[0-9A-F]{16}$/);
    }
    // stored value: wire-format ciphertext, not the plain seed, decryptable
    const stored = updates[0]?.set.totpSecret as string;
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain(out.secret);
    expect(decryptTotpSecretAtRest(stored)).toBe(out.secret);
    // backup codes stored HMAC-hashed (32-char), never plaintext
    const hashed = updates[0]?.set.totpBackupCodes as string[];
    for (const h of hashed) expect(h).toMatch(/^[0-9a-f]{32}$/);
    // ✅ hardening U4-H2: per-account throttle bucket (no IP component)
    expect(rateLimitPerWindow).toHaveBeenCalledWith("twofa-setup", expect.any(String), 10, 900);
    expect(rateLimitPerWindow).toHaveBeenCalledWith("twofa-setup-user", String(USER_ID), 20, 900);
  });

  it("verify decrypts the stored seed before verifying (success path)", async () => {
    const seed = "JBSWY3DPEHPK3PXP";
    selectRows = [{ totpSecret: encryptTotpSecretAtRest(seed), totpBackupCodes: [] }];
    const step = Math.floor(Date.now() / 30_000);
    const token = generateTotpCode(seed, step);
    const out = (await call("verify", { token })) as { success: boolean };
    expect(out.success).toBe(true);
    expect(updates[0]?.set.totpEnabled).toBe(true);
  });

  it("verify FAILS CLOSED on a tampered stored seed (2FA never silently skipped)", async () => {
    const ct = encryptTotpSecretAtRest("JBSWY3DPEHPK3PXP");
    const parts = ct.split(".");
    const tag = Buffer.from(parts[2], "base64url");
    tag[0] ^= 0xff;
    const tampered = [parts[0], parts[1], tag.toString("base64url"), parts[3]].join(".");
    selectRows = [{ totpSecret: tampered, totpBackupCodes: ["deadbeefdeadbeefdeadbeefdeadbeef"] }];
    await expect(call("verify", { token: "123456" })).rejects.toThrow(TRPCError);
  });

  it("disable decrypts the stored seed and clears the factor", async () => {
    const seed = "JBSWY3DPEHPK3PXP";
    selectRows = [{ totpSecret: encryptTotpSecretAtRest(seed) }];
    const token = generateTotpCode(seed, Math.floor(Date.now() / 30_000));
    const out = (await call("disable", { token })) as { success: boolean };
    expect(out.success).toBe(true);
    expect(updates[0]?.set.totpSecret).toBeNull();
    expect(updates[0]?.set.totpEnabled).toBe(false);
  });

  it("regenerateBackupCodes requires a current-factor proof against the DECRYPTED seed", async () => {
    const seed = "JBSWY3DPEHPK3PXP";
    selectRows = [{ totpSecret: encryptTotpSecretAtRest(seed), totpBackupCodes: [] }];
    const token = generateTotpCode(seed, Math.floor(Date.now() / 30_000));
    const out = (await call("regenerateBackupCodes", { currentCode: token })) as { backupCodes: string[] };
    expect(out.backupCodes).toHaveLength(8);
    for (const code of out.backupCodes) expect(code).toMatch(/^[0-9A-F]{16}$/);
    const hashed = updates[0]?.set.totpBackupCodes as string[];
    expect(hashed).toHaveLength(8);
  });

  it("regenerateBackupCodes with a WRONG code is rejected even though the session is valid", async () => {
    const seed = "JBSWY3DPEHPK3PXP";
    selectRows = [{ totpSecret: encryptTotpSecretAtRest(seed), totpBackupCodes: ["deadbeefdeadbeefdeadbeefdeadbeef"] }];
    // definitely-wrong code: the real current code + 1 (mod 1e6)
    const real = Number(generateTotpCode(seed, Math.floor(Date.now() / 30_000)));
    const wrong = String((real + 1) % 1_000_000).padStart(6, "0");
    await expect(call("regenerateBackupCodes", { currentCode: wrong })).rejects.toThrow(TRPCError);
  });
});
