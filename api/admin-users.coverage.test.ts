/**
 * WAVE-C COVERAGE — api/admin-users.ts
 *
 * Executes the user-management + approval-gate procedures against the
 * established fake-db pattern (mocked middleware/context/approval/email-drip/
 * env/cache libs, drizzle-shaped fake keyed by table identity). Pins:
 *   • paginated users list + pending queue payloads,
 *   • updateUserRole: no-op, promotion, demote (affectedRows lane), the
 *     last-admin guard (conditional UPDATE returns 0 rows + re-read) and the
 *     already-demoted success lane — each with the auth-cache eviction,
 *   • approve/reject single decisions incl. not_found / not_pending errors
 *     and the deferred welcome drip,
 *   • bulk approve/reject through the shared runner (dedupe, skip entries),
 *   • resendApprovalEmail configuration/状态 guards, emailDeliveryLog
 *     ledger read + boot-race degrade, reopenApproval protection guards,
 *   • the approvalGate switch (read + single-statement UPSERT + dual eviction).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Module-load mocks ────────────────────────────────────────────────────────
const procedure = vi.hoisted(() => () => {
  const builder = {
    input: () => builder,
    use: () => builder,
    mutation: (handler: unknown) => handler,
    query: (handler: unknown) => handler,
  };
  return builder;
});
vi.mock("./middleware", () => ({
  adminQuery: procedure(),
  adminMutation: procedure(),
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

const evictUserAuthCache = vi.hoisted(() => vi.fn());
const evictAllUserAuthCache = vi.hoisted(() => vi.fn());
vi.mock("./context.js", () => ({ evictUserAuthCache, evictAllUserAuthCache }));

const decideApproval = vi.hoisted(() => vi.fn());
const notifyAdminsOfRegistration = vi.hoisted(() => vi.fn(async () => undefined));
const adminAlertEmail = vi.hoisted(() => vi.fn(() => "owner@example.com"));
const maybeSendWelcomeEmail = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/approval", async () => {
  const { z } = await import("zod");
  return {
    decideApproval,
    notifyAdminsOfRegistration,
    adminAlertEmail,
    bulkDecisionInputSchema: z.array(z.number().int().positive()).min(1).max(200),
    summarizeBulkResults: (entries: ReadonlyArray<{ userId: number; result: { ok: boolean; reason?: string } }>) => {
      const decidedIds: number[] = [];
      const skipped: Array<{ userId: number; reason: string }> = [];
      for (const { userId, result } of entries) {
        if (result.ok) decidedIds.push(userId);
        else skipped.push({ userId, reason: result.reason ?? "not_pending" });
      }
      return { decided: decidedIds.length, decidedIds, skipped };
    },
  };
});
vi.mock("./lib/approval-gate-config", () => ({ getApprovalGateConfig: vi.fn() }));
const invalidateSettingsCache = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/cache", () => ({ invalidateSettingsCache }));
vi.mock("./lib/email-drip", () => ({ maybeSendWelcomeEmail }));
vi.mock("./lib/env", () => ({
  env: {
    FRONTEND_URL: "https://test.example.com",
    RESEND_FROM_EMAIL: "noreply@test.example.com",
    isProduction: false,
  },
}));

import { users } from "@db/schema";
import { adminUsersProcedures as AdminUsersRouterModule } from "./admin-users";
/** The vi.hoisted middleware mock swaps every admin procedure for its raw
 *  handler at runtime, so call sites drive them with {ctx, input} alone —
 *  cast away the tRPC Procedure __call typing for the test harness. */
