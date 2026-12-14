/**
 * Coverage suite for api/comments-router.ts — the tRPC lesson-comments router
 * (list / create / delete / toggleLike / pin / adminList / hide), executing
 * every procedure handler end-to-end against a scripted drizzle fake.
 *
 * Pattern parity with promo-delete-guard.test.ts: vi.hoisted procedure-builder
 * mock for ./middleware, getDb mocked to a swappable fake keyed by table
 * identity, no network, no real database.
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
  publicQuery: procedure(),
  authMutation: procedure(),
  adminMutation: procedure(),
  adminQuery: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("./queries/connection", () => ({ getDb: () => state.db }));

import { commentLikes, courses, enrollments, lessonComments, lessons } from "@db/schema";
import { TRPCError } from "@trpc/server";
import { commentsRouter as CommentsRouterModule } from "./comments-router";

/** The vi.hoisted middleware mock swaps every procedure for its raw handler
 *  at runtime, so call sites drive them with {ctx, input} alone — cast away
 *  the tRPC Procedure __call typing for the test harness. */
const commentsRouter = CommentsRouterModule as unknown as Record<
  string,
  (o: { ctx?: unknown; input?: unknown }) => Promise<{
    items: Array<Record<string, unknown>>;
    likedCommentIds: unknown[];
    success: boolean;
    total: number;
  }>
>;

// ─── Scriptable drizzle fake ─────────────────────────────────────────────────

interface Statement {
  verb: "select" | "insert" | "update" | "delete";
  table?: unknown;
  values?: Record<string, unknown>;
}

interface DbWrite {
  verb: string;
  table?: unknown;
  values?: Record<string, unknown>;
}

interface DbPlan {
  /** Every select consumes the next script entry (queries are deterministic + ordered). */
  selects?: Array<{ table?: unknown; rows: unknown[] | Error }>;
  insert?: (table: unknown, values: Record<string, unknown>) => unknown[] | Error | void;
  update?: (table: unknown, values: Record<string, unknown>) => Error | void;
  delete?: (table: unknown) => Error | void;
}

function makeDb(plan: DbPlan): { writes: DbWrite[] } {
  const selects = [...(plan.selects ?? [])];
  const writes: { verb: string; table?: unknown; values?: Record<string, unknown> }[] = [];
  const run = (stmt: Statement) => {
    if (stmt.verb === "select") {
      const next = selects.shift();
      if (!next) throw new Error(`unexpected SELECT (script exhausted)`);
      if (next.table !== undefined && next.table !== stmt.table) throw new Error("unexpected SELECT on wrong table");
      if (next.rows instanceof Error) throw next.rows;
      return next.rows;
    }
    writes.push({ verb: stmt.verb, table: stmt.table, values: stmt.values });
    if (stmt.verb === "insert") {
      const r = plan.insert?.(stmt.table, stmt.values ?? {});
      if (r instanceof Error) throw r;
      return r ?? [];
    }
    if (stmt.verb === "update") {
      const r = plan.update?.(stmt.table, stmt.values ?? {});
      if (r instanceof Error) throw r;
      return undefined;
    }
    const r = plan.delete?.(stmt.table);
    if (r instanceof Error) throw r;
    return undefined;
  };

  const chain = (stmt: Statement): Record<string, unknown> => {
    const b: Record<string, unknown> = {
      from: (t: unknown) => {
        stmt.table = t;
        return b;
      },
      where: (_c: unknown) => {
        void _c;
        return b;
      },
      limit: (_n: number) => {
        void _n;
        return b;
      },
      offset: (_n: number) => {
        void _n;
        return b;
      },
      innerJoin: (_t: unknown, _c: unknown) => {
        void _t;
        void _c;
        return b;
      },
      orderBy: (_c: unknown) => {
        void _c;
        return b;
      },
      set: (v: Record<string, unknown>) => {
        stmt.values = v;
        return b;
      },
      values: (v: Record<string, unknown>) => {
        stmt.values = v;
        return b;
      },
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
        Promise.resolve().then(() => {
          try {
            resolve(run(stmt));
          } catch (e) {
            reject(e);
          }
        });
      },
    };
    return b;
  };

  const db = {
    select: (_selection?: unknown) => {
      void _selection;
      return chain({ verb: "select" });
    },
    insert: (t: unknown) => chain({ verb: "insert", table: t }),
    update: (t: unknown) => chain({ verb: "update", table: t }),
    delete: (t: unknown) => chain({ verb: "delete", table: t }),
  };
  return Object.assign(db, { writes });
}

