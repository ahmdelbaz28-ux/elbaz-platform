/**
 * TWO-PASS VISION — "a vision model READS the image first, THEN a reasoning
 * model answers" (explicit product policy — the answer must come from the
 * strongest reasoning model, not from a weaker vision model).
 *
 * PASS 1 (READ): the attached image + a FACTUAL-EXTRACTION prompt go to a
 *                vision-capable model (dynamic pool supportsVision → Groq
 *                Llama-4-Scout → OpenRouter VL ids). Output: a complete,
 *                advice-free description of what the image shows.
 * PASS 2 (ANSWER): the description replaces the image parts inside the last
 *                user message and the NORMAL reasoning-first cascade
 *                (thinking/instant tuning, dynamic router + legacy chain)
 *                produces the final engineering answer — exactly like any
 *                text question.
 *
 * ZERO-GAP guarantees:
 *   - The extraction is think-tag-scrubbed and length-capped.
 *   - If EVERY vision model fails the read, the reasoning pass still runs —
 *     with an explicit honesty note so the model NEVER pretends to have seen
 *     the image (never guess about an image we could not read).
 *   - This module never throws: a failure degrades to the note path.
 */

import { createHash } from "node:crypto";
import { isDiscoveredModelId, routeChatCompletion } from "./ai-router.js";
import {
  type ChatApiMessage,
  type ContentPart,
  GROQ_API_KEY,
  GROQ_VISION_MODEL,
  tryGroq,
  tryOpenRouterVision,
} from "./chatbot.js";
import { ELECTRICAL_KEYWORDS } from "./electrical-gate.js";
import { logger } from "./logger.js";
import { stripThinkBlocks } from "./think-filter.js";

/** Overall PASS-1 budget — must leave room for the reasoning cascade. */
const VISION_READ_BUDGET_MS = 45_000;
const VISION_READ_TIMEOUT_MS = 30_000;
/** Minimum description chars before another reader stage — a stage
 *  started with less left is guaranteed to blow the request deadline. */
const VISION_STAGE_MIN_REMAINING_MS = 12_000;

/** Hoisted PASS-1 reader on the Kilo gateway — the only free vision model
 *  that both ACCEPTS images and answers inside budget (see block comment at
 *  the dynamic-pool stage). `preferredModelId` no-ops safely if discovery
 *  ever rotates it out. */
const VISION_PRIMARY_READER = "nvidia/nemotron-3.5-super-vl:free";

// ── PASS-1 memoization (per-request) ──
// The streaming router persistence loop re-calls getStreamResponse on every
// round with the SAME messages array reference (runWalk closure). Re-running
// the vision read on each round used to burn up to 35s per round AND re-charge
// the vision providers — the reason image questions felt frozen under load.
// A WeakMap keyed on the messages array caches the read for the lifetime of
// that one request (the array is garbage-collected with the request). */
const visionReadCache = new WeakMap<ChatApiMessage[], VisionReadResult>();
/** Max description chars injected into the reasoning prompt.
 *  ✅ TOKEN OPTIMIZATION (v3.6.0): 6000 → 2400. The pass-1 extractor is
 *  already bounded (max_tokens 1500, temp 0.1) and live extractions land in
 *  the 800-1500 char range — 2400 keeps ~1.6x headroom over the real
 *  ceiling while cutting ~900 billed tokens from every screen frame
 *  (×60 frames/day on the live-screen lane). The verbatim menu/value text
 *  the screen-teacher contract depends on always fits: the cap binds the
 *  injector, and finalizeReply's sentence-trim keeps any residual cut
 *  mid-sentence-free. */
const MAX_DESCRIPTION_CHARS = 2_400;

