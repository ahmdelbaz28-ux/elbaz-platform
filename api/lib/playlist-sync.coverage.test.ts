/**
 * COVERAGE SUITE (task wave D, test 4-d) — playlist-sync.ts REST lanes.
 *
 * playlist-sync.test.ts already pins the pure planner (planPlaylistSync,
 * placeholders, deadYouTubePurgeIds). This file covers the DB-bound half:
 *   - settings/state persistence (defaults, merge, strict vs lenient reads)
 *   - the advisory-lock lifecycle (acquired / busy / engine-without-GET_LOCK)
 *   - applyPlaylistSync end-to-end over a fake drizzle handle: inserts,
 *     drift updates, one-time purge, dead-YouTube self-heal, cover sync,
 *     capped+deduped announcements, state write, cache invalidation
 *   - failure recording (DrizzleQueryError cause unwrapping) + blind ticks
 *   - runAutoPlaylistSync gating and getDashboardSyncInfo
 *
 * All DB access goes through the identity/queue-keyed fake (same pattern as
 * promo-delete-guard.test.ts); the watcher pipeline and notifications are
 * module mocks. No network, no real database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── hoisted state shared with the mocks ────────────────────────────────────
const state = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  inserts: [] as { table: unknown; values: Record<string, unknown> }[],
  updates: [] as { table: unknown; patch: Record<string, unknown> }[],
  deletes: [] as { table: unknown }[],
  rawResults: [] as unknown[][],
  rawExecuteThrows: null as Error | null,
  dbThrows: false,
  updateThrows: null as Error | null,
  pushResults: [] as (string | null)[],
  released: 0,
}));

vi.mock("../queries/connection.js", () => ({
  getDb: () => {
    if (state.dbThrows) throw new Error("pool closed");
    return {
      select: () => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        from: (_table: unknown) => ({
          where: () => {
            const rows = state.selectQueue.shift() ?? [];
            return {
              then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) => Promise.resolve(rows).then(res, rej),
              limit: async () => rows,
              orderBy: async () => rows,
            };
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          state.inserts.push({ table, values });
          return {
            $returningId: async () => [{ id: state.inserts.length }],
            onDuplicateKeyUpdate: async () => [],
          };
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => {
          if (state.updateThrows) throw state.updateThrows;
          state.updates.push({ table, patch });
          return { where: async () => [] };
        },
      }),
      delete: (table: unknown) => ({
        where: async () => {
          state.deletes.push({ table });
          return [];
        },
      }),
    };
  },
  getRawConnection: async () => {
    if (state.rawExecuteThrows) {
      return {
        execute: async () => {
          throw state.rawExecuteThrows;
        },
        release: () => {
          state.released++;
        },
      };
    }
    return {
      execute: async () => state.rawResults.shift() ?? [[{ acquired: 1 }]],
      release: () => {
        state.released++;
      },
    };
  },
}));
vi.mock("./cache.js", () => ({ invalidateCourseDetailCache: vi.fn() }));
vi.mock("./notification-broadcast.js", () => ({
  pushNotification: vi.fn(async () => state.pushResults.shift() ?? null),
  pruneOldNotifications: vi.fn(),
}));
vi.mock("./youtube-watcher.js", () => ({
  fetchPlaylistVideosForImport: vi.fn(async () => ({ items: [], verified: true })),
  getChannelUrl: () => "https://www.youtube.com/channel/test-channel",
  getPlaylistId: () => "PLtest-playlist",
}));

import { invalidateCourseDetailCache } from "./cache.js";
import { pushNotification } from "./notification-broadcast.js";
import { fetchPlaylistVideosForImport } from "./youtube-watcher.js";
import { courses, lessons, notifications, siteSettings } from "@db/schema";
import {
  applyPlaylistSync,
  getDashboardSyncInfo,
  getLastGoodVideos,
  getSyncSettings,
  getSyncState,
  getSyncStateStrict,
  runAutoPlaylistSync,
  saveSyncSettings,
  type ExistingLesson,
} from "./playlist-sync.js";
import type { ParsedVideo } from "./notification-utils.js";

// ── helpers ────────────────────────────────────────────────────────────────

const V1: ParsedVideo = { videoId: "0l7WBjMF6uo", title: "كورس ETAP | الحلقة الأولى" };
const V2: ParsedVideo = { videoId: "avugPlx0sXw", title: "كورس ETAP | الحلقة الثانية" };

function lesson(partial: Partial<ExistingLesson> & { id: number }): ExistingLesson {
  return { titleEn: "", titleAr: "", videoUrl: null, sortOrder: 0, ...partial };
}

const COURSE_ROW = { id: 5, slug: "etap-complete-course", titleAr: "كورس ETAP الكامل", thumbnail: null };

/** Seed the fake-DB select queue in the EXACT order applyPlaylistSync consumes it. */
function seedSync(opts: {
  course?: Record<string, unknown> | null;
  settings?: Record<string, unknown>;
  syncState?: PlaylistSyncStateLike | null;
  existing?: ExistingLesson[];
  notificationHits?: number; // rows returned per alreadyAnnounced select
} = {}) {
  const { course = COURSE_ROW, settings, syncState = null, existing = [], notificationHits = 0 } = opts;
  state.selectQueue.push([course]); // findTargetCourse
  state.selectQueue.push([settings ? { value: JSON.stringify(settings) } : { value: null }]); // getSyncSettings
  state.selectQueue.push([syncState ? { value: JSON.stringify(syncState) } : { value: null }]); // getSyncStateStrict
  state.selectQueue.push(existing); // existing lessons
  for (let i = 0; i < 8; i++) state.selectQueue.push(new Array(notificationHits).fill(0).map(() => ({ id: 99 })));
}
type PlaylistSyncStateLike = { lastSuccessAt?: string; videosFound?: number; prunedOnce?: boolean; lastError?: string | null };

