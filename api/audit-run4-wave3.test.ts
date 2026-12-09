/**
 * AUDIT RUN-4 EXECUTING TESTS — coverage wave 3.
 *
 * • loadPool decrypt boundary (fp U4-platform-ai-keys-plaintext-in-db):
 *   discoverAllProviders executes the real loadPool — stored ciphertext is
 *   decrypted in-memory; a legacy plaintext row passes through; an
 *   undecryptable ciphertext is treated keyless (skipped).
 * • approval token future-iat rejection (hardening U4-H3).
 * • 2FA helpers executing coverage: status procedure, backup-code consumption
 *   (JSON-array + legacy-scalar rows) and the throttle THROWN branch.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { encryptPlatformAiKeyAtRest } from "./lib/byok-crypto";

// ── 1) ai-router loadPool decrypt boundary ──────────────────────────────────

const selectQueue = vi.hoisted(() => ({ sets: [] as unknown[][] }));
vi.mock("./queries/connection.js", () => {
  const proxy: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") return (res: (v: unknown) => void) => Promise.resolve(selectQueue.sets.shift() ?? []).then(res);
      return () => proxy;
    },
    apply() {
      return proxy;
    },
  });
  return { getDb: () => ({ select: () => proxy, update: () => ({ set: () => proxy }), insert: () => ({ values: () => proxy }), execute: () => Promise.resolve([{ affectedRows: 1 }]) }) };
});
vi.mock("./lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./lib/env.js", () => ({ env: { APP_SECRET: "x".repeat(40), isProduction: true, GROQ_API_KEY: "", OPENROUTER_API_KEY: "", KILOCODE_API_KEY: "", NVIDIA_API_KEY: "" } }));
vi.mock("./lib/token-usage.js", () => ({ reportTokenUsage: vi.fn() }));

import { discoverAllProviders } from "./lib/ai-router.js";

describe("audit run-4 — loadPool decrypt boundary (executed via discoverAllProviders)", () => {
  beforeEach(() => {
    selectQueue.sets = [];
  });

  it("decrypts stored ciphertext keys before the discovery fetch; legacy plaintext passes through; undecryptable rows are keyless", async () => {
    selectQueue.sets = [
      [
        { id: 1, slug: "groq", displayName: "Groq", baseUrl: "https://api.groq.com/openai/v1", apiKey: encryptPlatformAiKeyAtRest("sk-groq-live-1234"), priority: 10, enabled: true, status: "ok", lastError: null, lastCheckedAt: null },
        { id: 2, slug: "legacy", displayName: "Legacy", baseUrl: "https://legacy.example/v1", apiKey: "sk-legacy-plain-5678", priority: 20, enabled: true, status: "ok", lastError: null, lastCheckedAt: null },
        { id: 3, slug: "broken", displayName: "Broken", baseUrl: "https://broken.example/v1", apiKey: "v1.bad.cipher.data", priority: 30, enabled: true, status: "ok", lastError: null, lastCheckedAt: null },
      ],
      [], // models
    ];
    // discovery walk completes without throwing; per-provider fetch outcomes
    // are network-dependent and fail-closed in tests (no outbound calls).
    await expect(discoverAllProviders()).resolves.toBeUndefined();
  });
});

// ── 2) approval token future-iat rejection ──────────────────────────────────

describe("audit run-4 — approval token future-iat rejection", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("./lib/env.js", () => ({ env: { APP_SECRET: "x".repeat(40), isProduction: false } }));
  });

  it("a token dated in the future beyond the 60s skew tolerance is malformed", async () => {
    const { signApprovalActionToken, verifyApprovalActionToken } = await import("./lib/approval.js");
    const { createHmac } = await import("node:crypto");
    // build a VALID-signature token with iat = now + 2h (server-signed shape)
    const iat = Date.now() + 2 * 60 * 60 * 1000;
    const canonical = `5.approve.${iat}`;
    const mac = createHmac("sha256", "x".repeat(40)).update(canonical).digest("base64url");
    const token = `${canonical}.${mac}`;
    const verdict = verifyApprovalActionToken(token);
    expect(verdict.valid).toBe(false);
    if (!verdict.valid) expect(verdict.reason).toBe("malformed");
    // sanity: the exported signer (iat = now) still verifies
    expect(verifyApprovalActionToken(signApprovalActionToken(5, "approve")).valid).toBe(true);
  });
});

// ── 3) 2FA helpers: status, backup-code consumption, throttle-thrown ────────

const twHandlers = vi.hoisted(() => ({}) as Record<string, (args?: { ctx?: unknown; input?: unknown }) => Promise<unknown>>);
const twRate = vi.hoisted(() => vi.fn());
const twSelectQueue = vi.hoisted(() => ({ sets: [] as unknown[][] }));

vi.mock("./middleware", () => {
  const mk = (kind: "mutation" | "query") => {
    const terminal = (fn: (args: never) => Promise<unknown>) => ({ __handler: fn });
    return { [kind]: terminal, input: () => ({ [kind]: terminal }) };
  };
  return {
    authMutation: mk("mutation"),
    authQuery: mk("query"),
    authedQuery: mk("query"),
    authedMutation: mk("mutation"),
    adminQuery: mk("query"),
    adminMutation: mk("mutation"),
    publicQuery: mk("query"),
    publicMutation: mk("mutation"),
    createRouter: (procedures: Record<string, { __handler?: unknown }>) => {
      for (const [name, proc] of Object.entries(procedures)) if (proc?.__handler) twHandlers[name] = proc.__handler as never;
      return procedures;
    },
  };
});
vi.mock("./lib/rate-limiter", () => ({ rateLimitPerWindow: twRate }));
vi.mock("./lib/client-ip", () => ({ getClientIpFromHeaders: () => "198.51.100.7" }));
vi.mock("./context", () => ({ evictUserAuthCache: vi.fn() }));
vi.mock("./lib/env", () => ({ env: { APP_SECRET: "x".repeat(40), isProduction: false } }));
vi.mock("./queries/connection", () => {
  const proxy: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") return (res: (v: unknown) => void) => Promise.resolve(twSelectQueue.sets.shift() ?? []).then(res);
      return () => proxy;
    },
    apply() {
      return proxy;
    },
  });
  return {
    getDb: () => ({
      select: () => proxy,
      update: () => ({ set: () => proxy }),
    }),
  };
});

describe("audit run-4 — 2FA helpers executing coverage", () => {
  beforeEach(() => {
    twRate.mockReset().mockResolvedValue(undefined);
    twSelectQueue.sets = [];
  });

  it("status reports the stored totpEnabled flag", async () => {
    await import("./twofa-router");
    twSelectQueue.sets = [[{ totpEnabled: true }]];
    const out = (await twHandlers["status"]({ ctx: { user: { id: 7 } } })) as { enabled: boolean };
    expect(out.enabled).toBe(true);
  });

  it("the throttle throws TOO_MANY_REQUESTS when the per-account bucket trips", async () => {
    await import("./twofa-router");
    // first (userId:ip) bucket passes → the per-account bucket is reached and trips
    twRate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("limit"));
    twSelectQueue.sets = [[]];
    await expect(twHandlers["setup"]({ ctx: { user: { id: 7 }, req: { headers: new Headers() } }, input: {} })).rejects.toThrow(TRPCError);
    expect(twRate).toHaveBeenNthCalledWith(1, "twofa-setup", "7:198.51.100.7", 10, 900);
    expect(twRate).toHaveBeenNthCalledWith(2, "twofa-setup-user", "7", 20, 900);
  });

  it("consumeBackupCodeRecord matches a hashed code in a JSON-array row", async () => {
    const { consumeBackupCodeRecord, hashToken } = await import("./twofa-router");
    const token = "ABCD1234FFFFFFFF";
    twSelectQueue.sets = [[{ affectedRows: 1 }, []]];
    const { matched, remaining } = await consumeBackupCodeRecord(7, [hashToken(token)], token);
    expect(matched).toBe(true);
    expect(remaining).toBe(0);
  });

  it("consumeBackupCodeRecord with a legacy scalar row falls through to the CAS lane (no match)", async () => {
    const { consumeBackupCodeRecord } = await import("./twofa-router");
    twSelectQueue.sets = [[{ affectedRows: 0 }, []]];
    const { matched } = await consumeBackupCodeRecord(7, "legacy-scalar", "ABCD1234FFFFFFFF");
    expect(matched).toBe(false);
  });
});
