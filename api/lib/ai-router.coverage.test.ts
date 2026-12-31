/**
 * COVERAGE SUITE (task wave D, test 4-d) — ai-router.ts REST lanes.
 *
 * The existing suites (ai-router.test.ts, ai-router-discovery.test.ts) pin the
 * pure classifiers, the SSE gate parser, the daily-quota breakers and the
 * discovery decrypt boundary. This file covers the REST of the module:
 *   - buildUpstreamBody (token clamp, web plugin, reasoning passthrough)
 *   - SSRF guard isPublicProviderUrl (IPv4/IPv6 range gates)
 *   - web-plugin breaker + per-provider daily-limit guards
 *   - buildCandidates ordering / filters / preferred hoisting
 *   - routeChatCompletion failover walk: error classification → cooldowns,
 *     empty-pool, budget/abort short-circuit, reasoning fallback, length rescue
 *   - routeChatStream: gated streaming, mid-stream death repair (streaming +
 *     degenerate-restart + non-stream fallback)
 *   - discoverProviderModels failure branches, testProvider, health snapshot
 *
 * All HTTP goes through the mocked pinnedPublicFetch; all DB through a fake
 * drizzle-shaped handle (identity-keyed queues, same pattern as
 * promo-delete-guard.test.ts). No network, no real database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── hoisted state ───────────────────────────────────────────────────────────
const conn = vi.hoisted(() => ({
  getDbImpl: (): unknown => {
    throw new Error("db unavailable");
  },
}));
const dispatch = vi.hoisted(() => ({
  // Mock transports both JSON and SSE responses (plus rejects), so keep the
  // resolved value loose; the zero-arg/never-returning inference below makes
  // mockResolvedValue(Response) unassignable (TS2345 → never) otherwise.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake dispatcher signature parity
  fetchImpl: vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    throw new Error("no fetch registered");
  }),
}));

vi.mock("../queries/connection.js", () => ({
  getDb: () => conn.getDbImpl(),
}));
vi.mock("./public-url-dispatcher.js", () => ({
  pinnedPublicFetch: (...args: unknown[]) => dispatch.fetchImpl(...(args as [string, RequestInit])),
}));

import { aiModels, aiProviders, type AiModel, type AiProvider } from "@db/schema";
import {
  attemptUpstream,
  buildCandidates,
  buildUpstreamBody,
  buildUpstreamSSETransform,
  classifyRawModel,
  continuationInstruction,
  disableWebPluginFor,
  discoverAllProviders,
  discoverProviderModels,
  getRouterHealthSnapshot,
  invalidateAiRouterCache,
  isChatLaneModel,
  isLengthFinish,
  isOpenRouterProvider,
  isProviderDailyLimited,
  isPublicProviderUrl,
  isWebPluginDisabled,
  maskApiKey,
  noteProviderDailyLimit,
  parseUpstreamSseLine,
  resetDiscoveredModelRegistry,
  resetOpenRouterDailyLimit,
  resetProviderDailyLimits,
  routeChatCompletion,
  routeChatStream,
  testProvider,
  type RouteGenParams,
} from "./ai-router.js";

// ── helpers ─────────────────────────────────────────────────────────────────

/** Fake drizzle handle: select chains pop the next row-list registered for
 *  the table object identity (drizzle passes the same object through). */
function fakeDb(rowsByTable: Map<unknown, unknown[][]>, calls: { inserts: unknown[]; updates: unknown[] } = { inserts: [], updates: [] }): ReturnType<typeof conn.getDbImpl> {
  const shiftFor = (table: unknown): unknown[] => (rowsByTable.get(table) ?? []).shift() ?? [];
  return {
    select: () => ({
      from: (table: unknown) => ({
        // Awaitable where() (drizzle resolves it directly in upsertDiscoveredModels)
        // that ALSO supports .limit() and .orderBy() chaining.
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        where: (_condition: unknown) => {
          const rows = shiftFor(table);
          return {
            then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) => Promise.resolve(rows).then(res, rej),
            limit: async () => rows,
            orderBy: async () => rows,
          };
        },
        orderBy: async () => shiftFor(table),
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        calls.inserts.push({ table, values });
        return { $returningId: async () => [{ id: calls.inserts.length }], onDuplicateKeyUpdate: async () => [] };
      },
    }),
    update: (table: unknown) => ({
      set: (patch: unknown) => {
        calls.updates.push({ table, patch });
        return { where: async () => [] };
      },
    }),
  };
}

function providerRow(partial: Partial<AiProvider> & { id: number; slug: string }): AiProvider {
  return {
    displayName: partial.slug,
    baseUrl: "https://upstream.invalid/api/v1",
    apiKey: "sk-test-plain",
    enabled: true,
    priority: 10,
    status: "unknown",
    ...partial,
  } as unknown as AiProvider;
}

function modelRow(partial: Partial<AiModel> & { id: number; providerId: number; modelId: string }): AiModel {
  return {
    enabled: true,
    supportsChat: true,
    supportsVision: false,
    isFree: true,
    tier: 1,
    contextLength: 0,
    status: "unknown",
    failCount: 0,
    ...partial,
  } as unknown as AiModel;
}

function seedPool(providers: AiProvider[], modelsByProvider: Map<number, AiModel[]>): Map<unknown, unknown[][]> {
  const rows = new Map<unknown, unknown[][]>();
  rows.set(aiProviders, [providers]);
  rows.set(aiModels, [[...modelsByProvider.values()].flat()]);
  return rows;
}

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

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

function readSseText(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  return (async () => {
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
  })();
}