function lastStateInsert(): Record<string, unknown> | undefined {
  return [...state.inserts].reverse().find((i) => i.table === siteSettings)?.values;
}

beforeEach(() => {
  state.selectQueue.length = 0;
  state.inserts.length = 0;
  state.updates.length = 0;
  state.deletes.length = 0;
  state.rawResults.length = 0;
  state.rawExecuteThrows = null;
  state.dbThrows = false;
  state.updateThrows = null;
  state.pushResults.length = 0;
  state.released = 0;
  vi.mocked(pushNotification).mockClear();
  vi.mocked(invalidateCourseDetailCache).mockClear();
});

// ════════════════════════════════════════════════════════════════════════
// settings / state persistence
// ════════════════════════════════════════════════════════════════════════

describe("settings + state persistence", () => {
  it("getSyncSettings returns the defaults when no row exists", async () => {
    state.selectQueue.push([]);
    const s = await getSyncSettings();
    expect(s).toEqual({ autoImport: true, autoImportFree: true, autoCover: true });
  });

  it("getSyncSettings merges a partial row over the defaults", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ autoImport: false }) }]);
    const s = await getSyncSettings();
    expect(s).toEqual({ autoImport: false, autoImportFree: true, autoCover: true });
  });

  it("getSyncSettings fails safe to the defaults when the DB read throws", async () => {
    state.dbThrows = true;
    expect(await getSyncSettings()).toEqual({ autoImport: true, autoImportFree: true, autoCover: true });
  });

  it("saveSyncSettings merges the patch over the current row and persists it", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ autoImport: true, autoImportFree: true, autoCover: true }) }]);
    const next = await saveSyncSettings({ autoImportFree: false });
    expect(next.autoImportFree).toBe(false);
    const insert = state.inserts.find((i) => i.table === siteSettings);
    expect(insert && JSON.parse(insert.values.value as string)).toEqual({ autoImport: true, autoImportFree: false, autoCover: true });
    expect(insert!.values.section).toBe("youtubeSync");
    expect(insert!.values.key).toBe("settings");
  });

  it("getSyncState parses the stored row and returns null when absent or broken", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ added: 2 }) }]);
    expect(await getSyncState()).toEqual({ added: 2 });
    state.selectQueue.push([]);
    expect(await getSyncState()).toBeNull();
    state.dbThrows = true;
    expect(await getSyncState()).toBeNull();
  });

  it("getSyncStateStrict THROWS on DB errors — the purge must never re-arm on a failed read", async () => {
    state.dbThrows = true;
    await expect(getSyncStateStrict()).rejects.toThrow("pool closed");
  });
});

