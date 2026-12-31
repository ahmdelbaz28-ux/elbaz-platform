/**
 * Tests for the same-origin link splitter used by the article renderer.
 * The splitter must stay pure and injection-safe: it only ever returns plain
 * strings — the renderers escape the text and the href themselves. Anything
 * that is not a plain same-site path MUST stay plain text.
 */
import { describe, expect, it } from "vitest";

import { splitTextWithLinks } from "./richtext-links";

describe("splitTextWithLinks — same-origin URLs become links", () => {
  it("returns one text segment when there is nothing to link", () => {
    expect(splitTextWithLinks("نص عربي بلا روابط")).toEqual([
      { type: "text", text: "نص عربي بلا روابط", href: "" },
    ]);
    expect(splitTextWithLinks("")).toEqual([{ type: "text", text: "", href: "" }]);
  });

  it("turns a site URL into a same-origin path link", () => {
    const out = splitTextWithLinks(
      "الكورس العملي: https://ahmedelbaz.qzz.io/courses/etap-complete-course"
    );
    expect(out).toEqual([
      { type: "text", text: "الكورس العملي: ", href: "" },
      { type: "link", text: "https://ahmedelbaz.qzz.io/courses/etap-complete-course", href: "/courses/etap-complete-course" },
    ]);
  });

  it("links the course page and both sibling articles in one CTA block", () => {
    const out = splitTextWithLinks(
      "- الكورس: https://ahmedelbaz.qzz.io/courses/etap-complete-course\n- مقال 1: https://ahmedelbaz.qzz.io/articles/etap-load-flow-convergence\n- مقال 2: https://ahmedelbaz.qzz.io/articles/etap-power-system-analysis-guide"
    );
    expect(out.filter((s) => s.type === "link").map((s) => s.href)).toEqual([
      "/courses/etap-complete-course",
      "/articles/etap-load-flow-convergence",
      "/articles/etap-power-system-analysis-guide",
    ]);
    // nothing is lost: the segments re-assemble into the original text
    expect(out.map((s) => s.text).join("")).toContain("https://ahmedelbaz.qzz.io/courses/etap-complete-course");
  });

  it("keeps sentence punctuation out of the link", () => {
    const out = splitTextWithLinks("اقرأ https://ahmedelbaz.qzz.io/faq?x=1#top. ثم أكمل");
    expect(out).toEqual([
      { type: "text", text: "اقرأ ", href: "" },
      { type: "link", text: "https://ahmedelbaz.qzz.io/faq?x=1#top", href: "/faq?x=1#top" },
      { type: "text", text: ". ثم أكمل", href: "" },
    ]);
  });

  it("keeps a closing parenthesis and sentence punctuation out of the link", () => {
    const out = splitTextWithLinks("(انظر https://ahmedelbaz.qzz.io/articles/etap-guide)");
    expect(out[0]).toEqual({ type: "text", text: "(انظر ", href: "" });
    expect(out[1]).toEqual({
      type: "link",
      text: "https://ahmedelbaz.qzz.io/articles/etap-guide",
      href: "/articles/etap-guide",
    });
    expect(out[2]).toEqual({ type: "text", text: ")", href: "" });
  });

  it("never glues a word typed right after the URL into the href", () => {
    const glued = "https://ahmedelbaz.qzz.io/coursesالكورس";
    const out = splitTextWithLinks(glued);
    expect(out.filter((s) => s.type === "link").map((s) => s.href)).toEqual(["/courses"]);
    expect(out.map((s) => s.text).join("")).toBe(glued);
  });

  it("normalises host case and the default port to the canonical origin", () => {
    const out = splitTextWithLinks("https://AHMEDELBAZ.qzz.io:443/courses");
    expect(out).toEqual([
      { type: "link", text: "https://AHMEDELBAZ.qzz.io:443/courses", href: "/courses" },
    ]);
  });

  it("accepts an upper-case scheme as a same-origin link", () => {
    const out = splitTextWithLinks("HTTPS://ahmedelbaz.qzz.io/about");
    expect(out).toEqual([{ type: "link", text: "HTTPS://ahmedelbaz.qzz.io/about", href: "/about" }]);
  });
});

describe("splitTextWithLinks — everything unsafe stays plain text", () => {
  const staysText = (input: string) => {
    const out = splitTextWithLinks(input);
    expect(out.every((s) => s.type === "text")).toBe(true);
    expect(out.map((s) => s.text).join("")).toBe(input);
  };

  it("leaves other hosts alone (IEEE, IEC, ETAP, look-alike subdomains)", () => {
    staysText("https://standards.ieee.org/ieee/3002.3/4774");
    staysText("https://webstore.iec.ch/en/publication/24100");
    staysText("https://etap.com/product/short-circuit-software");
    staysText("https://ahmedelbaz.qzz.io.evil.example/courses/etap-complete-course");
    staysText("https://evil.example/ahmedelbaz.qzz.io/courses");
    staysText("https://ahmedelbaz.qzz.io.evil.example/courses");
  });

  it("refuses a protocol-relative escape path", () => {
    staysText("https://ahmedelbaz.qzz.io//evil.example/courses");
  });

  it("refuses URLs carrying credentials and non-http schemes", () => {
    staysText("https://user:pass@ahmedelbaz.qzz.io/courses");
    staysText("javascript:alert(1)");
    staysText("ftp://ahmedelbaz.qzz.io/courses");
  });

  it("leaves a malformed URL (unparseable port) as plain text", () => {
    staysText("https://ahmedelbaz.qzz.io:99999999/courses");
  });

  it("never lets surrounding markup or control characters into the href", () => {
    const markup = '<a href="https://ahmedelbaz.qzz.io/courses">x</a>';
    const out = splitTextWithLinks(markup);
    // the URL itself is a clean same-origin path; every other character stays text
    expect(out.filter((s) => s.type === "link").map((s) => s.href)).toEqual(["/courses"]);
    expect(out.map((s) => s.text).join("")).toBe(markup);

    const control = splitTextWithLinks("https://ahmedelbaz.qzz.io/courses\u0000path");
    expect(control.filter((s) => s.type === "link").map((s) => s.href)).toEqual(["/courses"]);
    expect(control.map((s) => s.text).join("")).toBe("https://ahmedelbaz.qzz.io/courses\u0000path");
  });
});
