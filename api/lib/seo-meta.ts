/**
 * SEO META MODULE — Server-side per-route meta generation
 *
 * The frontend is a React SPA: every route is served the same index.html,
 * which historically carried ONE static set of meta tags (title/description/
 * canonical pointing at "/") for ALL routes. Google mostly indexes the raw
 * HTML it fetches, so every deep route looked like a duplicate of the home
 * page — a serious indexing/ranking problem.
 *
 * This module gives the SPA handler real per-route SEO:
 *   - English-first (site default) title + description + keywords per route,
 *     byte-identical to what React's SEO.tsx renders at the default
 *     language — raw HTML and post-JS DOM agree (owner directive 2026-12-28).
 *     Arabic strings are applied client-side ONLY after an explicit user
 *     switch, and later by dedicated /ar/ routes (i18n routing plan).
 *   - Exact canonical URL per route (also emitted as a `Link` HTTP header to
 *     fight the HuggingFace Spaces injected `rel=canonical` header that
 *     points at huggingface.co — that header actively tells Google NOT to
 *     index the custom domain)
 *   - Rich JSON-LD per route: WebSite(+SearchAction), ItemList, Course,
 *     BreadcrumbList, FAQPage (data pulled live from the DB, cached)
 *   - `noindex` + X-Robots-Tag for private/utility routes
 *
 * Everything degrades gracefully: if the DB is unreachable we fall back to
 * sensible static meta so pages are never broken by SEO logic.
 */

import { logger as appLogger } from "./logger.js";
import {
  CANONICAL_PERSON_NAME,
  CONTACT_EMAIL,
  HOMEPAGE_FAQS,
  OFFICIAL_LINK_LIST,
  PERSON_ALUMNI_OF,
  PERSON_AR_NAME,
  PERSON_DESCRIPTION_SHORT,
  PERSON_KNOWS_ABOUT,
  PERSON_WORKS_FOR,
  SCHEMA_JOB_TITLE,
  buildHomepageFaqJsonLd,
  buildRouteStaticH1Html,
  buildStaticFooterHtml,
  buildStaticNavHtml,
} from "./seo-content.js";
import { buildYouTubeThumbnailUrl, extractYouTubeId } from "../../src/lib/youtube-url";
import { parsePipeTableBlock } from "../../src/lib/richtext-tables";
import { keepLtrRunOnOneLine, splitInlineArticleText } from "../../src/lib/richtext-inline";

export interface RouteSeo {
  /** <title> text (Arabic-first, bilingual) */
  title: string;
  /** meta description (~150-200 chars) */
  description: string;
  /** meta keywords (minor engines; Google ignores) */
  keywords?: string;
  /** og:type */
  ogType: "website" | "article";
  /** exact canonical URL (base + path, no query) */
  canonical: string;
  /** robots directive — default "index, follow" */
  robots?: string;
  /** Optional route-specific social image (e.g. course thumbnail) */
  ogImage?: string;
  /** JSON-LD objects to inject for this route */
  jsonLd: object[];
  /** ✅ /ar/ ROUTES (phase 1, owner brief 2026-12-28): document language the
   *  raw <html> tag must declare. Defaults to "en" (the site default);
   *  the dedicated /ar/ variants resolve with "ar" so lang/dir/data-lang,
   *  og:locale and the meta blocks all declare the same language. */
  htmlLang?: "en" | "ar";
  /** ✅ /ar/ ROUTES (phase 1): hreflang alternates for the public static
   *  pairs — the full en + ar + x-default set, emitted on BOTH variants so
   *  each page points at the other. Omitted for noindex/private routes and
   *  for detail slugs (courses/articles have no /ar twin in phase 1). */
  alternates?: Array<{ hreflang: string; href: string }>;
}

const BASE_URL = "https://ahmedelbaz.qzz.io";

// ✅ OWNER BRAND BRIEF (step 3): the unified brand signature — the FULL name
// «أحمد إيتاب — م. أحمد الباز» appended to every title that doesn't carry an
// owner-pinned literal. Replaces the retired «أحمد إيتاب — Ahmed Etap» form.
const BRAND_SUFFIX = " | أحمد إيتاب — م. أحمد الباز";
// ─────────────────────────────────────────────────────────────────────────────
// Route classification
// ─────────────────────────────────────────────────────────────────────────────

/** Routes that must NEVER be indexed (private / utility / thin content).
 *  NOTE: "/verify" (certificate verification landing page) stays indexable —
 *  only individual certificate results (/verify/:number) are noindexed. */
const NOINDEX_ROUTES = new Set([
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/dashboard",
  "/profile",
  "/support",
  "/wishlist",
  "/journey",
  "/documents",
  "/admin",
  "/certificate",
]);

/**
 * Every valid SPA route. Anything NOT listed here (and not matching a
 * dynamic pattern) gets HTTP 404 + the SPA HTML, so React still renders
 * the NotFound page for humans while Google correctly sees a 404 —
 * eliminating an infinite soft-404 duplicate space.
 */
const STATIC_ROUTES = new Set([
  "/",
  "/about",
  "/courses",
  "/articles",
  "/references",
  "/faq",
  "/verify",
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/terms",
  "/privacy",
  "/refund",
  "/dashboard",
  "/profile",
  "/support",
  "/wishlist",
  "/journey",
  "/documents",
  "/admin",
]);

const DYNAMIC_ROUTE_PATTERNS: RegExp[] = [
  /^\/courses\/[^/]+$/,
  /^\/articles\/[^/]+$/,
  /^\/certificate\/[^/]+$/,
  /^\/verify\/[^/]+$/,
  // ✅ URL-SYNCED ADMIN TABS (owner report 2026-12-01): every dashboard tab
  // is a real URL now (/admin/users, /admin/payments…) — deep links and
  // refreshes must serve the SPA shell, not the soft-404. Tab slugs are
  // lowercase letters/dashes (ADMIN_TAB_IDS), validated client-side; unknown
  // slugs render the dashboard. Auth still guards the route itself.
  /^\/admin(?:\/[a-z-]+)?$/,
];

/** Is this path a real SPA route? (unknown paths → 404 status) */
export function isKnownSpaRoute(path: string): boolean {
  const { isAr, enPath } = splitArPath(path);
  if (isAr) return AR_SUPPORTED_PATHS.has(enPath);
  if (STATIC_ROUTES.has(path)) return true;
  return DYNAMIC_ROUTE_PATTERNS.some((re) => re.test(path));
}

// ─────────────────────────────────────────────────────────────────────────────
// ✅ /ar/ ROUTES — PHASE 1: server + hreflang (owner brief 2026-12-28)
//
// The /ar-prefixed URLs are DEDICATED ARABIC VERSIONS of the public pages:
// the spa-handler serves the same SPA shell with <html lang="ar" dir="rtl"
// data-lang="ar"> + Arabic title/description + og:locale ar_EG and the
// canonical https://ahmedelbaz.qzz.io/ar<path>, while every public static
// page (both variants) carries the hreflang en + ar + x-default triple.
//
// Scope discipline (phase 1 = server + hreflang only):
//   • Only PUBLIC, indexable, static routes get an Arabic twin — private
//     areas (/dashboard, /admin, …) and noindex details (/verify/:n) do NOT,
//     so /ar/dashboard is a real 404 exactly like any unknown path.
//   • Dynamic detail slugs (/courses/:slug, /articles/:slug) have NO /ar
//     variant in phase 1 — therefore NO hreflang is emitted for them either
//     (a hreflang pointing at a 404 would be worse than none).
//   • The Arabic meta strings are the owner's previous ROUTE_META wording
//     (git history @441cf188) — which the pages render byte-identically at
//     language=ar (Home.tsx / About.tsx / … pass these literals to Seo).
//   • Client mirrors of this table live in src/lib/arRoutes.ts (the server
//     cannot import browser code) and must stay in lockstep.
// ─────────────────────────────────────────────────────────────────────────────

export const AR_PATH_PREFIX = "/ar";

/** Public indexable routes that have a dedicated Arabic variant. */
const AR_SUPPORTED_PATHS = new Set([
  "/",
  "/about",
  "/courses",
  "/articles",
  "/references",
  "/faq",
  "/verify",
  "/terms",
  "/privacy",
  "/refund",
]);

/** Split /ar-prefixed paths: "/ar" → enPath "/"; "/ar/about" → "/about". */
export function splitArPath(path: string): { isAr: boolean; enPath: string } {
  if (path === AR_PATH_PREFIX) return { isAr: true, enPath: "/" };
  if (path.startsWith(`${AR_PATH_PREFIX}/`)) {
    return { isAr: true, enPath: path.slice(AR_PATH_PREFIX.length) || "/" };
  }
  return { isAr: false, enPath: path };
}

/** The /ar twin of an English route: "/" → "/ar", "/about" → "/ar/about". */
export function arPathFor(enPath: string): string {
  return enPath === "/" ? AR_PATH_PREFIX : `${AR_PATH_PREFIX}${enPath}`;
}

/** hreflang triple (en + ar + x-default) for a supported public pair. */
function buildHreflangAlternates(enPath: string): Array<{ hreflang: string; href: string }> {
  const enHref = `${BASE_URL}${enPath === "/" ? "/" : enPath}`;
  return [
    { hreflang: "en", href: enHref },
    { hreflang: "ar", href: `${BASE_URL}${arPathFor(enPath)}` },
    { hreflang: "x-default", href: enHref },
  ];
}

/** Should this path be kept out of search indexes? */
export function isNoindexPath(path: string): boolean {
  if (NOINDEX_ROUTES.has(path)) return true;
  return (
    /^\/certificate\/[^/]+$/.test(path) ||
    /^\/verify\/[^/]+$/.test(path) ||
    // ✅ URL-SYNCED ADMIN TABS: every /admin/<tab> page is owner-only —
    // none of them may ever be indexed (not just the bare /admin).
    /^\/admin(?:\/[a-z-]+)?$/.test(path)
  );
}

/**
 * The exact robots directive for a noindex path.
 * Private user areas also block link-following; auth pages keep follow.
 */
export function robotsDirectiveFor(path: string): string {
  const privateStrict = new Set([
    "/dashboard",
    "/profile",
    "/support",
    "/wishlist",
    "/journey",
    "/documents",
    "/admin",
  ]);
  if (privateStrict.has(path)) return "noindex, nofollow";
  if (/^\/certificate\/[^/]+$/.test(path) || /^\/verify\/[^/]+$/.test(path)) {
    return "noindex, nofollow";
  }
  // ✅ URL-SYNCED ADMIN TABS: /admin/<tab> is private too — block following.
  if (/^\/admin(?:\/[a-z-]+)?$/.test(path)) return "noindex, nofollow";
  return "noindex, follow";
}

// ─────────────────────────────────────────────────────────────────────────────
// Static route meta definitions
// ─────────────────────────────────────────────────────────────────────────────