// ════════════════════════════════════════════════════════════════════════
// applyPlaylistSync — the full apply phase
// ════════════════════════════════════════════════════════════════════════

describe("applyPlaylistSync", () => {
  it("reports a missing target course without touching anything", async () => {
    state.selectQueue.push([]); // no course row
    const summary = await applyPlaylistSync([V1]);
    expect(summary.ok).toBe(false);
    expect(summary.message).toBe("target course not found");
    expect(state.inserts).toHaveLength(0);
  });

  it("a blind (zero-video) tick stamps a failure into the state row when nothing healthy exists", async () => {
    seedSync({ syncState: null });
    const summary = await applyPlaylistSync([], { reason: "watcher-tick" });
    expect(summary.message).toBe("playlist unavailable (throttled?) — nothing changed");
    const st = lastStateInsert();
    expect(st && JSON.parse(st.value as string).lastError).toBe("playlist fetch returned zero videos");
    expect(summary.ok).toBe(false);
  });

  it("a blind tick NEVER overwrites a recent healthy sync record (state flapping root-cure)", async () => {
    seedSync({
      syncState: { lastSuccessAt: new Date(Date.now() - 5 * 60_000).toISOString(), videosFound: 12, prunedOnce: true },
    });
    const summary = await applyPlaylistSync([], { reason: "watcher-tick" });
    expect(summary.message).toBe("playlist unavailable (throttled?) — nothing changed");
    expect(state.inserts).toHaveLength(0); // healthy record preserved verbatim
  });

  it("a busy advisory lock skips the tick without an error (another sync covers it)", async () => {
    state.rawResults.push([[{ acquired: 0 }]]);
    seedSync({ existing: [] });
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.ok).toBe(true);
    expect(summary.message).toContain("another playlist sync is in flight");
    expect(state.inserts).toHaveLength(0);
    expect(state.released).toBe(1); // the losing caller gave its connection back
  });

  it("engines without GET_LOCK proceed unlocked instead of refusing to sync", async () => {
    state.rawExecuteThrows = new Error("GET_LOCK not supported");
    seedSync({ existing: [] });
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.ok).toBe(true);
    expect(summary.added).toBe(1);
  });

  it("full first sync: inserts, drift updates, one-time purge, cover, announcements, state + cache", async () => {
    seedSync({
      existing: [
        lesson({ id: 7, titleEn: "عنوان مبتكر", titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 1 }),
        lesson({ id: 8, titleEn: "درس R2", titleAr: "درس R2", videoUrl: "https://cdn.example.com/x.m3u8", sortOrder: 2 }),
        lesson({ id: 9, titleEn: "حلقة محذوفة", titleAr: "حلقة محذوفة", videoUrl: "https://www.youtube.com/watch?v=DeadVideo11", sortOrder: 3 }),
      ],
    });
    state.pushResults.push("evt-1");
    const summary = await applyPlaylistSync([V1, V2], { reason: "ingest:gh-relay" });

    expect(summary.ok).toBe(true);
    expect(summary.courseSlug).toBe("etap-complete-course");
    expect(summary.added).toBe(1);
    expect(summary.updated).toBe(1);
    expect(summary.removed).toBe(2); // one-time purge swept the R2 + dead-YouTube rows
    expect(summary.coverUpdated).toBe(true);
    expect(summary.announced).toBe(1);

    // insert shape: verbatim title, watch URL, 0 duration (never NULL), published
    const lessonInsert = state.inserts.find((i) => i.table === lessons);
    expect(lessonInsert!.values).toMatchObject({
      titleEn: V2.title,
      titleAr: V2.title,
      videoUrl: "https://www.youtube.com/watch?v=avugPlx0sXw",
      durationMinutes: 0,
      sortOrder: 2,
      isFree: true,
      isPublished: true,
    });
    // drift update re-titles with the verbatim YouTube name
    const lessonUpdate = state.updates.find((u) => u.table === lessons);
    expect(lessonUpdate!.patch).toMatchObject({ titleEn: V1.title, titleAr: V1.title, sortOrder: 1 });
    // one-time purge cascaded through progress → quizzes → notes → lessons
    expect(state.deletes).toHaveLength(4);
    // cover = FIRST playlist video's maxres thumbnail (credibility rule)
    const courseUpdate = state.updates.find((u) => u.table === courses);
    expect(String(courseUpdate!.patch.thumbnail)).toContain(V1.videoId);
    // announcement rides the sync with the video data payload
    expect(pushNotification).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pushNotification).mock.calls[0]![0].data).toEqual({ videoId: V2.videoId, playlistId: "PLtest-playlist" });
    // state row records the healthy sync
    const st = lastStateInsert();
    expect(st && JSON.parse(st.value as string)).toMatchObject({ videosFound: 2, added: 1, lastError: null, prunedOnce: true });
    expect(invalidateCourseDetailCache).toHaveBeenCalledWith("etap-complete-course");
    // the advisory lock was released exactly once
    expect(state.released).toBe(1);
  });

  it("after prunedOnce the auto tick never mass-deletes, but trusted ingest ticks still purge dead YouTube lessons", async () => {
    seedSync({
      syncState: { prunedOnce: true },
      existing: [
        lesson({ id: 46, titleEn: "ETAP 3D Database", titleAr: "ETAP 3D Database", videoUrl: "https://www.youtube.com/watch?v=Gone46Video", sortOrder: 1 }),
      ],
    });
    const summary = await applyPlaylistSync([V1], { reason: "ingest:gh-relay" });
    expect(summary.ok).toBe(true);
    expect(summary.removed).toBe(1);
    expect(summary.removedDeadYouTube).toBe(1);
    expect(state.deletes).toHaveLength(4); // cascade for the dead lesson only
    // the dead lesson was NOT re-inserted and V1 was
    expect(state.inserts.find((i) => i.table === lessons)?.values.videoUrl).toContain(V1.videoId);
  });

  it("an UNTRUSTED source (watcher-tick) never triggers the dead-YouTube purge", async () => {
    seedSync({
      syncState: { prunedOnce: true },
      existing: [
        lesson({ id: 46, titleEn: "ETAP 3D Database", titleAr: "ETAP 3D Database", videoUrl: "https://www.youtube.com/watch?v=Gone46Video", sortOrder: 1 }),
      ],
    });
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.ok).toBe(true);
    expect(summary.removedDeadYouTube).toBeUndefined();
    expect(state.deletes).toHaveLength(0);
  });

  it("announcements are deduped against previously announced videoIds", async () => {
    seedSync({ existing: [], notificationHits: 1 }); // notifications table already has this videoId
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.ok).toBe(true);
    expect(summary.announced).toBe(0);
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("announcement bursts are capped at 3 notifications per sync", async () => {
    seedSync({ existing: [], notificationHits: 0 });
    const videos: ParsedVideo[] = [V1, V2, { videoId: "vid33333333", title: "الثالثة" }, { videoId: "vid44444444", title: "الرابعة" }];
    state.pushResults.push("e1", "e2", "e3", "e4");
    const summary = await applyPlaylistSync(videos, { reason: "watcher-tick" });
    expect(summary.added).toBe(4);
    expect(summary.announced).toBe(3); // NOTIFY_MAX_PER_SYNC
    expect(pushNotification).toHaveBeenCalledTimes(3);
  });

  it("a failed push does not count toward the cap and never fails the sync", async () => {
    seedSync({ existing: [], notificationHits: 0 });
    state.pushResults.push(null, null);
    const summary = await applyPlaylistSync([V1, V2], { reason: "watcher-tick" });
    expect(summary.ok).toBe(true);
    expect(summary.announced).toBe(0);
    expect(pushNotification).toHaveBeenCalledTimes(2);
  });

  it("failures are recorded: the driver cause is unwrapped and persisted in the state row", async () => {
    seedSync({ existing: [] });
    state.updateThrows = Object.assign(new Error("DrizzleQueryError"), { cause: new Error("Unknown column 'titleEn' in 'field list'") });
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.ok).toBe(false);
    expect(summary.message).toBe("Unknown column 'titleEn' in 'field list'");
    const st = lastStateInsert();
    expect(st && JSON.parse(st.value as string).lastError).toContain("Unknown column");
    // the lock was still released through the finally block
    expect(state.released).toBe(1);
  });

  it("cover sync honors the autoCover=false setting", async () => {
    seedSync({ settings: { autoImport: true, autoImportFree: true, autoCover: false }, existing: [] });
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.ok).toBe(true);
    expect(summary.coverUpdated).toBe(false);
    expect(state.updates.find((u) => u.table === courses)).toBeUndefined();
  });

  it("auto-imported lessons can be paid (autoImportFree=false)", async () => {
    seedSync({ settings: { autoImport: true, autoImportFree: false, autoCover: true }, existing: [] });
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(state.inserts.find((i) => i.table === lessons)?.values.isFree).toBe(false);
    expect(summary.ok).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════
// ✅ ROOT-CURE (2026-12-23, stale course cover): URL-equality can never
// detect a thumbnail ART change under the SAME first-video id — the owner
// re-uploads the poster, the URL is identical, the pixels are not. Trusted
// relays now hash the thumbnail BYTES (sha256-16) and the cover is stored
// with a `?v=<hash>` buster: a new hash = a new URL = a real DB update AND
// a real browser fetch.
// ════════════════════════════════════════════════════════════════════════

describe("cover content-hash root-cure", () => {
  const FIRST = lesson({ id: 7, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 1 });

  it("a cover hash re-busts the URL when the art changed under the same video id", async () => {
    seedSync({ existing: [FIRST] });
    // the course already carries the OLD art of the SAME first video —
    // the exact production scenario the legacy URL-equality check missed
    state.selectQueue[0] = [{ ...COURSE_ROW, thumbnail: "https://i.ytimg.com/vi/0l7WBjMF6uo/maxresdefault.jpg" }];
    const summary = await applyPlaylistSync([V1], {
      reason: "ingest:gh-relay",
      cover: { videoId: V1.videoId, hash: "abcd1234abcd1234", variant: "maxres" },
    });
    expect(summary.coverUpdated).toBe(true);
    const courseUpdate = state.updates.find((u) => u.table === courses);
    expect(String(courseUpdate!.patch.thumbnail)).toBe("https://i.ytimg.com/vi/0l7WBjMF6uo/maxresdefault.jpg?v=abcd1234abcd1234");
  });

  it("an unchanged cover hash never rewrites the row (no churn)", async () => {
    seedSync({ existing: [FIRST] });
    state.selectQueue[0] = [{ ...COURSE_ROW, thumbnail: "https://i.ytimg.com/vi/0l7WBjMF6uo/maxresdefault.jpg?v=abcd1234abcd1234" }];
    const summary = await applyPlaylistSync([V1], {
      reason: "ingest:gh-relay",
      cover: { videoId: V1.videoId, hash: "abcd1234abcd1234", variant: "maxres" },
    });
    expect(summary.coverUpdated).toBe(false);
    expect(state.updates.find((u) => u.table === courses)).toBeUndefined();
  });

  it("a hash-less tick never reverts a busted cover URL to the clean one", async () => {
    seedSync({ existing: [FIRST] });
    state.selectQueue[0] = [{ ...COURSE_ROW, thumbnail: "https://i.ytimg.com/vi/0l7WBjMF6uo/maxresdefault.jpg?v=abcd1234abcd1234" }];
    const summary = await applyPlaylistSync([V1], { reason: "watcher-tick" });
    expect(summary.coverUpdated).toBe(false);
    expect(state.updates.find((u) => u.table === courses)).toBeUndefined();
  });

  it("a cover hint for a video that is NOT the playlist head is ignored (clean maxres fallback)", async () => {
    seedSync({ existing: [] });
    const summary = await applyPlaylistSync([V1], {
      reason: "ingest:gh-relay",
      cover: { videoId: "avugPlx0sXw", hash: "abcd1234abcd1234", variant: "maxres" },
    });
    expect(summary.coverUpdated).toBe(true);
    const courseUpdate = state.updates.find((u) => u.table === courses);
    expect(String(courseUpdate!.patch.thumbnail)).toBe("https://i.ytimg.com/vi/0l7WBjMF6uo/maxresdefault.jpg");
  });

  it("every successful sync persists lastVideos — the admin fallback cache", async () => {
    seedSync({ existing: [FIRST] });
    await applyPlaylistSync([V1, V2], { reason: "ingest:gh-relay" });
    const st = lastStateInsert();
    expect(JSON.parse(st!.value as string).lastVideos).toEqual([
      { videoId: V1.videoId, title: V1.title },
      { videoId: V2.videoId, title: V2.title },
    ]);
  });

  it("getLastGoodVideos returns the cached list and [] when absent or broken", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ lastVideos: [{ videoId: V1.videoId, title: V1.title }] }) }]);
    expect(await getLastGoodVideos()).toEqual([{ videoId: V1.videoId, title: V1.title }]);
    state.selectQueue.push([]);
    expect(await getLastGoodVideos()).toEqual([]);
    state.selectQueue.push([{ value: JSON.stringify({ lastVideos: "garbage" }) }]);
    expect(await getLastGoodVideos()).toEqual([]);
  });

  it("getDashboardSyncInfo strips lastVideos from the dashboard state payload", async () => {
    state.selectQueue.push([COURSE_ROW]);
    state.selectQueue.push([{ value: null }]); // settings
    state.selectQueue.push([{ value: JSON.stringify({ added: 5, lastVideos: [{ videoId: V1.videoId, title: V1.title }] }) }]);
    state.selectQueue.push([]);
    const info = await getDashboardSyncInfo();
    expect(info.state).toEqual({ added: 5 });
  });
});

