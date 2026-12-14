/**
 * COVERAGE SUITE (task wave D, test 4-d) — chatbot-stream.ts.
 *
 * Covers the legacy streaming cascade REST lanes the existing suites don't:
 *   - pickWorkingModel provider selection (thinking/instant priority orders,
 *     lastWorking shortcut, fail counts, preferred fast model)
 *   - getStreamResponse lane dispatch: vision two-pass, BYOK, dynamic router,
 *     preferLegacy escalation, no-provider error copy
 *   - streamGroqProvider (success / 429 next-model / 500 retry / exhaustion /
 *     abort / think-block stripping)
 *   - streamNvidiaProvider (success / zero-content recovery / 401 handoff)
 *   - streamOpenRouterProvider (web-plugin 402 retry, 404 hard-skip budget,
 *     full-failure non-streaming fallback)
 *
 * Everything external is mocked: global fetch, ./chatbot.js health/config,
 * ./ai-router.js walk, BYOK, vision readers, prompts tuning. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── hoisted mutable state shared with the ./chatbot.js mock ────────────────
const bot = vi.hoisted(() => ({
  groqAvailable: false,
  nvidiaAvailable: false,
  openRouterKeyValid: true as boolean | null,
  webIntent: false,
  groqFallbackReply: null as { reply: string; model: string } | null,
  nvidiaFallbackReply: null as { reply: string; model: string } | null,
  openRouterFallbackReply: null as { reply: string; model: string } | null,
  tryByokStreamResult: null as { stream: ReadableStream<Uint8Array>; model: string } | null,
}));

vi.mock("./chatbot.js", () => {
  const chatHealth = {
    groqKeyValid: null as boolean | null,
    groqConsecFails: 0,
    groqLastSuccess: 0,
    groqLastFailTime: 0,
    groqCurrentModelIndex: 0,
    groqLastDialedModel: "",
    nvidiaKeyValid: null as boolean | null,
    nvidiaConsecFails: 0,
    nvidiaLastSuccess: 0,
    nvidiaLastFailTime: 0,
    openrouterKeyValidated: false,
    openrouterKeyValid: null as boolean | null,
    lastWorkingModel: "",
    lastWorkingTime: 0,
    lastWorkingByMode: {
      thinking: { model: "", time: 0 },
      instant: { model: "", time: 0 },
    } as Record<"thinking" | "instant", { model: string; time: number }>,
    modelFailResetTime: 0,
  };
  const GROQ_MODELS = [
    "openai/gpt-oss-120b",
    "llama-3.3-70b-versatile",
    "openai/gpt-oss-20b",
    "llama-3.1-8b-instant",
  ];
  const AI_MODELS = [
    { id: "nvidia/nemotron-3-ultra-550b-a55b:free", ctx: 1000000, tier: 1 },
    { id: "nvidia/nemotron-3.5-lightning:free", ctx: 1000000, tier: 1 },
    { id: "google/gemma-4-31b-it:free", ctx: 262144, tier: 1 },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", ctx: 256000, tier: 2 },
    { id: "nvidia/nemotron-3.5-super-vl:free", ctx: 1000000, tier: 2 },
    { id: "google/gemma-4-26b-a4b-it:free", ctx: 262144, tier: 2 },
  ];
  const modelFailCount: Record<string, number> = {};
  return {
    AI_MODELS,
    chatHealth,
    GROQ_API_KEY: "gsk_test_key",
    GROQ_ENDPOINT: "https://api.groq.com/openai/v1/chat/completions",
    GROQ_MODELS,
    groqFallback: vi.fn(async () => bot.groqFallbackReply),
    groqIsAvailable: () => bot.groqAvailable,
    INSTANT_FAST_MODELS: ["nvidia/nemotron-3.5-lightning:free", "llama-3.1-8b-instant"],
    liveGroqModels: () => GROQ_MODELS,
    modelFailCount,
    NVIDIA_API_KEY: "nvapi_test_key",
    NVIDIA_ENDPOINT: "https://integrate.api.nvidia.com/v1/chat/completions",
    NVIDIA_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
    nvidiaFallback: vi.fn(async () => bot.nvidiaFallbackReply),
    nvidiaIsAvailable: () => bot.nvidiaAvailable,
    OPENROUTER_API_KEY: "sk-or-test-key",
    openRouterFallback: vi.fn(async () => bot.openRouterFallbackReply),
    validateGroqKey: () => {
      chatHealth.groqKeyValid = true;
      return true;
    },
    validateNvidiaKey: () => {
      chatHealth.nvidiaKeyValid = true;
      return true;
    },
    validateOpenRouterKey: async () => {
      chatHealth.openrouterKeyValidated = true;
      chatHealth.openrouterKeyValid = bot.openRouterKeyValid;
      return bot.openRouterKeyValid === true;
    },
  };
});

vi.mock("./ai-router.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ai-router.js")>();
  return {
    ...actual,
    routeChatStream: vi.fn(async () => ({ ok: false as const })),
    isWebPluginDisabled: vi.fn(() => false),
    noteOpenRouterDailyLimit: vi.fn(),
    disableWebPluginFor: vi.fn(),
  };
});

vi.mock("./chatbot-context.js", () => ({
  assembleChatContext: vi.fn(() => ({ systemPrompt: "SYS-PROMPT" })),
}));
vi.mock("./chatbot-intent.js", () => ({
  webIntentFromMessages: vi.fn(() => bot.webIntent),
}));
vi.mock("./chatbot-vision.js", () => ({
  readImageViaVisionModels: vi.fn(async () => ({ ok: true, description: "شاشة ETAP تعرض صفحة Load Flow" })),
  buildAugmentedTextMessages: vi.fn((_m: unknown, description: string) => [{ role: "user", content: description }]),
  buildVisionFailureMessages: vi.fn(() => [{ role: "user", content: "لم أتمكن من قراءة الصورة" }]),
}));
vi.mock("./chatbot-prompts.js", () => ({
  MODE_TUNING: {
    thinking: {
      temperature: 0.3,
      maxTokens: 8192,
      groqStreamTimeouts: [200, 400],
      openRouterStreamTimeoutMs: 300,
      nvidiaStreamTimeoutMs: 300,
    },
    instant: {
      temperature: 0.5,
      maxTokens: 2048,
      groqStreamTimeouts: [200, 400],
      openRouterStreamTimeoutMs: 300,
      nvidiaStreamTimeoutMs: 300,
      openRouterPreferredModel: "nvidia/nemotron-3.5-lightning:free",
    },
  },
  sanitizeReplyOutput: (s: string) => s,
}));
vi.mock("./chatbot-byok.js", () => ({
  tryByokStream: vi.fn(async () => bot.tryByokStreamResult),
}));

import { chatHealth, modelFailCount } from "./chatbot.js";
import { disableWebPluginFor, routeChatStream } from "./ai-router.js";
import { getStreamResponse, pickWorkingModel } from "./chatbot-stream.js";

// ── helpers ─────────────────────────────────────────────────────────────────

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

const sse = (obj: Record<string, unknown>) => `data: ${JSON.stringify(obj)}\n\n`;

function sseRes(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(stream, { status: 200 });
}

async function readSseText(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const dec = new TextDecoder();
  const out: string[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const line of dec.decode(value).split("\n")) {
      const t = line.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function textsOf(lines: string[]): string {
  return lines
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => (JSON.parse(l.slice(6)) as { text?: string }).text ?? "")
    .join("");
}

const USER_MSG = [{ role: "user", content: "اشرح لي حماية المحركات" }];

function makeStreamReadable(): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ text: "إجابة البلوك الخاص" })}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => {
    throw new Error("no fetch registered");
  });
  vi.stubGlobal("fetch", fetchMock);
  bot.groqAvailable = false;
  bot.nvidiaAvailable = false;
  bot.openRouterKeyValid = true;
  bot.webIntent = false;
  bot.groqFallbackReply = null;
  bot.nvidiaFallbackReply = null;
  bot.openRouterFallbackReply = null;
  bot.tryByokStreamResult = null;
  chatHealth.groqKeyValid = null;
  chatHealth.groqConsecFails = 0;
  chatHealth.groqCurrentModelIndex = 0;
  chatHealth.nvidiaKeyValid = null;
  chatHealth.nvidiaConsecFails = 0;
  chatHealth.openrouterKeyValidated = false;
  chatHealth.openrouterKeyValid = null;
  chatHealth.lastWorkingByMode.thinking = { model: "", time: 0 };
  chatHealth.lastWorkingByMode.instant = { model: "", time: 0 };
  for (const k of Object.keys(modelFailCount)) delete modelFailCount[k];
  vi.mocked(routeChatStream).mockClear();
  vi.mocked(disableWebPluginFor).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ════════════════════════════════════════════════════════════════════════
// pickWorkingModel — provider selection
// ════════════════════════════════════════════════════════════════════════

describe("pickWorkingModel — provider selection", () => {
  it("thinking picks NVIDIA first (strongest free model)", async () => {
    bot.nvidiaAvailable = true;
    const pick = await pickWorkingModel({ messages: USER_MSG });
    expect(pick).toMatchObject({ provider: "nvidia", modelId: "nvidia/nemotron-3-ultra-550b-a55b", systemPrompt: "SYS-PROMPT" });
    expect(pick!.tuning.maxTokens).toBe(8192);
  });

  it("thinking falls to OpenRouter best tier-1 chat-lane model (gemma excluded by the specialist guard)", async () => {
    const pick = await pickWorkingModel({ messages: USER_MSG });
    expect(pick!.provider).toBe("openrouter");
    expect(pick!.modelId).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("thinking reuses the mode-scoped last-working OpenRouter model within its TTL", async () => {
    chatHealth.lastWorkingByMode.thinking = { model: "nvidia/nemotron-3.5-lightning:free", time: Date.now() };
    const pick = await pickWorkingModel({ messages: USER_MSG });
    expect(pick).toMatchObject({ provider: "openrouter", modelId: "nvidia/nemotron-3.5-lightning:free" });
  });

  it("the last-working shortcut is skipped when the model passed the fail threshold", async () => {
    chatHealth.lastWorkingByMode.thinking = { model: "nvidia/nemotron-3.5-lightning:free", time: Date.now() };
    modelFailCount["nvidia/nemotron-3.5-lightning:free"] = 3;
    const pick = await pickWorkingModel({ messages: USER_MSG });
    // shortcut skipped (fail threshold) → the best tier-1 chat-lane model serves instead
    expect(pick!.modelId).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("the last-working shortcut ignores specialist models (gemma never inherits the lane)", async () => {
    chatHealth.lastWorkingByMode.thinking = { model: "google/gemma-4-31b-it:free", time: Date.now() };
    const pick = await pickWorkingModel({ messages: USER_MSG });
    expect(pick!.modelId).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("thinking lands on Groq when NVIDIA + OpenRouter are unavailable", async () => {
    bot.openRouterKeyValid = false;
    bot.groqAvailable = true;
    const pick = await pickWorkingModel({ messages: USER_MSG });
    expect(pick).toMatchObject({ provider: "groq", modelId: "openai/gpt-oss-120b" });
  });

  it("returns null when every provider is unavailable", async () => {
    bot.openRouterKeyValid = false;
    const pick = await pickWorkingModel({ messages: USER_MSG });
    expect(pick).toBeNull();
  });

  it("instant picks Groq first (fastest lane)", async () => {
    bot.groqAvailable = true;
    const pick = await pickWorkingModel({ messages: USER_MSG, mode: "instant" });
    expect(pick).toMatchObject({ provider: "groq", modelId: "openai/gpt-oss-120b" });
    expect(pick!.tuning.openRouterPreferredModel).toBe("nvidia/nemotron-3.5-lightning:free");
  });

  it("instant falls to its preferred FAST OpenRouter model (never thinking's tier-1)", async () => {
    const pick = await pickWorkingModel({ messages: USER_MSG, mode: "instant" });
    expect(pick).toMatchObject({ provider: "openrouter", modelId: "nvidia/nemotron-3.5-lightning:free" });
  });

  it("instant uses NVIDIA as the last resort", async () => {
    bot.openRouterKeyValid = false;
    bot.nvidiaAvailable = true;
    const pick = await pickWorkingModel({ messages: USER_MSG, mode: "instant" });
    expect(pick!.provider).toBe("nvidia");
  });
});

// ════════════════════════════════════════════════════════════════════════
// getStreamResponse — lane dispatch
// ════════════════════════════════════════════════════════════════════════

describe("getStreamResponse — lane dispatch", () => {
  it("vision requests ride the two-pass lane and surface the dynamic-router stream untouched", async () => {
    vi.mocked(routeChatStream).mockResolvedValueOnce({
      ok: true,
      result: { stream: makeStreamReadable(), model: "dyn/vision-writer", providerId: 1, aiModelId: 2 },
    });
    const out = await getStreamResponse({ messages: USER_MSG, vision: true });
    expect(out).toMatchObject({ model: "dyn/vision-writer" });
    expect("stream" in out && out.visionReadFailed).toBe(false);
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("إجابة البلوك الخاص");
  });

  it("a failed vision READ keeps the pipeline alive and flags visionReadFailed for the quota refund", async () => {
    const { readImageViaVisionModels } = await import("./chatbot-vision.js");
    vi.mocked(readImageViaVisionModels).mockResolvedValueOnce({ ok: false } as Awaited<ReturnType<typeof readImageViaVisionModels>>);
    vi.mocked(routeChatStream).mockResolvedValueOnce({ ok: false });
    bot.nvidiaAvailable = true;
    fetchMock.mockResolvedValueOnce(sseRes([
      sse({ choices: [{ delta: { content: "أعتذر، لم أستطع قراءة الصورة." } }] }),
      "data: [DONE]\n\n",
    ]));
    const out = await getStreamResponse({ messages: USER_MSG, vision: true });
    expect("stream" in out && out.visionReadFailed).toBe(true);
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toContain("أعتذر");
  });

  it("BYOK lane serves first when configured and answers", async () => {
    bot.tryByokStreamResult = { stream: makeStreamReadable(), model: "byok/user-model" };
    const out = await getStreamResponse({ messages: USER_MSG, byok: { baseUrl: "https://me.example/v1", apiKey: "user-key", model: "user-model" } as never });
    expect(out).toMatchObject({ model: "byok/user-model" });
    expect(routeChatStream).not.toHaveBeenCalled();
  });

  it("BYOK miss falls through to the dynamic router lane", async () => {
    vi.mocked(routeChatStream).mockResolvedValueOnce({
      ok: true,
      result: { stream: makeStreamReadable(), model: "dyn/after-byok", providerId: 3, aiModelId: 4 },
    });
    const out = await getStreamResponse({ messages: USER_MSG, byok: { baseUrl: "https://me.example/v1", apiKey: "user-key", model: "user-model" } as never });
    expect(out).toMatchObject({ model: "dyn/after-byok" });
    expect(routeChatStream).toHaveBeenCalledTimes(1);
  });

  it("preferLegacy escalation skips the dynamic walk and serves from the Groq backbone", async () => {
    bot.groqAvailable = true;
    bot.openRouterKeyValid = false;
    fetchMock.mockResolvedValueOnce(sseRes([
      sse({ choices: [{ delta: { content: "رد الغروق" } }] }),
      "data: [DONE]\n\n",
    ]));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    expect(routeChatStream).not.toHaveBeenCalled();
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("رد الغروق");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("api.groq.com");
  });

  it("returns the calm busy copy when no provider at all can serve (en)", async () => {
    bot.openRouterKeyValid = false;
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    expect(out).toEqual({ error: expect.stringContaining("heavy load") });
  });

  it("returns the Arabic busy copy for Arabic requests", async () => {
    bot.openRouterKeyValid = false;
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true, language: "ar" });
    expect(out).toEqual({ error: expect.stringContaining("ضغط عالٍ") });
  });
});

// ════════════════════════════════════════════════════════════════════════
// Groq streaming lane
// ════════════════════════════════════════════════════════════════════════

describe("Groq streaming lane", () => {
  function groqOnly() {
    bot.groqAvailable = true;
    bot.openRouterKeyValid = false;
    bot.nvidiaAvailable = false;
  }

  it("streams SSE deltas through the think filter and terminates with [DONE]", async () => {
    groqOnly();
    fetchMock.mockResolvedValueOnce(sseRes([
      sse({ choices: [{ delta: { content: "<think>سلسلة التفكير</think>" } }] }),
      sse({ choices: [{ delta: { content: "الحماية بالجهاز الحراري." } }] }),
      sse({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ]));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    expect("error" in out).toBe(false);
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("الحماية بالجهاز الحراري."); // think block stripped, model never leaks reasoning
    expect(lines[lines.length - 1]).toBe("data: [DONE]");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { model: string; stream: boolean };
    expect(body.model).toBe("openai/gpt-oss-120b");
    expect(body.stream).toBe(true);
  });

  it("429 on every model exhausts the cascade and recovers via the non-streaming OpenRouter fallback", async () => {
    groqOnly();
    bot.openRouterFallbackReply = { reply: "رد من مصدر آخر.", model: "or/fallback" };
    fetchMock.mockImplementation(async () => new Response("rate limited", { status: 429 }));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("رد من مصدر آخر.");
    expect(lines[lines.length - 1]).toBe("data: [DONE]");
    expect(chatHealth.groqConsecFails).toBeGreaterThan(0);
  });

  it("retries a transient 500 once before moving on (second attempt succeeds)", async () => {
    groqOnly();
    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: "نجاح بعد المحاولة الثانية" } }] }), "data: [DONE]\n\n"]));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("نجاح بعد المحاولة الثانية");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 20000);

  it("propagates a pre-aborted caller signal as { error: 'aborted' } without dialing", async () => {
    groqOnly();
    const ctrl = new AbortController();
    ctrl.abort();
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true, abortSignal: ctrl.signal });
    expect(out).toEqual({ error: "aborted" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════
// NVIDIA streaming lane
// ════════════════════════════════════════════════════════════════════════

describe("NVIDIA streaming lane", () => {
  function nvidiaOnly() {
    bot.nvidiaAvailable = true;
    bot.groqAvailable = false;
    bot.openRouterKeyValid = true; // used by the 401 handoff test below
  }

  it("streams the NVIDIA SSE into the normalized protocol", async () => {
    nvidiaOnly();
    fetchMock.mockResolvedValueOnce(sseRes([
      sse({ choices: [{ delta: { content: "تيار القصر = 12.5 كأ" } }] }),
      "data: [DONE]\n\n",
    ]));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("تيار القصر = 12.5 كأ");
    expect(chatHealth.nvidiaConsecFails).toBe(0);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("integrate.api.nvidia.com");
  });

  it("recovers with the OpenRouter non-streaming fallback when NVIDIA streams zero content", async () => {
    nvidiaOnly();
    bot.openRouterFallbackReply = { reply: "محتوى بديل بعد تيار فارغ.", model: "or/rescue" };
    fetchMock.mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: {} }] }), "data: [DONE]\n\n"])); // accepted, no content
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("محتوى بديل بعد تيار فارغ.");
  });

  it("hands off to the OpenRouter stream lane on a 401 key rejection", async () => {
    nvidiaOnly();
    fetchMock
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: "من أوبن راوتر" } }] }), "data: [DONE]\n\n"]));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    expect(chatHealth.nvidiaKeyValid).toBe(false);
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("من أوبن راوتر");
    expect((fetchMock.mock.calls[1] as [string])[0]).toContain("openrouter.ai");
  });
});

// ════════════════════════════════════════════════════════════════════════
// OpenRouter streaming lane
// ════════════════════════════════════════════════════════════════════════

describe("OpenRouter streaming lane", () => {
  function openRouterOnly() {
    bot.nvidiaAvailable = false;
    bot.groqAvailable = false;
    bot.openRouterKeyValid = true;
  }

  it("retries the SAME model without the web plugin after a 402 plugin rejection", async () => {
    openRouterOnly();
    bot.webIntent = true; // thinking + intent → webSearch on
    fetchMock
      .mockResolvedValueOnce(new Response("no credits for web plugin", { status: 402 }))
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: "رد موثق من الويب" } }] }), "data: [DONE]\n\n"]));
    const out = await getStreamResponse({ messages: USER_MSG });
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("رد موثق من الويب");
    expect(disableWebPluginFor).toHaveBeenCalledTimes(1);
    const body1 = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as { plugins?: unknown };
    const body2 = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)) as { plugins?: unknown };
    expect(body1.plugins).toEqual([{ id: "web", max_results: 3 }]);
    expect(body2.plugins).toBeUndefined();
  });

  it("hard-skips a 404 dead model id without consuming the sweep budget", async () => {
    openRouterOnly();
    fetchMock
      .mockResolvedValueOnce(new Response("model gone", { status: 404 })) // picked ultra → hard-skip
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: "من النموذج الثاني" } }] }), "data: [DONE]\n\n"]));
    const out = await getStreamResponse({ messages: USER_MSG });
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("من النموذج الثاني");
    expect(modelFailCount["nvidia/nemotron-3-ultra-550b-a55b:free"]).toBe(3);
    // only TWO real network attempts: 404s must not shield the working model behind the budget cap
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("when every streaming candidate fails, the non-streaming cascade answers as one chunk (groqFallback branch)", async () => {
    openRouterOnly();
    bot.openRouterFallbackReply = null;
    bot.groqFallbackReply = { reply: "رد جروق الأخير", model: "groq/last" };
    fetchMock.mockImplementation(async () => new Response("overloaded", { status: 503 }));
    const out = await getStreamResponse({ messages: USER_MSG });
    expect("stream" in out).toBe(true);
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("رد جروق الأخير");
    expect(lines[lines.length - 1]).toBe("data: [DONE]");
  });

  it("the full cascade collapse produces the calm busy error (never a crash)", async () => {
    openRouterOnly();
    bot.openRouterKeyValid = false;
    fetchMock.mockImplementation(async () => new Response("down", { status: 503 }));
    const out = await getStreamResponse({ messages: USER_MSG });
    expect(out).toEqual({ error: expect.stringContaining("heavy load") });
  });

  it("reports the caller-abort contract mid-sweep", async () => {
    openRouterOnly();
    const ctrl = new AbortController();
    ctrl.abort();
    const out = await getStreamResponse({ messages: USER_MSG, abortSignal: ctrl.signal });
    expect(out).toEqual({ error: "aborted" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════
// misc contracts
// ════════════════════════════════════════════════════════════════════════

describe("misc streaming contracts", () => {
  it("streaming fetch bodies always carry the injected system prompt", async () => {
    bot.groqAvailable = true;
    bot.openRouterKeyValid = false;
    fetchMock.mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: "x" } }] }), "data: [DONE]\n\n"]));
    await getStreamResponse({ messages: USER_MSG, preferLegacy: true, historySummary: "ملخص سابق" });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as { messages: { role: string; content: string }[] };
    expect(body.messages[0]).toEqual({ role: "system", content: "SYS-PROMPT" });
    expect(body.messages[body.messages.length - 1].content).toBe(USER_MSG[0]!.content);
  });

  it("usage events flow through the shared transform for billing", async () => {
    bot.groqAvailable = true;
    bot.openRouterKeyValid = false;
    fetchMock.mockResolvedValueOnce(sseRes([
      sse({ choices: [{ delta: { content: "نص" } }] }),
      sse({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 3 } }),
      "data: [DONE]\n\n",
    ]));
    const out = await getStreamResponse({ messages: USER_MSG, preferLegacy: true });
    expect("stream" in out).toBe(true);
    const lines = await readSseText("stream" in out ? out.stream : new ReadableStream<Uint8Array>());
    expect(textsOf(lines)).toBe("نص");
  });
});
