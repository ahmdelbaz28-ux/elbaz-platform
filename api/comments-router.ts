/**
 * Comments Router — lesson discussion comments with likes
 */

import { commentLikes, courses, enrollments, lessonComments, lessons, users } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { activeEnrollmentWhere } from "./lib/enrollment.js";
import { adminMutation, adminQuery, authMutation, createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";

export const commentsRouter = createRouter({
  list: publicQuery
    .input(z.object({
      lessonId: z.number().int().positive(),
      limit: z.number().int().min(1).max(100).default(50),
    }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      // PERF: the comments read and the viewer's like-set are independent —
      // start the likes promise first so both queries run in parallel.
      const likesPromise: Promise<{ commentId: number }[]> = ctx.user
        ? db
            .select({ commentId: commentLikes.commentId })
            .from(commentLikes)
            .where(eq(commentLikes.userId, ctx.user.id))
        : Promise.resolve([]);
      const comments = await db
        .select({
          id: lessonComments.id,
          lessonId: lessonComments.lessonId,
          userId: lessonComments.userId,
          content: lessonComments.content,
          parentCommentId: lessonComments.parentCommentId,
          isPinned: lessonComments.isPinned,
          likeCount: lessonComments.likeCount,
          createdAt: lessonComments.createdAt,
          updatedAt: lessonComments.updatedAt,
          username: users.username,
          name: users.name,
          avatar: users.avatar,
          role: users.role,
        })
        .from(lessonComments)
        .innerJoin(users, eq(lessonComments.userId, users.id))
        // ✅ SECURITY FIX (audit run-1, fp api/comments-router.ts:list
        // -unpublished-parent-comment-read): the list only filtered isHidden —
        // comments of an unpublished lesson (or of a lesson inside an
        // unpublished course) stayed anonymously readable after a withdraw,
        // leaking the discussion text + commenter display metadata past the
        // documented lifecycle. The same publish predicate as create (and
        // every sibling content surface) now travels with the read.
        .innerJoin(lessons, eq(lessonComments.lessonId, lessons.id))
        .innerJoin(courses, eq(lessons.courseId, courses.id))
        .where(and(
          eq(lessonComments.lessonId, input.lessonId),
          eq(lessonComments.isHidden, false),
          eq(lessons.isPublished, true),
          eq(courses.isPublished, true),
        ))
        .orderBy(desc(lessonComments.isPinned), desc(lessonComments.createdAt))
        .limit(input.limit);

      // If user is logged in, their liked comment IDs (fetched in parallel above)
      const likes = await likesPromise;
      const likedCommentIds = likes.map((l) => l.commentId);

      return { items: comments, likedCommentIds };
    }),

  create: authMutation
    .input(z.object({
      lessonId: z.number().int().positive(),
      content: z.string().min(1).max(2000),
      parentCommentId: z.number().int().positive().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      // ✅ SECURITY FIX (audit run-1, stored-content.create.missing-entitlement):
      // comments are publicly readable by lessonId — bind them to content the
      // author can actually access: published lesson, and (free OR active
      // enrollment), mirroring quiz/course-watching.
      const [lesson] = await db
        .select({ id: lessons.id, courseId: lessons.courseId, isPublished: lessons.isPublished })
        .from(lessons)
        .where(eq(lessons.id, input.lessonId))
        .limit(1);
      if (!lesson?.isPublished) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Lesson not found" });
      }
      const [course] = await db
        .select({ isPublished: courses.isPublished, isPremium: courses.isPremium })
        .from(courses)
        .where(eq(courses.id, lesson.courseId))
        .limit(1);
      if (!course?.isPublished) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Lesson not found" });
      }
      if (course.isPremium) {
        const [enrollment] = await db
          .select({ id: enrollments.id })
          .from(enrollments)
          .where(activeEnrollmentWhere(ctx.user.id, lesson.courseId))
          .limit(1);
        if (!enrollment) {
          throw new TRPCError({ code: "FORBIDDEN", message: "يجب التسجيل في الدورة قبل التعليق" });
        }
      }
      // ✅ SECURITY FIX (audit run-4, hardening U1-H4): parentCommentId used to
      // be accepted unverified — a caller could bind the reply to a hidden
      // comment, a deleted comment, or a comment of a DIFFERENT lesson, and
      // the public list (filters by lessonId + isHidden) then rendered the
      // child in the wrong thread or orphaned it. Validate parent existence,
      // same-lesson binding, and visibility before the insert.
      let verifiedParentId: number | null = null;
      if (input.parentCommentId) {
        const [parent] = await db
          .select({ id: lessonComments.id, lessonId: lessonComments.lessonId, isHidden: lessonComments.isHidden })
          .from(lessonComments)
          .where(eq(lessonComments.id, input.parentCommentId))
          .limit(1);
        if (!parent || parent.lessonId !== input.lessonId || parent.isHidden) {
          throw new TRPCError({ code: "NOT_FOUND", message: "التعليق الأصلي غير موجود أو غير متاح" });
        }
        verifiedParentId = parent.id;
      }
      const [result] = await db.insert(lessonComments).values({
        lessonId: input.lessonId,
        userId: ctx.user.id,
        content: input.content.trim(),
        parentCommentId: verifiedParentId,
      });
      return { success: true, id: Number(result.insertId) };
    }),

  delete: authMutation
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      // User can delete their own comment; admin can delete any
      const [comment] = await db
        .select()
        .from(lessonComments)
        .where(eq(lessonComments.id, input.id))
        .limit(1);

      if (!comment) throw new TRPCError({ code: "NOT_FOUND", message: "Comment not found" });
      if (comment.userId !== ctx.user.id && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Not authorized to delete this comment" });
      }

      await db.delete(lessonComments).where(eq(lessonComments.id, input.id));
      return { success: true };
    }),

  toggleLike: authMutation
    .input(z.object({ commentId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const [existing] = await db
        .select()
        .from(commentLikes)
        .where(and(
          eq(commentLikes.commentId, input.commentId),
          eq(commentLikes.userId, ctx.user.id),
        ))
        .limit(1);

      if (existing) {
        await db.delete(commentLikes).where(eq(commentLikes.id, existing.id));
        // ✅ SECURITY FIX (audit run-3, comments-like-counter-guard): the
        // counter previously moved unconditionally — likes could be nudged on
        // hidden comments (moderated content kept climbing). Only move the
        // counter for VISIBLE comments; like rows keep owner binding.
        await db.update(lessonComments)
          .set({ likeCount: sql`GREATEST(${lessonComments.likeCount} - 1, 0)` })
          .where(and(eq(lessonComments.id, input.commentId), eq(lessonComments.isHidden, false)));
        return { success: true, liked: false };
      }

      await db.insert(commentLikes).values({
        commentId: input.commentId,
        userId: ctx.user.id,
      });
      await db.update(lessonComments)
        .set({ likeCount: sql`${lessonComments.likeCount} + 1` })
        .where(and(eq(lessonComments.id, input.commentId), eq(lessonComments.isHidden, false)));
      return { success: true, liked: true };
    }),

  pin: adminMutation
    .input(z.object({ id: z.number().int().positive(), isPinned: z.boolean() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const [existing] = await db
        .select({ id: lessonComments.id })
        .from(lessonComments)
        .where(eq(lessonComments.id, input.id))
        .limit(1);
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Comment not found" });
      }
      await db.update(lessonComments)
        .set({ isPinned: input.isPinned })
        .where(eq(lessonComments.id, input.id));
      return { success: true };
    }),

  // Admin moderation list — ALL lesson comments (hidden included) across the
  // platform, newest first, with lesson/course/user context. The public list
  // filters isHidden itself; this is the dashboard's control surface.
  adminList: adminQuery
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(100).default(30),
      }).optional()
    )
    .query(async ({ input }) => {
      const db = getDb();
      const page = input?.page ?? 1;
      const limit = input?.limit ?? 30;
      const offset = (page - 1) * limit;
      const [[{ total }], items] = await Promise.all([
        db.select({ total: count() }).from(lessonComments),
        db
          .select({
            id: lessonComments.id,
            lessonId: lessonComments.lessonId,
            userId: lessonComments.userId,
            content: lessonComments.content,
            isPinned: lessonComments.isPinned,
            isHidden: lessonComments.isHidden,
            likeCount: lessonComments.likeCount,
            createdAt: lessonComments.createdAt,
            username: users.username,
            name: users.name,
            lessonTitle: lessons.titleAr,
            lessonTitleEn: lessons.titleEn,
            courseTitle: courses.titleAr,
          })
          .from(lessonComments)
          .innerJoin(users, eq(lessonComments.userId, users.id))
          .innerJoin(lessons, eq(lessonComments.lessonId, lessons.id))
          .innerJoin(courses, eq(lessons.courseId, courses.id))
          .orderBy(desc(lessonComments.createdAt))
          .limit(limit)
          .offset(offset),
      ]);
      return { items, total: total ?? 0 };
    }),

  hide: adminMutation
    .input(z.object({ id: z.number().int().positive(), isHidden: z.boolean() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      await db.update(lessonComments)
        .set({ isHidden: input.isHidden })
        .where(eq(lessonComments.id, input.id));
      return { success: true };
    }),
});
