/**
 * /ar/ ROUTES — PHASE 1 regression tests (server + hreflang, owner brief
 * 2026-12-28). The dedicated Arabic variants must serve raw HTML whose
 * language declaration, meta blocks, og:locale and canonical all agree — the
 * SAME raw-HTML ↔ post-JS consistency contract the 2026-12-28 lang/SEO
 * unification established for the English defaults, now extended to /ar/*.
 *
 * Only DB-independent routes are exercised here (the DB-backed routes are
 * covered by seo-meta.coverage.test.ts's mocked loaders).
 */
import { describe, expect, it } from "vitest";

import {
  arPathFor,
  applySeoToHtml,
  isKnownSpaRoute,
  isNoindexPath,
  resolveRouteSeo,
  splitArPath,
} from "./seo-meta";

const BASE = "https://ahmedelbaz.qzz.io";

// Byte-identical to what the pages render at language=ar (Home.tsx /
// About.tsx Seo props) and to the owner's literals in ROUTE_META_AR.
const AR_HOME_TITLE = "أحمد إيتاب — م. أحمد الباز | كورسات ETAP وهندسة القوى بالعربي";
const AR_ABOUT_TITLE = "عن أحمد إيتاب — م. أحمد الباز | مهندس نظم قوى ومدرّس ETAP";

describe("splitArPath / arPathFor — the /ar namespace mapping", () => {
  it("maps /ar to the home route and /ar/about to /about", () => {
    expect(splitArPath("/ar")).toEqual({ isAr: true, enPath: "/" });
    expect(splitArPath("/ar/about")).toEqual({ isAr: true, enPath: "/about" });
    expect(splitArPath("/about")).toEqual({ isAr: false, enPath: "/about" });
    expect(splitArPath("/articles/etap-load-flow-basics")).toEqual({
      isAr: false,
      enPath: "/articles/etap-load-flow-basics",
    });
  });

  it("round-trips every supported pair", () => {
    expect(arPathFor("/")).toBe("/ar");
    expect(arPathFor("/about")).toBe("/ar/about");
    expect(splitArPath(arPathFor("/faq"))).toEqual({ isAr: true, enPath: "/faq" });
  });
});

describe("isKnownSpaRoute — Arabic twins of the public static routes", () => {
  it("accepts /ar and every public static Arabic twin", () => {
    for (const p of ["/ar", "/ar/about", "/ar/courses", "/ar/articles", "/ar/references", "/ar/faq", "/ar/verify", "/ar/terms", "/ar/privacy", "/ar/refund"]) {
      expect(isKnownSpaRoute(p)).toBe(true);
    }
  });

  it("keeps private areas English-only — /ar/dashboard is a real 404", () => {
    expect(isKnownSpaRoute("/ar/dashboard")).toBe(false);
    expect(isKnownSpaRoute("/ar/admin")).toBe(false);
    expect(isKnownSpaRoute("/ar/login")).toBe(false);
  });

  it("detail slugs have no Arabic twin in phase 1 (no hreflang → no 404 pair)", () => {
    expect(isKnownSpaRoute("/ar/courses/etap-basics")).toBe(false);
    expect(isKnownSpaRoute("/ar/articles/etap-load-flow-basics")).toBe(false);
    expect(isKnownSpaRoute("/ar/verify/ABC-123")).toBe(false);
  });

  it("English routes behave exactly as before the /ar/ layer", () => {
    expect(isKnownSpaRoute("/")).toBe(true);
    expect(isKnownSpaRoute("/about")).toBe(true);
    expect(isKnownSpaRoute("/courses/etap-basics")).toBe(true);
    expect(isKnownSpaRoute("/dashboard")).toBe(true);
    expect(isKnownSpaRoute("/not-a-real-route")).toBe(false);
  });

  it("Arabic twins of public routes stay indexable", () => {
    expect(isNoindexPath("/ar/about")).toBe(false);
    expect(isNoindexPath("/ar/terms")).toBe(false);
  });
});

