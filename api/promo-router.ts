import { createHmac, timingSafeEqual } from "node:crypto";
import { payments, promoCodes, promoCodeUsage } from "@db/schema";
import { and, count, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { resolveOptionalUser } from "./context.js";
import { getClientIpFromHono } from "./lib/client-ip.js";
import { env } from "./lib/env.js";
import { rateLimitPerWindow } from "./lib/rate-limiter.js";
import { db } from "./queries/connection.js";

interface PromoSession { userId: number; }
const promoRouter = new Hono<{ Variables: { session: PromoSession | null } }>();

promoRouter.use("*", async (c, next) => {
  // ✅ SECURITY FIX (audit run-1, promo-routes-skip-tokenversion): resolve the
  // session through the SAME pipeline as tRPC (cache -> DB load -> tokenVersion
  // revocation check) instead of a bare verifyToken, so a revoked/hijacked JWT
  // is rejected here exactly like on every authed tRPC procedure.
  const user = await resolveOptionalUser(c.req.raw);
  c.set("session", user ? { userId: user.id } : null);
  await next();
});

const ApplyCodeSchema = z.object({
  code: z.string().min(3).max(50),
  courseId: z.number().positive(),
});

const INTERNAL_APPLY_SCHEMA = z.object({
  code: z.string().min(3).max(50),
  courseId: z.number().positive(),
  userId: z.number().positive(),
  paymentId: z.number().positive().optional(),
});

function verifyPromoHmac(payload: string, signature: string): boolean {
  if (!env.PAYMOB_HMAC_SECRET) return false;
  try {
    const expected = createHmac("sha512", env.PAYMOB_HMAC_SECRET)
      .update(payload)
      .digest("hex");
    return timingSafeEqual(
      Buffer.from(signature, "hex"),
      Buffer.from(expected, "hex")
    );
  } catch {
    return false;
  }
}

/** ✅ SECURITY FIX (audit run-4, fp promo.apply-internal.dead-endpoint-eternal-replay-lane):
 * freshness window for the internal-apply HMAC — mirrors the yt-sync ingest
 * contract (x-sync-ts + 10-min window, api/lib/yt-sync-auth.ts) that this
 * endpoint should have received when the same replay lane was closed there.
 * The signed payload now embeds the timestamp (`...:${ts}`) and the request
 * must carry `x-promo-ts` within ±10 minutes; the legacy timestamp-less lane
 * is retired (hard 401) so a captured (body, signature) tuple is dead within
 * minutes instead of forever. paymentId is folded into the signed payload so
 * an attachment write can no longer be re-aimed at arbitrary payment rows by
 * replaying a signature captured for a different payment. */
export const PROMO_INTERNAL_TS_WINDOW_MS = 10 * 60_000;

function promoInternalFreshnessOk(tsHeader: string | undefined): boolean {
  if (tsHeader === undefined) return false;
  const ts = Number(tsHeader);
  return Number.isFinite(ts) && Math.abs(Date.now() - ts) <= PROMO_INTERNAL_TS_WINDOW_MS;
}

async function applyPromoCodeInternal(params: {
  code: string;
  courseId: number;
  userId: number;
  paymentId?: number;
}, recordUsage = false): Promise<{ success: boolean; discount?: number; message: string }> {
  const now = new Date();

  const [promo] = await db
    .select()
    .from(promoCodes)
    .where(
      and(
        eq(promoCodes.code, params.code),
        eq(promoCodes.isActive, true),
        lte(promoCodes.validFrom, now),
        or(isNull(promoCodes.validUntil), gte(promoCodes.validUntil, now))
      )
    )
    .limit(1);

  if (!promo) {
    return { success: false, message: "كود الخصم غير صالح أو منتهي الصلاحية" };
  }

  if (promo.maxUses && promo.usedCount >= promo.maxUses) {
    return { success: false, message: "تم استخدام هذا الكود بالحد الأقصى المسموح" };
  }

  const [{ userUsage }] = await db
    .select({ userUsage: count() })
    .from(promoCodeUsage)
    .where(
      and(
        eq(promoCodeUsage.promoCodeId, promo.id),
        eq(promoCodeUsage.userId, params.userId)
      )
    );

  if (userUsage >= (promo.maxUsesPerUser ?? 1)) {
    return { success: false, message: "لقد استخدمت هذا الكود من قبل" };
  }

  if (promo.courseIds && !promo.isValidForAllCourses) {
    const allowedIds = promo.courseIds as number[];
    if (!allowedIds.includes(params.courseId)) {
      return { success: false, message: "هذا الكود غير متاح لهذه الدورة" };
    }
  }

  const discountValue = Number.parseFloat(promo.discountValue);

  if (params.paymentId) {
    await db
      .update(payments)
      .set({ promoCodeId: promo.id })
      .where(and(eq(payments.id, params.paymentId), eq(payments.userId, params.userId)));
  }

  // ✅ SECURITY FIX (audit run-1, payments.promo-quota-burn): usage is a shared
  // budget that must correspond to settled value. The /apply and /apply/internal
  // surfaces ran with recordUsage=false by default now — they compute the
  // discount WITHOUT burning quota; the payment flow records usage at intent
  // and RELEASES it on rejection/refund (see releasePromoUsageForPayment).
  if (recordUsage) {
    await db.insert(promoCodeUsage).values({
      promoCodeId: promo.id,
      userId: params.userId,
      paymentId: params.paymentId ?? null,
    });

    await db
      .update(promoCodes)
      .set({ usedCount: sql`${promoCodes.usedCount} + 1` })
      .where(eq(promoCodes.id, promo.id));
  }

  return {
    success: true,
    discount: discountValue,
    message: `تم تطبيق الخصم بنجاح (${discountValue}%)`,
  };
}

promoRouter.post("/apply", async (c) => {
  // ✅ SECURITY FIX (audit run-1, promo.leftmost-xff-quota-key): key the
  // throttle on the trust-ordered client IP (cf-connecting-ip > x-real-ip >
  // rightmost XFF) instead of the client-chosen leftmost XFF entry, which
  // reset the bucket on every request.
  const clientIp = getClientIpFromHono(c);
  try {
    // ✅ SECURITY FIX (audit run-2, fp.promo-validate-rate-cost-vs-window-cap — incomplete-fix variant):
    // the numeric 5 was rateLimit()'s consume() COST against the shared
    // 300-capacity bucket (effective 60 probes/min/IP, 12x intent). The
    // intended 5/window is now the dedicated limiter's BUCKET CAPACITY with
    // cost always 1 — same contract as the fixed /validate site below.
    await rateLimitPerWindow("promo-apply", clientIp, 5, 60);
  } catch {
    return c.json({ error: "طلبات كثيرة جداً، حاول لاحقاً" }, 429);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "بيانات غير صالحة" }, 400);
  }
  const parsed = ApplyCodeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "بيانات غير صالحة" }, 400);
  }

  const session = c.get("session");
  if (!session?.userId) {
    return c.json({ error: "يجب تسجيل الدخول أولاً" }, 401);
  }

  const result = await applyPromoCodeInternal({
    code: parsed.data.code,
    courseId: parsed.data.courseId,
    userId: session.userId,
  });

  return c.json(result, result.success ? 200 : 400);
});