interface StaticMeta {
  title: string;
  description: string;
  keywords: string;
}

const ROUTE_META: Record<string, StaticMeta> = {
  "/": {
    // ✅ LANG/SEO UNIFICATION (owner directive 2026-12-28): the default meta
    // is the ENGLISH version that actually renders after JS — byte-identical
    // to the static defaults in index.html and to what React's SEO.tsx
    // renders for the home route at the default language (the client appends
    // the same BRAND_SUFFIX to the bare English title). The Arabic brand
    // name is preserved in the title tail and keywords.
    title: "Ahmed Etap — ETAP & Power Systems Courses | أحمد إيتاب — م. أحمد الباز",
    description:
      "Master electrical engineering with professional courses in ETAP, SKM, PowerFactory, and PVSyst.",
    keywords:
      "أحمد إيتاب, AhmedEtap, م أحمد الباز, كورس ETAP بالعربي, تعلم ETAP, Load Flow, Short Circuit, Arc Flash, كورس SKM, DIgSILENT PowerFactory, PVSyst, هندسة قوى كهربية, كورسات كهربية, electrical engineering courses, Ahmed Elbaz",
  },
  "/about": {
    // ✅ LANG/SEO UNIFICATION: English default — byte-identical to the
    // About.tsx Seo props at the default language (title + BRAND_SUFFIX).
    title: `About — Who is Ahmed Etap?${BRAND_SUFFIX}`,
    description:
      "Who is Ahmed Etap? Eng. Ahmed Elbaz — Power Systems Design Engineer and practical ETAP instructor. Hands-on Arabic ETAP training with verifiable certificates.",
    keywords:
      "من نحن, من هو أحمد إيتاب, من هو Ahmed Etap, م. أحمد الباز, أحمد الباز, مدرس ETAP, كورس ETAP بالعربي",
  },
  "/courses": {
    // English default — byte-identical to Courses.tsx Seo props (title + BRAND_SUFFIX).
    title: `Courses${BRAND_SUFFIX}`,
    description: "Explore our premium electrical engineering courses.",
    keywords:
      "كورسات كهربية مجانية, كورس ETAP بالعربي, كورس SKM PowerFactory, كورس PVSyst, كورسات هندسة القوى, electrical courses online",
  },
  "/articles": {
    // English default — byte-identical to Articles.tsx Seo props (title + BRAND_SUFFIX).
    title: `Engineering Articles${BRAND_SUFFIX}`,
    description:
      "Specialized engineering articles — power system analysis, electrical simulation software like ETAP and PowerFactory, and practical lessons for engineers",
    keywords:
      "مقالات هندسة كهربية, مقالات ETAP, أنظمة القوى الكهربية, الحماية الكهربية, تصميم اللوحات, مقالات هندسية بالعربي, electrical engineering articles",
  },
  "/references": {
    // English default — byte-identical to References.tsx Seo props (title + BRAND_SUFFIX).
    title: `Engineering References${BRAND_SUFFIX}`,
    description:
      "Engineering reference library — PDF books, Excel spreadsheets, AutoCAD files, and more",
    keywords:
      "مراجع هندسة كهربية, كتب هندسة كهربية pdf, ملفات هندسية, مراجع قوى كهربية, مراجع ETAP SKM مجانا",
  },
  "/faq": {
    // English default — byte-identical to Faq.tsx Seo props (title + BRAND_SUFFIX).
    title: `Frequently Asked Questions${BRAND_SUFFIX}`,
    description:
      "Answers to the most common questions about courses, payments, and certificates",
    keywords:
      "أسئلة شائعة, كيف اشترك في الكورس, شهادة موثقة, طرق الدفع, فودافون كاش, انستاباي, دعم فني",
  },
  "/verify": {
    // Server-only meta (the /verify page has no client Seo component) — English default.
    title: `Certificate Verification${BRAND_SUFFIX}`,
    description:
      "Verify the authenticity of Eng. Ahmed Elbaz course certificates by certificate number — instant, free verification for employers and organizations.",
    keywords: "التحقق من الشهادات, شهادة موثقة, certificate verification",
  },
  "/terms": {
    // Server-only meta — English default.
    title: `Terms & Conditions${BRAND_SUFFIX}`,
    description:
      "Terms and conditions for using the Ahmed Etap platform: usage rights, account policy, and the mutual obligations between the platform and its users.",
    keywords: "الشروط والأحكام, terms of service",
  },
  "/privacy": {
    // Server-only meta — English default.
    title: `Privacy Policy${BRAND_SUFFIX}`,
    description:
      "Privacy policy for the Ahmed Etap platform: the data we collect, how we use it, and how we protect our users' privacy.",
    keywords: "سياسة الخصوصية, privacy policy",
  },
  "/refund": {
    // Server-only meta — English default.
    title: `Refund & Return Policy${BRAND_SUFFIX}`,
    description:
      "Refund policy for Ahmed Etap courses: eligible refund cases, the refund window, and how to submit a refund request.",
    keywords: "سياسة الاسترداد, استرجاع أموال, refund policy",
  },
};

/** ✅ /ar/ ROUTES (phase 1): Arabic meta for the dedicated Arabic variants.
 *  Owner's literals from the previous ROUTE_META (git @441cf188) — these are
 *  byte-identical to what each page renders at language=ar, preserving the
 *  raw-HTML ↔ post-JS-DOM consistency contract on the /ar/ URLs too. */
const ROUTE_META_AR: Record<string, StaticMeta> = {
  "/": {
    title: "أحمد إيتاب — م. أحمد الباز | كورسات ETAP وهندسة القوى بالعربي",
    description:
      "أحمد إيتاب — م. أحمد الباز: مهندس نظم قوى ومدرّس ETAP بالعربي. كورس ETAP كامل مجانًا، Load Flow و Short Circuit و Arc Flash، وشهادات إتمام موثقة.",
    keywords:
      "أحمد إيتاب, AhmedEtap, م أحمد الباز, كورس ETAP بالعربي, تعلم ETAP, Load Flow, Short Circuit, Arc Flash, كورس SKM, DIgSILENT PowerFactory, PVSyst, هندسة قوى كهربية, كورسات كهربية, electrical engineering courses, Ahmed Elbaz",
  },
  "/about": {
    title: "عن أحمد إيتاب — م. أحمد الباز | مهندس نظم قوى ومدرّس ETAP",
    description:
      "أحمد إيتاب — م. أحمد الباز: مهندس تصميم نظم قوى كهربية ومدرّس ETAP، بكالوريوس هندسة المنصورة 2016، ومشاريع شبكة السعودية وأرامكو.",
    keywords:
      "من نحن, من هو أحمد إيتاب, من هو Ahmed Etap, م. أحمد الباز, أحمد الباز, مدرس ETAP, كورس ETAP بالعربي",
  },
  "/courses": {
    title: "كل كورسات أحمد إيتاب — م. أحمد الباز | ETAP وهندسة القوى بالعربي",
    description:
      "كل كورسات أحمد إيتاب — م. أحمد الباز: ETAP و DIgSILENT PowerFactory و SKM و PVsyst وتصميم اللوحات، بالعربي ومع شهادات إتمام موثقة.",
    keywords:
      "كورسات كهربية مجانية, كورس ETAP بالعربي, كورس SKM PowerFactory, كورس PVSyst, كورسات هندسة القوى, electrical courses online",
  },
  "/articles": {
    title: "مقالات هندسية في القوى الكهربية و ETAP | أحمد إيتاب — م. أحمد الباز",
    description:
      "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP والحماية: خطوات عملية من شغل مشاريع حقيقي.",
    keywords:
      "مقالات هندسة كهربية, مقالات ETAP, أنظمة القوى الكهربية, الحماية الكهربية, تصميم اللوحات, مقالات هندسية بالعربي, electrical engineering articles",
  },
  "/references": {
    title: `المراجع الهندسية والملفات المجانية${BRAND_SUFFIX}`,
    description:
      "مكتبة مراجع هندسية مجانية: كتب وملفات وموارد تعليمية في الهندسة الكهربية وأنظمة القوى الكهربية ومحطات المحولات — تحميل مباشر ومجاني.",
    keywords:
      "مراجع هندسة كهربية, كتب هندسة كهربية pdf, ملفات هندسية, مراجع قوى كهربية, مراجع ETAP SKM مجانا",
  },
  "/faq": {
    title: "الأسئلة الشائعة عن الكورسات والشهادات | أحمد إيتاب — م. أحمد الباز",
    description:
      "أسئلة الطلبة عن كورسات أحمد إيتاب — م. أحمد الباز: التسجيل والدفع والشهادات والوصول للكورس والدعم.",
    keywords:
      "أسئلة شائعة, كيف اشترك في الكورس, شهادة موثقة, طرق الدفع, فودافون كاش, انستاباي, دعم فني",
  },
  "/verify": {
    title: `التحقق من صحة الشهادات${BRAND_SUFFIX}`,
    description:
      "تحقق من صحة شهادات كورسات م. أحمد الباز عبر رقم الشهادة — خدمة تحقق فورية ومجانية لأصحاب العمل والجهات المعنية.",
    keywords: "التحقق من الشهادات, شهادة موثقة, certificate verification",
  },
  "/terms": {
    title: `الشروط والأحكام${BRAND_SUFFIX}`,
    description:
      "الشروط والأحكام الخاصة باستخدام منصة أحمد إيتاب: حقوق الاستخدام، سياسة الحسابات، والالتزامات المتبادلة بين المنصة والمستخدم.",
    keywords: "الشروط والأحكام, terms of service",
  },
  "/privacy": {
    title: `سياسة الخصوصية${BRAND_SUFFIX}`,
    description:
      "سياسة الخصوصية الخاصة بمنصة أحمد إيتاب: البيانات التي نجمعها، كيف نستخدمها، وكيف نحمي خصوصية مستخدمي المنصة.",
    keywords: "سياسة الخصوصية, privacy policy",
  },
  "/refund": {
    title: `سياسة الاسترداد والاسترجاع${BRAND_SUFFIX}`,
    description:
      "سياسة الاسترداد الخاصة بمنصة أحمد إيتاب: حالات استرداد قيمة الكورسات، مدة الاسترجاع، وخطوات تقديم طلب الاسترداد.",
    keywords: "سياسة الاسترداد, استرجاع أموال, refund policy",
  },
};

/** Titles for private/noindex routes (kept short). ✅ LANG/SEO UNIFICATION
 *  (owner directive 2026-12-28): English site default — the Arabic brand
 *  suffix is retained so every <title> still carries the brand identity.
 *  Wishlist/LearningJourney/Documents match their client Seo titles. */
