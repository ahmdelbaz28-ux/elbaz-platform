/**
 * COURSE WATCHING — Video playback and progress endpoints
 *
 * Procedures: lessonVideo, markWatched, heartbeat, getSavedPosition,
 * myWatchTime — ALL require authentication.
 * ✅ OWNER CONTRACT (2026-11-22): login first — no procedure here ever
 * serves playback data to a logged-out visitor.
 * ✅ OWNER CONTRACT (2026-12-03): the subscribe-to-the-channel gate is
 * REMOVED — no ticket, no unlock flow, no SUBSCRIBE_REQUIRED anywhere.
 * A signed-in user with access to the lesson plays immediately.
 */

import { courses, enrollments, lessonProgress, lessons } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { activeEnrollmentWhere } from "./lib/enrollment";
import { markLessonWatched, recalcEnrollmentProgress } from "./lib/progress";
import { getSecureVideoUrl } from "./lib/video-protection";
import { authedQuery } from "./middleware";
import { getDb } from "./queries/connection";

export const courseWatchingProcedures = {
  lessonVideo: authedQuery
    .input(z.object({
      lessonId: z.number().int().positive(),
    }))
    .query(async ({ ctx, input }) => {
      const db = getDb();

      // ✅ SECURITY FIX (audit run-2, api/course-watching.ts:lessonVideo:missing-course-publish-gate):
      // the lesson-level gate alone was not enough — admin.updateCourse
      // unpublish touches ONLY the courses row, so lessons of a withdrawn
      // course kept playing on the raw-id path (sibling previewVideo enforces
      // BOTH levels, course-browse.ts:272). Two-level gate via innerJoin.
      // Projection carries every consumed field below (isFree :72, videoUrl
      // :74/:98, id :76/:100, courseId :87) — a bare select() with the join
      // would return nested {lessons,courses} rows and break destructuring.
      const [lesson] = await db
        .select({
          id: lessons.id,
          courseId: lessons.courseId,
          isFree: lessons.isFree,
          videoUrl: lessons.videoUrl,
          courseIsPremium: courses.isPremium,
        })
        .from(lessons)
        .innerJoin(courses, eq(lessons.courseId, courses.id))
        .where(
          and(
            eq(lessons.id, input.lessonId),
            eq(lessons.isPublished, true),
            eq(courses.isPublished, true),
          ),
        )
        .limit(1);

      if (!lesson) throw new TRPCError({ code: "NOT_FOUND", message: "Lesson not found" });

      // Free lessons — anyone authenticated can watch.
      // ✅ OWNER CONTRACT (2026-12-03, live-measured on lesson 33): every lesson
      // of a NON-premium course is open to every authenticated user — the
      // client (canAccessLesson, CourseDetail.tsx) already treats a free
      // course as fully watchable, but the server demanded enrollment for
      // isFree=false rows inside free courses, so legit viewers got FORBIDDEN
      // and a dead-end «video unavailable» screen. One contract, one owner:
      // login-first stays the only wall (2026-11-22); enrollment is only ever
      // required inside PREMIUM courses.
      if (lesson.isFree || !lesson.courseIsPremium) {
        return await getSecureVideoUrl({
          videoUrl: lesson.videoUrl || "",
          userId: ctx.user.id,
          lessonId: lesson.id,
          username: ctx.user.username,
        });
      }

      // Premium lessons — must be enrolled
      // ✅ SECURITY FIX (audit run-1): require an ACTIVE, unexpired enrollment
      // (previously row existence only — refunded/expired students kept access).
      const [enrollment] = await db
        .select({ id: enrollments.id })
        .from(enrollments)
        .where(activeEnrollmentWhere(ctx.user.id, lesson.courseId))
        .limit(1);

      if (!enrollment) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You must be enrolled in this course to watch this lesson.",
        });
      }

      return await getSecureVideoUrl({
        videoUrl: lesson.videoUrl || "",
        userId: ctx.user.id,
        lessonId: lesson.id,
        username: ctx.user.username,
      });
    }),

  markWatched: authedQuery
    .input(z.object({ lessonId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      // ✅ SECURITY FIX (audit run-2): two-level publish gate (lesson + course)
      // — withdrawn-course lessons must not keep accumulating progress
      // (courseId/isFree projection covers every consumed field below).
      const [lesson] = await db
        .select({ courseId: lessons.courseId, isFree: lessons.isFree, courseIsPremium: courses.isPremium })
        .from(lessons)
        .innerJoin(courses, eq(lessons.courseId, courses.id))
        .where(
          and(
            eq(lessons.id, input.lessonId),
            eq(lessons.isPublished, true),
            eq(courses.isPublished, true),
          ),
        )
        .limit(1);

      if (!lesson) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Lesson not found" });
      }

      // Same contract as lessonVideo — only PREMIUM-course lessons gate on enrollment.
      if (!lesson.isFree && lesson.courseIsPremium) {
        const [enrollment] = await db
          .select({ id: enrollments.id })
          .from(enrollments)
          .where(activeEnrollmentWhere(ctx.user.id, lesson.courseId))
          .limit(1);

        if (!enrollment) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You must be enrolled to mark lessons" });
        }
      }

      await markLessonWatched(ctx.user.id, input.lessonId);
      const progress = await recalcEnrollmentProgress(ctx.user.id, lesson.courseId);
      return { success: true, ...progress };
    }),

  heartbeat: authedQuery
    .input(z.object({
      lessonId: z.number().int().positive(),
      watchedSeconds: z.number().int().min(0).max(300),
      lastPosition: z.number().int().min(0),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      // ✅ SECURITY FIX (audit run-2): two-level publish gate (lesson + course)
      // — withdrawn-course lessons must not keep accumulating progress
      // (courseId/isFree projection covers every consumed field below).
      const [lesson] = await db
        .select({ courseId: lessons.courseId, isFree: lessons.isFree, courseIsPremium: courses.isPremium })
        .from(lessons)
        .innerJoin(courses, eq(lessons.courseId, courses.id))
        .where(
          and(
            eq(lessons.id, input.lessonId),
            eq(lessons.isPublished, true),
            eq(courses.isPublished, true),
          ),
        )
        .limit(1);

      if (!lesson) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Lesson not found" });
      }

      // Same contract as lessonVideo — only PREMIUM-course lessons gate on enrollment.
      if (!lesson.isFree && lesson.courseIsPremium) {
        const [enrollment] = await db
          .select({ id: enrollments.id })
          .from(enrollments)
          .where(activeEnrollmentWhere(ctx.user.id, lesson.courseId))
          .limit(1);

        if (!enrollment) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Enrollment required" });
        }
      }

      // 🐛 FIX (E2E purchase→certificate journey): the INSERT omitted
      // `courseId` — NOT NULL with no default — so every heartbeat failed
      // with 500 ("Field 'courseId' doesn't have a default value") on a
      // fresh schema and watch-time tracking was silently broken.
      // PERF: the two writes hit different tables with disjoint keys —
      // run them in parallel (fires every ~15s per playing video).
      await Promise.all([
        db.execute(
          sql`INSERT INTO lessonProgress (\`userId\`, \`lessonId\`, \`courseId\`, \`isCompleted\`, \`isQuizPassed\`, \`quizScore\`, \`watchedSeconds\`, \`lastPosition\`, \`lastHeartbeatAt\`)
           VALUES (${ctx.user.id}, ${input.lessonId}, ${lesson.courseId}, false, false, 0, ${input.watchedSeconds}, ${input.lastPosition}, NOW())
           ON DUPLICATE KEY UPDATE
             \`watchedSeconds\` = \`watchedSeconds\` + ${input.watchedSeconds},
             \`lastPosition\` = ${input.lastPosition},
             \`lastHeartbeatAt\` = NOW()`
        ),
        db
          .update(enrollments)
          .set({ lastAccessedAt: new Date() })
          .where(and(eq(enrollments.userId, ctx.user.id), eq(enrollments.courseId, lesson.courseId))),
      ]);

      return { success: true };
    }),

  getSavedPosition: authedQuery
    .input(z.object({ lessonId: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const [progress] = await db
        .select({
          lastPosition: lessonProgress.lastPosition,
          watchedSeconds: lessonProgress.watchedSeconds,
          isCompleted: lessonProgress.isCompleted,
        })
        .from(lessonProgress)
        .where(and(eq(lessonProgress.userId, ctx.user.id), eq(lessonProgress.lessonId, input.lessonId)))
        .limit(1);

      return progress || { lastPosition: 0, watchedSeconds: 0, isCompleted: false };
    }),

  myWatchTime: authedQuery.query(async ({ ctx }) => {
    const db = getDb();
    const [result] = await db
      .select({ totalSeconds: sql<number>`COALESCE(SUM(${lessonProgress.watchedSeconds}), 0)` })
      .from(lessonProgress)
      .where(eq(lessonProgress.userId, ctx.user.id));

    const totalSeconds = result?.totalSeconds || 0;
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);

    return {
      totalSeconds,
      formatted: hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`,
    };
  }),
};
