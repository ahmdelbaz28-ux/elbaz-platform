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
  OFFICIAL_LINK_LIST,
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
});
