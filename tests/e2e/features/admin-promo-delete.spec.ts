/**
 * E2E — Promo Codes admin seam (owner report 2026-12-14).
 *
 * ROOT CAUSE (prod): promo.list serializes `id` as a STRING while the
 * promo.delete schema demanded z.number() — every delete click died in input
 * validation and the code NEVER left the table. On top of that the old delete
 * was a pure soft-delete, so even a "successful" delete kept the row visible
 * forever (surfacing as "expired").
 *
 * These tests pin the FIXED contract against the offline UI test server:
 *   • the delete mutation carries a REAL NUMBER id on the wire (root fix),
 *   • an UNUSED code disappears from the table (hard delete),
 *   • a code WITH usage history stays visible as "inactive" (deactivated),
 *   • the Create Code dialog opens and cancels cleanly.
 */
import { test, expect } from "@playwright/test";

const ADMIN_COOKIES = [
  { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
  { name: "elbaz_e2e_role", value: "admin", url: "http://localhost:4173" },
];

async function acceptCookies(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch { /* storage unavailable — the banner is dismissible anyway */ }
  });
}

async function openPromosTab(page: import("@playwright/test").Page) {
  await page.context().addCookies(ADMIN_COOKIES);
  await acceptCookies(page);
  await page.goto("/admin");
  await page.getByText("Promo Codes", { exact: true }).or(page.getByText("أكواد الخصم", { exact: true })).first().click();
  await expect(page.getByText("WELCOME-CYDFZC")).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  await request.get("/api/__e2e/reset");
});

test("promos tab renders the seeded codes", async ({ page }) => {
  await openPromosTab(page);
  await expect(page.getByText("SWEEPVZPHAE")).toBeVisible();
  // The status badge renders (the API computes active/expired/…).
  await expect(page.getByText("active").first()).toBeVisible();
});

test("delete an UNUSED code: numeric wire id + row disappears (root fix)", async ({ page }) => {
  await openPromosTab(page);

  // Auto-accept the native confirm() dialog.
  page.once("dialog", (d) => d.accept());
  // Delete WELCOME-CYDFZC (usedCount 0 → hard delete) — its row's trash button.
  const row = page.locator("tr", { hasText: "WELCOME-CYDFZC" });
  await row.getByRole("button").last().click();

  // The row disappears from the table (hard delete — the owner's complaint).
  await expect(page.getByText("WELCOME-CYDFZC")).toHaveCount(0, { timeout: 10_000 });
  // Success toast confirms the delete path.
  await expect(page.getByText("تم حذف الكود").or(page.getByText("Promo deleted"))).toBeVisible();

  // ROOT-FIX WIRE CONTRACT: the mutation carried a real NUMBER id — the old
  // bug sent the string form which failed the z.number() schema and deleted
  // nothing at all.
  const state = await (await page.request.get("/api/__e2e/trpc-state")).json();
  expect(state.promoTelemetry.deleteCalls.length).toBe(1);
  expect(state.promoTelemetry.deleteCalls[0].id).toBe(101);
  expect(typeof state.promoTelemetry.deleteCalls[0].id).toBe("number");
});

test("delete a USED code: row stays and turns inactive (usage history preserved)", async ({ page }) => {
  await openPromosTab(page);

  page.once("dialog", (d) => d.accept());
  const row = page.locator("tr", { hasText: "SWEEPVZPHAE" });
  await row.getByRole("button").last().click();

  // The row REMAINS (deactivation, not deletion — accounting trail kept).
  await expect(page.getByText("SWEEPVZPHAE")).toBeVisible();
  // Its badge now reads "inactive" — no longer conflated with "expired".
  await expect(page.getByText("inactive").or(page.getByText("معطل")).first()).toBeVisible();

  const state = await (await page.request.get("/api/__e2e/trpc-state")).json();
  expect(state.promoTelemetry.deleteCalls[0].id).toBe(102);
});

test("Create Code dialog opens and cancels without side effects", async ({ page }) => {
  await openPromosTab(page);
  await page.getByText("Create Code").or(page.getByText("إنشاء كود")).first().click();
  await expect(page.getByText("Create Promo").or(page.getByText("إنشاء كود جديد"))).toBeVisible();
  await page.getByText("Cancel").or(page.getByText("إلغاء")).first().click();
  // The dialog is gone and the list is untouched (2 seeded rows remain).
  await expect(page.getByText("Create Promo").or(page.getByText("إنشاء كود جديد"))).toHaveCount(0);
  await expect(page.getByText("WELCOME-CYDFZC")).toBeVisible();
  const state = await (await page.request.get("/api/__e2e/trpc-state")).json();
  expect(state.promoTelemetry.createCalls.length).toBe(0);
});