export function visionExtractionPrompt(language?: string, screenCapture?: boolean): string {
  if (screenCapture) {
    if (language === "ar") {
      return `أنت محرك قراءة شاشات دقيق لمنصة هندسة كهربائية. الصورة المرفقة لقطة مباشرة من شاشة حاسوب المستخدم وهو يعمل داخل برنامج (غالباً برنامج هندسي مثل ETAP أو SKM أو PowerFactory أو Excel). مهمتك قراءتها قراءة واقعية كاملة — وصف فقط، بلا نصائح وبلا حلول.
المطلوب استخراجه بالترتيب:
1. اسم البرنامج وعنوان النافذة النشطة حرفياً (وشريط العنوان أعلى النافذة).
2. كل النصوص الظاهرة حرفياً: أسماء القوائم المنسدلة والأزرار والتبويبات والحقول ورسائل الحالات — بدون ترجمة أو تعديل.
3. أي قيم وأرقام ووحدات كما هي مكتوبة بالضبط (فولت، ك.ف.أ، أمبير، نسب، معاملات، أبعاد كابلات، نتائج حسابات).
4. العنصر المحدد/النشط حالياً على الشاشة (الخلية المظللة، الشبكة المختارة، البيسة أو الفيدر المحدد، نافذة الحوار المفتوحة) وموقعه في الواجهة.
5. بنية الواجهة: الشريط العلوي، الأشرطة/التابات، اللوحات الجانبية، الجداول الظاهرة وأسماء أعمدتها، والمخطط إن وُجد وطريقة توصيل عناصره.
6. أي رسالة خطأ أو تحذير أو مؤشر تشغيل ظاهر.
قواعد صارمة:
- إذا كانت قيمة غير مقروءة اكتب [غير مقروء] — لا تخمّن أبداً ولا تكمل كلمة من عندك.
- إن لم يظهر عنصر معين على الشاشة فقل صراحةً "غير ظاهر في اللقطة" — لا تفترض وجوده.
- لا تقدم أي إجابة أو توصية — وصف الشاشة فقط. سيجيب نموذج آخر على سؤال المستخدم بناءً على وصفك.
- ابدأ بالوصف مباشرة دون مقدمات.`;
    }
    return `You are a precise screen-reading engine for an electrical-engineering platform. The attached image is a LIVE frame of the user's computer screen while they work inside a program (most likely an engineering tool such as ETAP, SKM, PowerFactory, or Excel). Read it factually and completely — description ONLY, no advice, no solutions.
Extract, in order:
1. The program name and the ACTIVE window title verbatim (title bar text).
2. Every visible text VERBATIM: dropdown menus, buttons, tabs, field labels, status messages — no translation, no paraphrase.
3. Every value, number and unit exactly as written (volts, kVA, amps, percentages, settings, cable sizes, calculation results).
4. The currently selected/active element on screen (highlighted cell, selected network item, chosen bus/feeder, open dialog) and its location in the UI.
5. The UI layout: top ribbon/menu bar, tabs, side panels, visible tables with their column headers, and any diagram with its visible connectivity.
6. Any error message, warning, or progress indicator visible.
Hard rules:
- If a value is unreadable write [unreadable] — NEVER guess or complete words.
- If an element is not visible say explicitly "not visible in this frame" — never assume it exists.
- Do NOT answer the user's question or give any recommendation — describe the screen only. Another model will answer based on your description.
- Start the description directly, no preamble.`;
  }
  if (language === "ar") {
    return `أنت محرك تحليل صور دقيق لمنصة هندسة كهربائية. سترى صورة مرفقة من المستخدم. مهمتك وصفها وصفاً واقعياً كاملاً — وصف فقط، بلا نصائح وبلا حلول.
المطلوب استخراجه بالترتيب:
1. كل النصوص الظاهرة حرفياً (عناوين النوافذ، أسماء القوائم، أسماء الحقول، رسائل الخطأ، أسماء الأزرار) — بدون ترجمة أو تعديل.
2. كل القيم والأرقام والوحدات كما هي مكتوبة (فولت، أمبير، نسب، معاملات، أبعاد كابلات).
3. طبيعة المحتوى: لقطة شاشة من برنامج (وأي برنامج)؟ جدول؟ مخطط شبكة أو one-line؟ لوحة أجهزة؟ رسالة خطأ؟
4. عناصر أي مخطط: أسماء البيسات/الفيدرات/المحولات/القواطع وطريقة التوصيل الظاهرة.
5. أي علامات تحذير أو أخطاء واضحة.
قواعد صارمة:
- إذا كانت قيمة غير مقروءة اكتب [غير مقروء] — لا تخمّن أبداً.
- لا تقدم أي إجابة أو توصية على السؤال — وصف الصورة فقط. سيجيب نموذج آخر على سؤال المستخدم بناءً على وصفك.
- ابدأ بالوصف مباشرة دون مقدمات.`;
  }
  return `You are a precise image-analysis engine for an electrical-engineering platform. You will be shown an image attached by the user. Describe it factually and completely — description ONLY, no advice, no solutions.
Extract, in order:
1. Every visible text VERBATIM (window titles, menu names, field labels, error messages, button names) — no translation, no paraphrase.
2. Every value, number and unit exactly as written (volts, amps, percentages, settings, cable sizes).
3. Content type: a software screenshot (which one)? A table? A network/one-line diagram? A device panel? An error dialog?
4. For diagrams: bus/feeder/transformer/breaker names and visible connectivity.
5. Any visible warnings or error flags.
Hard rules:
- If a value is unreadable write [unreadable] — NEVER guess.
- Do NOT answer the user's question or give any recommendation — describe the image only. Another model will answer the user's question based on your description.
- Start the description directly, no preamble.`;
}

