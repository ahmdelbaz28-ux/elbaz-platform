/**
 * chatbot-context.parity.test.ts — LANE-PARITY GUARD for the deepened
 * chat-context module.
 *
 * When the prompt-assembly recipe (routing signal → saadat → cables → refs →
 * getSystemPrompt) and the citation composition (pinned → cables → refs) were
 * consolidated from five assembly sites / two enforcement sites into the deep
 * module chatbot-context.ts, the risk was lane drift: a per-lane difference
 * silently lost, the exact bug class that already shipped production
 * regressions (see pickWorkingModel's ARCH-AUDIT note — the stream legacy
 * path dropped the rolling summary).
 *
 * This test computes the EXPECTED context with a verbatim copy of the
 * historical inline recipe (the pre-refactor code, kept here on purpose —
 * do NOT replace it with assembleChatContext), then asserts assembleChatContext /
 * enforceAllCitations are byte-identical across a matrix that covers every
 * historical lane's parameter shape:
 *
 *   1. legacy text cascade   — cablesCrossGate, vision per request, floor=false
 *   2. pickWorkingModel      — no cross-gate, vision per request, floor=false
 *   3. vision pass-2         — no cross-gate, vision=true,        floor=true
 *   4. BYOK lane             — no cross-gate, vision=false,       floor=false
 *   5. dynamic router lane   — no cross-gate, vision=false,       floor=false
 */
import { describe, expect, it } from "vitest";
import { buildCablesContextBlock, cablesBlockLoads, enforceCablesCitations, hasCablesIntent } from "./chatbot-cables.js";
import { assembleChatContext, enforceAllCitations, type AssembleChatContextInput } from "./chatbot-context.js";
import {
  buildEtapContextBlock,
  enforceEtapCitations,
  hasExplicitExternalRef,
  normalizeEtapText,
  resolveEtapQueryFromMessages,
} from "./chatbot-etap.js";
import { type ChatbotMode, getSystemPrompt } from "./chatbot-prompts.js";
import { buildRefsContextBlock, enforceRefsCitations, hasRefsIntent, routeRefsQuery } from "./chatbot-refs.js";
import { buildSaadatContextBlock, enforcePinnedCitation } from "./chatbot-saadat.js";
import type { ParsedScreenContext } from "./chatbot-screen.js";
import { extractRoutingSignal } from "./chatbot-skillnet.js";

// ─── The historical recipe, verbatim (pre-refactor inline code) ──────────────
const LEGACY_SAADAT_WITH_ETAP_RE = /saadat|سعدت|سعادت|solution\s?manual|دليل الحلول|مسال|تمرين|exercise|problem\s+\d|y-?bus|z-?bus|abcd|economic dispatch|lagrange|swing equation/;
const LEGACY_CABLES_WITH_ETAP_RE = /elsewedy|السويدي|سويدي|كود مصري|الكود المصري|egyptian code|الدليل الارشادي/;

function legacyAllowSaadat(signal: string, etapActive: boolean): boolean {
  return !etapActive || LEGACY_SAADAT_WITH_ETAP_RE.test(normalizeEtapText(signal));
}
function legacyAllowCables(signal: string, etapActive: boolean): boolean {
  return !etapActive || LEGACY_CABLES_WITH_ETAP_RE.test(normalizeEtapText(signal));
}
function legacyAllowRefs(signal: string, etapActive: boolean): boolean {
  return !etapActive || hasExplicitExternalRef(signal);
}

interface LegacyArgs {
  messages: Array<{ role: string; content: unknown }>;
  language?: string;
  mode?: ChatbotMode;
  catalog?: string;
  vision?: boolean;
  historySummary?: string;
  screen?: ParsedScreenContext;
  screenCapture?: boolean;
  routingFloor?: boolean;
  catalogMode?: "full" | "lite";
  cablesCrossGate?: boolean;
}