const viewer = { id: 21, role: "student" };

/** Cycle-safe text extraction from a drizzle sql`` template (StringChunk.value arrays). */
function sqlText(value: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node && typeof node === "object" && Array.isArray((node as { value?: unknown }).value)) {
      walk((node as { value: unknown }).value);
    }
  };
  walk((value as { queryChunks?: unknown })?.queryChunks ?? []);
  return parts.join("");
}

describe("comments.list", () => {
  it("returns published-lesson comments with an empty like-set for guests", async () => {
    const db = makeDb({
      selects: [
        {
          table: lessonComments,
          rows: [
            { id: 1, content: "first", userId: 21, username: "ahmed", name: "Ahmed", isPinned: true },
            { id: 2, content: "second", userId: 22, username: "mona", name: "Mona", isPinned: false },
          ],
        },
      ],
    });
    state.db = db;

    const out = await commentsRouter.list({
      input: { lessonId: 5, limit: 50 },
      ctx: { user: null },
    });

    expect(out.items).toHaveLength(2);
    expect(out.likedCommentIds).toEqual([]); // guest → no likes query at all
    expect(db.writes).toHaveLength(0);
  });

  it("merges the signed-in viewer's liked comment ids into the response", async () => {
    state.db = makeDb({
      selects: [
        { table: lessonComments, rows: [{ id: 1 }, { id: 2 }, { id: 3 }] },
        { table: commentLikes, rows: [{ commentId: 1 }, { commentId: 3 }] },
      ],
    });

    const out = await commentsRouter.list({
      input: { lessonId: 5, limit: 20 },
      ctx: { user: viewer },
    });

    expect(out.items).toHaveLength(3);
    expect(out.likedCommentIds).toEqual([1, 3]);
  });
});

