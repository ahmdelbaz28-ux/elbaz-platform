import { describe, it, expect, vi } from "vitest";

/**
 * AI ROUTER — pure-function tests (model classification + key masking)
 *
 * The classifier decides which discovered models serve TEXT vs VISION
 * requests; a false negative on a vision model would push image requests to
 * text-only models (forbidden), a false positive would waste vision quota on
 * text traffic. These tests pin the heuristics.
 */

// classifyRawModel is exported from ai-router.ts — importing the module must
// NOT require a database (lazy DB handle) by design.
import { classifyRawModel, maskApiKey, parseUpstreamSseLine, looksComplete, PROVIDER_CATALOG, SPECIALIST_CHAT_RE, isChatLaneModel, isOpenRouterDailyLimited, resetOpenRouterDailyLimit, sniffOpenRouterDailyLimit, isKilocodeProvider, isProviderDailyLimited, resetProviderDailyLimits } from "./ai-router.js";

describe("AI Router — classifyRawModel", () => {
  it("classifies OpenRouter multimodal metadata as vision (authoritative signal)", () => {
    const cls = classifyRawModel({
      id: "some-provider/unknown-model:free",
      architecture: { input_modalities: ["text", "image"] },
      pricing: { prompt: "0", completion: "0" },
      context_length: 262144,
    });
    expect(cls).not.toBeNull();
    expect(cls!.supportsVision).toBe(true);
    expect(cls!.supportsChat).toBe(true);
    expect(cls!.isFree).toBe(true);
    expect(cls!.tier).toBe(1);
  });

  it("keeps text-only OpenRouter models out of the vision lane", () => {
    const cls = classifyRawModel({
      id: "nvidia/nemotron-3-super-120b-a12b:free",
      architecture: { input_modalities: ["text"] },
      pricing: { prompt: "0", completion: "0" },
      context_length: 262144,
    });
    expect(cls!.supportsVision).toBe(false);
    expect(cls!.supportsChat).toBe(true);
  });

  it("falls back to id heuristics when no modality metadata exists (Groq-style payload)", () => {
    const scout = classifyRawModel({ id: "meta-llama/llama-4-scout-17b-16e-instruct" });
    expect(scout!.supportsVision).toBe(true);

    const plain = classifyRawModel({ id: "llama-3.3-70b-versatile" });
    expect(plain!.supportsVision).toBe(false);
    expect(plain!.tier).toBe(1); // 70b → strongest tier
  });

  it("marks small/fast models tier 3 and mid models tier 2", () => {
    expect(classifyRawModel({ id: "llama-3.1-8b-instant" })!.tier).toBe(3);
    expect(classifyRawModel({ id: "qwen/qwen3-32b" })!.tier).toBe(2);
  });

  it("treats missing pricing as free (non-OpenRouter providers)", () => {
    expect(classifyRawModel({ id: "minimaxai/minimax-m3" })!.isFree).toBe(true);
  });

  it("treats non-zero pricing as paid (OpenRouter paid ids are not routed)", () => {
    const cls = classifyRawModel({ id: "openai/gpt-5", pricing: { prompt: "0.001", completion: "0.002" } });
    expect(cls!.isFree).toBe(false);
  });

  // ── ✅ BYNARA FLAT-PRICE CLASSIFICATION (owner requirement 2026-12-11) ──
  // router.bynara.id exposes flat per-token price fields instead of the
  // OpenAI pricing object. A paid model there MUST NOT enter the onlyFree
  // chat lanes (the 402 credit wall), while the “-free”-suffixed lane must.
  it("classifies bynara-style flat-priced paid models as NOT free", () => {
    const cls = classifyRawModel({
      id: "claude-opus-5",
      input_idr_per_1k: 26.532191,
      output_idr_per_1k: 132.660953,
      context_window: 1000000,
    });
    expect(cls!.isFree).toBe(false);
  });

  it("keeps the “-free” suffix lane free even when flat prices are non-zero", () => {
    const cls = classifyRawModel({
      id: "glm-5.3-flash-free",
      input_idr_per_1k: 0.192822,
      output_idr_per_1k: 0.624377,
      context_window: 200000,
    });
    expect(cls!.isFree).toBe(true);
    expect(cls!.tier).toBe(3); // “flash” → fastest tier
  });

  it("treats all-zero flat prices as free (genuinely zero-cost ids)", () => {
    const cls = classifyRawModel({
      id: "drex-max-v1.1",
      input_idr_per_1k: 0,
      output_idr_per_1k: 0,
    });
    expect(cls!.isFree).toBe(true);
  });

  it("keeps the default free rule for payloads without flat prices or pricing", () => {
    expect(classifyRawModel({ id: "minimaxai/minimax-m3" })!.isFree).toBe(true);
  });

  it("never flags “freedom-7b”-style ids as free via the suffix rule", () => {
    const cls = classifyRawModel({
      id: "freedom-7b",
      input_idr_per_1k: 1.5,
      output_idr_per_1k: 3,
    });
    expect(cls!.isFree).toBe(false);
  });

  it("reads the provider-declared `vision` flag (bynara-style payloads)", () => {
    const vision = classifyRawModel({ id: "glm-5.3-flash-free", vision: true });
    expect(vision!.supportsVision).toBe(true);
    expect(vision!.supportsChat).toBe(true);

    const textOnly = classifyRawModel({ id: "jev-1.14.0", vision: false });
    expect(textOnly!.supportsVision).toBe(false);
  });

  it("returns null for entries without a usable id", () => {
    expect(classifyRawModel({} as { id?: unknown })).toBeNull();
    expect(classifyRawModel({ id: 42 })).toBeNull();
  });
  it("excludes speech/embedding models from the chat lane (whisper/orpheus cannot do chat)", () => {
    const whisper = classifyRawModel({ id: "whisper-large-v3" });
    expect(whisper!.supportsChat).toBe(false);
    expect(whisper!.supportsVision).toBe(false);

    const tts = classifyRawModel({ id: "playai-tts" });
    expect(tts!.supportsChat).toBe(false);

    const embed = classifyRawModel({ id: "text-embedding-3-small" });
    expect(embed!.supportsChat).toBe(false);

    // chat-capable ids are untouched by the exclusion
    expect(classifyRawModel({ id: "llama-3.3-70b-versatile" })!.supportsChat).toBe(true);
  });
});

