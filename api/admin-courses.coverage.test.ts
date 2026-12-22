/**
 * WAVE-C COVERAGE — api/admin-courses.ts
 *
 * Executes the admin course/lesson procedures against the established fake-db
 * pattern (mocked middleware procedure builder + mocked connection/cache/libs,
 * drizzle-shaped fake keyed by table object identity). Pins:
 *   • happy-path payloads (list/create/update/delete/move/import/sync),
 *   • NOT_FOUND / CONFLICT error branches,
 *   • the update-set normalization (thumbnailUrl→thumbnail, price.toFixed),
 *   • lesson cascade deletes + move renormalization,
 *   • playlist-import placeholder/linked-video filtering,
 *   • sync-summary honest-message lanes (empty fetch / already-up-to-date /
 *     unverified replace forced additive).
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
const withTransactionMock = vi.hoisted(() =>
  vi.fn(async (fn: (tx: unknown) => unknown) => fn(getDbMock())),
);
vi.mock("./queries/connection.js", () => ({
  getDb: getDbMock,
  withTransaction: withTransactionMock,
}));

const invalidateCourseCache = vi.hoisted(() => vi.fn(async () => undefined));
const invalidateStatsCache = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/cache.js", () => ({ invalidateCourseCache, invalidateStatsCache }));

const pushNotification = vi.hoisted(() => vi.fn(async () => "n1"));
vi.mock("./lib/notification-broadcast.js", () => ({ pushNotification }));

const applyPlaylistSync = vi.hoisted(() => vi.fn());
const getDashboardSyncInfo = vi.hoisted(() => vi.fn(async () => ({ autoImport: true, autoImportFree: false, autoCover: false })));
const isPlaceholderTitle = vi.hoisted(() => vi.fn((title: string) => /private|فيديو خاص/i.test(title)));
const saveSyncSettings = vi.hoisted(() => vi.fn());
const getLastGoodVideos = vi.hoisted(() =>
  vi.fn(async (): Promise<{ videoId: string; title: string }[]> => []),
);
vi.mock("./lib/playlist-sync.js", () => ({
  applyPlaylistSync,
  getDashboardSyncInfo,
  isPlaceholderTitle,
  saveSyncSettings,
  getLastGoodVideos,
}));

const fetchOembedVerdict = vi.hoisted(() => vi.fn());
const fetchPlaylistVideosForImport = vi.hoisted(() => vi.fn());
const getPlaylistId = vi.hoisted(() => vi.fn(() => "PL-TEST"));
vi.mock("./lib/youtube-watcher.js", () => ({
  fetchOembedVerdict,
  fetchPlaylistVideosForImport,
  getPlaylistId,
}));

import {
  courses,
  enrollments,
  lessonProgress,
  lessons,
  payments,
  quizQuestions,
  reviews,
  siteSettings,
  userNotes,
  wishlists,
} from "@db/schema";
import { adminCoursesProcedures as AdminCoursesRouterModule } from "./admin-courses";
/** The vi.hoisted middleware mock swaps every admin procedure for its raw
 *  handler at runtime, so call sites drive them with {ctx, input} alone —
 *  cast away the tRPC Procedure __call typing for the test harness. */
const P = AdminCoursesRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;
type WriteOp = {
  kind: "insert" | "update" | "delete" | "upsert";
  table: unknown;
  values?: unknown;
  set?: unknown;
  where?: unknown;
};

