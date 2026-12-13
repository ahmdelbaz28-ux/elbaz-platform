/**
 * CHATBOT PERSISTENCE DEADLINES — pure, dependency-free helpers.
 *
 * Extracted (2026-12-11) from chatbot-router.ts so the deadline policy is
 * unit-testable without the router's import graph (no Hono, no DB) — the same
 * convention as electrical-gate.ts / chatbot-normalize.ts.
 *
 * ✅ ROOT-CURE (2026-12-11, owner report "مشاركة الشاشة لا يرد ويقول ضغط /
 * وضع التفكير يأخذ وقتاً طويلاً"): vision requests now EXTEND their
 * persistence deadline by the PASS-1 read budget. The deadline is checked
 * BETWEEN walk rounds; a vision round pays the image read first (up to
 * VISION_READ_BUDGET_MS), so with the old mode-only deadline an
 * instant+vision request could burn its entire budget inside round 1 and
 * soft-busy with no second round ever starting — while every retry round
 * re-answered instantly for plain text (the exact "text works, screen share
 * says busy" asymmetry).
 */

export type ChatbotMode = "thinking" | "instant";

/** PASS-1 vision read worst case — kept in sync with the vision pipeline
 *  (chatbot-vision.ts imports this constant as its own budget). This is the
 *  SCREEN-SHARE budget: the classification gate runs the read BEFORE the SSE
 *  response exists, so the client's ~45s silence watchdog bounds it. */
export const VISION_READ_BUDGET_MS = 40_000;

/** ✅ LANE-AWARE READ BUDGET (owner live repro 2026-12-14): an ORDINARY image
 *  attachment runs its PASS-1 read INSIDE the SSE stream (4s keepalives — no
 *  silence watchdog) or behind the non-stream persistence window, so it can
 *  afford a deeper read. The free VL readers jitter 14-58s under gateway
 *  load; 65s absorbs the slow runs that the 40s screen budget must abort. */
export const ATTACHMENT_VISION_READ_BUDGET_MS = 65_000;

/** How long the streaming endpoint keeps re-walking before it admits failure.
 *  `vision` extends the window by the PASS-1 read budget (paid inside the
 *  FIRST round only — the read is memoized per request). The budget is
 *  LANE-AWARE: screen shares keep the 40s pre-stream watchdog budget, plain
 *  attachments get the 65s in-stream budget. */
export function streamPersistDeadlineMs(mode: ChatbotMode, vision?: boolean, screenCapture?: boolean): number {
  const override = Number(process.env.CHATBOT_STREAM_PERSIST_MS || 0);
  if (Number.isFinite(override) && override > 0) return override;
  const base = mode === "instant" ? 55_000 : 100_000;
  if (!vision) return base;
  return base + (screenCapture ? VISION_READ_BUDGET_MS : ATTACHMENT_VISION_READ_BUDGET_MS);
}

/** Non-stream persistence deadline (ms) — vision-aware, env-overridable. */
export function nonStreamPersistDeadlineMs(vision?: boolean, screenCapture?: boolean): number {
  const override = Number(process.env.CHATBOT_NONSTREAM_PERSIST_MS || 0);
  if (Number.isFinite(override) && override > 0) return override;
  if (!vision) return 30_000;
  return 30_000 + (screenCapture ? VISION_READ_BUDGET_MS : ATTACHMENT_VISION_READ_BUDGET_MS);
}

/** Gap between stream walk rounds (instant rotates cooldowns faster). */
export function streamRoundGapMs(mode: ChatbotMode): number {
  return mode === "instant" ? 2_000 : 3_000;
}
