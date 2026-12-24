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
  PERSON_BIO_EN,
  SCHEMA_JOB_TITLE,
  HOMEPAGE_FAQS,
  buildHomepageFaqJsonLd,
  buildHomepageStaticContentHtml,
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

  it("keeps the index.html founder schema in sync with the canonical Person facts", () => {
    const raw = readFileSync(new URL("../../index.html", import.meta.url), "utf-8");
    expect(raw).toContain(CONTACT_EMAIL);
    expect(raw).toContain(SCHEMA_JOB_TITLE);
    expect(raw).toContain(PERSON_BIO_EN);
    expect(raw).toContain("Electrical Power Systems Est. (EPSE)");
    expect(raw).toContain("https://eps-est.com/");
    expect(raw).toContain("Mansoura University");
    expect(raw).toContain("PowerWorld Simulator");
    // ✅ ENTITY-SEO (2026-12-24): both sameAs arrays in the static block carry
    // the official GitHub account (once per array, never duplicated).
    expect(raw).toContain("https://github.com/ahmedetap");
    expect(raw.split("https://github.com/ahmedetap").length - 1).toBe(2);
    expect(raw).not.toContain("AhmedElbazEng");
  });
});
