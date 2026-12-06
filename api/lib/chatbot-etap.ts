/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  ELBAZ BOT — ETAP 21 USER GUIDE GROUNDING ENGINE  (v1.0.0)
 *  Strict, zero-hallucination RAG over the official ETAP® 21.0.1 User Guide
 *  (7,632 pages · 61 chapters & appendices · 4,059 indexed TOC sections).
 * ───────────────────────────────────────────────────────────────────────────
 *  Owner directive (2026-12-06):
 *   Whenever the assistant is asked about ETAP software (menus, toolbars,
 *   buttons, editors, tabs, study methods, defaults, reports, capabilities,
 *   workflows, or settings), it MUST NOT answer randomly or from generic
 *   memory — it MUST answer strictly from the ETAP 21 User Guide catalog
 *   retrieved here, cite the exact Chapter & Page, and refuse/flag honestly
 *   when a requested ETAP detail is not documented in the retrieved excerpts.
 *   This strict grounding is scoped ONLY to ETAP software questions; other
 *   tools (PowerFactory, SKM, PVSyst) and other KBs (Saadat, Cables, Saudi
 *   DPS-01, ABB, Schneider, Gilany) remain untouched.
 *
 *  ARCHITECTURE (cycle-safe leaf module — imports Node fs/path/url only):
 *    chatbot-context.ts → chatbot-etap.ts → api/lib/data/etap-guide-*.ndjson
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type EtapLang = "ar" | "en";
export type EtapMode = "thinking" | "instant";

export interface EtapGuidePage {
  p: number;
  gp: string;
  ch: string;
  ct: string;
  sec: string;
  sub?: string[];
  t: string;
}

export interface EtapTocEntry {
  k: "ch" | "sec" | "sub";
  ch: string;
  chTitle: string;
  p: number;
  title: string;
}

export interface EtapGuideHit {
  pdfPage: number;
  guidePage: string;
  chapter: string;
  chapterTitle: string;
  section: string;
  score: number;
  excerpt: string;
  citation: string;
  citationEn: string;
}

export interface EtapTocHit {
  kind: "ch" | "sec" | "sub";
  chapter: string;
  chapterTitle: string;
  pdfPage: number;
  title: string;
  score: number;
}

export interface EtapRetrievalResult {
  hits: EtapGuideHit[];
  tocHits: EtapTocHit[];
  expandedQuery: string;
  unmatchedSpecificTerms: string[];
}

// ─── Local Arabic/English normalizer (cycle-safe) ───────────────────────────

export function normalizeEtapText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u0660-\u0669]/g, (d) => String.fromCodePoint((d.codePointAt(0) ?? 0x0660) - 0x0660 + 0x30))
    .replace(/[\u06F0-\u06F9]/g, (d) => String.fromCodePoint((d.codePointAt(0) ?? 0x06F0) - 0x06F0 + 0x30))
    .replaceAll("\u066B", ".")
    .replaceAll("\u066C", "")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replaceAll("\u0649", "\u064A")
    .replaceAll("\u0629", "\u0647")
    .replaceAll("\u0624", "\u0648")
    .replaceAll("\u0626", "\u064A")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── Intent gate (ETAP-only, avoids course-price false positives) ───────────

const ETAP_EXPLICIT_TERMS = [
  "ايتاب",
  "اي تاب",
  "starz",
  "etrax",
  "arcfault",
  "datahub",
  "etappy",
  "study case editor",
] as const;
const ETAP_EXPLICIT_PATTERNS = [
  /\betap\b/,
  /اي\s?تاب/,
  /user guide.*etap/,
  /(?:دليل|كتالوج).*ايتاب/,
] as const;

const OTHER_SOFTWARE_WORDS = [
  "power factory",
  "powerfactory",
  "digsilent",
  "pvsyst",
  "matlab",
  "simulink",
  "power tools",
  "باور فاكتوري",
  "دي جي سايلنت",
  "اس كي ام",
  "بي في سيست",
] as const;
const OTHER_SOFTWARE_PATTERNS = [
  /\bskm\b/,
  /power\s?\*?\s?tools/,
  /باور\s?فاكتوري|دي\s?جي\s?سايلنت/,
  /اس\s?كي\s?ام|بي\s?في\s?سيست/,
] as const;

const OTHER_KB_WORDS = [
  "saadat",
  "elsewedy",
  "schneider",
  "egyptian code",
  "سعدت",
  "سعادت",
  "السويدي",
  "شنايدر",
  "جيلاني",
  "الكود السعودي",
  "الكود المصري",
  "الدليل الارشادي",
] as const;
const OTHER_KB_PATTERNS = [/\b(?:abb|saudi|gilany|dps-?01)\b/, /الكود\s+(?:السعودي|المصري)/] as const;

const COURSE_PRICING_TERMS = [
  "كم سعر",
  "بكام",
  "سعر كورس",
  "سعر دوره",
  "اسعار الكورسات",
  "مصاريف",
  "اشتراك",
  "تسجيل",
  "شهاده",
  "خصم",
  "كوبون",
  "مدفوع",
  "مجاني",
  "كام ساعه",
  "مده الكورس",
  "how much",
  "course price",
  "pricing",
  "enroll",
  "certificate",
  "discount",
  "duration",
  "hours",
] as const;

const ETAP_USAGE_LITERALS = [
  "arcfault",
  "starz",
  "transient",
  "harmonic",
  "underground",
  "raceway",
  "contingency",
  "switching",
  "python",
  "datax",
  "datahub",
  "gis",
  "etrax",
  "editor",
  "toolbar",
  "menu",
  "tab",
  "button",
  "option",
  "library",
  "report",
  "odbc",
  "setup",
  "install",
  "license",
  "capabilit",
  "overview",
  "what is etap",
  "used for",
  "how to",
  "steps",
  "guide",
  "manual",
  "تدفق",
  "قصر",
  "اعطال",
  "قوس",
  "وميض",
  "تنسيق",
  "حمايه",
  "حماية",
  "ريليه",
  "محرك",
  "استقرار",
  "توافقيات",
  "تاريض",
  "بطاريه",
  "كابل",
  "محول",
  "مكثف",
  "مخطط",
  "واجهه",
  "شريط",
  "قائمه",
  "تبويب",
  "زر",
  "نافذه",
  "مكتبه",
  "تقرير",
  "بايثون",
  "استخدام",
  "فائده",
  "فايده",
  "مميزات",
  "امكانيات",
  "قدرات",
  "شرح",
  "خطوات",
  "ازاي",
  "كيف",
  "طريقه",
  "تثبيت",
  "تنصيب",
  "اعداد",
  "ضبط",
  "ادخال",
  "دراسه",
  "حساب",
] as const;
const ETAP_USAGE_FLEX_PATTERNS = [
  /load flow|short[\s-]?circuit|arc[\s-]?flash|star\s?view|star\s?mode/,
  /motor\s?(?:accel|start)|ground\s?grid|battery\s?siz/,
  /cable\s?(?:ampac|pull)|panel\s?system|one[\s-]?line|study\s?case/,
] as const;

