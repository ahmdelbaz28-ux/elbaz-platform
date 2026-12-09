/**
 * SCREEN SESSION TRACKER — tracks user screen share sessions for quota enforcement
 *
 * Tracks sessions (not frames) per user. After 5 free sessions, user must
 * register a BYOK (Bring Your Own Key) configuration to continue screen sharing.
 *
 * Also stores detected electrical program for classification gating.
 */

import { pool } from "../queries/connection.js";
import { coerceElectricalProgram, type ElectricalProgram } from "./electrical-gate.js";
import { logger } from "./logger.js";

// ✅ Review fix (2026-12-09): ElectricalProgram now lives in electrical-gate.js
// (shared with the classification gate + ENUM whitelist on the /end endpoint)
// and is re-exported here for back-compat with existing importers.
export type { ElectricalProgram };

/** Daily free session allowance per user — after this, BYOK required. */
export const FREE_SESSION_LIMIT = 5;

/** Screen share session record. */
export interface ScreenSession {
  id: number;
  userId: number;
  startedAt: Date;
  endedAt: Date | null;
  frameCount: number;
  programDetected: ElectricalProgram;
  quotaKey: string;
}

/** Result of starting a new session. */
export interface StartSessionResult {
  ok: boolean;
  sessionId?: number;
  sessionsUsedToday?: number;
  sessionsRemaining?: number;
  requiresByok?: boolean;
  reason?: "limit_exceeded" | "db_error" | "unauthorized";
}

/** Result of ending a session. */
export interface EndSessionResult {
  ok: boolean;
  sessionId: number;
  frameCount: number;
  programDetected: ElectricalProgram;
}

/** Hard cap for client-reported frame counts (INT UNSIGNED column, sane bound). */
const MAX_FRAME_COUNT = 200_000;

/** Quota status for a user. */
export interface SessionQuotaStatus {
  sessionsUsedToday: number;
  sessionsRemaining: number;
  requiresByok: boolean;
  limit: number;
}

/** Generate quota key for a user (consistent with image-quota pattern). */
export function sessionQuotaKey(userId: number): string {
  return `${userId}#screen`;
}

/** Get today's date in UTC (YYYY-MM-DD). */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Start a new screen share session for a user.
 * Returns session ID and current quota status.
 */
export async function startScreenSession(
  userId: number
): Promise<StartSessionResult> {
  if (!Number.isFinite(userId) || userId <= 0) {
    return { ok: false, reason: "unauthorized" };
  }

  const quotaKey = sessionQuotaKey(userId);
  const today = todayUtc();

  try {
    // Count sessions started today for this user
    const [countRows] = await pool.execute(
      `SELECT COUNT(*) AS cnt FROM \`screenShareSessions\`
       WHERE \`userId\` = ? AND DATE(\`startedAt\`) = ?`,
      [userId, today]
    );
    const sessionsUsedToday = Number((countRows as { cnt?: number }[])[0]?.cnt ?? 0);
    const sessionsRemaining = Math.max(0, FREE_SESSION_LIMIT - sessionsUsedToday);
    const requiresByok = sessionsUsedToday >= FREE_SESSION_LIMIT;

    // If limit exceeded and no BYOK, still allow session creation but flag it
    // The chatbot router will enforce the BYOK requirement
    const [result] = await pool.execute(
      `INSERT INTO \`screenShareSessions\` (\`userId\`, \`quotaKey\`, \`programDetected\`, \`frameCount\`)
       VALUES (?, ?, 'Other', 0)`,
      [userId, quotaKey]
    );

    const sessionId = Number((result as { insertId?: number }).insertId ?? 0);

    logger.info("[ScreenSession] Started", {
      userId,
      sessionId,
      sessionsUsedToday: sessionsUsedToday + 1,
      requiresByok,
    });

    return {
      ok: true,
      sessionId,
      sessionsUsedToday: sessionsUsedToday + 1,
      sessionsRemaining: Math.max(0, sessionsRemaining - 1),
      requiresByok,
    };
  } catch (err) {
    logger.error("[ScreenSession] Failed to start session", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: "db_error" };
  }
}

/**
 * End a screen share session, updating frame count and detected program.
 * ✅ SECURITY FIX (review 2026-12-09, screen-session.end-idor): the UPDATE is
 * now scoped to BOTH the session id AND the owning user — a caller can no
 * longer end/rewrite another user's session by guessing its id. Invalid
 * frameCount/program inputs are clamped to safe values instead of poisoning
 * the row (or tripping the MySQL ENUM).
 */
