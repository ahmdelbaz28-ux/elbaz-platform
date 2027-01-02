/**
 * RICHTEXT INLINE — the ONE inline splitter both article renderers share.
 *
 * Composition of the two plain-text conventions in order:
 *   1. richtext-links.ts  — same-origin URLs become link segments.
 *   2. richtext-bidi.ts   — Latin/numeric runs inside Arabic text become
 *                           isolated LTR segments (owner directive 2027-01-03).
 *
 * Link segments are never bidi-split (a URL is one Latin run already); text
 * segments are. The React renderer (article-inline.tsx) and the server-side
 * raw-HTML prerender (seo-meta.ts renderInlineArticleText) consume this
 * function so the hydrated page and the crawler HTML segment identically.
 *
 * Pure: plain strings only — callers escape the text and the href themselves.
 */
import { splitTextWithLtrRuns } from "./richtext-bidi";
import { splitTextWithLinks } from "./richtext-links";

export type InlineSegment =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "ltr"; readonly text: string }
  | { readonly type: "link"; readonly text: string; readonly href: string };

/**
 * Runs up to this many characters stay on one line (white-space: nowrap):
 * a short equation or "value + unit" never splits across a line break inside
 * the right-to-left flow. Longer runs (reference titles, URLs) wrap normally.
 */
export const LTR_NOWRAP_MAX_CHARS = 30;

/** True when an isolated run is short enough to be kept on a single line. */
export function keepLtrRunOnOneLine(text: string): boolean {
  return text.length <= LTR_NOWRAP_MAX_CHARS;
}

/** Split one inline text into text / isolated-LTR / link segments, in order. */
export function splitInlineArticleText(text: string): InlineSegment[] {
  const out: InlineSegment[] = [];
  for (const segment of splitTextWithLinks(text)) {
    if (segment.type === "link") {
      out.push({ type: "link", text: segment.text, href: segment.href });
      continue;
    }
    for (const run of splitTextWithLtrRuns(segment.text)) {
      out.push(run.type === "ltr" ? { type: "ltr", text: run.text } : { type: "text", text: run.text });
    }
  }
  return out;
}
