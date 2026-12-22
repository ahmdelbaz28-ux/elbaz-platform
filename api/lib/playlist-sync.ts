/**
 * PLAYLIST SYNC — keeps the ETAP course a faithful mirror of the YouTube playlist.
 *
 * The owner uploads to YouTube; the platform must show EXACTLY those videos:
 *  1. Every playlist video becomes a published lesson, in playlist order.
 *  2. Titles are the verbatim YouTube titles — never invented, never edited.
 *  3. The course cover is the thumbnail of the FIRST video (credibility).
 *  4. Lessons that are not real playlist videos (old demo/test rows) are
 *     removable — one automatic purge on first sync, then only via the
 *     explicit "full sync" admin action.
 *  5. All of this also runs automatically: the YouTube watcher tick (every
 *     15 min) reuses its already-fetched playlist and applies the sync, so a
 *     video uploaded to YouTube appears on the site within minutes, in
 *     Arabic, under the exact same name.
 *
 * State & policy live in `siteSettings` (section "youtubeSync"):
 *   state    — { lastSyncAt, videosFound, added, updated, removed, coverUpdated, playlistTitle, prunedOnce, lastError }
 *   settings — { autoImport, autoImportFree, autoCover }
 */

import { courses, lessons, notifications, siteSettings } from "@db/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { buildYouTubeThumbnailUrl, buildYouTubeWatchUrl, extractYouTubeId } from "../../src/lib/youtube-url";
import { getDb, getRawConnection } from "../queries/connection.js";
import { invalidateCourseDetailCache } from "./cache.js";
import { logger } from "./logger.js";
import { pushNotification } from "./notification-broadcast.js";
import type { ParsedVideo } from "./notification-utils.js";
import { fetchPlaylistVideosForImport, getChannelUrl, getPlaylistId } from "./youtube-watcher.js";

// ─── Configuration ─────────────────────────────────────────────────────────────

/** The single course the playlist mirrors (the platform has exactly one course). */
const TARGET_COURSE_SLUG = process.env.YOUTUBE_COURSE_SLUG || "etap-complete-course";

const SYNC_SECTION = "youtubeSync";
const STATE_KEY = "state";
const SETTINGS_KEY = "settings";

export interface PlaylistSyncState {
  lastSyncAt?: string;
  lastSuccessAt?: string;
  videosFound?: number;
  added?: number;
  updated?: number;
  removed?: number;
  coverUpdated?: boolean;
  playlistTitle?: string;
  prunedOnce?: boolean;
  lastError?: string | null;
  /** ✅ 2026-12-23: the last successfully applied playlist snapshot (≤300 rows).
   *  The admin "Sync now" action falls back to it when the Space's own YouTube
   *  egress is dead (its pull lanes cannot work behind HF's network policy) —
   *  the button then re-applies the last PUSHED truth instead of failing.
   *  Stripped from the dashboard payload (see getDashboardSyncInfo). */
  lastVideos?: { videoId: string; title: string }[];
}

/**
 * ✅ ROOT-CURE (2026-12-23, stale course cover): a thumbnail ART change under
 * the SAME first-video id is invisible to URL-equality (the URL is identical,
 * the pixels are not) and i.ytimg.com serves those URLs with long-lived
 * caching — the owner re-uploads the first episode's poster and the site
 * kept rendering the old art forever (owner report 2026-12-23). Trusted
 * relays now hash the first video's thumbnail BYTES (sha256, first 16 hex)
 * and the cover is stored as `<ytimg-url>?v=<hash>`: a new hash = a new URL
 * = a real DB update AND a real browser fetch. `variant` records which
 * quality actually existed (maxres → hq fallback for 404s).
 */
export interface CoverHint {
  videoId: string;
  hash: string;
  variant: "maxres" | "hq";
}

export interface PlaylistSyncSettings {
  /** Watcher tick imports new playlist videos automatically (default ON). */
  autoImport: boolean;
  /** Imported videos are free previews for any signed-in user — they are
   *  public on YouTube anyway; the site adds tracking + certificates. */
  autoImportFree: boolean;
  /** Course cover follows the first playlist video's thumbnail (default ON). */
  autoCover: boolean;
}

const DEFAULT_SETTINGS: PlaylistSyncSettings = {
  autoImport: true,
  autoImportFree: true,
  autoCover: true,
};

// ─── Settings / state persistence ──────────────────────────────────────────────

