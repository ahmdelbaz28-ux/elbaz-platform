/**
 * Coverage suite for api/lib/chatbot.ts — executes the NON-streaming cascade
 * branches chatbot.test.ts leaves uncovered: Groq/NVIDIA per-attempt failure
 * envelopes, OpenRouter key validation + web-plugin retry + daily-quota
 * breaker, the last-working-model shortcut, sweep budgets/deadlines, mode
 * abort contracts, the BYOK lane, the two-pass vision flow, and the
 * all-tiers-failed verdicts (permanent vs transient, ar/en).
 *
 * Pattern parity with chatbot.test.ts: vi.resetModules() + dynamic import per
 * test (module-level mutable health state), fetch stubbed globally — no real
 * network. Heavy collaborators (ai-router, prompt assembly, vision, byok,
 * stream, token usage) are mocked so the cascade logic is exercised in
 * isolation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── Collaborator mocks (hoisted so call counts survive module resets) ──────

const aiRouterMock = vi.hoisted(() => ({
  isChatLaneModel: vi.fn((modelId: string) => !modelId.includes("gemma-4-26b-a4b")),
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- hoisted mock keeps the real signature parity
  isDiscoveredModelId: vi.fn((_provider: string, _modelId: string) => true),
  isWebPluginDisabled: vi.fn(() => false),
  disableWebPluginFor: vi.fn(),
  noteOpenRouterDailyLimit: vi.fn(),
  isOpenRouterDailyLimited: vi.fn(() => false),
  routeChatCompletion: vi.fn(async () => ({
    ok: false as const,
    failure: { reason: "no providers configured (mock)", retryable: false },
  })),
  WEB_PLUGIN_BODY: { id: "web", max_results: 3 },
}));
vi.mock("./ai-router.js", () => aiRouterMock);

const ctxMock = vi.hoisted(() => ({
  assembleChatContext: vi.fn(() => ({
    systemPrompt: "SYS",
    routingSignal: "SIG",
    cablesIntentActive: false,
  })),
  enforceAllCitations: vi.fn((reply: string) => `cited:${reply}`),
}));
vi.mock("./chatbot-context.js", () => ctxMock);

const intentMock = vi.hoisted(() => ({
  webIntentFromMessages: vi.fn(() => false),
}));
vi.mock("./chatbot-intent.js", () => intentMock);

const visionMock = vi.hoisted(() => ({
  readImageViaVisionModels: vi.fn(async () => ({ ok: true as const, description: "DESC" })),
  buildAugmentedTextMessages: vi.fn((messages: unknown, description: string) => [
    { role: "user", content: `augmented:${description}` },
    ...(Array.isArray(messages) ? [] : []),
  ]),
  buildVisionFailureMessages: vi.fn(() => [{ role: "user", content: "read-failed" }]),
}));
vi.mock("./chatbot-vision.js", () => visionMock);

const byokMock = vi.hoisted(() => ({
  tryByokChat: vi.fn(async () => null as null | { reply: string; model: string }),
}));
vi.mock("./chatbot-byok.js", () => byokMock);

vi.mock("./chatbot-stream.js", () => ({
  getStreamResponse: vi.fn(),
  pickWorkingModel: vi.fn(),
}));

const tokenUsageMock = vi.hoisted(() => ({
  reportTokenUsage: vi.fn(),
}));
vi.mock("./token-usage.js", () => tokenUsageMock);

import type { ByokConfig } from "./chatbot-byok";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const okJson = (content: string, usage: unknown = { prompt_tokens: 1 }) => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content } }], usage }),
});

const statusFail = (status: number, body: Record<string, unknown> = {}) => ({
  ok: false,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  body: undefined,
});

const MESSAGES = [{ role: "user", content: "hello" }];
const BYOK: ByokConfig = {
  endpoint: "https://byok.example.com/v1",
  apiKey: "sk-byok-unit-test",
  model: "user-model",
} as unknown as ByokConfig;

describe("Chatbot cascade — uncovered branches", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    aiRouterMock.isDiscoveredModelId.mockImplementation(() => true);
    aiRouterMock.isOpenRouterDailyLimited.mockImplementation(() => false);
    aiRouterMock.isWebPluginDisabled.mockImplementation(() => false);
    intentMock.webIntentFromMessages.mockImplementation(() => false);
  });

  /** Import with a mocked env — key toggles mirror chatbot.test.ts. */
  async function importChatbot(opts?: {
    nvidia?: boolean;
    groq?: boolean;
    openrouter?: boolean;
    openrouterKey?: string;
  }) {
    vi.doMock("../lib/env", () => ({
      env: {
        OPENROUTER_API_KEY: opts?.openrouterKey ?? (opts?.openrouter === false ? "" : "sk-or-v1-test-key-12345"),
        CHATBOT_API_KEY: "",
        NVIDIA_API_KEY: opts?.nvidia ? "nvapi-test-key" : "",
        GROQ_API_KEY: opts?.groq ? "gsk-test-key" : "",
        isProduction: false,
      },
    }));
    return await import("./chatbot");
  }

  /** Route every non-auth URL through the test-provided handler. */
  function fakeFetch(handler: (url: string, init: RequestInit) => unknown) {
    mockFetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes("/auth/key")) return { ok: true, status: 200, json: async () => ({}) };
      return handler(url, init);
    });
  }

  const aborted = () => {
    const controller = new AbortController();
    controller.abort();
    return controller.signal;
  };

  // ════════════════════════════════════════════════════════════════════
  // GROQ tier internals
  // ════════════════════════════════════════════════════════════════════

  describe("Groq internals", () => {
    it("tryGroq: success resets the fail counters, reports token usage, and trims the reply", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => okJson("  groq answer  "));

      const result = await mod.tryGroq(MESSAGES, "SYS", "llama-3.3-70b-versatile", 1000);

      expect(result).toEqual({ reply: "groq answer", model: "llama-3.3-70b-versatile" });
      expect(mod.chatHealth.groqConsecFails).toBe(0);
      expect(mod.chatHealth.groqKeyValid).toBe(true);
      expect(mod.chatHealth.groqLastSuccess).toBeGreaterThan(0);
      expect(tokenUsageMock.reportTokenUsage).toHaveBeenCalledWith("groq", "llama-3.3-70b-versatile", {
        prompt_tokens: 1,
      });
      // The body carries the mode tuning (temperature/max_tokens) + system prompt.
      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body.model).toBe("llama-3.3-70b-versatile");
      expect(body.messages[0].role).toBe("system");
    });

    it("tryGroq: 401 marks the key dead and counts a fail", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => statusFail(401, { error: "bad key" }));

      expect(await mod.tryGroq(MESSAGES, "SYS", "m", 1000)).toBeNull();
      expect(mod.chatHealth.groqKeyValid).toBe(false);
      expect(mod.chatHealth.groqConsecFails).toBe(1);
      expect(mod.chatHealth.groqLastFailTime).toBeGreaterThan(0);
    });

    it("tryGroq: a 403 is treated as auth rejection too", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => statusFail(403, {}));

      expect(await mod.tryGroq(MESSAGES, "SYS", "m", 1000)).toBeNull();
      expect(mod.chatHealth.groqKeyValid).toBe(false);
    });

    it("tryGroq: non-auth failures count a strike WITHOUT invalidating the key", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => statusFail(500, { error: "overloaded" }));

      expect(await mod.tryGroq(MESSAGES, "SYS", "m", 1000)).toBeNull();
      expect(mod.chatHealth.groqKeyValid).not.toBe(false);
      expect(mod.chatHealth.groqConsecFails).toBe(1);
    });

    it("tryGroq: a provider error envelope counts a strike", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => ({ ok: true, status: 200, json: async () => ({ error: { message: "quota" } }) }));

      expect(await mod.tryGroq(MESSAGES, "SYS", "m", 1000)).toBeNull();
      expect(mod.chatHealth.groqConsecFails).toBe(1);
      expect(tokenUsageMock.reportTokenUsage).not.toHaveBeenCalled();
    });

    it("tryGroq: an empty reply counts a fail (cascade moves on)", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => okJson(""));

      expect(await mod.tryGroq(MESSAGES, "SYS", "m", 1000)).toBeNull();
      expect(mod.chatHealth.groqConsecFails).toBe(1);
    });

    it("tryGroq: a thrown fetch counts a fail and returns null", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      mockFetch.mockRejectedValue(new Error("network down"));

      expect(await mod.tryGroq(MESSAGES, "SYS", "m", 1000)).toBeNull();
      expect(mod.chatHealth.groqConsecFails).toBe(1);
    });

    it("validateGroqKey: absent key → false + keyValid=false; present key → true", async () => {
      const withoutKey = await importChatbot({ openrouter: false });
      expect(withoutKey.validateGroqKey()).toBe(false);
      expect(withoutKey.chatHealth.groqKeyValid).toBe(false);

      vi.resetModules();
      const withKey = await importChatbot({ groq: true, openrouter: false });
      expect(withKey.validateGroqKey()).toBe(true);
      expect(withKey.chatHealth.groqKeyValid).toBe(true);
    });

    it("groqIsAvailable: no key → false; 5-strike cooldown → false; expired cooldown → true", async () => {
      const mod = await importChatbot({ openrouter: false }); // no groq key
      expect(mod.groqIsAvailable()).toBe(false);

      vi.resetModules();
      const mod2 = await importChatbot({ groq: true, openrouter: false });
      mod2.chatHealth.groqKeyValid = false;
      expect(mod2.groqIsAvailable()).toBe(false);

      mod2.chatHealth.groqKeyValid = true;
      mod2.chatHealth.groqConsecFails = 5;
      mod2.chatHealth.groqLastFailTime = Date.now();
      expect(mod2.groqIsAvailable()).toBe(false); // inside the 2-minute cooldown

      mod2.chatHealth.groqLastFailTime = Date.now() - 3 * 60_000;
      expect(mod2.groqIsAvailable()).toBe(true); // cooldown expired
    });

    it("tryGroqTier: unavailable provider short-circuits to null", async () => {
      const mod = await importChatbot({ openrouter: false }); // no groq key
      expect(await mod.tryGroqTier(MESSAGES, "SYS")).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("tryGroqTier: succeeds and stamps the dialed model diagnostics", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => okJson("tier reply"));

      const result = await mod.tryGroqTier(MESSAGES, "SYS");
      // Direct tier call: the citation finish is applied by the CASCADE wrappers,
      // not inside tryGroqTier — the raw success result carries the plain reply.
      expect(result).toEqual({ success: true, reply: "tier reply", model: "openai/gpt-oss-120b" });
      expect(mod.chatHealth.groqLastDialedModel).toBe("openai/gpt-oss-120b");
      expect(mod.chatHealth.groqCurrentModelIndex).toBe(0);
    });

    it("tryGroqTier: the second attempt of the same model may still win", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      let groqCalls = 0;
      fakeFetch(() => {
        groqCalls++;
        return groqCalls === 1 ? statusFail(500) : okJson("retry win");
      });

      const result = await mod.tryGroqTier(MESSAGES, "SYS");
      expect(result).toEqual({ success: true, reply: "retry win", model: "openai/gpt-oss-120b" });
      expect(groqCalls).toBe(2);
    });

    it("tryGroqTier: walks every live model ×2 attempts then reports all-failed", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => statusFail(500));

      expect(await mod.tryGroqTier(MESSAGES, "SYS")).toBeNull();
      // 6 GROQ_MODELS × 2 attempts
      expect(mockFetch).toHaveBeenCalledTimes(12);
    });

    it("tryGroqTier: an abort signal stops the walk before dialing anything", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      expect(await mod.tryGroqTier(MESSAGES, "SYS", undefined, aborted())).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("groqFallback: success returns the RAW result; an abort signal never dials", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });
      fakeFetch(() => okJson("fallback"));

      expect(await mod.groqFallback(MESSAGES, "SYS")).toEqual({
        reply: "fallback",
        model: "openai/gpt-oss-120b",
      });
      expect(mockFetch).toHaveBeenCalled();

      vi.resetModules();
      mockFetch.mockClear();
      const mod2 = await importChatbot({ groq: true, openrouter: false });
      expect(await mod2.groqFallback(MESSAGES, "SYS", undefined, aborted())).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // NVIDIA tier internals
  // ════════════════════════════════════════════════════════════════════

  describe("NVIDIA internals", () => {
    it("tryNvidia: the first live catalog id answers and health resets", async () => {
      const mod = await importChatbot({ nvidia: true, openrouter: false });
      fakeFetch(() => okJson("nvidia answer"));

      expect(await mod.tryNvidia(MESSAGES, "SYS", 1000)).toEqual({
        reply: "nvidia answer",
        model: "nvidia/nemotron-3-ultra-550b-a55b",
      });
      expect(mod.chatHealth.nvidiaConsecFails).toBe(0);
      expect(mod.chatHealth.nvidiaKeyValid).toBe(true);
      expect(tokenUsageMock.reportTokenUsage).toHaveBeenCalledWith("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", {
        prompt_tokens: 1,
      });
    });

    it("tryNvidia: a 401 marks the key dead and STOPS the walk (no more ids dialed)", async () => {
      const mod = await importChatbot({ nvidia: true, openrouter: false });
      fakeFetch(() => statusFail(401, {}));

      expect(await mod.tryNvidia(MESSAGES, "SYS", 1000)).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(1); // walk aborted after the auth verdict
      expect(mod.chatHealth.nvidiaKeyValid).toBe(false);
    });

    it("tryNvidia: non-discovered ids are skipped without dialing", async () => {
      aiRouterMock.isDiscoveredModelId.mockImplementation(() => false);
      const mod = await importChatbot({ nvidia: true, openrouter: false });

      expect(await mod.tryNvidia(MESSAGES, "SYS", 1000)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("tryNvidia: a pre-aborted request never dials the first id", async () => {
      const mod = await importChatbot({ nvidia: true, openrouter: false });
      expect(await mod.tryNvidia(MESSAGES, "SYS", 1000, undefined, aborted())).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("tryNvidia: an abort mid-walk (after a 503) stops before the next id", async () => {
      const mod = await importChatbot({ nvidia: true, openrouter: false });
      const controller = new AbortController();
      fakeFetch(() => {
        controller.abort();
        return statusFail(503);
      });

      expect(await mod.tryNvidia(MESSAGES, "SYS", 1000, undefined, controller.signal)).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("tryNvidia: 500s, error envelopes, empty replies and throws each advance the walk", async () => {
      const mod = await importChatbot({ nvidia: true, openrouter: false });
      let call = 0;
      fakeFetch(() => {
        call++;
        if (call === 1) return statusFail(500, { error: "overloaded" });
        if (call === 2) return { ok: true, status: 200, json: async () => ({ error: { message: "env" } }) };
        if (call === 3) return okJson("");
        throw new Error("socket");
      });

      expect(await mod.tryNvidia(MESSAGES, "SYS", 1000)).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(4); // all 4 NVIDIA_MODELS dialed
      expect(mod.chatHealth.nvidiaConsecFails).toBeGreaterThanOrEqual(4);
    });

    it("nvidiaFallback: no key → null; pre-aborted → null; available → dial", async () => {
      const mod = await importChatbot({ openrouter: false }); // no nvidia key
      expect(await mod.nvidiaFallback(MESSAGES, "SYS")).toBeNull();

      vi.resetModules();
      const mod2 = await importChatbot({ nvidia: true, openrouter: false });
      expect(await mod2.nvidiaFallback(MESSAGES, "SYS", undefined, aborted())).toBeNull();

      vi.resetModules();
      const mod3 = await importChatbot({ nvidia: true, openrouter: false });
      fakeFetch(() => okJson("fb"));
      expect(await mod3.nvidiaFallback(MESSAGES, "SYS")).toEqual({ reply: "fb", model: "nvidia/nemotron-3-ultra-550b-a55b" });
    });

    it("validateNvidiaKey: present key validates, absent key marks dead", async () => {
      const withoutKey = await importChatbot({ openrouter: false });
      expect(withoutKey.validateNvidiaKey()).toBe(false);
      expect(withoutKey.chatHealth.nvidiaKeyValid).toBe(false);

      vi.resetModules();
      const withKey = await importChatbot({ nvidia: true, openrouter: false });
      expect(withKey.validateNvidiaKey()).toBe(true);
      expect(withKey.chatHealth.nvidiaKeyValid).toBe(true);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // OpenRouter internals
  // ════════════════════════════════════════════════════════════════════

  describe("OpenRouter key validation", () => {
    it("absent key → invalid + validated", async () => {
      const mod = await importChatbot({ openrouter: false });
      expect(await mod.validateOpenRouterKey()).toBe(false);
      expect(mod.chatHealth.openrouterKeyValid).toBe(false);
      expect(mod.chatHealth.openrouterKeyValidated).toBe(true);
    });

    it("a key without the sk-or- prefix is rejected without any fetch", async () => {
      const mod = await importChatbot({ openrouterKey: "not-a-real-prefix" });
      expect(await mod.validateOpenRouterKey()).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mod.chatHealth.openrouterKeyValid).toBe(false);
    });

    it("an OK auth probe validates the key", async () => {
      const mod = await importChatbot();
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
      expect(await mod.validateOpenRouterKey()).toBe(true);
      expect(mod.chatHealth.openrouterKeyValid).toBe(true);
    });

    it("a failed auth probe invalidates the key (bounded log payload)", async () => {
      const mod = await importChatbot();
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: { message: "expired" } }) });
      expect(await mod.validateOpenRouterKey()).toBe(false);
      expect(mod.chatHealth.openrouterKeyValid).toBe(false);
    });

    it("a network error assumes the key valid (fail-open)", async () => {
      const mod = await importChatbot();
      mockFetch.mockRejectedValueOnce(new Error("offline"));
      expect(await mod.validateOpenRouterKey()).toBe(true);
      expect(mod.chatHealth.openrouterKeyValid).toBe(true);
    });
  });

  describe("tryModel (single OpenRouter attempt)", () => {
    it("401 invalidates the OpenRouter key and returns null", async () => {
      const mod = await importChatbot();
      fakeFetch(() => statusFail(401));

      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(mod.chatHealth.openrouterKeyValid).toBe(false);
      expect(mod.chatHealth.openrouterKeyValidated).toBe(true);
    });

    it("a 500 counts a model fail strike", async () => {
      const mod = await importChatbot();
      fakeFetch(() => statusFail(500));

      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(mod.modelFailCount.m1).toBe(1);
    });

    it("a 429 carrying the daily-quota signature trips the shared breaker", async () => {
      const mod = await importChatbot();
      fakeFetch(() => ({
        ok: false,
        status: 429,
        json: async () => ({}),
        text: async () => "Rate limit exceeded: free-models-per-day quota exhausted",
        body: undefined,
      }));

      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(aiRouterMock.noteOpenRouterDailyLimit).toHaveBeenCalledTimes(1);
      expect(mod.modelFailCount.m1).toBe(1);
    });

    it("a 429 WITHOUT the daily-quota signature only discards the body", async () => {
      const mod = await importChatbot();
      fakeFetch(() => statusFail(429, { error: "rate limited" }));

      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(aiRouterMock.noteOpenRouterDailyLimit).not.toHaveBeenCalled();
    });

    it("error envelopes, empty content and json throws each count a fail", async () => {
      const mod = await importChatbot();
      let call = 0;
      fakeFetch(() => {
        call++;
        if (call === 1) return { ok: true, status: 200, json: async () => ({ error: { message: "env" } }) };
        if (call === 2) return okJson("");
        return { ok: true, status: 200, json: async () => { throw new Error("bad json"); } };
      });

      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(await mod.tryModel("m1", MESSAGES, "SYS", 1000)).toBeNull();
      expect(mod.modelFailCount.m1).toBe(3);
      expect(mod.modelSuccessCount.m1).toBeUndefined();
    });

    it("success records the model in the per-mode shortcut + counters", async () => {
      const mod = await importChatbot();
      fakeFetch(() => okJson("model answer"));

      const result = await mod.tryModel("m1", MESSAGES, "SYS", 1000);
      expect(result).toEqual({ reply: "model answer", model: "m1" });
      expect(mod.modelSuccessCount.m1).toBe(1);
      expect(mod.modelFailCount.m1).toBe(0);
      expect(mod.chatHealth.lastWorkingModel).toBe("m1");
      expect(mod.chatHealth.lastWorkingByMode.thinking).toMatchObject({ model: "m1" });
      expect(tokenUsageMock.reportTokenUsage).toHaveBeenCalledWith("openrouter", "m1", { prompt_tokens: 1 });
    });

    it("web-search mode attaches the plugin; a 400 disables it and retries plugin-free", async () => {
      const mod = await importChatbot();
      const bodies: string[] = [];
      let call = 0;
      fakeFetch((_url, init) => {
        bodies.push(init.body as string);
        call++;
        if (call === 1) return statusFail(400, { error: "plugin unsupported" });
        return okJson("web retry win");
      });

      const result = await mod.tryModel("m1", MESSAGES, "SYS", 1000, undefined, true);
      expect(result).toEqual({ reply: "web retry win", model: "m1" });
      expect(aiRouterMock.disableWebPluginFor).toHaveBeenCalledTimes(1);
      expect(JSON.parse(bodies[0])).toHaveProperty("plugins", [aiRouterMock.WEB_PLUGIN_BODY]);
      expect(JSON.parse(bodies[1])).not.toHaveProperty("plugins");
    });

    it("web-search mode forwards the reasoning control when provided", async () => {
      const mod = await importChatbot();
      fakeFetch(() => okJson("vl answer"));

      await mod.tryModel("vl-m", MESSAGES, "SYS", 1000, undefined, false, undefined, { enabled: false });
      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body.reasoning).toEqual({ enabled: false });
    });
  });

  describe("tryLastWorkingModel (mode-scoped shortcut)", () => {
    const tierTimeouts = { 1: 5000, 2: 4000, 3: 3000, 4: 2000 };

    it("returns null with no recorded model for the mode", async () => {
      const mod = await importChatbot();
      expect(await mod.tryLastWorkingModel(MESSAGES, "SYS", tierTimeouts)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns null when the recorded model is stale (5 minutes)", async () => {
      const mod = await importChatbot();
      mod.chatHealth.lastWorkingByMode.thinking = { model: "m1", time: Date.now() - 301_000 };
      expect(await mod.tryLastWorkingModel(MESSAGES, "SYS", tierTimeouts)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns null when the recorded model struck out 3 times", async () => {
      const mod = await importChatbot();
      mod.chatHealth.lastWorkingByMode.thinking = { model: "m1", time: Date.now() };
      mod.modelFailCount.m1 = 3;
      expect(await mod.tryLastWorkingModel(MESSAGES, "SYS", tierTimeouts)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns null when the recorded model is a chat-lane specialist", async () => {
      const mod = await importChatbot();
      mod.chatHealth.lastWorkingByMode.thinking = { model: "specialist/gemma-4-26b-a4b-it:free", time: Date.now() };
      expect(await mod.tryLastWorkingModel(MESSAGES, "SYS", tierTimeouts)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("re-dials the healthy shortcut model with the tier-1 timeout", async () => {
      const mod = await importChatbot();
      mod.chatHealth.lastWorkingByMode.thinking = { model: "m1", time: Date.now() };
      fakeFetch(() => okJson("shortcut win"));

      expect(await mod.tryLastWorkingModel(MESSAGES, "SYS", tierTimeouts)).toMatchObject({
        reply: "shortcut win",
        model: "m1",
      });
      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body.model).toBe("m1");
    });
  });

  describe("tryModelsByTier (sweep)", () => {
    it("the global deadline stops the walk after tier 1", async () => {
      const mod = await importChatbot();
      fakeFetch(() => statusFail(500));

      const result = await mod.tryModelsByTier(MESSAGES, "SYS", {
        tierTimeouts: { 1: 1000, 2: 1000, 3: 1000, 4: 1000 },
        globalStartTime: Date.now() - 61_000, // deadline already blown
        globalTimeoutMs: 60_000,
      });

      expect(result).toBeNull();
      // Only the 3 chat-lane tier-1 models were attempted — tier 2 never started.
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("a mid-sweep abort returns null without dialing further tiers", async () => {
      const mod = await importChatbot();
      const controller = new AbortController();
      let call = 0;
      fakeFetch(() => {
        call++;
        controller.abort();
        return statusFail(500);
      });

      const result = await mod.tryModelsByTier(MESSAGES, "SYS", {
        tierTimeouts: { 1: 1000, 2: 1000, 3: 1000, 4: 1000 },
        globalStartTime: Date.now(),
        globalTimeoutMs: 60_000,
        abortSignal: controller.signal,
      });

      expect(result).toBeNull();
      expect(call).toBe(1); // the tier loop's abort check fired before tier 2
    });

    it("the chat-lane gate skips specialist models during the sweep", async () => {
      const mod = await importChatbot();
      fakeFetch((_url, init) => {
        const model = JSON.parse(init.body as string).model as string;
        if (model === "google/gemma-4-31b-it:free") return okJson("gemma answer");
        return statusFail(500);
      });

      const result = await mod.tryModelsByTier(MESSAGES, "SYS", {
        tierTimeouts: { 1: 1000, 2: 1000, 3: 1000, 4: 1000 },
        globalStartTime: Date.now(),
        globalTimeoutMs: 60_000,
      });

      expect(result).toMatchObject({ reply: "gemma answer", model: "google/gemma-4-31b-it:free" });
      const dialed = mockFetch.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string).model);
      expect(dialed).not.toContain("google/gemma-4-26b-a4b-it:free"); // banned specialist — never dialed
    });
  });

  describe("openRouterFallback", () => {
    it("a pre-aborted request never starts the sweep", async () => {
      const mod = await importChatbot();
      expect(await mod.openRouterFallback(MESSAGES, "SYS", "en", undefined, false, aborted())).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("an invalidated key short-circuits before any dialing", async () => {
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValid = false;
      mod.chatHealth.openrouterKeyValidated = true;

      expect(await mod.openRouterFallback(MESSAGES, "SYS")).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("the daily-quota breaker skips the whole sweep", async () => {
      aiRouterMock.isOpenRouterDailyLimited.mockImplementation(() => true);
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValidated = true; // skip the auth probe
      mod.chatHealth.openrouterKeyValid = true;

      expect(await mod.openRouterFallback(MESSAGES, "SYS")).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("the thinking lane's last-working-model shortcut wins over the tier walk", async () => {
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValidated = true;
      mod.chatHealth.openrouterKeyValid = true;
      mod.chatHealth.lastWorkingByMode.thinking = { model: "shortcut/m1", time: Date.now() };
      fakeFetch(() => okJson("shortcut reply"));

      expect(await mod.openRouterFallback(MESSAGES, "SYS")).toMatchObject({
        reply: "shortcut reply",
        model: "shortcut/m1",
      });
      expect(mockFetch).toHaveBeenCalledTimes(1); // shortcut only
    });

    it("stale fail counters reset before the sweep; fresh ones persist", async () => {
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValidated = true;
      mod.chatHealth.openrouterKeyValid = true;
      fakeFetch(() => statusFail(500));

      const MODEL = "nvidia/nemotron-3-ultra-550b-a55b:free";
      // Scenario 1: stale window (last reset > 10 min ago) — counters zeroed first.
      mod.modelFailCount[MODEL] = 2;
      mod.chatHealth.modelFailResetTime = Date.now() - 601_000;
      await mod.openRouterFallback(MESSAGES, "SYS");
      // 0 after the reset, +1 tier sweep strike, +1 last-resort strike → exactly 2.
      expect(mod.modelFailCount[MODEL]).toBe(2);
      expect(mod.chatHealth.modelFailResetTime).toBeGreaterThan(Date.now() - 60_000);

      // Scenario 2: fresh window — NO reset, the pre-set strikes persist.
      const freshResetTime = Date.now();
      mod.chatHealth.modelFailResetTime = freshResetTime;
      mod.modelFailCount[MODEL] = 2;
      await mod.openRouterFallback(MESSAGES, "SYS");
      expect(mod.modelFailCount[MODEL]).toBe(4); // 2 pre-set + 1 sweep + 1 last resort
      expect(mod.chatHealth.modelFailResetTime).toBe(freshResetTime); // window untouched
    });

    it("the last-resort sweep wins when every tier walk failed", async () => {
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValidated = true;
      mod.chatHealth.openrouterKeyValid = true;
      let call = 0;
      fakeFetch(() => {
        call++;
        return call <= 5 ? statusFail(500) : okJson("last resort rescue");
      });

      expect(await mod.openRouterFallback(MESSAGES, "SYS")).toMatchObject({
        reply: "last resort rescue",
      });
      expect(call).toBeGreaterThanOrEqual(6);
    });

    it("when everything fails the fallback answers null", async () => {
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValidated = true;
      mod.chatHealth.openrouterKeyValid = true;
      fakeFetch(() => statusFail(500));

      expect(await mod.openRouterFallback(MESSAGES, "SYS")).toBeNull();
    });

    it("tryAllModelsAsLastResort: an abort returns null; a specialist-only pool never dials", async () => {
      const mod = await importChatbot();
      mod.chatHealth.openrouterKeyValidated = true;

      expect(await mod.tryAllModelsAsLastResort(MESSAGES, "SYS", undefined, false, aborted())).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();

      aiRouterMock.isChatLaneModel.mockImplementation(() => false);
      expect(await mod.tryAllModelsAsLastResort(MESSAGES, "SYS")).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // Cascade-level verdicts (runTextCascade / buildAllTiersFailedResponse)
  // ════════════════════════════════════════════════════════════════════

  describe("cascade verdicts", () => {
    it("with every API key absent the failure is PERMANENT (English)", async () => {
      const mod = await importChatbot({ openrouter: false });
      const result = await mod.getChatResponse({ messages: MESSAGES, language: "en" });
      expect(result).toMatchObject({
        success: false,
        permanent: true,
        error: "The chatbot API keys are not configured or invalid. Please contact support.",
      });
    });

    it("with every API key absent the failure is PERMANENT (Arabic)", async () => {
      const mod = await importChatbot({ openrouter: false });
      const result = await mod.getChatResponse({ messages: MESSAGES, language: "ar" });
      expect(result.success).toBe(false);
      expect((result as unknown as { permanent?: boolean }).permanent).toBe(true);
      expect(result.error).toContain("مفتاحات API");
    });

    it("instant mode: an abort mid-Groq-tier yields the transient heavy-load verdict", async () => {
      const mod = await importChatbot({ groq: true });
      const controller = new AbortController();
      fakeFetch(() => {
        controller.abort();
        return statusFail(500);
      });

      const result = await mod.getChatResponse({
        messages: MESSAGES,
        mode: "instant",
        abortSignal: controller.signal,
      });
      expect(result.success).toBe(false);
      expect((result as unknown as { permanent?: boolean }).permanent).toBe(false); // keys exist — retryable
      expect(result.error).toContain("heavy load");
      // The Groq tier walk stopped at its between-attempts abort check —
      // the second model was never dialed and OpenRouter/NVIDIA never ran.
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("thinking mode: an abort during the NVIDIA walk yields the transient verdict", async () => {
      const mod = await importChatbot({ nvidia: true });
      const controller = new AbortController();
      fakeFetch(() => {
        controller.abort();
        return statusFail(503);
      });

      const result = await mod.getChatResponse({ messages: MESSAGES, abortSignal: controller.signal });
      expect(result.success).toBe(false);
      expect(result.error).toContain("heavy load");
      // the walk stopped instead of dialing all 4 ids + OR + Groq
      expect(mockFetch.mock.calls.filter((c) => (c[0] as string).includes("nvidia.com"))).toHaveLength(1);
    });

    it("an abort raised inside the dynamic router stops the whole text cascade", async () => {
      const mod = await importChatbot();
      const controller = new AbortController();
      aiRouterMock.routeChatCompletion.mockImplementationOnce(async () => {
        controller.abort();
        // typing-only: the hoisted mock's default impl pins the resolved shape;
        // cast the value instead of altering the mocked runtime payload.
        return { ok: false as const, failure: { reason: "aborted mid-route" } } as unknown as { ok: false; failure: { reason: string; retryable: boolean } };
      });

      const result = await mod.getChatResponse({ messages: MESSAGES, abortSignal: controller.signal });
      expect(result.success).toBe(false);
      expect(result.error).toContain("heavy load");
      expect(aiRouterMock.routeChatCompletion).toHaveBeenCalledTimes(1);
      // The legacy lanes never started.
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("the dynamic router may answer directly (admin-configured providers first)", async () => {
      const mod = await importChatbot();
      aiRouterMock.routeChatCompletion.mockResolvedValueOnce({
        ok: true as const,
        result: { reply: "routed reply", model: "admin-pool/model" },
      } as unknown as { ok: false; failure: { reason: string; retryable: boolean } });

      const result = await mod.getChatResponse({ messages: MESSAGES });
      expect(result).toMatchObject({ success: true, reply: "cited:routed reply", model: "admin-pool/model" });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("preferLegacy escalation skips the dynamic router AND the byok lane", async () => {
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => okJson("legacy answer"));

      const result = await mod.getChatResponse({
        messages: MESSAGES,
        preferLegacy: true,
        byok: BYOK,
      });
      expect(result).toMatchObject({ success: true, reply: "cited:legacy answer" });
      expect(aiRouterMock.routeChatCompletion).not.toHaveBeenCalled();
      expect(byokMock.tryByokChat).not.toHaveBeenCalled();
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // BYOK lane
  // ════════════════════════════════════════════════════════════════════

  describe("BYOK lane", () => {
    it("the user's own provider answers first — no platform dialing at all", async () => {
      byokMock.tryByokChat.mockResolvedValueOnce({ reply: "byok answer", model: "user-model" });
      const mod = await importChatbot();

      const result = await mod.getChatResponse({ messages: MESSAGES, byok: BYOK });
      expect(result).toMatchObject({ success: true, reply: "cited:byok answer", model: "user-model" });
      expect(mockFetch).not.toHaveBeenCalled();
      expect(aiRouterMock.routeChatCompletion).not.toHaveBeenCalled();
      // The byok lane receives the assembled prompt + tuning.
      expect(byokMock.tryByokChat).toHaveBeenCalledWith(
        expect.objectContaining({ config: BYOK, systemPrompt: "SYS" }),
      );
    });

    it("a byok failure falls through to the platform cascade", async () => {
      byokMock.tryByokChat.mockResolvedValueOnce(null);
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => okJson("platform rescue"));

      const result = await mod.getChatResponse({ messages: MESSAGES, byok: BYOK });
      expect(result).toMatchObject({ success: true, reply: "cited:platform rescue" });
    });

    it("a byok attempt followed by an abort yields the all-tiers-failed verdict", async () => {
      byokMock.tryByokChat.mockResolvedValueOnce(null);
      const mod = await importChatbot();

      const result = await mod.getChatResponse({ messages: MESSAGES, byok: BYOK, abortSignal: aborted() });
      expect(result.success).toBe(false);
      expect(result.error).toContain("heavy load");
    });

    it("vision requests never touch the byok lane", async () => {
      visionMock.readImageViaVisionModels.mockResolvedValueOnce({ ok: true, description: "DESC" });
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => okJson("vision pass2"));

      const result = await mod.getChatResponse({
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        vision: true,
        byok: BYOK,
      });
      expect(result.success).toBe(true);
      expect(byokMock.tryByokChat).not.toHaveBeenCalled();
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // Two-pass vision
  // ════════════════════════════════════════════════════════════════════

  describe("vision pipeline", () => {
    it("a successful read augments the prompt; visionReadFailed stays false", async () => {
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => okJson("vision answer"));

      const result = await mod.getVisionResponse({
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }] }],
        language: "en",
        screenCapture: true,
      });

      expect(result).toMatchObject({ success: true, reply: "cited:vision answer", visionReadFailed: false });
      expect(visionMock.readImageViaVisionModels).toHaveBeenCalledWith(
        expect.anything(),
        "en",
        true,
        undefined,
      );
      expect(visionMock.buildAugmentedTextMessages).toHaveBeenCalledWith(expect.anything(), "DESC", "en");
      expect(visionMock.buildVisionFailureMessages).not.toHaveBeenCalled();
    });

    it("a failed read switches to the honesty prompt and flags visionReadFailed", async () => {
      visionMock.readImageViaVisionModels.mockResolvedValueOnce({ ok: false, description: "" } as unknown as { ok: true; description: string });
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => okJson("apology"));

      const result = await mod.getVisionResponse({
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }] }],
        language: "en",
      });

      expect(result).toMatchObject({ success: true, reply: "cited:apology", visionReadFailed: true });
      expect(visionMock.buildVisionFailureMessages).toHaveBeenCalledTimes(1);
      expect(visionMock.buildAugmentedTextMessages).not.toHaveBeenCalled();
    });

    it("when the pass-2 cascade fails the calm vision-unavailable verdict is served (en)", async () => {
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => statusFail(500));

      const result = await mod.getVisionResponse({
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }] }],
        language: "en",
      });
      expect(result).toEqual({
        success: false,
        error: "Image analysis is temporarily busy. Please try again shortly, or send your question as text ⚡",
      });
    });

    it("the vision-unavailable verdict carries the Arabic copy for ar callers", async () => {
      const mod = await importChatbot({ nvidia: true });
      fakeFetch(() => statusFail(500));

      const result = await mod.getVisionResponse({
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }] }],
        language: "ar",
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("تعذر تحليل الصورة");
    });

    it("tryOpenRouterVision: undiscovered VL ids are skipped without dialing", async () => {
      aiRouterMock.isDiscoveredModelId.mockImplementation(() => false);
      const mod = await importChatbot();

      expect(await mod.tryOpenRouterVision(MESSAGES, "SYS", 1000)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("tryOpenRouterVision: dials VL ids with reasoning disabled and returns the first hit", async () => {
      const mod = await importChatbot();
      fakeFetch(() => okJson("vl read"));

      const result = await mod.tryOpenRouterVision(MESSAGES, "SYS", 1000);
      expect(result).toMatchObject({
        reply: "vl read",
        model: "nvidia/nemotron-3.5-super-vl:free",
      });
      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body.reasoning).toEqual({ enabled: false });
    });

    it("tryOpenRouterVision: a pre-aborted signal never dials", async () => {
      const mod = await importChatbot();
      expect(await mod.tryOpenRouterVision(MESSAGES, "SYS", 1000, undefined, aborted())).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // Stats / misc
  // ════════════════════════════════════════════════════════════════════

  describe("stats + misc exports", () => {
    it("getChatbotStats reflects tier health before and after a Groq answer", async () => {
      const mod = await importChatbot({ groq: true, openrouter: false });

      const before = mod.getChatbotStats();
      expect(before.tier1.available).toBe(false); // no NVIDIA key
      expect(before.tier3.available).toBe(true); // groq key configured
      expect(before.tier3.currentModel).toBe("openai/gpt-oss-120b"); // GROQ_MODELS[0]
      expect(before.tier2.lastWorkingModel).toBe("");

      fakeFetch(() => okJson("stats answer"));
      await mod.tryGroqTier(MESSAGES, "SYS");

      const after = mod.getChatbotStats();
      expect(after.tier3.keyValid).toBe(true);
      expect(after.tier3.lastSuccessAgo).not.toBe("never");
      expect(after.tier3.consecFails).toBe(0);
    });

    it("sleep resolves after the requested delay", async () => {
      const mod = await importChatbot();
      await expect(mod.sleep(1)).resolves.toBeUndefined();
    });
  });
});