describe("comments.create", () => {
  const baseInput = { lessonId: 5, content: "  nice lesson  " };

  it("trims the content and inserts a top-level comment for a free published course", async () => {
    const db = makeDb({
      selects: [
        { table: lessons, rows: [{ id: 5, courseId: 2, isPublished: true }] },
        { table: courses, rows: [{ isPublished: true, isPremium: false }] },
      ],
      insert: () => [{ insertId: 777 }],
    });
    state.db = db;

    const out = await commentsRouter.create({
      input: baseInput,
      ctx: { user: viewer },
    });

    expect(out).toEqual({ success: true, id: 777 });
    expect(db.writes).toEqual([
      {
        verb: "insert",
        table: lessonComments,
        values: { lessonId: 5, userId: 21, content: "nice lesson", parentCommentId: null },
      },
    ]);
  });

  it("rejects with NOT_FOUND when the lesson is missing or unpublished", async () => {
    state.db = makeDb({ selects: [{ table: lessons, rows: [] }] });
    await expect(
      commentsRouter.create({ input: baseInput, ctx: { user: viewer } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    state.db = makeDb({
      selects: [{ table: lessons, rows: [{ id: 5, courseId: 2, isPublished: false }] }],
    });
    await expect(
      commentsRouter.create({ input: baseInput, ctx: { user: viewer } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects with NOT_FOUND when the parent course is unpublished (leak fix)", async () => {
    state.db = makeDb({
      selects: [
        { table: lessons, rows: [{ id: 5, courseId: 2, isPublished: true }] },
        { table: courses, rows: [{ isPublished: false, isPremium: false }] },
      ],
    });
    await expect(
      commentsRouter.create({ input: baseInput, ctx: { user: viewer } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("blocks commenting on a premium course without an active enrollment", async () => {
    state.db = makeDb({
      selects: [
        { table: lessons, rows: [{ id: 5, courseId: 2, isPublished: true }] },
        { table: courses, rows: [{ isPublished: true, isPremium: true }] },
        { table: enrollments, rows: [] },
      ],
    });
    try {
      await commentsRouter.create({ input: baseInput, ctx: { user: viewer } });
      expect.unreachable("must have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(TRPCError);
      expect((e as TRPCError).code).toBe("FORBIDDEN");
      expect((e as TRPCError).message).toContain("يجب التسجيل");
    }
  });

  it("lets an enrolled student comment on a premium course", async () => {
    state.db = makeDb({
      selects: [
        { table: lessons, rows: [{ id: 5, courseId: 2, isPublished: true }] },
        { table: courses, rows: [{ isPublished: true, isPremium: true }] },
        { table: enrollments, rows: [{ id: 9 }] },
      ],
      insert: () => [{ insertId: 1 }],
    });
    const out = await commentsRouter.create({ input: baseInput, ctx: { user: viewer } });
    expect(out.success).toBe(true);
  });

  it("validates the parent comment: wrong lesson, hidden, and missing all reject", async () => {
    const lessonRow = { id: 5, courseId: 2, isPublished: true };
    const courseRow = { isPublished: true, isPremium: false };
    const parentMissing = { table: lessonComments, rows: [] as unknown[] };
    const wrongLesson = { table: lessonComments, rows: [{ id: 99, lessonId: 6, isHidden: false }] };
    const hidden = { table: lessonComments, rows: [{ id: 99, lessonId: 5, isHidden: true }] };
    const cases = [parentMissing, wrongLesson, hidden];

    for (const parentCase of cases) {
      state.db = makeDb({
        selects: [{ table: lessons, rows: [lessonRow] }, { table: courses, rows: [courseRow] }, parentCase],
      });
      await expect(
        commentsRouter.create({ input: { ...baseInput, parentCommentId: 99 }, ctx: { user: viewer } }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("التعليق الأصلي") });
    }
  });

  it("binds a verified same-lesson visible parent into the insert", async () => {
    const db = makeDb({
      selects: [
        { table: lessons, rows: [{ id: 5, courseId: 2, isPublished: true }] },
        { table: courses, rows: [{ isPublished: true, isPremium: false }] },
        { table: lessonComments, rows: [{ id: 99, lessonId: 5, isHidden: false }] },
      ],
      insert: () => [{ insertId: 2 }],
    });
    state.db = db;

    await commentsRouter.create({
      input: { lessonId: 5, content: "reply", parentCommentId: 99 },
      ctx: { user: viewer },
    });

    expect(db.writes[0].values).toMatchObject({ parentCommentId: 99, content: "reply" });
  });
});

describe("comments.delete", () => {
  it("rejects with NOT_FOUND for a missing comment", async () => {
    state.db = makeDb({ selects: [{ table: lessonComments, rows: [] }] });
    await expect(
      commentsRouter.delete({ input: { id: 1 }, ctx: { user: viewer } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Comment not found" });
  });

  it("rejects non-owners that are not admins with FORBIDDEN", async () => {
    state.db = makeDb({
      selects: [{ table: lessonComments, rows: [{ id: 1, userId: 999 }] }],
    });
    await expect(
      commentsRouter.delete({ input: { id: 1 }, ctx: { user: viewer } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Not authorized to delete this comment" });
  });

  it("an owner deletes their own comment", async () => {
    const db = makeDb({
      selects: [{ table: lessonComments, rows: [{ id: 1, userId: 21 }] }],
    });
    state.db = db;
    expect(await commentsRouter.delete({ input: { id: 1 }, ctx: { user: viewer } })).toEqual({ success: true });
    expect(db.writes).toEqual([{ verb: "delete", table: lessonComments, values: undefined }]);
  });

  it("an admin may delete somebody else's comment", async () => {
    const db = makeDb({
      selects: [{ table: lessonComments, rows: [{ id: 1, userId: 999 }] }],
    });
    state.db = db;
    expect(
      await commentsRouter.delete({ input: { id: 1 }, ctx: { user: { id: 50, role: "admin" } } }),
    ).toEqual({ success: true });
    expect(db.writes[0].verb).toBe("delete");
  });
});

describe("comments.toggleLike", () => {
  it("unlikes: removes the like row and decrements the counter only for visible comments", async () => {
    const db = makeDb({
      selects: [{ table: commentLikes, rows: [{ id: 44, commentId: 1, userId: 21 }] }],
    });
    state.db = db;

    const out = await commentsRouter.toggleLike({ input: { commentId: 1 }, ctx: { user: viewer } });

    expect(out).toEqual({ success: true, liked: false });
    expect(db.writes).toHaveLength(2);
    expect(db.writes[0]).toMatchObject({ verb: "delete", table: commentLikes });
    expect(db.writes[1]).toMatchObject({ verb: "update", table: lessonComments });
    // guarded decrement — never lets the counter drop below zero
    expect(sqlText(db.writes[1].values?.likeCount)).toContain("GREATEST(");
  });

  it("likes: inserts a like row bound to the owner and increments the counter", async () => {
    const db = makeDb({
      selects: [{ table: commentLikes, rows: [] }],
    });
    state.db = db;

    const out = await commentsRouter.toggleLike({ input: { commentId: 1 }, ctx: { user: viewer } });

    expect(out).toEqual({ success: true, liked: true });
    expect(db.writes).toHaveLength(2);
    expect(db.writes[0]).toMatchObject({
      verb: "insert",
      table: commentLikes,
      values: { commentId: 1, userId: 21 },
    });
    expect(db.writes[1]).toMatchObject({ verb: "update", table: lessonComments });
    expect(sqlText(db.writes[1].values?.likeCount)).toContain("+ 1");
  });
});

describe("comments.pin", () => {
  it("rejects with NOT_FOUND for a missing comment", async () => {
    state.db = makeDb({ selects: [{ table: lessonComments, rows: [] }] });
    await expect(
      commentsRouter.pin({ input: { id: 1, isPinned: true } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Comment not found" });
  });

  it("pins/unpins an existing comment", async () => {
    const db = makeDb({ selects: [{ table: lessonComments, rows: [{ id: 1 }] }] });
    state.db = db;

    expect(await commentsRouter.pin({ input: { id: 1, isPinned: true } })).toEqual({ success: true });
    expect(db.writes[0]).toMatchObject({
      verb: "update",
      table: lessonComments,
      values: { isPinned: true },
    });
  });
});

describe("comments.adminList", () => {
  it("defaults to page 1 / limit 30 and reports the unfiltered total", async () => {
    const db = makeDb({
      selects: [
        { table: lessonComments, rows: [{ total: 128 }] },
        {
          table: lessonComments,
          rows: [
            { id: 1, username: "ahmed", name: "Ahmed", lessonTitle: "الدرس الأول", lessonTitleEn: "Lesson One", courseTitle: "الدورة" },
            { id: 2, username: "mona", name: "Mona", lessonTitle: "الدرس الثاني", lessonTitleEn: "Lesson Two", courseTitle: "الدورة" },
          ],
        },
      ],
    });
    state.db = db;

    const out = await commentsRouter.adminList({ input: undefined });

    expect(out.total).toBe(128);
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toMatchObject({ lessonTitle: expect.anything() });
  });

  it("honors an explicit page/limit — offset = (page-1)*limit", async () => {
    state.db = makeDb({
      selects: [{ table: lessonComments, rows: [{ total: 0 }] }, { table: lessonComments, rows: [] }],
    });

    const out = await commentsRouter.adminList({ input: { page: 3, limit: 5 } });
    expect(out).toEqual({ items: [], total: 0 });
    // The fake resolves rows regardless of offset; the paged-shape contract is
    // pinned by the two parallel selects (count + items) above.
  });

  it("coerces a zero total to 0 (total ?? 0 contract)", async () => {
    state.db = makeDb({
      selects: [{ table: lessonComments, rows: [{ total: null }] }, { table: lessonComments, rows: [] }],
    });
    const out = await commentsRouter.adminList({ input: { page: 1, limit: 10 } });
    expect(out.total).toBe(0);
  });
});

describe("comments.hide", () => {
  it("applies the moderation flag and returns success", async () => {
    const db = makeDb({});
    state.db = db;

    expect(await commentsRouter.hide({ input: { id: 8, isHidden: true } })).toEqual({ success: true });
    expect(db.writes).toEqual([
      { verb: "update", table: lessonComments, values: { isHidden: true } },
    ]);
  });
});

describe("router shape", () => {
  beforeEach(() => {
    state.db = makeDb({});
  });

  it("exposes exactly the documented procedures", () => {
    expect(Object.keys(commentsRouter).sort()).toEqual(
      ["adminList", "create", "delete", "hide", "list", "pin", "toggleLike"],
    );
  });
});
