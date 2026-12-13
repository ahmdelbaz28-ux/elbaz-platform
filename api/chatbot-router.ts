/**
 * Chatbot API Router
 *
 * Mounts the AI chatbot endpoints:
 *   POST /api/chatbot        — non-streaming response
 *   POST /api/chatbot/stream  — SSE streaming response
 */

import crypto from "node:crypto";
import { type Context, Hono } from "hono";
import { chatbotFeedbackRoute } from "./chatbot-feedback-route.js";
import { resolveOptionalUser } from "./context.js";
import { clearChatHistory, getChatHistory, getLatestSummaryText, persistChatRound } from "./lib/chat-history.js";
import { type ChatApiMessage, type ContentPart, getChatResponse, getStreamResponse } from "./lib/chatbot.js";
import { getUserByokConfig } from "./lib/chatbot-byok.js";
import { hasCablesIntent } from "./lib/chatbot-cables.js";
import { enforceAllCitations } from "./lib/chatbot-context.js";
import { type ChatbotErrorCode, chatbotError, logSafeError, scrubCredentials } from "./lib/chatbot-errors.js";
import { stripEtapUserGuideLeak } from "./lib/chatbot-etap.js";
import { courseIntentFromMessages } from "./lib/chatbot-intent.js";
// ✅ Extracted (2026-11): input normalization lives in api/lib/chatbot-normalize.js —
// pure + unit-testable without the router's import graph (no Hono, no DB).
import { ARABIC_CHAR_RE, MAX_MESSAGE_CHARS, MAX_TOTAL_CHARS, type NormalizeFailure, normalizeChatInput } from "./lib/chatbot-normalize.js";
import { containsPromptLeak, promptLeakRefusal } from "./lib/chatbot-prompts.js";
import { parseScreenContext } from "./lib/chatbot-screen.js";
import { extractRoutingSignal } from "./lib/chatbot-skillnet.js";
import { classifyScreenContent } from "./lib/chatbot-vision.js";
// ✅ LENGTH-CUT CONTINUATION (owner report 2026-12-11): the endpoint seam runs
// a bounded continuation chain when a winner's upstream hit the token cap
// (finish_reason "length") mid-answer — the owner no longer has to type
// "أكمل" to get the rest of a long reply.
import { continuationInstruction, isLengthFinish } from "./lib/ai-router.js";
import {
  checkElectricalQuestion,
  coerceElectricalProgram,
  lastUserTextOf,
} from "./lib/electrical-gate.js";
import {
  nonStreamPersistDeadlineMs,
  streamPersistDeadlineMs,
  streamRoundGapMs,
} from "./lib/chatbot-deadlines.js";
import { getClientIpFromHono as getChatbotIp } from "./lib/client-ip";
import { getCourseCatalogLiteText, getCourseCatalogText } from "./lib/course-catalog.js";
// ✅ LENGTH-CUT CONTINUATION: looksComplete gates the chain — a reply that
// already ends like a finished sentence is never force-continued (junk guard).
import { type FinalizedReply, finalizeReply, looksComplete, opaqueModelKey } from "./lib/finalize-reply.js";
import {
  DAILY_IMAGE_LIMIT,
  DAILY_SCREEN_FRAME_LIMIT,
  getImageQuotaUsed,
  refundImageQuota,
  screenFrameQuotaKey,
  tryConsumeImageQuota,
  visionQuotaLane,
} from "./lib/image-quota.js";
import { logger } from "./lib/logger.js";
import {
  endScreenSession,
  requiresByokForScreenShare,
  startScreenSession,
  updateUserOpenSessionProgram,
} from "./lib/screen-session.js";

// Removed checkRateLimit

const chatbotRouter = new Hono();

/** Unified additive error response: `error` (human text) + `code` + `hint`. */
function errorResponse(
  c: Context,
  code: ChatbotErrorCode,
  opts: { lang?: "ar" | "en"; chatId?: string; message?: string } = {},
): Response {
  const { envelope, http } = chatbotError(code, opts);
  return c.json(envelope, http as 400 | 401 | 413 | 429 | 500 | 503);
}

// ── Simple in-memory rate limiter for chatbot (no auth required) ──
const chatbotRequests = new Map<string, { count: number; resetAt: number }>();
const CHATBOT_RATE_LIMIT = 30; // requests per window per IP (client silent retries included)
const CHATBOT_WINDOW_MS = 60_000; // 1 minute window
// ✅ SECURITY FIX (pre-launch audit run-2, chatbot.map-bounds): spoofable
// x-forwarded-for values used to grow this map without bound (time-only
// cleanup). Same MAX_SIZE pattern as the shield's rateLimitMap.
const CHATBOT_MAP_MAX_SIZE = 5000;

function checkChatbotRateLimit(key: string, ratePerMinute = CHATBOT_RATE_LIMIT): boolean {
  const now = Date.now();
  if (chatbotRequests.size >= CHATBOT_MAP_MAX_SIZE) cleanupChatbotMap(now);
  const entry = chatbotRequests.get(key);
  if (!entry || now > entry.resetAt) {
    chatbotRequests.set(key, { count: 1, resetAt: now + CHATBOT_WINDOW_MS });
    return true;
  }
  if (entry.count >= ratePerMinute) {
    return false;
  }
  entry.count++;
  return true;
}

function cleanupChatbotMap(now: number): void {
  for (const [key, entry] of chatbotRequests) {
    if (now > entry.resetAt) chatbotRequests.delete(key);
  }
}

// Periodic cleanup
setInterval(() => {
  cleanupChatbotMap(Date.now());
}, 5 * 60_000).unref();

// ── Daily message quota (pre-launch audit run-2, chatbot.daily-quota) ──
// Before this, the ONLY brake on the unauthenticated-by-design chat API was
// 30 req/min/IP — a single scripted IP could burn the shared free-tier
// provider allowance (and, if a paid key is ever configured, real money)
// in minutes, degrading the bot for everyone. Two UTC-day buckets now gate
// every chat request BEFORE dispatch:
//   • per-IP  60/day — the abuse brake (covers anonymous direct-API callers)
//   • per-user 200/day — generous headroom for real, logged-in students
// In-memory is deliberate (single HF pod; a restart merely resets a soft
// daily cap — the provider breakers remain the hard line).
const CHATBOT_DAILY_IP_LIMIT = 60;
const CHATBOT_DAILY_USER_LIMIT = 200;
// ✅ ROOT-CURE (2026-11-13, Telegram bot starved by the IP quota): the
// Telegram worker (scripts/telegram-worker-job.ts on GitHub Actions) calls
// this PUBLIC endpoint unauthenticated, so every Telegram DM user shared the
// runner's single IP — the whole Telegram user base got ONE 60/day bucket
// (and one 30/min window). Once it filled, every Telegram user saw the
// "daily limit" refusal while the site kept working. The worker now proves
// its identity with a derived HMAC of the SAME SYNC_INGEST_SECRET already
// provisioned on both sides (Space secret + Actions secret — zero new
// secrets), and authenticated bot traffic gets its own generous lane:
//   • 600/day — mirrors the Telegram-side GLOBAL_DAILY_CAP in telegram-bot.ts
//   • 60/min  — the Telegram worker itself already enforces 20/h/user
// Fail-closed: unset/short secret → the header is never valid → behavior is
// byte-identical to before for everyone else.
const CHATBOT_BOT_DAILY_LIMIT = 600;
const CHATBOT_BOT_RATE_LIMIT = 60; // req/min for the authenticated bot lane
const BOT_WORKER_CONTEXT = "bot-worker-v1";
const CHATBOT_DAILY_MAP_MAX = 20_000;
const chatbotDailyUsage = new Map<string, { day: string; count: number }>();

/**
 * True when the request carries a valid bot-worker auth header
 * (`x-bot-worker-auth: hex(HMAC-SHA256(SYNC_INGEST_SECRET, "bot-worker-v1"))`).
 * Timing-safe, fail-closed, and never logs the header value.
 */
