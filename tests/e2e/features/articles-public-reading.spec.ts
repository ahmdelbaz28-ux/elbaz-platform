/**
 * E2E — Published articles are OPEN READING (owner directive 2026-12-27).
 *
 * Offline UI test server + real ArticleDetail page. Pins the owner's
 * acceptance criteria:
 *   1. An ANONYMOUS visitor (no session cookie) opens the /articles index and
 *      a published article: the FULL text renders and REMAINS after the page
 *      settles — no bounce to /login, URL unchanged.
 *   2. A draft / unpublished slug renders the generic unavailable state and
 *      leaks NO draft content (the real server answers null; the stub mirrors
 *      that published-only contract).
 *   3. The other protected areas keep their guards (login still required for
 *      the dashboard) — this change is scoped to article READING only.
 */
import { test, expect } from "@playwright/test";

const PUBLIC_SLUG = "e2e-public-article";
const DRAFT_SLUG = "e2e-draft-article";

test.describe("Articles public reading", () => {
  // Production is Arabic-first — pin the persisted language so the Arabic
  // strings below are deterministic (useTranslation reads localStorage).
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("language", "ar");
    });
  });

  test("articles index renders for a signed-out visitor (no login bounce)", async ({ page }) => {
    await page.goto("/articles");
    await expect(page).toHaveURL(/\/articles$/);
    await expect(page.getByText("دليل المقال العام التجريبي")).toBeVisible();
    // Still on /articles after the session probe settles — not /login.
    await page.waitForTimeout(500);
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByText("دليل المقال العام التجريبي")).toBeVisible();
  });

  test("published article shows the FULL text to an anonymous visitor and it persists after load", async ({ page }) => {
    await page.goto(`/articles/${PUBLIC_SLUG}`);
    // No redirect to /login — the guest stays on the article route.
    await expect(page).toHaveURL(new RegExp(`/articles/${PUBLIC_SLUG}$`));
    // H1 + full body text render without any account.
    await expect(page.getByRole("heading", { name: "دليل المقال العام التجريبي" })).toBeVisible();
    await expect(page.getByText("الفقرة الأولى الكاملة من المقال العام التجريبي.")).toBeVisible();
    await expect(page.getByText("الفقرة الثانية الكاملة — النص الكامل يظهر للزائر بدون تسجيل.")).toBeVisible();
    await expect(page.getByText("قسم داخلي")).toBeVisible();
    // The text REMAINS after the load completes (auth.me probe + React settle).
    await page.waitForLoadState("networkidle");
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.getByText("الفقرة الثانية الكاملة — النص الكامل يظهر للزائر بدون تسجيل.")).toBeVisible();
  });

  test("draft slug renders the unavailable state and leaks no draft content", async ({ page }) => {
    await page.goto(`/articles/${DRAFT_SLUG}`);
    await expect(page.getByText("المقال غير متاح")).toBeVisible();
    // A draft body (never returned by the API) cannot appear in the DOM.
    await expect(page.getByText("الفقرة الأولى الكاملة من المقال العام التجريبي.")).toHaveCount(0);
    await expect(page).not.toHaveURL(/\/login/);
  });

  test("non-article protected areas keep their guards (scope check)", async ({ page }) => {
    await page.goto("/dashboard");
    // Guest is bounced to /login — the directive changed article reading ONLY.
    await page.waitForURL(/\/login/);
    await expect(page).toHaveURL(/\/login/);
  });
});
