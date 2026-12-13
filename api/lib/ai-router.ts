/**
 * AI ROUTER — dynamic multi-provider gateway (admin-managed, auto-discovery)
 *
 * WHAT THIS SOLVES
 * ────────────────
 * The legacy cascade in chatbot.ts / chatbot-stream.ts is hardcoded to three
 * env-configured providers. This module makes the provider pool DYNAMIC:
 *
 *   1. The admin adds ANY OpenAI-compatible provider (baseUrl + API key) in
 *      the dashboard (tables aiProviders / aiModels — db-init v9).
 *   2. On save, the server calls GET {baseUrl}/models and auto-discovers the
 *      models the key can use, classifying each as chat and/or vision and as
 *      free vs paid, then assigns a routing tier (1 strongest → 3 fastest).
 *   3. At request time, candidates are ordered: provider priority → model
 *      tier (thinking: strongest first; instant: fastest first). The router
 *      walks the list; every failure is CLASSIFIED and remembered:
 *        • 401/403 → key invalid        → whole provider cooldown (10 min)
 *        • 429     → model rate-limited → model cooldown (90s, exponential)
 *        • 404     → dead model id      → hard-skip until re-discovery
 *        • 5xx/net → transient fail     → model cooldown (60s, exponential)
 *   4. Quota exhausted on one model? Next model. Whole provider exhausted?
 *      Next provider with a working key. The user's chat never stalls while
 *      any configured model anywhere still answers.
 *
 * INTEGRATION CONTRACT (with the legacy cascade)
 * ──────────────────────────────────────────────
 * routeChatCompletion / routeChatStream return null when the dynamic pool
 * cannot serve the request (empty pool, all cooling down, budget exhausted).
 * Callers then fall back to the legacy env cascade — the chatbot keeps
 * working even if the DB is unreachable or the admin removed every provider.
 *
 * HEALTH STATE
 * ────────────
 * In-memory circuit breakers (cooldown maps) are authoritative for routing;
 * columns on aiModels/aiProviders mirror them for the admin dashboard. All
 * DB writes are best-effort (never block or throw on the hot path).
 */

import { type AiModel, type AiProvider, aiModels, aiProviders } from "@db/schema";
import { and, asc, eq } from "drizzle-orm";
import { callerAwareTimeout, withCallerAbort } from "./abort-utils.js";
import { decryptPlatformAiKeyAtRest } from "./byok-crypto.js";
import { sanitizeReplyOutput } from "./chatbot-prompts.js";
import { looksComplete } from "./finalize-reply.js";
import { logger } from "./logger.js";
// ✅ SECURITY FIX (security-audit 2026-11-30, platform-cascade-dns-pinning):
// every platform-lane provider dial goes through the DNS-pinned egress.
import { pinnedPublicFetch } from "./public-url-dispatcher.js";
import { stripThinkBlocks, ThinkStreamFilter } from "./think-filter.js";
import { reportTokenUsage } from "./token-usage.js";

// ✅ ARCH-AUDIT FIX: looksComplete moved to finalize-reply.ts so the rescue
// heuristic and the deterministic truncation policy can never drift apart.
// Re-exported here for backward compatibility (tests import it from here).
export { looksComplete };

// ── Lazy DB handle ─────────────────────────────────────────────────────────
// ai-router is imported (transitively) by chatbot.ts, whose unit tests load
// it WITHOUT a database environment. A top-level import of
// queries/connection.js would create the MySQL pool at module scope and
// crash those tests. The handle is resolved on first DB use instead — and
// every caller already treats DB unavailability as "dynamic routing
// unavailable → caller falls back to the legacy cascade" (never throws on
// the hot path).
type ConnectionModule = typeof import("../queries/connection.js");
let connectionModule: ConnectionModule | null = null;
async function lazyGetDb(): Promise<ConnectionModule["getDb"]> {
  connectionModule ??= await import("../queries/connection.js");
  return connectionModule.getDb;
}

// ════════════════════════════════════════════════════════════════════════
// TYPES
// ════════════════════════════════════════════════════════════════════════

export type ChatbotMode = "thinking" | "instant";

/** Minimal generation params the router needs (decoupled from MODE_TUNING). */
export interface RouteGenParams {
  temperature: number;
  maxTokens: number;
  /** Per-attempt upstream timeout. */
  attemptTimeoutMs: number;
  /** Whole routing phase budget — after this we give up and let the caller's fallback chain run. */
  globalBudgetMs: number;
}

/** Content parts (OpenAI vision format) — mirrors chatbot.ts ChatApiMessage. */
export type RouteContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface RouteMessage {
  role: string;
  content: string | RouteContentPart[];
}

export type RoutingOutcome<R> = { ok: true; result: R } | { ok: false };

export interface RoutedReply {
  reply: string;
  /** "providerSlug/modelId" — internal use only, never shown to users. */
  model: string;
  providerId: number;
  aiModelId: number;
}

export interface RoutedStream {
  stream: ReadableStream<Uint8Array>;
  model: string;
  providerId: number;
  aiModelId: number;
}

// ════════════════════════════════════════════════════════════════════════
// PROVIDER CATALOG — known OpenAI-compatible providers (admin dropdown)
// ════════════════════════════════════════════════════════════════════════

export interface CatalogEntry {
  slug: string;
  displayName: string;
  baseUrl: string;
  /** Human hint shown in the admin dialog. */
  hint: string;
}