promoRouter.post("/apply/internal", async (c) => {
  const hmacSignature = c.req.header("x-promo-hmac") ?? "";
  // ✅ SECURITY FIX (audit run-4): timestamp header is REQUIRED — the legacy
  // timestamp-less lane replayed forever and is retired exactly like the
  // yt-sync legacy lane was (hard 401, fail-closed).
  const promoTsHeader = c.req.header("x-promo-ts");
  if (!promoInternalFreshnessOk(promoTsHeader)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  let rawBody: string;
  try {
    rawBody = await c.req.text();
  } catch {
    return c.json({ error: "Invalid request body" }, 400);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "Invalid JSON payload" }, 400);
  }

  const parsed = INTERNAL_APPLY_SCHEMA.safeParse(payload);
  if (!parsed.success) {
    return c.json({ error: "Invalid payload" }, 400);
  }

  // ✅ SECURITY FIX (audit run-4): the signature now covers the timestamp AND
  // the optional paymentId — a captured tuple cannot be replayed later, nor
  // re-aimed at a different payment row of the signed user.
  const hmacPayload = `${parsed.data.code}:${parsed.data.userId}:${parsed.data.courseId}:${parsed.data.paymentId ?? ""}:${promoTsHeader?.trim() ?? ""}`;
  if (!verifyPromoHmac(hmacPayload, hmacSignature)) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  // ✅ SECURITY FIX (audit run-1): same trust-ordered IP derivation as /apply.
  const clientIp = getClientIpFromHono(c);
  try {
    // ✅ SECURITY FIX (audit run-2): cap-as-capacity with cost 1 — 20/60s/IP.
    await rateLimitPerWindow("promo-internal", clientIp, 20, 60);
  } catch {
    return c.json({ error: "Rate limited" }, 429);
  }

  const result = await applyPromoCodeInternal(parsed.data);
  return c.json(result, result.success ? 200 : 400);
});

