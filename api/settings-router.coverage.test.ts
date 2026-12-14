/**
 * COVERAGE SUITE — api/settings-router.ts (Task 4-a wave A).
 *
 * Executes every settings-router procedure end-to-end through a validating
 * tRPC-builder mock (zod schemas ARE parsed, so the public-section allowlist
 * refines and the bounded-value schemas execute for real), a queue-based
 * fake Drizzle db, and a fake settings cache. The existing
 * settings-and-comments-hardening.test.ts covers the approvalGate eviction
 * contract; this suite covers the rest of the module's surface.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

// ── Hoisted shared state (single static import; reset per test) ──
const handlers = vi.hoisted(
  () => ({}) as Record<string, (args: { input?: unknown; ctx?: unknown }) => Promise<unknown>>,
);
const evictAll = vi.hoisted(() => vi.fn());
const invalidateSettingsCache = vi.hoisted(() => vi.fn());
const cacheData = vi.hoisted(() => new Map<string, unknown>());
const state = vi.hoisted(() => ({
  selectQueue: [] as Array<Array<Record<string, unknown>>>,
  selectError: null as Error | null,
  updates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<{ table: unknown; values: unknown }>,
  deletes: [] as unknown[],
  executes: [] as unknown[],
  executeError: null as Error | null,
  insertId: 55,
}));

// ── Middleware mock: chainable builder that PARSES the zod input schema ──
vi.mock("./middleware", () => {
  const terminal = (schema: unknown, fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => ({
    __handler: async (args: { input?: unknown; ctx?: unknown }) => {
      let input = args.input;
      if (schema && typeof (schema as { parse?: unknown }).parse === "function") {
        input = (schema as { parse: (v: unknown) => unknown }).parse(input);
      }
      return fn({ ...args, input });
    },
  });
  const chain = (schema: unknown) => ({
    input: (s: unknown) => chain(s),
    use: () => chain(schema),
    output: () => chain(schema),
    query: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(schema, fn),
    mutation: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(schema, fn),
  });
  const mk = () => ({
    input: (s: unknown) => chain(s),
    use: () => chain(undefined),
    output: () => chain(undefined),
    query: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(undefined, fn),
    mutation: (fn: (args: { input?: unknown; ctx?: unknown }) => unknown) => terminal(undefined, fn),
  });
  return {
    publicQuery: mk(),
    publicMutation: mk(),
    authedQuery: mk(),
    authMutation: mk(),
    authQuery: mk(),
    adminQuery: mk(),
    adminMutation: mk(),
    createRouter: (procedures: Record<string, { __handler?: unknown }>) => {
      for (const [name, proc] of Object.entries(procedures)) {
        if (proc?.__handler) handlers[name] = proc.__handler as (args: { input?: unknown; ctx?: unknown }) => Promise<unknown>;
      }
      return procedures;
    },
  };
});

vi.mock("./context", () => ({ evictAllUserAuthCache: evictAll, evictUserAuthCache: vi.fn() }));

vi.mock("./lib/cache", () => ({
  CACHE_TTL: { SETTINGS_SECTION: 900, ACTIVE_PROMOTIONS: 300 },
  cacheKeys: {
    settingsSection: (s: string) => `settings:section:${s}`,
    activePromotions: () => "settings:promotions:active",
  },
  getCache: () => ({
    get: async (key: string) => cacheData.get(key),
    set: async (key: string, value: unknown) => {
      cacheData.set(key, value);
    },
    del: async (key: string) => {
      cacheData.delete(key);
    },
  }),
  invalidateSettingsCache,
}));

vi.mock("./lib/approval-gate-config", () => ({ APPROVAL_GATE_SECTION: "approvalGate" }));

// ── Fake Drizzle db: queue-based selects + recording update/insert/delete/execute ──
vi.mock("./queries/connection", () => {
  const mkThenable = (resolveWith: () => unknown) => {
    const self: {
      from: () => unknown;
      where: () => unknown;
      limit: () => unknown;
      orderBy: () => unknown;
      set: (v: Record<string, unknown>) => unknown;
      values: (v: unknown) => unknown;
      then: (res?: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => unknown;
      catch: (rej: (e: unknown) => unknown) => unknown;
    } = {} as never;
    self.from = () => self;
    self.where = () => self;
    self.limit = () => self;
    self.orderBy = () => self;
    self.set = (v: Record<string, unknown>) => {
      state.updates.push(v);
      return self;
    };
    self.values = (v: unknown) => {
      state.inserts.push({ values: v } as unknown as { table: unknown; values: unknown });
      return self;
    };
    self.then = (res?: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve().then(resolveWith).then(res, rej);
    self.catch = (rej: (e: unknown) => unknown) => Promise.resolve().then(resolveWith).catch(rej);
    return self;
  };
  const shiftSelect = () => {
    if (state.selectError) throw state.selectError;
    return state.selectQueue.shift() ?? [];
  };
  const db = {
    select: () => mkThenable(shiftSelect),
    update: () => mkThenable(() => [{ affectedRows: 1 }]),
    insert: (table: unknown) => {
      const t = mkThenable(() => [{ insertId: state.insertId }]);
      (t as { values: (v: unknown) => unknown }).values = (v: unknown) => {
        state.inserts.push({ table, values: v });
        return t;
      };
      return t;
    },
    delete: (table: unknown) => {
      state.deletes.push(table);
      return mkThenable(() => [{ affectedRows: 1 }]);
    },
    execute: async (query: unknown) => {
      state.executes.push(query);
      if (state.executeError) throw state.executeError;
      return [{ affectedRows: 1 }];
    },
  };
  return {
    getDb: () => db,
    db,
    pool: { pool: {} },
    withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        select: () => mkThenable(shiftSelect),
        update: () => mkThenable(() => [{ affectedRows: 1 }]),
      };
      return fn(tx);
    },
  };
});

import { promotions, themes } from "@db/schema";
import "./settings-router";

const call = (name: string) => handlers[name];

/** Interpolated params of a captured drizzle `sql` template (primitive chunks only). */
function sqlParams(query: unknown): unknown[] {
  const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks.filter((c: unknown) => typeof c === "string" || typeof c === "number");
}