describe("AI Router — maskApiKey", () => {
  it("shows only the ••••last4 preview (write-only contract, no prefix leak)", () => {
    expect(maskApiKey("gsk_abcdefghijklmnop1234567890")).toBe("••••7890");
  });

  it("handles short keys and empty strings without throwing (last4 of a short key is the key itself — callers never preview keys ≤4 chars in practice)", () => {
    expect(maskApiKey("")).toBe("");
    expect(maskApiKey("ab")).toBe("••••ab");
  });
});

describe("AI Router — provider catalog", () => {
  it("contains the seeded providers with valid OpenAI-compatible base URLs", () => {
    const slugs = PROVIDER_CATALOG.map((c) => c.slug);
    for (const required of ["kilocode", "groq", "openrouter", "nvidia", "custom"]) {
      expect(slugs).toContain(required);
    }
    for (const c of PROVIDER_CATALOG) {
      if (c.slug === "custom") continue;
      expect(c.baseUrl).toMatch(/^https:\/\/.+\/v1$/);
    }
  });

  it("lists kilocode FIRST — the owner-required lead provider", () => {
    expect(PROVIDER_CATALOG[0].slug).toBe("kilocode");
    expect(PROVIDER_CATALOG[0].baseUrl).toBe("https://ai-gateway.kilo.ai/api/v1");
  });
});

// ════════════════════════════════════════════════════════════════════════
// GATED STREAMING REGRESSIONS — the "brain icon ON gives dumb fixed replies"
// production incident (lyria music model classified as a tier-1 chat model
// and pinned by lastWorkingByMode).
// ════════════════════════════════════════════════════════════════════════

