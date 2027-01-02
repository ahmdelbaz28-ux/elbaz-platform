/**
 * ARTICLE INLINE TEXT — the React side of the article inline renderer.
 *
 * Plain text segments stay plain strings; an isolated Latin/numeric run
 * becomes a <bdi dir="ltr"> (richtext-bidi.ts — equations, references and
 * "letter-sign-digit" expressions stay intact inside the right-to-left body);
 * a same-origin URL written in the article body becomes a real internal
 * <Link> (richtext-links.ts only ever returns normalised same-site paths, so
 * no untrusted URL can reach href). The server-side raw-HTML prerender
 * mirrors this in seo-meta.ts (renderInlineArticleText) — keep the two in
 * lockstep through the shared splitter richtext-inline.ts.
 *
 * Strings in a React children array need no key; each element gets a
 * content-derived key with an occurrence counter, so a run or link repeated
 * inside one block stays unique (Sonar S6479: no array-index keys).
 */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { keepLtrRunOnOneLine, splitInlineArticleText } from "./richtext-inline";

export function renderInlineArticleNodes(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const occurrences = new Map<string, number>();
  const keyFor = (prefix: string, value: string): string => {
    const id = `${prefix}${value}`;
    const count = (occurrences.get(id) ?? 0) + 1;
    occurrences.set(id, count);
    return `${id}#${count}`;
  };
  for (const segment of splitInlineArticleText(text)) {
    if (segment.type === "link") {
      nodes.push(
        <Link
          key={keyFor("link:", segment.href)}
          to={segment.href}
          className="break-all font-semibold text-accent-secondary hover:underline"
        >
          {segment.text}
        </Link>
      );
    } else if (segment.type === "ltr") {
      nodes.push(
        <bdi
          key={keyFor("ltr:", segment.text)}
          dir="ltr"
          className={keepLtrRunOnOneLine(segment.text) ? "whitespace-nowrap" : undefined}
        >
          {segment.text}
        </bdi>
      );
    } else {
      nodes.push(segment.text);
    }
  }
  return nodes;
}
