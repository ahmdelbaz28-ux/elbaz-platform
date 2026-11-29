/**
 * Telegram Bot — the platform's Telegram arm.
 *
 * One long-polling worker (getUpdates) that turns the bot from a one-way
 * broadcast mirror into a living agent:
 *
 *   1. JOIN REQUESTS  — a user asks to join a protected group/channel → the
 *      bot approves INSTANTLY (can_invite_users admin right) and greets them
 *      in the group. This is the auto-approval gate the owner asked for.
 *   2. PRIVATE DMs    — students chat with the SAME expert brain as the site
 *      widget (getChatResponse + live course catalog + prompt v3.3.1 rules).
 *      Per-user hourly + global daily rate limits protect the provider pool.
 *
 * Design contracts (mirroring the rest of the notification stack):
 *   • NEVER THROWS — a Telegram outage must never break the API server.
 *   • Single poller per token (409 Conflict → long backoff, then stop).
 *   • All update handling is offset-confirmed; a crash re-delivers unhandled
 *     updates on reboot (approval re-try is harmless; a duplicate answer is
 *     rarer than losing one).
 *   • Group messages are IGNORED — the brain answers DMs only, so the bot
 *     never spams the group it guards.
 *
 * LIFECYCLE (root-cure of the silent-death incident): a supervisor owns the
 * worker for the whole process lifetime — patient getMe boot retries (HF
 * cold-start network), a long-poll loop that absorbs Telegram outages, and an
 * automatic re-boot on any unexpected exit. Liveness is exported via
 * getTelegramBotStatus() and surfaced in /api/health — a dead worker can no
 * longer hide.
 *
 * Env (all optional except TELEGRAM_BOT_TOKEN):
 *   TELEGRAM_BOT_POLLING=0      — disable the worker entirely
 *   TELEGRAM_DM_MODE=instant    — brain mode for DMs ('instant' | 'thinking')
 *   TELEGRAM_GROUP_WELCOME      — custom group welcome text after approval
 *   TELEGRAM_ADMIN_CHAT_ID      — gets a one-line "worker is up" ping at boot
 */

import { ARABIC_CHAR_RE } from "./chatbot-normalize.js";
import { logger } from "./logger.js";
import { telegramApiBase, telegramRelayHeaders } from "./telegram-transport.js";

// ─── Telegram types (minimal — only what we touch) ───────────────────────────

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
  language_code?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  chat_join_request?: { chat: TgChat; from: TgUser; date: number };
  my_chat_member?: unknown;
}

export interface TgApiResponse {
  ok: boolean;
  result?: unknown;
  description?: string;
  parameters?: { retry_after?: number };
}

/** Minimal sender surface — injectable for tests. */
export type TelegramApi = {
  call(method: string, payload?: Record<string, unknown>): Promise<TgApiResponse>;
};

/** Brain surface — mirrors getChatResponse's contract. */
export type ChatBrain = (
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  opts: { language: "ar" | "en"; mode: "thinking" | "instant" },
) => Promise<{ reply: string } | { error: string }>;

// ─── Constants ───────────────────────────────────────────────────────────────

// ✅ ANTI-KOSHARY AUDIT FIX: ARABIC_CHAR_RE now imported from
// chatbot-normalize.js (pure module — pulls no provider-core runtime into the
// worker bundle) instead of a second hand-kept copy.
export const TELEGRAM_TEXT_CAP = 3_900; // hard API cap is 4096 — headroom keeps chunks whole
const DM_HISTORY_MAX_MESSAGES = 12;
const DM_HISTORY_TTL_MS = 30 * 60_000;
const DM_RATE_PER_HOUR = 20;
const GLOBAL_DAILY_CAP = 600;
/**
 * One brain attempt may legitimately take 60-150s (the endpoint's own
 * persistence rounds). The retry contract is therefore ATTEMPT-COUNTED, not
 * deadline-only: a FAST failure (endpoint down, connection refused — the
 * outage signature) retries immediately; a SLOW failure (the endpoint
 * already exhausted its internal provider walk — a provider storm) is not
 * retried, because an identical second walk would just double the user's
 * wait. HARD DEADLINE stays as the safety net.
 */
const BRAIN_MAX_ATTEMPTS = 2;
const BRAIN_SLOW_ATTEMPT_MS = 60_000;
const BRAIN_RETRY_DEADLINE_MS = 150_000;

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** "ar" when the text carries Arabic glyphs, else "en". */
export function detectLanguage(text: string): "ar" | "en" {
  return ARABIC_CHAR_RE.test(text) ? "ar" : "en";
}