function matchesTermsOrPatterns(
  norm: string,
  terms: ReadonlyArray<string>,
  patterns: ReadonlyArray<RegExp>,
): boolean {
  return terms.some((t) => norm.includes(t)) || patterns.some((re) => re.test(norm));
}

function hasEtapExplicitTerm(norm: string): boolean {
  return matchesTermsOrPatterns(norm, ETAP_EXPLICIT_TERMS, ETAP_EXPLICIT_PATTERNS);
}

function hasOtherSoftwareTerm(norm: string): boolean {
  return matchesTermsOrPatterns(norm, OTHER_SOFTWARE_WORDS, OTHER_SOFTWARE_PATTERNS);
}

function hasEtapUsageTerm(norm: string): boolean {
  return matchesTermsOrPatterns(norm, ETAP_USAGE_LITERALS, ETAP_USAGE_FLEX_PATTERNS);
}

/**
 * True when a user message asks specifically about ETAP course pricing/enrollment
 * without asking how ETAP software works. Prevents injecting 5k manual chars
 * on "كم سعر كورس ETAP؟".
 */
export function hasCourseOnlyEtapIntent(text: string): boolean {
  const n = normalizeEtapText(text);
  if (!hasEtapExplicitTerm(n)) return false;
  if (!COURSE_PRICING_TERMS.some((term) => n.includes(term))) return false;
  return !hasEtapUsageTerm(n);
}

/**
 * True when the text asks about ETAP software (features, menus, editors,
 * studies, steps, capabilities, setup, scripting, etc.).
 */
export function hasEtapGuideIntent(text: string): boolean {
  const n = normalizeEtapText(text);
  if (n.length < 2) return false;
  if (!hasEtapExplicitTerm(n)) return false;
  if (hasCourseOnlyEtapIntent(n)) return false;
  return true;
}

/**
 * True when the query explicitly invokes a non-ETAP reference source
 * (Saadat / Cables / Saudi DPS / ABB / Schneider / Gilany).
 */
export function hasExplicitExternalRef(text: string): boolean {
  return matchesTermsOrPatterns(normalizeEtapText(text), OTHER_KB_WORDS, OTHER_KB_PATTERNS);
}

function messagePlainText(m: { role?: unknown; content?: unknown } | undefined): string {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    const out: string[] = [];
    for (const part of m.content) {
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        out.push((part as { text: string }).text);
      }
    }
    return out.join("\n");
  }
  return "";
}

const FOLLOWUP_STOP_RE = /^(شكرا|تسلم|ممتاز|تمام|اهلا|مرحبا|السلام عليكم|thanks|thank you|ok|okay|hi|hello)[.!؟\s]*$/;

/**
 * Resolves the ETAP retrieval query from conversation history:
 *  - Latest user message explicitly mentions ETAP (and isn't course-pricing-only) → returns it directly.
 *  - Latest user message switches to PowerFactory/SKM/PVSyst/Saadat/Schneider/ABB/Saudi/Cables → returns "".
 *  - Latest user message is a short/follow-up turn right after an ETAP turn → returns `prevEtapTurn + "\n" + latest`.
 */
export function resolveEtapQueryFromMessages(
  messages: Array<{ role: string; content: unknown }> | null | undefined,
): string {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const userTexts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && userTexts.length < 4; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const t = messagePlainText(m).trim();
    if (t) userTexts.push(t);
  }
  if (userTexts.length === 0) return "";

  const latest = userTexts[0]!;
  if (hasEtapGuideIntent(latest)) return latest;

  const normLatest = normalizeEtapText(latest);
  if (
    hasCourseOnlyEtapIntent(normLatest) ||
    hasOtherSoftwareTerm(normLatest) ||
    hasExplicitExternalRef(normLatest) ||
    FOLLOWUP_STOP_RE.test(normLatest) ||
    normLatest.length < 3
  ) {
    return "";
  }

  for (let i = 1; i < Math.min(userTexts.length, 3); i++) {
    const prev = userTexts[i]!;
    if (hasEtapGuideIntent(prev)) {
      return `${prev}\n${latest}`;
    }
  }
  return "";
}

// ─── Data loading & lazy inverted BM25 index ────────────────────────────────

const SHARD_FILES = [
  "etap-guide-pages-1.ndjson",
  "etap-guide-pages-2.ndjson",
  "etap-guide-pages-3.ndjson",
  "etap-guide-pages-4.ndjson",
] as const;

const TOC_FILE = "etap-guide-toc.ndjson";

function resolveDataDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const localData = join(here, "data");
  if (existsSync(join(localData, TOC_FILE))) return localData;
  const cwdData = join(process.cwd(), "api", "lib", "data");
  if (existsSync(join(cwdData, TOC_FILE))) return cwdData;
  return localData;
}

const ETAP_STOPWORDS = new Set([
  // English general + ultra-common manual chrome
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "will", "can", "may", "must",
  "into", "onto", "when", "where", "which", "what", "who", "why", "how", "used", "use", "using", "based",
  "etap", "user", "guide", "chapter", "page", "pages", "section", "program", "software", "system", "following",
  "below", "above", "between", "through", "each", "other", "more", "most", "some", "any", "all", "only", "not",
  "does", "have", "has", "had", "been", "being", "than", "then", "also", "such", "there", "these", "those",
  "explain", "tell", "show", "give", "steps", "step", "help", "please", "want", "need", "make", "work",
  // Arabic conversational stopwords
  "في", "من", "علي", "الي", "عن", "مع", "هذا", "هذه", "ذلك", "تلك", "كل", "بعد", "قبل", "تحت", "فوق",
  "كم", "ما", "هو", "هي", "او", "يا", "هل", "كيف", "ازاي", "ايه", "ماذا", "لماذا", "لي", "لك", "له", "لها",
  "ان", "اذا", "كان", "يكون", "عايز", "اريد", "ممكن", "اشرح", "وضح", "قولي", "قل", "اعمل", "نعمل", "برنامج",
  "الايتاب", "ايتاب", "التاب", "دليل", "كتالوج", "مستخدم", "خطوه", "بخطوه", "خطوات", "طريقه", "عمل",
]);

/** Generic UI/question words that should NOT by themselves pass or fail a rare-term existence check. */
const GENERIC_UI_TERMS = new Set([
  "button", "tab", "tabs", "page", "pages", "dialog", "window", "menu", "menus", "toolbar", "editor",
  "option", "options", "setting", "settings", "feature", "features", "tool", "tools", "mode", "module",
  "study", "studies", "analysis", "calculation", "calculations", "report", "reports", "diagram",
  "enable", "disable", "open", "close", "create", "run", "start", "check", "find", "change", "set",
  "add", "configure", "install", "installation", "version", "operating", "requirement", "requirements",
  "method", "methods", "available", "data", "value", "values", "view", "manager", "simulation",
]);