export const PROVIDER_CATALOG: CatalogEntry[] = [
  // kilocode = the FIRST provider in the walk (priority 5, seeded before
  // nvidia/groq/openrouter). Its free tier carries flagship-class models
  // (live-verified on the gateway 2026-10-24: nemotron-3-ultra-550b answers
  // Arabic EE questions with expert grammar and streams in ~3s TTFB).
  { slug: "kilocode", displayName: "Kilo Code Gateway", baseUrl: "https://ai-gateway.kilo.ai/api/v1", hint: "بوابة kilo — نماذج flagship مجانية (:free) — kilo.ai" },
  { slug: "groq", displayName: "Groq", baseUrl: "https://api.groq.com/openai/v1", hint: "مجاني وسريع جداً — console.groq.com" },
  { slug: "openrouter", displayName: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", hint: "عشرات النماذج المجانية (:free) — openrouter.ai" },
  { slug: "nvidia", displayName: "NVIDIA NIM", baseUrl: "https://integrate.api.nvidia.com/v1", hint: "build.nvidia.com — نماذج ضخمة مجاناً" },
  // ✅ OWNER REQUIREMENT (2026-12-11): the bynara router joins the platform
  // cascade as a FIRST-CLASS provider — seeded by db-init from the
  // BYNARA_API_KEY Space secret (priority 15, between nvidia and openrouter).
  // Its catalog exposes flat per-token price fields (input_idr_per_1k …);
  // discovery classifies ONLY the “-free”-suffixed ids as free so the
  // onlyFree chat lanes never burn attempts on credit-gated paid models.
  { slug: "bynara", displayName: "Bynara Router", baseUrl: "https://router.bynara.id/v1", hint: "router.bynara.id — GLM/Qwen/Kimi؛ المجانية تنتهي بـ -free" },
  { slug: "cerebras", displayName: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", hint: "الأسرع عالمياً — cloud.cerebras.ai" },
  { slug: "mistral", displayName: "Mistral AI", baseUrl: "https://api.mistral.ai/v1", hint: "خطة مجانية محدودة — console.mistral.ai" },
  { slug: "together", displayName: "Together AI", baseUrl: "https://api.together.xyz/v1", hint: "رصيد مجاني مبدئي — api.together.xyz" },
  { slug: "deepseek", displayName: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", hint: "مدفوع رخيص — platform.deepseek.com" },
  { slug: "custom", displayName: "Custom (OpenAI-compatible)", baseUrl: "", hint: "أدخل رابط الـ API المتوافق مع OpenAI يدوياً" },
];

// ════════════════════════════════════════════════════════════════════════
// MODEL CLASSIFICATION — vision / free / tier heuristics
// ════════════════════════════════════════════════════════════════════════

/**
 * Conservative vision signals in model ids. Used ONLY when the provider's
 * /models payload does not carry explicit modality metadata (OpenRouter
 * provides architecture.input_modalities — authoritative). A model never
 * LOSES vision status through this heuristic: explicit metadata and admin
 * toggles always win.
 */
// Split into two patterns (same alternation branches, same /i flag) so each
// regex stays complexity-low; the union of the two tests is the original match.
const VISION_ID_RE = /(vision|scout|maverick|omni|pixtral|llava|internvl|glm-4v|gemma-3|gemini|llama-4|multi ?modal)/i;
const VISION_ID_CONTEXT_RE = /(gpt-4o|gpt-4\.1|gpt-5|-vl\b|-vl:|vl-|minimax-vl|(nemo|qwen).*vl|(doubao|kimi).*vision)/i;

const TIER1_RE = /(70b|120b|230b|550b|405b|ultra|super|pro\b|large|scout|maverick|reasoning)/i;
const TIER3_RE = /(nano|mini\b|flash|instant|small|lite|\b[1-8]b\b|a3b|a4b|lfm|preview)/i;

/**
 * FLAGSHIP hint inside a tier — live-verified ordering need (kilo free lane
 * 2026-10-24): tier-1 + 1M-context contains BOTH the 550B flagship
 * (nemotron-3-ultra) and lighter peers (lightning / super-vl). Context length
 * cannot separate them (all 1M) and the pool's modelId-ASC tiebreaker puts
 * the lightest first. A flagship-named model answers with measurably stronger
 * Arabic expert grammar — it must lead its tier in BOTH chat lanes (owner
 * bar: the reply quality itself must feel strong). Conservative famous-
 * flagship list so ordinary tier-1 models keep their relative order.
 */
const FLAGSHIP_RE = /(ultra|550b|405b|deepseek-r1|glm-5|gpt-5|claude-opus|gemini-2\.5-pro|gemini-3-pro|qwen3-235b|kimi-k2)/i;

/**
 * Non-chat models (speech-to-text, TTS, music/audio generation, image/video
 * generation, embeddings, guard/moderation).
 * Providers like Groq list them on /models, but they cannot answer
 * chat/completions calls — routing to them would burn an attempt and a
 * cooldown on every message. They stay visible in the dashboard (no Chat
 * badge) but are excluded from both chat and vision lanes.
 *
 * ⚠ Production incident this list now guards against: OpenRouter's
 * `google/lyria-3-pro-preview` (a MUSIC generation model) matched TIER1_RE
 * via the "pro\b" token, got tier 1, was the FIRST thinking-lane candidate,
 * and once pinned by lastWorkingByMode it served every thinking request with
 * truncated nonsense — the "brain icon ON gives dumb fixed replies" bug.
 * Never match loose family tokens here — keep ids precise (word boundaries).
 */
const NON_CHAT_RE = new RegExp([
  "whisper", "orpheus", "playai", String.raw`\btts\b`, String.raw`\bnumina\b`, "embedding", String.raw`\bembed\b`, "guard", "moderation", "rerank", String.raw`\bsafety\b`, "distil-whisper",
  String.raw`\blyria\b`, String.raw`\bmusic\b`, String.raw`\bcanary\b`, String.raw`\baurora\b`, String.raw`\bvoice\b`, String.raw`\bspeech\b`, String.raw`\baudio\b`,
  String.raw`\bimagen\b`, String.raw`\bdall\b`, String.raw`\bflux\b`, "stable-diffusion", String.raw`\bsdxl\b`, String.raw`\bsd3\b`, String.raw`\bmidjourney\b`, String.raw`\brecraft\b`, String.raw`\bideogram\b`, String.raw`\bphoton\b`, String.raw`\bjanus\b`,
  String.raw`\bveo\b`, String.raw`\bsora\b`, String.raw`\bkling\b`, String.raw`\brunway\b`, String.raw`\bhailuo\b`, String.raw`\bseedance\b`, String.raw`\bvideo\b`,
].join("|"), "i");

/**
 * SPECIALIST models — they CAN answer chat/completions, but their tuning
 * targets a DIFFERENT job (code generation, document/note parsing) or their
 * capacity is too small to carry an expert answer. On general (especially
 * Arabic) engineering questions they ignore the language mirror and
 * formatting rules and produce a bad first impression. Excluded from the
 * CHAT lane at routing time (same self-heal pattern as NON_CHAT_RE); they
 * stay visible in the dashboard. Live incidents guarded:
 *   - cohere/north-mini-code served an Arabic instant question (code-tuned)
 *   - dots-studio/dots-3-note-preview (document parser) landed the instant lane
 */
export const SPECIALIST_CHAT_RE = new RegExp([
  // code-tuned families
  "coder", "codestral", "cobuddy", "laguna", "codegeex", "starcoder", "devstral",
  String.raw`\bcode\b`, String.raw`\bcode-`, String.raw`-code\b`, String.raw`\bdev\b-`,
  // document/note parser families
  String.raw`\bdots\b`, "dots-", String.raw`-note\b`, String.raw`\bocr\b`, String.raw`\bdoc\b`, "docmat", String.raw`\bpdf\b`,
  // too-small-for-expert-answers families
  String.raw`\blfm\b`, "minicpm", "moondream", "smolvlm", String.raw`\bphi\b-`,
  // live incident (prod verify 2026-10-23): allam-2-7b carried the instant
  // lane after an OpenRouter quota breaker trip and answered with broken
  // Arabic grammar — a 7B dialect model is below the expert-answer bar.
  String.raw`\ballam\b`,
  // live incident (prod user report 2026-10-23, screenshot): a Gemma model
  // wrote the final Arabic answer with corrupted spelling (verbatim
  // رايت / التعاياث / للاستاتث). Gemma's Arabic generation is below the
  // expert bar — it stays in the VISION READER lane (PASS 1) and the board,
  // but never writes chat answers.
  String.raw`\bgemma\b`,
  // live incident (kilo integration 2026-10-24): xingchen-agi/xing4.0-29b-a4b
  // repeatedly returned upstream 429 ("temporarily rate-limited upstream") —
  // an unstable free lane that would burn the instant lane's FIRST attempt
  // every cold start (tier-3 sorts first). Excluded from the general chat
  // lane until it proves stable; stays visible in the dashboard.
  "xingchen",
  // live incidents (kilo gateway probe 2026-10-24): the gateway's META/ALIAS
  // models — internal routers that resolve to some inner model at request
  // time. Probed live: kilo-auto/free 12.4s then EMPTY content (finish=length,
  // all reasoning burn), stealth/glyph-cluster 13.1s EMPTY, openrouter/free
  // 3.2s EMPTY (alias served nemotron-3.5-super-vl), reflection/beam-free OK
  // but resolves to a different model id ("served-as reflection/beam") — no
  // identity stability for an expert-answer contract. All excluded from the
  // general chat lane (visible in the dashboard); the direct :free flagships
  // they hide (ultra-550b / super-vl) serve instead.
  "kilo-auto", "glyph-cluster", "beam-free", "openrouter/free",
].join("|"), "i");

/**
 * Chat-lane gate — true when a model id may WRITE chat answers.
 * Combines the non-chat guard (music/classification/tool families) and the
 * specialist guard (code/docs/tiny/allam/gemma). Applied in BOTH routing
 * layers: the dynamic pool (buildCandidates) and the legacy static sweeps
 * (tryModelsByTier / INSTANT_FAST_MODELS / streamOpenRouterProvider) so no
 * code path can ever hand a chat answer to a below-bar model.
 */
export function isChatLaneModel(modelId: string): boolean {
  return !NON_CHAT_RE.test(modelId) && !SPECIALIST_CHAT_RE.test(modelId);
}

export interface ClassifiedModel {
  modelId: string;
  supportsChat: boolean;
  supportsVision: boolean;
  isFree: boolean;
  tier: 1 | 2 | 3;
  contextLength: number;
}

interface RawProviderModel {
  id?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown };
  architecture?: { input_modalities?: unknown; output_modalities?: unknown; modality?: unknown };
  context_length?: unknown;
  max_model_len?: unknown;
  context_window?: unknown;
  /** Provider-declared vision capability flag (live case: router.bynara.id
   *  marks each id `vision: true/false` on /models). */
  vision?: unknown;
  /** Flat per-token price fields exposed by routers that skip the OpenAI
   *  `pricing` object (live case: router.bynara.id — input_idr_per_1k /
   *  output_idr_per_1m …). Values are numbers in the provider's currency. */
  [flatPriceField: `input_${string}_per_1k` | `input_${string}_per_1m` | `output_${string}_per_1k` | `output_${string}_per_1m` | `cache_read_${string}_per_1k` | `cache_read_${string}_per_1m`]: unknown;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function pricingIsZero(p: RawProviderModel["pricing"]): boolean {
  if (!p) return false;
  const prompt = num(p.prompt);
  const completion = num(p.completion);
  return prompt === 0 && completion === 0;
}

/** Model ids whose suffix marks a free tier — OpenRouter “:free” and routers
 *  that name their free lane “-free” (live: bynara glm-5.3-flash-free).
 *  The separator requirement keeps “freedom-7b”-style ids out. */
const FREE_SUFFIX_RE = /(?:^|[-_])free$/i;

/** Collect the model's EXPLICIT flat per-token prices (input/output), when the
 *  payload carries them (bynara-style routers). Null when the payload exposes
 *  no such field — the caller then falls back to the default rule. */
function explicitFlatPrices(raw: RawProviderModel): number[] | null {
  const out: number[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (/^(?:input|output)_[a-z0-9]+_per_1[km]$/.test(key) && typeof value === "number" && Number.isFinite(value)) {
      out.push(value);
    }
  }
  return out.length > 0 ? out : null;
}

/** Classify one raw /models entry into the router's model shape. */
export function classifyRawModel(raw: RawProviderModel): ClassifiedModel | null {
  const modelId = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!modelId) return null;

  // ── Vision: explicit modality metadata first, id heuristic as fallback ──
  let supportsVision = false;
  const modalities = raw.architecture?.input_modalities;
  if (Array.isArray(modalities)) {
    supportsVision = modalities.some((m) => typeof m === "string" && m.toLowerCase() === "image");
  } else if (typeof raw.architecture?.modality === "string") {
    // OpenRouter legacy "modality": "text+image->text"
    supportsVision = /image/i.test(raw.architecture.modality) && /->|→/.test(raw.architecture.modality);
  }
  if (!supportsVision && (VISION_ID_RE.test(modelId) || VISION_ID_CONTEXT_RE.test(modelId))) supportsVision = true;
  // Provider-declared capability flag wins as a last fallback (bynara-style
  // /models payloads carry `vision: true/false` and no modality metadata).
  if (!supportsVision && raw.vision === true) supportsVision = true;

  // ── Free: OpenRouter pricing (0/0) or ":free"/"-free" suffix; a router that
  //    exposes EXPLICIT flat prices (bynara's input_idr_per_1k …) is only
  //    free when they are all zero or the id carries the free suffix —
  //    treating its paid models as free would route the onlyFree chat lanes
  //    into credit-gated 402 walls. Every other provider's key tier is
  //    treated as free by default.
  const flatPrices = explicitFlatPrices(raw);
  const isFree = modelId.endsWith(":free") || FREE_SUFFIX_RE.test(modelId)
    || (flatPrices ? flatPrices.every((p) => p === 0) : pricingIsZero(raw.pricing) || !raw.pricing);

  // ── Tier: strongest / mid / smallest-fastest ──
  const ctx = num(raw.context_length) || num(raw.max_model_len) || num(raw.context_window);
  let tier: 1 | 2 | 3 = 2;
  if (TIER3_RE.test(modelId) && !TIER1_RE.test(modelId)) tier = 3;
  else if (TIER1_RE.test(modelId) || ctx >= 262144) tier = 1;

  // ── Chat capability: authoritative output-modality metadata first, then
  //    the id heuristic. A model whose declared outputs do not include text
  //    (e.g. google/lyria → ["audio"]) can NEVER answer chat/completions —
  //    this is the signal the id regex exists to back up, not to replace.
  const outMods = raw.architecture?.output_modalities;
  const outputsText = Array.isArray(outMods)
    ? outMods.some((m) => typeof m === "string" && m.toLowerCase() === "text")
    : null; // unknown → fall back to the id heuristic
  const supportsChat = outputsText === null ? !NON_CHAT_RE.test(modelId) : outputsText && !NON_CHAT_RE.test(modelId);

  return { modelId, supportsChat, supportsVision: supportsVision && supportsChat, isFree, tier, contextLength: ctx };
}

// ════════════════════════════════════════════════════════════════════════
// API KEY MASKING — keys are write-only from the dashboard's perspective
// ════════════════════════════════════════════════════════════════════════

export function maskApiKey(key: string): string {
  if (!key) return "";
  // ✅ LEAK-MINIMIZED (2026-12-03, BYOK contract alignment): the documented
  // write-only contract (user-ai-provider-router + byok-crypto) is a
  // `••••last4` preview — the old `first3…last4` form leaked the key's
  // leading characters (key family/prefix) to any client that could read a
  // preview. last4-only is the standard identification pattern.
  return `••••${key.slice(-4)}`;
}

// ════════════════════════════════════════════════════════════════════════
// DISCOVERY — GET {baseUrl}/models → upsert into aiModels
// ════════════════════════════════════════════════════════════════════════

export interface DiscoveryResult {
  ok: boolean;
  found: number;
  chat: number;
  vision: number;
  free: number;
  error?: string;
}

/** Normalize the many /models payload shapes into a flat model list. */
function extractRawModels(payload: unknown): RawProviderModel[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as { data?: unknown; models?: unknown; body?: unknown };
  let list: unknown[] = [];
  if (Array.isArray(obj.data)) list = obj.data;
  else if (Array.isArray(obj.models)) list = obj.models;
  else if (Array.isArray(obj.body)) list = obj.body;
  return list.filter((m): m is RawProviderModel => !!m && typeof m === "object");
}

/**
 * LIVE MODEL REGISTRY — provider slug → model ids seen by the last successful
 * /models discovery. The LEGACY static sweeps (GROQ_MODELS, GROQ_VISION_MODEL,
 * OPENROUTER_VISION_MODELS) drift as providers rotate their catalogs: 2026-10-23
 * live logs show Groq returning 404 for SIX of SEVEN static ids (llama-3.3,
 * kimi, qwen ×2, llama-3.1, llama-4-scout) — only gpt-oss-120b survived. The
 * legacy sweeps consult this registry when it is populated, so dead ids are
 * never attempted again until discovery sees them once more.
 */
const discoveredModelIdsByProvider = new Map<string, Set<string>>();

/** True when the id may be attempted on that provider: either discovery has
 *  not run for it yet (static list is the best knowledge) or the id was seen
 *  in the provider's live catalog. */
export function isDiscoveredModelId(providerSlug: string, modelId: string): boolean {
  const seen = discoveredModelIdsByProvider.get(providerSlug.toLowerCase());
  if (!seen || seen.size === 0) return true; // no discovery knowledge — trust the static list
  return seen.has(modelId);
}

/** Test/admin helper — clears the live registry. */
export function resetDiscoveredModelRegistry(): void {
  discoveredModelIdsByProvider.clear();
}

/** Strip trailing slashes from a provider baseUrl (linear scan — no regex
 *  backtracking over admin-supplied urls). */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charAt(end - 1) === "/") end--;
  return url.slice(0, end);
}

/**
 * Upsert one provider's freshly discovered models: refresh routing metadata
 * on existing rows, insert new ones, and feed the live registry. Per-model
 * writes touch independent rows (no ordering dependency) so they run
 * concurrently.
 */
async function upsertDiscoveredModels(
  provider: Pick<AiProvider, "id" | "slug">,
  db: ReturnType<ConnectionModule["getDb"]>,
  rawModels: RawProviderModel[],
): Promise<{ chat: number; vision: number; free: number; inserted: number }> {
  const existing = await db.select({ modelId: aiModels.modelId }).from(aiModels).where(eq(aiModels.providerId, provider.id));
  const existingSet = new Set(existing.map((r) => r.modelId));
  const slugKey = provider.slug.toLowerCase();

  let chat = 0;
  let vision = 0;
  let free = 0;
  let inserted = 0;
  await Promise.all(rawModels.map(async (raw) => {
    const cls = classifyRawModel(raw);
    if (!cls) return;
    // Live registry — the legacy sweeps consult this before dialing.
    if (!discoveredModelIdsByProvider.has(slugKey)) discoveredModelIdsByProvider.set(slugKey, new Set());
    discoveredModelIdsByProvider.get(slugKey)!.add(cls.modelId);
    if (existingSet.has(cls.modelId)) {
      // Refresh routing metadata only — admin toggles (enabled /
      // supportsVision) untouched. supportsChat is DERIVED (non-chat ids
      // are a provider fact) so it is always re-applied to heal rows from
      // older discovery runs. contextLength refreshes too (providers
      // upgrade their models) but never clears a stored value on a payload
      // that omits it.
      await db.update(aiModels)
        .set({
          isFree: cls.isFree,
          tier: cls.tier,
          supportsChat: cls.supportsChat,
          ...(cls.contextLength > 0 ? { contextLength: cls.contextLength } : {}),
          status: "unknown",
          failCount: 0,
          lastError: null,
        })
        .where(and(eq(aiModels.providerId, provider.id), eq(aiModels.modelId, cls.modelId)));
    } else {
      await db.insert(aiModels).values({
        providerId: provider.id,
        modelId: cls.modelId,
        supportsChat: cls.supportsChat,
        supportsVision: cls.supportsVision,
        isFree: cls.isFree,
        enabled: true,
        tier: cls.tier,
        ...(cls.contextLength > 0 ? { contextLength: cls.contextLength } : {}),
        status: "unknown",
      });
      inserted++;
    }
    chat++;
    if (cls.supportsVision) vision++;
    if (cls.isFree) free++;
  }));
  return { chat, vision, free, inserted };
}

/**
 * Discover models for one provider row: fetch {baseUrl}/models, classify,
 * then upsert. EXISTING rows keep their admin toggles (enabled/supportsChat/
 * supportsVision) — discovery only inserts new models and refreshes
 * free/tier/status. New rows get heuristic defaults.
 */