const PRIVATE_TITLES: Record<string, string> = {
  "/login": `Log In${BRAND_SUFFIX}`,
  "/register": `Create Account${BRAND_SUFFIX}`,
  "/forgot-password": `Forgot Password${BRAND_SUFFIX}`,
  "/reset-password": `Reset Password${BRAND_SUFFIX}`,
  "/verify-email": `Verify Email${BRAND_SUFFIX}`,
  "/dashboard": `Dashboard${BRAND_SUFFIX}`,
  "/profile": `Profile${BRAND_SUFFIX}`,
  "/support": `Support${BRAND_SUFFIX}`,
  "/wishlist": `Wishlist${BRAND_SUFFIX}`,
  "/journey": `Learning Journey${BRAND_SUFFIX}`,
  "/documents": `My Documents${BRAND_SUFFIX}`,
  "/admin": `Admin${BRAND_SUFFIX}`,
};

const HOME_FALLBACK = ROUTE_META["/"];

// ─────────────────────────────────────────────────────────────────────────────
// DB-backed lookups (courses for /courses/*, FAQs for /faq) — cached
// ─────────────────────────────────────────────────────────────────────────────

interface CourseRow {
  id: number;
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
  currency?: string;
  durationHours: number;
  rating: string;
  reviewCount: number;
  studentCount: number;
  thumbnail: string | null;
  learningOutcomesAr: string[] | null;
  updatedAt: Date | null;
}

let courseCache: { bySlug: Map<string, CourseRow>; all: CourseRow[]; expiry: number } = {
  bySlug: new Map(),
  all: [],
  expiry: 0,
};

