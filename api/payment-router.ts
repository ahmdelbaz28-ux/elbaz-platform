import { courses, enrollments, payments, promoCodes, promoCodeUsage } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { invalidateCourseCache, invalidateStatsCache } from "./lib/cache";
import { env } from "./lib/env";
import { logger } from "./lib/logger";
import { getManualPaymentDetails, resolvePaymobRuntimeConfig } from "./lib/payments-config";
import { assertLivePaymobKeyForPaidIntent, MANUAL_PAYMENT_METHODS, resolveManualChannel } from "./lib/payments-core";
import {
  createIntention,
  createLegacyWalletCheckout,
  isPaymobConfigComplete,
  isWalletMethod,
  type PaymobRuntimeConfig,
  summarizePaymobConfig,
} from "./lib/paymob";
import { authedQuery, createRouter, publicQuery } from "./middleware";
import { getDb, withTransaction } from "./queries/connection";

/**
 * Apply a promo code to compute the discount amount, final amount, and applied promo id.
 * Returns null if the promo code is invalid/expired/over-used; otherwise the computed values.
 * ✅ SECURITY FIX (audit run-1): this is the ONLY path that grants a real discount,
 * so it must enforce the SAME controls as the /api/promo apply path — course scoping
 * and per-user usage caps — otherwise any active code can be reused unlimited times
 * per user and applied to any course.
 */
async function applyPromoCode(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  promoCodeId: number,
  amount: string,
  userId: number,
  courseId: number,
): Promise<{ discountAmount: number; finalAmount: string; appliedPromoCodeId: number } | null> {
  // ✅ SECURITY FIX (audit run-1, promo.usage-cap.check-then-act-race): lock
  // the promo row for the duration of the transaction so two concurrent
  // checkouts cannot both pass the maxUses/maxUsesPerUser snapshot checks and
  // both commit. The FOR UPDATE lock serializes cap checks per promo code.
  const [promo] = await tx
    .select()
    .from(promoCodes)
    .where(eq(promoCodes.id, promoCodeId))
    .limit(1)
    .for("update");

  if (!promo?.isActive) return null;
  const now = new Date();
  if (now < promo.validFrom) return null;
  if (promo.validUntil !== null && now > promo.validUntil) return null;
  if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) return null;

  // ✅ Course scoping (previously only enforced on the unused /api/promo path)
  if (!promo.isValidForAllCourses) {
    const scoped = Array.isArray(promo.courseIds) ? promo.courseIds : [];
    if (!scoped.includes(courseId)) return null;
  }

  // ✅ Per-user usage cap (previously only enforced on the unused /api/promo path)
  // ✅ SECURITY FIX (audit run-1, fp.payment-promo-peruser-cap-snapshot-race):
  // this count is now a LOCKING read (FOR UPDATE). Under REPEATABLE READ the
  // transaction's snapshot is fixed by its FIRST read (the course select before
  // the promo-row lock wait), so a plain consistent read here could not see a
  // concurrent checkout's just-committed usage row — two simultaneous checkouts
  // both passed the cap. A locking read always sees the latest committed rows
  // at execution time under ANY isolation level, and it serializes concurrent
  // cap checkers per (promoCodeId, userId). The global-cap FOR UPDATE above is
  // unaffected.
  const maxPerUser = promo.maxUsesPerUser ?? 1;
  const userUsageRows = await tx
    .select({ id: promoCodeUsage.id })
    .from(promoCodeUsage)
    .where(and(eq(promoCodeUsage.promoCodeId, promo.id), eq(promoCodeUsage.userId, userId)))
    .for("update");
  if (userUsageRows.length >= maxPerUser) return null;

  let discountAmount: number;
  if (promo.discountType === "percentage") {
    discountAmount = (Number.parseFloat(amount) * Number.parseFloat(String(promo.discountValue))) / 100;
  } else {
    discountAmount = Number.parseFloat(String(promo.discountValue));
  }
  discountAmount = Math.min(discountAmount, Number.parseFloat(amount));
  const finalAmount = Math.max(Number.parseFloat(amount) - discountAmount, 0).toString();
  return { discountAmount, finalAmount, appliedPromoCodeId: promo.id };
}

