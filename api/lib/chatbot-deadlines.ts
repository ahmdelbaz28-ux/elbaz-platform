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
 *  (chatbot-vision.ts imports this constant as its own budget). */
export const VISION_READ_BUDGET_MS = 40_000;

/** How long the streaming endpoint keeps re-walking before it admits failure.
 *  `vision` extends the window by the PASS-1 read budget (paid inside the
 *  FIRST round only — the read is memoized per request). */
export function streamPersistDeadlineMs(mode: ChatbotMode, vision?: boolean): number {
  const override = Number(process.env.CHATBOT_STREAM_PERSIST_MS || 0);
  if (Number.isFinite(override) && override > 0) return override;
  const base = mode === "instant" ? 55_000 : 100_000;
  return vision ? base + VISION_READ_BUDGET_MS : base;
}

/** Non-stream persistence deadline (ms) — vision-aware, env-overridable. */
export function nonStreamPersistDeadlineMs(vision?: boolean): number {
  const override = Number(process.env.CHATBOT_NONSTREAM_PERSIST_MS || 0);
  if (Number.isFinite(override) && override > 0) return override;
  return vision ? 30_000 + VISION_READ_BUDGET_MS : 30_000;
}

/** Gap between stream walk rounds (instant rotates cooldowns faster). */
export function streamRoundGapMs(mode: ChatbotMode): number {
  return mode === "instant" ? 2_000 : 3_000;
}
