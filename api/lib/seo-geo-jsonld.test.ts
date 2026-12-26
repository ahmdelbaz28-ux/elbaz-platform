/**
 * GEO — new JSON-LD builders + AI-crawler robots group (2026-12-23).
 *
 * Covers: buildVideoItemListJsonLd (course lessons → VideoObject ItemList),
 * buildArticleJsonLd (article pages → Article with author/publisher), the
 * enriched buildCourseJsonLd (teaches/isAccessibleForFree/credential), and
 * the explicit generative-engine welcome group in robots.txt.
 */
import { describe, it, expect } from "vitest";

import {
  buildVideoItemListJsonLd,
  buildArticleJsonLd,
  buildCourseJsonLd,
  buildRobotsTxt,
  extractArticleFaq,
} from "./seo-meta";

function courseRowFixture() {
  return {
    id: 44,
    slug: "etap-complete-course",
    titleEn: "ETAP Complete Course",
    titleAr: "كورس ETAP الكامل",
    shortDescEn: null,
    shortDescAr: "كورس ETAP من الصفر حتى الاحتراف",
    descriptionEn: null,
    descriptionAr: null,
    level: "beginner",
    isPremium: false,
    price: "0.00",
    currency: "EGP",
    durationHours: 8,
    rating: "4.8",
    reviewCount: 12,
    studentCount: 120,
    thumbnail: "https://i.ytimg.com/vi/0l7WBjMF6uo/maxresdefault.jpg?v=e62b013e2aa0314d",
    learningOutcomesAr: ["تحليل أنظمة القوى على ETAP", "دراسات Load Flow و Short Circuit"],
    updatedAt: new Date("2026-12-23T00:00:00Z"),
  };
}

describe("buildVideoItemListJsonLd", () => {
  const lessons = [
    {
      id: 1,
      titleEn: "Intro",
      titleAr: "كورس ETAP المجاني | تعلم ETAP من الصفر وحتى الاحتراف",
      videoUrl: "https://www.youtube.com/watch?v=0l7WBjMF6uo",
      durationMinutes: 12,
      sortOrder: 1,
      isFree: true,
      createdAt: new Date("2026-12-01T00:00:00Z"),
    },
    {
      id: 2,
      titleEn: "No video",
      titleAr: "حلقة بلا رابط",
      videoUrl: null,
      durationMinutes: 0,
      sortOrder: 2,
      isFree: false,
      createdAt: null,
    },
  ];

  it("emits an ItemList of VideoObject entries with embed + watch + thumbnail", () => {
    const out = buildVideoItemListJsonLd(lessons, "كورس ETAP الكامل") as {
      numberOfItems: number;
      itemListElement: Array<{ position: number; item: Record<string, unknown> }>;
    } | null;
    expect(out).not.toBeNull();
    // only lessons WITH a usable YouTube URL are emitted
    expect(out!.numberOfItems).toBe(1);
    const item = out!.itemListElement[0].item;
    expect(item["@type"]).toBe("VideoObject");
    expect(item.embedUrl).toBe("https://www.youtube.com/embed/0l7WBjMF6uo");
    expect(item.contentUrl).toBe("https://www.youtube.com/watch?v=0l7WBjMF6uo");
    expect(String(item.thumbnailUrl)).toContain("i.ytimg.com/vi/0l7WBjMF6uo/hqdefault.jpg");
    expect(item.uploadDate).toBe("2026-12-01T00:00:00.000Z");
    expect(item.duration).toBe("PT12M");
  });

  it("returns null when no lesson has a video (nothing honest to declare)", () => {
    const empty = buildVideoItemListJsonLd(
      [lessons[1]],
      "كورس"
    );
    expect(empty).toBeNull();
  });
});

describe("buildArticleJsonLd", () => {
  it("declares author, publisher and ISO dates", () => {
    const out = buildArticleJsonLd(
      {
        slug: "etap-guide",
        titleEn: "ETAP Guide",
        titleAr: "دليل ETAP",
        excerptAr: "مقدمة",
        excerptEn: null,
        contentAr: "<p>نص طويل</p>",
        coverImage: null,
        publishedAt: new Date("2026-12-01T10:00:00Z"),
        updatedAt: new Date("2026-12-20T10:00:00Z"),
      },
      "https://ahmedelbaz.qzz.io/articles/etap-guide"
    ) as Record<string, unknown>;
    expect(out["@type"]).toBe("Article");
    // ✅ GEO (2026-12-23): identity unified — canonical person name + the
    // ONLY official profiles (sameAs), no retired @AhmedElbazEng links.
    // ✅ ENTITY-SEO (2026-12-24): official GitHub account appended.
    // ✅ OWNER BRAND BRIEF (step 6): canonical person identity — brand name —
    // engineer name, byte-identical to the #person JSON-LD in index.html.
    expect((out.author as Record<string, unknown>)["name"]).toBe("أحمد إيتاب — م. أحمد الباز");
    expect((out.author as Record<string, unknown>)["sameAs"]).toEqual([
      "https://www.youtube.com/@AhmedEtap",
      "https://www.facebook.com/engahmedetap/",
      "https://www.instagram.com/ahmedetap1/",
      "https://www.tiktok.com/@ahmedetap",
      "https://t.me/engahmedetap",
      // ✅ OWNER DIRECTIVE (2026-12-27): the owner's live personal LinkedIn
      // profile — PERSON entities only, never the publisher/organization.
      "https://www.linkedin.com/in/ahmedetap",
    ]);
    // ✅ OWNER BRAND BRIEF (step 3): the publisher entity carries the unified
    // brand name.
    expect((out.publisher as Record<string, unknown>)["name"]).toBe("أحمد إيتاب");
    expect(out.datePublished).toBe("2026-12-01T10:00:00.000Z");
    expect(out.dateModified).toBe("2026-12-20T10:00:00.000Z");
    expect(out.mainEntityOfPage).toBe("https://ahmedelbaz.qzz.io/articles/etap-guide");
  });
});

