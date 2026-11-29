import { userNotes } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { authMutation, authQuery, createRouter } from "./middleware";
import { getDb } from "./queries/connection";

// ─── Helper: build the values payload for a new note insertion ───
function buildNewNoteValues(userId: number, note: {
  courseId?: number;
  lessonId?: number;
  title?: string;
  content: string;
  tags?: string[];
  timestampSeconds?: number;
  isPinned: boolean;
}) {
  return {
    userId,
    courseId: note.courseId || null,
    lessonId: note.lessonId || null,
    title: note.title || null,
    content: note.content,
    tags: note.tags ? JSON.stringify(note.tags) : null,
    timestampSeconds: typeof note.timestampSeconds === "number" && Number.isFinite(note.timestampSeconds)
      ? Math.max(0, Math.floor(note.timestampSeconds))
      : null,
    isPinned: note.isPinned,
  };
}

// ─── Helper: build the updates payload for an existing note ───
function buildNoteUpdates(note: {
  courseId?: number;
  lessonId?: number;
  title?: string;
  content: string;
  tags?: string[];
  timestampSeconds?: number;
  isPinned: boolean;
}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updates: any = {
    title: note.title || null,
    content: note.content,
    tags: note.tags ? JSON.stringify(note.tags) : null,
    timestampSeconds: typeof note.timestampSeconds === "number" && Number.isFinite(note.timestampSeconds)
      ? Math.max(0, Math.floor(note.timestampSeconds))
      : null,
    isPinned: note.isPinned,
  };
  if (note.courseId !== undefined) updates.courseId = note.courseId;
  if (note.lessonId !== undefined) updates.lessonId = note.lessonId;
  return updates;
}

// ─── Helper: sync one note (read-then-write; returns the per-note result) ───
async function syncOneNote(
  db: ReturnType<typeof getDb>,
  userId: number,
  note: {
    id?: number;
    courseId?: number;
    lessonId?: number;
    title?: string;
    content: string;
    tags?: string[];
    timestampSeconds?: number;
    isPinned: boolean;
  },
): Promise<{ id: number; action: "created" | "updated" }> {
  if (!note.id) {
    // No id → always create
    const [newNote] = await db.insert(userNotes).values(buildNewNoteValues(userId, note));
    return { id: Number(newNote.insertId), action: "created" };
  }

  const [existing] = await db
    .select({ userId: userNotes.userId })
    .from(userNotes)
    .where(and(eq(userNotes.id, note.id), eq(userNotes.userId, userId)))
    .limit(1);

  if (existing) {
    // ✅ HARDENING (audit run-3): same self-authorizing WHERE as update().
    await db.update(userNotes).set(buildNoteUpdates(note)).where(and(eq(userNotes.id, note.id), eq(userNotes.userId, userId)));
    return { id: note.id, action: "updated" };
  }

  // note.id was provided but no matching note for this user — create instead
  const [newNote] = await db.insert(userNotes).values(buildNewNoteValues(userId, note));
  return { id: Number(newNote.insertId), action: "created" };
}

