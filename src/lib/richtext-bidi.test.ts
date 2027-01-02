/**
 * OWNER DIRECTIVE (2027-01-03): Arabic and English on the same line must read
 * harmoniously inside the right-to-left article body. These tests pin the
 * isolation rules of richtext-bidi.ts — what gets isolated, what must stay
 * outside, and the reassembly invariant (no character ever lost or moved).
 */
import { describe, expect, it } from "vitest";

import { ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE } from "../../db/seed-content/article-etap-load-flow-convergence.js";
import { ETAP_PROTECTIVE_COORDINATION_ARTICLE } from "../../db/seed-content/article-etap-protective-device-coordination-tcc.js";
import { ETAP_SHORT_CIRCUIT_ARTICLE } from "../../db/seed-content/article-etap-short-circuit-iec-60909-vs-ieee-c37.js";
import { splitTextWithLtrRuns } from "./richtext-bidi";

const ltr = (text: string) => ({ type: "ltr", text });
const text = (value: string) => ({ type: "text", text: value });

describe("splitTextWithLtrRuns — what is isolated", () => {
  it("leaves pure Arabic text untouched as one segment", () => {
    expect(splitTextWithLtrRuns("نص عربي بلا أي رموز لاتينية")).toEqual([text("نص عربي بلا أي رموز لاتينية")]);
    expect(splitTextWithLtrRuns("تيار القصر")).toEqual([text("تيار القصر")]);
  });

  it("isolates a whole Latin-only text as one run", () => {
    expect(splitTextWithLtrRuns("IEEE Std 242-2001 (IEEE Buff Book)")).toEqual([ltr("IEEE Std 242-2001 (IEEE Buff Book)")]);
  });

  it("keeps letter-sign-digit expressions intact — the IEC curve equation", () => {
    const runs = splitTextWithLtrRuns("المعادلة t = (k × β) / ((I/Is)^α - 1) حيث Is تيار التقاطع");
    expect(runs).toEqual([
      text("المعادلة "),
      ltr("t = (k × β) / ((I/Is)^α - 1)"),
      text(" حيث "),
      ltr("Is"),
      text(" تيار التقاطع"),
    ]);
  });

  it("keeps the IEEE curve equation intact including its balanced closing bracket", () => {
    const runs = splitTextWithLtrRuns("ومعادلة IEEE بالصورة t = TD × (A/(M^p - 1) + B) حيث M نسبة التيار");
    expect(runs).toEqual([
      text("ومعادلة "),
      ltr("IEEE"),
      text(" بالصورة "),
      ltr("t = TD × (A/(M^p - 1) + B)"),
      text(" حيث "),
      ltr("M"),
      text(" نسبة التيار"),
    ]);
  });

  it("keeps an exponent with a mirrored-bracket risk intact (published short-circuit article)", () => {
    const runs = splitTextWithLtrRuns("حيث κ = 1.02 + 0.98·e^(−3R/X) وهي صالحة");
    expect(runs).toEqual([text("حيث "), ltr("κ = 1.02 + 0.98·e^(−3R/X)"), text(" وهي صالحة")]);
  });

  it("keeps a constant assignment in its written order", () => {
    expect(splitTextWithLtrRuns("بثوابت k = 0.14 وα = 0.02.")).toEqual([
      text("بثوابت "),
      ltr("k = 0.14"),
      text(" و"),
      ltr("α = 0.02"),
      text("."),
    ]);
  });

  it("keeps value signs (± % °) attached to their number", () => {
    expect(splitTextWithLtrRuns("سماحية ±7.5% لمحولات")).toEqual([text("سماحية "), ltr("±7.5%"), text(" لمحولات")]);
  });
});

