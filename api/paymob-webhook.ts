/**
 * Paymob Webhook Handler
 *
 * This module handles POST /api/paymob/webhook — the endpoint that Paymob
 * calls when a payment is completed, failed, or refunded.
 *
 * Flow:
 * 1. Paymob sends a POST with the payment payload + HMAC signature
 * 2. We verify the HMAC to confirm it's genuinely from Paymob
 * 3. We look up the payment by merchant_order_id (our transactionId)
 * 4. We update the payment status and create the enrollment if successful
 * 5. We return 200 immediately (Paymob retries on non-200)
 *
 * Security:
 * - HMAC-SHA512 signature verification
 * - Amount verification (prevent partial payment attacks)
 * - Idempotent enrollment creation (unique constraint on userId+courseId)
 * - Rate limiting on the endpoint
 */

import { courses, enrollments, payments } from "@db/schema";
import { and, eq, or, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { invalidateSitemapCache } from "./boot.js";
import { invalidateCourseCache, invalidateStatsCache } from "./lib/cache.js";
import { env } from "./lib/env.js";
import { logger } from "./lib/logger.js";
import { type PaymobCallbackPayload, type PaymobCallbackTransaction, verifyPaymobAmount, verifyTransactionCallback } from "./lib/paymob.js";
import { reconsumePromoUsageForPayment, releasePromoUsageForPayment } from "./promo-router.js";
import { db } from "./queries/connection.js";

const paymobWebhook = new Hono();

/**
 * Compute the new payment status based on webhook flags.
 */
function computeNewPaymentStatus(isSuccess: boolean, isRefunded: boolean, isVoided: boolean): string {
  const successStatus = isSuccess ? "completed" : "failed";
  const voidedStatus = isVoided ? "voided" : successStatus;
  return isRefunded ? "refunded" : voidedStatus;
}

/**
 * Verify the callback amount matches our recorded amount (prevent partial-payment attacks).
 * Returns null on success, or an error Response on mismatch.
 */
async function verifyWebhookAmount(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], paymentRecord: { finalAmount: string | null; amount: string }, obj: PaymobCallbackTransaction, merchantOrderId: string): Promise<Response | null> {
  const expectedAmount = Number.parseFloat(String(paymentRecord.finalAmount ?? paymentRecord.amount));
  const webhookAmountCents = Number(obj.amount_cents);
  // ✅ SECURITY FIX (cfskill audit run-3, U4-PAY-001): the signed callback
  // currency is now actually passed to the verifier — the documented
  // currency-binding fix existed in lib/paymob.ts but the production call
  // site still passed only three arguments, leaving the comparison dead code.
  const amountValid = verifyPaymobAmount(webhookAmountCents, expectedAmount, "EGP", obj.currency);
  if (amountValid) return null;

  logger.error(`[Paymob Webhook] Amount mismatch`, { expectedAmount, webhookAmountCents, merchantOrderId });
  // Block payment — mark as failed to prevent partial-payment attacks
  await tx
    .update(payments)
    .set({ status: "failed", providerPaymentId: String(obj.id) })
    .where(eq(payments.transactionId, merchantOrderId));
  return new Response(JSON.stringify({ ok: false, error: "Amount mismatch" }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Create the user's enrollment if it doesn't already exist (idempotent),
 * bump the course's student count, and invalidate caches.
 */
async function createEnrollmentIfMissing(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  paymentRecord: { userId: number | string; courseId: number | string },
): Promise<void> {
  const existingEnrollment = await tx
    .select({ id: enrollments.id, status: enrollments.status })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.userId, Number(paymentRecord.userId)),
        eq(enrollments.courseId, Number(paymentRecord.courseId))
      )
    )
    .limit(1);

  // ✅ RE-PURCHASE FIX: a refunded/cancelled student who pays again must get
  // access back. The unique index on (userId, courseId) forbids a second row,
  // so the old "insert if missing" logic silently left re-purchasers locked
  // out (row existed with status="refunded" → return = no access restored).
  // Now: active row → no-op; non-active row → reactivate; missing → create.
  if (existingEnrollment.length > 0) {
    const current = existingEnrollment[0]!;
    if (current.status !== "active") {
      await tx
        .update(enrollments)
        .set({ status: "active" })
        .where(eq(enrollments.id, current.id));
      logger.info(`[Paymob Webhook] Enrollment reactivated after re-purchase`, { userId: paymentRecord.userId, courseId: paymentRecord.courseId });
    }
    return;
  }

  // Create enrollment
  await tx.insert(enrollments).values({
    userId: Number(paymentRecord.userId),
    courseId: Number(paymentRecord.courseId),
    progress: "0.00",
    isCompleted: false,
  });

  // Update course enrolled count
  await tx
    .update(courses)
    .set({
      studentCount: sql`${courses.studentCount} + 1`,
    })
    .where(eq(courses.id, Number(paymentRecord.courseId)));

  logger.info(`[Paymob Webhook] Enrollment created`, { userId: paymentRecord.userId, courseId: paymentRecord.courseId });
}

