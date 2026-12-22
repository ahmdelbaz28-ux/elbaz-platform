/**
 * COVERAGE SUITE (task wave D, test 4-d) — youtube-watcher.ts REST lanes.
 *
 * Covers the multi-source detection pipeline and the admin import verifier
 * the sibling suites don't touch:
 *   - isUnavailableTitle normalization + fetchOembedVerdict classification
 *     (relay passthrough, ok/gone/unknown, transport failure)
 *   - fetchPlaylistVideosForImport: placeholder filtering, bounded-concurrency
 *     oEmbed verification, verbatim-title replacement, verified flag,
 *     degraded scraped-list mode when oEmbed is unreachable
 *   - checkForNewEpisodes: first-run silent init, capped+deduped diff
 *     announcements, blind-tick failure bookkeeping (knownIds preserved)
 *   - watcher scheduler start/stop/off contract
 *
 * The relay, notification broadcast and DB are module mocks; direct YouTube
 * endpoints (InnerTube / playlist HTML / RSS / oEmbed) go through a stubbed
 * global fetch that only ever serves synthetic payloads. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── hoisted state shared with the mocks ────────────────────────────────────
const relay = vi.hoisted(() => ({
  playlist: null as Array<{ videoId: string; title: string }> | null,
  oembed: null as { status: "ok"; title: string } | { status: "gone" } | { status: "unknown" } | null,
}));
const dbState = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  stateWrites: [] as Record<string, unknown>[],
}));
const broadcast = vi.hoisted(() => ({
  pushResult: "evt-1" as string | null,
}));

vi.mock("./youtube-relay.js", () => ({
  fetchRelayPlaylist: vi.fn(async () => relay.playlist),
  fetchRelayOembedVerdict: vi.fn(async () => relay.oembed),
}));
vi.mock("./notification-broadcast.js", () => ({
  pushNotification: vi.fn(async () => broadcast.pushResult),
  pruneOldNotifications: vi.fn(),
}));
// fetchPlaylistVideosForImport dynamically imports this pure frontend helper;
// a static mock intercepts the dynamic specifier too — the real module-loader
// round-trip stalls under vi.useFakeTimers() (ESM loader vs faked timers).
vi.mock("../../src/lib/youtube-url", () => ({
  buildYouTubeThumbnailUrl: (videoId: string) => `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
}));
vi.mock("../queries/connection.js", () => ({
  getDb: () => ({
    select: () => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        where: (_c: unknown) => {
          const rows = dbState.selectQueue.shift() ?? [];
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
        dbState.stateWrites.push({ table, values });
        return { onDuplicateKeyUpdate: async () => [] };
      },
    }),
  }),
}));

import { pushNotification } from "./notification-broadcast.js";
import {
  checkForNewEpisodes,
  fetchOembedVerdict,
  fetchPlaylistVideosForImport,
  getChannelUrl,
  getPlaylistId,
  isUnavailableTitle,
  startYoutubeWatcher,
  stopYoutubeWatcher,
} from "./youtube-watcher.js";

// ── helpers ────────────────────────────────────────────────────────────────

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

const A = "aaaaaaaaaaa";
const C = "ccccccccccc";

/** Direct-YouTube endpoint stub: InnerTube/HTML/RSS always fail, oEmbed is
 *  keyed by the videoId embedded in the requested watch URL. */
function stubYouTube(oembedByVideoId: Record<string, { status: number; body?: unknown }>) {
  fetchMock.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.includes("/youtubei/v1/browse")) return new Response("throttled", { status: 429 });
    if (url.includes("/feeds/videos.xml")) return new Response("<feed/>", { status: 404 });
    if (url.includes("youtube.com/playlist")) return new Response("<html/>", { status: 404 });
    if (url.includes("/oembed?")) {
      const decoded = decodeURIComponent(url.split("url=")[1] ?? "");
      const videoId = /v=([\w-]{11})/.exec(decoded)?.[1] ?? "";
      const verdict = oembedByVideoId[videoId];
      if (!verdict) return new Response("not checked", { status: 500 });
      return new Response(JSON.stringify(verdict.body ?? {}), { status: verdict.status });
    }
    return new Response("nope", { status: 404 });
  });
}