/** Honest note injected when the image could NOT be read by any vision model. */
export function visionFailureNote(language?: string): string {
  return language === "ar"
    ? "[ملاحظة داخلية: تعذّر قراءة الصورة المرفقة تقنياً. لا تدّعِ أبداً أنك رأيت الصورة ولا تخمّن محتواها. اعتذر بلطف للمستخدم عن تعذّر قراءة الصورة واطلب منه إعادة إرسالها أو وصف سؤاله نصياً، ثم أجب عن أي نص مكتوب إن وُجد.]"
    : "[Internal note: the attached image could not be read. NEVER claim you saw the image or guess its content. Politely apologize that the image could not be read and ask the user to re-send it or describe the question in text, then answer any written text if present.]";
}

/** Fallback question when the user attached an image with no text at all. */
export function imageOnlyQuestion(language?: string): string {
  return language === "ar"
    ? "حلل هذه الصورة واشرح ما بها بالتفصيل، واذكر أي ملاحظات هندسية مهمة."
    : "Analyze this image and explain what it shows in detail, including any important engineering notes.";
}

/** Plain text of a message content (string or parts array). */
function textOfContent(content: ChatApiMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join(" ")
    .trim();
}

/**
 * Build the PASS-2 message list: identical to `messages` except the LAST
 * user message becomes plain text = [image analysis header + description]
 * followed by the user's original question. All image parts are dropped —
 * the reasoning cascade is TEXT-ONLY (text-only models never see image parts).
 */
export function buildAugmentedTextMessages(
  messages: ChatApiMessage[],
  description: string,
  language?: string,
): ChatApiMessage[] {
  const lastUserIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return i;
    }
    return -1;
  })();
  if (lastUserIdx === -1) return messages;

  const original = textOfContent(messages[lastUserIdx].content);
  const question = original || imageOnlyQuestion(language);
  const header = language === "ar"
    ? "صورة مرفقة من المستخدم — تحليل الصورة الآلي (عامل على أساسه فقط):"
    : "Image attached by the user — automated image analysis (rely on it):";
  const augmentedText = `[${header}\n${description}\n]\n\n${question}`;

  const out = messages.map((m) => ({ ...m }));
  out[lastUserIdx] = { role: "user", content: augmentedText };
  return out;
}

/** Replace the last user message with the failure note + original text. */
export function buildVisionFailureMessages(messages: ChatApiMessage[], language?: string): ChatApiMessage[] {
  const lastUserIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return i;
    }
    return -1;
  })();
  if (lastUserIdx === -1) return messages;
  const original = textOfContent(messages[lastUserIdx].content);
  const out = messages.map((m) => ({ ...m }));
  out[lastUserIdx] = { role: "user", content: `${visionFailureNote(language)}\n\n${original}`.trim() };
  return out;
}