const P = AdminUsersRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: {
  rows?: Array<[unknown, Row[][]]>;
  insertResults?: Row[][];
  updateResults?: Row[][];
  executeResult?: unknown;
} = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const updateResults = plan.updateResults ?? [];
  const executeResult = plan.executeResult ?? [[]];
  const writes: Array<{
    kind: "insert" | "update" | "delete" | "execute";
    table?: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];
  const selectCursor = new Map<unknown, number>();
  let updateCursor = 0;

  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      from: (table: unknown) => {
        const idx = selectCursor.get(table) ?? 0;
        selectCursor.set(table, idx + 1);
        const builder = {
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          offset: () => builder,
          groupBy: () => builder,
          innerJoin: () => builder,
          leftJoin: () => builder,
          then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
            const queue = rowsByTable.get(table);
            const rows =
              !queue || queue.length === 0 ? [] : queue[Math.min(idx, queue.length - 1)];
            Promise.resolve(rows).then(res, rej);
          },
        };
        return builder;
      },
    }),
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
          return Promise.resolve(
            updateResults.length === 0
              ? [{}]
              : updateResults[Math.min(updateCursor++, updateResults.length - 1)],
          );
        },
      }),
    }),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    execute: (_query?: unknown) => {
      writes.push({ kind: "execute" });
      return Promise.resolve(executeResult);
    },
  };
  return { db, writes };
}

const ADMIN_CTX = { user: { id: 1, username: "owner", role: "admin" } };

beforeEach(() => {
  vi.clearAllMocks();
  decideApproval.mockReset();
});