function legacyAssemble(args: LegacyArgs): { systemPrompt: string; routingSignal: string; cablesIntentActive: boolean } {
  const routingSignal = extractRoutingSignal(args.messages);
  const lang: "ar" | "en" = args.language === "ar" ? "ar" : "en";
  const mode: ChatbotMode = args.mode === "instant" ? "instant" : "thinking";
  const etapActive = resolveEtapQueryFromMessages(args.messages).length > 0;
  const etapContext = etapActive
    ? buildEtapContextBlock(routingSignal, lang, mode, { messages: args.messages })
    : "";
  const saadatContext = legacyAllowSaadat(routingSignal, etapActive)
    ? buildSaadatContextBlock(routingSignal, lang, mode)
    : "";
  const cablesIntentActive = legacyAllowCables(routingSignal, etapActive) && hasCablesIntent(routingSignal);
  const cablesContext = cablesIntentActive
    ? (args.cablesCrossGate === true
        ? buildCablesContextBlock(routingSignal, lang, mode, { refsRouteActive: legacyAllowRefs(routingSignal, etapActive) && hasRefsIntent(routingSignal) && routeRefsQuery(routingSignal, cablesIntentActive).docs.length > 0 })
        : buildCablesContextBlock(routingSignal, lang, mode))
    : "";
  const refsContext = legacyAllowRefs(routingSignal, etapActive)
    ? buildRefsContextBlock(routingSignal, lang, mode, { cablesIntentActive })
    : "";
  const systemPrompt = getSystemPrompt(args.language, mode, args.catalog, args.vision === true, args.historySummary, args.screen, args.screenCapture, routingSignal, args.routingFloor === true, args.catalogMode, saadatContext, cablesContext, refsContext, etapContext);
  return { systemPrompt, routingSignal, cablesIntentActive };
}

// ─── Fixtures ────────────────────────────────────────────────────────────────
const ACADEMIC_AR = "كيف أحل المسألة الثالثة من الفصل الرابع في كتاب الحلول؟ اشرح خطوة بخطوة";
const CABLES_AR = "عايز أحجام كابلات 4 مم للتحميل دي وحساب الهبوط الجهد حسب الكود المصري";
const REFS_AR = "إزاي أعمل دراسة حماية DPS حسب المواصفة السعودية السعودية DPS-01 واختار قاطع ABB مناسب؟";
const PLAIN_AR = "شكراً جزيلاً على الرد اللطيف";
const SOFTWARE_EN = "How do I run an arc flash study in ETAP step by step?";
const MULTIPART_EN = [
  { role: "user", content: [{ type: "text", text: "Check this screenshot of my PVSyst yield report — is the shading loss realistic?" }] },
];

const screenFixture: ParsedScreenContext = {
  path: "/courses/12/lessons/45",
  page: "course-detail",
  title: "ETAP — درس الحماية",
  details: "lesson 45 — protection coordination",
  trail: ["home", "courses", "course-12"],
  device: "desktop",
  auth: "user",
  lang: "ar",
};

const CATALOG_FIXTURE = "1. ETAP للحماية الكهربائية (12 ساعة)\n2. PVSyst لتصميم محطات الطاقة الشمسية (10 ساعات)";

