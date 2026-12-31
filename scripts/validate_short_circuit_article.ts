/**
 * SHORT-CIRCUIT ARTICLE VALIDATOR — validates the second owner-commissioned
 * article (db/seed-content/article-etap-short-circuit-iec-60909-vs-ieee-c37.ts)
 * against every publishing contract BEFORE it reaches production:
 *   1. FAQ pairs extract cleanly (FAQPage JSON-LD source == visible text).
 *   2. The IEC 60909 vs ANSI/IEEE C37 table parses with a consistent width.
 *   3. No raw HTML / placeholders / fabricated clause-or-equation numbers.
 *   4. SEO meta budget: display title within budget, description 140–160.
 *   5. References list only the officially verified sources (live URLs).
 *   6. Real internal links: course page + both previously published articles.
 *   7. CTA carries the official YouTube channel + official inbox (no dead links).
 *   8. llms.txt + static fallback sitemap carry the article (lastmod = today).
 *   9. db-init seeds it; the SEO meta override exists server- AND client-side.
 * Exits 1 on any violation.
 */
import { readFileSync } from "node:fs";

import { ETAP_SHORT_CIRCUIT_ARTICLE } from "../db/seed-content/article-etap-short-circuit-iec-60909-vs-ieee-c37.js";
import { extractArticleFaq, renderArticleContentHtml } from "../api/lib/seo-meta.js";
import { renderLlmsTxt } from "../api/lib/geo-llms.js";
import { splitTextWithLinks } from "../src/lib/richtext-links.js";
import { parsePipeTableBlock, isPipeTableBlock } from "../src/lib/richtext-tables.js";

