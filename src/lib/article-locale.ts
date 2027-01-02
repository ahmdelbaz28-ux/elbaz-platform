/**
 * ARTICLE LOCALE — which text variant an article page shows, and in which
 * direction it must be laid out.
 *
 * ✅ OWNER DIRECTIVE (2027-01-03): the direction of an article body follows
 * the language of the text ACTUALLY displayed — never the UI language.
 *
 * WHY: the site default UI is English since 2026-12-28, while the published
 * technical articles carry an Arabic body only (contentEn = null). Under the
 * previous `isRTL = lang === "ar"` rule the English UI fell back to the
 * Arabic body but kept `dir="ltr"`, so every Arabic/English mixed line was
 * laid out left-to-right with punctuation and Latin terms in the wrong
 * places. Picking the variant AND its direction together fixes that for every
 * published and future article (Arabic body → RTL, English body → LTR).
 *
 * Pure: no React, no DOM — shared by pages and unit tests.
 */

export type ArticleUiLang = "ar" | "en";
export type TextDirection = "rtl" | "ltr";

export interface LocalizedText {
  /** The variant to display ("" when the article has neither language). */
  readonly text: string;
  /** Base direction of `text` — the language it is written in. */
  readonly dir: TextDirection;
}

interface LocalizedFields {
  readonly ar?: string | null;
  readonly en?: string | null;
}

/**
 * Preferred-language variant first, the other language as fallback.
 * The direction is decided by WHICH variant was chosen, so an Arabic body
 * shown inside the English UI is still laid out right-to-left.
 * Empty/whitespace-only strings count as missing (same `||` semantics the
 * pages used before).
 */
export function pickLocalizedText(lang: ArticleUiLang, fields: LocalizedFields): LocalizedText {
  const preferArabic = lang === "ar";
  const first = (preferArabic ? fields.ar : fields.en)?.trim();
  const second = (preferArabic ? fields.en : fields.ar)?.trim();
  if (first) return { text: first, dir: preferArabic ? "rtl" : "ltr" };
  if (second) return { text: second, dir: preferArabic ? "ltr" : "rtl" };
  return { text: "", dir: preferArabic ? "rtl" : "ltr" };
}

/** BCP-47 tag matching a text direction (for the `lang` attribute). */
export function langCodeFor(dir: TextDirection): "ar" | "en" {
  return dir === "rtl" ? "ar" : "en";
}

export interface ArticleLocalizedFields {
  readonly titleAr?: string | null;
  readonly titleEn?: string | null;
  readonly excerptAr?: string | null;
  readonly excerptEn?: string | null;
  readonly contentAr?: string | null;
  readonly contentEn?: string | null;
}

export interface ArticleLocale {
  readonly title: LocalizedText;
  readonly excerpt: LocalizedText;
  readonly content: LocalizedText;
}

/** Resolve title / excerpt / content variants and their directions for one article. */
export function resolveArticleLocale(lang: ArticleUiLang, article: ArticleLocalizedFields): ArticleLocale {
  return {
    title: pickLocalizedText(lang, { ar: article.titleAr, en: article.titleEn }),
    excerpt: pickLocalizedText(lang, { ar: article.excerptAr, en: article.excerptEn }),
    content: pickLocalizedText(lang, { ar: article.contentAr, en: article.contentEn }),
  };
}
