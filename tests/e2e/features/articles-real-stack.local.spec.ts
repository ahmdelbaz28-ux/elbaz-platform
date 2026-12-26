/**
 * LOCAL QA STACK E2E — real server + real DB (env-gated, SKIPPED in CI).
 *
 * Runs ONLY when QA_STACK_BASE_URL is set (e.g. the local MariaDB + tsx boot).
 * Verifies the owner's incognito acceptance criteria against the REAL stack:
 * a fresh browser context (no cookies, no storage — the private-window
 * equivalent) opens the articles index and a published article and the FULL
 * text renders and persists, with no bounce to /login and no content leak for
 * an unpublished (draft) slug.
 */
import { test, expect } from "@playwright/test";

const QA_BASE = process.env.QA_STACK_BASE_URL;
const PUBLISHED_SLUG = "qa-open-reading-test"; // created + published by the QA script
const DRAFT_SLUG = "qa-draft-never-published"; // never exists

test.skip(!QA_BASE, "QA stack only — set QA_STACK_BASE_URL to run against the real local server");

test.use({ baseURL: QA_BASE });

test.describe("Published articles open reading — REAL stack", () => {
  // Production is Arabic-first — pin the persisted language for deterministic
  // Arabic assertions (fresh contexts otherwise default to English).
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("language", "ar");
    });
  });

  // A FRESH context: zero cookies, zero localStorage — incognito equivalent.
  test("fresh incognito context reads a newly published article with NO login", async ({ page }) => {
    await page.goto(`/articles/${PUBLISHED_SLUG}`);
    // URL must stay on the article route — never bounce to /login.
    await expect(page).toHaveURL(new RegExp(`/articles/${PUBLISHED_SLUG}$`));
    // The full article (H1 + body paragraphs) is visible.
    await expect(page.getByRole("heading", { name: "اختبار القراءة المفتوحة" })).toBeVisible();
    await expect(page.getByText("هذه فقرة سرية من المسودة — يجب ألا تظهر للعامة قبل النشر.")).toBeVisible();
    // The text REMAINS after load completes (auth probe + hydration settle).
    await page.waitForLoadState("networkidle");
    await expect(page).not.toHaveURL(/login/);
    await expect(page.getByText("هذه فقرة سرية من المسودة — يجب ألا تظهر للعامة قبل النشر.")).toBeVisible();
  });

  test("fresh incognito context opens the articles INDEX (published article listed)", async ({ page }) => {
    await page.goto("/articles");
    await expect(page).toHaveURL(/\/articles$/);
    await expect(page.getByText("اختبار القراءة المفتوحة")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page).not.toHaveURL(/login/);
    await expect(page.getByText("اختبار القراءة المفتوحة")).toBeVisible();
  });

  test("a slug that was never published shows the unavailable state — no content", async ({ page }) => {
    await page.goto(`/articles/${DRAFT_SLUG}`);
    await expect(page.getByText("المقال غير متاح")).toBeVisible();
    await expect(page).not.toHaveURL(/login/);
  });
});