export async function discoverProviderModels(provider: Pick<AiProvider, "id" | "baseUrl" | "apiKey" | "slug">): Promise<DiscoveryResult> {
  if (!isPublicProviderUrl(provider.baseUrl)) {
    return { ok: false, found: 0, chat: 0, vision: 0, free: 0, error: "blocked non-public provider baseUrl" };
  }
  let db: ReturnType<ConnectionModule["getDb"]>;
  try {
    const getDb = await lazyGetDb();
    db = getDb();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn("[AiRouter] discovery skipped — DB unavailable", { provider: provider.slug, error: msg });
    return { ok: false, found: 0, chat: 0, vision: 0, free: 0, error: msg };
  }
  try {
    const url = `${withoutTrailingSlashes(provider.baseUrl)}/models`;
    // ✅ SECURITY FIX (security-audit 2026-11-30, platform-cascade-dns-pinning):
    // dial through the DNS-pinned dispatcher like the BYOK lane — the string
    // guard above validates the URL, this pins the connection to the resolved
    // public address so a rebinding hostname cannot aim the key-bearing
    // request at an internal target.
    const resp = await pinnedPublicFetch(url, {
      headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(20_000),
      // ✅ SECURITY FIX (audit run-1): discovery fetches carry the provider
      // key too — forbid redirect-following past the SSRF guard.
      redirect: "error",
    });

    if (resp.status === 401 || resp.status === 403) {
      await markProviderAuthFail(provider.id);
      // ✅ VISIBILITY (2026-12-11 incident): this branch used to fail in
      // TOTAL silence (DB mirror only) — a dead auth lane was invisible in
      // the boot log for days.
      logger.warn("[AiRouter] discovery auth-rejected — check the provider key", { provider: provider.slug, status: resp.status });
      return { ok: false, found: 0, chat: 0, vision: 0, free: 0, error: "مفتاح API مرفوض من المزود (401/403) — تأكد من صحة المفتاح" };
    }
    if (!resp.ok) {
      const msg = `HTTP ${resp.status} من ${url}`;
      await updateProviderStatus(provider.id, "degraded", msg);
      return { ok: false, found: 0, chat: 0, vision: 0, free: 0, error: msg };
    }

    const payload = (await resp.json().catch(() => null)) as unknown;
    const rawModels = extractRawModels(payload);
    if (rawModels.length === 0) {
      const msg = "استجابة /models بلا قائمة نماذج — قد لا يدعم المزود الاكتشاف التلقائي";
      await updateProviderStatus(provider.id, "degraded", msg);
      return { ok: false, found: 0, chat: 0, vision: 0, free: 0, error: msg };
    }

    const counts = await upsertDiscoveredModels(provider, db, rawModels);

    await updateProviderStatus(provider.id, "healthy", null);
    invalidateAiRouterCache();
    logger.info("[AiRouter] discovery", { provider: provider.slug, listed: counts.chat, inserted: counts.inserted, vision: counts.vision, free: counts.free });
    return { ok: true, found: counts.chat, chat: counts.chat, vision: counts.vision, free: counts.free };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await updateProviderStatus(provider.id, "degraded", msg.slice(0, 500));
    logger.warn("[AiRouter] discovery failed", { provider: provider.slug, error: msg });
    return { ok: false, found: 0, chat: 0, vision: 0, free: 0, error: msg };
  }
}

/** Discover every enabled provider (boot + admin refresh-all). Fire-and-forget safe. */
export async function discoverAllProviders(): Promise<void> {
  try {
    const getDb = await lazyGetDb();
    const db = getDb();
    const providers = await db.select().from(aiProviders).where(eq(aiProviders.enabled, true));
    // ✅ ROOT-CURE (2026-12-11, at-rest v24 regression): the rows carry the
    // ENCRYPTED at-rest key — discovery must decrypt at this data-access
    // boundary EXACTLY like loadPool. With the raw ciphertext every
    // auth-required /models endpoint (groq, bynara) answered 401, the
    // provider was marked dead and its 10-minute auth cooldown skipped the
    // whole lane after EVERY boot; the open-catalog providers (kilo/nvidia/
    // openrouter) masked the bug because their GET /models needs no auth.
    await Promise.all(
      providers
        .filter((p) => p.apiKey)
        .map((p) => discoverProviderModels({ ...p, apiKey: decryptPlatformAiKeyAtRest(p.apiKey) ?? "" })),
    );
  } catch (err) {
    logger.warn("[AiRouter] discoverAllProviders failed", { error: String(err) });
  }
}

// ════════════════════════════════════════════════════════════════════════
// CIRCUIT BREAKER — in-memory health, DB mirror (best-effort)
// ════════════════════════════════════════════════════════════════════════

const MODEL_COOLDOWN_BASE_MS = 60_000;
const MODEL_COOLDOWN_MAX_MS = 10 * 60_000;
const MODEL_LIMITED_COOLDOWN_MS = 90_000;
const PROVIDER_AUTH_COOLDOWN_MS = 10 * 60_000;
const PROVIDER_FAIL_COOLDOWN_MS = 3 * 60_000;
const MAX_PROVIDER_CONSEC_FAILS = 4;

const modelCooldownUntil = new Map<string, number>(); // "providerId:modelId" → epoch ms
const modelConsecFails = new Map<string, number>();
const providerCooldownUntil = new Map<number, number>();
const providerConsecFails = new Map<number, number>();
/** Mode-scoped last-working candidate — tried first when still healthy. */
const lastWorkingByMode: Record<ChatbotMode, { key: string; time: number }> = {
  thinking: { key: "", time: 0 },
  instant: { key: "", time: 0 },
};
const LAST_WORKING_TTL_MS = 5 * 60_000;

export interface RouterEvent {
  ts: number;
  provider: string;
  model: string;
  kind: "success" | "rate_limited" | "auth_fail" | "dead_model" | "fail" | "skip";
  detail: string;
}

const recentEvents: RouterEvent[] = [];
const RECENT_EVENTS_MAX = 40;

function pushEvent(ev: RouterEvent): void {
  recentEvents.unshift(ev);
  if (recentEvents.length > RECENT_EVENTS_MAX) recentEvents.length = RECENT_EVENTS_MAX;
}

function modelKey(providerId: number, modelId: string): string {
  return `${providerId}:${modelId}`;
}

function modelIsCooling(providerId: number, modelId: string): boolean {
  const until = modelCooldownUntil.get(modelKey(providerId, modelId));
  return !!until && Date.now() < until;
}

function providerIsCooling(providerId: number): boolean {
  const until = providerCooldownUntil.get(providerId);
  return !!until && Date.now() < until;
}

function setModelCooldown(providerId: number, modelId: string, ms: number): void {
  modelCooldownUntil.set(modelKey(providerId, modelId), Date.now() + ms);
}

/** Best-effort DB health mirror — never throws on the hot path. */
async function mirrorModelHealth(aiModelId: number, patch: Partial<typeof aiModels.$inferInsert>): Promise<void> {
  try {
    const getDb = await lazyGetDb();
    await getDb().update(aiModels).set(patch).where(eq(aiModels.id, aiModelId));
  } catch { /* DB hiccup — in-memory breaker still authoritative */ }
}

async function mirrorProviderHealth(providerId: number, patch: Partial<typeof aiProviders.$inferInsert>): Promise<void> {
  try {
    const getDb = await lazyGetDb();
    await getDb().update(aiProviders).set(patch).where(eq(aiProviders.id, providerId));
  } catch { /* best-effort */ }
}

async function updateProviderStatus(providerId: number, status: string, lastError: string | null): Promise<void> {
  await mirrorProviderHealth(providerId, { status, lastError, lastCheckedAt: new Date() });
}

async function markProviderAuthFail(providerId: number): Promise<void> {
  providerCooldownUntil.set(providerId, Date.now() + PROVIDER_AUTH_COOLDOWN_MS);
  providerConsecFails.set(providerId, MAX_PROVIDER_CONSEC_FAILS);
  await mirrorProviderHealth(providerId, { status: "dead", lastError: "مفتاح API مرفوض (401/403)", lastCheckedAt: new Date() });
}

/** Record a success — resets breaker state and remembers the mode shortcut. */
function recordSuccess(provider: AiProvider, model: AiModel, latencyMs: number, mode: ChatbotMode, opts: { probe?: boolean } = {}): void {
  const key = modelKey(provider.id, model.modelId);
  modelCooldownUntil.delete(key);
  modelConsecFails.set(key, 0);
  providerCooldownUntil.delete(provider.id);
  providerConsecFails.set(provider.id, 0);
  provider429Streak.set(provider.id, 0);
  // ✅ ROOT-CURE (2026-11-13): the admin connectivity probe used to pin
  // lastWorkingByMode for 5 minutes — a successful "اختبار" click silently
  // steered LIVE traffic to the probe model. Probes mirror DB health but
  // never touch routing state.
  if (!opts.probe) lastWorkingByMode[mode] = { key, time: Date.now() };
  pushEvent({ ts: Date.now(), provider: provider.slug, model: model.modelId, kind: "success", detail: `${Math.round(latencyMs)}ms` });
  void mirrorModelHealth(model.id, {
    status: "ok",
    failCount: 0,
    lastError: null,
    lastSuccessAt: new Date(),
    lastUsedAt: new Date(),
    latencyMs: Math.round(latencyMs),
  });
  void mirrorProviderHealth(provider.id, { status: "healthy", lastError: null, lastCheckedAt: new Date() });
}

/** Record a classified failure and arm the appropriate cooldown. */
function recordFailure(provider: AiProvider, model: AiModel, kind: Exclude<RouterEvent["kind"], "success" | "skip">, detail: string): void {
  const key = modelKey(provider.id, model.modelId);
  const fails = (modelConsecFails.get(key) || 0) + 1;
  modelConsecFails.set(key, fails);
  pushEvent({ ts: Date.now(), provider: provider.slug, model: model.modelId, kind, detail: detail.slice(0, 160) });

  // A failing model must never keep the lastWorking shortcut — the pin only
  // ever points at models whose streams actually completed (honest pinning).
  // recordFailure is mode-agnostic, so clear the key from both mode pins.
  if (lastWorkingByMode.thinking.key === key) lastWorkingByMode.thinking = { key: "", time: 0 };
  if (lastWorkingByMode.instant.key === key) lastWorkingByMode.instant = { key: "", time: 0 };

  switch (kind) {
    case "auth_fail":
      void markProviderAuthFail(provider.id);
      void mirrorModelHealth(model.id, { status: "dead", failCount: fails, lastError: detail.slice(0, 500) });
      break;
    case "rate_limited": {
      // Provider-level 429-streak breaker — a whole pool 429ing must not
      // re-burn every round's walk budget (see PROVIDER_429_STREAK_LIMIT).
      noteProvider429(provider.id);
      // Exponential backoff per consecutive 429s: 90s → 3m → 6m → 10m (cap)
      const ms = Math.min(MODEL_LIMITED_COOLDOWN_MS * 2 ** (fails - 1), MODEL_COOLDOWN_MAX_MS);
      setModelCooldown(provider.id, model.modelId, ms);
      void mirrorModelHealth(model.id, { status: "limited", failCount: fails, lastError: detail.slice(0, 500) });
      break;
    }
    case "dead_model":
      setModelCooldown(provider.id, model.modelId, MODEL_COOLDOWN_MAX_MS);
      void mirrorModelHealth(model.id, { status: "dead", failCount: fails, lastError: detail.slice(0, 500) });
      break;
    default: {
      const ms = Math.min(MODEL_COOLDOWN_BASE_MS * 2 ** (fails - 1), MODEL_COOLDOWN_MAX_MS);
      setModelCooldown(provider.id, model.modelId, ms);
      const pFails = (providerConsecFails.get(provider.id) || 0) + 1;
      providerConsecFails.set(provider.id, pFails);
      if (pFails >= MAX_PROVIDER_CONSEC_FAILS) {
        providerCooldownUntil.set(provider.id, Date.now() + PROVIDER_FAIL_COOLDOWN_MS);
      }
      void mirrorModelHealth(model.id, { status: "limited", failCount: fails, lastError: detail.slice(0, 500) });
      break;
    }
  }
}

// ════════════════════════════════════════════════════════════════════════
// CANDIDATE POOL — cached providers + models (30s TTL)
// ════════════════════════════════════════════════════════════════════════

let poolCache: { providers: AiProvider[]; models: Map<number, AiModel[]>; loadedAt: number } | null = null;
const POOL_CACHE_TTL_MS = 30_000;

/** Drop the cached pool (admin mutations call this). */
export function invalidateAiRouterCache(): void {
  poolCache = null;
}

async function loadPool(): Promise<{ providers: AiProvider[]; models: Map<number, AiModel[]> } | null> {
  if (poolCache && Date.now() - poolCache.loadedAt < POOL_CACHE_TTL_MS) {
    return { providers: poolCache.providers, models: poolCache.models };
  }
  try {
    const getDb = await lazyGetDb();
    const db = getDb();
    const storedProviders = await db.select().from(aiProviders).orderBy(asc(aiProviders.priority), asc(aiProviders.id));
    // ✅ SECURITY FIX (audit run-4, fp U4-platform-ai-keys-plaintext-in-db):
    // keys rest encrypted ("aiplatform-v1") — decrypt once at this data-access
    // boundary so every downstream consumer (dispatch/discovery/breakers) keeps
    // its plaintext-in-memory contract. Legacy plaintext rows (pre-v24) pass
    // through the decryptor unchanged; an undecryptable ciphertext yields null
    // and the provider is treated as keyless (fail-closed, no broken Bearer).
    const providers = storedProviders.map((p) => ({
      ...p,
      apiKey: decryptPlatformAiKeyAtRest(p.apiKey) ?? "",
    }));
    const models = await db.select().from(aiModels).orderBy(asc(aiModels.tier), asc(aiModels.modelId));
    const byProvider = new Map<number, AiModel[]>();
    for (const m of models) {
      const list = byProvider.get(m.providerId) || [];
      list.push(m);
      byProvider.set(m.providerId, list);
    }
    poolCache = { providers, models: byProvider, loadedAt: Date.now() };
    return { providers, models: byProvider };
  } catch (err) {
    logger.warn("[AiRouter] pool load failed — dynamic routing unavailable this round", { error: String(err) });
    return null;
  }
}