describe("splitTextWithLtrRuns — what stays outside", () => {
  it("leaves sentence punctuation to the Arabic reading order (a colon after a Latin word)", () => {
    expect(splitTextWithLtrRuns("في برنامج ETAP: الفرق")).toEqual([text("في برنامج "), ltr("ETAP"), text(": الفرق")]);
  });

  it("leaves a balanced sentence bracket pair outside — the UBA mirrors them correctly", () => {
    expect(splitTextWithLtrRuns("تيار القصر (Short Circuit) في برنامج")).toEqual([
      text("تيار القصر ("),
      ltr("Short Circuit"),
      text(") في برنامج"),
    ]);
  });

  it("treats the Arabic comma as a run boundary", () => {
    expect(splitTextWithLtrRuns("IEC 60909 وANSI/IEEE C37، معامل")).toEqual([
      ltr("IEC 60909"),
      text(" و"),
      ltr("ANSI/IEEE C37"),
      text("، معامل"),
    ]);
  });

  it("keeps an external URL intact down to its trailing slash (stays plain text for the renderer)", () => {
    expect(splitTextWithLtrRuns("المصدر: https://standards.ieee.org/ieee/242/426/ ثم")).toEqual([
      text("المصدر: "),
      ltr("https://standards.ieee.org/ieee/242/426/"),
      text(" ثم"),
    ]);
  });

  it("leaves the bracket closing an Arabic parenthetical outside the runs around it", () => {
    expect(splitTextWithLtrRuns("ومحتواها منتقل إلى سلسلة IEEE 3004): https://standards.ieee.org/ieee/242/426/")).toEqual([
      text("ومحتواها منتقل إلى سلسلة "),
      ltr("IEEE 3004"),
      // the closing bracket and the colon belong to the Arabic flow (they sit
      // between the two runs in right-to-left reading order)
      text("): "),
      ltr("https://standards.ieee.org/ieee/242/426/"),
    ]);
  });

  it("keeps a sentence full stop outside a trailing Latin word", () => {
    expect(splitTextWithLtrRuns("وفق معيار IEC 60255.")).toEqual([text("وفق معيار "), ltr("IEC 60255"), text(".")]);
  });

  it("isolates bare numbers too, so ranges and units can never reorder", () => {
    expect(splitTextWithLtrRuns("بين 1.5 و4 دورات")).toEqual([text("بين "), ltr("1.5"), text(" و"), ltr("4"), text(" دورات")]);
  });
});

describe("splitTextWithLtrRuns — degenerate input", () => {
  it("returns one empty text segment for an empty string", () => {
    expect(splitTextWithLtrRuns("")).toEqual([text("")]);
  });

  it("survives pathological bracket input without recursion depth or quadratic cost", () => {
    const hostile = `عربي ${"a)".repeat(20000)} عربي ${")".repeat(20000)} 12`;
    const started = Date.now();
    const segments = splitTextWithLtrRuns(hostile);
    expect(segments.map((s) => s.text).join("")).toBe(hostile);
    // well under a second for 60k characters — linear, no stack overflow
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("returns punctuation-only text as one plain segment", () => {
    expect(splitTextWithLtrRuns("— : ( ) ، ")).toEqual([text("— : ( ) ، ")]);
  });
});

describe("splitTextWithLtrRuns — reassembly invariant over the published articles", () => {
  const bodies = [
    ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE.contentAr,
    ETAP_SHORT_CIRCUIT_ARTICLE.contentAr,
    ETAP_PROTECTIVE_COORDINATION_ARTICLE.contentAr,
  ];

  it.each(bodies.map((body, i) => [i, body]))("body #%i: segments concatenate back to the exact source text", (_i, body) => {
    const segments = splitTextWithLtrRuns(body);
    expect(segments.map((s) => s.text).join("")).toBe(body);
    expect(segments.length).toBeGreaterThan(1);
  });

  it("every isolated run carries a Latin letter or a digit and never an Arabic letter", () => {
    for (const body of bodies) {
      for (const segment of splitTextWithLtrRuns(body)) {
        if (segment.type !== "ltr") continue;
        expect(segment.text).toMatch(/[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9]/u);
        expect(segment.text).not.toMatch(/\p{Script=Arabic}/u);
      }
    }
  });

  it("isolates the scrambled-prone expressions of the published short-circuit article", () => {
    const runs = splitTextWithLtrRuns(ETAP_SHORT_CIRCUIT_ARTICLE.contentAr);
    const isolated = runs.filter((s) => s.type === "ltr").map((s) => s.text);
    expect(isolated).toContain("I″k = c·Un/(√3·|Z_k|)");
    expect(isolated).toContain("i_dc(t) = √2·I″k·e^(−2π·f·t·R/X)");
  });
});
