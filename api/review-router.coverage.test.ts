/**
 * WAVE-C COVERAGE — api/review-router.ts
 *
 * Executes the course-review procedures against the established fake-db
 * pattern. Pins:
 *   • public listByCourse (published-only, joined reviewer identity) and the
 *     public courseAverage (avg/total math incl. the zero-review lane),
 *   • myReview found/null lanes,
 *   • create: publish-gate NOT_FOUND, premium-course FORBIDDEN without an
 *     active enrollment, update-existing vs insert-new actions,
 *   • delete: NOT_FOUND, FORBIDDEN for other users' reviews, admin override,
 *   • adminList (with/without courseId filter, hidden reviews included) and
 *     adminTogglePublish flipping isPublished.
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
  authQuery: procedure(),
  authMutation: procedure(),
  adminQuery: procedure(),
  adminMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

const activeEnrollmentWhere = vi.hoisted(() => vi.fn(() => ({ __enrollment: true })));
vi.mock("./lib/enrollment", () => ({ activeEnrollmentWhere }));

import { courses, enrollments, reviews } from "@db/schema";
import { reviewRouter as ReviewRouterModule } from "./review-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = ReviewRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: { rows?: Array<[unknown, Row[][]]>; insertResults?: Row[][] } = {}) {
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
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          Promise.resolve(insertResults.length === 0 ? [{}] : insertResults).then(res, rej),
        catch: (rej: (e: unknown) => void) =>
          Promise.resolve(insertResults.length === 0 ? [{}] : insertResults).catch(rej),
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

const USER = { id: 42, username: "student", role: "user" };
const ADMIN = { id: 1, username: "owner", role: "admin" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("review — public read surface", () => {
  it("listByCourse returns published reviews with joined reviewer identity + total", async () => {
    const { db } = makeDb({
      rows: [
        [reviews, [
          [{ total: 1 }],
          [{ id: 1, rating: 5, comment: "excellent", userName: "Ali", userUsername: "ali", userAvatar: "data:img" }],
        ]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.listByCourse({ input: { courseId: 1, page: 1, limit: 20 } }) as { items: unknown[]; total: number };
    expect(out.items[0]).toMatchObject({ rating: 5, userName: "Ali", userAvatar: "data:img" });
    expect(out.total).toBe(1);
  });

  it("courseAverage computes the numeric average when reviews exist", async () => {
    const { db } = makeDb({ rows: [[reviews, [[{ avg: "4.5", total: 2 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.courseAverage({ input: { courseId: 1 } });
    expect(out).toEqual({ average: 4.5, total: 2 });
  });

  it("courseAverage answers 0/0 for a course with no reviews", async () => {
    const { db } = makeDb({ rows: [[reviews, [[{ avg: 0, total: 0 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.courseAverage({ input: { courseId: 1 } });
    expect(out).toEqual({ average: 0, total: 0 });
  });
});

describe("review — myReview", () => {
  it("returns the caller's own review for the course", async () => {
    const { db } = makeDb({ rows: [[reviews, [[{ id: 8, rating: 4, userId: 42 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.myReview({ ctx: { user: USER }, input: { courseId: 1 } });
    expect(out).toMatchObject({ id: 8 });
  });

  it("returns null when the caller has not reviewed yet", async () => {
    const { db } = makeDb({ rows: [[reviews, [[]]]] });
    getDbMock.mockReturnValue(db);
    expect(await P.myReview({ ctx: { user: USER }, input: { courseId: 1 } })).toBeNull();
  });
});

describe("review — create", () => {
  it("throws NOT_FOUND for a missing or unpublished course", async () => {
    const { db } = makeDb({ rows: [[courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      P.create({ ctx: { user: USER }, input: { courseId: 1, rating: 5 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Course not found" });
  });

  it("refuses an anonymous (unenrolled) review of a premium course with FORBIDDEN", async () => {
    const { db } = makeDb({
      rows: [[courses, [[{ id: 1, isPublished: true, isPremium: true }]]], [enrollments, [[]]]],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.create({ ctx: { user: USER }, input: { courseId: 1, rating: 5 } }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "يجب التسجيل في الدورة قبل إضافة تقييم",
    });
    expect(activeEnrollmentWhere).toHaveBeenCalledWith(42, 1);
  });

  it("allows a premium-course review once an active enrollment exists", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, isPublished: true, isPremium: true }]]],
        [enrollments, [[{ id: 3 }]]],
        [reviews, [[]]],
      ],
      insertResults: [[{}]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.create({ ctx: { user: USER }, input: { courseId: 1, rating: 5, comment: "great" } });
    expect(out).toEqual({ success: true, action: "created" });
    expect(writes[0].values).toEqual({ userId: 42, courseId: 1, rating: 5, comment: "great" });
  });

  it("free published courses skip the enrollment gate entirely", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, isPublished: true, isPremium: false }]]],
        [reviews, [[]]],
      ],
      insertResults: [[{}]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.create({ ctx: { user: USER }, input: { courseId: 1, rating: 3 } });
    expect(out).toEqual({ success: true, action: "created" });
    expect(activeEnrollmentWhere).not.toHaveBeenCalled();
    expect((writes[0].values as Record<string, unknown>).comment).toBeNull(); // comment || null
  });

  it("updates the existing review in place when the user already reviewed the course", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, isPublished: true, isPremium: false }]]],
        [reviews, [[{ id: 8 }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.create({ ctx: { user: USER }, input: { courseId: 1, rating: 2, comment: "changed mind" } });
    expect(out).toEqual({ success: true, action: "updated" });
    expect(writes[0].kind).toBe("update");
    expect(writes[0].set).toMatchObject({ rating: 2, comment: "changed mind", updatedAt: expect.any(Date) });
  });
});

describe("review — delete", () => {
  it("throws NOT_FOUND for a missing review", async () => {
    const { db } = makeDb({ rows: [[reviews, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.delete({ ctx: { user: USER }, input: { id: 1 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Review not found",
    });
  });

  it("refuses to delete someone else's review with FORBIDDEN", async () => {
    const { db, writes } = makeDb({ rows: [[reviews, [[{ userId: 99 }]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.delete({ ctx: { user: USER }, input: { id: 1 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Not your review",
    });
    expect(writes).toHaveLength(0);
  });

  it("lets the owner delete their own review", async () => {
    const { db, writes } = makeDb({ rows: [[reviews, [[{ userId: 42 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.delete({ ctx: { user: USER }, input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: reviews, where: expect.anything() }]);
  });

  it("lets an admin delete any review (moderation override)", async () => {
    const { db, writes } = makeDb({ rows: [[reviews, [[{ userId: 99 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.delete({ ctx: { user: ADMIN }, input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: reviews, where: expect.anything() }]);
  });
});

describe("review — admin moderation", () => {
  it("adminList returns ALL reviews (hidden included) with the joined course title", async () => {
    const { db } = makeDb({
      rows: [
        [reviews, [
          [{ total: 1 }],
          [{ id: 1, isPublished: false, courseTitle: "Power Systems" }],
        ]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.adminList({ input: { page: 1, limit: 20, courseId: 5 } }) as { items: unknown[]; total: number };
    expect(out.items[0]).toMatchObject({ id: 1, isPublished: false, courseTitle: "Power Systems" });
    expect(out.total).toBe(1);
  });

  it("adminList works without the courseId filter too", async () => {
    const { db } = makeDb({ rows: [[reviews, [[{ total: 0 }], []]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.adminList({ input: { page: 1, limit: 20 } });
    expect(out).toEqual({ items: [], total: 0 });
  });

  it("adminTogglePublish throws NOT_FOUND for a missing review", async () => {
    const { db } = makeDb({ rows: [[reviews, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.adminTogglePublish({ input: { id: 1 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Review not found",
    });
  });

  it("adminTogglePublish flips a hidden review back to published", async () => {
    const { db, writes } = makeDb({ rows: [[reviews, [[{ isPublished: false }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.adminTogglePublish({ input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ isPublished: true });
  });

  it("adminTogglePublish hides a published review (moderation takedown)", async () => {
    const { db, writes } = makeDb({ rows: [[reviews, [[{ isPublished: true }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.adminTogglePublish({ input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ isPublished: false });
  });
});
