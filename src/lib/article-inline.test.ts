/**
 * Tests for the React side of richtext-links — the inline article renderer.
 * Rendered to static markup through a MemoryRouter (a <Link> needs a router),
 * in the node environment: no DOM, no jsdom — the markup is asserted verbatim.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { renderInlineArticleNodes } from "./article-inline";

function renderNodes(nodes: ReactNode[]): string {
  return renderToStaticMarkup(createElement(MemoryRouter, null, ...nodes));
}

describe("renderInlineArticleNodes", () => {
  it("returns the plain text untouched when there is nothing to link", () => {
    const nodes = renderInlineArticleNodes("نص عربي بلا روابط");
    expect(nodes).toEqual(["نص عربي بلا روابط"]);
    expect(renderNodes(nodes)).toBe("نص عربي بلا روابط");
  });

  it("renders a same-origin URL as an internal <a href> to the path only", () => {
    const html = renderNodes(
      renderInlineArticleNodes("الكورس: https://ahmedelbaz.qzz.io/courses/etap-complete-course")
    );
    expect(html).toContain('href="/courses/etap-complete-course"');
    // the visible text is the URL as typed; nothing leaks from the origin
    expect(html).toContain(">https://ahmedelbaz.qzz.io/courses/etap-complete-course</a>");
    expect(html).not.toContain('href="https://');
  });

  it("keeps the sentence point outside the anchor and the surrounding text intact", () => {
    const html = renderNodes(
      renderInlineArticleNodes("اقرأ https://ahmedelbaz.qzz.io/articles/etap-guide. ثم أكمل")
    );
    expect(html).toBe(
      'اقرأ <a class="break-all font-semibold text-accent-secondary hover:underline" href="/articles/etap-guide" data-discover="true">https://ahmedelbaz.qzz.io/articles/etap-guide</a>. ثم أكمل'
    );
  });

  it("renders a repeated link twice (occurrence keys keep the list unique)", () => {
    const html = renderNodes(
      renderInlineArticleNodes("https://ahmedelbaz.qzz.io/faq ثم https://ahmedelbaz.qzz.io/faq")
    );
    expect(html.match(/href="\/faq"/g)?.length).toBe(2);
  });

  it("leaves other hosts, credentials and look-alike hosts as plain text", () => {
    for (const plain of [
      "https://standards.ieee.org/ieee/3002.3/4774",
      "https://user:pw@ahmedelbaz.qzz.io/courses",
      "https://ahmedelbaz.qzz.io.evil.example/courses",
      "https://ahmedelbaz.qzz.io//evil.example/courses",
    ]) {
      const nodes = renderInlineArticleNodes(plain);
      expect(nodes).toEqual([plain]);
      expect(renderNodes(nodes)).not.toContain("<a ");
    }
  });

  it("escapes markup written around a URL — no raw HTML can ship", () => {
    const html = renderNodes(
      renderInlineArticleNodes('<b>https://ahmedelbaz.qzz.io/faq"onmouseover="x</b>')
    );
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain('"onmouseover');
  });
});