async function loadCourses(): Promise<void> {
  if (Date.now() < courseCache.expiry) return;
  try {
    const { db } = await import("../queries/connection.js");
    const { courses } = await import("@db/schema");
    const { eq, asc } = await import("drizzle-orm");
    const rows = await db
      .select({
        id: courses.id,
        slug: courses.slug,
        titleEn: courses.titleEn,
        titleAr: courses.titleAr,
        shortDescEn: courses.shortDescEn,
        shortDescAr: courses.shortDescAr,
        descriptionEn: courses.descriptionEn,
        descriptionAr: courses.descriptionAr,
        level: courses.level,
        isPremium: courses.isPremium,
        price: courses.price,
        durationHours: courses.durationHours,
        rating: courses.rating,
        reviewCount: courses.reviewCount,
        studentCount: courses.studentCount,
        thumbnail: courses.thumbnail,
        learningOutcomesAr: courses.learningOutcomesAr,
        updatedAt: courses.updatedAt,
      })
      .from(courses)
      .where(eq(courses.isPublished, true))
      .orderBy(asc(courses.sortOrder));

    courseCache = {
      bySlug: new Map(rows.map((r) => [r.slug, r])),
      all: rows,
      expiry: Date.now() + 5 * 60 * 1000,
    };
  } catch (err) {
    // Keep previous cache on error; extend TTL briefly to avoid hammering a
    // failing DB on every request.
    courseCache.expiry = Date.now() + 30 * 1000;
    appLogger.warn("[SEO] Failed to load courses for meta", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

interface ArticleRow {
  slug: string;
  titleEn: string;
  titleAr: string;
  excerptAr: string | null;
  excerptEn: string | null;
  contentAr: string;
  coverImage: string | null;
  publishedAt: Date | null;
  updatedAt: Date | null;
}

/**
 * ✅ OWNER DIRECTIVE (2026-12-27, task 3 acceptance): live single-row fetch
 * for a published slug that MISSED the 5-minute prerender cache — the fresh-
 * publish window. Pairs with articleSlugPublished (the live 404-lane probe):
 * a just-published article must render its FULL prerender block and SEO meta
 * on its very next request, not wait out the cache TTL — the owner acceptance
 * is "publish → instantly readable". One indexed single-row SELECT, the same
 * cost class the 404 lane already pays on every article navigation. Never
 * touches the shared cache. Returns null for draft/unknown slugs and on DB
 * errors (content fails closed; the 404 lane keeps its own fail-open).
 */
async function fetchPublishedArticleLive(slug: string): Promise<ArticleRow | null> {
  try {
    const { db } = await import("../queries/connection.js");
    const { articles } = await import("@db/schema");
    const { and, eq } = await import("drizzle-orm");
    const rows = await db
      .select({
        slug: articles.slug,
        titleEn: articles.titleEn,
        titleAr: articles.titleAr,
        excerptAr: articles.excerptAr,
        excerptEn: articles.excerptEn,
        contentAr: articles.contentAr,
        coverImage: articles.coverImage,
        publishedAt: articles.publishedAt,
        updatedAt: articles.updatedAt,
      })
      .from(articles)
      .where(and(eq(articles.slug, slug), eq(articles.isPublished, true)))
      .limit(1);
    return (rows[0] as ArticleRow | undefined) ?? null;
  } catch (err) {
    appLogger.warn("[SEO] fetchPublishedArticleLive failed", {
      slug,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

let articlesCache: { bySlug: Map<string, ArticleRow>; expiry: number } = {
  bySlug: new Map(),
  expiry: 0,
};

async function loadArticles(): Promise<void> {
  if (Date.now() < articlesCache.expiry) return;
  try {
    const { db } = await import("../queries/connection.js");
    const { articles } = await import("@db/schema");
    const { eq, desc } = await import("drizzle-orm");
    const rows = await db
      .select({
        slug: articles.slug,
        titleEn: articles.titleEn,
        titleAr: articles.titleAr,
        excerptAr: articles.excerptAr,
        excerptEn: articles.excerptEn,
        contentAr: articles.contentAr,
        coverImage: articles.coverImage,
        publishedAt: articles.publishedAt,
        updatedAt: articles.updatedAt,
      })
      .from(articles)
      .where(eq(articles.isPublished, true))
      .orderBy(desc(articles.publishedAt));

    articlesCache = {
      bySlug: new Map(rows.map((r) => [r.slug, r])),
      expiry: Date.now() + 5 * 60 * 1000,
    };
  } catch (err) {
    // Keep previous cache on error; extend TTL briefly to avoid hammering a
    // failing DB on every request.
    articlesCache.expiry = Date.now() + 30 * 1000;
    appLogger.warn("[SEO] Failed to load articles for meta", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * ✅ OWNER DIRECTIVE (2026-12-27): LIVE published-slug existence check for
 * the SPA handler's article 404 lane. Deliberately NOT the 5-minute prerender
 * cache — a freshly published article must become readable on its very next
 * request (owner acceptance: publish → instantly readable, zero setup), so
 * this hits the DB directly with one indexed single-row SELECT on
 * /articles/<slug> navigations only. Fails OPEN (true) on any DB error:
 * availability wins over strictness — a DB blip must never 404 a real
 * article, it just keeps the pre-existing 200 behavior.
 */
export async function articleSlugPublished(slug: string): Promise<boolean> {
  try {
    const { db } = await import("../queries/connection.js");
    const { articles } = await import("@db/schema");
    const { and, eq } = await import("drizzle-orm");
    const rows = await db
      .select({ id: articles.id })
      .from(articles)
      .where(and(eq(articles.slug, slug), eq(articles.isPublished, true)))
      .limit(1);
    return rows.length > 0;
  } catch (err) {
    appLogger.warn("[SEO] articleSlugPublished fail-open", {
      slug,
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

// ✅ GEO (2026-12-23): published lessons per course for the VideoObject
// ItemList injected on course detail pages — AI engines and Google Video
// rich results read verbatim lesson titles + embed URLs from the schema.
interface LessonSeoRow {
  id: number;
  titleEn: string;
  titleAr: string;
  videoUrl: string | null;
  durationMinutes: number | null;
  sortOrder: number;
  isFree: boolean;
  createdAt: Date | null;
}

let lessonsCache: { byCourse: Map<number, LessonSeoRow[]>; expiry: number } = {
  byCourse: new Map(),
  expiry: 0,
};

async function loadLessonsForSeo(): Promise<void> {
  if (Date.now() < lessonsCache.expiry) return;
  try {
    const { db } = await import("../queries/connection.js");
    const { lessons } = await import("@db/schema");
    const { asc, eq } = await import("drizzle-orm");
    const rows = await db
      .select({
        id: lessons.id,
        courseId: lessons.courseId,
        titleEn: lessons.titleEn,
        titleAr: lessons.titleAr,
        videoUrl: lessons.videoUrl,
        durationMinutes: lessons.durationMinutes,
        sortOrder: lessons.sortOrder,
        isFree: lessons.isFree,
        createdAt: lessons.createdAt,
      })
      .from(lessons)
      .where(eq(lessons.isPublished, true))
      .orderBy(asc(lessons.courseId), asc(lessons.sortOrder))
      .limit(600);
    const byCourse = new Map<number, LessonSeoRow[]>();
    for (const row of rows) {
      const { courseId, ...lesson } = row;
      const list = byCourse.get(courseId);
      if (list) list.push(lesson);
      else byCourse.set(courseId, [lesson]);
    }
    lessonsCache = { byCourse, expiry: Date.now() + 5 * 60 * 1000 };
  } catch (err) {
    // Keep previous cache on error; extend TTL briefly to avoid hammering a
    // failing DB on every request.
    lessonsCache.expiry = Date.now() + 30 * 1000;
    appLogger.warn("[SEO] Failed to load lessons for VideoObject meta", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

interface FaqRow {
  questionEn: string;
  questionAr: string;
  answerEn: string;
  answerAr: string;
}

let faqCache: { items: FaqRow[]; expiry: number } = { items: [], expiry: 0 };

async function loadFaqs(): Promise<void> {
  if (Date.now() < faqCache.expiry) return;
  try {
    const { db } = await import("../queries/connection.js");
    const { faqEntries } = await import("@db/schema");
    const { eq, asc } = await import("drizzle-orm");
    const rows = await db
      .select({
        questionEn: faqEntries.questionEn,
        questionAr: faqEntries.questionAr,
        answerEn: faqEntries.answerEn,
        answerAr: faqEntries.answerAr,
      })
      .from(faqEntries)
      .where(eq(faqEntries.isPublished, true))
      .orderBy(asc(faqEntries.sortOrder))
      .limit(30);
    faqCache = { items: rows, expiry: Date.now() + 5 * 60 * 1000 };
  } catch (err) {
    faqCache.expiry = Date.now() + 30 * 1000;
    appLogger.warn("[SEO] Failed to load FAQs for meta", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// JSON-LD builders
// ─────────────────────────────────────────────────────────────────────────────

export function stripHtml(text: string, maxLen = 300): string {
  // Tag-stripping: every "<...>" span becomes a single space. Equivalent to
  // the previous `/<[^>]*>/g` replace (first '>' closes the tag; an unmatched
  // '<' keeps the rest verbatim) but in one linear pass — the regex was
  // quadratic on '<'-heavy input with no closing '>' (Sonar S8786).
  let stripped = "";
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf("<", from);
    if (open === -1) {
      stripped += text.slice(from);
      break;
    }
    const close = text.indexOf(">", open + 1);
    if (close === -1) {
      // No closing '>' ahead — the old regex matched nothing from here on.
      stripped += text.slice(from);
      break;
    }
    stripped += `${text.slice(from, open)} `;
    from = close + 1;
  }
  const clean = stripped
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

/** Minimum meaningful-description length for rich results + snippets. Below
 *  it (e.g. a 14-char "أصبح خبير ETAP" shortDesc) the text is too thin for
 *  Google's Course rich-result requirements and reads as a snippet stub. */
const MIN_DESCRIPTION_CHARS = 80;

/**
 * Picks the best DB-provided description — REAL data only, never invented.
 * Order-stable: the first candidate reaching MIN_DESCRIPTION_CHARS wins
 * (respects admin intent when a proper shortDesc exists); otherwise the
 * LONGEST candidate is used so a thin shortDesc can no longer shadow a
 * full descriptionAr; empty results fall back to the provided text.
 */
export function bestDescription(
  candidates: Array<string | null | undefined>,
  cap: number,
  fallback: string
): string {
  const cleaned = candidates
    .map((v) => (v ? stripHtml(v, cap) : ""))
    .filter((v) => v.length > 0);
  if (cleaned.length === 0) return fallback;
  const good = cleaned.find((v) => v.length >= MIN_DESCRIPTION_CHARS);
  // Initial value = first candidate: the longest non-empty candidate wins
  // (cleaned is non-empty here — the empty case returned above); passing the
  // seed explicitly keeps the reduce total on an empty rest-array (S6959).
  return good ?? cleaned.reduce((a, b) => (b.length > a.length ? b : a), cleaned[0] ?? fallback);
}

function buildWebSiteJsonLd(): object {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    // ✅ OWNER BRAND BRIEF (step 3): the site entity carries the unified
    // brand name; alternateName holds canonical variants only (no invented
    // forms, no retired platform-name variants).
    name: "أحمد إيتاب — Ahmed Etap",
    alternateName: ["AhmedEtap", "Ahmed Elbaz", "أحمد الباز", "م. أحمد الباز"],
    url: `${BASE_URL}/`,
    inLanguage: ["ar", "en"],
    potentialAction: {
      "@type": "SearchAction",
      target: {
        "@type": "EntryPoint",
        urlTemplate: `${BASE_URL}/courses?q={search_term_string}`,
      },
      "query-input": "required name=search_term_string",
    },
  };
}

function buildCourseItemListJsonLd(all: CourseRow[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "كورسات الهندسة الكهربية — أحمد إيتاب",
    itemListOrder: "https://schema.org/ItemListOrderAscending",
    numberOfItems: all.length,
    itemListElement: all.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      url: `${BASE_URL}/courses/${encodeURIComponent(c.slug)}`,
      name: c.titleAr || c.titleEn,
    })),
  };
}

function buildBreadcrumbJsonLd(items: { name: string; url: string }[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

export function buildCourseJsonLd(c: CourseRow, lessonTitles: string[] = []): object {
  const priceNum = Number.parseFloat(c.price || "0");
  const name = c.titleAr || c.titleEn;
  // ✅ RICH-RESULTS FIX (2026-12-24): a thin shortDesc (e.g. 14 chars) must
  // not shadow the full descriptionAr — Google's Course rich result requires
  // a meaningful description. Real DB data only, via bestDescription().
  const description = bestDescription(
    [c.shortDescAr, c.descriptionAr, c.shortDescEn, c.descriptionEn],
    280,
    `كورس ${name} مع م. أحمد الباز — شرح عملي احترافي بالعربي مع شهادة موثقة.`
  );
  // ✅ GEO (2026-12-23): richer course semantics for AI engines + Google rich
  // results — what the course teaches (real DB outcomes), free-vs-paid
  // accessibility, verifiable credential, and search keywords mirroring the
  // phrasing real users ask AI engines for ("كورس ETAP بالعربي").
  const teaches = Array.isArray(c.learningOutcomesAr) && c.learningOutcomesAr.length > 0
    ? c.learningOutcomesAr.slice(0, 8)
    : undefined;
  // ✅ GEO fallback: when the admin hasn't filled learning outcomes, the
  // VERBATIM lesson titles are the honest "what this course teaches" signal
  // (real published curriculum topics — never invented marketing copy).
  const teachesFallback =
    !teaches && lessonTitles.length > 0
      ? Array.from(new Set(lessonTitles)).slice(0, 8)
      : undefined;
  return {
    "@context": "https://schema.org",
    "@type": "Course",
    name,
    alternateName: c.titleEn,
    description,
    url: `${BASE_URL}/courses/${encodeURIComponent(c.slug)}`,
    image: c.thumbnail ? new URL(c.thumbnail, BASE_URL).toString() : `${BASE_URL}/logo.png`,
    inLanguage: ["ar", "en"],
    educationalLevel: c.level,
    ...(teaches ? { teaches } : teachesFallback ? { teaches: teachesFallback } : {}),
    isAccessibleForFree: !c.isPremium,
    educationalCredentialAwarded: "شهادة إتمام موثقة قابلة للتحقق (Verified certificate of completion)",
    keywords: `${name}, ${c.titleEn}, كورس ETAP بالعربي, تعلم ETAP من الصفر, هندسة القوى الكهربية, كورسات كهربية اونلاين`,
    provider: {
      // ✅ OWNER BRAND BRIEF (step 4): every provider REFERENCE points at the
      // site-wide #organization node (defined once, exactly as owner-specified,
      // in index.html) instead of re-defining an inline EducationalOrganization.
      "@id": "https://ahmedelbaz.qzz.io/#organization",
    },
    instructor: {
      "@type": "Person",
      name: CANONICAL_PERSON_NAME,
      alternateName: PERSON_AR_NAME,
      // ✅ OWNER-APPROVED (2026-12-23): schema jobTitle + employer + education
      // + specialty list + official inbox — one entity fact-set everywhere
      // (see buildPersonSchemaFields in seo-content.ts; the homepage founder
      // block in index.html keeps a literal copy guarded by tests).
      jobTitle: SCHEMA_JOB_TITLE,
      description: PERSON_DESCRIPTION_SHORT,
      email: CONTACT_EMAIL,
      url: `${BASE_URL}/`,
      worksFor: PERSON_WORKS_FOR,
      alumniOf: PERSON_ALUMNI_OF,
      knowsAbout: PERSON_KNOWS_ABOUT,
      sameAs: OFFICIAL_LINK_LIST,
    },
    offers: {
      "@type": "Offer",
      category: c.isPremium ? "Paid" : "Free",
      price: c.isPremium ? priceNum.toFixed(2) : "0",
      priceCurrency: "EGP",
      availability: "https://schema.org/InStock",
      url: `${BASE_URL}/courses/${encodeURIComponent(c.slug)}`,
    },
    ...(Number(c.rating) > 0
      ? {
          aggregateRating: {
            "@type": "AggregateRating",
            ratingValue: Number(c.rating),
            reviewCount: Math.max(c.reviewCount, 1),
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
    ...(c.durationHours > 0
      ? {
          timeRequired: `PT${c.durationHours}H`,
        }
      : {}),
    hasCourseInstance: {
      "@type": "CourseInstance",
      courseMode: "online",
      courseWorkload: c.durationHours > 0 ? `PT${c.durationHours}H` : undefined,
    },
  };
}

function buildFaqPageJsonLd(items: FaqRow[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((f) => ({
      "@type": "Question",
      name: f.questionAr || f.questionEn,
      acceptedAnswer: {
        "@type": "Answer",
        text: stripHtml(f.answerAr || f.answerEn, 900),
      },
    })),
  };
}

/**
 * ✅ GEO (2026-12-23): ItemList of VideoObject entries for a course's
 * published lessons — verbatim YouTube titles, real embed/watch URLs and
 * thumbnails. Only lessons WITH a usable YouTube URL are emitted (a lesson
 * without one has nothing honest to declare). YouTube watch URLs are public
 * data; playback on the platform still requires login (owner contract).
 */
export function buildVideoItemListJsonLd(
  lessons: LessonSeoRow[],
  courseName: string
): object | null {
  const withVideo = lessons
    .map((l) => ({ lesson: l, videoId: extractYouTubeId(l.videoUrl ?? "") }))
    .filter((x): x is { lesson: LessonSeoRow; videoId: string } => Boolean(x.videoId));
  if (withVideo.length === 0) return null;
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: `حلقات كورس ${courseName} — بالترتيب`,
    numberOfItems: withVideo.length,
    itemListElement: withVideo.map((x, i) => {
      const name = x.lesson.titleAr || x.lesson.titleEn;
      const duration = x.lesson.durationMinutes;
      return {
        "@type": "ListItem",
        position: i + 1,
        item: {
          "@type": "VideoObject",
          name,
          description: `${name} — حلقة من كورس ${courseName} على منصة أحمد إيتاب (المصدر: قناة AhmedEtap على يوتيوب).`,
          thumbnailUrl: buildYouTubeThumbnailUrl(x.videoId, "hq"),
          ...(x.lesson.createdAt ? { uploadDate: new Date(x.lesson.createdAt).toISOString() } : {}),
          embedUrl: `https://www.youtube.com/embed/${x.videoId}`,
          contentUrl: `https://www.youtube.com/watch?v=${x.videoId}`,
          inLanguage: "ar",
          isFamilyFriendly: true,
          ...(duration && duration > 0
            ? { duration: `PT${duration}M` }
            : {}),
          provider: {
            // ✅ OWNER BRAND BRIEF (step 4): @id reference to the site-wide
            // #organization node (no inline re-definition).
            "@id": "https://ahmedelbaz.qzz.io/#organization",
          },
        },
      };
    }),
  };
}

/** Site-wide entity nodes — defined ONCE in index.html (the SPA shell that
 *  ships with every route). Every article/course node references them by @id
 *  so search and AI engines resolve ONE author and ONE publisher site-wide. */
export const PERSON_NODE_ID = "https://ahmedelbaz.qzz.io/#person";
export const ORGANIZATION_NODE_ID = "https://ahmedelbaz.qzz.io/#organization";

/** ✅ GEO: Article JSON-LD for article detail pages (author + publisher).
 *  ✅ ENTITY LINKING (2026-12-31): `author` and `publisher` are @id references
 *  to the site-wide #person / #organization nodes in index.html — the same
 *  convention as `provider` on courses and VideoObjects (no inline
 *  re-definition that could drift from the owner-pinned entities). */
export function buildArticleJsonLd(article: ArticleRow, canonical: string): object {
  const name = article.titleAr || article.titleEn;
  return {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: name,
    alternateHeadline: article.titleEn,
    description:
      article.excerptAr ||
      article.excerptEn ||
      stripHtml(article.contentAr, 280),
    image: article.coverImage ? new URL(article.coverImage, SEO_BASE_URL).toString() : `${SEO_BASE_URL}/og-image.png`,
    inLanguage: "ar",
    author: { "@id": PERSON_NODE_ID },
    publisher: { "@id": ORGANIZATION_NODE_ID },
    ...(article.publishedAt ? { datePublished: new Date(article.publishedAt).toISOString() } : {}),
    ...(article.updatedAt ? { dateModified: new Date(article.updatedAt).toISOString() } : {}),
    mainEntityOfPage: canonical,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Route → SEO resolution
// ─────────────────────────────────────────────────────────────────────────────

/** Detail-route matchers (capture group 1 = slug). */
const COURSE_DETAIL_RE = /^\/courses\/([^/]+)$/;
const ARTICLE_DETAIL_RE = /^\/articles\/([^/]+)$/;

/** ✅ OWNER BRAND BRIEF (step 3): owner-pinned LITERAL titles/descriptions for
 *  the published articles — the exact strings intentionally differ from the
 *  DB headline (e.g. «في ETAP» in the title vs «في برنامج ETAP» in the H1),
 *  so they are pinned per slug. The H1 stays the DB headline (byte-identical
 *  to what the React page renders). ArticleDetail.tsx mirrors this map
 *  client-side so document.title matches the raw-HTML title after hydration. */
const ARTICLE_META_OVERRIDES: Record<string, { title: string; description: string }> = {
  "etap-load-flow-convergence": {
    title: "حل مشكلة عدم تقارب Load Flow في ETAP | أحمد إيتاب — م. أحمد الباز",
    description:
      "حل مشكلة عدم تقارب Load Flow في ETAP خطوة بخطوة: الأسباب الشائعة، ترتيب الفحص، ومقارنة طرق الحل — بقلم أحمد إيتاب — م. أحمد الباز.",
  },
  "etap-power-system-analysis-guide": {
    title: "برنامج الإيتاب ETAP: الدليل الشامل | أحمد إيتاب — م. أحمد الباز",
    description:
      "دليل شامل لبرنامج الإيتاب ETAP: وحداته، سير العمل الهندسي، مقارنته بالبدائل، وخطة تعلّم من الصفر — بقلم أحمد إيتاب — م. أحمد الباز.",
  },
  // ✅ OWNER-COMMISSIONED ARTICLE #2 (2026-12-31): short-circuit study. Title
  // stays within the display budget with the brand; the description carries the
  // natural keywords (Short Circuit, ETAP, IEC 60909, IEEE C37) without stuffing.
  "etap-short-circuit-iec-60909-vs-ieee-c37": {
    title: "تيار القصر Short Circuit في ETAP: IEC 60909 وIEEE C37 | أحمد إيتاب",
    description:
      "دراسة تيار القصر Short Circuit في ETAP: الفرق العملي بين IEC 60909 وANSI/IEEE C37، معامل c، قراءة نتائج Peak وBreaking، وأشهر أخطاء النمذجة — بقلم أحمد إيتاب.",
  },
  // ✅ OWNER-COMMISSIONED ARTICLE #3 (2027-01-03): protective device
  // coordination in ETAP Star. The title carries the three target phrases
  // (ETAP Star, Protective Device Coordination, TCC Curves) within the
  // display budget; mirrored byte-for-byte in src/pages/ArticleDetail.tsx.
  "etap-protective-device-coordination-tcc-guide": {
    title: "Protective Device Coordination في ETAP Star: TCC Curves | أحمد إيتاب",
    description:
      "دراسة تنسيق الحماية في ETAP Star خطوة بخطوة: منحنيات TCC، أرقام ANSI، CTI وZSI، Normalized TCC، Sequence-of-Operation، وأشهر أخطاء النمذجة — بقلم أحمد إيتاب.",
  },
};

/** ✅ OWNER BRAND BRIEF (step 3): owner-pinned literal description for the
 *  flagship course page (the DB shortDesc/description stays the fallback). */
const COURSE_META_OVERRIDES: Record<string, { description: string }> = {
  "etap-complete-course": {
    description:
      "كورس ETAP الشامل من أحمد إيتاب — م. أحمد الباز: تدفق الأحمال والقصر وقوس العطل وتنسيق الريليه، خطوة بخطوة بالعربي، ومجاني بالكامل.",
  },
};

/** Course detail route SEO from the live DB — undefined lets the SPA fall through. */
async function courseSeoFor(path: string, canonical: string): Promise<RouteSeo | undefined> {
  const courseMatch = COURSE_DETAIL_RE.exec(path);
  if (!courseMatch) return undefined;
  const slug = decodeURIComponent(courseMatch[1]);
  await loadCourses();
  const course = courseCache.bySlug.get(slug);
  if (!course) return undefined; // Unknown course slug → let the SPA render; use courses meta as fallback.
  const name = course.titleAr || course.titleEn;
  // ✅ RICH-RESULTS FIX (2026-12-24): same bestDescription gate as the schema
  // block — the meta snippet must not collapse to a 14-char stub.
  // ✅ OWNER BRAND BRIEF (step 3): the flagship course carries the owner-pinned
  // literal description; other courses keep the DB-backed bestDescription.
  const description =
    COURSE_META_OVERRIDES[slug]?.description ??
    bestDescription(
      [course.shortDescAr, course.descriptionAr, course.shortDescEn, course.descriptionEn],
      300,
      HOME_FALLBACK.description
    );
  await loadLessonsForSeo();
  const courseLessons = lessonsCache.byCourse.get(course.id) ?? [];
  const lessonList = buildVideoItemListJsonLd(courseLessons, name);
  const courseLd = buildCourseJsonLd(
    course,
    courseLessons.map((l) => l.titleAr || l.titleEn)
  );
  return {
    title: `${name}${BRAND_SUFFIX}`,
    description,
    keywords: `${name}, ${course.titleEn}, كورس ${name}, ${course.level}, م أحمد الباز`,
    ogType: "article",
    canonical,
    ogImage: course.thumbnail
      ? new URL(course.thumbnail, BASE_URL).toString()
      : `${BASE_URL}/og-image.png`,
    jsonLd: [
      courseLd,
      buildBreadcrumbJsonLd([
        { name: "الرئيسية", url: `${BASE_URL}/` },
        { name: "الكورسات", url: `${BASE_URL}/courses` },
        { name, url: canonical },
      ]),
      ...(lessonList ? [lessonList] : []),
    ],
  };
}

/**
 * ✅ GEO (2026-12-24): extract FAQ Q/A pairs from a published article's OWN
 * plain-text content. Convention (same block rules as the safe renderer):
 * a "## الأسئلة الشائعة" heading followed by "س: …" question blocks, each
 * answered by the next "ج: …" block, until the next "## " heading.
 *
 * Pure + deterministic: the FAQPage JSON-LD for an article page is built from
 * THIS text only — never invented, never fetched from elsewhere — so schema
 * text == the text users actually read inside the article.
 */
export function extractArticleFaq(contentAr: string): Array<{ question: string; answer: string }> {
  if (!contentAr) return [];
  const blocks = contentAr
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  const pairs: Array<{ question: string; answer: string }> = [];
  let inFaqSection = false;
  let pendingQuestion: string | null = null;
  for (const block of blocks) {
    if (block.startsWith("##")) {
      const heading = block.replace(/^#+\s*/, "");
      inFaqSection = heading.includes("الأسئلة الشائعة");
      if (!inFaqSection && pendingQuestion) {
        // Section ended mid-pair: drop the dangling question (an unanswered
        // question has no honest FAQPage answer to declare).
        pendingQuestion = null;
      }
      continue;
    }
    if (!inFaqSection) continue;
    if (block.startsWith("س:") || block.startsWith("سـ:")) {
      pendingQuestion = block.replace(/^سـ?:\s*/, "").trim();
    } else if ((block.startsWith("ج:") || block.startsWith("جـ:")) && pendingQuestion) {
      const answer = block.replace(/^جـ?:\s*/, "").trim();
      if (pendingQuestion && answer) pairs.push({ question: pendingQuestion, answer });
      pendingQuestion = null;
    }
  }
  return pairs;
}

/** Article detail route SEO from the live DB — undefined lets the SPA fall through. */
async function articleSeoFor(path: string, canonical: string): Promise<RouteSeo | undefined> {
  const articleMatch = ARTICLE_DETAIL_RE.exec(path);
  if (!articleMatch) return undefined;
  const slug = decodeURIComponent(articleMatch[1]);
  await loadArticles();
  // ✅ OWNER DIRECTIVE (2026-12-27): same live-miss fallback as the prerender
  // block — a just-published article gets real meta/JSON-LD on its first
  // request instead of the generic articles-list fallback for ≤5 minutes.
  const article = articlesCache.bySlug.get(slug) ?? (await fetchPublishedArticleLive(slug));
  if (!article) return undefined; // Unknown article slug → let the SPA render; use articles meta as fallback.
  const name = article.titleAr || article.titleEn;
  // ✅ OWNER BRAND BRIEF (step 3): the two published articles carry
  // owner-pinned literal titles/descriptions (ARTICLE_META_OVERRIDES);
  // unknown slugs keep the DB-derived meta.
  const override = ARTICLE_META_OVERRIDES[slug];
  const description =
    override?.description ||
    article.excerptAr ||
    article.excerptEn ||
    stripHtml(article.contentAr, 300) ||
    ROUTE_META["/articles"].description;
  // ✅ SEO DISCIPLINE (2026-12-24): keep the rendered <title> within the ~60
  // character display budget. Long article titles no longer get the brand
  // suffix appended (which pushed every article title past 100 chars) — the
  // bare title stays the clean, fully-visible, answer-first heading.
  // Display budget: keep the branded title only when it fits ~60 characters.
  let title = `${name}${BRAND_SUFFIX}`;
  if (title.length > 60) title = name;
  // ✅ GEO (2026-12-24): articles MAY carry an FAQ section ("س:" / "ج:"
  // block convention after the "## الأسئلة الشائعة" heading). When the
  // published text contains one, a FAQPage JSON-LD built from the article's
  // OWN text ships next to the Article JSON-LD — schema text == visible text
  // (same platform invariant as the homepage FAQ block).
  const faqPairs = extractArticleFaq(article.contentAr);
  return {
    // owner-pinned literal title wins when the slug has one
    title: override?.title ?? title,
    description,
    keywords: `${name}, ${article.titleEn}, مقالات هندسية, م أحمد الباز`,
    ogType: "article",
    canonical,
    ogImage: article.coverImage
      ? new URL(article.coverImage, BASE_URL).toString()
      : `${BASE_URL}/og-image.png`,
    jsonLd: [
      buildArticleJsonLd(article, canonical),
      buildBreadcrumbJsonLd([
        { name: "الرئيسية", url: `${BASE_URL}/` },
        { name: "المقالات", url: `${BASE_URL}/articles` },
        { name, url: canonical },
      ]),
      ...(faqPairs.length > 0 ? [buildFaqPageJsonLd(faqPairs.map((p) => ({ questionEn: "", questionAr: p.question, answerEn: "", answerAr: p.answer })))] : []),
    ],
  };
}

/**
 * Per-route SEO resolution — public entry point.
 *
 * ✅ /ar/ ROUTES (phase 1, owner brief 2026-12-28): an /ar-prefixed path
 * resolves its English counterpart below, then transforms into the Arabic
 * variant — Arabic title/description/keywords (the owner's literals),
 * canonical https://…/ar<path>, htmlLang "ar" (→ lang/dir/data-lang +
 * og:locale ar_EG) and the same hreflang triple the English twin carries.
 * English routes of the supported public pairs gain the hreflang triple;
 * noindex/private routes and detail slugs never do.
 */
export async function resolveRouteSeo(path: string): Promise<RouteSeo> {
  const { isAr, enPath } = splitArPath(path);
  const seo = await resolveEnRouteSeo(enPath);
  if (!isAr) {
    if (!AR_SUPPORTED_PATHS.has(enPath) || isNoindexPath(enPath)) {
      return { ...seo, htmlLang: "en" };
    }
    return { ...seo, htmlLang: "en", alternates: buildHreflangAlternates(enPath) };
  }
  const arMeta = ROUTE_META_AR[enPath];
  return {
    ...seo,
    title: arMeta?.title ?? seo.title,
    description: arMeta?.description ?? seo.description,
    keywords: arMeta?.keywords ?? seo.keywords,
    canonical: `${BASE_URL}${arPathFor(enPath)}`,
    htmlLang: "ar",
    alternates: buildHreflangAlternates(enPath),
  };
}

/** English-route resolution (the pre-/ar/ body of resolveRouteSeo). */
async function resolveEnRouteSeo(path: string): Promise<RouteSeo> {
  const canonical = `${BASE_URL}${path === "/" ? "/" : path}`;

  // Course detail pages — pull live data from DB
  const courseSeo = await courseSeoFor(path, canonical);
  if (courseSeo) return courseSeo;

  // Courses listing — ItemList from DB
  if (path === "/courses") {
    await loadCourses();
    const meta = ROUTE_META["/courses"];
    return {
      title: meta.title,
      description: meta.description,
      keywords: meta.keywords,
      ogType: "website",
      canonical,
      jsonLd:
        courseCache.all.length > 0
          ? [buildCourseItemListJsonLd(courseCache.all)]
          : [],
    };
  }

  // Article detail pages — pull live data from DB
  const articleSeo = await articleSeoFor(path, canonical);
  if (articleSeo) return articleSeo;

  // Articles listing
  if (path === "/articles") {
    const meta = ROUTE_META["/articles"];
    return {
      title: meta.title,
      description: meta.description,
      keywords: meta.keywords,
      ogType: "website",
      canonical,
      jsonLd: [],
    };
  }

  // FAQ — FAQPage JSON-LD from DB
  if (path === "/faq") {
    await loadFaqs();
    const meta = ROUTE_META["/faq"];
    return {
      title: meta.title,
      description: meta.description,
      keywords: meta.keywords,
      ogType: "website",
      canonical,
      jsonLd: faqCache.items.length > 0 ? [buildFaqPageJsonLd(faqCache.items)] : [],
    };
  }

  // Home — WebSite (+SearchAction) on top of the static Organization data.
  // ✅ GEO (2026-12-23): the FAQPage JSON-LD is built from the SAME hardcoded
  // list the homepage actually renders (HOMEPAGE_FAQS in seo-content.ts ↔
  // Home.tsx faqData) — schema text == visible text by construction. The old
  // behavior pulled the top-5 DB FAQs whose wording matched nothing visible
  // on the page (exactly the "hidden schema" the owner asked to remove).
  // The static raw-HTML FAQ block (spa-handler injection) emits the same
  // strings for AI crawlers that skip JS.
  if (path === "/") {
    const meta = HOME_FALLBACK;
    return {
      title: meta.title,
      description: meta.description,
      keywords: meta.keywords,
      ogType: "website",
      canonical,
      jsonLd: [buildWebSiteJsonLd(), buildHomepageFaqJsonLd()],
    };
  }

  // Private / utility routes → noindex with simple titles
  if (isNoindexPath(path)) {
    return {
      title: PRIVATE_TITLES[path] ?? "Ahmed Etap",
      description: "This page is private to platform members and is not indexed by search engines.",
      ogType: "website",
      canonical,
      robots: robotsDirectiveFor(path),
      jsonLd: [],
    };
  }

  // Remaining static public routes (references, terms, privacy, refund)
  const staticMeta = ROUTE_META[path];
  if (staticMeta) {
    return {
      title: staticMeta.title,
      description: staticMeta.description,
      keywords: staticMeta.keywords,
      ogType: "website",
      canonical,
      jsonLd: [],
    };
  }

  // Fallback (unknown course slug etc.) — indexable default
  return {
    title: HOME_FALLBACK.title,
    description: HOME_FALLBACK.description,
    ogType: "website",
    canonical,
    jsonLd: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML rewriting
// ─────────────────────────────────────────────────────────────────────────────

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Replace — or, when the head has none, append — a REAL `<meta name="…">`
 * tag with the per-route content.
 *
 * The matcher is anchored to the start of a line: a `<meta name="…"` that
 * begins a line is a tag, whereas the same text inside an HTML comment is
 * preceded by comment prose on that line. Callers attribute-escape the
 * content first — this helper never builds anything from untrusted markup.
 */
function replaceRealMeta(html: string, name: string, content: string): string {
  const realTag = new RegExp(String.raw`^[ \t]*<meta\s+name="${name}"[^>]*?>`, "im");
  if (realTag.test(html)) {
    return html.replace(realTag, `<meta name="${name}" content="${content}" />`);
  }
  return html.replace("</head>", `  <meta name="${name}" content="${content}" />\n  </head>`);
}

/**
 * Rewrite the served SPA HTML with per-route SEO data:
 * title, description, keywords, canonical, OG, Twitter, robots, JSON-LD.
 * Optionally injects search-engine verification meta tags when the
 * corresponding env vars are configured.
 */
export function applySeoToHtml(
  html: string,
  seo: RouteSeo,
  opts: { noindex: boolean; verifications: { google?: string; bing?: string } }
): string {
  let out = html;
  const robots = opts.noindex ? (seo.robots ?? "noindex, follow") : "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1";
  const title = escapeHtmlAttr(seo.title);
  const description = escapeHtmlAttr(seo.description);
  const canonical = escapeHtmlAttr(seo.canonical);

  // 0. <html> lang/dir/data-lang — ✅ /ar/ ROUTES (phase 1): the raw <html>
  //    tag must declare the SAME language the meta blocks declare, on every
  //    route. EN routes keep the site default (en/ltr); AR routes flip all
  //    three attributes together — the same lockstep contract that
  //    public/rtl-detect.js and useTranslation.applyDocumentLang enforce on
  //    the client, so no attribute can contradict the others.
  const docLang: "en" | "ar" = seo.htmlLang === "ar" ? "ar" : "en";
  out = out.replace(
    /<html[^>]*>/i,
    docLang === "ar"
      ? '<html lang="ar" dir="rtl" data-lang="ar">'
      : '<html lang="en" dir="ltr" data-lang="en">'
  );

  // 1. <title>
  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`);

  // 2. description (single canonical tag — the duplicated
  //    <meta name="description" lang="ar"> was removed from index.html with
  //    the 2026-12-28 lang/SEO unification)
  // ✅ FIX (2026-12-31): the old "<meta name="description"…" pattern matched
  // tag-shaped text inside the index.html COMMENT first, so the rewrite landed
  // in the comment and the REAL tag kept the generic site default on every
  // route in the raw HTML crawlers read. Real tags only — see replaceRealMeta.
  out = replaceRealMeta(out, "description", description);

  // 3. keywords
  if (seo.keywords) {
    const kw = escapeHtmlAttr(seo.keywords);
    out = replaceRealMeta(out, "keywords", kw);
  }

  // 4. robots
  out = replaceRealMeta(out, "robots", robots);

  // 5. canonical
  if (/<link\s+rel="canonical"/i.test(out)) {
    out = out.replace(
      /<link\s+rel="canonical"([^>]*)\/?>/i,
      `<link rel="canonical" href="${canonical}" />`
    );
  } else {
    out = out.replace("</head>", `  <link rel="canonical" href="${canonical}" />\n  </head>`);
  }

  // 6. Twitter
  const tw = (name: string, content: string) => {
    const re = new RegExp(String.raw`<meta\s+(?:property|name)="${name}"([^>]*)/?>`, "i");
    if (re.test(out)) {
      out = out.replace(re, `<meta name="${name}" content="${content}" />`);
    } else {
      out = out.replace("</head>", `  <meta name="${name}" content="${content}" />\n  </head>`);
    }
  };

  // 7. Open Graph
  const og = (property: string, content: string) => {
    const re = new RegExp(String.raw`<meta\s+property="${property}"([^>]*)/?>`, "i");
    if (re.test(out)) {
      out = out.replace(re, `<meta property="${property}" content="${content}" />`);
    } else {
      out = out.replace("</head>", `  <meta property="${property}" content="${content}" />\n  </head>`);
    }
  };
  og("og:title", title);
  og("og:description", description);
  og("og:url", canonical);
  og("og:type", seo.ogType);
  // og:locale — kept in lockstep with the declared document language
  // (✅ /ar/ ROUTES phase 1): ar_EG on the /ar/ variants with en_US as the
  // alternate; the site default stays en_US + ar_EG alternate. Set
  // explicitly on BOTH paths so the raw HTML can never contradict itself.
  og("og:locale", docLang === "ar" ? "ar_EG" : "en_US");
  og("og:locale:alternate", docLang === "ar" ? "en_US" : "ar_EG");
  if (seo.ogImage) {
    og("og:image", escapeHtmlAttr(seo.ogImage));
    tw("twitter:image", escapeHtmlAttr(seo.ogImage));
  }

  tw("twitter:title", title);
  tw("twitter:description", description);

  // 7b. hreflang alternates — ✅ /ar/ ROUTES (phase 1): every public static
  //     page declares the full en + ar + x-default set (each variant points
  //     at the other two). Strip-then-inject keeps the rewrite idempotent.
  if (seo.alternates && seo.alternates.length > 0) {
    out = out.replace(/<link\s+rel="alternate"[^>]*hreflang[^>]*>\s*/gi, "");
    const links = seo.alternates
      .map(
        (a) =>
          `<link rel="alternate" hreflang="${escapeHtmlAttr(a.hreflang)}" href="${escapeHtmlAttr(a.href)}" />`
      )
      .join("\n    ");
    out = out.replace("</head>", `  ${links}\n  </head>`);
  }

  // 8. Verification meta tags (Google Search Console / Bing Webmaster)
  if (opts.verifications.google) {
    out = out.replace(
      "</head>",
      `  <meta name="google-site-verification" content="${escapeHtmlAttr(opts.verifications.google)}" />\n  </head>`
    );
  }
  if (opts.verifications.bing) {
    out = out.replace(
      "</head>",
      `  <meta name="msvalidate.01" content="${escapeHtmlAttr(opts.verifications.bing)}" />\n  </head>`
    );
  }

  // 9. Per-route JSON-LD. SECURITY (audit run-1, seo-meta.jsonld.*): the HTML
  // parser terminates <script> at the first literal "</script" regardless of
  // JS string context, and JSON.stringify does not escape '<'. Stored DB
  // fields (course titles, FAQ questions) feed these objects, so the payload
  // must be script-context-safe: escape '<', '>' and U+2028/2029 so no
  // markup can terminate or leave the script data element.
  if (seo.jsonLd.length > 0) {
    const ldScripts = seo.jsonLd
      .map((obj) => `<script type="application/ld+json" data-route-jsonld="true">${jsonLdSafeStringify(obj)}</script>`)
      .join("\n    ");
    out = out.replace("</head>", `  ${ldScripts}\n  </head>`);
  }

  return out;
}

/** JSON.stringify with script-context-safe escaping (no '</script' breakout). */
export function jsonLdSafeStringify(obj: unknown): string {
  return JSON.stringify(obj)
    .replaceAll("<", String.raw`\u003c`)
    .replaceAll(">", String.raw`\u003e`)
    .replaceAll("\u2028", String.raw`\u2028`)
    .replaceAll("\u2029", String.raw`\u2029`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Static prerender blocks (owner brief — step 2): REAL crawlable content in
// the RAW server HTML of every public route (h1 + first paragraph + course
// titles / lesson titles + full article text + FAQ questions).
//
// WHY NOT BAKED INTO FILES AT BUILD TIME: courses, lessons and articles are
// LIVE DB data — lesson titles re-sync from the YouTube playlist every few
// minutes and admin edits publish immediately. Baking HTML at build time
// would go stale within hours and diverge from what React actually renders.
// These builders therefore read the SAME 5-minute DB caches the per-route
// JSON-LD uses, with the exact Arabic H1s pinned as literals. The static
// block sits inside #root behind the boot splash and React replaces it on
// mount — JS users never see it (same pattern as the home/about GEO blocks).
// CSP-safe: no scripts, only inline style attributes. All DB text is
// entity-escaped — XSS-safe by construction.
// ─────────────────────────────────────────────────────────────────────────────

/** Text-node escaping — the same entity map as attribute escaping (S4144: one
 *  implementation; attribute callers keep using escapeHtmlAttr). */
function escapeHtmlText(value: string): string {
  return escapeHtmlAttr(value);
}

const PR_BLOCK_STYLE = "padding:48px 24px;max-width:860px;margin:0 auto;color:#f0f4f8;";
const PR_H2_STYLE = "font-size:18px;color:#f0f4f8;margin:20px 0 8px;";
const PR_P_STYLE = "line-height:2;color:#cbd5e1;margin:0 0 12px;";
const PR_LINK_STYLE = "color:#06b6d4;text-decoration:none;font-weight:600;";

function prerenderSection(title: string, bodyHtml: string): string {
  return (
    `<section dir="rtl" aria-label="${escapeHtmlText(title)}" style="${PR_BLOCK_STYLE}">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 16px;">${escapeHtmlText(title)}</h1>` +
    bodyHtml +
    `</section>`
  );
}

/**
 * Server-side port of the client's safe text renderer (ArticleDetail
 * renderContent): markdown-ish blocks → HTML. Supported markers:
 * "## heading", "- item" lists, "|" pipe-table blocks, blank-line paragraph
 * splits. All text is entity-escaped — XSS-safe by construction.
 * Same-origin URLs inside headings, cells, paragraphs and list items render as
 * real anchors (richtext-links.ts); every other URL stays plain text.
 * ✅ OWNER DIRECTIVE (2027-01-03): Latin/numeric runs inside the Arabic text
 * are isolated as <bdi dir="ltr"> (richtext-bidi.ts) so equations and
 * references stay intact inside the right-to-left body — headings and table
 * cells included, mirroring the React renderer (article-inline.tsx).
 */
export function renderArticleContentHtml(content: string): string {
  if (!content) return "";
  const blocks = content.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const out: string[] = [];
  for (const block of blocks) {
    if (block.startsWith("##")) {
      out.push(`<h2 style="${PR_H2_STYLE}">${renderInlineArticleText(block.replace(/^#+\s*/, ""))}</h2>`);
      continue;
    }
    const table = parsePipeTableBlock(block);
    if (table) {
      const th = table.header
        .map((c) => `<th style="padding:8px 12px;text-align:start;font-weight:600;">${renderInlineArticleText(c)}</th>`)
        .join("");
      const trs = table.rows
        .map(
          (row) =>
            `<tr style="border-bottom:1px solid rgba(255,255,255,0.08);">` +
            row.map((c) => `<td style="padding:8px 12px;line-height:1.9;">${renderInlineArticleText(c)}</td>`).join("") +
            `</tr>`
        )
        .join("");
      out.push(
        `<div style="overflow-x:auto;margin:16px 0;">` +
        `<table style="width:100%;border-collapse:collapse;font-size:14px;">` +
        `<thead><tr style="border-bottom:1px solid rgba(255,255,255,0.15);">${th}</tr></thead>` +
        `<tbody>${trs}</tbody></table></div>`
      );
      continue;
    }
    const lines = block.split("\n");
    if (lines.every((line) => line.trim().startsWith("-"))) {
      const items = lines.map((l) => l.replace(/^-\s*/, "").trim()).filter(Boolean);
      out.push(
        `<ul style="padding-inline-start:24px;margin:12px 0;">` +
        items.map((li) => `<li style="line-height:2;color:#cbd5e1;">${renderInlineArticleText(li)}</li>`).join("") +
        `</ul>`
      );
      continue;
    }
    out.push(`<p style="${PR_P_STYLE}">${renderInlineArticleText(block)}</p>`);
  }
  return out.join("");
}

/**
 * Inline text for the article prerender: plain text segments entity-escaped,
 * same-origin URL segments as real anchors (href is a normalised same-site
 * path from richtext-links.ts, attribute-escaped like any other DB text),
 * Latin/numeric runs as isolated <bdi dir="ltr"> (richtext-bidi.ts).
 */
function renderInlineArticleText(text: string): string {
  return splitInlineArticleText(text)
    .map((segment) => {
      if (segment.type === "link") {
        return `<a href="${escapeHtmlText(segment.href)}" style="${PR_LINK_STYLE}">${escapeHtmlText(segment.text)}</a>`;
      }
      if (segment.type === "ltr") {
        // short runs stay on one line — same rule as the React renderer
        const nowrap = keepLtrRunOnOneLine(segment.text) ? ' style="white-space:nowrap;"' : "";
        return `<bdi dir="ltr"${nowrap}>${escapeHtmlText(segment.text)}</bdi>`;
      }
      return escapeHtmlText(segment.text);
    })
    .join("");
}

async function coursesListStaticHtml(): Promise<string> {
  await loadCourses();
  const all = courseCache.all;
  const intro =
    `<p style="${PR_P_STYLE}">كل كورسات أحمد إيتاب — م. أحمد الباز في مكان واحد: كورس ETAP الشامل من الصفر للاحتراف مجاني بالكامل، ` +
    `وتدريب عملي بالعربي على DIgSILENT PowerFactory وSKM وPVsyst وتصميم اللوحات الكهربية، يشرحه مهندس يعمل فعليًا على مشاريع شبكات حقيقية، ` +
    `وكل كورس يختم بشهادة إتمام موثقة قابلة للتحقق.</p>`;
  const items = all
    .map((c) => {
      const name = c.titleAr || c.titleEn;
      const desc = bestDescription([c.shortDescAr, c.descriptionAr, c.shortDescEn, c.descriptionEn], 220, "");
      const url = `${BASE_URL}/courses/${encodeURIComponent(c.slug)}`;
      return (
        `<h2 style="${PR_H2_STYLE}"><a href="${url}" style="${PR_LINK_STYLE}">${escapeHtmlText(name)}</a></h2>` +
        (desc ? `<p style="${PR_P_STYLE}">${escapeHtmlText(desc)}</p>` : "") +
        `<p style="${PR_P_STYLE}">المستوى: ${escapeHtmlText(c.level)} · ${c.isPremium ? "كورس مدفوع" : "مجاني بالكامل"} · المدة: ${c.durationHours} ساعة تقريبًا · <a href="${url}" style="${PR_LINK_STYLE}">صفحة الكورس</a></p>`
      );
    })
    .join("");
  const empty =
    all.length === 0
      ? `<p style="${PR_P_STYLE}">المقررات تُحدَّث باستمرار — كورس ETAP الشامل متاح مجانًا الآن، وكورسات DIgSILENT PowerFactory وSKM وPVsyst وتصميم اللوحات تُضاف تباعًا مع شهادات إتمام موثقة لكل كورس.</p>`
      : "";
  return prerenderSection(
    "كل كورسات أحمد إيتاب — م. أحمد الباز في الهندسة الكهربية وETAP",
    intro + items + empty
  );
}

async function faqStaticHtml(): Promise<string> {
  await loadFaqs();
  const items =
    faqCache.items.length > 0
      ? faqCache.items
          .map(
            (f) =>
              `<h2 style="${PR_H2_STYLE}">${escapeHtmlText(f.questionAr || f.questionEn)}</h2>` +
              `<p style="${PR_P_STYLE}">${escapeHtmlText(stripHtml(f.answerAr || f.answerEn, 600))}</p>`
          )
          .join("")
      : HOMEPAGE_FAQS.map(
          (f) =>
            `<h2 style="${PR_H2_STYLE}">${escapeHtmlText(f.q)}</h2>` +
            `<p style="${PR_P_STYLE}">${escapeHtmlText(f.a)}</p>`
        ).join("");
  const intro =
    `<p style="${PR_P_STYLE}">أسئلة الطلبة عن كورسات أحمد إيتاب — م. أحمد الباز: التسجيل والدفع والشهادات والوصول للكورس والدعم. ` +
    `لو لم تجد سؤالك هنا، تواصل معنا عبر البريد الرسمي ${CONTACT_EMAIL}.</p>`;
  return prerenderSection("الأسئلة الشائعة عن كورسات أحمد إيتاب — م. أحمد الباز", intro + items);
}

async function articlesListStaticHtml(): Promise<string> {
  await loadArticles();
  const rows = [...articlesCache.bySlug.values()];
  const intro =
    `<p style="${PR_P_STYLE}">مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP والحماية: خطوات عملية من شغل مشاريع حقيقي. ` +
    `تغطي المقالات تحليل تدفق الأحمال، القصر على الدوائر، تنسيق الريليه، اختيار الكابلات، وسير العمل الهندسي الكامل في ETAP — ` +
    `بأسلوب هندسي مباشر يبدأ من المشكلة وينتهي بخطوات قابلة للتنفيذ.</p>`;
  const items = rows
    .map((a) => {
      const name = a.titleAr || a.titleEn;
      const url = `${BASE_URL}/articles/${encodeURIComponent(a.slug)}`;
      const excerpt = a.excerptAr || stripHtml(a.contentAr, 160);
      return (
        `<h2 style="${PR_H2_STYLE}"><a href="${url}" style="${PR_LINK_STYLE}">${escapeHtmlText(name)}</a></h2>` +
        (excerpt ? `<p style="${PR_P_STYLE}">${escapeHtmlText(excerpt)}</p>` : "") +
        `<p style="${PR_P_STYLE}"><a href="${url}" style="${PR_LINK_STYLE}">اقرأ المقال كاملًا</a></p>`
      );
    })
    .join("");
  return prerenderSection(
    "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP",
    intro + items
  );
}

async function articleStaticHtml(slug: string): Promise<string | null> {
  await loadArticles();
  // ✅ OWNER DIRECTIVE (2026-12-27): cache miss on an article-detail request =
  // the fresh-publish window — probe the DB live so the just-published
  // article renders its full text immediately (same contract as the 404
  // lane). Cached articles never pay the extra SELECT.
  const article = articlesCache.bySlug.get(slug) ?? (await fetchPublishedArticleLive(slug));
  if (!article) return null;
  const name = article.titleAr || article.titleEn;
  const excerpt = article.excerptAr || article.excerptEn || "";
  return (
    `<section dir="rtl" aria-label="${escapeHtmlText(name)}" style="${PR_BLOCK_STYLE}">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 12px;">${escapeHtmlText(name)}</h1>` +
    `<p style="${PR_P_STYLE}"><a href="${BASE_URL}/about" style="${PR_LINK_STYLE}">بقلم أحمد إيتاب — م. أحمد الباز</a></p>` +
    (excerpt
      ? `<p style="line-height:2;color:#f0f4f8;font-weight:600;margin:0 0 12px;">${escapeHtmlText(excerpt)}</p>`
      : "") +
    renderArticleContentHtml(article.contentAr) +
    `</section>`
  );
}

/**
 * ✅ OWNER DIRECTIVE (2026-12-27): raw-HTML body for an /articles/<slug> URL
 * that is not a published slug (never existed / draft). Byte-matches the
 * React unavailable state (src/pages/ArticleDetail.tsx: «المقال غير متاح»)
 * so crawlers reading the 404 body see the same honest message users get
 * after hydration. Isolated to the article-detail lane only.
 */
function articleUnavailableStaticHtml(): string {
  return (
    `<section dir="rtl" aria-label="المقال غير متاح" style="${PR_BLOCK_STYLE}">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 12px;">المقال غير متاح</h1>` +
    `<p style="${PR_P_STYLE}">ربما تم حذف المقال أو أنه غير منشور بعد — يمكنك العودة لقائمة المقالات.</p>` +
    `<p style="${PR_P_STYLE}"><a href="${BASE_URL}/articles" style="${PR_LINK_STYLE}">جميع المقالات الهندسية</a></p>` +
    `</section>`
  );
}

async function courseStaticHtml(slug: string): Promise<string | null> {
  await loadCourses();
  const course = courseCache.bySlug.get(slug);
  if (!course) return null;
  await loadLessonsForSeo();
  // Bound the payload: the first 200 published lessons carry the curriculum
  // signal (the DB loader itself caps at 600 rows).
  const lessons = (lessonsCache.byCourse.get(course.id) ?? []).slice(0, 200);
  const name = course.titleAr || course.titleEn;
  const heading = `${name} مع أحمد إيتاب — م. أحمد الباز`;
  const desc = bestDescription(
    [course.shortDescAr, course.descriptionAr, course.shortDescEn, course.descriptionEn],
    300,
    ""
  );
  const lessonItems =
    lessons.length > 0
      ? `<h2 style="${PR_H2_STYLE}">حلقات الكورس — بالترتيب</h2>` +
        `<ul style="padding-inline-start:24px;margin:0 0 16px;">` +
        lessons
          .map(
            (l, i) =>
              `<li style="line-height:2;color:#cbd5e1;">${i + 1}. ${escapeHtmlText(l.titleAr || l.titleEn)}</li>`
          )
          .join("") +
        `</ul>`
      : "";
  return (
    `<section dir="rtl" aria-label="${escapeHtmlText(name)}" style="${PR_BLOCK_STYLE}">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 12px;">${escapeHtmlText(heading)}</h1>` +
    // ✅ OWNER BRAND BRIEF (step 5): the trainer line is CONTIGUOUS text
    // inside one /about anchor so grep-able raw HTML matches the React line
    // «المدرّب: أحمد إيتاب — م. أحمد الباز» byte-for-byte.
    `<p style="${PR_P_STYLE}"><a href="${BASE_URL}/about" style="${PR_LINK_STYLE}">المدرّب: أحمد إيتاب — م. أحمد الباز</a></p>` +
    (desc ? `<p style="${PR_P_STYLE}">${escapeHtmlText(desc)}</p>` : "") +
    `<p style="${PR_P_STYLE}">${course.isPremium ? "كورس مدفوع مع شهادة إتمام موثقة قابلة للتحقق." : "الكورس مجاني بالكامل مع شهادة إتمام موثقة قابلة للتحقق."}</p>` +
    lessonItems +
    `</section>`
  );
}

function referencesStaticHtml(): string {
  const intro =
    `<p style="${PR_P_STYLE}">مكتبة مراجع هندسية مجانية من أحمد إيتاب — م. أحمد الباز: كتب ومراجع في أنظمة القوى الكهربية وتصميم المحولات والحماية، ` +
    `وجداول حسابية وملفات AutoCAD تخدم مهندس القوى في العمل اليومي. كل ملف متاح للتحميل المباشر بدون رسوم، ` +
    `ويكمّل كورس ETAP الشامل بالعربي بأمثلة عملية من مشاريع حقيقية.</p>`;
  return prerenderSection("المراجع الهندسية", intro);
}

/**
 * Raw-HTML prerender block for a public route (owner brief — step 2).
 * Falls back to the plain static-H1 block when there is no DB content
 * (unknown slug / DB unavailable). Never throws — SEO must never break
 * page delivery.
 * ✅ OWNER BRAND BRIEF (step 5): the main menu + footer wrap every route's
 * prerender block so nav/footer exist in the RAW server HTML site-wide
 * (React replaces #root on mount — JS users never see the static copy).
 */
export async function buildRouteStaticContentHtml(path: string): Promise<string> {
  const inner = await buildRouteStaticInnerHtml(path);
  return buildStaticNavHtml() + inner + buildStaticFooterHtml();
}

async function buildRouteStaticInnerHtml(path: string): Promise<string> {
  try {
    if (path === "/courses") return await coursesListStaticHtml();
    if (path === "/faq") return await faqStaticHtml();
    if (path === "/articles") return await articlesListStaticHtml();
    if (path === "/references") return referencesStaticHtml();
    const courseMatch = COURSE_DETAIL_RE.exec(path);
    if (courseMatch) {
      const html = await courseStaticHtml(decodeURIComponent(courseMatch[1]));
      if (html) return html;
      return buildRouteStaticH1Html(path) ?? "";
    }
    const articleMatch = ARTICLE_DETAIL_RE.exec(path);
    if (articleMatch) {
      const html = await articleStaticHtml(decodeURIComponent(articleMatch[1]));
      if (html) return html;
      // ✅ OWNER DIRECTIVE (2026-12-27): non-published article slugs render
      // the honest unavailable block (paired with the spa-handler 404 status)
      // instead of an empty shell.
      return articleUnavailableStaticHtml();
    }
  } catch {
    // fall through to the plain-H1 fallback below
  }
  return buildRouteStaticH1Html(path) ?? "";
}

// ─────────────────────────────────────────────────────────────────────────────
// robots.txt
// ─────────────────────────────────────────────────────────────────────────────

/** Build robots.txt — allow public site, block private areas, declare sitemap.
 *  ✅ GEO (2026-12-23): the AI-crawler group explicitly WELCOMES the agents
 *  of the generative engines (GPTBot/ChatGPT, Claude, Perplexity, Gemini via
 *  Google-Extended grounding, Apple Intelligence, Meta AI, You.com, …) with
 *  the SAME private-area disallows. Default group already allows everything
 *  public, but an explicit group is the documented contract that we WANT
 *  "كورس ETAP" style answers to be grounded on, and cite, this platform —
 *  and it keeps us safe if any engine flips its default to opt-out. */
export function buildRobotsTxt(): string {
  const privateDisallows = [
    "Disallow: /api/",
    "Disallow: /dashboard",
    "Disallow: /profile",
    "Disallow: /support",
    "Disallow: /wishlist",
    "Disallow: /journey",
    "Disallow: /documents",
    "Disallow: /admin",
    "Disallow: /certificate/",
  ];
  return [
    "User-agent: *",
    "Allow: /",
    ...privateDisallows,
    "",
    "# Explicitly welcome major search engines",
    "User-agent: Googlebot",
    "Allow: /",
    "",
    "User-agent: Bingbot",
    "Allow: /",
    "",
    "# ✅ GEO — generative engines: explicitly welcomed (same public/private rules)",
    "User-agent: GPTBot",
    "User-agent: OAI-SearchBot",
    "User-agent: ChatGPT-User",
    "User-agent: ClaudeBot",
    "User-agent: Claude-User",
    "User-agent: anthropic-ai",
    "User-agent: PerplexityBot",
    "User-agent: Perplexity-User",
    "User-agent: Google-Extended",
    "User-agent: Applebot",
    "User-agent: Applebot-Extended",
    "User-agent: meta-externalagent",
    "User-agent: Amazonbot",
    "User-agent: YouBot",
    "User-agent: Diffbot",
    "User-agent: Bytespider",
    "User-agent: cohere-training-data-crawler",
    "Allow: /",
    ...privateDisallows,
    "",
    "# Machine-readable content guide for AI engines (llmstxt.org):",
    `# llms.txt: ${BASE_URL}/llms.txt`,
    `# llms-full.txt: ${BASE_URL}/llms-full.txt`,
    "",
    `Sitemap: ${BASE_URL}/sitemap.xml`,
    "",
  ].join("\n");
}

export const SEO_BASE_URL = BASE_URL;
