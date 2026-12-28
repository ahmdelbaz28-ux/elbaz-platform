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

/** ✅ OWNER BRAND BRIEF (step 6): canonical identity string — used
 *  consistently across JSON-LD, meta tags and llms.txt. Byte-identical to the
 *  standalone #person JSON-LD name in index.html (owner brief step 1):
 *  brand name — engineer name. */
export const CANONICAL_PERSON_NAME = "أحمد إيتاب — م. أحمد الباز";

/** Arabic display name kept as alternateName so existing Arabic branding
 *  keeps resolving to the same entity. */
export const PERSON_AR_NAME = "م. أحمد الباز";

/** The ONLY official social profiles (owner-provided, 2026-12-23).
 *  ✅ OWNER BRAND BRIEF (step 7): the GitHub profile + the AhmedEtap reference
 *  repo — both previously owner-approved — were verified DEAD (HTTP 404,
 *  2026-12-26, sanity-checked against a known-good profile) and are removed
 *  everywhere: sameAs arrays must only carry REACHABLE profiles, and dead
 *  targets actively harm entity resolution in search + AI engines. The 5
 *  live social profiles are unchanged.
 *  ✅ OWNER DIRECTIVE (2026-12-27): the owner's LIVE personal LinkedIn
 *  profile joins the official set.
 *  ✅ OWNER DIRECTIVE (2026-12-28): LinkedIn now also appears in the
 *  #organization sameAs (index.html literal) so the EducationalOrganization
 *  entity matches the Person entity (owner lang/SEO unification directive). */
export const OFFICIAL_LINKS = {
  youtube: "https://www.youtube.com/@AhmedEtap",
  facebook: "https://www.facebook.com/engahmedetap/",
  instagram: "https://www.instagram.com/ahmedetap1/",
  tiktok: "https://www.tiktok.com/@ahmedetap",
  telegram: "https://t.me/engahmedetap",
  linkedin: "https://www.linkedin.com/in/ahmedetap",
} as const;

/** Order-stable list for PERSON sameAs arrays — the 6 LIVE official
 *  profiles (step 7: the dead GitHub link is gone; 2026-12-27: the owner's
 *  live personal LinkedIn profile added).
 *  The #organization sameAs (index.html literal) carries the same 6 links
 *  since the 2026-12-28 owner directive (Person ↔ Organization parity). */
export const OFFICIAL_LINK_LIST: string[] = [
  OFFICIAL_LINKS.youtube,
  OFFICIAL_LINKS.facebook,
  OFFICIAL_LINKS.instagram,
  OFFICIAL_LINKS.tiktok,
  OFFICIAL_LINKS.telegram,
  OFFICIAL_LINKS.linkedin,
];

/** ✅ OWNER-APPROVED (2026-12-23): the ONE official contact inbox of the
 *  platform — used by the footer/support UI (via siteSettings), the mail
 *  senders (RESEND_FROM_EMAIL + ADMIN_ALERT_EMAIL), schema contactPoint,
 *  and llms.txt. Cloudflare Email Routing forwards it to the owner's
 *  personal inbox; the domain is verified in Resend for outbound sends.
 *  No other address may appear in public-facing code. */
export const CONTACT_EMAIL = "ahmedetap@ahmedelbaz.qzz.io";

/** ✅ OWNER-APPROVED display headline (visible copy — instructor card, GEO
 *  block). Note the schema jobTitle variant below drops "Practical". */
export const DISPLAY_JOB_TITLE =
  "Power Systems Design Engineer & Practical ETAP Instructor";

/** ✅ OWNER-APPROVED schema jobTitle (the owner-approved schema form —
 *  intentionally without "Practical", unlike the display headline). */
export const SCHEMA_JOB_TITLE =
  "Power Systems Design Engineer & ETAP Instructor";

/** ✅ OWNER-APPROVED English bio — VERBATIM (llms.txt + Person schema
 *  description). Never paraphrase: engines resolve the entity from these
 *  exact facts. */
