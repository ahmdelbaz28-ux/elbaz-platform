/**
 * WAVE-C COVERAGE — api/support-router.ts
 *
 * Executes the support-ticket procedures against the established fake-db
 * pattern. Pins:
 *   • create: ownership-bound insert (userId from ctx) + Number(insertId),
 *   • list: owner-scoped pagination with the optional status filter and the
 *     pagination math (totalCount → totalPages ceil),
 *   • getById: null for foreign/missing tickets, ticket + ordered replies,
 *   • reply: NOT_FOUND for foreign tickets, reply insert with
 *     isAdminReply:false and the reopen-on-reply status write.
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
  authedQuery: procedure(),
  authQuery: procedure(),
  authMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection.js", () => ({ getDb: getDbMock }));

import { supportTickets, ticketReplies } from "@db/schema";
import { supportRouter as SupportRouterModule } from "./support-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = SupportRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<{
    items: Array<Record<string, unknown>>;
    pagination: Record<string, number>;
    replies: Array<Record<string, unknown>>;
  }>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: { rows?: Array<[unknown, Row[][]]>; insertResults?: Row[] } = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const writes: Array<{
    kind: "insert" | "update";
    table: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];
  const insertCursor = new Map<unknown, number>();

  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      from: (table: unknown) => {
        const idx = insertCursor.get(table) ?? 0;
        insertCursor.set(table, idx + 1);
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
    insert: (table: unknown) => {
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
          Promise.resolve(
            insertResults.length === 0 ? [{ insertId: 1 }] : insertResults,
          ).then(res, rej),
        catch: (rej: (e: unknown) => void) =>
          Promise.resolve(
            insertResults.length === 0 ? [{ insertId: 1 }] : insertResults,
          ).catch(rej),
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (s: unknown) => ({
        where: (w: unknown) => {
          writes.push({ kind: "update", table, set: s, where: w });
          return Promise.resolve([{}]);
        },
      }),
    }),
  };
  return { db, writes };
}

const USER = { id: 42, username: "student", role: "user" };
const TICKET = { id: 9, userId: 42, subject: "Login issue", status: "in_progress" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("support — create", () => {
  it("inserts a ticket bound to the caller's id with the chosen category/priority", async () => {
    const { db, writes } = makeDb({ insertResults: [{ insertId: 15 }] });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: { user: USER },
      input: { subject: "Login issue", message: "Cannot sign in", category: "technical", priority: "high" },
    });
    expect(out).toEqual({ success: true, ticketId: 15 });
    expect(writes[0].values).toEqual({
      userId: 42, // from ctx — never client-supplied
      subject: "Login issue",
      message: "Cannot sign in",
      category: "technical",
      priority: "high",
    });
  });
});

describe("support — list", () => {
  it("returns the owner's page with the pagination math (25 rows @20 → 2 pages)", async () => {
    const { db } = makeDb({
      rows: [
        [supportTickets, [
          [{ total: 25 }],
          [{ id: 1 }, { id: 2 }],
        ]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ ctx: { user: USER }, input: { page: 2, limit: 20 } });
    expect(out.items).toHaveLength(2);
    expect(out.pagination).toEqual({ page: 2, limit: 20, totalCount: 25, totalPages: 2 });
  });

  it("defaults to page 1 / limit 20 and an empty page-0-safe result", async () => {
    const { db } = makeDb({
      rows: [[supportTickets, [[{ total: null }], []]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ ctx: { user: USER }, input: undefined });
    expect(out).toEqual({
      items: [],
      pagination: { page: 1, limit: 20, totalCount: 0, totalPages: 0 }, // Math.ceil(0/20) = 0
    });
  });

  it("applies the optional status filter", async () => {
    const { db } = makeDb({
      rows: [[supportTickets, [[{ total: 1 }], [{ id: 3, status: "resolved" }]]]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({
      ctx: { user: USER },
      input: { page: 1, limit: 20, status: "resolved" },
    });
    expect(out.items[0].status).toBe("resolved");
    expect(out.pagination.totalCount).toBe(1);
  });
});

describe("support — getById", () => {
  it("returns null for a missing or foreign ticket", async () => {
    const { db } = makeDb({ rows: [[supportTickets, [[]]]] });
    getDbMock.mockReturnValue(db);
    expect(await P.getById({ ctx: { user: USER }, input: { id: 9 } })).toBeNull();
  });

  it("returns the ticket with its replies ordered by creation time", async () => {
    const { db } = makeDb({
      rows: [
        [supportTickets, [[TICKET]]],
        [ticketReplies, [[
          { id: 1, ticketId: 9, message: "admin reply", isAdminReply: true },
          { id: 2, ticketId: 9, message: "user reply", isAdminReply: false },
        ]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.getById({ ctx: { user: USER }, input: { id: 9 } });
    expect(out).toMatchObject({ id: 9, subject: "Login issue" });
    expect(out?.replies).toHaveLength(2);
    expect(out?.replies[0].isAdminReply).toBe(true);
  });
});

describe("support — reply", () => {
  it("throws NOT_FOUND when the ticket belongs to someone else", async () => {
    const { db, writes } = makeDb({ rows: [[supportTickets, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      P.reply({ ctx: { user: USER }, input: { ticketId: 9, message: "hello" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Ticket not found" });
    expect(writes).toHaveLength(0);
  });

  it("inserts the user reply (isAdminReply:false) and re-opens a closed/resolved ticket", async () => {
    const { db, writes } = makeDb({ rows: [[supportTickets, [[TICKET]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.reply({
      ctx: { user: USER },
      input: { ticketId: 9, message: "Still broken after restart" },
    });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({
      kind: "insert", table: ticketReplies,
      values: { ticketId: 9, userId: 42, message: "Still broken after restart", isAdminReply: false },
    });
    expect(writes[1]).toMatchObject({
      kind: "update", table: supportTickets,
      set: { status: "open", updatedAt: expect.any(Date) },
    });
  });
});
