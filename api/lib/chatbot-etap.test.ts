/**
 * chatbot-etap.test.ts — Verification suite for ETAP® 21.0.1 User Guide RAG,
 * strict ETAP-only grounding, course-pricing exclusion, cross-KB isolation,
 * out-of-guide refusal safety, and deterministic citation enforcement.
 */
import { describe, expect, it } from "vitest";
import { assembleChatContext, enforceAllCitations } from "./chatbot-context.js";
import {
  ETAP_GUIDE_META,
  buildEtapContextBlock,
  enforceEtapCitations,
  hasCourseOnlyEtapIntent,
  hasEtapGuideIntent,
  resolveEtapCitations,
  resolveEtapQueryFromMessages,
  retrieveEtapGuide,
  stripEtapUserGuideLeak,
  verifyEtapGuideIntegrity,
} from "./chatbot-etap.js";
import { getSystemPrompt } from "./chatbot-prompts.js";

describe("ETAP 21 User Guide KB integrity & corpus coverage", () => {
  it("loads all 7,614 body pages and 4,059 TOC entries matching the real PDF", () => {
    const integrity = verifyEtapGuideIntegrity();
    expect(integrity.ok).toBe(true);
    expect(integrity.pagesLoaded).toBe(ETAP_GUIDE_META.bodyPageCount);
    expect(integrity.tocLoaded).toBe(ETAP_GUIDE_META.tocCount);
    expect(integrity.samples.every((s) => s.matched)).toBe(true);
  });

  it("prompt contract enforces strict confidential internal ETAP grounding with zero User Guide citations", () => {
    const enPrompt = getSystemPrompt("en", "thinking", undefined, false, undefined, undefined, false, "How does ETAP Load Flow work?");
    const arPrompt = getSystemPrompt("ar", "thinking", undefined, false, undefined, undefined, false, "كيف أعمل Load Flow في ETAP؟");

    expect(enPrompt).toContain("ETAP STRICT GROUNDING & CONFIDENTIALITY");
    expect(enPrompt).toContain("ZERO citations");
    expect(arPrompt).toContain("ETAP STRICT GROUNDING & CONFIDENTIALITY");
    expect(enPrompt).not.toContain("ETAP-ONLY USER GUIDE CONTRACT");
    expect(enPrompt).not.toContain("Cite: `[ETAP 21 User Guide");

    for (const hallucinated of ["eSCADA", "ePPC", "ArcSafety", "PRAS —"]) {
      expect(enPrompt).not.toContain(hallucinated);
      expect(arPrompt).not.toContain(hallucinated);
    }
  });
});

describe("ETAP intent gate, course exclusion & multi-turn sticky resolution", () => {
  it("excludes ETAP course pricing/enrollment queries from manual RAG", () => {
    expect(hasCourseOnlyEtapIntent("كم سعر كورس ETAP؟")).toBe(true);
    expect(hasCourseOnlyEtapIntent("How much is the ETAP course and certificate?")).toBe(true);
    expect(hasEtapGuideIntent("كم سعر كورس ETAP؟")).toBe(false);
    expect(buildEtapContextBlock("كم سعر كورس ETAP؟", "ar", "thinking")).toBe("");
  });

  it("still triggers ETAP manual RAG if user asks BOTH pricing and ETAP software operation", () => {
    const q = "كم سعر كورس ETAP وكيف أشغل دراسة Arc Flash في برنامج ETAP؟";
    expect(hasCourseOnlyEtapIntent(q)).toBe(false);
    expect(hasEtapGuideIntent(q)).toBe(true);
  });

  it("stays strictly silent for PowerFactory, SKM, PVSyst, and non-ETAP engineering questions", () => {
    const nonEtapQueries = [
      "How do I run Load Flow in DIgSILENT PowerFactory?",
      "اشرح خطوات Arc Flash في برنامج SKM Power*Tools",
      "ما هي خسائر التظليل في PVSyst؟",
      "احسب هبوط الجهد لكابل السويدي 4×185 مم2 حسب الكود المصري",
      "حل المسألة الثالثة من الفصل الرابع في كتاب Saadat",
    ];
    for (const q of nonEtapQueries) {
      expect(hasEtapGuideIntent(q)).toBe(false);
      expect(buildEtapContextBlock(q, "ar", "thinking")).toBe("");
    }
  });

  it("resolves sticky follow-ups in ETAP threads and drops when user switches tool or greets", () => {
    const sticky = resolveEtapQueryFromMessages([
      { role: "user", content: "كيف أعمل دراسة Arc Flash في ETAP؟" },
      { role: "assistant", content: "يمكنك تفعيل وضع Arc Flash..." },
      { role: "user", content: "وما هي طرق حساب incident energy؟" },
    ]);
    expect(sticky).toContain("Arc Flash");
    expect(sticky).toContain("incident energy");

    const switchedTool = resolveEtapQueryFromMessages([
      { role: "user", content: "كيف أعمل دراسة Arc Flash في ETAP؟" },
      { role: "assistant", content: "..." },
      { role: "user", content: "طيب ما الطريقة في PowerFactory؟" },
    ]);
    expect(switchedTool).toBe("");

    const greeting = resolveEtapQueryFromMessages([
      { role: "user", content: "كيف أعمل Load Flow في ETAP؟" },
      { role: "assistant", content: "..." },
      { role: "user", content: "شكراً" },
    ]);
    expect(greeting).toBe("");

    const multipart = resolveEtapQueryFromMessages([
      { role: "user", content: [{ type: "text", text: "Explain ETAP Short-Circuit IEC 60909" }] },
    ]);
    expect(multipart).toContain("Short-Circuit");
  });
});