export const PERSON_BIO_EN =
  "Eng. Ahmed Elbaz (AhmedEtap) is a Power Systems Design Engineer and practical ETAP instructor (B.Sc. in Electrical Engineering, Mansoura University, 2016), currently pursuing a Pre-Master in Power Analysis, with full-lifecycle experience spanning site execution, electrical design, industrial maintenance, and smart grid engineering. He currently works at Electrical Power Systems Est. (EPSE) in Saudi Arabia, contributing to major Saudi Electricity Grid and Saudi Aramco projects involving DMS, ADMS, and FLISR systems using ETAP, zenon, and PowerWorld Simulator, within a firm specializing since 1989 in smart network management, SCADA/HMI control and monitoring, real-time critical asset management, and metering. Prior to EPSE, he worked on hospital and bank ELV/electrical installations, commercial mall design (AutoCAD, DIALux, Egyptian Code), port equipment maintenance at Damietta Port, and MV/LV electrical maintenance of transformers, switchgear, turbines, and motors (11 kV, 6.6 kV, and LV) at SEGAS LNG (Damietta LNG / DLNG), one of Egypt's two LNG export complexes (5 Mt/yr capacity). Through AhmedEtap, he delivers hands-on Arabic training focused on real-world ETAP project applications.";

/** Compact schema description (course/article Person blocks — carries the
 *  same facts as the full bio without weighing down every page payload). */
export const PERSON_DESCRIPTION_SHORT =
  "Power Systems Design Engineer & practical ETAP instructor — B.Sc. in Electrical Engineering, Mansoura University (2016), currently pursuing a Pre-Master in Power Analysis. Works at Electrical Power Systems Est. (EPSE), Saudi Arabia.";

/** ✅ OWNER-APPROVED Arabic bio — mirror of PERSON_BIO_EN (visible About
 *  region: instructor card + raw-HTML GEO block). */
export const PERSON_BIO_AR =
  "المهندس أحمد الباز (أحمد إيتاب — AhmedEtap) مهندس تصميم نظم قوى كهربية ومدرّس عملي لبرنامج ETAP — بكالوريوس الهندسة الكهربية من جامعة المنصورة (دفعة 2016)، ويدرس حاليًا تمهيدي الماجستير في تحليل نظم القوى (Pre-Master in Power Analysis)، بخبرة تغطي دورة حياة المشروع الكهربي بالكامل: التنفيذ بالموقع، التصميم، الصيانة الصناعية، وهندسة الشبكات الذكية. يعمل حاليًا مهندس تصميم نظم قوى في Electrical Power Systems Est. (EPSE) — مؤسسة أنظمة الطاقة الكهربية — بالمملكة العربية السعودية، ويشارك في مشاريع كبرى لشبكة الكهرباء السعودية وأرامكو السعودية تشمل أنظمة DMS وADMS وFLISR باستخدام ETAP وzenon وPowerWorld Simulator — داخل شركة متخصصة منذ عام 1989 في الإدارة الذكية للشبكات (Smart Network Management)، وأنظمة المراقبة والتحكم SCADA/HMI، وإدارة الأصول الحرجة في الزمن الحقيقي، والعدادات وقياس جودة الطاقة. قبل الانضمام إلى EPSE: عمل في تأسيسات كهربية وأنظمة ELV بالمستشفيات والبنوك، وتصميم المراكز التجارية (AutoCAD وDIALux والكود المصري)، وصيانة معدات ميناء دمياط، وصيانة كهربية MV/LV للمحولات ولوحات المفاتيح والتوربينات والمحركات (11 ك.ف و6.6 ك.ف وجهد منخفض) في مجمّع السداس للغاز المسيل SEGAS LNG (دمياط للغاز المسيل — DLNG)، أحد مجمّعَي تصدير الغاز المسيل في مصر بطاقة 5 ملايين طن سنويًا — ومن خلال علامة AhmedEtap يقدّم تدريبًا عمليًا بالعربية يركّز على تطبيقات مشاريع ETAP الحقيقية.";

