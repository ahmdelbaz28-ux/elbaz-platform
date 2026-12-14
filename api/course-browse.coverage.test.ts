/**
 * COVERAGE WAVE B — course-browse.ts executing tests.
 *
 * Public read-only catalog procedures executed against a scripted fake db and
 * a controllable cache (real cacheKeys/CACHE_TTL are preserved via
 * importOriginal; only getCache is swapped):
 *   • categories / testimonials — cache hit short-circuit + miss with write-back;
 *   • list — cache hit, cache-miss pagination math, search lane that bypasses
 *     the cache entirely;
 *   • bySlug — cache hit, not-found null, full detail assembly (category +
 *     published lessons) written back to the detail key;
 *   • stats — non-zero cache hit, raw SQL aggregate parsing (incl. avgRating →
 *     satisfactionRate), zero-row fallback.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const procedure = vi.hoisted(() => () => {
  const builder = {
    input: () => builder,
    use: () => builder,
    mutation: (handler: unknown) => handler,
    query: (handler: unknown) => handler,
  };
  return builder;
});
vi.mock("./middleware", () => ({
  adminQuery: procedure(),
  adminMutation: procedure(),
  authedQuery: procedure(),
  authQuery: procedure(),
  authMutation: procedure(),
  publicQuery: procedure(),
  publicMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection", () => ({ getDb: getDbMock, withTransaction: vi.fn(), db: getDbMock }));

const cacheHolder = vi.hoisted(() => ({ cache: null as unknown }));
vi.mock("./lib/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/cache")>();
  return { ...actual, getCache: () => cacheHolder.cache };
});

import { courseBrowseProcedures } from "./course-browse";

// ── Fakes ──────────────────────────────────────────────────────────────────
type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  offset: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
  innerJoin: (t?: unknown, c?: unknown) => FakeQuery;
  leftJoin: (t?: unknown, c?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.offset = () => base;
  base.orderBy = () => fakeQuery(rows);
  base.innerJoin = () => fakeQuery(rows);
  base.leftJoin = () => fakeQuery(rows);
  return base;
}

function fakeBrowseDb(opts: { selects?: unknown[][]; executeRows?: unknown[] } = {}) {
  const pendingSelects = [...(opts.selects ?? [])];
  return {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => {
        const rows = pendingSelects.length > 0 ? (pendingSelects.shift() as unknown[]) : [];
        return fakeQuery(rows);
      },
    }),
    execute: async () => [opts.executeRows ?? []],
  };
}

function fakeCache(store: Record<string, unknown> = {}) {
  const gets = vi.fn();
  const sets: Array<{ key: string; value: unknown; ttl: number }> = [];
  return {
    gets,
    sets,
    cache: {
      get: async (key: string) => {
        gets(key);
        return key in store ? store[key] : null;
      },
      set: async (key: string, value: unknown, ttl: number) => {
        sets.push({ key, value, ttl });
      },
    },
  };
}

let currentDb: ReturnType<typeof fakeBrowseDb>;
let currentCache: ReturnType<typeof fakeCache>;

const call = (name: keyof typeof courseBrowseProcedures, args: { ctx?: unknown; input?: unknown } = {}) =>
  (courseBrowseProcedures[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: undefined },
    input: args.input,
  });

beforeEach(() => {
  currentDb = fakeBrowseDb();
  currentCache = fakeCache();
  cacheHolder.cache = currentCache.cache;
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("categories + testimonials", () => {
  it("categories: a cache hit short-circuits the db entirely", async () => {
    const cached = [{ id: 1, nameEn: "Electrical" }];
    currentCache = fakeCache({ "courses:categories": cached });
    cacheHolder.cache = currentCache.cache;
    const result = (await call("categories")) as unknown[];
    expect(result).toEqual(cached);
    expect(currentCache.sets).toHaveLength(0);
  });

  it("categories: a miss reads the db (sortOrder asc) and writes back with CATEGORIES ttl", async () => {
    const rows = [{ id: 1, nameEn: "Electrical", sortOrder: 2 }];
    currentDb = fakeBrowseDb({ selects: [rows] });
    const result = (await call("categories")) as unknown[];
    expect(result).toEqual(rows);
    expect(currentCache.sets).toEqual([
      { key: "courses:categories", value: rows, ttl: 30 * 60 },
    ]);
  });

  it("testimonials: a miss reads published rows and writes back with TESTIMONIALS ttl", async () => {
    const rows = [{ id: 9, isPublished: true }];
    currentDb = fakeBrowseDb({ selects: [rows] });
    const result = (await call("testimonials")) as unknown[];
    expect(result).toEqual(rows);
    expect(currentCache.sets[0]!.key).toBe("content:testimonials");
    expect(currentCache.sets[0]!.ttl).toBe(15 * 60);
  });
});

describe("course list", () => {
  it("a cache hit returns the stored page without touching the db", async () => {
    const cached = { items: [{ id: 3 }], pagination: { page: 1, limit: 12, totalCount: 1, totalPages: 1 } };
    currentCache = fakeCache({ [`courses:list:${JSON.stringify({ page: 1, limit: 12 })}`]: cached });
    cacheHolder.cache = currentCache.cache;
    const result = (await call("list", { input: { page: 1, limit: 12 } })) as typeof cached;
    expect(result).toEqual(cached);
  });

  it("a cache miss runs count + page queries in parallel and computes pagination", async () => {
    const items = [{ id: 3, titleEn: "A" }, { id: 4, titleEn: "B" }];
    currentDb = fakeBrowseDb({ selects: [[{ total: 25 }], items] });
    const result = (await call("list", { input: { page: 2, limit: 2 } })) as {
      items: unknown[];
      pagination: { page: number; limit: number; totalCount: number; totalPages: number };
    };
    expect(result.items).toEqual(items);
    expect(result.pagination).toEqual({ page: 2, limit: 2, totalCount: 25, totalPages: 13 });
    expect(currentCache.sets[0]!.key).toContain("courses:list:");
    expect(currentCache.sets[0]!.value).toEqual(result);
  });

  it("a search request bypasses the cache on both sides (fresh results every time)", async () => {
    currentCache = fakeCache({ [`courses:list:${JSON.stringify({})}`]: { stale: true } });
    cacheHolder.cache = currentCache.cache;
    const items = [{ id: 3, titleEn: "Motor circuits" }];
    currentDb = fakeBrowseDb({ selects: [[{ total: 1 }], items] });
    const result = (await call("list", { input: { search: "motor%" } })) as { items: unknown[] };
    expect(result.items).toEqual(items);
    expect(currentCache.gets).not.toHaveBeenCalled();
    expect(currentCache.sets).toHaveLength(0);
  });
});

describe("course detail bySlug", () => {
  it("a cache hit returns the stored detail", async () => {
    const cached = { id: 3, slug: "intro", category: [{ id: 1 }], lessons: [] };
    currentCache = fakeCache({ "courses:detail:intro": cached });
    cacheHolder.cache = currentCache.cache;
    const result = (await call("bySlug", { input: { slug: "intro" } })) as typeof cached;
    expect(result).toEqual(cached);
  });

  it("an unknown or unpublished slug → null (and nothing cached)", async () => {
    currentDb = fakeBrowseDb({ selects: [[]] });
    const result = (await call("bySlug", { input: { slug: "ghost" } }));
    expect(result).toBeNull();
    expect(currentCache.sets).toHaveLength(0);
  });

  it("a published course returns the course row plus its category and published lessons (ordered)", async () => {
    const course = { id: 3, slug: "intro", categoryId: 1, titleEn: "Intro" };
    const category = [{ id: 1, nameEn: "Electrical" }];
    const lessons = [{ id: 10, courseId: 3, isFree: true }];
    currentDb = fakeBrowseDb({ selects: [[course], category, lessons] });
    const result = (await call("bySlug", { input: { slug: "intro" } })) as Record<string, unknown>;
    expect(result).toEqual({ ...course, category, lessons });
    expect(currentCache.sets[0]!.key).toBe("courses:detail:intro");
    expect(currentCache.sets[0]!.ttl).toBe(5 * 60);
  });
});

describe("stats", () => {
  it("a meaningful cache hit (any non-zero metric) is returned without a db round-trip", async () => {
    const cached = { totalCourses: 9, totalStudents: 40, totalLessons: 120, satisfactionRate: 88 };
    currentCache = fakeCache({ "site:stats": cached });
    cacheHolder.cache = currentCache.cache;
    const result = (await call("stats")) as typeof cached;
    expect(result).toEqual(cached);
  });

  it("parses the aggregate SQL row: counts coerced and avgRating mapped to a percentage", async () => {
    currentDb = fakeBrowseDb({
      executeRows: [{ totalCourses: 7, totalStudents: 100, totalLessons: 42, avgRating: "4.5" }],
    });
    const result = (await call("stats")) as Record<string, number>;
    expect(result).toEqual({ totalCourses: 7, totalStudents: 100, totalLessons: 42, satisfactionRate: 90 });
    expect(currentCache.sets[0]!.key).toBe("site:stats");
  });

  it("missing/empty aggregates degrade to zeros with satisfactionRate 0", async () => {
    currentDb = fakeBrowseDb({ executeRows: [] });
    const result = (await call("stats")) as Record<string, number>;
    expect(result).toEqual({ totalCourses: 0, totalStudents: 0, totalLessons: 0, satisfactionRate: 0 });
  });
});