type CaseName = string;
const CASES: Array<{ name: CaseName; input: AssembleChatContextInput }> = [
  // ── Lane 1: legacy text cascade (cablesCrossGate=true) ──
  { name: "legacy / academic ar / thinking / full", input: { messages: [{ role: "user", content: ACADEMIC_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "full", cablesCrossGate: true } },
  { name: "legacy / academic ar / instant / lite", input: { messages: [{ role: "user", content: ACADEMIC_AR }], language: "ar", mode: "instant", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "lite", cablesCrossGate: true } },
  { name: "legacy / cables+refs overlap ar (cross-gate)", input: { messages: [{ role: "user", content: REFS_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "full", cablesCrossGate: true } },
  { name: "legacy / cables ar (cross-gate, no refs)", input: { messages: [{ role: "user", content: CABLES_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "full", cablesCrossGate: true } },
  { name: "legacy / vision pass (vision=true)", input: { messages: [{ role: "user", content: MULTIPART_EN[0]!.content }], language: "en", mode: "thinking", catalog: CATALOG_FIXTURE, vision: true, screenCapture: true, screen: screenFixture, historySummary: "Older session summary — user works on solar PV design.", catalogMode: "full", cablesCrossGate: true } },
  // ── Lane 2: pickWorkingModel (no cross-gate) ──
  { name: "picker / academic ar / thinking", input: { messages: [{ role: "user", content: ACADEMIC_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "full" } },
  { name: "picker / cables ar / instant", input: { messages: [{ role: "user", content: CABLES_AR }], language: "ar", mode: "instant", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "lite" } },
  { name: "picker / vision flag on", input: { messages: [{ role: "user", content: SOFTWARE_EN }], language: "en", mode: "thinking", catalog: CATALOG_FIXTURE, vision: true, historySummary: "Prior chat about breaker sizing.", catalogMode: "full" } },
  // ── Lane 3: vision pass-2 (vision=true, routingFloor=true) ──
  { name: "vision-pass2 / multipart en / thinking / floor", input: { messages: MULTIPART_EN, language: "en", mode: "thinking", catalog: CATALOG_FIXTURE, vision: true, routingFloor: true, screenCapture: true, screen: screenFixture, catalogMode: "full" } },
  { name: "vision-pass2 / plain ar / instant / floor", input: { messages: [{ role: "user", content: PLAIN_AR }], language: "ar", mode: "instant", catalog: CATALOG_FIXTURE, vision: true, routingFloor: true, catalogMode: "lite" } },
  // ── Lanes 4+5: BYOK / dynamic router (vision=false, floor=false) ──
  { name: "byok+router / academic ar / thinking", input: { messages: [{ role: "user", content: ACADEMIC_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "full" } },
  { name: "byok+router / software en / instant", input: { messages: [{ role: "user", content: SOFTWARE_EN }], language: "en", mode: "instant", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "lite" } },
  // ── Edge inputs shared by every lane shape ──
  { name: "edge / undefined language+mode+catalog", input: { messages: [{ role: "user", content: PLAIN_AR }] } },
  { name: "edge / garbage language (falls back to en)", input: { messages: [{ role: "user", content: ACADEMIC_AR }], language: "fr", mode: "thinking" } },
  { name: "edge / no user message (empty signal)", input: { messages: [{ role: "assistant", content: "مرحباً! كيف أساعدك؟" }] } },
  { name: "edge / empty messages", input: { messages: [] } },
  { name: "edge / refs ar without cross-gate", input: { messages: [{ role: "user", content: REFS_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, vision: false, catalogMode: "full" } },
];

describe("assembleChatContext — lane parity with the historical recipe", () => {
  for (const c of CASES) {
    it(`${c.name} → byte-identical systemPrompt / signal / cables flag`, () => {
      const expected = legacyAssemble(c.input as LegacyArgs);
      const actual = assembleChatContext(c.input);
      expect(actual.systemPrompt).toBe(expected.systemPrompt);
      expect(actual.routingSignal).toBe(expected.routingSignal);
      expect(actual.cablesIntentActive).toBe(expected.cablesIntentActive);
    });
  }

  it("cross-gate flag is surgical (documented v3.9.2 semantics, primitive truth table)", () => {
    // Load-words-only query: hasCablesIntent=true, NO explicit cable noun →
    // the cross-gate (refsRouteActive=true) must SUPPRESS the cables load.
    const loadWordsOnly = "أريد دراسة حماية DPS-01 السعودية لمشروع فيه محركات وإنارة وتوزيع أحمال";
    expect(hasCablesIntent(loadWordsOnly)).toBe(true);
    expect(cablesBlockLoads(loadWordsOnly, false)).toBe(true);
    expect(cablesBlockLoads(loadWordsOnly, true)).toBe(false);
    // A refs-route question with NO cables intent at all: the gate is a no-op
    // on the load decision (nothing was loading anyway).
    expect(hasCablesIntent(REFS_AR)).toBe(false);
    expect(cablesBlockLoads(REFS_AR, false)).toBe(false);
    expect(cablesBlockLoads(REFS_AR, true)).toBe(false);
  });

  it("cross-gate vs ungated assemblies: equal for refs-only and explicit-cable-noun queries", () => {
    // Pure refs question — cables block is empty on BOTH sides → same prompt.
    const refsOnly: AssembleChatContextInput = { messages: [{ role: "user", content: REFS_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, catalogMode: "full" };
    expect(assembleChatContext({ ...refsOnly, cablesCrossGate: true }).systemPrompt).toBe(assembleChatContext({ ...refsOnly }).systemPrompt);
    // Mixed question that DOES name an explicit cable noun — the gate must NOT
    // suppress the cables block (explicit noun overrides refs-route ownership).
    const mixed: AssembleChatContextInput = { messages: [{ role: "user", content: CABLES_AR }], language: "ar", mode: "thinking", catalog: CATALOG_FIXTURE, catalogMode: "full" };
    const mixedGated = assembleChatContext({ ...mixed, cablesCrossGate: true });
    const mixedUngated = assembleChatContext({ ...mixed });
    expect(hasCablesIntent(CABLES_AR)).toBe(true);
    expect(cablesBlockLoads(CABLES_AR, true)).toBe(true);
    expect(mixedGated.systemPrompt).toBe(mixedUngated.systemPrompt);
    expect(mixedGated.systemPrompt.length).toBeGreaterThan(0);
  });
});

// ─── Citation-composition parity ─────────────────────────────────────────────
const REPLIES = {
  academicAnswer: "الحل: نطبق طريقة العقد الفرعي...\n[Saadat, الفصل الرابع — المسألة 3]",
  cablesAnswer: "التغذية تتم بكابل NYY 4×25 مم² وفق الجدول...\n[Elsewedy — Catalogue p.14] [EgyCode 4-2-3]",
  refsAnswer: "حسب المواصفة السعودية DPS-01 يجب...\n[DPS-01 §6.2] [ABB Tmax — Technical Catalogue p.32]",
  etapBareEn: "To run an arc flash study in ETAP, switch to the Arc Flash mode from the Mode Toolbar, configure the Study Case, and click Run Arc Flash.",
  bareAnswer: "جواب بدون أي استشهادات إطلاقاً.",
};

function legacyEnforce(reply: string, opts: { signal: string; lang: "ar" | "en"; mode: ChatbotMode; cablesIntentActive: boolean; messages?: Array<{ role: string; content: unknown }>; appendOnly?: boolean }): string {
  const etapActive = (opts.messages
    ? resolveEtapQueryFromMessages(opts.messages)
    : resolveEtapQueryFromMessages([{ role: "user", content: opts.signal }])
  ).length > 0;

  let out = reply;
  if (legacyAllowSaadat(opts.signal, etapActive)) {
    out = enforcePinnedCitation(out, opts.signal, opts.lang, opts.mode, opts.appendOnly ? { appendOnly: true } : undefined);
  }
  if (legacyAllowCables(opts.signal, etapActive)) {
    out = enforceCablesCitations(out, opts.signal, opts.lang, opts.mode);
  }
  if (legacyAllowRefs(opts.signal, etapActive)) {
    out = enforceRefsCitations(out, opts.signal, opts.lang, opts.mode, { cablesIntentActive: opts.cablesIntentActive });
  }
  if (etapActive) {
    out = enforceEtapCitations(out, opts.signal, opts.lang, opts.mode, { messages: opts.messages });
  }
  return out;
}

describe("enforceAllCitations — composition parity with the historical order", () => {
  const enforcementCases = [
    { name: "academic ar thinking (finishSaadatCitation shape)", reply: REPLIES.academicAnswer, signal: ACADEMIC_AR, lang: "ar" as const, mode: "thinking" as const, appendOnly: false },
    { name: "cables ar thinking", reply: REPLIES.cablesAnswer, signal: CABLES_AR, lang: "ar" as const, mode: "thinking" as const, appendOnly: false },
    { name: "refs ar instant", reply: REPLIES.refsAnswer, signal: REFS_AR, lang: "ar" as const, mode: "instant" as const, appendOnly: false },
    { name: "software en thinking (short)", reply: REPLIES.bareAnswer, signal: SOFTWARE_EN, lang: "en" as const, mode: "thinking" as const, appendOnly: false },
    { name: "etap en thinking (confidential zero-citation)", reply: REPLIES.etapBareEn, signal: SOFTWARE_EN, lang: "en" as const, mode: "thinking" as const, appendOnly: false },
    { name: "bare reply ar thinking (appendOnly stream seam)", reply: REPLIES.bareAnswer, signal: ACADEMIC_AR, lang: "ar" as const, mode: "thinking" as const, appendOnly: true },
    { name: "academic answer appendOnly (stream terminator)", reply: REPLIES.academicAnswer, signal: ACADEMIC_AR, lang: "ar" as const, mode: "thinking" as const, appendOnly: true },
  ];

  for (const c of enforcementCases) {
    it(`${c.name} → identical enforced reply`, () => {
      const etapActive = resolveEtapQueryFromMessages([{ role: "user", content: c.signal }]).length > 0;
      const cablesIntentActive = legacyAllowCables(c.signal, etapActive) && hasCablesIntent(c.signal);
      const expected = legacyEnforce(c.reply, { signal: c.signal, lang: c.lang, mode: c.mode, cablesIntentActive, appendOnly: c.appendOnly });
      const actual = enforceAllCitations(c.reply, { signal: c.signal, lang: c.lang, mode: c.mode, cablesIntentActive, appendOnly: c.appendOnly || undefined });
      expect(actual).toBe(expected);
      if (c.reply === REPLIES.etapBareEn) {
        expect(actual).not.toContain("ETAP 21 User Guide");
      }
    });
  }
});
