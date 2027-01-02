/**
 * OWNER DIRECTIVE (2027-01-03): an article body's direction follows the
 * language of the text actually displayed, not the UI language. These tests
 * pin the contract for the English-default UI showing Arabic-only articles.
 */
import { describe, expect, it } from "vitest";

import { type ArticleUiLang, langCodeFor, pickLocalizedText, resolveArticleLocale } from "./article-locale";

const AR_BODY = "## الإجابة السريعة (TL;DR)\n\nتيار القصر (Short Circuit) في برنامج ETAP.";
const EN_BODY = "## TL;DR\n\nShort-circuit analysis in ETAP.";
const AR_TITLE = "دراسة تيار القصر في برنامج ETAP";
const EN_TITLE = "Short-Circuit Analysis in ETAP";

describe("pickLocalizedText", () => {
  it.each<ArticleUiLang>(["en", "ar"])("prefers the UI-language variant and lays it out in its own direction (%s UI)", (lang) => {
    const uiVariant = pickLocalizedText(lang, { ar: AR_BODY, en: EN_BODY });
    expect(uiVariant.text).toBe(lang === "ar" ? AR_BODY : EN_BODY);
    expect(uiVariant.dir).toBe(lang === "ar" ? "rtl" : "ltr");
  });

  it("lays an Arabic-only body out RIGHT-TO-LEFT inside the English UI (the regression this module fixes)", () => {
    const fallback = pickLocalizedText("en", { ar: AR_BODY, en: null });
    expect(fallback).toEqual({ text: AR_BODY, dir: "rtl" });
  });

  it("lays an English-only body out LEFT-TO-RIGHT inside the Arabic UI", () => {
    const fallback = pickLocalizedText("ar", { ar: "", en: EN_BODY });
    expect(fallback).toEqual({ text: EN_BODY, dir: "ltr" });
  });

  it("treats empty and whitespace-only variants as missing", () => {
    expect(pickLocalizedText("en", { ar: AR_BODY, en: "   " }).text).toBe(AR_BODY);
    expect(pickLocalizedText("en", { ar: AR_BODY, en: "   " }).dir).toBe("rtl");
    expect(pickLocalizedText("ar", { ar: " ", en: EN_BODY })).toEqual({ text: EN_BODY, dir: "ltr" });
  });

  it("trims the displayed variant", () => {
    expect(pickLocalizedText("en", { en: `  ${EN_BODY}\n` }).text).toBe(EN_BODY);
  });

  it.each<[ArticleUiLang, "rtl" | "ltr"]>([
    ["ar", "rtl"],
    ["en", "ltr"],
  ])("returns empty text in the UI direction when the article has neither language (%s UI)", (lang, dir) => {
    expect(pickLocalizedText(lang, {})).toEqual({ text: "", dir });
    expect(pickLocalizedText(lang, { ar: null, en: undefined })).toEqual({ text: "", dir });
  });
});

describe("langCodeFor", () => {
  it("maps a direction to its BCP-47 tag", () => {
    expect(langCodeFor("rtl")).toBe("ar");
    expect(langCodeFor("ltr")).toBe("en");
  });
});

describe("resolveArticleLocale", () => {
  const article = { titleAr: AR_TITLE, titleEn: EN_TITLE, excerptAr: null, excerptEn: "", contentAr: AR_BODY, contentEn: null };

  it("resolves each field independently — English title, Arabic body, both in their own direction (English UI)", () => {
    expect(resolveArticleLocale("en", article)).toEqual({
      title: { text: EN_TITLE, dir: "ltr" },
      excerpt: { text: "", dir: "ltr" },
      content: { text: AR_BODY, dir: "rtl" },
    });
  });

  it("resolves the Arabic variants in the Arabic UI", () => {
    expect(resolveArticleLocale("ar", article)).toEqual({
      title: { text: AR_TITLE, dir: "rtl" },
      excerpt: { text: "", dir: "rtl" },
      content: { text: AR_BODY, dir: "rtl" },
    });
  });

  it("keeps the English excerpt left-to-right in the Arabic UI when only the English one exists", () => {
    const locale = resolveArticleLocale("ar", { ...article, excerptEn: "A practical guide." });
    expect(locale.excerpt).toEqual({ text: "A practical guide.", dir: "ltr" });
  });
});