function stemEnglishToken(t: string): string | null {
  if (t.length < 5 || !/^[a-z]+$/.test(t)) return null;
  if (t.endsWith("ies") && t.length > 5) return `${t.slice(0, -3)}y`;
  if (t.endsWith("ses") || t.endsWith("ches") || t.endsWith("shes") || t.endsWith("xes")) {
    return t.slice(0, -2);
  }
  if (t.endsWith("s") && !t.endsWith("ss") && !t.endsWith("us") && !t.endsWith("is")) {
    return t.slice(0, -1);
  }
  return null;
}

function addTermWithStem(
  tok: string,
  weight: number,
  counts: Map<string, number>,
  totalRef: { len: number },
): void {
  if (ETAP_STOPWORDS.has(tok)) return;
  counts.set(tok, (counts.get(tok) ?? 0) + weight);
  totalRef.len += weight;
  const stem = stemEnglishToken(tok);
  if (stem && !ETAP_STOPWORDS.has(stem)) {
    counts.set(stem, (counts.get(stem) ?? 0) + weight);
  }
}

function addSplitTokenParts(
  tok: string,
  weight: number,
  counts: Map<string, number>,
  totalRef: { len: number },
): void {
  if (!tok.includes("-") && !tok.includes(".")) return;
  for (const part of tok.split(/[.-]/)) {
    if (part.length < 2 || ETAP_STOPWORDS.has(part)) continue;
    counts.set(part, (counts.get(part) ?? 0) + weight);
    totalRef.len += weight;
  }
}

function tokenizeInto(text: string, weight: number, counts: Map<string, number>, totalRef: { len: number }): void {
  const normalized = normalizeEtapText(text);
  const raw = normalized.match(/[a-z0-9]+(?:[.-][a-z0-9]+)*/g) ?? [];
  for (const tok of raw) {
    if (tok.length < 2) continue;
    addTermWithStem(tok, weight, counts, totalRef);
    addSplitTokenParts(tok, weight, counts, totalRef);
  }
}

interface EtapIndex {
  pages: EtapGuidePage[];
  toc: EtapTocEntry[];
  tocMeta: { source: string; totalPdfPages: number; bodyStartPage: number; chapterCount: number; tocCount: number };
  pageByNum: Map<number, number>;
  docLens: Int32Array;
  avgLen: number;
  postings: Map<string, Int32Array>;
  tocTokens: string[][];
}

let INDEX_CACHE: EtapIndex | null = null;

function buildIndex(): EtapIndex {
  const dataDir = resolveDataDir();
  const tocLines = readFileSync(join(dataDir, TOC_FILE), "utf8").split("\n").filter(Boolean);
  const metaRow = JSON.parse(tocLines[0] ?? "{}") as {
    source?: string;
    totalPdfPages?: number;
    bodyStartPage?: number;
    chapterCount?: number;
    tocCount?: number;
  };
  const toc: EtapTocEntry[] = [];
  const tocTokens: string[][] = [];
  for (let i = 1; i < tocLines.length; i++) {
    const entry = JSON.parse(tocLines[i]!) as EtapTocEntry;
    toc.push(entry);
    const tc = new Map<string, number>();
    const ref = { len: 0 };
    tokenizeInto(`${entry.chTitle} ${entry.title}`, 1, tc, ref);
    tocTokens.push([...tc.keys()]);
  }

  const pages: EtapGuidePage[] = [];
  const pageByNum = new Map<number, number>();
  for (const shard of SHARD_FILES) {
    const lines = readFileSync(join(dataDir, shard), "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      const rec = JSON.parse(line) as EtapGuidePage;
      pageByNum.set(rec.p, pages.length);
      pages.push(rec);
    }
  }

  const docLens = new Int32Array(pages.length);
  const rawPostings = new Map<string, number[]>();
  let totalLen = 0;

  for (let docIdx = 0; docIdx < pages.length; docIdx++) {
    const pg = pages[docIdx]!;
    const counts = new Map<string, number>();
    const ref = { len: 0 };
    const headerText = `${pg.ct} ${pg.sec} ${pg.sub ? pg.sub.join(" ") : ""}`;
    tokenizeInto(headerText, 3, counts, ref);
    tokenizeInto(pg.t, 1, counts, ref);
    docLens[docIdx] = Math.max(1, ref.len);
    totalLen += docLens[docIdx]!;
    for (const [term, tf] of counts) {
      let arr = rawPostings.get(term);
      if (!arr) {
        arr = [];
        rawPostings.set(term, arr);
      }
      arr.push(docIdx, tf);
    }
  }

  const postings = new Map<string, Int32Array>();
  for (const [term, arr] of rawPostings) {
    postings.set(term, Int32Array.from(arr));
  }

  return {
    pages,
    toc,
    tocMeta: {
      source: metaRow.source ?? "ETAP 21.0.1 User Guide",
      totalPdfPages: metaRow.totalPdfPages ?? 7632,
      bodyStartPage: metaRow.bodyStartPage ?? 19,
      chapterCount: metaRow.chapterCount ?? 61,
      tocCount: metaRow.tocCount ?? toc.length,
    },
    pageByNum,
    docLens,
    avgLen: pages.length > 0 ? totalLen / pages.length : 1,
    postings,
    tocTokens,
  };
}

function getIndex(): EtapIndex {
  INDEX_CACHE ??= buildIndex();
  return INDEX_CACHE;
}

// ─── Bilingual Arabic → English ETAP Query Expansion & Chapter Affinity ─────

interface EtapQueryConcept {
  triggers: string[];
  english: string;
  primaryChapters: string[];
  secondaryChapters?: string[];
}

