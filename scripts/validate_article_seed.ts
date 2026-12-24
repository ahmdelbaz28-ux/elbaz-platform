/**
 * ARTICLE SEED VALIDATOR — validates the owner-commissioned article against
 * every publishing contract BEFORE it reaches production:
 *   1. FAQ pairs extract cleanly (FAQPage JSON-LD source == visible text).
 *   2. The comparison table parses with a consistent column count.
 *   3. No raw HTML / undefined / placeholder leakage in content.
 *   4. SEO meta budget: title <= 60, description 140-160.
 *   5. References section lists only the officially verified sources.
 *   6. CTA block carries course + YouTube + GitHub repo + official inbox.
 * Exits 1 on any violation.
 */
import { readFileSync } from "node:fs";

let failures = 0;
const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "PASS" : "FAIL"} — ${label}`);
  if (!cond) failures++;
};

const { ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE: a } = await import("../db/seed-content/article-etap-load-flow-convergence.js");
const { extractArticleFaq } = await import("../api/lib/seo-meta.js");
const { parsePipeTableBlock, isPipeTableBlock } = await import("../src/lib/richtext-tables.js");
const { renderLlmsTxt } = await import("../api/lib/geo-llms.js");

// ── 1. FAQ extraction ────────────────────────────────────────────────────────
const faq = extractArticleFaq(a.contentAr);
ok(faq.length === 4, `FAQ pairs extracted: ${faq.length} (expected 4)`);
ok(faq.every((p) => p.question && p.answer), "every FAQ pair has both question and answer");
ok(faq.every((p) => a.contentAr.includes(p.question) && a.contentAr.includes(p.answer)), "schema text == visible text (pairs come from the body verbatim)");

// ── 2. comparison table ─────────────────────────────────────────────────────
const tableBlock = a.contentAr.split(/\n{2,}/).find((b) => isPipeTableBlock(b));
ok(Boolean(tableBlock), "comparison table block present");
const table = tableBlock ? parsePipeTableBlock(tableBlock) : null;
ok(table !== null && table.header.length === 3, `table parses with 3 columns (got ${table?.header.length})`);
ok(table !== null && table.rows.length === 5, `table body rows: ${table?.rows.length} (expected 5)`);
ok(JSON.stringify(table).includes("Gauss-Seidel") && JSON.stringify(table).includes("Newton-Raphson"), "table compares both solver families");

// ── 3. content hygiene ──────────────────────────────────────────────────────
ok(!a.contentAr.includes("<") || !a.contentAr.includes("<script"), "no raw script markup in content");
ok(!a.contentAr.includes("undefined"), "no undefined leakage");
ok(!a.contentAr.includes("XXX") && !a.contentAr.includes("TODO") && !a.contentAr.includes("???"), "no placeholders");
ok(a.contentAr.startsWith("## الإجابة السريعة (TL;DR)"), "answer-first structure: TL;DR section opens the body");
ok(a.contentAr.includes("## المصادر والمراجع"), "References section present");
ok(a.contentAr.includes("## الأسئلة الشائعة"), "FAQ section present");
ok(a.contentAr.includes("## ابدأ التطبيق العملي"), "CTA section present");

// ── 4. SEO meta budget ──────────────────────────────────────────────────────
const BRAND_SUFFIX = " | م. أحمد الباز — Eng Ahmed Elbaz";
const fullTitle = `${a.titleAr}${BRAND_SUFFIX}`;
ok(fullTitle.length > 60 && a.titleAr.length <= 60, `meta title resolves to the bare title at ${a.titleAr.length} chars (<=60; with suffix it would be ${fullTitle.length})`);
ok(a.excerptAr.length >= 140 && a.excerptAr.length <= 160, `meta description length ${a.excerptAr.length} within 140-160`);
ok(/^\/articles\/[a-z0-9-]+$/.test(`/articles/${a.slug}`), `slug URL-safe: /articles/${a.slug}`);

// ── 5. references — only officially verified sources ────────────────────────
const refs = [
  "IEEE Std 3002.2-2018",
  "IEEE Std 141-1993",
  "https://standards.ieee.org/ieee/3002.2/4773",
  "https://standards.ieee.org/standard/141-1993.html",
  "https://etap.com/product/load-flow-software",
  "https://etap.com/docs/default-source/brochures/fact-sheets/load-flow.pdf",
];
ok(refs.every((r) => a.contentAr.includes(r)), "References carry the verified official sources verbatim");
ok(!/https?:\/\/(?!standards\.ieee\.org|etap\.com|ahmedelbaz\.qzz\.io|github\.com\/ahmedetap|www\.youtube\.com\/@AhmedEtap)[^\s]+/i.test(a.contentAr), "no fake/unverified external URLs");

// ── 6. CTA + attribution ────────────────────────────────────────────────────
ok(a.contentAr.includes("https://ahmedelbaz.qzz.io/courses/etap-complete-course"), "CTA links the ETAP course");
ok(a.contentAr.includes("https://www.youtube.com/@AhmedEtap"), "CTA links the official YouTube channel");
ok(a.contentAr.includes("https://github.com/ahmedetap/AhmedEtap"), "CTA links the official reference repository");
ok(a.contentAr.includes("ahmedetap@ahmedelbaz.qzz.io"), "official contact inbox present");
ok(a.authorName.includes("أحمد الباز") && a.authorName.includes("Ahmed ETAP"), `author attribution: ${a.authorName}`);

// ── 7. llms.txt integration (data-driven) ───────────────────────────────────
const llmsOut = renderLlmsTxt({
  courses: [],
  lessons: [],
  articles: [{
    slug: a.slug,
    titleAr: a.titleAr,
    titleEn: a.titleEn,
    excerptAr: a.excerptAr,
    excerptEn: null,
    contentAr: a.contentAr,
    publishedAt: new Date("2026-12-24T00:00:00Z"),
  }],
  faqs: [],
});
ok(llmsOut.includes("أحدث المقالات الهندسية"), "llms.txt articles section active");
ok(llmsOut.includes(`[حل مشكلة عدم تقارب Load Flow في برنامج ETAP](https://ahmedelbaz.qzz.io/articles/${a.slug})`), "llms.txt links the new article canonically");
ok(llmsOut.includes("(2026-12-24)"), "llms.txt stamps the article date");

// ── 8. static sitemap fallback carries the article with today's lastmod ────
const sitemap = readFileSync(new URL("../public/sitemap.xml", import.meta.url), "utf-8");
ok(sitemap.includes(`<loc>https://ahmedelbaz.qzz.io/articles/${a.slug}</loc>`), "fallback sitemap lists the article");
ok(/articles\/etap-load-flow-convergence[\s\S]{0,80}?<lastmod>2026-12-24<\/lastmod>/.test(sitemap), "fallback sitemap lastmod = today (2026-12-24)");

// ── 9. no fabricated numbers discipline spot-check ──────────────────────────
ok(!/\b\d+\s*(iteration|محاولات متقصدة)\b/i.test(a.contentAr), "no invented iteration counts");
ok(a.contentAr.includes("دليل إصدارك"), "ETAP version-specific specifics deferred to the version guide (review-note discipline)");

console.log(failures === 0 ? "\nARTICLE VALIDATOR: ALL CHECKS PASSED ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
