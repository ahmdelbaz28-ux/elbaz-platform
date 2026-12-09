/**
 * AUDIT RUN-4 EXECUTING TESTS — admin AI-provider key handling.
 *
 * fp U4-platform-ai-keys-plaintext-in-db: aiProviders keys decrypt at the
 * data-access boundary (list/discover/test) and encrypt at every write
 * (create/save), with legacy-plaintext rows still working and undecryptable
 * ciphertext failing closed (keyless provider, no broken Bearer).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptPlatformAiKeyAtRest, encryptPlatformAiKeyAtRest } from "./lib/byok-crypto";

const handlers = vi.hoisted(() => ({}) as Record<string, (args: { ctx?: unknown; input?: unknown }) => Promise<unknown>>);
const capturedDiscoveryKeys = vi.hoisted(() => [] as string[]);
// per-await select queue: every awaited SELECT shifts the next result set —
// covers lesson/course/enrollment/parent style sequential reads and the
// uniqueSlug retry loop (empty queue → []).
const selectQueue = vi.hoisted(() => ({ sets: [] as Record<string, unknown>[][] }));
const updateSets = vi.hoisted(() => [] as Record<string, unknown>[]);
const insertedValues = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("./middleware", () => {
  const mk = (kind: "mutation" | "query") => {
    const terminal = (fn: (args: never) => Promise<unknown>) => ({ __handler: fn });
    return { [kind]: terminal, input: () => ({ [kind]: terminal }) };
  };
  return {
    adminQuery: mk("query"),
    adminMutation: mk("mutation"),
    createRouter: (procedures: Record<string, { __handler?: unknown }>) => {
      for (const [name, proc] of Object.entries(procedures)) if (proc?.__handler) handlers[name] = proc.__handler as never;
      return procedures;
    },
  };
});
vi.mock("./queries/connection", () => {
  // universal thenable chain proxy: every builder call returns the proxy;
  // awaiting it shifts the next queued result set (default []).
  const proxy: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") return (res: (v: unknown) => void) => Promise.resolve(selectQueue.sets.shift() ?? []).then(res);
      return () => proxy;
    },
    apply() {
      return proxy;
    },
  });
  return {
    getDb: () => ({
      select: () => proxy,
      update: () => ({ set: (patch: Record<string, unknown>) => { updateSets.push(patch); return proxy; } }),
      insert: () => ({ values: (v: Record<string, unknown>) => { insertedValues.push(v); return Promise.resolve([{ insertId: 77 }]); } }),
      execute: () => Promise.resolve([{ affectedRows: 1 }]),
    }),
  };
});
vi.mock("./lib/ai-router.js", () => ({
  discoverProviderModels: vi.fn(async (p: { apiKey: string }) => { capturedDiscoveryKeys.push(p.apiKey); return { ok: true, found: 1, chat: 1, vision: 0, free: 1 }; }),
  discoverAllProviders: vi.fn(async () => ({ ok: true })),
  getRouterHealthSnapshot: vi.fn(() => ({})),
  invalidateAiRouterCache: vi.fn(),
  isPublicProviderUrl: () => true,
  maskApiKey: (k: string) => (k ? `••••${k.slice(-4)}` : "—"),
  PROVIDER_CATALOG: [],
  testProvider: vi.fn(async (p: { apiKey: string }) => ({ ok: p.apiKey.length > 0, latencyMs: 1 })),
}));
vi.mock("./lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe("audit run-4 — admin AI provider keys at rest (executed)", () => {
  beforeEach(() => {
    selectQueue.sets = [];
    updateSets.length = 0;
    insertedValues.length = 0;
    capturedDiscoveryKeys.length = 0;
  });

  const load = async () => {
    const mod = await import("./admin-ai-providers");
    // unwrap the passthrough-builder procedure objects into callable handlers
    return Object.fromEntries(
      Object.entries(mod.adminAiProcedures).map(([k, v]) => [k, (v as { __handler?: unknown })?.__handler ?? v]),
    ) as unknown as Record<string, (args: { input?: unknown }) => Promise<unknown>>;
  };

  it("list decrypts stored ciphertext for masking; legacy plaintext rows keep working", async () => {
    const secret = "sk-platform-abc123def456";
    selectQueue.sets = [[
      { id: 1, slug: "groq", apiKey: encryptPlatformAiKeyAtRest(secret) },
      { id: 2, slug: "legacy", apiKey: "sk-legacy-plain-key-9999" },
    ]];
    const procs = await load();
    const out = (await procs.aiProviders({})) as { providers: { apiKeyMasked: string; hasKey: boolean }[] };
    // masked last-4 must come from the DECRYPTED plaintext, not the ciphertext
    expect(out.providers[0].apiKeyMasked).toBe("••••f456");
    expect(out.providers[0].hasKey).toBe(true);
    expect(out.providers[0].apiKeyMasked).not.toContain("v1.");
    expect(out.providers[1].apiKeyMasked).toBe("••••9999"); // legacy row passthrough
  });

  it("save (create) stores an encrypted key and passes the PLAIN key to discovery", async () => {
    const procs = await load();
    const out = (await procs.aiProviderSave({ input: { displayName: "New Prov", baseUrl: "https://api.example.com/v1", apiKey: "sk-brand-new-key-123456", priority: 5, enabled: true } })) as { id: number };
    expect(out.id).toBe(77);
    const stored = insertedValues[0]?.apiKey as string;
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain("sk-brand-new-key-123456");
    expect(decryptPlatformAiKeyAtRest(stored)).toBe("sk-brand-new-key-123456");
    expect(capturedDiscoveryKeys).toEqual(["sk-brand-new-key-123456"]);
  });

  it("save (update, key omitted) decrypts the existing key, re-encrypts on write", async () => {
    const secret = "sk-existing-key-654321";
    selectQueue.sets = [[{ id: 1, slug: "groq", apiKey: encryptPlatformAiKeyAtRest(secret) }]];
    const procs = await load();
    await procs.aiProviderSave({ input: { id: 1, displayName: "Groq", baseUrl: "https://api.groq.com", priority: 10, enabled: true } });
    const stored = updateSets[0]?.apiKey as string;
    expect(stored).toMatch(/^v1\./);
    expect(decryptPlatformAiKeyAtRest(stored)).toBe(secret);
    expect(capturedDiscoveryKeys).toEqual([secret]);
  });

  it("discover/test decrypt the stored key before the outbound probe", async () => {
    const secret = "sk-discover-me-424242";
    // two selects: one for discover, one for the test probe
    selectQueue.sets = [
      [{ id: 1, slug: "groq", apiKey: encryptPlatformAiKeyAtRest(secret) }],
      [{ id: 1, slug: "groq", apiKey: encryptPlatformAiKeyAtRest(secret) }],
    ];
    const procs = await load();
    await procs.aiProviderDiscover({ input: { id: 1 } });
    expect(capturedDiscoveryKeys).toEqual([secret]);
    const testOut = (await procs.aiProviderTest({ input: { id: 1 } })) as { ok: boolean };
    expect(testOut.ok).toBe(true);
  });

  it("an undecryptable ciphertext is treated keyless (fail-closed, no broken Bearer)", async () => {
    selectQueue.sets = [[{ id: 1, slug: "groq", apiKey: "v1.broken.cipher.text" }]];
    const procs = await load();
    const out = (await procs.aiProviderTest({ input: { id: 1 } })) as { ok: boolean };
    expect(out.ok).toBe(false);
  });
});
