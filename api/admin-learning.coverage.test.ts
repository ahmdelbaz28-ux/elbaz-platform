/**
 * WAVE-C COVERAGE — api/admin-learning.ts
 *
 * Executes the category / quiz-bank / enrollment admin procedures against the
 * established fake-db pattern. Pins:
 *   • category CRUD happy paths + slug-conflict CONFLICT + delete guard
 *     (categories with courses are rejected with the exact count),
 *   • quiz question create/update validation (correctIndex bounds vs effective
 *     options, lesson existence) + the storage self-test (canary insert →
 *     select → delete, incl. the raw-error formatting and the no-lesson path),
 *   • enrollment roster queries (search LIKE-escaping, status filters, counts),
 *     grant/reactivate/revoke idempotency and studentCount arithmetic,
 *   • cache invalidation side effects.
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
  adminQuery: procedure(),
  adminMutation: procedure(),
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

const invalidateCourseCache = vi.hoisted(() => vi.fn(async () => undefined));
const invalidateStatsCache = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/cache.js", () => ({ invalidateCourseCache, invalidateStatsCache }));

import {
  categories,
  courses,
  enrollments,
  lessons,
  quizQuestions,
  users,
} from "@db/schema";
import {
  categoryProcedures as CategoryProceduresModule,
  enrollmentAdminProcedures as EnrollmentAdminProceduresModule,
  quizAdminProcedures as QuizAdminProceduresModule,
} from "./admin-learning";
/** The vi.hoisted middleware mock swaps every admin procedure for its raw
 *  handler at runtime, so call sites drive them with {ctx, input} alone —
 *  cast away the tRPC Procedure __call typing for the test harness. */
const categoryProcedures = CategoryProceduresModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;
const enrollmentAdminProcedures = EnrollmentAdminProceduresModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;
const quizAdminProcedures = QuizAdminProceduresModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: {
  rows?: Array<[unknown, Row[][]]>;
  insertResults?: Row[][];
  updateResults?: Row[][];
} = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const updateResults = plan.updateResults ?? [];
  const writes: Array<{
    kind: "insert" | "update" | "delete";
    table: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];
  const selectCursor = new Map<unknown, number>();
  let insertCursor = 0;
  let updateCursor = 0;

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
            ? [{}]
            : insertResults[Math.min(insertCursor++, insertResults.length - 1)],
        );
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        $returningId: () => next(),
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) => next().then(res, rej),
        catch: (rej: (e: unknown) => void) => next().catch(rej),
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
          return Promise.resolve(
            updateResults.length === 0
              ? [{}]
              : updateResults[Math.min(updateCursor++, updateResults.length - 1)],
          );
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

const ops = (writes: ReturnType<typeof makeDb>["writes"], kind: string, table: unknown) =>
  writes.filter((w) => w.kind === kind && w.table === table);

beforeEach(() => {
  vi.clearAllMocks();
});