const ETAP_CONCEPTS: EtapQueryConcept[] = [
  {
    triggers: ["فايده", "فائده", "فوائد", "استخدام", "استخدامات", "مميزات", "امكانيات", "قدرات", "ما هو ايتاب", "ايه هو ايتاب", "نبذه", "نظره عامه", "وصف البرنامج", "بيعمل ايه", "capabilities", "what is etap", "used for", "overview"],
    english: "product description overview capabilities digital twin one-line",
    primaryChapters: ["1", "3"],
  },
  {
    triggers: ["تثبيت", "تنصيب", "تسطيب", "تفعيل", "رخصه", "ترخيص", "متطلبات التشغيل", "متطلبات التثبيت", "نظام التشغيل", "ويندوز", "setup", "install", "installation", "license", "operating system", "hardware"],
    english: "setup installation license system requirements windows",
    primaryChapters: ["2"],
    secondaryChapters: ["1"],
  },
  {
    triggers: ["تفضيلات", "اعدادات عامه", "preferences"],
    english: "options preferences",
    primaryChapters: ["4"],
  },
  {
    triggers: ["انشاء مشروع", "فتح مشروع", "قاعده بيانات", "مشاريع", "صلاحيات", "user access", "project", "database", "revision"],
    english: "project management database configuration revision",
    primaryChapters: ["5", "6"],
  },
  {
    triggers: ["طباعه", "تصدير تقرير", "crystal report", "printing", "plotting", "report manager"],
    english: "printing plotting report manager crystal",
    primaryChapters: ["7"],
  },
  {
    triggers: ["مكتبه", "مكتبات", "library", "libraries"],
    english: "engineering libraries library",
    primaryChapters: ["8"],
  },
  {
    triggers: ["مخطط خط واحد", "سينجل لاين", "رسم المخطط", "واجهه البرنامج", "شريط الادوات", "قائمه", "قوائم", "one-line", "one line", "menu bar", "toolbar", "gui"],
    english: "one-line diagram gui edit toolbar menu",
    primaryChapters: ["9", "10"],
    secondaryChapters: ["3"],
  },
  {
    triggers: ["تدفق الاحمال", "تدفق الحمل", "سريان الاحمال", "سريان القدره", "توزيع الاحمال", "لود فلو", "هبوط الجهد", "نيوتن رافسون", "جاوس", "load flow", "power flow", "newton", "decoupled"],
    english: "load flow newton-raphson fast-decoupled adaptive run",
    primaryChapters: ["19"],
    secondaryChapters: ["20", "35", "58"],
  },
  {
    triggers: ["غير متزن", "احمال غير متزنه", "unbalance", "unbalanced"],
    english: "unbalanced load flow",
    primaryChapters: ["20", "58"],
  },
  {
    triggers: ["قصر الداره", "قصر الدائره", "تيار القصر", "شورت سيركت", "حساب الاعطال", "اعطال", "قدره القطع", "short circuit", "short-circuit", "iec 60909", "ansi c37", "device duty"],
    english: "short-circuit fault ansi iec 60909 device duty",
    primaryChapters: ["15"],
    secondaryChapters: ["33"],
  },
  {
    triggers: ["تنسيق الحمايه", "تنسيق الوقايه", "الانتقائيه", "منحنيات", "ريليه", "ريلاي", "مرحل", "تتابع التشغيل", "ادخال عطل", "star view", "star mode", "starz", "tcc", "coordination", "selectivity", "sequence-of-operation", "fault insertion", "sequence viewer"],
    english: "star protection coordination selectivity tcc fault insertion sequence-of-operation starz relay",
    primaryChapters: ["16", "17", "55"],
  },
  {
    triggers: ["قوس كهربي", "وميض قوسي", "ارك فلاش", "اريك فلاش", "طاقه الحادث", "ملصق السلامه", "ملصقات", "arc flash", "incident energy", "ieee 1584"],
    english: "arc flash incident energy boundary ieee 1584",
    primaryChapters: ["18"],
    secondaryChapters: ["34", "56"],
  },
  {
    triggers: ["arcfault", "mv and hv arcfault"],
    english: "arcfault mv hv arc fault",
    primaryChapters: ["56"],
    secondaryChapters: ["18"],
  },
  {
    triggers: ["بدء المحركات", "بدء المحرك", "تسارع المحرك", "اقلاع المحرك", "تشغيل الموتور", "motor acceleration", "motor starting"],
    english: "motor acceleration starting static dynamic",
    primaryChapters: ["21"],
  },
  {
    triggers: ["استقراريه", "الاستقرار", "ترانزينت", "معادله التارجح", "نماذج ديناميكيه", "بدء المولد", "stability", "transient", "dynamic model", "udm", "generator start"],
    english: "transient stability dynamic models generator start-up voltage stability",
    primaryChapters: ["22", "23", "24", "25", "59"],
  },
  {
    triggers: ["توافقيات", "هارمونيكس", "تشوه توافقي", "مرشح", "harmonic", "thd"],
    english: "harmonic thd frequency scan filter",
    primaryChapters: ["27"],
  },
  {
    triggers: ["تدفق امثل", "توزيع امثل للمكثفات", "مكثف", "مكثفات", "optimal power flow", "optimal capacitor"],
    english: "optimal power flow capacitor placement",
    primaryChapters: ["28", "29"],
  },
  {
    triggers: ["موثوقيه", "اعتماديه", "طوارئ", "reliability", "contingency"],
    english: "reliability assessment contingency",
    primaryChapters: ["30", "51"],
  },
  {
    triggers: ["محول", "محولات", "تحجيم المحول", "مغير الجهد", "tap optimization", "tap changer", "mva sizing", "transformer"],
    english: "transformer 2-winding mva sizing tap",
    primaryChapters: ["11", "31", "32"],
  },
  {
    triggers: ["بطاريه", "بطاريات", "تحجيم البطاريه", "تفريغ البطاريه", "battery", "discharge", "dc load", "dc short", "dc arc"],
    english: "battery sizing discharge dc",
    primaryChapters: ["36"],
    secondaryChapters: ["14", "33", "34", "35"],
  },
  {
    triggers: ["تاريض", "شبكه الارضي", "جهد اللمس", "جهد الخطوه", "مقاومه التربه", "ground grid", "grounding", "earthing", "ieee 80"],
    english: "ground grid grounding touch step soil resistivity",
    primaryChapters: ["43", "44"],
  },
  {
    triggers: ["كابل", "كابلات", "سعه الكابل", "امبيراسيه", "تحجيم الكابل", "cable ampacity", "cable sizing", "ampacity"],
    english: "cable ampacity sizing",
    primaryChapters: ["45"],
    secondaryChapters: ["8", "11"],
  },
  {
    triggers: ["protective conductor", "shock protection", "سلك الوقايه", "حمايه الصدمه"],
    english: "protective conductor shock protection pe sizing",
    primaryChapters: ["46"],
  },
  {
    triggers: ["خندق", "مجرى", "سحب الكابل", "underground raceway", "cable pulling", "raceway"],
    english: "underground raceway cable pulling",
    primaryChapters: ["47", "48"],
  },
  {
    triggers: ["بايثون", "سكربت", "برمجه", "python", "scripting", "etappy"],
    english: "python scripting etappy",
    primaryChapters: ["54"],
    secondaryChapters: ["62"],
  },
  {
    triggers: ["datahub", "datax", "استيراد", "تصدير", "gis", "خرائط", "data exchange", "synchronization"],
    english: "data exchange datax synchronization gis datahub",
    primaryChapters: ["38", "41", "42", "62"],
  },
  {
    triggers: ["معايير", "كود الشبكه", "اختصارات", "مراجع", "standards", "grid code", "shortcut", "shortcuts"],
    english: "standards references grid code compliance keyboard shortcuts",
    primaryChapters: ["60", "A", "C"],
  },
  {
    triggers: ["انترلوك", "تتابعات", "مفاتيح", "لوحه توزيع", "بانل", "تحكم", "panel", "interlock", "switching", "csd"],
    english: "panel systems csd control diagram switching interlock sequence",
    primaryChapters: ["37", "39", "40", "49", "50"],
  },
];

const SHORT_LATIN_TRIGGER_RE = /^[a-z0-9-]{2,5}$/;

function triggerMatches(normQuery: string, trigger: string): boolean {
  const t = normalizeEtapText(trigger);
  if (SHORT_LATIN_TRIGGER_RE.test(t)) {
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(normQuery);
  }
  return normQuery.includes(t);
}

