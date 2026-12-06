/**
 * References Router — tRPC procedures for managing reference files
 *
 * Features:
 *   - list: Public query — list all published reference files (catalog metadata)
 *   - getUploadUrl: Admin mutation — get presigned URL for direct browser upload to R2
 *   - create: Admin mutation — create a reference file record after upload
 *   - getDownloadUrl: AUTHED mutation — get presigned download URL.
 *     ✅ OWNER CONTRACT (2026-11-22): downloading platform files requires a
 *     signed-in session — anonymous callers get UNAUTHORIZED, never a URL.
 *   - update: Admin mutation — update reference file metadata
 *   - delete: Admin mutation — delete reference file (DB record + R2 object)
 */
import { randomBytes } from "node:crypto";
import { referenceFiles } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { logger } from "./lib/logger.js";
import { pushNotification } from "./lib/notification-broadcast.js";
import {
  deleteR2Object,
  generateR2DownloadUrl,
  generateR2UploadUrl,
  REFERENCE_ALLOWED_CONTENT_TYPES,
  REFERENCE_MAX_FILE_SIZE,
} from "./lib/r2";
import { adminMutation, authMutation, createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";

export const referencesRouter = createRouter({
  // ─── List all published reference files ───
  list: publicQuery
    .input(z.object({
      category: z.string().optional(),
      search: z.string().optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = getDb();
      const conditions = [eq(referenceFiles.isPublished, true)];

      if (input?.category && input.category !== "all") {
        conditions.push(eq(referenceFiles.category, input.category));
      }

      if (input?.search) {
        // ✅ Consistency fix (security-audit 2026-11-30): escape LIKE wildcards
        // like course-browse/search-router — a raw % / _ would otherwise widen
        // the match beyond the user's typed term.
        const escapedSearch = input.search.replaceAll(/[%_\\]/g, (char) => `\\${char}`);
        const searchTerm = `%${escapedSearch}%`;
        conditions.push(
          or(
            like(referenceFiles.title, searchTerm),
            like(referenceFiles.description, searchTerm),
            like(referenceFiles.fileName, searchTerm),
          )!,
        );
      }

      const items = await db
        .select()
        .from(referenceFiles)
        .where(and(...conditions))
        .orderBy(desc(referenceFiles.sortOrder), desc(referenceFiles.createdAt));

      return { items, total: items.length };
    }),

  // ─── Get distinct categories ───
  categories: publicQuery.query(async () => {
    const db = getDb();
    const rows = await db
      .selectDistinct({ category: referenceFiles.category })
      .from(referenceFiles)
      .where(eq(referenceFiles.isPublished, true));
    return rows.map((r) => r.category).filter(Boolean) as string[];
  }),

  // ─── Get presigned upload URL (admin only) ───
  getUploadUrl: adminMutation
    .input(z.object({
      fileName: z.string().min(1).max(500),
      fileType: z.string().min(1).max(100),
      fileSize: z.number().int().positive(),
    }))
    .mutation(async ({ input }) => {
      // Validate file type
      if (!REFERENCE_ALLOWED_CONTENT_TYPES.has(input.fileType)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Unsupported file type: ${input.fileType}` });
      }

      // Validate file size
      if (input.fileSize > REFERENCE_MAX_FILE_SIZE) {
        const maxMB = Math.round(REFERENCE_MAX_FILE_SIZE / 1024 / 1024);
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `File too large: ${(input.fileSize / 1024 / 1024).toFixed(1)}MB exceeds ${maxMB}MB limit`,
        });
      }

      // Generate unique object key: references/<timestamp>-<random>.<ext>
      // Use crypto.randomBytes (CSPRNG) instead of Math.random() — S2245.
      // ✅ SECURITY FIX (pre-launch audit run-2, upload.ext-sanitize): the
      // extension came straight from the client filename ("x..../..".split
      // → "/" or ".." inside the object key). The fixed `references/` prefix
      // and flat S3 keyspace already contained the impact, but the key must
      // never embed path-ish junk: keep [a-z0-9] only, ≤10 chars, else "bin".
      const rawExt = input.fileName.includes(".") ? input.fileName.split(".").pop()! : "";
      const ext = /^[a-z0-9]{1,10}$/.test(rawExt.toLowerCase()) ? rawExt.toLowerCase() : "bin";
      const timestamp = Date.now();
      const random = randomBytes(6).toString("hex");
      const objectKey = `references/${timestamp}-${random}.${ext}`;

      const uploadUrl = await generateR2UploadUrl(objectKey, input.fileType, 300); // 5 min expiry

      return {
        uploadUrl,
        objectKey,
        expiresIn: 300,
      };
    }),

  // ─── Create reference file record (after successful upload) ───
  create: adminMutation
    .input(z.object({
      title: z.string().min(1).max(500),
      description: z.string().max(5000).optional(),
      fileName: z.string().min(1).max(500),
      fileKey: z.string().min(1).max(1000),
      fileType: z.string().min(1).max(100),
      fileSize: z.number().int().positive(),
      category: z.string().max(100).default("general"),
      isPublic: z.boolean().default(true),
      sortOrder: z.number().int().default(0),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const fileUrl = `r2://${input.fileKey}`; // Stored as R2 reference; actual URL generated on download

      const [result] = await db.insert(referenceFiles).values({
        ...input,
        fileUrl,
        uploadedById: ctx.user?.id,
        isPublished: true,
      });

      // 🔔 Broadcast: a new library/reference file is available to everyone.
      if (input.isPublic) {
        void pushNotification({
          type: "file",
          title: "📁 ملف جديد في المكتبة",
          message:
            `ملف جديد «${input.title}» بقى متاح في قسم المراجع — حمّله دلوقتي من صفحة المراجع. ` +
            `كل ملفات المشروع بتنزل أول بأول، وتابع قناتنا على اليوتيوب للشرح خطوة بخطوة.`,
          url: "/references",
        });
      }

      return { success: true, id: Number(result.insertId) };
    }),

  // ─── Get presigned download URL (LOGIN REQUIRED — owner contract 2026-11-22) ───
  getDownloadUrl: authMutation
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const [file] = await db
        .select()
        .from(referenceFiles)
        .where(and(
          eq(referenceFiles.id, input.id),
          eq(referenceFiles.isPublished, true),
        ))
        .limit(1);

      if (!file) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Reference file not found" });
      }

      const downloadUrl = await generateR2DownloadUrl(
        file.fileKey,
        file.fileName,
        file.fileType,
        3600, // 1 hour expiry
      );

      // Increment download count (non-blocking, best-effort)
      db.update(referenceFiles)
        .set({ downloadCount: sql`${referenceFiles.downloadCount} + 1` })
        .where(eq(referenceFiles.id, input.id))
        .execute()
        .catch(() => { /* best-effort */ });

      return { downloadUrl, fileName: file.fileName, expiresIn: 3600 };
    }),

  // ─── Update reference file metadata ───
  update: adminMutation
    .input(z.object({
      id: z.number().int().positive(),
      title: z.string().max(500).optional(),
      description: z.string().max(5000).optional(),
      category: z.string().max(100).optional(),
      isPublic: z.boolean().optional(),
      isPublished: z.boolean().optional(),
      sortOrder: z.number().int().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const { id, ...updates } = input;
      const cleanUpdates = Object.fromEntries(
        Object.entries(updates).filter(([, v]) => v !== undefined),
      );
      if (Object.keys(cleanUpdates).length === 0) return { success: true };
      await db.update(referenceFiles).set(cleanUpdates).where(eq(referenceFiles.id, id));
      return { success: true };
    }),

  // ─── Delete reference file (DB record + R2 object) ───
  delete: adminMutation
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const [file] = await db
        .select()
        .from(referenceFiles)
        .where(eq(referenceFiles.id, input.id))
        .limit(1);

      if (!file) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Reference file not found" });
      }

      // Delete from R2 first (best-effort — DB record still gets deleted even if R2 fails)
      try {
        await deleteR2Object(file.fileKey);
      } catch (err) {
        logger.warn("[References] R2 delete failed", { fileKey: file.fileKey, error: String(err) });
      }

      // Delete DB record
      await db.delete(referenceFiles).where(eq(referenceFiles.id, input.id));
      return { success: true };
    }),
});
