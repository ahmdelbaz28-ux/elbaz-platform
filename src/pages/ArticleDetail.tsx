import { ArrowRight, Clock, Eye, Loader2, Newspaper, User } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { Link, useParams } from "react-router";
import Seo from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/hooks/useTranslation";
import { type ScreenDetails, useScreenDetails } from "@/lib/screen-context";
import { renderInlineArticleNodes } from "@/lib/article-inline";
import { langCodeFor, resolveArticleLocale } from "@/lib/article-locale";
import { parsePipeTableBlock } from "@/lib/richtext-tables";
import { trpc } from "@/providers/trpc";

// ✅ OWNER BRAND BRIEF (step 3): mirrors ARTICLE_META_OVERRIDES in
// api/lib/seo-meta.ts (server) — the owner-pinned literal titles for the
// published articles, so document.title matches the raw-HTML <title>
// byte-for-byte after hydration. Client copy: the server module cannot be
// imported into the browser bundle.
const ARTICLE_META_OVERRIDES: Record<string, { title: string; description: string }> = {
  "etap-load-flow-convergence": {
    title: "حل مشكلة عدم تقارب Load Flow في ETAP | أحمد إيتاب — م. أحمد الباز",
    description:
      "حل مشكلة عدم تقارب Load Flow في ETAP خطوة بخطوة: الأسباب الشائعة، ترتيب الفحص، ومقارنة طرق الحل — بقلم أحمد إيتاب — م. أحمد الباز.",
  },
  "etap-power-system-analysis-guide": {
    title: "برنامج الإيتاب ETAP: الدليل الشامل | أحمد إيتاب — م. أحمد الباز",
    description:
      "دليل شامل لبرنامج الإيتاب ETAP: وحداته، سير العمل الهندسي، مقارنته بالبدائل، وخطة تعلّم من الصفر — بقلم أحمد إيتاب — م. أحمد الباز.",
  },
  "etap-short-circuit-iec-60909-vs-ieee-c37": {
    title: "تيار القصر Short Circuit في ETAP: IEC 60909 وIEEE C37 | أحمد إيتاب",
    description:
      "دراسة تيار القصر Short Circuit في ETAP: الفرق العملي بين IEC 60909 وANSI/IEEE C37، معامل c، قراءة نتائج Peak وBreaking، وأشهر أخطاء النمذجة — بقلم أحمد إيتاب.",
  },
  "etap-protective-device-coordination-tcc-guide": {
    title: "Protective Device Coordination في ETAP Star: TCC Curves | أحمد إيتاب",
    description:
      "دراسة تنسيق الحماية في ETAP Star خطوة بخطوة: منحنيات TCC، أرقام ANSI، CTI وZSI، Normalized TCC، Sequence-of-Operation، وأشهر أخطاء النمذجة — بقلم أحمد إيتاب.",
  },
};

/* ── Helpers ── */

/**
 * Safe text renderer — converts plain-text blocks into JSX (no raw HTML).
 * Supported markers: "## heading", "- list item", "|" pipe-table blocks,
 * blank-line paragraph splits. Table parsing lives in richtext-tables.ts
 * (pure + unit-tested) — cell text stays plain text, so this stays
 * XSS-safe by construction.
 *
 * ✅ OWNER DIRECTIVE (2027-01-03): the list marker padding uses the LOGICAL
 * property `ps-5` (padding-inline-start), so bullets hug the reading edge of
 * the body's own direction (right for an Arabic body, left for English) —
 * never the UI language's edge.
 */