describe("buildCourseJsonLd — GEO enrichment", () => {
  it("declares teaches, free accessibility, credential and search keywords", () => {
    const out = buildCourseJsonLd(courseRowFixture()) as Record<string, unknown>;
    expect(out.isAccessibleForFree).toBe(true);
    expect(out.teaches).toEqual(["تحليل أنظمة القوى على ETAP", "دراسات Load Flow و Short Circuit"]);
    expect(String(out.educationalCredentialAwarded)).toContain("شهادة إتمام");
    expect(String(out.keywords)).toContain("كورس ETAP بالعربي");
    expect(String(out.keywords)).toContain("تعلم ETAP من الصفر");
  });

  it("resolves the instructor to the canonical identity + official sameAs", () => {
    const out = buildCourseJsonLd(courseRowFixture()) as Record<string, unknown>;
    const instructor = out.instructor as Record<string, unknown>;
    expect(instructor["name"]).toBe("أحمد إيتاب — م. أحمد الباز");
    expect(instructor["alternateName"]).toBe("م. أحمد الباز");
    expect(instructor["sameAs"]).toContain("https://www.youtube.com/@AhmedEtap");
    expect(instructor["sameAs"]).toContain("https://t.me/engahmedetap");
    // ✅ OWNER BRAND BRIEF (step 7): the dead GitHub profile (HTTP 404) is
    // gone from every Person sameAs.
    expect(instructor["sameAs"]).not.toContain("https://github.com/ahmedetap");
    expect(JSON.stringify(instructor)).not.toContain("AhmedElbazEng");
    // ✅ OWNER DIRECTIVE (2026-12-27): the ONLY linkedin.com target is the
    // owner's live personal profile (no tracking params, no other handle).
    for (const link of (instructor["sameAs"] as string[]).filter((l) => l.includes("linkedin.com"))) {
      expect(link).toBe("https://www.linkedin.com/in/ahmedetap");
    }
  });
});

describe("extractArticleFaq — article FAQPage source (2026-12-24)", () => {
  const faqContent = [
    "## مقدمة",
    "نص تمهيدي.",
    "## الأسئلة الشائعة",
    "س: هل تصلح نتيجة غير متقاربة؟",
    "ج: لا — النتيجة غير المتقاربة غير صالحة للاعتماد.",
    "س: ما أول فحص؟",
    "ج: تقرير التشغيل ورسائل البرنامج.",
    "## المصادر",
    "- IEEE 3002.2",
  ].join("\n\n");

  it("extracts only complete س:/ج: pairs inside the FAQ section", () => {
    const pairs = extractArticleFaq(faqContent);
    expect(pairs).toEqual([
      { question: "هل تصلح نتيجة غير متقاربة؟", answer: "لا — النتيجة غير المتقاربة غير صالحة للاعتماد." },
      { question: "ما أول فحص؟", answer: "تقرير التشغيل ورسائل البرنامج." },
    ]);
  });

  it("drops a dangling question when the section ends without an answer", () => {
    const dangling = "## الأسئلة الشائعة\n\nس: سؤال بلا جواب؟\n\n## المراجع\n\n- مرجع";
    expect(extractArticleFaq(dangling)).toEqual([]);
  });

  it("returns nothing for articles without an FAQ section", () => {
    expect(extractArticleFaq("## مقدمة\n\nنص فقط.")).toEqual([]);
    expect(extractArticleFaq("")).toEqual([]);
  });
});

describe("buildRobotsTxt — generative engines group", () => {
  const robots = buildRobotsTxt();

  it("explicitly welcomes the major AI crawler user-agents", () => {
    for (const agent of [
      "GPTBot",
      "OAI-SearchBot",
      "ChatGPT-User",
      "ClaudeBot",
      "PerplexityBot",
      "Perplexity-User",
      "Google-Extended",
      "Applebot-Extended",
      "meta-externalagent",
      "YouBot",
      "Bytespider",
    ]) {
      expect(robots).toContain(`User-agent: ${agent}`);
    }
  });

  it("keeps private areas blocked for AI agents too", () => {
    const geoBlock = robots.slice(robots.indexOf("GEO"));
    expect(geoBlock).toContain("Disallow: /admin");
    expect(geoBlock).toContain("Disallow: /dashboard");
  });

  it("points AI engines at the llms guides and keeps the sitemap", () => {
    expect(robots).toContain("llms.txt: https://ahmedelbaz.qzz.io/llms.txt");
    expect(robots).toContain("llms-full.txt: https://ahmedelbaz.qzz.io/llms-full.txt");
    expect(robots).toContain("Sitemap: https://ahmedelbaz.qzz.io/sitemap.xml");
  });
});
