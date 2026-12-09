/**
 * E2E — the chatbot key menu's LIVE model dropdown.
 *
 * Owner requirement: the arrow next to the model field MUST open the REAL
 * list of models the user's provider exposes for their key (fetched live from
 * the provider over POST /api/user-ai-provider/models) — not a static
 * example list — and picking an entry MUST fill the model field.
 */
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ context, page }) => {
  await context.addCookies([
    { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
  ]);
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch {
      /* storage unavailable */
    }
  });
});

/** Open the chatbot, then the key menu (the key icon in the chat header). */
async function openKeyMenu(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "Open AI Assistant" }).click();
  // test-ids keep the selectors language-independent (the UI ships AR + EN).
  await page.getByTestId("byok-key-toggle").click();
  await expect(page.getByTestId("byok-panel-heading")).toBeVisible();
}

test("the model arrow opens the provider's live model list and picks a model", async ({ page }) => {
  await openKeyMenu(page);

  // The user's own provider + key → the catalog request carries them → the
  // arrow opens the list the PROVIDER returned (not a hard-coded example list).
  await page.locator("#byok-base-url").fill("https://api.groq.com/openai/v1");
  await page.locator("#byok-api-key").fill("e2e-user-key-1234567890");
  await page.getByTestId("byok-model-toggle").click();

  const listbox = page.getByTestId("byok-model-listbox");
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole("option")).toHaveCount(4);
  await expect(listbox).toContainText("gpt-4o-mini");

  // The live list is searchable (providers can return hundreds of ids).
  await page.getByTestId("byok-model-search").fill("gpt");
  await expect(listbox.getByRole("option")).toHaveCount(1);

  // Picking an entry fills the model field.
  await listbox.getByRole("option").first().click();
  await expect(page.locator("#byok-model")).toHaveValue("gpt-4o-mini");
});

test("a rejected key shows the provider verdict instead of a silent empty list", async ({ page }) => {
  await openKeyMenu(page);

  await page.locator("#byok-base-url").fill("https://api.groq.com/openai/v1");
  await page.locator("#byok-api-key").fill("invalid-key-for-e2e");
  await page.getByTestId("byok-model-toggle").click();

  const listbox = page.getByTestId("byok-model-listbox");
  await expect(listbox).toContainText("401");
  await expect(listbox.getByRole("option")).toHaveCount(0);
});