/**
 * Detect a replay that substitutes a different merchant_order_id: the
 * HMAC-signed envelope identity (obj.order.id) must match the stored
 * paymobOrderId before any state mutation. Rows created before paymobOrderId
 * was persisted (or refund callbacks where Paymob re-uses the original order
 * id) are unaffected — the check only fires when both sides are present.
 */
function isSignedOrderMismatch(
  paymentRecord: { paymobOrderId: string | null },
  obj: PaymobCallbackTransaction,
): boolean {
  return Boolean(
    paymentRecord.paymobOrderId &&
      obj.order?.id != null &&
      String(obj.order.id) !== String(paymentRecord.paymobOrderId),
  );
}

/**
 * Idempotency: a completed payment that is not being refunded/voided needs no
 * further work.
 */
function isAlreadyProcessed(
  paymentRecord: { status: string },
  isRefunded: boolean,
  isVoided: boolean,
): boolean {
  return paymentRecord.status === "completed" && !isRefunded && !isVoided;
}

/**
 * Refunded/voided are terminal states: a success callback for such a payment
 * must NOT flip the row back to completed (the money was already returned).
 */
function isTerminalStatusBlockingSuccess(
  paymentRecord: { status: string },
  isSuccess: boolean,
  isRefunded: boolean,
  isVoided: boolean,
): boolean {
  return (
    (paymentRecord.status === "refunded" || paymentRecord.status === "voided") &&
    isSuccess && !isRefunded && !isVoided
  );
}

/**
 * Run the payment-update + enrollment-creation logic inside the transaction.
 * Returns the JSON response to send to Paymob.
 * ✅ Sonar S3776 (cfskill run-3): the early-guard section (record lookup,
 * signed-order binding, idempotency, terminal-status gate) is extracted into
 * `resolveWebhookPreconditions` — identical decisions, identical responses.
 */
async function processWebhookInTransaction(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  obj: PaymobCallbackTransaction,
  merchantOrderId: string,
  isSuccess: boolean,
  isRefunded: boolean,
  isVoided: boolean,
): Promise<Response> {
  const precondition = await resolveWebhookPreconditions(c, tx, obj, merchantOrderId, isSuccess, isRefunded, isVoided);
  if (precondition.earlyResponse) return precondition.earlyResponse;
  const { paymentRecord, isPending } = precondition;
  return applyWebhookStatusTransition(c, tx, obj, merchantOrderId, paymentRecord, { isSuccess, isRefunded, isVoided, isPending });
}

/**
 * ✅ Sonar S3776 (cfskill run-3): the guard chain of processWebhookInTransaction.
 * Returns the payment row + pending flag, or an early response when the event
 * must not mutate anything.
 */
