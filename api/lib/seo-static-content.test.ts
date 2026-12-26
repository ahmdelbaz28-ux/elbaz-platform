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