function makeDb(plan: {
  /** Rows per table — multiple entries consumed FIFO per select on that table (last repeats). */
  rows?: Array<[unknown, Row[][]]>;
  /** Result of each awaited insert().values() — FIFO (last repeats). */
  insertResults?: Row[][];
  /** Result of each awaited update().set().where() — FIFO (last repeats). */
  updateResults?: Row[][];
} = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const updateResults = plan.updateResults ?? [];
  const writes: WriteOp[] = [];
  const selectCursor = new Map<unknown, number>();
  let insertCursor = 0;
  let updateCursor = 0;

  const nextInsert = (): Promise<Row[]> =>
    Promise.resolve(
      insertResults.length === 0
        ? [{}]
        : insertResults[Math.min(insertCursor++, insertResults.length - 1)],
    );
  const nextUpdate = (): Promise<Row[]> =>
    Promise.resolve(
      updateResults.length === 0
        ? [{}]
        : updateResults[Math.min(updateCursor++, updateResults.length - 1)],
    );
  const augment = (p: Promise<Row[]>) => {
    (p as Promise<Row[]> & { execute: () => Promise<Row[]> }).execute = () => p;
    return p as Promise<Row[]> & { execute: () => Promise<Row[]> };
  };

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
        $returningId: () => nextInsert(),
        onDuplicateKeyUpdate: (arg: { set?: unknown }) => {
          writes.push({ kind: "upsert", table, set: arg?.set });
          return nextInsert();
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          nextInsert().then(res, rej),
        catch: (rej: (e: unknown) => void) => nextInsert().catch(rej),
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
          return augment(nextUpdate());
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        writes.push({ kind: "delete", table, where: w });
        return augment(Promise.resolve([]));
      },
    }),
  };
  return { db, writes };
}

const deleted = (writes: WriteOp[], table: unknown) =>
  writes.filter((w) => w.kind === "delete" && w.table === table);

beforeEach(() => {
  vi.clearAllMocks();
  withTransactionMock.mockClear();
});

