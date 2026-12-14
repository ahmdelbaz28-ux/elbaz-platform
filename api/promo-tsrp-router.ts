import { payments, promoCodeUsage, promoCodes } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { adminMutation, adminQuery, createRouter } from "./middleware";
import { getDb } from "./queries/connection";

function parsePromoDateOrThrow(raw: string, message: string): Date {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new TRPCError({ code: "BAD_REQUEST", message });
  }
  return parsed;
}

interface PromoUpdateInput {
  id: number;
  code?: string;
  discount?: number;
  type?: "percentage" | "fixed";
  maxUses?: number;
  expiresAt?: string;
  validFrom?: string;
  isActive?: boolean;
}

async function buildPromoUpdateData(
  db: ReturnType<typeof getDb>,
  input: PromoUpdateInput,
): Promise<Record<string, unknown>> {
  const updateData: Record<string, unknown> = {};
  if (input.code !== undefined) {
    const normalizedCode = input.code.trim().toUpperCase();
    const duplicate = await db
      .select({ id: promoCodes.id })
      .from(promoCodes)
      .where(and(eq(promoCodes.code, normalizedCode), ne(promoCodes.id, input.id)))
      .limit(1);
    if (duplicate.length > 0) {
      throw new TRPCError({ code: "CONFLICT", message: "Promo code already exists" });
    }
    updateData.code = normalizedCode;
  }
  if (input.type !== undefined) updateData.discountType = input.type;
  if (input.discount !== undefined) updateData.discountValue = String(input.discount);
  if (input.maxUses !== undefined) updateData.maxUses = input.maxUses;
  if (input.isActive !== undefined) updateData.isActive = input.isActive;
  if (input.validFrom !== undefined) {
    updateData.validFrom = parsePromoDateOrThrow(input.validFrom, "Invalid validFrom date");
  }
  if (input.expiresAt !== undefined) {
    updateData.validUntil = input.expiresAt
      ? parsePromoDateOrThrow(input.expiresAt, "Invalid expiration date")
      : null;
  }
  return updateData;
}

/**
 * PRODUCTION-AUDIT FIX (2026-12-14, promo.hard-delete-erases-payment-attribution):
 * /apply can attach a promo to a payment WITHOUT recording usage — the
 * recordUsage=false lane computes the discount and the payment flow books the
 * usage later at intent (released on rejection/refund, see
 * releasePromoUsageForPayment). Such a payment keeps `payments.promoCodeId`
 * pointing at the code while promoCodeUsage has ZERO rows, so a usage-only
 * hard-delete decision silently SET NULLs the attribution on those payment
 * rows (FK contract) and erases the discount trail. The delete decision must
 * count payment references too: ANY reference means deactivate, never
 * hard-delete. Exported pure-of-env so the guard contract stays executed.
 */
export async function countPromoReferences(
  db: ReturnType<typeof getDb>,
  promoId: number,
): Promise<{ usageRows: number; paymentRefs: number }> {
  const [{ usageRows }] = await db
    .select({ usageRows: count() })
    .from(promoCodeUsage)
    .where(eq(promoCodeUsage.promoCodeId, promoId));

  const [{ paymentRefs }] = await db
    .select({ paymentRefs: count() })
    .from(payments)
    .where(eq(payments.promoCodeId, promoId));

  return { usageRows, paymentRefs };
}