describe("resolveRouteSeo — Arabic variant meta contract", () => {
  it("/ar carries the owner's Arabic home title, AR canonical and the hreflang triple", async () => {
    const seo = await resolveRouteSeo("/ar");
    expect(seo.title).toBe(AR_HOME_TITLE);
    expect(seo.canonical).toBe(`${BASE}/ar`);
    expect(seo.htmlLang).toBe("ar");
    expect(seo.alternates).toEqual([
      { hreflang: "en", href: `${BASE}/` },
      { hreflang: "ar", href: `${BASE}/ar` },
      { hreflang: "x-default", href: `${BASE}/` },
    ]);
  });

  it("/ar/about is byte-identical to what About.tsx renders at language=ar", async () => {
    const seo = await resolveRouteSeo("/ar/about");
    expect(seo.title).toBe(AR_ABOUT_TITLE);
    expect(seo.canonical).toBe(`${BASE}/ar/about`);
    expect(seo.htmlLang).toBe("ar");
  });

  it("the English twins gain the same hreflang triple with the EN canonical", async () => {
    const seo = await resolveRouteSeo("/about");
    expect(seo.canonical).toBe(`${BASE}/about`);
    expect(seo.htmlLang).toBe("en");
    expect(seo.alternates).toEqual([
      { hreflang: "en", href: `${BASE}/about` },
      { hreflang: "ar", href: `${BASE}/ar/about` },
      { hreflang: "x-default", href: `${BASE}/about` },
    ]);
  });

  it("noindex/private and detail routes never declare alternates", async () => {
    expect((await resolveRouteSeo("/dashboard")).alternates).toBeUndefined();
    expect((await resolveRouteSeo("/courses/etap-basics")).alternates).toBeUndefined();
    expect((await resolveRouteSeo("/articles/etap-load-flow-basics")).alternates).toBeUndefined();
  });
});

describe("applySeoToHtml — raw HTML language contract", () => {
  const TEMPLATE = `<!doctype html><html lang="en" dir="ltr" data-lang="en"><head><title>Old</title>
<meta name="description" content="old" />
<meta property="og:locale" content="en_US" />
<meta property="og:locale:alternate" content="ar_EG" />
</head><body></body></html>`;

  it("EN routes keep the en/ltr html tag, en_US og:locale and gain the hreflang triple", async () => {
    const seo = await resolveRouteSeo("/about");
    const out = applySeoToHtml(TEMPLATE, seo, { noindex: false, verifications: {} });
    expect(out).toContain('<html lang="en" dir="ltr" data-lang="en">');
    expect(out).toContain('<meta property="og:locale" content="en_US" />');
    expect(out).toContain('<meta property="og:locale:alternate" content="ar_EG" />');
    expect(out).toContain(`<link rel="alternate" hreflang="en" href="${BASE}/about" />`);
    expect(out).toContain(`<link rel="alternate" hreflang="ar" href="${BASE}/ar/about" />`);
    expect(out).toContain(`<link rel="alternate" hreflang="x-default" href="${BASE}/about" />`);
  });

  it("AR routes flip lang/dir/data-lang together, swap og:locale and keep an AR canonical", async () => {
    const seo = await resolveRouteSeo("/ar/about");
    const out = applySeoToHtml(TEMPLATE, seo, { noindex: false, verifications: {} });
    expect(out).toContain('<html lang="ar" dir="rtl" data-lang="ar">');
    expect(out).not.toContain('<html lang="en"');
    expect(out).toContain('<meta property="og:locale" content="ar_EG" />');
    expect(out).toContain('<meta property="og:locale:alternate" content="en_US" />');
    expect(out).toContain(`<title>${seo.title}</title>`);
    expect(out).toContain(`<link rel="canonical" href="${BASE}/ar/about" />`);
    expect(out).toContain(`<link rel="alternate" hreflang="ar" href="${BASE}/ar/about" />`);
    expect(out).toContain(`<link rel="alternate" hreflang="en" href="${BASE}/about" />`);
  });

  it("is idempotent — re-applying never duplicates the hreflang links", async () => {
    const seo = await resolveRouteSeo("/ar");
    const once = applySeoToHtml(TEMPLATE, seo, { noindex: false, verifications: {} });
    const twice = applySeoToHtml(once, seo, { noindex: false, verifications: {} });
    expect(twice.match(/hreflang=/g)?.length).toBe(3);
  });

  it("html tag rewriting is exact — no stale attributes survive the AR flip", async () => {
    const seo = await resolveRouteSeo("/ar");
    const out = applySeoToHtml(TEMPLATE, seo, { noindex: false, verifications: {} });
    expect(out.match(/<html[^>]*>/)?.[0]).toBe('<html lang="ar" dir="rtl" data-lang="ar">');
    expect(out.match(/<html[^>]*data-lang="en"/)).toBeNull();
  });
});