let failures = 0;
const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "PASS" : "FAIL"} — ${label}`);
  if (!cond) failures++;
};

const a = ETAP_SHORT_CIRCUIT_ARTICLE;
const URL_PATH = `/articles/${a.slug}`;

// ── 1. FAQ extraction (5 search-intent questions) ─────────────────────────────
const faq = extractArticleFaq(a.contentAr);
ok(faq.length === 5, `FAQ pairs extracted: ${faq.length} (expected 5)`);
ok(faq.every((p) => p.question && p.answer), "every FAQ pair has both question and answer");
ok(faq.every((p) => a.contentAr.includes(p.question) && a.contentAr.includes(p.answer)), "schema text == visible text (pairs come from the body verbatim)");

// ── 2. comparison table ─────────────────────────────────────────────────────
const tableBlock = a.contentAr.split(/\n{2,}/).find((b) => isPipeTableBlock(b));
ok(Boolean(tableBlock), "comparison table block present");
const table = tableBlock ? parsePipeTableBlock(tableBlock) : null;
ok(table !== null && table.header.length === 3, `table parses with 3 columns (got ${table?.header.length})`);
ok(table !== null && table.rows.length === 10, `table body rows: ${table?.rows.length} (expected 10)`);
const tableJson = JSON.stringify(table);
ok(
  tableJson.includes("c-factor") && tableJson.includes("i_p") && tableJson.includes("I_b") && tableJson.includes("Closing & Latching"),
  "table covers the c-factor, peak current and breaking/interrupting quantities"
);

// ── 3. content hygiene + no-fabrication discipline ──────────────────────────
ok(!a.contentAr.includes("<script"), "no raw script markup in content");
ok(!a.contentAr.includes("undefined"), "no undefined leakage");
ok(!/XXX|TODO|\?\?\?|TBD/.test(a.contentAr), "no placeholders");
ok(a.contentAr.startsWith("## الإجابة السريعة (TL;DR)"), "answer-first structure: TL;DR section opens the body");
ok(a.contentAr.includes("## المراجع الرسمية (References)"), "References section present");
ok(a.contentAr.includes("## الأسئلة الشائعة"), "FAQ section present");
ok(a.contentAr.includes("## ابدأ التطبيق العملي"), "CTA section present");
ok(a.contentAr.includes("## أشهر 5 أخطاء"), "five modeling mistakes section present");
// No invented clause / equation numbers inside the standards (owner rule).
ok(
  !/(clause|البتند|بند رقم|§|\beq\.?\s*\d|equation\s*\d|IEC 60909-0:2016\s*,?\s*\d+\.\d+)/i.test(a.contentAr),
  "no clause/equation numbers attributed to the standards"
);
ok(a.contentAr.includes("دليل إصدارك"), "ETAP version-specific specifics deferred to the version guide (review-note discipline)");

// ── 4. SEO meta budget ──────────────────────────────────────────────────────
ok(/^\/articles\/[a-z0-9-]+$/.test(URL_PATH), `slug URL-safe: ${URL_PATH}`);
ok(a.excerptAr.length >= 140 && a.excerptAr.length <= 160, `meta description length ${a.excerptAr.length} within 140-160`);
const META_TITLE = "تيار القصر Short Circuit في ETAP: IEC 60909 وIEEE C37 | أحمد إيتاب";
ok(META_TITLE.length <= 70, `display title ${META_TITLE.length} chars (<= 70, brand included)`);
const serverSource = readFileSync(new URL("../api/lib/seo-meta.ts", import.meta.url), "utf-8");
const clientSource = readFileSync(new URL("../src/pages/ArticleDetail.tsx", import.meta.url), "utf-8");
ok(serverSource.includes(`"${a.slug}": {`) && serverSource.includes(META_TITLE), "server ARTICLE_META_OVERRIDES pins the title");
ok(clientSource.includes(`"${a.slug}": {`) && clientSource.includes(META_TITLE), "client ARTICLE_META_OVERRIDES mirrors the title (document.title == raw-HTML title)");

// ── 5. references — only officially verified sources ────────────────────────
const refs = [
  "IEC 60909-0:2016",
  "IEEE Std 3002.3-2018",
  "IEEE Std C37.010-2016",
  "IEEE Std 551-2006",
  "https://webstore.iec.ch/en/publication/24100",
  "https://standards.ieee.org/ieee/3002.3/4774",
  "https://standards.ieee.org/ieee/C37.010/5807",
  "https://standards.ieee.org/standard/551-2006.html",
  "https://etap.com/product/short-circuit-software",
  "https://etap.com/docs/default-source/brochures/fact-sheets/short-circuit.pdf",
];
ok(refs.every((r) => a.contentAr.includes(r)), "References carry the verified official sources verbatim");
ok(
  !/https?:\/\/(?!standards\.ieee\.org|webstore\.iec\.ch|etap\.com|ahmedelbaz\.qzz\.io|www\.youtube\.com\/@AhmedEtap)[^\s]+/i.test(a.contentAr),
  "no fake/unverified external URLs"
);
ok(!a.contentAr.includes("github.com/ahmedetap"), "no dead GitHub targets (profile/repo verified HTTP 404 on 2026-12-26)");

// ── 6. real internal links (course + the two previously published articles) ──
const hrefs = splitTextWithLinks(a.contentAr)
  .filter((s) => s.type === "link")
  .map((s) => s.href);
for (const internal of ["/courses/etap-complete-course", "/articles/etap-load-flow-convergence", "/articles/etap-power-system-analysis-guide"]) {
  ok(hrefs.includes(internal), `body carries the internal link ${internal}`);
}
const rendered = renderArticleContentHtml(a.contentAr);
ok(rendered.includes(`<a href="/courses/etap-complete-course"`), "raw-HTML prerender emits a real <a href> to the course page");
ok(rendered.includes(`<a href="/articles/etap-load-flow-convergence"`) && rendered.includes(`<a href="/articles/etap-power-system-analysis-guide"`), "raw-HTML prerender emits real <a href> links to both previous articles");

// ── 7. CTA + attribution ─────────────────────────────────────────────────────
ok(a.contentAr.includes("https://www.youtube.com/@AhmedEtap"), "CTA links the official YouTube channel");
ok(a.contentAr.includes("ahmedetap@ahmedelbaz.qzz.io"), "official contact inbox present");
ok(a.authorName.includes("أحمد الباز") && a.authorName.includes("Ahmed ETAP"), `author attribution: ${a.authorName}`);

// ── 8. llms.txt integration + static sitemap fallback ───────────────────────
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
    publishedAt: new Date("2026-12-31T00:00:00Z"),
  }],
  faqs: [],
});
ok(llmsOut.includes("أحدث المقالات الهندسية"), "llms.txt articles section active");
ok(llmsOut.includes(`[${a.titleAr}](https://ahmedelbaz.qzz.io${URL_PATH})`), "llms.txt links the new article canonically");
ok(llmsOut.includes("(2026-12-31)"), "llms.txt stamps the article date");
const sitemap = readFileSync(new URL("../public/sitemap.xml", import.meta.url), "utf-8");
ok(sitemap.includes(`<loc>https://ahmedelbaz.qzz.io${URL_PATH}</loc>`), "fallback sitemap lists the article");
ok(/articles\/etap-short-circuit-iec-60909-vs-ieee-c37[\s\S]{0,80}?<lastmod>2026-12-31<\/lastmod>/.test(sitemap), "fallback sitemap lastmod = publish date (2026-12-31)");

// ── 9. wired into the boot seed ─────────────────────────────────────────────
const dbInitSource = readFileSync(new URL("../api/lib/db-init.ts", import.meta.url), "utf-8");
ok(
  dbInitSource.includes("article-etap-short-circuit-iec-60909-vs-ieee-c37.js") && dbInitSource.includes("ETAP_SHORT_CIRCUIT_ARTICLE"),
  "db-init.ts imports the seed (insert-if-missing at boot)"
);

console.log(failures === 0 ? "\nSHORT-CIRCUIT ARTICLE VALIDATOR: ALL CHECKS PASSED ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
