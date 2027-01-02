/**
 * The shared inline splitter both article renderers consume: links first,
 * then LTR isolation on the remaining text (owner directive 2027-01-03).
 */
import { describe, expect, it } from "vitest";

import { ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE } from "../../db/seed-content/article-etap-load-flow-convergence.js";
import { ETAP_PROTECTIVE_COORDINATION_ARTICLE } from "../../db/seed-content/article-etap-protective-device-coordination-tcc.js";
import { ETAP_SHORT_CIRCUIT_ARTICLE } from "../../db/seed-content/article-etap-short-circuit-iec-60909-vs-ieee-c37.js";
import { splitInlineArticleText } from "./richtext-inline";

describe("splitInlineArticleText", () => {
  it("returns one plain text segment when there is nothing to link or isolate", () => {
    expect(splitInlineArticleText("نص عربي خالص")).toEqual([{ type: "text", text: "نص عربي خالص" }]);
  });

  it("emits a same-origin URL as ONE link segment — never bidi-split", () => {
    expect(splitInlineArticleText("الكورس: https://ahmedelbaz.qzz.io/courses/etap-complete-course")).toEqual([
      { type: "text", text: "الكورس: " },
      { type: "link", text: "https://ahmedelbaz.qzz.io/courses/etap-complete-course", href: "/courses/etap-complete-course" },
    ]);
  });

  it("composes links and isolated runs in reading order", () => {
    expect(splitInlineArticleText("اقرأ https://ahmedelbaz.qzz.io/faq ثم المعادلة t = TD × (A/(M^p - 1) + B) هنا")).toEqual([
      { type: "text", text: "اقرأ " },
      { type: "link", text: "https://ahmedelbaz.qzz.io/faq", href: "/faq" },
      { type: "text", text: " ثم المعادلة " },
      { type: "ltr", text: "t = TD × (A/(M^p - 1) + B)" },
      { type: "text", text: " هنا" },
    ]);
  });

  it("keeps an external URL as isolated plain text (no link segment)", () => {
    const segments = splitInlineArticleText("المصدر: https://webstore.iec.ch/en/publication/1166 ثم");
    expect(segments.some((s) => s.type === "link")).toBe(false);
    expect(segments).toContainEqual({ type: "ltr", text: "https://webstore.iec.ch/en/publication/1166" });
  });

  it("reassembles every published article body byte-for-byte", () => {
    for (const article of [ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE, ETAP_SHORT_CIRCUIT_ARTICLE, ETAP_PROTECTIVE_COORDINATION_ARTICLE]) {
      expect(splitInlineArticleText(article.contentAr).map((s) => s.text).join("")).toBe(article.contentAr);
    }
  });
});