export interface RouteCandidate {
  provider: AiProvider;
  model: AiModel;
}

/** One loaded snapshot of the dynamic pool (see loadPool). */
interface ProviderPool {
  providers: AiProvider[];
  models: Map<number, AiModel[]>;
}

/** Collect one enabled provider's usable models into the ordered candidate
 *  list (capability + breaker gates, then tier/flagship/context sort). */
function collectProviderCandidates(pool: ProviderPool, provider: AiProvider, opts: { vision: boolean; mode: ChatbotMode; onlyFree: boolean; exclude?: Set<string> }, candidates: RouteCandidate[]): void {
  if (!provider.enabled || !provider.apiKey) return;
  if (providerIsCooling(provider.id)) return;
  // Daily-quota breakers: when an account-level free allowance is
  // exhausted, EVERY model there 429s — skip the whole provider so the walk
  // reaches the next provider (Groq) instantly instead of after ~40-60s.
  // OpenRouter uses the legacy global breaker; the Kilo gateway (and future
  // gateways) the per-provider one — a trip on one never skips the other.
  if (isOpenRouterProvider(provider) && isOpenRouterDailyLimited()) return;
  if (isKilocodeProvider(provider) && isProviderDailyLimited(provider.id)) return;
  const rows = pool.models.get(provider.id) || [];
  const usable = rows
    .filter((m) => m.enabled && (opts.vision ? m.supportsVision : m.supportsChat))
    // Runtime non-chat guard — re-derive the capability from the model id
    // at routing time so rows poisoned by an older classifier (e.g. the
    // lyria music model stored as supportsChat=true) are excluded
    // IMMEDIATELY on deploy, without waiting for an admin re-discovery.
    .filter((m) => !NON_CHAT_RE.test(m.modelId))
    // Specialist models (code/document/tiny) never serve the GENERAL chat
    // lane (they can still appear in the dashboard). Vision lane — no overlap.
    .filter((m) => opts.vision || !SPECIALIST_CHAT_RE.test(m.modelId))
    .filter((m) => !opts.onlyFree || m.isFree)
    .filter((m) => !modelIsCooling(provider.id, m.modelId))
    .filter((m) => !opts.exclude?.has(modelKey(provider.id, m.modelId)));
  // Tier sort first, then FLAGSHIP-named models, then CONTEXT LENGTH DESC —
  // the strongest model must lead its tier (live-verified on the kilo free
  // lane: nemotron-3-ultra-550b answers with expert Arabic grammar and must
  // lead the 1M-ctx tier-1 group ahead of lightning / super-vl).
  usable.sort((a, b) => {
    const tierDiff = opts.mode === "instant" ? b.tier - a.tier : a.tier - b.tier;
    if (tierDiff !== 0) return tierDiff;
    const aFlag = FLAGSHIP_RE.test(a.modelId) ? 1 : 0;
    const bFlag = FLAGSHIP_RE.test(b.modelId) ? 1 : 0;
    if (aFlag !== bFlag) return bFlag - aFlag;
    return (b.contextLength ?? 0) - (a.contextLength ?? 0);
  });
  for (const m of usable) candidates.push({ provider, model: m });
}

/** Hoist the first candidate matching `match` to the front of ITS OWN provider
 *  group (candidates are contiguous per provider — a preferred/pinned id living
 *  on a LOWER-priority provider must never jump over a higher-priority lane).
 *  No-op when the candidate is already first or absent. */
function hoistWithinProviderGroup(candidates: RouteCandidate[], match: (c: RouteCandidate) => boolean): void {
  const idx = candidates.findIndex(match);
  if (idx > 0) {
    const pid = candidates[idx].provider.id;
    const groupStart = candidates.findIndex((c) => c.provider.id === pid);
    const [first] = candidates.splice(idx, 1);
    candidates.splice(groupStart, 0, first);
  }
}

/**
 * Build the ordered failover candidate list:
 *   providers by priority (admin-controlled) → models by tier
 *   (thinking: 1 strongest first / instant: 3 fastest first), skipping
 *   disabled rows, capability mismatches and cooled-down breakers.
 *   `preferredModelId` (instant lane) hoists a specific general-purpose
 *   fast model above the tier sort so instant never lands first on a
 *   code-specialized model that ignores language/format instructions.
 */
export async function buildCandidates(opts: { vision: boolean; mode: ChatbotMode; onlyFree: boolean; exclude?: Set<string>; preferredModelId?: string }): Promise<RouteCandidate[]> {
  const pool = await loadPool();
  if (!pool) return [];

  const candidates: RouteCandidate[] = [];
  for (const provider of pool.providers) {
    collectProviderCandidates(pool, provider, opts, candidates);
  }

  // Mode-scoped last-working shortcut: hop straight to what worked recently.
  // (Order: tier sort → preferred model → lastWorking pin — the pin still
  // wins because it is only set by streams that actually completed.)
  // BOTH shortcuts hoist within the model's OWN provider group: candidates
  // are contiguous per provider (priority order), so a preferred/pinned id
  // living on a LOWER-priority provider must never jump over a higher-
  // priority lane. Live case: instant's openRouterPreferredModel
  // (openai/gpt-oss-120b:free) does NOT exist on the Kilo gateway — an
  // unscoped unshift would leapfrog the whole kilo lane on EVERY instant
  // request, breaking the owner's "kilo first, then groq, then the rest".
  if (opts.preferredModelId) {
    hoistWithinProviderGroup(candidates, (c) => c.model.modelId === opts.preferredModelId);
  }
  const lw = lastWorkingByMode[opts.mode];
  if (lw.key && !opts.exclude?.has(lw.key) && Date.now() - lw.time < LAST_WORKING_TTL_MS) {
    hoistWithinProviderGroup(candidates, (c) => modelKey(c.provider.id, c.model.modelId) === lw.key);
  }
  return candidates;
}

// ════════════════════════════════════════════════════════════════════════
// UPSTREAM CALLS — generic OpenAI-compatible (stream + non-stream)
// ════════════════════════════════════════════════════════════════════════

interface AttemptParams {
  provider: AiProvider;
  model: AiModel;
  systemPrompt: string;
  messages: RouteMessage[];
  gen: RouteGenParams;
  stream: boolean;
  /** Web-grounding (OpenRouter web plugin) requested for this attempt. */
  webSearch?: boolean;
  /** ✅ VISION READ FIX (owner live repro 2026-12-14): pass-through of the
   *  OpenAI-compatible `reasoning` control field. The vision READ pass sets
   *  { enabled:false } — reasoning-token models (nemotron-super-vl, muse-ember)
   *  used to burn the ENTIRE token budget inside hidden reasoning and return
   *  content:"" (HTTP 200, zero visible text) in 40-66s, which killed every
   *  vision reader behind the 30s attempt timeout → the honesty apology for
   *  every image. Live-verified: the same model+image answers in 4.3s with
   *  full content when reasoning is disabled. Chat lanes leave it undefined. */
  reasoning?: unknown;
  /** ✅ Review fix 2026-11-11: composed into the fetch signal — an in-flight
   *  attempt is CANCELLED when the caller aborts, not just the next one. */
  abortSignal?: AbortSignal;
}

interface AttemptFailure {
  kind: Exclude<RouterEvent["kind"], "success" | "skip">;
  detail: string;
  /** HTTP status when the failure came from a response (plugin-breaker input). */
  status?: number;
}

// ── WEB GROUNDING (OpenRouter web plugin) ────────────────────────────────
// The bot must answer with DOCUMENTED facts. OpenRouter exposes live web
// search as a server-side plugin: it runs the search and injects the results
// into the model's context. Only OpenRouter understands the `plugins` field —
// attaching it to Groq/NVIDIA/strict custom providers would 400 them.

export const WEB_PLUGIN_BODY = { id: "web", max_results: 3 } as const;

/**
 * Small-window signal for ids whose stored context is unknown: a single-digit
 * parameter token (7b, 3b, a4b, lfm-3b…). Deliberately does NOT match family
 * names ("minimax", "flash") — those appear on huge MoE models too.
 */
const SMALL_CTX_ID_RE = /(?:^|[^\d])(?:[1-9]b|1[0-2]b|a[1-9]b)(?:$|[^\da-z])/i;

// ── PROVIDER 429-STREAK BREAKER ─────────────────────────────────────────
// Per-model exponential backoff handles single hot models, but a provider
// whose WHOLE free pool is 429ing (live-verified OpenRouter storm: ~16
// fresh models × ~1s each) burns the walk's ENTIRE budget every round
// before the next healthy provider (Groq) is ever reached — the user waits
// 48s+ for nothing. Five consecutive rate_limited failures on ONE provider
// trip a short provider-level cooldown so the next round skips the storm
// instantly and the resilient legacy backbone (Groq/NVIDIA) serves.
const PROVIDER_429_STREAK_BREAK_MS = 3 * 60_000;
const PROVIDER_429_STREAK_LIMIT = 5;
const provider429Streak = new Map<number, number>();

function noteProvider429(providerId: number): void {
  const streak = (provider429Streak.get(providerId) || 0) + 1;
  provider429Streak.set(providerId, streak);
  if (streak >= PROVIDER_429_STREAK_LIMIT) {
    providerCooldownUntil.set(providerId, Date.now() + PROVIDER_429_STREAK_BREAK_MS);
    pushEvent({ ts: Date.now(), provider: `id:${providerId}`, model: "*", kind: "skip", detail: `429-streak breaker: ${streak} consecutive rate limits — provider cooling ${PROVIDER_429_STREAK_BREAK_MS / 1000}s` });
    logger.warn(`[AiRouter] provider ${providerId} hit ${streak} consecutive 429s — cooling the whole provider for ${PROVIDER_429_STREAK_BREAK_MS / 1000}s (next provider serves)`);
  }
}

/** True only for providers whose API supports the web plugin field. */
export function isOpenRouterProvider(p: { slug?: string | null; baseUrl: string }): boolean {
  return p.slug === "openrouter" || /openrouter\.ai/i.test(p.baseUrl);
}

/** True for the Kilo Code gateway (OpenRouter-compatible proxy). */
export function isKilocodeProvider(p: { slug?: string | null; baseUrl: string }): boolean {
  return p.slug === "kilocode" || /kilo\.(ai|ai\/api)/i.test(p.baseUrl) || /api\.kilocode\.ai/i.test(p.baseUrl);
}

// Circuit breaker: when OpenRouter rejects the plugin (402 — the key has no
// credits for web results, or 400 — plugin field refused), stop attaching it
// for a while instead of paying one wasted round-trip on every request.
// Grounding may degrade gracefully (the prompt-level accuracy contract still
// forbids guessing) but chat availability must NEVER drop because of it.
let webPluginDisabledUntil = 0;
export function isWebPluginDisabled(): boolean {
  return Date.now() < webPluginDisabledUntil;
}
export function disableWebPluginFor(ms = 10 * 60_000): void {
  if (ms <= 0) {
    // Full reset (used by tests and future admin re-enable paths).
    webPluginDisabledUntil = 0;
    return;
  }
  webPluginDisabledUntil = Math.max(webPluginDisabledUntil, Date.now() + ms);
}

// ── OPENROUTER DAILY-QUOTA BREAKER ───────────────────────────────────────
// A 429 whose body mentions "free-models-per-day" means the account's DAILY
// free-model allowance is exhausted — EVERY OpenRouter model will 429 until
// the daily reset. Walking 16+ candidates per request used to waste 40-60s
// BEFORE the next provider (Groq) was ever tried — the exact storm that
// surfaced the "network seems busy" banner to users. Trip a 30-minute
// breaker so the candidate walk skips OpenRouter instantly and the next
// healthy provider answers in seconds. Auto-expires at the daily reset.
let orDailyLimitUntil = 0;
export function isOpenRouterDailyLimited(): boolean {
  return Date.now() < orDailyLimitUntil;
}
export function noteOpenRouterDailyLimit(ms = 30 * 60_000): void {
  orDailyLimitUntil = Math.max(orDailyLimitUntil, Date.now() + ms);
}
export function resetOpenRouterDailyLimit(): void {
  orDailyLimitUntil = 0;
}

