/**
 * CHATBOT STREAMING — SSE streaming responses for all providers
 *
 * Contains:
 *   - Provider selection for streaming (pickWorkingModel) — mode-aware routing:
 *       thinking → NVIDIA → OpenRouter (tier-1) → Groq (strongest first)
 *       instant  → Groq → OpenRouter (preferred fast model) → NVIDIA (fastest first)
 *   - SSE stream processing helpers
 *   - NVIDIA streaming (MiniMax-M3, strongest free model)
 *   - Groq streaming with model cascade
 *   - OpenRouter streaming
 *   - getStreamResponse() — main streaming entry point
 *
 * Each mode carries its own ModeTuning (prompt, temperature, max_tokens,
 * timeouts) from MODE_TUNING in chatbot-prompts.ts, threaded through every
 * provider call and fallback chain.
 *
 * All non-streaming provider logic (config, health tracking, tryNvidia/tryGroq,
 * openRouterFallback, getChatResponse) lives in chatbot.ts.
 * System prompts live in chatbot-prompts.ts.
 */

import { headerTimeoutSignal } from "./abort-utils.js";
import { buildUpstreamSSETransform, disableWebPluginFor, isChatLaneModel, isDiscoveredModelId, isWebPluginDisabled, noteOpenRouterDailyLimit, routeChatStream, WEB_PLUGIN_BODY } from "./ai-router.js";
import {
  AI_MODELS,

  // ── Shared types ──
  type ChatApiMessage,

  // ── Health state (mutable via properties; direct scalar reassignments crash in ESM) ──
  chatHealth,
  GROQ_API_KEY,
  GROQ_ENDPOINT,
  GROQ_MODELS,

  // ── Fallback functions ──
  groqFallback,
  groqIsAvailable,
  INSTANT_FAST_MODELS,
  liveGroqModels,
  modelFailCount,
  // ── Config constants ──
  NVIDIA_API_KEY,
  NVIDIA_ENDPOINT,
  NVIDIA_MODEL,
  nvidiaFallback,

  // ── Availability checks ──
  nvidiaIsAvailable,
  OPENROUTER_API_KEY,
  openRouterFallback,
  validateGroqKey,

  // ── Validation functions ──
  validateNvidiaKey,
  validateOpenRouterKey,
} from "./chatbot.js";
import { type ByokConfig, tryByokStream } from "./chatbot-byok.js";
import { buildCablesContextBlock, hasCablesIntent } from "./chatbot-cables.js";
import { webIntentFromMessages } from "./chatbot-intent.js";
import { getSystemPrompt, MODE_TUNING, type ModeTuning, sanitizeReplyOutput } from "./chatbot-prompts.js";
import { buildRefsContextBlock } from "./chatbot-refs.js";
import { buildSaadatContextBlock } from "./chatbot-saadat.js";
import type { ParsedScreenContext } from "./chatbot-screen.js";
import { extractRoutingSignal } from "./chatbot-skillnet.js";
import { buildAugmentedTextMessages, buildVisionFailureMessages, readImageViaVisionModels } from "./chatbot-vision.js";
import { logger } from "./logger.js";
import { ThinkStreamFilter } from "./think-filter.js";
import { reportTokenUsage } from "./token-usage.js";

// ════════════════════════════════════════════════════════════════════════
// STREAMING — provider selection
// ════════════════════════════════════════════════════════════════════════

/**
 * Provider selection result — carries the mode tuning so every provider
 * call and fallback uses the same temperature / max_tokens / timeouts.
 */
type PickedProvider = {
  provider: "nvidia" | "groq" | "openrouter";
  modelId: string;
  systemPrompt: string;
  tuning: ModeTuning;
  /** Web-grounding (OpenRouter web plugin) — thinking accuracy lane only. */
  webSearch?: boolean;
};

/** Successful stream outcome (vs the `{ error }` failure shape). */
type StreamedSuccess = { stream: ReadableStream<Uint8Array>; model: string };

/** Result shape shared by every streaming provider lane. */
type StreamResult = StreamedSuccess | { error: string };

/** Request shape shared by the streaming entry points (getStreamResponse et al). */
type StreamRequest = {
  messages: ChatApiMessage[];
  language?: string;
  mode?: "thinking" | "instant";
  /** Real course-catalog text (api/lib/course-catalog.ts) — injected into the system prompt. */
  catalog?: string;
  /** ✅ TOKEN OPTIMIZATION (v3.6.0): catalog block style (full | lite). */
  catalogMode?: "full" | "lite";
  /** Image attached to the last user message — force vision-only routing. */
  vision?: boolean;
  /** Rolling summary of this user's older conversations (chat-history.ts). */
  historySummary?: string;
  /** ✅ SCREEN CONTEXT: validated user-screen snapshot (chatbot-screen.ts) —
   *  grounds every answer in the user's CURRENT open screen. */
  screen?: ParsedScreenContext;
  /** LIVE SCREEN: the last user message image is a frame of the user's
   *  actual screen (source: "screen_capture") — arms the screen-teacher
   *  prompt for grounded step-by-step guidance. */
  screenCapture?: boolean;
  /** Persistence escalation (walk rounds ≥ 2): skip the dynamic router and
   *  go straight to the resilient legacy backbone — a storming dynamic pool
   *  must never re-burn every round's budget before Groq/NVIDIA answer. */
  preferLegacy?: boolean;
  /** ✅ ARCH-AUDIT FIX: forwarded to the dynamic walk — a walk abandoned by
   *  the endpoint (hard cap / client disconnect) stops burning quota. */
  abortSignal?: AbortSignal;
  /** ✅ BYOK (bring-your-own-key): the authenticated user's own OpenAI-
   *  compatible provider (api/lib/chatbot-byok.ts). Tried FIRST with the same
   *  system prompt before the platform walk; any failure falls straight back
   *  into the platform cascade. Text lane only (vision keeps the platform
   *  two-pass pipeline). */
  byok?: ByokConfig | null;
};

/**
 * Try to pick the NVIDIA provider if available (strongest free model).
 * S7503: synchronous probe — no await, returns the pick directly.
 */
function tryPickNvidiaProvider(systemPrompt: string, tuning: ModeTuning): PickedProvider | null {
  if (!nvidiaIsAvailable()) return null;
  if (chatHealth.nvidiaKeyValid === null) {
    validateNvidiaKey();
  }
  if (!nvidiaIsAvailable()) return null;
  logger.info(`[Chatbot] Using TIER 1: ${NVIDIA_MODEL} (NVIDIA)`);
  return { provider: "nvidia", modelId: NVIDIA_MODEL, systemPrompt, tuning };
}

/**
 * Try to pick the Groq provider if available.
 * S7503: synchronous probe — no await, returns the pick directly.
 */
