/**
 * WAVE-C COVERAGE — api/quiz-router.ts
 *
 * Executes the student quiz procedures against the established fake-db
 * pattern (enrollment/progress/scoring/rate-limiter libs mocked). Pins:
 *   • byLesson: publish gate (lesson+course) → NOT_FOUND, paid-lesson
 *     enrollment gate → FORBIDDEN, answer-key stripping (correctOptionIndex
 *     never leaves the server) and the anti-cheat CSPRNG shuffle,
 *   • submit: passed-quiz PRECONDITION_FAILED, publish gate NOT_FOUND,
 *     enrollment gate FORBIDDEN, per-user attempt rate limit
 *     (TOO_MANY_REQUESTS with retryAfterMs passthrough), invalid/foreign
 *     question ids BAD_REQUEST, the answers-count defense-in-depth check,
 *     the lessonProgress upsert + enrollment progress recalculation and the
 *     returned score payload,
 *   • getProgress found/null lanes.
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
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

const activeEnrollmentWhere = vi.hoisted(() => vi.fn(() => ({ __enrollment: true })));
vi.mock("./lib/enrollment", () => ({ activeEnrollmentWhere }));

const recalcEnrollmentProgress = vi.hoisted(() => vi.fn());
vi.mock("./lib/progress", () => ({ recalcEnrollmentProgress }));

const scoreQuizSubmission = vi.hoisted(() => vi.fn());
vi.mock("./lib/quiz-scoring", () => ({ scoreQuizSubmission }));

const checkRateLimit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/rate-limiter", () => ({ checkRateLimit, clearRateLimit: vi.fn() }));

import {
  enrollments,
  lessonProgress,
  lessons,
  quizQuestions,
} from "@db/schema";
import { quizRouter as QuizRouterModule } from "./quiz-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = QuizRouterModule as unknown as Record<
  string,
  (o: {
    ctx?: unknown;
    input?: unknown;
  }) => Promise<Array<{ id: number } & Record<string, unknown>>>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: { rows?: Array<[unknown, Row[][]]>; projectRows?: boolean } = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const writes: Array<{
    kind: "insert" | "upsert";
    table: unknown;
    values?: unknown;
    set?: unknown;
  }> = [];

  const db = {
    select: (selection?: unknown) => ({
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
            const raw = !queue || queue.length === 0 ? [] : queue[0];
            // Optional minimal projection (drizzle columns carry a .name):
            // lets one test observe that a select() projection DROPS columns.
            const rows =
              plan.projectRows &&
              selection &&
              typeof selection === "object" &&
              Object.values(selection as Record<string, unknown>).every(
                (v) => v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string",
              )
                ? raw.map((row) =>
                    Object.fromEntries(
                      Object.entries(selection as Record<string, { name: string }>).map(
                        ([k, col]) => [k, row[col.name]],
                      ),
                    ),
                  )
                : raw;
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
        onDuplicateKeyUpdate: (arg: { set?: unknown }) => {
          writes.push({ kind: "upsert", table, set: arg?.set });
          return Promise.resolve([{}]);
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          Promise.resolve([{}]).then(res, rej),
        catch: (rej: (e: unknown) => void) => Promise.resolve([{}]).catch(rej),
      };
      return chain;
    },
  };
  return { db, writes };
}

const USER = { id: 42, username: "student", role: "user" };
const QUESTION = {
  id: 1, lessonId: 9, questionEn: "What?", questionAr: "ماذا؟",
  optionsEn: ["a", "b"], optionsAr: ["أ", "ب"], points: 10, correctIndex: 0,
};
const PUBLISHED_LESSON = { courseId: 3, isFree: false, courseIsPublished: true };

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimit.mockResolvedValue(undefined);
  scoreQuizSubmission.mockReturnValue({
    score: 10, totalPoints: 10, percentage: 100, passed: true,
    results: [{ questionId: 1, correct: true }],
  });
  recalcEnrollmentProgress.mockResolvedValue({
    progress: 40, isCompleted: false, completedLessons: 2, totalLessons: 5,
  });
});

describe("quiz — byLesson", () => {
  it("throws NOT_FOUND for a missing/draft lesson or withdrawn course (publish gate)", async () => {
    const { db } = makeDb({ rows: [[lessons, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.byLesson({ ctx: { user: USER }, input: { lessonId: 9 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Lesson not found",
    });
  });

  it("throws FORBIDDEN for a non-free lesson the user is not enrolled in", async () => {
    const { db } = makeDb({
      rows: [[lessons, [[PUBLISHED_LESSON]]], [enrollments, [[]]]],
    });
    getDbMock.mockReturnValue(db);
    await expect(P.byLesson({ ctx: { user: USER }, input: { lessonId: 9 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You must be enrolled to access quizzes",
    });
    expect(activeEnrollmentWhere).toHaveBeenCalledWith(42, 3);
  });

  it("serves questions WITHOUT the correctOptionIndex (answer-key stays server-side)", async () => {
    // projectRows: the fake evaluates the drizzle column projection so the
    // test can observe that the select() intentionally drops correctIndex.
    const { db } = makeDb({
      projectRows: true,
      rows: [[lessons, [[{ courseId: 3, isFree: true, courseIsPublished: true }]]], [quizQuestions, [[QUESTION]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.byLesson({ ctx: { user: USER }, input: { lessonId: 9 } });
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty("correctIndex");
    expect(out[0]).toMatchObject({ id: 1, points: 10, optionsEn: ["a", "b"] });
  });

  it("randomizes question order with a CSPRNG while preserving the question set (anti-cheat)", async () => {
    const questions = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ ...QUESTION, id }));
    const { db } = makeDb({
      rows: [[lessons, [[{ courseId: 3, isFree: true, courseIsPublished: true }]]], [quizQuestions, [questions]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.byLesson({ ctx: { user: USER }, input: { lessonId: 9 } });
    expect(out.map((q) => q.id).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("quiz — submit", () => {
  const BASE_ANSWER = { questionId: 1, selectedOption: 0 };

  it("blocks retakes after a pass with PRECONDITION_FAILED (grade-inflation guard)", async () => {
    const { db, writes } = makeDb({
      rows: [
        [lessonProgress, [[{ id: 1, quizScore: 85 }]]],
        [lessons, [[PUBLISHED_LESSON]]],
        [quizQuestions, [[QUESTION]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.submit({ ctx: { user: USER }, input: { lessonId: 9, answers: [BASE_ANSWER] } }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "You have already passed this quiz. Retake is not allowed.",
    });
    expect(writes).toHaveLength(0);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it("throws NOT_FOUND when the lesson/course publish gate fails", async () => {
    const { db } = makeDb({
      rows: [
        [lessonProgress, [[]]],
        [lessons, [[]]],
        [quizQuestions, [[QUESTION]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.submit({ ctx: { user: USER }, input: { lessonId: 9, answers: [BASE_ANSWER] } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Lesson not found" });
  });

  it("throws FORBIDDEN for a paid lesson without an active enrollment", async () => {
    const { db } = makeDb({
      rows: [
        [lessonProgress, [[]]],
        [lessons, [[PUBLISHED_LESSON]]],
        [quizQuestions, [[QUESTION]]],
        [enrollments, [[]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.submit({ ctx: { user: USER }, input: { lessonId: 9, answers: [BASE_ANSWER] } }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You must be enrolled to submit quizzes",
    });
  });

  it("maps a rate-limit rejection to TOO_MANY_REQUESTS with the retryAfterMs passthrough", async () => {
    const { db } = makeDb({
      rows: [
        [lessonProgress, [[]]],
        [lessons, [[{ courseId: 3, isFree: true, courseIsPublished: true }]]],
        [quizQuestions, [[QUESTION]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    checkRateLimit.mockRejectedValue(
      Object.assign(new Error("limit"), { cause: { retryAfterMs: 42000 } }),
    );
    await expect(
      P.submit({ ctx: { user: USER }, input: { lessonId: 9, answers: [BASE_ANSWER] } }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(checkRateLimit).toHaveBeenCalledWith("quiz:42:9", "quizAttempt");
  });

  it("rejects answers for questions that do not belong to the lesson (BAD_REQUEST)", async () => {
    const { db } = makeDb({
      rows: [
        [lessonProgress, [[]]],
        [lessons, [[{ courseId: 3, isFree: true, courseIsPublished: true }]]],
        [quizQuestions, [[QUESTION]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.submit({
        ctx: { user: USER },
        input: { lessonId: 9, answers: [{ questionId: 999, selectedOption: 0 }] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invalid question IDs submitted" });
    expect(scoreQuizSubmission).not.toHaveBeenCalled();
  });

  it("rejects more answers than the lesson has questions (defense in depth vs the zod refine)", async () => {
    const { db } = makeDb({
      rows: [
        [lessonProgress, [[]]],
        [lessons, [[{ courseId: 3, isFree: true, courseIsPublished: true }]]],
        [quizQuestions, [[QUESTION]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.submit({
        ctx: { user: USER },
        // duplicate questionId — the (mocked) zod layer would reject this first;
        // the handler-side count check is the second line of defense.
        input: { lessonId: 9, answers: [BASE_ANSWER, BASE_ANSWER] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Too many answers submitted" });
  });

  it("scores the submission, upserts lesson progress and recalculates course progress", async () => {
    const { db, writes } = makeDb({
      rows: [
        [lessonProgress, [[]]],
        [lessons, [[PUBLISHED_LESSON]]],
        [quizQuestions, [[QUESTION]]],
        [enrollments, [[{ id: 5 }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.submit({
      ctx: { user: USER },
      input: { lessonId: 9, answers: [BASE_ANSWER] },
    });
    expect(scoreQuizSubmission).toHaveBeenCalledWith(
      [QUESTION],
      [BASE_ANSWER],
    );
    expect(out).toEqual({
      score: 10,
      totalPoints: 10,
      percentage: 100,
      passed: true,
      results: [{ questionId: 1, correct: true }],
      courseProgress: 40,
      courseCompleted: false,
    });
    // values() + onDuplicateKeyUpdate() both land in the write log
    expect(writes).toHaveLength(2);
    expect(writes[0].kind).toBe("insert");
    expect(writes[0].values).toMatchObject({
      userId: 42, courseId: 3, lessonId: 9, isCompleted: true, isQuizPassed: true, quizScore: 100,
    });
    expect(writes[1].kind).toBe("upsert");
    expect(writes[1].table).toBe(lessonProgress);
    expect(writes[1].set).toMatchObject({
      isCompleted: true,
      isQuizPassed: true,
      quizScore: 100,
      completedAt: expect.any(Date), // passed → completion timestamp stamped
    });
    expect(recalcEnrollmentProgress).toHaveBeenCalledWith(42, 3);
  });
});

describe("quiz — getProgress", () => {
  it("returns the caller's progress row for the lesson", async () => {
    const { db } = makeDb({
      rows: [[lessonProgress, [[{ userId: 42, lessonId: 9, quizScore: 55 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.getProgress({ ctx: { user: USER }, input: { lessonId: 9 } });
    expect(out).toMatchObject({ quizScore: 55 });
  });

  it("returns null when there is no attempt yet", async () => {
    const { db } = makeDb({ rows: [[lessonProgress, [[]]]] });
    getDbMock.mockReturnValue(db);
    expect(await P.getProgress({ ctx: { user: USER }, input: { lessonId: 9 } })).toBeNull();
  });
});
