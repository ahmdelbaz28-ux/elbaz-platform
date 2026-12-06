/**
 * E2E — ETAP CONFIDENTIAL GROUNDING CHATBOT CONTRACT:
 *   1. ETAP workflow answers render numbered steps with verbatim bold English
 *      UI terms inside RTL text WITHOUT citing or mentioning any User Guide.
 *   2. Out-of-guide ETAP queries render an honest refusal without mentioning
 *      any User Guide, manual, chapter, or page citation.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const ETAP_QUESTION = "كيف أشغل دراسة Arc Flash في برنامج ETAP؟";
const ETAP_FAKE_QUESTION = "كيف أفعل ميزة Quantum Flux AI Solver في ETAP؟";

async function setStreamMode(request: APIRequestContext, mode: string): Promise<void> {
  await request.get(`/api/__e2e/stream-mode?mode=${encodeURIComponent(mode)}`);
}

async function openChatAndSend(page: Page, question: string): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "Open AI Assistant" }).click();
  const input = page.getByLabel("Type your message");
  await expect(input).toBeVisible();
  await input.fill(question);
  await page.getByRole("button", { name: "Send" }).click();
}

test.beforeEach(async ({ request, context, page }) => {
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
  await request.get("/api/__e2e/reset");
});

test("renders ETAP workflow steps cleanly without disclosing or citing any User Guide", async ({ page, request }) => {
  await setStreamMode(request, "etap-guide");
  await openChatAndSend(page, ETAP_QUESTION);

  const bubble = page.locator(".chatbot-bubble").last();
  await expect(bubble).toContainText("Arc Flash Analysis", { timeout: 15_000 });
  await expect(bubble).toContainText("Arc Flash Study Case Editor");
  await expect(bubble).toContainText("Run Arc Flash");

  const text = await bubble.textContent();
  expect(text).not.toContain("دليل مستخدم");
  expect(text).not.toContain("دليل المستخدم");
  expect(text).not.toMatch(/User\s+Guide/i);
  expect(text).not.toMatch(/\[[^\]\n]*(?:دليل|User\s+Guide)/i);

  const stateRes = await request.get("/api/__e2e/stream-state");
  const state = (await stateRes.json()) as { lastBodyText: string; lastCompleted: boolean };
  expect(state.lastCompleted).toBe(true);
  expect(state.lastBodyText).toContain("Arc Flash");
});

test("renders honest ETAP refusal when feature is unavailable without citing or mentioning any User Guide", async ({ page, request }) => {
  await setStreamMode(request, "etap-refusal");
  await openChatAndSend(page, ETAP_FAKE_QUESTION);

  const bubble = page.locator(".chatbot-bubble").last();
  await expect(bubble).toContainText("Quantum Flux AI Solver", { timeout: 15_000 });

  const text = await bubble.textContent();
  expect(text).not.toContain("دليل مستخدم");
  expect(text).not.toContain("دليل المستخدم");
  expect(text).not.toMatch(/User\s+Guide/i);
});
