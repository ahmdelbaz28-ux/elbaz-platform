import { Clock, Eye, Loader2, Newspaper, PenLine, Search, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import Seo from "@/components/SEO";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/hooks/useTranslation";
import { trpc } from "@/providers/trpc";

/* ── Types ── */

interface ArticleListItem {
  id: number;
  slug: string;
  titleAr: string;
  titleEn: string;
  excerptAr: string | null;
  excerptEn: string | null;
  coverImage: string | null;
  category: string;
  tags: string | null;
  authorName: string | null;
  viewCount: number;
  readMinutes: number;
  publishedAt: Date | string | null;
}

/* ── Helpers ── */

const AR_DATE = new Intl.DateTimeFormat("ar-EG", { day: "numeric", month: "long", year: "numeric" });
const EN_DATE = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric" });

function fmtDate(value: Date | string | null, lang: "ar" | "en"): string {
  if (!value) return "";
  const d = typeof value === "string" ? new Date(value) : value;
  return lang === "ar" ? AR_DATE.format(d) : EN_DATE.format(d);
}

function catLabel(c: string, isRTL: boolean): string {
  if (c === "all") return isRTL ? "الكل" : "All";
  return c;
}

function articleCountLabel(total: number, isRTL: boolean): string {
  if (isRTL) return `${total} مقال`;
  const suffix = total === 1 ? "" : "s";
  return `${total} article${suffix}`;
}

/* ── Article Card ── */

function ArticleCard({ item, lang, cvClass }: { readonly item: ArticleListItem; readonly lang: "ar" | "en"; readonly cvClass?: string }) {
  const title = lang === "ar" ? item.titleAr : item.titleEn;
  const excerpt = (lang === "ar" ? item.excerptAr : item.excerptEn) || (lang === "ar" ? item.excerptEn : item.excerptAr) || "";
  const cvSuffix = cvClass ? ` ${cvClass}` : "";

  return (
    <Link
      to={`/articles/${encodeURIComponent(item.slug)}`}
      className={`group flex flex-col rounded-xl border border-border bg-primary p-5 transition-all duration-200 hover:border-[rgba(6,182,212,0.35)] hover:shadow-[0_8px_32px_rgba(6,182,212,0.06)]${cvSuffix}`}
    >
      {item.coverImage && (
        <div className="mb-4 aspect-[16/8] overflow-hidden rounded-lg border border-border">
          <img src={item.coverImage} alt={title} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
        </div>
      )}

      <div className="mb-2 flex items-center gap-2 text-[11px]">
        <span className="rounded-full bg-accent-secondary/10 px-2 py-0.5 font-medium text-accent-secondary">{item.category}</span>
        <span className="flex items-center gap-1 text-text-faint">
          <Clock className="h-3 w-3" />
          {lang === "ar" ? `${item.readMinutes} دقائق` : `${item.readMinutes} min`}
        </span>
      </div>

      {/* dir="auto": an Arabic title/excerpt that falls back into the English UI is still read right-to-left (owner directive 2027-01-03) */}
      <h3 dir="auto" className="mb-1 line-clamp-2 text-base font-semibold text-foreground group-hover:text-accent-secondary transition-colors">
        {title}
      </h3>

      {excerpt && (
        <p dir="auto" className="mb-3 line-clamp-3 text-xs leading-relaxed text-text-faint">{excerpt}</p>
      )}

      <div className="mt-auto flex items-center justify-between pt-2 text-[11px] text-text-faint">
        <span className="flex items-center gap-1"><PenLine className="h-3 w-3" />{item.authorName || (lang === "ar" ? "فريق المنصة" : "Platform Team")}</span>
        <span className="flex items-center gap-2">
          <span className="flex items-center gap-1"><Eye className="h-3 w-3" />{item.viewCount}</span>
          <span>{fmtDate(item.publishedAt, lang)}</span>
        </span>
      </div>
    </Link>
  );
}

/* ── Loading State ── */

function ArticlesLoading({ lang }: { readonly lang: "ar" | "en" }) {
  const isRTL = lang === "ar";
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-28">
      <Loader2 className="h-9 w-9 animate-spin text-accent-secondary" />
      <p className="text-xs text-text-faint">{isRTL ? "لحظة من فضلك..." : "One moment..."}</p>
    </div>
  );
}

/* ── Empty State ── */

function ArticlesEmptyState({ lang, filtering }: { readonly lang: "ar" | "en"; readonly filtering: boolean }) {
  const isRTL = lang === "ar";
  let heading: string;
  let subtext: string;
  if (filtering) {
    heading = isRTL ? "لا مقالات مطابقة" : "No matching articles";
    subtext = isRTL ? "جرب كلمة بحث أخرى أو فئة مختلفة" : "Try another keyword or category";
  } else {
    heading = isRTL ? "لا مقالات منشورة بعد" : "Nothing published yet";
    subtext = isRTL ? "تابعنا — مقالات جديدة قادمة قريباً" : "Stay tuned — new articles are coming soon";
  }
  return (
    <div className="py-28 text-center">
      <Newspaper className="mx-auto mb-5 h-12 w-12 text-border" />
      <h3 className="text-lg font-semibold text-foreground">{heading}</h3>
      <p className="mt-2 text-sm text-text-faint">{subtext}</p>
    </div>
  );
}