const GEN: RouteGenParams = { temperature: 0.3, maxTokens: 1000, attemptTimeoutMs: 800, globalBudgetMs: 4000 };

function provider(slug: string, id: number): Pick<AiProvider, "id" | "slug" | "baseUrl" | "apiKey"> {
  return { id, slug, baseUrl: `https://${slug}.example.com/api/v1`, apiKey: "sk-live" };
}

beforeEach(() => {
  invalidateAiRouterCache(); // every test seeds a fresh pool
  dispatch.fetchImpl.mockReset();
  dispatch.fetchImpl.mockImplementation(async () => {
    throw new Error("no fetch registered");
  });
  resetDiscoveredModelRegistry();
  resetOpenRouterDailyLimit();
  resetProviderDailyLimits();
  disableWebPluginFor(0);
});

// ════════════════════════════════════════════════════════════════════════
// buildUpstreamBody — token clamp + web plugin + reasoning passthrough
// ════════════════════════════════════════════════════════════════════════

describe("buildUpstreamBody", () => {
  const base = { systemPrompt: "SYS", messages: [{ role: "user", content: "hi" }], stream: false } as const;

  function makeBody(model: Partial<AiModel>, opts: { webSearch?: boolean; stream?: boolean; reasoning?: unknown; maxTokens?: number; providerSlug?: string } = {}): Record<string, unknown> {
    const p = {
      provider: provider(opts.providerSlug ?? "openrouter", 1),
      model: modelRow({ id: 9, providerId: 1, modelId: "m/1", ...model }),
      systemPrompt: base.systemPrompt,
      messages: [...base.messages],
      gen: { temperature: 0.5, maxTokens: opts.maxTokens ?? 8192, attemptTimeoutMs: 1000, globalBudgetMs: 1000 },
      stream: opts.stream ?? false,
      webSearch: opts.webSearch,
      reasoning: opts.reasoning,
    };
    return JSON.parse(buildUpstreamBody(p as Parameters<typeof buildUpstreamBody>[0], opts.stream ?? false)) as Record<string, unknown>;
  }

  it("clamps max_tokens to a third of the stored context window (small-ctx 400 rejection guard)", () => {
    const body = makeBody({ contextLength: 4096 });
    expect(body.max_tokens).toBe(1365); // floor(4096/3), clamped ≥512
  });

  it("caps unknown-ctx models whose id carries a small parameter token (7b/a4b/lfm-3b) at 2048", () => {
    const body = makeBody({ contextLength: 0, modelId: "liquid/lfm-3b" });
    expect(body.max_tokens).toBe(2048); // effectiveCtx 6144 → floor(6144/3)
  });

  it("leaves max_tokens untouched for big or unknown ids without stored context", () => {
    expect(makeBody({ contextLength: 0, modelId: "nvidia/nemotron-3-ultra-550b-a55b" }).max_tokens).toBe(8192);
    expect(makeBody({ contextLength: 262144 }).max_tokens).toBe(8192); // big ctx → floor/3 > requested
  });

  it("attaches the web plugin only for OpenRouter providers when grounding is enabled and not breaker-tripped", () => {
    expect(makeBody({}, { webSearch: true }).plugins).toEqual([{ id: "web", max_results: 3 }]);
    expect(makeBody({ modelId: "groq/model" }, { webSearch: true, providerSlug: "groq" }).plugins).toBeUndefined();
    disableWebPluginFor(60_000);
    expect(makeBody({}, { webSearch: true }).plugins).toBeUndefined();
  });

  it("marks stream requests and forwards the reasoning control field verbatim", () => {
    expect(makeBody({}, { stream: true }).stream).toBe(true);
    expect(makeBody({}).stream).toBeUndefined();
    expect(makeBody({}, { reasoning: { enabled: false } }).reasoning).toEqual({ enabled: false });
    expect(makeBody({}).reasoning).toBeUndefined();
  });
});

