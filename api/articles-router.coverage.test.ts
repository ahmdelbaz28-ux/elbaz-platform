/**
 * WAVE-C COVERAGE — api/articles-router.ts
 *
 * Executes the blog/knowledge-base procedures against the established fake-db
 * pattern. Pins:
 *   • public list (category + escaped-search filters, parallel count), PUBLIC
 *     getBySlug — anonymous full-text read (owner directive 2026-12-27) with
 *     the fire-and-forget view bump (incl. swallowed failure), drafts stay
 *     null for every caller (published-only filter),
 *   • categories / adminList payloads,
 *   • create: slug sanitization + conflict suffix + buildSlug fallbacks
 *     (Latin title → kebab; non-Latin title → random article-* token), author
 *     attribution and first-publish stamp,
 *   • update: not-found error, first-publish stamp, unpublish clearing,
 *   • togglePublish and delete writes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Module-load mocks ────────────────────────────────────────────────────────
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
  publicQuery: procedure(),
  publicMutation: procedure(),
  authedQuery: procedure(),
  authMutation: procedure(),
  adminQuery: procedure(),
  adminMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

vi.mock("./lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { articles } from "@db/schema";
import { articlesRouter as ArticlesRouterModule } from "./articles-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = ArticlesRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: {
  rows?: Array<[unknown, Row[][]]>;
  insertResults?: Row[][];
  updateResults?: Row[][];
  rejectUpdates?: boolean;
} = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const writes: Array<{
    kind: "insert" | "update" | "delete";
    table: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];
  const selectCursor = new Map<unknown, number>();
  let insertCursor = 0;

  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      from: (table: unknown) => {
        const idx = selectCursor.get(table) ?? 0;
        selectCursor.set(table, idx + 1);
        const builder = {
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          offset: () => builder,
          groupBy: () => builder,
          innerJoin: () => builder,
          leftJoin: () => builder,
          then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
            const queue = rowsByTable.get(table);
            const rows =
              !queue || queue.length === 0 ? [] : queue[Math.min(idx, queue.length - 1)];
            Promise.resolve(rows).then(res, rej);
          },
        };
        return builder;
      },
    }),
    insert: (table: unknown) => {
      const next = () =>
        Promise.resolve(
          insertResults.length === 0
            ? [{ insertId: 1 }]
            : insertResults[Math.min(insertCursor++, insertResults.length - 1)],
        );
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) => next().then(res, rej),
        catch: (rej: (e: unknown) => void) => next().catch(rej),
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
          if (plan.rejectUpdates) return Promise.reject(new Error("db down"));
          return Promise.resolve([{}]);
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        writes.push({ kind: "delete", table, where: w });
        return Promise.resolve([]);
      },
    }),
  };
  return { db, writes };
}

const ARTICLE = {
  id: 3, slug: "grid-basics", titleAr: "أساسيات الشبكة", titleEn: "Grid Basics",
  isPublished: true, viewCount: 12,
};

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── public surface ──────────────────────────────────────────────────────────
describe("articles — public list & read", () => {
  it("list returns the light rows plus the parallel count (no filters)", async () => {
    const { db } = makeDb({
      rows: [[articles, [[{ id: 1 }, { id: 2 }], [{ cnt: 2 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: undefined });
    expect(out).toEqual({ items: [{ id: 1 }, { id: 2 }], total: 2 });
  });

  it("list with a search term builds the LIKE filter and still returns both payloads", async () => {
    const { db } = makeDb({
      rows: [[articles, [[{ id: 9 }], [{ cnt: 1 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: { search: "50_off", limit: 5, offset: 0 } });
    expect(out).toEqual({ items: [{ id: 9 }], total: 1 });
  });

  it("list accepts an explicit category filter other than 'all'", async () => {
    const { db } = makeDb({ rows: [[articles, [[], [{ cnt: 0 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: { category: "safety" } });
    expect(out).toEqual({ items: [], total: 0 });
  });

  it("getBySlug answers an ANONYMOUS caller with the full published article (owner directive 2026-12-27: open reading)", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[ARTICLE]]]] });
    getDbMock.mockReturnValue(db);
    // No ctx.user at all — exactly what a signed-out visitor / crawler sends.
    const out = await P.getBySlug({ ctx: {}, input: { slug: "grid-basics" } });
    expect(out).toMatchObject({ id: 3, slug: "grid-basics" });
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe("update");
  });

  it("getBySlug returns the full published article and fires the best-effort view bump", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[ARTICLE]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.getBySlug({ input: { slug: "grid-basics" } });
    expect(out).toMatchObject({ id: 3, slug: "grid-basics" });
    // fire-and-forget bump: allow the detached promise to resolve, then assert
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe("update");
    expect(writes[0].set).toHaveProperty("viewCount");
  });

  it("getBySlug returns null for an unknown/unpublished slug — drafts stay protected for EVERY caller", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[]]]] });
    getDbMock.mockReturnValue(db);
    // null (not UNAUTHORIZED) for anonymous — same answer as for members, so
    // the endpoint never distinguishes "draft exists" from "slug unknown".
    expect(await P.getBySlug({ ctx: {}, input: { slug: "nope" } })).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toHaveLength(0); // nothing to bump
  });

  it("getBySlug still answers when the view-counter write fails (counters are non-critical)", async () => {
    const { db } = makeDb({ rows: [[articles, [[ARTICLE]]]], rejectUpdates: true });
    getDbMock.mockReturnValue(db);
    const out = await P.getBySlug({ input: { slug: "grid-basics" } });
    expect(out).toMatchObject({ id: 3 }); // the catch(() => {}) lane swallowed the failure
    await new Promise((r) => setTimeout(r, 0));
  });

  it("categories returns the distinct category strings of published articles", async () => {
    const { db } = makeDb({
      rows: [[articles, [[{ category: "safety" }, { category: "grid" }, { category: null }]]]],
    });
    getDbMock.mockReturnValue(db);
    expect(await P.categories({})).toEqual(["safety", "grid"]); // nulls filtered
  });
});

// ─── admin surface ───────────────────────────────────────────────────────────
describe("articles — admin list & create", () => {
  it("adminList returns all rows (drafts included) with total = rows.length", async () => {
    const { db } = makeDb({
      rows: [[articles, [[{ id: 1, isPublished: true }, { id: 2, isPublished: false }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.adminList({}) as { total: number; items: Array<{ isPublished: boolean }> };
    expect(out.total).toBe(2);
    expect(out.items[1].isPublished).toBe(false);
  });

  it("create inserts the article with the provided slug, author attribution and publish stamp", async () => {
    const { db, writes } = makeDb({
      rows: [[articles, [[]]]],
      insertResults: [[{ insertId: 88 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: { user: { id: 5, name: "Ahmed" } },
      input: {
        titleAr: "مقال", titleEn: "Grid Basics", contentAr: "نص طويل",
        slug: "grid-basics", category: "grid", isPublished: true,
      },
    });
    expect(out).toEqual({ success: true, id: 88, slug: "grid-basics" });
    const values = writes[0].values as Record<string, unknown>;
    expect(values).toMatchObject({
      slug: "grid-basics",
      authorId: 5,
      authorName: "Ahmed",
      isPublished: true,
      publishedAt: expect.any(Date),
      readMinutes: expect.any(Number), // estimated from contentAr (no readMinutes input)
    });
  });

  it("create appends a random suffix when the slug is already taken", async () => {
    const { db, writes } = makeDb({
      rows: [[articles, [[{ id: 1 }]]]],
      insertResults: [[{ insertId: 89 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: {},
      input: { titleAr: "مقال", titleEn: "Grid Basics", contentAr: "نص", slug: "grid-basics" },
    }) as { success: boolean; slug: string };
    expect(out.success).toBe(true);
    expect(String(out.slug)).toMatch(/^grid-basics-[0-9a-f]{6}$/);
    expect((writes[0].values as Record<string, unknown>).slug).toBe(out.slug);
  });

  it("create builds a kebab-case slug from the Latin title when none was provided", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: {},
      input: { titleAr: "مقال", titleEn: "Safety First & Always!", contentAr: "نص" },
    }) as { slug: string };
    expect(out.slug).toBe("safety-first-always");
    expect((writes[0].values as Record<string, unknown>).slug).toBe("safety-first-always");
  });

  it("create falls back to a random article-* slug when the title has no latin base", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: {},
      input: { titleAr: "عنوان", titleEn: "عربي بالكامل", contentAr: "نص" },
    }) as { slug: string };
    expect(String(out.slug)).toMatch(/^article-[a-z0-9]+-[0-9a-f]{8}$/);
    expect((writes[0].values as Record<string, unknown>).slug).toBe(out.slug);
  });

  it("create stamps publishedAt=null for a draft and defaults the author to the platform owner", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: {},
      input: { titleAr: "م", titleEn: "Draft one", contentAr: "نص", isPublished: false },
    }) as { success: boolean };
    expect(out.success).toBe(true);
    const values = writes[0].values as Record<string, unknown>;
    expect(values.isPublished).toBe(false);
    expect(values.publishedAt).toBeNull();
    expect(values.authorName).toBe("Ahmed Elbaz");
    expect(values.authorId).toBeNull();
  });
});

// ─── update / toggle / delete ────────────────────────────────────────────────
describe("articles — admin update/toggle/delete", () => {
  const BASE = {
    titleAr: "م", titleEn: "T", contentAr: "c", category: "general",
    isPublished: false, sortOrder: 0,
  };

  it("update throws when the article does not exist", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.update({ input: { id: 9, ...BASE } })).rejects.toThrowError("Article not found");
    expect(writes).toHaveLength(0);
  });

  it("update stamps publishedAt on FIRST publish only (draft → published)", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[{ isPublished: false }]]]] });
    getDbMock.mockReturnValue(db);
    await P.update({ input: { id: 9, ...BASE, isPublished: true } });
    const set = writes[0].set as Record<string, unknown>;
    expect(set.isPublished).toBe(true);
    expect(set.publishedAt).toBeInstanceOf(Date);
  });

  it("update keeps the original publish stamp on re-save of an already-published article", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[{ isPublished: true }]]]] });
    getDbMock.mockReturnValue(db);
    await P.update({ input: { id: 9, ...BASE, isPublished: true } });
    const set = writes[0].set as Record<string, unknown>;
    expect(set.publishedAt).toBeUndefined(); // no re-stamp
  });

  it("update clears publishedAt when the article is unpublished", async () => {
    const { db, writes } = makeDb({ rows: [[articles, [[{ isPublished: true }]]]] });
    getDbMock.mockReturnValue(db);
    await P.update({ input: { id: 9, ...BASE, isPublished: false } });
    const set = writes[0].set as Record<string, unknown>;
    expect(set.publishedAt).toBeNull();
  });

  it("togglePublish stamps the publish date when turning ON", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.togglePublish({ input: { id: 4, isPublished: true } });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ isPublished: true, publishedAt: expect.any(Date) });
  });

  it("togglePublish clears the publish date when turning OFF", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.togglePublish({ input: { id: 4, isPublished: false } });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ isPublished: false, publishedAt: null });
  });

  it("delete removes the article row", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.delete({ input: { id: 4 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: articles, where: expect.anything() }]);
  });
});