function stateInserts(): Record<string, unknown>[] {
  return dbState.stateWrites.filter((w) => w.table !== undefined && w.values !== undefined).map((w) => w.values as Record<string, unknown>);
}

beforeEach(() => {
  // Mock-call history accumulates across tests in this file (the hoisted
  // module mocks are single vi.fn instances) — every test asserts from a
  // clean slate, then stubs its own fetch.
  vi.clearAllMocks();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response("no fetch", { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  relay.playlist = null;
  relay.oembed = null;
  dbState.selectQueue.length = 0;
  dbState.stateWrites.length = 0;
  broadcast.pushResult = "evt-1";
  delete process.env.YOUTUBE_WATCHER;
});

afterEach(() => {
  stopYoutubeWatcher();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.YOUTUBE_WATCHER;
});

// ════════════════════════════════════════════════════════════════════════
// placeholder titles + oEmbed verdicts
// ════════════════════════════════════════════════════════════════════════

describe("isUnavailableTitle", () => {
  it("flags YouTube's unavailable-entry names in EN + AR, bracket/case/whitespace-proof", () => {
    expect(isUnavailableTitle("Private Video")).toBe(true);
    expect(isUnavailableTitle("[Deleted Video]")).toBe(true);
    expect(isUnavailableTitle("  Video   Unavailable  ")).toBe(true);
    expect(isUnavailableTitle("فيديو خاص")).toBe(true);
    expect(isUnavailableTitle("الفيديو غير متاح")).toBe(true);
    expect(isUnavailableTitle("(هذا الفيديو غير متاح)")).toBe(true);
    expect(isUnavailableTitle("المحاضرة الثالثة | تحليل أنظمة القوى")).toBe(false);
    // empty titles are NOT placeholders — oEmbed names those videos
    expect(isUnavailableTitle("")).toBe(false);
  });
});

describe("fetchOembedVerdict", () => {
  it("uses the relay verdict when the worker answers (no direct dial)", async () => {
    relay.oembed = { status: "ok", title: "عبر الريليه" };
    const verdict = await fetchOembedVerdict(A);
    expect(verdict).toEqual({ status: "ok", title: "عبر الريليه" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("200 with a title → ok with the LIVE YouTube title", async () => {
    stubYouTube({ [A]: { status: 200, body: { title: "العنوان الرسمي" } } });
    expect(await fetchOembedVerdict(A)).toEqual({ status: "ok", title: "العنوان الرسمي" });
  });

  it("200 without a usable title → unknown (check could not name the video)", async () => {
    stubYouTube({ [A]: { status: 200, body: { title: "   " } } });
    expect(await fetchOembedVerdict(A)).toEqual({ status: "unknown" });
  });

  it("400/401/404 → definitively gone (private/deleted/mistyped)", async () => {
    stubYouTube({ [A]: { status: 404 } });
    expect(await fetchOembedVerdict(A)).toEqual({ status: "gone" });
    stubYouTube({ [A]: { status: 401 } });
    expect(await fetchOembedVerdict(A)).toEqual({ status: "gone" });
  });

  it("5xx and transport failures → unknown, never thrown", async () => {
    stubYouTube({ [A]: { status: 500 } });
    expect(await fetchOembedVerdict(A)).toEqual({ status: "unknown" });
    fetchMock.mockRejectedValueOnce(new Error("timeout"));
    expect(await fetchOembedVerdict(A)).toEqual({ status: "unknown" });
  });
});

// ════════════════════════════════════════════════════════════════════════
// fetchPlaylistVideosForImport — admin import dialog pipeline
// ════════════════════════════════════════════════════════════════════════

describe("fetchPlaylistVideosForImport", () => {
  it("reports an honest empty result when every source came back empty", async () => {
    vi.useFakeTimers();
    const promise = fetchPlaylistVideosForImport();
    await vi.advanceTimersByTimeAsync(6000); // the in-tick retry delay
    const out = await promise;
    expect(out).toEqual({ items: [], verified: false });
  });

  it("filters placeholders, verifies survivors via oEmbed and replaces titles VERBATIM", async () => {
    relay.playlist = [
      { videoId: A, title: "scraped title (may drift)" },
      { videoId: "bbbbbbbbbbb", title: "Private video" }, // dropped pre-check
      { videoId: C, title: "scraped C" },
    ];
    stubYouTube({
      [A]: { status: 200, body: { title: "العنوان الرسمي من يوتيوب" } },
      [C]: { status: 404 }, // gone — never shown
    });
    const out = await fetchPlaylistVideosForImport();
    expect(out.verified).toBe(true); // every survivor was checked
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      videoId: A,
      title: "العنوان الرسمي من يوتيوب", // scraped title replaced by YouTube's own
    });
    expect(out.items[0]!.watchUrl).toContain(`v=${A}`);
    expect(out.items[0]!.watchUrl).toContain(getPlaylistId());
    expect(out.items[0]!.thumbnailUrl).toContain(A);
  });

  it("an unknown verdict (throttle wave) keeps the item but flags verified=false", async () => {
    relay.playlist = [{ videoId: A, title: "scraped A" }];
    stubYouTube({ [A]: { status: 500 } });
    const out = await fetchPlaylistVideosForImport();
    expect(out.verified).toBe(false);
    // unchecked candidates degrade to the SCRAPED list, still placeholder-free
    expect(out.items).toHaveLength(1);
    expect(out.items[0]!.title).toBe("scraped A");
  });

  it("when oEmbed is fully unreachable the scraped list degrades through with verified=false", async () => {
    relay.playlist = [{ videoId: A, title: "scraped A" }];
    stubYouTube({}); // every oEmbed call 500s
    const out = await fetchPlaylistVideosForImport();
    expect(out.verified).toBe(false);
    expect(out.items.map((i) => i.videoId)).toEqual([A]);
  });

  it("does a fresh relay fetch when explicitly asked (admin 'Sync now' bypasses the edge cache)", async () => {
    relay.playlist = [{ videoId: A, title: "t" }];
    stubYouTube({ [A]: { status: 200, body: { title: "t" } } });
    await fetchPlaylistVideosForImport({ fresh: true });
    const { fetchRelayPlaylist } = await import("./youtube-relay.js");
    expect(vi.mocked(fetchRelayPlaylist).mock.calls[0]![1]).toEqual({ fresh: true });
  });
});

// ════════════════════════════════════════════════════════════════════════
// checkForNewEpisodes — detection diff + state bookkeeping
// ════════════════════════════════════════════════════════════════════════

describe("checkForNewEpisodes", () => {
  it("first run initializes state SILENTLY — the back-catalog never floods users", async () => {
    relay.playlist = [{ videoId: A, title: "t1" }, { videoId: C, title: "t2" }];
    dbState.selectQueue.push([]); // no stored state
    const out = await checkForNewEpisodes();
    // ✅ 2026-12-22 one-fetch-per-tick: the fetched playlist travels with the
    // result so the DB-sync pass reuses this successful fetch.
    expect(out).toEqual({ announced: [], blind: false, videos: relay.playlist });
    expect(pushNotification).not.toHaveBeenCalled();
    const write = stateInserts()[0]!;
    expect(JSON.parse(write.value as string).knownIds).toEqual([A, C]);
  });

  it("announces only videos absent from the known set, capped and deduped by the broadcast", async () => {
    relay.playlist = [{ videoId: A, title: "new" }];
    dbState.selectQueue.push([{ value: JSON.stringify({ knownIds: ["old99999999"], updatedAt: new Date().toISOString() }) }]);
    const out = await checkForNewEpisodes();
    expect(out.announced).toEqual([{ videoId: A, title: "new" }]);
    expect(pushNotification).toHaveBeenCalledTimes(1);
    const input = vi.mocked(pushNotification).mock.calls[0]![0];
    expect(input.data).toEqual({ videoId: A, playlistId: getPlaylistId() });
    expect(input.url).toContain(`v=${A}`);
    // the merged known set keeps old + new ids and records success health
    const write = JSON.parse(stateInserts()[0]!.value as string);
    expect(write.knownIds).toEqual(expect.arrayContaining([A, "old99999999"]));
    expect(write.consecutiveFailures).toBe(0);
    expect(write.lastError).toBeNull();
  });

  it("a failed broadcast (null event id) is not counted as announced but never breaks the tick", async () => {
    broadcast.pushResult = null;
    relay.playlist = [{ videoId: A, title: "new" }];
    dbState.selectQueue.push([{ value: JSON.stringify({ knownIds: [] }) }]);
    const out = await checkForNewEpisodes();
    expect(out.announced).toEqual([]);
    expect(out.blind).toBe(false);
    const write = JSON.parse(stateInserts()[0]!.value as string);
    expect(write.knownIds).toContain(A); // state still advances
  });

  it("a fully blind tick preserves knownIds verbatim and increments the failure counter", async () => {
    vi.useFakeTimers();
    relay.playlist = null; // relay dark
    // InnerTube/HTML/RSS all fail via the default 404 stub
    dbState.selectQueue.push([{ value: JSON.stringify({ knownIds: [A], consecutiveFailures: 1 }) }]);
    const promise = checkForNewEpisodes();
    await vi.advanceTimersByTimeAsync(6000); // retry delay inside fetchAllSources
    const out = await promise;
    expect(out).toEqual({ announced: [], blind: true, videos: [] });
    expect(pushNotification).not.toHaveBeenCalled();
    const write = JSON.parse(stateInserts()[0]!.value as string);
    expect(write.knownIds).toEqual([A]); // a blind stretch never looks like a reset playlist
    expect(write.consecutiveFailures).toBe(2);
    expect(write.lastError).toContain("all sources empty");
  });

  it("a blind tick on a cold start (no prior state) stays silent — nothing to preserve", async () => {
    vi.useFakeTimers();
    relay.playlist = null;
    dbState.selectQueue.push([]); // no state row
    const promise = checkForNewEpisodes();
    await vi.advanceTimersByTimeAsync(6000);
    const out = await promise;
    expect(out.blind).toBe(true);
    expect(stateInserts()).toHaveLength(0); // writeFailureState no-ops without a previous state
  });

  it("more than 3 fresh uploads are capped at 3 notifications per tick", async () => {
    relay.playlist = ["d1", "d2", "d3", "d4", "d5"].map((n) => ({ videoId: `${n}111111111`.slice(0, 11), title: n }));
    dbState.selectQueue.push([{ value: JSON.stringify({ knownIds: [] }) }]);
    const out = await checkForNewEpisodes();
    expect(pushNotification).toHaveBeenCalledTimes(3);
    expect(out.announced).toHaveLength(3);
  });
});

// ════════════════════════════════════════════════════════════════════════
// scheduler contract
// ════════════════════════════════════════════════════════════════════════

describe("watcher scheduler", () => {
  it("YOUTUBE_WATCHER=off schedules nothing", () => {
    vi.useFakeTimers();
    process.env.YOUTUBE_WATCHER = "off";
    startYoutubeWatcher();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("start arms the first-tick timer exactly once; start is idempotent; stop clears everything", () => {
    vi.useFakeTimers();
    startYoutubeWatcher();
    expect(vi.getTimerCount()).toBe(1);
    startYoutubeWatcher(); // started flag → no double scheduling
    expect(vi.getTimerCount()).toBe(1);
    stopYoutubeWatcher();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop before start is a safe no-op", () => {
    vi.useFakeTimers();
    stopYoutubeWatcher();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("exposes the verified playlist + channel defaults", () => {
    expect(getPlaylistId()).toBeTruthy();
    expect(getChannelUrl()).toMatch(/^https:\/\/www\.youtube\.com\//);
  });
});
