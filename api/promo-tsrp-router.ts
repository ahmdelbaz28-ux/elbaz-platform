import { promoCodes } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ne } from "drizzle-orm";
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
      let status: "scheduled" | "active" | "expired" | "used_up" = "active";

      if (!r.isActive) {
        status = "expired";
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
  // ADMIN: Soft-delete a promo code (set isActive=false)
  // ═══════════════════════════════════════════════
  delete: adminMutation
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      await db
        .update(promoCodes)
        .set({ isActive: false })
        .where(eq(promoCodes.id, input.id));

      return { success: true };
    }),
});
