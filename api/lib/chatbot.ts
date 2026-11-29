/**
 * GENIUS CHATBOT — FREE-provider cascade, mode-aware routing
 *
 * Strategy (Modal removed 2026-10: service permanently 503 — replaced by
 * a fully-free cascade over NVIDIA + OpenRouter + Groq):
 *   1. NVIDIA     — minimaxai/minimax-m3 (230B MoE reasoning, strongest free)
 *   2. OpenRouter — 22 free models, tier 1 (strongest) → tier 2, with
 *                   last-working-model shortcut and 3-strike model skipping
 *   3. Groq       — llama-3.3-70b → qwen3-32b → llama-4-scout → llama-3.1-8b
 *                   (ultra-fast, absorbs OpenRouter free-tier rate limits)
 *   4. SAFETY NET: full OpenRouter sweep ignoring per-model fail counters —
 *                   guarantees the user ALWAYS gets a reply if ANY model works.
 *
 * MODES (thinking | instant) are now genuinely different:
 *   thinking → DEEP prompt + temp 0.3 + 4096 tokens + strongest-first routing
 *              (NVIDIA → OpenRouter tier-1 → Groq)
 *   instant  → CONCISE prompt + temp 0.7 + 1024 tokens + fastest-first routing
 *              (Groq → OpenRouter preferred-fast model → NVIDIA) + short
 *              fail-fast timeouts. The modes never collapse onto the same
 *              model: instant skips thinking's last-working-model shortcut.
 *   Tuning table: MODE_TUNING in chatbot-prompts.ts.
 *
 * The user never sees which provider answered, never sees any error, and never
 * sees internal reasoning. If all tiers fail, a friendly error is shown.
 *
 * ARCHITECTURE:
 *   chatbot.ts        — Config, health tracking, non-streaming provider functions, getChatResponse
 *   chatbot-stream.ts — SSE streaming for all providers, getStreamResponse, pickWorkingModel
 *   chatbot-prompts.ts — System prompt builder (getSystemPrompt) + MODE_TUNING
 *   chatbot-skills.ts — Skill blocks (source-routing, PF/SKM/PVSyst cores, mentor, platform facts)
 *   course-catalog.ts — Real course data for prompt injection (getCourseCatalogText)
 */

import { env } from "../lib/env";
import { withCallerAbort } from "./abort-utils.js";
import { disableWebPluginFor, isChatLaneModel, isDiscoveredModelId, isOpenRouterDailyLimited, isWebPluginDisabled, noteOpenRouterDailyLimit, routeChatCompletion, WEB_PLUGIN_BODY } from "./ai-router.js";
import { type ByokConfig, tryByokChat } from "./chatbot-byok.js";
import { buildCablesContextBlock, enforceCablesCitations, hasCablesIntent } from "./chatbot-cables.js";
import { webIntentFromMessages } from "./chatbot-intent.js";
import { type ChatbotMode, getSystemPrompt, MODE_TUNING, type ModeTuning } from "./chatbot-prompts.js";
import { buildRefsContextBlock, enforceRefsCitations, hasRefsIntent, routeRefsQuery } from "./chatbot-refs.js";
import { buildSaadatContextBlock, enforcePinnedCitation } from "./chatbot-saadat.js";
import type { ParsedScreenContext } from "./chatbot-screen.js";
import { extractRoutingSignal } from "./chatbot-skillnet.js";
import { buildAugmentedTextMessages, buildVisionFailureMessages, readImageViaVisionModels } from "./chatbot-vision.js";
import { logger } from "./logger.js";
import { stripThinkBlocks } from "./think-filter.js";
import { reportTokenUsage } from "./token-usage.js";

// ════════════════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════════════════

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * ✅ ROOT-CURE (2026-11-13, socket pressure during provider storms): error
 * responses whose bodies are never consumed pin the undici socket until GC.
 * Cancel the body (fire-and-forget, no unhandled rejection) on every error
 * path that does not read it.
 */
function discardBody(response: Response): void {
  try { void response.body?.cancel().catch(() => { /* already dead */ }); } catch { /* no body */ }
}

// ── Multimodal content types (OpenAI-compatible vision format) ──
// A message's content is a plain string OR an array of typed parts. Only the
// LAST user message of a request may carry image parts (the router flattens
// everything else to text), and when it does the request is routed ONLY to
// vision-capable models.
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatApiMessage {
  role: string;
  content: string | ContentPart[];
}

// ════════════════════════════════════════════════════════════════════════
// PROVIDER CONFIG
// ════════════════════════════════════════════════════════════════════════

// ── TIER 1: NVIDIA (MiniMax-M3) — Primary (free) ──────────────────────
export const NVIDIA_API_KEY =
  env.NVIDIA_API_KEY || process.env.NVIDIA_API_KEY || "";
export const NVIDIA_ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions";
// ✅ ROOT-CURE (2026-11-26, owner report "الشات بوت يرجع 503 — كل المزودات فشلت"):
// the legacy lane dialed ONE hardcoded id (minimaxai/minimax-m3) whose catalog
// entry has drifted — every attempt failed `!response.ok` SILENTLY (non-401
// failures had no log line), drove nvidiaConsecFails past
// MAX_CONSEC_NVIDIA_FAILS and left the whole NVIDIA tier rotating through
// 2-minute cooldowns with ZERO log evidence. The lane now walks a small
// cascade of LIVE catalog ids — headlined by nvidia/nemotron-3-ultra-550b-a55b,
// proven serving in production (2026-11-26T14:25:21Z, attempt 2, 11.5s) —
// gated by the live discovery registry exactly like the Groq lane, so catalog
// rotation SKIPS dead ids instead of burning silent failures.
export const NVIDIA_MODELS: string[] = [
  "nvidia/nemotron-3-ultra-550b-a55b",             // proven live in prod 2026-11-26 (11.5s reply)
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", // live catalog (dynamic-router evidence, never 410)
  "openai/gpt-oss-120b",                           // NVIDIA-hosted GPT-OSS 120B reasoning
  "minimaxai/minimax-m3",                          // legacy id — kept LAST; discovery prunes when dead
];
/** Streaming lane's TIER-1 headline id — first id of the live cascade. */
export const NVIDIA_MODEL = NVIDIA_MODELS[0];

// ── TIER 2: Groq — Tertiary (free ultra-fast models) ──────────────────
// Order matters for BOTH lanes: instant starts at index 0 (Groq is its FIRST
// provider — a fast non-reasoning model keeps the 10-15s budgets safe), and
// thinking lands here as its LAST tier (reasoning-strong ids upgrade quality
// when the first candidates fail). The <think> filter guarantees reasoning
// models never leak their chains of thought.
export const GROQ_API_KEY =
  env.GROQ_API_KEY || process.env.GROQ_API_KEY || "";
export const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
// ✅ CATALOG REFRESH (2026-11-26, live console.groq.com/docs/models): the old
// static list carried ids Groq has since DEPRECATED (qwen/qwen3-32b and
// meta-llama/llama-4-scout per the 2026-06-17 deprecation email) or superseded
// (kimi-k2-instruct → -0905; qwen3.6-27b → 3.8) — every sweep burned silent
// fast 404/410 failures before reaching a live id. Now the sweep leads with
// Groq's CURRENT production models; discovery gating prunes any future drift.
export const GROQ_MODELS = [
  "openai/gpt-oss-120b",                        // 120B reasoning — thinking-grade quality on Groq (production)
  "llama-3.3-70b-versatile",                    // fast, best all-round quality — safe for instant's short budgets (production)
  "openai/gpt-oss-20b",                         // 20B fast reasoning (production)
  "moonshotai/kimi-k2-instruct-0905",           // very strong instruct MoE (live catalog)
  "qwen/qwen3.8-27b",                           // newest Qwen generation (preview)
  "llama-3.1-8b-instant",                       // fastest safety net (production)
];

/**
 * Groq ids worth dialing — static list filtered by the LIVE discovery
 * registry (2026-10-23: Groq 404s six of seven static ids after a catalog
 * rotation; the registry keeps the sweep on models that actually exist).
 */
export function liveGroqModels(): string[] {
  return GROQ_MODELS.filter((id) => isDiscoveredModelId("groq", id));
}

// ── VISION MODELS — image understanding (forced routing for image requests) ──
// When the last user message carries an image, ONLY these models may serve it.
// Text-only models (NVIDIA MiniMax-M3 and most OpenRouter ids) are EXCLUDED:
// they would either reject the image parts or hallucinate around them.
export const GROQ_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct"; // multimodal Llama 4 Scout
export const OPENROUTER_VISION_MODELS = [
  "nvidia/nemotron-3.5-super-vl:free",                       // VL = vision-language (1M ctx, free)
  "google/gemma-4-31b-it:free",                              // multimodal Gemma (vision input)
  "thinkingmachines/inkling:free",                           // vision + reasoning (1M ctx)
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",      // omni (vision input)
];

