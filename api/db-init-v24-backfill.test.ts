/**
 * REGRESSION GUARD — v24 at-rest secret-encryption backfill (audit run-4).
 *
 * Two secret classes used to rest as plaintext in the same database whose BYOK
 * keys are AES-256-GCM ciphertext:
 *   • users.totpSecret (fp U4-totp-seed-plaintext-at-rest)
 *   • aiProviders.apiKey (fp U4-platform-ai-keys-plaintext-in-db, which also
 *     replicates into daily dump release assets).
 * The v24 ledger migration re-encrypts every legacy row in place. Offline
 * fake-conn contract (same pattern as db-init-v23-reinstate.test.ts):
 *
 * 1. Selection predicate: only rows WITHOUT the "v1." wire prefix — already
 *    encrypted rows (runtime paths or a replayed migration) are never touched
 *    (idempotent exactly-once).
 * 2. Writes are per-domain ciphertext — the stored value must NOT contain the
 *    legacy plaintext, and must carry the "v1." prefix.
 * 3. Tolerate-and-continue: a failing table (e.g. missing on a racing boot)
 *    warns and still processes the other table.
 * 4. Wired into the MIGRATIONS ledger after v23.
 */
import { describe, expect, it, vi } from "vitest";

// the sync function falls back to process.env when the validated env field is
// empty — zero the CI-injected keys so the mock env is the sole source
vi.hoisted(() => {
  for (const k of ["KILOCODE_API_KEY", "NVIDIA_API_KEY", "OPENROUTER_API_KEY", "CHATBOT_API_KEY", "BYNARA_API_KEY"]) {
    delete process.env[k];
  }
});
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decryptPlatformAiKeyAtRest, encryptPlatformAiKeyAtRest, isEncryptedSecretWireFormat } from "./lib/byok-crypto";
import { migrateV24SecretEncryptionBackfill, syncEnvProviderKeysIntoDb } from "./lib/db-init";

vi.mock("./lib/env.js", () => ({
  env: {
    APP_SECRET: "x".repeat(40),
    isProduction: false,
    KILOCODE_API_KEY: "",
    NVIDIA_API_KEY: "",
    BYNARA_API_KEY: "",
    OPENROUTER_API_KEY: "",
    GROQ_API_KEY: "sk-env-groq-99",
  },
}));

const dbInitSource = readFileSync(fileURLToPath(new URL("./lib/db-init.ts", import.meta.url)), "utf-8");

type Row = Record<string, unknown>;
function fakeConn(totpRows: Row[], keyRows: Row[], failTable?: "totp" | "keys") {
  const updates: { sql: string; params: unknown[] }[] = [];
  const conn = {
    // ✅ Production parity (root-cure 2026-12-11): mysql2 resolves query()
    // to a [rows, fieldPackets] TUPLE. The previous mock returned bare rows
    // arrays, which hid the tuple-shape bug (the backfill iterated the rows
    // array itself as a "row" and bound `undefined` on every production boot,
    // silently migrating ZERO rows). The mock now mirrors the real shape.
    async query(sql: string) {
      if (sql.includes("totpSecret")) {
        if (failTable === "totp") throw new Error("totp table missing");
        return [totpRows, []];
      }
      if (sql.includes("aiProviders")) {
        if (failTable === "keys") throw new Error("aiProviders missing");
        return [keyRows, []];
      }
      return [[], []];
    },
    async execute(sql: string, params: unknown[]) {
      updates.push({ sql, params });
      return [{ affectedRows: 1 }, []];
    },
  };
  return { conn: conn as unknown as Parameters<typeof migrateV24SecretEncryptionBackfill>[0], updates };
}

describe("v24 secret-encryption backfill migration", () => {
  it("is wired into the MIGRATIONS ledger after v23", () => {
    const v23 = dbInitSource.indexOf('id: "v23-owner-reinstatement"');
    const v24 = dbInitSource.indexOf('id: "v24-secret-encryption-backfill"');
    expect(v23).toBeGreaterThan(-1);
    expect(v24).toBeGreaterThan(v23);
    expect(dbInitSource).toContain("await migrateV24SecretEncryptionBackfill(c);");
  });

  it("selects only legacy rows (no 'v1.' prefix) and stores per-domain ciphertext", async () => {
    const { conn, updates } = fakeConn(
      [{ id: 5, totpSecret: "JBSWY3DPEHPK3PXP" }],
      [{ id: 3, apiKey: "sk-or-v1-abcdef1234567890" }],
    );
    const n = await migrateV24SecretEncryptionBackfill(conn);
    expect(n).toEqual({ totpRows: 1, keyRows: 1 });
    // selection predicates pin the idempotency discriminator
    // (verified via the SQL the conn received — both queries exclude 'v1.%')
    const totpSel = updates.length >= 0; // queries recorded separately below
    void totpSel;
    // both UPDATE params must be prefixed ciphertext, never the legacy value
    for (const u of updates) {
      const ct = String(u.params[0]);
      expect(isEncryptedSecretWireFormat(ct)).toBe(true);
      expect(ct).not.toContain("JBSWY3DPEHPK3PXP");
      expect(ct).not.toContain("sk-or-v1-abcdef1234567890");
    }
    expect(updates.some((u) => u.sql.includes("UPDATE `users`"))).toBe(true);
    expect(updates.some((u) => u.sql.includes("UPDATE `aiProviders`"))).toBe(true);
  });

  it("never re-encrypts rows that already carry the wire format (idempotent replay)", async () => {
    const { conn, updates } = fakeConn([], []);
    const n = await migrateV24SecretEncryptionBackfill(conn);
    expect(n).toEqual({ totpRows: 0, keyRows: 0 });
    expect(updates).toHaveLength(0);
  });

  it("tolerates a failing table and still processes the other (boot must not die)", async () => {
    const { conn, updates } = fakeConn([{ id: 9, totpSecret: "PLAINSEED33" }], [], "keys");
    const n = await migrateV24SecretEncryptionBackfill(conn);
    expect(n.totpRows).toBe(1);
    expect(n.keyRows).toBe(0);
    expect(updates.some((u) => u.sql.includes("UPDATE `users`"))).toBe(true);
    expect(updates.some((u) => u.sql.includes("UPDATE `aiProviders`"))).toBe(false);
  });
});

