import { describe, expect, it } from "vitest";
import { buildRouteStaticContentHtml, renderArticleContentHtml } from "./seo-meta.js";

// ── Owner brief — step 2: raw-HTML prerender blocks ──────────────────────────

describe("renderArticleContentHtml (owner brief step 2)", () => {
  it("renders ## blocks as h2 headings and plain blocks as paragraphs", () => {
    const html = renderArticleContentHtml("## مقدمة\n\nنص الفقرة الأولى");
    expect(html).toContain("<h2");
    expect(html).toContain("مقدمة");
    expect(html).toContain("<p");
    expect(html).toContain("نص الفقرة الأولى");
  });

  it("renders '- ' blocks as ul/li lists", () => {
    const html = renderArticleContentHtml("- عنصر أول\n- عنصر ثانٍ");
    expect(html).toContain("<ul");
    expect(html).toContain("<li");
    expect(html).toContain("عنصر أول");
  });

  it("renders pipe-table blocks as tables", () => {
    const html = renderArticleContentHtml("| الطريقة | الميزة |\n| --- | --- |\n| Newton | سريع |");
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect(html).toContain("Newton");
  });

  it("entity-escapes DB text — no raw markup can ship inside the block", () => {
    const html = renderArticleContentHtml("نص <script>alert(1)</script> عادي");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  // ✅ INTERNAL LINKS (2026-12-31): a same-origin URL written in the body
  // becomes a real anchor in the raw HTML crawlers read (link equity +
  // discovery between articles and the course page).
  it("renders same-origin URLs as real anchors in paragraphs and list items", () => {
    const html = renderArticleContentHtml(
      "- الكورس: https://ahmedelbaz.qzz.io/courses/etap-complete-course\n- مقال: https://ahmedelbaz.qzz.io/articles/etap-load-flow-convergence."
    );
    expect(html).toContain('<a href="/courses/etap-complete-course" style="color:#06b6d4;text-decoration:none;font-weight:600;">https://ahmedelbaz.qzz.io/courses/etap-complete-course</a>');
    expect(html).toContain('<a href="/articles/etap-load-flow-convergence"');
    // the sentence point after the URL stays outside the anchor
    expect(html).toContain("</a>.</li>");
  });

  it("keeps other hosts as plain text (no accidental outbound or dead links)", () => {
    const html = renderArticleContentHtml("مرجع: https://standards.ieee.org/ieee/3002.3/4774");
    expect(html).not.toContain("<a ");
    expect(html).toContain("https://standards.ieee.org/ieee/3002.3/4774");
  });

  it("can never emit a protocol-relative or injected href", () => {
    const html = renderArticleContentHtml(
      "x https://ahmedelbaz.qzz.io//evil.example/courses y https://user:pw@ahmedelbaz.qzz.io/a"
    );
    expect(html).not.toContain("<a ");
  });
});

describe("buildRouteStaticContentHtml (owner brief step 2)", () => {
  it("falls back to the static H1 block for non-DB routes", async () => {
    const html = await buildRouteStaticContentHtml("/verify");
    expect(html).toContain("<h1");
    expect(html).toContain("التحقق من الشهادة");
  });

  it("renders no content block (nav+footer only) for unknown detail slugs", async () => {
    // ✅ OWNER BRAND BRIEF (step 5): nav + footer wrap every route block, so
    // an unknown slug ships the shell chrome with NO <h1> content block.
    const html = await buildRouteStaticContentHtml("/courses/unknown-slug-xyz");
    expect(html).not.toContain("<h1");
    expect(html).toContain("<footer");
  });
});
