/**
 * ✅ LENGTH-CUT CONTINUATION (owner report 2026-12-11) — endpoint seam tests
 * (HTTP contract level, REAL Hono router, no server, no DB).
 *
 * Owner symptom: a LONG chatbot answer stops mid-sentence ("بيوقف بدون ما
 * يخلص الإجابة كامله… لازم تقوله كمل") — the winner's upstream hit the
 * max_tokens cap (finish_reason="length"), which is protocol-clean, so the
 * truncated answer shipped and the user had to type "أكمل".
 *
 * Root cure locked here (all through POST /api/chatbot/stream):
 *   1. A winner stream ending with the internal {"finish":"length"} event and
 *      an incomplete-looking reply triggers a CONTINUATION round: the
 *      endpoint re-walks getStreamResponse with the accumulated partial as an
 *      assistant prefill + the bilingual continue-instruction, and the extra
 *      text streams live through the same leak-gated forwarder.
 *   2. The client sees ONE model event, the FULL combined text, and ONE
 *      [DONE] — the internal finish event NEVER reaches the wire.
 *   3. Guards: "stop" finishers and complete-looking replies never continue;
 *      empty continuation rounds stop the chain (no infinite loops);
 *      persistence receives the FULL reply.
 *   4. BYOK winners keep the user's own model for the continuation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// ── Hoisted mocks (same pattern as chatbot-router.screen-flow.test.ts) ──

const resolveOptionalUser = vi.hoisted(() => vi.fn());
vi.mock("./context.js", () => ({ resolveOptionalUser }));

const getClientIpFromHono = vi.hoisted(() => vi.fn(() => "203.0.113.7"));
vi.mock("./lib/client-ip.js", () => ({ getClientIpFromHono }));

const getChatResponse = vi.hoisted(() => vi.fn());
const getStreamResponse = vi.hoisted(() => vi.fn());
vi.mock("./lib/chatbot.js", () => ({ getChatResponse, getStreamResponse }));

const tryConsumeImageQuota = vi.hoisted(() => vi.fn());
const refundImageQuota = vi.hoisted(() => vi.fn());
const getImageQuotaUsed = vi.hoisted(() => vi.fn());
vi.mock("./lib/image-quota.js", () => ({
  tryConsumeImageQuota,
  refundImageQuota,
  getImageQuotaUsed,
  screenFrameQuotaKey: (ip: string) => `${ip}#screen`,
  DAILY_IMAGE_LIMIT: 5,
  DAILY_SCREEN_FRAME_LIMIT: 60,
  visionQuotaLane: (screenCapture: boolean, ip: string) =>
    screenCapture
      ? { key: `${ip}#screen`, limit: 60, screen: true }
      : { key: ip, limit: 5, screen: false },
}));

const persistChatRound = vi.hoisted(() => vi.fn());
const getChatHistory = vi.hoisted(() => vi.fn());
const getLatestSummaryText = vi.hoisted(() => vi.fn());
vi.mock("./lib/chat-history.js", () => ({
  persistChatRound,
  getChatHistory,
  getLatestSummaryText,
  maybeUpdateRollingSummary: vi.fn(),
  CHAT_HISTORY_LIMIT: 50,
}));

const getCourseCatalogText = vi.hoisted(() => vi.fn(async () => ""));
const getCourseCatalogLiteText = vi.hoisted(() => vi.fn(async () => ""));
vi.mock("./lib/course-catalog.js", () => ({ getCourseCatalogText, getCourseCatalogLiteText, COURSE_CATALOG_CACHE_KEY: "chatbot:course-catalog", COURSE_CATALOG_LITE_CACHE_KEY: "chatbot:course-catalog-lite" }));

const getUserByokConfig = vi.hoisted(() => vi.fn());
vi.mock("./lib/chatbot-byok.js", () => ({ getUserByokConfig }));

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("./lib/logger.js", () => ({ logger }));

vi.mock("./chatbot-feedback-route.js", () => ({ chatbotFeedbackRoute: new Hono() }));

import { chatbotRouter } from "./chatbot-router";

const enc = new TextEncoder();

/** Build a winner stream that emits the given normalized events. */
function winnerStream(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

const text = (t: string) => ({ text: t });
const finishLength = { finish: "length" };

/** Drain the endpoint SSE body and return the parsed client-visible events. */
async function readClientEvents(res: Response): Promise<Array<Record<string, unknown> | "[DONE]">> {
  const events: Array<Record<string, unknown> | "[DONE]"> = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const l of lines) {
      const t = l.trim();
      if (!t || t.startsWith(":")) continue;
      if (t === "data: [DONE]") { events.push("[DONE]"); continue; }
      if (!t.startsWith("data: ")) continue;
      try { events.push(JSON.parse(t.slice(6)) as Record<string, unknown>); } catch { /* skip */ }
    }
  }
  return events;
}

