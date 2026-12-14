/**
 * COVERAGE WAVE B — promo-tsrp-router.ts executing tests (the REST).
 *
 * promo-delete-guard.test.ts already covers countPromoReferences' three basic
 * branches; promo-internal-replay.test.ts covers the Hono promo-router. This
 * suite executes the ADMIN tRPC surface around them:
 *   • list — full status mapping (inactive/scheduled/expired/used_up/active)
 *     and the Date-vs-string serialization contract;
 *   • create — UNAUTHORIZED caller, duplicate code CONFLICT, invalid dates,
 *     success insert with normalized code;
 *   • update — NOT_FOUND, percentage>100 guard, duplicate-code CONFLICT,
 *     invalid validFrom/expiresAt, empty-string expiry → NULL, empty update,
 *     full-field success;
 *   • delete — hard-delete only for a truly unused code; deactivate when
 *     usage rows OR payment references OR a non-zero usedCounter exist;
 *   • countPromoReferences — the both-present edge (usage + payments).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  authedQuery: procedure(),
  authMutation: procedure(),
  authQuery: procedure(),
  publicQuery: procedure(),
  publicMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection", () => ({ getDb: getDbMock, withTransaction: vi.fn(), db: getDbMock }));

import { payments, promoCodes } from "@db/schema";
import { countPromoReferences, promoRouter } from "./promo-tsrp-router";

// ── Fake drizzle-shaped db (FIFO select queue + recorded writes) ─────────
interface WriteRec {
  table: unknown;
  values?: unknown;
  set?: unknown;
  deleted?: boolean;
}

type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.orderBy = () => fakeQuery(rows);
  return base;
}

function fakeDb(opts: { selects?: unknown[][] } = {}) {
  const state = { inserts: [] as WriteRec[], updates: [] as WriteRec[], deletes: [] as WriteRec[] };
  const pendingSelects = [...(opts.selects ?? [])];
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => {
        const rows = pendingSelects.length > 0 ? (pendingSelects.shift() as unknown[]) : [];
        return fakeQuery(rows);
      },
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        state.inserts.push({ table, values });
        return Promise.resolve([{ insertId: 1 }]);
      },
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        where: (_where: unknown) => {
          state.updates.push({ table, set });
          return Promise.resolve([{ affectedRows: 1 }]);
        },
      }),
    }),
    delete: (table: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      where: (_where: unknown) => {
        state.deletes.push({ table, deleted: true });
        return Promise.resolve([{ affectedRows: 1 }]);
      },
    }),
    state,
  };
  return db;
}

let currentDb: ReturnType<typeof fakeDb>;

const call = (name: keyof typeof promoRouter, args: { ctx?: unknown; input?: unknown } = {}) =>
  (promoRouter[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: { id: 1, username: "admin", role: "admin" } },
    input: args.input,
  });

beforeEach(() => {
  currentDb = fakeDb();
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("promo admin list — computed status + serialization", () => {
  const HOUR = 3_600_000;

  it("maps every lifecycle state correctly (inactive wins over dates; used_up over maxUses)", async () => {
    const now = Date.now();
    const rows = [
      { id: 1, code: "OFF", discountValue: "10", discountType: "fixed", isActive: false, validFrom: new Date(now + HOUR), validUntil: null, maxUses: null, usedCount: 0, createdAt: new Date(now) },
      { id: 2, code: "LATER", discountValue: "15", discountType: "percentage", isActive: true, validFrom: new Date(now + HOUR), validUntil: null, maxUses: null, usedCount: 0, createdAt: new Date(now) },
      { id: 3, code: "OLD", discountValue: "20", discountType: "percentage", isActive: true, validFrom: new Date(now - 2 * HOUR), validUntil: new Date(now - HOUR), maxUses: null, usedCount: 0, createdAt: new Date(now) },
      { id: 4, code: "DONE", discountValue: "25", discountType: "fixed", isActive: true, validFrom: new Date(now - 2 * HOUR), validUntil: null, maxUses: 5, usedCount: 5, createdAt: new Date(now) },
      { id: 5, code: "LIVE", discountValue: "5", discountType: "fixed", isActive: true, validFrom: null, validUntil: null, maxUses: null, usedCount: 0, createdAt: new Date(now) },
    ];
    currentDb = fakeDb({ selects: [rows] });
    const result = (await call("list")) as Array<{ id: string; status: string }>;
    expect(result.map((r) => r.status)).toEqual(["inactive", "scheduled", "expired", "used_up", "active"]);
    expect(result.map((r) => r.id)).toEqual(["1", "2", "3", "4", "5"]); // id serialized as string
  });

  it("serializes Date fields as ISO strings and missing dates as empty strings", async () => {
    const created = new Date("2026-01-15T10:00:00.000Z");
    currentDb = fakeDb({
      selects: [
        [
          { id: 5, code: "LIVE", discountValue: "5.00", discountType: "fixed", isActive: true, validFrom: null, validUntil: null, maxUses: null, usedCount: 0, createdAt: created },
        ],
      ],
    });
    const result = (await call("list")) as Array<Record<string, unknown>>;
    expect(result[0]).toMatchObject({
      id: "5",
      discount: 5,
      maxUses: 0,
      usedCount: 0,
      isActive: true,
      validFrom: "",
      validUntil: "",
      createdAt: "2026-01-15T10:00:00.000Z",
    });
  });
});

describe("promo admin create", () => {
  it("an unauthenticated caller is refused even below the (mocked) middleware", async () => {
    await expect(call("create", { ctx: { user: undefined }, input: { code: "SAVE20", discount: 10, type: "fixed", maxUses: 5 } }))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("a duplicate (case-insensitive) code → CONFLICT, nothing inserted", async () => {
    currentDb = fakeDb({ selects: [[{ id: 9 }]] });
    await expect(
      call("create", { input: { code: "  save20  ", discount: 10, type: "fixed", maxUses: 5 } }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "Promo code already exists" });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("an invalid validFrom date → BAD_REQUEST", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(
      call("create", { input: { code: "SAVE20", discount: 10, type: "fixed", maxUses: 5, validFrom: "not-a-date" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invalid validFrom date" });
  });

  it("an invalid expiresAt date → BAD_REQUEST", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(
      call("create", { input: { code: "SAVE20", discount: 10, type: "fixed", maxUses: 5, expiresAt: "bogus" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invalid expiration date" });
  });

  it("success: code normalized to uppercase, values persisted verbatim, ownership recorded", async () => {
    currentDb = fakeDb({ selects: [[]] });
    const result = (await call("create", {
      input: { code: "  save20  ", discount: 25, type: "percentage", maxUses: 100, expiresAt: "2027-01-01T00:00:00Z" },
    })) as { success: boolean };

    expect(result).toEqual({ success: true });
    const insert = currentDb.state.inserts.find((i) => i.table === promoCodes)!;
    const values = insert.values as Record<string, unknown>;
    expect(values.code).toBe("SAVE20");
    expect(values.discountType).toBe("percentage");
    expect(values.discountValue).toBe("25");
    expect(values.maxUses).toBe(100);
    expect(values.createdBy).toBe(1);
    expect(values.isActive).toBe(true);
    expect(values.validUntil).toBeInstanceOf(Date);
  });
});

describe("promo admin update", () => {
  const CURRENT = { id: 5, discountType: "percentage", discountValue: "20" };

  it("unknown id → NOT_FOUND", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(call("update", { input: { id: 999, discount: 10 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Promo code not found",
    });
  });

  it("raising a percentage discount above 100 (type or value) → BAD_REQUEST", async () => {
    currentDb = fakeDb({ selects: [[CURRENT]] });
    await expect(call("update", { input: { id: 5, discount: 150 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Percentage discount cannot exceed 100%",
    });
    currentDb = fakeDb({ selects: [[{ ...CURRENT, discountType: "fixed", discountValue: "50" }]] });
    await expect(call("update", { input: { id: 5, type: "percentage", discount: 120 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("renaming onto an existing code → CONFLICT", async () => {
    currentDb = fakeDb({ selects: [[CURRENT], [{ id: 9 }]] });
    await expect(call("update", { input: { id: 5, code: " save20 " } })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Promo code already exists",
    });
    expect(currentDb.state.updates).toHaveLength(0);
  });

  it("invalid validFrom / expiresAt → BAD_REQUEST before the write", async () => {
    currentDb = fakeDb({ selects: [[CURRENT], []] });
    await expect(call("update", { input: { id: 5, validFrom: "nope" } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Invalid validFrom date",
    });
    currentDb = fakeDb({ selects: [[CURRENT], []] });
    await expect(call("update", { input: { id: 5, expiresAt: "nope" } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Invalid expiration date",
    });
  });

  it("an empty-string expiresAt clears validUntil (nullable expiry contract)", async () => {
    currentDb = fakeDb({ selects: [[CURRENT], []] });
    const result = (await call("update", { input: { id: 5, expiresAt: "" } })) as { success: boolean };
    expect(result.success).toBe(true);
    const set = currentDb.state.updates.find((u) => u.table === promoCodes)!.set as Record<string, unknown>;
    expect(set.validUntil).toBeNull();
  });

  it("an update with no recognized fields → BAD_REQUEST 'No fields to update'", async () => {
    currentDb = fakeDb({ selects: [[CURRENT]] });
    await expect(call("update", { input: { id: 5 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "No fields to update",
    });
    expect(currentDb.state.updates).toHaveLength(0);
  });

  it("success: every provided field lands in the UPDATE set (code normalized)", async () => {
    currentDb = fakeDb({ selects: [[CURRENT], []] });
    const result = (await call("update", {
      input: {
        id: 5,
        code: " newcode ",
        discount: 30,
        type: "fixed",
        maxUses: 10,
        isActive: false,
        validFrom: "2026-01-01T00:00:00Z",
        expiresAt: "2027-01-01T00:00:00Z",
      },
    })) as { success: boolean };

    expect(result).toEqual({ success: true });
    const set = currentDb.state.updates.find((u) => u.table === promoCodes)!.set as Record<string, unknown>;
    expect(set).toEqual({
      code: "NEWCODE",
      discountType: "fixed",
      discountValue: "30",
      maxUses: 10,
      isActive: false,
      validFrom: expect.any(Date),
      validUntil: expect.any(Date),
    });
  });
});

describe("promo admin delete — deactivate-vs-hard-delete decision", () => {
  it("unknown id → NOT_FOUND", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(call("delete", { input: { id: 999 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Promo code not found",
    });
  });

  it("a truly unused code (no usage, no payment refs, usedCount 0) is hard-deleted", async () => {
    currentDb = fakeDb({ selects: [[{ id: 7, usedCount: 0 }], [{ usageRows: 0 }], [{ paymentRefs: 0 }]] });
    const result = (await call("delete", { input: { id: 7 } })) as { success: boolean; deleted: boolean; deactivated: boolean };
    expect(result).toEqual({ success: true, deleted: true, deactivated: false });
    expect(currentDb.state.deletes.map((d) => d.table)).toContain(promoCodes);
    expect(currentDb.state.updates).toHaveLength(0);
  });

  it("recorded usage history → deactivate (audit trail preserved)", async () => {
    currentDb = fakeDb({ selects: [[{ id: 7, usedCount: 0 }], [{ usageRows: 2 }], [{ paymentRefs: 0 }]] });
    const result = (await call("delete", { input: { id: 7 } })) as { deleted: boolean; deactivated: boolean };
    expect(result.deleted).toBe(false);
    expect(result.deactivated).toBe(true);
    const set = currentDb.state.updates.find((u) => u.table === promoCodes)!.set as Record<string, unknown>;
    expect(set.isActive).toBe(false);
    expect(currentDb.state.deletes).toHaveLength(0);
  });

  it("payment references alone (the recordUsage=false lane) force deactivate — the FK never NULLs attribution", async () => {
    currentDb = fakeDb({ selects: [[{ id: 7, usedCount: 0 }], [{ usageRows: 0 }], [{ paymentRefs: 3 }]] });
    const result = (await call("delete", { input: { id: 7 } })) as { deleted: boolean; deactivated: boolean };
    expect(result).toEqual({ success: true, deleted: false, deactivated: true });
    expect(currentDb.state.updates.find((u) => u.table === promoCodes)).toBeDefined();
    expect(currentDb.state.deletes).toHaveLength(0);
  });

  it("a non-zero usedCount with zero reference rows still deactivates (counter is history too)", async () => {
    currentDb = fakeDb({ selects: [[{ id: 7, usedCount: 4 }], [{ usageRows: 0 }], [{ paymentRefs: 0 }]] });
    const result = (await call("delete", { input: { id: 7 } })) as { deactivated: boolean };
    expect(result.deactivated).toBe(true);
    expect(currentDb.state.deletes).toHaveLength(0);
  });
});

describe("countPromoReferences — both-present edge", () => {
  it("reports usage rows and payment references independently when both exist", async () => {
    const db = {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      select: (_selection: unknown) => ({
        from: (table: unknown) => ({
          // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
          where: async (_condition: unknown) =>
            table === payments ? [{ paymentRefs: 7 }] : [{ usageRows: 1 }],
        }),
      }),
    } as unknown as Parameters<typeof countPromoReferences>[0];
    const refs = await countPromoReferences(db, 7);
    expect(refs).toEqual({ usageRows: 1, paymentRefs: 7 });
  });
});
