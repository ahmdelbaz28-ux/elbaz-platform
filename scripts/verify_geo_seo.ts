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
// ✅ OWNER BRAND BRIEF (step 7): exactly the 5 LIVE official profiles — the
// dead GitHub links were removed everywhere (sameAs must stay reachable).
// ✅ OWNER DIRECTIVE (2026-12-27): the owner's live personal LinkedIn profile
// joins the PERSON sameAs (6 links).
// ✅ OWNER DIRECTIVE (2026-12-28, lang/SEO unification): LinkedIn also appears
// in the #organization sameAs (index.html literal) so the
// EducationalOrganization entity matches the Person entity — Person ↔
// Organization parity, 6 links each. This script kept the pre-2026-12-28
// "5 links, PERSON-only" expectation and was red ever since (fixed 2026-12-31).
const officialSet = [
  "https://www.youtube.com/@AhmedEtap",
  "https://www.facebook.com/engahmedetap/",
  "https://www.instagram.com/ahmedetap1/",
  "https://www.tiktok.com/@ahmedetap",
  "https://t.me/engahmedetap",
];
const personSet = [...officialSet, "https://www.linkedin.com/in/ahmedetap"];
const personLd = parsed.find((o) => (o as Record<string, unknown>)["@id"] === "https://ahmedelbaz.qzz.io/#person") as Record<string, unknown>;
const org = parsed.find((o) => (o as Record<string, unknown>)["@type"] === "EducationalOrganization") as Record<string, unknown>;
// ✅ OWNER BRAND BRIEF (steps 1+4): canonical Person entity + the owner-pinned
// EXACT EducationalOrganization JSON (@id #organization, 3 alternateName).
ok(personLd["name"] === "أحمد إيتاب — م. أحمد الباز", "Person canonical name (step 1)");
const canonicalVariants = ["Ahmed Etap", "AhmedEtap", "Ahmed Elbaz", "أحمد إيتاب", "أحمد الباز", "م. أحمد الباز"];
ok(JSON.stringify(personLd["alternateName"]) === JSON.stringify(canonicalVariants), "Person carries the exact 6 canonical variants");
ok(JSON.stringify(personLd["sameAs"]) === JSON.stringify(personSet), "Person sameAs == the 6 LIVE official profiles (step 7 + 2026-12-27 personal LinkedIn)");
ok(org["@id"] === "https://ahmedelbaz.qzz.io/#organization", "Organization pinned to @id #organization (step 4)");
ok(org["name"] === "Ahmed Etap — م. أحمد الباز", "Organization carries the owner-pinned name (step 4)");
ok(JSON.stringify(org["alternateName"]) === JSON.stringify(["أحمد إيتاب", "Ahmed Etap", "منصة أحمد إيتاب"]), "Organization carries the exact 3 owner-pinned variants (step 4)");
ok(JSON.stringify(org["founder"]) === JSON.stringify({ "@id": "https://ahmedelbaz.qzz.io/#person" }), "founder → {@id: #person} (step 4)");
ok(org["logo"] === "https://ahmedelbaz.qzz.io/logo-circle.png", "Organization logo (step 4)");
ok(org["email"] === "ahmedetap@ahmedelbaz.qzz.io", "Organization official inbox (step 4)");
ok(JSON.stringify(org.sameAs) === JSON.stringify(personSet), "Organization sameAs == the 6 LIVE official links == Person sameAs (Person ↔ Organization parity, owner directive 2026-12-28)");
const faqLd = parsed.find((o) => (o as Record<string, unknown>)["@type"] === "FAQPage") as Record<string, unknown>;
const visibleFaqHtml = buildHomepageStaticContentHtml();
const faqText = JSON.stringify(faqLd);
let faqParity = true;
for (const m of faqText.matchAll(/"name":"([^"]+)"/g)) {
  if (!visibleFaqHtml.includes(m[1])) faqParity = false;
}
ok(faqParity, "every FAQPage question is visible in the raw HTML block");
ok(!html.includes("SEO_STATIC_CONTENT"), "static marker consumed (never ships raw)");
// ✅ SEO FIX (2026-12-31): the per-route description must land on the REAL
// tag. A tag-shaped string inside an index.html comment once hijacked the
// rewrite, so every route kept the generic site default in its raw HTML.
// /faq is used because its description differs from the static default (the
// home route's description is byte-identical to it by the owner's design).
const faqSeo = await resolveRouteSeo("/faq");
const faqHtml = applySeoToHtml(template, faqSeo, { noindex: false, verifications: {} });
const realDescriptions = faqHtml.match(/^[ \t]*<meta\s+name="description"[^>]*>/gim) ?? [];
const expectedDescription = faqSeo.description
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;");
ok(realDescriptions.length === 1, `route /faq raw HTML carries exactly one real description tag (found ${realDescriptions.length})`);
ok(realDescriptions.length === 1 && realDescriptions[0].includes(`content="${expectedDescription}"`), "real description tag carries the route description (regression: comment text once hijacked the rewrite)");
ok(realDescriptions.length === 1 && !realDescriptions[0].includes("Master electrical engineering with professional courses"), "real description tag is not the generic site default");
ok(!template.includes('<meta name="description" lang'), "index.html carries no tag-shaped text inside comments");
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
ok(personSet.every((l) => llms.includes(l)), "llms.txt lists all 6 LIVE official profile links (step 7 + 2026-12-27 personal LinkedIn)");
ok(!llms.includes("github.com"), "llms.txt has no dead GitHub targets (step 7)");
const linkedinTargets = llms.match(/linkedin\.com[^")\s]*/g) ?? [];
ok(!llms.includes("AhmedElbazEng") && linkedinTargets.every((u) => u === "linkedin.com/in/ahmedetap"), "llms.txt carries ONLY the owner's live personal LinkedIn (no retired/dead links)");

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
