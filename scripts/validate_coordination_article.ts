/**
 * PROTECTIVE-DEVICE-COORDINATION ARTICLE VALIDATOR — validates the third
 * owner-commissioned article
 * (db/seed-content/article-etap-protective-device-coordination-tcc.ts)
 * against every publishing contract BEFORE it reaches production:
 *   1. FAQ pairs extract cleanly (FAQPage JSON-LD source == visible text).
 *   2. The device comparison table parses with a consistent 5-column width.
 *   3. No raw HTML / placeholders / fabricated clause-or-equation numbers,
 *      and no en dash between digits (bidi hygiene for the RTL body).
 *   4. SEO meta budget: display title within budget, description 140–160.
 *   5. References list only the officially verified sources (live URLs).
 *   6. Real internal links: course page + the three previously published
 *      articles (no link to an unpublished slug).
 *   7. CTA carries the official YouTube channel + official inbox (no dead links).
 *   8. llms.txt + static fallback sitemap carry the article (lastmod = publish date).
 *   9. db-init seeds it; the SEO meta override exists server- AND client-side.
 *  10. RTL contract (owner directive 2027-01-03): the raw-HTML prerender
 *      isolates letter-sign-digit expressions as <bdi dir="ltr">, and the
 *      article page takes its direction from the displayed text.
 * Exits 1 on any violation.
 */
import { readFileSync } from "node:fs";

import { ETAP_PROTECTIVE_COORDINATION_ARTICLE } from "../db/seed-content/article-etap-protective-device-coordination-tcc.js";
import { extractArticleFaq, renderArticleContentHtml } from "../api/lib/seo-meta.js";
import { renderLlmsTxt } from "../api/lib/geo-llms.js";
import { resolveArticleLocale } from "../src/lib/article-locale.js";
import { splitTextWithLinks } from "../src/lib/richtext-links.js";
import { parsePipeTableBlock, isPipeTableBlock } from "../src/lib/richtext-tables.js";