// ════════════════════════════════════════════════════════════════════════
// runAutoPlaylistSync + dashboard introspection
// ════════════════════════════════════════════════════════════════════════

describe("runAutoPlaylistSync", () => {
  it("returns null when autoImport is OFF", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ autoImport: false }) }]);
    expect(await runAutoPlaylistSync()).toBeNull();
    expect(fetchPlaylistVideosForImport).not.toHaveBeenCalled();
  });

  it("returns null (never throws) when the playlist pipeline fails", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ autoImport: true }) }]);
    vi.mocked(fetchPlaylistVideosForImport).mockRejectedValueOnce(new Error("relay down"));
    expect(await runAutoPlaylistSync()).toBeNull();
  });

  it("applies the sync with the fetched playlist for the watcher tick", async () => {
    state.selectQueue.push([{ value: JSON.stringify({ autoImport: true }) }]); // getSyncSettings gate
    vi.mocked(fetchPlaylistVideosForImport).mockResolvedValueOnce({ items: [{ videoId: V1.videoId, title: V1.title, watchUrl: "", thumbnailUrl: "" }], verified: true });
    // applyPlaylistSync's own queue (settings + state reads happen inside apply again)
    state.selectQueue.push([COURSE_ROW], [{ value: null }], [{ value: null }], [], [[]], [[]]);
    const summary = await runAutoPlaylistSync();
    expect(summary && summary.ok).toBe(true);
    expect(summary && summary.added).toBe(1);
  });
});

