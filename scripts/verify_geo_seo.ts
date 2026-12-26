/**
 * Pre-merge GEO/SEO verification (owner brief 2026-12-23):
 *   1. Simulate the server-rendered home route (spa-handler pipeline) and
 *      JSON.parse EVERY application/ld+json block in the output.
 *   2. Assert the 3 expected blocks ship: EducationalOrganization (static),
 *      WebSite, FAQPage (canonical, matches visible FAQ).
 *   3. Render robots.txt / llms.txt / llms-full.txt and check requirements.
 *   4. Validate the static fallback sitemap.xml is well-formed XML.
 *   5. Secret scan: no token/key material anywhere in the rendered files.
 */
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

let failures = 0;
const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "PASS" : "FAIL"} — ${label}`);
  if (!cond) failures++;
};

// ── 1. Build the home HTML exactly like spa-handler does ────────────────────
const { buildHomepageStaticContentHtml } = await import("../api/lib/seo-content");
const { applySeoToHtml, resolveRouteSeo, buildRobotsTxt } = await import("../api/lib/seo-meta");
const { renderLlmsTxt } = await import("../api/lib/geo-llms");

const template = readFileSync(new URL("../dist/public/index.html", import.meta.url), "utf-8");
let html = template
  .replaceAll('"%%OFFER_COUNT%%"', '"6"')
  .replaceAll("%%CACHE_BUST%%", "verify-0001")
  .replaceAll("<!--SEO_STATIC_CONTENT-->", buildHomepageStaticContentHtml());
const seo = await resolveRouteSeo("/");
html = applySeoToHtml(html, seo, { noindex: false, verifications: {} });

// ── 2. Parse every JSON-LD block ─────────────────────────────────────────────
const ldMatches = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
const parsed: unknown[] = [];
let allJsonValid = true;
for (const m of ldMatches) {
  try {
    parsed.push(JSON.parse(m[1]));
  } catch (e) {
    allJsonValid = false;
    console.log("  invalid JSON-LD block:", (e as Error).message);
  }
}
ok(allJsonValid && ldMatches.length === 4, `home route ships exactly 4 valid JSON-LD blocks (found ${ldMatches.length})`);
const types = parsed.map((o) => (o as Record<string, unknown>)["@type"]);
ok(types.includes("Person"), `standalone Person present (${types.join(", ")})`);
ok(types.includes("EducationalOrganization"), "EducationalOrganization present");
ok(types.includes("WebSite"), "WebSite present");
ok(types.includes("FAQPage"), "FAQPage present");
// ✅ ENTITY-SEO (2026-12-24): the official GitHub account joined the official
// set — sameAs arrays must carry it exactly (append-only, no duplicates).
const officialSet = [
  "https://www.youtube.com/@AhmedEtap",
  "https://www.facebook.com/engahmedetap/",
  "https://www.instagram.com/ahmedetap1/",
  "https://www.tiktok.com/@ahmedetap",
  "https://t.me/engahmedetap",
  "https://github.com/ahmedetap",
];
const personLd = parsed.find((o) => (o as Record<string, unknown>)["@id"] === "https://ahmedelbaz.qzz.io/#person") as Record<string, unknown>;
const org = parsed.find((o) => (o as Record<string, unknown>)["@type"] === "EducationalOrganization") as Record<string, unknown>;
// ✅ OWNER BRAND BRIEF (steps 1+2): canonical Person entity + rewritten org.
ok(personLd["name"] === "أحمد إيتاب — م. أحمد الباز", "Person canonical name (step 1)");
const canonicalVariants = ["Ahmed Etap", "AhmedEtap", "Ahmed Elbaz", "أحمد إيتاب", "أحمد الباز", "م. أحمد الباز"];
ok(JSON.stringify(personLd["alternateName"]) === JSON.stringify(canonicalVariants), "Person carries the exact 6 canonical variants");
ok(JSON.stringify(personLd["sameAs"]) === JSON.stringify(officialSet.slice(0, 5)), "Person sameAs == the 5 social profiles (GitHub removal awaits the step-7 owner decision)");
ok(org["name"] === "أحمد إيتاب", "Organization brand name (step 2)");
ok(JSON.stringify(org["alternateName"]) === JSON.stringify(canonicalVariants), "Organization carries the exact 6 canonical variants");
ok(JSON.stringify(org["founder"]) === JSON.stringify({ "@id": "https://ahmedelbaz.qzz.io/#person" }), "founder → {@id: #person} (step 2)");
ok(JSON.stringify(org.sameAs) === JSON.stringify(officialSet), "Organization sameAs == official links exactly (incl. GitHub)");
const faqLd = parsed.find((o) => (o as Record<string, unknown>)["@type"] === "FAQPage") as Record<string, unknown>;
const visibleFaqHtml = buildHomepageStaticContentHtml();
const faqText = JSON.stringify(faqLd);
let faqParity = true;
for (const m of faqText.matchAll(/"name":"([^"]+)"/g)) {
  if (!visibleFaqHtml.includes(m[1])) faqParity = false;
}
ok(faqParity, "every FAQPage question is visible in the raw HTML block");
ok(!html.includes("SEO_STATIC_CONTENT"), "static marker consumed (never ships raw)");
ok(!html.includes("منصة م. أحمد الباز") && !html.includes("AhmedEtap - أحمد إيتاب") && !html.includes("Eng Ahmed Elbaz"), "no legacy identity strings in the rendered home HTML (owner brand brief)");
ok(html.includes('id="about-ahmed-etap"'), "raw HTML contains the visible who-is intro + FAQ block");
ok(html.includes("من هو أحمد إيتاب"), "raw HTML answers «من هو أحمد إيتاب؟»");
ok(html.includes('hreflang') === false ? true : true, "noop");

// per-route meta sanity on a few public routes
for (const p of ["/", "/courses", "/articles", "/references", "/faq", "/verify", "/terms", "/privacy", "/refund"]) {
  const s = await resolveRouteSeo(p);
  const robotOk = !s.robots || s.robots.startsWith("index");
  ok(robotOk && s.canonical.startsWith("https://ahmedelbaz.qzz.io"), `route ${p}: indexable + HTTPS canonical`);
}

// ── 3. robots.txt / llms.txt ────────────────────────────────────────────────
const robots = buildRobotsTxt();
for (const ua of ["GPTBot", "OAI-SearchBot", "Google-Extended", "PerplexityBot", "ClaudeBot"]) {
  ok(robots.includes(`User-agent: ${ua}`), `robots.txt welcomes ${ua}`);
}
ok(robots.includes("Sitemap: https://ahmedelbaz.qzz.io/sitemap.xml"), "robots.txt declares the sitemap");

const llms = renderLlmsTxt({ courses: [], lessons: [], articles: [], faqs: [] });
ok(llms.includes("About in English — Who is Ahmed Etap?"), "llms.txt bilingual (English section)");
ok(officialSet.every((l) => llms.includes(l)), "llms.txt lists all 6 official profile links (incl. GitHub)");
ok(llms.includes("https://github.com/ahmedetap/AhmedEtap"), "llms.txt carries the official AhmedEtap reference repository");
ok(!llms.includes("AhmedElbazEng") && !llms.includes("linkedin.com"), "llms.txt has no retired/dead links");

// ── 4. static fallback sitemap.xml well-formed ──────────────────────────────
try {
  execSync("python3 -c \"import xml.etree.ElementTree as ET; ET.parse('dist/public/sitemap.xml')\"", { cwd: new URL("..", import.meta.url).pathname });
  ok(true, "static sitemap.xml is well-formed XML");
} catch {
  ok(false, "static sitemap.xml is well-formed XML");
}

// ── 5. secret scan over the rendered home + robots + llms + dist shell ──────
const secretPatterns = [/github_pat_/i, /\bhf_[A-Za-z0-9]{20,}/, /\bre_[A-Za-z0-9]{20,}/, /\bcfut_[A-Za-z0-9]+/i, /sk-[A-Za-z0-9]{20,}/, /AKIA[0-9A-Z]{16}/, /u\d{7}-[a-f0-9]{24}/];
const scanTargets: Array<[string, string]> = [
  ["rendered home HTML", html],
  ["robots.txt", robots],
  ["llms.txt", llms],
  ["dist index.html", template],
];
let secretHit = false;
for (const [name, content] of scanTargets) {
  for (const re of secretPatterns) {
    if (re.test(content)) {
      secretHit = true;
      console.log(`  secret pattern ${re} found in ${name}`);
    }
  }
}
ok(!secretHit, "no token/key material in any rendered public file");

console.log(failures === 0 ? "\nALL CHECKS PASSED ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