/* ── Grid Body (empty-vs-list) ── */

function ArticlesBody({ items, lang, total, filtering }: { readonly items: ArticleListItem[]; readonly lang: "ar" | "en"; readonly total: number; readonly filtering: boolean }) {
  const isRTL = lang === "ar";
  if (items.length === 0) {
    return <ArticlesEmptyState lang={lang} filtering={filtering} />;
  }
  return (
    <>
      <p className="mb-4 text-xs text-text-faint">{articleCountLabel(total, isRTL)}</p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((item, i) => (
          // content-visibility render-skip from the 9th card on:
          // the first screenful always paints fully (CLS-safe), the
          // growing tail stops rendering until scrolled near.
          <ArticleCard key={item.id} item={item} lang={lang} cvClass={i >= 8 ? "cv-auto" : undefined} />
        ))}
      </div>
    </>
  );
}

/* ── Main Component ── */

export default function Articles() {
  const { lang } = useTranslation();
  const isRTL = lang === "ar";
  const [search, setSearch] = useState("");
  const [activeCat, setActiveCat] = useState("all");

  // ─── Queries ───
  const { data, isLoading } = trpc.articles.list.useQuery({
    category: activeCat,
    search: search || undefined,
  });
  const { data: cats } = trpc.articles.categories.useQuery();

  const items = (data?.items ?? []) as ArticleListItem[];
  const total = data?.total ?? 0;
  const categoryList = ["all", ...(cats ?? [])];
  const filtering = Boolean(search) || activeCat !== "all";

  // ─── Render ───
  return (
    <>
      <Seo
        title={isRTL ? "مقالات هندسية في القوى الكهربية و ETAP | أحمد إيتاب — م. أحمد الباز" : "Engineering Articles"}
        description={
          isRTL
            ? "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP والحماية: خطوات عملية من شغل مشاريع حقيقي."
            : "Specialized engineering articles — power system analysis, electrical simulation software like ETAP and PowerFactory, and practical lessons for engineers"
        }
      />

      <div className="min-h-screen bg-background pt-20">
        {/* ─── Hero ─── */}
        <div className="relative overflow-hidden border-b border-border bg-gradient-to-br from-[rgba(6,182,212,0.08)] to-[rgba(8,145,178,0.04)]">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_120%,rgba(6,182,212,0.12),transparent_60%)]" />
          <div className="relative mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:px-8">
            <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-[rgba(6,182,212,0.3)] bg-[rgba(6,182,212,0.08)] px-3 py-1 text-[11px] font-medium text-accent-secondary">
              <Newspaper className="h-3.5 w-3.5" />
              {isRTL ? "قسم المقالات الهندسية" : "Engineering Blog"}
            </div>
            <h1 className="text-3xl font-bold text-foreground md:text-4xl">
              {isRTL ? "مقالات أحمد إيتاب — م. أحمد الباز في القوى الكهربية و ETAP" : "Engineering Articles"}
            </h1>
            <p className="mt-3 max-w-2xl text-sm text-text-muted md:text-base">
              {isRTL
                ? "مقالات متخصصة في الهندسة الكهربائية وأنظمة القدرة — تحليلات معمقة، أدلة استخدام لبرامج المحاكاة، ومشاريع تطبيقية ترفع مستواك الهندسي."
                : "Specialized electrical engineering articles — in-depth analyses, simulation software guides, and hands-on projects to level up your engineering skills."}
            </p>
          </div>
        </div>

        {/* ─── Search & Category Chips ─── */}
        <div className="sticky top-16 z-20 border-b border-border bg-background/95 backdrop-blur-md">
          <div className="mx-auto max-w-7xl space-y-3 px-4 py-4 sm:px-6 lg:px-8">
            <div className="relative max-w-md">
              <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-faint" />
              <Input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={isRTL ? "ابحث في المقالات..." : "Search articles..."}
                className="border-border bg-primary ps-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
              />
              {search && (
                <button onClick={() => setSearch("")} aria-label={isRTL ? "مسح البحث" : "Clear search"} className="absolute end-3 top-1/2 -translate-y-1/2 text-text-faint hover:text-foreground transition-colors">
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {categoryList.map((c) => (
                <button
                  key={c}
                  onClick={() => setActiveCat(c)}
                  className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-all ${
                    activeCat === c
                      ? "bg-accent-secondary text-background shadow-[0_2px_12px_rgba(6,182,212,0.3)]"
                      : "border border-border bg-primary text-text-muted hover:border-accent-secondary/40 hover:text-foreground"
                  }`}
                >
                  {catLabel(c, isRTL)}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* ─── Articles Grid ─── */}
        <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
          {isLoading ? (
            <ArticlesLoading lang={lang} />
          ) : (
            <ArticlesBody items={items} lang={lang} total={total} filtering={filtering} />
          )}
        </div>
      </div>
    </>
  );
}
