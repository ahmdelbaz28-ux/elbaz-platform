/**
 * ELECTRICAL GATE — pure classification helpers for the screen-share gate.
 *
 * Extracted (review fix 2026-12-09) from chatbot-router.ts so the electrical
 * question heuristic, the last-frame extraction and the last-text extraction
 * are unit-testable without the router's import graph (no Hono, no DB) —
 * same convention as chatbot-normalize.ts. The IMPURE orchestration (vision
 * call, quota refund, error envelope) stays in chatbot-router.ts.
 */

import type { ChatApiMessage, ContentPart } from "./chatbot.js";

/** Programs the platform's screen-teacher officially supports. */
export const ELECTRICAL_PROGRAMS = [
  "ETAP",
  "SKM",
  "PowerFactory",
  "DIgSILENT",
  "PowerWorld",
  "Other",
] as const;

/** Electrical program discriminator (ENUM-compatible with screenShareSessions). */
export type ElectricalProgram = (typeof ELECTRICAL_PROGRAMS)[number];

/** ✅ Review fix (2026-12-09): moved here from chatbot-vision.ts so the
 * classification-cache module can share the contract without a circular
 * import. */
export interface ElectricalClassification {
  isElectrical: boolean;
  program: ElectricalProgram;
  confidence: number;
  evidence: string[];
}

/** Narrow an arbitrary string into an ElectricalProgram (unknown → "Other"). */
export function coerceElectricalProgram(value: unknown): ElectricalProgram {
  return typeof value === "string" && (ELECTRICAL_PROGRAMS as readonly string[]).includes(value)
    ? (value as ElectricalProgram)
    : "Other";
}

/** Keywords that indicate an electrical engineering question (bilingual). */
export const ELECTRICAL_KEYWORDS = [
  // English
  "etap", "skm", "powerfactory", "digsilent", "powerworld", "load flow", "short circuit",
  "relay", "protection", "ieee", "iec", "bus", "breaker", "transformer",
  "cable", "fault", "arc flash", "harmonics", "voltage drop", "power system",
  "electrical engineering", "single line", "single-line", "sld", "coordination", "tcc",
  "motor starting", "motor-starting", "transient stability", "cable sizing",
  "protection settings", "overcurrent", "distance protection",
  "differential protection", "impedance", "reactance", "susceptance",
  "admittance", "per unit", "pu system", "symmetrical components",
  // Arabic
  "إيتاب", "إس كي إم", "باور فاكتوري", "ديجسايلنت", "باور وورلد", "تدفق الأحمال",
  "دائرة قصيرة", "ريلاي", "حماية", "قاطع", "محول", "كابل", "عطل",
  "قوسي", "توافقيات", "هبوط الجهد", "نظام كهربائي", "هندسة كهربائية",
  "خط أحادي", "تنسيق", "منحنى زمن تيار", "تشغيل المحرك", "استقرار عابر",
  "قوسي كهربائي", "حساب كابل", "انخفاض الجهد", "إعدادات الحماية",
  "تيار زائد", "حماية مسافة", "حماية تفاضلية", "مقاومة", "مفاعلة",
  "موصلية", "قبولية", "وحدة ب.م", "مكونات متماثلة",
] as const;

// ✅ Review fix (2026-12-09): keyword LISTS (`.includes`) instead of the old
// alternation regex — the regex form tripped Sonar S8786 (super-linear
// runtime) and is harder to extend bilingually.
const NON_ELECTRICAL_PATTERNS = [
  "how to code", "how to program", "how to script", "how to compile", "how to debug", "how to deploy",
  "python", "javascript", "typescript", "java ", "c++", "rust",
  "react", "vue", "angular", "node", "express", "django", "flask",
  "database", "sql", "nosql", "mongodb", "postgres",
  "docker", "kubernetes", "aws", "azure", "gcp",
  "github", "gitlab", "ci/cd",
  "html", "css", "graphql",
  "الكود", "البرمجة", "السكريبت", "التنقيح",
  "بايثون", "جافاسكربت", "تايبيسكريبت", "روست",
  "قاعدة بيانات", "إس كيو إل", "مونغوديبي", "بوستجرس",
  "دوكر", "كوبرنيتيس",
] as const;

/** Check if a question text is related to electrical engineering.
 * Fail-open: short/empty questions are allowed (could be follow-ups).
 * Only strictly reject when a clear non-electrical topic is detected with
 * sufficient length; ambiguous questions stay allowed (the vision gate is
 * the primary discriminator). */
export function checkElectricalQuestion(text: string): boolean {
  if (!text?.trim()) return true; // Empty questions allowed (follow-ups)
  const trimmed = text.trim();
  if (trimmed.length < 10) return true; // Very short questions allowed

  const lower = trimmed.toLowerCase();

  // Clear non-electrical content (programming, general IT, …) → reject.
  if (NON_ELECTRICAL_PATTERNS.some((kw) => lower.includes(kw))) return false;

  // Electrical keywords found → definitely electrical.
  if (ELECTRICAL_KEYWORDS.some((kw) => lower.includes(kw.toLowerCase()))) return true;

  // Ambiguous question — fail open (allow).
  return true;
}

/** Text content of the LAST user message ("" when none — mirrors the old
 * reverse-find + filter/join flattening without nested ternaries). */
export function lastUserTextOf(messages: ChatApiMessage[]): string {
  const last = [...messages].reverse().find((m) => m.role === "user");
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (!Array.isArray(last.content)) return "";
  return last.content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join(" ");
}

/** image_url of the LAST user message (null when the final user turn carries
 * no frame — identical semantics to the inline gate this replaces). */
export function extractLastFrameUrl(messages: ChatApiMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    if (!Array.isArray(msg.content)) return null;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const part: ContentPart | undefined = msg.content[j];
      if (part?.type === "image_url" && part.image_url?.url) return part.image_url.url;
    }
    return null;
  }
  return null;
}