/**
 * OWNER DIRECTIVE (2026-11-11, "ممنوع مهما حصل يكتب في جروب التليجرام أبداً"):
 * the bot must NEVER post in the Telegram group — or ANY group/supergroup/
 * channel — no matter what. Telegram hands every negative chat id to a
 * group-like chat (private chats always carry positive ids), so the send
 * path refuses anything that is not PROVABLY private BEFORE the API call is
 * even constructed. No bug, no bad env value and no future refactor can turn
 * the bot into a group publisher. NaN/0 from a bad env cast count as
 * forbidden too — only provably-positive targets pass.
 *
 * The join-request approval gate (approveChatJoinRequest) is an ACTION, not
 * a post — it is deliberately unaffected and stays available while the bot
 * holds the invite-only admin right the group lockdown keeps.
 */
export function isForbiddenGroupTarget(chatId: number): boolean {
  return !Number.isFinite(chatId) || chatId <= 0;
}

/**
 * Language for a message turn. Arabic-first platform: an Arabic text wins,
 * a non-command Latin text is English, and anything undetectable (bare
 * /start, emoji-only) falls back to the user's Telegram language_code,
 * then to Arabic — the platform's primary language.
 */
export function resolveTurnLanguage(text: string, user: TgUser | undefined): "ar" | "en" {
  if (ARABIC_CHAR_RE.test(text)) return "ar";
  const isBareCommand = text.startsWith("/") && !ARABIC_CHAR_RE.test(text);
  if (!isBareCommand && /[A-Za-z]/.test(text)) return "en";
  if (user?.language_code) return user.language_code.toLowerCase().startsWith("ar") ? "ar" : "en";
  return "ar";
}

/**
 * Strip markdown decoration for Telegram plain text: **bold** → bold,
 * `code` → code, heading hashes dropped. Keeps asterisks that are not
 * bold pairs (multiplication, pointers).
 */
export function plainForTelegram(md: string): string {
  return md
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/`([^`\n]*)`/g, "$1");
}

/**
 * Split a long reply into ≤cap chunks at paragraph boundaries (never
 * mid-word, never mid-sentence when a paragraph fits). Empty input → [].
 */
export function splitForTelegram(text: string, cap = TELEGRAM_TEXT_CAP): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= cap) return [trimmed];

  const paragraphs = trimmed.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  const pushCurrent = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };

  for (const para of paragraphs) {
    // A single paragraph longer than the cap: hard-split on line, then char.
    if (para.length > cap) {
      pushCurrent();
      const { pieces, remainder } = hardSplitParagraph(para, cap);
      chunks.push(...pieces);
      current = remainder;
      continue;
    }
    if ((`${current}\n\n${para}`).trim().length > cap) pushCurrent();
    current = current ? `${current}\n\n${para}` : para;
  }
  pushCurrent();
  return chunks;
}

/** Hard-split one oversized paragraph on line boundaries first, then char
 *  boundaries — the escape hatch for a paragraph that can never fit the cap.
 *  Returns the completed pieces plus the trailing remainder (≤cap). */
function hardSplitParagraph(para: string, cap: number): { pieces: string[]; remainder: string } {
  const pieces: string[] = [];
  let rest = para;
  while (rest.length > cap) {
    let cut = rest.lastIndexOf("\n", cap);
    if (cut < cap * 0.5) cut = rest.lastIndexOf(" ", cap);
    if (cut < cap * 0.5) cut = cap;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return { pieces, remainder: rest };
}

/** DM /start + /help message with the platform's official buttons. */
export function buildStartDm(lang: "ar" | "en"): string {
  return lang === "ar"
    ? "أهلاً بيك في المساعد الذكي لمنصة أحمد الباز 👋\n\nاسألني أي حاجة في ETAP وهندسة القوى — خطوات البرنامج، الحمايات، تدفق الأحمال، الدواير القصيرة… وأجيبك من نفس العقل اللي شغال على الموقع.\n\n🌐 الموقع: https://ahmedelbaz.qzz.io"
    : "Welcome to the Ahmed Elbaz platform assistant 👋\n\nAsk me anything about ETAP and power engineering — software steps, protection, load flow, short-circuit… powered by the exact same brain as the website.\n\n🌐 Site: https://ahmedelbaz.qzz.io";
}

/** Group welcome posted right after a join request is approved. */
export function buildGroupWelcome(name: string | undefined, lang: "ar" | "en"): string {
  const who = name ? ` ${name}` : "";
  return lang === "ar"
    ? `أهلاً بيك${who} في الجروب 👋 قدم نفسك لو حابب، ولو عندك سؤال في ETAP اسأل البوت في الخاص @Ahmedetap_bot أو زور المنصة: https://ahmedelbaz.qzz.io`
    : `Welcome${who} 👋 Feel free to introduce yourself — for ETAP questions ask the bot in DM @Ahmedetap_bot or visit the platform: https://ahmedelbaz.qzz.io`;
}