promoRouter.get("/validate/:code", async (c) => {
  const code = c.req.param("code");
  if (!code || code.length < 3) {
    return c.json({ valid: false }, 400);
  }

  const session = c.get("session");
  if (!session?.userId) {
    return c.json({ error: "يجب تسجيل الدخول" }, 401);
  }

  // ✅ SECURITY FIX (audit run-1, promo-validate-validity-oracle): throttle
  // code probing per account+IP — this endpoint was the unthrottled
  // enumeration primitive for the merchant's promo inventory.
  // ✅ SECURITY FIX (audit run-1, promo.leftmost-xff-quota-key): the key uses
  // the trust-ordered client IP, not the client-chosen leftmost XFF entry.
  const probeIp = getClientIpFromHono(c);
  try {
    // ✅ SECURITY FIX (audit run-1, fp.promo-validate-rate-cost-vs-window-cap):
    // the old call passed 1 as rateLimit's consume() COST against the shared
    // 300-capacity bucket — an effective ~300 probes/min. The intended
    // 1-probe-per-60s window is now the limiter's actual BUCKET CAPACITY.
    await rateLimitPerWindow("promo-validate", `${session.userId}:${probeIp}`, 1, 60);
  } catch {
    return c.json({ error: "طلبات كثيرة جداً، حاول لاحقاً" }, 429);
  }

  const now = new Date();

  const [promo] = await db
    .select({
      id: promoCodes.id,
      discountValue: promoCodes.discountValue,
      validUntil: promoCodes.validUntil,
      maxUses: promoCodes.maxUses,
      usedCount: promoCodes.usedCount,
    })
    .from(promoCodes)
    .where(
      and(
        eq(promoCodes.code, code),
        eq(promoCodes.isActive, true),
        lte(promoCodes.validFrom, now),
        or(isNull(promoCodes.validUntil), gte(promoCodes.validUntil, now))
      )
    )
    .limit(1);

  if (!promo) {
    return c.json({ valid: false }, 404);
  }

  // ✅ SECURITY FIX (audit run-1, promo-validate-validity-oracle): the checkout
  // UI consumes only valid/discount — drop the operational inventory data
  // (remainingUses/expiresAt) from the public response.
  return c.json({
    valid: true,
    promoId: promo.id,
    discount: Number.parseFloat(promo.discountValue),
  });
});

export { applyPromoCodeInternal, promoRouter, verifyPromoHmac };


/**
 * ✅ SECURITY FIX (audit run-1, payments.promo-quota-burn): release the promo
 * quota a pending payment consumed, for use on admin rejection and webhook
 * refund/void. Idempotent: the usage row is deleted and the counter clamped
 * at zero, so repeated calls are safe.
 * ✅ SECURITY FIX (audit run-3, promo-release-tx-atomic): an optional executor
 * (the caller's transaction) lets the release commit atomically with the state
 * change it compensates — the webhook refund tx and the admin-reject tx pass
 * their `tx`, so a caller rollback can no longer leave the quota released for
 * a payment row that no longer exists.
 */
type PromoReleaseExecutor = Pick<typeof db, "select" | "delete" | "update" | "insert">;

export async function releasePromoUsageForPayment(
  paymentId: number,
  userId: number,
  executor?: PromoReleaseExecutor,
): Promise<void> {
  const dbx: PromoReleaseExecutor = executor ?? db;
  const rows = await dbx
    .select({ id: promoCodeUsage.id, promoCodeId: promoCodeUsage.promoCodeId })
    .from(promoCodeUsage)
    .where(and(eq(promoCodeUsage.paymentId, paymentId), eq(promoCodeUsage.userId, userId)));
  if (rows.length === 0) return;
  await dbx.delete(promoCodeUsage).where(and(eq(promoCodeUsage.paymentId, paymentId), eq(promoCodeUsage.userId, userId)));
  const counts = new Map<number, number>();
  for (const r of rows) counts.set(r.promoCodeId, (counts.get(r.promoCodeId) ?? 0) + 1);
  // One independent quota decrement per promo code — rows are disjoint, so the
  // updates fan out concurrently (both callers run this inside a transaction).
  await Promise.all(
    Array.from(counts.entries()).map(([promoCodeId, n]) =>
      dbx
        .update(promoCodes)
        .set({ usedCount: sql`GREATEST(${promoCodes.usedCount} - ${n}, 0)` })
        .where(eq(promoCodes.id, promoCodeId)),
    ),
  );
}

/**
 * ✅ SECURITY FIX (cfskill audit run-3, U4-PAY-002): the counterpart of
 * releasePromoUsageForPayment for the 3DS retry path. When a webhook FAILED
 * event releases the quota and a later event completes the SAME order, the
 * customer did pay with the discount — the usage must count again.
 * Idempotent: an existing usage row for this payment (the normal intent-time
 * insert) makes this a no-op, so the regular success path stays unchanged.
 * Best-effort accounting: the usage row is re-inserted and the global counter
 * re-advanced (clamped at zero on the release side already), without a
 * re-check of the caps — refusing to count a PAID discounted purchase would
 * corrupt the books worse than a rare one-unit overshoot on a retried order.
 */
export async function reconsumePromoUsageForPayment(
  paymentId: number,
  userId: number,
  promoCodeId: number,
  executor?: PromoReleaseExecutor,
): Promise<void> {
  const dbx: PromoReleaseExecutor = executor ?? db;
  const existing = await dbx
    .select({ id: promoCodeUsage.id })
    .from(promoCodeUsage)
    .where(and(eq(promoCodeUsage.paymentId, paymentId), eq(promoCodeUsage.userId, userId)))
    .limit(1);
  if (existing.length > 0) return;
  await dbx.insert(promoCodeUsage).values({ promoCodeId, userId, paymentId });
  await dbx
    .update(promoCodes)
    .set({ usedCount: sql`${promoCodes.usedCount} + 1` })
    .where(eq(promoCodes.id, promoCodeId));
}