function tryPickGroqProvider(systemPrompt: string, tuning: ModeTuning): PickedProvider | null {
  if (!groqIsAvailable()) return null;
  if (chatHealth.groqKeyValid === null) {
    validateGroqKey();
  }
  if (!groqIsAvailable()) return null;
  const liveModels = liveGroqModels();
  const modelId = liveModels[chatHealth.groqCurrentModelIndex % Math.max(1, liveModels.length)] || GROQ_MODELS[0];
  logger.info(`[Chatbot] Using TIER: ${modelId} (Groq — fastest)`);
  return { provider: "groq", modelId, systemPrompt, tuning };
}

/**
 * Try to pick an OpenRouter provider (last working model or best tier-1).
 *
 * Mode-aware: instant mode starts from its preferred FAST model and never
 * reuses a last-working model that belongs to the thinking tier, so the two
 * modes stay on visibly different models even when both land on OpenRouter.
 */
async function tryPickOpenRouterProvider(systemPrompt: string, tuning: ModeTuning, webSearch = false): Promise<PickedProvider | null> {
  if (!chatHealth.openrouterKeyValidated) {
    await validateOpenRouterKey();
  }
  if (chatHealth.openrouterKeyValid === false) return null;

  const preferred = tuning.openRouterPreferredModel;

  // Mode-scoped last-working shortcut: each mode only reuses a model that
  // THIS mode previously succeeded with — thinking never inherits instant's
  // fast-lane model and vice versa (no mode collapse in either direction).
  const modeKey: "thinking" | "instant" = tuning === MODE_TUNING.instant ? "instant" : "thinking";
  const lastEntry = chatHealth.lastWorkingByMode[modeKey];
  if (
    lastEntry?.model &&
    (Date.now() - lastEntry.time) < 300_000 && // ✅ 5-min TTL — same window as chatbot.ts/ai-router.ts (was a drifting 10-min here)
    (modelFailCount[lastEntry.model] || 0) < 3 &&
    (!preferred || lastEntry.model === preferred) &&
    isChatLaneModel(lastEntry.model)
  ) {
    logger.info("[Chatbot] Using last working OpenRouter model", { model: lastEntry.model, mode: modeKey });
    return { provider: "openrouter", modelId: lastEntry.model, systemPrompt, tuning, webSearch };
  }

  // Mode's preferred fast model (instant), if healthy
  if (preferred && isChatLaneModel(preferred) && (modelFailCount[preferred] || 0) < 3 && AI_MODELS.some(m => m.id === preferred)) {
    logger.info("[Chatbot] Using preferred fast OpenRouter model", { model: preferred });
    return { provider: "openrouter", modelId: preferred, systemPrompt, tuning, webSearch };
  }

  // Use best tier-1 chat-lane model directly — no probing needed
  const bestModel = AI_MODELS.find(m => m.tier === 1 && isChatLaneModel(m.id));
  if (bestModel) {
    logger.info("[Chatbot] Using best OpenRouter model", { model: bestModel.id });
    return { provider: "openrouter", modelId: bestModel.id, systemPrompt, tuning, webSearch };
  }

  return null;
}

/** Arguments for pickWorkingModel — bundled object (was 10 positional params). */
type PickWorkingModelArgs = {
  messages: ChatApiMessage[];
  language?: string;
  mode?: "thinking" | "instant";
  catalog?: string;
  historySummary?: string;
  screen?: ParsedScreenContext;
  /** LIVE SCREEN: last user image is a frame of the user's real screen —
   *  arms the screen-teacher prompt in the legacy backbone too. */
  screenCapture?: boolean;
  /** ✅ ROOT-CURE (2026-11-13, vision block was dead in production): the
   *  vision pass-2 legacy lane must build its prompt with vision=true so the
   *  screen-teacher / image-analysis block reaches the legacy backbone too
   *  (the dynamic-router path threads the flag separately). */
  vision?: boolean;
  /** ✅ TOKEN OPTIMIZATION (v3.6.0): catalog block style (full | lite). */
  catalogMode?: "full" | "lite";
  /** ✅ TOKEN OPTIMIZATION (v3.6.0): intent-gated web grounding (computed
   *  once by getStreamResponse over the latest user message). */
  webSearch?: boolean;
};

export async function pickWorkingModel({
  messages,
  language,
  mode = "thinking",
  catalog,
  historySummary,
  screen,
  screenCapture,
  vision,
  catalogMode,
  webSearch,
}: PickWorkingModelArgs): Promise<PickedProvider | null> {
  const tuning = mode === "instant" ? MODE_TUNING.instant : MODE_TUNING.thinking;
  // ✅ ARCH-AUDIT FIX (stream legacy path silently drops the long-term memory
  // summary): pickWorkingModel rebuilt its own system prompt without the
  // rolling summary, so whenever streaming fell back to the legacy chain
  // (Groq/NVIDIA/static OpenRouter), logged-in users lost all cross-session
  // continuity that the non-stream path kept. The summary now threads through.
  // ✅ SCREEN CONTEXT: the screen snapshot threads through the same way — the
  // legacy backbone must see the user's current screen too.
  // ✅ SKILLNET ROUTING (v3.5.0): the previously-unused messages parameter is
  // now the routing signal source — the legacy backbone gets the same routed
  // prompt as the dynamic router path.
  const routingSignal = extractRoutingSignal(messages);
  // ✅ SAADAT ACADEMIC CORE (v1.1.0): academic-intent-gated RAG block from
  // the Solutions-Manual knowledge base ("" → prompt unchanged).
  const saadatContext = buildSaadatContextBlock(routingSignal, language === "ar" ? "ar" : "en", mode);
  // ✅ CABLES & EGYPTIAN-CODE EXPERT CORE (v1.0.0): cables-intent-gated block
  // (CALC-SHEET + catalogue/Code excerpts) — "" → prompt unchanged.
  const cablesContext = buildCablesContextBlock(routingSignal, language === "ar" ? "ar" : "en", mode);
  const cablesIntentActive = hasCablesIntent(routingSignal);
  const refsContext = buildRefsContextBlock(routingSignal, language === "ar" ? "ar" : "en", mode, { cablesIntentActive });
  // ✅ ROOT-CURE (2026-11-13): the vision flag threads into the legacy prompt.
  const systemPrompt = getSystemPrompt(language, mode, catalog, vision === true, historySummary, screen, screenCapture, routingSignal, false, catalogMode, saadatContext, cablesContext, refsContext);

  if (mode === "instant") {
    // ─── INSTANT: fastest first — Groq → OpenRouter (fast model) → NVIDIA ───
    const groqPick = tryPickGroqProvider(systemPrompt, tuning);
    if (groqPick) return groqPick;

    const openRouterPick = await tryPickOpenRouterProvider(systemPrompt, tuning, webSearch);
    if (openRouterPick) return openRouterPick;

    logger.warn("[Chatbot] Groq + OpenRouter unavailable — using NVIDIA for instant mode");
    const nvidiaPick = tryPickNvidiaProvider(systemPrompt, tuning);
    if (nvidiaPick) return nvidiaPick;

    return null;
  }

  // ─── THINKING: strongest first — NVIDIA → OpenRouter → Groq ───
  const nvidiaPick = tryPickNvidiaProvider(systemPrompt, tuning);
  if (nvidiaPick) return nvidiaPick;

  const openRouterPick = await tryPickOpenRouterProvider(systemPrompt, tuning, webSearch);
  if (openRouterPick) return openRouterPick;

  logger.warn("[Chatbot] NVIDIA + OpenRouter unavailable — using Groq for thinking mode");
  const groqPick = tryPickGroqProvider(systemPrompt, tuning);
  if (groqPick) return groqPick;

  return null;
}

