/**
 * CHATBOT ROUTER — ELECTRICAL GATE + SCREEN-SESSION endpoints (HTTP level).
 *
 * ✅ Review fix tests (2026-12-09): locks the corrected behavior of the
 * screen-sessions feature through the REAL Hono router (no server, no DB):
 *   1. The BYOK gate fires on client-started SESSIONS only — and a rejected
 *      request no longer INSERTs a session row (the old double-count bug).
 *   2. The electrical classification gate rejects non-electrical screens /
 *      questions with 400 NOT_ELECTRICAL and refunds the held vision
 *      reservation exactly once.
 *   3. A passing gate stamps the detected program on the user's open session.
 *   4. POST /screen-session/end enforces OWNERSHIP (404 on foreign sessions)
 *      and clamps invalid input.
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
// ✅ audit run-4: the BYOK gate now also reads the server-authoritative screen
// meter (getImageQuotaUsed on the account screen lane) — mocked so tests can
// pin both the session-count path and the frame-budget path.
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
vi.mock("./lib/course-catalog.js", () => ({
  getCourseCatalogText,
  getCourseCatalogLiteText,
  COURSE_CATALOG_CACHE_KEY: "chatbot:course-catalog",
  COURSE_CATALOG_LITE_CACHE_KEY: "chatbot:course-catalog-lite",
}));

// ── Gate-specific mocks ──

const requiresByokForScreenShare = vi.hoisted(() => vi.fn());
const startScreenSession = vi.hoisted(() => vi.fn());
const updateUserOpenSessionProgram = vi.hoisted(() => vi.fn());
const endScreenSession = vi.hoisted(() => vi.fn());
vi.mock("./lib/screen-session.js", () => ({
  requiresByokForScreenShare,
  startScreenSession,
  updateUserOpenSessionProgram,
  endScreenSession,
  FREE_SESSION_LIMIT: 5,
}));

const classifyScreenContent = vi.hoisted(() => vi.fn());
vi.mock("./lib/chatbot-vision.js", () => ({
  classifyScreenContent,
  readImageViaVisionModels: vi.fn(),
}));

const getUserByokConfig = vi.hoisted(() => vi.fn());
vi.mock("./lib/chatbot-byok.js", () => ({ getUserByokConfig }));

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("./lib/logger.js", () => ({ logger }));

vi.mock("./chatbot-feedback-route.js", () => ({ chatbotFeedbackRoute: new Hono() }));

import { chatbotRouter } from "./chatbot-router";

const IMG = "data:image/jpeg;base64,AAAA";

const screenParts = (text: string) => [
  { type: "text", text },
  { type: "image_url", image_url: { url: IMG }, source: "screen_capture" },
];

const USER = { id: 7, username: "student", name: "Student", email: "s@test", role: "user", emailVerifiedAt: null, createdAt: new Date() };

beforeEach(() => {
  resolveOptionalUser.mockReset().mockResolvedValue(USER);
  tryConsumeImageQuota.mockReset().mockResolvedValue({ admitted: true, used: 0 });
  refundImageQuota.mockReset().mockResolvedValue(undefined);
  getLatestSummaryText.mockReset().mockResolvedValue(null);
  persistChatRound.mockReset().mockResolvedValue(undefined);
  getChatResponse.mockReset();
  getStreamResponse.mockReset();
  requiresByokForScreenShare.mockReset().mockResolvedValue(false);
  getImageQuotaUsed.mockReset().mockResolvedValue(0);
  startScreenSession.mockReset().mockResolvedValue({ ok: true, sessionId: 1 });
  updateUserOpenSessionProgram.mockReset().mockResolvedValue(undefined);
  endScreenSession.mockReset().mockResolvedValue({ ok: true, sessionId: 1, frameCount: 0, programDetected: "Other" });
  classifyScreenContent.mockReset().mockResolvedValue({ isElectrical: true, program: "ETAP", confidence: 0.9, evidence: ["load flow window"] });
  getUserByokConfig.mockReset().mockResolvedValue(null);
});

const postChat = (question: string) =>
  chatbotRouter.request("/", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: screenParts(question) }], language: "en" }),
    headers: { "Content-Type": "application/json" },
  });

describe("POST /api/chatbot — BYOK gate", () => {
  it("blocks a free user who exhausted their client-started sessions — and inserts NO session row", async () => {
    requiresByokForScreenShare.mockResolvedValue(true);
    getUserByokConfig.mockResolvedValue(null);
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(403);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("BYOK_REQUIRED");
    // ✅ review fix: rejected requests no longer inflate the session meter
    expect(startScreenSession).not.toHaveBeenCalled();
    expect(getChatResponse).not.toHaveBeenCalled();
    expect(classifyScreenContent).not.toHaveBeenCalled();
  });

  it("lets a user with a valid BYOK config through (no extra session row here either)", async () => {
    requiresByokForScreenShare.mockResolvedValue(true);
    getUserByokConfig.mockResolvedValue({ provider: "openai", baseUrl: "https://api.example.com/v1", apiKey: "sk", modelId: "m" });
    getChatResponse.mockResolvedValue({ success: true, reply: "OK", model: "mock/model" });
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(200);
    expect(startScreenSession).not.toHaveBeenCalled();
    expect(getChatResponse).toHaveBeenCalledTimes(1);
  });

  // ✅ SECURITY FIX (audit run-4, fp ai.screen-session.byok-gate-client-optin-bypass):
  // the gate no longer depends solely on client-voluntary session rows — a
  // direct API caller who never calls /screen-session/start now hits
  // BYOK_REQUIRED once the server-observed daily screen-frame budget is
  // exhausted.
  it("audit run-4: a client that never started sessions is still gated once the server-observed screen budget is exhausted", async () => {
    requiresByokForScreenShare.mockResolvedValue(false); // gate input was starved — zero client-started rows
    getImageQuotaUsed.mockResolvedValue(60); // server-observed: daily screen lane exhausted
    getUserByokConfig.mockResolvedValue(null); // no BYOK key
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(403);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("BYOK_REQUIRED");
    expect(getChatResponse).not.toHaveBeenCalled();
  });

  it("audit run-4: a BYOK holder passes the same exhausted-budget gate", async () => {
    requiresByokForScreenShare.mockResolvedValue(false);
    getImageQuotaUsed.mockResolvedValue(60);
    getUserByokConfig.mockResolvedValue({ provider: "openai", baseUrl: "https://api.example.com/v1", apiKey: "sk", modelId: "m" });
    getChatResponse.mockResolvedValue({ success: true, reply: "OK", model: "mock/model" });
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(200);
    expect(getChatResponse).toHaveBeenCalledTimes(1);
  });

  it("audit run-4: below the budget the meter is read but never blocks", async () => {
    requiresByokForScreenShare.mockResolvedValue(false);
    getImageQuotaUsed.mockResolvedValue(59);
    getUserByokConfig.mockResolvedValue(null);
    getChatResponse.mockResolvedValue({ success: true, reply: "OK", model: "mock/model" });
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(200);
    expect(getImageQuotaUsed).toHaveBeenCalledWith("u7#screen");
  });
});

describe("POST /api/chatbot — electrical classification gate", () => {
  it("passes an electrical screen + electrical question and stamps the program", async () => {
    classifyScreenContent.mockResolvedValue({ isElectrical: true, program: "PowerFactory", confidence: 0.9, evidence: [] });
    getChatResponse.mockResolvedValue({ success: true, reply: "OK", model: "mock/model" });
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(200);
    expect(updateUserOpenSessionProgram).toHaveBeenCalledWith(7, "PowerFactory");
    expect(refundImageQuota).not.toHaveBeenCalled();
  });

  it("rejects a non-electrical screen with 400 NOT_ELECTRICAL and refunds the reservation", async () => {
    classifyScreenContent.mockResolvedValue({ isElectrical: false, program: "Other", confidence: 0.9, evidence: ["spreadsheet"] });
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(400);
    const body = await res.json() as { code: string; error: string };
    expect(body.code).toBe("NOT_ELECTRICAL");
    expect(getChatResponse).not.toHaveBeenCalled();
    expect(updateUserOpenSessionProgram).not.toHaveBeenCalled();
    expect(refundImageQuota).toHaveBeenCalledTimes(1);
    expect(refundImageQuota).toHaveBeenCalledWith("u7#screen", 1);
  });

  it("rejects an electrical screen with a clearly non-electrical question", async () => {
    getChatResponse.mockClear();
    const res = await postChat("How do I write a python script to parse json files?");
    expect(res.status).toBe(400);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("NOT_ELECTRICAL");
    expect(getChatResponse).not.toHaveBeenCalled();
  });

  it("fail-open: a classification provider failure lets the request through", async () => {
    classifyScreenContent.mockResolvedValue({ isElectrical: true, program: "Other", confidence: 0.1, evidence: ["classification failed - fail open"] });
    getChatResponse.mockResolvedValue({ success: true, reply: "OK", model: "mock/model" });
    const res = await postChat("Explain this load flow screen");
    expect(res.status).toBe(200);
  });
});

describe("POST /api/chatbot/screen-session/end — ownership contract", () => {
  const postEnd = (body: unknown) =>
    chatbotRouter.request("/screen-session/end", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });

  it("ends the caller's own session with clamped, whitelisted input", async () => {
    endScreenSession.mockResolvedValue({ ok: true, sessionId: 42, frameCount: 12, programDetected: "ETAP" });
    const res = await postEnd({ sessionId: 42, frameCount: 12, programDetected: "ETAP" });
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean };
    expect(body.success).toBe(true);
    // ✅ review fix: userId is passed — the UPDATE matches (id, userId)
    expect(endScreenSession).toHaveBeenCalledWith(42, 7, 12, "ETAP");
  });

  it("404s a session the caller does not own (IDOR guard)", async () => {
    endScreenSession.mockResolvedValue({ ok: false, sessionId: 99, frameCount: 0, programDetected: "Other" });
    const res = await postEnd({ sessionId: 99, frameCount: 1 });
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("SESSION_NOT_FOUND");
  });

  it("400s on an invalid sessionId before touching the DB", async () => {
    const res = await postEnd({ sessionId: -1 });
    expect(res.status).toBe(400);
    expect(endScreenSession).not.toHaveBeenCalled();
  });

  it("401s guests", async () => {
    resolveOptionalUser.mockResolvedValueOnce(null);
    const res = await postEnd({ sessionId: 1 });
    expect(res.status).toBe(401);
    expect(endScreenSession).not.toHaveBeenCalled();
  });
});
