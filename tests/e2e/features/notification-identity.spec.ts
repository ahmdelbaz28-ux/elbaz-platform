/**
 * E2E — NOTIFICATION IDENTITY SCOPING (owner directive 2026-12-09).
 *
 * "اشعارات الادمن ممنوع تظهر لأي مستخدم في المنصة تماما" — admin-only
 * notifications (join requests) must never surface to a non-admin account.
 *
 * The field report: a REGULAR user saw join-request notifications in his
 * bell (badge 50). Root cause (debugging skill, Phase 1 evidence): the bell
 * history lived in ONE shared localStorage key, so events delivered during
 * an admin session on the same device stayed visible to every account
 * signed in afterwards. The server fan-out was never the leak — it targets
 * admin streams only (api/lib/approval.ts, loadAdminIds).
 *
 * These specs pin the CURE at the UI level, against the offline UI test
 * server (scripts/ui-test-server.mjs) with route-level event injection:
 *   1. Admin bell still receives a join-request event (the real audience).
 *   2. A non-admin device with PRE-CURE legacy shared-key data self-heals:
 *      the legacy key is purged and admin-only records are never rendered.
 *   3. A non-admin DROPS an admin-only event end-to-end (no toast, no bell
 *      record, no persistence) — render gate + write gate.
 *   4. Switching identities on one device swaps the bell history — the
 *      exact owner scenario (admin session → regular session).
 */
import { expect, test, type Page, type Route } from "@playwright/test";

/** The join-request event shape api/lib/approval.ts fans out to admins. */
function joinRequestEvent(id: string) {
  return {
    id,
    type: "system",
    title: "طلب انضمام جديد — Needs approval",
    message: "عمر خالد (@student_omar) سجل في المنصة ويحتاج موافقتك",
    url: "/admin/users?approvals=1",
    data: { approvalRequest: { userId: 7, username: "student_omar", name: "عمر خالد" } },
    createdAt: new Date().toISOString(),
  };
}

const UNREAD_LABEL_RE = /إشعارات غير مقروءة|unread notifications/;
const BASE_URL = "http://localhost:4173";

async function signInAs(page: Page, role: "user" | "admin"): Promise<void> {
  // The UI test server's auth contract: elbaz_auth_flag marks the session,
  // elbaz_e2e_role picks the stubbed identity's role.
  await page.context().addCookies([
    { name: "elbaz_auth_flag", value: "1", url: BASE_URL },
    { name: "elbaz_e2e_role", value: role, url: BASE_URL },
  ]);
}

/** Intercept the notification poll — deterministic server events. */
async function stubPoll(page: Page, events: Array<ReturnType<typeof joinRequestEvent>>): Promise<void> {
  await page.route("**/api/notifications/poll**", async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ events }),
    });
  });
}

/** Intercept tRPC auth.me with an explicit identity (id + role). */
let currentIdentity: { id: number | string; username: string; role: "user" | "admin" } = {
  id: "e2e-user-1",
  username: "e2e-tester",
  role: "user",
};
async function stubAuthMe(
  page: Page,
  user: { id: number | string; username: string; role: "user" | "admin" },
): Promise<void> {
  currentIdentity = user;
  await page.route("**/api/trpc/auth.me**", async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      // superjson envelope — the wire contract of the httpLink + superjson client.
      body: JSON.stringify({
        result: {
          data: {
            json: {
              id: currentIdentity.id,
              username: currentIdentity.username,
              name: currentIdentity.username,
              email: `${currentIdentity.username}@e2e.local`,
              role: currentIdentity.role,
            },
          },
        },
      }),
    });
  });
}

async function openBell(page: Page): Promise<void> {
  const bell = page.locator("[data-notification-center] button").first();
  await expect(bell).toBeVisible();
  await bell.click();
}

