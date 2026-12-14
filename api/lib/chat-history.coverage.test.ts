/**
 * COVERAGE SUITE — api/lib/chat-history.ts (Task 4-f, wave F).
 *
 * Executes the persistence seams (persist / get / clear / rolling-summary
 * maintenance) against a drizzle-shaped fake db whose select chains resolve by
 * the SORTED KEY SET of the selection object (each query in the module has a
 * distinct column shape). The chatbot + finalize-reply + logger boundaries are
 * mocked. Pins:
 *   • clearChatHistory deletes exactly the user's chatMessages rows,
 *   • persistChatRound writes a [user, assistant] pair with metadata
 *     (mode/model/vision/courseId), clips to 8000 chars, skips empty halves,
 *     and never throws on db failure,
 *   • getChatHistory reverses, filters non-chat roles, heals legacy
 *     provider/model tags to opaque wire keys, and returns the latest summary,
 *   • maybeUpdateRollingSummary: coverage-count throttle, previous-summary
 *     continuation, egress gate, summary-row insert with coverage metadata,
 *     and the keep-3 hygiene deletes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("../queries/connection.js", () => ({ getDb: getDbMock, db: {} }));

const getChatResponseMock = vi.hoisted(() => vi.fn());
vi.mock("./chatbot.js", () => ({ getChatResponse: getChatResponseMock }));

const finalizeReplyMock = vi.hoisted(() => vi.fn((reply: string) => ({ reply: reply.trim() })));
const toOpaqueWireModelMock = vi.hoisted(() => vi.fn((model: string) => `opaque(${model})`));
vi.mock("./finalize-reply.js", () => ({
  finalizeReply: finalizeReplyMock,
  toOpaqueWireModel: toOpaqueWireModelMock,
}));

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { chatMessages } from "@db/schema";
import {
  CHAT_HISTORY_LIMIT,
  clearChatHistory,
  getChatHistory,
  getLatestSummaryText,
  maybeUpdateRollingSummary,
  persistChatRound,
} from "./chat-history";
import { logger } from "./logger.js";

type Row = Record<string, unknown>;

/** Fake db: select(...).from(...).where(...)... resolves by the selection's
 *  sorted key signature; insert/delete calls are recorded for assertions. */
function makeDb(plan: { rowsByKey?: Record<string, Row[]>; throwKeys?: string[]; insertError?: Error } = {}) {
  const rowsByKey = new Map(Object.entries(plan.rowsByKey ?? {}));
  const insertCalls: Array<{ table: unknown; values: unknown }> = [];
  const deleteCalls: Array<{ table: unknown; where: unknown }> = [];
  const db = {
    select: (selection?: unknown) => {
      const key = Object.keys((selection ?? {}) as Record<string, unknown>).sort().join(",");
      const builder = {
        from: () => builder,
        where: () => builder,
        orderBy: () => builder,
        limit: () => builder,
        offset: () => builder,
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
          if (plan.throwKeys?.includes(key)) {
            rej(new Error("db unavailable"));
            return;
          }
          Promise.resolve(rowsByKey.get(key) ?? []).then(res, rej);
        },
      };
      return builder;
    },
    insert: (table: unknown) => ({
      values: async (values: unknown) => {
        if (plan.insertError) throw plan.insertError;
        insertCalls.push({ table, values });
        return [];
      },
    }),
    delete: (table: unknown) => ({
      where: async (where: unknown) => {
        deleteCalls.push({ table, where });
        return [];
      },
    }),
  };
  return { db, insertCalls, deleteCalls };
}

/** Selection key signatures used by the module's queries. */
const K_HISTORY = "content,createdAt,id,metadata,role"; // getChatHistory messages
const K_CONTENT = "content"; // getLatestSummaryText + previous-summary read
const K_CURRENT = "id,metadata"; // current summary row
const K_COUNT = "count"; // uncovered-count aggregate
const K_SOURCE = "content,id,role"; // summarization transcript
const K_SUMMARY_IDS = "id"; // hygiene read of summary ids