export async function getSyncSettings(): Promise<PlaylistSyncSettings> {
  try {
    const db = getDb();
    const [row] = await db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(and(eq(siteSettings.section, SYNC_SECTION), eq(siteSettings.key, SETTINGS_KEY)))
      .limit(1);
    if (!row?.value) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(row.value) as Partial<PlaylistSyncSettings>;
    return {
      autoImport: parsed.autoImport ?? DEFAULT_SETTINGS.autoImport,
      autoImportFree: parsed.autoImportFree ?? DEFAULT_SETTINGS.autoImportFree,
      autoCover: parsed.autoCover ?? DEFAULT_SETTINGS.autoCover,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSyncSettings(patch: Partial<PlaylistSyncSettings>): Promise<PlaylistSyncSettings> {
  const current = await getSyncSettings();
  const next: PlaylistSyncSettings = { ...current, ...patch };
  const db = getDb();
  const value = JSON.stringify(next);
  await db
    .insert(siteSettings)
    .values({ section: SYNC_SECTION, key: SETTINGS_KEY, value, type: "json", sortOrder: 1 })
    .onDuplicateKeyUpdate({ set: { value, updatedAt: new Date() } });
  return next;
}

export async function getSyncState(): Promise<PlaylistSyncState | null> {
  try {
    const db = getDb();
    const [row] = await db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(and(eq(siteSettings.section, SYNC_SECTION), eq(siteSettings.key, STATE_KEY)))
      .limit(1);
    return row?.value ? (JSON.parse(row.value) as PlaylistSyncState) : null;
  } catch {
    return null;
  }
}

/**
 * ✅ ROOT-CURE (2026-11-13, prunedOnce re-armed itself on DB errors):
 * `getSyncState()` returns null BOTH when the state row genuinely does not
 * exist (first run → the one-time purge is correct) AND when the DB read
 * fails (a transient error must NEVER re-arm the destructive purge). The
 * strict variant lets applyPlaylistSync tell those two cases apart.
 */
export async function getSyncStateStrict(): Promise<PlaylistSyncState | null> {
  const db = getDb();
  const [row] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(and(eq(siteSettings.section, SYNC_SECTION), eq(siteSettings.key, STATE_KEY)))
    .limit(1);
  return row?.value ? (JSON.parse(row.value) as PlaylistSyncState) : null;
}

/**
 * ✅ ROOT-CURE (2026-11-13, concurrent syncs raced → duplicate published
 * lessons): three independent feeders (GH Actions relay ~every 14 min, the
 * in-server watcher tick every 15 min, admin buttons) used to read "no
 * lesson for video X" at the same moment and both insert. A MySQL advisory
 * lock (session-scoped, auto-released when the connection dies) now
 * serializes the apply phase across pods and processes. Fail-open: engines
 * without GET_LOCK (e.g. PlanetScale) proceed unlocked — the previous
 * behavior — instead of refusing to sync at all.
 */
const YT_SYNC_LOCK_NAME = "elbaz_yt_playlist_sync";

async function acquireYtSyncLock(): Promise<{ release: () => Promise<void> } | null> {
  let conn: Awaited<ReturnType<typeof getRawConnection>>;
  try {
    conn = await getRawConnection();
  } catch (err) {
    logger.warn("[PlaylistSync] advisory lock unavailable — proceeding unlocked", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { release: async () => {} };
  }
  try {
    const [rows] = await conn.execute("SELECT GET_LOCK(?, 0) AS acquired", [YT_SYNC_LOCK_NAME]);
    const acquired = (rows as { acquired: number }[])[0]?.acquired;
    if (acquired !== 1) {
      conn.release();
      return null;
    }
  } catch (err) {
    logger.warn("[PlaylistSync] GET_LOCK unavailable — proceeding unlocked", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { release: () => { try { conn.release(); } catch { /* already released */ } return Promise.resolve(); } };
  }
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      try { await conn.execute("SELECT RELEASE_LOCK(?)", [YT_SYNC_LOCK_NAME]); } catch { /* connection died — lock auto-released */ }
      try { conn.release(); } catch { /* already released */ }
    },
  };
}

/**
 * YouTube "unavailable video" placeholder titles in BOTH languages YouTube
 * may serve (the relay fetches with hl=ar — Arabic placeholders are the
 * COMMON case, English the fallback). A placeholder must never become a
 * published lesson. Shared by the ingest endpoint and the admin import so
 * every feeder filters identically.
 */
export const PLACEHOLDER_TITLE_MARKERS: readonly string[] = [
  // English (hl=en)
  "private video",
  "deleted video",
  "unavailable",
  "video unavailable",
  // Arabic (hl=ar) — القائمة الرسمية التي يخدمها يوتيوب للفيديوهات غير المتاحة
  "فيديو خاص",
  "فيديو محذوف",
  "الفيديو غير متاح",
  "هذا الفيديو غير متاح",
];

/** True when a title is one of YouTube's placeholder/error titles. */
export function isPlaceholderTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  if (!t) return true; // whitespace/empty titles are placeholders too
  return PLACEHOLDER_TITLE_MARKERS.some((m) => t.includes(m.toLowerCase()));
}

async function writeState(state: PlaylistSyncState): Promise<void> {
  const db = getDb();
  const value = JSON.stringify(state);
  await db
    .insert(siteSettings)
    .values({ section: SYNC_SECTION, key: STATE_KEY, value, type: "json", sortOrder: 0 })
    .onDuplicateKeyUpdate({ set: { value, updatedAt: new Date() } });
}

// ─── Planning (pure, unit-tested) ──────────────────────────────────────────────

export interface ExistingLesson {
  id: number;
  titleEn: string;
  titleAr: string;
  videoUrl: string | null;
  sortOrder: number;
}

export interface PlaylistPlan {
  /** Playlist videos with no matching lesson — will be created. */
  inserts: { videoId: string; title: string; sortOrder: number; isFree: boolean }[];
  /** Existing lessons matched to a playlist video whose title or order drifted. */
  updates: { id: number; title: string; videoId: string; sortOrder: number }[];
  /** Lesson ids that are NOT real playlist videos (demo/test rows) — removable. */
  removable: { id: number; titleEn: string }[];
  /** ✅ 2026-12-03 self-heal: the subset of `removable` whose videoUrl IS a
   *  YouTube link whose video no longer exists in the playlist — i.e. DEAD
   *  embeds (deleted/private/reordered-out videos and legacy placeholder
   *  rows). These are exactly the "الفيديو غير متاح" rows users click and
   *  get a broken player. Purged on trusted full-mirror syncs even when the
   *  conservative one-time-purge policy already ran (see applyPlaylistSync). */
  deadYouTube: { id: number; titleEn: string }[];
}

/**
 * Match existing course lessons to playlist videos by the YouTube id inside
 * `videoUrl` (any URL shape — watch/youtu.be/embed). Pure function so the
 * matching rules are unit-testable without a database.
 *
 * ✅ Sonar S3776 (cfskill run-3): the two matching passes are extracted into
 * pure helpers (planExistingLessonMatches / planPlaylistInserts) — behavior
 * is byte-identical, each unit now sits far below the complexity ceiling,
 * and the orchestrator reads as the plan's table of contents.
 */
export function planPlaylistSync(
  existing: ExistingLesson[],
  videos: ParsedVideo[],
  options?: { isFree?: boolean },
): PlaylistPlan {
  const isFree = options?.isFree ?? true;
  const plan: PlaylistPlan = { inserts: [], updates: [], removable: [], deadYouTube: [] };

  const { orderOf, titleOf } = playlistOrderMaps(videos);
  planExistingLessonMatches(existing, videos, orderOf, titleOf, plan);
  planPlaylistInserts(videos, existingByVideoId(existing), orderOf, isFree, plan);

  return plan;
}

/** Playlist order map: videoId → 1-based position (+ its verbatim title). */
function playlistOrderMaps(videos: ParsedVideo[]): { orderOf: Map<string, number>; titleOf: Map<string, string> } {
  const orderOf = new Map<string, number>();
  const titleOf = new Map<string, string>();
  videos.forEach((v, idx) => {
    if (!orderOf.has(v.videoId)) {
      orderOf.set(v.videoId, idx + 1);
      titleOf.set(v.videoId, v.title);
    }
  });
  return { orderOf, titleOf };
}

/** First existing lesson per video id (dedupes accidental duplicates). */
function existingByVideoId(existing: ExistingLesson[]): Map<string, ExistingLesson> {
  const map = new Map<string, ExistingLesson>();
  for (const lesson of existing) {
    const videoId = extractYouTubeId(lesson.videoUrl);
    if (videoId && !map.has(videoId)) map.set(videoId, lesson);
  }
  return map;
}

/** ── Lesson → playlist matching (updates + removable + deadYouTube) ── */
function planExistingLessonMatches(
  existing: ExistingLesson[],
  videos: ParsedVideo[],
  orderOf: Map<string, number>,
  titleOf: Map<string, string>,
  plan: PlaylistPlan,
): void {
  const claimed = new Set<string>();
  for (const lesson of existing) {
    const videoId = extractYouTubeId(lesson.videoUrl);
    const order = videoId ? orderOf.get(videoId) : undefined;
    if (!videoId || order === undefined || claimed.has(videoId)) {
      // Not a YouTube lesson (R2 key / manual URL), a video that left the
      // playlist, or a duplicate of an earlier lesson — removable when the
      // playlist actually has content.
      if (videos.length > 0) {
        plan.removable.push({ id: lesson.id, titleEn: lesson.titleEn });
        // A YouTube-linked lesson whose video LEFT the playlist is a DEAD
        // embed — clicking it always fails. Tracked separately so trusted
        // full-mirror syncs can purge it even outside the one-time purge.
        if (videoId) plan.deadYouTube.push({ id: lesson.id, titleEn: lesson.titleEn });
      }
      continue;
    }
    claimed.add(videoId);
    const title = titleOf.get(videoId) ?? "";
    const titleDrift = lesson.titleEn !== title || lesson.titleAr !== title;
    const orderDrift = lesson.sortOrder !== order;
    if (titleDrift || orderDrift) {
      plan.updates.push({ id: lesson.id, title, videoId, sortOrder: order });
    }
  }
}

/** ── Playlist → lesson matching (inserts in playlist order) ──
 *  ✅ ROOT-CURE (2026-11-13): a payload containing the same videoId twice
 *  used to insert TWO lessons (existingByVideoId only knows PRE-SYNC rows).
 *  The planned-insert set dedupes within the payload; the first occurrence
 *  (playlist order) wins, matching the orderOf/titleOf maps above. */
function planPlaylistInserts(
  videos: ParsedVideo[],
  preSyncByVideoId: Map<string, ExistingLesson>,
  orderOf: Map<string, number>,
  isFree: boolean,
  plan: PlaylistPlan,
): void {
  const plannedInserts = new Set<string>();
  videos.forEach((video, idx) => {
    if (preSyncByVideoId.has(video.videoId) || plannedInserts.has(video.videoId)) return;
    plannedInserts.add(video.videoId);
    plan.inserts.push({
      videoId: video.videoId,
      title: video.title,
      // Preserve the ORIGINAL positional index (idx over the full payload),
      // exactly as before the extraction — orderOf keeps the first occurrence.
      sortOrder: (orderOf.get(video.videoId) ?? idx + 1),
      isFree,
    });
  });
}

// ─── New-lesson announcements ───────────────────────────────────────

/**
 * A brand-new playlist video was just inserted as a lesson → announce it.
 * This is the notification path that CANNOT go blind: it rides the sync
 * itself (GitHub Actions ingest relay with clean YouTube egress), not the
 * Space watcher whose direct YouTube egress is fully blocked (667+
 * consecutive failed ticks — production incident 2026-11-10).
 *
 * Dedupe by the videoId inside the notification `data` JSON — the watcher
 * diff and this path can never double-announce the same video. Capped per
 * sync exactly like the watcher's MAX_PER_TICK: a burst import of N videos
 * never spams N notifications.
 */
const NOTIFY_MAX_PER_SYNC = 3;

async function alreadyAnnounced(videoId: string): Promise<boolean> {
  try {
    const db = getDb();
    const [row] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(sql`JSON_UNQUOTE(JSON_EXTRACT(${notifications.data}, '$.videoId')) = ${videoId}`)
      .limit(1);
    return Boolean(row);
  } catch {
    return false;
  }
}

async function announceNewLessons(added: { videoId: string; title: string }[]): Promise<number> {
  let announced = 0;
  for (const item of added) {
    if (announced >= NOTIFY_MAX_PER_SYNC) break;
    if (await alreadyAnnounced(item.videoId)) continue; // NOSONAR: intentional sequential/throttled processing — the per-sync cap budgets only successful pushes
    const eventId = await pushNotification({ // NOSONAR: intentional sequential/throttled processing — the cap counts pushes in order
      type: "youtube",
      title: "🎬 حلقة جديدة على قناة اليوتيوب",
      // ✅ MOBILE COMPACT (owner report 2026-11-26): shortened the broadcast
      // message (was ~200 chars → ~7 toast lines on phones). Same copy as the
      // youtube-watcher announcement — short message, CTA kept.
      message:
        `«${item.title || "حلقة جديدة"}» نزلت الآن على قناة AhmedEtap 🎬 ` +
        `فعّل الجرس 🔔 ليوصلك كل شرح جديد أول بأول.`,
      url: buildYouTubeWatchUrl(item.videoId),
      channelUrl: getChannelUrl(),
      data: { videoId: item.videoId, playlistId: getPlaylistId() },
    });
    if (eventId) {
      announced++;
      logger.info("[PlaylistSync] new lesson announced", { videoId: item.videoId, title: item.title });
    }
  }
  return announced;
}

// ─── Apply ─────────────────────────────────────────────────────────────────────

export interface SyncSummary {
  ok: boolean;
  courseSlug: string;
  videosFound: number;
  added: number;
  updated: number;
  removed: number;
  /** ✅ 2026-12-03 self-heal: YouTube lessons whose video LEFT the playlist,
   *  auto-purged on trusted full-mirror syncs (never on watcher ticks). */
  removedDeadYouTube?: number;
  coverUpdated: boolean;
  /** Notifications pushed for brand-new lessons (deduped, capped). */
  announced?: number;
  prunedOnce?: boolean;
  message?: string;
}

async function findTargetCourse() {
  const db = getDb();
  const [course] = await db
    .select({ id: courses.id, slug: courses.slug, titleAr: courses.titleAr, thumbnail: courses.thumbnail })
    .from(courses)
    .where(eq(courses.slug, TARGET_COURSE_SLUG))
    .limit(1);
  return course ?? null;
}

/** Delete lessons together with their progress/quizzes/notes (same contract as admin deleteLesson). */
async function deleteLessonsCascade(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  const db = getDb();
  const { lessonProgress, quizQuestions, userNotes } = await import("@db/schema");
  await db.delete(lessonProgress).where(inArray(lessonProgress.lessonId, ids));
  await db.delete(quizQuestions).where(inArray(quizQuestions.lessonId, ids));
  await db.delete(userNotes).where(inArray(userNotes.lessonId, ids));
  await db.delete(lessons).where(inArray(lessons.id, ids));
}

/**
 * ✅ ROOT-CURE (2026-11-13, state flapping): read the state STRICTLY and tell
 * "no state row yet" apart from "the DB read failed" — a transient error must
 * never be indistinguishable from first run (the old fail-open null re-armed
 * the destructive purge on the next tick).
 */
async function readSyncStateSafe(): Promise<{ state: PlaylistSyncState | null; readFailed: boolean }> {
  try {
    return { state: await getSyncStateStrict(), readFailed: false };
  } catch (stateErr) {
    logger.warn("[PlaylistSync] sync-state read failed — purge stays disarmed this tick", {
      error: stateErr instanceof Error ? stateErr.message : String(stateErr),
    });
    return { state: null, readFailed: true };
  }
}

/** A blind (zero-video) tick never overwrites a RECENT healthy sync record.
 *  ✅ ROOT-CURE (2026-11-13, state flapping): a blind Space tick used to stamp
 *  "playlist fetch returned zero videos" over the HEALTHY record the ingest
 *  feeders (GitHub Actions cron + worker cron) had just written, so the
 *  dashboard error flapped every 15 min even though the mirror was working.
 *  A recent healthy sync (lastSuccessAt < 30 min AND videosFound > 0) is
 *  preserved verbatim — a blind source must never corrupt the healthy record. */
async function recordZeroVideoTick(prevState: PlaylistSyncState | null, summary: SyncSummary): Promise<void> {
  const prevStateDate = prevState?.lastSuccessAt ? Date.parse(prevState.lastSuccessAt) : Number.NaN;
  const recentHealthy =
    Number.isFinite(prevStateDate) &&
    Date.now() - prevStateDate < 30 * 60_000 &&
    (prevState?.videosFound ?? 0) > 0;
  summary.message = "playlist unavailable (throttled?) — nothing changed";
  if (recentHealthy) {
    logger.info("[PlaylistSync] blind tick ignored — healthy sync is recent; state preserved", {
      lastSuccessAt: prevState?.lastSuccessAt,
    });
    return;
  }
  await writeState({
    ...prevState,
    lastSyncAt: new Date().toISOString(),
    lastError: "playlist fetch returned zero videos",
  });
}

/** ── 1. Insert missing videos (verbatim titles) — independent row inserts, fanned out. ── */
async function insertPlannedLessons(courseId: number, plan: PlaylistPlan, summary: SyncSummary): Promise<void> {
  const db = getDb();
  await Promise.all(
    plan.inserts.map(async (item) => {
      await db.insert(lessons).values({
        courseId,
        titleEn: item.title.slice(0, 500),
        titleAr: item.title.slice(0, 500),
        descriptionEn: null,
        descriptionAr: `حلقة من كورس ETAP على قناة AhmedEtap — المشاهدة داخل المنصة مع تتبع التقدم. العنوان كما هو على يوتيوب.`,
        videoUrl: buildYouTubeWatchUrl(item.videoId),
        // 0, NEVER null — the legacy production table rejects NULL here
        // ("Column 'durationMinutes' cannot be null", root cause of the
        // 2026-11-10 freeze) regardless of what INFORMATION_SCHEMA reports.
        // 0 renders as an empty duration in the UI (hidden by the falsy check).
        durationMinutes: 0,
        sortOrder: item.sortOrder,
        isFree: item.isFree,
        isPublished: true,
      }).$returningId();
      summary.added++;
      logger.info("[PlaylistSync] lesson inserted", { videoId: item.videoId, title: item.title });
    }),
  );
}

/** ── 2. Re-title / re-order drifted lessons — independent row updates, fanned out. ── */
async function updateDriftedLessons(plan: PlaylistPlan, summary: SyncSummary): Promise<void> {
  const db = getDb();
  await Promise.all(
    plan.updates.map(async (upd) => {
      await db
        .update(lessons)
        .set({ titleEn: upd.title.slice(0, 500), titleAr: upd.title.slice(0, 500), sortOrder: upd.sortOrder })
        .where(eq(lessons.id, upd.id));
      summary.updated++;
    }),
  );
}

/** ── 3. Remove non-real lessons (fake/demo rows) ── */
async function purgeNonPlaylistLessons(plan: PlaylistPlan, replace: boolean, summary: SyncSummary): Promise<void> {
  const removableIds = replace ? plan.removable.map((r) => r.id) : [];
  if (removableIds.length === 0) return;
  await deleteLessonsCascade(removableIds);
  summary.removed = removableIds.length;
  logger.warn("[PlaylistSync] non-playlist lessons removed", {
    count: removableIds.length,
    titles: plan.removable.map((r) => r.titleEn).slice(0, 10),
  });
}

/**
 * ✅ ROOT-CURE (2026-12-03, "الفيديو غير متاح" dead lessons): YouTube-linked
 * lessons whose video LEFT the playlist are broken embeds — every click ends
 * in a failed player. On a TRUSTED full-mirror sync (the GitHub Actions relay
 * or an explicit admin action — sources with clean YouTube egress that push
 * the ENTIRE playlist), these are purged automatically, even outside the
 * conservative one-time purge policy. The throttled in-Space watcher tick
 * NEVER deletes: a blind/partial fetch must not look like a mass departure.
 * R2/self-hosted lessons are untouched by this lane (they are not
 * YouTube-linked, so they never enter plan.deadYouTube).
 *
 * ✅ ROOT-CURE (2026-12-04, the self-heal was a SILENT NO-OP): planExistingLesson
 * Matches pushes the SAME lesson into `removable` AND `deadYouTube` in the same
 * branch, so deadYouTube is always a SUBSET of removable. The old "already
 * handled" filter (deadIds minus removable ids) therefore produced an EMPTY
 * pending set on every call — on the exact path this lane exists for (trusted
 * ingest tick, replace=false) nothing was EVER deleted, and a lesson whose
 * video left the playlist stayed published forever (production: lesson #46
 * "ETAP 3D Database" survived green relay runs 2026-12-03 + 2026-12-04 08:06).
 * The decision is now a pure, unit-tested rule:
 *   - the replace purge ran  → its sweep already deleted the deadYouTube rows
 *     (they are a subset of `removable`) — deleting again would double-cascade.
 *   - the replace purge did NOT run (every normal ingest tick) → the
 *     deadYouTube rows are exactly the pending delete set.
 */
export function deadYouTubePurgeIds(plan: PlaylistPlan, replacePurgeRan: boolean): number[] { // NOSONAR: S2301 — boolean flag is part of exported API/test contract
  return replacePurgeRan ? [] : plan.deadYouTube.map((r) => r.id);
}

async function purgeDeadYouTubeLessons(
  plan: PlaylistPlan,
  reason: string | undefined,
  summary: SyncSummary,
  replacePurgeRan: boolean,
): Promise<void> {
  const trusted = typeof reason === "string" && (reason.startsWith("ingest:") || reason === "admin-manual");
  if (!trusted) return;
  const pending = deadYouTubePurgeIds(plan, replacePurgeRan);
  if (pending.length === 0) return;
  await deleteLessonsCascade(pending);
  summary.removed += pending.length;
  summary.removedDeadYouTube = pending.length;
  logger.warn("[PlaylistSync] dead YouTube lessons auto-purged (left the playlist)", {
    count: pending.length,
    reason,
    titles: plan.deadYouTube.map((r) => r.titleEn).slice(0, 10),
  });
}

/** ── 4. Cover = first video's thumbnail (credibility) ── */
async function syncCourseCoverFromFirstVideo(
  course: { id: number; thumbnail: string | null },
  videos: ParsedVideo[],
  settings: PlaylistSyncSettings,
  summary: SyncSummary,
  coverHint?: CoverHint,
): Promise<void> {
  if (!settings.autoCover || videos.length === 0) return;
  const firstVideo = videos[0]!;
  const firstId = firstVideo.videoId;
  const stored = course.thumbnail ?? "";
  const storedClean = stored.split("?")[0] ?? stored;

  if (coverHint && coverHint.videoId === firstId) {
    // Hash-verified identity: the buster makes art changes VISIBLE end to end
    // (DB update fires only when the hash actually changed — zero churn).
    const candidate = `${buildYouTubeThumbnailUrl(firstId, coverHint.variant)}?v=${coverHint.hash}`;
    if (stored === candidate) return;
    await getDb().update(courses).set({ thumbnail: candidate, updatedAt: new Date() }).where(eq(courses.id, course.id));
    summary.coverUpdated = true;
    logger.info("[PlaylistSync] course cover updated (content hash)", {
      courseId: course.id,
      videoId: firstId,
      variant: coverHint.variant,
    });
    return;
  }

  // Legacy / hash-less lane (watcher ticks, the worker cron push): react only
  // to a CHANGE of the first video itself — and NEVER strip a previously
  // stored buster (stripping it would re-arm browser caches with stale art).
  if (storedClean.includes(`/vi/${firstId}/`)) return;
  const cover = buildYouTubeThumbnailUrl(firstId, "maxres");
  if (stored === cover) return;
  await getDb().update(courses).set({ thumbnail: cover, updatedAt: new Date() }).where(eq(courses.id, course.id));
  summary.coverUpdated = true;
  logger.info("[PlaylistSync] course cover updated from first video", {
    courseId: course.id,
    videoId: firstId,
  });
}

/** ── 5. Announce brand-new lessons (bell + web push + Telegram mirror) — fired ONLY for inserts. ── */
async function announcePlannedInserts(plan: PlaylistPlan, summary: SyncSummary): Promise<void> {
  if (plan.inserts.length === 0) return;
  try {
    summary.announced = await announceNewLessons(
      plan.inserts.map((i) => ({ videoId: i.videoId, title: i.title })),
    );
  } catch (announceErr) {
    logger.warn("[PlaylistSync] announcement pass failed", {
      error: announceErr instanceof Error ? announceErr.message : String(announceErr),
    });
  }
}

/**
 * ✅ ROOT-CURE (2026-12-22, sync-hang): the announcement pass fans out to
 * web-push + Telegram. From throttled egress those endpoints can hang for
 * minutes with NO error (undici has no default body timeout), which held the
 * advisory yt-sync lock and froze every later tick — live-verified on the
 * Space (watcher tick 2026-12-22 10:10 announced inserts that never landed
 * while the lock stayed held). The broadcast is best-effort by contract:
 * cap the whole pass and let a slow pass finish in the background — it holds
 * no locks and its only side effects are the notification rows themselves.
 */
function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      setTimeout(() => {
        logger.warn(`[PlaylistSync] ${label} exceeded ${ms}ms — continuing, work finishes in background`);
        resolve(undefined as T);
      }, ms);
    }),
  ]);
}