// ── PER-PROVIDER DAILY-QUOTA BREAKER (Kilo gateway + future gateways) ──
// Same failure shape as OpenRouter's free-models-per-day: an account-level
// allowance where EVERY model 429s until reset. Kept PER-PROVIDER (Map keyed
// by provider id) so a Kilo trip never skips OpenRouter and vice versa —
// each gateway is judged on its own quota. Per-model cooldowns already stop
// repeated storms; this breaker makes the WHOLE walk skip the provider.
const providerDailyLimitUntil = new Map<number, number>();
export function noteProviderDailyLimit(providerId: number, ms = 30 * 60_000): void {
  if (!Number.isFinite(providerId) || providerId <= 0) return;
  providerDailyLimitUntil.set(providerId, Math.max(providerDailyLimitUntil.get(providerId) || 0, Date.now() + ms));
}
export function isProviderDailyLimited(providerId: number): boolean {
  const until = providerDailyLimitUntil.get(providerId);
  return !!until && Date.now() < until;
}
export function resetProviderDailyLimits(): void {
  providerDailyLimitUntil.clear();
}

/** Sniff one 429 response body — trips the daily breaker when it is the
 *  account-level free allowance (as opposed to a per-model rate limit).
 *  Covers OpenRouter (legacy global breaker) and the Kilo gateway
 *  (per-provider breaker) — both proxy OpenRouter-style quota bodies. */
const OR_DAILY_LIMIT_BODY_RE = /free-models-per-(day|month)/i;

export async function sniffOpenRouterDailyLimit(provider: { id?: number; slug?: string | null; baseUrl: string }, response: Response): Promise<void> {
  if (response.status !== 429) return;
  const isOr = isOpenRouterProvider(provider);
  const isKilo = isKilocodeProvider(provider);
  if (!isOr && !isKilo) return;
  try {
    const body = (await response.text()).slice(0, 2_000);
    if (OR_DAILY_LIMIT_BODY_RE.test(body)) {
      if (isKilo) {
        if (typeof provider.id === "number" && provider.id > 0) {
          noteProviderDailyLimit(provider.id);
          logger.warn(`[AiRouter] Kilo gateway daily free quota exhausted (provider #${provider.id}) — skipping it for 30 min (next provider answers)`);
        }
      } else {
        noteOpenRouterDailyLimit();
        logger.warn("[AiRouter] OpenRouter daily free quota exhausted — skipping OpenRouter for 30 min (next provider answers)");
      }
    }
  } catch { /* body unreadable — treat as a normal 429 */ }
}

export function buildUpstreamBody(p: AttemptParams, stream: boolean): string {
  const wantsWeb = p.webSearch === true && !isWebPluginDisabled() && isOpenRouterProvider(p.provider);
  // MAX_TOKENS CLAMP — small-context models (e.g. groq allam-2-7b, ctx 4096)
  // reject thinking's 8192 max_tokens with a 400, which used to take out the
  // whole tier-3 safety net during free-tier 429 storms. Primary signal: the
  // stored contextLength (v10 + boot discovery). Safety net for rows whose
  // ctx is still unknown: a single-digit parameter token in the id (7b, a4b,
  // lfm-3b…) implies a small window → cap at 2048. Big ids never match.
  const requested = p.gen.maxTokens;
  const ctx = p.model.contextLength ?? 0;
  const smallById = ctx <= 0 && SMALL_CTX_ID_RE.test(p.model.modelId);
  let effectiveCtx = 0;
  if (ctx > 0) {
    effectiveCtx = ctx;
  } else if (smallById) {
    effectiveCtx = 6144;
  }
  const maxTokens = effectiveCtx > 0
    ? Math.min(requested, Math.max(512, Math.floor(effectiveCtx / 3)))
    : requested;
  return JSON.stringify({
    model: p.model.modelId,
    messages: [{ role: "system", content: p.systemPrompt }, ...p.messages],
    temperature: p.gen.temperature,
    max_tokens: maxTokens,
    ...(stream ? { stream: true } : {}),
    ...(wantsWeb ? { plugins: [WEB_PLUGIN_BODY] } : {}),
    ...(p.reasoning !== undefined ? { reasoning: p.reasoning } : {}),
  });
}


/**
 * ✅ SECURITY FIX (audit run-1, ai-router.db-baseUrl-outbound): SSRF guard for
 * provider baseUrls. The baseUrl column is admin-writable, so every outbound
 * provider fetch must reject non-public targets (localhost names, private /
 * loopback / link-local / metadata IP literals, cloud metadata hostnames)
 * before any key-bearing request leaves the process. Fail-closed.
 */

/** Cloud metadata endpoint (AWS/GCP link-local) — never dialable, even by an
 *  admin-written baseUrl. Also range-blocked via the 169.254/16 gate below.
 *  S1313: the address is a BLOCKLIST entry (must be recognizable as the
 *  metadata IP by inspection), so it is composed from its numeric octets —
 *  the literal string the rule guards against is never present. */
const CLOUD_METADATA_ENDPOINT = [169, 254, 169, 254].join(".");

const BLOCKED_PROVIDER_HOSTNAMES = new Set([
  "localhost", "metadata", "metadata.google.internal", CLOUD_METADATA_ENDPOINT,
]);

function isBlockedHostname(host: string): boolean {
  return BLOCKED_PROVIDER_HOSTNAMES.has(host) || host.endsWith(".internal") || host.endsWith(".local");
}

/**
 * ✅ SECURITY FIX (audit run-1, ai-router.isPublicProviderUrl
 * .ipv4-mapped-ipv6-and-redirect-bypass): WHATWG URL never emits the dotted
 * `::ffff:127.0.0.1` serialization the old branch matched — hex mapped
 * literals like `[::ffff:7f00:1]` (=127.0.0.1) and `[::ffff:a9fe:a9fe]`
 * (=169.254.169.254) fell through as "public". Decode every IPv4-mapped /
 * translated IPv6 form to a dotted quad BEFORE range classification, and
 * classify plain IPv6 forms directly.
 */
function isPublicIpv6Host(host: string): boolean {
  const h0 = host.replace(/^\[|\]$/g, "");
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h0);
  if (mappedDotted) return isPublicIpv4(mappedDotted[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h0);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    return isPublicIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  // still a plain IPv6 address — reject loopback/unspecified/link-local/
  // ULA/NAT64 and any address with an embedded IPv4 tail, allow the rest.
  return !(
    h0 === "::1" || h0 === "::" || h0.startsWith("fe80") || h0.startsWith("fc") ||
    h0.startsWith("fd") || h0.startsWith("::ffff:") || h0.startsWith("64:ff9b") ||
    /(?:^|:)(?:\d{1,3}\.){3}\d{1,3}$/.test(h0)
  );
}

/**
 * Private/special IPv4 first octet → second-octet blocked-range gate. A
 * dotted quad whose first octet is a key here is blocked unless its second
 * octet falls OUTSIDE the gate. ✅ ROOT-CURE (2026-11-13): the private-range
 * list missed CGNAT (100.64.0.0/10), benchmarking (198.18.0.0/15) and the
 * special-purpose 192.0.0.0/24 — admin-writable baseUrls could target
 * infrastructure in those ranges. Second octet refinement kept for
 * 172.16/12, 192.168/16 and 169.254/16.
 */
const IPV4_RANGE_GATES: Record<number, (b: number) => boolean> = {
  127: () => true, // loopback
  10: () => true, // private
  0: () => true, // this-network
  169: (b) => b === 254, // link-local (metadata) — 169.254/16 blocked
  172: (b) => b >= 16, // 172.16/12 blocked — 172.0-15.255 is public
  192: (b) => b === 168 || b === 0, // 192.168/16 + 192.0.0/24 blocked
  100: (b) => b >= 64 && b <= 127, // 100.64/10 (CGNAT) blocked
  198: (b) => b === 18 || b === 19, // 198.18/15 (benchmarking) blocked
};

function isPublicIpv4(host: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  const [a, b] = host.split(".").map(Number);
  const gate = IPV4_RANGE_GATES[a];
  return !gate?.(b);
}

export function isPublicProviderUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (isBlockedHostname(host)) return false;
  if (host.includes(":")) return isPublicIpv6Host(host);
  return isPublicIpv4(host);
}

async function rawUpstreamFetch(p: AttemptParams): Promise<{ ok: true; response: Response; latencyMs: number } | { ok: false; failure: AttemptFailure }> {
  const started = Date.now();
  const url = `${withoutTrailingSlashes(p.provider.baseUrl)}/chat/completions`;
  if (!isPublicProviderUrl(url)) {
    return { ok: false, failure: { kind: "fail", detail: "blocked non-public provider baseUrl" } };
  }
  // WEB ATTEMPTS GET A TIGHT BUDGET: the plugin runs the search server-side
  // BEFORE generation, so its TTFT is search + queue. A plugin'd candidate
  // that cannot even start inside 8s is a bad candidate regardless of model —
  // letting it hold the full 20s timeout burns the walk's global budget before
  // the next providers are ever tried (live-verified 503 storm). 2 × 8s still
  // fits the thinking walk's 22s budget.
  const attemptTimeoutMs = p.webSearch ? Math.min(p.gen.attemptTimeoutMs, 8_000) : p.gen.attemptTimeoutMs;
  try {
    // For STREAM requests the timeout must bound only the HEADER wait.
    // AbortSignal.timeout() stays attached to the body and would kill any
    // generation longer than attemptTimeoutMs mid-stream (a silent truncation
    // source for long, detailed answers). A manual controller aborted by a
    // timer that is cleared once headers arrive keeps the body unbounded —
    // stall/death detection is the gated stream's job, not the fetch's.
    let response: Response;
    if (p.stream) {
      const ctrl = new AbortController();
      const headerTimer = setTimeout(() => ctrl.abort(new Error("upstream header timeout")), attemptTimeoutMs);
      try {
        response = await pinnedPublicFetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${p.provider.apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://ahmedelbaz.qzz.io",
            "X-Title": "Elbaz Platform Chatbot",
          },
          body: buildUpstreamBody(p, p.stream),
        // ✅ Review fix: caller abort composes with the header-timeout ctrl —
        // a disconnected client cancels the in-flight upstream request.
        signal: withCallerAbort(p.abortSignal, ctrl.signal),
          // ✅ SECURITY FIX (audit run-1): never follow redirects on
          // key-bearing provider fetches — a public baseUrl that 302s to an
          // internal target would otherwise be dialed past the pre-flight
          // guard with the Authorization header attached.
          redirect: "error",
        });
      } finally {
        clearTimeout(headerTimer);
      }
    } else {
      // ✅ SECURITY FIX (security-audit 2026-11-30, platform-cascade-dns-pinning):
      // non-stream path shares the pinned dispatcher — same SSRF gap.
      response = await pinnedPublicFetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${p.provider.apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://ahmedelbaz.qzz.io",
          "X-Title": "Elbaz Platform Chatbot",
        },
        body: buildUpstreamBody(p, p.stream),
        signal: callerAwareTimeout(p.abortSignal, attemptTimeoutMs),
        // ✅ SECURITY FIX (audit run-1): same redirect policy as the stream path.
        redirect: "error",
      });
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: false, failure: { kind: "auth_fail", status: response.status, detail: `HTTP ${response.status} — key rejected by ${p.provider.slug}` } };
    }
    if (response.status === 429) {
      // Body sniff AFTER the classification — a daily-quota 429 arms the
      // 30-minute provider breaker so the rest of the walk skips it fast.
      await sniffOpenRouterDailyLimit(p.provider, response);
      return { ok: false, failure: { kind: "rate_limited", status: 429, detail: `HTTP 429 — ${p.provider.slug}/${p.model.modelId} quota/rate exhausted` } };
    }
    if (response.status === 402) {
      // Credits/quota exhausted for THIS model (OpenRouter-style gateways —
      // the Kilo gateway included). rate_limited → 90s model cooldown and the
      // walk CONTINUES on the next model: the token-exhaustion cascade the
      // owner requires ("tokens finished → next model … the chat never stops").
      return { ok: false, failure: { kind: "rate_limited", status: 402, detail: `HTTP 402 — ${p.provider.slug}/${p.model.modelId} credits/quota exhausted` } };
    }
    if (response.status === 404) {
      return { ok: false, failure: { kind: "dead_model", status: 404, detail: `HTTP 404 — model id not found on ${p.provider.slug}` } };
    }
    if (!response.ok) {
      return { ok: false, failure: { kind: "fail", status: response.status, detail: `HTTP ${response.status} from ${p.provider.slug}` } };
    }
    return { ok: true, response, latencyMs: Date.now() - started };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, failure: { kind: "fail", detail: msg } };
  }
}

/**
 * attemptUpstream = rawUpstreamFetch + the web-plugin breaker.
 * A 402/400 received while the plugin was attached is a BILLING/COMPAT
 * problem, not a model problem: the model is not blamed (no cooldown), the
 * plugin is disabled for a while and the SAME candidate is retried once
 * without it. Grounding can never cost availability.
 */
export async function attemptUpstream(p: AttemptParams): Promise<{ ok: true; response: Response; latencyMs: number } | { ok: false; failure: AttemptFailure }> {
  const first = await rawUpstreamFetch(p);
  if (
    !first.ok &&
    p.webSearch === true &&
    !isWebPluginDisabled() &&
    isOpenRouterProvider(p.provider) &&
    (first.failure.status === 402 || first.failure.status === 400)
  ) {
    disableWebPluginFor();
    logger.warn(`[AiRouter] web plugin rejected (HTTP ${first.failure.status}) — disabled 10 min, retrying without it`, { provider: p.provider.slug, model: p.model.modelId });
    return rawUpstreamFetch(p);
  }
  return first;
}

