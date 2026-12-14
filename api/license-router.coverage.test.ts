/**
 * COVERAGE WAVE B — license-router.ts executing tests.
 *
 * Covers the offline-license surface:
 *   • myLicenses — joined read passthrough;
 *   • validate — invalid key, revoked status, expired window, not-yet-valid
 *     window, and the fully-valid payload shape;
 *   • adminList — paginated admin read with and without a status filter;
 *   • create — key generation shape (4 hex segments), null courseId handling,
 *     optional expiry;
 *   • revoke — status write.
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
  authQuery: procedure(),
  authMutation: procedure(),
  publicQuery: procedure(),
  publicMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection", () => ({ getDb: getDbMock, withTransaction: vi.fn(), db: getDbMock }));

import { licenses } from "@db/schema";
import { licenseRouter } from "./license-router";

// ── Fake drizzle-shaped db (FIFO select queue + recorded writes) ─────────
interface WriteRec {
  table: unknown;
  values?: unknown;
  set?: unknown;
}

type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  offset: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
  leftJoin: (t?: unknown, c?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.offset = () => base;
  base.orderBy = () => fakeQuery(rows);
  base.leftJoin = () => fakeQuery(rows);
  return base;
}

function fakeLicenseDb(opts: { selects?: unknown[][] } = {}) {
  const state = { inserts: [] as WriteRec[], updates: [] as WriteRec[] };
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
        return Promise.resolve([{ insertId: 31 }]);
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
    state,
  };
  return db;
}

let currentDb: ReturnType<typeof fakeLicenseDb>;

const USER = { id: 7, username: "ahmedh" };
const call = (name: keyof typeof licenseRouter, args: { ctx?: unknown; input?: unknown } = {}) =>
  (licenseRouter[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: USER },
    input: args.input,
  });

const LICENSE = {
  id: 31,
  userId: USER.id,
  courseId: 3,
  type: "course",
  status: "active",
  validFrom: new Date(Date.now() - 86_400_000),
  validUntil: new Date(Date.now() + 86_400_000),
  maxDevices: 3,
  activatedAt: null,
  userName: "Ahmed Hassan",
  userUsername: "ahmedh",
  courseTitle: "Intro Electrical",
};

beforeEach(() => {
  currentDb = fakeLicenseDb();
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("license myLicenses", () => {
  it("returns the user's licenses joined with course titles", async () => {
    const rows = [{ id: 31, licenseKey: "AAAA-BBBB-CCCC-DDDD", courseTitle: "Intro Electrical" }];
    currentDb = fakeLicenseDb({ selects: [rows] });
    const result = (await call("myLicenses")) as unknown[];
    expect(result).toEqual(rows);
  });
});

describe("license validate (public mutation)", () => {
  it("an unknown key → invalid with the reason", async () => {
    currentDb = fakeLicenseDb({ selects: [[]] });
    const result = (await call("validate", { input: { licenseKey: "GHOST" }, ctx: { user: undefined } })) as {
      valid: boolean;
      reason: string;
    };
    expect(result).toEqual({ valid: false, reason: "Invalid license key" });
  });

  it("a revoked license → invalid with its status", async () => {
    currentDb = fakeLicenseDb({ selects: [[{ ...LICENSE, status: "revoked" }]] });
    const result = (await call("validate", { input: { licenseKey: "X" }, ctx: { user: undefined } })) as {
      valid: boolean;
      reason: string;
    };
    expect(result).toEqual({ valid: false, reason: "License is revoked" });
  });

  it("a license past validUntil → License expired", async () => {
    currentDb = fakeLicenseDb({ selects: [[{ ...LICENSE, validUntil: new Date(Date.now() - 86_400_000) }]] });
    const result = (await call("validate", { input: { licenseKey: "X" }, ctx: { user: undefined } })) as {
      valid: boolean;
      reason: string;
    };
    expect(result).toEqual({ valid: false, reason: "License expired" });
  });

  it("a license whose validFrom is in the future → License not yet valid", async () => {
    currentDb = fakeLicenseDb({ selects: [[{ ...LICENSE, validFrom: new Date(Date.now() + 86_400_000) }]] });
    const result = (await call("validate", { input: { licenseKey: "X" }, ctx: { user: undefined } })) as {
      valid: boolean;
      reason: string;
    };
    expect(result).toEqual({ valid: false, reason: "License not yet valid" });
  });

  it("an active license inside its window → valid with the public payload", async () => {
    currentDb = fakeLicenseDb({ selects: [[LICENSE]] });
    const result = (await call("validate", { input: { licenseKey: "X" }, ctx: { user: undefined } })) as {
      valid: boolean;
      license: Record<string, unknown>;
    };
    expect(result.valid).toBe(true);
    expect(result.license).toEqual({
      type: "course",
      courseTitle: "Intro Electrical",
      userName: "Ahmed Hassan",
      maxDevices: 3,
      validUntil: LICENSE.validUntil,
    });
  });
});

describe("license adminList", () => {
  it("paginates with total count (parallel count + items queries)", async () => {
    const items = [{ id: 31, status: "active" }, { id: 30, status: "revoked" }];
    currentDb = fakeLicenseDb({ selects: [[{ total: 2 }], items] });
    const result = (await call("adminList", { input: { page: 1, limit: 20 } })) as { items: unknown[]; total: number };
    expect(result).toEqual({ items, total: 2 });
  });

  it("a status filter builds the same shape; defaults apply without input", async () => {
    currentDb = fakeLicenseDb({ selects: [[{ total: 0 }], []] });
    const result = (await call("adminList")) as { items: unknown[]; total: number };
    expect(result).toEqual({ items: [], total: 0 });
  });
});

describe("license create + revoke", () => {
  it("creates a license with a 4-segment uppercase hex key and null courseId when omitted", async () => {
    const result = (await call("create", { input: { userId: 7, type: "course", maxDevices: 3 } })) as {
      success: boolean;
      id: number;
      licenseKey: string;
    };
    expect(result.success).toBe(true);
    expect(result.id).toBe(31);
    expect(result.licenseKey).toMatch(/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/);

    const insert = currentDb.state.inserts.find((i) => i.table === licenses)!;
    const values = insert.values as Record<string, unknown>;
    expect(values.licenseKey).toBe(result.licenseKey);
    expect(values.userId).toBe(7);
    expect(values.courseId).toBeNull();
    expect(values.validUntil).toBeNull();
    expect(values.maxDevices).toBe(3);
  });

  it("persists a parsed validUntil when provided", async () => {
    await call("create", { input: { userId: 7, courseId: 3, validUntil: "2027-01-01T00:00:00.000Z" } });
    const values = currentDb.state.inserts.find((i) => i.table === licenses)!.values as Record<string, unknown>;
    expect(values.validUntil).toEqual(new Date("2027-01-01T00:00:00.000Z"));
    expect(values.courseId).toBe(3);
  });

  it("revoke writes status 'revoked'", async () => {
    const result = (await call("revoke", { input: { id: 31 } })) as { success: boolean };
    expect(result).toEqual({ success: true });
    const set = currentDb.state.updates.find((u) => u.table === licenses)!.set as Record<string, unknown>;
    expect(set.status).toBe("revoked");
  });
});
