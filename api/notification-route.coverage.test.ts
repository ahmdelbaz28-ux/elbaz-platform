/**
 * Coverage suite for api/notification-route.ts — the Hono /poll endpoint the
 * frontend bell polls: guest short-circuit, cross-site noise rejection,
 * per-user throttle, dual-source merge (DB broadcasts + legacy per-user cache
 * events), first-poll window cutoff, cursor filter, dedupe, newest-first
 * ordering, the 50-event cap, and every graceful-degradation path.
 *
 * Boundary mocks: ./context (optional user), ./lib/cache (throttle + legacy
 * events), ./lib/notification-broadcast (broadcast rows + cursor predicate).
 * The router is executed through Hono's own .request() test harness —
 * pattern parity with promo-internal-replay.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveOptionalUser = vi.hoisted(() => vi.fn());
vi.mock("./context", () => ({ resolveOptionalUser }));

const cacheGet = vi.hoisted(() =>
  vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake cache signature parity
    async (_key: string) => null as unknown,
  ),
);
const cacheSet = vi.hoisted(() =>
  vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake cache signature parity
    async (..._args: unknown[]) => {},
  ),
);
vi.mock("./lib/cache", () => ({
  getCache: () => ({ get: cacheGet, set: cacheSet }),
}));

const broadcastMocks = vi.hoisted(() => ({
  isAfterCursor: vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake cursor signature parity
    (_eventId: string, _after?: string) => true,
  ),
  // unknown[] lets the suites mockResolvedValue BroadcastRow fixtures without
  // fighting the never[] inferred from the empty-array factory.
  recentBroadcasts: vi.fn(async () => [] as unknown[]),
  userNotifications: vi.fn(async () => [] as unknown[]),
}));
vi.mock("./lib/notification-broadcast", () => broadcastMocks);

import { isCrossSitePoll, type PollEvent, notificationRoute } from "./notification-route";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const USER = { id: 7, username: "ahmed" };

const NOW = Date.now();
const recent = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000);

interface BroadcastRow {
  eventId: string;
  type: string;
  title: string;
  message: string;
  url?: string | null;
  channelUrl?: string | null;
  data?: unknown;
  createdAt: Date;
}

const broadcastRow = (over: Partial<BroadcastRow> = {}): BroadcastRow => ({
  eventId: "b-2026121409",
  type: "system",
  title: "New lesson",
  message: "A new lesson landed",
  url: null,
  channelUrl: null,
  data: null,
  createdAt: recent(30),
  ...over,
});

const cacheEvent = (over: Partial<PollEvent> = {}): PollEvent => ({
  id: "c-2026121408",
  type: "enrollment",
  title: "Enrolled",
  message: "Welcome to the course",
  data: undefined,
  createdAt: recent(10).toISOString(),
  ...over,
});

function get(path = "/poll", headers: Record<string, string> = {}) {
  return notificationRoute.request(path, { headers });
}

async function expectEmptyEvents(path = "/poll", headers: Record<string, string> = {}) {
  const res = await get(path, headers);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { events: PollEvent[] };
  expect(body.events).toEqual([]);
  return body;
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveOptionalUser.mockResolvedValue(USER);
  broadcastMocks.isAfterCursor.mockImplementation(() => true);
  broadcastMocks.recentBroadcasts.mockResolvedValue([]);
  broadcastMocks.userNotifications.mockResolvedValue([]);
  cacheGet.mockResolvedValue(null);
});

describe("isCrossSitePoll (unit)", () => {
  const makeCtx = (headers: Record<string, string>, url = "http://localhost:3000/poll") =>
    ({
      req: {
        header: (name: string) => headers[name.toLowerCase()],
        url,
      },
    }) as unknown as Parameters<typeof isCrossSitePoll>[0];

  it("trusts same-origin / same-site / none fetch-site values", () => {
    expect(isCrossSitePoll(makeCtx({ "sec-fetch-site": "same-origin" }))).toBe(false);
    expect(isCrossSitePoll(makeCtx({ "sec-fetch-site": "same-site" }))).toBe(false);
    expect(isCrossSitePoll(makeCtx({ "sec-fetch-site": "none" }))).toBe(false);
  });

  it("flags cross-site fetch-site values immediately", () => {
    expect(isCrossSitePoll(makeCtx({ "sec-fetch-site": "cross-site" }))).toBe(true);
    expect(isCrossSitePoll(makeCtx({ "sec-fetch-site": "site" }))).toBe(true);
  });

  it("falls back to an Origin-host comparison when Sec-Fetch-Site is absent", () => {
    expect(isCrossSitePoll(makeCtx({}, "http://localhost:3000/poll"))).toBe(false); // no Origin at all
    expect(isCrossSitePoll(makeCtx({ origin: "http://localhost:3000" }))).toBe(false); // same host
    expect(isCrossSitePoll(makeCtx({ origin: "https://evil.example.net" }))).toBe(true); // foreign host
  });

  it("treats a malformed Origin as untrusted", () => {
    expect(isCrossSitePoll(makeCtx({ origin: "not a url" }))).toBe(true);
  });
});

describe("GET /poll — guards", () => {
  it("guests get a quiet empty response with zero side effects", async () => {
    resolveOptionalUser.mockResolvedValue(null);
    const body = await expectEmptyEvents();
    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
    expect(broadcastMocks.recentBroadcasts).not.toHaveBeenCalled();
    expect(body).toEqual({ events: [] });
  });

  it("cross-site polls are served empty WITHOUT consuming the throttle bucket or the DB", async () => {
    await expectEmptyEvents("/poll", { "sec-fetch-site": "cross-site" });
    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
    expect(broadcastMocks.recentBroadcasts).not.toHaveBeenCalled();
    expect(broadcastMocks.userNotifications).not.toHaveBeenCalled();
  });

  it("a second poll inside the 10s throttle window gets an empty response", async () => {
    cacheGet.mockResolvedValue("1"); // throttle key already armed

    await expectEmptyEvents();

    expect(cacheGet).toHaveBeenCalledWith("rl:notificationPollRoute:7");
    // The duplicate poll must NOT refresh the bucket (keep the victim's cadence).
    expect(cacheSet).not.toHaveBeenCalled();
    expect(broadcastMocks.recentBroadcasts).not.toHaveBeenCalled();
  });

  it("a fresh poll arms the per-user throttle with the 10s TTL", async () => {
    await get("/poll");
    expect(cacheSet).toHaveBeenCalledWith("rl:notificationPollRoute:7", "1", 10);
  });

  it("a cache outage degrades gracefully — the poll passes through (throttle catch)", async () => {
    cacheGet.mockRejectedValue(new Error("cache unavailable"));
    await expectEmptyEvents();
    expect(broadcastMocks.recentBroadcasts).toHaveBeenCalled();
  });
});

describe("GET /poll — merge pipeline", () => {
  it("merges DB broadcasts + targeted rows + legacy cache events, newest id first", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([
      broadcastRow({ eventId: "b-2", createdAt: recent(20) }),
      broadcastRow({ eventId: "b-1", createdAt: recent(60) }),
    ]);
    broadcastMocks.userNotifications.mockResolvedValue([
      broadcastRow({ eventId: "u-1", title: "Targeted", createdAt: recent(5) }),
    ]);
    cacheGet.mockImplementation(async (key: string) =>
      key === "notifications:user:7" ? [cacheEvent({ id: "c-1" })] : null,
    );

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };

    expect(broadcastMocks.recentBroadcasts).toHaveBeenCalledWith(50);
    expect(broadcastMocks.userNotifications).toHaveBeenCalledWith(7, 20);
    expect(body.events.map((e) => e.id)).toEqual(["u-1", "c-1", "b-2", "b-1"]); // localeCompare desc
    const targeted = body.events[0];
    expect(targeted.title).toBe("Targeted");
  });

  it("passes the ?after cursor to the predicate and filters events behind it", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([
      broadcastRow({ eventId: "b-old" }),
      broadcastRow({ eventId: "b-new" }),
    ]);
    broadcastMocks.isAfterCursor.mockImplementation((eventId: string, after?: string) =>
      after ? eventId !== after : true,
    );

    const res = await get("/poll?after=b-old");
    const body = (await res.json()) as { events: PollEvent[] };

    expect(broadcastMocks.isAfterCursor).toHaveBeenCalledWith("b-old", "b-old");
    expect(broadcastMocks.isAfterCursor).toHaveBeenCalledWith("b-new", "b-old");
    expect(body.events.map((e) => e.id)).toEqual(["b-new"]);
  });

  it("deduplicates an event delivered by both sources (id wins once)", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([broadcastRow({ eventId: "b-1" })]);
    broadcastMocks.userNotifications.mockResolvedValue([broadcastRow({ eventId: "b-1", title: "dup" })]);
    cacheGet.mockImplementation(async (key: string) =>
      key === "notifications:user:7" ? [cacheEvent({ id: "b-1" })] : null,
    );

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events).toHaveLength(1);
    expect(body.events[0].id).toBe("b-1");
  });

  it("caps the response at 50 events", async () => {
    const many = Array.from({ length: 80 }, (_, i) => cacheEvent({ id: `c-${1000 + i}` }));
    cacheGet.mockImplementation(async (key: string) =>
      key === "notifications:user:7" ? many : null,
    );

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events).toHaveLength(50);
  });
});

describe("GET /poll — first-poll window + nullability", () => {
  it("drops broadcasts older than the 7-day first-poll window", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([
      broadcastRow({ eventId: "b-fresh", createdAt: recent(60) }),
      broadcastRow({ eventId: "b-ancient", createdAt: new Date(NOW - 8 * 24 * 60 * 60 * 1000) }),
    ]);

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events.map((e) => e.id)).toEqual(["b-fresh"]);
  });

  it("normalizes null url/channelUrl/data to undefined on the wire shape", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([broadcastRow()]);

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events[0]).toEqual({
      id: "b-2026121409",
      type: "system",
      title: "New lesson",
      message: "A new lesson landed",
      createdAt: recent(30).toISOString(),
    });
    expect("url" in body.events[0]).toBe(false);
    expect("channelUrl" in body.events[0]).toBe(false);
    expect("data" in body.events[0]).toBe(false);
  });

  it("keeps present url/channelUrl/data fields", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([
      broadcastRow({ url: "/courses/2", channelUrl: "https://youtu.be/x", data: { deep: true } }),
    ]);

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events[0].url).toBe("/courses/2");
    expect(body.events[0].channelUrl).toBe("https://youtu.be/x");
    expect(body.events[0].data).toEqual({ deep: true });
  });
});

describe("GET /poll — degradation paths", () => {
  it("a failing DB source falls through to the legacy cache events alone", async () => {
    broadcastMocks.recentBroadcasts.mockRejectedValue(new Error("db down"));
    cacheGet.mockImplementation(async (key: string) =>
      key === "notifications:user:7" ? [cacheEvent({ id: "c-1" })] : null,
    );

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events.map((e) => e.id)).toEqual(["c-1"]);
  });

  it("a failing cache source falls back to the DB broadcasts alone", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([broadcastRow({ eventId: "b-1" })]);
    cacheGet.mockRejectedValue(new Error("cache exploded"));

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events.map((e) => e.id)).toEqual(["b-1"]);
  });

  it("a non-array cache payload is ignored (corrupt legacy shape)", async () => {
    broadcastMocks.recentBroadcasts.mockResolvedValue([broadcastRow({ eventId: "b-1" })]);
    cacheGet.mockImplementation(async (key: string) =>
      key === "notifications:user:7" ? { not: "an array" } : null,
    );

    const res = await get("/poll");
    const body = (await res.json()) as { events: PollEvent[] };
    expect(body.events.map((e) => e.id)).toEqual(["b-1"]);
  });

  it("both sources empty → empty events list", async () => {
    await expectEmptyEvents();
    expect(cacheGet).toHaveBeenCalledWith("notifications:user:7");
  });
});
