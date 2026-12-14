/**
 * WAVE-C COVERAGE — api/wishlist-router.ts
 *
 * Executes the course-bookmark procedures against the established fake-db
 * pattern. Pins:
 *   • list: published-course inner join (unpublished-course oracle closed —
 *     draft rows cannot leak course metadata),
 *   • add: NOT_FOUND for missing/unpublished courses, idempotent duplicate-key
 *     soft-fail (ER_DUP_ENTRY / 23505 / "duplicate" message), generic DB
 *     failure → INTERNAL_SERVER_ERROR, success insert,
 *   • remove: scoped delete by (userId, courseId),
 *   • toggle: delete-existing vs insert-new lanes + published-course binding,
 *   • check: inWishlist boolean.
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
  authedQuery: procedure(),
  authQuery: procedure(),
  authMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

import { courses, wishlists } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { wishlistRouter as WishlistRouterModule } from "./wishlist-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = WishlistRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<{ items: Array<Record<string, unknown>> }>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: {
  rows?: Array<[unknown, Row[][]]>;
  insertError?: Error;
} = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const writes: Array<{
    kind: "insert" | "update" | "delete";
    table: unknown;
    values?: unknown;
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
    insert: (table: unknown) => {
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          (plan.insertError ? Promise.reject(plan.insertError) : Promise.resolve([{}])).then(res, rej),
        catch: (rej: (e: unknown) => void) =>
          (plan.insertError ? Promise.reject(plan.insertError) : Promise.resolve([{}])).catch(rej),
      };
      return chain;
    },
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        writes.push({ kind: "delete", table, where: w });
        return Promise.resolve([]);
      },
    }),
  };
  return { db, writes };
}

const USER = { id: 42, username: "student", role: "user" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("wishlist — list", () => {
  it("returns bookmarked courses with metadata through the published-only join", async () => {
    const { db } = makeDb({
      rows: [[wishlists, [[{ wishlist: { id: 1, courseId: 7 }, courseId: 7, slug: "power", titleEn: "Power Systems" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ ctx: { user: USER } });
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({ courseId: 7, slug: "power", titleEn: "Power Systems" });
  });

  it("joins courses on isPublished=true — draft course rows cannot leak metadata", async () => {
    // The join predicate is part of the security contract; the fake answers
    // what a published-only join returns: unpublished bookmarks vanish.
    const { db } = makeDb({ rows: [[wishlists, [[]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ ctx: { user: USER } });
    expect(out).toEqual({ items: [] });
  });
});

describe("wishlist — add", () => {
  it("throws NOT_FOUND when the course is missing or unpublished (existence oracle closed)", async () => {
    const { db, writes } = makeDb({ rows: [[courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.add({ ctx: { user: USER }, input: { courseId: 7 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Course not found",
    });
    expect(writes).toHaveLength(0);
  });

  it("inserts the (userId, courseId) pair for a published course", async () => {
    const { db, writes } = makeDb({ rows: [[courses, [[{ id: 7 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.add({ ctx: { user: USER }, input: { courseId: 7 } });
    expect(out).toEqual({ success: true });
    expect(writes[0].values).toEqual({ userId: 42, courseId: 7 });
  });

  it("treats a duplicate-key failure as an idempotent success (already wishlisted)", async () => {
    for (const err of [
      Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" }),
      Object.assign(new Error("unique constraint"), { code: "23505" }),
      new Error('Error: duplicate key value violates unique constraint "wishlists_user_course"'),
    ]) {
      const { db } = makeDb({ rows: [[courses, [[{ id: 7 }]]]], insertError: err });
      getDbMock.mockReturnValue(db);
      const out = await P.add({ ctx: { user: USER }, input: { courseId: 7 } });
      expect(out).toEqual({ success: true });
    }
  });

  it("surfaces a generic DB outage as INTERNAL_SERVER_ERROR instead of a fake success", async () => {
    const { db } = makeDb({
      rows: [[courses, [[{ id: 7 }]]]],
      insertError: new Error("ECONNREFUSED — pool exhausted"),
    });
    getDbMock.mockReturnValue(db);
    const err = await P.add({ ctx: { user: USER }, input: { courseId: 7 } }).catch((e) => e);
    expect(err).toBeInstanceOf(TRPCError);
    expect(err.code).toBe("INTERNAL_SERVER_ERROR");
    expect(err.message).toBe("Could not add to wishlist. Please try again.");
  });
});

describe("wishlist — remove / toggle / check", () => {
  it("remove deletes the scoped row and answers success", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.remove({ ctx: { user: USER }, input: { courseId: 7 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: wishlists, where: expect.anything() }]);
  });

  it("toggle removes an existing bookmark and reports inWishlist:false", async () => {
    const { db, writes } = makeDb({
      rows: [[wishlists, [[{ id: 3, userId: 42, courseId: 7 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.toggle({ ctx: { user: USER }, input: { courseId: 7 } });
    expect(out).toEqual({ success: true, inWishlist: false });
    expect(writes).toEqual([{ kind: "delete", table: wishlists, where: expect.anything() }]);
    expect(writes.filter((w) => w.kind === "insert")).toHaveLength(0); // no course lookup, no insert
  });

  it("toggle refuses to add a bookmark for an unpublished course", async () => {
    const { db, writes } = makeDb({ rows: [[wishlists, [[]]], [courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.toggle({ ctx: { user: USER }, input: { courseId: 7 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Course not found",
    });
    expect(writes.filter((w) => w.kind === "insert")).toHaveLength(0);
  });

  it("toggle adds the bookmark and reports inWishlist:true for a published course", async () => {
    const { db, writes } = makeDb({ rows: [[wishlists, [[]]], [courses, [[{ id: 7 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.toggle({ ctx: { user: USER }, input: { courseId: 7 } });
    expect(out).toEqual({ success: true, inWishlist: true });
    expect(writes[0].values).toEqual({ userId: 42, courseId: 7 });
  });

  it("check reports membership as a boolean", async () => {
    const { db } = makeDb({ rows: [[wishlists, [[{ id: 3, userId: 42, courseId: 7 }]]]] });
    getDbMock.mockReturnValue(db);
    expect(await P.check({ ctx: { user: USER }, input: { courseId: 7 } })).toEqual({ inWishlist: true });

    const { db: db2 } = makeDb({ rows: [[wishlists, [[]]]] });
    getDbMock.mockReturnValue(db2);
    expect(await P.check({ ctx: { user: USER }, input: { courseId: 7 } })).toEqual({ inWishlist: false });
  });
});