describe("AI Router — non-chat guard (production incident regressions)", () => {
  it("excludes the lyria MUSIC model even though its id matches TIER1_RE (pro\\b)", () => {
    // google/lyria-3-pro-preview: "pro\b" made it tier 1 — the strongest
    // slot — while it can only generate music. It must never be chat.
    const cls = classifyRawModel({
      id: "google/lyria-3-pro-preview",
      pricing: { prompt: "0", completion: "0" },
      context_length: 32768,
    });
    expect(cls).not.toBeNull();
    expect(cls!.supportsChat).toBe(false);
    expect(cls!.supportsVision).toBe(false);
  });

  it("excludes models whose declared output modalities lack text (authoritative metadata)", () => {
    const audioOnly = classifyRawModel({
      id: "future/unknown-audio-model",
      architecture: { input_modalities: ["text"], output_modalities: ["audio"] },
      pricing: { prompt: "0", completion: "0" },
    });
    expect(audioOnly!.supportsChat).toBe(false);

    const imageOnly = classifyRawModel({
      id: "future/unknown-image-model",
      architecture: { input_modalities: ["text"], output_modalities: ["image"] },
      pricing: { prompt: "0", completion: "0" },
    });
    expect(imageOnly!.supportsChat).toBe(false);
  });

  it("keeps real chat models when output modalities include text", () => {
    const chat = classifyRawModel({
      id: "deepseek/deepseek-r1:free",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      pricing: { prompt: "0", completion: "0" },
    });
    expect(chat!.supportsChat).toBe(true);
    expect(chat!.isFree).toBe(true);
  });

  it("does not exclude genuine chat ids that merely CONTAIN a guard token substring", () => {
    // word-boundary safety: "video"/"audio"/"voice" tokens must not swallow
    // plausible chat model ids
    const ok1 = classifyRawModel({ id: "meta-llama/llama-4-scout-17b-16e-instruct" });
    expect(ok1!.supportsChat).toBe(true);
    const ok2 = classifyRawModel({ id: "qwen/qwen3-235b-a22b:free" });
    expect(ok2!.supportsChat).toBe(true);
  });
});

describe("AI Router — parseUpstreamSseLine (gate parser)", () => {
  it("parses content deltas", () => {
    const ev = parseUpstreamSseLine('data: {"choices":[{"delta":{"content":"مرحبا"}}]}');
    expect(ev).not.toBeNull();
    expect(ev!.text).toBe("مرحبا");
    expect(ev!.finish).toBeUndefined();
  });

  it("treats reasoning deltas as liveness without exposing them as text", () => {
    const ev = parseUpstreamSseLine('data: {"choices":[{"delta":{"reasoning_content":"فكر..."}}]}');
    expect(ev).not.toBeNull();
    expect(ev!.reasoning).toBe(true);
    expect(ev!.text).toBeUndefined();
  });

  it("parses finish_reason and [DONE]", () => {
    expect(parseUpstreamSseLine('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}')!.finish).toBe("stop");
    expect(parseUpstreamSseLine("data: [DONE]")!.done).toBe(true);
  });

  it("flags upstream error events delivered inside HTTP 200 streams", () => {
    const ev = parseUpstreamSseLine('data: {"error":{"message":"rate limited"}}');
    expect(ev).not.toBeNull();
    expect(ev!.error).toContain("rate limited");
  });

  it("ignores keep-alive comments, empty lines and malformed payloads", () => {
    expect(parseUpstreamSseLine(": OPENROUTER PROCESSING")).toBeNull();
    expect(parseUpstreamSseLine("")).toBeNull();
    expect(parseUpstreamSseLine("data: not-json")).toBeNull();
    expect(parseUpstreamSseLine("event: ping")).toBeNull();
  });
});