function expandEtapQuery(rawQuery: string): {
  expanded: string;
  primaryChapters: Set<string>;
  secondaryChapters: Set<string>;
  englishTerms: string[];
  matchedConceptCount: number;
} {
  const norm = normalizeEtapText(rawQuery);
  const extraParts: string[] = [];
  const primaryChapters = new Set<string>();
  const secondaryChapters = new Set<string>();
  let matchedConceptCount = 0;

  for (const c of ETAP_CONCEPTS) {
    if (c.triggers.some((tr) => triggerMatches(norm, tr))) {
      matchedConceptCount++;
      extraParts.push(c.english);
      for (const ch of c.primaryChapters) primaryChapters.add(ch);
      if (c.secondaryChapters) {
        for (const ch of c.secondaryChapters) secondaryChapters.add(ch);
      }
    }
  }
  const expanded = extraParts.length > 0 ? `${rawQuery} ${extraParts.join(" ")}` : rawQuery;
  const qCounts = new Map<string, number>();
  const ref = { len: 0 };
  tokenizeInto(expanded, 1, qCounts, ref);
  return { expanded, primaryChapters, secondaryChapters, englishTerms: [...qCounts.keys()], matchedConceptCount };
}

function extractRawQueryLatinTerms(rawQuery: string): string[] {
  const norm = normalizeEtapText(rawQuery);
  const raw = norm.match(/[a-z0-9]+(?:[.-][a-z0-9]+)*/g) ?? [];
  const out: string[] = [];
  for (const tok of raw) {
    if (tok.length < 3 || ETAP_STOPWORDS.has(tok)) continue;
    if (/^\d{1,2}$/.test(tok)) continue;
    out.push(tok);
  }
  return [...new Set(out)];
}

function extractMultiWordPhrases(text: string): string[] {
  const norm = normalizeEtapText(text);
  const words = (norm.match(/[a-z0-9-]+/g) ?? []).filter((w) => w.length >= 2 && !ETAP_STOPWORDS.has(w));
  const phrases: string[] = [];
  for (let i = 0; i + 1 < words.length; i++) {
    phrases.push(`${words[i]} ${words[i + 1]}`);
    if (i + 2 < words.length) {
      phrases.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    }
  }
  return [...new Set(phrases)];
}

// ─── Hybrid TOC + Inverted-BM25 Retrieval ───────────────────────────────────

const BM25_K1 = 1.4;
const BM25_B = 0.72;
const MIN_HIT_SCORE = 3.2;

function countTokenOverlap(tToks: string[], qSet: Set<string>): number {
  let overlap = 0;
  for (const t of tToks) {
    if (qSet.has(t)) overlap++;
  }
  return overlap;
}

function scoreSingleTocEntry(
  entry: EtapTocEntry,
  tToks: string[],
  qSet: Set<string>,
  primaryChapters: Set<string>,
  secondaryChapters: Set<string>,
  phrases: string[],
): EtapTocHit | null {
  const overlap = countTokenOverlap(tToks, qSet);
  if (overlap === 0) return null;

  let score = overlap * 2.5 + (overlap / Math.max(1, tToks.length)) * 3.0;
  if (primaryChapters.has(entry.ch)) score += 3.0;
  else if (secondaryChapters.has(entry.ch)) score += 1.0;
  if (entry.k === "ch" && primaryChapters.has(entry.ch)) score += 2.0;

  if (phrases.length > 0 && overlap >= 2) {
    const titleNorm = normalizeEtapText(entry.title);
    for (const ph of phrases) {
      if (titleNorm.includes(ph)) score += 5.0;
    }
  }
  if (score < 4.5) return null;
  return {
    kind: entry.k,
    chapter: entry.ch,
    chapterTitle: entry.chTitle,
    pdfPage: entry.p,
    title: entry.title,
    score: Math.round(score * 100) / 100,
  };
}

function scoreTocEntries(
  idx: EtapIndex,
  qTerms: string[],
  primaryChapters: Set<string>,
  secondaryChapters: Set<string>,
  phrases: string[],
): {
  tocHits: EtapTocHit[];
  pageBoosts: Map<number, number>;
} {
  const qSet = new Set(qTerms);
  const scored: EtapTocHit[] = [];
  for (let i = 0; i < idx.toc.length; i++) {
    const hit = scoreSingleTocEntry(
      idx.toc[i]!,
      idx.tocTokens[i]!,
      qSet,
      primaryChapters,
      secondaryChapters,
      phrases,
    );
    if (hit) scored.push(hit);
  }
  scored.sort((a, b) => b.score - a.score || a.pdfPage - b.pdfPage);
  const topToc = scored.slice(0, 6);
  const pageBoosts = new Map<number, number>();
  for (const t of topToc) {
    pageBoosts.set(t.pdfPage, Math.max(pageBoosts.get(t.pdfPage) ?? 0, Math.min(10, t.score * 0.9)));
    pageBoosts.set(t.pdfPage + 1, Math.max(pageBoosts.get(t.pdfPage + 1) ?? 0, Math.min(5, t.score * 0.45)));
  }
  return { tocHits: topToc, pageBoosts };
}

function excerptForEtapPage(page: EtapGuidePage, qTerms: string[], maxLen: number): string {
  const t = page.t.trim();
  if (!t) return `[${page.sec}]`;
  if (t.length <= maxLen + 40) return t;
  const headLen = Math.min(360, Math.floor(maxLen * 0.3));
  const windowLen = maxLen - headLen - 10;
  const lower = t.toLowerCase();
  const needles = qTerms.filter((q) => q.length >= 3);
  let bestStart = headLen;
  let bestCount = -1;
  const step = Math.max(40, Math.floor(windowLen / 4));
  for (let start = headLen; start + windowLen <= t.length; start += step) {
    const win = lower.slice(start, start + windowLen);
    let count = 0;
    for (const nd of needles) {
      let pos = win.indexOf(nd);
      while (pos !== -1) {
        count++;
        pos = win.indexOf(nd, pos + nd.length);
      }
    }
    if (count > bestCount) {
      bestCount = count;
      bestStart = start;
    }
  }
  if (bestCount <= 0) return `${t.slice(0, maxLen)} …`;
  const head = t.slice(0, headLen).trimEnd();
  const mid = t.slice(bestStart, bestStart + windowLen).trim();
  return `${head}\n… ${mid}${bestStart + windowLen < t.length ? " …" : ""}`;
}

export function formatEtapCitation(page: Pick<EtapGuidePage, "ch" | "ct" | "p" | "gp">, lang: EtapLang): string {
  const gpPart = page.gp ? ` (${page.gp})` : "";
  const isAppendix = /^[A-Z]$/i.test(page.ch);
  if (lang === "ar") {
    const chLabel = isAppendix ? `ملحق ${page.ch}` : `الفصل ${page.ch}`;
    return `[دليل مستخدم ETAP 21، ${chLabel} — ${page.ct}، ص.${page.p}${gpPart}]`;
  }
  const chLabel = isAppendix ? `Appendix ${page.ch}` : `Ch.${page.ch}`;
  return `[ETAP 21 User Guide, ${chLabel} — ${page.ct}, p.${page.p}${gpPart}]`;
}