export interface VisionReadResult {
  ok: boolean;
  description?: string;
  /** provider/model tag of the reader (diagnostics only). */
  visionModel?: string;
}

/** Sanity floor — shorter than this is not a usable description. */
const MIN_DESCRIPTION_CHARS = 20;

/**
 * PASS 1 — read the image via the vision-capable lane.
 * Order: dynamic pool (supportsVision, all providers) → Groq Llama-4-Scout
 * (single attempt) → OpenRouter VL models. Never throws.
 * Memoized per messages-array: repeated calls within one request (router
 * persistence rounds) return the cached read instantly.
 */
export async function readImageViaVisionModels(
  messages: ChatApiMessage[],
  language?: string,
  screenCapture?: boolean,
  abortSignal?: AbortSignal,
): Promise<VisionReadResult> {
  const cached = visionReadCache.get(messages);
  if (cached) return cached;

  const result = await performVisionRead(messages, language, screenCapture, abortSignal);
  visionReadCache.set(messages, result);
  return result;
}

/** Accept a reader reply only when it survives cleaning + the length floor. */
function acceptVisionReply(reply: string | null | undefined, model: string): VisionReadResult | null {
  const cleaned = stripThinkBlocks(reply ?? "");
  if (cleaned && cleaned.trim().length >= MIN_DESCRIPTION_CHARS) {
    logger.info(`[Chatbot/Vision] image read by ${model}`);
    return {
      ok: true,
      description: cleaned.trim().slice(0, MAX_DESCRIPTION_CHARS),
      visionModel: model,
    };
  }
  return null;
}

async function performVisionRead(
  messages: ChatApiMessage[],
  language?: string,
  screenCapture?: boolean,
  abortSignal?: AbortSignal,
): Promise<VisionReadResult> {
  const systemPrompt = visionExtractionPrompt(language, screenCapture);
  const startedAt = Date.now();
  /** True when another reader stage still fits inside the overall budget. */
  const stageFits = () =>
    !abortSignal?.aborted
    && Date.now() - startedAt + VISION_STAGE_MIN_REMAINING_MS < VISION_READ_BUDGET_MS;

  // 1) Dynamic pool — vision-capable models across every configured provider.
  //    The primary reader is hoisted via preferredModelId (group-scoped, so
  //    the kilo lane stays first): live-verified 2026-10-24 on the real
  //    gateway — nvidia/nemotron-3.5-super-vl:free reads the ETAP screenshot
  //    and writes a complete 447-char Arabic description in ~18s with
  //    max_tokens 1500, while the text flagship 404s on image input and the
  //    nano-omni reader needs >120s (unusable inside any budget).
  const pooled = await tryDynamicVisionPool(messages, systemPrompt, abortSignal, stageFits);
  if (pooled) return pooled;

  // 2) Legacy chain — one Groq Scout attempt, then the OpenRouter VL sweep.
  //    (The second Scout attempt doubled the worst-case read to ~50s and blew
  //    the instant persistence deadline — removed: one scout + VL sweep is
  //    enough redundancy alongside the dynamic pool.)
  const legacy = await tryLegacyVisionChain(messages, systemPrompt, abortSignal, stageFits);
  if (legacy) return legacy;

  logger.error("[Chatbot/Vision] ALL vision readers failed — continuing with the honesty note");
  return { ok: false };
}

/** PASS 1 — the preferred vision-capable reader across every configured provider. */
async function tryDynamicVisionPool(
  messages: ChatApiMessage[],
  systemPrompt: string,
  abortSignal: AbortSignal | undefined,
  stageFits: () => boolean,
): Promise<VisionReadResult | null> {
  try {
    if (!stageFits()) return null;
    const routed = await routeChatCompletion({
      messages,
      systemPrompt,
      mode: "thinking",
      vision: true,
      preferredModelId: VISION_PRIMARY_READER,
      allowReasoningText: true,
      gen: { temperature: 0.1, maxTokens: 1500, attemptTimeoutMs: VISION_READ_TIMEOUT_MS, globalBudgetMs: 35_000 },
      // ✅ ROOT-CURE (2026-11-13): PASS-1 honors the caller's disconnect —
      // a gone client (or hard-cap abort) must not keep burning vision
      // provider quota for up to 45s (same contract as PASS 2).
      abortSignal,
    });
    if (routed.ok) {
      const hit = acceptVisionReply(routed.result.reply, routed.result.model);
      if (hit) return hit;
    }
  } catch (err) {
    logger.warn("[Chatbot/Vision] dynamic vision read failed — trying legacy chain", { error: String(err) });
  }
  return null;
}