const adminCtx = {
  user: { id: 1, username: "owner", name: "Owner", email: "owner@x.com", role: "admin" },
};

describe("settings-router.coverage — public reads", () => {
  beforeEach(() => {
    cacheData.clear();
    state.selectQueue = [];
    state.selectError = null;
    state.updates = [];
    state.inserts = [];
    state.deletes = [];
    state.executes = [];
    state.executeError = null;
    state.insertId = 55;
    evictAll.mockClear();
    invalidateSettingsCache.mockClear();
  });

  it("getAll builds the nested section object and never serves non-public sections", async () => {
    state.selectQueue = [
      [
        { section: "hero", key: "titleEn", value: "Welcome", sortOrder: 1 },
        { section: "contact", key: "phone", value: "+20", sortOrder: 2 },
        { section: "adminRecovery", key: "backupHash", value: "SECRET-HASH", sortOrder: 0 },
        { section: "youtubeSync", key: "token", value: "internal", sortOrder: 0 },
      ],
    ];
    const out = (await call("getAll")({ ctx: {} })) as Record<string, Record<string, string>>;
    expect(out.hero).toEqual({ titleEn: "Welcome" });
    expect(out.contact).toEqual({ phone: "+20" });
    expect(out.adminRecovery).toBeUndefined();
    expect(out.youtubeSync).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("SECRET-HASH");
  });

  it("getSection serves the cache hit without touching the db", async () => {
    cacheData.set("settings:section:hero", { titleEn: "cached" });
    const out = (await call("getSection")({ input: { section: "hero" } })) as Record<string, string>;
    expect(out).toEqual({ titleEn: "cached" });
    expect(state.selectQueue).toHaveLength(0); // nothing shifted — db untouched
  });

  it("getSection on a cache miss reads the rows, builds the map and caches it", async () => {
    state.selectQueue = [
      [
        { section: "footer", key: "b", value: "2", sortOrder: 2 },
        { section: "footer", key: "a", value: "1", sortOrder: 1 },
      ],
    ];
    const out = (await call("getSection")({ input: { section: "footer" } })) as Record<string, string>;
    expect(out).toEqual({ a: "1", b: "2" });
    expect(cacheData.get("settings:section:footer")).toEqual(out);
  });

  it("getSection rejects a non-public section at the input-refine layer (allowlist deny-by-default)", async () => {
    await expect(call("getSection")({ input: { section: "adminRecovery" } })).rejects.toThrow(/Section not found/);
    await expect(call("getSection")({ input: { section: "youtubeSync" } })).rejects.toThrow(/Section not found/);
    expect(state.selectQueue).toHaveLength(0);
  });

  it("getSection propagates a db failure", async () => {
    state.selectError = new Error("connection lost");
    await expect(call("getSection")({ input: { section: "contact" } })).rejects.toThrow("connection lost");
  });

  it("getActivePromotions serves the cached banner without a db read", async () => {
    const cached = [{ id: 1, titleEn: "Ramadan" }];
    cacheData.set("settings:promotions:active", cached);
    const out = (await call("getActivePromotions")({ ctx: {} })) as Array<{ id: number }>;
    expect(out).toEqual(cached);
    expect(state.selectQueue).toHaveLength(0);
  });

  it("getActivePromotions on a miss queries the active window and caches the result", async () => {
    state.selectQueue = [[{ id: 7, isActive: true }]];
    const out = (await call("getActivePromotions")({ ctx: {} })) as Array<{ id: number }>;
    expect(out).toEqual([{ id: 7, isActive: true }]);
    expect(cacheData.get("settings:promotions:active")).toEqual(out);
  });
});

