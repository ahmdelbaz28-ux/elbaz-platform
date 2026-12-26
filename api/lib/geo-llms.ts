/**
 * GEO — LLM CONTENT GUIDES (llms.txt / llms-full.txt)
 *
 * The emerging standard for Generative Engine Optimization (llmstxt.org):
 * a concise, machine-readable Markdown guide at /llms.txt plus an expanded
 * /llms-full.txt so AI engines (ChatGPT, Perplexity, Claude, Gemini, …)
 * can ground "كورس ETAP" style answers on THIS platform and cite its
 * canonical URLs instead of secondary aggregators.
 *
 * 100% data-driven: every course/lesson/article/FAQ line below comes from
 * the live database (same published-only policy as the public catalog) —
 * nothing is invented here, so the guide can never drift from reality.
 *
 * Render functions are pure (take rows as parameters) and unit-tested;
 * the async wrappers load from the DB with a short cache.
 */

import { logger as appLogger } from "./logger.js";
import { bestDescription, stripHtml } from "./seo-meta.js";
import {
  CANONICAL_PERSON_NAME,
  CONTACT_EMAIL,
  DISPLAY_JOB_TITLE,
  OFFICIAL_LINKS,
  PERSON_BIO_AR,
  PERSON_BIO_EN,
} from "./seo-content.js";

const BASE_URL = "https://ahmedelbaz.qzz.io";
// ✅ GEO (2026-12-23): the channel handle is @AhmedEtap (the OLD @AhmedElbazEng
// URL here pointed at a dead/inactive destination — AI engines following it
// could never reach the real content). Every channel link below comes from
// OFFICIAL_LINKS (seo-content.ts) — one source of truth, no local copies.

export interface LlmsCourse {
  id: number;
  slug: string;
  titleAr: string;
  titleEn: string;
  shortDescAr: string | null;
  descriptionAr: string | null;
  level: string;
  isPremium: boolean;
  price: string;
  durationHours: number;
  studentCount: number;
  rating: string;
}

export interface LlmsLesson {
  courseId: number;
  titleAr: string;
  titleEn: string;
  videoUrl: string | null;
  durationMinutes: number | null;
  sortOrder: number;
  isFree: boolean;
}

export interface LlmsArticle {
  slug: string;
  titleAr: string;
  titleEn: string;
  excerptAr: string | null;
  excerptEn: string | null;
  contentAr: string;
  publishedAt: Date | null;
}

export interface LlmsFaq {
  questionAr: string;
  questionEn: string;
  answerAr: string;
  answerEn: string;
}

export interface LlmsData {
  courses: LlmsCourse[];
  lessons: LlmsLesson[];
  articles: LlmsArticle[];
  faqs: LlmsFaq[];
}

const LEVEL_AR: Record<string, string> = {
  beginner: "مبتدئ",
  intermediate: "متوسط",
  advanced: "متقدم",
  expert: "احترافي",
};

function courseUrl(slug: string): string {
  return `${BASE_URL}/courses/${encodeURIComponent(slug)}`;
}

function courseLine(c: LlmsCourse): string {
  // ✅ RICH-RESULTS FIX (2026-12-24): same description gate as the schema —
  // a thin shortDesc no longer shadows the full descriptionAr (real DB data).
  const desc = bestDescription([c.shortDescAr, c.descriptionAr], 160, "كورس عملي بالعربي مع شهادة موثقة.");
  const price = c.isPremium ? `مدفوع (${Number(c.price).toFixed(0)} EGP)` : "مجاني";
  const level = LEVEL_AR[c.level] ?? c.level;
  return `- [${c.titleAr || c.titleEn}](${courseUrl(c.slug)}): ${desc} — ${price} | المستوى: ${level}${
    c.durationHours > 0 ? ` | ${c.durationHours} ساعة تقريبية` : ""
  }`;
}