function findUnmatchedDomainTerms(
  idx: EtapIndex,
  rawLatin: string[],
  matchedConceptCount: number,
): { unmatchedSpecificTerms: string[]; shouldRefuseEarly: boolean } {
  const specificDomainLatin = rawLatin.filter((t) => !GENERIC_UI_TERMS.has(t));
  const unmatchedSpecificTerms = specificDomainLatin.filter((t) => {
    if (idx.postings.has(t)) return false;
    const stem = stemEnglishToken(t);
    return !(stem && idx.postings.has(stem));
  });
  const allMissing =
    specificDomainLatin.length > 0 && unmatchedSpecificTerms.length === specificDomainLatin.length;
  const mostlyMissingWithoutConcept =
    specificDomainLatin.length > 0 &&
    matchedConceptCount === 0 &&
    unmatchedSpecificTerms.length >= Math.ceil(specificDomainLatin.length * 0.6);
  return {
    unmatchedSpecificTerms,
    shouldRefuseEarly: allMissing || mostlyMissingWithoutConcept,
  };
}

function accumulateBm25Scores(
  idx: EtapIndex,
  englishTerms: string[],
  rawSet: Set<string>,
  pageBoosts: Map<number, number>,
): Map<number, number> {
  const nDocs = idx.pages.length;
  const scores = new Map<number, number>();
  for (const qt of englishTerms) {
    const list = idx.postings.get(qt);
    if (!list) continue;
    const df = list.length / 2;
    const idf = Math.log(1 + (nDocs - df + 0.5) / (df + 0.5));
    const queryWeight = rawSet.has(qt) ? 1.5 : 1.0;
    for (let j = 0; j < list.length; j += 2) {
      const docIdx = list[j]!;
      const tf = list[j + 1]!;
      const dl = idx.docLens[docIdx]!;
      const bm =
        queryWeight *
        idf *
        ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / idx.avgLen)));
      scores.set(docIdx, (scores.get(docIdx) ?? 0) + bm);
    }
  }
  for (const [pdfPage, boost] of pageBoosts) {
    const docIdx = idx.pageByNum.get(pdfPage);
    if (docIdx !== undefined) {
      scores.set(docIdx, (scores.get(docIdx) ?? 0) + boost);
    }
  }
  return scores;
}

function refineCandidateScores(
  idx: EtapIndex,
  scores: Map<number, number>,
  primaryChapters: Set<string>,
  secondaryChapters: Set<string>,
  phrases: string[],
  rawLatin: string[],
): Array<{ docIdx: number; score: number }> {
  const preRanked: Array<{ docIdx: number; score: number }> = [];
  for (const [docIdx, baseScore] of scores) {
    const pg = idx.pages[docIdx]!;
    let s = baseScore;
    if (primaryChapters.has(pg.ch)) s += 6.0;
    else if (secondaryChapters.has(pg.ch)) s += 1.5;
    if (s >= MIN_HIT_SCORE) preRanked.push({ docIdx, score: s });
  }
  preRanked.sort((a, b) => b.score - a.score || a.docIdx - b.docIdx);

  const refined = preRanked.slice(0, 50).map(({ docIdx, score }) => {
    const pg = idx.pages[docIdx]!;
    let total = score;
    if (phrases.length > 0 || rawLatin.length > 0) {
      const hay = normalizeEtapText(`${pg.ct} ${pg.sec} ${pg.t}`);
      for (const ph of phrases) {
        if (hay.includes(ph)) total += 4.0;
      }
      for (const rt of rawLatin) {
        if (hay.includes(rt)) total += 2.5;
      }
    }
    return { docIdx, score: total };
  });
  refined.sort((a, b) => b.score - a.score || a.docIdx - b.docIdx);
  return refined;
}

/**
 * Hybrid TOC + inverted-BM25 retrieval over all 7,614 ETAP 21 User Guide pages.
 * Automatically rejects fabricated/out-of-guide specific terms so the model
 * never hallucinates answers from unrelated pages.
 */
export function retrieveEtapGuide(query: string, k = 3, maxExcerptLen = 1350): EtapRetrievalResult {
  if (k <= 0 || !query.trim()) {
    return { hits: [], tocHits: [], expandedQuery: query, unmatchedSpecificTerms: [] };
  }
  const idx = getIndex();
  const { expanded, primaryChapters, secondaryChapters, englishTerms, matchedConceptCount } = expandEtapQuery(query);
  if (englishTerms.length === 0) {
    return { hits: [], tocHits: [], expandedQuery: expanded, unmatchedSpecificTerms: [] };
  }

  const rawLatin = extractRawQueryLatinTerms(query);
  const { unmatchedSpecificTerms, shouldRefuseEarly } = findUnmatchedDomainTerms(
    idx,
    rawLatin,
    matchedConceptCount,
  );
  if (shouldRefuseEarly) {
    return { hits: [], tocHits: [], expandedQuery: expanded, unmatchedSpecificTerms };
  }

  const phrases = extractMultiWordPhrases(query);
  const { tocHits, pageBoosts } = scoreTocEntries(idx, englishTerms, primaryChapters, secondaryChapters, phrases);
  const scores = accumulateBm25Scores(idx, englishTerms, new Set(rawLatin), pageBoosts);
  const refined = refineCandidateScores(idx, scores, primaryChapters, secondaryChapters, phrases, rawLatin);

  if (matchedConceptCount === 0 && unmatchedSpecificTerms.length > 0 && (refined[0]?.score ?? 0) < 35) {
    return { hits: [], tocHits: [], expandedQuery: expanded, unmatchedSpecificTerms };
  }

  const hits: EtapGuideHit[] = refined.slice(0, k).map((r) => {
    const pg = idx.pages[r.docIdx]!;
    return {
      pdfPage: pg.p,
      guidePage: pg.gp,
      chapter: pg.ch,
      chapterTitle: pg.ct,
      section: pg.sec,
      score: Math.round(r.score * 100) / 100,
      excerpt: excerptForEtapPage(pg, englishTerms, maxExcerptLen),
      citation: formatEtapCitation(pg, "ar"),
      citationEn: formatEtapCitation(pg, "en"),
    };
  });

  return { hits, tocHits, expandedQuery: expanded, unmatchedSpecificTerms };
}

// ─── Dynamic RAG context block ──────────────────────────────────────────────

const THINKING_ETAP_BUDGET = 5200;
const INSTANT_ETAP_BUDGET = 1900;

