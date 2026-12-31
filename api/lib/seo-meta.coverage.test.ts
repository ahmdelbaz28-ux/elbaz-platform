/**
 * Coverage tests for api/lib/seo-meta.ts — server-side per-route meta.
 *
 * Extends the existing seo-routes/seo-jsonld suites with: the robots
 * directive table, robots.txt output, the DB-backed route resolution
 * (courses / articles / FAQ via a mocked drizzle connection, including the
 * degrade-to-static failure path) and the full HTML rewriting contract of
 * applySeoToHtml.
 *
 * The DB loaders use dynamic imports; the mocks below intercept the same
 * module ids seo-meta resolves (api/queries/connection.js, @db/schema,
 * drizzle-orm). The first test runs the "DB down" degradation BEFORE any
 * success warms the module's 5-minute caches, then fake-clock-advances past
 * the 30s backoff and warms the caches for the rest of the file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  courseRows: [] as CourseFixture[],
  articleRows: [] as Array<Record<string, unknown>>,
  faqRows: [] as Array<Record<string, unknown>>,
  failNext: false,
}));

vi.mock("../queries/connection.js", () => ({
  db: {
    select: () => ({
      from: (table: { __table?: string }) => ({
        where: () => {
          const rows =
            table?.__table === "courses"
              ? db.courseRows
              : table?.__table === "articles"
                ? db.articleRows
                : db.faqRows;
          const result = Object.assign([...rows], {
            limit: async () => rows,
          });
          return {
            orderBy: () => {
              if (db.failNext) throw new Error("db connection refused");
              return result;
            },
            // ✅ OWNER DIRECTIVE (2026-12-27): articleSlugPublished issues a
            // where(...).limit(1) existence probe without orderBy — answered
            // from the same fixture rows.
            limit: async (n: number) => {
              if (db.failNext) throw new Error("db connection refused");
              return rows.slice(0, n);
            },
          };
        },
      }),
    }),
  },
}));

vi.mock("@db/schema", () => ({
  courses: { __table: "courses" },
  articles: { __table: "articles" },
  faqEntries: { __table: "faq" },
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({ __op: "eq" }),
  and: () => ({ __op: "and" }),
  asc: () => ({ __op: "asc" }),
  desc: () => ({ __op: "desc" }),
}));

import {
  applySeoToHtml,
  articleSlugPublished,
  bestDescription,
  buildRobotsTxt,
  buildRouteStaticContentHtml,
  isKnownSpaRoute,
  isNoindexPath,
  jsonLdSafeStringify,
  resolveRouteSeo,
  robotsDirectiveFor,
  SEO_BASE_URL,
  type RouteSeo,
} from "./seo-meta";

interface CourseFixture {
  slug: string;
  titleEn: string;
  titleAr: string;
  shortDescEn: string | null;
  shortDescAr: string | null;
  descriptionEn: string | null;
  descriptionAr: string | null;
  level: string;
  isPremium: boolean;
  price: string;
  durationHours: number;
  rating: string;
  reviewCount: number;
  studentCount: number;
  thumbnail: string | null;
  updatedAt: Date | null;
}

function course(over: Partial<CourseFixture> = {}): CourseFixture {
  return {
    slug: "etap-basics",
    titleEn: "ETAP Basics",
    titleAr: "أساسيات ETAP",
    shortDescEn: "Learn ETAP from scratch",
    shortDescAr: "<p>شرح <b>عملي</b> للتحميل الكهربي</p>",
    descriptionEn: null,
    descriptionAr: null,
    level: "beginner",
    isPremium: true,
    price: "250.00",
    durationHours: 12,
    rating: "4.5",
    reviewCount: 21,
    studentCount: 300,
    thumbnail: "/img/course.png",
    updatedAt: null,
    ...over,
  };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const BASE = "https://ahmedelbaz.qzz.io";

describe("robotsDirectiveFor — the private-area matrix", () => {
  it("blocks following for strict private user areas", () => {
    for (const path of ["/dashboard", "/profile", "/support", "/wishlist", "/journey", "/documents", "/admin"]) {
      expect(robotsDirectiveFor(path)).toBe("noindex, nofollow");
    }
  });

  it("blocks following for certificate/verify results and admin tab deep links", () => {
    expect(robotsDirectiveFor("/certificate/ELZ-2026-001")).toBe("noindex, nofollow");
    expect(robotsDirectiveFor("/verify/ABC123")).toBe("noindex, nofollow");
    expect(robotsDirectiveFor("/admin/users")).toBe("noindex, nofollow");
  });

  it("keeps auth pages followable while noindexed", () => {
    expect(robotsDirectiveFor("/login")).toBe("noindex, follow");
    expect(robotsDirectiveFor("/register")).toBe("noindex, follow");
    expect(robotsDirectiveFor("/reset-password")).toBe("noindex, follow");
  });
});

describe("isKnownSpaRoute / isNoindexPath — route classification", () => {
  it("accepts every dynamic detail shape and rejects deeper paths", () => {
    expect(isKnownSpaRoute("/courses/etap")).toBe(true);
    expect(isKnownSpaRoute("/certificate/ELZ-1")).toBe(true);
    expect(isKnownSpaRoute("/verify/X-9")).toBe(true);
    expect(isKnownSpaRoute("/courses/etap/modules")).toBe(false);
    expect(isKnownSpaRoute("/references/deep/file")).toBe(false);
  });

  it("noindexes individual certificate/verify results but not the verify landing", () => {
    expect(isNoindexPath("/verify")).toBe(false);
    expect(isNoindexPath("/verify/ELZ-1")).toBe(true);
    expect(isNoindexPath("/certificate/ELZ-1")).toBe(true);
    expect(isNoindexPath("/courses")).toBe(false);
  });
});

describe("resolveRouteSeo — DB degradation (runs before any cache is warm)", () => {
  it("falls back to static meta for every loader when the DB is unreachable", async () => {
    db.failNext = true;
    vi.useFakeTimers();
    try {
      const courses = await resolveRouteSeo("/courses");
      expect(courses.title).toBe("Courses | أحمد إيتاب — م. أحمد الباز"); // English site default
      expect(courses.jsonLd).toEqual([]); // ItemList skipped, page still served

      const faq = await resolveRouteSeo("/faq");
      expect(faq.jsonLd).toEqual([]);

      const article = await resolveRouteSeo("/articles/anything");
      expect(article.ogType).toBe("website"); // home fallback meta
      expect(article.canonical).toBe(`${BASE}/articles/anything`);

      // advance past the 30s failure backoff so the healthy rows below load
      db.failNext = false;
      db.courseRows = [course(), course({ slug: "free-course", isPremium: false, price: "0", rating: "0", durationHours: 0, thumbnail: null, shortDescAr: null, shortDescEn: null, descriptionAr: "وصف <i>كامل</i> احتياطي", titleAr: "" })];
      db.articleRows = [
        {
          slug: "etap-guide",
          titleEn: "ETAP Guide",
          titleAr: "دليل ETAP",
          excerptAr: null,
          excerptEn: null,
          contentAr: "<p>مقدمة <strong>عن أنظمة القوى</strong> وتحليل الأعطال</p>",
          coverImage: "/img/cover.jpg",
          updatedAt: null,
        },
        {
          slug: "protection",
          titleEn: "Protection Basics",
          titleAr: "أساسيات الحماية",
          excerptAr: "ملخص المقال هنا",
          excerptEn: "English excerpt",
          contentAr: "<p>body</p>",
          coverImage: null,
          updatedAt: null,
        },
      ];
      db.faqRows = [
        {
          questionEn: "How do I pay?",
          questionAr: "كيف أدفع؟",
          answerEn: "Vodafone Cash or InstaPay.",
          answerAr: "<p>فودافون كاش <b>أو</b> انستاباي.</p>",
        },
      ];
      vi.advanceTimersByTime(31_000);
      // warm the module caches (5-min TTL) for the rest of the suite
      await resolveRouteSeo("/courses");
      await resolveRouteSeo("/articles/etap-guide");
      await resolveRouteSeo("/faq");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("resolveRouteSeo — DB-backed routes", () => {
  it("builds full Course JSON-LD for a known course slug", async () => {
    const seo = await resolveRouteSeo("/courses/etap-basics");
    expect(seo.title).toBe("أساسيات ETAP | أحمد إيتاب — م. أحمد الباز");
    expect(seo.description).toBe("شرح عملي للتحميل الكهربي"); // HTML stripped
    expect(seo.ogType).toBe("article");
    expect(seo.canonical).toBe(`${BASE}/courses/etap-basics`);
    expect(seo.ogImage).toBe(`${BASE}/img/course.png`);
    expect(seo.keywords).toContain("أساسيات ETAP");

    const [courseLd, breadcrumb] = seo.jsonLd as Array<Record<string, unknown>>;
    expect(courseLd["@type"]).toBe("Course");
    expect(courseLd.name).toBe("أساسيات ETAP");
    expect((courseLd.offers as Record<string, unknown>)).toMatchObject({
      category: "Paid",
      price: "250.00",
      priceCurrency: "EGP",
    });
    expect(courseLd.aggregateRating).toMatchObject({ ratingValue: 4.5, reviewCount: 21 });
    expect(courseLd.timeRequired).toBe("PT12H");
    expect(courseLd.educationalLevel).toBe("beginner");
    expect(breadcrumb["@type"]).toBe("BreadcrumbList");
    expect((breadcrumb.itemListElement as Array<Record<string, unknown>>)[2].item).toBe(
      `${BASE}/courses/etap-basics`,
    );
  });

  it("omits optional Course fields for a free, unrated course and falls back through the description chain", async () => {
    const seo = await resolveRouteSeo("/courses/free-course");
    const courseLd = seo.jsonLd[0] as Record<string, unknown>;
    expect(courseLd.aggregateRating).toBeUndefined(); // rating "0"
    expect(courseLd.timeRequired).toBeUndefined(); // durationHours 0
    expect((courseLd.offers as Record<string, unknown>)).toMatchObject({ category: "Free", price: "0" });
    expect(courseLd.image).toBe(`${BASE}/logo.png`); // no thumbnail
    // shortDesc null → descriptionAr fallback (HTML stripped)
    expect(seo.description).toBe("وصف كامل احتياطي");
    expect(seo.ogImage).toBe(`${BASE}/og-image.png`);
    expect(courseLd.name).toBe("ETAP Basics"); // titleAr empty → titleEn used
  });

  it("builds the courses ItemList from the live course table", async () => {
    const seo = await resolveRouteSeo("/courses");
    const list = seo.jsonLd[0] as Record<string, unknown>;
    expect(list["@type"]).toBe("ItemList");
    expect(list.numberOfItems).toBe(2);
    expect((list.itemListElement as Array<Record<string, unknown>>)[0].url).toBe(
      `${BASE}/courses/etap-basics`,
    );
  });

  it("builds article meta with the excerpt→content description chain", async () => {
    const seo = await resolveRouteSeo("/articles/etap-guide");
    expect(seo.title).toBe("دليل ETAP | أحمد إيتاب — م. أحمد الباز");
    expect(seo.description).toBe("مقدمة عن أنظمة القوى وتحليل الأعطال"); // content stripped
    expect(seo.ogImage).toBe(`${BASE}/img/cover.jpg`);
    expect(seo.ogType).toBe("article");
    // ✅ GEO (2026-12-23): jsonLd[0] is now the Article schema (author +
    // publisher), BreadcrumbList follows.
    const article = seo.jsonLd[0] as Record<string, unknown>;
    expect(article["@type"]).toBe("Article");
    // ✅ ENTITY LINKING (2026-12-31): author/publisher are @id references to
    // the site-wide #person / #organization nodes (index.html) — the same
    // canonical entities the owner pinned, never an inline re-definition.
    expect(article.author).toEqual({ "@id": "https://ahmedelbaz.qzz.io/#person" });
    expect(article.publisher).toEqual({ "@id": "https://ahmedelbaz.qzz.io/#organization" });
    const breadcrumb = seo.jsonLd[1] as Record<string, unknown>;
    expect(breadcrumb["@type"]).toBe("BreadcrumbList");
  });

  it("prefers the article excerpt and falls back to the og default image", async () => {
    const seo = await resolveRouteSeo("/articles/protection");
    expect(seo.description).toBe("ملخص المقال هنا");
    expect(seo.ogImage).toBe(`${BASE}/og-image.png`);
  });

  it("builds FAQPage JSON-LD with stripped answers for /faq", async () => {
    const seo = await resolveRouteSeo("/faq");
    const faq = seo.jsonLd[0] as Record<string, unknown>;
    expect(faq["@type"]).toBe("FAQPage");
    expect((faq.mainEntity as Array<Record<string, unknown>>)[0]).toEqual({
      "@type": "Question",
      name: "كيف أدفع؟",
      acceptedAnswer: { "@type": "Answer", text: "فودافون كاش أو انستاباي." },
    });
  });

  it("returns the WebSite+SearchAction graph for the home route", async () => {
    const seo = await resolveRouteSeo("/");
    expect(seo.canonical).toBe(`${BASE}/`);
    const site = seo.jsonLd[0] as Record<string, unknown>;
    expect(site["@type"]).toBe("WebSite");
    expect((site.potentialAction as Record<string, unknown>)["@type"]).toBe("SearchAction");
    // ✅ GEO (2026-12-23): the home FAQPage is built from the SAME hardcoded
    // strings the page renders (HOMEPAGE_FAQS ↔ Home.tsx faqData) — always
    // present, DB-independent, and byte-identical to the visible FAQ text.
    const faq = seo.jsonLd[1] as Record<string, unknown>;
    expect(faq["@type"]).toBe("FAQPage");
    const questions = (faq.mainEntity as Array<Record<string, unknown>>).map((q) => q.name);
    expect(questions).toContain("ما مدة الوصول للكورس بعد الشراء؟");
    expect(questions).toContain("ما هي طرق الدفع المتاحة؟");
    expect(questions).toHaveLength(5);
  });

  it("uses short private titles for noindex routes with the exact robots directive", async () => {
    const login = await resolveRouteSeo("/login");
    expect(login.title).toBe("Log In | أحمد إيتاب — م. أحمد الباز"); // English site default
    expect(login.robots).toBe("noindex, follow"); // auth pages keep follow
    expect(login.jsonLd).toEqual([]);

    const adminTab = await resolveRouteSeo("/admin/users");
    expect(adminTab.robots).toBe("noindex, nofollow");
    expect(adminTab.jsonLd).toEqual([]);
  });

  it("uses the generic private title for unnamed noindex detail routes", async () => {
    const seo = await resolveRouteSeo("/verify/ELZ-2026-XYZ");
    expect(seo.title).toBe("Ahmed Etap");
    expect(seo.robots).toBe("noindex, nofollow");
  });

  it("serves the static public route metas", async () => {
    const refs = await resolveRouteSeo("/references");
    expect(refs.title).toContain("Engineering References"); // English site default
    expect(refs.keywords).toBeDefined();
    expect(refs.ogType).toBe("website");
    const terms = await resolveRouteSeo("/terms");
    expect(terms.title).toContain("Terms & Conditions"); // English site default
  });

  it("serves the /about entity route meta (owner brief step 4)", async () => {
    const about = await resolveRouteSeo("/about");
    expect(about.title).toBe("About — Who is Ahmed Etap? | أحمد إيتاب — م. أحمد الباز");
    expect(about.description).toContain("Who is Ahmed Etap? Eng. Ahmed Elbaz");
    expect(about.canonical).toBe(`${BASE}/about`);
    expect(about.ogType).toBe("website");
    // indexable (not in NOINDEX_ROUTES)
    expect(about.robots).toBeUndefined();
  });

  it("falls back to the home meta for unknown slugs and unknown paths", async () => {
    const unknownCourse = await resolveRouteSeo("/courses/not-in-db");
    expect(unknownCourse.ogType).toBe("website");
    expect(unknownCourse.canonical).toBe(`${BASE}/courses/not-in-db`);
    const unknownPath = await resolveRouteSeo("/definitely-not-a-route");
    expect(unknownPath.ogType).toBe("website");
  });
});

describe("applySeoToHtml — HTML rewriting", () => {
  const FULL_HTML = `<!doctype html><html><head><title>Old Title</title>
<meta name="description" content="old description"/>
<meta name="keywords" content="old, keywords"/>
<meta name="robots" content="index, follow"/>
<link rel="canonical" href="https://old.example/x"/>
<meta property="og:title" content="old og"/>
</head><body></body></html>`;

  const seo: RouteSeo = {
    title: 'Course "ETAP" & <Advanced>',
    description: "A description with <html> & \"quotes\"",
    keywords: "etap, قوى كهربية",
    ogType: "article",
    canonical: `${BASE}/courses/etap`,
    ogImage: `${BASE}/img/c.png?w=640&h=360`,
    jsonLd: [{ "@type": "Course", name: "Safe</script><script>alert(1)</script>" }],
  };

  it("replaces every existing tag and HTML-escapes attribute content", () => {
    const out = applySeoToHtml(FULL_HTML, seo, { noindex: false, verifications: {} });
    expect(out).toContain(`<title>${escapeAttr(seo.title)}</title>`);
    expect(out).toContain(`content="${escapeAttr(seo.description)}"`);
    expect(out).toContain(`<meta name="keywords" content="${escapeAttr(seo.keywords ?? "")}" />`);
    expect(out).toContain('<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />');
    expect(out).toContain(`<link rel="canonical" href="${BASE}/courses/etap" />`);
    expect(out).toContain(`<meta property="og:title" content="${escapeAttr(seo.title)}" />`);
    expect(out).not.toContain("Old Title");
    expect(out).not.toContain("old description");
  });

  it("injects og/twitter image tags plus title/description/url/type OG set", () => {
    const out = applySeoToHtml(FULL_HTML, seo, { noindex: false, verifications: {} });
    expect(out).toContain(`<meta property="og:image" content="${escapeAttr(seo.ogImage ?? "")}" />`);
    expect(out).toContain(`<meta name="twitter:image" content="${escapeAttr(seo.ogImage ?? "")}" />`);
    expect(out).toContain(`<meta property="og:description" content="${escapeAttr(seo.description)}" />`);
    expect(out).toContain(`<meta property="og:url" content="${seo.canonical}" />`);
    expect(out).toContain('<meta property="og:type" content="article" />');
    expect(out).toContain('<meta name="twitter:title" content=');
    expect(out).toContain('<meta name="twitter:description" content=');
  });

  it("injects missing tags before </head> when the template lacks them", () => {
    const minimal = "<html><head><title>Only</title></head><body></body></html>";
    const out = applySeoToHtml(minimal, seo, { noindex: false, verifications: {} });
    expect(out).toContain(`<meta name="description" content="${escapeAttr(seo.description)}" />`);
    expect(out).toContain(`<meta name="keywords" content="${escapeAttr(seo.keywords ?? "")}" />`);
    expect(out).toContain(`<link rel="canonical" href="${seo.canonical}" />`);
    expect(out).toContain('<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />');
  });

  it("rewrites the REAL description tag — never tag-shaped text inside an HTML comment", () => {
    // Regression (2026-12-31): index.html once carried the literal text of a
    // removed tag inside a comment. The unanchored pattern matched that
    // comment first, so every route kept the generic description in the raw
    // HTML that crawlers read.
    const hijacked = `<!doctype html><html><head><title>Old Title</title>
<!-- the duplicated <meta name="description" lang="ar"> was removed -->
    <meta name="description" content="generic site default" />
</head><body></body></html>`;
    const out = applySeoToHtml(hijacked, seo, { noindex: false, verifications: {} });
    expect(out).toContain(`<meta name="description" content="${escapeAttr(seo.description)}" />`);
    expect(out).not.toContain('content="generic site default"');
    // the comment survives untouched
    expect(out).toContain('<meta name="description" lang="ar"> was removed');
    const realTags = out.match(new RegExp(String.raw`^[ \t]*<meta\s+name="description"[^>]*?>`, "gim")) ?? [];
    expect(realTags).toHaveLength(1);
  });

  it("honours a per-route robots directive when noindex is requested", () => {
    const out = applySeoToHtml(FULL_HTML, { ...seo, robots: "noindex, nofollow" }, { noindex: true, verifications: {} });
    expect(out).toContain('<meta name="robots" content="noindex, nofollow" />');
    const follow = applySeoToHtml(FULL_HTML, seo, { noindex: true, verifications: {} });
    expect(follow).toContain('<meta name="robots" content="noindex, follow" />');
  });

  it("injects search-engine verification meta tags when configured", () => {
    const out = applySeoToHtml(FULL_HTML, seo, {
      noindex: false,
      verifications: { google: "g-token", bing: "b-token" },
    });
    expect(out).toContain('<meta name="google-site-verification" content="g-token" />');
    expect(out).toContain('<meta name="msvalidate.01" content="b-token" />');
  });

  it("injects JSON-LD scripts with script-context-safe serialization", () => {
    const out = applySeoToHtml(FULL_HTML, seo, { noindex: false, verifications: {} });
    expect(out).toContain('<script type="application/ld+json" data-route-jsonld="true">');
    const script = out.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(script).toBe(jsonLdSafeStringify(seo.jsonLd[0]));
    expect(script).not.toContain("</script");
  });
});

describe("buildRobotsTxt + SEO_BASE_URL", () => {
  it("allows crawling, blocks private areas and declares the sitemap", () => {
    const txt = buildRobotsTxt();
    expect(txt.split("\n")[0]).toBe("User-agent: *");
    expect(txt).toContain("Allow: /");
    for (const blocked of ["/api/", "/dashboard", "/admin", "/certificate/"]) {
      expect(txt).toContain(`Disallow: ${blocked}`);
    }
    expect(txt).toContain("User-agent: Googlebot");
    expect(txt).toContain("User-agent: Bingbot");
    expect(txt).toContain(`Sitemap: ${BASE}/sitemap.xml`);
  });

  it("exposes the canonical base URL", () => {
    expect(SEO_BASE_URL).toBe(BASE);
  });
});

/** Local mirror of the module's attribute escaping for exact-match assertions. */
function escapeAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