/** Polite per-user rate-limit refusal. */
export function buildRateLimitNotice(lang: "ar" | "en"): string {
  return lang === "ar"
    ? "وصلت للحد الأقصى للرسائل الساعة دي (20 رسالة) 🙏 اتفضل اسألني تاني بعد شوية، أو زور الموقع: https://ahmedelbaz.qzz.io"
    : "You've hit this hour's message cap (20) 🙏 please ask again a bit later, or use the site: https://ahmedelbaz.qzz.io";
}

/** Brain-down apology (never leaks provider internals). */
export function buildDownNotice(lang: "ar" | "en"): string {
  return lang === "ar"
    ? "معلش، حصلت مشكلة تقنية مؤقتة والرد اتأخر 🙏 جرب تاني بعد دقيقة — ولو الاستفسار مستعجل زور المنصة: https://ahmedelbaz.qzz.io"
    : "Sorry — a temporary technical issue delayed the reply 🙏 try again in a minute, or use the site: https://ahmedelbaz.qzz.io";
}

// ─── In-memory state (single instance — HF Spaces runs one pod) ──────────────

interface DmHistory {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  expiresAt: number;
}

const dmHistories = new Map<number, DmHistory>();
const dmHourCounters = new Map<number, { count: number; resetAt: number }>();
let globalDailyCounter = { count: 0, resetAt: nextUtcMidnight() };

/**
 * ✅ ROOT-CURE (2026-11-13, unbounded growth): entries were only ever ADDED —
 * every user who ever DM'd left a permanent history (12 messages) and an
 * hourly-counter row, growing without bound on a long-lived pod. The sweep
 * evicts expired entries; it piggybacks on dmAllowed (cheap, always on the
 * DM path) and also runs on a slow interval so idle bots still self-clean.
 */
function sweepExpiredDmState(): void {
  const now = Date.now();
  for (const [chatId, history] of dmHistories) {
    if (now > history.expiresAt) dmHistories.delete(chatId);
  }
  for (const [chatId, counter] of dmHourCounters) {
    if (now > counter.resetAt) dmHourCounters.delete(chatId);
  }
}

const dmSweeper = setInterval(sweepExpiredDmState, 10 * 60_000);
dmSweeper.unref?.();