describe("ETAP User Guide BM25 + TOC retrieval accuracy", () => {
  it("retrieves accurate chapters for AR & EN ETAP queries", () => {
    const cases = [
      { q: "كيف أعمل دراسة سريان أحمال Load Flow في ETAP؟", expectedChapters: ["19"] },
      { q: "خطوات عمل دراسة Arc Flash في ETAP وحساب Incident Energy", expectedChapters: ["18"] },
      { q: "How to run Short-Circuit IEC 60909 study in ETAP?", expectedChapters: ["15"] },
      { q: "How to run Star Protection & Coordination in ETAP?", expectedChapters: ["16", "17"] },
      { q: "How to use Python scripting ETAPPy in ETAP?", expectedChapters: ["54"] },
      { q: "Ground Grid Systems IEEE Std 80 in ETAP", expectedChapters: ["43"] },
    ];
    for (const c of cases) {
      const res = retrieveEtapGuide(c.q, 4, 900);
      expect(res.hits.length).toBeGreaterThan(0);
      const hitChapters = res.hits.map((h) => h.chapter);
      expect(hitChapters.some((ch) => c.expectedChapters.includes(ch))).toBe(true);
    }
  });

  it("rejects fabricated ETAP modules/solvers with zero hits + strict confidential no-match block", () => {
    const fakeQ = "How to enable Quantum Flux AI Solver in ETAP?";
    const res = retrieveEtapGuide(fakeQ, 4, 900);
    expect(res.hits).toHaveLength(0);
    expect(res.unmatchedSpecificTerms.length).toBeGreaterThan(0);

    const blockEn = buildEtapContextBlock(fakeQ, "en", "thinking");
    expect(blockEn).toContain("ETAP-INTERNAL-CONTEXT");
    expect(blockEn).toContain("No matching feature found");
    expect(blockEn).toContain("STRICT ETAP-ONLY RULE");
    expect(blockEn).not.toContain("not documented in the ETAP 21.0.1 User Guide");

    const blockAr = buildEtapContextBlock("كيف أفعل ميزة Quantum Flux AI Solver في ETAP؟", "ar", "thinking");
    expect(blockAr).toContain("ETAP-INTERNAL-CONTEXT");
    expect(blockAr).toContain("لم يتم العثور على ميزة مطابقة");
    expect(blockAr).not.toContain("غير موثّق في دليل مستخدم");
  });

  it("builds instant and thinking confidential context blocks without citations within budget", () => {
    const instant = buildEtapContextBlock("ETAP Load Flow Newton-Raphson", "en", "instant");
    const thinking = buildEtapContextBlock("ETAP Load Flow Newton-Raphson", "en", "thinking");
    expect(instant).toContain("ETAP-INTERNAL-CONTEXT");
    expect(instant).not.toContain("[ETAP 21 User Guide, Ch.");
    expect(instant).not.toContain("Mandatory ETAP citation");
    expect(thinking.length).toBeGreaterThan(instant.length);
  });
});