// ── TIER 1.5: OpenRouter — Secondary (22-model free cascade) ───────────
// Support both CHATBOT_API_KEY (from .env template) and OPENROUTER_API_KEY (legacy)
export const OPENROUTER_API_KEY =
  env.OPENROUTER_API_KEY || process.env.CHATBOT_API_KEY || "";

// ════════════════════════════════════════════════════════════════════════
// HEALTH TRACKING — remember which provider works to optimize routing
// ════════════════════════════════════════════════════════════════════════

// ── Shared mutable health state ──
// ESM rule: imported bindings are read-only. Reassignment of scalars
// (e.g. chatHealth.groqConsecFails++) from another module throws TypeError. We use a
// single exported OBJECT whose properties are freely mutable from any importer — the
// standard ESM pattern.
export const chatHealth = {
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
  // Per-mode last-working OpenRouter model — prevents cross-mode collapse:
  // instant must never inherit thinking's tier-1 model and vice versa.
  lastWorkingByMode: {
    thinking: { model: "", time: 0 },
    instant: { model: "", time: 0 },
  } as Record<"thinking" | "instant", { model: string; time: number }>,
  modelFailResetTime: 0,
};

// These are const objects — mutating their properties IS legal in ESM
export const modelSuccessCount: Record<string, number> = {};
export const modelFailCount: Record<string, number> = {};

export const GROQ_COOLDOWN_MS = 2 * 60_000;
export const MAX_CONSEC_GROQ_FAILS = 5;
export const NVIDIA_COOLDOWN_MS = 2 * 60_000;
export const MAX_CONSEC_NVIDIA_FAILS = 5;

// ════════════════════════════════════════════════════════════════════════
// OPENROUTER MODEL POOL — 22 free models, strongest -> weakest
// ════════════════════════════════════════════════════════════════════════

export const AI_MODELS = [
  // tier 1: strongest free reasoning models first (verified live 2026-10-21)
  { id: "nvidia/nemotron-3-ultra-550b-a55b:free",           ctx: 1000000, tier: 1 },
  { id: "nvidia/nemotron-3-super-120b-a12b:free",           ctx: 262144,  tier: 1 },
  // gpt-oss-120b: strong-Arabic reasoning MoE — the instant lane's preferred
  // OpenRouter model (must stay in this list for the preferred-branch check;
  // positioned after nemotron-ultra so the thinking lane keeps its head).
  { id: "openai/gpt-oss-120b:free",                         ctx: 262144,  tier: 1 },
  { id: "nvidia/nemotron-3.5-lightning:free",               ctx: 1000000, tier: 1 },
  { id: "google/gemma-4-31b-it:free",                       ctx: 262144,  tier: 1 },
  { id: "thinkingmachines/inkling:free",                    ctx: 1048576, tier: 1 },
  { id: "minimax/minimax-m3.1-flash:free",                  ctx: 1000000, tier: 1 },

  { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", ctx: 256000, tier: 2 },
  { id: "thinkingmachines/inkling-small:free",               ctx: 1048576, tier: 2 },
  { id: "dots-studio/dots-3-note-preview:free",              ctx: 512000,  tier: 2 },
  { id: "xingchen-agi/xing4.0-29b-a4b:free",                 ctx: 262144,  tier: 2 },
  { id: "nvidia/nemotron-3.5-super-vl:free",                 ctx: 1000000, tier: 2 },
  { id: "google/gemma-4-26b-a4b-it:free",                    ctx: 262144,  tier: 2 },
  { id: "poolside/laguna-s-2.1:free",                        ctx: 262144,  tier: 2 },
  { id: "poolside/laguna-xs-2.1:free",                       ctx: 262144,  tier: 2 },
  { id: "cohere/north-mini-code:free",                       ctx: 256000,  tier: 2 },
  { id: "liquid/lfm-2.5-2.6b:free",                          ctx: 65536,   tier: 2 },
];

// ════════════════════════════════════════════════════════════════════════
// GROQ (TIER 3) — non-streaming
// ════════════════════════════════════════════════════════════════════════

export function validateGroqKey(): boolean {
  if (!GROQ_API_KEY) {
    chatHealth.groqKeyValid = false;
    return false;
  }
  chatHealth.groqKeyValid = true;
  logger.info("[Chatbot/Groq] API key configured.");
  return true;
}

export function groqIsAvailable(): boolean {
  if (!GROQ_API_KEY) return false;
  if (chatHealth.groqKeyValid === false) return false;
  if (chatHealth.groqConsecFails >= MAX_CONSEC_GROQ_FAILS) {
    if (chatHealth.groqLastFailTime && Date.now() - chatHealth.groqLastFailTime < GROQ_COOLDOWN_MS) {
      return false;
    }
  }
  return true;
}

export async function tryGroq(
  messages: ChatApiMessage[],
  systemPrompt: string,
  modelId: string,
  timeoutMs: number,
  tuning: ModeTuning = MODE_TUNING.thinking,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const controller = new AbortController();
    timeoutId = setTimeout(() => { controller.abort(); }, timeoutMs);

    const response = await fetch(GROQ_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      // ✅ Review fix: caller abort cancels the in-flight Groq fetch.
      signal: withCallerAbort(abortSignal, controller.signal),
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: "system", content: systemPrompt },
          ...messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        temperature: tuning.temperature,
        max_tokens: tuning.maxTokens,
      }),
    });

    if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }

    if (response.status === 401 || response.status === 403) {
      chatHealth.groqKeyValid = false;
      chatHealth.groqConsecFails++;
      chatHealth.groqLastFailTime = Date.now();
      logger.error("[Chatbot/Groq] request rejected", { status: response.status });
      discardBody(response);
      return null;
    }

    if (!response.ok) {
      chatHealth.groqConsecFails++;
      chatHealth.groqLastFailTime = Date.now();
      // ✅ ROOT-CURE (2026-11-26): same no-silent-failure contract as the
      // NVIDIA lane — the status + provider snippet land in the logs so a
      // catalog drift (404/410) or a quota wall (429) is diagnosable the
      // moment it happens instead of hiding behind a bare null.
      const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 180);
      logger.warn("[Chatbot/Groq] request failed (non-auth)", { status: response.status, model: modelId, detail });
      return null;
    }

    const data = await response.json() as {
      error?: unknown;
      choices?: { message?: { content?: string | null } }[];
      usage?: unknown;
    };

    if (data.error) {
      chatHealth.groqConsecFails++;
      chatHealth.groqLastFailTime = Date.now();
      logger.warn("[Chatbot/Groq] provider error envelope", { model: modelId, error: JSON.stringify(data.error).slice(0, 180) });
      return null;
    }

    // ✅ TOKEN OPTIMIZATION (v3.6.0): every billed call is now observable.
    reportTokenUsage("groq", modelId, data.usage);

    // stripThinkBlocks: hard guarantee — a model that ignores the prompt
    // guard and emits <think> blocks never leaks reasoning to the user.
    // Empty-after-strip counts as a fail (cascade moves to the next model).
    const reply = stripThinkBlocks(data.choices?.[0]?.message?.content ?? "");

    if (!reply || reply.trim().length === 0) {
      chatHealth.groqConsecFails++;
      chatHealth.groqLastFailTime = Date.now();
      return null;
    }

    chatHealth.groqConsecFails = 0;
    chatHealth.groqLastSuccess = Date.now();
    chatHealth.groqKeyValid = true;
    return { reply: reply.trim(), model: modelId };
  } catch (e) {
    if (timeoutId) clearTimeout(timeoutId);
    chatHealth.groqConsecFails++;
    chatHealth.groqLastFailTime = Date.now();
    logger.warn("[Chatbot/Groq] request failed", { error: String(e) });
    return null;
  }
}

// ════════════════════════════════════════════════════════════════════════
// NVIDIA (MINIMAX-M3) — TIER 1 non-streaming
// ════════════════════════════════════════════════════════════════════════

export function validateNvidiaKey(): boolean {
  if (!NVIDIA_API_KEY) {
    chatHealth.nvidiaKeyValid = false;
    return false;
  }
  chatHealth.nvidiaKeyValid = true;
  logger.info("[Chatbot/NVIDIA] API key configured (will be validated on first request).");
  return true;
}

export function nvidiaIsAvailable(): boolean {
  if (!NVIDIA_API_KEY) return false;
  if (chatHealth.nvidiaKeyValid === false) return false;
  if (chatHealth.nvidiaConsecFails >= MAX_CONSEC_NVIDIA_FAILS) {
    if (chatHealth.nvidiaLastFailTime && Date.now() - chatHealth.nvidiaLastFailTime < NVIDIA_COOLDOWN_MS) {
      return false;
    }
  }
  return true;
}

