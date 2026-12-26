/**
 * SEO CONTENT — static GEO layer tests (2026-12-23).
 *
 * The static block + FAQPage JSON-LD are built from HOMEPAGE_FAQS. The
 * critical invariant: that list is BYTE-IDENTICAL to what the homepage
 * actually renders (Home.tsx faqData, Arabic variant). The cross-file check
 * below reads Home.tsx and asserts every question/answer appears in it —
 * if someone edits one file without the other, CI fails.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

import {
  CANONICAL_PERSON_NAME,
  CONTACT_EMAIL,
  DISPLAY_JOB_TITLE,
  OFFICIAL_LINK_LIST,
  PERSON_BIO_AR,
  PERSON_BIO_EN,
  SCHEMA_JOB_TITLE,
  HOMEPAGE_FAQS,
  buildAboutStaticContentHtml,
  buildHomepageFaqJsonLd,
  buildHomepageStaticContentHtml,
  buildRouteStaticH1Html,
} from "./seo-content";

describe("HOMEPAGE_FAQS ↔ Home.tsx visible FAQ parity", () => {
  const homeSource = readFileSync(
    new URL("../../src/pages/Home.tsx", import.meta.url),
    "utf-8"
  );

  it("matches every visible question and answer on the homepage", () => {
    expect(HOMEPAGE_FAQS.length).toBe(5);
    for (const faq of HOMEPAGE_FAQS) {
      expect(homeSource).toContain(faq.q);
      expect(homeSource).toContain(faq.a);
    }
  });

  it("never drifts into retired identities or dead links", () => {
    const json = JSON.stringify({
      faqs: HOMEPAGE_FAQS,
      name: CANONICAL_PERSON_NAME,
      links: OFFICIAL_LINK_LIST,
    });
    expect(json).not.toContain("AhmedElbazEng");
    expect(json).not.toContain("linkedin.com");
    for (const link of OFFICIAL_LINK_LIST) {
      expect(link.startsWith("https://")).toBe(true);
    }
  });

  it("carries the official GitHub account exactly once (entity SEO 2026-12-24)", () => {
    expect(OFFICIAL_LINK_LIST).toContain("https://github.com/ahmedetap");
    expect(OFFICIAL_LINK_LIST.filter((l) => l === "https://github.com/ahmedetap")).toHaveLength(1);
    // The legacy official links keep their order — append-only contract.
    expect(OFFICIAL_LINK_LIST.slice(0, 5)).toEqual([
      "https://www.youtube.com/@AhmedEtap",
      "https://www.facebook.com/engahmedetap/",
      "https://www.instagram.com/ahmedetap1/",
      "https://www.tiktok.com/@ahmedetap",
      "https://t.me/engahmedetap",
    ]);
  });
});

describe("buildHomepageFaqJsonLd", () => {
  it("emits a FAQPage with the exact visible questions", () => {
    const out = buildHomepageFaqJsonLd() as Record<string, unknown>;
    expect(out["@type"]).toBe("FAQPage");
    const entities = out.mainEntity as Array<Record<string, unknown>>;
    expect(entities).toHaveLength(HOMEPAGE_FAQS.length);
    entities.forEach((q, i) => {
      expect(q["@type"]).toBe("Question");
      expect(q.name).toBe(HOMEPAGE_FAQS[i].q);
      expect((q.acceptedAnswer as Record<string, unknown>).text).toBe(HOMEPAGE_FAQS[i].a);
    });
  });
});

describe("buildHomepageStaticContentHtml", () => {
  const html = buildHomepageStaticContentHtml();

  it("answers the owner-mandated identity question with the specialty terms", () => {
    expect(html).toContain("من هو أحمد إيتاب");
    expect(html).toContain("أين أتعلم برنامج ETAP بالعربي");
    for (const term of ["Load Flow", "Short Circuit", "Arc Flash", "DIgSILENT", "SKM", "PVsyst"]) {
      expect(html).toContain(term);
    }
  });

  it("renders the visible FAQ + official links and stays script-safe", () => {
    expect(html).toContain("<details");
    for (const faq of HOMEPAGE_FAQS) {
      expect(html).toContain(faq.q);
    }
    for (const link of OFFICIAL_LINK_LIST) {
      expect(html).toContain(link);
    }
    expect(html).not.toContain("<script");
    expect(html).toContain('id="about-ahmed-etap"');
  });

  it("carries the OWNER-APPROVED bio, headline and official inbox (2026-12-23)", () => {
    expect(html).toContain(CONTACT_EMAIL);
    expect(html).toContain(`mailto:${CONTACT_EMAIL}`);
    expect(html).toContain(DISPLAY_JOB_TITLE);
    // Approved Arabic bio facts (verbatim region).
    expect(html).toContain("جامعة المنصورة");
    expect(html).toContain("تمهيدي الماجستير في تحليل نظم القوى");
    expect(html).toContain("Electrical Power Systems Est. (EPSE)");
    expect(html).toContain("SEGAS LNG");
    // No retired inbox anywhere in the crawler-visible block.
    expect(html).not.toContain("contact@ahmedelbaz.com");
    expect(html).not.toContain("ahmdelbaz28@gmail.com");
  });

  it("keeps the index.html Person facts in sync with the canonical constants", () => {
    const raw = readFileSync(new URL("../../index.html", import.meta.url), "utf-8");
    expect(raw).toContain(CONTACT_EMAIL);
    expect(raw).toContain(SCHEMA_JOB_TITLE);
    expect(raw).toContain("Electrical Power Systems Est. (EPSE)");
    expect(raw).toContain("Mansoura University");
    expect(raw).toContain("PowerWorld Simulator");
    // ✅ ENTITY-SEO (2026-12-24): the org sameAs carries the official GitHub
    // account exactly once. The step-1 Person sameAs holds the 5 social
    // profiles only (GitHub removal awaits the step-7 owner decision).
    expect(raw).toContain("https://github.com/ahmedetap");
    expect(raw.split("https://github.com/ahmedetap").length - 1).toBe(1);
    expect(raw).not.toContain("AhmedElbazEng");
  });
});

describe("canonical standalone Person JSON-LD (owner brief step 1)", () => {
  const raw = readFileSync(new URL("../../index.html", import.meta.url), "utf-8");

  function extractPersonBlock(): Record<string, unknown> {
    const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const parsed = JSON.parse(m[1].trim()) as Record<string, unknown>;
      if (parsed["@id"] === "https://ahmedelbaz.qzz.io/#person") return parsed;
    }
    throw new Error("canonical #person JSON-LD block missing from index.html");
  }

  it("emits the owner-specified Person entity with the exact name, @id and url", () => {
    const person = extractPersonBlock();
    expect(person["@type"]).toBe("Person");
    expect(person["name"]).toBe("أحمد إيتاب — م. أحمد الباز");
    expect(person["alternateName"]).toEqual([
      "Ahmed Etap",
      "AhmedEtap",
      "Ahmed Elbaz",
      "أحمد إيتاب",
      "أحمد الباز",
      "م. أحمد الباز",
    ]);
    expect(person["url"]).toBe("https://ahmedelbaz.qzz.io/about");
    expect(person["jobTitle"]).toBe(SCHEMA_JOB_TITLE);
    expect(person["email"]).toBe(CONTACT_EMAIL);
    // Real instructor photo — live HTTP 200 verified before adding (owner rule:
    // never invent an image URL).
    expect(person["image"]).toBe("https://ahmedelbaz.qzz.io/instructor-ahmed-elbaz.jpg");
    expect((person["worksFor"] as Record<string, unknown>)["name"]).toBe(
      "Electrical Power Systems Est. (EPSE)"
    );
    expect((person["alumniOf"] as Record<string, unknown>)["name"]).toBe("Mansoura University");
    for (const term of ["Load Flow", "Short Circuit", "Arc Flash", "Protection Coordination", "DIgSILENT PowerFactory"]) {
      expect(person["knowsAbout"] as string[]).toContain(term);
    }
  });

  it("carries exactly the 5 official social profiles in sameAs (GitHub removal awaits the step-7 owner decision)", () => {
    const person = extractPersonBlock();
    expect(person["sameAs"]).toEqual([
      "https://www.youtube.com/@AhmedEtap",
      "https://www.facebook.com/engahmedetap/",
      "https://www.instagram.com/ahmedetap1/",
      "https://www.tiktok.com/@ahmedetap",
      "https://t.me/engahmedetap",
    ]);
  });
});

describe("EducationalOrganization JSON-LD (owner brief step 2)", () => {
  const raw = readFileSync(new URL("../../index.html", import.meta.url), "utf-8");

  function extractOrgBlock(): Record<string, unknown> {
    const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const parsed = JSON.parse(m[1].trim()) as Record<string, unknown>;
      if (parsed["@type"] === "EducationalOrganization") return parsed;
    }
    throw new Error("EducationalOrganization JSON-LD block missing from index.html");
  }

  function extractPersonBlock(): Record<string, unknown> {
    const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const parsed = JSON.parse(m[1].trim()) as Record<string, unknown>;
      if (parsed["@id"] === "https://ahmedelbaz.qzz.io/#person") return parsed;
    }
    throw new Error("canonical #person JSON-LD block missing from index.html");
  }

  it("carries the owner brand as name with the exact 6 canonical variants", () => {
    const org = extractOrgBlock();
    expect(org["name"]).toBe("أحمد إيتاب");
    expect(org["alternateName"]).toEqual([
      "Ahmed Etap",
      "AhmedEtap",
      "Ahmed Elbaz",
      "أحمد إيتاب",
      "أحمد الباز",
      "م. أحمد الباز",
    ]);
  });

  it("references the founder by @id — the legacy nested copy is gone", () => {
    const org = extractOrgBlock();
    expect(org["founder"]).toEqual({ "@id": "https://ahmedelbaz.qzz.io/#person" });
    const orgJson = JSON.stringify(org);
    expect(orgJson).not.toContain("AhmedEtap - أحمد إيتاب");
    expect(orgJson).not.toContain("منصة م. أحمد الباز");
    expect(orgJson).not.toContain("Eng Ahmed Elbaz");
    expect(orgJson).not.toContain("Eng. Ahmed Elbaz");
  });

  it("shares the exact alternateName set with the canonical #person block", () => {
    expect(extractOrgBlock()["alternateName"]).toEqual(extractPersonBlock()["alternateName"]);
  });
});

describe("buildRouteStaticH1Html — raw-HTML H1 per route (owner brief step 3)", () => {
  it("mirrors the visible Arabic H1 of each indexable route and stays script-safe", () => {
    const cases: Array<[string, string]> = [
      ["/courses", "تصفح حسب الفئة"],
      ["/articles", "المقالات الهندسية"],
      ["/references", "المراجع الهندسية"],
      ["/faq", "الأسئلة الشائعة"],
      ["/verify", "التحقق من الشهادة"],
      ["/terms", "شروط وأحكام الاستخدام"],
      ["/privacy", "سياسة الخصوصية"],
      ["/refund", "سياسة الاسترداد"],
    ];
    for (const [path, text] of cases) {
      const html = buildRouteStaticH1Html(path);
      expect(html).not.toBeNull();
      expect(html!).toContain("<h1");
      expect(html!).toContain(text);
      expect(html!).not.toContain("<script");
    }
  });

  it("returns null for home (uses the full GEO block), private and dynamic detail routes", () => {
    expect(buildRouteStaticH1Html("/")).toBeNull();
    expect(buildRouteStaticH1Html("/login")).toBeNull();
    expect(buildRouteStaticH1Html("/dashboard")).toBeNull();
    expect(buildRouteStaticH1Html("/courses/etap-basics")).toBeNull();
    expect(buildRouteStaticH1Html("/articles/etap-guide")).toBeNull();
    expect(buildRouteStaticH1Html("/definitely-not-a-route")).toBeNull();
  });

  it("never carries legacy identity strings", () => {
    for (const path of ["/courses", "/articles", "/references", "/faq", "/verify", "/terms", "/privacy", "/refund"]) {
      const html = buildRouteStaticH1Html(path) ?? "";
      expect(html).not.toContain("منصة م. أحمد الباز");
      expect(html).not.toContain("AhmedEtap - أحمد إيتاب");
      expect(html).not.toContain("Eng Ahmed Elbaz");
    }
  });
});

describe("buildAboutStaticContentHtml + About.tsx parity (owner brief step 4)", () => {
  const aboutHtml = buildAboutStaticContentHtml();
  const aboutSource = readFileSync(new URL("../../src/pages/About.tsx", import.meta.url), "utf-8");

  it("renders the entity page: H1, approved bio, headline, inbox and official links", () => {
    expect(aboutHtml).toContain("من هو أحمد إيتاب (Ahmed Etap)؟");
    expect(aboutHtml).toContain(PERSON_BIO_AR);
    expect(aboutHtml).toContain(DISPLAY_JOB_TITLE);
    expect(aboutHtml).toContain(CONTACT_EMAIL);
    expect(aboutHtml).toContain(`mailto:${CONTACT_EMAIL}`);
    for (const link of OFFICIAL_LINK_LIST) {
      expect(aboutHtml).toContain(link);
    }
    // The official reference repository (llms.txt contract) is exposed too.
    expect(aboutHtml).toContain("https://github.com/ahmedetap/AhmedEtap");
    expect(aboutHtml).toContain('id="about-page-static"');
    expect(aboutHtml).not.toContain("<script");
    expect(aboutHtml).not.toContain("منصة م. أحمد الباز");
    expect(aboutHtml).not.toContain("AhmedEtap - أحمد إيتاب");
    expect(aboutHtml).not.toContain("Eng Ahmed Elbaz");
  });

  it("keeps the React About page byte-identical on the shared identity facts", () => {
    expect(aboutSource).toContain("من هو أحمد إيتاب (Ahmed Etap)؟");
    expect(aboutSource).toContain(PERSON_BIO_AR);
    expect(aboutSource).toContain(PERSON_BIO_EN);
    expect(aboutSource).toContain(DISPLAY_JOB_TITLE);
    expect(aboutSource).toContain(CONTACT_EMAIL);
    for (const link of OFFICIAL_LINK_LIST) {
      expect(aboutSource).toContain(link);
    }
    // The React page renders the same canonical title text as the server
    // ROUTE_META["/about"] (SEO.tsx appends the shared brand suffix).
    expect(aboutSource).toContain("من نحن — من هو م. أحمد الباز؟");
    expect(aboutSource).not.toContain("منصة الباز");
    expect(aboutSource).not.toContain("منصة م. أحمد الباز");
  });

  it("uses the dedicated /about static block instead of the plain route-H1 map", () => {
    expect(buildRouteStaticH1Html("/about")).toBeNull();
  });
});
