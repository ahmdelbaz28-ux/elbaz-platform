/**
 * Search Router — global search across courses, references, FAQ
 */

import { courses, faqEntries, referenceFiles } from "@db/schema";
import { and, eq, like, or } from "drizzle-orm";
import { z } from "zod";
import { createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";

// S4624: the LIKE-escape literals are hoisted out of the term template so the
// interpolation no longer nests template literals inside a template literal.
const ESCAPED_PERCENT = String.raw`\%`;
const ESCAPED_UNDERSCORE = String.raw`\_`;

export const searchRouter = createRouter({
  global: publicQuery
    .input(z.object({
      query: z.string().min(1).max(200),
      limit: z.number().int().min(1).max(20).default(5),
    }))
    .query(async ({ input }) => {
      const db = getDb();
      // ✅ AUDIT RUN-2 (hunter-2g): escape LIKE wildcards so a user query
      // cannot broaden matching with % or _ (same normalization as
      // course-browse.list).
      const term = `%${input.query.replaceAll("%", ESCAPED_PERCENT).replaceAll("_", ESCAPED_UNDERSCORE)}%`;
      const limit = input.limit;

      // PERF: the three searches share only term/limit and are mutually
      // independent — run them in parallel instead of three stacked
      // round-trips on every keystroke-driven search query.
      const [courseResults, referenceResults, faqResults] = await Promise.all([
        // Search courses
        db
          .select({
            id: courses.id,
            slug: courses.slug,
            titleEn: courses.titleEn,
            titleAr: courses.titleAr,
            thumbnail: courses.thumbnail,
            level: courses.level,
            isPremium: courses.isPremium,
            price: courses.price,
          })
          .from(courses)
          .where(and(
            eq(courses.isPublished, true),
            or(
              like(courses.titleEn, term),
              like(courses.titleAr, term),
              like(courses.shortDescEn, term),
              like(courses.shortDescAr, term),
            )!,
          ))
          .limit(limit),
        // Search reference files
        db
          .select({
            id: referenceFiles.id,
            title: referenceFiles.title,
            description: referenceFiles.description,
            fileName: referenceFiles.fileName,
            fileType: referenceFiles.fileType,
            category: referenceFiles.category,
          })
          .from(referenceFiles)
          .where(and(
            eq(referenceFiles.isPublished, true),
            or(
              like(referenceFiles.title, term),
              like(referenceFiles.description, term),
              like(referenceFiles.fileName, term),
            )!,
          ))
          .limit(limit),
        // Search FAQ
        db
          .select({
            id: faqEntries.id,
            questionEn: faqEntries.questionEn,
            questionAr: faqEntries.questionAr,
            answerEn: faqEntries.answerEn,
            answerAr: faqEntries.answerAr,
            category: faqEntries.category,
          })
          .from(faqEntries)
          .where(and(
            eq(faqEntries.isPublished, true),
            or(
              like(faqEntries.questionEn, term),
              like(faqEntries.questionAr, term),
              like(faqEntries.answerEn, term),
              like(faqEntries.answerAr, term),
            )!,
          ))
          .limit(limit),
      ]);

      return {
        courses: courseResults,
        references: referenceResults,
        faqs: faqResults,
        total: courseResults.length + referenceResults.length + faqResults.length,
      };
    }),
});