async function resolveWebhookPreconditions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  obj: PaymobCallbackTransaction,
  merchantOrderId: string,
  isSuccess: boolean,
  isRefunded: boolean,
  isVoided: boolean,
): Promise<{ earlyResponse: Response | null; paymentRecord: typeof payments.$inferSelect; isPending: boolean }> {
  // ── Step 2: Find and lock our payment record by transactionId inside transaction ──
  const paymentRows = await tx
    .select()
    .from(payments)
    .where(eq(payments.transactionId, merchantOrderId))
    .limit(1)
    .for("update");

  const paymentRecord = paymentRows[0];

  if (!paymentRecord) {
    logger.warn(`[Paymob Webhook] Payment not found`, { merchantOrderId });
    return { earlyResponse: c.json({ ok: true, message: "Transaction not found" }, 200), paymentRecord: undefined as never, isPending: false };
  }

  // ✅ SECURITY FIX (audit run-3, pay-webhook-unsigned-merchant-order-ref-swap):
  // merchant_order_id is NOT part of the HMAC-signed field list, while
  // obj.order.id IS. A legitimately-signed callback could therefore be replayed
  // with a substituted merchant_order_id to complete a different pending row.
  // Bind the SIGNED envelope identity (order.id) to the stored paymobOrderId
  // before any state mutation. Rows created before paymobOrderId was persisted
  // (or refund callbacks where Paymob re-uses the original order id) are
  // unaffected: the check only fires when both sides are present.
  if (isSignedOrderMismatch(paymentRecord, obj)) {
    logger.warn(`[Paymob Webhook] Signed order.id does not match stored paymobOrderId — rejecting`, {
      merchantOrderId,
      signedOrderId: obj.order?.id,
      storedOrderId: paymentRecord.paymobOrderId,
    });
    return { earlyResponse: c.json({ ok: false, error: "Order mismatch" }, 401), paymentRecord, isPending: false };
  }

  // ✅ SECURITY FIX (audit run-1, fp.paymob-webhook-terminal-guard-blocks-post-
  // failure-success): obj.pending is part of the Paymob callback contract
  // (wallet/kiosk settle as pending first) — a pending event is NOT a terminal
  // outcome and must never write the terminal 'failed' status that the guard
  // below would then use to ignore a later genuine success.
  const isPending = obj.pending === true && !isSuccess && !isRefunded && !isVoided;

  // ── Step 3: Skip if already processed (idempotency) ──
  if (isAlreadyProcessed(paymentRecord, isRefunded, isVoided)) {
    logger.info(`[Paymob Webhook] Payment already completed, skipping`, { merchantOrderId });
    return { earlyResponse: c.json({ ok: true, message: "Already processed" }, 200), paymentRecord, isPending };
  }

  // ✅ SECURITY FIX (audit run-1, paymob-webhook.stale-success-reactivates-
  // refunded-enrollment): refunded/voided states must stay terminal — a success
  // callback for a refunded/voided payment must NOT flip the row back to
  // completed (the money was already returned).
  // ✅ SECURITY FIX (audit run-1, fp.paymob-webhook-terminal-guard-blocks-post-
  // failure-success): 'failed' is no longer treated as order-terminal for
  // success callbacks. A declined/pending transaction previously wrote
  // transaction-level 'failed' into order-level terminal state, so the later
  // GENUINE success for the same merchant_order_id (multi-attempt wallet
  // orders, pending-first settlement) was permanently ignored — a paid
  // customer got no automatic enrollment and no payment-row recovery path
  // (approve/reject are manual-only). A success callback is HMAC-verified and
  // amount-checked by the steps below, so completing a previously failed row
  // is exactly the money path working; refunded/voided remain terminal.
  if (isTerminalStatusBlockingSuccess(paymentRecord, isSuccess, isRefunded, isVoided)) {
    logger.warn(`[Paymob Webhook] Ignoring success callback for terminal-status payment`, {
      merchantOrderId,
      currentStatus: paymentRecord.status,
    });
    return { earlyResponse: c.json({ ok: true, message: "Payment already in terminal state" }, 200), paymentRecord, isPending };
  }

  return { earlyResponse: null, paymentRecord, isPending };
}

/**
 * ✅ Sonar S3776 (cfskill run-3): Step 4-6 of the webhook — amount check,
 * status write, promo reconciliation, enrollment. Identical sequencing to the
 * pre-extraction inline code.
 */
async function applyWebhookStatusTransition(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  obj: PaymobCallbackTransaction,
  merchantOrderId: string,
  paymentRecord: typeof payments.$inferSelect,
  flags: { isSuccess: boolean; isRefunded: boolean; isVoided: boolean; isPending: boolean },
): Promise<Response> {
  const { isSuccess, isRefunded, isVoided, isPending } = flags;

  // ── Step 4: Verify amount matches what we expect ──
  if (isSuccess) {
    const amountMismatch = await verifyWebhookAmount(tx, paymentRecord, obj, merchantOrderId);
    if (amountMismatch) return amountMismatch;
  }

  // ── Step 5: Update payment status ──
  // ✅ SECURITY FIX (audit run-1, fp.paymob-webhook-terminal-guard-blocks-post-
  // failure-success): a pending event keeps the row 'pending' (non-terminal)
  // instead of writing the terminal 'failed' that blocked later success.
  const newStatus = isPending ? "pending" : computeNewPaymentStatus(isSuccess, isRefunded, isVoided);

  await tx
    .update(payments)
    .set({
      status: newStatus,
      // ✅ SECURITY FIX (audit run-3, paymob-refund-preserves-charge-reference):
      // refund/void events carry the REFUND transaction id in obj.id; do not
      // overwrite the original charge reference (forensic integrity). The
      // refund txn id is logged above and stays visible in Paymob's dashboard.
      providerPaymentId:
        (isRefunded || isVoided) && paymentRecord.providerPaymentId
          ? paymentRecord.providerPaymentId
          : String(obj.id),
      paidAt: isSuccess ? new Date() : null,
    })
    .where(eq(payments.transactionId, merchantOrderId));

  logger.info(`[Paymob Webhook] Payment status updated`, { merchantOrderId, newStatus });

  await reconcileSideEffectsAfterTransition(tx, paymentRecord, merchantOrderId, { isSuccess, isRefunded, isVoided, isPending, newStatus });

  // ── Step 6: Create enrollment if payment successful ──
  if (isSuccess && newStatus === "completed") {
    await createEnrollmentIfMissing(tx, paymentRecord);

    // Invalidate caches (outside transaction logic but within handler)
    await invalidateCourseCache();
    await invalidateStatsCache();
    invalidateSitemapCache();
  }

  return c.json({ ok: true, status: newStatus }, 200);
}

