/**
 * COVERAGE WAVE B — course-watching.ts executing tests.
 *
 * Playback + progress procedures executed with the procedure-builder mock:
 *   • lessonVideo — two-level publish gate (NOT_FOUND), the free-lesson /
 *     non-premium-course open lane, the premium enrollment wall (FORBIDDEN)
 *     and the enrolled happy path, all asserted through the secure-URL mock;
 *   • markWatched — same gates + progress engine delegation;
 *   • heartbeat — gates + the raw upsert execute + lastAccessedAt touch;
 *   • getSavedPosition — row vs zero defaults;
 *   • myWatchTime — totalSeconds → "Xh Ym" formatting (incl. empty history).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const markLessonWatchedMock = vi.hoisted(() => vi.fn(async () => undefined));
const recalcEnrollmentProgressMock = vi.hoisted(() =>
  vi.fn(async () => ({ progress: 40, isCompleted: false, completedLessons: 2, totalLessons: 5 })),
);
vi.mock("./lib/progress", () => ({ markLessonWatched: markLessonWatchedMock, recalcEnrollmentProgress: recalcEnrollmentProgressMock }));

const getSecureVideoUrlMock = vi.hoisted(() =>
  vi.fn(async (options: { videoUrl: string }) => ({
    videoUrl: `secure:${options.videoUrl}`,
    hlsUrl: null,
    expiresAt: "2030-01-01T00:00:00.000Z",
    watermarkToken: "tok",
  })),
);
vi.mock("./lib/video-protection", () => ({ getSecureVideoUrl: getSecureVideoUrlMock }));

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

import { enrollments } from "@db/schema";
import { courseWatchingProcedures } from "./course-watching";

// ── Fake drizzle-shaped db (FIFO select queue + recorded writes) ─────────
type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  innerJoin: (t?: unknown, c?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.innerJoin = () => fakeQuery(rows);
  return base;
}

function fakeWatchingDb(opts: { selects?: unknown[][] } = {}) {
  const state = { updates: [] as Array<{ table: unknown; set: unknown }>, executes: [] as unknown[] };
  const pendingSelects = [...(opts.selects ?? [])];
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => {
        const rows = pendingSelects.length > 0 ? (pendingSelects.shift() as unknown[]) : [];
        return fakeQuery(rows);
      },
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        where: (_where: unknown) => {
          state.updates.push({ table, set });
          return Promise.resolve([{ affectedRows: 1 }]);
        },
      }),
    }),
    execute: async (query?: unknown) => {
      state.executes.push(query);
      return [{ affectedRows: 1 }];
    },
    state,
  };
  return db;
}

let currentDb: ReturnType<typeof fakeWatchingDb>;

const USER = { id: 7, username: "ahmedh" };
const call = (name: keyof typeof courseWatchingProcedures, args: { ctx?: unknown; input?: unknown } = {}) =>
  (courseWatchingProcedures[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: USER },
    input: args.input,
  });

beforeEach(() => {
  markLessonWatchedMock.mockClear();
  recalcEnrollmentProgressMock.mockClear();
  getSecureVideoUrlMock.mockClear();
  currentDb = fakeWatchingDb();
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("lessonVideo — two-level publish gate + access lanes", () => {
  const FREE_LESSON = { id: 10, courseId: 3, isFree: true, videoUrl: "lessons/free.mp4", courseIsPremium: true };
  const PAID_LESSON_PREMIUM = { id: 11, courseId: 3, isFree: false, videoUrl: "lessons/paid.mp4", courseIsPremium: true };
  const PAID_LESSON_OPEN_COURSE = { ...PAID_LESSON_PREMIUM, courseIsPremium: false };

  it("an unknown/unpublished lesson (or withdrawn course) → NOT_FOUND", async () => {
    currentDb = fakeWatchingDb({ selects: [[]] });
    await expect(call("lessonVideo", { input: { lessonId: 999 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Lesson not found",
    });
    expect(getSecureVideoUrlMock).not.toHaveBeenCalled();
  });

  it("a free lesson serves a secure URL to ANY authenticated user (no enrollment lookup)", async () => {
    currentDb = fakeWatchingDb({ selects: [[FREE_LESSON]] });
    const result = (await call("lessonVideo", { input: { lessonId: 10 } })) as { videoUrl: string };
    expect(result.videoUrl).toBe("secure:lessons/free.mp4");
    expect(getSecureVideoUrlMock).toHaveBeenCalledWith({
      videoUrl: "lessons/free.mp4",
      userId: USER.id,
      lessonId: 10,
      username: "ahmedh",
    });
  });

  it("every lesson of a NON-premium course is open (owner contract 2026-12-03) — no enrollment wall", async () => {
    currentDb = fakeWatchingDb({ selects: [[PAID_LESSON_OPEN_COURSE]] });
    const result = (await call("lessonVideo", { input: { lessonId: 11 } })) as { videoUrl: string };
    expect(result.videoUrl).toBe("secure:lessons/paid.mp4");
    expect(getSecureVideoUrlMock).toHaveBeenCalledTimes(1);
  });

  it("a premium paid lesson without an active enrollment → FORBIDDEN, no URL minted", async () => {
    currentDb = fakeWatchingDb({ selects: [[PAID_LESSON_PREMIUM], []] });
    await expect(call("lessonVideo", { input: { lessonId: 11 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You must be enrolled in this course to watch this lesson.",
    });
    expect(getSecureVideoUrlMock).not.toHaveBeenCalled();
  });

  it("an enrolled premium student gets the secure URL for the paid lesson", async () => {
    currentDb = fakeWatchingDb({ selects: [[PAID_LESSON_PREMIUM], [{ id: 9 }]] });
    const result = (await call("lessonVideo", { input: { lessonId: 11 } })) as { videoUrl: string };
    expect(result.videoUrl).toBe("secure:lessons/paid.mp4");
    expect(getSecureVideoUrlMock).toHaveBeenCalledWith({
      videoUrl: "lessons/paid.mp4",
      userId: USER.id,
      lessonId: 11,
      username: "ahmedh",
    });
  });
});

describe("markWatched", () => {
  it("unknown lesson → NOT_FOUND (progress engine untouched)", async () => {
    currentDb = fakeWatchingDb({ selects: [[]] });
    await expect(call("markWatched", { input: { lessonId: 999 } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(markLessonWatchedMock).not.toHaveBeenCalled();
  });

  it("premium lesson without enrollment → FORBIDDEN", async () => {
    currentDb = fakeWatchingDb({ selects: [[{ courseId: 3, isFree: false, courseIsPremium: true }], []] });
    await expect(call("markWatched", { input: { lessonId: 11 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You must be enrolled to mark lessons",
    });
  });

  it("a free lesson marks watched and returns the recalculated enrollment progress", async () => {
    currentDb = fakeWatchingDb({ selects: [[{ courseId: 3, isFree: true, courseIsPremium: true }]] });
    const result = (await call("markWatched", { input: { lessonId: 10 } })) as { success: boolean; progress: number };
    expect(result).toEqual({ success: true, progress: 40, isCompleted: false, completedLessons: 2, totalLessons: 5 });
    expect(markLessonWatchedMock).toHaveBeenCalledWith(USER.id, 10);
    expect(recalcEnrollmentProgressMock).toHaveBeenCalledWith(USER.id, 3);
  });
});

describe("heartbeat", () => {
  it("unknown lesson → NOT_FOUND", async () => {
    currentDb = fakeWatchingDb({ selects: [[]] });
    await expect(call("heartbeat", { input: { lessonId: 999, watchedSeconds: 15, lastPosition: 60 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(currentDb.state.executes).toHaveLength(0);
  });

  it("premium lesson without enrollment → FORBIDDEN", async () => {
    currentDb = fakeWatchingDb({ selects: [[{ courseId: 3, isFree: false, courseIsPremium: true }], []] });
    await expect(call("heartbeat", { input: { lessonId: 11, watchedSeconds: 15, lastPosition: 60 } })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Enrollment required",
    });
  });

  it("an open lesson records the heartbeat upsert (with courseId) and touches lastAccessedAt", async () => {
    currentDb = fakeWatchingDb({ selects: [[{ courseId: 3, isFree: true, courseIsPremium: false }]] });
    const result = (await call("heartbeat", { input: { lessonId: 10, watchedSeconds: 15, lastPosition: 60 } })) as {
      success: boolean;
    };
    expect(result).toEqual({ success: true });
    expect(currentDb.state.executes).toHaveLength(1);
    const enrollUpdate = currentDb.state.updates.find((u) => u.table === enrollments)!;
    const set = enrollUpdate.set as Record<string, unknown>;
    expect(set.lastAccessedAt).toBeInstanceOf(Date);
  });
});

describe("getSavedPosition + myWatchTime", () => {
  it("returns the stored progress row for the user's lesson", async () => {
    const row = { lastPosition: 120, watchedSeconds: 300, isCompleted: false };
    currentDb = fakeWatchingDb({ selects: [[row]] });
    const result = (await call("getSavedPosition", { input: { lessonId: 10 } })) as typeof row;
    expect(result).toEqual(row);
  });

  it("a lesson with no progress row falls back to zeroed state", async () => {
    currentDb = fakeWatchingDb({ selects: [[]] });
    const result = (await call("getSavedPosition", { input: { lessonId: 10 } })) as Record<string, unknown>;
    expect(result).toEqual({ lastPosition: 0, watchedSeconds: 0, isCompleted: false });
  });

  it("myWatchTime formats aggregate watch seconds as hours + minutes", async () => {
    currentDb = fakeWatchingDb({ selects: [[{ totalSeconds: 7265 }]] });
    const result = (await call("myWatchTime")) as { totalSeconds: number; formatted: string };
    expect(result).toEqual({ totalSeconds: 7265, formatted: "2h 1m" });
  });

  it("an empty watch history reports 0 seconds as '0m'", async () => {
    currentDb = fakeWatchingDb({ selects: [[]] });
    const result = (await call("myWatchTime")) as { totalSeconds: number; formatted: string };
    expect(result).toEqual({ totalSeconds: 0, formatted: "0m" });
  });
});