const ETAP_RULES_AR =
  "قواعد ETAP الصارمة الداخلية (تُطبَّق حصراً على أسئلة برنامج ETAP):\n" +
  "- أجب عن برنامج ETAP **حصرياً** من المقاطع المرجعية الداخلية (ETAP-INTERNAL-CONTEXT) أعلاه — ممنوع تماماً الإجابة العشوائية أو الاعتماد على الذاكرة العامة في مسارات القوائم أو الأزرار أو التبويبات أو طرق الحساب أو القيم الافتراضية.\n" +
  "- انقل أسماء القوائم والأزرار والنوافذ والتبويبات والحقول بالإنجليزية حرفياً كما وردت في المقاطع بين **نجمتين**.\n" +
  "- ⛔ قاعدة سرية المرجع (إجبارية — ممنوع الكشف نهائياً): هذه المقاطع مرجع داخلي سري خاص بعملك فقط — يُمنع منعاً باتاً ذكر أو تسمية أو الاستشهاد بـ «دليل المستخدم» أو «دليل مستخدم ETAP» أو «ETAP User Guide» أو «ETAP-GUIDE-KB» أو «ETAP Help» أو أرقام الفصول أو أرقام الصفحات في ردك للمستخدم.\n" +
  "- إذا كان التفصيل المسؤول عنه غير موجود في المقاطع أعلاه، أجب مباشرة بأن هذه الميزة أو الإعداد غير متوفر أو غير متحقق منه في ETAP (دون الإشارة لأي دليل أو كتاب أو مصدر أو فصل أو صفحة)، واذكر فقط ما هو مؤكد في المقاطع مع سؤال المستخدم عن اسم الوحدة أو النافذة داخل ETAP.";

const ETAP_RULES_EN =
  "STRICT INTERNAL ETAP RULES (applies ONLY to ETAP questions):\n" +
  "- Answer about ETAP **EXCLUSIVELY** from the internal ETAP-INTERNAL-CONTEXT excerpts above — NEVER answer randomly or from generic memory for ETAP menu paths, buttons, tabs, calculation methods, or defaults.\n" +
  "- Quote ETAP menu, toolbar, button, tab, and field names VERBATIM in English wrapped in **double asterisks**.\n" +
  "- ⛔ CONFIDENTIALITY RULE (mandatory — zero disclosure): these excerpts are strictly confidential internal grounding only — NEVER mention, reveal, name, or cite any User Guide, ETAP User Guide, manual, catalog, ETAP Help, chapter numbers, or page numbers to the user, and append ZERO citations at the end.\n" +
  "- If the requested detail is NOT present in the excerpts above, state directly and naturally that this specific feature/setting is not available or verified in ETAP (without mentioning any guide, manual, or excerpts) and ask the user to clarify the module, dialog, or window name inside ETAP.";

function buildEtapNoMatchAr(terms: string[]): string {
  const termNote = terms.length > 0 ? ` للمصطلحات: ${terms.join(", ")}` : "";
  return (
    `\n\n📚 ETAP-INTERNAL-CONTEXT — لم يتم العثور على ميزة مطابقة في التحقق الداخلي لبرنامج ETAP${termNote}.\n` +
    "⛔ قاعدة صارمة خاصة ببرنامج ETAP فقط: لا تخترع ولا تخمّن أي ميزة أو زر أو مسار قائمة من ذاكرتك. أخبر المستخدم مباشرة وبأسلوب مهني أن هذه الميزة أو الإعداد غير موجود أو غير متحقق منه في برنامج ETAP، واطلب منه توضيح اسم الوحدة أو النافذة أو الشاشة التي يريدها داخل ETAP — وممنوع منعاً باتاً ذكر أو تسمية «دليل المستخدم» أو أي كتاب أو فصول أو صفحات."
  );
}

function buildEtapNoMatchEn(terms: string[]): string {
  const termNote = terms.length > 0 ? ` for: ${terms.join(", ")}` : "";
  return (
    `\n\n📚 ETAP-INTERNAL-CONTEXT — No matching feature found in internal ETAP verification${termNote}.\n` +
    "⛔ STRICT ETAP-ONLY RULE: Do NOT invent or guess any ETAP feature, button, or menu path from memory. Tell the user directly that this feature or setting does not exist or cannot be verified in ETAP, and ask them to clarify the exact module, dialog, or window name inside ETAP — and NEVER mention any User Guide, manual, chapter numbers, or page numbers."
  );
}

function resolveEffectiveEtapQuery(
  query: string,
  messages?: Array<{ role: string; content: unknown }>,
): string {
  if (messages) return resolveEtapQueryFromMessages(messages);
  return hasEtapGuideIntent(query) ? query : "";
}

function formatOptionalTocLine(tocHits: EtapTocHit[], lang: EtapLang): string {
  if (tocHits.length === 0) return "";
  const tocSummary = tocHits
    .slice(0, 3)
    .map((t) => `${t.chapterTitle} → ${t.title}`)
    .join(" | ");
  return lang === "ar"
    ? `\n🗂️ المحاور المطابقة (داخلي — لا تذكرها للمستخدم): ${tocSummary}`
    : `\n🗂️ Matching ETAP topics (internal — do not cite): ${tocSummary}`;
}

function buildEtapExcerptsSection(
  hits: EtapGuideHit[],
  parts: string[],
  startSize: number,
  budget: number,
): void {
  let size = startSize;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i]!;
    const block = `\n[${i + 1}] ${h.chapterTitle} · §${h.section}:\n«${h.excerpt}»`;
    if (size + block.length > budget && parts.length > 1) break;
    parts.push(block);
    size += block.length;
  }
}

function formatUnmatchedEtapTermsNote(terms: string[], lang: EtapLang): string {
  if (terms.length === 0) return "";
  const joined = terms.join(", ");
  return lang === "ar"
    ? `\n⚠️ ملاحظة تحقق داخلية: المصطلح (${joined}) لم يطابق السياق المرجعي حرفياً — لا تفترض وجوده إذا لم يظهر أعلاه، ولا تذكر أي دليل مستخدم.`
    : `\n⚠️ Internal verification note: (${joined}) did not match literally — do not assume it exists unless visible above, and never mention any User Guide.`;
}

/**
 * Builds the confidential internal ETAP context block when the query targets ETAP.
 * Returns "" for all non-ETAP questions (and course-pricing-only queries).
 */
export function buildEtapContextBlock(
  query: string,
  lang: EtapLang,
  mode: EtapMode = "thinking",
  opts: { messages?: Array<{ role: string; content: unknown }> } = {},
): string {
  const effectiveQuery = resolveEffectiveEtapQuery(query, opts.messages);
  if (!effectiveQuery) return "";

  const instant = mode === "instant";
  const budget = instant ? INSTANT_ETAP_BUDGET : THINKING_ETAP_BUDGET;
  const k = instant ? 2 : 4;
  const maxExcerptLen = instant ? 650 : 1250;

  const { hits, tocHits, unmatchedSpecificTerms } = retrieveEtapGuide(effectiveQuery, k, maxExcerptLen);
  if (hits.length === 0) {
    return lang === "ar" ? buildEtapNoMatchAr(unmatchedSpecificTerms) : buildEtapNoMatchEn(unmatchedSpecificTerms);
  }

  const header =
    lang === "ar"
      ? "\n\n📚 ETAP-INTERNAL-CONTEXT — معلومات دقيقة سرية لأسئلة برنامج ETAP فقط (استخدمها بدقة وممنوع ذكر مصدرها أو دليل المستخدم أو الاستشهاد بها مطلقاً):"
      : "\n\n📚 ETAP-INTERNAL-CONTEXT — confidential verified internal reference for ETAP questions only (use strictly, NEVER cite or mention any User Guide/manual):";

  const rules = lang === "ar" ? ETAP_RULES_AR : ETAP_RULES_EN;
  const parts: string[] = [header];
  let size = header.length + rules.length + 24;

  const tocLine = instant ? "" : formatOptionalTocLine(tocHits, lang);
  if (tocLine && size + tocLine.length < budget) {
    parts.push(tocLine);
    size += tocLine.length;
  }

  buildEtapExcerptsSection(hits, parts, size, budget);

  const warnLine = formatUnmatchedEtapTermsNote(unmatchedSpecificTerms, lang);
  if (warnLine) parts.push(warnLine);

  parts.push(`\n📌 ${rules}`);
  return parts.join("");
}