function renderContent(content: string): ReactNode {
  // Keys are derived from block/item CONTENT (deterministic, index-free) so
  // they stay stable across list edits — Sonar S6479.
  const blocks = content.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return blocks.map((block) => {
    if (block.startsWith("##")) {
      const heading = block.replace(/^#+\s*/, "");
      return (
        <h2 key={block} className="mt-8 mb-3 text-xl font-bold text-foreground md:text-2xl">
          {renderInlineArticleNodes(heading)}
        </h2>
      );
    }
    const table = parsePipeTableBlock(block);
    if (table) {
      return (
        <div key={block} className="mt-4 mb-6 overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/50">
                {table.header.map((cell) => (
                  <th key={cell} className="px-3 py-2 text-start font-semibold text-foreground">{renderInlineArticleNodes(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.join("\u0001")} className="border-b border-border/60">
                  {row.map((cell, ci) => (
                    <td
                      key={cell}
                      className={`px-3 py-2 align-top leading-relaxed text-text-muted ${ci === 0 ? "font-medium text-foreground" : ""}`}
                    >
                      {renderInlineArticleNodes(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    if (block.split("\n").every((line) => line.trim().startsWith("-"))) {
      const items = block.split("\n").map((l) => l.replace(/^-\s*/, "").trim()).filter(Boolean);
      return (
        <ul key={block} className="mt-3 mb-4 space-y-2 ps-5 list-disc text-text-muted">
          {items.map((li) => (
            <li key={li} className="leading-relaxed">{renderInlineArticleNodes(li)}</li>
          ))}
        </ul>
      );
    }
    return (
      <p key={block} className="mb-4 leading-loose text-text-muted">
        {renderInlineArticleNodes(block)}
      </p>
    );
  });
}

const DETAIL_AR_DATE = new Intl.DateTimeFormat("ar-EG", { day: "numeric", month: "long", year: "numeric" });
const DETAIL_EN_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });

function fmtDate(value: Date | string | null, lang: "ar" | "en"): string {
  if (!value) return "";
  const d = typeof value === "string" ? new Date(value) : value;
  return lang === "ar" ? DETAIL_AR_DATE.format(d) : DETAIL_EN_DATE.format(d);
}

/** ✅ Sonar S3776: chatbot screen-registration payload built at module scope —
 *  ArticleDetail keeps only the unconditional hook call (rules of hooks). */
function articleScreenDetails(article: unknown, isRTL: boolean): ScreenDetails | null {
  if (!article) return null;
  const a = article as { titleAr?: string; titleEn?: string };
  return { kind: "article", title: (isRTL ? a.titleAr : a.titleEn) || undefined };
}

/** ✅ Sonar S3776: full-screen loading state extracted from ArticleDetail. */
function ArticleLoadingState({ lang }: { readonly lang: "ar" | "en" }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background pt-20">
      <div className="flex flex-col items-center gap-3">
        <Loader2 className="h-9 w-9 animate-spin text-accent-secondary" />
        <p className="text-xs text-text-faint">{lang === "ar" ? "جارٍ فتح المقال..." : "Opening article..."}</p>
      </div>
    </div>
  );
}

/** ✅ Sonar S3776: full-screen unavailable state extracted from ArticleDetail. */
function ArticleUnavailableState({ lang }: { readonly lang: "ar" | "en" }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background pt-20 text-center">
      <Newspaper className="mb-5 h-12 w-12 text-border" />
      <h1 className="text-xl font-semibold text-foreground">
        {lang === "ar" ? "المقال غير متاح" : "Article unavailable"}
      </h1>
      <p className="mt-2 max-w-sm text-sm text-text-faint">
        {lang === "ar" ? "ربما تم حذف المقال أو أنه غير منشور بعد — يمكنك العودة لقائمة المقالات" : "The article may have been removed or is not published yet — you can go back to the articles list"}
      </p>
      <Button asChild className="mt-6 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 text-background font-semibold">
        <Link to="/articles">
          <ArrowRight className="h-4 w-4 rotate-180" />
          <span className="ml-1.5">{lang === "ar" ? "عودة للمقالات" : "Back to articles"}</span>
        </Link>
      </Button>
    </div>
  );
}

/* ── Main Component ── */

export default function ArticleDetail() {
  const { slug } = useParams<{ slug: string }>();
  const { lang } = useTranslation();
  const isRTL = lang === "ar";

  const { data: article, isLoading, error } = trpc.articles.getBySlug.useQuery(
    { slug: slug ?? "" },
    { enabled: Boolean(slug), retry: false },
  );

  // Tags parsed once — comma-separated string in DB.
  const tags = useMemo(() => {
    const raw = (article as { tags?: string | null } | null | undefined)?.tags;
    if (!raw) return [] as string[];
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }, [article]);

  // 🖥️ SCREEN CONTEXT: register the displayed article so the chatbot answers
  // from the user's CURRENT screen. Declared BEFORE the early returns (rules
  // of hooks); null while loading clears any previous registration.
  useScreenDetails(articleScreenDetails(article, isRTL));

  if (isLoading) {
    return <ArticleLoadingState lang={lang} />;
  }

  if (error || !article) {
    return <ArticleUnavailableState lang={lang} />;
  }

  const a = article as {
    slug: string;
    titleAr: string;
    titleEn: string;
    excerptAr: string | null;
    excerptEn: string | null;
    contentAr: string;
    contentEn: string | null;
    coverImage: string | null;
    category: string;
    authorName: string | null;
    viewCount: number;
    readMinutes: number;
    publishedAt: Date | string | null;
  };

  // ✅ OWNER DIRECTIVE (2027-01-03): title, excerpt and body each take the
  // direction of the text ACTUALLY shown (article-locale.ts). The English
  // default UI displays the Arabic body of Arabic-only articles — that body
  // is laid out RIGHT-TO-LEFT with lang="ar", so Arabic and English terms on
  // the same line read correctly from right to left. The page chrome
  // (breadcrumb, meta row, buttons) keeps the UI language's direction.
  const locale = resolveArticleLocale(lang, a);
  const title = locale.title.text;
  const excerpt = locale.excerpt.text;
  const content = locale.content.text;

  return (
    <>
      <Seo
        // ✅ OWNER BRAND BRIEF (step 3): the two published articles carry the
        // owner-pinned literal titles/descriptions (mirrored from the server);
        // other slugs keep the bare article title (SEO.tsx appends the shared
        // suffix — same as the server-side `${name}${BRAND_SUFFIX}` rule).
        title={ARTICLE_META_OVERRIDES[slug ?? ""]?.title ?? title}
        description={ARTICLE_META_OVERRIDES[slug ?? ""]?.description || excerpt || ""}
      />

      <div className="min-h-screen bg-background pt-20" dir={isRTL ? "rtl" : "ltr"}>
        {/* ─── Hero ─── */}
        <div className="relative overflow-hidden border-b border-border bg-gradient-to-br from-[rgba(6,182,212,0.08)] to-[rgba(8,145,178,0.04)]">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_120%,rgba(6,182,212,0.12),transparent_60%)]" />
          <div className="relative mx-auto max-w-4xl px-4 py-12 sm:px-6">
            {/* Breadcrumb */}
            <div className="mb-6 flex items-center gap-2 text-xs text-text-faint">
              <Link to="/articles" className="hover:text-accent-secondary transition-colors">
                {lang === "ar" ? "المقالات" : "Articles"}
              </Link>
              <span>/</span>
              <span className="rounded-full bg-accent-secondary/10 px-2 py-0.5 font-medium text-accent-secondary">{a.category}</span>
            </div>

            <h1
              className="mb-4 text-3xl font-bold leading-snug text-foreground md:text-4xl"
              dir={locale.title.dir}
              lang={langCodeFor(locale.title.dir)}
            >
              {title}
            </h1>

            {/* Meta row */}
            <div className="flex flex-wrap items-center gap-4 text-xs text-text-faint">
              <span className="flex items-center gap-1.5">
                <User className="h-3.5 w-3.5" />
                {/* ✅ OWNER BRAND BRIEF (step 5): the byline on EVERY article is
                    the unified full name linking /about (the raw-HTML prerender
                    block carries the same line for crawlers). */}
                <Link to="/about" className="hover:text-accent-secondary transition-colors">
                  {isRTL ? "بقلم أحمد إيتاب — م. أحمد الباز" : "By Ahmed Etap — Eng. Ahmed Elbaz"}
                </Link>
              </span>
              <span className="flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5" />
                {isRTL ? `${a.readMinutes} دقائق قراءة` : `${a.readMinutes} min read`}
              </span>
              <span className="flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5" />
                {a.viewCount} {isRTL ? "مشاهدة" : "views"}
              </span>
              <span>{fmtDate(a.publishedAt, lang)}</span>
            </div>
          </div>
        </div>

        {/* ─── Cover ─── */}
        {a.coverImage && (
          <div className="mx-auto max-w-4xl px-4 pt-8 sm:px-6">
            <div className="overflow-hidden rounded-2xl border border-border">
              <img src={a.coverImage} alt={title} className="w-full object-cover max-h-[420px]" />
            </div>
          </div>
        )}

        {/* ─── Content ─── */}
        <article className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
          {excerpt && (
            <div
              className="mb-8 rounded-xl border border-border bg-primary p-5 text-sm leading-relaxed text-text-muted"
              dir={locale.excerpt.dir}
              lang={langCodeFor(locale.excerpt.dir)}
            >
              {excerpt}
            </div>
          )}

          {/* Arabic body → dir="rtl" lang="ar" even inside the English UI (owner directive 2027-01-03) */}
          <div className="text-[15px]" dir={locale.content.dir} lang={langCodeFor(locale.content.dir)}>
            {renderContent(content)}
          </div>

          {/* Tags */}
          {tags.length > 0 && (
            <div className="mt-10 flex flex-wrap gap-2 border-t border-border pt-6">
              {tags.map((tag) => (
                <span key={tag} className="rounded-full border border-border bg-primary px-3 py-1 text-xs text-text-muted">
                  #{tag}
                </span>
              ))}
            </div>
          )}

          {/* Back link */}
          <div className="mt-10 flex justify-center">
            <Button asChild variant="outline" className="border-border bg-primary text-foreground hover:text-accent-secondary">
              <Link to="/articles">
                <ArrowRight className="h-4 w-4 rotate-180" />
                <span className="ml-1.5">{lang === "ar" ? "كل المقالات" : "All articles"}</span>
              </Link>
            </Button>
          </div>
        </article>
      </div>
    </>
  );
}