export async function endScreenSession(
  sessionId: number,
  userId: number,
  frameCount: number,
  programDetected: ElectricalProgram = "Other"
): Promise<EndSessionResult> {
  if (!Number.isFinite(sessionId) || sessionId <= 0 || !Number.isFinite(userId) || userId <= 0) {
    throw new Error("Invalid sessionId/userId");
  }

  const safeFrames =
    Number.isInteger(frameCount) && frameCount >= 0 && frameCount <= MAX_FRAME_COUNT
      ? frameCount
      : 0;
  const safeProgram = coerceElectricalProgram(programDetected);

  try {
    const [result] = await pool.execute(
      `UPDATE \`screenShareSessions\`
       SET \`endedAt\` = CURRENT_TIMESTAMP,
           \`frameCount\` = ?,
           \`programDetected\` = ?,
           \`updatedAt\` = CURRENT_TIMESTAMP
       WHERE \`id\` = ? AND \`userId\` = ?`,
      [safeFrames, safeProgram, sessionId, userId]
    );
    const affected = Number((result as { affectedRows?: number }).affectedRows ?? 0);
    if (affected === 0) {
      logger.warn("[ScreenSession] End rejected — session missing or not owned", { sessionId, userId });
    } else {
      logger.info("[ScreenSession] Ended", { sessionId, userId, frameCount: safeFrames, programDetected: safeProgram });
    }

    return { ok: affected > 0, sessionId, frameCount: safeFrames, programDetected: safeProgram };
  } catch (err) {
    logger.error("[ScreenSession] Failed to end session", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Increment frame count for an active session.
 */
export async function incrementSessionFrameCount(sessionId: number): Promise<void> {
  if (!Number.isFinite(sessionId) || sessionId <= 0) return;

  try {
    await pool.execute(
      `UPDATE \`screenShareSessions\`
       SET \`frameCount\` = \`frameCount\` + 1,
           \`updatedAt\` = CURRENT_TIMESTAMP
       WHERE \`id\` = ? AND \`endedAt\` IS NULL`,
      [sessionId]
    );
  } catch (err) {
    logger.warn("[ScreenSession] Failed to increment frame count", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Update detected program for a session (called after vision classification).
 */
export async function updateSessionProgram(
  sessionId: number,
  programDetected: ElectricalProgram
): Promise<void> {
  if (!Number.isFinite(sessionId) || sessionId <= 0) return;

  try {
    await pool.execute(
      `UPDATE \`screenShareSessions\`
       SET \`programDetected\` = ?,
           \`updatedAt\` = CURRENT_TIMESTAMP
       WHERE \`id\` = ?`,
      [programDetected, sessionId]
    );
  } catch (err) {
    logger.warn("[ScreenSession] Failed to update program", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Stamp the vision-detected program onto the user's most recent OPEN session
 * (✅ Review fix 2026-12-09: the old gate classified the frame but never
 * persisted the program — the admin "sessions by program" breakdown was
 * permanently "Other"). Best-effort: never blocks the chat reply.
 */
export async function updateUserOpenSessionProgram(
  userId: number,
  programDetected: ElectricalProgram
): Promise<void> {
  if (!Number.isFinite(userId) || userId <= 0) return;

  try {
    const [rows] = await pool.execute(
      `SELECT \`id\` FROM \`screenShareSessions\`
       WHERE \`userId\` = ? AND \`endedAt\` IS NULL
       ORDER BY \`startedAt\` DESC
       LIMIT 1`,
      [userId]
    );
    const id = Number((rows as { id?: number }[])[0]?.id ?? 0);
    if (id > 0) await updateSessionProgram(id, programDetected);
  } catch (err) {
    logger.warn("[ScreenSession] Failed to stamp open session program", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Get the number of sessions a user has started today (UTC).
 */
export async function getUserSessionCountToday(userId: number): Promise<number> {
  if (!Number.isFinite(userId) || userId <= 0) return 0;

  try {
    const today = todayUtc();
    const [rows] = await pool.execute(
      `SELECT COUNT(*) AS cnt FROM \`screenShareSessions\`
       WHERE \`userId\` = ? AND DATE(\`startedAt\`) = ?`,
      [userId, today]
    );
    return Number((rows as { cnt?: number }[])[0]?.cnt ?? 0);
  } catch (err) {
    logger.warn("[ScreenSession] Failed to get session count", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/**
 * Get full quota status for a user.
 */
export async function getSessionQuotaStatus(userId: number): Promise<SessionQuotaStatus> {
  const sessionsUsedToday = await getUserSessionCountToday(userId);
  return {
    sessionsUsedToday,
    sessionsRemaining: Math.max(0, FREE_SESSION_LIMIT - sessionsUsedToday),
    requiresByok: sessionsUsedToday >= FREE_SESSION_LIMIT,
    limit: FREE_SESSION_LIMIT,
  };
}

/**
 * Check if user has exceeded free sessions and requires BYOK.
 */
export async function requiresByokForScreenShare(userId: number): Promise<boolean> {
  const sessionsUsedToday = await getUserSessionCountToday(userId);
  return sessionsUsedToday >= FREE_SESSION_LIMIT;
}

/**
 * Get recent sessions for a user (for admin dashboard).
 */
export async function getUserRecentSessions(
  userId: number,
  limit = 50
): Promise<ScreenSession[]> {
  try {
    const [rows] = await pool.execute(
      `SELECT * FROM \`screenShareSessions\`
       WHERE \`userId\` = ?
       ORDER BY \`startedAt\` DESC
       LIMIT ?`,
      [userId, limit]
    );
    return (rows as ScreenSession[]).map((r) => ({
      ...r,
      startedAt: new Date(r.startedAt),
      endedAt: r.endedAt ? new Date(r.endedAt) : null,
    }));
  } catch (err) {
    logger.warn("[ScreenSession] Failed to get recent sessions", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/**
 * Get aggregate session stats for admin dashboard (last N days).
 */
export interface SessionStats {
  totalSessions: number;
  sessionsByProgram: Record<ElectricalProgram, number>;
  uniqueUsers: number;
  avgFramesPerSession: number;
  byokRequiredCount: number;
}

export async function getSessionStats(days = 7): Promise<SessionStats> {
  try {
    const [rows] = await pool.execute(
      `SELECT
         COUNT(*) AS totalSessions,
         COUNT(DISTINCT \`userId\`) AS uniqueUsers,
         AVG(\`frameCount\`) AS avgFrames,
         SUM(CASE WHEN \`programDetected\` = 'ETAP' THEN 1 ELSE 0 END) AS etapCount,
         SUM(CASE WHEN \`programDetected\` = 'SKM' THEN 1 ELSE 0 END) AS skmCount,
         SUM(CASE WHEN \`programDetected\` = 'PowerFactory' THEN 1 ELSE 0 END) AS pfCount,
         SUM(CASE WHEN \`programDetected\` = 'DIgSILENT' THEN 1 ELSE 0 END) AS dgCount,
         SUM(CASE WHEN \`programDetected\` = 'PowerWorld' THEN 1 ELSE 0 END) AS pwCount,
         SUM(CASE WHEN \`programDetected\` = 'Other' THEN 1 ELSE 0 END) AS otherCount
       FROM \`screenShareSessions\`
       WHERE \`startedAt\` >= DATE_SUB(CURDATE(), INTERVAL ? DAY)`,
      [days]
    );

    const r = (rows as Record<string, number>[])[0] ?? {};

    return {
      totalSessions: Number(r.totalSessions ?? 0),
      sessionsByProgram: {
        ETAP: Number(r.etapCount ?? 0),
        SKM: Number(r.skmCount ?? 0),
        PowerFactory: Number(r.pfCount ?? 0),
        DIgSILENT: Number(r.dgCount ?? 0),
        PowerWorld: Number(r.pwCount ?? 0),
        Other: Number(r.otherCount ?? 0),
      },
      uniqueUsers: Number(r.uniqueUsers ?? 0),
      avgFramesPerSession: Number(r.avgFrames ?? 0),
      byokRequiredCount: 0, // Would need cross-reference with BYOK table
    };
  } catch (err) {
    logger.warn("[ScreenSession] Failed to get stats", {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      totalSessions: 0,
      sessionsByProgram: {
        ETAP: 0,
        SKM: 0,
        PowerFactory: 0,
        DIgSILENT: 0,
        PowerWorld: 0,
        Other: 0,
      },
      uniqueUsers: 0,
      avgFramesPerSession: 0,
      byokRequiredCount: 0,
    };
  }
}

/**
 * Get daily session counts for trend charts (admin dashboard).
 */
export interface DailySessionCount {
  date: string;
  count: number;
}

export async function getDailySessionCounts(days = 30): Promise<DailySessionCount[]> {
  try {
    const [rows] = await pool.execute(
      `SELECT DATE(\`startedAt\`) AS \`date\`, COUNT(*) AS \`count\`
       FROM \`screenShareSessions\`
       WHERE \`startedAt\` >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
       GROUP BY DATE(\`startedAt\`)
       ORDER BY \`date\` ASC`,
      [days]
    );
    return (rows as DailySessionCount[]).map((r) => ({
      date: r.date,
      count: Number(r.count),
    }));
  } catch (err) {
    logger.warn("[ScreenSession] Failed to get daily counts", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}