beforeEach(() => {
  getDbMock.mockReset();
  getChatResponseMock.mockReset();
  finalizeReplyMock.mockClear();
  finalizeReplyMock.mockImplementation((reply: string) => ({ reply: reply.trim() }));
  toOpaqueWireModelMock.mockClear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
});

describe("chat-history.coverage — clearChatHistory", () => {
  it("deletes every chatMessages row of the user in one statement", async () => {
    const { db, deleteCalls } = makeDb();
    getDbMock.mockReturnValue(db);
    await clearChatHistory(42);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].table).toBe(chatMessages);
    expect(deleteCalls[0].where).toBeDefined();
  });
});

describe("chat-history.coverage — persistChatRound", () => {
  it("writes a [user, assistant] pair with metadata: mode/model/vision + courseId merged on the user row only", async () => {
    const { db, insertCalls } = makeDb({ rowsByKey: { [K_COUNT]: [] } }); // background summary throttled away
    getDbMock.mockReturnValue(db);

    await persistChatRound(7, {
      userText: "  مرحبا بالعالم  ",
      assistantText: "أهلاً بك",
      model: "prov/mdl",
      vision: true,
      mode: "instant",
      courseId: 5,
    });

    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].table).toBe(chatMessages);
    const values = insertCalls[0].values as Array<Record<string, unknown>>;
    expect(values).toHaveLength(2);
    expect(values[0]).toMatchObject({ userId: 7, role: "user", content: "مرحبا بالعالم" });
    expect(values[0].metadata).toEqual({ mode: "instant", model: "prov/mdl", vision: true, courseId: 5 });
    expect(values[1]).toMatchObject({ userId: 7, role: "assistant", content: "أهلاً بك" });
    expect(values[1].metadata).toEqual({ mode: "instant", model: "prov/mdl", vision: true });
  });

  it("defaults metadata to mode 'thinking' when no model/vision/courseId is given", async () => {
    const { db, insertCalls } = makeDb({ rowsByKey: { [K_COUNT]: [] } });
    getDbMock.mockReturnValue(db);

    await persistChatRound(7, { userText: "q", assistantText: "a" });
    const values = insertCalls[0].values as Array<Record<string, unknown>>;
    expect(values[0].metadata).toEqual({ mode: "thinking" });
    expect(values[1].metadata).toEqual({ mode: "thinking" });
  });

  it("clips oversized texts to 8000 chars and skips rounds with an empty half", async () => {
    const { db, insertCalls } = makeDb({ rowsByKey: { [K_COUNT]: [] } });
    getDbMock.mockReturnValue(db);

    await persistChatRound(7, { userText: "x".repeat(9001), assistantText: "y".repeat(9001) });
    const values = insertCalls[0].values as Array<Record<string, unknown>>;
    expect(values[0].content).toHaveLength(8000);
    expect(values[1].content).toHaveLength(8000);

    // empty (or whitespace-only) halves never reach the db
    const { db: db2, insertCalls: insertCalls2 } = makeDb();
    getDbMock.mockReturnValue(db2);
    await persistChatRound(7, { userText: "   ", assistantText: "a" });
    await persistChatRound(7, { userText: "q", assistantText: "" });
    expect(insertCalls2).toHaveLength(0);
  });

  it("a db failure is swallowed and logged — persistence must never break chatting", async () => {
    const { db } = makeDb({ insertError: new Error("insert boom") });
    getDbMock.mockReturnValue(db);
    await expect(persistChatRound(7, { userText: "q", assistantText: "a" })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith("[ChatHistory] persistChatRound failed", { error: "insert boom" });
  });
});