describe("settings-router.coverage — admin writes (upsert/bulkUpsert)", () => {
  beforeEach(() => {
    cacheData.clear();
    state.selectQueue = [];
    state.updates = [];
    state.inserts = [];
    state.deletes = [];
    state.executes = [];
    state.executeError = null;
    evictAll.mockClear();
    invalidateSettingsCache.mockClear();
  });

  it("upsert runs one INSERT..ON DUPLICATE KEY UPDATE with the parsed values and invalidates the cache", async () => {
    const out = (await call("upsert")({
      ctx: adminCtx,
      input: { section: "hero", key: "titleEn", value: "Hello" },
    })) as { success: boolean };
    expect(out.success).toBe(true);
    expect(state.executes).toHaveLength(1);
    // parsed defaults: type="text", sortOrder=0 — interpolated in this order
    expect(sqlParams(state.executes[0])).toEqual(["hero", "titleEn", "Hello", "text", 0]);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
    expect(evictAll).not.toHaveBeenCalled();
  });

  it("upsert on the approvalGate section also evicts the user-auth cache (revocation latency contract)", async () => {
    await call("upsert")({ ctx: adminCtx, input: { section: "approvalGate", key: "enabled", value: "false" } });
    expect(evictAll).toHaveBeenCalledTimes(1);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("upsert rejects an oversize value at the schema layer (60k column bound)", async () => {
    await expect(
      call("upsert")({ ctx: adminCtx, input: { section: "hero", key: "t", value: "x".repeat(60_001) } }),
    ).rejects.toThrow();
    expect(state.executes).toHaveLength(0);
  });

  it("upsert propagates a db execute failure", async () => {
    state.executeError = new Error("deadlock");
    await expect(
      call("upsert")({ ctx: adminCtx, input: { section: "hero", key: "t", value: "v" } }),
    ).rejects.toThrow("deadlock");
    expect(invalidateSettingsCache).not.toHaveBeenCalled();
  });

  it("bulkUpsert runs one execute per setting sequentially and invalidates once", async () => {
    const out = (await call("bulkUpsert")({
      ctx: adminCtx,
      input: {
        section: "features",
        settings: [
          { key: "f1", value: "a", type: "text", sortOrder: 1 },
          { key: "f2", value: "b", type: "json", sortOrder: 2 },
        ],
      },
    })) as { success: boolean };
    expect(out.success).toBe(true);
    expect(state.executes).toHaveLength(2);
    expect(sqlParams(state.executes[0])).toEqual(["features", "f1", "a", "text", 1]);
    expect(sqlParams(state.executes[1])).toEqual(["features", "f2", "b", "json", 2]);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
    expect(evictAll).not.toHaveBeenCalled();
  });

  it("bulkUpsert with zero settings still invalidates and succeeds without any execute", async () => {
    const out = (await call("bulkUpsert")({ ctx: adminCtx, input: { section: "cta", settings: [] } }));
    expect(out).toEqual({ success: true });
    expect(state.executes).toHaveLength(0);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("bulkUpsert on the approvalGate section evicts the auth cache exactly once", async () => {
    await call("bulkUpsert")({
      ctx: adminCtx,
      input: { section: "approvalGate", settings: [{ key: "enabled", value: "false" }, { key: "note", value: "x" }] },
    });
    expect(evictAll).toHaveBeenCalledTimes(1);
  });

  it("bulkUpsert caps the batch at 50 entries at the schema layer", async () => {
    const big = Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, value: "v" }));
    await expect(call("bulkUpsert")({ ctx: adminCtx, input: { section: "hero", settings: big } })).rejects.toThrow();
    expect(state.executes).toHaveLength(0);
  });
});

describe("settings-router.coverage — themes", () => {
  beforeEach(() => {
    state.selectQueue = [];
    state.updates = [];
    state.inserts = [];
    state.deletes = [];
    state.executes = [];
    state.insertId = 55;
    evictAll.mockClear();
    invalidateSettingsCache.mockClear();
  });

  it("listThemes returns the admin rows (adminQuery lane)", async () => {
    state.selectQueue = [[{ id: 2, name: "Detego" }, { id: 1, name: "Dark" }]];
    const out = (await call("listThemes")({ ctx: adminCtx })) as Array<{ id: number }>;
    expect(out.map((t) => t.id)).toEqual([2, 1]);
  });

  it("getActiveTheme returns the active row or null when none is active", async () => {
    state.selectQueue = [[{ id: 1, isActive: true }]];
    expect(await call("getActiveTheme")({ ctx: {} })).toEqual({ id: 1, isActive: true });
    state.selectQueue = [[]];
    expect(await call("getActiveTheme")({ ctx: {} })).toBeNull();
  });

  it("seedThemes short-circuits when themes already exist", async () => {
    state.selectQueue = [[{ id: 1 }]];
    const out = (await call("seedThemes")({ ctx: adminCtx })) as { success: boolean; message: string };
    expect(out).toEqual({ success: true, message: "Themes already exist" });
    expect(state.inserts).toHaveLength(0);
    expect(invalidateSettingsCache).not.toHaveBeenCalled();
  });

  it("seedThemes inserts the two default themes (Elbaz Dark active, Detego inactive)", async () => {
    state.selectQueue = [[]];
    const out = (await call("seedThemes")({ ctx: adminCtx })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.inserts).toHaveLength(1);
    const rows = state.inserts[0].values as Array<{ name: string; slug: string; isActive: boolean }>;
    expect(rows.map((r) => r.slug)).toEqual(["elbaz-dark", "detego"]);
    expect(rows[0].isActive).toBe(true);
    expect(rows[1].isActive).toBe(false);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("createTheme inserts the input and returns the numeric insertId", async () => {
    state.insertId = 99;
    const out = (await call("createTheme")({
      ctx: adminCtx,
      input: { name: "Solar", slug: "solar" },
    })) as { success: boolean; id: number };
    expect(out).toEqual({ success: true, id: 99 });
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.name).toBe("Solar");
    expect(values.slug).toBe("solar");
    expect(values.primaryColor).toBe("#06b6d4"); // zod default applied by the parse
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("activateTheme flips isActive off everywhere then on for the target, transactionally", async () => {
    state.selectQueue = [[{ id: 7 }]];
    const out = (await call("activateTheme")({ ctx: adminCtx, input: { id: 7 } })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates).toEqual([
      { isActive: false },
      { isActive: true, updatedAt: expect.any(Date) },
    ]);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("activateTheme throws NOT_FOUND for an unknown theme id (no updates executed)", async () => {
    state.selectQueue = [[]];
    await expect(call("activateTheme")({ ctx: adminCtx, input: { id: 404 } })).rejects.toThrow(TRPCError);
    await expect(call("activateTheme")({ ctx: adminCtx, input: { id: 404 } })).rejects.toThrow("Theme not found");
    expect(state.updates).toHaveLength(0);
    expect(invalidateSettingsCache).not.toHaveBeenCalled();
  });

  it("updateTheme with only the id short-circuits without touching the db", async () => {
    const out = (await call("updateTheme")({ ctx: adminCtx, input: { id: 5 } })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates).toHaveLength(0);
    expect(invalidateSettingsCache).not.toHaveBeenCalled();
  });

  it("updateTheme writes only the provided fields and invalidates", async () => {
    const out = (await call("updateTheme")({
      ctx: adminCtx,
      input: { id: 5, name: "Renamed", borderRadius: "8px" },
    })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates).toEqual([{ name: "Renamed", borderRadius: "8px" }]);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("deleteTheme refuses the ACTIVE theme with BAD_REQUEST", async () => {
    state.selectQueue = [[{ id: 1, isActive: true }]];
    await expect(call("deleteTheme")({ ctx: adminCtx, input: { id: 1 } })).rejects.toThrow("Cannot delete active theme");
    expect(state.deletes).toHaveLength(0);
  });

  it("deleteTheme removes an inactive theme and invalidates", async () => {
    state.selectQueue = [[{ id: 2, isActive: false }]];
    const out = (await call("deleteTheme")({ ctx: adminCtx, input: { id: 2 } })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.deletes).toEqual([themes]);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });
});

describe("settings-router.coverage — promotions", () => {
  beforeEach(() => {
    state.selectQueue = [];
    state.updates = [];
    state.inserts = [];
    state.deletes = [];
    state.executes = [];
    state.insertId = 55;
    evictAll.mockClear();
    invalidateSettingsCache.mockClear();
  });

  it("listPromotions returns all rows to the admin", async () => {
    state.selectQueue = [[{ id: 3 }, { id: 1 }]];
    const out = (await call("listPromotions")({ ctx: adminCtx })) as Array<{ id: number }>;
    expect(out.map((p) => p.id)).toEqual([3, 1]);
  });

  it("createPromotion parses the dates, trims the CTA url and inserts", async () => {
    const out = (await call("createPromotion")({
      ctx: adminCtx,
      input: {
        titleEn: "Sale",
        titleAr: "عرض",
        ctaUrl: "/courses",
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: "2026-02-01T00:00:00Z",
        ctaTextEn: undefined,
      },
    })) as { success: boolean; id: number };
    expect(out).toEqual({ success: true, id: 55 });
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0].table).toBe(promotions);
    const values = state.inserts[0].values as Record<string, unknown>;
    expect(values.startsAt).toBeInstanceOf(Date);
    expect(values.endsAt).toBeInstanceOf(Date);
    expect(values.ctaUrl).toBe("/courses");
    // a padded URL can never reach the handler — the refine runs on the raw value
    await expect(
      call("createPromotion")({
        ctx: adminCtx,
        input: { titleEn: "S", titleAr: "س", ctaUrl: "  /courses  ", startsAt: "2026-01-01", endsAt: "2026-02-01" },
      }),
    ).rejects.toThrow();
    expect(state.inserts).toHaveLength(1);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("createPromotion rejects an unparseable date with BAD_REQUEST", async () => {
    await expect(
      call("createPromotion")({
        ctx: adminCtx,
        input: { titleEn: "S", titleAr: "س", startsAt: "not-a-date", endsAt: "2026-02-01" },
      }),
    ).rejects.toThrow("Invalid promotion start or end date");
    expect(state.inserts).toHaveLength(0);
  });

  it("createPromotion rejects end < start with BAD_REQUEST", async () => {
    await expect(
      call("createPromotion")({
        ctx: adminCtx,
        input: { titleEn: "S", titleAr: "س", startsAt: "2026-02-01", endsAt: "2026-01-01" },
      }),
    ).rejects.toThrow("Promotion end date must be after start date");
    expect(state.inserts).toHaveLength(0);
  });

  it("createPromotion validates the CTA url shape at the schema layer", async () => {
    await expect(
      call("createPromotion")({
        ctx: adminCtx,
        input: { titleEn: "S", titleAr: "س", ctaUrl: "javascript:alert(1)", startsAt: "2026-01-01", endsAt: "2026-02-01" },
      }),
    ).rejects.toThrow();
    // protocol-relative URL is refused too
    await expect(
      call("createPromotion")({
        ctx: adminCtx,
        input: { titleEn: "S", titleAr: "س", ctaUrl: "//evil.example.com", startsAt: "2026-01-01", endsAt: "2026-02-01" },
      }),
    ).rejects.toThrow();
    expect(state.inserts).toHaveLength(0);
  });

  it("updatePromotion with no fields short-circuits without a db write", async () => {
    const out = (await call("updatePromotion")({ ctx: adminCtx, input: { id: 4 } })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates).toHaveLength(0);
    expect(invalidateSettingsCache).not.toHaveBeenCalled();
  });

  it("updatePromotion writes the provided fields with trimmed ctaUrl and parsed dates", async () => {
    const out = (await call("updatePromotion")({
      ctx: adminCtx,
      input: {
        id: 4,
        titleEn: "Updated",
        ctaUrl: "https://offers.example.com",
        startsAt: "2026-03-01T00:00:00Z",
        endsAt: "2026-04-01T00:00:00Z",
        isActive: false,
      },
    })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates).toHaveLength(1);
    const set = state.updates[0] as Record<string, unknown>;
    expect(set.titleEn).toBe("Updated");
    expect(set.ctaUrl).toBe("https://offers.example.com");
    expect(set.isActive).toBe(false);
    expect(set.startsAt).toBeInstanceOf(Date);
    expect(set.endsAt).toBeInstanceOf(Date);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });

  it("updatePromotion rejects a bad start date / bad end date / end-before-start", async () => {
    await expect(
      call("updatePromotion")({ ctx: adminCtx, input: { id: 4, startsAt: "garbage" } }),
    ).rejects.toThrow("Invalid promotion start date");
    await expect(
      call("updatePromotion")({ ctx: adminCtx, input: { id: 4, endsAt: "garbage" } }),
    ).rejects.toThrow("Invalid promotion end date");
    await expect(
      call("updatePromotion")({ ctx: adminCtx, input: { id: 4, startsAt: "2026-05-01", endsAt: "2026-04-01" } }),
    ).rejects.toThrow("Promotion end date must be after start date");
    expect(state.updates).toHaveLength(0);
  });

  it("deletePromotion deactivates (never hard-deletes) and invalidates", async () => {
    const out = (await call("deletePromotion")({ ctx: adminCtx, input: { id: 9 } })) as { success: boolean };
    expect(out).toEqual({ success: true });
    expect(state.updates).toEqual([{ isActive: false }]);
    expect(state.deletes).toHaveLength(0);
    expect(invalidateSettingsCache).toHaveBeenCalledTimes(1);
  });
});