describe("AI Router — looksComplete (rescue heuristic)", () => {
  it("detects complete sentence endings (ar/en) and code fences", () => {
    expect(looksComplete("تم إعداد القاطع بنجاح.")).toBe(true);
    expect(looksComplete("That's the full procedure!")).toBe(true);
    expect(looksComplete("النتيجة 12.5 كيلو وات**")).toBe(true);
  });

  it("detects mid-sentence cuts like the truncated greeting in the incident", () => {
    expect(looksComplete("سأشرح لك خطوة بخطوة كيف تقوم")).toBe(false);
    expect(looksComplete("بالإضافة إلى آلية التحكم (Control Mechanism")).toBe(false);
    expect(looksComplete("")).toBe(false);
  });
});

describe("AI Router — SPECIALIST_CHAT_RE (wrong-specialization guard)", () => {
  it("excludes the live incident: cohere/north-mini-code never serves the chat lane", () => {
    expect(SPECIALIST_CHAT_RE.test("cohere/north-mini-code")).toBe(true);
  });

  it("excludes the kilo gateway META/ALIAS models (live-probed: slow + empty content)", () => {
    // 2026-10-24 kilo probe: kilo-auto/free 12.4s→EMPTY, stealth/glyph-cluster
    // 13.1s→EMPTY, openrouter/free 3.2s→EMPTY, reflection/beam-free swaps its
    // inner model id. None may carry the general chat lane.
    for (const id of [
      "kilo-auto/free",
      "stealth/glyph-cluster",
      "openrouter/free",
      "reflection/beam-free",
      "xingchen-agi/xing4.0-29b-a4b:free",
    ]) {
      expect(SPECIALIST_CHAT_RE.test(id)).toBe(true);
    }
  });

  it("catches the known code-only families", () => {
    for (const id of [
      "qwen/qwen3-coder:free",
      "poolside/laguna-s-2.1:free",
      "mistralai/devstral-small",
      "bigcode/starcoder2-15b",
      "baidu/cobuddy:free",
      "zai-org/codegeex-4",
      "dots-studio/dots-3-note-preview:free",
      "liquid/lfm-2.5-2.6b:free",
    ]) {
      expect(`${id} excluded`, id).toBeTruthy();
      expect(SPECIALIST_CHAT_RE.test(id)).toBe(true);
    }
  });

  it("never touches the vetted general models", () => {
    for (const id of [
      "nvidia/nemotron-3-ultra-550b-a55b:free",
      "nvidia/nemotron-3.5-super-vl:free",
      "thinkingmachines/inkling:free",
      "nvidia/nemotron-3.5-lightning:free",
      "meta-llama/llama-4-scout-17b-16e-instruct",
    ]) {
      expect(SPECIALIST_CHAT_RE.test(id), `${id} must stay in the chat lane`).toBe(false);
    }
  });
});

describe("AI Router — live model registry (catalog-drift guard)", () => {
  it("trusts the static list until discovery runs, then gates on the live catalog", async () => {
    // ✅ (security-audit 2026-11-30, platform-cascade-dns-pinning): the
    // discovery dial now goes through the DNS-pinned dispatcher instead of
    // global fetch, so the stub targets the actual egress boundary
    // (pinnedPublicFetch), not globalThis.fetch. The mocks are registered
    // BEFORE the (re)import of ai-router so the discovery call, and the
    // isDiscoveredModelId assertions, run against the SAME module instance —
    // the live registry is module state, so a mixed instance pair would
    // assert against an empty registry.
    vi.resetModules();

    // Discovery sees a rotated catalog: gpt-oss survives, llama-3.3 is gone.
    const payload = {
      data: [
        { id: "openai/gpt-oss-120b", architecture: { output_modalities: ["text"] }, context_length: 131072 },
        { id: "allam-2-7b", architecture: { output_modalities: ["text"] }, context_length: 4096 },
      ],
    };
    const fakeDb = () => ({
      select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
      insert: () => ({ values: async () => ({}) }),
      update: () => ({ set: () => ({ where: () => ({ execute: async () => {} }) }) }),
    });
    vi.doMock("./public-url-dispatcher.js", () => ({
      pinnedPublicFetch: vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })),
    }));
    vi.doMock("../queries/connection.js", () => ({ getDb: () => fakeDb() }));
    try {
      const { discoverProviderModels, isDiscoveredModelId, resetDiscoveredModelRegistry: resetRegistry } = await import("./ai-router.js");

      resetRegistry();
      // No discovery knowledge → the static list is the best knowledge.
      expect(isDiscoveredModelId("groq", "llama-3.3-70b-versatile")).toBe(true);

      await discoverProviderModels({ id: 1, slug: "groq", baseUrl: "https://api.groq.com/openai/v1", apiKey: "k" } as never);

      expect(isDiscoveredModelId("groq", "openai/gpt-oss-120b")).toBe(true);
      expect(isDiscoveredModelId("groq", "llama-3.3-70b-versatile")).toBe(false); // rotated out — never dialed again
      expect(isDiscoveredModelId("openrouter", "anything")).toBe(true);           // other providers unaffected
      resetRegistry();
    } finally {
      vi.doUnmock("../queries/connection.js");
      vi.doUnmock("./public-url-dispatcher.js");
      vi.resetModules();
    }
  });
});

