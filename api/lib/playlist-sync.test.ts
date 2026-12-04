import { describe, expect, it, vi } from "vitest";

// The sync module imports the DB connection chain + the watcher pipeline,
// which validate env at import time. Planning tests are pure — mock the
// heavy dependencies away.
vi.mock("../queries/connection.js", () => ({ getDb: vi.fn() }));
vi.mock("./env.js", () => ({ env: { NODE_ENV: "test", isProduction: false } }));
vi.mock("./youtube-watcher.js", () => ({ fetchPlaylistVideosForImport: vi.fn(async () => ({ items: [], verified: true })) }));
vi.mock("./cache.js", () => ({ invalidateCourseDetailCache: vi.fn() }));

import { planPlaylistSync, isPlaceholderTitle, deadYouTubePurgeIds, type ExistingLesson } from "./playlist-sync.js";
import type { ParsedVideo } from "./notification-utils.js";

const V1: ParsedVideo = { videoId: "0l7WBjMF6uo", title: "كورس ETAP المجاني | تعلم ETAP من الصفر وحتى الاحتراف" };
const V2: ParsedVideo = { videoId: "avugPlx0sXw", title: "تحميل وتسطيب برنامج ETAP 2021 كامل | كورس ايتاب كامل بالعربي #01 | ETAP Course" };

function lesson(partial: Partial<ExistingLesson> & { id: number }): ExistingLesson {
  return {
    titleEn: "",
    titleAr: "",
    videoUrl: null,
    sortOrder: 0,
    ...partial,
  };
}