export const notesRouter = createRouter({
  list: authQuery
    .input(z.object({
      courseId: z.number().optional(),
      lessonId: z.number().optional(),
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(100).default(50),
    }).optional())
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const page = input?.page ?? 1;
      const limit = input?.limit ?? 50;
      const offset = (page - 1) * limit;
      const conditions = [eq(userNotes.userId, ctx.user.id)];
      if (input?.courseId) conditions.push(eq(userNotes.courseId, input.courseId));
      if (input?.lessonId) conditions.push(eq(userNotes.lessonId, input.lessonId));

      const [[{ total }], items] = await Promise.all([
        db.select({ total: count() }).from(userNotes).where(and(...conditions)),
        db.select()
          .from(userNotes)
          .where(and(...conditions))
          .orderBy(desc(userNotes.isPinned), desc(userNotes.updatedAt))
          .limit(limit)
          .offset(offset),
      ]);

      return { items, total: total ?? 0 };
    }),

  getById: authQuery
    .input(z.object({ id: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const [note] = await db
        .select()
        .from(userNotes)
        .where(and(eq(userNotes.id, input.id), eq(userNotes.userId, ctx.user.id)))
        .limit(1);
      if (!note) throw new TRPCError({ code: "NOT_FOUND", message: "Note not found" });
      return note;
    }),

  create: authMutation
    .input(z.object({
      courseId: z.number().optional(),
      lessonId: z.number().optional(),
      title: z.string().max(500).optional(),
      content: z.string().min(1).max(10000),
      tags: z.array(z.string()).optional(),
      /** Video position (seconds) captured while the note was written —
       *  the lesson notes panel uses it to offer one-click seek-back. */
      timestampSeconds: z.number().int().min(0).max(86400).optional(),
      isPinned: z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [note] = await db.insert(userNotes).values({
        userId: ctx.user.id,
        courseId: input.courseId || null,
        lessonId: input.lessonId || null,
        title: input.title || null,
        content: input.content,
        tags: input.tags ? JSON.stringify(input.tags) : null,
        timestampSeconds: typeof input.timestampSeconds === "number" ? Math.max(0, Math.floor(input.timestampSeconds)) : null,
        isPinned: input.isPinned,
      });
      return { success: true, id: Number(note.insertId) };
    }),

  update: authMutation
    .input(z.object({
      id: z.number(),
      title: z.string().max(500).optional(),
      content: z.string().min(1).max(10000).optional(),
      tags: z.array(z.string()).optional(),
      timestampSeconds: z.number().int().min(0).max(86400).nullable().optional(),
      isPinned: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const { id, ...updates } = input;
      const [existing] = await db
        .select({ userId: userNotes.userId })
        .from(userNotes)
        .where(and(eq(userNotes.id, id), eq(userNotes.userId, ctx.user.id)))
        .limit(1);
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Note not found" });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cleanUpdates: any = { ...updates };
      if (updates.tags) cleanUpdates.tags = JSON.stringify(updates.tags);
      delete cleanUpdates.id;

      if (Object.keys(cleanUpdates).length === 0) return { success: true };
      // ✅ HARDENING (audit run-3, notes-write-self-authorizing-where): the
      // ownership was checked immediately above, but the write re-targeted by
      // bare id. Re-bind userId in the WHERE so the write is self-authorizing.
      await db.update(userNotes).set(cleanUpdates).where(and(eq(userNotes.id, id), eq(userNotes.userId, ctx.user.id)));
      return { success: true };
    }),

  delete: authMutation
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [existing] = await db
        .select({ userId: userNotes.userId })
        .from(userNotes)
        .where(and(eq(userNotes.id, input.id), eq(userNotes.userId, ctx.user.id)))
        .limit(1);
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Note not found" });
      // ✅ HARDENING (audit run-3): same self-authorizing WHERE as update().
      await db.delete(userNotes).where(and(eq(userNotes.id, input.id), eq(userNotes.userId, ctx.user.id)));
      return { success: true };
    }),

  sync: authMutation
    .input(z.object({
      notes: z.array(z.object({
        id: z.number().optional(),
        courseId: z.number().optional(),
        lessonId: z.number().optional(),
        title: z.string().max(500).optional(),
        content: z.string().min(1).max(10000),
        tags: z.array(z.string()).optional(),
        timestampSeconds: z.number().int().min(0).max(86400).optional(),
        isPinned: z.boolean().default(false),
        updatedAt: z.string().optional(),
      })).max(100),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const results: { id: number; action: "created" | "updated" }[] = [];

      // Sequential BY DESIGN: every note is a read-then-write and the shared
      // `results` accumulator must keep payload order — parallel per-note
      // writes (up to 100) would race on duplicate ids in one payload and
      // exhaust the bounded DB pool, and partial-failure semantics would differ.
      for (const note of input.notes) {
        results.push(await syncOneNote(db, ctx.user.id, note)); // NOSONAR: intentional sequential/throttled processing
      }

      return { success: true, results };
    }),
});