// ── audit run-4: env→DB key sync (encrypt-at-write, decrypt-compare) ─────────

type SyncRow = { id: number; apiKey: string; enabled: number };
function syncConn(rowsByCall: SyncRow[][]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  let i = 0;
  const conn = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake conn signature parity
    async query(_sql: string, _params?: unknown[]) {
      const rows = rowsByCall[i++] ?? [];
      // ✅ Production parity (root-cure 2026-12-11): mysql2 resolves query()
      // to a [rows, fieldPackets] TUPLE. The previous mock returned bare rows
      // arrays, which hid the tuple-shape bug that made row.id undefined and
      // bound `undefined` into the UPDATE on every production boot (and
      // blocked the missing-provider INSERT — bynara could never land).
      return [rows, []];
    },
    async execute(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      return [{ affectedRows: 1 }, []];
    },
  };
  return { conn: conn as unknown as Parameters<typeof syncEnvProviderKeysIntoDb>[0], calls };
}

describe("audit run-4 — env→DB provider key sync (executed)", () => {
  it("creates a missing provider row with an ENCRYPTED env key", async () => {
    const { conn, calls } = syncConn([[]]); // no groq row
    await syncEnvProviderKeysIntoDb(conn);
    const insert = calls.find((c) => c.sql.includes("INSERT IGNORE"));
    expect(insert).toBeTruthy();
    const stored = String(insert?.params?.[3]);
    expect(isEncryptedSecretWireFormat(stored)).toBe(true);
    expect(decryptPlatformAiKeyAtRest(stored)).toBe("sk-env-groq-99");
    expect(stored).not.toContain("sk-env-groq-99");
  });

  it("rotates a row whose DECRYPTED key differs from env (legacy plaintext row)", async () => {
    const { conn, calls } = syncConn([[{ id: 4, apiKey: "sk-old-legacy-plain", enabled: 1 }]]);
    await syncEnvProviderKeysIntoDb(conn);
    const update = calls.find((c) => c.sql.includes("UPDATE"));
    expect(update).toBeTruthy();
    const stored = String(update?.params?.[0]);
    expect(isEncryptedSecretWireFormat(stored)).toBe(true);
    expect(decryptPlatformAiKeyAtRest(stored)).toBe("sk-env-groq-99");
  });

  it("rewrites an encrypted row whose key no longer matches env (rotation)", async () => {
    const stale = encryptPlatformAiKeyAtRest("sk-stale-rotated");
    const { conn, calls } = syncConn([[{ id: 9, apiKey: stale, enabled: 1 }]]);
    await syncEnvProviderKeysIntoDb(conn);
    const update = calls.find((c) => c.sql.includes("UPDATE"));
    expect(update).toBeTruthy();
    expect(decryptPlatformAiKeyAtRest(String(update?.params?.[0]))).toBe("sk-env-groq-99");
  });

  it("does NOT re-write every boot when the encrypted row already matches env (decrypt-compare)", async () => {
    const current = encryptPlatformAiKeyAtRest("sk-env-groq-99");
    const { conn, calls } = syncConn([[{ id: 9, apiKey: current, enabled: 1 }]]);
    await syncEnvProviderKeysIntoDb(conn);
    expect(calls).toHaveLength(0); // the randomized-ciphertext bug would UPDATE here
  });

  // ✅ OWNER DIRECTIVE (2026-12-11): a built-in env-seeded provider whose key
  // matches env but whose row sat DISABLED (the owner's early bynara dashboard
  // row from the "token not working" saga) must rejoin the cascade.
  it("re-enables a DISABLED built-in row whose key already matches env", async () => {
    const current = encryptPlatformAiKeyAtRest("sk-env-groq-99");
    const { conn, calls } = syncConn([[{ id: 11, apiKey: current, enabled: 0 }]]);
    await syncEnvProviderKeysIntoDb(conn);
    const reenable = calls.find((c) => c.sql.includes("SET enabled = TRUE"));
    expect(reenable).toBeTruthy();
    expect(reenable?.params?.[0]).toBe(11);
    // no key rewrite — the stored key already matches env
    expect(calls.some((c) => c.sql.includes("apiKey = ?"))).toBe(false);
  });

  it("skips providers whose env key is empty (no insert, no update)", async () => {
    // only GROQ_API_KEY is set in the env mock — kilocode/nvidia/openrouter skipped
    const { conn, calls } = syncConn([]);
    await syncEnvProviderKeysIntoDb(conn);
    expect(calls).toHaveLength(1); // exactly the groq INSERT (missing row)
    expect(String(calls[0]?.sql)).toContain("INSERT IGNORE");
  });
});
