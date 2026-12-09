import { promotions, siteSettings, themes } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { evictAllUserAuthCache } from "./context";
import { CACHE_TTL, cacheKeys, getCache, invalidateSettingsCache } from "./lib/cache";
import { APPROVAL_GATE_SECTION } from "./lib/approval-gate-config";
import { adminMutation, adminQuery, createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";

// ✅ SECURITY FIX (audit run-2, api/settings-router.ts:publicQuery:getAll+getSection:backupHash-disclosure):
// siteSettings stores BOTH public CMS content and secret/internal state
// (adminRecovery.backupHash — the ADMIN_RECOVERY lever parks the admin's
// bcrypt-12 verifier here during a claim window; youtubeSync/youtubeWatch
// internal state). The two public reads had no section partition: one
// anonymous GET returned every row. Deny-by-default allowlist — the exact
// sections the public frontend + Admin CMS editor fetch (verified consumer
// census: useContactSettings.ts:38, Admin.tsx CMS_SECTIONS).
// Everything else (adminRecovery, youtubeSync, youtubeWatch, future secrets)
// stays server-side. adminQuery reads remain available for admin tooling.
// ✅ 2026-12-03: "subscribeGate" dropped from the allowlist — the gate was
// removed; the legacy rows (if any) stay server-side, unread.
const PUBLIC_SETTINGS_SECTIONS = new Set([
  "contact", "payments",
  "hero", "features", "instructor", "footer", "cta",
]);

export const settingsRouter = createRouter({
  // ═══════════════════════════════════════════════
  // PUBLIC: Get all settings (for frontend rendering)
  // ═══════════════════════════════════════════════
  getAll: publicQuery.query(async () => {
    const db = getDb();
    const settings = await db.select().from(siteSettings).orderBy(siteSettings.section, siteSettings.sortOrder);
    // Convert to nested object: { hero: { titleEn: "...", ... }, features: { ... } }
    // ✅ SECURITY FIX (audit run-2): only allowlisted sections are ever served.
    const result: Record<string, Record<string, string>> = {};
    for (const s of settings) {
      if (!PUBLIC_SETTINGS_SECTIONS.has(s.section)) continue; // never serve secret/internal sections
      if (!result[s.section]) result[s.section] = {};
      result[s.section][s.key] = s.value;
    }
    return result;
  }),

  // Get settings for a specific section
  // ✅ SECURITY FIX (audit run-2): deny-by-default section allowlist.
  // The refine runs in tRPC v11's input parser BEFORE the resolver — so a
  // non-public section (adminRecovery incl. backupHash, youtubeSync,
  // youtubeWatch) is rejected before the cache lookup can ever serve a
  // cached pre-fix value.
  getSection: publicQuery
    .input(
      z.object({ section: z.string() }).refine(
        (v) => PUBLIC_SETTINGS_SECTIONS.has(v.section),
        { message: "Section not found" },
      ),
    )
    .query(async ({ input }) => {
      const cache = getCache();
      const cacheKey = cacheKeys.settingsSection(input.section);
      const cached = await cache.get<Record<string, string>>(cacheKey);
      if (cached) return cached;

      const db = getDb();
      const settings = await db
        .select()
        .from(siteSettings)
        .where(eq(siteSettings.section, input.section))
        .orderBy(siteSettings.sortOrder);
      const result: Record<string, string> = {};
      for (const s of settings) {
        result[s.key] = s.value;
      }
      await cache.set(cacheKey, result, CACHE_TTL.SETTINGS_SECTION);
      return result;
    }),

  // ═══════════════════════════════════════════════
  // ADMIN: Update/Create a setting
  // ═══════════════════════════════════════════════
  upsert: adminMutation
    .input(z.object({
      section: z.string().min(1).max(100),
      key: z.string().min(1).max(255),
      // ✅ SECURITY FIX (audit run-3, settings-upsert-bounded): the column is
      // TEXT (64KB) — an oversize value previously surfaced as a raw DB 500.
      // Bound the input to fit the column with headroom.
      value: z.string().max(60000),
      type: z.enum(["text", "richtext", "image", "url", "color", "number", "json"]).default("text"),
      sortOrder: z.number().int().default(0),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      // Single UPSERT query instead of SELECT + INSERT/UPDATE
      await db.execute(
        sql`INSERT INTO siteSettings (\`section\`, \`key\`, \`value\`, \`type\`, \`sortOrder\`)
         VALUES (${input.section}, ${input.key}, ${input.value}, ${input.type}, ${input.sortOrder})
         ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`), \`type\` = VALUES(\`type\`)`
      );
      await invalidateSettingsCache();
      // ✅ SECURITY FIX (audit run-4, hardening U1-H3): the generic settings
      // writer must honor the same revocation-latency contract as the dedicated
      // admin.setApprovalGate (admin-users.ts) — flipping the approval gate
      // through this path used to leave cached sessions (30s user-cache TTL)
      // serving the previous gate verdict (e.g. a pending account cleared for
      // <=30s after the gate is switched back ON).
      if (input.section === APPROVAL_GATE_SECTION) {
        evictAllUserAuthCache();
      }
      return { success: true };
    }),

  // Bulk update settings for a section
  bulkUpsert: adminMutation
    .input(z.object({
      section: z.string().min(1).max(100),
      // ✅ SECURITY FIX (audit run-3, settings-upsert-bounded): bound the bulk
      // fan-out (previously an unbounded array via Promise.all) and the value
      // size, and run the writes SEQUENTIALLY so a large batch cannot pin the
      // 10-connection pool.
      settings: z.array(z.object({
        key: z.string().min(1).max(255),
        value: z.string().max(60000),
        type: z.enum(["text", "richtext", "image", "url", "color", "number", "json"]).default("text"),
        sortOrder: z.number().int().default(0),
      })).max(50),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      // One query per setting with INSERT ... ON DUPLICATE KEY UPDATE —
      // executed sequentially (bounded by the .max(50) array cap above).
      for (const s of input.settings) {
        // NOSONAR: intentional sequential/throttled processing — the writes run
        // one-by-one BY DESIGN (audit run-3: a large batch must not pin the
        // 10-connection pool), so Promise.all would reintroduce the fixed risk.
        await db.execute( // NOSONAR: intentional sequential/throttled processing
          sql`INSERT INTO siteSettings (\`section\`, \`key\`, \`value\`, \`type\`, \`sortOrder\`)
           VALUES (${input.section}, ${s.key}, ${s.value}, ${s.type}, ${s.sortOrder})
           ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`), \`type\` = VALUES(\`type\`)`
        );
      }
      await invalidateSettingsCache();
      // ✅ SECURITY FIX (audit run-4, hardening U1-H3): same approvalGate
      // revocation-latency contract as the single upsert above.
      if (input.section === APPROVAL_GATE_SECTION) {
        evictAllUserAuthCache();
      }
      return { success: true };
    }),

  // ═══════════════════════════════════════════════
  // THEMES
  // ═══════════════════════════════════════════════

  // Get all themes
  listThemes: adminQuery.query(() => {
    const db = getDb();
    return db.select().from(themes).orderBy(desc(themes.createdAt));
  }),

  // Get active theme (public — for frontend CSS variables)
  getActiveTheme: publicQuery.query(async () => {
    const db = getDb();
    const [theme] = await db.select().from(themes).where(eq(themes.isActive, true)).limit(1);
    return theme || null;
  }),

  // Seed default themes (including Detego)
  seedThemes: adminMutation.mutation(async () => {
    const db = getDb();
    const [existing] = await db.select({ id: themes.id }).from(themes).limit(1);
    if (existing) return { success: true, message: "Themes already exist" };

    await db.insert(themes).values([
      {
        name: "Elbaz Dark (Default)",
        slug: "elbaz-dark",
        primaryColor: "#06b6d4",
        secondaryColor: "#0891b2",
        accentColor: "#f59e0b",
        bgColor: "#0a0e17",
        cardBgColor: "#111827",
        textColor: "#f0f4f8",
        mutedTextColor: "#94a3b8",
        borderColor: "#1f2d44",
        isActive: true,
      },
      {
        name: "Detego Professional",
        slug: "detego",
        primaryColor: "#0ea5e9", // Clean blue
        secondaryColor: "#3b82f6",
        accentColor: "#f59e0b",
        bgColor: "#0f172a", // Very dark slate (modern engineering apps)
        cardBgColor: "#1e293b",
        textColor: "#f8fafc",
        mutedTextColor: "#94a3b8",
        borderColor: "#334155",
        isActive: false,
      }
    ]);
    await invalidateSettingsCache();
    return { success: true };
  }),

  // Create theme
  createTheme: adminMutation
    .input(z.object({
      name: z.string().min(1).max(100),
      slug: z.string().min(1).max(100),
      primaryColor: z.string().default("#06b6d4"),
      secondaryColor: z.string().default("#0891b2"),
      accentColor: z.string().default("#f59e0b"),
      bgColor: z.string().default("#0a0e17"),
      cardBgColor: z.string().default("#111827"),
      textColor: z.string().default("#f0f4f8"),
      mutedTextColor: z.string().default("#94a3b8"),
      borderColor: z.string().default("#1f2d44"),
      fontFamily: z.string().default("Inter, sans-serif"),
      headingFontFamily: z.string().default("Inter, sans-serif"),
      borderRadius: z.string().default("12px"),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const [theme] = await db.insert(themes).values(input);
      await invalidateSettingsCache();
      return { success: true, id: Number(theme.insertId) };
    }),

  // Activate a theme (deactivates all others — transactional for atomicity)
  activateTheme: adminMutation
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const { withTransaction } = await import("./queries/connection");
      await withTransaction(async (tx) => {
        const [theme] = await tx.select({ id: themes.id }).from(themes).where(eq(themes.id, input.id)).limit(1);
        if (!theme) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Theme not found" });
        }
        await tx.update(themes).set({ isActive: false });
        await tx.update(themes).set({ isActive: true, updatedAt: new Date() }).where(eq(themes.id, input.id));
      });
      await invalidateSettingsCache();
      return { success: true };
    }),

  // Update theme
  updateTheme: adminMutation
    .input(z.object({
      id: z.number().int().positive(),
      name: z.string().max(100).optional(),
      primaryColor: z.string().optional(),
      secondaryColor: z.string().optional(),
      accentColor: z.string().optional(),
      bgColor: z.string().optional(),
      cardBgColor: z.string().optional(),
      textColor: z.string().optional(),
      mutedTextColor: z.string().optional(),
      borderColor: z.string().optional(),
      fontFamily: z.string().optional(),
      headingFontFamily: z.string().optional(),
      borderRadius: z.string().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const { id, ...updates } = input;
      const cleanUpdates = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
      if (Object.keys(cleanUpdates).length === 0) return { success: true };
      await db.update(themes).set(cleanUpdates).where(eq(themes.id, id));
      await invalidateSettingsCache();
      return { success: true };
    }),

  // Delete theme
  deleteTheme: adminMutation
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const [theme] = await db.select().from(themes).where(eq(themes.id, input.id)).limit(1);
      if (theme?.isActive) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot delete active theme" });
      }
      await db.delete(themes).where(eq(themes.id, input.id));
      await invalidateSettingsCache();
      return { success: true };
    }),

  // ═══════════════════════════════════════════════
  // PROMOTIONS (Header Banners)
  // ═══════════════════════════════════════════════

  // Get active promotions (public — for frontend banner)
  getActivePromotions: publicQuery.query(async () => {
    const cache = getCache();
    const cached = await cache.get(cacheKeys.activePromotions());
    if (cached) return cached;

    const db = getDb();
    const now = new Date();
    const result = await db
      .select()
      .from(promotions)
      .where(
        and(
          eq(promotions.isActive, true),
          sql`${promotions.startsAt} <= ${now}`,
          sql`${promotions.endsAt} >= ${now}`,
        ),
      )
      .orderBy(desc(promotions.createdAt));
    await cache.set(cacheKeys.activePromotions(), result, CACHE_TTL.ACTIVE_PROMOTIONS);
    return result;
  }),

  // List all promotions (admin)
  listPromotions: adminQuery.query(() => {
    const db = getDb();
    return db.select().from(promotions).orderBy(desc(promotions.createdAt));
  }),

  // Create promotion
  createPromotion: adminMutation
    .input(z.object({
      titleEn: z.string().min(1).max(500),
      titleAr: z.string().min(1).max(500),
      subtitleEn: z.string().max(500).optional(),
      subtitleAr: z.string().max(500).optional(),
      discountText: z.string().max(100).optional(),
      ctaTextEn: z.string().max(100).optional(),
      ctaTextAr: z.string().max(100).optional(),
      ctaUrl: z
        .string()
        .max(500)
        .refine(
          (val) => !val || (val.startsWith("/") && !val.startsWith("//")) || /^https?:\/\//i.test(val),
          "CTA URL must be a relative path (starting with /) or an http(s) URL",
        )
        .optional(),
      promoCodeId: z.number().int().positive().optional(),
      bgGradientFrom: z.string().default("#06b6d4"),
      bgGradientTo: z.string().default("#8b5cf6"),
      textColor: z.string().default("#ffffff"),
      startsAt: z.string(),
      endsAt: z.string(),
      isActive: z.boolean().default(true),
      showCountdown: z.boolean().default(true),
      position: z.enum(["top", "hero_above", "hero_below", "floating"]).default("top"),
    }))
    .mutation(async ({ input }) => {
      const startsAtDate = new Date(input.startsAt);
      const endsAtDate = new Date(input.endsAt);
      if (Number.isNaN(startsAtDate.getTime()) || Number.isNaN(endsAtDate.getTime())) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid promotion start or end date" });
      }
      if (endsAtDate < startsAtDate) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Promotion end date must be after start date" });
      }
      const db = getDb();
      const [promo] = await db.insert(promotions).values({
        ...input,
        ctaUrl: input.ctaUrl?.trim() || undefined,
        startsAt: startsAtDate,
        endsAt: endsAtDate,
      });
      await invalidateSettingsCache();
      return { success: true, id: Number(promo.insertId) };
    }),

  // Update promotion
  updatePromotion: adminMutation
    .input(z.object({
      id: z.number().int().positive(),
      titleEn: z.string().max(500).optional(),
      titleAr: z.string().max(500).optional(),
      subtitleEn: z.string().max(500).optional(),
      subtitleAr: z.string().max(500).optional(),
      discountText: z.string().max(100).optional(),
      ctaTextEn: z.string().max(100).optional(),
      ctaTextAr: z.string().max(100).optional(),
      ctaUrl: z
        .string()
        .max(500)
        .refine(
          (val) => !val || (val.startsWith("/") && !val.startsWith("//")) || /^https?:\/\//i.test(val),
          "CTA URL must be a relative path (starting with /) or an http(s) URL",
        )
        .optional(),
      promoCodeId: z.number().int().positive().optional(),
      bgGradientFrom: z.string().optional(),
      bgGradientTo: z.string().optional(),
      textColor: z.string().optional(),
      startsAt: z.string().optional(),
      endsAt: z.string().optional(),
      isActive: z.boolean().optional(),
      showCountdown: z.boolean().optional(),
      position: z.enum(["top", "hero_above", "hero_below", "floating"]).optional(),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const { id, startsAt, endsAt, ctaUrl, ...rest } = input;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const updates: any = { ...rest };
      if (ctaUrl !== undefined) updates.ctaUrl = ctaUrl.trim();
      if (startsAt) {
        const parsedStart = new Date(startsAt);
        if (Number.isNaN(parsedStart.getTime())) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid promotion start date" });
        }
        updates.startsAt = parsedStart;
      }
      if (endsAt) {
        const parsedEnd = new Date(endsAt);
        if (Number.isNaN(parsedEnd.getTime())) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid promotion end date" });
        }
        updates.endsAt = parsedEnd;
      }
      if (updates.startsAt instanceof Date && updates.endsAt instanceof Date && updates.endsAt < updates.startsAt) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Promotion end date must be after start date" });
      }
      const cleanUpdates = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
      if (Object.keys(cleanUpdates).length === 0) return { success: true };
      await db.update(promotions).set(cleanUpdates).where(eq(promotions.id, id));
      await invalidateSettingsCache();
      return { success: true };
    }),

  // Delete promotion
  deletePromotion: adminMutation
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      await db.update(promotions).set({ isActive: false }).where(eq(promotions.id, input.id));
      await invalidateSettingsCache();
      return { success: true };
    }),
});