/** ✅ OWNER-APPROVED knowsAbout list — the exact specialty terms AI engines
 *  ground the entity on. */
export const PERSON_KNOWS_ABOUT: string[] = [
  "ETAP",
  "Power System Analysis",
  "Load Flow",
  "Short Circuit",
  "Arc Flash",
  "DMS",
  "ADMS",
  "FLISR",
  "Smart Network Management",
  "SCADA",
  "HMI",
  "Real-Time Asset Monitoring",
  "Power Quality",
  "Metering",
  "zenon",
  "PowerWorld Simulator",
  "Electrical Design",
  "DIALux",
  "AutoCAD",
  "Industrial Maintenance",
];

/** Current employer — EPSE (owner-approved name + official site). */
export const PERSON_WORKS_FOR = {
  "@type": "Organization",
  name: "Electrical Power Systems Est. (EPSE)",
  url: "https://eps-est.com/",
} as const;

/** Education — Mansoura University (graduation year 2016 lives in the bio
 *  text; schema alumniOf keeps the institution name clean). */
export const PERSON_ALUMNI_OF = {
  "@type": "CollegeOrUniversity",
  name: "Mansoura University",
} as const;

/**
 * Canonical Person JSON-LD fragment (without @type/name/alternateName so
 * callers can attach the fields they need). One source of truth for the
 * homepage founder block (index.html keeps a literal copy — guarded by the
 * seo-content.test.ts cross-check) and the course/article Person blocks.
 */
export function buildPersonSchemaFields() {
  return {
    jobTitle: SCHEMA_JOB_TITLE,
    description: PERSON_BIO_EN,
    email: CONTACT_EMAIL,
    worksFor: PERSON_WORKS_FOR,
    alumniOf: PERSON_ALUMNI_OF,
    knowsAbout: PERSON_KNOWS_ABOUT,
    sameAs: OFFICIAL_LINK_LIST,
  } as const;
}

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
/**
 * ✅ OWNER BRAND BRIEF (step 5): raw-HTML nav — the main menu ships in the
 * SERVER HTML. «عن أحمد إيتاب» → /about is the LAST item before the login
 * CTA (mirroring the React Navbar). CSP-safe: no scripts, inline styles.
 */
export function buildStaticNavHtml(): string {
  const links = [
    { href: "/", label: "الرئيسية" },
    { href: "/courses", label: "الكورسات" },
    { href: "/articles", label: "المقالات" },
    { href: "/references", label: "المراجع" },
    { href: "/faq", label: "الأسئلة الشائعة" },
  ];
  const navStyle = "color:#cbd5e1;text-decoration:none;font-weight:600;";
  return (
    `<nav dir="rtl" aria-label="القائمة الرئيسية" style="padding:16px 24px;max-width:860px;margin:0 auto;display:flex;flex-wrap:wrap;gap:14px;align-items:center;">` +
    links.map((l) => `<a href="${l.href}" style="${navStyle}">${l.label}</a>`).join("") +
    `<a href="/about" style="${navStyle}">عن أحمد إيتاب</a>` +
    `<a href="/login" style="color:#0a0e17;background:#06b6d4;border-radius:8px;padding:8px 16px;text-decoration:none;font-weight:700;">تسجيل الدخول</a>` +
    `</nav>`
  );
}

/**
 * ✅ OWNER BRAND BRIEF (step 5): raw-HTML footer — «المنصة» column opens with
 * «عن أحمد إيتاب» → /about, and the unified signature line
 * «أحمد إيتاب — م. أحمد الباز · مهندس نظم قوى ومدرّس ETAP» links to /about.
 * CSP-safe: no scripts, inline styles only.
 */