function isBotWorkerRequest(c: Context): boolean {
  const secret = (process.env.SYNC_INGEST_SECRET ?? "").trim();
  if (secret.length < 16) return false;
  const provided = (c.req.header("x-bot-worker-auth") ?? "").trim().toLowerCase();
  if (!provided) return false;
  const expected = crypto.createHmac("sha256", secret).update(BOT_WORKER_CONTEXT).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(provided, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Rate-limit key + budget for one request, honoring the bot-worker lane. */
function chatbotLaneFor(c: Context, ip: string): { key: string; ratePerMinute: number; dailyLimit: number } {
  if (isBotWorkerRequest(c)) {
    return { key: "bot-worker", ratePerMinute: CHATBOT_BOT_RATE_LIMIT, dailyLimit: CHATBOT_BOT_DAILY_LIMIT };
  }
  return { key: `ip:${ip}`, ratePerMinute: CHATBOT_RATE_LIMIT, dailyLimit: CHATBOT_DAILY_IP_LIMIT };
}

function chatbotDayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Evict stale (previous-day) entries — and, if the map is still full, the
 * oldest inserted key — before a new day-bucket is created (S3776: extracted
 * from bumpAndCheckChatbotDaily; identical eviction order and conditions). */
function evictChatbotDailyUsage(day: string): void {
  if (chatbotDailyUsage.size < CHATBOT_DAILY_MAP_MAX) return;
  for (const [k, v] of chatbotDailyUsage) {
    if (v.day !== day) chatbotDailyUsage.delete(k);
  }
  // Absolute fallback: evict the oldest inserted key (Map order = insertion).
  if (chatbotDailyUsage.size >= CHATBOT_DAILY_MAP_MAX) {
    const oldest = chatbotDailyUsage.keys().next().value;
    if (oldest !== undefined) chatbotDailyUsage.delete(oldest);
  }
}

function bumpAndCheckChatbotDaily(key: string, limit: number): boolean {
  const day = chatbotDayUtc();
  const entry = chatbotDailyUsage.get(key);
  if (entry?.day !== day) {
    evictChatbotDailyUsage(day);
    chatbotDailyUsage.set(key, { day, count: 1 });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

function chatbotDailyQuotaMessage(limit: number, lang: "ar" | "en"): string {
  return lang === "ar"
    ? `وصلت الحد اليومي للمحادثة (${limit} رسالة). يتجدد الرصيد كل يوم — يرجى المحاولة غداً.`
    : `You've reached today's chat limit (${limit} messages). Your allowance resets daily — please try again tomorrow.`;
}

setInterval(() => {
  const day = chatbotDayUtc();
  for (const [key, entry] of chatbotDailyUsage) {
    if (entry.day !== day) chatbotDailyUsage.delete(key);
  }
}, 30 * 60_000).unref();

// ── Language mirror: reply in the language of the user's LAST message ──
// The UI language is irrelevant — an Arabic message must get an Arabic reply
// and an English (Latin) message an English one, regardless of site locale.
// ✅ ANTI-KOSHARY AUDIT FIX (F4): ARABIC_CHAR_RE now lives in
// chatbot-normalize.js (one shared copy with telegram-bot) instead of a third
// hand-kept duplicate.

/** Plain text of a message — string content or the text parts of a parts array. */
function messageText(m: ChatApiMessage): string {
  if (typeof m.content === "string") return m.content;
  return m.content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join(" ");
}

function resolveChatLanguage(
  requested: string | undefined,
  messages: ChatApiMessage[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const text = messageText(m);
    if (!text.trim()) continue;
    return ARABIC_CHAR_RE.test(text) ? "ar" : "en";
  }
  return requested;
}

// ✅ Review fix (2026-12-09, sonar.new-code-smells): the electrical keyword
// list, the question heuristic, and the last-frame/text extraction now live in
// api/lib/electrical-gate.ts (pure + unit-testable, regex → keyword lists per
// Sonar S8786/S6582, dead "go"/"rest"/"api"/"dom"/"git" false-positive
// patterns tightened).

function imageQuotaExceededResponse(used: number): { en: string; ar: string } {
  return {
    en: `I'm really sorry 🙏 only ${DAILY_IMAGE_LIMIT} images per day are available to preserve the analysis quota (you've used ${used}/${DAILY_IMAGE_LIMIT} today) — but I'm fully ready to answer any other inquiry, just type your question!`,
    ar: `أعتذر منك جداً 🙏 المتاح فقط ${DAILY_IMAGE_LIMIT} صور يومياً حفاظاً على كوتة تحليل الصور (استهلكت ${used}/${DAILY_IMAGE_LIMIT} اليوم) — لكنني جاهز تماماً للرد على أي استفسار آخر، اكتب سؤالك وأنا معك!`,
  };
}

/** ✅ ROOT-CURE (2026-11-13): bilingual notice for the LIVE SCREEN lane —
 * the screen-teacher frames ride their own 60/day bucket, so this message
 * names frames (not "صور") and reminds the user the allowance renews daily. */
function screenQuotaExceededResponse(used: number): { en: string; ar: string } {
  return {
    en: `I'm really sorry 🙏 only ${DAILY_SCREEN_FRAME_LIMIT} live screen frames per day are available to preserve the live-reading quota (you've used ${used}/${DAILY_SCREEN_FRAME_LIMIT} today) — it renews tomorrow, and meanwhile I'm fully ready to answer any text question!`,
    ar: `أعتذر منك جداً 🙏 المتاح فقط ${DAILY_SCREEN_FRAME_LIMIT} لقطة شاشة حية يومياً حفاظاً على كوتة القراءة الحية (استهلكت ${used}/${DAILY_SCREEN_FRAME_LIMIT} اليوم) — تتجدد غداً، وحتى ذلك الحين أنا جاهز تماماً للرد على أي سؤال نصي!`,
  };
}

// ── Shared request preflight (anti-koshary audit fix) ──
// POST / and POST /stream previously carried two hand-kept copies of the same
// ~60-line admission sequence (rate limit → JSON parse → normalize → size
// guard → daily IP quota → vision quota → user resolution → catalog → daily
// user quota). The copies had ALREADY drifted: the non-stream normalize /
// TOO_LARGE errors omitted `chatId` while the stream included it, and the two
// endpoints disagreed on whether malformed JSON consumes the per-minute rate
// bucket (stream: yes, non-stream: no). One helper now owns the sequence and
// both endpoints receive the same prepared context. Unified-contract notes:
//   • error responses carry `chatId` consistently on BOTH endpoints;
//   • malformed JSON on POST / now consumes the rate bucket like every other
//     request — matches the stream contract, strictly more protective.
type ChatPreflightBody = {
  messages: unknown;
  language?: string;
  chatId?: string;
  mode?: "thinking" | "instant";
  pageContext?: unknown;
};

type ChatPreflight =
  | { error: Response }
  | {
      body: ChatPreflightBody;
      messages: ChatApiMessage[];
      vision: boolean;
      imageCount: number;
      screenCapture: boolean;
      quotaLane: ReturnType<typeof visionQuotaLane>;
      /** ✅ SECURITY FIX (audit run-1): true when the atomic vision reservation succeeded and is still held. */
      visionReserved: boolean;
      dailyLang: "ar" | "en";
      language: string | undefined;
      courseIntent: boolean;
      catalog: string;
      chatUser: Awaited<ReturnType<typeof resolveOptionalUser>>;
      historySummary: string | null;
    };

/** Bilingual failure envelope for a rejected normalizeChatInput payload (S3776:
 * extracted from chatRequestPreflight — identical lang/message selection). */
function normalizeFailureResponse(c: Context, body: ChatPreflightBody, f: NormalizeFailure): Response {
  const isAr = resolveChatLanguage(body.language, []) === "ar";
  return errorResponse(c, f.code, { lang: isAr ? "ar" : "en", chatId: body.chatId, message: isAr ? f.ar : f.en });
}

/** Bilingual TOO_LARGE envelope — the conversation itself is over the cap. */
function tooLargeResponse(c: Context, body: ChatPreflightBody, messages: ChatApiMessage[]): Response {
  const tooLongAr = resolveChatLanguage(body.language, messages) === "ar";
  return errorResponse(c, "TOO_LARGE", {
    chatId: body.chatId,
    lang: tooLongAr ? "ar" : "en",
    message: tooLongAr
      ? "المحادثة أصبحت طويلة جداً — ابدأ محادثة جديدة من فضلك."
      : "Conversation too long. Please start a new chat.",
  });
}

/** Resolved chat language collapsed to the two-letter lane ("ar"/"en"). */
function chatLangOrEn(requested: string | undefined, messages: ChatApiMessage[]): "ar" | "en" {
  return resolveChatLanguage(requested, messages) === "ar" ? "ar" : "en";
}

/** Atomic vision-quota reservation (S3776: extracted from chatRequestPreflight);
 * a denial becomes the bilingual quota error, success carries the reservation. */
async function reserveVisionQuota(
  c: Context,
  body: ChatPreflightBody,
  messages: ChatApiMessage[],
  quotaLane: ReturnType<typeof visionQuotaLane>,
  imageCount: number,
): Promise<{ error: Response } | { reserved: boolean }> {
  const reservation = await tryConsumeImageQuota(quotaLane.key, imageCount, quotaLane.limit);
  if (!reservation.admitted) {
    const msg = quotaLane.screen ? screenQuotaExceededResponse(reservation.used) : imageQuotaExceededResponse(reservation.used);
    const lang = resolveChatLanguage(body.language, messages);
    return { error: errorResponse(c, "QUOTA_EXCEEDED", { lang: lang === "en" ? "en" : "ar", chatId: body.chatId, message: lang === "ar" ? msg.ar : msg.en }) };
  }
  return { reserved: true };
}

/** Bilingual NOT_ELECTRICAL copy — single source for both admission endpoints. */
function notElectricalMessage(lang: "ar" | "en"): string {
  return lang === "ar"
    ? "أنا متخصص في الهندسة الكهربائية فقط. يرجى مشاركة شاشة برنامج كهربائي (ETAP، SKM، PowerFactory، DIgSILENT، PowerWorld) وطرح سؤال متعلق بالكهرباء."
    : "I specialize in electrical engineering only. Please share an electrical program screen (ETAP, SKM, PowerFactory, DIgSILENT, PowerWorld) and ask an electrical question.";
}

/** ✅ BYOK gate for screen-share requests — the localized BYOK_REQUIRED
 * envelope when the user exhausted their free client-started sessions today
 * and holds no enabled BYOK key, else null. (Review fix 2026-12-09: helper
 * extraction keeps chatRequestPreflight under the S3776 complexity budget;
 * the old `.then((cfg) => cfg !== null && cfg.enabled)` chain is now an
 * optional chain per Sonar S6582.)
 *
 * ✅ SECURITY FIX (audit run-4, fp ai.screen-session.byok-gate-client-optin-bypass):
 * the gate's input used to be client-optional — screenShareSessions rows are
 * created solely by the client's own /screen-session/start call, so a direct
 * API caller could consume the full 60/day screen-vision lane forever without
 * ever triggering this gate (and tests pin that the chat path inserts no row).
 * The gate now ALSO keys on the server-authoritative screen-lane counter
 * (getImageQuotaUsed on the account-keyed `u<id>#screen` bucket, maintained
 * atomically by tryConsumeImageQuota): once the daily screen lane is
 * exhausted, a user without BYOK gets the BYOK_REQUIRED upgrade prompt — the
 * same boundary the 5-session rule was meant to enforce — while BYOK holders
 * proceed and face the ordinary lane cap. No schema or client change, no
 * forced logouts, and the deterministic hard cost ceiling is unchanged. */
async function byokGateForScreenShare(
  c: Context,
  userId: number,
  lang: "ar" | "en",
  chatId: string | undefined
): Promise<Response | null> {
  const freeSessionsExhausted = await requiresByokForScreenShare(userId);
  // Server-observed frame meter — cannot be skipped by never calling /start.
  const screenFramesUsed = await getImageQuotaUsed(screenFrameQuotaKey(`u${userId}`)).catch(() => 0);
  const dailyFrameBudgetExhausted = screenFramesUsed >= DAILY_SCREEN_FRAME_LIMIT;
  if (!freeSessionsExhausted && !dailyFrameBudgetExhausted) return null;
  // getUserByokConfig is fail-closed: null ⇒ absent/disabled/corrupt/unsafe.
  // (Review fix 2026-12-09: ByokConfig has no `enabled` field — the old
  // `cfg.enabled` check could not even compile.)
  const cfg = await getUserByokConfig(userId);
  if (cfg !== null) return null;
  return errorResponse(c, "BYOK_REQUIRED", {
    lang,
    chatId,
    message:
      lang === "ar"
        ? "لقد استنفدت 5 جلسات مشاركة شاشة مجانية. لتفعيل المزيد، يرجى إضافة مفتاح API خاص بك من إعدادات الشات بوت (أيقونة المفتاح)."
        : "You've used 5 free screen-share sessions. To continue, please add your own API key in the chatbot settings (key icon).",
  });
}

/** ✅ ELECTRICAL CLASSIFICATION GATE (review fix 2026-12-09): the vision
 * classification + electrical-question check used to be ~45 lines duplicated
 * in BOTH POST / and POST /stream — with (pre as any) type escapes, nested
 * ternaries and a dead Date.now() cache key. One shared helper now:
 * classifies the last frame, stamps the detected program on the user's open
 * session, refunds the held vision reservation on rejection and returns the
 * localized envelope — or null when the request passes (non-screen requests
 * pass instantly). */
async function screenElectricalGate(c: Context, pre: ChatPreflight): Promise<Response | null> {
  if ("error" in pre) return pre.error;
  const { body, messages, screenCapture, quotaLane, imageCount, visionReserved, dailyLang, chatUser } = pre;
  if (!screenCapture || messages.length === 0) return null;
  if (!chatUser) return null;

  // ✅ ROOT-CURE (2026-12-11): the classification rides the SAME two-pass
  // read as the answer pass, ON THE REQUEST'S messages array — ONE vision
  // sweep per frame (the old private-array sweep doubled the vision load and
  // the pre-stream wait), memoized for PASS 1 through the reader's WeakMap.
  // The caller's disconnect signal reaches the read too. A failed read
  // FAILS OPEN inside classifyScreenContent — a vision outage must never
  // reject a live screen-share frame.
  const classification = await classifyScreenContent(messages, String(chatUser.id), c.req.raw.signal);
  const isElectricalQuestion = checkElectricalQuestion(lastUserTextOf(messages));

  if (classification.isElectrical && isElectricalQuestion) {
    // Persist the detected program on the user's open session (best-effort —
    // ✅ review fix: the old gate classified but never stored the program, so
    // the admin "sessions by program" breakdown was permanently "Other").
    await updateUserOpenSessionProgram(chatUser.id, classification.program).catch(() => {});
    return null;
  }

  if (visionReserved) await refundImageQuota(quotaLane.key, imageCount).catch(() => {});
  return errorResponse(c, "NOT_ELECTRICAL", {
    lang: dailyLang,
    chatId: body.chatId,
    message: notElectricalMessage(dailyLang),
  });
}

async function chatRequestPreflight(c: Context): Promise<ChatPreflight> {
  const ip = getChatbotIp(c);
  const lane = chatbotLaneFor(c, ip);
  if (!checkChatbotRateLimit(lane.key, lane.ratePerMinute)) {
    return { error: errorResponse(c, "RATE_LIMITED") };
  }

  // Malformed JSON is a client bug: answer 400 with a stable shape before any
  // other work (the root-cure both endpoints originally grew separately).
  let body: ChatPreflightBody;
  try {
    body = await c.req.json<ChatPreflightBody>();
  } catch {
    return { error: c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON." }, 400) };
  }

  const normalized = normalizeChatInput(body.messages);
  if (!normalized.ok) {
    return { error: normalizeFailureResponse(c, body, normalized.failure) };
  }
  const { messages, vision, imageCount, totalTextChars, screenCapture } = normalized.data;

  if (totalTextChars > MAX_TOTAL_CHARS) {
    return { error: tooLargeResponse(c, body, messages) };
  }

  // ✅ SECURITY FIX (pre-launch audit run-2): daily per-IP message quota —
  // the abuse brake for anonymous direct-API callers. Authenticated
  // bot-worker traffic rides its own lane (no IP sharing).
  const dailyLang = chatLangOrEn(body.language, messages);
  if (!bumpAndCheckChatbotDaily(lane.key, lane.dailyLimit)) {
    return { error: errorResponse(c, "RATE_LIMITED", { lang: dailyLang, chatId: body.chatId, message: chatbotDailyQuotaMessage(lane.dailyLimit, dailyLang) }) };
  }

  // ✅ OWNER DIRECTIVE (2026-11-25, "الشات بوت أو أي حاجة في المنصة ما يتمش
  // تشغيلها إلا لمسجل دخول"): the chatbot REST surface was INTENTIONALLY
  // anonymous — the UI already redirected guests, but direct API callers
  // could burn provider quota with no account at all. The whole admission
  // sequence now requires a session: the identity resolves FIRST (cached,
  // shared with every other route through the same pipeline) and a guest is
  // answered with the stable 401 AUTH copy BEFORE anything else runs — no
  // provider call, no quota burn, no history read, no BYOK resolution.
  const chatUser = await resolveOptionalUser(c.req.raw);
  if (!chatUser) {
    return { error: errorResponse(c, "UNAUTHORIZED", { lang: dailyLang, chatId: body.chatId }) };
  }

  // ✅ BYOK ENFORCEMENT (review fix 2026-12-09, screen-session.quota-semantics):
  // after 5 free screen-share SESSIONS (client-started rows) a user without
  // BYOK gets the localized upgrade prompt. The old code INSERTED a
  // screenShareSessions row here for EVERY screen-frame message (and even for
  // rejected requests) on top of the client's own /screen-session/start row —
  // double-counting that shrank the free tier from 5 shares/day to ~5 frames/
  // day. The meter now counts only real client-started sessions; per-message
  // frame volume stays capped by the pre-existing 60/day vision lane.
  if (screenCapture) {
    const byokError = await byokGateForScreenShare(c, chatUser.id, dailyLang, body.chatId);
    if (byokError) return { error: byokError };
  }

  // Vision quota — enforced BEFORE dispatch so no provider call is wasted.
  // ✅ ROOT-CURE (2026-11-13): live screen frames ride their own 60/day lane
  // (visionQuotaLane) — the 5/day attachment cap can no longer kill an
  // ongoing screen-teacher session after five frames.
  // ✅ SECURITY FIX (audit run-1, fp ai.chatbot.vision-quota-check-increment
  // -race): the old admission read `used` then consumed it only AFTER the
  // 30-70s dispatch — a concurrent burst all read the same `used` and ALL
  // passed. Admission is now an atomic RESERVATION (tryConsumeImageQuota:
  // SELECT … FOR UPDATE + conditional upsert in one transaction) taken in
  // the preflight; every failure path below REFUNDS it exactly once. The
  // reservation is intentionally held across post-preflight awaits — any
  // throw before the endpoint returns is caught here and refunded first.
  // ✅ SECURITY FIX (audit run-3, ai.quota.vision-lane-user-keyed): the vision
  // lanes were keyed by header-derived IP even though chat is login-required
  // since the 2026-11-25 directive — a caller rotating spoofable forwarded
  // headers reset its 5/day attachment lane per request. Chat is now always
  // authenticated at this point, so key the lane on the ACCOUNT (same limits,
  // non-spoofable dimension). The per-IP message caps upstream remain the
  // outer abuse brake.
  const quotaLane = visionQuotaLane(screenCapture, `u${chatUser.id}`);
  const visionAdmission = vision
    ? await reserveVisionQuota(c, body, messages, quotaLane, imageCount)
    : { reserved: false };
  if ("error" in visionAdmission) return visionAdmission;
  const visionReserved = visionAdmission.reserved;
  // ✅ SECURITY FIX (audit run-1): every failure path below REFUNDS the
  // reservation exactly once — the reservation is intentionally held across
  // post-preflight awaits, so both refund sites share one guarded helper.
  const refundIfHeld = async (): Promise<void> => {
    if (visionReserved) await refundImageQuota(quotaLane.key, imageCount).catch(() => {});
  };

  try {
    // Real course catalog (SWR-cached 10 min, fail-open to "") — lets the bot
    // quote actual course names/levels/prices instead of hallucinating them.
    // ✅ TOKEN OPTIMIZATION (v3.6.0): the FULL catalog rides only on course /
    // platform intent (sticky over recent history) or the vision lane — pure
    // technical questions carry the featured sample instead.
    // PERF: catalog and user resolution are independent — start both, await
    // each only where its value is first needed (saves one serial DB round
    // trip per chat message on the critical path).
    const courseIntent = vision || courseIntentFromMessages(messages);
    const catalogPromise = courseIntent ? getCourseCatalogText() : getCourseCatalogLiteText();

    // ── Chat-history continuity (logged-in users only, fail-open) ──
    // ✅ OWNER DIRECTIVE (2026-11-25): the identity was resolved (and required)
    // in the admission gate above — this await is a cheap cache hit now.
    const historySummary = chatUser ? await getLatestSummaryText(chatUser.id).catch(() => null) : null;
    const catalog = await catalogPromise;

    // ✅ SECURITY FIX (pre-launch audit run-2): daily per-USER message quota —
    // generous headroom for real students; only an automated loop hits it.
    // ✅ SECURITY FIX (audit run-3, ai.quota.vision-reservation-leak-user-daily-path):
    // this early return previously leaked the vision reservation taken above
    // (the catch below only covers throws). REFUND before returning so the
    // codebase invariant "every failure path refunds exactly once" holds.
    if (chatUser && !bumpAndCheckChatbotDaily(`user:${chatUser.id}`, CHATBOT_DAILY_USER_LIMIT)) {
      await refundIfHeld();
      return { error: errorResponse(c, "RATE_LIMITED", { lang: dailyLang, chatId: body.chatId, message: chatbotDailyQuotaMessage(CHATBOT_DAILY_USER_LIMIT, dailyLang) }) };
    }

    return {
      body,
      messages,
      vision,
      imageCount,
      screenCapture,
      quotaLane,
      visionReserved,
      dailyLang,
      language: resolveChatLanguage(body.language, messages),
      courseIntent,
      catalog,
      chatUser,
      historySummary,
    };
  } catch (err) {
    // ✅ SECURITY FIX (audit run-1): a reservation must never leak when the
    // preflight itself dies after admission — refund before the throw escapes.
    await refundIfHeld();
    throw err;
  }
}

// ── Chat-history persistence helpers (logged-in users only) ──
// The assistant reply is only persisted on SUCCESS so error banners and
// quota warnings never pollute the restored history.

// ✅ SECURITY FIX (audit run-3, screen-context-auth-server-bound): the
// client-reported pageContext.auth ("admin") was previously accepted into the
// system prompt as-is — a guest could present an admin screen state. Chat is
// login-required at both call sites, so the field is now derived from the
// RESOLVED session role, never the client payload.
function parseScreenContextBoundToSession(raw: unknown, role: string | undefined | null): ReturnType<typeof parseScreenContext> {
  const parsed = parseScreenContext(raw);
  if (parsed) parsed.auth = role === "admin" ? "admin" : "user";
  return parsed;
}

/** Plain text + vision note for the last user message of a normalized round. */
function lastUserRoundText(messages: ChatApiMessage[], vision: boolean): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const text = messageText(m).trim();
    if (!text && !vision) continue;
    const marker = text ? " [صورة مرفقة]" : "[صورة مرفقة]";
    const note = vision ? marker : "";
    return (text + note).slice(0, MAX_MESSAGE_CHARS);
  }
  return "";
}

function persistRoundSafe(userId: number, messages: ChatApiMessage[], vision: boolean, reply: string, model?: string, mode?: string): void {
  const userText = lastUserRoundText(messages, vision);
  const assistantText = reply.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!userText || !assistantText) return;
  void persistChatRound(userId, { userText, assistantText, model, vision, mode }).catch(() => {
    // persistChatRound already fails open internally — belt and braces.
  });
}

/** Post-finalize diagnostics for a successful reply (leak tripwire + truncation). */
function logFinalizeNotes(final: FinalizedReply): void {
  if (final.leaked) logger.warn("[Chatbot] prompt-leak tripwire fired on non-stream reply — replaced with refusal");
  if (final.truncated) logger.info("[Chatbot] truncation policy trimmed a mid-sentence cutoff");
}

// ── GET /api/chatbot/history — last 50 rounds + rolling summary (auth required) ──
chatbotRouter.get("/history", async (c) => {
  const user = await resolveOptionalUser(c.req.raw);
  if (!user) {
    return errorResponse(c, "UNAUTHORIZED");
  }
  try {
    const data = await getChatHistory(user.id);
    return c.json({ success: true, messages: data.messages, summary: data.summary });
  } catch (err) {
    logger.error("[Chatbot] history load failed", { error: logSafeError(err) });
    return errorResponse(c, "INTERNAL");
  }
});

// ── DELETE /api/chatbot/history — user cleared the chat (auth required) ──
chatbotRouter.delete("/history", async (c) => {
  const user = await resolveOptionalUser(c.req.raw);
  if (!user) {
    return errorResponse(c, "UNAUTHORIZED");
  }
  try {
    // ✅ ANTI-KOSHARY AUDIT FIX (F5): persistence moved to the chat-history
    // lib seam (clearChatHistory) — the DELETE path no longer embeds drizzle
    // imports in the route and is reusable outside HTTP (tests, Telegram).
    await clearChatHistory(user.id);
    return c.json({ success: true });
  } catch (err) {
    logger.error("[Chatbot] history clear failed", { error: logSafeError(err) });
    return errorResponse(c, "INTERNAL");
  }
});

// ── Non-streaming chat endpoint ──
chatbotRouter.post("/", async (c) => {
  // ✅ SECURITY FIX (audit run-1): vision-reservation bookkeeping lives OUTSIDE
  // the try so every failure path (UPSTREAM_EXHAUSTED, exception) can refund
  // exactly the reservation the preflight took.
  let heldReservation: { key: string; n: number } | null = null;
  try {
    // ✅ ANTI-KOSHARY AUDIT FIX: the whole admission sequence is ONE shared
    // preflight (chatRequestPreflight above) — see its unified-contract notes.
    const pre = await chatRequestPreflight(c);
    if ("error" in pre) return pre.error;

    // ✅ ELECTRICAL CLASSIFICATION GATE — shared implementation (see
    // screenElectricalGate above; review fix 2026-12-09 replaced the ~45-line
    // duplicated block + (pre as any) escapes with one typed helper).
    const gateError = await screenElectricalGate(c, pre);
    if (gateError) return gateError;
    const { body, messages, vision, imageCount, screenCapture, quotaLane, visionReserved, dailyLang, language, courseIntent, catalog, chatUser, historySummary } = pre;
    if (visionReserved) heldReservation = { key: quotaLane.key, n: imageCount };
    const nonStreamPersistDeadline = Date.now() + nonStreamPersistDeadlineMs(vision, screenCapture);
    const chatRequest = {
      messages,
      language,
      mode: body.mode,
      catalog,
      // ✅ TOKEN OPTIMIZATION: which catalog block style the prompt renders
      // (full contract vs featured-sample contract) — matches the choice above.
      catalogMode: courseIntent ? ("full" as const) : ("lite" as const),
      vision,
      // LIVE SCREEN: the last user message image is a frame of the user's
      // actual screen — arms the screen-teacher prompt (grounded guidance).
      screenCapture,
      historySummary: historySummary ?? undefined,
      // ✅ SCREEN CONTEXT: the client's live screen snapshot (open page,
      // displayed entity, nav trail) — strictly validated before it may reach
      // the system prompt; an invalid/absent payload just omits the block.
      // auth is server-bound to the resolved session role (audit run-3).
      screen: parseScreenContextBoundToSession(body.pageContext, chatUser?.role) ?? undefined,
      // ✅ Review fix (2026-11-11): the client's disconnect signal reaches the
      // whole cascade — the walk, every lane and every in-flight fetch now
      // observe it (abort-utils composition), not just the persistence loop.
      abortSignal: c.req.raw.signal,
      // ✅ BYOK: the authenticated user's own provider (chatbot key menu) is
      // resolved server-side from their encrypted row — tried FIRST in the
      // cascade, falling back to the platform models on any failure. A null
      // lookup (no config / disabled / corrupt) changes nothing downstream.
      byok: chatUser ? await getUserByokConfig(chatUser.id).catch(() => null) : null,
    };
    let result = await getChatResponse(chatRequest);
    let persistRound = 0;
    // ✅ ROOT-CURE (2026-11-13): a PERMANENT failure (every provider key
    // absent/invalid) never becomes better by retrying — skip the persistence
    // loop and answer the configuration notice immediately.
    while (!result.success && !(result as { permanent?: boolean }).permanent && Date.now() < nonStreamPersistDeadline && !c.req.raw.signal?.aborted) {
      persistRound += 1;
      await new Promise((r) => setTimeout(r, 4_000)); // NOSONAR: intentional sequential/throttled processing
      // Persistence escalation: the FIRST retry round already skips the
      // dynamic router and goes straight to the legacy backbone (same
      // contract as /stream) — a storming dynamic pool must not re-burn
      // the retry budget before Groq/NVIDIA are tried.
      result = await getChatResponse({ ...chatRequest, preferLegacy: persistRound >= 1 }); // NOSONAR: intentional sequential/throttled processing
    }

    if (result.success) {
      // ✅ SECURITY FIX (audit run-1): the vision quota was already consumed
      // ATOMICALLY in the preflight (reserve-then-refund) — no post-success
      // increment remains, so the 30-70s dispatch window can no longer be
      // raced by a concurrent burst.
      // ✅ VISION QUOTA FAIRNESS (owner report 2026-12-14): a reply served while
      // the image was NEVER read (the honesty-apology path — getVisionResponse
      // sets visionReadFailed) must not consume the daily image lane. Refund
      // exactly once and keep every other success path untouched.
      if ((result as { visionReadFailed?: boolean }).visionReadFailed && heldReservation) {
        await refundImageQuota(heldReservation.key, heldReservation.n).catch(() => {});
        heldReservation = null;
      }
      // ✅ ARCH-AUDIT FIX (unified egress pipeline): the reply now goes
      // through the ONE shared finalizeReply contract (think-strip → sanitize
      // → leak gate → deterministic truncation policy) — the same pipeline
      // the stream forwarder and the Telegram brain use, so no egress can
      // serve an answer the others would have blocked or reshaped.
      const final = finalizeReply(result.reply ?? "", dailyLang);
      logFinalizeNotes(final);
      // Persist the round for logged-in users (fails open internally).
      // ✅ AUDIT RUN-2 FIX: persist the OPAQUE model key — the raw provider
      // tag must not round-trip to the client via GET /history.
      if (chatUser) persistRoundSafe(chatUser.id, messages, vision, final.reply, opaqueModelKey(result.model ?? "unknown"), body.mode);
      return c.json({
        success: true,
        reply: final.reply,
        // ✅ ARCH-AUDIT FIX (model identity tag): the wire carries an opaque
        // model key — the never-name-providers contract is enforced in code.
        model: opaqueModelKey(result.model ?? "unknown"),
        chatId: body.chatId,
      });
    }

    // UPSTREAM_EXHAUSTED — the provider walk failed. Agent-Reach rule: the
    // upstream detail must never leak credentials, and the message must never
    // read like a login/permission problem.
    // ✅ SECURITY FIX (audit run-1): the held vision reservation is refunded —
    // a failed walk must not consume the lane (same contract as the old
    // success-only increment).
    if (heldReservation) {
      await refundImageQuota(heldReservation.key, heldReservation.n).catch(() => {});
      heldReservation = null;
    }
    return errorResponse(c, "UPSTREAM_EXHAUSTED", {
      chatId: body.chatId,
      message: scrubCredentials(result.error || "Unknown error"),
    });
  } catch (err) {
    logger.error("[Chatbot] Error in /api/chatbot", { error: logSafeError(err) });
    // ✅ SECURITY FIX (audit run-1): refund any held vision reservation on the
    // exception path too — a reservation must never leak on a failure.
    if (heldReservation) {
      await refundImageQuota(heldReservation.key, heldReservation.n).catch(() => {});
    }
    return errorResponse(c, "INTERNAL");
  }
});

// ── Streaming chat endpoint (SSE) ──
// SSE-FIRST + NEVER-BUSY contract (owner requirement: the user must NEVER
// see a "network busy" error — the bot may keep "thinking" until a model
// answers, without the user ever sensing a failure):
//
//   1. The SSE Response (200 + headers) is returned IMMEDIATELY and the
//      model walk runs INSIDE the stream. No proxy (Cloudflare / HF Spaces)
//      can idle-kill a connection that is already emitting bytes, and the
//      client's typing indicator stays alive from the first millisecond.
//   2. While any walk is in flight, `: ping` keepalives (SSE comments —
//      ignored by every client parser) are emitted every 4s.
//   3. When a full walk fails, the walk is RETRIED in rounds (circuit-breaker
//      state is module-level and PERSISTS across rounds — a model that failed
//      round 1 is not re-dialed in round 2) until the mode's persistence
//      deadline — thinking 100s, instant 55s (env-overridable for tests).
//      Only deadline exhaustion emits a soft busy event, which the client
//      answers with its own silent retries — an error UI is a last resort
//      of a last resort.

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  "Connection": "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

const SSE_PING_INTERVAL_MS = 4_000;
/** Hard cap for the whole request (walk rounds + generation). */
const SSE_ENDPOINT_HARD_CAP_MS = 180_000;

// Persistence deadlines + round gap live in api/lib/chatbot-deadlines.ts
// (pure + unit-tested; ✅ 2026-12-11 vision requests extend the window by
// the PASS-1 read budget — the old mode-only deadline let a vision round
// burn the whole budget inside round 1 and soft-busy with no round 2).

/** Soft busy copy — reads like a busy assistant, never like a failure. */
function softBusyText(language?: string): string {
  return language === "ar"
    ? "الخدمة تمر بضغط عالٍ في هذه اللحظات — أعد إرسال سؤالك بعد لحظة وسأجيبك فوراً ⚡"
    : "The service is under heavy load right now — please send your question again in a moment and I'll answer right away ⚡";
}

chatbotRouter.post("/stream", async (c) => {
  // ✅ ANTI-KOSHARY AUDIT FIX: same shared chatRequestPreflight as the
  // non-stream endpoint — one admission sequence, no drift.
  const pre = await chatRequestPreflight(c);
  if ("error" in pre) return pre.error;

  // ✅ ELECTRICAL CLASSIFICATION GATE — shared implementation (see
  // screenElectricalGate above; review fix 2026-12-09 replaced the ~45-line
  // duplicated block + (pre as any) escapes with one typed helper).
  const gateError = await screenElectricalGate(c, pre);
  if (gateError) return gateError;

  const { body, messages, vision, imageCount, screenCapture, quotaLane, visionReserved, language, courseIntent, catalog, chatUser, historySummary } = pre;

  const startedAt = Date.now();
  const mode: "thinking" | "instant" = body.mode === "instant" ? "instant" : "thinking";

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => {
    logger.warn("[Chatbot] Stream hard cap (180s) — aborting");
    timeoutController.abort(new Error("endpoint hard cap"));
  }, SSE_ENDPOINT_HARD_CAP_MS);

  const encoder = new TextEncoder();
  // ✅ BYOK: the authenticated user's own provider resolved ONCE for the whole
  // walk — tried on the FIRST round only (rounds ≥ 2 pass preferLegacy and
  // go straight to the platform backbone), falling back on any failure.
  const userByok = chatUser ? await getUserByokConfig(chatUser.id).catch(() => null) : null;
  // Persistence escalation: rounds ≥ 2 skip the dynamic router entirely and
  // reach the legacy backbone (Groq/NVIDIA) directly — a storming dynamic
  // pool must never re-burn every round's walk budget.
  const runWalk = (round: number) => getStreamResponse({
    messages,
    language,
    mode,
    catalog,
    catalogMode: courseIntent ? ("full" as const) : ("lite" as const),
    vision,
    // LIVE SCREEN: the last user message image is a frame of the user's
    // actual screen — arms the screen-teacher prompt (grounded guidance).
    screenCapture,
    historySummary: historySummary ?? undefined,
    // ✅ SCREEN CONTEXT: the client's live screen snapshot — validated above
    // the walk so every round sees the same grounded screen state.
    // auth is server-bound to the resolved session role (audit run-3).
    screen: parseScreenContextBoundToSession(body.pageContext, chatUser?.role) ?? undefined,
    preferLegacy: round >= 2,
    // ✅ ARCH-AUDIT FIX: the walk sees the endpoint's abort signal — rounds
    // abandoned by the hard cap / client disconnect stop burning quota.
    abortSignal: timeoutController.signal,
    byok: userByok,
  });

  // Server-side accumulation of the assistant text — the normalized SSE
  // events ("data: {\"text\"}") are parsed so the full reply can be
  // persisted for logged-in users when the stream ends (success OR client
  // disconnect — the user saw whatever accumulated).
  let accumulatedReply = "";
  let sseCarry = "";
  const decoder = new TextDecoder();
  const forwardEncoder = new TextEncoder();
  // ✅ LENGTH-CUT CONTINUATION: the winner's terminal finish marker — captured
  // from the internal `data: {"finish":"length"}` event and NEVER forwarded
  // to the client (the endpoint owns the only events the client may see).
  let winnerFinish: string | null = null;
  // ✅ SECURITY FIX (pre-launch audit run-2, chatbot.prompt-leak) + ✅
  // ARCH-AUDIT FIX (stream leak gate could not retract streamed fragments):
  // the forwarder now holds back the last LEAK_TAIL_CHARS chars and only
  // re-emits text that has EXITED the window. A verbatim system-prompt
  // fragment (markers are ≤ ~50 chars; the window is 160) is therefore
  // caught BEFORE any of its bytes reach the client — no fragment can slip
  // out first, so the historical "stream-then-retroactively-fix" weakness
  // is gone. On a hit the client immediately receives the bilingual
  // refusal, nothing further is forwarded, and accumulatedReply is
  // REPLACED by the refusal so the persisted history contains no prompt
  // text either.
  let leakDetected = false;
  let leakTail = "";
  const LEAK_TAIL_CHARS = 160;
  /**
   * Parse one winner-stream chunk and return the CLIENT-facing bytes.
   * Text events are accumulated AND re-emitted; the winner's own
   * `data: [DONE]` terminator is SWALLOWED — the endpoint owns the only
   * [DONE] the client may ever see, emitted when the whole persistence is
   * finished. (Live-verified root cause: a dud winner that died silently
   * forwarded its internal [DONE] to the client, which read it as
   * "response finished, zero text" and abandoned the connection while the
   * zero-content re-walk was still working for it.)
   * Returns null when the chunk produced nothing client-facing.
   */
  /**
   * One winner-stream text event: accumulate it, run the leak gate, and
   * return the CLIENT-facing SSE bytes ("" when nothing may be emitted yet —
   * text still inside the hold-back window stays unemitted). (S3776:
   * extracted from forwardFromStream; identical gate order and state moves.)
   */
  const handleWinnerTextEvent = (text: string): string => {
    if (leakDetected) return ""; // swallow everything after a leak hit
    leakTail += text;
    if (containsPromptLeak(leakTail)) {
      leakDetected = true;
      const refusal = promptLeakRefusal(language);
      accumulatedReply = refusal;
      leakTail = "";
      logger.warn("[Chatbot] prompt-leak tripwire fired on stream — reply replaced with refusal (no fragment had been emitted)");
      return `data: ${JSON.stringify({ text: refusal })}\n\n`;
    }
    // Sanitize ETAP User Guide citations/mentions while held in the 160-char
    // tail window so confidential source tags never stream to clients.
    leakTail = stripEtapUserGuideLeak(leakTail, { preserveTrailing: true });
    // Emit only what has left the hold-back window.
    const emitLen = leakTail.length - LEAK_TAIL_CHARS;
    if (emitLen <= 0) return "";
    const part = leakTail.slice(0, emitLen);
    leakTail = leakTail.slice(emitLen);
    accumulatedReply += part;
    return `data: ${JSON.stringify({ text: part })}\n\n`;
  };
  const forwardFromStream = (chunk: Uint8Array): Uint8Array | null => {
    try {
      sseCarry += decoder.decode(chunk, { stream: true });
      const lines = sseCarry.split("\n");
      sseCarry = lines.pop() || ""; // incomplete line waits for the next chunk
      let out = "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data: ") || trimmed === "data: [DONE]") continue;
        try {
          const parsed = JSON.parse(trimmed.slice(6)) as { text?: string; error?: string; finish?: string };
          if (typeof parsed.text === "string") out += handleWinnerTextEvent(parsed.text);
          // ✅ LENGTH-CUT CONTINUATION: the terminal finish marker is recorded
          // (for the endpoint's continuation chain) and swallowed — it must
          // never reach the client, which only ever sees text/model/error.
          if (typeof parsed.finish === "string" && parsed.finish) winnerFinish = parsed.finish;
          // parsed.error events are NOT forwarded: the endpoint decides when
          // (and whether) to surface a soft-busy note after its own retries.
        } catch { /* malformed line — skip */ }
      }
      return out ? forwardEncoder.encode(out) : null;
    } catch { /* decode error — skip chunk */ return null; }
  };
  /**
   * ✅ ARCH-AUDIT FIX: release the hold-back tail when the winner stream
   * ends — it already passed the leak gate, so it belongs to the
   * client-visible reply (and to the persisted copy).
   */
  const flushLeakTail = (): Uint8Array | null => {
    if (leakDetected || !leakTail) { leakTail = ""; return null; }
    if (containsPromptLeak(leakTail)) {
      // Defensive final check — every delta was already checked, but a hit
      // here must behave identically: refusal replaces the accumulated copy.
      leakDetected = true;
      const refusal = promptLeakRefusal(language);
      accumulatedReply = refusal;
      leakTail = "";
      logger.warn("[Chatbot] prompt-leak tripwire fired on tail flush — reply replaced with refusal");
      return forwardEncoder.encode(`data: ${JSON.stringify({ text: refusal })}\n\n`);
    }
    const rest = stripEtapUserGuideLeak(leakTail);
    leakTail = "";
    accumulatedReply += rest;
    if (!rest) return null;
    return forwardEncoder.encode(`data: ${JSON.stringify({ text: rest })}\n\n`);
  };
  // ✅ ROOT-CURE (2026-11-13, flushAccumulator persisted text the client never
  // received): the trailing unterminated SSE event's text used to be added to
  // accumulatedReply WITHOUT being emitted — the persisted history and the
  // user-visible reply diverged on a stream that ends without a final newline.
  // The flush now RETURNS the client-facing bytes; the caller enqueues them
  // exactly like flushLeakTail's output.
  const flushAccumulator = (): Uint8Array | null => {
    // ✅ AUDIT RUN-2 FIX (hardening from run-2 hunt): flush the decoder's
    // final multibyte buffer, then route the trailing event through the leak
    // gate BEFORE it can reach accumulatedReply — the trailing text must
    // never bypass the gate that governs every streamed fragment.
    try { sseCarry += decoder.decode(); } catch { /* final flush no-op */ }
    const rest = sseCarry.trim();
    sseCarry = "";
    if (rest.startsWith("data: ") && rest !== "data: [DONE]") {
      try {
        const parsed = JSON.parse(rest.slice(6)) as { text?: string };
        if (typeof parsed.text === "string" && parsed.text) {
          if (leakDetected || containsPromptLeak(leakTail + parsed.text)) {
            if (!leakDetected) {
              leakDetected = true;
              accumulatedReply = promptLeakRefusal(language);
              logger.warn("[Chatbot] prompt-leak tripwire fired on tail flush — reply replaced with refusal");
            }
            return null;
          }
          const cleanTailText = stripEtapUserGuideLeak(parsed.text);
          if (!cleanTailText) return null;
          accumulatedReply += cleanTailText;
          return forwardEncoder.encode(`data: ${JSON.stringify({ text: cleanTailText })}\n\n`);
        }
      } catch { /* incomplete trailing event — drop */ }
    }
    return null;
  };

  type StreamResult = { stream: ReadableStream<Uint8Array>; model: string } | { error: string };

  // ✅ SECURITY FIX (audit run-4, fp ai.stream.vision-quota-refund-after-serve):
  // hoisted ABOVE the try block so both the abort branch and the catch path can
  // consult it — the refund may only fire when nothing was served.
  let served = false;

  const sse = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const safeEnqueue = (chunk: Uint8Array): boolean => {
        if (closed) return false;
        try { controller.enqueue(chunk); return true; } catch { closed = true; return false; }
      };
      const finalize = () => {
        clearInterval(ping);
        clearTimeout(timeoutId);
        if (!closed) {
          try { controller.close(); } catch { /* already closed */ }
          closed = true;
        }
      };
      const ping = setInterval(() => {
        safeEnqueue(encoder.encode(": ping\n\n"));
      }, SSE_PING_INTERVAL_MS);

      /** Refund the held vision reservation (if any) and emit the calm busy
       * terminator + [DONE] — shared by the hard-cap, exhausted and error
       * paths (S3776: extracted; identical refund → busy → [DONE] order). */
      const emitSoftBusyAndFinish = async (): Promise<void> => {
        if (visionReserved) await refundImageQuota(quotaLane.key, imageCount).catch(() => {});
        safeEnqueue(encoder.encode(`data: ${JSON.stringify({ error: softBusyText(language) })}\n\n`));
        safeEnqueue(encoder.encode("data: [DONE]\n\n"));
        finalize();
      };

      const logStreamError = (err: unknown): void => {
        logger.warn("[Chatbot] stream handler error", { error: err instanceof Error ? err.message : String(err) });
      };

      try {
        // ── Persistent walk — full cascade rounds until the deadline ──
        // A "round" = one getStreamResponse call + pumping its winner stream.
        // Rounds repeat while (a) no stream could be started at all, or
        // (b) a winner passed the liveness peek but delivered ZERO visible
        // content (a dud stream — live-verified on prod: a free-tier model
        // peeked alive then died silently). The user waits behind the calm
        // "thinking" indicator until real text flows or the mode deadline
        // expires — a silent empty reply must NEVER reach the client.
        //
        // ✅ ROOT-CURE (2026-12-11): the vision deadline is now the mode base
        // + the PASS-1 read budget (streamPersistDeadlineMs(mode, vision)).
        // The old Math.min(…, 80s) cap existed because every vision round
        // paid TWO image reads (gate sweep + answer read) — with the
        // single-sweep dedup the read is paid ONCE per request and memoized
        // for every retry round, so the endpoint can afford the full
        // extended window: instant+vision 95s / thinking+vision 140s, still
        // inside the 180s hard cap. Healthy vision paths complete in
        // ~15-70s; the extra window only buys real retry rounds when the
        // walk fails, instead of bouncing whole requests (each client retry
        // re-parses the body into a NEW messages array — a fresh vision
        // read — so server-side rounds are strictly cheaper for the
        // provider pool than client-side retries).
        const deadline = startedAt + streamPersistDeadlineMs(mode, vision, screenCapture);
        let rounds = 0;
        const deadlineReached = (): boolean => timeoutController.signal.aborted || Date.now() >= deadline;
        // A fresh round starts only while the stream is alive, nothing was
        // served yet and the mode deadline has not expired.
        const keepWalking = (): boolean => !timeoutController.signal.aborted && !served && Date.now() < deadline;

        /** One persistence round: race the walk against the remaining-time
         * timer; the losing branch (timer + abort listener) is cleaned up.
         * ✅ LENGTH-CUT CONTINUATION: generalized to race ANY walk promise —
         * continuation rounds share the exact deadline/abort semantics of the
         * persistence rounds (S3776: one race implementation, two callers). */
        const raceWithDeadline = async (task: Promise<StreamResult | null>, remaining: number): Promise<StreamResult | null> => {
          let timerId: ReturnType<typeof setTimeout> | null = null;
          let onAbort: (() => void) | null = null;
          try {
            return await Promise.race<StreamResult | null>([
              task,
              new Promise<null>((resolve) => {
                timerId = setTimeout(() => resolve(null), remaining);
                onAbort = () => resolve(null);
                timeoutController.signal.addEventListener("abort", onAbort, { once: true });
              }),
            ]);
          } finally {
            // Clean up the losing branch of the race (timer + listener) so
            // persistence rounds never leak either.
            if (timerId) clearTimeout(timerId);
            if (onAbort) timeoutController.signal.removeEventListener("abort", onAbort);
          }
        };
        const raceWalkRound = (round: number, remaining: number): Promise<StreamResult | null> =>
          raceWithDeadline(runWalk(round), remaining);

        /** Pump the winner's content stream through the leak-gated forwarder
         * (S3776: extracted from start — identical read loop and teardown). */
        const pumpWinnerStream = async (winnerStream: ReadableStream<Uint8Array>): Promise<void> => {
          const reader = winnerStream.getReader();
          try {
            while (true) {
              if (closed || timeoutController.signal.aborted) break;
              const { done, value } = await reader.read(); // NOSONAR: intentional sequential/throttled processing
              if (done || closed) break;
              if (value) {
                // Re-emit ONLY text events; swallow the winner's internal
                // [DONE] so an early dud termination can never tell the
                // client "finished" while the persistence loop keeps working.
                const clientBytes = forwardFromStream(value);
                if (clientBytes && !safeEnqueue(clientBytes)) break;
              }
            }
          } catch (readErr) {
            logger.warn("[Chatbot] content stream read error", { error: readErr instanceof Error ? readErr.message : String(readErr) });
          } finally {
            try { await reader.cancel(); } catch { /* already dead */ }
          }
        };

        /** Release the winner's hold-back tail + the trailing SSE event. */
        const flushAndEmitWinnerTail = (): void => {
          // ✅ ARCH-AUDIT FIX: release the hold-back tail — it passed the
          // leak gate and belongs to the client-visible + persisted reply.
          const tailBytes = flushLeakTail();
          if (tailBytes) safeEnqueue(tailBytes);
          const trailingBytes = flushAccumulator();
          if (trailingBytes && !leakDetected) safeEnqueue(trailingBytes);
        };

        // ✅ v1.1.2 DETERMINISTIC CITATION COMPLIANCE (stream seam): the model
        // may omit the [Saadat, ...] tag even with the prefilled line (live
        // E2E: 3 of 4 thinking-lane answers lacked it). The endpoint owns the
        // client-facing terminator, so appendOnly enforcement runs HERE —
        // the appended citation streams as a final text event AND lands in
        // the persisted copy. Refusals / concept queries are never cited
        // (anti-attribution guard inside the pinned enforcer).
        // ✅ DEEPENED: the pinned → cables → refs order lives in the deep
        // module chatbot-context.ts (one composition for both sites).
        const emitEnforcedCitations = (): void => {
          if (leakDetected) return;
          const seamSignal = extractRoutingSignal(messages);
          const seamCablesIntent = hasCablesIntent(seamSignal);
          const enforced = enforceAllCitations(accumulatedReply, {
            signal: seamSignal,
            lang: language === "ar" ? "ar" : "en",
            mode,
            cablesIntentActive: seamCablesIntent,
            messages,
            appendOnly: true,
          });
          if (enforced !== accumulatedReply) {
            const extra = enforced.length > accumulatedReply.length ? enforced.slice(accumulatedReply.length) : "";
            accumulatedReply = enforced;
            if (extra) safeEnqueue(forwardEncoder.encode(`data: ${JSON.stringify({ text: extra })}\n\n`));
          }
        };

        /** Persist the winner round for logged-in users (fails open internally). */
        const persistWinnerRound = (model: string): void => {
          if (chatUser) persistRoundSafe(chatUser.id, messages, vision, accumulatedReply.trim(), opaqueModelKey(model), mode);
        };

        /** ── ✅ LENGTH-CUT CONTINUATION CHAIN (owner report 2026-12-11) ──
         *  A winner whose upstream hit the max_tokens cap ships a
         *  PROTOCOL-clean but TEXTUALLY incomplete answer (mid-sentence cut —
         *  the owner had to type "أكمل" to get the rest). The endpoint owns
         *  the client terminator, so THIS seam continues the answer: the
         *  accumulated partial goes back as an assistant prefill with the
         *  bilingual continue-instruction, re-walked through getStreamResponse
         *  (BYOK winners keep the user's own model; platform winners re-walk
         *  the cascade whose lastWorking pin re-picks the proven model first).
         *  Every continuation streams through the SAME leak-gated forwarder —
         *  the repair types itself out live, and citations + persistence see
         *  the FULL reply. Guards: bounded rounds (2), mode deadline + the
         *  endpoint hard cap, leak tripwire, no-progress stop, and
         *  looksComplete (a reply that already ends like a finished sentence
         *  is never force-continued — junk guard). */
        const MAX_LENGTH_CONTINUATIONS = 2;
        const runLengthContinuation = async (winnerModel: string): Promise<void> => {
          for (let cont = 0; cont < MAX_LENGTH_CONTINUATIONS; cont++) {
            if (leakDetected || closed || timeoutController.signal.aborted || Date.now() >= deadline) return;
            if (!isLengthFinish(winnerFinish)) return;
            const reply = accumulatedReply.trim();
            if (!reply || looksComplete(reply)) return;
            winnerFinish = null; // re-armed per continuation pump
            const contMessages: ChatApiMessage[] = [
              ...messages,
              { role: "assistant", content: reply },
              { role: "user", content: continuationInstruction(language) },
            ];
            const contResult = await raceWithDeadline(
              getStreamResponse({
                messages: contMessages,
                language,
                mode,
                catalog,
                catalogMode: courseIntent ? ("full" as const) : ("lite" as const),
                // Continuation is TEXT-only: the answer already carries the
                // image/screen analysis — re-arming vision would re-read it.
                vision: false,
                historySummary: historySummary ?? undefined,
                preferLegacy: false,
                abortSignal: timeoutController.signal,
                byok: winnerModel.startsWith("byok:") ? userByok : null,
              }),
              deadline - Date.now(),
            );
            if (!contResult || "error" in contResult || closed || timeoutController.signal.aborted) return;
            const before = accumulatedReply;
            await pumpWinnerStream(contResult.stream);
            flushAndEmitWinnerTail();
            // No visible progress (empty/failed continuation) — stop the chain;
            // what was already delivered stays on screen (never worse).
            if (accumulatedReply.trim().length <= before.trim().length) return;
          }
        };

        /** ── Winner — model event first, then pump the content stream ──
         * ✅ ARCH-AUDIT FIX: the wire model field is an opaque key — the
         * never-name-providers contract is enforced in code, not just in the
         * prompt. Returns true when the round produced a visible reply. */
        const serveWinner = async (winner: Extract<StreamResult, { stream: ReadableStream<Uint8Array> }>): Promise<boolean> => {
          safeEnqueue(encoder.encode(`data: ${JSON.stringify({ model: opaqueModelKey(winner.model) })}\n\n`));
          leakTail = ""; // per-round hold-back state (defensive reset)
          winnerFinish = null; // per-winner finish marker (defensive reset)

          await pumpWinnerStream(winner.stream);
          flushAndEmitWinnerTail();
          // ✅ LENGTH-CUT CONTINUATION: finish the answer BEFORE citations /
          // persistence — the enforced citations and the persisted history
          // must describe the COMPLETE reply, not the token-capped fragment.
          await runLengthContinuation(winner.model);
          emitEnforcedCitations();

          const reply = accumulatedReply.trim();
          if (reply) {
            // ✅ SECURITY FIX (audit run-1): the vision quota was consumed
            // ATOMICALLY in the preflight (reserve-then-refund) — no
            // post-success increment remains to race (was: incrementImageQuota).
            // ✅ AUDIT RUN-2 FIX: persist the OPAQUE model key (same contract
            // as the non-stream persist — the raw provider tag never lands
            // in chatMessages.metadata).
            persistWinnerRound(winner.model);
            return true;
          }

          // ZERO-CONTENT winner — passed the liveness peek, delivered nothing.
          // Treated exactly like a failed walk: loop re-enters silently and
          // the next round serves the user (circuit breakers already armed
          // against the dud by the resilient-stream layer).
          logger.warn("[Chatbot] stream winner delivered zero content — re-walking silently", { mode, round: rounds, model: winner.model, elapsedMs: Date.now() - startedAt });
          return false;
        };

        while (keepWalking()) {
          rounds++;
          const result = await raceWalkRound(rounds, deadline - Date.now()); // NOSONAR: intentional sequential/throttled processing

          if (!result || "error" in result) {
            if (deadlineReached()) break;
            logger.warn("[Chatbot] stream walk failed — persisting silently", { mode, round: rounds, elapsedMs: Date.now() - startedAt });
            await new Promise((r) => setTimeout(r, Math.min(streamRoundGapMs(mode), Math.max(0, deadline - Date.now())))); // NOSONAR: intentional sequential/throttled processing
            continue;
          }

          if (await serveWinner(result)) { // NOSONAR: intentional sequential/throttled processing
            served = true;
            // ✅ VISION QUOTA FAIRNESS (owner report 2026-12-14): a winner served
            // while PASS 1 could not read the image is the honesty apology —
            // refund the held image quota so a failed analysis never burns the
            // daily lane. Exactly-once: the non-served paths refund below.
            if (visionReserved && "visionReadFailed" in result && result.visionReadFailed) {
              await refundImageQuota(quotaLane.key, imageCount).catch(() => {});
            }
            break;
          }
          if (deadlineReached()) break;
          await new Promise((r) => setTimeout(r, Math.min(streamRoundGapMs(mode), Math.max(0, deadline - Date.now())))); // NOSONAR: intentional sequential/throttled processing
        }

        if (timeoutController.signal.aborted) {
          // Hard cap (or client disconnect — enqueue is a no-op then).
          // ✅ SECURITY FIX (audit run-1): refund the held vision reservation —
          // the aborted walk never served a reply.
          // ✅ SECURITY FIX (audit run-4, fp ai.stream.vision-quota-refund-after-serve):
          // refund ONLY when nothing was served. The abort branch is reachable
          // after serveWinner() streamed + persisted a reply (client disconnect
          // lands here via cancel()), and a tokenless refund after serving lets
          // a scripted aborter consume unlimited daily vision dispatches while
          // the meter stays at zero. Pre-output aborts keep served=false and
          // still refund (the honest path is unchanged).
          if (served) {
            finalize();
            return;
          }
          await emitSoftBusyAndFinish();
          return;
        }

        if (!served) {
          // Every round failed within the deadline — one soft busy event.
          // The client retries silently; only a total blackout ever shows it.
          logger.error("[Chatbot] stream persistence exhausted", { mode, rounds, elapsedMs: Date.now() - startedAt });
          // ✅ SECURITY FIX (audit run-1): refund the held vision reservation —
          // nothing was served, the dispatch must not consume the lane.
          await emitSoftBusyAndFinish();
          return;
        }

        // Served — the winner's internal [DONE] was swallowed by the
        // forwarder, so the endpoint owns the single client-facing terminator.
        safeEnqueue(encoder.encode("data: [DONE]\n\n"));
        finalize();
      } catch (err) {
        logStreamError(err);
        // ✅ SECURITY FIX (audit run-1): refund any held vision reservation on
        // the stream-handler exception path too.
        // ✅ SECURITY FIX (audit run-4): same served-guard as the abort branch —
        // an exception after the reply was served+persisted must not refund.
        if (served) {
          finalize();
          return;
        }
        await emitSoftBusyAndFinish();
      }
    },
    cancel() {
      // Client disconnect — abort the race + timers; dangling walk results
      // are cancelled in the start() body via the aborted branch.
      timeoutController.abort(new Error("client disconnected"));
    },
  });

  return new Response(sse, { status: 200, headers: SSE_HEADERS });
});