describe("isOpenRouterProvider / web-plugin breaker / daily-limit guards", () => {
  it("detects OpenRouter by slug OR baseUrl", () => {
    expect(isOpenRouterProvider({ slug: "openrouter", baseUrl: "https://x" })).toBe(true);
    expect(isOpenRouterProvider({ slug: "custom", baseUrl: "https://openrouter.ai/api/v1" })).toBe(true);
    expect(isOpenRouterProvider({ slug: "groq", baseUrl: "https://api.groq.com/v1" })).toBe(false);
  });

  it("disableWebPluginFor arms a timed breaker and ms<=0 performs a full reset", () => {
    expect(isWebPluginDisabled()).toBe(false);
    disableWebPluginFor(50);
    expect(isWebPluginDisabled()).toBe(true);
    disableWebPluginFor(0);
    expect(isWebPluginDisabled()).toBe(false);
  });

  it("noteProviderDailyLimit ignores non-finite / non-positive provider ids", () => {
    noteProviderDailyLimit(0);
    noteProviderDailyLimit(Number.NaN);
    expect(isProviderDailyLimited(0)).toBe(false);
    noteProviderDailyLimit(55);
    expect(isProviderDailyLimited(55)).toBe(true);
    resetProviderDailyLimits();
    expect(isProviderDailyLimited(55)).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════
// SSRF guard — isPublicProviderUrl
// ════════════════════════════════════════════════════════════════════════

describe("isPublicProviderUrl (SSRF guard)", () => {
  it("allows normal https hosts and plain public IPv4", () => {
    expect(isPublicProviderUrl("https://api.groq.com/openai/v1")).toBe(true);
    expect(isPublicProviderUrl("https://8.8.8.8/v1")).toBe(true);
    expect(isPublicProviderUrl("https://api.groq.com./v1")).toBe(true); // trailing-dot hostname stripped
  });

  it("rejects non-http schemes, malformed urls and blocked hostnames", () => {
    expect(isPublicProviderUrl("ftp://api.groq.com/v1")).toBe(false);
    expect(isPublicProviderUrl("not a url")).toBe(false);
    expect(isPublicProviderUrl("http://localhost:7860/v1")).toBe(false);
    expect(isPublicProviderUrl("https://metadata.google.internal/v1")).toBe(false);
    expect(isPublicProviderUrl("https://metadata/v1")).toBe(false);
    expect(isPublicProviderUrl("https://mysql.internal/v1")).toBe(false); // *.internal
    expect(isPublicProviderUrl("https://printer.local/v1")).toBe(false); // *.local
  });

  it.each([
    ["https://127.0.0.1/v1", false],
    ["https://10.1.2.3/v1", false],
    ["https://0.1.2.3/v1", false],
    ["https://169.254.169.254/v1", false],
    ["https://172.16.0.9/v1", false],
    ["https://172.15.9.9/v1", true],
    ["https://192.168.1.1/v1", false],
    ["https://192.0.0.9/v1", false], // 192.0.0/24 special-purpose
    ["https://192.1.2.3/v1", true], // second octet outside the 168/0 gate
    ["https://100.64.0.1/v1", false], // CGNAT
    ["https://100.128.0.1/v1", true],
    ["https://198.18.0.1/v1", false], // benchmarking /15
    ["https://198.20.0.1/v1", true],
  ])("classifies %s → %s", (url, expected) => {
    expect(isPublicProviderUrl(url)).toBe(expected);
  });

  it.each([
    ["https://[::1]/v1", false],
    ["https://[fe80::1]/v1", false],
    ["https://[fd00::1]/v1", false],
    ["https://[64:ff9b::1]/v1", false],
    ["https://[::ffff:127.0.0.1]/v1", false], // mapped dotted loopback
    ["https://[::ffff:7f00:1]/v1", false], // mapped hex loopback
    ["https://[::ffff:a9fe:a9fe]/v1", false], // mapped hex metadata
    ["https://[::ffff:8.8.8.8]/v1", true], // mapped dotted public
    ["https://[2606:4700::1111]/v1", true],
    ["https://[2001:db8::1]/v1", true],
  ])("classifies IPv6 %s → %s", (url, expected) => {
    expect(isPublicProviderUrl(url)).toBe(expected);
  });
});

// ════════════════════════════════════════════════════════════════════════
// misc exports
// ════════════════════════════════════════════════════════════════════════

describe("misc exported helpers", () => {
  it("continuationInstruction is bilingual and explicit about mid-sentence resumption", () => {
    expect(continuationInstruction("en")).toMatch(/Continue your previous answer EXACTLY/);
    expect(continuationInstruction("ar")).toMatch(/أكمل إجابتك السابقة/);
    expect(continuationInstruction()).toMatch(/أكمل إجابتك السابقة/);
  });

  it("isLengthFinish matches only the length family", () => {
    expect(isLengthFinish("length")).toBe(true);
    expect(isLengthFinish("max_tokens")).toBe(true);
    expect(isLengthFinish("MAX_OUTPUT_TOKENS")).toBe(true);
    expect(isLengthFinish("stop")).toBe(false);
    expect(isLengthFinish("tool_calls")).toBe(false);
    expect(isLengthFinish(null)).toBe(false);
    expect(isLengthFinish(undefined)).toBe(false);
  });

  it("isChatLaneModel keeps general models and drops audio + specialist ids", () => {
    expect(isChatLaneModel("openai/gpt-oss-120b:free")).toBe(true);
    expect(isChatLaneModel("whisper-large-v3")).toBe(false);
    expect(isChatLaneModel("qwen/qwen3-coder:free")).toBe(false);
    expect(isChatLaneModel("google/lyria-3-pro-preview")).toBe(false);
  });

  it("classifyRawModel reads the legacy text+image modality string and prices one side as paid", () => {
    const legacy = classifyRawModel({ id: "unknown-vendor/model", architecture: { modality: "text+image->text" } });
    expect(legacy!.supportsVision).toBe(true);
    const halfPaid = classifyRawModel({ id: "vendor/model", pricing: { prompt: 0, completion: 0.002 } });
    expect(halfPaid!.isFree).toBe(false);
  });

  it("parseUpstreamSseLine surfaces usage-only terminal chunks and truncates object errors", () => {
    const usage = parseUpstreamSseLine('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4}}');
    expect(usage).not.toBeNull();
    expect(usage!.usage).toEqual({ prompt_tokens: 10, completion_tokens: 4 });
    const objErr = parseUpstreamSseLine('data: {"error":{"message":"' + "x".repeat(300) + '"}}');
    expect(objErr!.error).toContain("xxx");
    expect(objErr!.error!.length).toBeLessThanOrEqual(200);
    const plainErr = parseUpstreamSseLine('data: {"error":"plain boom"}');
    expect(plainErr!.error).toBe("plain boom");
  });

  it("buildUpstreamSSETransform forwards the usage event once and never twice", async () => {
    const onUsage = vi.fn();
    const events: string[] = [];
    await readSseText(
      sseRes([
        sse({ choices: [{ delta: { content: "مرحبا" } }] }),
        sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 7 } }),
        sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 7 } }),
        "data: [DONE]\n\n",
      ]).body!.pipeThrough(buildUpstreamSSETransform(new TextEncoder(), onUsage)),
    );
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({ prompt_tokens: 3, completion_tokens: 7 });
    void events;
  });

  it("buildUpstreamSSETransform strips think blocks split across chunks and flushes the tail", async () => {
    const lines = await readSseText(
      sseRes([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "<thi" } }] })}\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "nk>hidden</think>ظاهر" } }] })}\n`,
        "data: [DONE]\n\n",
      ]).body!.pipeThrough(buildUpstreamSSETransform(new TextEncoder())),
    );
    const text = lines.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)).text).join("");
    expect(text).toBe("ظاهر");
  });

  it("maskApiKey never leaks the key prefix (audit regression)", () => {
    expect(maskApiKey("sk-or-v1-abcdef1234567890")).toBe("••••7890");
  });
});

// ════════════════════════════════════════════════════════════════════════
// buildCandidates — ordering, filters, hoisting
// ════════════════════════════════════════════════════════════════════════

describe("buildCandidates", () => {
  it("orders thinking tier-1 first and instant tier-3 first; filters disabled and paid models", async () => {
    const p1 = providerRow({ id: 101, slug: "kilocode", priority: 1 });
    const rows = seedPool([p1], new Map([
      [101, [
        modelRow({ id: 1, providerId: 101, modelId: "big/ultra", tier: 1 }),
        modelRow({ id: 2, providerId: 101, modelId: "fast/mini", tier: 3 }),
        modelRow({ id: 3, providerId: 101, modelId: "mid/mid", tier: 2 }),
        modelRow({ id: 4, providerId: 101, modelId: "off/disabled", enabled: false }),
        modelRow({ id: 5, providerId: 101, modelId: "paid/model", isFree: false }),
      ]],
    ]));
    conn.getDbImpl = () => fakeDb(rows);

    const thinking = await buildCandidates({ vision: false, mode: "thinking", onlyFree: true });
    expect(thinking.map((c) => c.model.modelId)).toEqual(["big/ultra", "mid/mid", "fast/mini"]);
    const instant = await buildCandidates({ vision: false, mode: "instant", onlyFree: true });
    expect(instant.map((c) => c.model.modelId)).toEqual(["fast/mini", "mid/mid", "big/ultra"]);
  });

  it("vision lane requires supportsVision; a lower-priority provider never jumps the queue", async () => {
    const p1 = providerRow({ id: 102, slug: "kilocode", priority: 1 });
    const p2 = providerRow({ id: 103, slug: "groq", priority: 5 });
    const rows = seedPool([p1, p2], new Map([
      [102, [modelRow({ id: 11, providerId: 102, modelId: "text/only", tier: 1 }), modelRow({ id: 12, providerId: 102, modelId: "eye/vl", supportsVision: true, tier: 2 })]],
      [103, [modelRow({ id: 13, providerId: 103, modelId: "scout/17b", supportsVision: true, tier: 1 })]],
    ]));
    conn.getDbImpl = () => fakeDb(rows);

    const vision = await buildCandidates({ vision: true, mode: "thinking", onlyFree: true });
    expect(vision.map((c) => `${c.provider.slug}/${c.model.modelId}`)).toEqual(["kilocode/eye/vl", "groq/scout/17b"]);
  });

  it("preferredModelId hoists within its own provider group only (never across providers)", async () => {
    const p1 = providerRow({ id: 104, slug: "kilocode", priority: 1 });
    const p2 = providerRow({ id: 105, slug: "groq", priority: 5 });
    const rows = seedPool([p1, p2], new Map([
      [104, [modelRow({ id: 21, providerId: 104, modelId: "kilo/fast", tier: 3 })]],
      [105, [modelRow({ id: 22, providerId: 105, modelId: "groq/fast", tier: 2 }), modelRow({ id: 23, providerId: 105, modelId: "groq/preferred", tier: 1 })]],
    ]));
    conn.getDbImpl = () => fakeDb(rows);

    const cands = await buildCandidates({ vision: false, mode: "instant", onlyFree: true, preferredModelId: "groq/preferred" });
    const ids = cands.map((c) => `${c.provider.slug}/${c.model.modelId}`);
    // hoisted to the front of the GROQ group, but kilo keeps the overall lead
    expect(ids[0]).toBe("kilocode/kilo/fast");
    expect(ids.indexOf("groq/groq/preferred")).toBe(1); // front of its OWN provider group
    expect(ids.indexOf("groq/groq/fast")).toBe(2);
  });

  it("exclude set and keyless/disabled providers are dropped", async () => {
    const p1 = providerRow({ id: 106, slug: "kilocode", priority: 1 });
    const p2 = providerRow({ id: 107, slug: "groq", priority: 2, apiKey: "" });
    const p3 = providerRow({ id: 108, slug: "bynara", priority: 3, enabled: false });
    const rows = seedPool([p1, p2, p3], new Map([
      [106, [modelRow({ id: 31, providerId: 106, modelId: "a/1" })]],
      [107, [modelRow({ id: 32, providerId: 107, modelId: "b/1" })]],
      [108, [modelRow({ id: 33, providerId: 108, modelId: "c/1" })]],
    ]));
    conn.getDbImpl = () => fakeDb(rows);

    const cands = await buildCandidates({ vision: false, mode: "thinking", onlyFree: true, exclude: new Set(["106:a/1"]) });
    expect(cands).toHaveLength(0);
  });
});

// ════════════════════════════════════════════════════════════════════════
// routeChatCompletion — failover walk + error classification
// ════════════════════════════════════════════════════════════════════════

describe("routeChatCompletion", () => {
  it("serves from the first healthy candidate and reports the routed model key", async () => {
    const p = providerRow({ id: 201, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[201, [modelRow({ id: 41, providerId: 201, modelId: "big/ultra" })]]])));
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ choices: [{ message: { content: "الجواب النهائي." }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 9 } }));

    const out = await routeChatCompletion({ messages: [{ role: "user", content: "سؤال" }], systemPrompt: "SYS", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    expect(out.ok && out.result.reply).toBe("الجواب النهائي.");
    expect(out.ok && out.result.model).toBe("kilocode/big/ultra");
    expect(out.ok && out.result.aiModelId).toBe(41);
    // the platform body reached the upstream with the system prompt prepended
    const [url, init] = dispatch.fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://upstream.invalid/api/v1/chat/completions");
    const body = JSON.parse(String(init.body)) as { messages: unknown[]; max_tokens: number };
    expect(body.messages[0]).toEqual({ role: "system", content: "SYS" });
    expect(body.max_tokens).toBe(1000);
  });

  it("classifies HTTP 401 as an auth failure and cools the WHOLE provider down for the next walk", async () => {
    const p = providerRow({ id: 202, slug: "bynara" });
    const rows = seedPool([p], new Map([[202, [modelRow({ id: 42, providerId: 202, modelId: "glm/x" })]]]));
    conn.getDbImpl = () => fakeDb(rows);

    dispatch.fetchImpl.mockResolvedValue(jsonRes({ error: { message: "bad key" } }, 401));
    const first = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(first.ok).toBe(false);

    // second walk: provider is cooling → no candidates → still ok:false WITHOUT any fetch
    const fetchCallsBefore = dispatch.fetchImpl.mock.calls.length;
    const second = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(second.ok).toBe(false);
    expect(dispatch.fetchImpl.mock.calls).toHaveLength(fetchCallsBefore);
  });

  it("classifies 429 as rate_limited and 404 as a dead model (model-scoped cooldowns)", async () => {
    const p = providerRow({ id: 203, slug: "openrouter" });
    const rows = seedPool([p], new Map([[203, [
      modelRow({ id: 43, providerId: 203, modelId: "or/429", tier: 1 }),
      modelRow({ id: 44, providerId: 203, modelId: "or/404", tier: 2 }),
    ]]]));
    conn.getDbImpl = () => fakeDb(rows);
    dispatch.fetchImpl
      .mockResolvedValueOnce(jsonRes({ error: { message: "rate limited" } }, 429))
      .mockResolvedValueOnce(jsonRes({ error: { message: "no such model" } }, 404));

    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(false);
    expect(dispatch.fetchImpl).toHaveBeenCalledTimes(2);
    const health = await getRouterHealthSnapshot();
    expect(health.events.some((e) => e.kind === "rate_limited")).toBe(true);
    expect(health.events.some((e) => e.kind === "dead_model")).toBe(true);
  });

  it("returns ok:false when the dynamic pool cannot load (DB unavailable) — legacy cascade contract", async () => {
    conn.getDbImpl = () => {
      throw new Error("db down");
    };
    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(false);
    expect(dispatch.fetchImpl).not.toHaveBeenCalled();
  });

  it("stops before the first attempt when the global budget is already spent", async () => {
    const p = providerRow({ id: 204, slug: "groq" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[204, [modelRow({ id: 45, providerId: 204, modelId: "g/1" })]]])));
    const out = await routeChatCompletion({
      messages: [{ role: "user", content: "س" }],
      systemPrompt: "S",
      mode: "thinking",
      vision: false,
      gen: { ...GEN, globalBudgetMs: -1 },
    });
    expect(out.ok).toBe(false);
    expect(dispatch.fetchImpl).not.toHaveBeenCalled();
  });

  it("stops the walk when the caller aborts", async () => {
    const p = providerRow({ id: 205, slug: "groq" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[205, [modelRow({ id: 46, providerId: 205, modelId: "g/1" })]]])));
    const ctrl = new AbortController();
    ctrl.abort();
    const out = await routeChatCompletion({
      messages: [{ role: "user", content: "س" }],
      systemPrompt: "S",
      mode: "thinking",
      vision: false,
      gen: GEN,
      abortSignal: ctrl.signal,
    });
    expect(out.ok).toBe(false);
    expect(dispatch.fetchImpl).not.toHaveBeenCalled();
  });

  it("treats an upstream error body as a failure (walk continues, ok:false at the end)", async () => {
    const p = providerRow({ id: 206, slug: "groq" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[206, [modelRow({ id: 47, providerId: 206, modelId: "g/1" })]]])));
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ error: "upstream exploded" }, 200));
    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(false);
  });

  it("serves the reasoning-token fallback when the vision READ pass opts in and content is null", async () => {
    const p = providerRow({ id: 207, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[207, [modelRow({ id: 48, providerId: 207, modelId: "vl/super" })]]])));
    dispatch.fetchImpl.mockResolvedValue(jsonRes({
      choices: [{ message: { content: null, reasoning: "القاطع الرئيسي في الصورة مفتوح على الفصل الأول والقيم تظهر." }, finish_reason: "length" }],
    }));
    const out = await routeChatCompletion({
      messages: [{ role: "user", content: "صورة" }],
      systemPrompt: "S",
      mode: "thinking",
      vision: false,
      gen: GEN,
      allowReasoningText: true,
    });
    expect(out.ok).toBe(true);
    expect(out.ok && out.result.reply).toContain("القاطع الرئيسي");
  });

  it("rejects a short reasoning blob (<20 chars) as empty — chat lanes never serve it", async () => {
    const p = providerRow({ id: 208, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[208, [modelRow({ id: 49, providerId: 208, modelId: "vl/super" })]]])));
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ choices: [{ message: { content: null, reasoning: "قصير" } }] }));
    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN, allowReasoningText: true });
    expect(out.ok).toBe(false);
  });

  it("length-cut finish with no rescue candidate available ships the trimmed partial unchanged", async () => {
    const p = providerRow({ id: 209, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[209, [modelRow({ id: 50, providerId: 209, modelId: "big/one" })]]])));
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ choices: [{ message: { content: "جواب مقطوع في المنتصف بدون نهاية" }, finish_reason: "length" }] }));
    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    expect(out.ok && out.result.reply).toBe("جواب مقطوع في المنتصف بدون نهاية"); // rescue walk found no candidate (only model excluded) → unchanged
    expect(dispatch.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("length-cut finish is repaired by a one-shot continuation on the next candidate", async () => {
    const p = providerRow({ id: 210, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[210, [
      modelRow({ id: 51, providerId: 210, modelId: "big/one", tier: 1 }),
      modelRow({ id: 52, providerId: 210, modelId: "big/two", tier: 2 }),
    ]]])));
    dispatch.fetchImpl
      .mockResolvedValueOnce(jsonRes({ choices: [{ message: { content: "الجزء الأول انتهى." }, finish_reason: "length" }] }))
      .mockResolvedValueOnce(jsonRes({ choices: [{ message: { content: "الجزء الثاني اكتمل." }, finish_reason: "stop" }] }));
    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    expect(out.ok && out.result.reply).toBe("الجزء الأول انتهى. الجزء الثاني اكتمل.");
    // rescue walk passes the continuation instruction + assistant prefill
    const rescueBody = JSON.parse(String((dispatch.fetchImpl.mock.calls[1] as [string, RequestInit])[1].body)) as { messages: { role: string; content: string }[] };
    expect(rescueBody.messages.some((m) => m.role === "assistant")).toBe(true);
    expect(rescueBody.messages.some((m) => m.content === continuationInstruction(undefined))).toBe(true);
  });

  it("web-search 402 on OpenRouter disables the plugin and retries the SAME candidate once without it", async () => {
    const p = providerRow({ id: 211, slug: "openrouter" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[211, [modelRow({ id: 53, providerId: 211, modelId: "or/free" })]]])));
    dispatch.fetchImpl
      .mockResolvedValueOnce(jsonRes({ error: { message: "no credits for plugin" } }, 402))
      .mockResolvedValueOnce(jsonRes({ choices: [{ message: { content: "جواب مبني على مستندات." }, finish_reason: "stop" }] }));

    const out = await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN, webSearch: true });
    expect(out.ok).toBe(true);
    expect(dispatch.fetchImpl).toHaveBeenCalledTimes(2);
    expect(isWebPluginDisabled()).toBe(true);
    const body1 = JSON.parse(String((dispatch.fetchImpl.mock.calls[0] as [string, RequestInit])[1].body)) as { plugins?: unknown };
    const body2 = JSON.parse(String((dispatch.fetchImpl.mock.calls[1] as [string, RequestInit])[1].body)) as { plugins?: unknown };
    expect(body1.plugins).toEqual([{ id: "web", max_results: 3 }]);
    expect(body2.plugins).toBeUndefined();
    disableWebPluginFor(0);
  });

  it("attemptUpstream surfaces a fetch rejection as a generic fail (network normalization)", async () => {
    const p = providerRow({ id: 212, slug: "groq" });
    const model = modelRow({ id: 54, providerId: 212, modelId: "g/1" });
    dispatch.fetchImpl.mockRejectedValue(new Error("ECONNRESET"));
    const out = await attemptUpstream({ provider: p as AiProvider, model, systemPrompt: "S", messages: [], gen: GEN, stream: false });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.failure.kind).toBe("fail");
      expect(out.failure.detail).toContain("ECONNRESET");
    }
  });
});

// ════════════════════════════════════════════════════════════════════════
// routeChatStream — gated streaming + mid-stream repair
// ════════════════════════════════════════════════════════════════════════

describe("routeChatStream", () => {
  it("returns ok:false when no candidate proves liveness (error event inside HTTP 200)", async () => {
    const p = providerRow({ id: 221, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[221, [modelRow({ id: 61, providerId: 221, modelId: "big/one" })]]])));
    dispatch.fetchImpl.mockResolvedValue(sseRes([sse({ error: { message: "capacity exceeded" } }), "data: [DONE]\n\n"]));
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(false);
  });

  it("returns ok:false when the upstream closes before any SSE event", async () => {
    const p = providerRow({ id: 222, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[222, [modelRow({ id: 62, providerId: 222, modelId: "big/one" })]]])));
    dispatch.fetchImpl.mockResolvedValue(new Response("", { status: 200 }));
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(false);
  });

  it("gates the winner on a first content event and streams the normalized protocol", async () => {
    const p = providerRow({ id: 223, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[223, [modelRow({ id: 63, providerId: 223, modelId: "big/one" })]]])));
    dispatch.fetchImpl.mockResolvedValue(sseRes([
      sse({ choices: [{ delta: { content: "بداية الجواب" } }] }),
      sse({ choices: [{ delta: { content: " البداية." } }] }),
      sse({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ]));
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    expect(out.ok && out.result.model).toBe("kilocode/big/one");
    const lines = await readSseText(out.ok ? out.result.stream : new ReadableStream<Uint8Array>());
    const texts = lines.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)).text as string);
    expect(texts.join("")).toBe("بداية الجواب البداية.");
    expect(lines[lines.length - 1]).toBe("data: [DONE]");
    // no spurious length-finish event on a clean stop
    expect(lines.some((l) => l.includes('"finish"'))).toBe(false);
  });

  it("carries the length finish marker to the endpoint seam", async () => {
    const p = providerRow({ id: 224, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[224, [modelRow({ id: 64, providerId: 224, modelId: "big/one" })]]])));
    dispatch.fetchImpl.mockResolvedValue(sseRes([
      sse({ choices: [{ delta: { content: "جواب مقطوع" } }] }),
      sse({ choices: [{ delta: {}, finish_reason: "length" }] }),
      "data: [DONE]\n\n",
    ]));
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    const lines = await readSseText(out.ok ? out.result.stream : new ReadableStream<Uint8Array>());
    expect(lines.some((l) => l === 'data: {"finish":"length"}')).toBe(true);
    expect(lines[lines.length - 1]).toBe("data: [DONE]");
  });

  it("repairs a mid-stream death with a LIVE streaming continuation on the next candidate", async () => {
    const p = providerRow({ id: 225, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[225, [
      modelRow({ id: 65, providerId: 225, modelId: "big/dies", tier: 1 }),
      modelRow({ id: 66, providerId: 225, modelId: "big/rescues", tier: 2 }),
    ]]])));
    const partial = "سأشرح لك خطوة بخطوة كيف تقوم بإجراء حسابات الممانعة وتوزيع الأحمال على القواطع";
    dispatch.fetchImpl
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: partial } }] }), ""])) // winner dies without finish/[DONE]
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: " ثم تُطبق المعاملات." } }] }), sse({ choices: [{ delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]));
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    const lines = await readSseText(out.ok ? out.result.stream : new ReadableStream<Uint8Array>());
    const texts = lines.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)).text as string).join("");
    expect(texts).toContain(partial);
    expect(texts).toContain("ثم تُطبق المعاملات.");
    expect(lines[lines.length - 1]).toBe("data: [DONE]");
  });

  it("detects a degenerate streaming rescue (answer restarted from the top) and falls back to the non-streaming rescue", async () => {
    const p = providerRow({ id: 226, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[226, [
      modelRow({ id: 67, providerId: 226, modelId: "big/dies", tier: 1 }),
      modelRow({ id: 68, providerId: 226, modelId: "big/repeats", tier: 2 }),
    ]]])));
    const partial = "سأشرح لك خطوة بخطوة كيف تقوم بإجراء حسابات الممانعة وتوزيع الأحمال على القواطع الكهربائية بدقة";
    dispatch.fetchImpl
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: partial } }] }), ""])) // winner dies
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: `${partial} + تكرار من البداية` } }] }), "data: [DONE]\n\n"])) // degenerate restart
      .mockResolvedValueOnce(jsonRes({ choices: [{ message: { content: "بقية الشرح من نقطة التوقف." }, finish_reason: "stop" }] })); // non-stream rescue
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    const lines = await readSseText(out.ok ? out.result.stream : new ReadableStream<Uint8Array>());
    const texts = lines.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)).text as string).join("");
    expect(texts).toContain("بقية الشرح من نقطة التوقف.");
    // the restarted answer must NOT be duplicated
    expect(texts.split(partial).length - 1).toBe(1);
  });

  it("a reasoning-only winner (no content) counts as premature death and repairs", async () => {
    const p = providerRow({ id: 227, slug: "kilocode" });
    conn.getDbImpl = () => fakeDb(seedPool([p], new Map([[227, [
      modelRow({ id: 69, providerId: 227, modelId: "reasoner/one", tier: 1 }),
      modelRow({ id: 70, providerId: 227, modelId: "reasoner/two", tier: 2 }),
    ]]])));
    dispatch.fetchImpl
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { reasoning_content: "أفكر..." } }] }), ""])) // liveness via reasoning, then dies
      .mockResolvedValueOnce(sseRes([sse({ choices: [{ delta: { content: "الجواب المُصلَح." } }] }), sse({ choices: [{ delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]));
    const out = await routeChatStream({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });
    expect(out.ok).toBe(true);
    const lines = await readSseText(out.ok ? out.result.stream : new ReadableStream<Uint8Array>());
    const texts = lines.filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)).text as string).join("");
    expect(texts).toContain("الجواب المُصلَح.");
  });
});

// ════════════════════════════════════════════════════════════════════════
// discovery failure branches + admin helpers
// ════════════════════════════════════════════════════════════════════════

describe("discoverProviderModels — failure branches", () => {
  it("blocks non-public baseUrls before any request leaves the process", async () => {
    const out = await discoverProviderModels({ id: 231, slug: "evil", baseUrl: "http://localhost:8080/v1", apiKey: "k" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("blocked non-public provider baseUrl");
    expect(dispatch.fetchImpl).not.toHaveBeenCalled();
  });

  it("maps 401/403 to the Arabic key-rejected error and mirrors the dead status", async () => {
    const calls = { inserts: [], updates: [] };
    conn.getDbImpl = () => fakeDb(new Map(), calls);
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ error: "unauthorized" }, 401));
    const out = await discoverProviderModels({ id: 232, slug: "bynara", baseUrl: "https://router.bynara.example/v1", apiKey: "k" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("مفتاح API مرفوض");
    expect(calls.updates.length).toBeGreaterThan(0);
  });

  it("maps a non-OK status to an HTTP error message", async () => {
    conn.getDbImpl = () => fakeDb(new Map());
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ error: "boom" }, 500));
    const out = await discoverProviderModels({ id: 233, slug: "groq", baseUrl: "https://api.groq.example/v1", apiKey: "k" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("HTTP 500");
  });

  it("degrades when the /models payload carries no list", async () => {
    conn.getDbImpl = () => fakeDb(new Map());
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ object: "list", data: "not-an-array" }));
    const out = await discoverProviderModels({ id: 234, slug: "groq", baseUrl: "https://api.groq.example/v1", apiKey: "k" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("بلا قائمة نماذج");
  });

  it("reports DB unavailability without throwing", async () => {
    conn.getDbImpl = () => {
      throw new Error("pool closed");
    };
    const out = await discoverProviderModels({ id: 235, slug: "groq", baseUrl: "https://api.groq.example/v1", apiKey: "k" });
    expect(out.ok).toBe(false);
    expect(out.error).toBe("pool closed");
  });

  it("inserts newly discovered models and refreshes the live registry", async () => {
    const calls = { inserts: [], updates: [] };
    const rows = new Map<unknown, unknown[][]>();
    rows.set(aiModels, [[]]); // no existing rows → insert branch
    conn.getDbImpl = () => fakeDb(rows, calls);
    dispatch.fetchImpl.mockResolvedValue(jsonRes({
      data: [
        { id: "vendor/vision-model", architecture: { output_modalities: ["text"] }, vision: true, context_length: 131072 },
        { id: "vendor/chat:free", architecture: { output_modalities: ["text"] }, pricing: { prompt: 0, completion: 0 } },
        { id: "whisper-large", architecture: { output_modalities: ["text"] } },
      ],
    }));
    const out = await discoverProviderModels({ id: 236, slug: "kilocode", baseUrl: "https://ai-gateway.kilo.example/api/v1", apiKey: "k" });
    expect(out.ok).toBe(true);
    expect(out.chat).toBe(3); // "chat" counts every listed entry processed
    expect(out.vision).toBe(1);
    expect(out.free).toBe(3); // rows without pricing are free by default
    expect(calls.inserts).toHaveLength(3);
    // whisper never became a chat model even though it was listed + stored
    const whisperInsert = calls.inserts.find((i) => (i as { values: { modelId: string } }).values.modelId === "whisper-large");
    expect((whisperInsert as unknown as { values: { supportsChat: boolean } }).values.supportsChat).toBe(false);
    expect(isChatLaneModel("vendor/chat:free")).toBe(true);
  });

  it("discoverAllProviders swallows DB failures (boot-safe)", async () => {
    conn.getDbImpl = () => {
      throw new Error("pool closed");
    };
    await expect(discoverAllProviders()).resolves.toBeUndefined();
  });
});

describe("testProvider — admin connectivity probe", () => {
  it("returns the Arabic no-models error when the provider has no discovered rows", async () => {
    conn.getDbImpl = () => fakeDb(new Map([[aiModels, [[]]]]));
    const out = await testProvider(providerRow({ id: 241, slug: "groq" }));
    expect(out.ok).toBe(false);
    expect(out.error).toContain("لا توجد نماذج مكتشفة");
  });

  it("serves ok with the answering model and never moves lastWorking (probe contract)", async () => {
    // two queue entries: the pre-probe snapshot consumes the first (empty) one
    const rows = new Map<unknown, unknown[][]>();
    rows.set(aiModels, [[], [modelRow({ id: 71, providerId: 242, modelId: "probe/model" })]]);
    conn.getDbImpl = () => fakeDb(rows);
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
    const pinBefore = (await getRouterHealthSnapshot()).lastWorking.thinking;
    const out = await testProvider(providerRow({ id: 242, slug: "groq" }));
    expect(out.ok).toBe(true);
    expect(out.model).toBe("probe/model");
    expect(out.latencyMs).toBeGreaterThanOrEqual(0);
    // probe:true — the routing pin must be untouched by the connectivity test
    const pinAfter = (await getRouterHealthSnapshot()).lastWorking.thinking;
    expect(pinAfter).toBe(pinBefore);
  });

  it("reports failure after every attempt dies", async () => {
    const rows = new Map<unknown, unknown[][]>();
    rows.set(aiModels, [[modelRow({ id: 72, providerId: 243, modelId: "probe/model" })]]);
    conn.getDbImpl = () => fakeDb(rows);
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ error: "nope" }, 500));
    const out = await testProvider(providerRow({ id: 243, slug: "groq" }));
    expect(out.ok).toBe(false);
    expect(out.error).toContain("فشلت كل محاولات الاختبار");
  });
});

describe("getRouterHealthSnapshot", () => {
  it("mirrors the pool, the events ledger and the breaker flags", async () => {
    const p = providerRow({ id: 251, slug: "kilocode", status: "healthy" });
    const rows = seedPool([p], new Map([[251, [
      modelRow({ id: 81, providerId: 251, modelId: "a/1" }),
      modelRow({ id: 82, providerId: 251, modelId: "a/2", enabled: false }),
    ]]]));
    conn.getDbImpl = () => fakeDb(rows);
    dispatch.fetchImpl.mockResolvedValue(jsonRes({ choices: [{ message: { content: "تم." }, finish_reason: "stop" }] }));
    await routeChatCompletion({ messages: [{ role: "user", content: "س" }], systemPrompt: "S", mode: "thinking", vision: false, gen: GEN });

    const snap = await getRouterHealthSnapshot();
    expect(snap.providers).toHaveLength(1);
    expect(snap.providers[0]).toMatchObject({ slug: "kilocode", models: 2, enabledModels: 1, dailyLimited: false });
    expect(snap.poolSize).toBe(2);
    expect(snap.events[0]).toMatchObject({ provider: "kilocode", kind: "success" });
    expect(snap.lastWorking.thinking).toBe("251:a/1");
    expect(snap.openRouterDailyLimited).toBe(false);
  });
});