// ════════════════════════════════════════════════════════════════════════
// SSE STREAMING HELPERS
// ════════════════════════════════════════════════════════════════════════

/**
 * ✅ ROOT-CURE (2026-11-13): error responses whose bodies are never consumed
 * pin the undici socket until GC — release them on every non-429 error path.
 */
function discardStreamBody(response: Response): void {
  try { void response.body?.cancel().catch(() => { /* already dead */ }); } catch { /* no body */ }
}

function buildStreamErrorResponse(kind: "noProvider" | "openRouterError" | "openRouterConnectError", language?: string): { error: string } {
  const messages: Record<typeof kind, { ar: string; en: string }> = {
    // Never-error tone: this copy only reaches the user after the endpoint's
    // full persistence loop AND the client's silent retries are exhausted.
    // It must read like a busy assistant, never like a failure screen.
    noProvider: {
      ar: "الخدمة تمر بضغط عالٍ في هذه اللحظات — أعد إرسال سؤالك بعد لحظة وسأجيبك فوراً ⚡",
      en: "The service is under heavy load right now — please send your question again in a moment and I'll answer right away ⚡",
    },
    openRouterError: {
      ar: "عذراً، حدث خطأ. يرجى المحاولة مرة أخرى.",
      en: "Sorry, an error occurred. Please try again.",
    },
    openRouterConnectError: {
      ar: "تعذر الاتصال بالخدمة. يرجى المحاولة مرة أخرى.",
      en: "Could not connect to the service. Please try again.",
    },
  };
  return { error: language === "ar" ? messages[kind].ar : messages[kind].en };
}

/**
 * Process one SSE line from an upstream chat-completion stream.
 * Reasoning-guard: deltas pass through the ThinkStreamFilter — any model
 * emitting <think>/<reasoning> blocks has them stripped BEFORE the text
 * ever reaches the client. Mutates `state.sawContent` and `state.streamClosed`.
 * Returns true to break the surrounding for-of loop (when the stream is closed).
 */
function processSSEDeltaLine(
  line: string,
  encoder: TextEncoder,
  controller: ReadableStreamDefaultController<Uint8Array>,
  state: { sawContent: boolean; streamClosed: boolean },
  think: ThinkStreamFilter,
): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed === "data: [DONE]") return false;
  if (!trimmed.startsWith("data: ")) return false;
  try {
    const parsed = JSON.parse(trimmed.slice(6));
    const delta = parsed.choices?.[0]?.delta;
    if (!delta) return false;
    if (delta.content) {
      const safe = think.push(delta.content);
      if (safe) {
        state.sawContent = true;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(safe) })}\n\n`));
        } catch {
          state.streamClosed = true;
          return true;
        }
      }
    }
  } catch {
    // Skip malformed JSON chunks
  }
  return false;
}

/**
 * Flush any trailing buffered SSE line after the upstream stream ends.
 */
function flushTrailingSSEBuffer(
  buffer: string,
  encoder: TextEncoder,
  controller: ReadableStreamDefaultController<Uint8Array>,
  state: { sawContent: boolean; streamClosed: boolean },
  think: ThinkStreamFilter,
): void {
  if (state.streamClosed) return;
  const rest = buffer.trim();
  if (!rest.startsWith("data: ") || rest.slice(6).trim() === "[DONE]") return;
  try {
    const parsed = JSON.parse(rest.slice(6).trim());
    const delta = parsed.choices?.[0]?.delta;
    if (delta?.content) {
      const safe = think.push(delta.content);
      if (safe) {
        state.sawContent = true;
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(safe) })}\n\n`)); } catch { /* already closed */ }
      }
    }
  } catch {
    // Skip malformed trailing chunk
  }
}

/**
 * Drain the upstream SSE reader into the controller (throws on read errors —
 * caller owns the error/cleanup contract). Mutates `state` as it goes.
 */
