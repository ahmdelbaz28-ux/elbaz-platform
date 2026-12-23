/**
 * SEO CONTENT — single source of truth for the static (raw-HTML) GEO layer.
 *
 * WHY THIS MODULE EXISTS (owner GEO brief 2026-12-23):
 *   The frontend is a React SPA — AI crawlers (GPTBot, ClaudeBot,
 *   PerplexityBot, …) mostly do NOT execute JavaScript, so they only ever see
 *   the RAW server HTML. The homepage's FAQ section and the "who is" intro
 *   used to exist ONLY inside the React tree (and the FAQPage JSON-LD was
 *   built from a DIFFERENT source — the DB), so crawlers saw schema whose text
 *   matched nothing visible. This module makes one list of strings drive BOTH
 *   the FAQPage JSON-LD and the static raw-HTML FAQ block (spa-handler
 *   injects it on the home route), so schema text == visible text, by
 *   construction.
 *
 *   It also pins the canonical identity string and the ONLY official social
 *   links. Every Person/Organization sameAs in the codebase must come from
 *   OFFICIAL_LINKS — the old handles (@AhmedElbazEng / dead LinkedIn) are
 *   retired everywhere.
 */

/** Canonical identity string — used consistently across JSON-LD, meta tags,
 *  llms.txt and the static intro block. Arabic-first, handle + English name. */
export const CANONICAL_PERSON_NAME = "AhmedEtap - أحمد إيتاب | Eng. Ahmed Elbaz";

/** Arabic display name kept as alternateName so existing Arabic branding
 *  ("منصة م. أحمد الباز") keeps resolving to the same entity. */
export const PERSON_AR_NAME = "م. أحمد الباز";

/** The ONLY official social profiles (owner-provided, 2026-12-23). */
export const OFFICIAL_LINKS = {
  youtube: "https://www.youtube.com/@AhmedEtap",
  facebook: "https://www.facebook.com/engahmedetap/",
  instagram: "https://www.instagram.com/ahmedetap1/",
  tiktok: "https://www.tiktok.com/@ahmedetap",
  telegram: "https://t.me/engahmedetap",
} as const;

/** Order-stable list for sameAs arrays. */
export const OFFICIAL_LINK_LIST: string[] = [
  OFFICIAL_LINKS.youtube,
  OFFICIAL_LINKS.facebook,
  OFFICIAL_LINKS.instagram,
  OFFICIAL_LINKS.tiktok,
  OFFICIAL_LINKS.telegram,
];

export interface HomepageFaq {
  readonly q: string;
  readonly a: string;
}

/**
 * MUST mirror src/pages/Home.tsx `faqData` (Arabic strings, byte-for-byte):
 * the React FAQ section renders THIS text to users, the FAQPage JSON-LD and
 * the static raw-HTML FAQ block emit THIS text to crawlers. When the copy
 * changes, change both files together — the unit test
 * (seo-content.test.ts) cross-checks the question strings.
 */
export const HOMEPAGE_FAQS: readonly HomepageFaq[] = [
  {
    q: "ما مدة الوصول للكورس بعد الشراء؟",
    a: "وصول مدى الحياة. بمجرد التسجيل، يصبح الكورس ملكك إلى الأبد، بما في ذلك جميع التحديثات المستقبلية.",
  },
  {
    q: "هل يمكنني مشاهدة الكورسات على الموبايل؟",
    a: "بالتأكيد. المنصة متجاوبة بالكامل وتعمل على أي جهاز. مشغل الفيديو المحمي مُحسّن للبث على الموبايل.",
  },
  {
    q: "ما هي طرق الدفع المتاحة؟",
    a: "نقبل Visa/Mastercard، وتحويلات InstaPay، وفودافون كاش، والمحافظ الإلكترونية الرئيسية. جميع المعاملات تتم عبر بوابات مشفرة.",
  },
  {
    q: "هل أحصل على شهادة بعد إتمام الكورس؟",
    a: "نعم. يحصل كل طالب يكمل الكورس على شهادة رقمية موثقة برمز QR فريد للتحقق.",
  },
  {
    q: "هل يوجد سياسة استرداد؟",
    a: "نقدم ضمان استرداد الأموال لمدة 7 أيام لجميع الكورسات المدفوعة.",
  },
] as const;

/** FAQPage JSON-LD for the home route — built from the SAME hardcoded list
 *  the homepage actually renders (never from a different data source). */