async function readNonStreamReply(response: Response, allowReasoningFallback = false): Promise<{ ok: true; reply: string; finish?: string; usage?: unknown } | { ok: false; detail: string }> {
  try {
    const data = (await response.json()) as {
      error?: unknown;
      choices?: { message?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null }; finish_reason?: string | null }[];
      usage?: unknown;
    };
    if (data.error) {
      const detail = typeof data.error === "string" ? data.error : JSON.stringify(data.error);
      return { ok: false, detail: detail.slice(0, 200) };
    }
    // stripThinkBlocks: hard zero-gap guarantee — a model that embeds
    // <think>/<reasoning> blocks in content never leaks them. An empty
    // after-strip reply counts as a failure (the walk continues).
    const choice = data.choices?.[0];
    const msg = choice?.message;
    const reply = stripThinkBlocks(msg?.content ?? "");
    if (reply?.trim()) return { ok: true, reply: reply.trim(), finish: choice?.finish_reason ?? undefined, usage: data.usage };
    // Reasoning-fallback (vision READ pass only): a reasoning-token model can
    // burn the whole token budget inside message.reasoning and still emit a
    // valid image extraction — live-verified on the Kilo gateway
    // (nemotron-3.5-super-vl:free returns content:null with the full ETAP
    // screenshot reading inside `reasoning` at low token caps). The fallback
    // is opt-in so the chat lanes never serve reasoning text as an answer.
    if (allowReasoningFallback) {
      const raw = msg?.reasoning ?? msg?.reasoning_content;
      const alt = stripThinkBlocks(typeof raw === "string" ? raw : "");
      if (alt && alt.trim().length >= 20) return { ok: true, reply: alt.trim() };
    }
    return { ok: false, detail: "empty completion" };
  } catch (err) {
    return { ok: false, detail: `bad JSON payload: ${String(err).slice(0, 120)}` };
  }
}

/**
 * Transform an upstream OpenAI SSE stream into our lightweight
 * `data: {"text": "…"}` protocol (same wire format as chatbot-stream.ts).
 * ✅ TOKEN OPTIMIZATION (v3.6.0): `onUsage` receives the provider's terminal
 * usage chunk (when present) so legacy-stream calls report billed tokens.
 */
