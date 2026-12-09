/**
 * DB-logic tests for the screen-session tracker's ADMIN/REPORTING functions
 * with a MOCKED pool (offline). Complements screen-session.db.test.ts —
 * covers the aggregate stats + trend + history paths (coverage gate round 2).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock is hoisted — the mock fn must be created inside vi.hoisted.
const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../queries/connection.js", () => ({
  pool: { execute: executeMock },
}));

import {
  getDailySessionCounts,
  getSessionQuotaStatus,
  getSessionStats,
  getUserRecentSessions,
  requiresByokForScreenShare,
  startScreenSession,
} from "./screen-session.js";

describe("screen-session.startScreenSession", () => {
  beforeEach(() => executeMock.mockReset());

  it("counts today, then inserts a session row", async () => {
    executeMock
      .mockResolvedValueOnce([[{ cnt: 2 }]])
      .mockResolvedValueOnce([{ affectedRows: 1, insertId: 55 }]);
    const res = await startScreenSession(7);
    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({
      ok: true,
      sessionId: 55,
      sessionsUsedToday: 3,
      sessionsRemaining: 2, // 5 - (2 existing + 1 just started)
      requiresByok: false,
    });
  });

  it("flags requiresByok once the free limit is reached", async () => {
    executeMock
      .mockResolvedValueOnce([[{ cnt: 5 }]])
      .mockResolvedValueOnce([{ affectedRows: 1, insertId: 56 }]);
    const res = await startScreenSession(7);
    expect(res.requiresByok).toBe(true);
    expect(res.sessionsRemaining).toBe(0);
  });

  it("returns db_error on failure (never throws to the caller)", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    const res = await startScreenSession(7);
    expect(res).toMatchObject({ ok: false, reason: "db_error" });
  });

  it("rejects non-positive userId without touching the pool", async () => {
    const res = await startScreenSession(0);
    expect(res).toMatchObject({ ok: false, reason: "unauthorized" });
    expect(executeMock).not.toHaveBeenCalled();
  });
});

describe("screen-session.getSessionQuotaStatus / requiresByokForScreenShare", () => {
  beforeEach(() => executeMock.mockReset());

  it("reports remaining quota", async () => {
    executeMock.mockResolvedValueOnce([[{ cnt: 4 }]]);
    const status = await getSessionQuotaStatus(7);
    expect(status).toEqual({
      sessionsUsedToday: 4,
      sessionsRemaining: 1,
      requiresByok: false,
      limit: 5,
    });
    expect(await requiresByokForScreenShare(7)).toBe(false);
  });

  it("requires BYOK at/above the limit", async () => {
    executeMock.mockResolvedValueOnce([[{ cnt: 5 }]]);
    expect(await requiresByokForScreenShare(7)).toBe(true);
  });

  it("fail-open: a DB error reads as 0 used (never locks users out)", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    const status = await getSessionQuotaStatus(7);
    expect(status.sessionsUsedToday).toBe(0);
    expect(status.requiresByok).toBe(false);
  });
});

describe("screen-session.getSessionStats (admin report)", () => {
  beforeEach(() => executeMock.mockReset());

  it("maps the aggregate row into the stats shape", async () => {
    executeMock.mockResolvedValueOnce([
      [
        {
          totalSessions: 30,
          uniqueUsers: 8,
          avgFrames: 12.5,
          etapCount: 10,
          skmCount: 6,
          pfCount: 5,
          dgCount: 4,
          pwCount: 3,
          otherCount: 2,
        },
      ],
    ]);
    const stats = await getSessionStats(7);
    expect(stats).toEqual({
      totalSessions: 30,
      uniqueUsers: 8,
      avgFramesPerSession: 12.5,
      sessionsByProgram: {
        ETAP: 10,
        SKM: 6,
        PowerFactory: 5,
        DIgSILENT: 4,
        PowerWorld: 3,
        Other: 2,
      },
      byokRequiredCount: 0,
    });
  });

  it("handles an empty window (null aggregate row)", async () => {
    executeMock.mockResolvedValueOnce([[{}]]);
    const stats = await getSessionStats(7);
    expect(stats.totalSessions).toBe(0);
    expect(stats.sessionsByProgram.ETAP).toBe(0);
    expect(stats.uniqueUsers).toBe(0);
  });

  it("fail-open: DB errors report zeros", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    const stats = await getSessionStats(7);
    expect(stats.totalSessions).toBe(0);
    expect(stats.avgFramesPerSession).toBe(0);
  });
});

describe("screen-session.getDailySessionCounts (trend chart)", () => {
  beforeEach(() => executeMock.mockReset());

  it("maps rows to {date,count}", async () => {
    executeMock.mockResolvedValueOnce([
      [
        { date: "2026-12-07", count: 12 },
        { date: "2026-12-08", count: 7 },
      ],
    ]);
    expect(await getDailySessionCounts(30)).toEqual([
      { date: "2026-12-07", count: 12 },
      { date: "2026-12-08", count: 7 },
    ]);
  });

  it("fail-open: DB errors produce an empty series", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    expect(await getDailySessionCounts(30)).toEqual([]);
  });
});

describe("screen-session.getUserRecentSessions (history)", () => {
  beforeEach(() => executeMock.mockReset());

  it("normalizes timestamps to Date objects", async () => {
    const startedAt = "2026-12-09T08:30:00.000Z";
    const endedAt = "2026-12-09T08:45:00.000Z";
    executeMock.mockResolvedValueOnce([
      [{ id: 1, userId: 7, startedAt, endedAt, frameCount: 9, programDetected: "ETAP", quotaKey: "7#screen" }],
    ]);
    const sessions = await getUserRecentSessions(7, 50);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].startedAt).toBeInstanceOf(Date);
    expect(sessions[0].endedAt).toBeInstanceOf(Date);
    expect(sessions[0].frameCount).toBe(9);
  });

  it("keeps endedAt null for still-open sessions", async () => {
    executeMock.mockResolvedValueOnce([
      [{ id: 2, userId: 7, startedAt: "2026-12-09T09:00:00.000Z", endedAt: null, frameCount: 0, programDetected: "Other", quotaKey: "7#screen" }],
    ]);
    const sessions = await getUserRecentSessions(7);
    expect(sessions[0].endedAt).toBeNull();
  });

  it("fail-open: DB errors produce an empty history", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    expect(await getUserRecentSessions(7)).toEqual([]);
  });
});