/** Log the failure + persist it in the state row (best-effort) + surface it on the summary. */
async function recordSyncFailure(err: unknown, reason: string | undefined, summary: SyncSummary): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  // Drizzle wraps the REAL driver error in `cause` (DrizzleQueryError) —
  // without unwrapping it the actual MySQL reason ("Unknown column …",
  // "Data too long …") is invisible and DB-shape failures stay unfixable.
  const causeText = errCauseText(err);
  if (causeText) {
    logger.error("[PlaylistSync] sync failed — driver cause", { cause: causeText.slice(0, 500) });
  }
  logger.error("[PlaylistSync] sync failed", { error: message, reason });
  try {
    const prevState = await getSyncState();
    await writeState({
      ...prevState,
      lastSyncAt: new Date().toISOString(),
      lastError: (causeText || message).slice(0, 200),
    });
  } catch {
    // state write is best-effort
  }
  summary.message = causeText || message;
}

/**
 * Apply one playlist sync. Never throws — a failed sync is logged, recorded in
 * the state row, and surfaced to the dashboard via youtubeSyncStatus.
 */
export async function applyPlaylistSync(
  videos: ParsedVideo[],
  options: { replace?: boolean; reason?: string; cover?: CoverHint } = {},
): Promise<SyncSummary> {
  const summary: SyncSummary = {
    ok: false,
    courseSlug: TARGET_COURSE_SLUG,
    videosFound: videos.length,
    added: 0,
    updated: 0,
    removed: 0,
    coverUpdated: false,
  };

  try {
    const course = await findTargetCourse();
    if (!course) {
      summary.message = "target course not found";
      logger.warn("[PlaylistSync] target course missing", { slug: TARGET_COURSE_SLUG });
      return summary;
    }

    const settings = await getSyncSettings();
    const { state: prevState, readFailed: stateReadFailed } = await readSyncStateSafe();
    const db = getDb();

    if (videos.length === 0) {
      // Every source was throttled — keep the course as-is.
      await recordZeroVideoTick(prevState, summary);
      return summary;
    }

    // ✅ ROOT-CURE (concurrent syncs): hold the advisory lock for the whole
    // read-plan-write phase. A second feeder that arrives while a sync is
    // running skips ITS tick — the running sync already covers the same
    // playlist, so skipping cannot lose content.
    const lock = await acquireYtSyncLock();
    if (!lock) {
      summary.ok = true; // not an error — the in-flight sync serves this tick
      summary.message = "another playlist sync is in flight — this tick skipped";
      logger.info("[PlaylistSync] concurrent sync detected — tick skipped", { reason: options.reason });
      return summary;
    }
    try {
      const existing = await db
        .select({
          id: lessons.id,
          titleEn: lessons.titleEn,
          titleAr: lessons.titleAr,
          videoUrl: lessons.videoUrl,
          sortOrder: lessons.sortOrder,
        })
        .from(lessons)
        .where(eq(lessons.courseId, course.id))
        .orderBy(asc(lessons.sortOrder), asc(lessons.id));

      // "Only real videos" purge runs ONCE automatically (deploy upgrade), then
      // only on explicit admin request — auto ticks never delete afterwards.
      // ✅ ROOT-CURE: an unreadable state row (stateReadFailed) is treated as
      // "already pruned" — the one-time purge only ever fires when the state
      // row GENUINELY does not exist yet.
      const replace = options.replace === true || (!prevState?.prunedOnce && !stateReadFailed);
      const plan = planPlaylistSync(existing, videos, { isFree: settings.autoImportFree });

      await insertPlannedLessons(course.id, plan, summary);
      await updateDriftedLessons(plan, summary);
      await purgeNonPlaylistLessons(plan, replace, summary);
      await purgeDeadYouTubeLessons(plan, options.reason, summary, replace);
      await syncCourseCoverFromFirstVideo(course, videos, settings, summary, options.cover);
      await withDeadline(
        announcePlannedInserts(plan, summary),
        25_000,
        "announcement pass",
      );

      // ── 6. Persist state + invalidate the public course cache ──
      const nowIso = new Date().toISOString();
      await writeState({
        lastSyncAt: nowIso,
        lastSuccessAt: nowIso,
        videosFound: videos.length,
        added: summary.added,
        updated: summary.updated,
        removed: summary.removed,
        coverUpdated: summary.coverUpdated,
        prunedOnce: prevState?.prunedOnce || replace,
        lastError: null,
        // ✅ 2026-12-23 admin-fallback cache: the last PUSHED truth, so the
        // admin "Sync now" action still mirrors the playlist on an
        // egress-dead Space (see getLastGoodVideos / syncPlaylistNow).
        lastVideos: videos.slice(0, 300).map((v) => ({ videoId: v.videoId, title: v.title })),
      });
      await invalidateCourseDetailCache(course.slug);
      summary.ok = true;
      return summary;
    } finally {
      await lock.release();
    }
  } catch (err) {
    await recordSyncFailure(err, options.reason, summary);
    return summary;
  }
}