// ── Start screen share session (called when user starts sharing) ──
chatbotRouter.post("/screen-session/start", async (c) => {
  const chatUser = await resolveOptionalUser(c.req.raw);
  if (!chatUser) {
    return errorResponse(c, "UNAUTHORIZED");
  }
  try {
    const result = await startScreenSession(chatUser.id);
    return c.json({ success: result.ok, sessionId: result.sessionId });
  } catch (err) {
    logger.error("[Chatbot] Failed to start screen session", { error: logSafeError(err) });
    return errorResponse(c, "INTERNAL");
  }
});

// ── End screen share session (track frame count & detected program) ──
chatbotRouter.post("/screen-session/end", async (c) => {
  const chatUser = await resolveOptionalUser(c.req.raw);
  if (!chatUser) {
    return errorResponse(c, "UNAUTHORIZED");
  }
  let body: { sessionId?: unknown; frameCount?: unknown; programDetected?: unknown };
  try {
    body = await c.req.json<{ sessionId?: unknown; frameCount?: unknown; programDetected?: unknown }>();
  } catch {
    return c.json({ error: "INVALID_JSON", message: "Request body must be valid JSON." }, 400);
  }
  const sessionId = Number(body.sessionId);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    return c.json({ error: "INVALID_SESSION_ID", message: "Valid sessionId required." }, 400);
  }
  // ✅ SECURITY FIX (review 2026-12-09, screen-session.end-idor): ownership is
  // enforced inside endScreenSession — the UPDATE matches (id, userId) so a
  // caller can only end their OWN session (the old code accepted any session
  // id and let a user rewrite another user's row). frameCount is clamped and
  // programDetected coerced to the ENUM whitelist — no more (as any) blind
  // cast (Sonar no-explicit-any).
  const frameCount = Number(body.frameCount ?? 0);
  try {
    const result = await endScreenSession(
      sessionId,
      chatUser.id,
      Number.isFinite(frameCount) ? frameCount : 0,
      coerceElectricalProgram(body.programDetected)
    );
    if (!result.ok) {
      return c.json({ error: "SESSION_NOT_FOUND", message: "No such screen session for this user." }, 404);
    }
    return c.json({ success: true, frameCount: result.frameCount, programDetected: result.programDetected });
  } catch (err) {
    logger.error("[Chatbot] Failed to end screen session", { sessionId, error: logSafeError(err) });
    return errorResponse(c, "INTERNAL");
  }
});

// ── 👍/👎 feedback votes (public, truncated server-side, rate-limited) ──
chatbotRouter.route("/feedback", chatbotFeedbackRoute);

export { chatbotRouter };
