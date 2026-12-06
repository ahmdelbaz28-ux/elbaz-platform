/**
 * chatbot-context.ts — THE chat-context assembly module (deep module).
 *
 * A DEEP interface over the prompt-assembly recipe that used to be
 * hand-copied across five call sites (chatbot.ts buildCascadePrompt,
 * chatbot-stream.ts pickWorkingModel / vision pass-2 / BYOK lane / dynamic
 * router lane) and the citation composition that was duplicated across two
 * enforcement sites (chatbot.ts finishSaadatCitation, chatbot-router.ts
 * stream terminator). One concept — "assemble the grounded chat context" —
 * now lives behind two functions:
 *
 *   assembleChatContext(input) → { systemPrompt, routingSignal, cablesIntentActive }
 *   enforceAllCitations(reply, opts) → string
 *
 * Callers no longer know the layer order (routing signal → etap → saadat →
 * cables → refs → getSystemPrompt) or the enforcement order (pinned → cables
 * → refs → etap); adding a future knowledge layer edits THIS file once instead
 * of five assembly sites plus a new positional argument slot. A lane-parity
 * test (chatbot-context.parity.test.ts) keeps every lane byte-identical to
 * the historical recipe.
 *
 * No import cycles: this module imports skillnet/etap/saadat/cables/refs/
 * prompts/screen; none of them import it back. The messages parameter uses
 * the same structural type as extractRoutingSignal (never ChatApiMessage,
 * which would drag chatbot.ts into the graph).
 */

import { buildCablesContextBlock, enforceCablesCitations, hasCablesIntent } from "./chatbot-cables.js";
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

/** Resolved reply language — the KB builders' shared narrow type. */
type ChatContextLang = "ar" | "en";

/** Explicit non-ETAP triggers allowed to co-load alongside ETAP when requested. */
const EXPLICIT_SAADAT_KEYWORDS = [
  "saadat",
  "سعدت",
  "سعادت",
  "solution manual",
  "solutionmanual",
  "دليل الحلول",
  "مسال",
  "تمرين",
  "exercise",
  "economic dispatch",
  "lagrange",
  "swing equation",
] as const;
const EXPLICIT_SAADAT_PATTERN_RE = /\bproblem\s+\d|[yz]-?bus|\babcd\b/;
const EXPLICIT_CABLES_WITH_ETAP_RE = /elsewedy|السويدي|سويدي|كود مصري|الكود المصري|egyptian code|الدليل الارشادي/;

function allowSaadatWithEtap(signal: string, etapActive: boolean): boolean {
  if (!etapActive) return true;
  const norm = normalizeEtapText(signal);
  return EXPLICIT_SAADAT_KEYWORDS.some((kw) => norm.includes(kw)) || EXPLICIT_SAADAT_PATTERN_RE.test(norm);
}

function allowCablesWithEtap(signal: string, etapActive: boolean): boolean {
  if (!etapActive) return true;
  return EXPLICIT_CABLES_WITH_ETAP_RE.test(normalizeEtapText(signal));
}

function allowRefsWithEtap(signal: string, etapActive: boolean): boolean {
  if (!etapActive) return true;
  return hasExplicitExternalRef(signal);
}

export interface AssembleChatContextInput {
  /** Conversation so far — the LAST user message is the routing signal. */
  readonly messages: Array<{ role: string; content: unknown }>;
  /** Raw request language — normalized internally (non-"ar" → "en"). */
  readonly language?: string;
  readonly mode?: ChatbotMode;
  /** Real course-catalog text (course-catalog.ts) — the catalog block source. */
  readonly catalog?: string;
  /** Image attached — arms the screen-teacher / image-analysis block. */
  readonly vision?: boolean;
  /** Rolling summary of the user's older conversations (chat-history.ts). */
  readonly historySummary?: string;
  /** Validated user-screen snapshot (chatbot-screen.ts). */
  readonly screen?: ParsedScreenContext;
  /** Last user image is a frame of the user's real screen. */
  readonly screenCapture?: boolean;
  /** Force the full technical floor even when the router scores low
   *  (vision pass-2: an image WAS attached). */
  readonly routingFloor?: boolean;
  /** Catalog block style (full | lite) — see getSystemPrompt. */
  readonly catalogMode?: "full" | "lite";
  /**
   * ✅ v3.9.2 OWNER DISCIPLINE cross-gate (legacy text-cascade lane ONLY):
   * when the refs routes own the question, the cables block stays EMPTY
   * unless the query names an explicit cable noun. The four stream lanes
   * keep the historical ungated cables build (parity with production).
   */
  readonly cablesCrossGate?: boolean;
}

export interface AssembledChatContext {
  readonly systemPrompt: string;
  /** The extracted routing signal — callers also need it for enforcement. */
  readonly routingSignal: string;
  /** Whether the cables layer is active — the citation enforcer's flag. */
  readonly cablesIntentActive: boolean;
}

/**
 * The ONE prompt-assembly recipe: routing signal → intent-gated knowledge
 * layer blocks (etap / saadat / cables / refs) → getSystemPrompt. Pure: same
 * input always yields the same context (the KB builders are deterministic).
 */
