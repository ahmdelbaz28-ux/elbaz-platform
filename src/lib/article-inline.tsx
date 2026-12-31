/**
 * ARTICLE INLINE TEXT — the React side of richtext-links.
 *
 * Plain text segments stay plain strings; a same-origin URL written in the
 * article body becomes a real internal <Link> (richtext-links.ts only ever
 * returns normalised same-site paths, so no untrusted URL can reach href).
 * The server-side raw-HTML prerender mirrors this in seo-meta.ts
 * (renderArticleContentHtml) — keep the two in lockstep.
 *
 * Strings in a React children array need no key; each link gets a
 * content-derived key with an occurrence counter, so a link repeated inside
 * one block stays unique (Sonar S6479: no array-index keys).
 */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { splitTextWithLinks } from "./richtext-links";

export function renderInlineArticleNodes(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const occurrences = new Map<string, number>();
  for (const segment of splitTextWithLinks(text)) {
    if (segment.type !== "link") {
      nodes.push(segment.text);
      continue;
    }
    const count = (occurrences.get(segment.href) ?? 0) + 1;
    occurrences.set(segment.href, count);
    nodes.push(
      <Link
        key={`${segment.href}#${count}`}
        to={segment.href}
        className="break-all font-semibold text-accent-secondary hover:underline"
      >
        {segment.text}
      </Link>
    );
  }
  return nodes;
}