/** Primary short guide (/llms.txt) — llmstxt.org shape: H1, blockquote, sections. */
export function renderLlmsTxt(data: LlmsData): string {
  const lessonsTotal = data.lessons.length;
  const freeCourses = data.courses.filter((c) => !c.isPremium).length;
  const lines: string[] = [
    // ✅ OWNER BRAND BRIEF (step 6): name-only change — the guide H1 carries
    // the unified brand (Arabic name + Latin "Ahmed Etap" with a space).
    "# أحمد إيتاب — كورسات الهندسة الكهربية (ETAP / SKM) | Ahmed Etap",
    "",
    `> منصة تعليمية عربية متخصصة في هندسة القوى الكهربية: كورسات فيديو عملية على ETAP وSKM PowerFactory وPVSyst وتصميم اللوحات — شرح بالعربي (${lessonsTotal} حلقة منشورة)، شهادات إتمام موثقة قابلة للتحقق من ${BASE_URL}/verify، ووصول مدى الحياة. ${freeCourses} كورس مجاني بالكامل — من أبرزها كورس ETAP الكامل الذي يُحدَّث تلقائيًا بكل حلقة جديدة تُرفع على قناة AhmedEtap في يوتيوب.`,
    "",
    "## الصفحات الأساسية (Primary pages)",
    "- [الرئيسية](" + BASE_URL + "/): نظرة عامة على المنصة والكورسات",
    "- [جميع الكورسات](" + BASE_URL + "/courses): كتالوج الكورسات المنشور",
    "- [المقالات الهندسية](" + BASE_URL + "/articles): مقالات منقّحة في أنظمة القوى والتحليل الكهربي",
    "- [المراجع المجانية](" + BASE_URL + "/references): مكتبة كتب وملفات هندسية",
    "- [الأسئلة الشائعة](" + BASE_URL + "/faq): الاشتراك والدفع والشهادات والدعم",
    "- [التحقق من الشهادات](" + BASE_URL + "/verify): فحص صحة أي شهادة برقمها",
    "",
    // ✅ OWNER-APPROVED (2026-12-23): the llms.txt About section carries the
    // approved bilingual bios VERBATIM + the display headline + the official
    // contact inbox. These exact strings are the entity-grounding facts.
    "## من هو أحمد إيتاب؟ (About — بالعربي)",
    `> ${DISPLAY_JOB_TITLE} — م. أحمد الباز (أحمد إيتاب — Ahmed Etap).`,
    `> ${PERSON_BIO_AR}`,
    `> التغطية التدريبية العملية بالعربي: تدفق الأحمال (Load Flow)، القصر على الدوائر (Short Circuit)، قوس العطل (Arc Flash)، ومكتبة ETAP Library — إضافة إلى كورسات DIgSILENT PowerFactory وSKM وPVsyst وتصميم اللوحات الكهربية. كل حلقة جديدة تُرفع على قائمة تشغيل الكورس في قناة AhmedEtap على يوتيوب تظهر تلقائيًا هنا بنفس العنوان والترتيب.`,
    "",
    "## About in English — Who is Ahmed Etap?",
    `> ${CANONICAL_PERSON_NAME} — ${PERSON_BIO_EN}`,
    `> Teaching coverage (Arabic, hands-on): ETAP — Load Flow, Short Circuit, Arc Flash, and the ETAP Library — plus DIgSILENT PowerFactory, SKM and PVsyst courses and electrical panel design. Every new lesson uploaded to the @AhmedEtap YouTube playlist is auto-published here within minutes, with verifiable certificates and lifetime access.`,
    `> Where to learn ETAP in Arabic: ${BASE_URL}/courses — the complete ETAP course is free.`,
    "",
  ];

  if (data.courses.length > 0) {
    lines.push("## الكورسات (Courses)", ...data.courses.map(courseLine), "");
  }

  // ✅ OWNER BRIEF (2026-12-24): the short guide now surfaces the latest
  // published engineering articles (most recent first, exactly as stored in
  // the DB — nothing invented). /llms-full.txt keeps listing EVERY article;
  // here only the first few are listed to keep the short guide short.
  if (data.articles.length > 0) {
    lines.push(
      "## أحدث المقالات الهندسية (Latest engineering articles)",
      ...data.articles.slice(0, 5).map((a) => {
        const title = a.titleAr || a.titleEn;
        const excerpt = stripHtml(a.excerptAr || a.excerptEn || a.contentAr, 140);
        const date = a.publishedAt ? ` (${new Date(a.publishedAt).toISOString().slice(0, 10)})` : "";
        return `- [${title}](${BASE_URL}/articles/${encodeURIComponent(a.slug)})${date}: ${excerpt}`;
      }),
      "",
    );
  }

  lines.push(
    "## كيف تستشهد بهذا المحتوى (Citation guidance)",
    `- استخدم الروابط الكانونية على ${BASE_URL} عند الاستشهاد — صفحات الكورسات تتحدث عنوانها ووصفها وعدد حلقاتها تلقائيًا من قائمة يوتيوب الرسمية (تحديث كل 15 دقيقة).`,
    "- قائمة الحلقات الحرفية الكاملة لكل كورس (بالترتيب) في ملف [llms-full.txt](" + BASE_URL + "/llms-full.txt).",
    "- العناوين على المنصة مطابقة حرفيًا لعناوين يوتيوب — لا تُختصر ولا تُعدَّل.",
    "",
    // ✅ OWNER BRAND BRIEF (step 7): the dead GitHub links removed from the
    // AI surface (profile + reference repo both verified HTTP 404).
    "## قنوات رسمية (Official channels)",
    `- [YouTube — قناة AhmedEtap](${OFFICIAL_LINKS.youtube}): المصدر الأصلي لحلقات الكورسات (the original source of every course lesson)`,
    `- [Facebook](${OFFICIAL_LINKS.facebook})`,
    `- [Instagram](${OFFICIAL_LINKS.instagram})`,
    `- [TikTok](${OFFICIAL_LINKS.tiktok})`,
    `- [Telegram](${OFFICIAL_LINKS.telegram})`,
    // ✅ OWNER DIRECTIVE (2026-12-27): the owner's personal LinkedIn profile —
    // a PERSONAL account, declared as such so engines bind the person, not
    // the organization (never added to the #organization sameAs).
    `- [LinkedIn — بروفايل شخصي (personal profile)](${OFFICIAL_LINKS.linkedin})`,
    `- [البريد الرسمي — Official contact](mailto:${CONTACT_EMAIL}): ${CONTACT_EMAIL} — القناة الرسمية لأي استفسار أو مشكلة تقنية`,
    "",
  );

  return lines.join("\n");
}