export function assembleChatContext(input: AssembleChatContextInput): AssembledChatContext {
  // ✅ SKILLNET ROUTING (v3.5.0): the latest user message is the routing
  // signal — the skill router injects only the relevant domain cores/packs.
  const routingSignal = extractRoutingSignal(input.messages);
  const lang: ChatContextLang = input.language === "ar" ? "ar" : "en";
  const mode: ChatbotMode = input.mode === "instant" ? "instant" : "thinking";

  // ✅ ETAP 21 USER GUIDE LAYER (v3.10.0): ETAP-only strict grounding.
  // When active, suppresses unrelated non-ETAP KBs unless explicitly requested.
  const etapQuery = resolveEtapQueryFromMessages(input.messages);
  const etapActive = etapQuery.length > 0;
  const etapContext = etapActive
    ? buildEtapContextBlock(routingSignal, lang, mode, { messages: input.messages })
    : "";

  // ✅ SAADAT ACADEMIC CORE (v1.1.0): academic-intent-gated RAG block from
  // the Solutions-Manual knowledge base ("" for non-academic queries →
  // prompt unchanged).
  const saadatContext = allowSaadatWithEtap(routingSignal, etapActive)
    ? buildSaadatContextBlock(routingSignal, lang, mode)
    : "";

  // ✅ CABLES & EGYPTIAN-CODE EXPERT CORE (v1.0.0): cables-intent-gated block
  // from the Elsewedy-catalogue + Egyptian-Code knowledge bases ("" for
  // non-cables queries → prompt unchanged). The deterministic CALC-SHEET
  // rides inside it.
  const cablesIntentActive = allowCablesWithEtap(routingSignal, etapActive) && hasCablesIntent(routingSignal);
  let cablesContext = "";
  if (cablesIntentActive) {
    if (input.cablesCrossGate === true) {
      const refsRouteActive =
        allowRefsWithEtap(routingSignal, etapActive) &&
        hasRefsIntent(routingSignal) &&
        routeRefsQuery(routingSignal, cablesIntentActive).docs.length > 0;
      cablesContext = buildCablesContextBlock(routingSignal, lang, mode, { refsRouteActive });
    } else {
      cablesContext = buildCablesContextBlock(routingSignal, lang, mode);
    }
  }

  // ✅ TECHNICAL REFERENCES EXPERT CORE (v1.0.0): references-intent-gated
  // block from the Saudi DPS-01 / ABB / Schneider knowledge bases + the full
  // page-level index of all reference documents ("" for non-reference
  // queries → prompt unchanged).
  const refsContext = allowRefsWithEtap(routingSignal, etapActive)
    ? buildRefsContextBlock(routingSignal, lang, mode, { cablesIntentActive })
    : "";

  const systemPrompt = getSystemPrompt(
    input.language,
    mode,
    input.catalog,
    input.vision === true,
    input.historySummary,
    input.screen,
    input.screenCapture,
    routingSignal,
    input.routingFloor === true,
    input.catalogMode,
    saadatContext,
    cablesContext,
    refsContext,
    etapContext,
  );
  return { systemPrompt, routingSignal, cablesIntentActive };
}

export interface CitationEnforcementOpts {
  /** The routing signal the reply was generated for (assembled context). */
  readonly signal: string;
  readonly lang: ChatContextLang;
  readonly mode: ChatbotMode;
  /** Whether the cables layer was active for this request. */
  readonly cablesIntentActive: boolean;
  /** Optional conversation history (preserves multi-turn ETAP follow-ups). */
  readonly messages?: Array<{ role: string; content: unknown }>;
  /** Stream-seam mode: append the citation instead of mutating the body
   *  (the client-facing terminator must not rewrite already-streamed text). */
  readonly appendOnly?: boolean;
}

/**
 * The ONE deterministic citation-compliance composition (✅ v1.1.2, live E2E
 * finding): pinned Saadat citation → cables citations → refs citations →
 * ETAP 21 User Guide citations, in deterministic order. Every reply passes
 * through this before leaving the server.
 */
export function enforceAllCitations(reply: string, opts: CitationEnforcementOpts): string {
  const etapActive = (opts.messages
    ? resolveEtapQueryFromMessages(opts.messages)
    : resolveEtapQueryFromMessages([{ role: "user", content: opts.signal }])
  ).length > 0;

  let out = reply;
  if (allowSaadatWithEtap(opts.signal, etapActive)) {
    out = enforcePinnedCitation(
      out,
      opts.signal,
      opts.lang,
      opts.mode,
      opts.appendOnly === true ? { appendOnly: true } : undefined,
    );
  }
  if (allowCablesWithEtap(opts.signal, etapActive)) {
    out = enforceCablesCitations(out, opts.signal, opts.lang, opts.mode);
  }
  if (allowRefsWithEtap(opts.signal, etapActive)) {
    out = enforceRefsCitations(
      out,
      opts.signal,
      opts.lang,
      opts.mode,
      { cablesIntentActive: opts.cablesIntentActive },
    );
  }
  if (etapActive) {
    out = enforceEtapCitations(out, opts.signal, opts.lang, opts.mode, { messages: opts.messages });
  }
  return out;
}
