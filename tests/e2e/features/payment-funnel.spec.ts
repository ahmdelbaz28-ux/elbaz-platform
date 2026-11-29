/**
 * E2E — 💳 PAYMENT FUNNEL (launch-critical path, audit 2026-11-30 fix #2).
 *
 * The offline Playwright suite covered login/gates/chat but NOTHING stitched
 * the money path together: checkout initiation → hosted-gateway redirect →
 * gateway return → verify polling → enrollment unlock. Server-side HMAC and
 * amount logic have unit tests (paymob.test.ts / payments-core.test.ts); this
 * spec pins the STITCHED client contract end-to-end against the stub server
 * (scripts/ui-test-server.mjs), which mirrors the real procedures:
 *
 *   payment.isConfigured → { configured, methods }            (public surface)
 *   payment.create       → { requiresRedirect, paymentUrl, transactionId }
 *   gateway return       → /courses/{slug}?txn=<transactionId>
 *   payment.verify       → { status: "completed" }
 *   course.checkEnrollment → enrolled:true only AFTER the verified purchase
 *
 * Also pins the SECURITY de-scoping of isConfigured (audit 2026-11-30,
 * payments-status-leak): gateway mode + missing-item names are admin-only.
 *
 * Runs against the offline UI test server — no real gateway, no real DB.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

// Serial: the stub server carries per-server checkout telemetry (one process).
test.describe.configure({ mode: "serial" });

const PAID_COURSE_URL = "/courses/power-electronics";
const AUTH_COOKIES = [
  { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
];
const ADMIN_COOKIES = [
  { name: "elbaz_auth_flag", value: "1", url: "http://localhost:4173" },
  { name: "elbaz_e2e_role", value: "admin", url: "http://localhost:4173" },
];

const PHONE = "01012345678";
const BUY_BUTTON = /Buy Now|اشتر الآن/;
const CARD_METHOD = /Card Payment|بطاقة ائتمان/;
const REDIRECTING = /Redirecting to payment gateway|جاري التحويل لبوابة الدفع/;

interface CheckoutCall {
  courseId?: number;
  paymentMethod?: string;
  idempotencyKey?: string;
  phoneNumber?: string;
}

interface TrpcStubState {
  checkoutCalls: CheckoutCall[];
  checkoutAttempts: number;
  verifyCalls: string[];
  unlockedCourseIds: number[];
  lastCheckoutTxn: string | null;
  lastCheckoutCourseId: number | null;
}

async function trpcState(request: APIRequestContext): Promise<TrpcStubState> {
  const res = await request.get("/api/__e2e/trpc-state");
  return (await res.json()) as TrpcStubState;
}

async function acceptCookies(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        "elbaz_cookie_consent",
        JSON.stringify({ necessary: true, analytics: false, marketing: false }),
      );
    } catch { /* storage unavailable — the banner is dismissible anyway */ }
  });
}

test.beforeEach(async ({ request }) => {
  await request.get("/api/__e2e/reset");
});

test("signed-in user: paid course checkout → hosted gateway → return → verify → enrolled", async ({ browser }) => {
  const context = await browser.newContext();
  await context.addCookies(AUTH_COOKIES);
  const page = await context.newPage();
  await acceptCookies(page);

  // 1. The paid fixture course opens UN-enrolled with a BUY action.
  await page.goto(PAID_COURSE_URL);
  const buyButton = page.getByRole("button", { name: BUY_BUTTON });
  await expect(buyButton).toBeVisible();

  // 2. The buy action opens the payment modal on the ELECTRONIC tab with the
  //    card method available (stub isConfigured: card=true, wallet=false).
  await buyButton.click();
  const cardMethod = page.getByRole("button", { name: CARD_METHOD });
  await expect(cardMethod).toBeVisible();
  const walletMethod = page.getByRole("button", { name: /Mobile Wallet|محفظة موبايل/ });
  await expect(walletMethod).toHaveCount(0); // unavailable methods are hidden, not merely disabled

  // 3. Phone is mandatory for Paymob — empty submit must NOT reach the server.
  await cardMethod.click();
  const state0 = await trpcState(context.request);
  expect(state0.checkoutAttempts).toBe(0);

  // 4. Valid phone → checkout initiation → redirecting state → gateway page.
  await page.getByPlaceholder("01012345678").fill(PHONE);
  await cardMethod.click();
  await expect(page.getByText(REDIRECTING)).toBeVisible();

  // 5. The hosted gateway stand-in bounces back with ?txn=… — the client
  //    polls payment.verify and lands on the success step.
  await page.waitForURL(/\/courses\/power-electronics\?txn=/, { timeout: 15_000 });
  const url = new URL(page.url());
  expect(url.searchParams.get("txn")).toMatch(/^E2E-TXN-/);

  // 6. Wire contract of the checkout the client actually SENT.
  const state = await trpcState(context.request);
  expect(state.checkoutCalls).toHaveLength(1);
  const sent = state.checkoutCalls[0];
  expect(sent.courseId).toBe(3);
  expect(sent.paymentMethod).toBe("visa");
  expect(sent.phoneNumber).toBe(PHONE);
  expect(sent.idempotencyKey?.length).toBeGreaterThanOrEqual(8);
  // The verify poll fires when CourseDetail remounts on the return URL —
  // poll the stub telemetry instead of racing the remount.
  await expect(async () => {
    const s = await trpcState(context.request);
    expect(s.verifyCalls.length).toBeGreaterThanOrEqual(1);
    expect(s.unlockedCourseIds).toContain(3);
  }).toPass({ timeout: 15_000 });

  // 7. Enrollment unlock: after the verify-driven reload the BUY action is
  //    GONE (the paid course is now accessible — webhook-equivalent grant).
  await page.reload();
  await expect(page.getByRole("button", { name: BUY_BUTTON })).toHaveCount(0);

  await context.close();
});

test("payment.isConfigured hides gateway mode + missing items from non-admin callers", async ({ browser }) => {
  const context = await browser.newContext();
  await context.addCookies(AUTH_COOKIES);
  const page = await context.newPage();
  await acceptCookies(page);
  await page.goto(PAID_COURSE_URL);

  // In-page fetch → exact same cookies the app itself would send.
  const payload = await page.evaluate(async () => {
    const res = await fetch("/api/trpc/payment.isConfigured");
    const body = await res.json();
    return body?.result?.data?.json as Record<string, unknown>;
  });
  expect(payload?.configured).toBe(true);
  expect((payload?.methods as { card?: boolean } | undefined)?.card).toBe(true);
  // ✅ SECURITY: operational intel must NOT reach non-admin callers.
  expect(payload).not.toHaveProperty("mode");
  expect(payload).not.toHaveProperty("missing");
  await context.close();
});

test("payment.isConfigured keeps mode/missing diagnostics for the admin dashboard", async ({ browser }) => {
  const context = await browser.newContext();
  await context.addCookies(ADMIN_COOKIES);
  const page = await context.newPage();
  await acceptCookies(page);
  await page.goto(PAID_COURSE_URL);

  const payload = await page.evaluate(async () => {
    const res = await fetch("/api/trpc/payment.isConfigured");
    const body = await res.json();
    return body?.result?.data?.json as Record<string, unknown>;
  });
  expect(payload?.configured).toBe(true);
  expect(payload?.mode).toBe("live");
  expect(Array.isArray(payload?.missing)).toBe(true);
  await context.close();
});