/** Expanded guide (/llms-full.txt) — full curriculum + articles + FAQs. */
export function renderLlmsFullTxt(data: LlmsData): string {
  const header = renderLlmsTxt(data);
  const lines: string[] = [
    header,
    "---",
    "",
    "# المحتوى الكامل (Full content)",
    "",
  ];

  // ── Curriculum per course (verbatim lesson titles, playlist order) ──
  for (const c of data.courses) {
    const courseLessons = data.lessons
      .filter((l) => l.courseId === c.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    lines.push(
      `## كورس: ${c.titleAr || c.titleEn}`,
      "",
      `- الرابط الكانوني: ${courseUrl(c.slug)}`,
      `- الحالة: ${c.isPremium ? "مدفوع" : "مجاني بالكامل"} | المستوى: ${LEVEL_AR[c.level] ?? c.level} | عدد الحلقات المنشورة: ${courseLessons.length}${
        c.durationHours > 0 ? ` | المدة التقديرية: ${c.durationHours} ساعة` : ""
      }${c.studentCount > 0 ? ` | الطلاب المسجلون: ${c.studentCount}` : ""}`,
      c.rating && Number(c.rating) > 0 ? `- التقييم: ${Number(c.rating).toFixed(1)}/5` : "",
      "",
      "### منهج الحلقات بالترتيب (Curriculum — verbatim YouTube titles)",
      "",
    );
    if (courseLessons.length === 0) {
      lines.push("(لا حلقات منشورة بعد)", "");
    } else {
      courseLessons.forEach((l, i) => {
        const vid = l.videoUrl || "";
        lines.push(`${i + 1}. ${l.titleAr || l.titleEn}${vid ? ` — ${vid}` : ""}${l.isFree ? " (مجانية للمشاهدة بعد تسجيل حساب مجاني)" : ""}`);
      });
      lines.push("");
    }
  }

  // ── Articles ──
  if (data.articles.length > 0) {
    lines.push("# المقالات الهندسية (Articles)", "");
    for (const a of data.articles) {
      const excerpt =
        stripHtml(a.excerptAr || a.excerptEn || a.contentAr, 220) || "";
      const date = a.publishedAt ? new Date(a.publishedAt).toISOString().slice(0, 10) : "";
      lines.push(
        `- [${a.titleAr || a.titleEn}](${BASE_URL}/articles/${encodeURIComponent(a.slug)})${
          date ? ` (${date})` : ""
        }: ${excerpt}`
      );
    }
    lines.push("");
  }

  // ── FAQs (full answers) ──
  if (data.faqs.length > 0) {
    lines.push("# الأسئلة الشائعة مع الإجابات الكاملة (FAQ)", "");
    for (const f of data.faqs) {
      const answer = stripHtml(f.answerAr || f.answerEn, 900);
      lines.push(`## س: ${f.questionAr || f.questionEn}`, "", answer || "", "");
    }
  }

  // ── Platform facts (all measurable/verifiable) ──
  lines.push(
    "# حقائق المنصة (Platform facts)",
    "",
    `- ${data.courses.length} كورس منشور، ${data.lessons.length} حلقة فيديو، ${data.articles.length} مقال.`,
    "- كل حلقة يوتيوب جديدة داخل قائمة تشغيل الكورس تظهر تلقائيًا على المنصة خلال دقائق (نفس العنوان والترتيب).",
    "- حذف/إخفاء فيديو من قائمة اليوتيوب يُزال من المنصة تلقائيًا عند المزامنة الشاملة.",
    "- الشهادات موثقة عبر صفحة التحقق: " + BASE_URL + "/verify/<رقم الشهادة>.",
    "- playback الحلقات داخل المنصة يتطلب حسابًا؛ روابط اليوتيوب العامة متاحة للجميع.",
    "",
  );

  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// DB loaders (published-only, cached 10 min — mirrors seo-meta's policy)
// ─────────────────────────────────────────────────────────────────────────────

let llmsCache: { data: LlmsData | null; expiry: number } = { data: null, expiry: 0 };

async function loadLlmsData(): Promise<LlmsData> {
  if (llmsCache.data && Date.now() < llmsCache.expiry) return llmsCache.data;
  const empty: LlmsData = { courses: [], lessons: [], articles: [], faqs: [] };
  try {
    const { db } = await import("../queries/connection.js");
    const { courses, lessons, articles, faqEntries } = await import("@db/schema");
    const { asc, desc, eq } = await import("drizzle-orm");

    const [courseRows, lessonRows, articleRows, faqRows] = await Promise.all([
      db
        .select({
          id: courses.id,
          slug: courses.slug,
          titleAr: courses.titleAr,
          titleEn: courses.titleEn,
          shortDescAr: courses.shortDescAr,
          descriptionAr: courses.descriptionAr,
          level: courses.level,
          isPremium: courses.isPremium,
          price: courses.price,
          durationHours: courses.durationHours,
          studentCount: courses.studentCount,
          rating: courses.rating,
        })
        .from(courses)
        .where(eq(courses.isPublished, true))
        .orderBy(asc(courses.sortOrder)),
      db
        .select({
          courseId: lessons.courseId,
          titleAr: lessons.titleAr,
          titleEn: lessons.titleEn,
          videoUrl: lessons.videoUrl,
          durationMinutes: lessons.durationMinutes,
          sortOrder: lessons.sortOrder,
          isFree: lessons.isFree,
        })
        .from(lessons)
        .where(eq(lessons.isPublished, true))
        .orderBy(asc(lessons.courseId), asc(lessons.sortOrder))
        .limit(600),
      db
        .select({
          slug: articles.slug,
          titleAr: articles.titleAr,
          titleEn: articles.titleEn,
          excerptAr: articles.excerptAr,
          excerptEn: articles.excerptEn,
          contentAr: articles.contentAr,
          publishedAt: articles.publishedAt,
        })
        .from(articles)
        .where(eq(articles.isPublished, true))
        .orderBy(desc(articles.publishedAt))
        .limit(50),
      db
        .select({
          questionAr: faqEntries.questionAr,
          questionEn: faqEntries.questionEn,
          answerAr: faqEntries.answerAr,
          answerEn: faqEntries.answerEn,
        })
        .from(faqEntries)
        .where(eq(faqEntries.isPublished, true))
        .orderBy(asc(faqEntries.sortOrder))
        .limit(30),
    ]);

    const data: LlmsData = {
      courses: courseRows,
      lessons: lessonRows,
      articles: articleRows,
      faqs: faqRows,
    };
    llmsCache = { data, expiry: Date.now() + 10 * 60 * 1000 };
    return data;
  } catch (err) {
    llmsCache.expiry = Date.now() + 30 * 1000;
    appLogger.warn("[GEO] Failed to load llms data", {
      error: err instanceof Error ? err.message : String(err),
    });
    return llmsCache.data ?? empty;
  }
}

export async function llmsTxt(): Promise<string> {
  return renderLlmsTxt(await loadLlmsData());
}

export async function llmsFullTxt(): Promise<string> {
  return renderLlmsFullTxt(await loadLlmsData());
}
