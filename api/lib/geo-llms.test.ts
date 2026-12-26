/**
 * GEO — llms.txt / llms-full.txt render tests (2026-12-23).
 *
 * The guides are the AI-engine content surface: everything must be real DB
 * data, canonically linked, and free of HTML/undefined leakage.
 */
import { describe, it, expect } from "vitest";

import { renderLlmsTxt, renderLlmsFullTxt, type LlmsData } from "./geo-llms";

function fixture(): LlmsData {
  return {
    courses: [
      {
        id: 44,
        slug: "etap-complete-course",
        titleAr: "كورس ETAP الكامل",
        titleEn: "ETAP Complete Course",
        shortDescAr: "كورس ETAP من الصفر حتى الاحتراف",
        descriptionAr: null,
        level: "beginner",
        isPremium: false,
        price: "0.00",
        durationHours: 8,
        studentCount: 120,
        rating: "4.8",
      },
    ],
    lessons: [
      {
        courseId: 44,
        titleAr: "كورس ETAP المجاني | تعلم ETAP من الصفر وحتى الاحتراف",
        titleEn: "Free ETAP course",
        videoUrl: "https://www.youtube.com/watch?v=0l7WBjMF6uo",
        durationMinutes: 12,
        sortOrder: 1,
        isFree: true,
      },
      {
        courseId: 44,
        titleAr: "شرح Theme Toolbar في ETAP",
        titleEn: "Theme toolbar",
        videoUrl: "https://www.youtube.com/watch?v=Jq_tW_-G_eQ",
        durationMinutes: null,
        sortOrder: 2,
        isFree: false,
      },
    ],
    articles: [
      {
        slug: "etap-guide",
        titleAr: "دليل ETAP",
        titleEn: "ETAP guide",
        excerptAr: "دليل عملي شامل",
        excerptEn: null,
        contentAr: "<p>محتوى مع علامات HTML يجب أن تُزال</p>",
        publishedAt: new Date("2026-12-01T10:00:00Z"),
      },
    ],
    faqs: [
      {
        questionAr: "هل الكورس مجاني؟",
        questionEn: "Is the course free?",
        answerAr: "نعم، <b>الكورس الأساسي مجاني بالكامل</b>.",
        answerEn: "Yes.",
      },
    ],
  };
}

