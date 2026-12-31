/**
 * RICHTEXT LINKS — same-origin URLs inside article plain text become anchors.
 *
 * The article renderer is XSS-safe by design: content is plain text and NO raw
 * HTML is ever injected. This module adds ONE more pure-text convention on top
 * of the "## heading" / "- item" / pipe-table rules: a URL written in the body
 * that belongs to THIS site (https://ahmedelbaz.qzz.io/…) renders as a real
 * link. Everything else — other hosts, malformed URLs, protocol-relative
 * tricks, URLs carrying credentials — stays plain text exactly as typed.
 *
 * WHY SAME-ORIGIN ONLY: internal links between an article and the course page
 * or its sibling articles are what search engines and AI crawlers need to
 * discover related content. Outbound reference URLs stay copyable plain text
 * so a dead or unverified target can never become a live link by accident.
 *
 * Pure: returns plain strings only — both renderers (React and the server-side
 * raw-HTML prerender) escape the text and the href themselves.
 */

export interface RichTextSegment {
  readonly type: "text" | "link";
  /** Raw characters for a text segment; the visible URL text for a link. */
  readonly text: string;
  /** Same-origin path (+ search + hash) for a link; empty string for text. */
  readonly href: string;
}

/** Canonical site origin — the ONLY origin that is ever linkified. */
export const SITE_ORIGIN = "https://ahmedelbaz.qzz.io";

/**
 * URL candidates: http(s) followed by plain URL characters ONLY. The whitelist
 * (no whitespace, quotes, brackets, control or non-ASCII characters) means an
 * Arabic word typed right after a URL, a closing parenthesis or markup can
 * never be glued into the href. Upper-case scheme letters are candidates too
 * (`new URL` normalises the protocol).
 */
const URL_CANDIDATE_RE = /https?:\/\/[A-Za-z0-9\-._~%!$&*+,;=:@/?#]+/gi;
/** Sentence punctuation that may directly follow a URL (Latin + Arabic). */
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "،", "؛", "…"]);

/**
 * Resolve a URL candidate to a same-origin path, or null when it must stay
 * plain text. `new URL` normalises the host (case, default port) and
 * percent-encodes unsafe characters; the guards below then make sure the href
 * is a plain same-site path — never a protocol-relative "//host" escape.
 */
function sameOriginPath(candidate: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.origin !== SITE_ORIGIN) return null;
  const href = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  // Exactly one leading slash — "//evil.example" would be protocol-relative.
  return href.startsWith("//") ? null : href;
}

/** Cut sentence punctuation off the end of a candidate. */
function trimmedUrlLength(candidate: string): number {
  let end = candidate.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(candidate[end - 1])) end -= 1;
  return end;
}

/**
 * Split a text run into text and same-origin link segments, in order.
 * A run with nothing to link comes back as ONE text segment (never empty), so
 * callers always have something to render.
 */
export function splitTextWithLinks(text: string): RichTextSegment[] {
  const segments: RichTextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(URL_CANDIDATE_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const end = trimmedUrlLength(raw);
    const candidate = raw.slice(0, end);
    const href = sameOriginPath(candidate);
    if (href === null || candidate.length === 0) continue; // stays in the text run
    if (start > cursor) segments.push({ type: "text", text: text.slice(cursor, start), href: "" });
    segments.push({ type: "link", text: candidate, href });
    cursor = start + end;
  }
  if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor), href: "" });
  return segments.length === 0 ? [{ type: "text", text, href: "" }] : segments;
}