/** One Groq Scout attempt, gated by the live discovery registry — when Groq
 *  rotates the model out (2026-10-23: 404), the read skips the dead attempt
 *  and moves straight to the OpenRouter VL sweep. */
async function tryGroqScout(
  messages: ChatApiMessage[],
  systemPrompt: string,
  abortSignal: AbortSignal | undefined,
  stageFits: () => boolean,
): Promise<VisionReadResult | null> {
  if (!(GROQ_API_KEY && isDiscoveredModelId("groq", GROQ_VISION_MODEL) && stageFits())) return null;
  try {
    const r1 = await tryGroq(messages, systemPrompt, GROQ_VISION_MODEL, VISION_READ_TIMEOUT_MS, undefined, abortSignal);
    const hit1 = r1 ? acceptVisionReply(r1.reply, `groq/${GROQ_VISION_MODEL}`) : null;
    if (hit1) return hit1;
  } catch (err) {
    logger.warn("[Chatbot/Vision] Groq scout read failed", { error: String(err) });
  }
  return null;
}

/** PASS 2 — legacy chain: one Groq Scout attempt, then the OpenRouter VL sweep. */
async function tryLegacyVisionChain(
  messages: ChatApiMessage[],
  systemPrompt: string,
  abortSignal: AbortSignal | undefined,
  stageFits: () => boolean,
): Promise<VisionReadResult | null> {
  const scout = await tryGroqScout(messages, systemPrompt, abortSignal, stageFits);
  if (scout) return scout;

  if (stageFits()) {
    try {
      const or = await tryOpenRouterVision(messages, systemPrompt, 15_000, undefined, abortSignal);
      const hit = or ? acceptVisionReply(or.reply, or.model) : null;
      if (hit) return hit;
    } catch (err) {
      logger.warn("[Chatbot/Vision] OpenRouter VL read failed", { error: String(err) });
    }
  }
  return null;
}

/** Cache for screen classification results (keyed by frame content hash). */
const classificationCache = new Map<string, { result: ElectricalClassification; expiresAt: number }>();

/** ✅ Review fix (2026-12-09, vision.classification-cache-unbounded): the old
 * cache keyed on `${sessionId}-${dataUrl.slice(0,50)}` with sessionId
 * embedding `Date.now()` — a fresh key per request, so the 10-minute TTL was
 * unreachable dead code AND the map grew without bound. Keyed now by a hash
 * of the frame itself (same frame → hit within TTL), with a hard size cap
 * and expired-entry sweep so a busy screen-sharing day cannot leak memory. */
const CLASSIFICATION_CACHE_MAX = 500;
const CLASSIFICATION_CACHE_TTL_MS = 10 * 60 * 1000;

function classificationCacheKey(dataUrl: string): string {
  return createHash("sha256").update(dataUrl).digest("hex").slice(0, 32);
}

function classificationCacheSet(key: string, result: ElectricalClassification): void {
  if (classificationCache.size >= CLASSIFICATION_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of classificationCache) {
      if (v.expiresAt <= now) classificationCache.delete(k);
    }
    while (classificationCache.size >= CLASSIFICATION_CACHE_MAX) {
      const oldest = classificationCache.keys().next().value;
      if (oldest === undefined) break;
      classificationCache.delete(oldest);
    }
  }
  classificationCache.set(key, { result, expiresAt: Date.now() + CLASSIFICATION_CACHE_TTL_MS });
}

/** Electrical classification result. */
export interface ElectricalClassification {
  isElectrical: boolean;
  program: "ETAP" | "SKM" | "PowerFactory" | "DIgSILENT" | "PowerWorld" | "Other";
  confidence: number;
  evidence: string[];
}