function nextUtcMidnight(): number {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

function dmAllowed(chatId: number): boolean {
  sweepExpiredDmState();
  const now = Date.now();
  if (now > globalDailyCounter.resetAt) globalDailyCounter = { count: 0, resetAt: nextUtcMidnight() };
  if (globalDailyCounter.count >= GLOBAL_DAILY_CAP) return false;
  const entry = dmHourCounters.get(chatId);
  if (!entry || now > entry.resetAt) {
    dmHourCounters.set(chatId, { count: 1, resetAt: now + 60 * 60_000 });
    globalDailyCounter.count += 1;
    return true;
  }
  if (entry.count >= DM_RATE_PER_HOUR) return false;
  entry.count += 1;
  globalDailyCounter.count += 1;
  return true;
}

function rememberTurn(chatId: number, user: string, assistant: string): void {
  const now = Date.now();
  const history = dmHistories.get(chatId);
  const fresh = history && now < history.expiresAt ? history : { messages: [], expiresAt: now + DM_HISTORY_TTL_MS };
  fresh.messages.push({ role: "user", content: user }, { role: "assistant", content: assistant });
  while (fresh.messages.length > DM_HISTORY_MAX_MESSAGES) fresh.messages.shift();
  fresh.expiresAt = now + DM_HISTORY_TTL_MS;
  dmHistories.set(chatId, fresh);
}

// Tests re-import the module per file — expose a reset for isolation.
export function resetTelegramBotStateForTests(): void {
  dmHistories.clear();
  dmHourCounters.clear();
  globalDailyCounter = { count: 0, resetAt: nextUtcMidnight() };
  stopTelegramBot();
  resetWorkerStateForTests();
}

// ─── Worker liveness state (observable from /api/health) ─────────────────────
// ROOT-CAUSE CONTRACT (production incident: the bot silently stopped answering
// DMs): the old worker was a single-shot boot — one failed getMe during an HF
// Space cold start stood it down FOREVER, with zero external signal. From now
// on the worker must be (1) self-healing and (2) observable.

export type TelegramWorkerStatus =
  | "disabled" // no token, TELEGRAM_BOT_POLLING=0, or not started yet
  | "starting" // supervision began, boot phase in progress
  | "running" // long-poll loop alive
  | "backoff" // transient failure — retrying with a delay (self-heal)
  | "stopped" // stopTelegramBot requested / supervision ended cleanly
  | "failed"; // supervisor escaped (must never happen — contained anyway)

export interface TelegramWorkerState {
  status: TelegramWorkerStatus;
  botUsername: string | null;
  startedAt: number | null; // supervision start (epoch ms)
  lastPollAt: number | null; // last getUpdates attempt
  lastPollOkAt: number | null; // last successful getUpdates
  lastHandledUpdateId: number | null;
  pollCycles: number;
  handledUpdates: number;
  bootAttempts: number; // getMe attempts since process start
  conflicts: number; // 409s since process start
  lastError: string | null;
  lastErrorAt: number | null;
}

const workerState: TelegramWorkerState = {
  status: "disabled",
  botUsername: null,
  startedAt: null,
  lastPollAt: null,
  lastPollOkAt: null,
  lastHandledUpdateId: null,
  pollCycles: 0,
  handledUpdates: 0,
  bootAttempts: 0,
  conflicts: 0,
  lastError: null,
  lastErrorAt: null,
};

function noteWorkerError(error: string): void {
  workerState.lastError = error.slice(0, 200);
  workerState.lastErrorAt = Date.now();
}

/** Liveness snapshot for /api/health — primitives only, never secrets. */
export function getTelegramBotStatus(): Readonly<TelegramWorkerState> {
  return { ...workerState };
}

// Injectable I/O — tests drive the supervisor without real timers.
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let workerIo: { sleep: (ms: number) => Promise<void> } = { sleep: realSleep };

/** @internal test seam — replaces sleeps with immediate resolution. */
export function setTelegramWorkerIoForTests(sleep: (ms: number) => Promise<void>): void {
  workerIo = { sleep };
}

function resetWorkerStateForTests(): void {
  workerState.status = "disabled";
  workerState.botUsername = null;
  workerState.startedAt = null;
  workerState.lastPollAt = null;
  workerState.lastPollOkAt = null;
  workerState.lastHandledUpdateId = null;
  workerState.pollCycles = 0;
  workerState.handledUpdates = 0;
  workerState.bootAttempts = 0;
  workerState.conflicts = 0;
  workerState.lastError = null;
  workerState.lastErrorAt = null;
  workerIo = { sleep: realSleep };
}

// ─── Update handling core ────────────────────────────────────────────────────

export interface TelegramBotDeps {
  api: TelegramApi;
  brain: ChatBrain;
  dmMode: "thinking" | "instant";
  groupWelcomeOverride?: string;
  now?: () => number;
}

async function sendChatMessage(
  deps: TelegramBotDeps,
  chatId: number,
  text: string,
  opts: { disablePreview?: boolean; keyboard?: Array<Array<{ text: string; url: string }>> } = {},
): Promise<void> {
  // OWNER DIRECTIVE (2026-11-11) — hard stop BEFORE the API layer: the bot
  // never sends a message into a group/supergroup/channel. This guard sits on
  // the single funnel every bot message goes through (DM replies AND the
  // boot ping), so TELEGRAM_ADMIN_CHAT_ID pointing at a group id can no
  // longer make the worker greet the group on every boot.
  if (isForbiddenGroupTarget(chatId)) {
    logger.warn("[TelegramBot] group write BLOCKED by owner directive — no API call made", { chatId: String(chatId) });
    return;
  }
  try {
    await deps.api.call("sendMessage", {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: opts.disablePreview ?? false },
      ...(opts.keyboard ? { reply_markup: { inline_keyboard: opts.keyboard } } : {}),
    });
  } catch (err) {
    logger.warn("[TelegramBot] sendMessage failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Approve a join request + greet the newcomer in the group. Never throws. */
export async function handleJoinRequest(deps: TelegramBotDeps, chat: TgChat, from: TgUser): Promise<boolean> {
  try {
    const res = await deps.api.call("approveChatJoinRequest", { chat_id: chat.id, user_id: from.id });
    if (!res.ok) {
      logger.warn("[TelegramBot] join approval rejected", { description: (res.description ?? "").slice(0, 120) });
      return false;
    }
    logger.info("[TelegramBot] join request approved", { chatType: chat.type });
    // OWNER POLICY (2026-10-29): the bot sends NO messages to groups/channels —
    // the owner is the only publisher. Approval itself is silent (the action
    // is the welcome). buildGroupWelcome stays for reference only.
    return true;
  } catch (err) {
    logger.warn("[TelegramBot] join approval failed", { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Built-in DM commands (/start, /help, /clear) — answered inline, never
 *  consuming the rate budget. Returns true when the text was a command. */
async function handleBuiltinCommand(deps: TelegramBotDeps, chatId: number, text: string, lang: "ar" | "en"): Promise<boolean> {
  if (text === "/start" || text === "/help") {
    await sendChatMessage(deps, chatId, buildStartDm(lang), {
      keyboard: [[
        { text: lang === "ar" ? "🌐 الموقع" : "🌐 Website", url: "https://ahmedelbaz.qzz.io" },
        { text: lang === "ar" ? "📢 القناة" : "📢 Channel", url: "https://t.me/engahmedetap" },
      ]],
    });
    return true;
  }
  if (text === "/clear") {
    dmHistories.delete(chatId);
    await sendChatMessage(deps, chatId, lang === "ar" ? "تم مسح ذاكرة المحادثة — نبدأ من جديد ✅" : "Conversation memory cleared — starting fresh ✅", { disablePreview: true });
    return true;
  }
  return false;
}

/** Run the brain with the ATTEMPT-COUNTED retry contract: a FAST failure
 *  (endpoint down, connection refused) retries after a short pause; a SLOW
 *  failure (the endpoint already burned its provider walk) is not retried.
 *  Returns the reply, or null when the brain never recovered. */
async function askBrainWithRetry(
  deps: TelegramBotDeps,
  turns: Array<{ role: "user" | "assistant"; content: string }>,
  lang: "ar" | "en",
  startedAt: number,
): Promise<string | null> {
  let reply: string | null = null;
  let attempt = 0;
  while (reply === null && attempt < BRAIN_MAX_ATTEMPTS && (deps.now ?? Date.now)() - startedAt < BRAIN_RETRY_DEADLINE_MS) {
    const attemptStart = (deps.now ?? Date.now)();
    if (attempt > 0) await workerIo.sleep(3_000);
    attempt += 1;
    const result = await deps.brain(turns, { language: lang, mode: deps.dmMode });
    if ("reply" in result) {
      reply = result.reply;
    } else {
      logger.warn("[TelegramBot] brain attempt failed", { attempt, error: result.error.slice(0, 120) });
      // A slow failure means the endpoint already burned its internal
      // persistence budget — a retry would double the wait for the same storm.
      if ((deps.now ?? Date.now)() - attemptStart > BRAIN_SLOW_ATTEMPT_MS) break;
    }
  }
  return reply;
}

/** One private DM turn: rate limit → brain (with history + one legacy retry) → chunked reply. */
export async function handlePrivateMessage(deps: TelegramBotDeps, msg: TgMessage): Promise<void> {
  const chatId = msg.chat.id;
  const text = (msg.text ?? "").trim();
  if (!text) return;
  const lang = resolveTurnLanguage(text, msg.from);

  // Commands first — they never consume the rate budget.
  if (await handleBuiltinCommand(deps, chatId, text, lang)) return;

  if (!dmAllowed(chatId)) {
    await sendChatMessage(deps, chatId, buildRateLimitNotice(lang), { disablePreview: true });
    return;
  }

  // Typing indicator — the brain can take tens of seconds in thinking mode.
  void deps.api.call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => undefined);

  const history = dmHistories.get(chatId);
  const prior = history && history.expiresAt > Date.now() ? history.messages : [];
  const turns = [...prior, { role: "user" as const, content: text }];

  const startedAt = (deps.now ?? Date.now)();
  const reply = await askBrainWithRetry(deps, turns, lang, startedAt);

  if (reply === null) {
    await sendChatMessage(deps, chatId, buildDownNotice(lang), { disablePreview: true });
    return;
  }

  const plain = plainForTelegram(reply);
  rememberTurn(chatId, text, plain);
  const chunks = splitForTelegram(plain);
  // Sequential chunks with an explicit 350ms pause between sends — deliberate
  // Telegram pacing so a long multi-part answer never trips the flood limits.
  for (let i = 0; i < chunks.length; i++) {
    await sendChatMessage(deps, chatId, chunks[i], { disablePreview: true }); // NOSONAR: intentional sequential/throttled processing
    if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, 350)); // NOSONAR: intentional sequential/throttled processing
  }
}

/** Route one raw Telegram update. Returns true when the update was handled. */
export async function handleTelegramUpdate(deps: TelegramBotDeps, update: TgUpdate): Promise<boolean> {
  try {
    if (update.chat_join_request) {
      return await handleJoinRequest(deps, update.chat_join_request.chat, update.chat_join_request.from);
    }
    if (update.message?.chat.type === "private") {
      const fromBot = update.message.from?.is_bot === true;
      if (!fromBot) await handlePrivateMessage(deps, update.message);
      return true;
    }
    return false;
  } catch (err) {
    logger.warn("[TelegramBot] update handling failed", { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

// ─── Long-polling worker (production wiring) ─────────────────────────────────

const MAX_CONFLICTS = 5;
/** After repeated conflicts: long cool-down, then resume (a stray second
 *  poller — e.g. a debugging session — must not permanently kill the
 *  production worker; Telegram hands the conflict to BOTH clients). */
const CONFLICT_COOLDOWN_MS = 5 * 60_000;
/** Boot retry ladder — absorbs HF Space cold starts where the network/DNS is
 *  not ready in the first seconds. ~2.1 min of patience before the phase
 *  re-arms; the supervisor then keeps re-arming forever while the process
 *  lives (bounded at one attempt per minute in the worst case). */
const BOOT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];
const BOOT_AUTH_FAILURE_MS = 60_000; // token rejected — retry slowly, it may be fixed out-of-band
const POLL_LOOP_RESTART_MS = 15_000; // poll loop escaped — supervisor restarts it after this pause

function createRealApi(token: string): TelegramApi {
  return {
    async call(method, payload) {
      // Transport is configurable (telegram-transport.ts): direct Bot API by
      // default, or the Cloudflare Worker relay when TELEGRAM_API_BASE is set
      // — the root-cure for the shared-egress block that silently cut the
      // Space off from api.telegram.org.
      const res = await fetch(`${telegramApiBase()}/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...telegramRelayHeaders() },
        body: JSON.stringify(payload ?? {}),
        signal: AbortSignal.timeout(35_000), // getUpdates long-polls 25s + margin
      });
      return (await res.json()) as TgApiResponse;
    },
  };
}

let workerRunning = false;

/** Absorb a !ok getUpdates response: conflict backoff, Unauthorized reboot, or
 *  a generic retry_after pause. Returns "reboot" when the token was rejected
 *  (the boot phase re-arms), otherwise "continue" with the updated conflict
 *  count (failure absorbed — keep polling). */
async function absorbFailedPoll(
  res: TgApiResponse,
  conflicts: number,
): Promise<{ action: "continue" | "reboot"; conflicts: number }> {
  const desc = res.description ?? "";
  if (desc.includes("Conflict")) {
    return { action: "continue", conflicts: await absorbPollConflict(conflicts) };
  }
  if (desc.includes("Unauthorized")) {
    noteWorkerError("getUpdates Unauthorized — restarting boot phase");
    logger.error("[TelegramBot] token rejected by getUpdates — re-booting worker");
    return { action: "reboot", conflicts };
  }
  await workerIo.sleep((res.parameters?.retry_after ?? 5) * 1_000);
  return { action: "continue", conflicts };
}

/** Conflict handling (another poller holds the token): 60s per strike, then a
 *  long cool-down that resets the strike counter — a stray second poller must
 *  not permanently kill the production worker (Telegram hands the conflict to
 *  BOTH clients). */
async function absorbPollConflict(conflicts: number): Promise<number> {
  const count = conflicts + 1;
  workerState.conflicts += 1;
  noteWorkerError("getUpdates conflict — another poller is active");
  logger.warn("[TelegramBot] getUpdates conflict — another poller is active", { conflicts: workerState.conflicts });
  if (count >= MAX_CONFLICTS) {
    await workerIo.sleep(CONFLICT_COOLDOWN_MS);
    return Math.floor(MAX_CONFLICTS / 2); // resume after the cool-down
  }
  await workerIo.sleep(60_000);
  return count;
}

/** The long-poll loop. Exits ONLY via stopTelegramBot() or a rejected token
 *  (Unauthorized → back to the boot phase). Every other failure is absorbed
 *  in-place with a delay, so the loop outlives Telegram outages. */
async function pollLoop(deps: TelegramBotDeps): Promise<void> {
  let offset = 0;
  let conflicts = 0;
  workerState.status = "running";
  while (workerRunning) {
    workerState.pollCycles += 1;
    workerState.lastPollAt = Date.now();
    let res: TgApiResponse;
    try {
      res = await deps.api.call("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "chat_join_request"] });
    } catch (err) {
      noteWorkerError(`getUpdates: ${err instanceof Error ? err.message : String(err)}`);
      logger.warn("[TelegramBot] poll cycle failed", { error: workerState.lastError });
      await workerIo.sleep(10_000);
      continue;
    }
    if (!res.ok) {
      const outcome = await absorbFailedPoll(res, conflicts);
      conflicts = outcome.conflicts;
      if (outcome.action === "reboot") return;
      continue;
    }
    workerState.lastPollOkAt = Date.now();
    conflicts = 0;
    const updates = (res.result as TgUpdate[] | undefined) ?? [];
    for (const update of updates) {
      // Updates confirm the offset in order — a crash re-delivers unhandled
      // ones on reboot, so per-update sequential handling is by design.
      await handleTelegramUpdate(deps, update); // NOSONAR: intentional sequential/throttled processing
      offset = update.update_id + 1;
      workerState.lastHandledUpdateId = update.update_id;
      workerState.handledUpdates += 1;
    }
  }
}

/** One getMe attempt — never throws: fetch failures wrap the REAL cause
 *  (DNS / TCP / TLS) inside err.cause, so surface it, otherwise "fetch failed"
 *  hides the actual network fault. Failures come back as !ok responses. */
async function tryGetMe(deps: TelegramBotDeps): Promise<TgApiResponse> {
  try {
    return await deps.api.call("getMe");
  } catch (err) {
    const base = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && err.cause instanceof Error ? ` [${err.cause.message}]` : "";
    return { ok: false, description: `${base}${cause}` };
  }
}

/** Boot phase: patient getMe retries (HF Space cold starts where the
 *  network/DNS is not ready in the first seconds) on a growing-delay ladder;
 *  auth failures retry slowly (the token may be fixed out-of-band). Returns
 *  the successful getMe response, or null when supervision was stopped
 *  mid-boot. */
async function bootWithPatience(deps: TelegramBotDeps): Promise<TgApiResponse | null> {
  let bootDelayIdx = 0;
  while (workerRunning) {
    workerState.bootAttempts += 1;
    const me = await tryGetMe(deps);
    if (me.ok) return workerRunning ? me : null; // a stop racing a good boot still ends supervision
    const desc = (me.description ?? "unknown").slice(0, 120);
    noteWorkerError(`getMe: ${desc}`);
    logger.warn("[TelegramBot] getMe failed — will retry", { attempt: workerState.bootAttempts, error: desc });
    const authFail = /Unauthorized|Not Found|401/i.test(desc);
    const delay = authFail ? BOOT_AUTH_FAILURE_MS : BOOT_RETRY_DELAYS_MS[Math.min(bootDelayIdx, BOOT_RETRY_DELAYS_MS.length - 1)];
    bootDelayIdx += 1;
    workerState.status = "backoff";
    await workerIo.sleep(delay); // NOSONAR: intentional sequential/throttled processing
  }
  return null;
}

/** Supervisor: boot with patience → poll → on ANY exit re-boot, forever.
 *  This is the root-cure for the silent-death incident: no single failure
 *  (cold-start network, one bad getMe, an escaping rejection) can leave the
 *  bot down while the process lives. */
async function supervisorBody(deps: TelegramBotDeps): Promise<void> {
  while (workerRunning) {
    workerState.status = "starting";
    const me = await bootWithPatience(deps);
    if (me === null) break; // supervision stopped mid-boot
    const bot = me.result as { username?: string } | undefined;
    workerState.botUsername = bot?.username ?? null;
    logger.info("[TelegramBot] polling worker started", { bot: workerState.botUsername });

    const adminChat = process.env.TELEGRAM_ADMIN_CHAT_ID;
    if (adminChat) {
      // sendChatMessage itself refuses group-like targets (owner directive:
      // the bot never posts in the group) — a group-id TELEGRAM_ADMIN_CHAT_ID
      // lands here and is blocked at the send funnel with zero API calls.
      await sendChatMessage(deps, Number(adminChat), "🟢 البوت التليجرام شغال دلوقتي بعقل المساعد الذكي — جرب ابعتله /start", { disablePreview: true });
    }

    await pollLoop(deps);

    if (!workerRunning) break;
    noteWorkerError("poll loop exited unexpectedly — supervisor restarting it");
    logger.warn("[TelegramBot] poll loop exited — supervisor restarting", { after: "15s" });
    workerState.status = "backoff";
    await workerIo.sleep(POLL_LOOP_RESTART_MS); // NOSONAR: intentional sequential/throttled processing
  }
  if (!workerRunning) {
    workerState.status = "stopped";
    logger.info("[TelegramBot] polling worker stopped");
  }
}

/**
 * Start the supervised worker with pre-built deps (test seam — never touches
 * the network). Idempotent: no-op while a supervisor is already alive.
 */
export function beginTelegramSupervision(deps: TelegramBotDeps): boolean {
  if (workerRunning) return false;
  workerRunning = true;
  workerState.status = "starting";
  workerState.startedAt = Date.now();
  workerState.lastError = null;
  workerState.lastErrorAt = null;

  // Fully contained: the supervisor catches its own escapes — nothing here can
  // kill the host process, and no failure leaves the worker dead silently.
  void supervisorBody(deps).catch((err) => {
    workerRunning = false;
    workerState.status = "failed";
    noteWorkerError(`supervisor escaped (contained): ${err instanceof Error ? err.message : String(err)}`);
    logger.error("[TelegramBot] supervisor escaped rejection (contained)", { error: workerState.lastError });
  });

  return true;
}

/**
 * Start the polling worker. Safe to call once per process — subsequent calls
 * no-op while a worker is alive. Returns false when disabled (no token or
 * TELEGRAM_BOT_POLLING=0) — the reason is recorded in the liveness state.
 */
export function startTelegramBot(): boolean {
  if (workerRunning) return false;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    workerState.status = "disabled";
    noteWorkerError("TELEGRAM_BOT_TOKEN not configured");
    return false;
  }
  if (process.env.TELEGRAM_BOT_POLLING === "0") {
    workerState.status = "disabled";
    noteWorkerError("TELEGRAM_BOT_POLLING=0 — worker disabled by config");
    return false;
  }

  const deps: TelegramBotDeps = {
    api: createRealApi(token),
    dmMode: process.env.TELEGRAM_DM_MODE === "thinking" ? "thinking" : "instant",
    groupWelcomeOverride: process.env.TELEGRAM_GROUP_WELCOME || undefined,
    // Lazy import — keeps this module (and every test importing it) free of
    // the full chatbot dependency graph until the worker actually starts.
    brain: async (messages, opts) => {
      const [{ getChatResponse }, { getCourseCatalogText }, { finalizeReply }] = await Promise.all([
        import("./chatbot.js"),
        import("./course-catalog.js"),
        import("./finalize-reply.js"),
      ]);
      const catalog = await getCourseCatalogText();
      const result = await getChatResponse({ messages, language: opts.language, mode: opts.mode, catalog });
      if (result.success) {
        // ✅ ARCH-AUDIT FIX (unified egress pipeline): the Telegram DM brain
        // runs the SAME finalizeReply contract as the web endpoints (leak
        // gate + sanitize + think-strip + truncation policy) — no platform
        // can serve an answer the others would have blocked. DM memory is
        // bounded in-session (dmHistories, 12 msgs / 30-min TTL) by design;
        // the cross-session historySummary is a web-session concept.
        const final = finalizeReply(result.reply ?? "", opts.language);
        return { reply: final.reply };
      }
      return { error: result.error || "upstream exhausted" };
    },
  };

  return beginTelegramSupervision(deps);
}

/** Test/ops hook — flips the loop flag so a running cycle exits cleanly. */
export function stopTelegramBot(): void {
  workerRunning = false;
}