describe("getDashboardSyncInfo", () => {
  it("counts lessons and YouTube-linked lessons for the course dashboard", async () => {
    state.selectQueue.push([COURSE_ROW]); // course
    state.selectQueue.push([{ value: null }]); // settings
    state.selectQueue.push([{ value: JSON.stringify({ added: 5 }) }]); // state
    state.selectQueue.push([
      { videoUrl: "https://youtu.be/0l7WBjMF6uo" },
      { videoUrl: "r2/courses/lesson.mp4" },
      { videoUrl: "https://www.youtube.com/watch?v=avugPlx0sXw" },
    ]);
    const info = await getDashboardSyncInfo();
    expect(info.courseFound).toBe(true);
    expect(info.courseTitle).toBe("كورس ETAP الكامل");
    expect(info.lessonCount).toBe(3);
    expect(info.youtubeLessonCount).toBe(2);
    expect(info.state).toEqual({ added: 5 });
    expect(info.settings.autoImport).toBe(true);
  });

  it("degrades gracefully when the course is missing", async () => {
    state.selectQueue.push([]); // course
    state.selectQueue.push([{ value: null }]); // settings
    state.selectQueue.push([]); // state
    const info = await getDashboardSyncInfo();
    expect(info.courseFound).toBe(false);
    expect(info.courseTitle).toBeNull();
    expect(info.lessonCount).toBe(0);
    expect(info.youtubeLessonCount).toBe(0);
  });
});

// silence unused-import lint on the notifications table (used only as identity key)
void notifications;