let failures = 0;
const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "PASS" : "FAIL"} — ${label}`);
  if (!cond) failures++;
};

const a = ETAP_PROTECTIVE_COORDINATION_ARTICLE;
const URL_PATH = `/articles/${a.slug}`;
const PUBLISH_DATE = "2027-01-03";

// ── 1. FAQ extraction (5 search-intent questions) ─────────────────────────────
const faq = extractArticleFaq(a.contentAr);
ok(faq.length === 5, `FAQ pairs extracted: ${faq.length} (expected 5)`);
ok(faq.every((p) => p.question && p.answer), "every FAQ pair has both question and answer");
ok(faq.every((p) => a.contentAr.includes(p.question) && a.contentAr.includes(p.answer)), "schema text == visible text (pairs come from the body verbatim)");

// ── 2. comparison table ─────────────────────────────────────────────────────
// the device comparison table is the 5-column one (the article also carries
// the 3-column ANSI device-number table, checked separately below)
const tableBlock = a.contentAr
  .split(/\n{2,}/)
  .find((b) => isPipeTableBlock(b) && b.includes("المعاملات القابلة للضبط"));
const ansiBlock = a.contentAr.split(/\n{2,}/).find((b) => isPipeTableBlock(b) && b.includes("الوظيفة"));
const ansiTable = ansiBlock ? parsePipeTableBlock(ansiBlock) : null;
ok(ansiTable !== null && ansiTable.rows.length === 9, `ANSI device-number table rows: ${ansiTable?.rows.length} (expected 9)`);
ok(
  Boolean(ansiTable) && ["27", "49", "50", "51", "51V", "59", "67", "79", "87"].every((n) => ansiTable!.rows.some((r) => r[0] === n)),
  "ANSI table lists 27, 49, 50, 51, 51V, 59, 67, 79, 87"
);
ok(Boolean(tableBlock), "comparison table block present");
const table = tableBlock ? parsePipeTableBlock(tableBlock) : null;
ok(table !== null && table.header.length === 5, `table parses with 5 columns (got ${table?.header.length})`);
ok(table !== null && table.rows.length === 4, `table body rows: ${table?.rows.length} (expected 4)`);
const tableJson = JSON.stringify(table);
ok(
  tableJson.includes("MCCB") && tableJson.includes("ACB") && tableJson.includes("Fuse") && tableJson.includes("50/51") && tableJson.includes("ZSI"),
  "table covers LV MCCB/ACB, HV/MV fuse, digital 50/51 relay and ZSI"
);
ok(
  Boolean(table) && ["المعاملات القابلة للضبط", "التطبيق النموذجي", "نقاط القوة", "مزالق التنسيق"].every((h) => table!.header.some((c) => c.includes(h))),
  "table columns: adjustable parameters, typical application, key strengths, coordination pitfalls"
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
ok(a.contentAr.includes("## سير العمل داخل ETAP Star خطوة بخطوة"), "step-by-step workflow section present");
// No invented clause / equation numbers inside the standards (owner rule).
ok(
  !/(clause|البتند|بند رقم|§|\beq\.?\s*\d|equation\s*\d|IEC 60255-151:2009\s*,?\s*\d+\.\d+)/i.test(a.contentAr),
  "no clause/equation numbers attributed to the standards"
);
ok(a.contentAr.includes("دليل إصدارك"), "ETAP version-specific specifics deferred to the version guide (review-note discipline)");
// Bidi hygiene: an en dash between digits reorders inside an RTL paragraph.
ok(!/\d\u2013\d/.test(a.contentAr), "no en dash between digits (keeps numeric ranges intact in the RTL body)");
// The IEEE curve is quoted in its FORM only — constants stay in the standard's own table.
ok(a.contentAr.includes("t = TD × (A/(M^p - 1) + B)") && !/A = 0\.0515|B = 0\.114/.test(a.contentAr), "IEEE C37.112 curve given as an equation form without restated constants");
ok(a.contentAr.includes("IEC 60255-151:2009") && a.contentAr.includes("IEEE Std 242-2001") && a.contentAr.includes("Inactive-Reserved"), "standards named by official number with the Buff Book status note");

// ── 4. SEO meta budget ──────────────────────────────────────────────────────
ok(/^\/articles\/[a-z0-9-]+$/.test(URL_PATH), `slug URL-safe: ${URL_PATH}`);
ok(a.excerptAr.length >= 140 && a.excerptAr.length <= 160, `meta description length ${a.excerptAr.length} within 140-160`);
const META_TITLE = "Protective Device Coordination في ETAP Star: TCC Curves | أحمد إيتاب";
ok(META_TITLE.length <= 70, `display title ${META_TITLE.length} chars (<= 70, brand included)`);
ok(["ETAP Star", "Protective Device Coordination", "TCC Curves"].every((k) => META_TITLE.includes(k)), "display title carries the three target phrases");
const serverSource = readFileSync(new URL("../api/lib/seo-meta.ts", import.meta.url), "utf-8");
const clientSource = readFileSync(new URL("../src/pages/ArticleDetail.tsx", import.meta.url), "utf-8");
ok(serverSource.includes(`"${a.slug}": {`) && serverSource.includes(META_TITLE), "server ARTICLE_META_OVERRIDES pins the title");
ok(clientSource.includes(`"${a.slug}": {`) && clientSource.includes(META_TITLE), "client ARTICLE_META_OVERRIDES mirrors the title (document.title == raw-HTML title)");

// ── 5. references — only officially verified sources ────────────────────────
const refs = [
  "IEEE Std 242-2001",
  "IEEE 3000 Standards Collection",
  "IEEE 3004",
  "IEEE Std 3004.1-2013",
  "IEEE Std C37.112-2018",
  "IEEE Std C37.2",
  "IEC 60255-151:2009",
  "https://standards.ieee.org/ieee/242/426/",
  "https://standards.ieee.org/products-programs/ieee-3000/",
  "https://standards.ieee.org/ieee/3004.1/5235",
  "https://standards.ieee.org/ieee/C37.112/7036",
  "https://webstore.iec.ch/en/publication/1166",
  "https://etap.com/product/overcurrent-protection-selectivity",
  "https://etap.com/product/star-protective-device-coordination-software",
];
ok(refs.every((r) => a.contentAr.includes(r)), "References carry the verified official sources verbatim");
ok(
  !/https?:\/\/(?!standards\.ieee\.org|webstore\.iec\.ch|etap\.com|ahmedelbaz\.qzz\.io|www\.youtube\.com\/@AhmedEtap)[^\s]+/i.test(a.contentAr),
  "no fake/unverified external URLs"
);
ok(!a.contentAr.includes("github.com/ahmedetap"), "no dead GitHub targets (profile/repo verified HTTP 404 on 2026-12-26)");

// ── 6. real internal links (course + the three published articles) ──────────
const hrefs = splitTextWithLinks(a.contentAr)
  .filter((s) => s.type === "link")
  .map((s) => s.href);
for (const internal of [
  "/courses/etap-complete-course",
  "/articles/etap-load-flow-convergence",
  "/articles/etap-power-system-analysis-guide",
  "/articles/etap-short-circuit-iec-60909-vs-ieee-c37",
]) {
  ok(hrefs.includes(internal), `body carries the internal link ${internal}`);
}
ok(!hrefs.some((h) => h.includes("arc-flash")), "no link to an unpublished slug (arc-flash article is not live)");
const rendered = renderArticleContentHtml(a.contentAr);
ok(rendered.includes(`<a href="/courses/etap-complete-course"`), "raw-HTML prerender emits a real <a href> to the course page");
ok(
  ["etap-load-flow-convergence", "etap-power-system-analysis-guide", "etap-short-circuit-iec-60909-vs-ieee-c37"].every((slug) => rendered.includes(`<a href="/articles/${slug}"`)),
  "raw-HTML prerender emits real <a href> links to the three previous articles"
);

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
    publishedAt: new Date(`${PUBLISH_DATE}T00:00:00Z`),
  }],
  faqs: [],
});
ok(llmsOut.includes("أحدث المقالات الهندسية"), "llms.txt articles section active");
ok(llmsOut.includes(`[${a.titleAr}](https://ahmedelbaz.qzz.io${URL_PATH})`), "llms.txt links the new article canonically");
ok(llmsOut.includes(`(${PUBLISH_DATE})`), "llms.txt stamps the article date");
const sitemap = readFileSync(new URL("../public/sitemap.xml", import.meta.url), "utf-8");
ok(sitemap.includes(`<loc>https://ahmedelbaz.qzz.io${URL_PATH}</loc>`), "fallback sitemap lists the article");
ok(new RegExp(`${a.slug}[\\s\\S]{0,80}?<lastmod>${PUBLISH_DATE}</lastmod>`).test(sitemap), `fallback sitemap lastmod = publish date (${PUBLISH_DATE})`);

// ── 9. wired into the boot seed ─────────────────────────────────────────────
const dbInitSource = readFileSync(new URL("../api/lib/db-init.ts", import.meta.url), "utf-8");
ok(
  dbInitSource.includes("article-etap-protective-device-coordination-tcc.js") && dbInitSource.includes("ETAP_PROTECTIVE_COORDINATION_ARTICLE"),
  "db-init.ts imports the seed (insert-if-missing at boot)"
);

// ── 10. RTL contract (owner directive 2027-01-03) ────────────────────────────
ok(
  rendered.includes(`<bdi dir="ltr" style="white-space:nowrap;">t = (k × β) / ((I/Is)^α - 1)</bdi>`) &&
    rendered.includes(`<bdi dir="ltr" style="white-space:nowrap;">t = TD × (A/(M^p - 1) + B)</bdi>`),
  "raw-HTML prerender isolates both curve equations as intact <bdi dir=\"ltr\"> runs"
);
ok(
  rendered.includes(`<bdi dir="ltr">IEEE Std 242-2001 (IEEE Buff Book) — IEEE Recommended Practice for Protection and Coordination of Industrial and Commercial Power Systems</bdi>`) &&
    rendered.includes(`<bdi dir="ltr">https://standards.ieee.org/ieee/242/426/</bdi>`),
  "reference line: English title and URL each stay intact left-to-right runs around the Arabic status note"
);
const locale = resolveArticleLocale("en", { titleAr: a.titleAr, titleEn: a.titleEn, excerptAr: a.excerptAr, excerptEn: a.excerptEn, contentAr: a.contentAr, contentEn: null });
ok(locale.content.dir === "rtl" && locale.content.text === a.contentAr, "English UI resolves the Arabic-only body to dir=rtl (article-locale)");
ok(locale.title.dir === "ltr" && locale.excerpt.dir === "ltr", "English title/excerpt keep dir=ltr in the English UI");
ok(
  clientSource.includes("resolveArticleLocale(lang, a)") && clientSource.includes("dir={locale.content.dir}") && clientSource.includes("lang={langCodeFor(locale.content.dir)}"),
  "ArticleDetail.tsx takes title/excerpt/body direction from the displayed text (never the UI language)"
);

console.log(failures === 0 ? "\nPROTECTIVE-COORDINATION ARTICLE VALIDATOR: ALL CHECKS PASSED ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
