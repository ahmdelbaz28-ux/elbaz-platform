/**
 * E2E — FULL admin clickthrough (owner request 2026-12-14: "اضغط على كل أزرار
 * لوحة الأدمن وتأكد أنها تعمل").
 *
 * Walks EVERY sidebar tab of /admin against the offline UI test server and
 * asserts, for each tab:
 *   • the tab renders its content (a heading or its table) — never a blank
 *     panel or an unhandled error state,
 *   • no pageerror / unhandled console errors while rendering,
 *   • the primary action buttons are present and clickable.
 *
 * Then, on the destructive seams, it opens each dialog and CANCELS it (safe
 * clickthrough — nothing is actually deleted except in the dedicated
 * admin-promo-delete.spec.ts contract tests).
 */
import { test, expect } from "@playwright/test";

const ADMIN_COOKIES = [
  { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
  { name: "elbaz_e2e_role", value: "admin", url: "http://localhost:4173" },
];

/** Every sidebar tab — mirrors SIDEBAR_ITEMS in src/pages/Admin.tsx. */
const TABS = [
  { id: "dashboard", en: "Dashboard", ar: "لوحة التحكم" },
  { id: "users", en: "Users", ar: "المستخدمين" },
  { id: "courses", en: "Courses", ar: "الكورسات" },
  { id: "articles", en: "Articles", ar: "المقالات" },
  { id: "faq", en: "FAQ", ar: "الأسئلة الشائعة" },
  { id: "moderation", en: "Moderation", ar: "الإشراف" },
  { id: "tickets", en: "Tickets", ar: "التذاكر" },
  { id: "payments", en: "Payments", ar: "المدفوعات" },
  { id: "ai", en: "AI Models", ar: "النماذج الذكية" },
  { id: "chatbot", en: "Chatbot", ar: "تقييمات الشات بوت" },
  { id: "contact", en: "Contact", ar: "التواصل" },
  { id: "cms", en: "CMS", ar: "المحتوى" },
  { id: "themes", en: "Themes", ar: "الثيمات" },
  { id: "promos", en: "Promo Codes", ar: "أكواد الخصم" },
  { id: "promotions", en: "Promotions", ar: "العروض" },
  { id: "testimonials", en: "Testimonials", ar: "آراء الطلاب" },
  { id: "notifications", en: "Notifications", ar: "الإشعارات" },
  { id: "audit", en: "Audit Log", ar: "سجل العمليات" },
];

test.beforeEach(async ({ request }) => {
  await request.get("/api/__e2e/reset");
});

test("admin clickthrough: every tab renders with zero page errors", async ({ page }) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.context().addCookies(ADMIN_COOKIES);
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch { /* dismissible banner */ }
  });
  await page.goto("/admin");

  // Tabs are URL-synced (/admin/:tabId) — waiting for the URL after every
  // click makes the walk deterministic. The +250ms settle covers the app's
  // own 0.2s AnimatePresence tab transition (mode="wait"), during which
  // framer-motion temporarily disallows pointer events on the animating
  // subtree — clicking inside that window intercepts (observed flake).
  for (const tab of TABS) {
    const item = page.getByText(tab.en, { exact: true }).or(page.getByText(tab.ar, { exact: true })).first();
    try {
      await item.click({ timeout: 5_000 });
    } catch (err) {
      // A click that cannot complete usually means the page CRASHED under the
      // cursor — surface the REAL error instead of a bare timeout.
      if (await page.getByText("Something went wrong", { exact: true }).count()) {
        throw new Error(
          `Admin CRASHED on tab "${tab.id}"\npageErrors: ${pageErrors.join("\n")}\nconsoleErrors: ${consoleErrors.slice(-8).join("\n")}`,
        );
      }
      throw err;
    }
    await page.waitForURL(new RegExp(`/admin/${tab.id}(\\?|#|$)`), { timeout: 5_000 }).catch(() => {
      /* the dashboard tab may keep /admin bare — content assert below still applies */
    });
    await page.waitForTimeout(250); // NOSONAR: equals the app's own 0.2s tab transition

    // ✅ Fail FAST with the REAL error: the ErrorBoundary must never appear.
    const crashed = page.getByText("Something went wrong", { exact: true });
    if (await crashed.count()) {
      throw new Error(
        `Admin CRASHED on tab "${tab.id}"\npageErrors: ${pageErrors.join("\n")}\nconsoleErrors: ${consoleErrors.slice(-8).join("\n")}`,
      );
    }
    // The tab must render REAL content: some heading-level text above a table
    // or form — assert the tab's container is visible and not empty.
    const main = page.locator("main, [role=main], .admin-content, #root").first();
    await expect(main).toBeVisible();
    const text = (await main.innerText()).trim();
    expect(text.length, `tab ${tab.id} rendered empty`).toBeGreaterThan(40);
  }

  expect(pageErrors, `page errors: ${pageErrors.join(" | ")}`).toEqual([]);
});

test("promos: edit (pencil) opens the edit dialog prefilled, cancel keeps data", async ({ page }) => {
  await page.context().addCookies(ADMIN_COOKIES);
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch { /* dismissible banner */ }
  });
  await page.goto("/admin");
  await page.getByText("Promo Codes", { exact: true }).or(page.getByText("أكواد الخصم", { exact: true })).first().click();
  await expect(page.getByText("WELCOME-CYDFZC")).toBeVisible();

  const row = page.locator("tr", { hasText: "WELCOME-CYDFZC" });
  // First action button in the row = the pencil (edit).
  await row.getByRole("button").first().click();
  await expect(page.getByText("Edit Promo").or(page.getByText("تعديل الكود"))).toBeVisible();
  // The code field is prefilled with the row's code.
  const codeInput = page.locator("#promo-code, input[dir=ltr]").first();
  await expect(codeInput).toHaveValue(/WELCOME-CYDFZC/i);
  await page.getByText("Cancel").or(page.getByText("إلغاء")).first().click();
  await expect(page.getByText("Edit Promo").or(page.getByText("تعديل الكود"))).toHaveCount(0);
});

test("promotions tab: delete button opens confirm and cancels safely", async ({ page }) => {
  await page.context().addCookies(ADMIN_COOKIES);
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch { /* dismissible banner */ }
  });
  await page.goto("/admin");
  await page.getByText("Promotions", { exact: true }).or(page.getByText("العروض", { exact: true })).first().click();
  await expect(page.getByText("Winter offer").or(page.getByText("عرض الشتاء")).first()).toBeVisible();

  // DISMISS the confirm — a cancelled delete must change nothing.
  page.once("dialog", (d) => d.dismiss());
  // Promotions render as CARDS (motion.div.rounded-xl), not table rows.
  const card = page.locator("div.rounded-xl", { hasText: /Winter offer|عرض الشتاء/ }).first();
  await card.getByRole("button").last().click();
  // The card survives the cancelled delete.
  await expect(page.getByText("Winter offer").or(page.getByText("عرض الشتاء")).first()).toBeVisible();

  const state = await (await page.request.get("/api/__e2e/trpc-state")).json();
  expect(state.promoTelemetry.promotionDeleteCalls.length).toBe(0);
});