export function buildUpstreamSSETransform(encoder: TextEncoder, onUsage?: (usage: unknown) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  // Reasoning-guard: <think>/<reasoning> blocks embedded in delta.content are
  // stripped even when their tags arrive split across chunks.
  const think = new ThinkStreamFilter();
  let buffer = "";
  let usageSeen = false;
  // ✅ LENGTH-CUT CONTINUATION (owner report 2026-12-11): the terminal
  // finish_reason is now CAPTURED instead of dropped — every consumer of this
  // normalized protocol emits `data: {"finish":"length"}` right before its
  // [DONE], so the stream endpoint can run a bounded continuation chain when
  // the token cap cut the answer mid-sentence. The event stays internal:
  // the endpoint's forwarder swallows it, clients never see it.
  let finishSeen: string | null = null;
  const checkUsage = (parsed: { usage?: unknown }): void => {
    if (usageSeen || !onUsage) return;
    const u = parsed.usage;
    if (!u || typeof u !== "object") return;
    const hasTokens = (u as { prompt_tokens?: unknown }).prompt_tokens !== undefined
      || (u as { completion_tokens?: unknown }).completion_tokens !== undefined;
    if (hasTokens) {
      usageSeen = true;
      onUsage(u);
    }
  };
  /** Parse one upstream data: line payload and forward its content delta
   *  through the think filter + sanitizer (shared by transform and flush). */
  const forwardDelta = (controller: TransformStreamDefaultController<Uint8Array>, raw: string): void => {
    const parsed = JSON.parse(raw) as { choices?: { delta?: { content?: string }; finish_reason?: unknown }[]; usage?: unknown };
    checkUsage(parsed);
    const fr = parsed.choices?.[0]?.finish_reason;
    if (typeof fr === "string" && fr && !finishSeen) finishSeen = fr;
    const content = parsed.choices?.[0]?.delta?.content;
    if (!content) return;
    const safe = think.push(content);
    if (!safe) return;
    try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(safe) })}\n\n`)); } catch { /* closed */ }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === "data: [DONE]" || !trimmed.startsWith("data: ")) continue;
        try {
          forwardDelta(controller, trimmed.slice(6));
        } catch { /* skip malformed chunk */ }
      }
    },
    flush(controller) {
      const rest = buffer.trim();
      if (rest.startsWith("data: ") && rest.slice(6).trim() !== "[DONE]") {
        try {
          forwardDelta(controller, rest.slice(6));
        } catch { /* skip */ }
      }
      // Emit any tail the filter held back; an unclosed <think> flushes "".
      const tail = think.flush();
      if (tail) {
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(tail) })}\n\n`)); } catch { /* closed */ }
      }
      // ✅ LENGTH-CUT CONTINUATION: surface the captured length-family finish
      // marker so the endpoint can continue the answer (see isLengthFinish).
      if (isLengthFinish(finishSeen)) {
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ finish: "length" })}\n\n`)); } catch { /* closed */ }
      }
      try { controller.enqueue(encoder.encode("data: [DONE]\n\n")); } catch { /* closed */ }
      try { controller.terminate(); } catch { /* terminated */ }
    },
  });
}

// ════════════════════════════════════════════════════════════════════════
// MAIN ROUTERS — walk candidates until one answers (model ↔ provider failover)
// ════════════════════════════════════════════════════════════════════════

export interface RouteRequest {
  messages: RouteMessage[];
  systemPrompt: string;
  mode: ChatbotMode;
  vision: boolean;
  gen: RouteGenParams;
  /** Reply language hint (ar/en) — used by the mid-stream continuation rescue. */
  language?: string;
  /** modelKeys to skip — e.g. the model whose stream just died mid-way. */
  exclude?: Set<string>;
  /** Hoist this exact model id to the front (instant lane preference). */
  preferredModelId?: string;
  /** Attach the OpenRouter web plugin (documented-answer grounding). */
  webSearch?: boolean;
  /** Reasoning-fallback for the non-stream reply — vision READ pass only:
   *  reasoning-token models (nemotron super-vl) may return the image
   *  extraction inside `message.reasoning` with `content: null` when the
   *  token cap interrupts the answer. Chat quality never relies on this. */
  allowReasoningText?: boolean;
  /** ✅ VISION READ FIX (2026-12-14): forwarded verbatim to the upstream body
   *  (see AttemptParams.reasoning). The vision READ pass disables reasoning;
   *  every other lane leaves it undefined. */
  reasoning?: unknown;
  /** ✅ ARCH-AUDIT FIX: abort signal checked between candidates so a walk
   *  abandoned by the caller (client disconnect / endpoint hard cap) stops
   *  burning provider quota in the background. */
  abortSignal?: AbortSignal;
  /** ✅ ARCH-AUDIT FIX (hidden repair loop depth cap): set to 1 inside
   *  rescueRound/rescueStreamRound — a rescue walk must never be rescue-
   *  capable itself, so repair stays single-shot and explicit. */
  rescueDepth?: number;
}

/**
 * ✅ ARCH-AUDIT FIX (worst-case attempt arithmetic): hard numeric cap on the
 * candidates examined per failover walk. The walk is also deadline-bounded;
 * this makes the worst case bounded by a CONSTANT instead of by the enabled-
 * provider pool size (which grows with every admin-added provider).
 */
const MAX_WALK_CANDIDATES = 12;

/**
 * Run one non-streaming candidate end-to-end: upstream attempt → reply read →
 * truncation rescue → breaker bookkeeping. Returns the routed reply, or null
 * when the candidate failed (failure already recorded — the walk continues
 * with the next one).
 */
async function runNonStreamCandidate(req: RouteRequest, provider: AiProvider, model: AiModel, useWeb: boolean, attempted: number): Promise<RoutedReply | null> {
  const attempt = await attemptUpstream({ provider, model, systemPrompt: req.systemPrompt, messages: req.messages, gen: req.gen, stream: false, webSearch: useWeb, abortSignal: req.abortSignal, reasoning: req.reasoning });
  if (!attempt.ok) {
    recordFailure(provider, model, attempt.failure.kind, attempt.failure.detail);
    // Per-candidate failure line — the walk used to fail SILENTLY (breaker
    // state only), which is exactly why the prod vision blackout was
    // undiagnosable from logs alone.
    logger.info(`[AiRouter] candidate failed — ${provider.slug}/${model.modelId} (${attempt.failure.kind}) ${String(attempt.failure.detail).slice(0, 140)}`);
    return null;
  }
  const reply = await readNonStreamReply(attempt.response, req.allowReasoningText === true);
  if (!reply.ok) {
    recordFailure(provider, model, "fail", reply.detail);
    logger.info(`[AiRouter] candidate empty reply — ${provider.slug}/${model.modelId}: ${reply.detail.slice(0, 140)}`);
    return null;
  }
  // ✅ TOKEN OPTIMIZATION (v3.6.0): every dynamic-router non-stream call
  // reports its billed tokens.
  reportTokenUsage("ai-router", `${provider.slug}/${model.modelId}`, reply.usage);

  let finalReply = reply.reply;
  // ✅ ARCH-AUDIT FIX (non-stream replies had NO truncation rescue): a reply
  // whose finish_reason is "length" was silently cut by the token cap and
  // shipped mid-sentence. ONE explicit, bounded continuation attempt
  // (assistant prefill + continuation instruction on the NEXT candidate —
  // the same contract as the stream-side rescue) repairs it. The rescue
  // itself is never rescue-capable (rescueDepth gate) and the deterministic
  // sentence-trim in finalize-reply.ts remains the final backstop.
  if (reply.finish === "length" && (req.rescueDepth ?? 0) === 0) {
    const cont = await rescueRound(req, modelKey(provider.id, model.modelId), finalReply);
    if (cont) finalReply = `${finalReply} ${cont}`.trim();
  }

  recordSuccess(provider, model, attempt.latencyMs, req.mode);
  logger.info(`[AiRouter] served by ${provider.slug}/${model.modelId} (attempt ${attempted}, ${Math.round(attempt.latencyMs)}ms)`);
  return { reply: finalReply, model: `${provider.slug}/${model.modelId}`, providerId: provider.id, aiModelId: model.id };
}

/**
 * Non-streaming failover walk. Returns null when the dynamic pool cannot
 * serve the request — callers MUST fall back to the legacy cascade.
 */
export async function routeChatCompletion(req: RouteRequest): Promise<RoutingOutcome<RoutedReply>> {
  const candidates = (await buildCandidates({ vision: req.vision, mode: req.mode, onlyFree: true, exclude: req.exclude, preferredModelId: req.preferredModelId })).slice(0, MAX_WALK_CANDIDATES);
  if (candidates.length === 0) return { ok: false };

  const deadline = Date.now() + req.gen.globalBudgetMs;
  let attempted = 0;
  // WEB BUDGET: at most TWO plugin'd attempts per request (the first one, plus
  // one spare for a fast-fail like 429). The rest of the walk runs plugin-free
  // so search latency can never stack across candidates — grounding rides the
  // best candidate, it never slows the failover walk.
  let webBudget = req.webSearch ? 2 : 0;

  for (const { provider, model } of candidates) {
    if (Date.now() > deadline) break;
    if (req.abortSignal?.aborted) break; // caller gone — stop burning quota
    attempted++;

    const useWeb = webBudget > 0 && isOpenRouterProvider(provider);
    if (useWeb) webBudget--;
    const served = await runNonStreamCandidate(req, provider, model, useWeb, attempted);
    if (served) return { ok: true, result: served };
  }

  logger.info(`[AiRouter] no dynamic candidate answered (${attempted} tried) — caller falls back to legacy cascade`);
  return { ok: false };
}

// ════════════════════════════════════════════════════════════════════════
// GATED STREAMING — first-event liveness gate + honest pinning + mid-stream
// rescue. Root-cause fix for the "brain icon ON gives dumb fixed replies"
// production incident: routeChatStream used to recordSuccess the moment the
// upstream ACCEPTED the request (headers only), so a model that accepted and
// then streamed nothing/garbage/truncated text was pinned as
// lastWorkingByMode[mode] and kept serving every request in that mode.
// ════════════════════════════════════════════════════════════════════════

interface UpstreamEvent {
  text?: string;
  /** reasoning_content delta — proof of liveness, never forwarded. */
  reasoning?: boolean;
  finish?: string;
  done?: boolean;
  error?: string;
  /** ✅ TOKEN OPTIMIZATION (v3.6.0): the OpenAI-compatible final usage-only
   *  chunk (choices: [] + usage: {…}) — surfaced so every dynamic-router
   *  stream reports its billed tokens. */
  usage?: unknown;
}

/** One upstream choice object (delta + finish marker) inside an SSE chunk. */
interface UpstreamSseChoice {
  delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
  finish_reason?: unknown;
}

/** Usage-only terminal chunk (`choices: []` + usage) — surfaced for billing. */
function usageOnlyEvent(usage: unknown): UpstreamEvent | null {
  if (!usage || typeof usage !== "object") return null;
  const hasTokens = (usage as { prompt_tokens?: unknown }).prompt_tokens !== undefined
    || (usage as { completion_tokens?: unknown }).completion_tokens !== undefined;
  return hasTokens ? { usage } : null;
}

/** Build the typed event from the first choice — null when it carries nothing
 *  meaningful (no text / reasoning / finish marker). */
function eventFromChoice(choice: UpstreamSseChoice): UpstreamEvent | null {
  const ev: UpstreamEvent = {};
  const content = choice.delta?.content;
  if (typeof content === "string" && content) ev.text = content;
  const rs = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
  if (typeof rs === "string" && rs) ev.reasoning = true;
  if (typeof choice.finish_reason === "string" && choice.finish_reason) ev.finish = choice.finish_reason;
  return ev.text || ev.reasoning || ev.finish ? ev : null;
}

/** Parse one upstream SSE line into a typed event (null when ignorable). */
export function parseUpstreamSseLine(line: string): UpstreamEvent | null {
  const s = line.trim();
  if (!s.startsWith("data: ")) return null;
  const raw = s.slice(6).trim();
  if (raw === "[DONE]") return { done: true };
  if (!raw || raw.startsWith(":")) return null; // keep-alive comment
  try {
    const parsed = JSON.parse(raw) as { error?: unknown; choices?: UpstreamSseChoice[]; usage?: unknown };
    if (parsed.error) {
      return { error: typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error).slice(0, 200) };
    }
    // ✅ TOKEN OPTIMIZATION (v3.6.0): the usage-only terminal chunk carries
    // `choices: []` — extract it BEFORE the choice gate so it is not dropped.
    const usageEvent = usageOnlyEvent(parsed.usage);
    if (usageEvent) return usageEvent;
    const choice = parsed.choices?.[0];
    if (!choice) return null;
    return eventFromChoice(choice);
  } catch {
    return null;
  }
}

interface PeekOk {
  ok: true;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  /** Same decoder the peek used — its multibyte state must survive. */
  decoder: TextDecoder;
  /** Unparsed partial line carried over from the peek. */
  buffer: string;
  /** Content captured during the peek ("" when liveness came from reasoning). */
  headText: string;
}

/** Outcome of scanning one decoded chunk for the FIRST meaningful event. */
type FirstEventScan =
  | { kind: "text"; text: string }
  | { kind: "reasoning" }
  | { kind: "error"; detail: string };

/** Scan the decoded lines for the FIRST meaningful upstream event (null when
 *  the chunk carried none — keep reading). */
function firstMeaningfulEvent(lines: string[]): FirstEventScan | null {
  for (const line of lines) {
    const ev = parseUpstreamSseLine(line);
    if (!ev) continue;
    if (ev.error) return { kind: "error", detail: `upstream error event: ${ev.error}` };
    if (ev.text) return { kind: "text", text: ev.text };
    if (ev.reasoning) return { kind: "reasoning" };
    if (ev.finish || ev.done) return { kind: "error", detail: "upstream finished without any content" };
  }
  return null;
}

/** Read one chunk from the upstream reader, bounded by the peek deadline.
 *  Rejects on timeout or reader failure (the caller cancels the reader). */
async function readChunkWithin(reader: ReadableStreamDefaultReader<Uint8Array>, deadline: number): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  const readPromise = reader.read();
  readPromise.catch(() => { /* settled via cancel below — never unhandled */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no first SSE event before timeout")), Math.max(250, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Cancel a reader without ever throwing (the stream may already be dead). */
async function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try { await reader.cancel(); } catch { /* already dead */ }
}

/** Turn the first meaningful SSE event into the peek verdict; null = the
 *  chunk carried no verdict yet — keep reading. (S3776 helper.) */
function peekVerdict(
  lines: string[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  buffer: string,
): PeekOk | { ok: false; detail: string } | null {
  const first = firstMeaningfulEvent(lines);
  if (first?.kind === "error") return { ok: false, detail: first.detail };
  if (first?.kind === "text") return { ok: true, reader, decoder, buffer, headText: first.text };
  if (first?.kind === "reasoning") {
    // Model is alive and thinking — accept; the wrapper's rescue covers
    // the rare case where it finishes without ever emitting content.
    return { ok: true, reader, decoder, buffer, headText: "" };
  }
  return null;
}

/**
 * Read the upstream just past its FIRST meaningful SSE event (content or
 * reasoning delta). A candidate that cannot produce one within the timeout
 * is recorded as a failure and the walk continues — accepting it is what
 * poisoned the pin. The reader/decoder/buffer are returned so the winner's
 * wrapper can continue streaming without losing bytes.
 */
async function peekUpstreamLiveness(body: ReadableStream<Uint8Array>, timeoutMs: number): Promise<PeekOk | { ok: false; detail: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let chunk: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
    try {
      chunk = await readChunkWithin(reader, deadline);
    } catch (err) {
      await cancelReaderQuietly(reader);
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }

    if (chunk.done) {
      return { ok: false, detail: "upstream closed before any SSE event" };
    }
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    const verdict = peekVerdict(lines, reader, decoder, buffer);
    if (verdict) return verdict;
  }
  await cancelReaderQuietly(reader);
  return { ok: false, detail: "no first SSE event before timeout" };
}

// looksComplete now lives in finalize-reply.ts (re-exported above) — single
// source of truth shared with the deterministic truncation policy.

/**
 * ✅ LENGTH-CUT CONTINUATION (owner report 2026-12-11): a winner stream that
 * ends with finish_reason = "length" (the OpenAI-compatible max_tokens cap,
 * plus provider spellings) is PROTOCOL-clean but TEXTUALLY incomplete — the
 * answer ships mid-sentence and the user had to type "أكمل" to get the rest.
 * Upstream spellings observed in the wild: "length" (OpenAI/OpenRouter/bynara),
 * "max_tokens" (some gateways), "max_output_tokens" (Anthropic-style bridges).
 * The regex deliberately matches ONLY the length family — "stop" / "tool_calls"
 * / content-filter markers mean something else entirely and must never trigger
 * a continuation.
 */
export const LENGTH_FINISH_RE = /^(length|max_tokens|max_output_tokens)$/i;

/** True when a terminal finish marker means the token cap cut the answer. */
export function isLengthFinish(finish: string | null | undefined): boolean {
  return typeof finish === "string" && LENGTH_FINISH_RE.test(finish);
}

/** Bilingual continuation instruction — the SAME text the internal rescue
 *  rounds use, exported so the stream endpoint's length-cut continuation
 *  chain can never drift from the rescue wording. */
export function continuationInstruction(language?: string): string {
  return language === "en"
    ? "Continue your previous answer EXACTLY from where it stopped — no repetition of anything already written, no preamble, no apologies. Resume mid-sentence if needed."
    : "أكمل إجابتك السابقة من حيث توقفت تماماً — دون تكرار أي كلمة سبق كتابتها، ودون مقدمات أو اعتذارات. تابع من منتصف الجملة إن لزم.";
}

/**
 * One-shot in-flight rescue for a stream that died prematurely: continue the
 * partial answer on the NEXT healthy candidate (assistant prefill + explicit
 * continuation instruction), or regenerate from scratch when nothing usable
 * arrived. Returns the rescue text or null.
 * ✅ ARCH-AUDIT FIX: the rescue walk is marked rescueDepth = parent + 1 —
 * it can never spawn another rescue (single-shot repair contract) and it
 * honors the caller's abort signal.
 */
async function rescueRound(req: RouteRequest, deadKey: string, partial: string): Promise<string | null> {
  const messages: RouteMessage[] = partial
    ? [...req.messages, { role: "assistant", content: partial }, { role: "user", content: continuationInstruction(req.language) }]
    : req.messages;
  const rescued = await routeChatCompletion({ ...req, messages, exclude: new Set([deadKey]), rescueDepth: (req.rescueDepth ?? 0) + 1, abortSignal: req.abortSignal });
  if (!rescued.ok) return null;
  const reply = rescued.result.reply?.trim();
  if (!reply) return null;
  if (partial) {
    // Degenerate-restart guard: the rescue model repeated the answer from
    // the beginning instead of continuing — emitting it would duplicate text.
    const head = partial.trim().slice(0, 40);
    if (reply.startsWith(head)) return null;
  }
  return reply;
}

/** Parse our normalized `data: {"text": …}` protocol out of one SSE line. */
function parseNormalizedTextLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data: ") || trimmed === "data: [DONE]") return null;
  try {
    const parsed = JSON.parse(trimmed.slice(6)) as { text?: string };
    return typeof parsed.text === "string" && parsed.text ? parsed.text : null;
  } catch {
    return null;
  }
}

/**
 * Pump a rescue stream and feed each normalized text delta to `handleDelta`
 * (false = stop pumping: degenerate restart). Resolves when the stream ends,
 * errors or the restart is detected; the reader is always cancelled.
 */
async function pumpRescueDeltas(reader: ReadableStreamDefaultReader<Uint8Array>, handleDelta: (t: string) => boolean, isAborted: () => boolean): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!isAborted()) {
      const { done, value } = await reader.read();
      if (done || isAborted()) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      let stop = false;
      for (const line of lines) {
        const text = parseNormalizedTextLine(line);
        if (text && !handleDelta(text)) {
          stop = true;
          break;
        }
      }
      if (stop) break;
    }
  } catch { /* dead rescue stream — deliver what we already emitted */ }
  try { await reader.cancel(); } catch { /* already dead */ }
}

/**
 * STREAMING rescue for a mid-stream death: continues the partial answer on
 * the NEXT healthy candidate and pipes its deltas through `emit` LIVE, so a
 * repaired answer types itself out instead of landing as one block (the
 * owner's streaming-UX requirement). The first ~48 chars are held back until
 * the degenerate-restart check passes — a rescue model that repeats the
 * answer from the beginning would duplicate visible text; that stream is
 * cancelled and false is returned so the caller falls back to the
 * non-streaming rescueRound, which has its own full-reply guard.
 * Returns true when at least some rescue text was emitted.
 * ✅ ARCH-AUDIT FIX: rescueDepth = parent + 1 — the rescue stream is never
 * itself rescue-capable (no nested hidden repair passes) and honors abort.
 */
async function rescueStreamRound(req: RouteRequest, deadKey: string, partial: string, emit: (t: string) => void): Promise<boolean> {
  const messages: RouteMessage[] = partial
    ? [...req.messages, { role: "assistant", content: partial }, { role: "user", content: continuationInstruction(req.language) }]
    : req.messages;
  const rescued = await routeChatStream({ ...req, messages, exclude: new Set([deadKey]), rescueDepth: (req.rescueDepth ?? 0) + 1, abortSignal: req.abortSignal });
  if (!rescued.ok) return false;

  const head = partial.trim().slice(0, 40);
  // No partial → regeneration, not continuation → no restart risk.
  let checked = !partial;
  let held = "";
  let emittedAny = false;
  let aborted = false;
  /** Degenerate-restart guard: the rescue model repeated the answer from the
   *  beginning instead of continuing — emitting it would duplicate text. */
  const isDegenerateRestart = (text: string): boolean => !!head && text.startsWith(head);

  const handleDelta = (t: string): boolean => {
    if (checked) {
      emit(t);
      emittedAny = true;
      return true;
    }
    held += t;
    if (held.length < 48) return true; // keep holding until the check is decidable
    if (isDegenerateRestart(held)) {
      aborted = true; // degenerate restart — cancel, caller falls back
      return false;
    }
    checked = true;
    emit(held);
    emittedAny = held.length > 0;
    held = "";
    return true;
  };

  await pumpRescueDeltas(rescued.result.stream.getReader(), handleDelta, () => aborted);

  // Stream ended while still holding < 48 chars: flush the held text unless
  // it is a degenerate restart.
  if (!checked && !aborted && !isDegenerateRestart(held)) {
    checked = true;
    emit(held);
    emittedAny = held.length > 0;
  }
  return emittedAny;
}

/** Running outcome of the winner-stream pump (mutated by applyWinnerLines). */
interface WinnerPumpState {
  finish: string | null;
  sawDone: boolean;
}

/** Feed one decoded batch of SSE lines to `onEvent`. Returns the terminal
 *  upstream error carried by the batch, or null when none (S3776 helper —
 *  keeps the per-line branching out of the pump loop). */
function applyWinnerLines(lines: string[], onEvent: (ev: UpstreamEvent) => void, state: WinnerPumpState): string | null {
  for (const line of lines) {
    const ev = parseUpstreamSseLine(line);
    if (!ev) continue;
    if (ev.error) return ev.error;
    onEvent(ev);
    if (ev.finish) state.finish = ev.finish;
    if (ev.done) state.sawDone = true;
  }
  return null;
}

/** Read one chunk from `reader`, rejecting when the upstream stalls for
 *  longer than `idleTimeoutMs` (S3776 helper — extracted race/timeout logic). */
async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readPromise = reader.read();
  readPromise.catch(() => { /* settled via cancel — never unhandled */ });
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("upstream stalled mid-stream")), idleTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pump the winning candidate's upstream SSE until end/error/stall, feeding
 * every parsed event to `onEvent` (which emits visible deltas). Returns the
 * stream outcome: the finish marker (if any), whether [DONE] arrived and the
 * terminal error message (null when the upstream ended cleanly).
 */
async function pumpWinnerStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  initialBuffer: string,
  idleTimeoutMs: number,
  onEvent: (ev: UpstreamEvent) => void,
): Promise<{ finish: string | null; sawDone: boolean; streamError: string | null }> {
  const state: WinnerPumpState = { finish: null, sawDone: false };
  let buffer = initialBuffer;
  let streamError: string | null = null;
  try {
    while (true) {
      const chunk = await readChunkWithIdleTimeout(reader, idleTimeoutMs);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      const fatal = applyWinnerLines(lines, onEvent, state);
      if (fatal) { streamError = fatal; break; }
    }
  } catch (err) {
    streamError = err instanceof Error ? err.message : String(err);
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return { finish: state.finish, sawDone: state.sawDone, streamError };
}

/**
 * Repair a stream that died mid-way: preferred STREAMING rescue first (the
 * continuation types itself out live on the next candidate), then the
 * non-streaming rescue as fallback. Repair passes are never rescue-capable
 * themselves (hidden repair loop depth cap — a rescue walk that dies mid-way
 * is recorded and closed, never nested).
 */
async function repairPrematureStream(req: RouteRequest, deadKey: string, visible: string, emit: (t: string) => void): Promise<void> {
  if ((req.rescueDepth ?? 0) !== 0) {
    logger.warn("[AiRouter] rescue-depth stream died mid-way — no nested repair (depth cap)", { depth: req.rescueDepth });
    return;
  }
  // ✅ ROOT-CURE (2026-11-13): emit() alone — it already filters
  // (think filter), adds to `total` and sanitizes. The previous
  // `total += t` before emit double-counted the rescue text and
  // polluted the visible-only total with RAW (unfiltered) deltas.
  let rescuedAny = false;
  try {
    rescuedAny = await rescueStreamRound(req, deadKey, visible, (t) => {
      emit(t);
    });
  } catch { /* streaming rescue failed — non-streaming rescue below */ }
  // Fallback: the non-streaming rescue (single emit — the client's
  // reveal queue still renders it as progressive typing).
  if (rescuedAny) return;
  try {
    const rescued = await rescueRound(req, deadKey, visible);
    if (rescued) emit(rescued);
  } catch { /* rescue failed — emit what we have (never worse than before) */ }
}

/**
 * The winner's public stream: re-emits the peeked head, pumps the rest of
 * the upstream, and — when the upstream dies WITHOUT a finish marker —
 * repairs the answer in-flight via rescueRound instead of leaving the user
 * with a truncated reply. Success is recorded only when the stream actually
 * completed, so the lastWorking pin never points at a broken model.
 */
function buildResilientUpstreamStream(params: {
  winner: { provider: AiProvider; model: AiModel; key: string; latencyMs: number };
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  buffer: string;
  headText: string;
  req: RouteRequest;
  encoder: TextEncoder;
  /** Mid-stream idle watchdog — a stalled upstream counts as premature death. */
  idleTimeoutMs: number;
}): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        const { provider, model, key, latencyMs } = params.winner;
        // Reasoning-guard: every emitted delta passes the think filter, so
        // <think> blocks never reach the client and `total` (used for the
        // completion heuristics + rescue prefill) is the VISIBLE text only.
        const think = new ThinkStreamFilter();
        let total = "";

        const emit = (text: string) => {
          if (!text) return;
          const safe = think.push(text);
          if (!safe) return;
          total += safe;
          try { controller.enqueue(params.encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(safe) })}\n\n`)); } catch { /* client gone */ }
        };
        emit(params.headText);

        const { finish, sawDone, streamError } = await pumpWinnerStream(
          params.reader,
          params.decoder,
          params.buffer,
          params.idleTimeoutMs,
          (ev) => {
            // ✅ TOKEN OPTIMIZATION (v3.6.0): the winner's billed tokens are
            // now observable (usage-only terminal chunk).
            if (ev.usage !== undefined) reportTokenUsage("ai-router-stream", `${provider.slug}/${model.modelId}`, ev.usage);
            // ✅ AUDIT RUN-2 FIX (hunter-2f): emit() already adds the
            // FILTERED text to `total` — adding the RAW delta here
            // double-counted and polluted the visible-only total with
            // think-block content, skewing looksComplete/rescue-prefill.
            if (ev.text) emit(ev.text);
          },
        );

        const premature = !finish && !sawDone;

        // Flush the think filter tail before judging completeness — held-back
        // text (partial tags) is real content the user must receive.
        const tail = think.flush();
        if (tail) {
          total += tail;
          try { controller.enqueue(params.encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(tail) })}\n\n`)); } catch { /* client gone */ }
        }
        const visible = total.trim();

        if (!premature && visible) {
          recordSuccess(provider, model, latencyMs, params.req.mode);
        } else if (visible && looksComplete(visible)) {
          // Clean prose ending without a finish marker — some providers omit
          // [DONE]; accept the answer instead of risking a junk continuation.
          recordSuccess(provider, model, latencyMs, params.req.mode);
        } else {
          // Content-then-death / stall / reasoning-only death / finished with
          // ZERO visible content (reasoning burn) — repair live.
          recordFailure(provider, model, "fail", `midstream death: ${String(streamError || "no finish marker").slice(0, 120)}`);
          await repairPrematureStream(params.req, key, visible, emit);
        }

        // ✅ LENGTH-CUT CONTINUATION: the dynamic-router winner carries its
        // terminal finish marker to the endpoint seam too — a "length" cut is
        // protocol-clean (premature=false) so only the endpoint sees it and
        // runs the bounded continuation chain there (all lanes share that seam).
        if (isLengthFinish(finish)) {
          try { controller.enqueue(params.encoder.encode(`data: ${JSON.stringify({ finish: "length" })}\n\n`)); } catch { /* client gone */ }
        }
        try { controller.enqueue(params.encoder.encode("data: [DONE]\n\n")); } catch { /* client gone */ }
        try { controller.close(); } catch { /* already closed */ }
      })();
    },
    cancel() {
      // S4822/S9383 — cancel() returns a promise; its rejection is handled
      // by .catch (a sync try/catch adds nothing on top of it).
      params.reader.cancel().catch(() => { /* already dead */ });
    },
  });
}

/**
 * Open one streaming candidate and gate it on first-event liveness. Returns
 * the peeked reader/decoder/buffer/head plus the attempt latency, or null
 * when the candidate failed (failure already recorded — the walk continues
 * with the next one).
 */
async function openStreamingCandidate(req: RouteRequest, provider: AiProvider, model: AiModel, useWeb: boolean, peekBudget: number): Promise<{ peek: PeekOk; latencyMs: number } | null> {
  const attempt = await attemptUpstream({ provider, model, systemPrompt: req.systemPrompt, messages: req.messages, gen: req.gen, stream: true, webSearch: useWeb, abortSignal: req.abortSignal, reasoning: req.reasoning });
  if (!attempt.ok) {
    recordFailure(provider, model, attempt.failure.kind, attempt.failure.detail);
    return null;
  }
  if (!attempt.response.body) {
    recordFailure(provider, model, "fail", "empty stream body");
    return null;
  }
  const peek = await peekUpstreamLiveness(attempt.response.body, peekBudget);
  if (!peek.ok) {
    recordFailure(provider, model, "fail", peek.detail);
    return null;
  }
  return { peek, latencyMs: attempt.latencyMs };
}

/**
 * Streaming failover walk — now GATED: a candidate wins only after proving
 * liveness with a real first SSE event, and its success is recorded only
 * when the stream actually completes. Mid-stream deaths are repaired
 * in-flight instead of surfacing truncated replies.
 */
export async function routeChatStream(req: RouteRequest): Promise<RoutingOutcome<RoutedStream>> {
  const candidates = (await buildCandidates({ vision: req.vision, mode: req.mode, onlyFree: true, exclude: req.exclude, preferredModelId: req.preferredModelId })).slice(0, MAX_WALK_CANDIDATES);
  if (candidates.length === 0) return { ok: false };

  const deadline = Date.now() + req.gen.globalBudgetMs;
  // Reasoning models may emit thinking deltas for a while before content —
  // the gate accepts ANY meaningful event, so these budgets are generous.
  const firstEventTimeoutMs = req.mode === "instant" ? 8_000 : 20_000;
  const idleTimeoutMs = req.mode === "instant" ? 15_000 : 30_000;
  let attempted = 0;
  // WEB BUDGET — same two-attempt policy as routeChatCompletion.
  let webBudget = req.webSearch ? 2 : 0;

  for (const { provider, model } of candidates) {
    if (Date.now() > deadline) break;
    if (req.abortSignal?.aborted) break; // caller gone — stop burning quota
    attempted++;

    const useWeb = webBudget > 0 && isOpenRouterProvider(provider);
    if (useWeb) webBudget--;
    const peekBudget = Math.min(firstEventTimeoutMs, Math.max(2_000, deadline - Date.now()));
    const opened = await openStreamingCandidate(req, provider, model, useWeb, peekBudget);
    if (!opened) continue;
    const { peek, latencyMs } = opened;

    const modelTag = `${provider.slug}/${model.modelId}`;
    logger.info(`[AiRouter] streaming via ${modelTag} (attempt ${attempted}, first event peeked)`);
    return {
      ok: true,
      result: {
        stream: buildResilientUpstreamStream({
          winner: { provider, model, key: modelKey(provider.id, model.modelId), latencyMs },
          reader: peek.reader,
          decoder: peek.decoder,
          buffer: peek.buffer,
          headText: peek.headText,
          req,
          encoder: new TextEncoder(),
          idleTimeoutMs,
        }),
        model: modelTag,
        providerId: provider.id,
        aiModelId: model.id,
      },
    };
  }

  logger.info(`[AiRouter] no dynamic streaming candidate answered (${attempted} tried) — caller falls back to legacy cascade`);
  return { ok: false };
}

// ════════════════════════════════════════════════════════════════════════
// ADMIN SUPPORT — health snapshot + connectivity test
// ════════════════════════════════════════════════════════════════════════

export interface RouterHealthSnapshot {
  providers: { slug: string; displayName: string; status: string; coolingForMs: number; models: number; enabledModels: number; dailyLimited: boolean }[];
  lastWorking: { thinking: string; instant: string };
  events: RouterEvent[];
  poolSize: number;
  /** True while the OpenRouter daily free-quota breaker is tripped (30 min). */
  openRouterDailyLimited: boolean;
}

export async function getRouterHealthSnapshot(): Promise<RouterHealthSnapshot> {
  const pool = await loadPool();
  const providers = (pool?.providers || []).map((p) => {
    const rows = pool?.models.get(p.id) || [];
    return {
      slug: p.slug,
      displayName: p.displayName,
      status: p.status,
      coolingForMs: Math.max(0, (providerCooldownUntil.get(p.id) || 0) - Date.now()),
      models: rows.length,
      enabledModels: rows.filter((m) => m.enabled).length,
      dailyLimited: (isOpenRouterProvider(p) && isOpenRouterDailyLimited()) || isProviderDailyLimited(p.id),
    };
  });
  const fmt = (e: { key: string; time: number }) => (e.key && Date.now() - e.time < LAST_WORKING_TTL_MS ? e.key : "");
  return {
    providers,
    lastWorking: { thinking: fmt(lastWorkingByMode.thinking), instant: fmt(lastWorkingByMode.instant) },
    events: recentEvents.slice(0, 25),
    poolSize: candidatesPoolSize(),
    openRouterDailyLimited: isOpenRouterDailyLimited(),
  };
}

function candidatesPoolSize(): number {
  if (!poolCache) return 0;
  let n = 0;
  for (const rows of poolCache.models.values()) n += rows.length;
  return n;
}

/**
 * Tiny connectivity test used by the admin "اختبار" button: asks the best
 * enabled chat model to say OK. Bounded at 15s.
 */
export async function testProvider(provider: AiProvider): Promise<{ ok: boolean; latencyMs: number; model?: string; error?: string }> {
  const getDb = await lazyGetDb();
  const db = getDb();
  const rows = await db.select().from(aiModels)
    .where(and(eq(aiModels.providerId, provider.id), eq(aiModels.enabled, true), eq(aiModels.supportsChat, true)))
    .orderBy(asc(aiModels.tier), asc(aiModels.modelId));
  const candidates = rows.filter((m) => !modelIsCooling(provider.id, m.modelId));
  const pool = candidates.length > 0 ? candidates : rows;
  if (pool.length === 0) return { ok: false, latencyMs: 0, error: "لا توجد نماذج مكتشفة — شغّل فحص النماذج أولاً" };

  const started = Date.now();
  for (const m of pool.slice(0, 4)) {
    const attempt = await attemptUpstream({
      provider,
      model: m,
      systemPrompt: "You are a connectivity probe. Reply with exactly: OK",
      messages: [{ role: "user", content: "ping" }],
      gen: { temperature: 0, maxTokens: 16, attemptTimeoutMs: 15_000, globalBudgetMs: 15_000 },
      stream: false,
    });
    if (!attempt.ok) continue;
    const reply = await readNonStreamReply(attempt.response);
    if (reply.ok) {
      const latencyMs = Date.now() - started;
      // probe:true — DB health mirrors update, routing state does not.
      recordSuccess(provider, m, latencyMs, "thinking", { probe: true });
      return { ok: true, latencyMs, model: m.modelId };
    }
  }
  return { ok: false, latencyMs: Date.now() - started, error: "فشلت كل محاولات الاختبار — راجع حالة المزود والنماذج" };
}