export function buildStaticFooterHtml(): string {
  const linkStyle = "color:#94a3b8;text-decoration:none;";
  const platformLinks = [
    { href: "/about", label: "عن أحمد إيتاب" },
    { href: "/courses", label: "الكورسات" },
    { href: "/articles", label: "المقالات" },
    { href: "/faq", label: "الأسئلة الشائعة" },
    { href: "/verify", label: "التحقق من الشهادات" },
  ];
  const legalLinks = [
    { href: "/terms", label: "الشروط والأحكام" },
    { href: "/privacy", label: "سياسة الخصوصية" },
    { href: "/refund", label: "سياسة الاسترداد" },
  ];
  const column = (title: string, items: { href: string; label: string }[]) =>
    `<div style="min-width:150px;">` +
    `<h2 style="font-size:12px;color:#f0f4f8;margin:0 0 10px;">${title}</h2>` +
    `<ul style="list-style:none;padding:0;margin:0;">` +
    items.map((l) => `<li style="margin:0 0 8px;"><a href="${l.href}" style="${linkStyle}">${l.label}</a></li>`).join("") +
    `</ul></div>`;
  return (
    `<footer dir="rtl" style="border-top:1px solid rgba(255,255,255,0.08);padding:28px 24px;max-width:860px;margin:24px auto 0;">` +
    `<div style="display:flex;flex-wrap:wrap;gap:28px;justify-content:space-between;">` +
    column("المنصة", platformLinks) +
    column("قانوني", legalLinks) +
    `</div>` +
    `<p style="line-height:2;color:#cbd5e1;margin:16px 0 0;">` +
    `<a href="/about" style="color:#06b6d4;text-decoration:none;font-weight:600;">أحمد إيتاب — م. أحمد الباز · مهندس نظم قوى ومدرّس ETAP</a>` +
    ` — جميع الحقوق محفوظة.</p>` +
    `</footer>`
  );
}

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
    { href: OFFICIAL_LINKS.linkedin, label: "LinkedIn" },
  ]
    .map((l) => `<a href="${l.href}" rel="me noopener" style="${linkStyle}">${l.label}</a>`)
    .join(" · ");
  // ✅ OWNER-APPROVED bio (2026-12-23): the visible About region carries the
  // approved Arabic bio verbatim (mirror of PERSON_BIO_EN), the approved
  // display headline, and the official contact inbox — all server-rendered
  // so AI crawlers read the exact approved entity facts.
  // ✅ GEO SKILL PASS (geo-content-optimizer, CORE-EEAT C02 + O02): the block
  // now opens with a standalone 25-50-word DIRECT ANSWER (who is AhmedEtap +
  // where to learn ETAP in Arabic) so the first ~60 words of the page are a
  // quotable, self-contained citation unit — then the takeaways box, then the
  // approved bio. All owner-approved strings stay byte-identical.
  const takeawayStyle = "line-height:2;color:#cbd5e1;margin:4px 0;";
  const sectionHtml = (
    `<section id="about-ahmed-etap" dir="rtl" aria-label="من هو أحمد إيتاب" ` +
    `style="padding:48px 24px;max-width:860px;margin:0 auto;color:#f0f4f8;">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 16px;">` +
    `من هو أحمد إيتاب — م. أحمد الباز؟ وأين أتعلم ETAP بالعربي؟</h1>` +
    // C02 — direct answer, first words of the page, quotable as-is:
    `<p style="line-height:2;color:#f0f4f8;font-weight:600;margin:0 0 16px;">` +
    `أحمد إيتاب (Ahmed Etap — م. أحمد الباز) هو مهندس تصميم نظم قوى كهربية ومدرّس عملي لبرنامج ETAP، ` +
    `والمكان الرئيسي لتعلم برنامج ETAP بالعربي خطوة بخطوة هو منصة أحمد إيتاب — كورس ETAP الكامل مجاني ` +
    `بشرح عملي، مع شهادات إتمام موثقة قابلة للتحقق ووصول مدى الحياة.</p>` +
    // O02 — key takeaways (summary box) right after the direct answer:
    `<h2 style="font-size:18px;color:#f0f4f8;margin:20px 0 8px;">الخلاصة — أهم النقاط</h2>` +
    `<ul style="padding-inline-start:24px;margin:0 0 20px;">` +
    `<li style="${takeawayStyle}">كورس ETAP الكامل بالعربي <strong>مجاني بالكامل</strong> ويُحدَّث تلقائيًا بكل حلقة جديدة تُرفع على قائمة تشغيل قناة AhmedEtap في يوتيوب (نفس العنوان والترتيب).</li>` +
    `<li style="${takeawayStyle}">الشرح عملي: تدفق الأحمال (Load Flow)، القصر على الدوائر (Short Circuit)، قوس العطل (Arc Flash)، ومكتبة ETAP Library.</li>` +
    `<li style="${takeawayStyle}">الشهادات موثقة ويمكن التحقق منها للجهات عبر صفحة /verify برقم الشهادة.</li>` +
    `<li style="${takeawayStyle}">وصول مدى الحياة لكل كورس، والمحاضرات تعمل على الموبايل والكمبيوتر.</li>` +
    `</ul>` +
    `<p style="line-height:1.9;color:#06b6d4;font-weight:600;margin:0 0 16px;">${DISPLAY_JOB_TITLE}</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 12px;">${PERSON_BIO_AR}</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 12px;">` +
    `تخصص التدريب هنا عملي بالكامل: شرح برنامج <strong>ETAP بالعربي من الصفر إلى الاحتراف</strong> — تدفق الأحمال (Load Flow)، ` +
    `القصر على الدوائر (Short Circuit)، قوس العطل (Arc Flash)، ومكتبة ETAP Library، إضافة إلى كورسات DIgSILENT PowerFactory وSKM وPVsyst وتصميم اللوحات الكهربية. ` +
    `كل حلقة جديدة تُرفع على قائمة تشغيل الكورس في قناة AhmedEtap على يوتيوب تظهر تلقائيًا هنا بنفس العنوان والترتيب.</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 20px;">` +
    `أين أتعلم برنامج ETAP بالعربي؟ على منصة أحمد إيتاب — شرح عملي خطوة بخطوة، شهادات إتمام موثقة قابلة للتحقق، ` +
    `ووصول مدى الحياة: ${internalLinks}</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 20px;">` +
    `للتواصل الرسمي: <a href="mailto:${CONTACT_EMAIL}" style="${linkStyle}">${CONTACT_EMAIL}</a></p>` +
    `<h2 style="font-size:18px;color:#f0f4f8;margin:28px 0 8px;">الأسئلة الشائعة عن الكورسات والشهادات</h2>` +
    `<div>${faqItems}</div>` +
    `<h2 style="font-size:18px;color:#f0f4f8;margin:28px 0 8px;">القنوات الرسمية — AhmedEtap</h2>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0;">${channelLinks}</p>` +
    `</section>`
  );
  // ✅ OWNER BRAND BRIEF (step 5): the main menu + footer ship in the raw
  // HTML too (React replaces #root on mount — JS users never see this).
  return buildStaticNavHtml() + sectionHtml + buildStaticFooterHtml();
}

