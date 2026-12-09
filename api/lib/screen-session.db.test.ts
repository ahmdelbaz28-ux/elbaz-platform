/**
 * DB-logic tests for the screen-session tracker with a MOCKED pool
 * (offline, per the repo's pure-module test convention). Covers the
 * review fixes of 2026-12-09:
 *   - endScreenSession ownership (UPDATE matches id + userId) + clamping
 *   - updateUserOpenSessionProgram (open-session lookup + skip when none)
 *   - quota counters + stats fail-open paths
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock is hoisted — the mock fn must be created inside vi.hoisted.
const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../queries/connection.js", () => ({
  pool: { execute: executeMock },
}));

import { endScreenSession, getUserSessionCountToday, updateUserOpenSessionProgram, type ElectricalProgram } from "./screen-session.js";

describe("screen-session.endScreenSession (ownership + clamping)", () => {
  beforeEach(() => executeMock.mockReset());

  it("scopes the UPDATE to the owning user", async () => {
    executeMock.mockResolvedValueOnce([{ affectedRows: 1, insertId: 0 }]);
    const res = await endScreenSession(42, 7, 12, "ETAP");
    const [sql, params] = executeMock.mock.calls[0];
    expect(sql).toContain("`userId` = ?");
    expect(params).toEqual([12, "ETAP", 42, 7]);
    expect(res).toEqual({ ok: true, sessionId: 42, frameCount: 12, programDetected: "ETAP" });
  });

  it("reports ok:false when no row belongs to the caller (IDOR guard)", async () => {
    executeMock.mockResolvedValueOnce([{ affectedRows: 0, insertId: 0 }]);
    const res = await endScreenSession(42, 8, 12, "Other");
    expect(res.ok).toBe(false);
  });

  it("clamps invalid frameCount to 0 and unknown program to Other", async () => {
    executeMock.mockResolvedValueOnce([{ affectedRows: 1 }]);
    const res = await endScreenSession(42, 7, -5, "Hack" as unknown as ElectricalProgram);
    const [, params] = executeMock.mock.calls[0];
    expect(params[0]).toBe(0);
    expect(params[1]).toBe("Other");
    expect(res.frameCount).toBe(0);
    expect(res.programDetected).toBe("Other");
  });

  it("clamps huge frameCount above the 200k cap", async () => {
    executeMock.mockResolvedValueOnce([{ affectedRows: 1 }]);
    await endScreenSession(42, 7, 500_000, "Other");
    expect(executeMock.mock.calls[0][1][0]).toBe(0);
  });

  it("rejects non-positive ids without touching the pool", async () => {
    await expect(endScreenSession(0, 7, 1, "Other")).rejects.toThrow();
    await expect(endScreenSession(42, -1, 1, "Other")).rejects.toThrow();
    expect(executeMock).not.toHaveBeenCalled();
  });
});

describe("screen-session.updateUserOpenSessionProgram", () => {
  beforeEach(() => executeMock.mockReset());

  it("stamps the most recent OPEN session", async () => {
    executeMock
      .mockResolvedValueOnce([[{ id: 99 }]])
      .mockResolvedValueOnce([{ affectedRows: 1 }]);
    await updateUserOpenSessionProgram(7, "SKM");
    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(executeMock.mock.calls[0][1]).toEqual([7]);
    expect(executeMock.mock.calls[1][1]).toEqual(["SKM", 99]);
  });

  it("does nothing when the user has no open session", async () => {
    executeMock.mockResolvedValueOnce([[]]);
    await updateUserOpenSessionProgram(7, "SKM");
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it("swallows DB errors (best-effort by design)", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    await expect(updateUserOpenSessionProgram(7, "SKM")).resolves.toBeUndefined();
  });
});

describe("screen-session.getUserSessionCountToday (fail-open)", () => {
  beforeEach(() => executeMock.mockReset());

  it("counts today's rows for the user", async () => {
    executeMock.mockResolvedValueOnce([[{ cnt: 3 }]]);
    expect(await getUserSessionCountToday(7)).toBe(3);
    expect(executeMock.mock.calls[0][1]).toEqual([7, expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)]);
  });

  it("returns 0 on DB failure (quota checks stay fail-open)", async () => {
    executeMock.mockRejectedValueOnce(new Error("db down"));
    expect(await getUserSessionCountToday(7)).toBe(0);
  });
});