const postStream = () =>
  chatbotRouter.request("/stream", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: "اشرح لي خطوة بخطوة كيف أصمم شبكة كهربائية كاملة لمبنى خرساني من الألف إلى الياء مع كل التفاصيل والجداول والحسابات" }], language: "ar" }),
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  resolveOptionalUser.mockReset().mockResolvedValue({ id: 7, username: "student", name: "Student", email: "s@test", role: "user", emailVerifiedAt: null, createdAt: new Date() });
  tryConsumeImageQuota.mockReset().mockResolvedValue({ admitted: true, used: 0 });
  refundImageQuota.mockReset().mockResolvedValue(undefined);
  getImageQuotaUsed.mockReset().mockResolvedValue(0);
  getLatestSummaryText.mockReset().mockResolvedValue(null);
  persistChatRound.mockReset().mockResolvedValue(undefined);
  getChatResponse.mockReset();
  getStreamResponse.mockReset();
  getUserByokConfig.mockReset().mockResolvedValue({ provider: "bynara", baseUrl: "https://router.bynara.id/v1", apiKey: "test-key-not-real", modelId: "glm-free", enabled: true });
});

describe("POST /stream — length-cut continuation chain", () => {
  it("a finish=length winner mid-sentence continues ONCE and ships the FULL answer", async () => {
    // Walk call 1: truncated answer cut by the token cap.
    // Walk call 2 (continuation): the missing tail, ending cleanly.
    getStreamResponse
      .mockResolvedValueOnce({ stream: winnerStream([text("الخطوة الأولى: حساب الأحمال تم بنجاح والخطوة الثانية هي اختيار الكابلات المناسبة للج"), ...[finishLength]]), model: "byok:glm-free" })
      .mockResolvedValueOnce({ stream: winnerStream([text("دات الرئيسية حسب جدول الأحمال المعتمد.")]), model: "byok:glm-free" });

    const res = await postStream();
    expect(res.status).toBe(200);
    const events = await readClientEvents(res);

    // Continuation round actually happened.
    expect(getStreamResponse).toHaveBeenCalledTimes(2);

    // The continuation request carries the partial as assistant prefill +
    // the bilingual continue-instruction, text-only (no re-read of vision).
    const contArg = getStreamResponse.mock.calls[1]?.[0] as { messages: Array<{ role: string; content: string }>; vision: boolean; byok: unknown };
    const lastTwo = contArg.messages.slice(-2);
    expect(lastTwo[0]).toMatchObject({ role: "assistant" });
    expect(lastTwo[0].content).toContain("الخطوة الأولى");
    expect(lastTwo[1]).toMatchObject({ role: "user" });
    expect(lastTwo[1].content).toContain("أكمل إجابتك السابقة");
    expect(contArg.vision).toBe(false);
    // BYOK winners keep the user's own model for the continuation.
    expect(contArg.byok).not.toBeNull();

    // Client contract: ONE model event (OPAQUE key — the never-name-providers
    // contract means the wire model is a hash, NOT the raw "byok:…" tag),
    // full combined text IN ORDER, NO finish event on the wire, ONE [DONE].
    const modelEvents = events.filter((e) => e !== "[DONE]" && "model" in (e as Record<string, unknown>));
    expect(modelEvents).toHaveLength(1);
    expect(modelEvents[0]).toMatchObject({ model: expect.stringMatching(/^m_[0-9a-f]+$/) });
    const joined = events.filter((e) => e !== "[DONE]" && "text" in (e as Record<string, unknown>)).map((e) => (e as { text: string }).text).join("");
    expect(joined).toContain("الخطوة الأولى");
    expect(joined).toContain("جدول الأحمال المعتمد.");
    expect(events.some((e) => e !== "[DONE]" && "finish" in (e as Record<string, unknown>))).toBe(false);
    expect(events.filter((e) => e === "[DONE]")).toHaveLength(1);
    expect(events[events.length - 1]).toBe("[DONE]");

    // The persisted copy is the FULL reply (original + continuation).
    expect(persistChatRound).toHaveBeenCalledTimes(1);
    const persisted = persistChatRound.mock.calls[0] as unknown[];
    expect(String((persisted[1] as { assistantText: string }).assistantText)).toContain("جدول الأحمال المعتمد.");
  });

  it("a COMPLETE-looking finish=length reply is NOT continued (junk guard)", async () => {
    getStreamResponse.mockResolvedValueOnce({ stream: winnerStream([text("هذه إجابة كاملة تنتهي بجملة مكتملة."), finishLength]), model: "byok:m" });
    const res = await postStream();
    expect(res.status).toBe(200);
    await readClientEvents(res);
    expect(getStreamResponse).toHaveBeenCalledTimes(1);
  });

  it("a finish=stop winner NEVER continues (only the length family triggers)", async () => {
    getStreamResponse.mockResolvedValueOnce({ stream: winnerStream([text("إجابة عادية بدون انقطاع")]), model: "platform/model" });
    const res = await postStream();
    expect(res.status).toBe(200);
    await readClientEvents(res);
    expect(getStreamResponse).toHaveBeenCalledTimes(1);
  });

  it("an EMPTY continuation round stops the chain — partial reply stays and is persisted", async () => {
    getStreamResponse
      .mockResolvedValueOnce({ stream: winnerStream([text("إجابة مقطوعة بدون علامة نهاية الجمل"), finishLength]), model: "platform/model" })
      .mockResolvedValueOnce({ stream: winnerStream([]), model: "platform/model" }); // dud continuation
    const res = await postStream();
    expect(res.status).toBe(200);
    const events = await readClientEvents(res);
    // Chain stopped after the no-progress round (no third walk).
    expect(getStreamResponse).toHaveBeenCalledTimes(2);
    // The delivered partial text stays on screen — never worse than before.
    const joined = events.filter((e) => e !== "[DONE]" && "text" in (e as Record<string, unknown>)).map((e) => (e as { text: string }).text).join("");
    expect(joined).toContain("إجابة مقطوعة");
    // The partial reply still persists (the winner DID deliver content).
    expect(persistChatRound).toHaveBeenCalledTimes(1);
    const persisted = persistChatRound.mock.calls[0] as unknown[];
    expect(String((persisted[1] as { assistantText: string }).assistantText)).toContain("إجابة مقطوعة");
  });

  it("the finish event from a MID-STREAM DEATH (no marker) never triggers continuation", async () => {
    // Winner dies with text only (no finish, no [DONE] inside the winner stream).
    getStreamResponse.mockResolvedValueOnce({ stream: winnerStream([text("بداية الإجابة ثم انقطاع")]), model: "platform/model" });
    const res = await postStream();
    expect(res.status).toBe(200);
    await readClientEvents(res);
    expect(getStreamResponse).toHaveBeenCalledTimes(1);
  });

  it("platform winners continue WITHOUT the user's BYOK config (falls to cascade)", async () => {
    getStreamResponse
      .mockResolvedValueOnce({ stream: winnerStream([text("نص مقطوع حرفياً في منتصف الك"), finishLength]), model: "platform/model" })
      .mockResolvedValueOnce({ stream: winnerStream([text("لمة قبل أن يكتمل المعنى للسؤال.")]), model: "platform/model" });
    const res = await postStream();
    expect(res.status).toBe(200);
    await readClientEvents(res);
    expect(getStreamResponse).toHaveBeenCalledTimes(2);
    const contArg = getStreamResponse.mock.calls[1]?.[0] as { byok: unknown };
    expect(contArg.byok).toBeNull();
  });
});