/**
 * Handle a free course: enroll immediately (+ bump student count) and write
 * a completed "free" ledger row when the payments table allows it (2026-12-04
 * root cure: a drifted ledger must never block free-course access).
 */
async function enrollInFreeCourse(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  ctx: { user: { id: number } },
  input: { courseId: number; paymentMethod: string; phoneNumber?: string },
  amount: string,
  transactionId: string,
): Promise<{ success: true; transactionId: string; paymentId: number; requiresRedirect: false; message: string }> {
  // ✅ ROOT FIX (2026-12-04, free-enroll-payments-ledger-drift): the FREE
  // ledger row is SECONDARY to the enrollment itself. A drifted/broken
  // payments table (the production incident: a NOT NULL generated
  // idempotencyKey column that only the metadata-less FREE path exposes)
  // must never lock a student out of a FREE course — the enrollment is the
  // product promise, the 0.00 ledger row is bookkeeping. PAID paths keep
  // strict all-or-nothing semantics (money rows are never swallowed); the
  // free-path failure is logged loudly for the operator instead.
  let paymentId = 0;
  try {
    const [payment] = await tx.insert(payments).values({
      userId: ctx.user.id,
      courseId: input.courseId,
      amount,
      currency: "EGP",
      provider: "free",
      // ✅ ROOT FIX (2026-12-04, free-enroll-blocked-by-paymob-guard): canonical
      // method label — whatever the client sends (it used to masquerade as a
      // "wallet" payment) must never make a FREE enrollment look like a gateway
      // transaction in the payments table / dashboard.
      paymentMethod: "free",
      transactionId,
      status: "completed",
      paidAt: new Date(),
      phoneNumber: input.phoneNumber || null,
    });
    paymentId = Number(payment.insertId);
  } catch (ledgerError) {
    // ✅ ROOT CURE (2026-12-04, trpc-cause-chain-visibility): drizzle wraps the
    // driver error two levels deep — log the FULL chain so the exact errno
    // (e.g. "Column 'X' doesn't have a default value") lands in the log stream
    // instead of the generic "Failed query" line.
    const causeChain: string[] = [];
    let cursor: unknown = ledgerError instanceof Error ? ledgerError.cause : undefined;
    for (let depth = 0; depth < 4 && cursor instanceof Error; depth += 1) {
      const code = (cursor as { code?: string }).code;
      causeChain.push(`${code ?? ""} ${cursor.message}`.trim().slice(0, 500));
      cursor = cursor.cause;
    }
    logger.error("[Payments] FREE-enroll ledger write failed — enrollment continues (free access is a product promise)", {
      userId: ctx.user.id,
      courseId: input.courseId,
      transactionId,
      error: ledgerError instanceof Error ? ledgerError.message : String(ledgerError),
      causeChain: causeChain.length > 0 ? causeChain.join(" <== ") : "(none)",
    });
  }

  const [existingEnrollment] = await tx
    .select({ id: enrollments.id, status: enrollments.status })
    .from(enrollments)
    .where(and(eq(enrollments.userId, ctx.user.id), eq(enrollments.courseId, input.courseId)))
    .limit(1);

  // ✅ RE-PURCHASE FIX: the unique index on (userId, courseId) means a
  // refunded/cancelled student re-buying a FREE course must REACTIVATE the
  // existing row — a blind INSERT used to fail the whole transaction.
  if (existingEnrollment) {
    await tx
      .update(enrollments)
      .set({ status: "active", enrolledAt: new Date() })
      .where(eq(enrollments.id, existingEnrollment.id));
  } else {
    await tx.insert(enrollments).values({
      userId: ctx.user.id,
      courseId: input.courseId,
      progress: "0",
      isCompleted: false,
    });

    await tx
      .update(courses)
      .set({ studentCount: sql`${courses.studentCount} + 1` })
      .where(eq(courses.id, input.courseId));
  }

  await invalidateCourseCache();
  await invalidateStatsCache();

  return {
    success: true,
    transactionId,
    paymentId,
    requiresRedirect: false,
    message: "Enrolled successfully!",
  };
}