export const promoRouter = createRouter({
  // ═══════════════════════════════════════════════
  // ADMIN: List all promo codes with computed status
  // ═══════════════════════════════════════════════
  list: adminQuery.query(async () => {
    const db = getDb();
    const rows = await db
      .select()
      .from(promoCodes)
      .orderBy(desc(promoCodes.createdAt));

    const now = new Date();

    return rows.map((r) => {
      let status: "scheduled" | "active" | "expired" | "used_up" | "inactive" = "active";

      if (!r.isActive) {
        // ✅ FIX (owner report 2026-12-14, promo-delete-stays-in-list): a
        // deactivated code used to surface as "expired", which made admins
        // believe the delete button never worked. Deactivation and date
        // expiry are different states and must be displayed differently.
        status = "inactive";
      } else if (r.validFrom && r.validFrom > now) {
        status = "scheduled";
      } else if (r.validUntil && r.validUntil < now) {
        status = "expired";
      } else if (r.maxUses !== null && r.usedCount >= r.maxUses) {
        status = "used_up";
      }

      const validUntilStr = r.validUntil ? String(r.validUntil) : "";
      return {
        id: String(r.id),
        code: r.code,
        discount: Number(r.discountValue),
        type: r.discountType as "percentage" | "fixed",
        maxUses: r.maxUses ?? 0,
        usedCount: r.usedCount ?? 0,
        status,
        isActive: Boolean(r.isActive),
        validFrom: r.validFrom instanceof Date ? r.validFrom.toISOString() : String(r.validFrom ?? ""),
        validUntil: r.validUntil instanceof Date ? r.validUntil.toISOString() : validUntilStr,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
      };
    });
  }),

  // ═══════════════════════════════════════════════
  // ADMIN: Create a promo code
  // ═══════════════════════════════════════════════
  create: adminMutation
    .input(
      z.object({
        code: z.string().min(2).max(50),
        discount: z.number().positive(),
        type: z.enum(["percentage", "fixed"]),
        maxUses: z.number().int().positive(),
        expiresAt: z.string().optional(),
        validFrom: z.string().optional(),
      }).refine((v) => v.type !== "percentage" || v.discount <= 100, {
        message: "Percentage discount cannot exceed 100%",
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (!ctx.user?.id) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }

      const db = getDb();
      const normalizedCode = input.code.trim().toUpperCase();

      // Check for duplicate code (using canonical uppercase code)
      const existing = await db
        .select({ id: promoCodes.id })
        .from(promoCodes)
        .where(eq(promoCodes.code, normalizedCode))
        .limit(1);

      if (existing.length > 0) {
        throw new TRPCError({ code: "CONFLICT", message: "Promo code already exists" });
      }

      const validFrom = input.validFrom ? new Date(input.validFrom) : new Date();
      if (Number.isNaN(validFrom.getTime())) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid validFrom date" });
      }
      const validUntil = input.expiresAt ? new Date(input.expiresAt) : null;
      if (validUntil !== null && Number.isNaN(validUntil.getTime())) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid expiration date" });
      }

      await db.insert(promoCodes).values({
        code: normalizedCode,
        discountType: input.type,
        discountValue: String(input.discount),
        maxUses: input.maxUses,
        validFrom,
        validUntil,
        createdBy: ctx.user.id,
        isActive: true,
      });

      return { success: true };
    }),

  // ═══════════════════════════════════════════════
  // ADMIN: Update a promo code
  // ═══════════════════════════════════════════════
  update: adminMutation
    .input(
      z.object({
        id: z.number(),
        code: z.string().min(2).max(50).optional(),
        discount: z.number().positive().optional(),
        type: z.enum(["percentage", "fixed"]).optional(),
        maxUses: z.number().int().positive().optional(),
        expiresAt: z.string().optional(),
        validFrom: z.string().optional(),
        isActive: z.boolean().optional(),
      }).refine((v) => v.type !== "percentage" || v.discount === undefined || v.discount <= 100, {
        message: "Percentage discount cannot exceed 100%",
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDb();
      const [current] = await db
        .select({
          id: promoCodes.id,
          discountType: promoCodes.discountType,
          discountValue: promoCodes.discountValue,
        })
        .from(promoCodes)
        .where(eq(promoCodes.id, input.id))
        .limit(1);
      if (!current) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Promo code not found" });
      }

      const effectiveType = input.type ?? current.discountType;
      const effectiveDiscount = input.discount ?? Number(current.discountValue);
      if (effectiveType === "percentage" && effectiveDiscount > 100) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Percentage discount cannot exceed 100%" });
      }

      // Build dynamic update object cleanly (extracted helper for S3776)
      const updateData = await buildPromoUpdateData(db, input);

      if (Object.keys(updateData).length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No fields to update" });
      }

      await db
        .update(promoCodes)
        .set(updateData)
        .where(eq(promoCodes.id, input.id));

      return { success: true };
    }),

  // ═══════════════════════════════════════════════
  // ADMIN: Delete a promo code
  // ✅ FIX (owner report 2026-12-14, promo-delete-stays-in-list):
  //   1. The list endpoint serializes `id` as a string while this schema
  //      demanded z.number() — every admin delete click failed input
  //      validation, so NOTHING was ever deleted. Input now coerces.
  //   2. The old handler was a pure soft-delete, so even a "successful"
  //      delete kept the row visible forever. Now: a code with no recorded
  //      usage is hard-deleted (the row disappears, matching the button's
  //      promise); a code with usage history is deactivated instead so the
  //      accounting trail (promoCodeUsage / payments.promoCodeId) stays
  //      intact. The response tells the UI which path was taken.
  // ✅ PRODUCTION-AUDIT FIX (2026-12-14, promo.hard-delete-erases-payment-attribution):
  //   "No usage" is now measured as usageRows + paymentRefs: /apply can
  //   attach the promo to a payment with recordUsage=false (zero usage rows,
  //   usedCount untouched), so the old usage-only guard could hard-delete a
  //   code that live payments still reference — silently SET NULL-ing the
  //   discount attribution through the FK. Any payment reference now takes
  //   the deactivate path exactly like recorded usage does.
  delete: adminMutation
    .input(z.object({ id: z.coerce.number().int().positive() }))
    .mutation(async ({ input }) => {
      const db = getDb();

      const [current] = await db
        .select({ id: promoCodes.id, usedCount: promoCodes.usedCount })
        .from(promoCodes)
        .where(eq(promoCodes.id, input.id))
        .limit(1);
      if (!current) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Promo code not found" });
      }

      const { usageRows, paymentRefs } = await countPromoReferences(db, input.id);

      if (usageRows === 0 && paymentRefs === 0 && (current.usedCount ?? 0) === 0) {
        // Truly unused — safe to hard-delete. FK contract: promoCodeUsage
        // cascades (no rows anyway), payments.promoCodeId SET NULLs (no
        // referencing rows — paymentRefs===0 proves it).
        await db.delete(promoCodes).where(eq(promoCodes.id, input.id));
        return { success: true, deleted: true, deactivated: false };
      }

      // Has usage history — preserve the audit trail, deactivate instead.
      await db
        .update(promoCodes)
        .set({ isActive: false })
        .where(eq(promoCodes.id, input.id));
      return { success: true, deleted: false, deactivated: true };
    }),
});