// ─── users list / pendingApprovals ───────────────────────────────────────────
describe("admin-users — list queries", () => {
  it("users returns the page rows plus the total from the parallel count select", async () => {
    const { db } = makeDb({
      rows: [[users, [[{ total: 25 }], [{ id: 2, username: "a" }, { id: 3, username: "b" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await P.users({ input: { page: 2, limit: 2 } })) as unknown as { items: unknown[]; total: number };
    expect(out.items).toHaveLength(2);
    expect(out.total).toBe(25);
  });

  it("users defaults to page 1 / limit 20 without input", async () => {
    const { db } = makeDb({ rows: [[users, [[{ total: null }], []]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.users({ input: undefined });
    expect(out).toEqual({ items: [], total: 0 }); // `total ?? 0` — NULL count falls back
  });

  it("pendingApprovals returns the queue rows plus the pending total", async () => {
    const { db } = makeDb({
      rows: [[users, [[{ id: 7, username: "newcomer", emailVerifiedAt: null }], [{ pending: 3 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await P.pendingApprovals({})) as unknown as { items: unknown[]; total: number };
    expect(out.items).toEqual([{ id: 7, username: "newcomer", emailVerifiedAt: null }]);
    expect(out.total).toBe(3);
  });
});

// ─── updateUserRole ──────────────────────────────────────────────────────────
describe("admin-users — updateUserRole", () => {
  it("throws NOT_FOUND for a missing user", async () => {
    const { db } = makeDb({ rows: [[users, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      P.updateUserRole({ ctx: ADMIN_CTX, input: { userId: 9, role: "admin" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "User not found" });
  });

  it("is a no-op (no write, no eviction) when the role already matches", async () => {
    const { db, writes } = makeDb({ rows: [[users, [[{ id: 9, role: "admin", tokenVersion: 2 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.updateUserRole({ ctx: ADMIN_CTX, input: { userId: 9, role: "admin" } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
    expect(evictUserAuthCache).not.toHaveBeenCalled();
  });

  it("promotes a user→admin with a tokenVersion bump and evicts the auth cache", async () => {
    const { db, writes } = makeDb({
      rows: [[users, [[{ id: 9, role: "user", tokenVersion: 4 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.updateUserRole({ ctx: ADMIN_CTX, input: { userId: 9, role: "admin" } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(1);
    expect(writes[0].set).toMatchObject({ role: "admin", tokenVersion: 5 });
    expect(evictUserAuthCache).toHaveBeenCalledWith(9);
  });

  it("demotes admin→user when the guarded UPDATE affects one row", async () => {
    const { db, writes } = makeDb({
      rows: [[users, [[{ id: 9, role: "admin", tokenVersion: 0 }]]]],
      updateResults: [[{ affectedRows: 1 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.updateUserRole({ ctx: ADMIN_CTX, input: { userId: 9, role: "user" } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(1);
    expect(writes[0].set).toMatchObject({ role: "user", tokenVersion: 1 });
    expect(evictUserAuthCache).toHaveBeenCalledWith(9);
  });

  it("refuses to demote the LAST admin (0 affected rows + re-read still admin)", async () => {
    const { db, writes } = makeDb({
      rows: [[users, [[{ id: 9, role: "admin", tokenVersion: 0 }]]]],
      updateResults: [[{ affectedRows: 0 }]],
    });
    getDbMock.mockReturnValue(db);
    await expect(
      P.updateUserRole({ ctx: ADMIN_CTX, input: { userId: 9, role: "user" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(writes).toHaveLength(1); // only the guarded UPDATE, never an unconditional demote
    expect(evictUserAuthCache).not.toHaveBeenCalled();
  });

  it("reports success when 0 affected rows means a concurrent demote already won", async () => {
    const { db } = makeDb({
      rows: [[users, [[{ id: 9, role: "admin", tokenVersion: 0 }], [{ role: "user" }]]]],
      updateResults: [[{ affectedRows: 0 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.updateUserRole({ ctx: ADMIN_CTX, input: { userId: 9, role: "user" } });
    expect(out).toEqual({ success: true });
    expect(evictUserAuthCache).toHaveBeenCalledWith(9);
  });
});

// ─── approve / reject ────────────────────────────────────────────────────────
describe("admin-users — single approval decisions", () => {
  const TARGET_ROW = {
    username: "newcomer", name: "New Comer", email: "new@x.com", role: "user", approvalStatus: "pending",
  };

  it("approveUser throws NOT_FOUND when the target row is missing", async () => {
    const { db } = makeDb({ rows: [[users, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.approveUser({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "User not found",
    });
    expect(decideApproval).not.toHaveBeenCalled();
  });

  it("approveUser runs the decision state machine and kicks off the deferred welcome drip", async () => {
    const { db } = makeDb({ rows: [[users, [[TARGET_ROW]]]] });
    getDbMock.mockReturnValue(db);
    decideApproval.mockResolvedValue({ ok: true, status: "approved", decidedAt: new Date() });
    const out = await P.approveUser({ ctx: ADMIN_CTX, input: { userId: 5 } });
    expect(out).toEqual({ success: true, status: "approved" });
    expect(decideApproval).toHaveBeenCalledWith({
      userId: 5, action: "approve", adminUserId: 1, source: "dashboard",
    });
    expect(maybeSendWelcomeEmail).toHaveBeenCalledWith(5, "newcomer", "new@x.com", "New Comer");
  });

  it("approveUser maps decideApproval failures to NOT_FOUND / BAD_REQUEST", async () => {
    const { db } = makeDb({ rows: [[users, [[TARGET_ROW]]]] });
    getDbMock.mockReturnValue(db);
    decideApproval.mockResolvedValue({ ok: false, reason: "not_found" });
    await expect(P.approveUser({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    decideApproval.mockResolvedValue({ ok: false, reason: "not_pending" });
    await expect(P.approveUser({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "هذا الحساب ليس في انتظار الموافقة",
    });
    expect(maybeSendWelcomeEmail).not.toHaveBeenCalled();
  });

  it("rejectUser succeeds through the same state machine (admin-protected rows are rejected upstream)", async () => {
    const { db } = makeDb();
    getDbMock.mockReturnValue(db);
    decideApproval.mockResolvedValue({ ok: true, status: "rejected", decidedAt: new Date() });
    const out = await P.rejectUser({ ctx: ADMIN_CTX, input: { userId: 5 } });
    expect(out).toEqual({ success: true, status: "rejected" });
    expect(decideApproval).toHaveBeenCalledWith({
      userId: 5, action: "reject", adminUserId: 1, source: "dashboard",
    });
  });

  it("rejectUser refuses admins and non-pending rows with the protective BAD_REQUEST", async () => {
    const { db } = makeDb();
    getDbMock.mockReturnValue(db);
    decideApproval.mockResolvedValue({ ok: false, reason: "not_found" });
    await expect(P.rejectUser({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    decideApproval.mockResolvedValue({ ok: false, reason: "not_pending" });
    await expect(P.rejectUser({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "لا يمكن رفض هذا الحساب في حالته الحالية (حسابات المشرفين محمية)",
    });
  });
});

// ─── bulk decisions ──────────────────────────────────────────────────────────
describe("admin-users — bulk decisions", () => {
  it("bulkApproveUsers collapses duplicates, fans out per-row decisions and drips welcome emails", async () => {
    const { db } = makeDb({ rows: [[users, [[{ id: 5, username: "u5", name: null, email: "u5@x.com" }, { id: 6, username: "u6", name: "Six", email: null }]]]] });
    getDbMock.mockReturnValue(db);
    decideApproval
      .mockResolvedValueOnce({ ok: true, status: "approved", decidedAt: new Date() })
      .mockResolvedValueOnce({ ok: true, status: "approved", decidedAt: new Date() });
    const out = await P.bulkApproveUsers({ ctx: ADMIN_CTX, input: { userIds: [5, 6, 5] } });
    // The runner dedupes to [5, 6]; both approved here.
    expect(out).toEqual({
      success: true,
      action: "approve",
      total: 2,
      decided: 2,
      decidedIds: [5, 6],
      skipped: [],
    });
    expect(decideApproval).toHaveBeenCalledTimes(2);
    // Welcome drip fires only for decided users WITH an email snapshot:
    expect(maybeSendWelcomeEmail).toHaveBeenCalledTimes(1);
    expect(maybeSendWelcomeEmail).toHaveBeenCalledWith(5, "u5", "u5@x.com", "u5"); // null name → username fallback
    // user 6 has email:null → drip skipped, decision still applied
    expect(maybeSendWelcomeEmail).not.toHaveBeenCalledWith(6, "u6", null, "u6");
  });

  it("bulkRejectUsers degrades bad rows to skip entries and never aborts the batch", async () => {
    const { db } = makeDb({ rows: [[users, [[{ id: 5, username: "u5", name: "Five", email: "u5@x.com" }]]]] });
    getDbMock.mockReturnValue(db);
    decideApproval
      .mockResolvedValueOnce({ ok: false, reason: "not_found" })
      .mockResolvedValueOnce({ ok: true, status: "rejected", decidedAt: new Date() });
    const out = await P.bulkRejectUsers({ ctx: ADMIN_CTX, input: { userIds: [42, 5] } });
    expect(out).toEqual({
      success: true,
      action: "reject",
      total: 2,
      decided: 1,
      decidedIds: [5],
      skipped: [{ userId: 42, reason: "not_found" }],
    });
    // reject lane never drips welcome emails
    expect(maybeSendWelcomeEmail).not.toHaveBeenCalled();
  });
});

// ─── resendApprovalEmail / emailDeliveryLog ──────────────────────────────────
describe("admin-users — approval email tooling", () => {
  it("resendApprovalEmail requires ADMIN_ALERT_EMAIL to be configured", async () => {
    adminAlertEmail.mockReturnValueOnce(null as unknown as string);
    await expect(P.resendApprovalEmail({ input: { userId: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "لم يُضبط بريد التنبيه (ADMIN_ALERT_EMAIL) على الخادم",
    });
    expect(getDbMock).not.toHaveBeenCalled();
  });

  it("resendApprovalEmail throws NOT_FOUND for a missing user and BAD_REQUEST for a decided one", async () => {
    const { db } = makeDb({ rows: [[users, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.resendApprovalEmail({ input: { userId: 5 } })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const { db: db2 } = makeDb({
      rows: [[users, [[{ username: "u", name: "n", email: "u@x.com", approvalStatus: "approved" }]]]],
    });
    getDbMock.mockReturnValue(db2);
    await expect(P.resendApprovalEmail({ input: { userId: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "هذا الحساب ليس في انتظار الموافقة",
    });
    expect(notifyAdminsOfRegistration).not.toHaveBeenCalled();
  });

  it("resendApprovalEmail re-fires the owner alert for a pending account", async () => {
    const { db } = makeDb({
      rows: [[users, [[{ username: "u", name: "n", email: "u@x.com", approvalStatus: "pending" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.resendApprovalEmail({ input: { userId: 5 } });
    expect(out).toEqual({ success: true });
    expect(notifyAdminsOfRegistration).toHaveBeenCalledWith({
      userId: 5, username: "u", name: "n", email: "u@x.com",
      frontendUrl: "https://test.example.com",
    });
  });

  it("emailDeliveryLog maps the ledger rows and finds the last approval alert", async () => {
    const { db } = makeDb({
      executeResult: [[
        { id: 2, at: "2026-01-02", class: "approval-alert", toMasked: "o***@x.com", ok: 1, providerStatus: "sent", reason: null },
        { id: 1, at: "2026-01-01", class: "welcome", toMasked: "u***@x.com", ok: 0, providerStatus: null, reason: "smtp down" },
      ]],
    });
    getDbMock.mockReturnValue(db);
    const out = (await P.emailDeliveryLog({})) as unknown as { items: Array<Record<string, unknown>>; lastAlert: Record<string, unknown> | null; fromEmail: string };
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toEqual({
      id: 2, at: "2026-01-02", class: "approval-alert", toMasked: "o***@x.com",
      ok: true, providerStatus: "sent", reason: null,
    });
    expect(out.items[1].ok).toBe(false);
    expect(out.lastAlert).toMatchObject({ id: 2, class: "approval-alert" });
    expect(out.fromEmail).toBe("noreply@test.example.com");
  });

  it("emailDeliveryLog degrades to an empty list when the ledger table does not exist yet", async () => {
    const { db } = makeDb();
    (db as unknown as { execute: () => Promise<unknown> }).execute = () =>
      Promise.reject(new Error("Table 'email_delivery_log' doesn't exist"));
    getDbMock.mockReturnValue(db);
    const out = await P.emailDeliveryLog({});
    expect(out).toEqual({ items: [], lastAlert: null, fromEmail: "noreply@test.example.com" });
  });
});

// ─── reopenApproval / gate switch ────────────────────────────────────────────
describe("admin-users — reopenApproval", () => {
  it("throws NOT_FOUND for a missing user", async () => {
    const { db } = makeDb({ rows: [[users, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.reopenApproval({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses to re-gate an admin account", async () => {
    const { db, writes } = makeDb({
      rows: [[users, [[{ username: "a", name: "n", email: "a@x.com", role: "admin", approvalStatus: "approved", tokenVersion: 1 }]]]],
    });
    getDbMock.mockReturnValue(db);
    await expect(P.reopenApproval({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "لا يمكن إعادة فتح مراجعة حسابات المشرفين",
    });
    expect(writes).toHaveLength(0);
  });

  it("refuses an account that is already pending", async () => {
    const { db, writes } = makeDb({
      rows: [[users, [[{ username: "a", name: "n", email: "a@x.com", role: "user", approvalStatus: "pending", tokenVersion: 1 }]]]],
    });
    getDbMock.mockReturnValue(db);
    await expect(P.reopenApproval({ ctx: ADMIN_CTX, input: { userId: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "هذا الحساب بانتظار المراجعة بالفعل",
    });
    expect(writes).toHaveLength(0);
  });

  it("re-gates an approved account: pending reset, tokenVersion bump, cache eviction, owner alert", async () => {
    const { db, writes } = makeDb({
      rows: [[users, [[{ username: "a", name: "n", email: "a@x.com", role: "user", approvalStatus: "approved", tokenVersion: 3 }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.reopenApproval({ ctx: ADMIN_CTX, input: { userId: 5 } });
    expect(out).toEqual({ success: true, status: "pending" });
    expect(writes[0].set).toMatchObject({
      approvalStatus: "pending",
      approvalDecidedAt: null,
      approvalDecidedByUserId: null,
      tokenVersion: 4, // live session killed
    });
    expect(evictUserAuthCache).toHaveBeenCalledWith(5);
    expect(notifyAdminsOfRegistration).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 5, username: "a", frontendUrl: "https://test.example.com" }),
    );
  });
});

describe("admin-users — approval gate switch", () => {
  it("approvalGate exposes the config reader result", async () => {
    const { getApprovalGateConfig } = await import("./lib/approval-gate-config");
    vi.mocked(getApprovalGateConfig).mockResolvedValue({ enabled: false } as never);
    const out = await P.approvalGate({});
    expect(out).toEqual({ enabled: false });
  });

  it("setApprovalGate writes the settings UPSERT and evicts BOTH caches", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    const out = await P.setApprovalGate({ ctx: ADMIN_CTX, input: { enabled: false } });
    expect(out).toEqual({ success: true, enabled: false });
    expect(writes[0].kind).toBe("execute");
    expect(invalidateSettingsCache).toHaveBeenCalledOnce();
    expect(evictAllUserAuthCache).toHaveBeenCalledOnce();
  });
});
