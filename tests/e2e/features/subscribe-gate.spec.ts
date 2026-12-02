/**
 * E2E — 🔓 Lesson playback with NO subscribe gate (owner contract 2026-12-03)
 * layered on the LOGIN-first wall (owner contract 2026-11-22).
 *
 * The flow when clicking ANY lesson name:
 *   1. GUEST → the LOGIN wall — no player, and the client must not even ASK
 *      the server for any video procedure (previewVideo was REMOVED
 *      server-side; any stray call answers NOT_FOUND).
 *   2. SIGNED-IN → the video fetches and plays IMMEDIATELY:
 *      • NO SubscribeGate screen («اشترك الآن» / «اشتركت» are gone),
 *      • NO unlock ticket and NO SUBSCRIBE_REQUIRED anywhere,
 *      • the stale subscribeGate settings section is not consulted anymore
 *        (the real server now rejects it with BAD_REQUEST — deny-by-default
 *        allowlist).
 *
 * Runs against the offline UI test server (scripts/ui-test-server.mjs).
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

// Serial: the stub server carries per-server telemetry (one stub process).
test.describe.configure({ mode: "serial" });

const COURSE_URL = "/courses/etap-basics";
const LESSON_LABEL = /Intro to ETAP/;
const GATE = "[data-testid='subscribe-gate']";
const GATE_OPEN = "[data-testid='subscribe-gate-open']";
const GATE_UNLOCK = "[data-testid='subscribe-gate-unlock']";
const LOGIN_WALL = "[data-testid='lesson-login-wall']";
const YT_PLAYER = "[data-youtube-player]";

interface TrpcStubState {
  previewVideoCalls: unknown[];
  lessonVideoCalls: Array<{ hasTicket: boolean; ticket: string | null }>;
  unauthVideoCalls: number;
  unlockCalls: number;
}

async function trpcState(request: APIRequestContext): Promise<TrpcStubState> {
  const res = await request.get("/api/__e2e/trpc-state");
  return (await res.json()) as TrpcStubState;
}

async function openLesson(page: Page): Promise<void> {
  await page.goto(COURSE_URL);
  const lesson = page.getByRole("button", { name: LESSON_LABEL });
  await expect(lesson).toBeVisible();
  await lesson.click();
}

test.beforeEach(async ({ request, page }) => {
  await request.get("/api/__e2e/reset");
  // Pre-accept the cookie banner so it never intercepts interactions.
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch { /* storage unavailable — the banner is dismissible anyway */ }
  });
});

test("guest: clicking a lesson shows the LOGIN wall — no gate, no player, zero video requests", async ({ page, request }) => {
  await openLesson(page);

  // The LOGIN wall is the ONLY thing in the video slot.
  await expect(page.locator(LOGIN_WALL)).toBeVisible();
  // The subscribe gate is gone from the codebase — not even for guests.
  await expect(page.locator(GATE)).toHaveCount(0);
  await expect(page.locator(GATE_OPEN)).toHaveCount(0);
  await expect(page.locator(GATE_UNLOCK)).toHaveCount(0);
  // NOTHING player-like exists anywhere: no player mount, no YouTube frame.
  await expect(page.locator(YT_PLAYER)).toHaveCount(0);
  await expect(page.locator("iframe[src*='youtube']")).toHaveCount(0);

  // Wire contract: the client never even ASKS for a video while logged out
  // (previewVideo was removed server-side entirely).
  const state = await trpcState(request);
  expect(state.lessonVideoCalls).toHaveLength(0);
  expect(state.previewVideoCalls).toHaveLength(0);
  expect(state.unlockCalls).toBe(0);
  expect(state.unauthVideoCalls).toBe(0);
});

test("guest wire contract: the removed unlock procedure answers 404 NOT_FOUND", async ({ request }) => {
  // Direct API call mirroring a hand-crafted request — the procedure no
  // longer exists server-side (owner contract 2026-12-03).
  const res = await request.post("/api/trpc/course.completeSubscribeUnlock", {
    data: {},
    headers: { "Content-Type": "application/json" },
  });
  expect(res.status()).toBe(404);
  const body = await res.json();
  expect(body?.error?.json?.data?.code).toBe("NOT_FOUND");
});

test("authed student: clicking a lesson plays IMMEDIATELY — no gate, no ticket", async ({ page, request, context }) => {
  // The auth flag cookie enables the auth.me query (answered by the stub).
  await context.addCookies([
    { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
  ]);
  await openLesson(page);

  // Straight to the player — the gate never appears.
  await expect(page.locator(GATE)).toHaveCount(0);
  await expect(page.locator(YT_PLAYER)).toBeVisible();

  // Wire contract: exactly the plain lesson fetch, no ticket anywhere.
  const state = await trpcState(request);
  expect(state.lessonVideoCalls.length).toBeGreaterThanOrEqual(1);
  expect(state.lessonVideoCalls.every((c) => !c.hasTicket)).toBe(true);
  expect(state.unlockCalls).toBe(0);

  // The client must not consult the removed settings section anymore —
  // if it did, the stub would have answered BAD_REQUEST and the query
  // would retry; assert via zero gate markup + playback above, and via
  // the dedicated probe below.
});

test("authed student: switching lessons keeps playing — no gate between videos", async ({ page, request, context }) => {
  await context.addCookies([
    { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
  ]);
  await openLesson(page);
  await expect(page.locator(YT_PLAYER)).toBeVisible();
  const before = (await trpcState(request)).lessonVideoCalls.length;

  // Pick the second lesson from the playlist — it plays immediately too.
  const second = page.getByRole("button", { name: /ETAP Interface/ }).first();
  await expect(second).toBeVisible();
  await second.click();

  // Still no gate; the player remounted for the new video (per-lesson key).
  await expect(page.locator(GATE)).toHaveCount(0);
  await expect(page.locator("[data-youtube-player='9bZkp7q19f0']")).toBeVisible();

  const after = (await trpcState(request)).lessonVideoCalls.length;
  expect(after).toBeGreaterThan(before);
});

test("removed settings section: subscribeGate is no longer public", async ({ request }) => {
  const res = await request.get(
    "/api/trpc/settings.getSection?input=" +
      encodeURIComponent(JSON.stringify({ json: { section: "subscribeGate" } })),
  );
  expect(res.status()).toBe(400);
  const body = await res.json();
  expect(body?.error?.json?.message).toContain("Section not found");
});