describe("AI Router — OpenRouter daily-quota breaker", () => {
  const OR = { slug: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };
  const GROQ = { slug: "groq", baseUrl: "https://api.groq.com/openai/v1" };

  function fakeResponse(status: number, body: string): Response {
    return new Response(body, { status, headers: { "Content-Type": "application/json" } });
  }

  it("starts clean", () => {
    resetOpenRouterDailyLimit();
    expect(isOpenRouterDailyLimited()).toBe(false);
  });

  it("sniffs a daily-quota 429 body and trips the 30-min breaker", async () => {
    resetOpenRouterDailyLimit();
    const res = fakeResponse(429, JSON.stringify({
      error: { message: "Rate limit exceeded: free-models-per-day (Limit: 50, Used: 50, Requested: 1). Please try again in 12h." },
    }));
    await sniffOpenRouterDailyLimit(OR, res);
    expect(isOpenRouterDailyLimited()).toBe(true);
    resetOpenRouterDailyLimit();
  });

  it("ignores per-model 429s (no daily-quota marker in the body)", async () => {
    resetOpenRouterDailyLimit();
    const res = fakeResponse(429, JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-minute" } }));
    await sniffOpenRouterDailyLimit(OR, res);
    expect(isOpenRouterDailyLimited()).toBe(false);
  });

  it("never trips for non-OpenRouter providers (Groq 429 stays a normal 429)", async () => {
    resetOpenRouterDailyLimit();
    const res = fakeResponse(429, JSON.stringify({ error: { message: "free-models-per-day exhausted" } }));
    await sniffOpenRouterDailyLimit(GROQ, res);
    expect(isOpenRouterDailyLimited()).toBe(false);
  });

  it("ignores non-429 responses and unreadable bodies without throwing", async () => {
    resetOpenRouterDailyLimit();
    await sniffOpenRouterDailyLimit(OR, fakeResponse(503, "free-models-per-day"));
    expect(isOpenRouterDailyLimited()).toBe(false);
    // Body that cannot be read (already-consumed stream) — must not throw.
    const res = fakeResponse(429, "free-models-per-day");
    await res.text(); // consume
    await expect(sniffOpenRouterDailyLimit(OR, res)).resolves.toBeUndefined();
    expect(isOpenRouterDailyLimited()).toBe(false);
    resetOpenRouterDailyLimit();
  });
});

describe("AI Router — SPECIALIST_CHAT_RE (allam + gemma incidents regression)", () => {
  it("excludes the allam 7B dialect family from the general chat lane", () => {
    expect(SPECIALIST_CHAT_RE.test("allam-2-7b")).toBe(true);
    expect(SPECIALIST_CHAT_RE.test("groq/allam-2-7b")).toBe(true);
    // The vetted fast models stay untouched.
    expect(SPECIALIST_CHAT_RE.test("llama-3.1-8b-instant")).toBe(false);
    expect(SPECIALIST_CHAT_RE.test("llama-3.3-70b-versatile")).toBe(false);
  });

  it("excludes the Gemma family from the chat lane (2026-10-23 garbled-Arabic incident) — stays in the vision reader lane", () => {
    expect(SPECIALIST_CHAT_RE.test("google/gemma-4-26b-a4b-it:free")).toBe(true);
    expect(SPECIALIST_CHAT_RE.test("google/gemma-4-31b-it:free")).toBe(true);
    expect(SPECIALIST_CHAT_RE.test("groq/gemma-2-9b-it")).toBe(true);
    // The chat-lane gate helper agrees.
    expect(isChatLaneModel("google/gemma-4-26b-a4b-it:free")).toBe(false);
    expect(isChatLaneModel("openai/gpt-oss-120b:free")).toBe(true);
  });
});

describe("AI Router — Kilo gateway daily breaker + 402 cascade support", () => {
  const KILO = { id: 77, slug: "kilocode", baseUrl: "https://ai-gateway.kilo.ai/api/v1" };
  const OR = { id: 5, slug: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };
  const GROQ = { slug: "groq", baseUrl: "https://api.groq.com/openai/v1" };

  it("detects the kilo gateway by slug and both known base URLs", () => {
    expect(isKilocodeProvider(KILO)).toBe(true);
    expect(isKilocodeProvider({ slug: "kilocode", baseUrl: "https://api.kilocode.ai/api/openrouter/v1" })).toBe(true);
    expect(isKilocodeProvider({ slug: "anything", baseUrl: "https://ai-gateway.kilo.ai/api/v1" })).toBe(true);
    expect(isKilocodeProvider(GROQ)).toBe(false);
    expect(isKilocodeProvider(OR)).toBe(false);
  });

  it("a Kilo daily-quota 429 trips the PER-PROVIDER breaker — OpenRouter stays untouched", async () => {
    resetProviderDailyLimits();
    resetOpenRouterDailyLimit();
    const res = new Response(JSON.stringify({ error: { message: "free-models-per-day exhausted" } }), { status: 429 });
    await sniffOpenRouterDailyLimit(KILO, res);
    expect(isProviderDailyLimited(77)).toBe(true);
    expect(isOpenRouterDailyLimited()).toBe(false);
    // Sibling kilo row with a different id keeps serving.
    expect(isProviderDailyLimited(78)).toBe(false);
    resetProviderDailyLimits();
    expect(isProviderDailyLimited(77)).toBe(false);
  });

  it("OpenRouter daily-quota 429s still arm the legacy global breaker (and never the kilo one)", async () => {
    resetProviderDailyLimits();
    resetOpenRouterDailyLimit();
    const res = new Response(JSON.stringify({ error: { message: "free-models-per-day (Limit: 50, Used: 50)" } }), { status: 429 });
    await sniffOpenRouterDailyLimit(OR, res);
    expect(isOpenRouterDailyLimited()).toBe(true);
    expect(isProviderDailyLimited(5)).toBe(false);
    resetOpenRouterDailyLimit();
  });

  it("per-model 429s and other providers never trip any daily breaker", async () => {
    resetProviderDailyLimits();
    resetOpenRouterDailyLimit();
    const res = new Response(JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-minute" } }), { status: 429 });
    await sniffOpenRouterDailyLimit(KILO, res);
    await sniffOpenRouterDailyLimit(GROQ, new Response("free-models-per-day", { status: 429 }));
    expect(isProviderDailyLimited(77)).toBe(false);
    expect(isOpenRouterDailyLimited()).toBe(false);
  });

  it("catalog keeps kilocode as a first-class entry", () => {
    const kilo = PROVIDER_CATALOG.find((c) => c.slug === "kilocode");
    expect(kilo).toBeTruthy();
    expect(String(kilo?.baseUrl)).toContain("kilo");
  });
});