export async function tryNvidia(
  messages: ChatApiMessage[],
  systemPrompt: string,
  timeoutMs: number,
  tuning: ModeTuning = MODE_TUNING.thinking,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  // ✅ ROOT-CURE (2026-11-26): walk the LIVE cascade instead of one hardcoded
  // id — a dead catalog entry can no longer kill the whole NVIDIA tier
  // silently. Discovery gating skips drifted ids (same contract as the Groq
  // lane); a 401/403 marks the key dead and stops the walk immediately.
  for (const modelId of NVIDIA_MODELS) {
    if (abortSignal?.aborted) return null; // abandoned request never dials the next id
    if (!isDiscoveredModelId("nvidia", modelId)) continue;
    const result = await tryNvidiaModel(messages, systemPrompt, modelId, timeoutMs, tuning, abortSignal);
    if (result) return result;
    if (chatHealth.nvidiaKeyValid === false) return null; // auth rejected — more ids won't help
  }
  return null;
}

async function tryNvidiaModel(
  messages: ChatApiMessage[],
  systemPrompt: string,
  modelId: string,
  timeoutMs: number,
  tuning: ModeTuning = MODE_TUNING.thinking,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const controller = new AbortController();
    timeoutId = setTimeout(() => { controller.abort(); }, timeoutMs);

    const response = await fetch(NVIDIA_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${NVIDIA_API_KEY}`,
        "Content-Type": "application/json",
      },
      // ✅ Review fix: caller abort cancels the in-flight NVIDIA fetch.
      signal: withCallerAbort(abortSignal, controller.signal),
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: "system", content: systemPrompt },
          ...messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        temperature: tuning.temperature,
        max_tokens: tuning.maxTokens,
      }),
    });

    if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }

    if (response.status === 401 || response.status === 403) {
      chatHealth.nvidiaKeyValid = false;
      chatHealth.nvidiaConsecFails++;
      chatHealth.nvidiaLastFailTime = Date.now();
      logger.error("[Chatbot/NVIDIA] request rejected", { status: response.status });
      discardBody(response);
      return null;
    }

    if (!response.ok) {
      chatHealth.nvidiaConsecFails++;
      chatHealth.nvidiaLastFailTime = Date.now();
      // ✅ ROOT-CURE (2026-11-26): non-auth failures are no longer SILENT —
      // a 410/429/500 with zero log evidence is exactly what hid the dead
      // hardcoded id from every diagnostic for weeks. Log status + short
      // provider snippet, then let the cascade try the next live id.
      const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 180);
      logger.warn("[Chatbot/NVIDIA] request failed (non-auth)", { status: response.status, model: modelId, detail });
      return null;
    }

    const data = await response.json() as {
      error?: unknown;
      choices?: { message?: { content?: string | null } }[];
      usage?: unknown;
    };

    if (data.error) {
      chatHealth.nvidiaConsecFails++;
      chatHealth.nvidiaLastFailTime = Date.now();
      logger.warn("[Chatbot/NVIDIA] provider error envelope", { model: modelId, error: JSON.stringify(data.error).slice(0, 180) });
      return null;
    }

    // ✅ TOKEN OPTIMIZATION (v3.6.0): every billed call is now observable.
    reportTokenUsage("nvidia", modelId, data.usage);

    // stripThinkBlocks: see tryGroq — zero visible reasoning, ever.
    const reply = stripThinkBlocks(data.choices?.[0]?.message?.content ?? "");

    if (!reply || reply.trim().length === 0) {
      chatHealth.nvidiaConsecFails++;
      chatHealth.nvidiaLastFailTime = Date.now();
      logger.warn("[Chatbot/NVIDIA] empty reply", { model: modelId });
      return null;
    }

    chatHealth.nvidiaConsecFails = 0;
    chatHealth.nvidiaLastSuccess = Date.now();
    chatHealth.nvidiaKeyValid = true;
    return { reply: reply.trim(), model: modelId };
  } catch (e) {
    if (timeoutId) clearTimeout(timeoutId);
    chatHealth.nvidiaConsecFails++;
    chatHealth.nvidiaLastFailTime = Date.now();
    logger.warn("[Chatbot/NVIDIA] request failed", { model: modelId, error: String(e) });
    return null;
  }
}

export async function nvidiaFallback(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tuning?: ModeTuning,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  // ✅ AUDIT RUN-2 FIX: abandoned requests never dial NVIDIA.
  if (abortSignal?.aborted) return null;
  if (!nvidiaIsAvailable()) return null;
  const t = tuning ?? MODE_TUNING.thinking;
  const result = await tryNvidia(messages, systemPrompt, Math.max(30000, Math.round(t.nvidiaStreamTimeoutMs / 2)), t, abortSignal);
  return result;
}

// ════════════════════════════════════════════════════════════════════════
// INSTANT FAST MODEL LANE — small-active-param MoE models (a3b/a4b), tried
// in order when instant mode lands on OpenRouter. Deliberately disjoint
// from thinking's tier-1 so the modes stay on different models.
// ════════════════════════════════════════════════════════════════════════

export const INSTANT_FAST_MODELS = [
  "openai/gpt-oss-120b:free",                            // MoE ~5B active — strong Arabic (gemma incident replacement)
  "xingchen-agi/xing4.0-29b-a4b:free",                   // MoE A4B (live)
  "minimax/minimax-m3.1-flash:free",                     // flash — built for speed (live)
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",  // MoE A3B — proven live in prod 2026-10-21
  "nvidia/nemotron-3.5-lightning:free",                  // lightning tier — fast (live)
  "thinkingmachines/inkling-small:free",                 // small variant, 1M ctx (live)
  // NOTE: models are verified against OpenRouter's live free catalog; ids
  // that drift away now hard-skip (HTTP 404) without burning sweep budget.
];

// ════════════════════════════════════════════════════════════════════════
// OPENROUTER (TIER 3) — non-streaming
// ════════════════════════════════════════════════════════════════════════

export async function validateOpenRouterKey(): Promise<boolean> {
  if (!OPENROUTER_API_KEY) {
    chatHealth.openrouterKeyValid = false;
    chatHealth.openrouterKeyValidated = true;
    logger.warn("[Chatbot/OpenRouter] No OPENROUTER_API_KEY configured — chatbot falls back to NVIDIA/Groq tiers.");
    return false;
  }
  if (!OPENROUTER_API_KEY.startsWith("sk-or-")) {
    chatHealth.openrouterKeyValid = false;
    chatHealth.openrouterKeyValidated = true;
    logger.error("[Chatbot/OpenRouter] Invalid API key format — must start with 'sk-or-'", { keyPrefix: `${OPENROUTER_API_KEY.substring(0, 6)}...` });
    return false;
  }
  try {
    const resp = await fetch("https://openrouter.ai/api/v1/auth/key", {
      headers: { "Authorization": `Bearer ${OPENROUTER_API_KEY}` },
      signal: AbortSignal.timeout(5000),
    });
    chatHealth.openrouterKeyValid = resp.ok;
    chatHealth.openrouterKeyValidated = true;
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      // Bound the upstream payload before it enters the log stream — never
      // dump an unbounded provider response (PII/secret hygiene).
      logger.error("[Chatbot/OpenRouter] API key validation failed", { error: JSON.stringify(errData).slice(0, 300) });
      logger.error("[Chatbot/OpenRouter] The OPENROUTER_API_KEY in HF Space Secrets is invalid or expired.");
      logger.error("[Chatbot/OpenRouter] Get a new key at https://openrouter.ai/keys and update it in HF Space Settings → Repository secrets.");
    } else {
      logger.info("[Chatbot/OpenRouter] API key validated successfully.");
    }
    return chatHealth.openrouterKeyValid;
  } catch (e) {
    logger.warn("[Chatbot/OpenRouter] Could not validate API key (network error — assuming valid)", { error: String(e) });
    chatHealth.openrouterKeyValid = true;
    chatHealth.openrouterKeyValidated = true;
    return true;
  }
}

// ── OpenRouter single-attempt POST — one fetch with its own abort timer ──
async function postOpenRouter(body: string, timeoutMs: number, abortSignal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    return await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://ahmedelbaz.qzz.io",
        "X-Title": "Elbaz LMS Chatbot",
      },
      // ✅ Review fix: caller abort cancels the in-flight OpenRouter fetch.
      signal: withCallerAbort(abortSignal, controller.signal),
      body,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Non-OK OpenRouter response: sniff an account-level daily-quota 429 for the
 * shared 30-min breaker (the WHOLE legacy sweep is then skipped next round),
 * discard every other unread body (socket hygiene), and count one strike
 * against the model.
 */
async function handleOpenRouterFailure(response: Response, modelId: string): Promise<void> {
  if (response.status === 429) {
    try {
      const body = (await response.text()).slice(0, 2_000);
      if (/free-models-per-(day|month)/i.test(body)) noteOpenRouterDailyLimit();
    } catch { /* body unreadable — normal 429 handling */ }
  } else {
    discardBody(response);
  }
  modelFailCount[modelId] = (modelFailCount[modelId] || 0) + 1;
}

/** Which mode-lane record does this tuning belong to? (undefined → thinking) */
function chatModeKey(tuning: ModeTuning | undefined): "thinking" | "instant" {
  return tuning === MODE_TUNING.instant ? "instant" : "thinking";
}

export async function tryModel(
  modelId: string,
  messages: ChatApiMessage[],
  systemPrompt: string,
  timeoutMs: number,
  tuning: ModeTuning = MODE_TUNING.thinking,
  webSearch = false,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  // Web plugin only on OpenRouter (the only API that understands `plugins`),
  // honoring the shared 10-minute circuit breaker from ai-router.
  const wantsWeb = webSearch && !isWebPluginDisabled();
  const buildBody = (withWeb: boolean) => JSON.stringify({
    model: modelId,
    messages: [
      { role: "system", content: systemPrompt },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ],
    temperature: tuning.temperature,
    max_tokens: tuning.maxTokens,
    ...(withWeb ? { plugins: [WEB_PLUGIN_BODY] } : {}),
  });

  try {
    // Web attempts get a tight budget (search runs before generation — a
    // plugin'd call that cannot start fast is a bad candidate; never let it
    // hold the full tier timeout).
    let response = await postOpenRouter(buildBody(wantsWeb), wantsWeb ? Math.min(timeoutMs, 8_000) : timeoutMs, abortSignal);

    // Same breaker contract as ai-router.attemptUpstream: a 402/400 received
    // WITH the plugin attached is billing/compat, not a model problem —
    // disable the plugin and retry this model once without it.
    if (!response.ok && wantsWeb && (response.status === 402 || response.status === 400)) {
      disableWebPluginFor();
      logger.warn(`[Chatbot/OpenRouter] web plugin rejected (HTTP ${response.status}) — retrying ${modelId} without it`);
      // ✅ ROOT-CURE (2026-11-13): the retry always arms a FRESH full-timeout
      // attempt (postOpenRouter owns one controller+timer per attempt) — the
      // previous code reused the same controller, so the retry could fire
      // with ~0s left and abort instantly, counting as a model failure it
      // never gave a chance.
      response = await postOpenRouter(buildBody(false), timeoutMs, abortSignal);
    }

    if (response.status === 401) {
      logger.error("[Chatbot/OpenRouter] API key returned 401 Unauthorized — key is invalid or expired");
      chatHealth.openrouterKeyValid = false;
      chatHealth.openrouterKeyValidated = true;
      discardBody(response);
      return null;
    }

    if (!response.ok) {
      await handleOpenRouterFailure(response, modelId);
      return null;
    }

    const data = await response.json() as { error?: unknown; choices?: { message?: { content?: string } }[]; usage?: unknown };

    if (data.error) {
      modelFailCount[modelId] = (modelFailCount[modelId] || 0) + 1;
      return null;
    }

    // ✅ TOKEN OPTIMIZATION (v3.6.0): every billed call is now observable.
    reportTokenUsage("openrouter", modelId, data.usage);

    // stripThinkBlocks: see tryGroq — zero visible reasoning, ever.
    const reply = stripThinkBlocks(data.choices?.[0]?.message?.content ?? "");
    if (!reply || reply.trim().length === 0) {
      modelFailCount[modelId] = (modelFailCount[modelId] || 0) + 1;
      return null;
    }

    modelSuccessCount[modelId] = (modelSuccessCount[modelId] || 0) + 1;
    modelFailCount[modelId] = 0;
    chatHealth.lastWorkingModel = modelId;
    chatHealth.lastWorkingTime = Date.now();
    // Record per-mode so the other mode never inherits this model shortcut
    chatHealth.lastWorkingByMode[chatModeKey(tuning)] = { model: modelId, time: Date.now() };

    return { reply: reply.trim(), model: modelId };
  } catch {
    modelFailCount[modelId] = (modelFailCount[modelId] || 0) + 1;
    return null;
  }
}

export async function tryLastWorkingModel(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tierTimeouts: Record<number, number>,
  tuning?: ModeTuning,
  webSearch = false,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  // Mode-scoped shortcut: each mode only reuses a model that THIS mode
  // previously succeeded with — no cross-mode inheritance in either direction.
  const entry = chatHealth.lastWorkingByMode[chatModeKey(tuning)];
  if (!entry?.model) return null;
  if ((Date.now() - entry.time) >= 300000) return null;
  if ((modelFailCount[entry.model] || 0) >= 3) return null;
  // Chat-lane gate — a below-bar specialist must never be re-picked because
  // it happened to be the last model that returned HTTP 200.
  if (!isChatLaneModel(entry.model)) return null;
  return await tryModel(entry.model, messages, systemPrompt, tierTimeouts[1], tuning, webSearch, abortSignal);
}

// ✅ TOKEN OPTIMIZATION (v3.6.0) — ATTEMPT BUDGET: every failed attempt
// re-bills the FULL prompt (system + history ≈ 12-22k tokens on a real
// request) on a DIFFERENT model that cannot reuse the prefix cache. A
// degraded sweep of 16+ chat-lane models used to cost up to ~20 full-payload
// calls for ONE user message. Ten attempts preserve the availability
// contract (10 distinct models before giving up) while capping the worst
// case; the endpoint's persistence loop still retries afterwards.
const MAX_SWEEP_ATTEMPTS = 10;

/** Mutable sweep budget threaded through the tier walk. */
interface SweepBudget {
  /** Remaining plugin'd attempts (web budget — at most two). */
  webBudget: number;
  /** Full-payload calls spent across the whole sweep. */
  attempts: number;
}

/** Immutable per-sweep context: what to dial, with which tuning/timeouts. */
interface SweepContext {
  messages: ChatApiMessage[];
  systemPrompt: string;
  tierTimeouts: Record<number, number>;
  tuning?: ModeTuning;
  abortSignal?: AbortSignal;
}

/** Walk one tier's chat-lane models under the shared attempt budget. */
async function sweepTier(tier: number, ctx: SweepContext, budget: SweepBudget): Promise<{ reply: string; model: string } | null> {
  let tierTried = 0;
  let tierSkipped = 0;
  for (const model of AI_MODELS) {
    if (ctx.abortSignal?.aborted) return null; // ✅ AUDIT RUN-2 FIX
    if (budget.attempts >= MAX_SWEEP_ATTEMPTS) {
      logger.warn(`[Chatbot/OpenRouter] sweep attempt budget exhausted (${MAX_SWEEP_ATTEMPTS} full-payload calls) — stopping the tier walk`, { tier });
      return null;
    }
    // Chat-lane gate — specialists (code/docs/tiny/allam/gemma) never write
    // chat answers even from the legacy static sweep.
    if (model.tier !== tier || !isChatLaneModel(model.id)) continue;
    if ((modelFailCount[model.id] || 0) >= 3) {
      tierSkipped++;
      continue;
    }
    tierTried++;
    budget.attempts++;
    const useWeb = budget.webBudget > 0;
    if (useWeb) budget.webBudget--;
    const result = await tryModel(model.id, ctx.messages, ctx.systemPrompt, ctx.tierTimeouts[tier], ctx.tuning, useWeb, ctx.abortSignal);
    if (result) return result;
  }
  logger.info(`[Chatbot/OpenRouter] Tier ${tier}: tried ${tierTried}, skipped ${tierSkipped}`);
  return null;
}

/** Trailing-params bundle for the tiered sweep. */
interface TierSweepOptions {
  tierTimeouts: Record<number, number>;
  globalStartTime: number;
  globalTimeoutMs: number;
  tuning?: ModeTuning;
  webSearch?: boolean;
  abortSignal?: AbortSignal;
}

export async function tryModelsByTier(
  messages: ChatApiMessage[],
  systemPrompt: string,
  sweep: TierSweepOptions,
): Promise<{ reply: string; model: string } | null> {
  // WEB BUDGET — at most two plugin'd attempts (first + one fast-fail spare);
  // the rest of the sweep runs plugin-free so search latency never stacks.
  const budget: SweepBudget = { webBudget: sweep.webSearch === true ? 2 : 0, attempts: 0 };
  const ctx: SweepContext = { messages, systemPrompt, tierTimeouts: sweep.tierTimeouts, tuning: sweep.tuning, abortSignal: sweep.abortSignal };
  for (let tier = 1; tier <= 4; tier++) {
    if (sweep.abortSignal?.aborted) return null; // ✅ AUDIT RUN-2 FIX: stop on abort
    const result = await sweepTier(tier, ctx, budget);
    if (result) return result;
    if (Date.now() - sweep.globalStartTime > sweep.globalTimeoutMs) {
      logger.warn(`[Chatbot/OpenRouter] Global timeout reached (${Math.round((Date.now() - sweep.globalStartTime) / 1000)}s)`);
      break;
    }
  }
  return null;
}

export async function tryAllModelsAsLastResort(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tuning?: ModeTuning,
  webSearch = false,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  logger.warn("[Chatbot/OpenRouter] All tiers exhausted with skips. Trying all models as last resort...");
  // ✅ ARCH-AUDIT FIX (unbounded wall time): the last-resort sweep is now
  // wall-clock bounded — 17 models × 10s timeouts could pin a request for
  // ~3 minutes. 45s keeps the pure-availability sweep useful without
  // letting it outlive every caller deadline.
  const LAST_RESORT_WALL_MS = 45_000;
  const wallDeadline = Date.now() + LAST_RESORT_WALL_MS;
  // ✅ TOKEN OPTIMIZATION (v3.6.0): same attempt budget as the tiered sweep —
  // each last-resort attempt re-bills the full prompt on a fresh model.
  const MAX_LAST_RESORT_ATTEMPTS = 8;
  let lastResortAttempts = 0;
  for (const model of AI_MODELS) {
    if (Date.now() > wallDeadline) {
      logger.warn("[Chatbot/OpenRouter] last-resort sweep hit its 45s wall — stopping (breakers stay armed)");
      break;
    }
    if (lastResortAttempts >= MAX_LAST_RESORT_ATTEMPTS) {
      logger.warn(`[Chatbot/OpenRouter] last-resort attempt budget exhausted (${MAX_LAST_RESORT_ATTEMPTS}) — stopping`);
      break;
    }
    if (abortSignal?.aborted) return null; // ✅ AUDIT RUN-2 FIX: stop on abort
    // Chat-lane gate holds even at the last resort — a garbled specialist
    // answer is WORSE than admitting busy (owner contract).
    if (!isChatLaneModel(model.id)) continue;
    // ✅ ARCH-AUDIT FIX (breaker reset defeats the circuit breakers): the old
    // line zeroed every 3-strike fail counter here, so a known-dead model was
    // re-dialed on EVERY last-resort walk and the breakers never armed. The
    // breaker state is now honored even at last resort; only a SUCCESSFUL
    // answer (inside tryModel's own accounting) clears strikes.
    lastResortAttempts++;
    const result = await tryModel(model.id, messages, systemPrompt, 10000, tuning, webSearch, abortSignal);
    if (result) return result;
  }
  return null;
}

/** Reset the 3-strike fail counters when the 10-minute reset window elapsed. */
function resetStaleModelFailCounters(): void {
  if (!chatHealth.modelFailResetTime || Date.now() - chatHealth.modelFailResetTime > 600000) {
    for (const k in modelFailCount) { modelFailCount[k] = 0; }
    chatHealth.modelFailResetTime = Date.now();
  }
}

/**
 * Instant lane's fast MoE walk — SHORT 8s timeouts so one hanging model
 * costs 8s, not the request.
 */
async function tryInstantFastModels(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tuning: ModeTuning,
  webSearch: boolean,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  for (const fastModel of INSTANT_FAST_MODELS) {
    if (!isChatLaneModel(fastModel)) continue; // gate: specialists out of the instant lane
    if ((modelFailCount[fastModel] || 0) >= 3) continue;
    const fastResult = await tryModel(fastModel, messages, systemPrompt, 8000, tuning, webSearch, abortSignal);
    if (fastResult) return fastResult;
  }
  return null;
}

export async function openRouterFallback(
  messages: ChatApiMessage[],
  systemPrompt: string,
  _language?: string,
  tuning?: ModeTuning,
  webSearch = false,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  const t = tuning ?? MODE_TUNING.thinking;
  // ✅ AUDIT RUN-2 FIX: abandoned requests never start the sweep.
  if (abortSignal?.aborted) return null;
  if (!chatHealth.openrouterKeyValidated) {
    await validateOpenRouterKey();
  }
  if (chatHealth.openrouterKeyValid === false) return null;
  // Daily-quota breaker — while OpenRouter's free allowance is exhausted
  // every candidate 429s; skip the whole sweep so Groq/NVIDIA answer now.
  if (isOpenRouterDailyLimited()) {
    logger.warn("[Chatbot/OpenRouter] daily free quota exhausted — skipping the OpenRouter sweep (breaker active)");
    return null;
  }

  resetStaleModelFailCounters();

  const globalStartTime = Date.now();

  const lastResult = await tryLastWorkingModel(messages, systemPrompt, t.openRouterTierTimeouts, t, webSearch, abortSignal);
  if (lastResult) return lastResult;

  // Mode's fast lane (instant): try every fast MoE model with a SHORT
  // timeout before the generic tier sweep — one hanging model costs 8s,
  // not the request, and instant never lands on thinking's tier-1 model
  // while any fast model is alive.
  if (t.openRouterPreferredModel) {
    const fastResult = await tryInstantFastModels(messages, systemPrompt, t, webSearch, abortSignal);
    if (fastResult) return fastResult;
  }

  const tierResult = await tryModelsByTier(messages, systemPrompt, {
    tierTimeouts: t.openRouterTierTimeouts,
    globalStartTime,
    globalTimeoutMs: t.openRouterGlobalTimeoutMs,
    tuning: t,
    webSearch,
    abortSignal,
  });
  if (tierResult) return tierResult;

  // Last resort = pure availability: never pay plugin latency here.
  const lastResort = await tryAllModelsAsLastResort(messages, systemPrompt, t, false, abortSignal);
  if (lastResort) return lastResort;

  return null;
}

// ════════════════════════════════════════════════════════════════════════
// MAIN: non-streaming response
// ════════════════════════════════════════════════════════════════════════

function buildSuccessResult(result: { reply: string; model: string }): { success: boolean; reply: string; model: string } {
  return { success: true, reply: result.reply, model: result.model };
}

function buildAllTiersFailedResponse(language?: string): { success: boolean; error: string; permanent: boolean } {
  const nvidiaDead = chatHealth.nvidiaKeyValid === false || !NVIDIA_API_KEY;
  const groqDead = chatHealth.groqKeyValid === false || !GROQ_API_KEY;
  const orDead = chatHealth.openrouterKeyValid === false || !OPENROUTER_API_KEY;

  if (nvidiaDead && groqDead && orDead) {
    // ✅ ROOT-CURE (2026-11-13): `permanent: true` tells the router's
    // persistence loop to STOP — with EVERY key absent/invalid the walk can
    // never succeed, and the old loop burned its full 30s deadline on futile
    // retries before answering a mere misconfiguration.
    return {
      success: false,
      permanent: true,
      error: language === "ar"
        ? "مفتاحات API الخاصة بالشات بوت غير مُهيأة أو غير صالحة. يرجى التواصل مع الدعم الفني."
        : "The chatbot API keys are not configured or invalid. Please contact support.",
    };
  }

  logger.error("[Chatbot] All tiers failed (NVIDIA + OpenRouter + Groq).");
  return {
    success: false,
    permanent: false,
    error: language === "ar"
      ? "الخدمة تمر بضغط عالٍ في هذه اللحظات — أعد إرسال سؤالك بعد لحظة وسأجيبك فوراً ⚡"
      : "The service is under heavy load right now — please send your question again in a moment and I'll answer right away ⚡",
  };
}

export async function tryGroqTier(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tuning: ModeTuning = MODE_TUNING.thinking,
  abortSignal?: AbortSignal,
): Promise<{ success: boolean; reply?: string; model?: string } | null> {
  if (!groqIsAvailable()) {
    logger.info("[Chatbot] Groq not available (no key or cooldown).");
    return null;
  }
  if (chatHealth.groqKeyValid === null) {
    validateGroqKey();
  }
  if (!groqIsAvailable()) return null;

  const [firstTimeout, retryTimeout] = tuning.groqAttemptTimeouts;
  // ✅ ROOT-CURE (2026-11-13): the tier is now wall-clock bounded (tuning.
  // groqTierBudgetMs). The per-attempt timeouts alone allowed N models × 2
  // attempts × 45-60s of theoretical hang time; a deadline check between
  // attempts caps the tier's worst case so the caller's persistence/retry
  // layers stay meaningful.
  const tierDeadline = Date.now() + tuning.groqTierBudgetMs;
  const liveModels = liveGroqModels();
  for (let i = 0; i < liveModels.length; i++) {
    if (abortSignal?.aborted) return null; // ✅ AUDIT RUN-2 FIX: stop on abort
    if (Date.now() > tierDeadline) {
      logger.warn("[Chatbot] Groq tier budget exhausted — handing back to the cascade", {
        tried: i, budgetMs: tuning.groqTierBudgetMs,
      });
      return null;
    }
    const modelId = liveModels[i];
    // ✅ ROOT-CURE (2026-11-13): diagnostics used to read GROQ_MODELS[i] while
    // this index lives in the DISCOVERY-FILTERED liveModels space — whenever
    // discovery filtered any id, stats reported the wrong "current model".
    // The dialed model id itself is the only unambiguous record.
    chatHealth.groqCurrentModelIndex = i;
    chatHealth.groqLastDialedModel = modelId;

    let result = await tryGroq(messages, systemPrompt, modelId, firstTimeout, tuning, abortSignal);
    if (result) return buildSuccessResult(result);

    if (Date.now() > tierDeadline || abortSignal?.aborted) return null;
    result = await tryGroq(messages, systemPrompt, modelId, retryTimeout, tuning, abortSignal);
    if (result) return buildSuccessResult(result);

    logger.warn(`[Chatbot] Groq/${modelId} failed after 2 attempts — trying next model...`);
  }

  logger.error("[Chatbot] All Groq models failed.");
  return null;
}

/**
 * MAIN non-streaming cascade — mode-aware routing:
 *
 *   thinking (default) — STRONGEST first (accuracy matters most):
 *     1. NVIDIA MiniMax-M3 (230B MoE reasoning — skipped instantly if no key)
 *     2. OpenRouter: last-working shortcut → 22 models tier1→tier2 →
 *        full last-resort sweep (fail counters reset) — all inside openRouterFallback
 *     3. Groq: 5 ultra-fast models × 2 attempts
 *
 *   instant — FASTEST first (latency matters most):
 *     1. Groq: ultra-fast models with short 12s/20s timeouts
 *     2. OpenRouter sweep starting from its preferred FAST model
 *     3. NVIDIA MiniMax-M3
 *
 * Each mode gets its own system prompt + generation params (MODE_TUNING).
 * If every provider fails, a friendly error is returned. As long as ANY of the
 * three free providers has one working model, the user gets a reply.
 *
 * VISION OVERRIDE: when the request carries an image (request.vision), the
 * mode cascade is bypassed ENTIRELY — getVisionResponse routes ONLY to
 * vision-capable models (mandatory: text-only models never see image parts).
 */
export async function getChatResponse(request: {
  messages: ChatApiMessage[];
  language?: string;
  mode?: "thinking" | "instant";
  /** Real course-catalog text (api/lib/course-catalog.ts) — injected into the system prompt. */
  catalog?: string;
  /** ✅ TOKEN OPTIMIZATION (v3.6.0): which catalog block style renders —
   *  "full" (default, legacy contract) or "lite" (featured sample chosen
   *  by the router via chatbot-intent.ts). */
  catalogMode?: "full" | "lite";
  /** Image attached to the last user message — force vision-only routing. */
  vision?: boolean;
  /** Rolling summary of this user's older conversations (chat-history.ts). */
  historySummary?: string;
  /** ✅ SCREEN CONTEXT: validated user-screen snapshot (api/lib/chatbot-screen.ts).
   *  Injected as a read-only data block so answers are grounded in the
   *  user's CURRENT open screen, not guesses. */
  screen?: ParsedScreenContext;
  /** LIVE SCREEN: the last user message image is a frame of the user's
   *  actual screen (source: "screen_capture") — arms the screen-teacher
   *  prompt for grounded step-by-step guidance, zero guessing. */
  screenCapture?: boolean;
  /** Persistence escalation (rounds ≥ 2): skip the dynamic router. */
  preferLegacy?: boolean;
  /** ✅ AUDIT RUN-2 FIX: abort signal threaded through the LEGACY cascade —
   *  checked between lanes and between attempts so an abandoned request
   *  (client gone / endpoint hard cap) stops burning provider quota. */
  abortSignal?: AbortSignal;
  /** ✅ BYOK (bring-your-own-key): the authenticated user's own OpenAI-
   *  compatible provider (api/lib/chatbot-byok.ts). When present and enabled,
   *  the user's endpoint is tried FIRST with the same system prompt; any
   *  failure falls straight back into the platform cascade below. Text lane
   *  only — vision requests keep the platform two-pass pipeline. */
  byok?: ByokConfig | null;
}): Promise<{ success: boolean; reply?: string; error?: string; model?: string }> {
  if (request.vision) return getVisionResponse(request);

  return runTextCascade({
    messages: request.messages,
    language: request.language,
    mode: request.mode,
    catalog: request.catalog,
    catalogMode: request.catalogMode,
    historySummary: request.historySummary,
    screen: request.screen,
    screenCapture: request.screenCapture,
    preferLegacy: request.preferLegacy,
    abortSignal: request.abortSignal,
    byok: request.byok,
  });
}

/**
 * The reasoning-first TEXT cascade (dynamic router → legacy env chain).
 * Shared by the plain text path (getChatResponse) and PASS 2 of the vision
 * flow (getVisionResponse answers from the image description via THIS).
 */
/** Shared request shape for the text cascade (see getChatResponse). */
interface TextCascadeRequest {
  messages: ChatApiMessage[];
  language?: string;
  mode?: "thinking" | "instant";
  catalog?: string;
  /** ✅ TOKEN OPTIMIZATION (v3.6.0): catalog block style — see getChatResponse. */
  catalogMode?: "full" | "lite";
  historySummary?: string;
  /** ✅ BYOK: see getChatResponse — user-supplied provider tried first. */
  byok?: ByokConfig | null;
  /** ✅ SCREEN CONTEXT: validated user-screen snapshot (chatbot-screen.ts). */
  screen?: ParsedScreenContext;
  /** LIVE SCREEN: last user image is a frame of the user's real screen —
   *  arms the screen-teacher prompt (grounded step-by-step guidance). */
  screenCapture?: boolean;
  /** ✅ ROOT-CURE (2026-11-13, vision block was dead in production): an IMAGE
   *  request (vision pass-2) must arm the vision block in the system prompt —
   *  the screen-teacher rules for live screen frames, the generic image-
   *  analysis rules for ordinary attachments. Every production call site used
   *  to hardcode vision=false, so these blocks NEVER reached any real model
   *  while the unit tests (which call getSystemPrompt directly with
   *  vision=true) kept passing — classic test/production drift. */
  vision?: boolean;
  /** Persistence escalation (rounds ≥ 2): skip the dynamic router and reach
   *  the resilient legacy backbone directly — a storming dynamic pool must
   *  never re-burn every round's walk budget before Groq/NVIDIA are tried. */
  preferLegacy?: boolean;
  /** ✅ AUDIT RUN-2 FIX: checked between lanes — abandoned requests stop. */
  abortSignal?: AbortSignal;
}

/**
 * Build the cascade system prompt: mode + skillnet routing signal + the
 * intent-gated expert cores. Returns the prompt plus the cables-gate flag
 * the citation enforcer needs.
 */
function buildCascadePrompt(
  request: TextCascadeRequest,
  mode: ChatbotMode,
  lang: "ar" | "en",
  routingSignal: string,
): { systemPrompt: string; cablesIntentActive: boolean } {
  // ✅ SAADAT ACADEMIC CORE (v1.1.0): academic-intent-gated RAG block from
  // the Solutions-Manual knowledge base ("" for non-academic queries →
  // prompt unchanged). Built once here; the same block serves every lane.
  const saadatContext = buildSaadatContextBlock(routingSignal, lang, mode);
  // ✅ CABLES & EGYPTIAN-CODE EXPERT CORE (v1.0.0): cables-intent-gated block
  // from the Elsewedy-catalogue + Egyptian-Code knowledge bases ("" for
  // non-cables queries → prompt unchanged). Built once here; the same block
  // serves every lane; the deterministic CALC-SHEET rides inside it.
  // ✅ v3.9.2 OWNER DISCIPLINE ("no unimportant file reads"): when the refs
  // routes own the question (Saudi DPS / ABB / Schneider / Gilany), the
  // cables block stays EMPTY unless the query names an explicit cable noun —
  // load words («محركات», «إنارة») alone never drag the Elsewedy/EgyCode KB
  // into a Saudi-DPS or catalogue question (symmetric to the refs-side
  // cablesIntentActive exclusion below — cross-gating in BOTH directions).
  const cablesIntentActive = hasCablesIntent(routingSignal);
  const refsRouteActive = hasRefsIntent(routingSignal) && routeRefsQuery(routingSignal, cablesIntentActive).docs.length > 0;
  const cablesContext = buildCablesContextBlock(routingSignal, lang, mode, { refsRouteActive });
  // ✅ TECHNICAL REFERENCES EXPERT CORE (v1.0.0): references-intent-gated block
  // from the Saudi DPS-01 / ABB / Schneider knowledge bases + the full
  // page-level index of all reference documents ("" for non-reference
  // queries → prompt unchanged). When the cables layer is already active its
  // Elsewedy/EgyCode corpora are excluded here (no double token burn).
  const refsContext = buildRefsContextBlock(routingSignal, lang, mode, { cablesIntentActive });
  // ✅ ROOT-CURE (2026-11-13): the vision flag now threads into the prompt —
  // vision pass-2 requests carry the screen-teacher / image-analysis block.
  const systemPrompt = getSystemPrompt(request.language, mode, request.catalog, request.vision === true, request.historySummary, request.screen, request.screenCapture, routingSignal, false, request.catalogMode, saadatContext, cablesContext, refsContext);
  return { systemPrompt, cablesIntentActive };
}

/**
 * ✅ v1.1.2 DETERMINISTIC CITATION COMPLIANCE (live E2E finding): prompt-side
 * prefill alone is not deterministic — thinking-lane models omitted the
 * [Saadat, ...] tag in 3 of 4 pinned-problem live answers (numbers were
 * ±0.5% correct; only the tag drifted). Every success path funnels through
 * this wrapper: the pinned problem's canonical citation is verified on the
 * reply itself before it leaves this module (the streaming path has its own
 * appendOnly guard at the router's terminator seam).
 */
function finishSaadatCitation(
  reply: string,
  model: string,
  routingSignal: string,
  lang: "ar" | "en",
  mode: ChatbotMode,
  cablesIntentActive: boolean,
): { success: boolean; reply: string; model: string } {
  return buildSuccessResult({
    reply: enforceRefsCitations(
      enforceCablesCitations(
        enforcePinnedCitation(reply, routingSignal, lang, mode),
        routingSignal,
        lang,
        mode,
      ),
      routingSignal,
      lang,
      mode,
      { cablesIntentActive },
    ),
    model,
  });
}

/**
 * Groq tier envelope handling: a tier-level failure envelope (no reply) is
 * returned untouched; only real replies get the citation enforcement.
 */
function finishGroqTierResult(
  groqResult: { success: boolean; reply?: string; model?: string },
  finish: (reply: string, model: string) => { success: boolean; reply: string; model: string },
): { success: boolean; reply?: string; error?: string; model?: string } {
  if (!groqResult.reply) return groqResult;
  return finish(groqResult.reply, groqResult.model ?? "unknown");
}

/** NVIDIA tier walk with lazy key validation (shared by both mode lanes). */
async function tryNvidiaLane(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tuning: ModeTuning,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  if (!nvidiaIsAvailable()) return null;
  if (chatHealth.nvidiaKeyValid === null) validateNvidiaKey();
  if (!nvidiaIsAvailable()) return null;
  return nvidiaFallback(messages, systemPrompt, tuning, abortSignal);
}

/** INSTANT — fastest provider first: Groq → OpenRouter (fast model) → NVIDIA. */
async function runInstantCascade(
  request: TextCascadeRequest,
  systemPrompt: string,
  tuning: ModeTuning,
  finish: (reply: string, model: string) => { success: boolean; reply: string; model: string },
): Promise<{ success: boolean; reply?: string; error?: string; model?: string }> {
  const groqResult = await tryGroqTier(request.messages, systemPrompt, tuning, request.abortSignal);
  // Same contract as the thinking lane: failure envelopes pass untouched.
  if (groqResult) return finishGroqTierResult(groqResult, finish);

  if (request.abortSignal?.aborted) return buildAllTiersFailedResponse(request.language);
  const orResult = await openRouterFallback(request.messages, systemPrompt, request.language, tuning, false, request.abortSignal);
  if (orResult) return finish(orResult.reply, orResult.model);

  if (request.abortSignal?.aborted) return buildAllTiersFailedResponse(request.language);
  const nvidiaResult = await tryNvidiaLane(request.messages, systemPrompt, tuning, request.abortSignal);
  if (nvidiaResult) return finish(nvidiaResult.reply, nvidiaResult.model);

  return buildAllTiersFailedResponse(request.language);
}

/** THINKING — strongest provider first: NVIDIA → OpenRouter → Groq. */
async function runThinkingCascade(
  request: TextCascadeRequest,
  systemPrompt: string,
  tuning: ModeTuning,
  finish: (reply: string, model: string) => { success: boolean; reply: string; model: string },
): Promise<{ success: boolean; reply?: string; error?: string; model?: string }> {
  const nvidiaResult = await tryNvidiaLane(request.messages, systemPrompt, tuning, request.abortSignal);
  if (nvidiaResult) return finish(nvidiaResult.reply, nvidiaResult.model);

  if (request.abortSignal?.aborted) return buildAllTiersFailedResponse(request.language);
  const orResult = await openRouterFallback(request.messages, systemPrompt, request.language, tuning, true, request.abortSignal);
  if (orResult) return finish(orResult.reply, orResult.model);

  if (request.abortSignal?.aborted) return buildAllTiersFailedResponse(request.language);
  const groqResult = await tryGroqTier(request.messages, systemPrompt, tuning, request.abortSignal);
  if (groqResult) return finishGroqTierResult(groqResult, finish);

  return buildAllTiersFailedResponse(request.language);
}

/** Per-mode dynamic-router budget: instant gets a tight 10s attempt window,
 *  thinking a full 20s generation window (S3776 helper — the mode ternary
 *  leaves the cascade body). */
function cascadeGenParams(mode: ChatbotMode, tuning: ModeTuning) {
  return mode === "instant"
    ? { temperature: tuning.temperature, maxTokens: tuning.maxTokens, attemptTimeoutMs: 10_000, globalBudgetMs: 12_000 }
    : { temperature: tuning.temperature, maxTokens: tuning.maxTokens, attemptTimeoutMs: 20_000, globalBudgetMs: 22_000 };
}

/** BYOK lane (bring-your-own-key) — the user's own provider first. Product
 *  contract: platform models remain the baseline the owner manages; a user
 *  who registered their own endpoint (chatbot key menu) gets that model
 *  FIRST, with the same system prompt — Saadat identity, methodology,
 *  citations and the deterministic citation enforcement all apply verbatim.
 *  Vision runs the platform two-pass pipeline (see getChatResponse) — not
 *  here. Persistence escalation (preferLegacy) skips this lane too: it
 *  already had its shot this request. Any failure (bad key, dead endpoint,
 *  empty reply) falls through to the platform cascade, so availability can
 *  only increase. Returns the finished reply, "aborted", or null. */
async function tryByokLane(
  request: TextCascadeRequest,
  systemPrompt: string,
  tuning: ModeTuning,
  finish: (reply: string, model: string) => { success: boolean; reply: string; model: string },
): Promise<{ success: boolean; reply: string; model: string } | "aborted" | null> {
  if (!request.byok || request.vision || request.preferLegacy) return null;
  const byokResult = await tryByokChat({
    config: request.byok,
    messages: request.messages,
    systemPrompt,
    tuning,
    abortSignal: request.abortSignal,
  });
  if (byokResult) return finish(byokResult.reply, byokResult.model);
  if (request.abortSignal?.aborted) return "aborted";
  return null;
}

async function runTextCascade(request: TextCascadeRequest): Promise<{ success: boolean; reply?: string; error?: string; model?: string }> {
  const mode: ChatbotMode = request.mode === "instant" ? "instant" : "thinking";
  const tuning = MODE_TUNING[mode];
  const lang: "ar" | "en" = request.language === "ar" ? "ar" : "en";
  // ✅ SKILLNET ROUTING (v3.5.0): the latest user message is the routing
  // signal — the skill router injects only the relevant domain cores/packs.
  const routingSignal = extractRoutingSignal(request.messages);
  const { systemPrompt, cablesIntentActive } = buildCascadePrompt(request, mode, lang, routingSignal);
  // ✅ v1.1.2 DETERMINISTIC CITATION COMPLIANCE (live E2E finding): prompt-side
  // prefill alone is not deterministic — thinking-lane models omitted the
  // [Saadat, ...] tag in 3 of 4 pinned-problem live answers (numbers were
  // ±0.5% correct; only the tag drifted). Every success path funnels through
  // this wrapper: the pinned problem's canonical citation is verified on the
  // reply itself before it leaves this module (the streaming path has its own
  // appendOnly guard at the router's terminator seam).
  const finish = (reply: string, model: string) => finishSaadatCitation(reply, model, routingSignal, lang, mode, cablesIntentActive);
  // WEB GROUNDING policy: thinking mode (the accuracy lane) gets live web
  // search on OpenRouter so answers stay documented; instant stays plugin-
  // free for latency. Every failure degrades gracefully (breaker in ai-router
  // + prompt-level no-guess contract) — grounding never blocks the reply.
  // ✅ TOKEN OPTIMIZATION (v3.6.0): the plugin's injected search results cost
  // 1-3k tokens per attempt — it now rides ONLY on messages that plausibly
  // need live data (versions, external-software prices/licenses, news, years).
  // Pure calculation/explanation questions get the identical answer without
  // the injected results. False negatives err safe: the trigger list is
  // generous and any doubt keeps grounding ON (legacy behavior).
  const webSearch = mode === "thinking" && webIntentFromMessages(request.messages);

  // ─── BYOK LANE (bring-your-own-key) — the user's own provider first ──────
  const byokReply = await tryByokLane(request, systemPrompt, tuning, finish);
  if (byokReply === "aborted") return buildAllTiersFailedResponse(request.language);
  if (byokReply) return byokReply;

  // ─── DYNAMIC ROUTER (v9) — admin-managed providers first ──────────────
  // Any provider the admin configured in the dashboard (with a valid key and
  // discovered models) is tried before the legacy env cascade: priority
  // order → tier order, with automatic model↔provider failover. Null here
  // (no pool / all cooling down / budget spent) drops to the legacy chain
  // below, so the chatbot can never become LESS available than before.
  if (!request.preferLegacy) {
    const routed = await routeChatCompletion({
      messages: request.messages,
      systemPrompt,
      mode,
      vision: false,
      language: request.language,
      // Instant lane hoists the general-purpose fast model (language compliance).
      preferredModelId: tuning.openRouterPreferredModel,
      webSearch,
      // ✅ AUDIT RUN-2 FIX: the caller's abort signal reaches the walk.
      abortSignal: request.abortSignal,
      gen: cascadeGenParams(mode, tuning),
    });
    if (routed.ok) return finish(routed.result.reply, routed.result.model);
  }

  // ✅ AUDIT RUN-2 FIX: abort between legacy lanes — a disconnected request
  // never starts the next provider's full sweep.
  if (request.abortSignal?.aborted) return buildAllTiersFailedResponse(request.language);

  if (mode === "instant") {
    return runInstantCascade(request, systemPrompt, tuning, finish);
  }
  return runThinkingCascade(request, systemPrompt, tuning, finish);
}

// ════════════════════════════════════════════════════════════════════════
// NON-STREAMING GROQ FALLBACK (used by streaming fallback path)
// ════════════════════════════════════════════════════════════════════════

export async function groqFallback(
  messages: ChatApiMessage[],
  systemPrompt: string,
  tuning: ModeTuning = MODE_TUNING.thinking,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  // ✅ ROOT-CURE (2026-11-13): the streaming recovery chain dialed Groq even
  // while its cooldown breaker was armed (MAX_CONSEC_GROQ_FAILS reached) —
  // every NVIDIA/OpenRouter empty-stream recovery re-burned dead Groq
  // attempts and stretched the outage tail. Same gate as tryGroqTier.
  if (!groqIsAvailable()) return null;
  const [firstTimeout, retryTimeout] = tuning.groqAttemptTimeouts;
  // ✅ Same wall-clock budget as tryGroqTier — one hung lane can no longer
  // hold the request beyond the mode's Groq budget.
  const tierDeadline = Date.now() + tuning.groqTierBudgetMs;
  for (const modelId of liveGroqModels()) {
    if (abortSignal?.aborted || Date.now() > tierDeadline) return null; // ✅ Review fix: abandoned request never dials the next model
    let result = await tryGroq(messages, systemPrompt, modelId, firstTimeout, tuning, abortSignal);
    if (result) return result;
    if (Date.now() > tierDeadline || abortSignal?.aborted) return null;
    result = await tryGroq(messages, systemPrompt, modelId, retryTimeout, tuning, abortSignal);
    if (result) return result;
  }
  return null;
}

// ════════════════════════════════════════════════════════════════════════
// VISION CASCADE (non-streaming) — image requests are routed ONLY to
// vision-capable models: Groq Llama-4-Scout → OpenRouter VL ids.
// The text-only tiers (NVIDIA MiniMax-M3 etc.) are deliberately excluded.
// ════════════════════════════════════════════════════════════════════════

function buildVisionUnavailableResponse(language?: string): { success: boolean; error: string } {
  return {
    success: false,
    error: language === "ar"
      ? "تعذر تحليل الصورة حالياً — خدمة تحليل الصور مشغولة. جرب مرة أخرى بعد قليل أو اكتب سؤالك نصاً ⚡"
      : "Image analysis is temporarily busy. Please try again shortly, or send your question as text ⚡",
  };
}

export async function tryOpenRouterVision(
  messages: ChatApiMessage[],
  systemPrompt: string,
  timeoutMs: number,
  tuning: ModeTuning = MODE_TUNING.thinking,
  abortSignal?: AbortSignal,
): Promise<{ reply: string; model: string } | null> {
  for (const modelId of OPENROUTER_VISION_MODELS) {
    if (abortSignal?.aborted) return null; // ✅ Review fix
    // Live-catalog gate — never dial VL ids the provider's current /models
    // catalog no longer lists (catalog rotation made several legacy ids 404).
    if (!isDiscoveredModelId("openrouter", modelId)) continue;
    const result = await tryModel(modelId, messages, systemPrompt, timeoutMs, tuning, false, abortSignal);
    if (result) return result;
  }
  return null;
}

export async function getVisionResponse(request: {
  messages: ChatApiMessage[];
  language?: string;
  mode?: "thinking" | "instant";
  catalog?: string;
  /** Rolling summary of this user's older conversations (chat-history.ts). */
  historySummary?: string;
  /** ✅ SCREEN CONTEXT: validated user-screen snapshot (chatbot-screen.ts). */
  screen?: ParsedScreenContext;
  /** LIVE SCREEN: last user image is a frame of the user's real screen —
   *  arms the screen-teacher prompt (grounded step-by-step guidance). */
  screenCapture?: boolean;
  /** ✅ Persistence escalation: skip the dynamic router (see runTextCascade). */
  preferLegacy?: boolean;
  /** ✅ AUDIT RUN-2 FIX: abort signal reaches both vision passes. */
  abortSignal?: AbortSignal;
}): Promise<{ success: boolean; reply?: string; error?: string; model?: string }> {
  // ── PASS 1 (READ): a vision-capable model extracts a factual description ──
  // The vision lane is offered ONLY the raw multimodal messages with the
  // extraction prompt — never the ETAP persona, never asked for the answer.
  const read = await readImageViaVisionModels(request.messages, request.language, request.screenCapture, request.abortSignal);

  // ── PASS 2 (ANSWER): the description becomes TEXT and the normal
  // reasoning-first cascade produces the final engineering answer. The
  // reasoning models (strongest available) always write the answer — a weak
  // vision model never has the last word.
  const pass2Messages = read.ok && read.description
    ? buildAugmentedTextMessages(request.messages, read.description, request.language)
    : buildVisionFailureMessages(request.messages, request.language);

  const result = await runTextCascade({
    messages: pass2Messages,
    language: request.language,
    mode: request.mode,
    catalog: request.catalog,
    historySummary: request.historySummary,
    screen: request.screen,
    screenCapture: request.screenCapture,
    // ✅ ROOT-CURE (2026-11-13, vision block was dead in production): the
    // vision pass-2 IS a vision request — the persona prompt must carry the
    // screen-teacher block (live frames) or the generic image-analysis block
    // (ordinary attachments). See runTextCascade.vision.
    vision: true,
    // ✅ ROOT-CURE (2026-11-13): vision pass-2 honors the persistence
    // escalation like the text path — a storming dynamic router must not
    // re-burn its walk budget on every persistence round of an image request.
    preferLegacy: request.preferLegacy,
    // ✅ AUDIT RUN-2 FIX: the vision pass-2 cascade honors the caller's abort.
    abortSignal: request.abortSignal,
  });

  // POLICY (2026-10-23 live incident): no "last-resort direct vision answer".
  // Offering the raw multimodal request (with the persona prompt) to vision
  // models let a weak VL model write the final reply under load — broken
  // Arabic spelling reached users. The answer writer is ALWAYS the text
  // reasoning cascade; vision models only ever READ. When the cascade fails
  // the endpoint's persistence/retry layers take over — the user waits
  // behind the calm thinking indicator, never receives a garbled reply.
  if (!result.success) {
    logger.error("[Chatbot/Vision] two-pass failed — text cascade unavailable.");
    return buildVisionUnavailableResponse(request.language);
  }

  return result;
}

// ════════════════════════════════════════════════════════════════════════
// STATS / MONITORING
// ════════════════════════════════════════════════════════════════════════

export function getChatbotStats() {
  return {
    tier1: {
      provider: "nvidia",
      model: NVIDIA_MODEL,
      configured: !!NVIDIA_API_KEY,
      keyValid: chatHealth.nvidiaKeyValid,
      consecFails: chatHealth.nvidiaConsecFails,
      lastSuccessAgo: chatHealth.nvidiaLastSuccess ? `${Math.round((Date.now() - chatHealth.nvidiaLastSuccess) / 1000)}s ago` : "never",
      available: nvidiaIsAvailable(),
    },
    tier2: {
      provider: "openrouter",
      configured: !!OPENROUTER_API_KEY,
      keyValid: chatHealth.openrouterKeyValid,
      totalModels: AI_MODELS.length,
      lastWorkingModel: chatHealth.lastWorkingModel,
      lastWorkingTimeAgo: chatHealth.lastWorkingTime ? `${Math.round((Date.now() - chatHealth.lastWorkingTime) / 1000)}s ago` : "never",
      modelSuccessCounts: modelSuccessCount,
      modelFailCounts: modelFailCount,
    },
    tier3: {
      provider: "groq",
      models: GROQ_MODELS,
      currentModel: chatHealth.groqLastDialedModel || GROQ_MODELS[0],
      configured: !!GROQ_API_KEY,
      keyValid: chatHealth.groqKeyValid,
      consecFails: chatHealth.groqConsecFails,
      lastSuccessAgo: chatHealth.groqLastSuccess ? `${Math.round((Date.now() - chatHealth.groqLastSuccess) / 1000)}s ago` : "never",
      available: groqIsAvailable(),
    },
  };
}

// ════════════════════════════════════════════════════════════════════════
// RE-EXPORTS from sub-modules
// ════════════════════════════════════════════════════════════════════════

// Streaming functions are implemented in chatbot-stream.ts.
// They are re-exported here so that chatbot.ts remains the single import
// target for downstream consumers (chatbot-router.ts, chatbot.test.ts).
export { getStreamResponse, pickWorkingModel } from "./chatbot-stream.js";

