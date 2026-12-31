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
  buildStaticFooterHtml,
  buildStaticNavHtml,
} from "./seo-content";

describe("HOMEPAGE_FAQS ↔ Home.tsx visible FAQ parity", () => {
  const homeSource = readFileSync(
    new URL("../../src/pages/Home.tsx", import.meta.url),
    "utf-8"
  );

  it("matches every visible question and answer on the homepage", () => {
    expect(HOMEPAGE_FAQS).toHaveLength(5);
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
    // ✅ OWNER DIRECTIVE (2026-12-27): the ONLY linkedin.com target allowed
    // anywhere is the owner's live personal profile — no tracking params,
    // no other handle.
    for (const link of OFFICIAL_LINK_LIST.filter((l) => l.includes("linkedin.com"))) {
      expect(link).toBe("https://www.linkedin.com/in/ahmedetap");
    }
    for (const link of OFFICIAL_LINK_LIST) {
      expect(link.startsWith("https://")).toBe(true);
    }
  });

  it("carries exactly the 6 LIVE official profiles (step 7: dead GitHub removed; 2026-12-27: owner's live personal LinkedIn added)", () => {
    // ✅ OWNER BRAND BRIEF (step 7): the GitHub profile AND the AhmedEtap
    // reference repo both verified DEAD (HTTP 404, 2026-12-26 — sanity-checked
    // against a known-good profile). sameAs / official-links carry reachable
    // targets only; the 5 live social profiles keep their order, and the
    // owner's live personal LinkedIn profile is appended (PERSON entities
    // only — the #organization sameAs keeps its own 5-link literal).
    expect(OFFICIAL_LINK_LIST).toEqual([
      "https://www.youtube.com/@AhmedEtap",
      "https://www.facebook.com/engahmedetap/",
      "https://www.instagram.com/ahmedetap1/",
      "https://www.tiktok.com/@ahmedetap",
      "https://t.me/engahmedetap",
      "https://www.linkedin.com/in/ahmedetap",
    ]);
    expect(OFFICIAL_LINK_LIST.some((l) => l.includes("github.com"))).toBe(false);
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
    // ✅ OWNER BRAND BRIEF (step 7): the GitHub profile was verified DEAD
    // (HTTP 404) — removed from the static block entirely.
    expect(raw).not.toContain("https://github.com/ahmedetap");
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

  it("carries exactly the 6 official social profiles in the Person sameAs (step 7: GitHub removed — verified dead; 2026-12-27: owner's live personal LinkedIn added)", () => {
    const person = extractPersonBlock();
    expect(person["sameAs"]).toEqual([
      "https://www.youtube.com/@AhmedEtap",
      "https://www.facebook.com/engahmedetap/",
      "https://www.instagram.com/ahmedetap1/",
      "https://www.tiktok.com/@ahmedetap",
      "https://t.me/engahmedetap",
      "https://www.linkedin.com/in/ahmedetap",
    ]);
  });
});

describe("EducationalOrganization JSON-LD (owner brief step 4)", () => {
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

  it("is the owner-pinned EXACT JSON (step 4): @id + name + 3 alternateName variants + the 6-link sameAs (2026-12-28: LinkedIn mirrors the Person entity)", () => {
    const org = extractOrgBlock();
    expect(org["@id"]).toBe("https://ahmedelbaz.qzz.io/#organization");
    expect(org["name"]).toBe("Ahmed Etap — م. أحمد الباز");
    expect(org["alternateName"]).toEqual(["أحمد إيتاب", "Ahmed Etap", "منصة أحمد إيتاب"]);
    expect(org["url"]).toBe("https://ahmedelbaz.qzz.io");
    expect(org["logo"]).toBe("https://ahmedelbaz.qzz.io/logo-circle.png");
    expect(org["email"]).toBe("ahmedetap@ahmedelbaz.qzz.io");
    // ✅ OWNER DIRECTIVE (2026-12-28): LinkedIn joins the #organization
    // sameAs — EducationalOrganization now matches the Person entity.
    expect(org["sameAs"]).toEqual([
      "https://www.youtube.com/@AhmedEtap",
      "https://www.facebook.com/engahmedetap/",
      "https://www.instagram.com/ahmedetap1/",
      "https://www.tiktok.com/@ahmedetap",
      "https://t.me/engahmedetap",
      "https://www.linkedin.com/in/ahmedetap",
    ]);
  });

  it("references the founder by @id — the legacy nested copy is gone", () => {
    const org = extractOrgBlock();
    expect(org["founder"]).toEqual({ "@id": "https://ahmedelbaz.qzz.io/#person" });
  });

  it("carries no legacy or invented names anywhere", () => {
    const orgJson = JSON.stringify(extractOrgBlock());
    expect(orgJson).not.toContain("AhmedEtap - أحمد إيتاب");
    expect(orgJson).not.toContain("منصة م. أحمد الباز");
    expect(orgJson).not.toContain("Eng Ahmed Elbaz");
    expect(orgJson).not.toContain("Eng. Ahmed Elbaz");
    expect(orgJson).not.toContain("أحمد إيتاب (Ahmed Etap)");
  });
});

describe("buildRouteStaticH1Html — raw-HTML H1 per route (owner brief step 3)", () => {
  it("mirrors the visible Arabic H1 of each indexable route and stays script-safe", () => {
    const cases: Array<[string, string]> = [
      // ✅ OWNER BRAND BRIEF (step 3): owner-pinned literal H1s.
      ["/courses", "كل كورسات أحمد إيتاب — م. أحمد الباز في الهندسة الكهربية وETAP"],
      ["/articles", "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP"],
      ["/references", "المراجع الهندسية"],
      ["/faq", "الأسئلة الشائعة عن كورسات أحمد إيتاب — م. أحمد الباز"],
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
    // ✅ OWNER BRAND BRIEF (step 3): the about H1 is the unified full name.
    expect(aboutHtml).toContain("أحمد إيتاب — م. أحمد الباز");
    expect(aboutHtml).not.toContain("من هو أحمد إيتاب (Ahmed Etap)؟");
    expect(aboutHtml).toContain(PERSON_BIO_AR);
    expect(aboutHtml).toContain(DISPLAY_JOB_TITLE);
    expect(aboutHtml).toContain(CONTACT_EMAIL);
    expect(aboutHtml).toContain(`mailto:${CONTACT_EMAIL}`);
    for (const link of OFFICIAL_LINK_LIST) {
      expect(aboutHtml).toContain(link);
    }
    // The official reference repository was ALSO verified dead — no GitHub
    // target of any kind remains in the entity surface.
    expect(aboutHtml).not.toContain("github.com");
    expect(aboutHtml).toContain('id="about-page-static"');
    expect(aboutHtml).not.toContain("<script");
    expect(aboutHtml).not.toContain("منصة م. أحمد الباز");
    expect(aboutHtml).not.toContain("AhmedEtap - أحمد إيتاب");
    expect(aboutHtml).not.toContain("Eng Ahmed Elbaz");
  });

  it("keeps the React About page byte-identical on the shared identity facts", () => {
    expect(aboutSource).toContain("أحمد إيتاب — م. أحمد الباز");
    expect(aboutSource).toContain(PERSON_BIO_AR);
    expect(aboutSource).toContain(PERSON_BIO_EN);
    expect(aboutSource).toContain(DISPLAY_JOB_TITLE);
    expect(aboutSource).toContain(CONTACT_EMAIL);
    for (const link of OFFICIAL_LINK_LIST) {
      expect(aboutSource).toContain(link);
    }
    // The React page renders the same canonical title text as the server
    // ROUTE_META["/about"] (owner brief step 3 — literal title, no suffix).
    expect(aboutSource).toContain("عن أحمد إيتاب — م. أحمد الباز | مهندس نظم قوى ومدرّس ETAP");
    expect(aboutSource).not.toContain("منصة الباز");
    expect(aboutSource).not.toContain("منصة م. أحمد الباز");
  });

  it("uses the dedicated /about static block instead of the plain route-H1 map", () => {
    expect(buildRouteStaticH1Html("/about")).toBeNull();
  });
});

describe("buildStaticNavHtml / buildStaticFooterHtml (owner brief step 5)", () => {
  const nav = buildStaticNavHtml();
  const footer = buildStaticFooterHtml();

  it("nav: «عن أحمد إيتاب» → /about is the last item before the login CTA", () => {
    expect(nav).toContain("<nav");
    expect(nav).toContain("عن أحمد إيتاب");
    const aboutIdx = nav.indexOf('href="/about"');
    const loginIdx = nav.indexOf('href="/login"');
    expect(aboutIdx).toBeGreaterThan(-1);
    expect(loginIdx).toBeGreaterThan(aboutIdx);
  });

  it("footer: the «المنصة» column opens with عن أحمد إيتاب → /about", () => {
    expect(footer).toContain("<footer");
    const platformIdx = footer.indexOf("المنصة");
    const firstAbout = footer.indexOf('href="/about"');
    expect(platformIdx).toBeGreaterThan(-1);
    expect(firstAbout).toBeGreaterThan(platformIdx);
  });

  it("footer: the unified signature line links /about", () => {
    expect(footer).toContain(
      ">أحمد إيتاب — م. أحمد الباز · مهندس نظم قوى ومدرّس ETAP</a>"
    );
    expect(footer).not.toContain("<script");
  });

  it("home + about blocks wrap with nav + footer; no scripts ship", () => {
    const home = buildHomepageStaticContentHtml();
    const about = buildAboutStaticContentHtml();
    for (const html of [home, about]) {
      expect(html).toContain("<nav");
      expect(html).toContain("<footer");
      expect(html).toContain('href="/about"');
      expect(html).not.toContain("<script");
    }
    // nav first, footer last
    expect(home.indexOf("<nav")).toBe(0);
    expect(home.lastIndexOf("<footer")).toBeGreaterThan(home.lastIndexOf("</section>"));
  });
});