export function buildHomepageFaqJsonLd(): object {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: HOMEPAGE_FAQS.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: {
        "@type": "Answer",
        text: f.a,
      },
    })),
  };
}

/**
 * Static GEO content block injected into the RAW HTML of the home route
 * (inside #root, replaced by React on mount — the React tree renders the
 * same FAQ from Home.tsx, so nothing is shown to JS users that differs from
 * what crawlers read, and nothing stays hidden after hydration).
 *
 * Answers the owner-mandated question directly: «من هو أحمد إيتاب؟ وأين
 * أتعلم برنامج ETAP بالعربي؟» with the exact specialty terms AI engines
 * ground on (Load Flow / Short Circuit / Arc Flash / Library / DIgSILENT /
 * SKM / PVsyst).
 *
 * CSP-safe: no scripts, only inline style attributes (same pattern the
 * boot splash already uses).
 */
export function buildHomepageStaticContentHtml(): string {
  const linkStyle = "color:#06b6d4;text-decoration:none;font-weight:600;";
  const faqItems = HOMEPAGE_FAQS.map(
    (f) =>
      `<details style="border-bottom:1px solid rgba(255,255,255,0.08);padding:12px 0;">` +
      `<summary style="cursor:pointer;color:#f0f4f8;font-weight:600;line-height:1.8;">${f.q}</summary>` +
      `<p style="line-height:2;color:#94a3b8;margin:8px 0 0;">${f.a}</p></details>`
  ).join("");
  const internalLinks = [
    { href: "/courses", label: "جميع الكورسات — كورس ETAP الشامل بالعربي" },
    { href: "/articles", label: "مقالات هندسية في أنظمة القوى والحماية" },
    { href: "/faq", label: "الأسئلة الشائعة" },
    { href: "/verify", label: "التحقق من الشهادات" },
  ]
    .map((l) => `<a href="${l.href}" style="${linkStyle}">${l.label}</a>`)
    .join(" · ");
  const channelLinks = [
    { href: OFFICIAL_LINKS.youtube, label: "YouTube — @AhmedEtap" },
    { href: OFFICIAL_LINKS.facebook, label: "Facebook" },
    { href: OFFICIAL_LINKS.instagram, label: "Instagram" },
    { href: OFFICIAL_LINKS.tiktok, label: "TikTok" },
    { href: OFFICIAL_LINKS.telegram, label: "Telegram" },
  ]
    .map((l) => `<a href="${l.href}" rel="me noopener" style="${linkStyle}">${l.label}</a>`)
    .join(" · ");
  return (
    `<section id="about-ahmed-etap" dir="rtl" aria-label="من هو أحمد إيتاب" ` +
    `style="padding:48px 24px;max-width:860px;margin:0 auto;color:#f0f4f8;">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 16px;">` +
    `من هو أحمد إيتاب (AhmedEtap - Eng. Ahmed Elbaz)؟ وأين أتعلم برنامج ETAP بالعربي؟</h1>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 12px;">` +
    `أحمد إيتاب — المهندس أحمد الباز (Eng. Ahmed Elbaz) — مهندس قوى كهربية ومدرّس متخصص في شرح برنامج ` +
    `<strong>ETAP بالعربي من الصفر إلى الاحتراف</strong>: تدفق الأحمال (Load Flow)، القصر على الدوائر (Short Circuit)، ` +
    `قوس العطل (Arc Flash)، ومكتبة ETAP Library، إضافة إلى كورسات DIgSILENT PowerFactory وSKM وPVsyst وتصميم اللوحات الكهربية. ` +
    `كل حلقة جديدة تُرفع على قائمة تشغيل الكورس في قناة AhmedEtap على يوتيوب تظهر تلقائيًا هنا بنفس العنوان والترتيب.</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 20px;">` +
    `أين أتعلم برنامج ETAP بالعربي؟ على منصة م. أحمد الباز — شرح عملي خطوة بخطوة، شهادات إتمام موثقة قابلة للتحقق، ` +
    `ووصول مدى الحياة: ${internalLinks}</p>` +
    `<h2 style="font-size:18px;color:#f0f4f8;margin:28px 0 8px;">الأسئلة الشائعة عن الكورسات والشهادات</h2>` +
    `<div>${faqItems}</div>` +
    `<h2 style="font-size:18px;color:#f0f4f8;margin:28px 0 8px;">القنوات الرسمية — AhmedEtap</h2>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0;">${channelLinks}</p>` +
    `</section>`
  );
}