describe("chat-history.coverage — getChatHistory / getLatestSummaryText", () => {
  it("reverses db order, filters non-chat roles, heals legacy model tags, normalizes dates, returns summary", async () => {
    const rows: Row[] = [
      { id: 3, role: "system", content: "sys", createdAt: new Date("2026-01-01T00:00:00.000Z"), metadata: null },
      { id: 2, role: "assistant", content: "أهلاً", createdAt: "2026-01-02T10:00:00.000Z", metadata: { model: "prov/mdl" } },
      { id: 1, role: "user", content: "مرحبا", createdAt: new Date("2026-01-02T09:00:00.000Z"), metadata: undefined },
    ];
    const { db } = makeDb({
      rowsByKey: { [K_CONTENT]: [{ content: "SUMMARY-1" }], [K_HISTORY]: rows },
    });
    getDbMock.mockReturnValue(db);

    const out = await getChatHistory(7);
    expect(CHAT_HISTORY_LIMIT).toBe(50);
    expect(out.summary).toBe("SUMMARY-1");
    expect(out.messages.map((m) => m.id)).toEqual(["server-1", "server-2"]); // chronological, system filtered
    expect(out.messages[0]).toMatchObject({ role: "user", content: "مرحبا", createdAt: "2026-01-02T09:00:00.000Z" });
    expect(out.messages[0]).not.toHaveProperty("model"); // metadata without model → no opaque key emitted
    expect(out.messages[1].model).toBe("opaque(prov/mdl)"); // legacy provider tag healed to opaque wire key
    expect(toOpaqueWireModelMock).toHaveBeenCalledWith("prov/mdl");
    expect(out.messages[1].createdAt).toBe("2026-01-02T10:00:00.000Z"); // string date → ISO
  });

  it("getLatestSummaryText: row → content; none → null; db failure → null (fail-open)", async () => {
    const { db } = makeDb({ rowsByKey: { [K_CONTENT]: [{ content: "S" }] } });
    getDbMock.mockReturnValue(db);
    expect(await getLatestSummaryText(7)).toBe("S");

    const { db: dbNone } = makeDb();
    getDbMock.mockReturnValue(dbNone);
    expect(await getLatestSummaryText(7)).toBeNull();

    const { db: dbBroken } = makeDb({ throwKeys: [K_CONTENT] });
    getDbMock.mockReturnValue(dbBroken);
    expect(await getLatestSummaryText(7)).toBeNull();
  });
});