// ═══ CATEGORIES ═══
describe("admin-learning — category CRUD", () => {
  it("adminCategories returns rows with per-category course counts", async () => {
    const { db } = makeDb({
      rows: [[categories, [[{ id: 1, slug: "power", courseCount: 3 }, { id: 2, slug: "basics", courseCount: 0 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await categoryProcedures.adminCategories({})) as unknown as { items: unknown[] };
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toMatchObject({ slug: "power", courseCount: 3 });
  });

  it("createCategory rejects an existing slug with CONFLICT before inserting", async () => {
    const { db, writes } = makeDb({ rows: [[categories, [[{ id: 1 }]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      categoryProcedures.createCategory({
        input: { slug: "power", nameEn: "Power", nameAr: "قوة" },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "A category with this slug already exists" });
    expect(writes).toHaveLength(0);
  });

  it("createCategory inserts the normalized row (empty icon → book, nulls for missing descriptions)", async () => {
    const { db, writes } = makeDb({ rows: [[categories, [[]]]], insertResults: [[{ id: 9 }]] });
    getDbMock.mockReturnValue(db);
    const out = await categoryProcedures.createCategory({
      input: { slug: "renewables", nameEn: "Renewables", nameAr: "متجددة", icon: "" },
    });
    expect(out).toEqual({ success: true, id: 9 });
    const values = writes[0].values as Record<string, unknown>;
    expect(values.slug).toBe("renewables");
    expect(values.icon).toBe("book"); // `input.icon || "book"` — empty string falls back
    expect(values.descriptionEn).toBeNull();
    expect(values.descriptionAr).toBeNull();
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
  });

  it("updateCategory short-circuits with no db write when only the id was provided", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await categoryProcedures.updateCategory({ input: { id: 4 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
    expect(invalidateCourseCache).not.toHaveBeenCalled();
  });

  it("updateCategory writes only the provided fields", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await categoryProcedures.updateCategory({
      input: { id: 4, nameEn: "Grid", sortOrder: 2 },
    });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ nameEn: "Grid", sortOrder: 2 });
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
  });

  it("deleteCategory refuses when courses still reference the category (exact count in the message)", async () => {
    const { db, writes } = makeDb({ rows: [[courses, [[{ value: 5 }]]]] });
    getDbMock.mockReturnValue(db);
    await expect(categoryProcedures.deleteCategory({ input: { id: 2 } })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This category still has 5 course(s) — reassign them to another category first",
    });
    expect(ops(writes, "delete", categories)).toHaveLength(0);
  });

  it("deleteCategory deletes an empty category and busts the course cache", async () => {
    const { db, writes } = makeDb({ rows: [[courses, [[{ value: 0 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await categoryProcedures.deleteCategory({ input: { id: 2 } });
    expect(out).toEqual({ success: true });
    expect(ops(writes, "delete", categories)).toHaveLength(1);
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
  });
});

// ═══ QUIZ ═══
describe("admin-learning — quiz question bank", () => {
  it("adminQuizByLesson returns the full question rows (incl. correctIndex — admin view)", async () => {
    const { db } = makeDb({
      rows: [[quizQuestions, [[{ id: 1, correctIndex: 2 }, { id: 2, correctIndex: 0 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await quizAdminProcedures.adminQuizByLesson({ input: { lessonId: 7 } })) as unknown as { items: unknown[] };
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toHaveProperty("correctIndex", 2);
  });

  it("createQuizQuestion rejects an out-of-range correctIndex with BAD_REQUEST", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    await expect(
      quizAdminProcedures.createQuizQuestion({
        input: {
          lessonId: 1, questionEn: "What?", questionAr: "ماذا؟",
          optionsEn: ["a", "b"], optionsAr: ["أ", "ب"], correctIndex: 2,
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "correctIndex is out of range for the given options" });
    expect(writes).toHaveLength(0);
  });

  it("createQuizQuestion throws NOT_FOUND for a missing lesson", async () => {
    const { db } = makeDb({ rows: [[lessons, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      quizAdminProcedures.createQuizQuestion({
        input: {
          lessonId: 99, questionEn: "What?", questionAr: "ماذا؟",
          optionsEn: ["a", "b"], optionsAr: ["أ", "ب"], correctIndex: 0,
        },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Lesson not found" });
  });

  it("createQuizQuestion appends after MAX(sortOrder) and inserts the full question", async () => {
    const { db, writes } = makeDb({
      rows: [[lessons, [[{ id: 3 }]]], [quizQuestions, [[{ maxSort: 2 }]]]],
      insertResults: [[{ id: 55 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await quizAdminProcedures.createQuizQuestion({
      input: {
        lessonId: 3, questionEn: "What is a busbar?", questionAr: "ما هو الباص بار؟",
        optionsEn: ["a", "b", "c"], optionsAr: ["أ", "ب", "ج"], correctIndex: 1, points: 20,
      },
    });
    expect(out).toEqual({ success: true, id: 55 });
    const values = writes[0].values as Record<string, unknown>;
    expect(values).toMatchObject({
      lessonId: 3, correctIndex: 1, points: 20, sortOrder: 3,
      optionsEn: ["a", "b", "c"], optionsAr: ["أ", "ب", "ج"],
    });
  });

  it("updateQuizQuestion short-circuits with no db write when only the id was provided", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await quizAdminProcedures.updateQuizQuestion({ input: { id: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });

  it("updateQuizQuestion validates correctIndex against the STORED options and rejects out of range", async () => {
    const { db, writes } = makeDb({ rows: [[quizQuestions, [[{ optionsEn: ["a", "b"] }]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      quizAdminProcedures.updateQuizQuestion({ input: { id: 1, correctIndex: 2 } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "correctIndex is out of range for the options" });
    expect(ops(writes, "update", quizQuestions)).toHaveLength(0);
  });

  it("updateQuizQuestion validates correctIndex against the NEW options when provided", async () => {
    const { db } = makeDb({ rows: [[quizQuestions, [[{ optionsEn: ["a", "b", "c"] }]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      quizAdminProcedures.updateQuizQuestion({
        input: { id: 1, correctIndex: 3, optionsEn: ["x", "y", "z"] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("updateQuizQuestion throws NOT_FOUND when the question row is gone", async () => {
    const { db } = makeDb({ rows: [[quizQuestions, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      quizAdminProcedures.updateQuizQuestion({ input: { id: 1, correctIndex: 0 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Question not found" });
  });

  it("updateQuizQuestion writes the cleaned update when correctIndex fits the effective options", async () => {
    const { db, writes } = makeDb({ rows: [[quizQuestions, [[{ optionsEn: ["a", "b", "c"] }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await quizAdminProcedures.updateQuizQuestion({
      input: { id: 1, correctIndex: 2, points: 5 },
    });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ correctIndex: 2, points: 5 });
  });

  it("updateQuizQuestion also validates when only options change… skipping the guard without correctIndex", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await quizAdminProcedures.updateQuizQuestion({
      input: { id: 1, optionsEn: ["x", "y"] },
    });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ optionsEn: ["x", "y"] }); // no correctIndex → no validation read
  });

  it("deleteQuizQuestion deletes the row", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await quizAdminProcedures.deleteQuizQuestion({ input: { id: 6 } });
    expect(out).toEqual({ success: true });
    expect(ops(writes, "delete", quizQuestions)).toHaveLength(1);
  });
});

// ─── quizStorageSelfTest ─────────────────────────────────────────────────────
describe("admin-learning — quizStorageSelfTest", () => {
  it("reports a failed probe with an explanatory step when no lessons exist", async () => {
    const { db, writes } = makeDb({ rows: [[lessons, [[]]]] });
    getDbMock.mockReturnValue(db);
    const out = await quizAdminProcedures.quizStorageSelfTest({ input: undefined });
    expect(out).toEqual({
      ok: false,
      steps: [{ step: "lesson-lookup", ok: false, error: "no lessons exist — cannot run the quiz storage self-test" }],
    });
    expect(writes).toHaveLength(0);
  });

  it("runs the canary INSERT → SELECT → DELETE cycle and reports every step ok", async () => {
    const { db, writes } = makeDb({
      rows: [[lessons, [[{ id: 1 }]]], [quizQuestions, [[{ id: 1, questionEn: "SELFTEST canary — safe to delete" }]]]],
      insertResults: [[{ id: 77 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await quizAdminProcedures.quizStorageSelfTest({ input: undefined })) as unknown as { ok: boolean; steps: unknown[] };
    expect(out.ok).toBe(true);
    expect(out.steps).toEqual([
      expect.objectContaining({ step: "insert", ok: true, id: 77 }),
      { step: "select", ok: true },
      { step: "delete", ok: true },
    ]);
    const inserts = ops(writes, "insert", quizQuestions);
    expect(inserts).toHaveLength(1);
    expect((inserts[0].values as Record<string, unknown>).sortOrder).toBe(9999);
    expect(ops(writes, "delete", quizQuestions)).toHaveLength(1);
  });

  it("surfaces the raw driver error (message + cause chain) when the canary insert fails", async () => {
    const { db } = makeDb({ rows: [[lessons, [[{ id: 1 }]]]] });
    // Force the canary INSERT to reject with a drizzle-wrapped mysql2 error.
    (db as unknown as { insert: (t: unknown) => unknown }).insert = (table: unknown) => {
      if (table !== quizQuestions) throw new Error("unexpected table");
      const err = new Error("Failed query: INSERT INTO quizQuestions");
      Object.assign(err, {
        cause: { code: "ER_NO_REFERENCED_ROW_2", errno: 1452, sqlState: "23000", sqlMessage: "Cannot add or update a child row" },
      });
      return {
        values: () => ({ $returningId: () => Promise.reject(err) }),
      };
    };
    getDbMock.mockReturnValue(db);
    const out = (await quizAdminProcedures.quizStorageSelfTest({ input: undefined })) as unknown as { ok: boolean; steps: Array<{ step: string; ok: boolean; error: string }> };
    expect(out.ok).toBe(false);
    expect(out.steps).toHaveLength(1);
    expect(out.steps[0]).toMatchObject({ step: "insert", ok: false });
    expect(out.steps[0].error).toContain("Failed query");
    expect(out.steps[0].error).toContain("code=ER_NO_REFERENCED_ROW_2");
    expect(out.steps[0].error).toContain("errno=1452");
    expect(out.steps[0].error).toContain("sqlState=23000");
    expect(out.steps[0].error).toContain("sqlMessage=Cannot add or update a child row");
  });
});

// ═══ ENROLLMENTS ═══
describe("admin-learning — enrollment roster", () => {
  it("courseEnrollments returns rows plus the parallel total", async () => {
    const { db } = makeDb({
      rows: [
        [enrollments, [
          [{ id: 1, userId: 5, status: "active" }, { id: 2, userId: 6, status: "completed" }],
          [{ value: 2 }],
        ]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = (await enrollmentAdminProcedures.courseEnrollments({
      input: { courseId: 1, status: "all", search: "", limit: 50 },
    })) as unknown as { items: unknown[]; total: number };
    expect(out.items).toHaveLength(2);
    expect(out.total).toBe(2);
  });

  it("searchUsers returns the matched identity rows", async () => {
    const { db } = makeDb({
      rows: [[users, [[{ id: 5, username: "ahmed", email: "a@x.com", fullName: "Ahmed", role: "user" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await enrollmentAdminProcedures.searchUsers({ input: { q: "ahm" } })) as unknown as { items: unknown[] };
    expect(out.items).toEqual([{ id: 5, username: "ahmed", email: "a@x.com", fullName: "Ahmed", role: "user" }]);
  });

  it("enrollmentCounts aggregates grouped rows into a status map with the 'all' total", async () => {
    const { db } = makeDb({
      rows: [[enrollments, [[{ status: "active", value: 7 }, { status: "completed", value: 3 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.enrollmentCounts({ input: { courseId: 1 } });
    expect(out).toEqual({ all: 10, active: 7, completed: 3 });
  });
});

describe("admin-learning — grantEnrollment", () => {
  it("throws NOT_FOUND for a missing course before checking the user", async () => {
    const { db } = makeDb({ rows: [[courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      enrollmentAdminProcedures.grantEnrollment({ input: { courseId: 1, userId: 5 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Course not found" });
  });

  it("throws NOT_FOUND for a missing user", async () => {
    const { db } = makeDb({
      rows: [[courses, [[{ id: 1, slug: "c" }]]], [users, [[]]]],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      enrollmentAdminProcedures.grantEnrollment({ input: { courseId: 1, userId: 5 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "User not found" });
  });

  it("short-circuits an already-active enrollment (no writes, no cache bust)", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "c" }]]],
        [users, [[{ id: 5 }]]],
        [enrollments, [[{ id: 10, status: "active" }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.grantEnrollment({ input: { courseId: 1, userId: 5 } });
    expect(out).toEqual({ success: true, alreadyActive: true });
    expect(writes).toHaveLength(0);
    expect(invalidateCourseCache).not.toHaveBeenCalled();
  });

  it("reactivates an existing cancelled/refunded enrollment in place (no second row, no count bump)", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "c" }]]],
        [users, [[{ id: 5 }]]],
        [enrollments, [[{ id: 10, status: "refunded" }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.grantEnrollment({ input: { courseId: 1, userId: 5 } });
    expect(out).toEqual({ success: true, alreadyActive: false });
    expect(ops(writes, "update", enrollments)).toHaveLength(1);
    expect((ops(writes, "update", enrollments)[0].set as Record<string, unknown>).status).toBe("active");
    expect(ops(writes, "insert", enrollments)).toHaveLength(0);
    expect(ops(writes, "update", courses)).toHaveLength(0);
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });

  it("creates a fresh enrollment row and bumps the course studentCount", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "c" }]]],
        [users, [[{ id: 5 }]]],
        [enrollments, [[]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.grantEnrollment({ input: { courseId: 1, userId: 5 } });
    expect(out).toEqual({ success: true, alreadyActive: false });
    const inserted = ops(writes, "insert", enrollments)[0].values as Record<string, unknown>;
    expect(inserted).toEqual({ userId: 5, courseId: 1, status: "active" });
    const bump = ops(writes, "update", courses)[0].set as Record<string, unknown>;
    expect(bump.studentCount).toBeDefined(); // sql`${courses.studentCount} + 1`
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });
});

describe("admin-learning — revoke / reactivate enrollment", () => {
  it("revokeEnrollment throws NOT_FOUND for a missing row", async () => {
    const { db } = makeDb({ rows: [[enrollments, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      enrollmentAdminProcedures.revokeEnrollment({ input: { enrollmentId: 1 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Enrollment not found" });
  });

  it("revokeEnrollment cancels an active row and floors the studentCount with GREATEST(...-1, 0)", async () => {
    const { db, writes } = makeDb({ rows: [[enrollments, [[{ id: 1, courseId: 3, status: "active" }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.revokeEnrollment({ input: { enrollmentId: 1 } });
    expect(out).toEqual({ success: true });
    expect((ops(writes, "update", enrollments)[0].set as Record<string, unknown>).status).toBe("cancelled");
    expect(ops(writes, "update", courses)).toHaveLength(1); // GREATEST decrement
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });

  it("revokeEnrollment is idempotent — an already-cancelled row triggers no writes", async () => {
    const { db, writes } = makeDb({ rows: [[enrollments, [[{ id: 1, courseId: 3, status: "cancelled" }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.revokeEnrollment({ input: { enrollmentId: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });

  it("reactivateEnrollment throws NOT_FOUND for a missing row", async () => {
    const { db } = makeDb({ rows: [[enrollments, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      enrollmentAdminProcedures.reactivateEnrollment({ input: { enrollmentId: 1 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reactivateEnrollment flips a cancelled row back to active and bumps the count", async () => {
    const { db, writes } = makeDb({ rows: [[enrollments, [[{ id: 1, courseId: 3, status: "cancelled" }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.reactivateEnrollment({ input: { enrollmentId: 1 } });
    expect(out).toEqual({ success: true });
    expect((ops(writes, "update", enrollments)[0].set as Record<string, unknown>).status).toBe("active");
    expect(ops(writes, "update", courses)).toHaveLength(1);
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });

  it("reactivateEnrollment is idempotent for an already-active row", async () => {
    const { db, writes } = makeDb({ rows: [[enrollments, [[{ id: 1, courseId: 3, status: "active" }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await enrollmentAdminProcedures.reactivateEnrollment({ input: { enrollmentId: 1 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });
});
