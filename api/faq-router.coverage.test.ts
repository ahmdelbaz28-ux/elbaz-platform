/**
 * WAVE-C COVERAGE — api/faq-router.ts
 *
 * Executes the FAQ procedures against the established fake-db pattern. Pins:
 *   • public list with in-memory category/search filtering (question+answer in
 *     both languages, case-insensitive), empty-filter default,
 *   • categories distinct read, adminList (drafts included),
 *   • incrementView atomic counter write,
 *   • create (insert + insertId), update (empty vs fields), delete.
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

import { faqEntries } from "@db/schema";
import { faqRouter as FaqRouterModule } from "./faq-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = FaqRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<{
    items: Array<Record<string, unknown>>;
    total: number;
  }>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: { rows?: Array<[unknown, Row[][]]>; insertResults?: Row[] } = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const writes: Array<{
    kind: "insert" | "update" | "delete";
    table: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];

  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      from: (table: unknown) => {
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
            const rows = !queue || queue.length === 0 ? [] : queue[0];
            Promise.resolve(rows).then(res, rej);
          },
        };
        return builder;
      },
    }),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    selectDistinct: (_selection?: unknown) => ({
      from: (table: unknown) => {
        const builder = {
          where: () => builder,
          orderBy: () => builder,
          then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
            const queue = rowsByTable.get(table);
            const rows = !queue || queue.length === 0 ? [] : queue[0];
            Promise.resolve(rows).then(res, rej);
          },
        };
        return builder;
      },
    }),
    insert: (table: unknown) => {
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          Promise.resolve(
            insertResults.length === 0 ? [{ insertId: 1 }] : insertResults,
          ).then(res, rej),
        catch: (rej: (e: unknown) => void) =>
          Promise.resolve(
            insertResults.length === 0 ? [{ insertId: 1 }] : insertResults,
          ).catch(rej),
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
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

const FAQ_A = {
  id: 1, category: "billing", sortOrder: 1, viewCount: 3,
  questionEn: "How do I pay?", questionAr: "كيف أدفع؟",
  answerEn: "Via the subscription page.", answerAr: "من صفحة الاشتراك.",
};
const FAQ_B = {
  id: 2, category: "technical", sortOrder: 2, viewCount: 0,
  questionEn: "Videos won't play", questionAr: "الفيديو لا يعمل",
  answerEn: "Try a modern browser.", answerAr: "استخدم متصفحًا حديثًا.",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("faq — public list", () => {
  it("returns all published entries when no filters are given", async () => {
    const { db } = makeDb({ rows: [[faqEntries, [[FAQ_A, FAQ_B]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: undefined });
    expect(out).toEqual({ items: [FAQ_A, FAQ_B], total: 2 });
  });

  it("filters by category (the 'all' pseudo-category is ignored)", async () => {
    const { db } = makeDb({ rows: [[faqEntries, [[FAQ_A, FAQ_B]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: { category: "billing" } });
    expect(out).toEqual({ items: [FAQ_A], total: 1 });
    const all = await P.list({ input: { category: "all" } });
    expect(all.total).toBe(2);
  });

  it("searches case-insensitively across both questions and both answers", async () => {
    const { db } = makeDb({ rows: [[faqEntries, [[FAQ_A, FAQ_B]]]] });
    getDbMock.mockReturnValue(db);
    const english = await P.list({ input: { search: "PAY" } });
    expect(english.items).toEqual([FAQ_A]);
    const arabic = await P.list({ input: { search: "متصفح" } });
    expect(arabic.items).toEqual([FAQ_B]);
    const answerHit = await P.list({ input: { search: "subscription" } });
    expect(answerHit.items).toEqual([FAQ_A]);
    const miss = await P.list({ input: { search: "nonexistent-topic" } });
    expect(miss).toEqual({ items: [], total: 0 });
  });

  it("combines category and search filters", async () => {
    const { db } = makeDb({ rows: [[faqEntries, [[FAQ_A, FAQ_B]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ input: { category: "technical", search: "browser" } });
    expect(out).toEqual({ items: [FAQ_B], total: 1 });
  });
});

describe("faq — reads & admin CRUD", () => {
  it("categories returns distinct published categories, nulls dropped", async () => {
    const { db } = makeDb({
      rows: [[faqEntries, [[{ category: "billing" }, { category: null }]]]],
    });
    getDbMock.mockReturnValue(db);
    expect(await P.categories({})).toEqual(["billing"]);
  });

  it("adminList returns every entry (drafts included) with total = length", async () => {
    const { db } = makeDb({
      rows: [[faqEntries, [[{ id: 1, isPublished: true }, { id: 2, isPublished: false }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.adminList({});
    expect(out.total).toBe(2);
    expect(out.items[1].isPublished).toBe(false);
  });

  it("incrementView issues the atomic +1 counter write", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.incrementView({ input: { id: 2 } });
    expect(out).toEqual({ success: true });
    expect(writes[0]).toEqual({
      kind: "update", table: faqEntries,
      set: { viewCount: expect.anything() }, where: expect.anything(),
    });
  });

  it("create inserts the entry verbatim and returns Number(insertId)", async () => {
    const { db, writes } = makeDb({ insertResults: [{ insertId: 44 }] });
    getDbMock.mockReturnValue(db);
    const input = {
      questionEn: "Q?", questionAr: "س؟", answerEn: "A.", answerAr: "ج.",
      category: "general", sortOrder: 0, isPublished: true,
    };
    const out = await P.create({ input });
    expect(out).toEqual({ success: true, id: 44 });
    expect(writes[0].values).toEqual(input);
  });

  it("update short-circuits without a write when only the id was provided", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.update({ input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });

  it("update writes only the provided fields", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.update({ input: { id: 1, answerEn: "Updated.", isPublished: false } });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ answerEn: "Updated.", isPublished: false });
  });

  it("delete removes the entry", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.delete({ input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: faqEntries, where: expect.anything() }]);
  });
});