/** Classification prompt for detecting electrical engineering programs. */
const ELECTRICAL_CLASSIFICATION_PROMPT = `Analyze this screen image. Is it showing an ELECTRICAL ENGINEERING PROGRAM?

Look for these specific indicators:
- ETAP (load flow, short circuit, motor starting, transient stability modules)
- SKM PowerTools (PTW, DAPPER, CAPTOR, Arc Flash modules)
- DIgSILENT PowerFactory (load flow, short circuit, protection, RMS simulation)
- PowerWorld Simulator (contingency analysis, voltage stability)
- Single-line diagrams (SLD) with buses, breakers, transformers, generators
- Relay coordination screens (TCC curves, relay settings)
- Cable sizing / voltage drop calculation screens
- Arc flash analysis / PPE category screens
- Motor starting / transient stability screens
- Protection settings (overcurrent, distance, differential)
- Bus/breaker/transformer data entry forms
- Load flow result windows (voltage profiles, line loading)

Return ONLY valid JSON:
{
  "isElectrical": true/false,
  "program": "ETAP|SKM|PowerFactory|DIgSILENT|PowerWorld|Other",
  "confidence": 0.0-1.0,
  "evidence": ["specific UI elements seen"]
}`;

/**
 * Classify a screen image to detect if it's an electrical engineering program.
 * Uses vision model with caching per frame (10-minute TTL, size-capped).
 */
export async function classifyScreenContent(
  dataUrl: string,
  sessionId: string
): Promise<ElectricalClassification> {
  const cacheKey = classificationCacheKey(dataUrl);
  const cached = classificationCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  try {
    // Use the existing vision reading function with classification prompt
    const messages: ChatApiMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: ELECTRICAL_CLASSIFICATION_PROMPT },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ];

    // Use the vision reading pipeline (Groq Scout → OpenRouter VL)
    const result = await readImageViaVisionModels(messages, "");

    if (!result) {
      // Fail-open: if vision model returns no result, allow through
      return { isElectrical: true, program: "Other", confidence: 0.1, evidence: ["no vision result - fail open"] };
    }

    // ✅ Review fix (2026-12-09): description is optional in the reader result —
    // guard it before matching (tsc strict flagged the bare access).
    const description = result.description ?? "";

    // Parse JSON response
    let classification: ElectricalClassification;
    try {
      const jsonMatch = description.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        classification = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error("No JSON found");
      }
    } catch {
      // Fallback: keyword detection over the reader's description (✅ review
      // fix 2026-12-09: keyword list instead of the S8786 alternation regex;
      // dead ternary removed — program is always "Other" in this fallback).
      const lower = description.toLowerCase();
      const isElectrical = ELECTRICAL_KEYWORDS.some((kw) => lower.includes(kw.toLowerCase()));
      classification = {
        isElectrical,
        program: "Other",
        confidence: isElectrical ? 0.6 : 0.1,
        evidence: isElectrical ? ["keyword detection fallback"] : [],
      };
    }

    // Validate and normalize
    const validPrograms = ["ETAP", "SKM", "PowerFactory", "DIgSILENT", "PowerWorld", "Other"] as const;
    if (!validPrograms.includes(classification.program)) {
      classification.program = "Other";
    }
    classification.confidence = Math.max(0, Math.min(1, classification.confidence));
    if (!Array.isArray(classification.evidence)) {
      classification.evidence = [];
    }

    // Cache for 10 minutes (size-capped — see classificationCacheSet).
    classificationCacheSet(cacheKey, classification);

    logger.info("[Vision] Screen classification", {
      sessionId,
      isElectrical: classification.isElectrical,
      program: classification.program,
      confidence: classification.confidence,
    });

    return classification;
  } catch (err) {
    logger.warn("[Vision] Classification failed — fail-open to allow request", { sessionId, error: String(err) });
    // Fail-open: if classification fails, allow the request through with low confidence
    return { isElectrical: true, program: "Other", confidence: 0.1, evidence: ["classification failed - fail open"] };
  }
}