describe("chat-history.coverage — maybeUpdateRollingSummary", () => {
  it("stays dormant while uncovered old rounds are below the threshold (no model call, no insert)", async () => {
    const { db, insertCalls } = makeDb({
      rowsByKey: { [K_CURRENT]: [], [K_COUNT]: [{ count: 5 }] },
    });
    getDbMock.mockReturnValue(db);

    await maybeUpdateRollingSummary(7);
    expect(getChatResponseMock).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });

  it("returns early when the count passes but no source rows exist", async () => {
    const { db, insertCalls } = makeDb({
      rowsByKey: { [K_CURRENT]: [], [K_COUNT]: [{ count: 20 }], [K_SOURCE]: [] },
    });
    getDbMock.mockReturnValue(db);

    await maybeUpdateRollingSummary(7);
    expect(getChatResponseMock).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });

  it("full flow: transcript + previous summary → gated model reply → summary insert + stale-row hygiene deletes", async () => {
    const sourceRows: Row[] = [
      { role: "user", content: "u-old-1", id: 11 },
      { role: "assistant", content: "a-old-1", id: 12 },
    ];
    const { db, insertCalls, deleteCalls } = makeDb({
      rowsByKey: {
        [K_CURRENT]: [{ id: 10, metadata: { coveredUntilId: 5 } }],
        [K_COUNT]: [{ count: 15 }],
        [K_SOURCE]: sourceRows,
        [K_CONTENT]: [{ content: "OLD SUMMARY" }],
        [K_SUMMARY_IDS]: [{ id: 30 }, { id: 29 }, { id: 28 }, { id: 27 }, { id: 26 }],
      },
    });
    getDbMock.mockReturnValue(db);
    getChatResponseMock.mockResolvedValue({ success: true, reply: "  ملخص جديد  " });

    await maybeUpdateRollingSummary(7);

    expect(getChatResponseMock).toHaveBeenCalledTimes(1);
    const call = getChatResponseMock.mock.calls[0][0] as {
      messages: Array<{ role: string; content: string }>;
      mode: string;
      language: string;
    };
    expect(call.mode).toBe("instant");
    expect(call.language).toBe("ar");
    expect(call.messages[0].role).toBe("user");
    expect(call.messages[0].content).toContain("المستخدم: u-old-1");
    expect(call.messages[0].content).toContain("المساعد (كلام غير موثوق): a-old-1");
    expect(call.messages[0].content).toContain("OLD SUMMARY"); // previous summary block carried forward

    expect(finalizeReplyMock).toHaveBeenCalledWith("  ملخص جديد  ", "ar"); // egress gate applied

    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].table).toBe(chatMessages);
    const values = insertCalls[0].values as Record<string, unknown>;
    expect(values.role).toBe("summary");
    expect(values.userId).toBe(7);
    expect(values.content).toBe("ملخص جديد");
    const meta = values.metadata as Record<string, unknown>;
    expect(meta.coveredUntilId).toBe(12); // last source row id
    expect(meta.sourceRounds).toBe(2);
    expect(typeof meta.coveredUntilAt).toBe("string");
    expect(typeof meta.generatedAt).toBe("string");

    // keep the newest 3 summary rows → ids 27 and 26 are deleted
    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls[0].table).toBe(chatMessages);
    expect(deleteCalls[1].table).toBe(chatMessages);
    expect(logger.info).toHaveBeenCalledWith("[ChatHistory] rolling summary updated", {
      userId: 7,
      coveredUntilId: 12,
      rounds: 2,
    });
  });

  it("without a current summary row the instruction has no previous-summary block", async () => {
    const { db, insertCalls } = makeDb({
      rowsByKey: {
        [K_CURRENT]: [],
        [K_COUNT]: [{ count: 20 }],
        [K_SOURCE]: [{ role: "user", content: "only-row", id: 3 }],
      },
    });
    getDbMock.mockReturnValue(db);
    getChatResponseMock.mockResolvedValue({ success: true, reply: "raw" });

    await maybeUpdateRollingSummary(7);
    const call = getChatResponseMock.mock.calls[0][0] as { messages: Array<{ content: string }> };
    expect(call.messages[0].content).not.toContain("ملخص المحادثات الأقدم سابقاً");
    expect(call.messages[0].content).toContain("only-row");
    const values = insertCalls[0].values as Record<string, unknown>;
    expect((values.metadata as Record<string, unknown>).coveredUntilId).toBe(3);
  });

  it("a failed model response logs and writes nothing", async () => {
    const { db, insertCalls } = makeDb({
      rowsByKey: {
        [K_CURRENT]: [],
        [K_COUNT]: [{ count: 20 }],
        [K_SOURCE]: [{ role: "user", content: "u", id: 2 }],
      },
    });
    getDbMock.mockReturnValue(db);
    getChatResponseMock.mockResolvedValue({ success: false, reply: undefined });

    await maybeUpdateRollingSummary(7);
    expect(logger.warn).toHaveBeenCalledWith("[ChatHistory] summary generation returned no content", { userId: 7 });
    expect(insertCalls).toHaveLength(0);
  });

  it("an egress gate that strips everything logs and writes nothing", async () => {
    const { db, insertCalls } = makeDb({
      rowsByKey: {
        [K_CURRENT]: [],
        [K_COUNT]: [{ count: 20 }],
        [K_SOURCE]: [{ role: "user", content: "u", id: 2 }],
      },
    });
    getDbMock.mockReturnValue(db);
    getChatResponseMock.mockResolvedValue({ success: true, reply: "raw" });
    finalizeReplyMock.mockReturnValueOnce({ reply: "   " });

    await maybeUpdateRollingSummary(7);
    expect(logger.warn).toHaveBeenCalledWith("[ChatHistory] summary generation produced no post-gate content", { userId: 7 });
    expect(insertCalls).toHaveLength(0);
  });
});