/**
 * Watcher-tick entry point: applies the auto sync only when the policy
 * allows it (autoImport ON). Fetches the playlist through the SAME
 * oEmbed-verified pipeline the admin import dialog uses — placeholders
 * ("Private video") dropped, titles replaced verbatim by YouTube's own
 * oEmbed answer — so an auto-imported lesson can never carry a wrong name.
 */
export async function runAutoPlaylistSync(preFetched?: ParsedVideo[]): Promise<SyncSummary | null> {
  const settings = await getSyncSettings();
  if (!settings.autoImport) return null;
  try {
    // ✅ ROOT-CURE (2026-12-22, one-fetch-per-tick): when the watcher already
    // fetched a successful multi-source playlist this tick, reuse it — a
    // second fetch cycle doubles the doomed egress attempts and, with the
    // relay answering only ~10% of the time, starved the DB sync into
    // permanent zero-video ticks while the notify pass caught the data.
    let videos: ParsedVideo[];
    if (preFetched && preFetched.length > 0) {
      videos = preFetched;
    } else {
      const { items } = await fetchPlaylistVideosForImport();
      videos = items.map((i) => ({ videoId: i.videoId, title: i.title }));
    }
    return await applyPlaylistSync(videos, { reason: "watcher-tick" });
  } catch (err) {
    logger.warn("[PlaylistSync] auto tick fetch failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Unwrap DrizzleQueryError.cause — the real MySQL error text. */
function errCauseText(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (!cause) return "";
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  try {
    return JSON.stringify(cause);
  } catch {
    // exotic non-stringifiable cause (circular/BigInt) — the wrapped error's own text is the best diagnostic
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * ✅ 2026-12-23 admin fallback: the last successfully applied playlist
 * (from the state row). Empty when no healthy sync has landed yet. A DB
 * read failure degrades to [] — the caller keeps its live-fetch path.
 */
export async function getLastGoodVideos(): Promise<ParsedVideo[]> {
  try {
    const state = await getSyncStateStrict();
    const list = state?.lastVideos;
    if (!Array.isArray(list)) return [];
    return list
      .filter((v): v is { videoId: string; title: string } =>
        typeof v?.videoId === "string" && typeof v?.title === "string")
      .map((v) => ({ videoId: v.videoId, title: v.title }));
  } catch {
    return [];
  }
}

// ─── Dashboard introspection ───────────────────────────────────────────────────

export interface DashboardSyncInfo {
  courseSlug: string;
  courseFound: boolean;
  courseTitle: string | null;
  cover: string | null;
  lessonCount: number;
  youtubeLessonCount: number;
  state: PlaylistSyncState | null;
  settings: PlaylistSyncSettings;
}

export async function getDashboardSyncInfo(): Promise<DashboardSyncInfo> {
  const db = getDb();
  const course = await findTargetCourse();
  const [settings, state] = await Promise.all([getSyncSettings(), getSyncState()]);
  // ✅ 2026-12-23: strip the lastVideos fallback cache from the dashboard
  // payload — the admin panel never needs up to 300 rows of it.
  const { lastVideos: _stripped, ...stateForDashboard } = state ?? {}; // NOSONAR: destructuring IS the strip
  void _stripped;
  const base: DashboardSyncInfo = {
    courseSlug: TARGET_COURSE_SLUG,
    courseFound: !!course,
    courseTitle: course?.titleAr ?? null,
    cover: course?.thumbnail ?? null,
    lessonCount: 0,
    youtubeLessonCount: 0,
    state: Object.keys(stateForDashboard).length > 0 ? stateForDashboard : null,
    settings,
  };
  if (!course) return base;
  const rows = await db
    .select({ videoUrl: lessons.videoUrl })
    .from(lessons)
    .where(eq(lessons.courseId, course.id));
  base.lessonCount = rows.length;
  base.youtubeLessonCount = rows.filter((r) => extractYouTubeId(r.videoUrl)).length;
  return base;
}

// re-export for the watcher (it already imports ParsedVideo from notification-utils)
export type { ParsedVideo };