async function pumpSSEUpstream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  encoder: TextEncoder,
  controller: ReadableStreamDefaultController<Uint8Array>,
  state: { sawContent: boolean; streamClosed: boolean },
  think: ThinkStreamFilter,
): Promise<void> {
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done || state.streamClosed) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // keep incomplete line

    for (const line of lines) {
      if (state.streamClosed) break;
      if (processSSEDeltaLine(line, encoder, controller, state, think)) break;
    }
  }

  flushTrailingSSEBuffer(buffer, encoder, controller, state, think);
  // Emit any tail the think filter held back (partial-tag safety). An
  // unclosed <think> at stream end flushes "" — the zero-content guard
  // below then recovers via the fallback chain.
  const tail = think.flush();
  if (tail && !state.streamClosed) {
    state.sawContent = true;
    try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(tail) })}\n\n`)); } catch { /* closed */ }
  }
}

/**
 * Zero-content recovery: OpenRouter → Groq non-streaming fallbacks, each
 * emitted as a single SSE chunk.
 */
async function emitNoContentFallback(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  encoder: TextEncoder,
  controller: ReadableStreamDefaultController<Uint8Array>,
): Promise<void> {
  const fbOR = await openRouterFallback(request.messages, picked.systemPrompt, request.language, picked.tuning, false, request.abortSignal);
  if (fbOR) {
    try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(fbOR.reply) })}\n\n`)); } catch { /* controller already closed */ }
  } else {
    const fbGroq = await groqFallback(request.messages, picked.systemPrompt, picked.tuning, request.abortSignal);
    if (fbGroq) {
      try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(fbGroq.reply) })}\n\n`)); } catch { /* controller already closed */ }
    }
  }
}

/**
 * Pump an OpenAI-compatible SSE upstream (NVIDIA) into our SSE controller.
 * If no usable content arrives, recover via OpenRouter then Groq.
 */
async function pumpNvidiaStream(
  upstream: ReadableStream<Uint8Array>,
  decoder: TextDecoder,
  encoder: TextEncoder,
  controller: ReadableStreamDefaultController<Uint8Array>,
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
): Promise<void> {
  const reader = upstream.getReader();
  const think = new ThinkStreamFilter();
  const state = { sawContent: false, streamClosed: false };
  try {
    await pumpSSEUpstream(reader, decoder, encoder, controller, state, think);
  } catch (e) {
    try { controller.error(e); } catch { /* already closed */ }
    return;
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  if (!state.sawContent) {
    logger.warn("[Chatbot/Stream] NVIDIA returned no visible content — trying OpenRouter then Groq...");
    await emitNoContentFallback(request, picked, encoder, controller);
  }

  try { controller.enqueue(encoder.encode("data: [DONE]\n\n")); } catch { /* controller already closed */ }
  try { controller.close(); } catch { /* already closed */ }
}

// ════════════════════════════════════════════════════════════════════════
// NVIDIA STREAMING (TIER 1)
// ════════════════════════════════════════════════════════════════════════

/**
 * NVIDIA stream (MiniMax-M3). The NVIDIA integrate API is OpenAI-compatible,
 * so `stream: true` yields standard SSE `delta.content` chunks.
 * On failure → OpenRouter stream → Groq stream (guaranteed-reply chain).
 */
async function streamNvidiaProvider(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  encoder: TextEncoder,
): Promise<{ stream: ReadableStream<Uint8Array>; model: string } | { error: string }> {
  let response: Response | null = null;
  // ✅ ROOT-CURE (2026-11-13): header-only timeout — the timer is DISARMED as
  // soon as headers arrive, so a long thinking answer streams to completion
  // instead of being silently cut at nvidiaStreamTimeoutMs mid-sentence.
  const nvidiaHeaderTimeout = headerTimeoutSignal(request.abortSignal, picked.tuning.nvidiaStreamTimeoutMs);
  try {
    response = await fetch(NVIDIA_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${NVIDIA_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: picked.modelId,
        messages: [
          { role: "system", content: picked.systemPrompt },
          ...request.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        temperature: picked.tuning.temperature,
        max_tokens: picked.tuning.maxTokens,
        stream: true,
      }),
      // ✅ Review fix: caller abort cancels the in-flight NVIDIA stream fetch.
      signal: nvidiaHeaderTimeout.signal,
    });
  } catch (e) {
    chatHealth.nvidiaConsecFails++;
    chatHealth.nvidiaLastFailTime = Date.now();
    logger.warn("[Chatbot/Stream/NVIDIA] request threw", { error: String(e) });
  } finally {
    nvidiaHeaderTimeout.done();
  }

  if (!response?.ok || !response.body) {
    if (response && (response.status === 401 || response.status === 403)) {
      chatHealth.nvidiaKeyValid = false;
    }
    if (response) {
      chatHealth.nvidiaConsecFails++;
      chatHealth.nvidiaLastFailTime = Date.now();
    }
    logger.warn(`[Chatbot/Stream/NVIDIA] failed (HTTP ${response?.status ?? "no-response"}) — falling back to OpenRouter stream.`);
    const orPick = await tryPickOpenRouterProvider(picked.systemPrompt, picked.tuning);
    if (orPick) {
      return await streamOpenRouterProvider(request, orPick, encoder);
    }
    return await streamGroqProvider(request, { provider: "groq", modelId: "", systemPrompt: picked.systemPrompt, tuning: picked.tuning }, encoder);
  }

  // SUCCESS
  chatHealth.nvidiaConsecFails = 0;
  chatHealth.nvidiaLastSuccess = Date.now();
  chatHealth.nvidiaKeyValid = true;
  logger.info("[Chatbot/Stream/NVIDIA] SUCCESS");

  const upstream = response.body;
  const decoder = new TextDecoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      await pumpNvidiaStream(upstream, decoder, encoder, controller, request, picked);
    },
  });

  return { stream, model: picked.modelId };
}

// ════════════════════════════════════════════════════════════════════════
// GROQ STREAMING (TIER 3)
// ════════════════════════════════════════════════════════════════════════

/**
 * Build a TransformStream that decodes upstream SSE chunks and re-emits
 * lightweight `data: {"text": "..."}` events for our client.
 * Delegates to the SHARED parser in ai-router.ts — one implementation of
 * the OpenAI-compatible SSE protocol for both the dynamic router and the
 * legacy cascade (Sonar: no duplicated parsing logic).
 */
function buildSSEContentTransformStream(encoder: TextEncoder, onUsage?: (usage: unknown) => void): TransformStream<Uint8Array, Uint8Array> {
  return buildUpstreamSSETransform(encoder, onUsage);
}

/**
 * Try a single Groq streaming fetch attempt with the given timeout.
 */
async function tryGroqStreamFetch(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  modelId: string,
  timeout: number,
  attempt: number,
  totalAttempts: number,
): Promise<Response | null> {
  // ✅ ROOT-CURE (2026-11-13): header-only timeout — disarmed once headers
  // arrive so the body streams unbounded (same contract as rawUpstreamFetch).
  const headerTimeout = headerTimeoutSignal(request.abortSignal, timeout);
  try {
    return await fetch(GROQ_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: "system", content: picked.systemPrompt },
          ...request.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        temperature: picked.tuning.temperature,
        max_tokens: picked.tuning.maxTokens,
        stream: true,
      }),
      // ✅ Review fix: caller abort cancels the in-flight Groq stream fetch.
      signal: headerTimeout.signal,
    });
  } catch (e) {
    logger.warn(`[Chatbot/Stream/Groq] ${modelId} attempt ${attempt + 1} threw`, { error: String(e) });
    if (attempt < totalAttempts - 1) await new Promise(r => setTimeout(r, 3000));
    return null;
  } finally {
    headerTimeout.done();
  }
}

/**
 * Inspect a Groq fetch Response and decide whether to use it, retry, or
 * give up on this model.
 */
async function evaluateGroqStreamResponse(
  response: Response,
  modelId: string,
  attempt: number,
  totalAttempts: number,
): Promise<{ kind: "ok" | "retry" | "nextModel" }> {
  if (response.status === 429 || response.status === 503) {
    logger.warn(`[Chatbot/Stream/Groq] ${modelId} overloaded (${response.status}) — trying next model...`);
    return { kind: "nextModel" };
  }
  if (!response.ok || !response.body) {
    logger.warn(`[Chatbot/Stream/Groq] ${modelId} attempt ${attempt + 1} failed: HTTP ${response.status}`);
    if (attempt < totalAttempts - 1) {
      await new Promise(r => setTimeout(r, 3000));
      return { kind: "retry" };
    }
    return { kind: "nextModel" };
  }
  return { kind: "ok" };
}

/**
 * Outcome of one Groq model's attempt cascade:
 *   aborted   — caller abort fired mid-attempts (propagate immediately)
 *   success   — a stream was established
 *   exhausted — every attempt failed; the caller does bookkeeping + next model
 */
type GroqModelAttemptOutcome =
  | { kind: "aborted"; result: { error: string } }
  | { kind: "success"; result: StreamedSuccess }
  | { kind: "exhausted" };

/**
 * Try every per-model timeout for ONE Groq model (see streamGroqProvider).
 */
async function runGroqModelAttempts(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  encoder: TextEncoder,
  modelId: string,
  timeouts: number[],
): Promise<GroqModelAttemptOutcome> {
  for (let attempt = 0; attempt < timeouts.length; attempt++) {
    if (request.abortSignal?.aborted) return { kind: "aborted", result: { error: "aborted" } }; // ✅ AUDIT RUN-2 FIX
    const response = await tryGroqStreamFetch(request, picked, modelId, timeouts[attempt], attempt, timeouts.length);
    if (!response) {
      if (attempt < timeouts.length - 1) continue;
      break;
    }

    const evaluation = await evaluateGroqStreamResponse(response, modelId, attempt, timeouts.length);
    if (evaluation.kind === "nextModel") break;
    if (evaluation.kind === "retry") continue;

    // SUCCESS
    chatHealth.groqConsecFails = 0;
    chatHealth.groqLastSuccess = Date.now();
    chatHealth.groqKeyValid = true;
    logger.info(`[Chatbot/Stream/Groq] ${modelId} SUCCESS`);

    const transformStreamOC = buildSSEContentTransformStream(encoder, (usage) => reportTokenUsage("groq-stream", modelId, usage));
    return { kind: "success", result: { stream: response.body!.pipeThrough(transformStreamOC), model: modelId } };
  }
  return { kind: "exhausted" };
}

/**
 * Groq stream — try each Groq model in cascade.
 * Per-attempt timeouts come from the mode tuning (instant: 12s/20s,
 * thinking: 60s/90s).
 */
async function streamGroqProvider(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  encoder: TextEncoder,
): Promise<StreamResult> {
  const timeouts: number[] = picked.tuning.groqStreamTimeouts;

  const liveModels = liveGroqModels();
  for (let i = 0; i < liveModels.length; i++) {
    if (request.abortSignal?.aborted) return { error: "aborted" }; // ✅ AUDIT RUN-2 FIX
    const modelId = liveModels[i];
    if (!isDiscoveredModelId("groq", modelId)) continue;
    chatHealth.groqCurrentModelIndex = i;

    const outcome = await runGroqModelAttempts(request, picked, encoder, modelId, timeouts);
    if (outcome.kind !== "exhausted") return outcome.result;

    chatHealth.groqConsecFails++;
    chatHealth.groqLastFailTime = Date.now();
    logger.warn(`[Chatbot/Stream/Groq] ${modelId} exhausted — trying next model...`);
  }

  // All Groq models failed
  logger.error("[Chatbot/Stream] All Groq models exhausted — falling back to OpenRouter.");
  return await streamOpenRouterFallback(request, picked.systemPrompt, picked.tuning);
}

// ════════════════════════════════════════════════════════════════════════
// OPENROUTER STREAMING (TIER 2)
// ════════════════════════════════════════════════════════════════════════

/** Append a chat-lane model that is not already in the sweep and still under
 *  the hard fail threshold (S3776 helper shared by both sweep passes). */
function addEligibleOpenRouterModel(candidates: string[], modelId: string): void {
  if (!isChatLaneModel(modelId)) return; // gate: specialists never write chat answers
  if (!candidates.includes(modelId) && (modelFailCount[modelId] || 0) < 3) candidates.push(modelId);
}

/**
 * Candidate sweep order for the OpenRouter stream lane: the picked model,
 * then (instant mode) its fast-model lane, then every chat-lane tier model
 * not already covered and below the fail threshold.
 */
function buildOpenRouterCandidates(picked: PickedProvider): string[] {
  const candidates: string[] = [picked.modelId];
  // Instant mode: fast MoE lane comes right after the preferred model —
  // the thinking tier-1 model is tried only after every fast option
  // (specialists are gated out of the instant lane).
  if (picked.tuning.openRouterPreferredModel) {
    for (const fastModel of INSTANT_FAST_MODELS) addEligibleOpenRouterModel(candidates, fastModel);
  }
  for (const m of AI_MODELS) addEligibleOpenRouterModel(candidates, m.id);
  return candidates;
}

/**
 * One OpenRouter streaming fetch — with the header-only timeout armed per
 * fetch and the web-plugin 402/400 disable-and-retry built in.
 */
async function fetchOpenRouterStreamResponse(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  modelId: string,
  wantsWeb: boolean,
): Promise<Response> {
  const orBody = (withPlugin: boolean) => JSON.stringify({
    model: modelId,
    messages: [
      { role: "system", content: picked.systemPrompt },
      ...request.messages.map((m) => ({ role: m.role, content: m.content })),
    ],
    temperature: picked.tuning.temperature,
    max_tokens: picked.tuning.maxTokens,
    stream: true,
    ...(withPlugin ? { plugins: [WEB_PLUGIN_BODY] } : {}),
  });
  // ✅ ROOT-CURE (2026-11-13): header-only timeout per fetch — disarmed as
  // soon as headers arrive, so a long generation streams to completion
  // instead of being silently truncated at openRouterStreamTimeoutMs.
  const headerTimeout = headerTimeoutSignal(request.abortSignal, picked.tuning.openRouterStreamTimeoutMs);
  let response: Response;
  try {
    response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://ahmedelbaz.qzz.io",
        "X-Title": "Elbaz LMS Chatbot",
      },
      body: orBody(wantsWeb),
      // ✅ Review fix: caller abort cancels the in-flight OpenRouter fetch.
      signal: headerTimeout.signal,
    });
  } finally {
    headerTimeout.done();
  }

  if (!response.ok && wantsWeb && (response.status === 402 || response.status === 400)) {
    disableWebPluginFor();
    discardStreamBody(response); // the mostly-consumed first response must not pin its socket
    logger.warn(`[Chatbot/Stream/OpenRouter] web plugin rejected (HTTP ${response.status}) — retrying ${modelId} without it`);
    const retryTimeout = headerTimeoutSignal(request.abortSignal, picked.tuning.openRouterStreamTimeoutMs);
    try {
      response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://ahmedelbaz.qzz.io",
          "X-Title": "Elbaz LMS Chatbot",
        },
        body: orBody(false),
        signal: retryTimeout.signal,
      });
    } finally {
      retryTimeout.done();
    }
  }
  return response;
}

/** Handle a failed (non-OK or body-less) OpenRouter stream candidate:
 *  hard-skip dead model ids (404 — no sweep budget), sniff the account-level
 *  429 daily-quota breaker, otherwise release the body. Returns whether the
 *  attempt consumed the sweep budget (false only for 404). */
async function recordFailedStreamCandidate(modelId: string, response: Response): Promise<boolean> {
  if (response.status === 404) {
    // Dead model id — mark skipped (fail threshold) and keep sweeping.
    modelFailCount[modelId] = 3;
    logger.warn(`[Chatbot/Stream/OpenRouter] ${modelId} unavailable (HTTP 404) — hard-skipped (no budget cost)`);
    return false;
  }
  // Daily-quota sniff — an account-level 429 arms the shared breaker
  // so the next request skips OpenRouter instantly (Groq answers).
  if (response.status === 429) {
    try {
      const body = (await response.text()).slice(0, 2_000);
      if (/free-models-per-(day|month)/i.test(body)) noteOpenRouterDailyLimit();
    } catch { /* body unreadable — normal 429 handling */ }
  } else {
    discardStreamBody(response);
  }
  modelFailCount[modelId] = (modelFailCount[modelId] || 0) + 1;
  logger.warn(`[Chatbot/Stream/OpenRouter] ${modelId} failed (HTTP ${response.status}) — trying next model...`);
  return true;
}

/** One OpenRouter stream candidate attempt (S3776 helper — the per-candidate
 *  fetch/verify/fail accounting leaves the sweep loop). Returns the stream to
 *  pipe, or the number of real network attempts the failed candidate cost
 *  (0 = 404 hard-skip; 1 = any other failure) — null never happens. */
async function attemptOpenRouterStream(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  modelId: string,
  encoder: TextEncoder,
): Promise<{ stream: ReadableStream<Uint8Array>; model: string } | number> {
  // Web plugin (thinking accuracy lane): OpenRouter-only, honoring the
  // shared breaker. On 402/400 → disable + retry THIS model without it.
  const wantsWeb = picked.webSearch === true && !isWebPluginDisabled();
  try {
    const response = await fetchOpenRouterStreamResponse(request, picked, modelId, wantsWeb);
    if (!response.ok || !response.body) {
      return await recordFailedStreamCandidate(modelId, response) ? 1 : 0;
    }
    const transformStream = buildSSEContentTransformStream(encoder, (usage) => reportTokenUsage("openrouter-stream", modelId, usage));
    return { stream: response.body.pipeThrough(transformStream), model: modelId };
  } catch (e) {
    modelFailCount[modelId] = (modelFailCount[modelId] || 0) + 1;
    logger.warn(`[Chatbot/Stream/OpenRouter] ${modelId} threw — trying next model...`, { error: String(e) });
    return 1;
  }
}

/**
 * OpenRouter stream — direct fetch + transform that extracts `delta.content`.
 * If the picked model fails, sweeps tier-1 then tier-2 models before giving up.
 */
async function streamOpenRouterProvider(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  picked: PickedProvider,
  encoder: TextEncoder,
): Promise<StreamResult> {
  const candidates = buildOpenRouterCandidates(picked);

  // Sweep budget: real network attempts only. HTTP 404 means the model id no
  // longer exists on OpenRouter (pool drift) — those rejects arrive in ~50ms,
  // so they hard-skip the model WITHOUT consuming the budget; otherwise a
  // dead top-of-pool can shield every working model behind the cap.
  let realAttempts = 0;
  for (const modelId of candidates) {
    if (realAttempts >= 8) break;
    if (request.abortSignal?.aborted) return { error: "aborted" }; // ✅ AUDIT RUN-2 FIX
    const attempt = await attemptOpenRouterStream(request, picked, modelId, encoder);
    if (typeof attempt === "number") {
      realAttempts += attempt;
      continue;
    }
    return attempt;
  }

  // Safety net: same depth as the non-streaming path — full OpenRouter
  // non-streaming sweep → Groq → NVIDIA, each emitted as a single SSE chunk,
  // instead of failing the stream outright.
  logger.warn("[Chatbot/Stream/OpenRouter] All streaming candidates failed — using non-streaming cascade fallback.");
  return await streamOpenRouterFallback(request, picked.systemPrompt, picked.tuning);
}

// ════════════════════════════════════════════════════════════════════════
// FALLBACK STREAM HELPERS
// ════════════════════════════════════════════════════════════════════════

/**
 * Wrap a non-streaming fallback reply as a single-chunk SSE stream.
 */
function singleChunkStream(reply: string, encoder: TextEncoder): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      try {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: sanitizeReplyOutput(reply) })}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch { /* controller already closed */ }
    },
  });
}

/**
 * Last-chain fallback: full non-streaming OpenRouter sweep → Groq → NVIDIA,
 * each emitted as a single SSE text chunk so the client sees one clean reply.
 */
async function streamOpenRouterFallback(
  request: { messages: ChatApiMessage[]; language?: string; abortSignal?: AbortSignal },
  systemPrompt: string,
  tuning: ModeTuning = MODE_TUNING.thinking,
): Promise<{ stream: ReadableStream<Uint8Array>; model: string } | { error: string }> {
  const encoder = new TextEncoder();

  const orResult = await openRouterFallback(request.messages, systemPrompt, request.language, tuning, false, request.abortSignal);
  if (orResult) return { stream: singleChunkStream(orResult.reply, encoder), model: orResult.model };

  logger.error("[Chatbot/Stream] OpenRouter fallback failed — trying Groq non-streaming.");
  const groqResult = await groqFallback(request.messages, systemPrompt, tuning, request.abortSignal);
  if (groqResult) return { stream: singleChunkStream(groqResult.reply, encoder), model: groqResult.model };

  logger.error("[Chatbot/Stream] Groq also failed — trying NVIDIA non-streaming.");
  const nvidiaResult = await nvidiaFallback(request.messages, systemPrompt, tuning, request.abortSignal);
  if (nvidiaResult) return { stream: singleChunkStream(nvidiaResult.reply, encoder), model: nvidiaResult.model };

  return {
    error: request.language === "ar"
      ? "الخدمة تمر بضغط عالٍ في هذه اللحظات — أعد إرسال سؤالك بعد لحظة وسأجيبك فوراً ⚡"
      : "The service is under heavy load right now — please send your question again in a moment and I'll answer right away ⚡",
  };
}

// ════════════════════════════════════════════════════════════════════════
// VISION STREAMING POLICY (2026-10-23 live incident):
// The legacy "direct vision streaming" fallbacks (Groq Scout / OpenRouter VL
// writing the FINAL answer) were REMOVED on purpose. Under load they let a
// weak vision model serve the final reply — its broken Arabic spelling
// (verbatim words like رايت/التعاياث) reached users and broke the first-
// impression contract. The answer writer is ALWAYS the text reasoning
// cascade; vision models only ever READ (PASS 1 in chatbot-vision.ts).
// ════════════════════════════════════════════════════════════════════════

/**
 * PASS 1 (READ) + prompt build for the vision two-pass stream. Vision model
 * extracts a factual description (bounded, non-streaming); the returned
 * augmented messages + persona prompt feed the PASS 2 answer cascade.
 */
async function buildVisionPass2Context(request: StreamRequest): Promise<{
  mode: "thinking" | "instant";
  tuning: ModeTuning;
  pass2Messages: ChatApiMessage[];
  systemPrompt: string;
  pass2WebIntent: boolean;
}> {
  const mode: "thinking" | "instant" = request.mode === "instant" ? "instant" : "thinking";
  const tuning = MODE_TUNING[mode];

  // ── PASS 1 (READ): vision model extracts a factual description (bounded,
  // non-streaming — the description is short and the reasoning pass streams).
  const read = await readImageViaVisionModels(request.messages, request.language, request.screenCapture, request.abortSignal);
  const pass2Messages = read.ok && read.description
    ? buildAugmentedTextMessages(request.messages, read.description, request.language)
    : buildVisionFailureMessages(request.messages, request.language);
  // ✅ SKILLNET ROUTING (v3.5.0): the augmented pass-2 messages carry the
  // vision model's screen description — the router matches software/study
  // names from BOTH the user's caption and the screen text itself.
  // routingFloor=true: an image WAS attached — the historical pass-2 prompt
  // always carried the full core set, so the technical floor is forced even
  // when the reader failed and the description is just the honesty note.
  const routingSignal = extractRoutingSignal(pass2Messages);
  // ✅ SAADAT ACADEMIC CORE (v1.1.0): an attached image often contains a
  // handwritten problem from the textbook — the academic RAG block rides
  // along whenever the caption/description text matches academic intent.
  const saadatContext = buildSaadatContextBlock(routingSignal, request.language === "ar" ? "ar" : "en", mode);
  // ✅ CABLES & EGYPTIAN-CODE EXPERT CORE (v1.0.0): the caption/description
  // text can describe a panel or cable drawing — the cables block rides along
  // on the same intent gate as the text path.
  const cablesContext = buildCablesContextBlock(routingSignal, request.language === "ar" ? "ar" : "en", mode);
  const cablesIntentActive = hasCablesIntent(routingSignal);
  const refsContext = buildRefsContextBlock(routingSignal, request.language === "ar" ? "ar" : "en", mode, { cablesIntentActive });
  // ✅ ROOT-CURE (2026-11-13, vision block was dead in production): the vision
  // pass-2 IS a vision request — the screen-teacher block (live frames) or
  // the generic image-analysis block (ordinary attachments) must reach the
  // persona prompt on EVERY lane (dynamic router, legacy backbone, fallback).
  const systemPrompt = getSystemPrompt(request.language, mode, request.catalog, true, request.historySummary, request.screen, request.screenCapture, routingSignal, true, request.catalogMode, saadatContext, cablesContext, refsContext);

  // ✅ TOKEN OPTIMIZATION (v3.6.0): web grounding gated by intent — the
  // description+question text decides (versions/prices/news need live data;
  // a screenshot walkthrough usually does not).
  const pass2WebIntent = webIntentFromMessages(pass2Messages);

  return { mode, tuning, pass2Messages, systemPrompt, pass2WebIntent };
}

/**
 * MAIN VISION streaming entry point — mirrors getStreamResponse but with a
 * vision-only provider chain and a friendly bilingual failure message.
 */
async function getVisionStreamResponse(request: StreamRequest): Promise<StreamResult> {
  const encoder = new TextEncoder();
  const { mode, tuning, pass2Messages, systemPrompt, pass2WebIntent } = await buildVisionPass2Context(request);

  // ── PASS 2 (ANSWER): streaming reasoning-first cascade over the TEXT
  // description — the strongest available model writes the answer.
  // Vision+image requests get a PATIENTER budget than plain instant text:
  // the user already waited for the read — a busy moment must not downgrade
  // the answer writer to a weak vision model (live incident: garbled Arabic
  // spelling served by a VL model under the old 12s instant budget).
  // ✅ ROOT-CURE (2026-11-13): the vision lane honors the persistence
  // escalation (preferLegacy) exactly like the text path — persistence
  // rounds ≥ 1 skip the dynamic walk instead of re-burning its budget.
  if (!request.preferLegacy) {
    const routed = await routeChatStream({
      messages: pass2Messages,
      systemPrompt,
      mode,
      vision: false,
      language: request.language,
      preferredModelId: tuning.openRouterPreferredModel,
      // ✅ AUDIT RUN-2 FIX: the vision stream walk honors the caller's abort —
      // the signal was previously dropped on this lane entirely.
      abortSignal: request.abortSignal,
      webSearch: mode === "thinking" && pass2WebIntent,
      gen: mode === "instant"
        ? { temperature: tuning.temperature, maxTokens: tuning.maxTokens, attemptTimeoutMs: 15_000, globalBudgetMs: 24_000 }
        : { temperature: tuning.temperature, maxTokens: tuning.maxTokens, attemptTimeoutMs: 20_000, globalBudgetMs: 22_000 },
    });
    if (routed.ok) return { stream: routed.result.stream, model: routed.result.model };
  }

  // Legacy streaming text cascade over the augmented (text-only) messages.
  const pass2Request = { ...request, messages: pass2Messages };
  // ✅ ROOT-CURE (2026-11-13): vision=true — the legacy lane's prompt carries
  // the screen-teacher / image-analysis block too (see pickWorkingModel).
  const picked = await pickWorkingModel({
    messages: pass2Messages,
    language: request.language,
    mode,
    catalog: request.catalog,
    historySummary: request.historySummary,
    screen: request.screen,
    screenCapture: request.screenCapture,
    vision: true,
    catalogMode: request.catalogMode,
    webSearch: pass2WebIntent,
  });
  if (picked) {
    if (picked.provider === "nvidia") {
      return await streamNvidiaProvider(pass2Request, picked, encoder);
    }
    if (picked.provider === "groq") {
      return await streamGroqProvider(pass2Request, picked, encoder);
    }
    return await streamOpenRouterProvider(pass2Request, picked, encoder);
  }

  // ── Last resort: the reasoning cascade is text-only by POLICY — a vision
  // model NEVER writes the final answer (live incident 2026-10-23: a VL model
  // served the final reply under load and its broken Arabic spelling reached
  // the user — exactly what the two-pass policy exists to prevent). Instead
  // of offering the raw multimodal request to vision models, run the
  // non-streaming TEXT cascade over the SAME description (already paid for —
  // the read is memoized) and emit it as one clean chunk; the client reveal
  // queue paces it like normal typing. If even that fails → calm busy note
  // (the client silently retries; no weak-model garbage ever reaches the UI).
  logger.warn("[Chatbot/Vision/Stream] reasoning cascade unavailable — falling back to the non-streaming text cascade over the description.");
  // ✅ ROOT-CURE (2026-11-13): streamOpenRouterFallback ALWAYS returns an
  // object ({stream,model} or {error}) — the truthiness check made the
  // vision-specific busy copy below dead code. Return directly.
  return await streamOpenRouterFallback(pass2Request, systemPrompt, tuning);
}

// ════════════════════════════════════════════════════════════════════════
// MAIN STREAMING ENTRY POINT
// ════════════════════════════════════════════════════════════════════════

/**
 * BYOK lane (bring-your-own-key): try the user's own provider first with the
 * identical system prompt. Returns null when the lane did not answer (fall
 * through to the platform cascade), or the stream / abort error otherwise.
 */
async function tryByokLane(request: StreamRequest, byok: ByokConfig): Promise<StreamResult | null> {
  const routerMode: "thinking" | "instant" = request.mode === "instant" ? "instant" : "thinking";
  const byokTuning = MODE_TUNING[routerMode];
  const byokSignal = extractRoutingSignal(request.messages);
  const byokSaadatContext = buildSaadatContextBlock(byokSignal, request.language === "ar" ? "ar" : "en", routerMode);
  const byokCablesContext = buildCablesContextBlock(byokSignal, request.language === "ar" ? "ar" : "en", routerMode);
  const byokCablesIntentActive = hasCablesIntent(byokSignal);
  const byokRefsContext = buildRefsContextBlock(byokSignal, request.language === "ar" ? "ar" : "en", routerMode, { cablesIntentActive: byokCablesIntentActive });
  const byokResult = await tryByokStream({
    config: byok,
    messages: request.messages,
    systemPrompt: getSystemPrompt(request.language, routerMode, request.catalog, false, request.historySummary, request.screen, request.screenCapture, byokSignal, false, request.catalogMode, byokSaadatContext, byokCablesContext, byokRefsContext),
    tuning: byokTuning,
    abortSignal: request.abortSignal,
  });
  if (byokResult) return { stream: byokResult.stream, model: byokResult.model };
  // Caller abort mid-BYOK: same literal contract as the provider sweepers
  // below (streamGroqProvider et al.) — the endpoint loop stops on it.
  if (request.abortSignal?.aborted) return { error: "aborted" };
  return null;
}

/**
 * DYNAMIC ROUTER (v9) stream lane — admin-managed providers first. Returns
 * null when the dynamic pool cannot serve (empty, all cooling down, budget
 * spent, or the lane is disabled) so the caller falls through to the legacy
 * cascade — availability can only increase.
 */
async function tryDynamicRouterStream(request: StreamRequest): Promise<StreamResult | null> {
  if (request.preferLegacy) return null;
  const routerMode: "thinking" | "instant" = request.mode === "instant" ? "instant" : "thinking";
  const routerTuning = MODE_TUNING[routerMode];
  // ✅ TOKEN OPTIMIZATION (v3.6.0): web grounding gated by intent (once per
  // request — the latest user message decides; legacy behavior = always-on
  // in thinking, so any doubt keeps grounding ON).
  const routerWebIntent = webIntentFromMessages(request.messages);
  // ✅ v1.1.2 FIX (live E2E audit): the dynamic-router stream lane built its
  // system prompt WITHOUT the Saadat RAG block — the legacy chain passed
  // saadatContext but this lane dropped it, so streamed academic answers
  // served by a pool provider lost ALL book grounding (methodology, ±0.5%
  // numbers, prefilled citation). Same build as runTextCascade in chatbot.ts.
  const routerSignal = extractRoutingSignal(request.messages);
  const routerSaadatContext = buildSaadatContextBlock(routerSignal, request.language === "ar" ? "ar" : "en", routerMode);
  const routerCablesContext = buildCablesContextBlock(routerSignal, request.language === "ar" ? "ar" : "en", routerMode);
  const routerCablesIntentActive = hasCablesIntent(routerSignal);
  const routerRefsContext = buildRefsContextBlock(routerSignal, request.language === "ar" ? "ar" : "en", routerMode, { cablesIntentActive: routerCablesIntentActive });
  const routed = await routeChatStream({
    messages: request.messages,
    systemPrompt: getSystemPrompt(request.language, routerMode, request.catalog, false, request.historySummary, request.screen, request.screenCapture, routerSignal, false, request.catalogMode, routerSaadatContext, routerCablesContext, routerRefsContext),
    mode: routerMode,
    vision: false,
    language: request.language,
    // Instant lane hoists the general-purpose fast model above code/mini
    // models so Arabic/English instructions (language mirror) are followed.
    preferredModelId: routerTuning.openRouterPreferredModel,
    // ✅ ARCH-AUDIT FIX: caller abort propagates into the candidate walk.
    abortSignal: request.abortSignal,
    // Web grounding: thinking = documented-answer lane (OpenRouter plugin),
    // now intent-gated — pure calculation questions skip the injected search.
    webSearch: routerMode === "thinking" && routerWebIntent,
    gen: routerMode === "instant"
      ? { temperature: routerTuning.temperature, maxTokens: routerTuning.maxTokens, attemptTimeoutMs: 10_000, globalBudgetMs: 12_000 }
      : { temperature: routerTuning.temperature, maxTokens: routerTuning.maxTokens, attemptTimeoutMs: 20_000, globalBudgetMs: 22_000 },
  });
  if (routed.ok) return { stream: routed.result.stream, model: routed.result.model };
  return null;
}

export async function getStreamResponse(request: StreamRequest): Promise<StreamResult> {
  // ── TWO-PASS VISION gate (BEFORE the dynamic router!) ──
  // Image requests follow the product policy: a vision model READS the image
  // first (factual extraction), then the reasoning-first TEXT cascade answers
  // from that description. The raw multimodal request is NEVER offered to the
  // reasoning lane with the persona prompt, and a vision model is never the
  // first choice to write the final answer.
  if (request.vision) return await getVisionStreamResponse(request);

  // ─── BYOK LANE (bring-your-own-key) — the user's own provider first ──────
  // Same contract as runTextCascade: the user's model carries the identical
  // system prompt (Saadat identity + citations intact — the router's
  // terminator seam enforces the pinned citation on BYOK winners exactly as
  // it does for platform winners). Failure falls through to the platform
  // walk below; nothing about the platform baseline changes. Persistence
  // escalation (preferLegacy, walk rounds ≥ 2) skips the lane — it already
  // had its shot this request, retries go straight to the platform backbone.
  if (request.byok && !request.vision && !request.preferLegacy) {
    const byokPick = await tryByokLane(request, request.byok);
    if (byokPick) return byokPick;
  }

  // ─── DYNAMIC ROUTER (v9) — admin-managed providers first ─────────────
  // Streams from any provider the admin configured (priority → tier order,
  // automatic model↔provider failover). Persistence escalation: rounds ≥ 2
  // (preferLegacy) skip this walk.
  if (!request.preferLegacy) {
    const routed = await tryDynamicRouterStream(request);
    if (routed) return routed;
  }

  const picked = await pickWorkingModel({
    messages: request.messages,
    language: request.language,
    mode: request.mode || "thinking",
    catalog: request.catalog,
    historySummary: request.historySummary,
    screen: request.screen,
    screenCapture: request.screenCapture,
    catalogMode: request.catalogMode,
    webSearch: request.mode !== "instant" && webIntentFromMessages(request.messages),
  });

  if (!picked) {
    return buildStreamErrorResponse("noProvider", request.language);
  }

  const encoder = new TextEncoder();

  if (picked.provider === "nvidia") {
    return await streamNvidiaProvider(request, picked, encoder);
  }

  if (picked.provider === "groq") {
    return await streamGroqProvider(request, picked, encoder);
  }

  return await streamOpenRouterProvider(request, picked, encoder);
}