/**
 * ✅ OWNER BRAND BRIEF (step 3): per-route static H1 for the RAW HTML.
 *
 * The React pages render their H1 client-side only — AI crawlers reading the
 * raw server HTML saw NO H1 at all on any route except home (whose static
 * GEO block carries one). This map mirrors the exact ARABIC H1 text each
 * React page renders, so crawler HTML == rendered text. The spa-handler
 * injects the block into #root for the matching route; React replaces the
 * whole #root content on mount, so users never see it twice.
 *
 * Home intentionally returns null here — it uses the full static GEO block
 * (buildHomepageStaticContentHtml) which already carries its own H1.
 *
 * CSP-safe: no scripts, only inline style attributes (same pattern as the
 * boot splash and the homepage GEO block).
 */
const ROUTE_STATIC_H1: Record<string, string> = {
  // ✅ OWNER BRAND BRIEF (step 3): the /courses, /articles and /faq fallback
  // H1s are the owner-pinned literal Arabic H1s (byte-identical to the
  // prerender blocks and the React pages). /references and the legal routes
  // keep their existing generic H1s (not owner-pinned).
  "/courses": "كل كورسات أحمد إيتاب — م. أحمد الباز في الهندسة الكهربية وETAP",
  "/articles": "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP",
  "/references": "المراجع الهندسية",
  "/faq": "الأسئلة الشائعة عن كورسات أحمد إيتاب — م. أحمد الباز",
  "/verify": "التحقق من الشهادة",
  "/terms": "شروط وأحكام الاستخدام",
  "/privacy": "سياسة الخصوصية",
  "/refund": "سياسة الاسترداد",
};