async function recordPromoUsageTx(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  promoCodeId: number | null,
  userId: number,
  paymentId: number | null,
): Promise<void> {
  if (promoCodeId === null) return;
  await tx.insert(promoCodeUsage).values({
    promoCodeId,
    userId,
    paymentId: paymentId && paymentId > 0 ? paymentId : null,
  });
  await tx
    .update(promoCodes)
    .set({ usedCount: sql`${promoCodes.usedCount} + 1` })
    .where(eq(promoCodes.id, promoCodeId));
}

async function resolveCheckoutAmount(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  userId: number,
  courseId: number,
  baseAmount: string,
  promoCodeId?: number,
): Promise<{ discountAmount: number; finalAmount: string; appliedPromoCodeId: number | null; effectiveIsFree: boolean }> {
  const baseNumeric = Number.parseFloat(baseAmount);
  if (!Number.isFinite(baseNumeric) || baseNumeric <= 0) {
    return { discountAmount: 0, finalAmount: baseAmount, appliedPromoCodeId: null, effectiveIsFree: true };
  }
  if (!promoCodeId) {
    return { discountAmount: 0, finalAmount: baseAmount, appliedPromoCodeId: null, effectiveIsFree: false };
  }
  const promoResult = await applyPromoCode(tx, promoCodeId, baseAmount, userId, courseId);
  if (!promoResult) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "كود الخصم غير صالح أو منتهي الصلاحية" });
  }
  const effectiveNumeric = Number.parseFloat(promoResult.finalAmount);
  return {
    ...promoResult,
    effectiveIsFree: !Number.isFinite(effectiveNumeric) || effectiveNumeric <= 0,
  };
}