describe("bestDescription — rich-results description gate (2026-12-24)", () => {
  const LONG_AR =
    "أتقن برنامج ETAP لتحليل أنظمة الطاقة بما في ذلك تدفق الأحمال والدوائر القصيرة وقوس الكهرباء وتنسيق الريليه.";

  it("skips a thin shortDesc and surfaces the full descriptionAr (real DB data only)", () => {
    const out = bestDescription(["أصبح خبير ETAP", LONG_AR, null, null], 280, "FB");
    expect(out).toBe(LONG_AR);
  });

  it("still honors a proper shortDesc when it meets the minimum length", () => {
    const good = "كورس عملي شامل على ETAP يغطي تدفق الأحمال والقصر على الدوائر وقوس العطل ومكتبة ETAP Library بالعربي خطوة بخطوة مع شهادة موثقة.";
    expect(good.length).toBeGreaterThanOrEqual(80);
    const out = bestDescription([good, LONG_AR], 280, "FB");
    expect(out).toBe(good);
  });

  it("falls back to the longest candidate when none meets the minimum", () => {
    const out = bestDescription(["قصير", "وصف أطول قليلاً هنا"], 280, "FB");
    expect(out).toBe("وصف أطول قليلاً هنا");
  });

  it("uses the fallback when all candidates are empty", () => {
    expect(bestDescription([null, "", undefined], 280, "FB")).toBe("FB");
  });

  it("respects the cap and never returns HTML", () => {
    const html = "<p>" + "نص طويل جداً ".repeat(40) + "</p>";
    const out = bestDescription([html, LONG_AR], 60, "FB");
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out).not.toContain("<p>");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ✅ OWNER DIRECTIVE (2026-12-27): published articles are OPEN READING while
// non-published slugs answer 404. The LIVE slug probe + the unavailable
// prerender block pin both halves of the contract.
// ─────────────────────────────────────────────────────────────────────────────
describe("articleSlugPublished — owner directive (publish → instantly readable)", () => {
  it("true for a published slug (live DB probe, not the 5-min prerender cache)", async () => {
    db.articleRows = [{ id: 1, slug: "qa-open-reading-test" }];
    await expect(articleSlugPublished("qa-open-reading-test")).resolves.toBe(true);
  });

  it("false for a draft / never-published slug", async () => {
    db.articleRows = [];
    await expect(articleSlugPublished("qa-draft-never-published")).resolves.toBe(false);
  });

  it("fails OPEN (true) on a DB error — a blip never 404s a real article", async () => {
    db.articleRows = [{ id: 1, slug: "qa-open-reading-test" }];
    db.failNext = true;
    try {
      await expect(articleSlugPublished("qa-open-reading-test")).resolves.toBe(true);
    } finally {
      db.failNext = false;
    }
  });
});

describe("buildRouteStaticContentHtml — article lanes (owner directive 2026-12-27)", () => {
  it("published slug → full article prerender block (title + byline + content)", async () => {
    db.articleRows = [
      {
        slug: "qa-open-reading-test",
        titleEn: "Open Reading Test",
        titleAr: "اختبار القراءة المفتوحة",
        excerptAr: "ملخص الاختبار",
        excerptEn: null,
        contentAr: "<p>هذه فقرة سرية من المسودة — يجب ألا تظهر للعامة قبل النشر.</p>",
        coverImage: null,
        updatedAt: null,
      },
    ];
    // Bust whatever article cache earlier suites warmed, then reload.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(31 * 60 * 1000);
      const html = await buildRouteStaticContentHtml("/articles/qa-open-reading-test");
      expect(html).toContain("اختبار القراءة المفتوحة");
      expect(html).toContain("بقلم أحمد إيتاب — م. أحمد الباز");
      expect(html).toContain("هذه فقرة سرية من المسودة");
    } finally {
      vi.useRealTimers();
    }
  });

  it("✅ task 3 (2026-12-27): slug published AFTER the cache warmed → FULL prerender on the very next request (live-miss fallback, no 5-min wait)", async () => {
    // 1. Warm the cache with ONLY the old article (cache holds a stale snapshot).
    db.articleRows = [
      {
        slug: "qa-already-cached",
        titleEn: "Already Cached",
        titleAr: "مقال قديم في الكاش",
        excerptAr: null,
        excerptEn: null,
        contentAr: "<p>نص المقال القديم.</p>",
        coverImage: null,
        updatedAt: null,
      },
    ];
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(31 * 60 * 1000);
      await buildRouteStaticContentHtml("/articles/qa-already-cached");
      // 2. A NEW article is published seconds later — present in the DB but
      //    NOT in the warm cache snapshot. (The loose fake-DB answers probes
      //    from the fixture array, so the published DB state is expressed by
      //    replacing the rows; the warm cache keeps holding the OLD row, which
      //    is exactly the fresh-publish window this test pins.)
      db.articleRows = [
        {
          slug: "qa-freshly-published",
          titleEn: "Freshly Published",
          titleAr: "مقال نُشر للتو",
          excerptAr: "مقتطف طازج",
          excerptEn: null,
          contentAr: "<p>نص المقال الطازج بالكامل.</p>",
          coverImage: null,
          updatedAt: null,
        },
      ];
      // 3. The very next request (same instant, cache NOT expired) must serve
      //    the full prerender from the live row — zero 5-minute window.
      const html = await buildRouteStaticContentHtml("/articles/qa-freshly-published");
      expect(html).toContain("مقال نُشر للتو");
      expect(html).toContain("نص المقال الطازج بالكامل");
      expect(html).toContain("بقلم أحمد إيتاب — م. أحمد الباز");
      expect(html).not.toContain("المقال غير متاح");
      // (The cached-article regression path is pinned by the "published slug →
      // full article prerender block" test above — the loose fake DB answers
      // every live probe with the first fixture row, so a second live-lane
      // slug can't be simulated here.)
    } finally {
      vi.useRealTimers();
    }
  });

  it("non-published slug → the honest «المقال غير متاح» block (matches the React state)", async () => {
    db.articleRows = [];
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(31 * 60 * 1000);
      const html = await buildRouteStaticContentHtml("/articles/qa-draft-never-published");
      expect(html).toContain("المقال غير متاح");
      expect(html).toContain("ربما تم حذف المقال أو أنه غير منشور بعد");
      expect(html).not.toContain("qa-draft-never-published");
    } finally {
      vi.useRealTimers();
    }
  });
});