export function buildRouteStaticH1Html(path: string): string | null {
  const text = ROUTE_STATIC_H1[path];
  if (!text) return null;
  return (
    `<section dir="rtl" style="padding:24px;max-width:860px;margin:0 auto;color:#f0f4f8;">` +
    `<h1 style="font-size:24px;line-height:1.6;margin:0;">${text}</h1>` +
    `</section>`
  );
}

/**
 * ✅ OWNER BRAND BRIEF (step 4): static RAW-HTML entity block for /about —
 * the canonical landing page of the #person entity (Person JSON-LD "url" →
 * /about). AI crawlers that skip JS read the owner-approved bio, headline,
 * official inbox and channels directly from the server HTML; React renders
 * the SAME facts on mount (src/pages/About.tsx — parity-guarded by
 * seo-content.test.ts so the two can never drift).
 *
 * CSP-safe: no scripts, only inline style attributes (same pattern as the
 * homepage GEO block).
 */
export function buildAboutStaticContentHtml(): string {
  const linkStyle = "color:#06b6d4;text-decoration:none;font-weight:600;";
  const internalLinks = [
    { href: "/courses", label: "جميع الكورسات — كورس ETAP الكامل مجاني" },
    { href: "/articles", label: "المقالات الهندسية" },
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
    { href: OFFICIAL_LINKS.linkedin, label: "LinkedIn" },
  ]
    .map((l) => `<a href="${l.href}" rel="me noopener" style="${linkStyle}">${l.label}</a>`)
    .join(" · ");
  const sectionHtml = (
    `<section id="about-page-static" dir="rtl" aria-label="من هو أحمد إيتاب" ` +
    `style="padding:48px 24px;max-width:860px;margin:0 auto;color:#f0f4f8;">` +
    `<h1 style="font-size:24px;line-height:1.6;color:#f0f4f8;margin:0 0 16px;">` +
    `أحمد إيتاب — م. أحمد الباز</h1>` +
    `<p style="line-height:2;color:#f0f4f8;font-weight:600;margin:0 0 16px;">` +
    `أحمد إيتاب (Ahmed Etap — م. أحمد الباز) هو مهندس تصميم نظم قوى كهربية ومدرّس عملي لبرنامج ETAP بالعربي — ` +
    `تدريب عملي يغطي تدفق الأحمال (Load Flow) والقصر على الدوائر (Short Circuit) وقوس العطل (Arc Flash) ومكتبة ETAP Library، ` +
    `من مهندس يعمل فعليًا على مشاريع شبكات حقيقية في المملكة العربية السعودية.</p>` +
    `<p style="line-height:2;color:#06b6d4;font-weight:600;margin:0 0 12px;">${DISPLAY_JOB_TITLE}</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 12px;">${PERSON_BIO_AR}</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 20px;">روابط سريعة: ${internalLinks}</p>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0 0 20px;">` +
    `للتواصل الرسمي: <a href="mailto:${CONTACT_EMAIL}" style="${linkStyle}">${CONTACT_EMAIL}</a></p>` +
    `<h2 style="font-size:18px;color:#f0f4f8;margin:28px 0 8px;">القنوات الرسمية — أحمد إيتاب</h2>` +
    `<p style="line-height:2;color:#cbd5e1;margin:0;">${channelLinks}</p>` +
    `</section>`
  );
  // ✅ OWNER BRAND BRIEF (step 5): nav + footer in the raw HTML here too.
  return buildStaticNavHtml() + sectionHtml + buildStaticFooterHtml();
}