test.describe("Notification identity scoping (owner directive 2026-12-09)", () => {
  // ✅ DETERMINISM: the PWA service worker takes control of the page after
  // its first load and forwards fetches itself — route interception (page
  // .route) then never sees them, which races the very first poll and made
  // these specs flaky. Blocking the SW keeps every fetch interceptable.
  test.use({ serviceWorkers: "block" });

  test("1 — admin bell receives a join-request event (correct audience)", async ({ page }) => {
    await signInAs(page, "admin");
    await stubPoll(page, [joinRequestEvent("evt-admin-1")]);
    await page.goto("/dashboard");

    // LIVE surface first: the poller bridge toasts the join request.
    // Generous condition-based wait (no arbitrary sleeps): under parallel
    // workers the SPA boot + auth.me + first poll can take a few seconds.
    await expect(page.getByText("طلب انضمام جديد")).toBeVisible({ timeout: 15_000 });

    // The bell history renders the persisted record on the next load (the
    // pre-existing lazy-bell contract: the history hook hydrates from
    // localStorage on mount).
    await page.reload();
    await openBell(page);
    const panel = page.locator('[role="dialog"][aria-modal="false"]').first();
    await expect(panel).toContainText("طلب انضمام جديد");

    // And it is persisted under the ADMIN identity's own key.
    const adminHistory = await page.evaluate(() => localStorage.getItem("elbaz_notification_history:ue2e-user-1"));
    expect(adminHistory).not.toBeNull();
  });

  test("2 — a non-admin device with PRE-CURE legacy data self-heals", async ({ page }) => {
    // The device carries the pre-cure SHARED key: one admin-only record +
    // one platform record (the exact field-reported state).
    await page.addInitScript(() => {
      const now = Date.now();
      const items = [
        {
          id: "legacy-admin-1",
          displayType: "system",
          sourceType: "system",
          title: "طلب انضمام جديد — Needs approval",
          message: "عمر خالد سجل في المنصة ويحتاج موافقتك",
          url: "/admin/users?approvals=1",
          timestamp: now,
          read: false,
        },
        {
          id: "legacy-user-1",
          displayType: "promo",
          sourceType: "promo",
          title: "إعلان المنصة",
          message: "درس جديد متاح الآن",
          url: "/courses/etap",
          timestamp: now,
          read: false,
        },
      ];
      localStorage.setItem("elbaz_notification_history", JSON.stringify({ v: 1, items }));
    });

    await signInAs(page, "user");
    await stubPoll(page, []); // quiet server — the events are purely legacy
    await page.goto("/dashboard");

    // THE CURE (fresh-start contract): the shared pre-cure key is purged —
    // never read, never migrated — so the non-admin starts with a CLEAN bell:
    // no badge, no admin record, and the legacy key itself is gone from the
    // device. (Platform notifications are ephemeral history; re-accumulating
    // them is the accepted cost of never leaking admin events.)
    const bell = page.locator("[data-notification-center] button").first();
    await expect(bell).toBeVisible();
    await expect(bell).not.toHaveAttribute("aria-label", UNREAD_LABEL_RE);

    const legacyGone = await page.evaluate(() => localStorage.getItem("elbaz_notification_history"));
    expect(legacyGone).toBeNull();

    await openBell(page);
    const panel = page.locator('[role="dialog"][aria-modal="false"]').first();
    await expect(panel).toContainText("No notifications yet");
    await expect(panel).not.toContainText("طلب انضمام جديد");
  });

  test("3 — a non-admin drops an admin-only event end-to-end", async ({ page }) => {
    await signInAs(page, "user");
    // Simulate the worst case: the poll stream ITSELF carries a join request
    // for a non-admin (misrouted stale stream) — the render gate must win.
    await stubPoll(page, [joinRequestEvent("evt-leak-1")]);
    await page.goto("/dashboard");

    // No toast, no bell entry, no persisted record.
    await expect(page.getByText("طلب انضمام جديد")).toHaveCount(0);
    const bell = page.locator("[data-notification-center] button").first();
    await expect(bell).toBeVisible();
    await expect(bell).not.toHaveAttribute("aria-label", UNREAD_LABEL_RE);

    const perUserKey = await page.evaluate(() => localStorage.getItem("elbaz_notification_history:ue2e-user-1"));
    expect(perUserKey).toBeNull();
  });

  test("4 — switching identities on one device swaps the bell history", async ({ page }) => {
    // ── Phase 1: an ADMIN session receives the join request. ──
    currentIdentity = { id: 99, username: "admin", role: "admin" as const };
    await page.context().addCookies([
      { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
    ]);
    await stubAuthMe(page, { id: 99, username: "admin", role: "admin" });
    await stubPoll(page, [joinRequestEvent("evt-switch-1")]);
    await page.goto("/dashboard");

    // The admin LIVE surface fires…
    await expect(page.getByText("طلب انضمام جديد")).toBeVisible({ timeout: 15_000 });
    // …and the record is persisted under the ADMIN identity's key.
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("elbaz_notification_history:u99")), { timeout: 15_000 })
      .not.toBeNull();

    // ── Phase 2: a DIFFERENT account signs in on the SAME device. ──
    // Flip the auth stub's identity (one handler, mutable identity — no
    // unroute/re-route race) and reload. Real identity switches go through
    // logout, which purges the persisted tRPC cache (ELBAZ_QUERY_CACHE) —
    // mirror that contract here, otherwise the reload would rehydrate the
    // STALE admin identity from the cache.
    currentIdentity = { id: 100, username: "regular", role: "user" as const };
    await page.evaluate(() => localStorage.removeItem("ELBAZ_QUERY_CACHE"));
    // The stream repeats the join request (same device, same cached stream)…
    await page.reload();

    // …but the regular account sees NOTHING: its identity-scoped history is
    // empty and the admin-only event is gated from render + persistence.
    // Bell visible ⇒ the fresh identity resolved ⇒ the poll ran against it —
    // the count assertion below then covers the whole delivery window.
    const bell = page.locator("[data-notification-center] button").first();
    await expect(bell).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("طلب انضمام جديد")).toHaveCount(0);
    await expect(bell).not.toHaveAttribute("aria-label", UNREAD_LABEL_RE);
    const regularHistory = await page.evaluate(() => localStorage.getItem("elbaz_notification_history:u100"));
    expect(regularHistory).toBeNull();
  });
});
