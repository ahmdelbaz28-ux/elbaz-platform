/**
 * WAVE-C COVERAGE — api/notes-router.ts
 *
 * Executes the personal-notes procedures against the established fake-db
 * pattern. Pins:
 *   • list: owner-scoped filters (courseId/lessonId) + paginated count payload,
 *   • getById: NOT_FOUND for another user's/missing note,
 *   • create: values normalization (0/falsy ids → null, tags JSON-stringified,
 *     timestampSeconds floored + clamped),
 *   • update: NOT_FOUND, self-authorizing WHERE, tags serialization, no-op
 *     short-circuit,
 *   • delete: NOT_FOUND + self-authorizing delete,
 *   • sync: create / update / foreign-id→create lanes, payload order preserved.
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

import { userNotes } from "@db/schema";
import { notesRouter as NotesRouterModule } from "./notes-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const P = NotesRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<unknown>
>;

// ── Fake db (drizzle-shaped, keyed by table object identity) ────────────────
type Row = Record<string, unknown>;

function makeDb(plan: { rows?: Array<[unknown, Row[][]]>; insertResults?: Row[][] } = {}) {
  const rowsByTable = new Map<unknown, Row[][]>(plan.rows ?? []);
  const insertResults = plan.insertResults ?? [];
  const writes: Array<{
    kind: "insert" | "update" | "delete";
    table: unknown;
    values?: unknown;
    set?: unknown;
    where?: unknown;
  }> = [];
  const selectCursor = new Map<unknown, number>();
  let insertCursor = 0;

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
    insert: (table: unknown) => {
      const next = () =>
        Promise.resolve(
          insertResults.length === 0
            ? [{ insertId: 1 }]
            : insertResults[Math.min(insertCursor++, insertResults.length - 1)],
        );
      const chain = {
        values: (v: unknown) => {
          writes.push({ kind: "insert", table, values: v });
          return chain;
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) => next().then(res, rej),
        catch: (rej: (e: unknown) => void) => next().catch(rej),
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
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        writes.push({ kind: "delete", table, where: w });
        return Promise.resolve([]);
      },
    }),
  };
  return { db, writes };
}

const USER = { id: 42, username: "student", role: "user" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("notes — list", () => {
  it("returns the owner's notes with the parallel total (default pagination)", async () => {
    const { db } = makeDb({
      rows: [
        [userNotes, [[{ total: 3 }], [{ id: 1, isPinned: true }, { id: 2, isPinned: false }]]],
      ],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.list({ ctx: { user: USER }, input: undefined });
    expect(out).toEqual({ items: [{ id: 1, isPinned: true }, { id: 2, isPinned: false }], total: 3 });
  });

  it("applies courseId/lessonId filters and explicit pagination when provided", async () => {
    const { db } = makeDb({ rows: [[userNotes, [[{ total: 1 }], [{ id: 5 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.list({
      ctx: { user: USER },
      input: { courseId: 3, lessonId: 9, page: 2, limit: 10 },
    });
    expect(out).toEqual({ items: [{ id: 5 }], total: 1 });
  });
});

describe("notes — getById", () => {
  it("returns the note when it belongs to the caller", async () => {
    const { db } = makeDb({ rows: [[userNotes, [[{ id: 7, userId: 42, content: "hello" }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.getById({ ctx: { user: USER }, input: { id: 7 } });
    expect(out).toMatchObject({ id: 7, content: "hello" });
  });

  it("throws NOT_FOUND for a missing or foreign note", async () => {
    const { db } = makeDb({ rows: [[userNotes, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.getById({ ctx: { user: USER }, input: { id: 7 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Note not found",
    });
  });
});

describe("notes — create", () => {
  it("inserts the normalized note row and returns Number(insertId)", async () => {
    const { db, writes } = makeDb({ insertResults: [[{ insertId: 55 }]] });
    getDbMock.mockReturnValue(db);
    const out = await P.create({
      ctx: { user: USER },
      input: {
        courseId: 3, lessonId: 9, title: "قفلة", content: "شرح المقاومة",
        tags: ["ohm", "basics"], timestampSeconds: 125.9, isPinned: true,
      },
    });
    expect(out).toEqual({ success: true, id: 55 });
    const values = writes[0].values as Record<string, unknown>;
    expect(values).toEqual({
      userId: 42,
      courseId: 3,
      lessonId: 9,
      title: "قفلة",
      content: "شرح المقاومة",
      tags: '["ohm","basics"]',
      timestampSeconds: 125, // floored video position
      isPinned: true,
    });
  });

  it("maps falsy ids/titles to null and skips the timestamp when absent", async () => {
    const { db, writes } = makeDb();
    getDbMock.mockReturnValue(db);
    await P.create({
      ctx: { user: USER },
      input: { content: "note", courseId: 0, title: "", isPinned: false },
    });
    const values = writes[0].values as Record<string, unknown>;
    expect(values.courseId).toBeNull();
    expect(values.lessonId).toBeNull();
    expect(values.title).toBeNull();
    expect(values.tags).toBeNull();
    expect(values.timestampSeconds).toBeNull();
  });
});

describe("notes — update", () => {
  it("throws NOT_FOUND when the note is missing or owned by someone else", async () => {
    const { db, writes } = makeDb({ rows: [[userNotes, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(
      P.update({ ctx: { user: USER }, input: { id: 7, content: "x" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Note not found" });
    expect(writes).toHaveLength(0);
  });

  it("writes the cleaned updates (tags serialized) with the self-authorizing WHERE", async () => {
    const { db, writes } = makeDb({ rows: [[userNotes, [[{ userId: 42 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.update({
      ctx: { user: USER },
      input: { id: 7, content: "updated", tags: ["a"], isPinned: true },
    });
    expect(out).toEqual({ success: true });
    expect(writes[0].set).toEqual({ content: "updated", tags: '["a"]', isPinned: true });
    expect(writes[0].where).toBeDefined();
  });

  it("short-circuits without a write when only the id was provided", async () => {
    const { db, writes } = makeDb({ rows: [[userNotes, [[{ userId: 42 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.update({ ctx: { user: USER }, input: { id: 7 } });
    expect(out).toEqual({ success: true });
    expect(writes).toHaveLength(0);
  });
});

describe("notes — delete", () => {
  it("throws NOT_FOUND for a missing note and deletes only after the ownership check", async () => {
    const { db, writes } = makeDb({ rows: [[userNotes, [[]]]] });
    getDbMock.mockReturnValue(db);
    await expect(P.delete({ ctx: { user: USER }, input: { id: 7 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Note not found",
    });
    expect(writes).toHaveLength(0);
  });

  it("deletes the row with the self-authorizing WHERE", async () => {
    const { db, writes } = makeDb({ rows: [[userNotes, [[{ userId: 42 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.delete({ ctx: { user: USER }, input: { id: 7 } });
    expect(out).toEqual({ success: true });
    expect(writes).toEqual([{ kind: "delete", table: userNotes, where: expect.anything() }]);
  });
});

describe("notes — sync", () => {
  it("creates notes without ids (insert + created result)", async () => {
    const { db, writes } = makeDb({ insertResults: [[{ insertId: 101 }]] });
    getDbMock.mockReturnValue(db);
    const out = await P.sync({
      ctx: { user: USER },
      input: { notes: [{ content: "new note", isPinned: false, courseId: 2 }] },
    });
    expect(out).toEqual({ success: true, results: [{ id: 101, action: "created" }] });
    const values = writes[0].values as Record<string, unknown>;
    expect(values).toMatchObject({ userId: 42, courseId: 2, content: "new note" });
  });

  it("updates an owned note by id (read-then-write)", async () => {
    const { db, writes } = makeDb({ rows: [[userNotes, [[{ userId: 42 }]]]] });
    getDbMock.mockReturnValue(db);
    const out = await P.sync({
      ctx: { user: USER },
      input: { notes: [{ id: 7, content: "edited", isPinned: false }] },
    });
    expect(out).toEqual({ success: true, results: [{ id: 7, action: "updated" }] });
    expect(writes[0].kind).toBe("update");
    expect(writes[0].set).toEqual({ title: null, content: "edited", tags: null, timestampSeconds: null, isPinned: false });
  });

  it("creates instead of updating when the id belongs to another user", async () => {
    const { db, writes } = makeDb({
      rows: [[userNotes, [[]]]],
      insertResults: [[{ insertId: 202 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.sync({
      ctx: { user: USER },
      input: { notes: [{ id: 999, content: "foreign id", isPinned: false }] },
    });
    expect(out).toEqual({ success: true, results: [{ id: 202, action: "created" }] });
    expect(writes[0].kind).toBe("insert");
  });

  it("preserves payload order across mixed create/update lanes (sequential by design)", async () => {
    const { db } = makeDb({
      rows: [[userNotes, [[{ userId: 42 }]]]], // note id 7 owned
      insertResults: [[{ insertId: 300 }], [{ insertId: 301 }]],
    });
    getDbMock.mockReturnValue(db);
    const out = await P.sync({
      ctx: { user: USER },
      input: {
        notes: [
          { id: 7, content: "first update", isPinned: false },
          { content: "create A", isPinned: false },
          { content: "create B", isPinned: true },
        ],
      },
    }) as { results: unknown };
    expect(out.results).toEqual([
      { id: 7, action: "updated" },
      { id: 300, action: "created" },
      { id: 301, action: "created" },
    ]);
  });
});
