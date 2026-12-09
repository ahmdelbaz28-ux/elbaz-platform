/**
 * ADMIN CHATBOT — feedback review + metrics procedures (tRPC)
 *
 *   chatbotFeedback — review feed + up/down stats for the admin "Chatbot" tab.
 *                     Worst conversations (👎) become test fixtures for the
 *                     next prompt iteration of the evolution loop.
 *   screenSessionStats — screen share session metrics for admin dashboard
 *   visionQuotaReport — vision quota usage report
 *   modelPerformanceReport — model performance metrics
 */
import { z } from "zod";
import { pool } from "../queries/connection.js";
import { getChatbotFeedbackStats, listChatbotFeedback } from "./lib/chatbot-feedback.js";
import {
  getDailySessionCounts,
  getSessionQuotaStatus,
  getSessionStats,
  getUserRecentSessions,
} from "./lib/screen-session.js";
import { adminQuery } from "./middleware";

export const adminChatbotProcedures = {
  chatbotFeedback: adminQuery
    .input(
      z.object({
        limit: z.number().int().min(1).max(200).default(50),
        rating: z.enum(["up", "down", "all"]).default("all"),
      })
    )
    .query(async ({ input }) => {
      const [items, stats] = await Promise.all([
        listChatbotFeedback({ limit: input.limit, rating: input.rating === "all" ? undefined : input.rating }),
        getChatbotFeedbackStats(),
      ]);
      return { items, stats };
    }),

  // Screen session statistics for admin dashboard
  screenSessionStats: adminQuery
    .input(z.object({ days: z.number().int().min(1).max(90).default(7) }))
    .query(async ({ input }) => {
      const stats = await getSessionStats(input.days);
      const daily = await getDailySessionCounts(input.days);
      return { stats, daily };
    }),

  // Vision quota usage report
  visionQuotaReport: adminQuery
    .input(z.object({ days: z.number().int().min(1).max(30).default(7) }))
    .query(async ({ input }) => {
      const [rows] = await pool.execute(
        `SELECT \`quotaKey\`, SUM(\`imagesUsed\`) AS totalUsed
         FROM \`chatbotImageQuota\`
         WHERE \`quotaDay\` >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
         GROUP BY \`quotaKey\`
         ORDER BY totalUsed DESC
         LIMIT 100`,
        [input.days]
      );
      return { items: rows };
    }),

  // Model performance report
  modelPerformanceReport: adminQuery
    .input(
      z.object({
        days: z.number().int().min(1).max(30).default(7),
        provider: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      let query = `
        SELECT
          \`provider\`.\`slug\` AS provider,
          \`model\`.\`modelId\` AS model,
          AVG(\`model\`.\`latencyMs\`) AS avgLatency,
          MAX(\`model\`.\`latencyMs\`) AS maxLatency,
          COUNT(*) AS requestCount,
          SUM(CASE WHEN \`model\`.\`status\` = 'ok' THEN 1 ELSE 0 END) AS successCount,
          SUM(CASE WHEN \`model\`.\`status\` != 'ok' THEN 1 ELSE 0 END) AS errorCount
        FROM \`aiModels\` \`model\`
        JOIN \`aiProviders\` \`provider\` ON \`model\`.\`providerId\` = \`provider\`.\`id\`
        WHERE \`model\`.\`lastUsedAt\` >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
      `;
      const params: (number | string)[] = [input.days];

      if (input.provider) {
        query += ` AND \`provider\`.\`slug\` = ?`;
        params.push(input.provider);
      }

      query += ` GROUP BY \`provider\`.\`slug\`, \`model\`.\`modelId\` ORDER BY avgLatency ASC LIMIT 100`;

      const [rows] = await pool.execute(query, params);
      return { items: rows };
    }),

  // User screen sessions detail
  userScreenSessions: adminQuery
    .input(z.object({ userId: z.number().int().positive(), limit: z.number().int().min(1).max(100).default(50) }))
    .query(async ({ input }) => {
      const sessions = await getUserRecentSessions(input.userId, input.limit);
      const quota = await getSessionQuotaStatus(input.userId);
      return { sessions, quota };
    }),
};