function isDuplicateEntryError(err: unknown): boolean {
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && cursor && typeof cursor === "object"; depth += 1) {
    if ((cursor as { code?: string }).code === "ER_DUP_ENTRY") return true;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Look up a payment by the client's idempotency key, scoped to the SAME user
 * (client keys are per-attempt UUIDs; user scoping also makes cross-user key
 * reuse a non-issue). Shared by the serial pre-checks in `create`/`createManual`
 * and by the engine-level replay guard below (audit run-1,
 * payment-router.create.idempotency-check-dead-prefix).
 * S7503: no await in the body — the drizzle query (a QueryPromise) is
 * returned directly; callers keep awaiting it unchanged.
 */
function findIdempotentPayment(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  userId: number,
  idempotencyKey: string,
): Promise<Array<{ id: number; status: string; transactionId: string | null }>> {
  return tx
    .select({ id: payments.id, status: payments.status, transactionId: payments.transactionId })
    .from(payments)
    .where(
      and(
        eq(payments.userId, userId),
        sql`JSON_UNQUOTE(JSON_EXTRACT(${payments.metadata}, '$.idempotencyKey')) = ${idempotencyKey}`,
      ),
    )
    .limit(1);
}

/** Fields of a pending payment insert that differ between the two paths. */
interface PendingPaymentInsert {
  userId: number;
  courseId: number;
  amount: string;
  provider: string;
  paymentMethod: string;
  transactionId: string;
  phoneNumber: string | undefined;
  promoCodeId: number | null;
  discountAmount: number;
  idempotencyKey: string;
  metadata: Record<string, unknown>;
}

/**
 * Insert the pending payment row and survive a CONCURRENT replay: the v16
 * unique index on (userId, idempotencyKey) makes a simultaneous duplicate
 * INSERT fail with ER_DUP_ENTRY — the case the serial pre-check cannot see —
 * and the failed INSERT is statement-rolled-back while the transaction stays
 * usable. A replay returns the existing transaction id so the duplicate gets
 * the exact same `duplicate: true` shape (audit run-2, engine-level replay guard).
 */
async function insertPaymentRecordingReplay(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  values: PendingPaymentInsert,
): Promise<{ kind: "inserted"; insertId: number | bigint } | { kind: "replay"; transactionId: string | null }> {
  try {
    const [payment] = await tx.insert(payments).values({
      userId: values.userId,
      courseId: values.courseId,
      amount: values.amount,
      currency: "EGP",
      provider: values.provider,
      paymentMethod: values.paymentMethod,
      transactionId: values.transactionId,
      status: "pending",
      phoneNumber: values.phoneNumber || null,
      promoCodeId: values.promoCodeId,
      discountAmount: values.discountAmount > 0 ? values.discountAmount.toFixed(2) : null,
      finalAmount: values.discountAmount > 0 ? values.amount : null,
      metadata: values.metadata,
    });
    return { kind: "inserted", insertId: payment.insertId };
  } catch (err) {
    if (isDuplicateEntryError(err)) {
      const [dup] = await findIdempotentPayment(tx, values.userId, values.idempotencyKey);
      return { kind: "replay", transactionId: dup?.transactionId };
    }
    throw err;
  }
}

/** Customer fields Paymob needs for the hosted checkout. */
interface PaymobCustomer {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

/**
 * Call Paymob: cards ride the official Intention API; mobile wallets ride the
 * classic Accept flow (this account's UIG wallet integration is rejected by
 * the Intention API — probed live — and the classic flow renders the hosted
 * wallet page through the dashboard IFRAME). On gateway failure the payment
 * row is marked failed and a PRECONDITION_FAILED (412) rethrows —
 * INTERNAL_SERVER_ERROR would be masked by the errorFormatter, hiding the
 * exact gateway misconfiguration.
 */
async function initiatePaymobCheckout(
  tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
  paymentInsertId: number | bigint,
  args: {
    config: PaymobRuntimeConfig;
    paymentMethod: string;
    amount: string;
    courseLabel: string;
    transactionId: string;
    courseId: number;
    userId: number;
    customer: PaymobCustomer;
    discountAmount: number;
    slug: string | null;
  },
): Promise<{ paymentUrl: string; paymobOrderId: number }> {
  const extras = {
    course_id: args.courseId,
    user_id: args.userId,
    payment_id: Number(paymentInsertId),
    discount: args.discountAmount > 0 ? args.discountAmount.toFixed(2) : null,
  };
  try {
    const result = isWalletMethod(args.paymentMethod)
      ? await createLegacyWalletCheckout(args.config, {
          amount: args.amount,
          itemName: args.courseLabel,
          specialReference: args.transactionId,
          customer: args.customer,
          paymentMethod: args.paymentMethod,
          extras,
        })
      : await createIntention(args.config, {
          amount: args.amount,
          itemName: args.courseLabel,
          specialReference: args.transactionId,
          customer: args.customer,
          paymentMethod: args.paymentMethod,
          extras,
          // Land the customer back on the course page — the frontend reads
          // ?txn=… and polls payment.verify until the webhook settles.
          redirectionUrl: `${env.FRONTEND_URL}/courses/${args.slug ?? args.courseId}?txn=${args.transactionId}`,
        });
    return { paymentUrl: result.checkoutUrl, paymobOrderId: result.paymobOrderId };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    // Paymob API failed — mark payment as failed
    await tx
      .update(payments)
      .set({ status: "failed" })
      .where(eq(payments.id, Number(paymentInsertId)));

    throw new TRPCError({
      // PRECONDITION_FAILED (412) keeps the underlying Paymob detail
      // visible in production — INTERNAL_SERVER_ERROR would be masked by
      // the errorFormatter, hiding the exact gateway misconfiguration.
      code: "PRECONDITION_FAILED",
      message: error.message || "Failed to initiate payment. Please try again.",
    });
  }
}

export const paymentRouter = createRouter({
  /**
   * ✅ FULLY FUNCTIONAL: Create payment and redirect to Paymob
   *
   * Flow:
   * 1. Validate course + user (server checks price, enrollment status)
   * 2. Create payment record in DB (status: "pending")
   * 3. Call Paymob API (auth → order → payment key)
   * 4. Return Paymob payment URL → Frontend redirects user
   * 5. User pays on Paymob → Paymob sends webhook → User gets enrolled
   */
  create: authedQuery
    .input(
      z.object({
        courseId: z.number().int().positive(),
        paymentMethod: z.enum(["visa", "instapay", "vodafone_cash", "wallet", "bank_transfer", "paypal", "kiosk", "cash_collection", "other"]),
        idempotencyKey: z.string().min(8).max(64), // ✅ Client generates UUID per payment attempt
        phoneNumber: z.string().max(20).optional(), // ✅ User's phone (required by Paymob)
        promoCodeId: z.number().int().positive().optional(), // ✅ Promo code for discount
      })
    )
    .mutation(async ({ ctx, input }) => {
      // ✅ PRODUCTION-READINESS (audit 2026-11-30, paymob-test-key-guard): a
      // `egy_sk_test_…` secret key in production used to be silently accepted —
      // checkout minted TEST-mode intents against a LIVE storefront. Fail
      // closed, with an actionable message, before any write happens. Manual
      // transfer methods are untouched (they never call the gateway).
      //
      // ✅ ROOT FIX (2026-12-04, free-enroll-blocked-by-paymob-guard): the old
      // inline guard ran BEFORE the course price was known and treated
      // `wallet` — the method the FREE-enroll button sends — as an electronic
      // intent. With a Paymob TEST key configured in production, clicking
      // "Enroll for Free" on a FREE course threw INTERNAL_SERVER_ERROR, which
      // the errorFormatter masks into the generic "An internal error
      // occurred. Please try again later." users reported. The guard now runs
      // ONLY for PAID electronic intents, AFTER the server fetched the real
      // price (see assertLivePaymobKeyForPaidIntent in payments-core.ts).
      return await withTransaction(async (tx) => {
        // ✅ Server fetches the actual price — never trust client-sent amount
        // Select the course slug too — the Paymob redirect lands back on
        // /courses/{slug}?txn=… where the frontend polls payment.verify.
        const [course] = await tx
          .select({
            id: courses.id,
            slug: courses.slug,
            titleAr: courses.titleAr,
            titleEn: courses.titleEn,
            price: courses.price,
            isPremium: courses.isPremium,
            isPublished: courses.isPublished,
          })
          .from(courses)
          .where(eq(courses.id, input.courseId))
          .limit(1);

        if (!course?.isPublished) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Course not found" });
        }

        // ✅ Server-side price + promo discount evaluation FIRST so inherently
        // free courses and 100%-off promo enrollments stay free and invalid promos fail clearly.
        const amount = course.price;

        // ✅ Idempotency (audit run-1, payment-router.create
        // .idempotency-check-dead-prefix): the old guard looked for a
        // transactionId `IDEM-<key>` that NO writer ever produced, so every
        // replay minted a fresh pending payment + Paymob order. The client key
        // is now persisted in the payments.metadata JSON column and the lookup
        // queries it, scoped to the SAME user (client keys are per-attempt
        // UUIDs; user scoping also makes cross-user key reuse a non-issue).
        const existingPayment = await findIdempotentPayment(tx, ctx.user.id, input.idempotencyKey);

        if (existingPayment.length > 0) {
          return { success: true, transactionId: existingPayment[0].transactionId, duplicate: true };
        }

        // ✅ Check already enrolled — inside transaction to prevent race condition.
        // ✅ RE-PURCHASE FIX: only an ACTIVE enrollment blocks a new purchase.
        // The old raw-existence check permanently locked out refunded/cancelled
        // students (course-watching denied them access, yet re-buying threw
        // CONFLICT "Already enrolled") — an unrecoverable money-path dead end.
        const [currentEnrollment] = await tx
          .select({ id: enrollments.id, status: enrollments.status })
          .from(enrollments)
          .where(and(eq(enrollments.userId, ctx.user.id), eq(enrollments.courseId, input.courseId)))
          .limit(1);

        if (currentEnrollment?.status === "active") {
          throw new TRPCError({ code: "CONFLICT", message: "Already enrolled in this course" });
        }

        const {
          discountAmount,
          finalAmount,
          appliedPromoCodeId,
          effectiveIsFree,
        } = await resolveCheckoutAmount(tx, ctx.user.id, input.courseId, amount, input.promoCodeId);

        const transactionId = effectiveIsFree
          ? `FREE-${nanoid(12)}`
          : `TXN-${nanoid(16)}`;

        // ✅ Free courses (or 100%-off promos): enroll immediately, no Paymob needed
        if (effectiveIsFree) {
          const freeResult = await enrollInFreeCourse(tx, ctx, input, finalAmount, transactionId);
          await recordPromoUsageTx(tx, appliedPromoCodeId, ctx.user.id, freeResult.paymentId);
          return freeResult;
        }

        // ✅ Paymob test-key guard — PAID electronic intents ONLY (2026-12-04
        // root fix): free enrollments (and 100%-off promos) succeed even while
        // the gateway is misconfigured.
        try {
          assertLivePaymobKeyForPaidIntent({
            isFree: false,
            paymentMethod: input.paymentMethod,
            isProduction: env.isProduction,
            secretKey: env.PAYMOB_SECRET_KEY,
          });
        } catch (error) {
          logger.error("[Payments] Refused Paymob intent: TEST secret key configured in production");
          throw error;
        }

        // ✅ PAID COURSES: create a Paymob intention and return the hosted-checkout URL
        // Resolve config (env + dashboard settings) first so a missing piece
        // produces an actionable error instead of a failed Paymob call.
        const paymobConfig = await resolvePaymobRuntimeConfig();
        if (!isPaymobConfigComplete(paymobConfig)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Payment gateway is not fully configured. Missing: ${summarizePaymobConfig(paymobConfig).join("; ")}`,
          });
        }

        // Create payment record with "pending" status — the idempotency key
        // is persisted (see the audit run-1 note above) so the replay lookup
        // can actually find it.
        // ✅ AUDIT RUN-2 FIX (engine-level replay guard): the v16 unique index
        // on (userId, idempotencyKey) makes a CONCURRENT replay fail here with
        // ER_DUP_ENTRY — the case the serial lookup above cannot see. The
        // duplicate gets the exact same `duplicate: true` shape; the failed
        // INSERT is statement-rolled-back, the transaction stays usable.
        const paymentOutcome = await insertPaymentRecordingReplay(tx, {
          userId: ctx.user.id,
          courseId: input.courseId,
          amount: finalAmount,
          provider: "paymob",
          paymentMethod: input.paymentMethod,
          transactionId,
          phoneNumber: input.phoneNumber,
          promoCodeId: appliedPromoCodeId,
          discountAmount,
          idempotencyKey: input.idempotencyKey,
          metadata: { idempotencyKey: input.idempotencyKey },
        });
        if (paymentOutcome.kind === "replay") {
          return { success: true, transactionId: paymentOutcome.transactionId, duplicate: true };
        }
        const paymentInsertId = paymentOutcome.insertId;

        // ✅ SECURITY FIX (audit run-1): record promo usage and advance the
        // global counter in the SAME transaction as the discounted payment.
        // Previously the purchase path never wrote promoCodeUsage nor bumped
        // usedCount, so both caps could never trip.
        await recordPromoUsageTx(tx, appliedPromoCodeId, ctx.user.id, Number(paymentInsertId));

        // Call Paymob: cards ride the official Intention API; mobile wallets ride
        // the classic Accept flow (this account's UIG wallet integration is
        // rejected by the Intention API — probed live — and the classic flow
        // renders the hosted wallet page through the dashboard IFRAME).
        const courseLabel = course.titleAr || course.titleEn || `Course #${input.courseId}`;
        const paymobCustomer = {
          firstName: (ctx.user.name || ctx.user.username || "Customer").split(" ")[0],
          lastName: (ctx.user.name || ctx.user.username || "Customer").split(" ").slice(1).join(" ") || "Customer",
          email: ctx.user.email || "",
          phone: input.phoneNumber || "",
        };
        const paymobResult = await initiatePaymobCheckout(tx, paymentInsertId, {
          config: paymobConfig,
          paymentMethod: input.paymentMethod,
          amount: finalAmount,
          courseLabel,
          transactionId,
          courseId: input.courseId,
          userId: ctx.user.id,
          customer: paymobCustomer,
          discountAmount,
          slug: course.slug,
        });

        // Store Paymob order ID in our payment record
        await tx
          .update(payments)
          .set({
            paymobOrderId: String(paymobResult.paymobOrderId),
          })
          .where(eq(payments.id, Number(paymentInsertId)));

        return {
          success: true,
          transactionId,
          paymentId: Number(paymentInsertId),
          paymentUrl: paymobResult.paymentUrl, // ✅ Frontend will redirect to this URL
          requiresRedirect: true,
          message: "Redirecting to payment gateway...",
        };
      });
    }),

  /**
   * Get payment history for the authenticated user
   */
  history: authedQuery.query(({ ctx }) => {
    const db = getDb();
    return db
      .select({
        id: payments.id,
        courseId: payments.courseId,
        amount: payments.amount,
        currency: payments.currency,
        paymentMethod: payments.paymentMethod,
        transactionId: payments.transactionId,
        status: payments.status,
        createdAt: payments.createdAt,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .where(eq(payments.userId, ctx.user.id))
      .orderBy(desc(payments.createdAt));
  }),

  /**
   * Verify payment status — used by frontend to poll after user returns from Paymob
   */
  verify: authedQuery
    .input(z.object({ transactionId: z.string() }))
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const [payment] = await db
        .select({
          id: payments.id,
          courseId: payments.courseId,
          amount: payments.amount,
          currency: payments.currency,
          paymentMethod: payments.paymentMethod,
          transactionId: payments.transactionId,
          status: payments.status,
          createdAt: payments.createdAt,
          paidAt: payments.paidAt,
        })
        .from(payments)
        .where(and(
          eq(payments.transactionId, input.transactionId),
          eq(payments.userId, ctx.user.id), // ✅ User can only verify their own transactions
        ))
        .limit(1);
      return payment || null;
  }),

  /**
   * Paymob configuration status — drives the frontend "electronic payment"
   * visibility AND gives the admin dashboard an actionable missing-items list.
   * Env-only values (secret key, HMAC) can't be displayed; everything else is
   * either resolved or listed as missing with its exact source.
   */
  isConfigured: publicQuery.query(async ({ ctx }) => {
    const cfg = await resolvePaymobRuntimeConfig();
    const missing = summarizePaymobConfig(cfg);
    const keyMode = cfg.secretKey ? "live" : "unset";
    const mode = cfg.secretKey.includes("_test_") || cfg.secretKey.includes("_sk_test")
      ? "test"
      : keyMode;
    // ✅ PRODUCTION-READINESS (audit 2026-11-30, payments-status-leak): the
    // gateway mode and the missing-item names are operational intel for an
    // anonymous caller (which credentials are absent, whether the storefront
    // runs on test keys). The public surface now returns ONLY what the
    // payment modal needs — `configured` + per-method availability; the
    // admin dashboard (the only mode/missing consumer) still gets the full
    // diagnostics when the caller is an authenticated admin.
    const isAdminViewer = ctx.user?.role === "admin";
    return {
      configured: missing.length === 0,
      mode: isAdminViewer ? mode : undefined,
      missing: isAdminViewer ? missing : undefined,
      // Per-method availability — the frontend hides dead options so a
      // customer can never select a method that would 412/404 at the gateway.
      // Wallet needs BOTH the integration ID and the legacy checkout IFRAME.
      methods: {
        card: cfg.cardIntegrationId !== null,
        wallet: cfg.walletIntegrationId !== null && cfg.walletIframeId !== null,
      },
    };
  }),

  /**
   * Manual payment details (Vodafone Cash number / InstaPay handle / bank
   * account) — admin-editable via siteSettings section "payments".
   * Public because the payment modal needs to show transfer instructions.
   */
  manualDetails: publicQuery.query(async () => {
    return await getManualPaymentDetails();
  }),

  /**
   * Manual (offline) payment — for methods completed outside the platform:
   * vodafone_cash / instapay / bank_transfer.
   *
   * Flow:
   * 1. Admin fills the transfer details in the dashboard (siteSettings "payments")
   * 2. User transfers money using those details, then submits this mutation
   *    with their phone + optional transfer reference
   * 3. Payment row created with status "pending", provider "manual"
   * 4. Admin approves (admin.approveManual) → enrollment granted, or
   *    rejects (admin.rejectManual) → payment marked failed
   *
   * Same server-side guarantees as `create`: real price from DB, promo caps,
   * idempotency key, already-enrolled guard, free-course instant enrollment.
   */
  createManual: authedQuery
    .input(
      z.object({
        courseId: z.number().int().positive(),
        paymentMethod: z.enum(MANUAL_PAYMENT_METHODS),
        idempotencyKey: z.string().min(8).max(64),
        phoneNumber: z.string().max(20).optional(),
        reference: z.string().max(255).optional(), // transfer/wallet reference number
        promoCodeId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      return await withTransaction(async (tx) => {
        const [course] = await tx
          .select({
            id: courses.id,
            price: courses.price,
            isPremium: courses.isPremium,
            isPublished: courses.isPublished,
          })
          .from(courses)
          .where(eq(courses.id, input.courseId))
          .limit(1);

        if (!course?.isPublished) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Course not found" });
        }

        // Manual channels must be configured by the admin before accepting
        // (resolveManualChannel returns null when disabled or channel empty)
        const details = await getManualPaymentDetails();
        const channelValue = resolveManualChannel(details, input.paymentMethod);
        if (!channelValue) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Selected manual payment channel is not available.",
          });
        }

        // ✅ Idempotency: same persisted-key pattern as the Paymob path
        // (audit run-1 fix — see payment.create).
        const existingPayment = await findIdempotentPayment(tx, ctx.user.id, input.idempotencyKey);
        if (existingPayment.length > 0) {
          return { success: true, transactionId: existingPayment[0].transactionId, duplicate: true };
        }

        // ✅ Already enrolled guard (inside transaction like `create`).
        // ✅ RE-PURCHASE FIX: only an ACTIVE enrollment blocks — refunded /
        // cancelled students may apply again (admin re-approval reactivates).
        const [currentEnrollment] = await tx
          .select({ id: enrollments.id, status: enrollments.status })
          .from(enrollments)
          .where(and(eq(enrollments.userId, ctx.user.id), eq(enrollments.courseId, input.courseId)))
          .limit(1);
        if (currentEnrollment?.status === "active") {
          throw new TRPCError({ code: "CONFLICT", message: "Already enrolled in this course" });
        }

        const amount = course.price;

        // ✅ Server-side promo calculation (identical to the Paymob path)
        const {
          discountAmount,
          finalAmount,
          appliedPromoCodeId,
          effectiveIsFree,
        } = await resolveCheckoutAmount(tx, ctx.user.id, input.courseId, amount, input.promoCodeId);

        const transactionId = effectiveIsFree
          ? `FREE-${nanoid(12)}`
          : `MANUAL-${nanoid(16)}`;

        // ✅ Free courses (or 100%-off promos): enroll immediately (no admin approval needed)
        if (effectiveIsFree) {
          const freeResult = await enrollInFreeCourse(tx, ctx, input, finalAmount, transactionId);
          await recordPromoUsageTx(tx, appliedPromoCodeId, ctx.user.id, freeResult.paymentId);
          return freeResult;
        }

        // ✅ Paid course → pending manual payment awaiting admin approval
        // ✅ AUDIT RUN-2 FIX: same engine-level replay guard as `create` —
        // ER_DUP_ENTRY from the v16 unique index returns duplicate:true.
        const paymentOutcome = await insertPaymentRecordingReplay(tx, {
          userId: ctx.user.id,
          courseId: input.courseId,
          amount: finalAmount,
          provider: "manual",
          paymentMethod: input.paymentMethod,
          transactionId,
          phoneNumber: input.phoneNumber,
          promoCodeId: appliedPromoCodeId,
          discountAmount,
          idempotencyKey: input.idempotencyKey,
          metadata: { reference: input.reference?.trim() || null, idempotencyKey: input.idempotencyKey },
        });
        if (paymentOutcome.kind === "replay") {
          return { success: true, transactionId: paymentOutcome.transactionId, duplicate: true };
        }
        const paymentInsertId = paymentOutcome.insertId;

        await recordPromoUsageTx(tx, appliedPromoCodeId, ctx.user.id, Number(paymentInsertId));

        return {
          success: true,
          transactionId,
          paymentId: Number(paymentInsertId),
          requiresAdminApproval: true,
          message: "Payment submitted — awaiting admin confirmation.",
        };
      });
    }),
});