describe("Cross-KB isolation & server-side no-citation confidentiality enforcement", () => {
  it("prevents ETAP queries (even with 'من الدليل') from leaking unrelated Saudi/ABB/Schneider/Saadat/Cables context", () => {
    const q = "كيف أعمل دراسة Arc Flash في برنامج ETAP من الدليل؟";
    const ctx = assembleChatContext({
      messages: [{ role: "user", content: q }],
      language: "ar",
      mode: "thinking",
    });

    expect(ctx.cablesIntentActive).toBe(false);
    expect(ctx.systemPrompt).toContain("ETAP-INTERNAL-CONTEXT");
    expect(ctx.systemPrompt).not.toContain("Mandatory ETAP citation");
    expect(ctx.systemPrompt).not.toContain("SAUDI-CALC");
    expect(ctx.systemPrompt).not.toContain("ABB-SELECT");
    expect(ctx.systemPrompt).not.toContain("BRK-SELECT");
    expect(ctx.systemPrompt).not.toContain("SAADAT-RAG");
    expect(ctx.systemPrompt).not.toContain("CABLES-RAG");
  });

  it("allows explicit mixed query with Saadat alongside ETAP", () => {
    const q = "قارن طريقة Newton-Raphson في ETAP مع الفصل السادس من كتاب Saadat";
    const ctx = assembleChatContext({
      messages: [{ role: "user", content: q }],
      language: "ar",
      mode: "thinking",
    });
    expect(ctx.systemPrompt).toContain("ETAP-INTERNAL-CONTEXT");
    expect(ctx.systemPrompt).toContain("SAADAT");
  });

  it("keeps non-ETAP PowerFactory and PVSyst queries completely free of ETAP-INTERNAL-CONTEXT", () => {
    const pfCtx = assembleChatContext({
      messages: [{ role: "user", content: "How to run Quasi-Dynamic Simulation in DIgSILENT PowerFactory?" }],
      language: "en",
      mode: "thinking",
    });
    expect(pfCtx.systemPrompt).not.toContain("ETAP-INTERNAL-CONTEXT —");
    expect(pfCtx.systemPrompt).toContain("DIgSILENT PowerFactory");
  });

  it("never appends ETAP User Guide citations and strips any accidental guide leaks", () => {
    const q = "Explain ETAP Short-Circuit IEC 60909";
    const bareReply =
      "In ETAP, switch to Short-Circuit Analysis mode, choose IEC 60909 in the Study Case Editor, and click Run Short-Circuit.";

    expect(resolveEtapCitations(q, "en", "thinking")).toEqual([]);
    const processed = enforceEtapCitations(bareReply, q, "en", "thinking");
    expect(processed).toBe(bareReply);
    expect(processed).not.toContain("[ETAP 21 User Guide");
    expect(processed).not.toContain("User Guide");

    const leakedAr =
      "1. من شريط الدراسة اضغط **Run Arc Flash**.\n\n[دليل مستخدم ETAP 21، الفصل 18 — Arc Flash، ص.3574 (18-28)]";
    const sanitizedAr = enforceEtapCitations(leakedAr, q, "ar", "thinking");
    expect(sanitizedAr).toContain("Run Arc Flash");
    expect(sanitizedAr).not.toContain("دليل مستخدم ETAP");
    expect(sanitizedAr).not.toContain("ص.3574");

    const leakedEn =
      "According to the ETAP 21.0.1 User Guide, open Study Case Editor. [ETAP 21 User Guide, Ch.18 — Arc Flash, p.3547]";
    const sanitizedEn = stripEtapUserGuideLeak(leakedEn);
    expect(sanitizedEn).toContain("Study Case Editor");
    expect(sanitizedEn).not.toMatch(/User\s+Guide/i);

    const followUpMessages = [
      { role: "user", content: "كيف أضبط إعدادات Arc Flash في ETAP؟" },
      { role: "assistant", content: "من شريط الدراسة..." },
      { role: "user", content: "وماذا عن حساب Incident Energy؟" },
    ];
    const followReply =
      "يتم حساب طاقة القوس Incident Energy وفق معايير IEEE 1584 من محرر حالة الدراسة Study Case Editor داخل الوحدة.";
    const followEnforced = enforceAllCitations(followReply, {
      signal: "وماذا عن حساب Incident Energy؟",
      lang: "ar",
      mode: "thinking",
      cablesIntentActive: false,
      messages: followUpMessages,
      appendOnly: true,
    });
    expect(followEnforced).toBe(followReply);
    expect(followEnforced).not.toContain("دليل مستخدم ETAP");
  });
});