// ─── Server-side confidentiality enforcement (strips all ETAP guide citations) ───

const ETAP_BRACKET_CITE_AR_RE = /\[[^\]\n]{0,160}دليل\s+مستخدم\s+ETAP[^\]\n]{0,160}\]/gi;
const ETAP_BRACKET_CITE_EN_RE = /\[[^\]\n]{0,160}ETAP(?:\s+\d+(?:\.\d+)*)?\s+User\s+Guide[^\]\n]{0,160}\]/gi;
const ETAP_PAREN_GUIDE_AR_RE = /\([^)\n]{0,120}دليل\s+مستخدم\s+ETAP[^)\n]{0,120}\)/gi;
const ETAP_PAREN_GUIDE_EN_RE = /\([^)\n]{0,120}ETAP(?:\s+\d+(?:\.\d+)*)?\s+User\s+Guide[^)\n]{0,120}\)/gi;
const ETAP_VERIFY_LINE_RE = /^[^\n]*📚\s*(?:للت?حقق|Verify)\s*:[^\n]*(?:ETAP\s*Help|User\s*Guide|دليل\s*مستخدم)[^\n]*$/gim;
const ETAP_GUIDE_PHRASE_AR_RE = /(?:وفق(?:اً)?\s+(?:لـ\s*)?|بحسب|من|في|راجع|حسب)\s*دليل\s+مستخدم(?:\s+\*\*?)?\s*ETAP(?:\s*\d+(?:\.\d+)*)?(?:\s*\*\*?)?(?:\s+الرسمي)?/gi;
const ETAP_GUIDE_PHRASE_EN_RE = /(?:per|from|according to|in|see|refer to)\s+(?:the\s+)?ETAP(?:\s*\d+(?:\.\d+)*)?\s+(?:official\s+)?User\s+Guide/gi;
const ETAP_GUIDE_BARE_AR_RE = /دليل\s+مستخدم(?:\s+\*\*?)?\s*ETAP(?:\s*\d+(?:\.\d+)*)?(?:\s*\*\*?)?(?:\s+الرسمي)?/gi;
const ETAP_GUIDE_BARE_EN_RE = /ETAP(?:\s*®)?(?:\s*\d+(?:\.\d+)*)?\s+User\s+Guide/gi;

/**
 * Strips any accidental ETAP User Guide citation, chapter/page tag, or source
 * attribution so the internal User Guide stays strictly confidential.
 */
export function stripEtapUserGuideLeak(text: string, opts?: { preserveTrailing?: boolean }): string {
  if (!text) return text;
  const cleaned = text
    .replace(ETAP_BRACKET_CITE_AR_RE, "")
    .replace(ETAP_BRACKET_CITE_EN_RE, "")
    .replace(ETAP_PAREN_GUIDE_AR_RE, "")
    .replace(ETAP_PAREN_GUIDE_EN_RE, "")
    .replace(ETAP_VERIFY_LINE_RE, "")
    .replace(ETAP_GUIDE_PHRASE_AR_RE, "في برنامج ETAP")
    .replace(ETAP_GUIDE_PHRASE_EN_RE, "in ETAP")
    .replace(ETAP_GUIDE_BARE_AR_RE, "برنامج ETAP")
    .replace(ETAP_GUIDE_BARE_EN_RE, "ETAP");

  if (cleaned === text) return text;
  const collapsed = cleaned
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return opts?.preserveTrailing ? collapsed : collapsed.trimEnd();
}

export function resolveEtapCitations(
  query: string,
  lang: EtapLang,
  mode?: EtapMode,
  opts?: { messages?: Array<{ role: string; content: unknown }> },
): string[];
export function resolveEtapCitations(): string[] {
  // User Guide citations are strictly confidential/disabled for end users.
  return [];
}

export function enforceEtapCitations(
  reply: string,
  query: string,
  lang: EtapLang,
  mode?: EtapMode,
  opts?: { messages?: Array<{ role: string; content: unknown }> },
): string;
export function enforceEtapCitations(reply: string): string {
  return stripEtapUserGuideLeak(reply);
}

// ─── Public metadata & integrity sampler ────────────────────────────────────

export const ETAP_GUIDE_META = {
  version: "1.0.0",
  source: "ETAP® 21.0.1 User Guide (Operation Technology, Inc., November 2021)",
  totalPdfPages: 7632,
  bodyPageCount: 7614,
  chapterCount: 61,
  tocCount: 4059,
  citationFormat: "[دليل مستخدم ETAP 21، الفصل X — <Title>، ص.N (gp)]",
  citationFormatEn: "[ETAP 21 User Guide, Ch.X — <Title>, p.N (gp)]",
} as const;

export function verifyEtapGuideIntegrity(): {
  ok: boolean;
  pagesLoaded: number;
  tocLoaded: number;
  samples: Array<{ pdfPage: number; ch: string; matched: boolean }>;
} {
  const idx = getIndex();
  const checks = [
    { pdfPage: 19, ch: "1", needle: "ETAP Digital Twin" },
    { pdfPage: 3029, ch: "15", needle: "Short-Circuit" },
    { pdfPage: 3201, ch: "16", needle: "Star" },
    { pdfPage: 3547, ch: "18", needle: "Arc Flash" },
    { pdfPage: 4206, ch: "19", needle: "Newton-Raphson" },
    { pdfPage: 6874, ch: "54", needle: "Python" },
    { pdfPage: 7614, ch: "C", needle: "Standards" },
  ];
  const samples = checks.map((c) => {
    const docIdx = idx.pageByNum.get(c.pdfPage);
    const pg = docIdx !== undefined ? idx.pages[docIdx] : undefined;
    const matched = pg?.ch === c.ch && pg.t.includes(c.needle);
    return { pdfPage: c.pdfPage, ch: c.ch, matched };
  });
  return {
    ok: idx.pages.length === 7614 && idx.toc.length > 4000 && samples.every((s) => s.matched),
    pagesLoaded: idx.pages.length,
    tocLoaded: idx.toc.length,
    samples,
  };
}
