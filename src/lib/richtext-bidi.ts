/**
 * RICHTEXT BIDI — automatic LTR isolation for Latin/numeric runs inside an
 * RTL article body.
 *
 * ✅ OWNER DIRECTIVE (2027-01-03): Arabic and English on the same line must
 * read harmoniously, with an Arabic article laid out right-to-left.
 *
 * WHY THIS MODULE EXISTS — a Unicode bidirectional algorithm (UBA) limitation:
 * inside an RTL paragraph, any neutral sign sitting between a Latin letter
 * and a digit resolves to the paragraph direction (rules N1/N2 treat European
 * numbers as right-to-left for this purpose). That scrambles the very things
 * an engineering article is made of:
 *
 *   "M^p - 1)"  →  renders as  "(1 - M^p"      (sign and bracket jump)
 *   "e^(−3R/X)" →  the "(" is mirrored and displaced
 *   "k = 0.14"  →  renders as  "0.14 = k"
 *
 * Plain Arabic text around a single English word is already correct under the
 * UBA; what breaks is Latin letters, digits and signs MIXED in one run. So
 * every maximal run of non-Arabic characters that contains at least one Latin
 * letter or digit is wrapped in an isolated LTR run (<bdi dir="ltr">), and the
 * surrounding punctuation (which the UBA already places correctly for the
 * Arabic reading order) stays OUTSIDE the isolation.
 *
 * Balancing rule: a closing bracket that balances an unclosed opening bracket
 * inside the run is pulled INTO the run (and vice versa), so an equation such
 * as "t = TD × (A/(M^p - 1) + B)" is isolated as one intact unit. Signs that
 * belong to a value (± % ° / # +) are never split off a run.
 *
 * Pure: returns plain strings only — both renderers (React and the server-side
 * raw-HTML prerender) escape the text themselves. Same contract on both sides
 * (seo-meta.ts renderInlineArticleText mirrors article-inline.tsx).
 */

export type BidiSegment =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "ltr"; readonly text: string };

/**
 * Characters that END a Latin run: every right-to-left letter (the Arabic
 * script covers Arabic, Persian and Urdu letters plus the Arabic-Indic
 * digits) and the Arabic punctuation marks that carry Arabic semantics in
 * mixed text — U+060C ، U+061B ؛ U+061F ؟ U+066A..U+066D (Arabic percent,
 * decimal and thousands separators) and U+06D4 ۔. Everything else can live
 * inside a Latin run.
 */
const STRONG_RTL_RE =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\u060C\u061B\u061F\u066A-\u066D\u06D4]/u;

/** A run is only worth isolating when it carries at least one of these. */
const RUN_ANCHOR_RE = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9]/u;

/**
 * Punctuation that belongs to the Arabic sentence, not to the Latin run —
 * the UBA places it correctly for the right-to-left reading order when it
 * stays outside the isolation (a colon after "ETAP" must appear on the LEFT
 * of the word, i.e. after it in reading order). Signs tied to a value
 * (± % ° / + # &) are deliberately absent: they must stay with their run.
 */
const LEADING_TRIM_RE = /[\s([{"'«»„‚‘’:;,!?]/u;
const TRAILING_TRIM_RE = /[\s)\]}"'«»„‚‘’،؛:;,!.?…—–-]/u;

const OPENERS = "([{";
const CLOSERS = ")]}";

function countAny(text: string, chars: string): number {
  let n = 0;
  for (const ch of text) if (chars.includes(ch)) n += 1;
  return n;
}

/**
 * Cut `text` in front of every bracket that has no partner inside it (the
 * first closing bracket nothing opened, or the first opening bracket nothing
 * closes). Such a bracket belongs to the Arabic sentence — e.g. the ")"
 * closing an Arabic parenthetical right before a URL — so the pieces around
 * it are isolated apart. One pass, iterative: no recursion depth to exhaust
 * on pathological input, linear in the text length.
 */
function splitAtUnmatchedBrackets(text: string): string[] {
  const pieces: string[] = [];
  const openers: number[] = [];
  let pieceStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (OPENERS.includes(ch)) openers.push(i);
    else if (CLOSERS.includes(ch)) {
      if (openers.length === 0) {
        pieces.push(text.slice(pieceStart, i));
        pieceStart = i;
      } else openers.pop();
    }
  }
  if (openers.length > 0) {
    pieces.push(text.slice(pieceStart, openers[0]));
    pieceStart = openers[0];
  }
  pieces.push(text.slice(pieceStart));
  return pieces;
}

/**
 * Split one text into plain segments and isolated LTR runs, in order.
 * A text with nothing to isolate comes back as ONE text segment (never
 * empty), so callers always have something to render.
 */
export function splitTextWithLtrRuns(text: string): BidiSegment[] {
  const out: BidiSegment[] = [];

  const pushText = (value: string): void => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last && last.type === "text") out[out.length - 1] = { type: "text", text: last.text + value };
    else out.push({ type: "text", text: value });
  };

  /** Isolate one bracket-paired stretch of non-Arabic characters. */
  const isolatePiece = (source: string): void => {
    if (!source) return;
    let start = 0;
    let end = source.length;
    const trimEdges = (): void => {
      while (start < end && LEADING_TRIM_RE.test(source[start])) start += 1;
      while (end > start && TRAILING_TRIM_RE.test(source[end - 1])) end -= 1;
    };
    trimEdges();
    const core = source.slice(start, end);
    if (!RUN_ANCHOR_RE.test(core)) {
      pushText(source);
      return;
    }
    // A sentence bracket that closes/opens in the Arabic flow is punctuation of
    // the sentence — it stays outside so the UBA mirrors it for the RTL flow.
    let open = countAny(core, OPENERS);
    let close = countAny(core, CLOSERS);
    while (start < end && CLOSERS.includes(source[start]) && close > open) {
      start += 1;
      close -= 1;
    }
    while (end > start && OPENERS.includes(source[end - 1]) && open > close) {
      end -= 1;
      open -= 1;
    }
    trimEdges();
    // Pull in ONLY the brackets that balance the run's own brackets, so an
    // equation is isolated as one intact unit (a sentence bracket such as
    // "(ETAP)" stays outside — the UBA already mirrors it correctly).
    while (open > close && end < source.length && CLOSERS.includes(source[end])) {
      end += 1;
      close += 1;
    }
    while (close > open && start > 0 && OPENERS.includes(source[start - 1])) {
      start -= 1;
      open += 1;
    }
    pushText(source.slice(0, start));
    out.push({ type: "ltr", text: source.slice(start, end) });
    pushText(source.slice(end));
  };

  const isolateChunk = (chunk: string): void => {
    for (const piece of splitAtUnmatchedBrackets(chunk)) isolatePiece(piece);
  };

  // Walk the text: Arabic letters accumulate in `arabic`, everything else in
  // `chunk`; each switch of kind emits what came first, so the output stays in
  // reading order.
  let arabic = "";
  let chunk = "";
  for (const ch of text) {
    if (STRONG_RTL_RE.test(ch)) {
      isolateChunk(chunk);
      chunk = "";
      arabic += ch;
      continue;
    }
    if (arabic) {
      pushText(arabic);
      arabic = "";
    }
    chunk += ch;
  }
  isolateChunk(chunk);
  pushText(arabic);
  return out.length === 0 ? [{ type: "text", text }] : out;
}