/**
 * ✅ Sonar S3776 (cfskill run-3): the refund-revocation + promo-reconciliation
 * side effects of the status transition, extracted verbatim.
 */
async function reconcileSideEffectsAfterTransition(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  paymentRecord: typeof payments.$inferSelect,
  merchantOrderId: string,
  s: { isSuccess: boolean; isRefunded: boolean; isVoided: boolean; isPending: boolean; newStatus: string },
): Promise<void> {
  const { isSuccess, isRefunded, isVoided, isPending, newStatus } = s;

  // ✅ SECURITY FIX (audit run-1): propagate revocation to the enrollment on
  // refund/void. Previously only payments.status changed — the enrollment row
  // kept satisfying the row-existence gate in course-watching.ts forever, so
  // refunded students retained full premium video access indefinitely.
  if (isRefunded || isVoided) {
    await tx
      .update(enrollments)
      .set({ status: "refunded" })
      .where(
        and(
          eq(enrollments.userId, Number(paymentRecord.userId)),
          eq(enrollments.courseId, Number(paymentRecord.courseId)),
        ),
      );
    logger.info(`[Paymob Webhook] Enrollment revoked after refund/void`, { merchantOrderId, newStatus });

    // ✅ SECURITY FIX (audit run-1, payments.promo-quota-burn): release the
    // promo quota this payment consumed — refunds/voids must return the
    // discount to the shared budget.
    // ✅ SECURITY FIX (audit run-3, promo-release-tx-atomic): pass the caller's
    // tx so the release commits (or rolls back) WITH the refund mutation.
    await releasePromoUsageForPayment(Number(paymentRecord.id), Number(paymentRecord.userId), tx);
  }

  // ✅ SECURITY FIX (cfskill audit run-3, U4-PAY-002 promo-quota-burn-on-fail):
  // a terminal FAILED event also releases the quota. Previously only
  // refund/void released — a declined/abandoned checkout burned the user's
  // per-code quota AND the code's global maxUses forever, so enough abandoned
  // attempts could exhaust a campaign for every real customer. The success
  // path re-consumes below when a later event completes the same order;
  // the release is idempotent and passes the webhook tx for atomicity.
  if (!isSuccess && !isPending && !isRefunded && !isVoided) {
    await releasePromoUsageForPayment(Number(paymentRecord.id), Number(paymentRecord.userId), tx);
    logger.info(`[Paymob Webhook] Promo quota released after failed payment`, { merchantOrderId });
  }

  // ✅ SECURITY FIX (cfskill audit run-3, U4-PAY-002): when this success
  // follows an earlier FAILED event on the same order (3DS retry path — the
  // terminal guard above intentionally allows it), the failed-branch release
  // above already returned the promo quota. Re-consume it so a customer who
  // actually PAID with the discount is counted again. Idempotent: a usage
  // row already present (normal intent-time consumption) means no-op.
  if (isSuccess && newStatus === "completed") {
    const promoId = paymentRecord.promoCodeId != null ? Number(paymentRecord.promoCodeId) : null;
    if (Number.isFinite(promoId) && promoId !== null && promoId > 0) {
      await reconsumePromoUsageForPayment(Number(paymentRecord.id), Number(paymentRecord.userId), promoId, tx);
    }
  }
}

