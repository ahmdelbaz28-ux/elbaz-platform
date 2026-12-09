/**
 * AUDIT RUN-4 EXECUTING TESTS — settings approvalGate cache eviction +
 * comment reply parent validation.
 *
 * • hardening U1-H3: generic settings writers (upsert/bulkUpsert) evict the
 *   user-auth cache when the approvalGate section flips — the same
 *   revocation-latency contract as the dedicated admin.setApprovalGate.
 * • hardening U1-H4: comment replies validate the parent's existence,
 *   same-lesson binding and visibility before insert.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

const handlers = vi.hoisted(() => ({}) as Record<string, (args: { ctx?: unknown; input?: unknown }) => Promise<unknown>>);
const evictAll = vi.hoisted(() => vi.fn());
const invalidateSettingsCache = vi.hoisted(() => vi.fn());
const selectQueue = vi.hoisted(() => ({ sets: [] as Record<string, unknown>[][] }));
const insertedValues = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("./middleware", () => {
  const mk = (kind: "mutation" | "query") => {
    const terminal = (fn: (args: never) => Promise<unknown>) => ({ __handler: fn });
    return { [kind]: terminal, input: () => ({ [kind]: terminal }) };
  };
  return {
    adminQuery: mk("query"),
    adminMutation: mk("mutation"),
    authMutation: mk("mutation"),
    authQuery: mk("query"),
    publicQuery: mk("query"),
    publicMutation: mk("mutation"),
    createRouter: (procedures: Record<string, { __handler?: unknown }>) => {
      for (const [name, proc] of Object.entries(procedures)) if (proc?.__handler) handlers[name] = proc.__handler as never;
      return procedures;
    },
  };
});
vi.mock("./queries/connection", () => {
  // universal thenable chain proxy: every awaited SELECT shifts the next
  // queued result set (default []) — supports sequential lesson/course/
  // enrollment/parent reads and chained builder shapes alike.
  const proxy: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") return (res: (v: unknown) => void) => Promise.resolve(selectQueue.sets.shift() ?? []).then(res);
      return () => proxy;
    },
    apply() {
      return proxy;
    },
  });
  return {
    getDb: () => ({
      select: () => proxy,
      update: () => ({ set: () => proxy }),
      insert: () => ({ values: (v: Record<string, unknown>) => { insertedValues.push(v); return Promise.resolve([{ insertId: 77 }]); } }),
      execute: () => Promise.resolve([{ affectedRows: 1 }]),
    }),
  };
});

describe("audit run-4 — settings approvalGate cache eviction (executed)", () => {
  beforeEach(async () => {
    vi.resetModules();
    evictAll.mockClear();
    invalidateSettingsCache.mockClear();
    vi.doMock("./context", () => ({ evictAllUserAuthCache: evictAll }));
    vi.doMock("./lib/cache", () => ({
      CACHE_TTL: { settings: 60_000 },
      cacheKeys: { settingsSection: (s: string) => `settings:${s}` },
      getCache: () => null,
      invalidateSettingsCache,
    }));
    vi.doMock("./lib/approval-gate-config", () => ({ APPROVAL_GATE_SECTION: "approvalGate" }));
  });

  it("upsert on the approvalGate section evicts the user-auth cache", async () => {
    await import("./settings-router");
    const upsert = handlers["upsert"];
    expect(upsert).toBeTruthy();
    await upsert({ input: { section: "approvalGate", key: "enabled", value: "true" } });
    expect(evictAll).toHaveBeenCalledTimes(1);
    expect(invalidateSettingsCache).toHaveBeenCalled();
  });

  it("upsert on an unrelated section does NOT evict", async () => {
    await import("./settings-router");
    await handlers["upsert"]({ input: { section: "heroBanner", key: "title", value: "x" } });
    expect(evictAll).not.toHaveBeenCalled();
  });

  it("bulkUpsert on the approvalGate section evicts exactly once", async () => {
    await import("./settings-router");
    await handlers["bulkUpsert"]({ input: { section: "approvalGate", settings: [{ key: "enabled", value: "false" }] } });
    expect(evictAll).toHaveBeenCalledTimes(1);
  });

  it("bulkUpsert on an unrelated section does NOT evict", async () => {
    await import("./settings-router");
    await handlers["bulkUpsert"]({ input: { section: "footerLinks", settings: [{ key: "href", value: "/courses" }] } });
    expect(evictAll).not.toHaveBeenCalled();
  });
});

describe("audit run-4 — comment reply parent validation (executed)", () => {
  const ctx = { user: { id: 9 } };
  beforeEach(async () => {
    vi.resetModules();
    selectQueue.sets = [];
    insertedValues.length = 0;
    vi.doMock("./lib/enrollment", () => ({ activeEnrollmentWhere: () => ({}) }));
  });

  const loadCreate = async () => {
    await import("./comments-router");
    return handlers["create"];
  };

  it("binds the reply to a verified same-lesson visible parent", async () => {
    selectQueue.sets = [
      [{ id: 10, courseId: 3, isPublished: true }], // lesson select
      [{ isPublished: true, isPremium: true }], // course select
      [{ id: 1 }], // enrollment select (premium branch)
      [{ id: 55, lessonId: 10, isHidden: false }], // parent select
    ];
    const create = await loadCreate();
    const out = (await create({ ctx, input: { lessonId: 10, content: "reply", parentCommentId: 55 } })) as { id: number };
    expect(out.id).toBe(77);
    expect(insertedValues[0]?.parentCommentId).toBe(55);
    expect(insertedValues[0]?.lessonId).toBe(10);
  });

  it("rejects a parent from a DIFFERENT lesson (no cross-lesson threading)", async () => {
    selectQueue.sets = [
      [{ id: 10, courseId: 3, isPublished: true }],
      [{ isPublished: true, isPremium: false }],
      [{ id: 55, lessonId: 999, isHidden: false }],
    ];
    const create = await loadCreate();
    await expect(create({ ctx, input: { lessonId: 10, content: "reply", parentCommentId: 55 } })).rejects.toThrow(TRPCError);
    expect(insertedValues).toHaveLength(0);
  });

  it("inserts a top-level comment with parentCommentId null when no parent is given", async () => {
    selectQueue.sets = [
      [{ id: 10, courseId: 3, isPublished: true }],
      [{ isPublished: true, isPremium: false }],
    ];
    const create = await loadCreate();
    const out = (await create({ ctx, input: { lessonId: 10, content: "top level" } })) as { id: number };
    expect(out.id).toBe(77);
    expect(insertedValues[0]?.parentCommentId).toBeNull();
  });

  it("rejects a HIDDEN parent (no replies into hidden threads)", async () => {
    selectQueue.sets = [
      [{ id: 10, courseId: 3, isPublished: true }],
      [{ isPublished: true, isPremium: false }],
      [{ id: 55, lessonId: 10, isHidden: true }],
    ];
    const create = await loadCreate();
    await expect(create({ ctx, input: { lessonId: 10, content: "reply", parentCommentId: 55 } })).rejects.toThrow(TRPCError);
    expect(insertedValues).toHaveLength(0);
  });
});