// ─── listCourses ─────────────────────────────────────────────────────────────
describe("admin-courses — listCourses", () => {
  it("returns the page rows plus the total from the parallel count select", async () => {
    const { db } = makeDb({
      rows: [[courses, [[{ total: 7 }], [{ id: 1, slug: "alpha" }, { id: 2, slug: "beta" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.listCourses({ input: { page: 2, limit: 2 } });
    expect(out).toEqual({ items: [{ id: 1, slug: "alpha" }, { id: 2, slug: "beta" }], total: 7 });
  });

  it("falls back to page 1 / limit 20 when no input is provided", async () => {
    const { db } = makeDb({
      rows: [[courses, [[{ total: 0 }], []]]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await P.listCourses({ input: undefined })) as unknown as { total: number; items: unknown[] };
    expect(out.total).toBe(0);
    expect(out.items).toEqual([]);
  });
});

// ─── updateCourse ────────────────────────────────────────────────────────────
describe("admin-courses — updateCourse", () => {
  it("normalizes thumbnailUrl→thumbnail and formats the price, then busts both caches", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.updateCourse({
      input: { id: 5, titleEn: "Renamed", price: 9.5, thumbnailUrl: "https://cdn/x.png" },
    });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(1);
    const set = writes[0].set as Record<string, unknown>;
    expect(set.titleEn).toBe("Renamed");
    expect(set.thumbnail).toBe("https://cdn/x.png");
    expect(set.price).toBe("9.50");
    expect(set.updatedAt).toBeInstanceOf(Date);
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });

  it("short-circuits without touching the db when no effective update remains", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.updateCourse({ input: { id: 5 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
    expect(invalidateCourseCache).not.toHaveBeenCalled();
  });
});

// ─── createCourse ────────────────────────────────────────────────────────────
describe("admin-courses — createCourse", () => {
  it("rejects a duplicate slug with CONFLICT before any insert", async () => {
    const { db, writes } = makeDb({ rows: [[courses, [[{ id: 3 }]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      P.createCourse({
        input: {
          slug: "intro-power", categoryId: 1, titleEn: "Intro", titleAr: "مقدمة",
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "A course with this slug already exists" });
    expect(writes).toHaveLength(0);
  });

  it("inserts the normalized course row (price strings, originalPrice fallback) and returns the id", async () => {
    const { db, writes } = makeDb({
      rows: [[courses, [[]]]],
      insertResults: [[{ id: 42 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.createCourse({
      input: {
        slug: "intro-power", categoryId: 2, titleEn: "Intro", titleAr: "مقدمة",
        price: 15, thumbnailUrl: "https://cdn/c.png", level: "advanced", isPublished: true,
      },
    });
    expect(out).toEqual({ success: true, id: 42 });
    const values = writes[0].values as Record<string, unknown>;
    expect(values.slug).toBe("intro-power");
    expect(values.categoryId).toBe(2);
    expect(values.price).toBe("15.00");
    expect(values.originalPrice).toBe("15.00"); // falls back to price
    expect(values.thumbnail).toBe("https://cdn/c.png");
    expect(values.level).toBe("advanced");
    expect(values.isPublished).toBe(true); // NOTE: zod defaults live in the (mocked) .input layer
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });
});

// ─── deleteCourse ────────────────────────────────────────────────────────────
describe("admin-courses — deleteCourse", () => {
  it("throws NOT_FOUND when the course does not exist", async () => {
    const { db } = makeDb({ rows: [[courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.deleteCourse({ input: { id: 99 } })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("runs the full cascade inside one transaction (lesson-scoped + course-scoped rows)", async () => {
    const { db, writes } = makeDb({
      rows: [[courses, [[{ id: 9 }]]], [lessons, [[{ id: 1 }, { id: 2 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.deleteCourse({ input: { id: 9 } });
    expect(out).toEqual({ success: true });
    expect(withTransactionMock).toHaveBeenCalledOnce();
    // lesson-scoped cleanup (inArray on the lesson ids)
    for (const t of [lessonProgress, quizQuestions, userNotes]) {
      expect(deleted(writes, t)).toHaveLength(1);
    }
    // course-scoped cleanup — payments is RESTRICT, so it is deleted explicitly
    for (const t of [payments, enrollments, wishlists, reviews, lessons, courses]) {
      expect(deleted(writes, t)).toHaveLength(1);
    }
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });

  it("skips the lesson-scoped cascade when the course has no lessons", async () => {
    const { db, writes } = makeDb({
      rows: [[courses, [[{ id: 9 }]]], [lessons, [[]]]],
    });
    getDbMock.mockReturnValue(db);
    await P.deleteCourse({ input: { id: 9 } });
    expect(deleted(writes, lessonProgress)).toHaveLength(0);
    expect(deleted(writes, courses)).toHaveLength(1);
    expect(deleted(writes, lessons)).toHaveLength(1);
  });
});

// ─── Lessons ─────────────────────────────────────────────────────────────────
describe("admin-courses — lesson CRUD", () => {
  it("listLessons returns the roster rows for the course", async () => {
    const { db } = makeDb({ rows: [[lessons, [[{ id: 1, sortOrder: 1 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.listLessons({ input: { courseId: 1 } });
    expect(out).toEqual({ items: [{ id: 1, sortOrder: 1 }] });
  });

  it("createLesson throws NOT_FOUND for a missing course", async () => {
    const { db } = makeDb({ rows: [[courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      P.createLesson({ input: { courseId: 404, titleEn: "L", titleAr: "ل" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Course not found" });
  });

  it("createLesson appends after MAX(sortOrder) (not count) and broadcasts for published lessons", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "power", titleAr: "الكهرباء", titleEn: "Power" }]]],
        [lessons, [[{ maxSort: 4 }]]],
      ],
      insertResults: [[{ id: 12 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.createLesson({
      input: { courseId: 1, titleEn: "Episode 5", titleAr: "الحلقة ٥", isPublished: true, videoUrl: "  https://y.t/v1  " },
    });
    expect(out).toEqual({ success: true, id: 12 });
    const values = writes[0].values as Record<string, unknown>;
    expect(values.sortOrder).toBe(5); // maxSort + 1
    expect(values.videoUrl).toBe("https://y.t/v1"); // trimmed
    expect(values.durationMinutes).toBe(0); // ?? 0 fallback — the legacy table rejects NULL
    expect(pushNotification).toHaveBeenCalledOnce();
    expect((pushNotification.mock.calls[0] as unknown[])[0]).toMatchObject({ type: "lesson", url: "/courses/power" });
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).toHaveBeenCalledOnce();
  });

  it("createLesson stays silent (no broadcast) for unpublished lessons", async () => {
    const { db } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "power", titleAr: null, titleEn: "Power" }]]],
        [lessons, [[{ maxSort: null }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    await P.createLesson({ input: { courseId: 1, titleEn: "Draft", titleAr: "مسودة", isPublished: false } });
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("updateLesson clears an empty videoUrl to null and updates only provided fields", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.updateLesson({ input: { id: 3, videoUrl: "   ", isFree: true } });
    expect(out).toEqual({ success: true });
    const set = writes[0].set as Record<string, unknown>;
    expect(set.videoUrl).toBeNull();
    expect(set.isFree).toBe(true);
  });

  it("updateLesson short-circuits when nothing was provided", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.updateLesson({ input: { id: 3 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });

  it("deleteLesson removes the lesson and its progress/quiz/note rows", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.deleteLesson({ input: { id: 3 } });
    expect(out).toEqual({ success: true });
    expect(writes.map((w) => w.table)).toEqual([lessonProgress, quizQuestions, userNotes, lessons]);
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
  });
});

// ─── moveLesson ──────────────────────────────────────────────────────────────
describe("admin-courses — moveLesson", () => {
  it("throws NOT_FOUND for a missing lesson", async () => {
    const { db } = makeDb({ rows: [[lessons, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.moveLesson({ input: { id: 1, direction: "up" } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("swaps the lesson with the next sibling and renormalizes only changed rows", async () => {
    const { db, writes } = makeDb({
      rows: [
        [lessons, [[{ id: 2, courseId: 1 }], [{ id: 1, sortOrder: 1 }, { id: 2, sortOrder: 2 }, { id: 3, sortOrder: 3 }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.moveLesson({ input: { id: 2, direction: "down" } });
    expect(out).toEqual({ success: true, moved: true });
    const updates = writes.filter((w) => w.kind === "update");
    expect(updates).toHaveLength(2); // id 1 keeps its sortOrder → no write
    const sets = updates.map((u) => u.set as Record<string, unknown>);
    expect(sets).toContainEqual({ sortOrder: 3 }); // id 2 → 3
    expect(sets).toContainEqual({ sortOrder: 2 }); // id 3 → 2
    expect(invalidateCourseCache).toHaveBeenCalledOnce();
    expect(invalidateStatsCache).not.toHaveBeenCalled(); // move only busts the course cache
  });

  it("reports moved:false at the boundary (first lesson moved up)", async () => {
    const { db, writes } = makeDb({
      rows: [
        [lessons, [[{ id: 1, courseId: 1 }], [{ id: 1, sortOrder: 1 }, { id: 2, sortOrder: 2 }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.moveLesson({ input: { id: 1, direction: "up" } });
    expect(out).toEqual({ success: true, moved: false });
    expect(writes.filter((w) => w.kind === "update")).toHaveLength(0);
  });
});

// ─── importPlaylistVideos ────────────────────────────────────────────────────
describe("admin-courses — importPlaylistVideos", () => {
  const lesson = (videoId: string, title: string, watchUrl: string) => ({ videoId, title, watchUrl });

  it("throws NOT_FOUND for a missing course", async () => {
    const { db } = makeDb({ rows: [[courses, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.importPlaylistVideos({ input: { courseId: 9 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(fetchPlaylistVideosForImport).not.toHaveBeenCalled();
  });

  it("inserts only fresh, real (non-placeholder, unlinked) videos with verbatim titles", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "power", titleAr: "ك", titleEn: "P" }]]],
        [lessons, [[{ videoUrl: "https://youtu.be/abcdefghijk" }], [{ maxSort: 7 }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    fetchPlaylistVideosForImport.mockResolvedValue({
      items: [
        lesson("abcdefghijk", "Linked one", "https://youtu.be/abcdefghijk"),
        lesson("bbcdefghijk", "Private video", "https://youtu.be/bbcdefghijk"),
        lesson("cbcdefghijk", "Fresh episode", "https://youtu.be/cbcdefghijk"),
      ],
      verified: true,
    });
    vi.mocked(isPlaceholderTitle).mockImplementation((t: string) => /private/i.test(t));
    const out = await P.importPlaylistVideos({ input: { courseId: 1 } });
    expect(out).toEqual({
      created: 1,
      skipped: 2, // linked "abcdefghijk" + placeholder "Private video"
      total: 3,
      verified: true,
      titles: [{ videoId: "cbcdefghijk", title: "Fresh episode" }],
    });
    const values = writes[0].values as Array<Record<string, unknown>>;
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({
      courseId: 1,
      titleEn: "Fresh episode",
      titleAr: "Fresh episode", // verbatim YouTube title in BOTH fields
      videoUrl: "https://youtu.be/cbcdefghijk",
      durationMinutes: 0, // never NULL — legacy table rejects it
      sortOrder: 8, // maxSort + 1
      isFree: false,
      isPublished: true,
    });
    expect(pushNotification).toHaveBeenCalledOnce();
  });

  it("returns created:0 without any insert when every candidate is linked or a placeholder", async () => {
    const { db, writes } = makeDb({
      rows: [
        [courses, [[{ id: 1, slug: "power", titleAr: "ك", titleEn: "P" }]]],
        [lessons, [[{ videoUrl: "https://youtu.be/abcdefghijk" }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    fetchPlaylistVideosForImport.mockResolvedValue({
      items: [lesson("abcdefghijk", "Linked one", "https://youtu.be/abcdefghijk")],
      verified: false,
    });
    const out = await P.importPlaylistVideos({ input: { courseId: 1 } });
    expect(out).toEqual({ created: 0, skipped: 1, total: 1, verified: false, titles: [] });
    expect(writes).toHaveLength(0);
    expect(pushNotification).not.toHaveBeenCalled();
  });
});

// ─── youtubePlaylistVideos / youtubeVideoTitle ───────────────────────────────
describe("admin-courses — youtube helpers", () => {
  it("youtubePlaylistVideos lists the playlist (fresh fetch) with no error", async () => {
    fetchPlaylistVideosForImport.mockResolvedValue({ items: [{ videoId: "v1", title: "T" }], verified: true });
    const out = await P.youtubePlaylistVideos({});
    expect(out).toEqual({ playlistId: "PL-TEST", items: [{ videoId: "v1", title: "T" }], verified: true, error: null });
  });

  it("youtubePlaylistVideos degrades a fetch failure to an honest empty result + error flag", async () => {
    fetchPlaylistVideosForImport.mockRejectedValue(new Error("throttled"));
    const out = await P.youtubePlaylistVideos({});
    expect(out).toMatchObject({ playlistId: "PL-TEST", items: [], verified: false, error: "throttled" });
  });

  it("youtubeVideoTitle returns the live oEmbed title for a YouTube link", async () => {
    fetchOembedVerdict.mockResolvedValue({ status: "ok", title: "Official Title" });
    const out = await P.youtubeVideoTitle({ input: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } });
    expect(out).toEqual({ videoId: "dQw4w9WgXcQ", title: "Official Title" });
    expect(fetchOembedVerdict).toHaveBeenCalledWith("dQw4w9WgXcQ");
  });

  it("youtubeVideoTitle answers null/null for a non-YouTube link", async () => {
    const out = await P.youtubeVideoTitle({ input: { url: "https://vimeo.com/123" } });
    expect(out).toEqual({ videoId: null, title: null });
    expect(fetchOembedVerdict).not.toHaveBeenCalled();
  });

  it("youtubeVideoTitle answers null title when the oEmbed verdict is not ok, and swallows fetch errors", async () => {
    fetchOembedVerdict.mockResolvedValue({ status: "gone", title: null });
    const gone = await P.youtubeVideoTitle({ input: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } });
    expect(gone).toEqual({ videoId: "dQw4w9WgXcQ", title: null });

    fetchOembedVerdict.mockRejectedValue(new Error("network"));
    const failed = await P.youtubeVideoTitle({ input: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } });
    expect(failed).toEqual({ videoId: null, title: null });
  });
});

// ─── sync engine control surface ─────────────────────────────────────────────
describe("admin-courses — youtube sync engine", () => {
  it("youtubeSyncStatus merges the sync info with the playlist URL from contact settings", async () => {
    const { db } = makeDb({
      rows: [[siteSettings, [[{ key: "youtubeUrl", value: "https://youtube.com/playlist?list=PL-TEST" }, { key: "email", value: "x@y.z" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.youtubeSyncStatus({});
    expect(out).toMatchObject({ playlistUrl: "https://youtube.com/playlist?list=PL-TEST", playlistId: "PL-TEST" });
  });

  it("syncPlaylistNow appends the throttle notice when the fetch came back empty", async () => {
    fetchPlaylistVideosForImport.mockResolvedValue({ items: [], verified: true });
    vi.mocked(getLastGoodVideos).mockResolvedValue([]);
    applyPlaylistSync.mockResolvedValue({ ok: true, added: 0, updated: 0, removed: 0, message: "done" });
    const out = (await P.syncPlaylistNow({ input: { replace: false } })) as unknown as { message: string };
    expect(applyPlaylistSync).toHaveBeenCalledWith([], { replace: false, reason: "admin-manual" });
    expect(out.message).toContain("تعذّر الوصول إلى قائمة يوتيوب");
    expect(out.message).toContain("done");
  });

  it("✅ ROOT-CURE 2026-12-23: falls back to the last pushed list when the live fetch is empty (egress-dead Space)", async () => {
    fetchPlaylistVideosForImport.mockResolvedValue({ items: [], verified: true });
    vi.mocked(getLastGoodVideos).mockResolvedValue([{ videoId: "v1", title: "T1" }, { videoId: "v2", title: "T2" }]);
    applyPlaylistSync.mockResolvedValue({ ok: true, added: 0, updated: 12, removed: 0, message: "" });
    const out = (await P.syncPlaylistNow({ input: { replace: true } })) as unknown as { message: string };
    expect(applyPlaylistSync).toHaveBeenCalledWith(
      [{ videoId: "v1", title: "T1" }, { videoId: "v2", title: "T2" }],
      { replace: false, reason: "admin-manual:last-good" }, // a cached snapshot must NEVER drive the destructive purge
    );
    expect(out.message).toContain("آخر قائمة موثوقة");
  });

  it("syncPlaylistNow reports an already-up-to-date playlist on a zero-diff verified fetch", async () => {
    fetchPlaylistVideosForImport.mockResolvedValue({ items: [{ videoId: "v", title: "T" }], verified: true });
    applyPlaylistSync.mockResolvedValue({ ok: true, added: 0, updated: 0, removed: 0, message: "" });
    const out = (await P.syncPlaylistNow({ input: { replace: false } })) as unknown as { message: string };
    expect(out.message).toBe("القائمة محدّثة بالفعل — لا يوجد فيديو جديد في بلاي ليست اليوتيوب.");
  });

  it("syncPlaylistNow forces additive mode and discloses it when replace was asked but unverified", async () => {
    fetchPlaylistVideosForImport.mockResolvedValue({ items: [{ videoId: "v", title: "T" }], verified: false });
    applyPlaylistSync.mockResolvedValue({ ok: true, added: 1, updated: 0, removed: 0, message: "added" });
    const out = (await P.syncPlaylistNow({ input: { replace: true } })) as unknown as { message: string };
    expect(applyPlaylistSync).toHaveBeenCalledWith([{ videoId: "v", title: "T" }], {
      replace: false, // degraded fetch — destructive cleanup refused
      reason: "admin-manual",
    });
    expect(out.message).toContain("تم تجاهل طلب الحذف الشامل");
  });

  it("syncPlaylistNow passes replace through when the snapshot is verified", async () => {
    fetchPlaylistVideosForImport.mockResolvedValue({ items: [{ videoId: "v", title: "T" }], verified: true });
    applyPlaylistSync.mockResolvedValue({ ok: true, added: 0, updated: 1, removed: 1, message: "synced" });
    const out = await P.syncPlaylistNow({ input: { replace: true } });
    expect(applyPlaylistSync).toHaveBeenCalledWith([{ videoId: "v", title: "T" }], { replace: true, reason: "admin-manual" });
    expect(out).toMatchObject({ ok: true, updated: 1, removed: 1 });
  });

  it("updateYoutubeSyncSettings delegates to saveSyncSettings", async () => {
    saveSyncSettings.mockResolvedValue({ autoImport: true, autoCover: true });
    const out = await P.updateYoutubeSyncSettings({ input: { autoImport: true, autoCover: true } });
    expect(saveSyncSettings).toHaveBeenCalledWith({ autoImport: true, autoCover: true });
    expect(out).toEqual({ success: true, settings: { autoImport: true, autoCover: true } });
  });
});