const handlePaymobWebhook = async (c: Context) => {
  const contentType = c.req.header("content-type") ?? "";

  // Paymob sends JSON
  if (!contentType.includes("application/json")) {
    logger.warn("[Paymob Webhook] Invalid content-type", { contentType });
    return c.json({ error: "Invalid content type" }, 400);
  }

  let payload: PaymobCallbackPayload;
  try {
    payload = await c.req.json();
  } catch {
    logger.warn("[Paymob Webhook] Failed to parse JSON body");
    return c.json({ error: "Invalid JSON" }, 400);
  }

  // ── Step 1: Verify HMAC signature ──
  // Official Intention-API callbacks carry the HMAC on the URL (?hmac=…);
  // legacy Accept callbacks embedded it in the body — both are accepted.
  const queryHmac = c.req.query("hmac");
  const bodyHmacSource = payload.hmac ? "body" : "missing";
  if (!verifyTransactionCallback(payload, queryHmac, env.PAYMOB_HMAC_SECRET ?? "")) {
    logger.warn("[Paymob Webhook] HMAC verification failed — possible tampering or wrong secret", {
      hmacSource: queryHmac ? "query" : bodyHmacSource,
    });
    return c.json({ error: "Invalid signature" }, 401);
  }

  // verifyTransactionCallback only passes when payload.obj exists — this guard
  // narrows the type for the rest of the handler (TS18048).
  const obj = payload.obj;
  if (!obj) {
    logger.warn("[Paymob Webhook] Callback missing transaction object");
    return c.json({ error: "Missing transaction object" }, 400);
  }

  const merchantOrderId = obj.order?.merchant_order_id;
  const isSuccess = obj.success === true;
  const isRefunded = obj.is_refunded === true;
  const isVoided = obj.is_voided === true;


  if (!merchantOrderId) {
    logger.warn("[Paymob Webhook] Missing merchant_order_id");
    return c.json({ error: "Missing order ID" }, 400);
  }

  logger.info(`[Paymob Webhook] Received`, { txnId: obj.id, orderId: obj.order?.id, success: isSuccess, amount: obj.amount, merchantOrderId });

  try {
    return await db.transaction(async (tx) =>
      processWebhookInTransaction(c, tx, obj, merchantOrderId, isSuccess, isRefunded, isVoided),
    );
  } catch (err) {
    logger.error("[Paymob Webhook] Database error — triggering retry", { error: err instanceof Error ? err.message : String(err) });
    // ⚠️ Return 503 to make Paymob retry later if DB is locked/down
    return c.json({ error: "Service Unavailable", detail: "Database busy" }, 503);
  }
};

// ─── Legacy dashboard-registered callback path ─────────────────────────
//
// The Paymob dashboard has the account-level Transaction Processed /
// Response callbacks registered on /api/webhooks/paymob (set when the
// integrations were created). The mobile-wallet legacy flow relies on those
// account-level URLs, so mount the SAME HMAC-verified handler there.

// Canonical path (/api/paymob/webhook) AND the dashboard-registered legacy
// alias share the SAME handler — verified: forwarding the request between two
// mounted sub-apps silently 404s the forwarded POST, so no internal fetch here.
paymobWebhook.post("/webhook", handlePaymobWebhook);

/** POST /api/webhooks/paymob — processed callback, identical handler. */
const paymobWebhookAlias = new Hono();
paymobWebhookAlias.on("POST", ["/", "/*"], handlePaymobWebhook);

/**
 * GET /api/webhooks/paymob — the browser-side Response Callback. After a
 * (legacy) payment Paymob redirects the customer's browser here with the
 * result as query params. Never trust those params for state — look the
 * payment up by merchant_order_id and send the customer to the same
 * course page the Intention flow uses (?txn=… polls payment.verify).
 */
paymobWebhookAlias.on("GET", ["/", "/*"], async (c) => {
  // ⚠️ Bound calls: `const q = c.req.query; q(...)` detaches `this` and crashes
  // with "Cannot read properties of undefined (reading 'url')" in Hono v4.
  const merchantOrderId = c.req.query("merchant_order_id") || c.req.query("order") || "";
  // Strip trailing slash(es) with a linear scan — an unanchored /\/+$/ regex
  // backtracks super-linearly on adversarial input (Sonar S8786).
  let frontend = env.FRONTEND_URL;
  while (frontend.endsWith("/")) frontend = frontend.slice(0, -1);
  let destination = `${frontend}/dashboard?payment=returned`;
  if (merchantOrderId) {
    try {
      // The legacy Response Callback may carry OUR transaction id
      // (merchant_order_id) or Paymob's order id (`order`) — match either.
      const [row] = await db
        .select({ slug: courses.slug, id: courses.id })
        .from(payments)
        .innerJoin(courses, eq(courses.id, payments.courseId))
        .where(or(eq(payments.transactionId, merchantOrderId), eq(payments.paymobOrderId, merchantOrderId)))
        .limit(1);
      if (row) {
        destination = `${frontend}/courses/${row.slug ?? row.id}?txn=${encodeURIComponent(String(merchantOrderId))}`;
      }
    } catch (err) {
      logger.warn("[Paymob Webhook] GET return lookup failed", { error: String(err) });
    }
  }
  return c.redirect(destination, 302);
});

export { paymobWebhook, paymobWebhookAlias };