describe("renderLlmsTxt — short guide", () => {
  it("starts with the platform H1 and a summary blockquote", () => {
    const out = renderLlmsTxt(fixture());
    // ✅ OWNER BRAND BRIEF (step 6): unified brand H1.
    expect(out.startsWith("# أحمد إيتاب")).toBe(true);
    expect(out).toContain("Ahmed Etap");
    expect(out).not.toContain("منصة م. أحمد الباز");
    expect(out).toContain("> منصة تعليمية عربية");
  });

  it("links courses canonically and marks free courses", () => {
    const out = renderLlmsTxt(fixture());
    expect(out).toContain("[كورس ETAP الكامل](https://ahmedelbaz.qzz.io/courses/etap-complete-course)");
    expect(out).toContain("مجاني");
  });

  it("includes a citation-guidance section pointing at llms-full.txt", () => {
    const out = renderLlmsTxt(fixture());
    expect(out).toContain("كيف تستشهد بهذا المحتوى");
    expect(out).toContain("llms-full.txt");
  });

  it("reports the real lesson count", () => {
    const out = renderLlmsTxt(fixture());
    expect(out).toContain("2 حلقة منشورة");
  });

  it("never leaks HTML or undefined", () => {
    const out = renderLlmsTxt(fixture());
    expect(out).not.toContain("<b>");
    expect(out).not.toContain("undefined");
  });

  it("presents the identity bilingually with the official channels only (GEO 2026-12-23)", () => {
    const out = renderLlmsTxt(fixture());
    // Bilingual: English about section answers "who is / where to learn".
    expect(out).toContain("About in English — Who is Ahmed Etap?");
    expect(out).toContain("Where to learn ETAP in Arabic");
    expect(out).toContain("Load Flow");
    // Identity string unified (owner brand brief step 6).
    expect(out).toContain("أحمد إيتاب — م. أحمد الباز");
    expect(out).not.toContain("AhmedEtap - أحمد إيتاب");
    // ONLY the official profiles — retired/dead handles must never return.
    expect(out).toContain("youtube.com/@AhmedEtap");
    expect(out).toContain("facebook.com/engahmedetap/");
    expect(out).toContain("instagram.com/ahmedetap1/");
    expect(out).toContain("tiktok.com/@ahmedetap");
    expect(out).toContain("t.me/engahmedetap");
    // ✅ OWNER BRAND BRIEF (step 7): the GitHub profile + the reference repo
    // both verified DEAD (HTTP 404, 2026-12-26) — removed from the AI surface
    // (a dead link can never ground an entity).
    expect(out).not.toContain("github.com");
    expect(out).not.toContain("AhmedElbazEng");
    // ✅ OWNER DIRECTIVE (2026-12-27): the owner's live personal LinkedIn
    // profile joins the official channels — declared as a PERSONAL profile.
    expect(out).toContain("linkedin.com/in/ahmedetap");
    expect(out).toContain("personal profile");
  });

  it("carries the OWNER-APPROVED bilingual bios + official inbox verbatim (2026-12-23)", () => {
    const out = renderLlmsTxt(fixture());
    // Arabic bio section (verbatim approved facts).
    expect(out).toContain("من هو أحمد إيتاب؟ (About — بالعربي)");
    expect(out).toContain("جامعة المنصورة");
    expect(out).toContain("تمهيدي الماجستير في تحليل نظم القوى");
    expect(out).toContain("Electrical Power Systems Est. (EPSE)");
    expect(out).toContain("SEGAS LNG");
    // English bio verbatim (owner-approved).
    expect(out).toContain("Pre-Master in Power Analysis");
    expect(out).toContain("Saudi Aramco");
    expect(out).toContain("PowerWorld Simulator");
    // Display headline + the ONE official contact inbox.
    expect(out).toContain("Power Systems Design Engineer & Practical ETAP Instructor");
    expect(out).toContain("ahmedetap@ahmedelbaz.qzz.io");
    // Retired addresses must never reappear in the AI surface.
    expect(out).not.toContain("noreply@ahmedelbaz.qzz.io");
    expect(out).not.toContain("contact@ahmedelbaz.com");
    expect(out).not.toContain("ahmdelbaz28@gmail.com");
  });

  // ✅ OWNER BRIEF (2026-12-24): the short guide surfaces the latest articles.
  it("lists the latest published articles with canonical links and dates", () => {
    const out = renderLlmsTxt(fixture());
    expect(out).toContain("أحدث المقالات الهندسية (Latest engineering articles)");
    expect(out).toContain("[دليل ETAP](https://ahmedelbaz.qzz.io/articles/etap-guide)");
    expect(out).toContain("2026-12-01");
    // HTML in the source content must be stripped, never leaked.
    expect(out).not.toContain("<p>");
  });

  it("omits the articles section entirely when no articles are published", () => {
    const empty = { ...fixture(), articles: [] };
    const out = renderLlmsTxt(empty);
    expect(out).not.toContain("أحدث المقالات الهندسية");
  });
});

describe("renderLlmsFullTxt — expanded guide", () => {
  it("lists the full curriculum verbatim in playlist order with watch URLs", () => {
    const out = renderLlmsFullTxt(fixture());
    expect(out).toContain("منهج الحلقات بالترتيب");
    const pos1 = out.indexOf("كورس ETAP المجاني | تعلم ETAP من الصفر وحتى الاحتراف");
    const pos2 = out.indexOf("شرح Theme Toolbar في ETAP");
    expect(pos1).toBeGreaterThan(-1);
    expect(pos2).toBeGreaterThan(pos1);
    expect(out).toContain("https://www.youtube.com/watch?v=0l7WBjMF6uo");
  });

  it("includes articles with HTML-stripped excerpts and dates", () => {
    const out = renderLlmsFullTxt(fixture());
    expect(out).toContain("[دليل ETAP](https://ahmedelbaz.qzz.io/articles/etap-guide)");
    expect(out).toContain("2026-12-01");
    expect(out).not.toContain("<p>");
  });

  it("includes full FAQ answers with HTML stripped", () => {
    const out = renderLlmsFullTxt(fixture());
    expect(out).toContain("س: هل الكورس مجاني؟");
    expect(out).toContain("الكورس الأساسي مجاني بالكامل");
    expect(out).not.toContain("<b>");
  });

  it("emits platform facts that stay verifiable", () => {
    const out = renderLlmsFullTxt(fixture());
    expect(out).toContain("حقائق المنصة");
    expect(out).toContain("تظهر تلقائيًا على المنصة خلال دقائق");
  });
});