describe("planPlaylistSync", () => {
  it("inserts every playlist video (verbatim title, playlist order) when the course is empty", () => {
    const plan = planPlaylistSync([], [V1, V2]);
    expect(plan.inserts).toEqual([
      { videoId: V1.videoId, title: V1.title, sortOrder: 1, isFree: true },
      { videoId: V2.videoId, title: V2.title, sortOrder: 2, isFree: true },
    ]);
    expect(plan.updates).toEqual([]);
    expect(plan.removable).toEqual([]);
  });

  it("treats an existing lesson matching a playlist video as synced — no churn", () => {
    const existing = [lesson({ id: 7, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://www.youtube.com/watch?v=0l7WBjMF6uo", sortOrder: 1 })];
    const plan = planPlaylistSync(existing, [V1]);
    expect(plan.inserts).toEqual([]);
    expect(plan.updates).toEqual([]);
    expect(plan.removable).toEqual([]);
  });

  it("flags title drift — the verbatim YouTube name always wins", () => {
    const existing = [lesson({ id: 7, titleEn: "عنوان مبتكر", titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 1 })];
    const plan = planPlaylistSync(existing, [V1]);
    expect(plan.updates).toEqual([{ id: 7, title: V1.title, videoId: V1.videoId, sortOrder: 1 }]);
    expect(plan.removable).toEqual([]);
  });

  it("flags order drift when the owner reorders the playlist", () => {
    const existing = [
      lesson({ id: 1, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 1 }),
      lesson({ id: 2, titleEn: V2.title, titleAr: V2.title, videoUrl: "https://youtu.be/avugPlx0sXw", sortOrder: 2 }),
    ];
    const plan = planPlaylistSync(existing, [V2, V1]); // owner swapped the order
    expect(plan.updates).toEqual([
      { id: 1, title: V1.title, videoId: V1.videoId, sortOrder: 2 },
      { id: 2, title: V2.title, videoId: V2.videoId, sortOrder: 1 },
    ]);
  });

  it("marks non-YouTube demo lessons as removable when the playlist has content", () => {
    const existing = [
      lesson({ id: 11, titleEn: "درس تجريبي", titleAr: "درس تجريبي", videoUrl: "etap/lesson-demo.mp4", sortOrder: 1 }),
      lesson({ id: 12, titleEn: "شرح R2", titleAr: "شرح R2", videoUrl: "https://cdn.example.com/x.m3u8", sortOrder: 2 }),
    ];
    const plan = planPlaylistSync(existing, [V1]);
    expect(plan.removable.map((r) => r.id)).toEqual([11, 12]);
    // ✅ 2026-12-03: R2/manual lessons are NOT YouTube-linked — they must
    // NEVER enter the dead-YouTube self-heal lane (auto-purge protection).
    expect(plan.deadYouTube).toEqual([]);
    expect(plan.inserts).toEqual([{ videoId: V1.videoId, title: V1.title, sortOrder: 1, isFree: true }]);
  });

  it("marks lessons whose video left the playlist as removable", () => {
    const existing = [lesson({ id: 9, titleEn: "حلقة محذوفة", titleAr: "حلقة محذوفة", videoUrl: "https://youtu.be/Deleted12345".slice(0, 32), sortOrder: 1 })];
    const plan = planPlaylistSync(existing, [V1]);
    expect(plan.removable.map((r) => r.id)).toEqual([9]);
    expect(plan.inserts).toEqual([{ videoId: V1.videoId, title: V1.title, sortOrder: 1, isFree: true }]);
  });

  // ✅ ROOT-CURE (2026-12-03, "الفيديو غير متاح" dead lessons): a YouTube-
  // linked lesson whose video LEFT the playlist is a broken embed users click
  // and get a failed player — it must land in the deadYouTube lane so the
  // trusted full-mirror syncs can purge it automatically.
  it("tracks YouTube lessons whose video left the playlist as deadYouTube (self-heal lane)", () => {
    const existing = [
      lesson({ id: 9, titleEn: "حلقة محذوفة", titleAr: "حلقة محذوفة", videoUrl: "https://www.youtube.com/watch?v=DeadVideo11", sortOrder: 1 }),
      lesson({ id: 10, titleEn: "placeholder legacy row", titleAr: "الفيديو غير متاح", videoUrl: "https://youtu.be/abcOldVideo", sortOrder: 2 }),
    ];
    const plan = planPlaylistSync(existing, [V1]);
    expect(plan.removable.map((r) => r.id)).toEqual([9, 10]);
    expect(plan.deadYouTube.map((r) => r.id)).toEqual([9, 10]);
  });

  it("a synced (in-playlist) YouTube lesson is NOT dead — never enters the self-heal lane", () => {
    const existing = [lesson({ id: 7, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://www.youtube.com/watch?v=0l7WBjMF6uo", sortOrder: 1 })];
    const plan = planPlaylistSync(existing, [V1]);
    expect(plan.deadYouTube).toEqual([]);
    expect(plan.removable).toEqual([]);
  });

  it("is conservative when the playlist came back empty (throttled) — nothing removable", () => {
    const existing = [lesson({ id: 11, titleEn: "درس", titleAr: "درس", videoUrl: "etap/x.mp4", sortOrder: 1 })];
    const plan = planPlaylistSync(existing, []);
    expect(plan.removable).toEqual([]);
    expect(plan.inserts).toEqual([]);
    expect(plan.updates).toEqual([]);
  });

  it("matches embed and nocookie url shapes, and respects the isFree option", () => {
    const existing = [
      lesson({ id: 1, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://www.youtube-nocookie.com/embed/0l7WBjMF6uo?rel=0", sortOrder: 1 }),
    ];
    const plan = planPlaylistSync(existing, [V1, V2], { isFree: false });
    expect(plan.updates).toEqual([]);
    expect(plan.inserts).toEqual([{ videoId: V2.videoId, title: V2.title, sortOrder: 2, isFree: false }]);
  });

  it("dedupes a repeated playlist video (keeps first position) and duplicate lessons (first wins)", () => {
    const existing = [
      lesson({ id: 1, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 1 }),
      lesson({ id: 2, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 2 }),
    ];
    const plan = planPlaylistSync(existing, [V1, { ...V1 }]);
    // First lesson is synced; the duplicate has no playlist position → removable
    expect(plan.updates).toEqual([]);
    expect(plan.inserts).toEqual([]);
    expect(plan.removable.map((r) => r.id)).toEqual([2]);
    // The duplicate IS YouTube-linked → it enters the self-heal lane: a
    // trusted sync may purge it (same video still plays via lesson 1 —
    // nothing is lost, the mirror becomes exactly the playlist).
    expect(plan.deadYouTube.map((r) => r.id)).toEqual([2]);
  });
});

// ✅ ROOT-CURE regression (2026-12-04, the dead-lesson self-heal was a silent
// no-op): planExistingLessonMatches pushes the SAME left-the-playlist lesson
// into BOTH `removable` and `deadYouTube`, so deadYouTube ⊆ removable always.
// The purge decision therefore cannot subtract removable ids — on a trusted
// ingest tick (replace=false) it must return exactly the deadYouTube ids, or a
// dead lesson stays published forever (production: lesson #46 "ETAP 3D
// Database" survived green relay runs 2026-12-03 + 2026-12-04 08:06).
describe("deadYouTubePurgeIds (self-heal no-op root-cure 2026-12-04)", () => {
  const DEAD_PLAN = planPlaylistSync(
    [
      lesson({ id: 9, titleEn: "حلقة محذوفة", titleAr: "حلقة محذوفة", videoUrl: "https://www.youtube.com/watch?v=DeadVideo11", sortOrder: 1 }),
      lesson({ id: 46, titleEn: "ETAP 3D Database #06", titleAr: "ETAP 3D Database #06", videoUrl: "https://www.youtube.com/watch?v=Gone46Video", sortOrder: 5 }),
    ],
    [V1],
  );

  it("invariant: left-the-playlist lessons land in BOTH removable and deadYouTube", () => {
    expect(DEAD_PLAN.deadYouTube.map((r) => r.id)).toEqual([9, 46]);
    const removableIds = new Set(DEAD_PLAN.removable.map((r) => r.id));
    for (const dead of DEAD_PLAN.deadYouTube) expect(removableIds.has(dead.id)).toBe(true);
  });

  it("normal trusted ingest tick (replace purge did NOT run) → purges exactly the deadYouTube ids", () => {
    // THE regression: the old subtraction filter returned [] here forever, so
    // the self-heal never deleted anything on the ingest path.
    expect(deadYouTubePurgeIds(DEAD_PLAN, false)).toEqual([9, 46]);
  });

  it("replace purge ran → deadYouTube rows were already swept by it — nothing pending", () => {
    expect(deadYouTubePurgeIds(DEAD_PLAN, true)).toEqual([]);
  });

  it("nothing dead → nothing to purge, either way", () => {
    const clean = planPlaylistSync(
      [lesson({ id: 7, titleEn: V1.title, titleAr: V1.title, videoUrl: "https://youtu.be/0l7WBjMF6uo", sortOrder: 1 })],
      [V1],
    );
    expect(deadYouTubePurgeIds(clean, false)).toEqual([]);
    expect(deadYouTubePurgeIds(clean, true)).toEqual([]);
  });
});

// ✅ ROOT-CURE regression (2026-11-13): placeholder-title filter + in-payload
// dedupe — dead YouTube videos ("فيديو خاص" / "Private video") must never
// become lessons, and a payload repeating a videoId must not insert it twice.
describe("placeholder titles + in-payload dedupe (root-cure 2026-11-13)", () => {
  it("isPlaceholderTitle flags YouTube's unavailable titles in BOTH languages", () => {
    expect(isPlaceholderTitle("Private Video")).toBe(true);
    expect(isPlaceholderTitle("Deleted video")).toBe(true);
    expect(isPlaceholderTitle("فيديو خاص")).toBe(true);
    expect(isPlaceholderTitle("فيديو محذوف")).toBe(true);
    expect(isPlaceholderTitle("الفيديو غير متاح")).toBe(true);
    expect(isPlaceholderTitle("   ")).toBe(true);
    expect(isPlaceholderTitle("المحاضرة الثالثة | تحليل أنظمة القوى")).toBe(false);
    expect(isPlaceholderTitle("ETAP Load Flow Tutorial")).toBe(false);
  });

  it("planPlaylistSync inserts a repeated videoId exactly ONCE", () => {
    const videos: ParsedVideo[] = [
      { videoId: "aaaaaaaaaaa", title: "الأول", },
      { videoId: "aaaaaaaaaaa", title: "الأول", },
      { videoId: "bbbbbbbbbbb", title: "الثاني", },
    ];
    const plan = planPlaylistSync([], videos, { isFree: true });
    expect(plan.inserts).toHaveLength(2);
    expect(plan.inserts[0]?.videoId).toBe("aaaaaaaaaaa");
    expect(plan.inserts[1]?.videoId).toBe("bbbbbbbbbbb");
  });
});
