import { motion, useScroll, useTransform } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import CourseCard from "@/components/CourseCard";
import Seo from "@/components/SEO";
import AnimatedCounter from "@/components/ui/AnimatedCounter";
import AnimatedIcon from "@/components/ui/AnimatedIcon";
import ArcFlashButton from "@/components/ui/ArcFlashButton";
import BentoCard from "@/components/ui/BentoCard";
import { OptimizedImage } from "@/components/ui/OptimizedImage";
import { NeonGlow } from "@/components/ui/motion";
import ScrollReveal from "@/components/ui/ScrollReveal";
import { useTranslation } from "@/hooks/useTranslation";
import { trpc } from "@/providers/trpc";
import "@/elite-animations.css";
import {
  ArrowRight,
  Award,
  BadgeCheck,
  BarChart3,
  Brain,
  Briefcase,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Code,
  Cpu,
  CreditCard,
  Eye,
  Globe,
  GraduationCap,
  History,
  ImagePlus,
  KeyRound,
  Layers,
  Monitor,
  MonitorUp,
  PenLine,
  PlayCircle,
  Rocket,
  Shield,
  Sparkles,
  Star,
  Trophy,
  Users,
  X,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { trackEvent } from "@/lib/clarity";

type Category = {
  id: number;
  slug: string;
  nameEn: string;
  nameAr: string;
  descriptionEn: string | null;
  descriptionAr: string | null;
  icon: string;
  sortOrder: number;
  createdAt: Date;
};

type Promotion = {
  id: number;
  position: string;
};

type Stats = {
  totalCourses: number;
  totalStudents: number;
  totalLessons: number;
  satisfactionRate: number;
};

type ArticleTeaser = {
  id: number;
  slug: string;
  titleAr: string;
  titleEn: string;
  excerptAr: string | null;
  excerptEn: string | null;
  coverImage: string | null;
  category: string;
  authorName: string | null;
  viewCount: number;
  readMinutes: number;
  publishedAt: Date | string | null;
};

const AR_DATE_FMT = new Intl.DateTimeFormat("ar-EG", { day: "numeric", month: "long", year: "numeric" });
const EN_DATE_FMT = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric" });

function fmtTeaserDate(value: Date | string | null, lang: "ar" | "en"): string {
  if (!value) return "";
  const d = typeof value === "string" ? new Date(value) : value;
  return lang === "ar" ? AR_DATE_FMT.format(d) : EN_DATE_FMT.format(d);
}

/* Owner format request (2026-12-23): present the instructor bio as readable
   paragraphs instead of one wall of text. Cuts the existing string at its
   natural sentence boundaries — every word stays byte-identical (the bio is
   owner-approved content mirrored into seo-meta JSON-LD), only the layout
   changes. Falls back to the whole string when a marker is absent. */
function instructorBioParagraphs(bio: string): string[] {
  const markers = [
    // identity + education | current EPSE role | prior experience | mission
    // (Arabic + English mirrors; each bio only matches its own set)
    "وهندسة الشبكات الذكية.",
    "وقياس جودة الطاقة.",
    "بطاقة 5 ملايين طن سنويًا —",
    "smart grid engineering.",
    "real-time critical asset management, and metering.",
    "(5 Mt/yr capacity).",
  ];
  let rest = bio;
  const out: string[] = [];
  for (const marker of markers) {
    const idx = rest.indexOf(marker);
    // A bio only carries its language's markers — skip the other set.
    if (idx === -1) continue;
    const cut = idx + marker.length;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.length > 1 ? out : [bio];
}

/* Home-page article teaser card — mirrors the /articles ArticleCard styling
   while matching the home grid rhythm (CourseCard-like borders + hover glow). */
function ArticleTeaserCard({ item, lang }: { readonly item: ArticleTeaser; readonly lang: "ar" | "en" }) {
  const title = lang === "ar" ? item.titleAr : item.titleEn;
  const excerpt = (lang === "ar" ? item.excerptAr : item.excerptEn) || (lang === "ar" ? item.excerptEn : item.excerptAr) || "";

  return (
    <Link
      to={`/articles/${encodeURIComponent(item.slug)}`}
      className="group flex h-full flex-col overflow-hidden rounded-xl border border-border bg-primary transition-all duration-200 hover:border-[rgba(6,182,212,0.35)] hover:shadow-[0_8px_32px_rgba(6,182,212,0.08)]"
    >
      {item.coverImage && (
        <div className="aspect-[16/8] overflow-hidden">
          <OptimizedImage
            src={item.coverImage}
            alt={title}
            loading="lazy"
            width={640}
            height={320}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
          />
        </div>
      )}

      <div className="flex flex-1 flex-col p-5">
        <div className="mb-2 flex items-center gap-2 text-[11px]">
          <span className="rounded-full bg-accent-secondary/10 px-2 py-0.5 font-medium text-accent-secondary">{item.category}</span>
          <span className="flex items-center gap-1 text-text-faint">
            <Clock className="h-3 w-3" />
            {lang === "ar" ? `${item.readMinutes} دقائق` : `${item.readMinutes} min`}
          </span>
        </div>

        {/* dir="auto": an Arabic title/excerpt that falls back into the English UI is still read right-to-left (owner directive 2027-01-03) */}
        <h3 dir="auto" className="mb-1 line-clamp-2 text-base font-semibold text-foreground transition-colors group-hover:text-accent-secondary">
          {title}
        </h3>

        {excerpt && <p dir="auto" className="mb-3 line-clamp-2 text-xs leading-relaxed text-text-faint">{excerpt}</p>}

        <div className="mt-auto flex items-center justify-between pt-2 text-[11px] text-text-faint">
          <span className="flex items-center gap-1">
            <PenLine className="h-3 w-3" />
            {item.authorName || (lang === "ar" ? "فريق المنصة" : "Platform Team")}
          </span>
          <span className="flex items-center gap-2">
            <span className="flex items-center gap-1">
              <Eye className="h-3 w-3" />
              {item.viewCount}
            </span>
            <span>{fmtTeaserDate(item.publishedAt, lang)}</span>
          </span>
        </div>
      </div>
    </Link>
  );
}

const categoryIcons: Record<string, React.ReactNode> = {
  Zap: <Zap className="h-5 w-5" />,
  Cpu: <Cpu className="h-5 w-5" />,
  Monitor: <Monitor className="h-5 w-5" />,
  Code: <Code className="h-5 w-5" />,
  Layers: <Layers className="h-5 w-5" />,
  BarChart3: <BarChart3 className="h-5 w-5" />,
};

// ✅ Real (non-AI-generated) software covers for category cards, keyed by
// category slug. The ETAP card uses an authentic ETAP application screenshot
// (full window: menu bar, toolbars, component library, one-line diagram) so
// visitors instantly recognize the actual software being taught. Served
// locally from /public to avoid hotlink breakage.
const CATEGORY_COVERS: Record<string, { src: string; alt: string; altAr: string }> = {
  etap: {
    src: "/etap-category.jpg",
    alt: "ETAP software application window with a real power-system one-line diagram",
    altAr: "نافذة برنامج ETAP الحقيقية مع مخطط الشبكة الكهربية أحادي الخط",
  },
};

// Official software logos — downloaded from each vendor's official source and
// stored locally in /public/software-logos/ to prevent broken external hotlinks.
// Sources:
//   ETAP          — official ETAP red wordmark logo from etap.com/logo
//   SKM           — official SKM Systems Analysis, Inc. corporate logo (skm.com)
//   PowerFactory  — official DIgSILENT PowerFactory product logo (digsilent.de,
//                   "PowerFactory-Bereichslogo"): official #0075BF blue badge with
//                   the official white letterforms, re-oriented horizontally for
//                   the marquee strip (built from the vendor's own SVG paths).
//   PVSyst        — official PVsyst logo (yellow sun + blue solar panel + wordmark)
//   AutoCAD       — official AutoCAD logo by Autodesk (Wikimedia Commons)
//   MATLAB        — official MATLAB logo by MathWorks (Wikimedia Commons)
// `wide` renders a wider pill for long wordmark logos so they stay legible.
// ?v=20261010 busts browsers that cached the previous (broken 0x0) SVG under
// the old 1-year immutable Cache-Control policy; /public/ assets now use a
// 1-day policy (api/middleware/cache.ts) so future updates need no bump.
// 🚀 PERF (PSI 2026-12-28): each pill now loads a pre-generated ~40px-2x WebP
// (skm.png alone was a 46KB 484×144 PNG inside a 40px-high box); the original
// PNG/SVG stays as the universal fallback via <picture>.
const LOGO_V = "?v=20261010";
// `svg` (when present) is the vendor's own vector logo — first <picture> source;
// `webp` is the pre-generated ~2× display-height raster; `fallback` is the
// original PNG for browsers without WebP support.
const SOFTWARE_LOGOS: { name: string; svg?: string; webp: string; fallback: string; wide?: boolean }[] = [
  { name: "ETAP", webp: `/software-logos/etap-h81.webp${LOGO_V}`, fallback: `/software-logos/etap.png${LOGO_V}` },
  { name: "SKM", webp: `/software-logos/skm-h96.webp${LOGO_V}`, fallback: `/software-logos/skm.png${LOGO_V}` },
  { name: "PowerFactory", svg: `/software-logos/powerfactory.svg${LOGO_V}`, webp: `/software-logos/powerfactory-h96.webp${LOGO_V}`, fallback: `/software-logos/powerfactory.png${LOGO_V}`, wide: true },
  { name: "PVSyst", webp: `/software-logos/pvsyst-h96.webp${LOGO_V}`, fallback: `/software-logos/pvsyst.png${LOGO_V}` },
  { name: "AutoCAD", webp: `/software-logos/autocad-h96.webp${LOGO_V}`, fallback: `/software-logos/autocad.png${LOGO_V}` },
  { name: "MATLAB", webp: `/software-logos/matlab-h96.webp${LOGO_V}`, fallback: `/software-logos/matlab.png${LOGO_V}` },
];

// ✅ HONESTY FIX (pre-launch audit): the old fallback invented numbers
// (390 students / 96% / 4 courses) and rendered them whenever the stats API
// returned zeros or failed — a fabricated social proof on a brand-new launch.
// Real stats come from course.stats (live DB counts); when they are
// unavailable the UI now shows the real value (0) instead of fiction.
// Launch-day reality: 1 course, 42 students, 98% satisfaction — all real.
const FALLBACK_STATS = { totalStudents: 0, satisfactionRate: 0, totalCourses: 0 };

// `useRevealOnce` was previously defined here but never called anywhere in
// the file. The component now uses `framer-motion`'s `whileInView` for the
// same reveal-on-scroll behaviour. Removed (SonarCloud S2933 / tsc TS6133).

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function PromoBanner({ promotion }: { readonly promotion: any }) {
  const { lang } = useTranslation();
  const [timeLeft, setTimeLeft] = useState({ days: 0, hours: 0, minutes: 0, seconds: 0 });
  const [dismissed, setDismissed] = useState(() => {
    try {
      return !!localStorage.getItem(`dismissed-promo-${promotion.id}`);
    } catch { return false; }
  });

  useEffect(() => {
    if (dismissed || !promotion.showCountdown) return;
    // ✅ NaN GUARD: a promotion without endsAt made new Date().getTime() NaN →
    // the banner showed "NaN days / NaN hours" forever. No end date means
    // "never ends" — skip the countdown entirely.
    const parsedEnd = promotion.endsAt ? new Date(promotion.endsAt).getTime() : Number.NaN;
    if (!Number.isFinite(parsedEnd)) return;
    const calcTimeLeft = () => {
      const now = Date.now();
      const diff = Math.max(0, parsedEnd - now);
      setTimeLeft({
        days: Math.floor(diff / (1000 * 60 * 60 * 24)),
        hours: Math.floor((diff / (1000 * 60 * 60)) % 24),
        minutes: Math.floor((diff / (1000 * 60)) % 60),
        seconds: Math.floor((diff / 1000) % 60),
      });
    };
    calcTimeLeft();
    const interval = setInterval(calcTimeLeft, 1000);
    return () => clearInterval(interval);
  }, [dismissed, promotion.endsAt, promotion.showCountdown]);

  const handleDismiss = () => {
    try { localStorage.setItem(`dismissed-promo-${promotion.id}`, "true"); } catch {// Intentionally ignored: best-effort cleanup, the error has already
    // been logged upstream and re-throwing would mask the original cause.
    }
    setDismissed(true);
  };

  if (dismissed) return null;

  const bgFrom = promotion.bgGradientFrom || "#06b6d4";
  const bgTo = promotion.bgGradientTo || "#8b5cf6";
  const textColor = promotion.textColor || "#ffffff";
  const title = lang === "ar" ? promotion.titleAr : promotion.titleEn;
  const subtitle = lang === "ar" ? promotion.subtitleAr : promotion.subtitleEn;
  const ctaText = lang === "ar" ? promotion.ctaTextAr : promotion.ctaTextEn;
  const countdownLabels = {
    days: lang === "ar" ? "أيام" : "days",
    hours: lang === "ar" ? "ساعات" : "hours",
    minutes: lang === "ar" ? "دقائق" : "minutes",
    seconds: lang === "ar" ? "ثواني" : "seconds",
  };
  const pad = (n: number) => String(n).padStart(2, "0");

  return (
    <div className="relative w-full animate-[fadeIn_0.5s_ease-out]" style={{ background: `linear-gradient(135deg, ${bgFrom}, ${bgTo})`, color: textColor }}>
      <div className="absolute inset-0 opacity-10 promo-pattern" />
      <div className="relative mx-auto flex max-w-7xl flex-col items-center gap-4 px-4 py-5 sm:flex-row sm:justify-between lg:px-6">
        <div className="flex flex-1 flex-col items-center gap-1 text-center sm:items-start sm:text-start">
          <div className="flex flex-wrap items-center justify-center gap-3 sm:justify-start">
            {promotion.discountText && (
              <span className="rounded-full bg-white/20 px-3 py-1 text-xs font-bold uppercase tracking-wider backdrop-blur-sm">
                {promotion.discountText}
              </span>
            )}
            <span className="text-lg font-bold sm:text-xl">{title}</span>
          </div>
          {subtitle && <p className="mt-1 text-sm opacity-90">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-4">
          {promotion.showCountdown && (
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 opacity-80" />
              {(["days", "hours", "minutes", "seconds"] as const).map((unit, i) => (
                <div key={unit} className="flex items-center gap-1">
                  <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-black/20 text-sm font-bold tabular-nums backdrop-blur-sm sm:h-10 sm:w-10 sm:text-base">
                    {pad(timeLeft[unit])}
                  </span>
                  <span className="hidden text-[10px] uppercase tracking-wider opacity-70 sm:inline">{countdownLabels[unit]}</span>
                  {i < 3 && <span className="mx-0.5 text-lg font-normal opacity-50">:</span>}
                </div>
              ))}
            </div>
          )}
          {promotion.ctaUrl && ctaText && (
            /^https?:\/\//i.test(promotion.ctaUrl) ? (
              <a
                href={promotion.ctaUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="shrink-0 rounded-lg bg-white px-5 py-2.5 text-sm font-semibold shadow-lg transition-all hover:scale-105 hover:shadow-xl"
                style={{ color: bgFrom }}
              >
                {ctaText}
              </a>
            ) : (
              <Link
                to={promotion.ctaUrl.startsWith("/") ? promotion.ctaUrl : `/${promotion.ctaUrl}`}
                className="shrink-0 rounded-lg bg-white px-5 py-2.5 text-sm font-semibold shadow-lg transition-all hover:scale-105 hover:shadow-xl"
                style={{ color: bgFrom }}
              >
                {ctaText}
              </Link>
            )
          )}
        </div>
        <button type="button"
          onClick={handleDismiss} className="absolute end-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white/70 transition-all hover:bg-white/20 hover:text-white sm:end-3 sm:top-3" aria-label={lang === "ar" ? "إغلاق" : "Dismiss"}>
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function ParallaxHeroImage({ src, alt, className }: { readonly src: string; readonly alt: string; readonly className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", "end start"] });
  const y = useTransform(scrollYProgress, [0, 1], [0, -100]);
  const scale = useTransform(scrollYProgress, [0, 1], [1, 0.95]);
  const [imgError, setImgError] = useState(false);

  if (imgError) {
    return (
      <motion.div ref={ref} style={{ y, scale }} className={className}>
        <div className="flex h-[400px] w-full items-center justify-center bg-gradient-to-br from-cyan-600/10 via-blue-600/5 to-transparent lg:h-[500px]">
          <div className="text-center">
            <Zap className="mx-auto h-16 w-16 text-cyan-400/50" />
            <p className="mt-4 text-sm text-slate-500">Master Electrical Engineering</p>
          </div>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div ref={ref} style={{ y, scale }} className={className}>
      {/* 🚀 PERF (PSI 2026-12-28): responsive hero variants — mobile no longer
          downloads the full 1280px image (92.5KB webp / 65KB avif at 1280 →
          27-49KB at 640/960). AVIF first, WebP second, original as fallback.
          sizes matches the actual layout box: ~92vw on phones, capped 600/700px
          on ≥lg. fetchpriority/eager stay on the LCP element only. */}
      <picture>
        <source
          type="image/avif"
          srcSet="/hero-main-640.avif 640w, /hero-main-960.avif 960w, /hero-main-1280.avif 1280w"
          sizes="(max-width: 1023px) 92vw, (max-width: 1279px) 600px, 700px"
        />
        <source
          type="image/webp"
          srcSet="/hero-main-640.webp 640w, /hero-main-960.webp 960w, /hero-main.webp 1280w"
          sizes="(max-width: 1023px) 92vw, (max-width: 1279px) 600px, 700px"
        />
        <img src={src} alt={alt} className="w-full h-auto object-cover max-h-[480px] lg:max-h-[600px] xl:max-h-[680px]" loading="eager" fetchPriority="high" decoding="async" width="1280" height="714" onError={() => setImgError(true)} />
      </picture>
    </motion.div>
  );
}

function SectionHeader({ badge, title, subtitle }: { readonly badge: string; readonly title: string; readonly subtitle?: string }) {
  return (
    <ScrollReveal className="mb-16 text-center">
      <motion.span
        initial={{ opacity: 0, scale: 0.8 }}
        whileInView={{ opacity: 1, scale: 1 }}
        viewport={{ once: true }}
        transition={{ type: "spring", stiffness: 300, damping: 20 }}
        className="inline-flex items-center gap-2 rounded-full border border-[rgba(var(--animation-accent-rgb),0.25)] bg-[rgba(var(--animation-accent-rgb),0.08)] px-4 py-1.5 text-xs font-semibold uppercase tracking-[0.15em] text-[var(--animation-accent)]"
      >
        <Sparkles className="h-3 w-3" />
        {badge}
      </motion.span>
      <motion.h2
        initial={{ opacity: 0, y: 20 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true }}
        transition={{ delay: 0.1, duration: 0.6 }}
        className="brand-signature-line mt-4 text-3xl font-bold text-[var(--animation-text)] lg:text-5xl"
      >
        {title}
      </motion.h2>
      {subtitle && (
        <motion.p
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ delay: 0.2, duration: 0.6 }}
          className="mx-auto mt-4 max-w-lg text-[var(--animation-muted)]"
        >
          {subtitle}
        </motion.p>
      )}
    </ScrollReveal>
  );
}

export default function Home() { // NOSONAR — landing page with hero + features + courses + AI capabilities + FAQ + CTA; section extraction would require prop-drilling many translation/lang-dependent props
  const { t, lang } = useTranslation();
  const { data: coursesData, isPending: coursesPending } = trpc.course.list.useQuery({ featured: true });
  const courses = Array.isArray(coursesData?.items) ? coursesData.items : [];
  const { data: articlesData, isPending: articlesPending } = trpc.articles.list.useQuery({ limit: 3 });
  const articles = (Array.isArray(articlesData?.items) ? articlesData.items : []) as ArticleTeaser[];
  const { data: categories, isPending: categoriesPending } = trpc.course.categories.useQuery();
  const { data: activePromotionsRaw } = trpc.settings.getActivePromotions.useQuery();
  const { data: platformStats } = trpc.course.stats.useQuery();

  const ps = platformStats ?? { totalStudents: 0, satisfactionRate: 0, totalCourses: 0, totalLessons: 0 } as Stats;
  const resolvedStats = {
    totalStudents: (ps.totalStudents ?? 0) > 0 ? ps.totalStudents : FALLBACK_STATS.totalStudents,
    satisfactionRate: (ps.satisfactionRate ?? 0) > 0 ? ps.satisfactionRate : FALLBACK_STATS.satisfactionRate,
    totalCourses: (ps.totalCourses ?? 0) > 0 ? ps.totalCourses : FALLBACK_STATS.totalCourses,
  };

  const faqData = [
    { q: lang === "en" ? "How long do I have access to a purchased course?" : "ما مدة الوصول للكورس بعد الشراء؟", a: lang === "en" ? "Lifetime access. Once enrolled, the course is yours forever, including all future updates and bonus materials added to that course." : "وصول مدى الحياة. بمجرد التسجيل، يصبح الكورس ملكك إلى الأبد، بما في ذلك جميع التحديثات المستقبلية." },
    { q: lang === "en" ? "Can I watch courses on mobile?" : "هل يمكنني مشاهدة الكورسات على الموبايل؟", a: lang === "en" ? "Absolutely. The platform is fully responsive and works on any device. Our protected video player is optimized for mobile streaming without compromising security." : "بالتأكيد. المنصة متجاوبة بالكامل وتعمل على أي جهاز. مشغل الفيديو المحمي مُحسّن للبث على الموبايل." },
    { q: lang === "en" ? "What payment methods are accepted?" : "ما هي طرق الدفع المتاحة؟", a: lang === "en" ? "We accept Visa/Mastercard, InstaPay bank transfers, Vodafone Cash, and major mobile wallets. All transactions are processed through encrypted, PCI-compliant gateways." : "نقبل Visa/Mastercard، وتحويلات InstaPay، وفودافون كاش، والمحافظ الإلكترونية الرئيسية. جميع المعاملات تتم عبر بوابات مشفرة." },
    { q: lang === "en" ? "Do I get a certificate after completing a course?" : "هل أحصل على شهادة بعد إتمام الكورس؟", a: lang === "en" ? "Yes. Every course completion awards a verified digital certificate with a unique QR code for validation. Certificates can be downloaded as PDF and shared directly to LinkedIn." : "نعم. يحصل كل طالب يكمل الكورس على شهادة رقمية موثقة برمز QR فريد للتحقق." },
    { q: lang === "en" ? "Is there a refund policy?" : "هل يوجد سياسة استرداد؟", a: lang === "en" ? "We offer a 7-day money-back guarantee for all premium courses. If the content doesn't meet your expectations, contact support for a full refund." : "نقدم ضمان استرداد الأموال لمدة 7 أيام لجميع الكورسات المدفوعة." },
  ];

  // ✅ PERF (react-best-practices rerender-* / js-*): localStorage.getItem is a
  // synchronous main-thread read — it used to run inside this render-path find()
  // on EVERY Home re-render (each of the 5 query resolutions, every language
  // toggle, every countdown tick). Memoize on `activePromotionsRaw` (stable
  // react-query identity — the `?? []` fallback lives INSIDE the callback so
  // the deps never see a fresh empty-array identity per render). Dismissal
  // still hides the banner instantly via PromoBanner's own mount-time state
  // (unchanged).
  const topPromotion = useMemo(() => ((activePromotionsRaw ?? []) as Promotion[]).find((p: Promotion) => {
    try { return (p.position === "top" || p.position === "hero_above") && !localStorage.getItem(`dismissed-promo-${p.id}`); } catch { return (p.position === "top" || p.position === "hero_above"); }
  }), [activePromotionsRaw]);

  return (
    <div className="min-h-screen overflow-hidden">
      {/* ✅ OWNER BRAND BRIEF (step 3): the AR title/description are the
          owner-pinned literals — byte-identical to ROUTE_META["/"] and the
          index.html defaults (SEO.tsx keeps titles already carrying the
          brand as-is, so the rendered <title> equals the raw-HTML title). */}
      <Seo title={lang === "en" ? "Ahmed Etap — ETAP & Power Systems Courses" : "أحمد إيتاب — م. أحمد الباز | كورسات ETAP وهندسة القوى بالعربي"} description={lang === "en" ? "Master electrical engineering with professional courses in ETAP, SKM, PowerFactory, and PVSyst." : "أحمد إيتاب — م. أحمد الباز: مهندس نظم قوى ومدرّس ETAP بالعربي. كورس ETAP كامل مجانًا، Load Flow و Short Circuit و Arc Flash، وشهادات إتمام موثقة."} />
      {topPromotion && <PromoBanner promotion={topPromotion} />}

      {/* ═══════════════════ HERO ═══════════════════ */}
      <section className="relative min-h-screen overflow-hidden pt-20">
        {/* Subtle radial glow behind hero content — theme-aware */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              "radial-gradient(ellipse 60% 50% at 50% 35%, rgba(var(--animation-accent-rgb),0.08) 0%, transparent 70%)",
          }}
        />

        <div className="relative z-10 mx-auto flex max-w-7xl flex-col items-center px-4 py-16 lg:flex-row lg:px-6 lg:py-20 gap-8 lg:gap-0">
          {/* ⚡ PERF (round-2 LCP pass): above-the-fold hero must NOT gate paint behind
              opacity animations. LCP ignores elements at opacity 0, so StaggerItem's
              hidden state delayed the recorded LCP by the stagger delays (~0.3-1.1s).
              The H1 is now static (always visible on first paint); secondary rows keep
              short fades with tiny delays. */}
          <div className="flex-1 text-center lg:text-start">
              <motion.div initial={{ opacity: 0, scale: 0.94 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.3, ease: "easeOut" }} className="flex items-center justify-center gap-2 lg:justify-start">
                {/* Brand Kit §6 — one motion per screen: this badge is STATIC.
                    The only continuous motion in the hero is the primary CTA
                    pulse glow below. */}
                <Zap className="h-4 w-4 text-[var(--animation-accent)]" />
                <span className="text-xs font-medium uppercase tracking-[0.15em] text-[var(--animation-accent)]">
                  {lang === "en" ? "PREMIUM ELECTRICAL ENGINEERING" : "تعليم هندسي كهربي متميز"}
                </span>
              </motion.div>

              <h1 className="mt-6 text-5xl font-extrabold leading-[1.06] tracking-tight text-foreground sm:text-5xl lg:text-[64px]">
                {lang === "en" ? "Master the Power" : "أتقن قوة"}
                <br />
                <span className="gradient-text">
                  {lang === "en" ? "of Electrical Engineering" : "الهندسة الكهربية"}
                </span>
              </h1>

              <motion.p initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.08, duration: 0.4 }} className="mx-auto mt-5 max-w-lg text-base leading-relaxed text-text-muted lg:mx-0 lg:text-lg">
                {lang === "en" ? "From electrical network design to advanced simulations in ETAP, SKM, PowerFactory, and PVSyst. Learn from an industry expert with real-world project experience." : "من تصميم الشبكات الكهربية إلى المحاكاة المتقدمة في ETAP وSKM وPowerFactory وPVSyst. تعلم من خبير صناعة ذي خبرة عملية."}
              </motion.p>

              <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15, duration: 0.4 }} className="mt-8 flex flex-col items-center gap-4 sm:flex-row lg:justify-start">
                <Link to="/courses">
                  {/* THE hero's single continuous motion: the primary CTA pulse
                      glow (Brand Kit §6 — التوهج النابض للإجراء الأساسي وحده). */}
                  <ArcFlashButton
                    variant="primary"
                    wrapperClassName="brand-cta-glow"
                    onClick={() => trackEvent("cta_click", { button: "explore_courses", page: "hero" })}
                  >
                    <Zap className="h-4 w-4" />
                    {t("exploreCourses")}
                  </ArcFlashButton>
                </Link>
                <Link to="/courses/etap-complete-course">
                  <ArcFlashButton variant="outline" onClick={() => trackEvent("cta_click", { button: "watch_preview", page: "hero" })}>
                    <PlayCircle className="h-4 w-4" />
                    {t("watchFreePreview")}
                  </ArcFlashButton>
                </Link>
              </motion.div>

              <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.22, duration: 0.4 }} className="mt-10 flex flex-wrap items-center justify-center gap-8 lg:justify-start">
                <AnimatedCounter value={resolvedStats.totalStudents} label={t("studentsEnrolled")} color="var(--animation-accent)" suffix="+" />
                <div className="h-10 w-px bg-border" />
                <AnimatedCounter value={resolvedStats.satisfactionRate} label={t("satisfactionRate")} color="#10b981" suffix="%" />
                <div className="h-10 w-px bg-border" />
                <AnimatedCounter value={resolvedStats.totalCourses} label={t("premiumCourses")} color="#f59e0b" suffix="+" />
              </motion.div>
          </div>

          {/* ⚡ PERF (round-2 LCP): the hero image IS the LCP element. Both the
              old FadeIn wrapper (opacity 0 + blur, delay 0.3 + 0.6s) and the
              inner spring (opacity 0 → 1 over 0.8s) delayed the first PAINT of
              the image, so the browser recorded LCP ~1.5s after the bytes were
              already on screen. The image now mounts at FULL opacity; only the
              transform (scale/x) animates — transforms never gate LCP. */}
          <div className="mt-8 flex flex-1 justify-center lg:mt-0 lg:justify-end">
            <motion.div initial={{ opacity: 1, scale: 0.96, x: 24 }} animate={{ opacity: 1, scale: 1, x: 0 }} transition={{ duration: 0.4, ease: "easeOut" }} className="relative w-full max-w-2xl lg:max-w-[600px] xl:max-w-[700px]">
              {/* Brand Kit §6 — static ambient glow (was pulsing); the frame
                  below is static too. Zero continuous motion on the image. */}
              <div className="absolute -inset-6 rounded-[2rem] bg-gradient-to-br from-accent-secondary/15 via-accent/8 to-transparent blur-3xl" />
              <div className="relative z-10 overflow-hidden rounded-[1.5rem] border border-border bg-background shadow-2xl">
                <ParallaxHeroImage src="/hero-main.webp" alt="Master Electrical Engineering with Eng. Ahmed Elbaz" />
                <div className="absolute inset-0 bg-gradient-to-t from-background/40 via-transparent to-white/5 pointer-events-none" />
              </div>

              <div className="absolute -bottom-4 -right-4 z-20 hidden lg:flex">
                <NeonGlow color="#06b6d4" className="flex items-center gap-3 rounded-2xl bg-primary p-4 border border-border shadow-xl">
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-secondary/10">
                    <Star className="h-6 w-6 text-yellow-400 fill-yellow-400" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-foreground">Top Rated</p>
                    <p className="text-xs text-text-muted">Engineering Expert</p>
                  </div>
                </NeonGlow>
              </div>

              <div className="absolute -top-2 -left-2 z-20 hidden lg:flex">
                <div className="flex items-center gap-2 rounded-xl bg-primary border border-border px-3 py-2 shadow-xl">
                  <Zap className="h-5 w-5 text-emerald-500" />
                  <span className="text-xs font-semibold text-foreground">{resolvedStats.totalStudents}+ {lang === "ar" ? "طالب" : "Students"}</span>
                </div>
              </div>
            </motion.div>
          </div>
        </div>

        {/* Scroll-down indicator — mobile: in normal flow BELOW the banner
            (centered, never overlaps the hero image); desktop: unchanged
            absolute position at the section bottom (centered via inset-x +
            flex, immune to framer-motion transform overrides).
            Brand Kit §6: static — no bounce loop. */}
        <div className="relative z-20 mt-2 mb-6 flex flex-col items-center gap-2 pointer-events-none lg:absolute lg:bottom-8 lg:inset-x-0 lg:mt-0 lg:mb-0">
          <span className="text-[10px] uppercase tracking-widest text-text-muted">{lang === "ar" ? "مرر للأسفل" : "Scroll Down"}</span>
          <div className="flex h-6 w-4 items-start justify-center">
            <svg width="16" height="24" viewBox="0 0 16 24" fill="none" role="img" aria-hidden="true">
              <path d="M8 0 L8 18 M3 13 L8 18 L13 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-accent-secondary"/>
            </svg>
          </div>
        </div>
      </section>

      {/* ═══════════════════ SOFTWARE STRIP ═══════════════════ */}
      <section className="border-y border-border bg-primary py-10 overflow-hidden cv-auto-section">
        <div className="mx-auto max-w-7xl px-4 lg:px-6">
          <ScrollReveal>
            <p className="mb-8 text-center text-xs font-semibold uppercase tracking-[0.15em] text-text-muted">
              {lang === "en" ? "Industry Software You Will Master" : "البرامج الهندسية التي ستتقنها"}
            </p>
          </ScrollReveal>
          <div className="relative flex overflow-x-auto pb-4 scrollbar-hide">
            <div className="absolute start-0 top-0 bottom-0 w-20 bg-gradient-to-r from-primary to-transparent z-10 pointer-events-none shrink-0" />
            <div className="absolute end-0 top-0 bottom-0 w-20 bg-gradient-to-l from-primary to-transparent z-10 pointer-events-none shrink-0" />
            <div className="flex gap-10" style={{ animation: "scrollLogos 20s linear infinite", minWidth: "max-content" }}>
              {[...SOFTWARE_LOGOS, ...SOFTWARE_LOGOS].map((tool, i) => (
                <motion.div key={`${tool.name}-${i}`} className={`software-logo-pill group flex flex-col items-center gap-2 cursor-default shrink-0 ${tool.wide ? "min-w-56" : "min-w-32"}`} whileHover={{ y: -6, scale: 1.05 }} title={tool.name}>
                  <div className={`flex h-16 items-center justify-center rounded-xl border border-border bg-background px-3 py-3 transition-all group-hover:border-accent-secondary/60 group-hover:bg-accent-secondary/5 shadow-lg ${tool.wide ? "w-52" : "w-32"}`}>
                    <picture>
                      {tool.svg && <source srcSet={tool.svg} type="image/svg+xml" />}
                      <source srcSet={tool.webp} type="image/webp" />
                      <img
                        src={tool.fallback}
                        alt={`${tool.name} official logo`}
                        width={120}
                        height={48}
                        loading="lazy"
                        decoding="async"
                        className="max-h-10 max-w-full object-contain transition-all group-hover:scale-110"
                        onError={(e) => {
                          const pill = e.currentTarget.closest('.software-logo-pill') as HTMLElement | null;
                          if (pill) pill.style.display = 'none';
                        }}
                      />
                    </picture>
                    <span className="text-[11px] font-bold uppercase tracking-widest text-text-muted group-hover:text-accent-secondary transition-colors">{tool.name}</span>
                  </div>
                </motion.div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ═══════════════════ CATEGORIES ═══════════════════ */}
      <section className="py-24 cv-auto-section">
        <div className="mx-auto max-w-7xl px-4 lg:px-6">
          <SectionHeader badge={t("curriculum")} title={t("browseByCategory")} subtitle={lang === "en" ? "Structured learning paths from fundamentals to advanced design." : "مسارات تعليمية منظمة من الأساسيات إلى التصميم المتقدم."} />

          {categoriesPending ? (
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={`cat-sk-${i}`} className="h-64 rounded-xl border border-border skeleton-shimmer" />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
              {(categories || []).map((cat: Category, idx: number) => {
                const variants = ["glow", "pulse", "tilt", "ripple"] as const;
                const variant = variants[idx % variants.length];
                // ✅ Real (non-AI) software cover — ETAP card shows an authentic
                // application screenshot instead of the icon-only design.
                const cover = CATEGORY_COVERS[cat.slug];
                return (
                  <ScrollReveal key={cat.id} delay={idx * 0.1}>
                    <Link to={`/courses?category=${cat.id}`}>
                      <motion.div whileHover={{ y: -8, scale: 1.03 }} whileTap={{ scale: 0.98 }} transition={{ type: "spring", stiffness: 400, damping: 20 }} className={`group rounded-xl border border-border bg-primary transition-all hover:border-accent-secondary/40 hover:shadow-[0_12px_32px_rgba(6,182,212,0.1)] ${cover ? "overflow-hidden" : "p-8"}`}>
                        {cover && (
                          <div className="relative h-36 w-full overflow-hidden border-b border-border">
                            <OptimizedImage src={cover.src} alt={lang === "ar" ? cover.altAr : cover.alt} loading="lazy" width={640} height={372} className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.04]" />
                            <div className="absolute inset-0 bg-gradient-to-t from-[#0a1019]/75 via-transparent to-transparent" aria-hidden="true" />
                            <div className="absolute bottom-2.5 end-3 flex h-9 w-9 items-center justify-center rounded-lg border border-cyan-500/40 bg-[#0a1019]/85 text-[#06b6d4] backdrop-blur-sm">
                              {categoryIcons[cat.icon] || <Zap className="h-5 w-5" />}
                            </div>
                          </div>
                        )}
                        <div className={cover ? "p-6" : ""}>
                          {!cover && <AnimatedIcon icon={categoryIcons[cat.icon] || <Zap className="h-5 w-5" />} variant={variant} size="md" color="#06b6d4" />}
                          <h3 className={`text-lg font-semibold text-foreground ${cover ? "" : "mt-4"}`}>{lang === "ar" ? cat.nameAr : cat.nameEn}</h3>
                          <p className="mt-2 text-sm leading-relaxed text-text-muted">{lang === "ar" ? cat.descriptionAr : cat.descriptionEn}</p>
                          <motion.div className="mt-4 flex items-center gap-2 text-sm font-medium text-accent-secondary opacity-0 group-hover:opacity-100 transition-opacity">
                            {lang === "en" ? "Explore" : "استكشف"}
                            <ArrowRight className="h-4 w-4" />
                          </motion.div>
                        </div>
                      </motion.div>
                    </Link>
                  </ScrollReveal>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* ═══════════════════ FEATURED COURSES ═══════════════════ */}
      <section className="relative py-24 cv-auto-section">
        <div className="absolute inset-0 grid-pattern pointer-events-none" />
        <div className="relative z-10 mx-auto max-w-7xl px-4 lg:px-6">
          <SectionHeader badge={t("featured")} title={t("mostPopularCourses")} />
          <div className="flex justify-end mb-8">
            <Link to="/courses" className="inline-flex items-center gap-2 text-sm font-medium text-text-muted transition-colors hover:text-accent-secondary group">
              {t("viewAll")}
              <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" />
            </Link>
          </div>
          {coursesPending ? (
            <div className="grid grid-cols-1 gap-7 sm:grid-cols-2 lg:grid-cols-3">
              {[1, 2, 3].map((i) => (
                <div key={`course-sk-${i}`} className="h-[26.5rem] rounded-xl border border-border skeleton-shimmer" />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-7 sm:grid-cols-2 lg:grid-cols-3">
              {courses.map((course, idx: number) => (
                <ScrollReveal key={course.id} delay={idx * 0.1}>
                  <CourseCard course={course} />
                </ScrollReveal>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* ═══════════════════ MOST POPULAR ARTICLES ═══════════════════ */}
      {!articlesPending && articles.length > 0 && (
        <section className="relative py-24 cv-auto-section">
          <div className="absolute inset-0 grid-pattern pointer-events-none" />
          <div className="relative z-10 mx-auto max-w-7xl px-4 lg:px-6">
            <SectionHeader badge={t("featured")} title={t("mostPopularArticles")} />
            <div className="flex justify-end mb-8">
              <Link to="/articles" className="inline-flex items-center gap-2 text-sm font-medium text-text-muted transition-colors hover:text-accent-secondary group">
                {t("viewAll")}
                <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1 rtl:group-hover:-translate-x-1" />
              </Link>
            </div>
            <div className="grid grid-cols-1 gap-7 sm:grid-cols-2 lg:grid-cols-3">
              {articles.map((article, idx: number) => (
                <ScrollReveal key={article.id} delay={idx * 0.1}>
                  <ArticleTeaserCard item={article} lang={lang} />
                </ScrollReveal>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* ═══════════════════ FEATURES BENTO GRID ═══════════════════ */}
      <section className="border-t border-border py-24 cv-auto-section">
        <div className="mx-auto max-w-7xl px-4 lg:px-6">
          <SectionHeader badge={t("whyUs")} title={t("builtForSeriousEngineers")} subtitle={lang === "en" ? "Every feature designed to maximize your learning and career growth." : "كل ميزة مصممة لتعظيم تعلمك ونمو مسيرتك المهنية."} />

          <div className="bento-grid bento-grid-cols-3">
            <BentoCard span={2} delay={0} className="p-8">
              <div className="flex flex-col h-full">
                <AnimatedIcon icon={<Shield className="h-8 w-8" />} variant="glow" size="lg" color="#06b6d4" />
                <h3 className="mt-6 text-xl font-bold text-foreground">{t("secureAntiPiracyStreaming")}</h3>
                <p className="mt-3 text-sm leading-relaxed text-text-muted">
                  {lang === "en" ? "Your premium content stays protected. Our player blocks screen recording, disables right-click downloads, and embeds invisible forensic watermarks unique to each student." : "يظل المحتوى المتميز محمياً. مشغلنا يمنع تصوير الشاشة ويعطل التنزيل ويضع علامات مائية فريدة."}
                </p>
                <ul className="mt-5 space-y-2">
                  {["Screen capture blocking at OS level", "Dynamic watermarking with user ID", "Encrypted HLS streaming protocol"].map((b, j) => (
                    <motion.li key={b} initial={{ opacity: 0, x: -10 }} whileInView={{ opacity: 1, x: 0 }} transition={{ delay: j * 0.1 + 0.3 }} viewport={{ once: true }} className="flex items-start gap-2 text-sm text-text-muted">
                      <CheckCircle2 className="h-4 w-4 text-emerald-500 mt-0.5 shrink-0" />
                      {b}
                    </motion.li>
                  ))}
                </ul>
              </div>
            </BentoCard>

            <BentoCard delay={0.1} className="p-8">
              <div className="flex flex-col h-full items-center text-center">
                <AnimatedIcon icon={<Award className="h-8 w-8" />} variant="orbit" size="lg" color="#f59e0b" />
                <h3 className="mt-6 text-xl font-bold text-foreground">{t("quizzesVerifiedCertificates")}</h3>
                <p className="mt-3 text-sm leading-relaxed text-text-muted">
                  {lang === "en" ? "Auto-graded quizzes and blockchain-verifiable certificates with QR codes." : "اختبارات مصححة تلقائياً وشهادات قابلة للتحقق برموز QR."}
                </p>
              </div>
            </BentoCard>

            <BentoCard delay={0.2} className="p-8">
              <div className="flex flex-col h-full items-center text-center">
                <AnimatedIcon icon={<CreditCard className="h-8 w-8" />} variant="bounce" size="lg" color="#10b981" />
                <h3 className="mt-6 text-xl font-bold text-foreground">{t("flexiblePaymentMethods")}</h3>
                <p className="mt-3 text-sm leading-relaxed text-text-muted">
                  {lang === "en" ? "Visa, InstaPay, Vodafone Cash — all encrypted and PCI-compliant." : "Visa وInstaPay وفودافون كاش — كلها مشفرة ومتوافقة مع PCI."}
                </p>
              </div>
            </BentoCard>

            <BentoCard span={2} delay={0.3} className="p-8">
              <div className="flex flex-col lg:flex-row items-center gap-8 h-full">
                <div className="flex-1">
                  <AnimatedIcon icon={<Rocket className="h-8 w-8" />} variant="morph" size="lg" color="#8b5cf6" />
                  <h3 className="mt-6 text-xl font-bold text-foreground">
                    {lang === "en" ? "Learn at Your Own Pace" : "تعلم بالسرعة التي تناسبك"}
                  </h3>
                  <p className="mt-3 text-sm leading-relaxed text-text-muted">
                    {lang === "en" ? "Lifetime access to all courses. Watch on any device, anytime. Track your progress with detailed analytics and get personalized recommendations." : "وصول مدى الحياة لجميع الكورسات. شاهد على أي جهاز في أي وقت. تابع تقدمك مع تحليلات مفصلة."}
                  </p>
                </div>
                <div className="flex-1 grid grid-cols-2 gap-4">
                  {[
                    { icon: <Clock className="h-5 w-5" />, label: lang === "en" ? "Lifetime Access" : "وصول مدى الحياة", color: "#06b6d4" },
                    { icon: <Globe className="h-5 w-5" />, label: lang === "en" ? "Any Device" : "أي جهاز", color: "#10b981" },
                    { icon: <BarChart3 className="h-5 w-5" />, label: lang === "en" ? "Progress Tracking" : "متابعة التقدم", color: "#f59e0b" },
                    { icon: <Sparkles className="h-5 w-5" />, label: lang === "en" ? "AI Recommendations" : "توصيات ذكية", color: "#8b5cf6" },
                  ].map((item) => (
                    <motion.div key={item.label} whileHover={{ y: -4, scale: 1.05 }} className="rounded-xl border border-border bg-background p-4 text-center">
                      <motion.div whileHover={{ rotate: [0, -10, 10, 0] }} transition={{ duration: 0.4 }} className="mx-auto mb-2 flex h-10 w-10 items-center justify-center rounded-lg" style={{ background: `rgba(${hexToRgb(item.color)}, 0.1)`, color: item.color }}>
                        {item.icon}
                      </motion.div>
                      <p className="text-xs font-medium text-foreground">{item.label}</p>
                    </motion.div>
                  ))}
                </div>
              </div>
            </BentoCard>
          </div>
        </div>
      </section>

      {/* ═══════════════════ AI ASSISTANT — Saadat expert ═══════════════════ */}
      <section className="border-t border-border py-24 cv-auto-section">
        <div className="mx-auto max-w-7xl px-4 lg:px-6">
          <SectionHeader
            badge={lang === "en" ? "AI Teaching Assistant" : "المساعد الذكي"}
            title={lang === "en" ? "A Power-Systems AI That Solves Like the Textbook" : "مساعد ذكاء اصطناعي يحل مسائل القوى مثل الكتاب"}
            subtitle={lang === "en" ? "Built on the full solutions of Hadi Saadat's Power System Analysis manual — 181 problems across 12 chapters. Step-by-step methodology, verifiable citations, and a numeric checker on every answer." : "مبني على الحلول الكاملة لدليل كتاب Power System Analysis للدكتور هادي سادات — 181 مسألة موزعة على 12 فصل. منهجية حل خطوة بخطوة، استشهاد قابل للتحقق بكل إجابة، ومدقق رقمي يطابق الدليل."}
          />

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <BentoCard delay={0} className="p-8">
              <div className="flex flex-col h-full items-center text-center">
                <AnimatedIcon icon={<GraduationCap className="h-8 w-8" />} variant="orbit" size="lg" color="#06b6d4" />
                <h3 className="mt-6 text-xl font-bold text-foreground">{lang === "en" ? "Textbook Methodology" : "منهجية كتابية"}</h3>
                <p className="mt-3 text-sm leading-relaxed text-text-muted">
                  {lang === "en" ? "Every answer follows the manual's solution path — model, assumptions, equations, result — with a citation: [Saadat, Ch.X, P X.Y, pp.N–M]." : "كل إجابة تسير على مسار حل الدليل — النموذج والافتراضات والمعادلات والنتيجة — مع استشهاد بصيغة [Saadat، الفصل X، المسألة X.Y، الصفحات N–M]."}
                </p>
              </div>
            </BentoCard>

            <BentoCard delay={0.1} className="p-8">
              <div className="flex flex-col h-full items-center text-center">
                <AnimatedIcon icon={<BadgeCheck className="h-8 w-8" />} variant="pulse" size="lg" color="#10b981" />
                <h3 className="mt-6 text-xl font-bold text-foreground">{lang === "en" ? "Numeric Verification ±0.5%" : "مدقق رقمي ±0.5%"}</h3>
                <p className="mt-3 text-sm leading-relaxed text-text-muted">
                  {lang === "en" ? "A verification layer cross-checks computed results against the manual's ground truth — answers that drift more than 0.5% get flagged and re-derived." : "طبقة تحقق تقاطعية تطابق النتائج المحسوبة مع إجابات الدليل المرجعية — أي انحراف يتجاوز 0.5% يُرصد ويُعاد اشتقاقه."}
                </p>
              </div>
            </BentoCard>

            <BentoCard delay={0.2} className="p-8">
              <div className="flex flex-col h-full items-center text-center">
                <AnimatedIcon icon={<Sparkles className="h-8 w-8" />} variant="morph" size="lg" color="#8b5cf6" />
                <h3 className="mt-6 text-xl font-bold text-foreground">{lang === "en" ? "Arabic, With Engineering Terms" : "عربي، مع المصطلحات الهندسية"}</h3>
                <p className="mt-3 text-sm leading-relaxed text-text-muted">
                  {lang === "en" ? "Explanations in clear Arabic while keeping the technical terms in English — the way engineering is actually taught and practiced." : "شرح بالعربية السليمة مع إبقاء المصطلحات التقنية بالإنجليزية — تماماً كما تُدرَّس الهندسة وتُمارَس فعلياً."}
                </p>
              </div>
            </BentoCard>
          </div>

          <ScrollReveal className="mt-12">
            <div className="mx-auto max-w-3xl rounded-2xl border border-border bg-background p-6 lg:p-8">
              <p className="text-center text-sm font-medium text-text-muted">
                {lang === "en" ? "Try asking:" : "جرّب أن تسأله:"}
              </p>
              <ul className="mt-4 space-y-3">
                {[
                  lang === "en" ? "Solve problem 2.7 from Saadat step by step" : "حل مسألة 2.7 من كتاب سادات خطوة بخطوة",
                  lang === "en" ? "Build the Ybus matrix for problem 6.9" : "احسب مصفوفة Ybus للشبكة في مسألة 6.9",
                  lang === "en" ? "Why is my voltage regulation different in problem 3.5?" : "لماذا نتيجتي في تنظيم الجهد تختلف عن الكتاب في مسألة 3.5؟",
                ].map((q, j) => (
                  <motion.li key={q} initial={{ opacity: 0, x: -10 }} whileInView={{ opacity: 1, x: 0 }} transition={{ delay: j * 0.1 }} viewport={{ once: true }} className="flex items-start gap-3 rounded-lg bg-muted/40 px-4 py-3 text-sm text-foreground" dir="auto">
                    <Sparkles className="h-4 w-4 shrink-0 mt-0.5 text-accent-secondary" />
                    <span>{q}</span>
                  </motion.li>
                ))}
              </ul>
              <div className="mt-6 flex flex-col items-center justify-center gap-4 sm:flex-row">
                <Link to="/register">
                  <ArcFlashButton
                    variant="primary"
                    wrapperClassName="brand-signature-hover"
                    onClick={() => trackEvent("cta_click", { button: "try_ai_assistant", page: "ai_assistant_section" })}
                  >
                    <Zap className="h-4 w-4" />
                    {lang === "en" ? "Create an account and try it" : "أنشئ حساباً وجرّبه الآن"}
                  </ArcFlashButton>
                </Link>
                <Link to="/courses">
                  <ArcFlashButton variant="outline" onClick={() => trackEvent("cta_click", { button: "explore_courses", page: "ai_assistant_section" })}>
                    <PlayCircle className="h-4 w-4" />
                    {t("exploreCourses")}
                  </ArcFlashButton>
                </Link>
              </div>
              <p className="mt-4 text-center text-xs text-text-muted">
                {lang === "en" ? "Free to try with any account — the assistant runs in thinking mode for full worked solutions." : "مجاني مع أي حساب — يعمل المساعد بوضع التفكير المعمّق للحلول الكاملة."}
              </p>
            </div>
          </ScrollReveal>
        </div>
      </section>

      {/* ═══════════════════ INSTRUCTOR ═══════════════════ */}
      <section className="border-t border-border py-24 cv-auto-section">
        <div className="mx-auto max-w-7xl px-4 lg:px-6">
          <SectionHeader badge={t("yourInstructor")} title={lang === "en" ? "Ahmed Etap — Eng. Ahmed Elbaz" : "أحمد إيتاب — م. أحمد الباز"} />

          <div className="flex flex-col items-center gap-12 lg:flex-row lg:items-start">
            <ScrollReveal direction="left" className="flex-1 text-center lg:text-start">
              <motion.div whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.95 }} className="mx-auto mb-6 h-28 w-28 lg:mx-0">
                <OptimizedImage
                  src="/instructor-ahmed-elbaz.jpg"
                  alt="م. أحمد الباز (أحمد إيتاب) — Power Systems Engineer"
                  width={224}
                  height={224}
                  className="h-28 w-28 rounded-full border border-border object-cover shadow-lg shadow-accent-secondary/10"
                  loading="lazy"
                  decoding="async"
                />
              </motion.div>
              <p className="mb-2 text-sm font-medium uppercase tracking-wider text-accent-secondary">
                {lang === "en" ? t("instructorRole") : t("instructorRoleAr")}
              </p>
              {/* ✅ OWNER FORMAT REQUEST (2026-12-23): the bio reads as one
                  wall of text. Split it at its natural sentence boundaries
                  into paragraphs — same words, single source of truth, only
                  the presentation changes. */}
              {instructorBioParagraphs(lang === "en" ? t("instructorBio") : t("instructorBioAr")).map((para, i) => (
                <p
                  key={i}
                  className={`text-base leading-relaxed text-text-muted lg:text-lg ${i > 0 ? "mt-4" : ""} ${i === 0 ? "text-text-secondary" : ""}`}
                >
                  {para}
                </p>
              ))}
            </ScrollReveal>

            <ScrollReveal direction="right" className="grid flex-1 grid-cols-2 gap-4 lg:max-w-sm">
              {[
                { icon: <Briefcase className="h-6 w-6" />, value: "10+", label: t("yearsExperience"), color: "#06b6d4" },
                { icon: <GraduationCap className="h-6 w-6" />, value: `${resolvedStats.totalCourses}+`, label: t("coursesTaught"), color: "#10b981" },
                { icon: <Users className="h-6 w-6" />, value: `${resolvedStats.totalStudents}+`, label: t("studentsReached"), color: "#f59e0b" },
                { icon: <Trophy className="h-6 w-6" />, value: `${resolvedStats.satisfactionRate}%`, label: t("satisfactionRate"), color: "#8b5cf6" },
              ].map((item) => (
                <motion.div key={item.label} whileHover={{ y: -4, scale: 1.03 }} whileTap={{ scale: 0.97 }} transition={{ type: "spring", stiffness: 400, damping: 20 }} className="rounded-xl border border-border bg-background p-5 text-center">
                  <motion.div whileHover={{ rotate: [0, -10, 10, -5, 5, 0], scale: 1.1 }} transition={{ duration: 0.4 }} className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-lg" style={{ background: `rgba(${hexToRgb(item.color)}, 0.1)` }}>
                    <span style={{ color: item.color }}>{item.icon}</span>
                  </motion.div>
                  <p className="text-xl font-bold text-foreground">{item.value}</p>
                  <p className="mt-1 text-xs text-text-muted">{item.label}</p>
                </motion.div>
              ))}
            </ScrollReveal>
          </div>
        </div>
      </section>

      {/* ═══════════════════ AI ASSISTANT CAPABILITIES ═══════════════════ */}
      <section className="py-24 cv-auto-section">
        <div className="mx-auto max-w-7xl px-4 lg:px-6">
          <SectionHeader
            badge={lang === "en" ? "AI Assistant Capabilities" : "إمكانيات المساعد الذكي"}
            title={lang === "en" ? "More Than a Chatbot — an Engineering Partner" : "أكثر من مجرد شات بوت — شريك هندسي"}
            subtitle={lang === "en" ? "The same assistant that solves Saadat's problems also reads your images, watches your screen live, remembers your conversations, and can run on your own API key." : "المساعد نفسه الذي يحل مسائل سادات يقرأ صورك أيضاً، ويتابع شاشتك لحظياً، ويحفظ محادثاتك، ويمكنه العمل بمفتاح API خاص بك."}
          />

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {[
              {
                icon: <ImagePlus className="h-8 w-8" />,
                variant: "orbit" as const,
                color: "#06b6d4",
                title: lang === "en" ? "Reads Images & Diagrams" : "قراءة الصور والمخططات",
                body: lang === "en" ? "Upload a handwritten problem, a circuit diagram, or a software screenshot — he reads it, understands it, and solves it step by step." : "ارفع صورة مسألة مكتوبة بخط اليد أو مخطط دائرة أو لقطة من البرنامج — يقرأها ويفهمها ويحلها خطوة بخطوة.",
              },
              {
                icon: <MonitorUp className="h-8 w-8" />,
                variant: "pulse" as const,
                color: "#10b981",
                title: lang === "en" ? "Live Screen Sharing" : "مشاركة الشاشة الحية",
                body: lang === "en" ? "Work in ETAP or SKM while he follows your screen in real time — guiding every step and catching mistakes before they grow." : "اشتغل على ETAP أو SKM وهو يتابع شاشتك معك لحظة بلحظة — يرشدك أثناء العمل ويضبط الخطأ قبل أن يكبر.",
              },
              {
                icon: <Brain className="h-8 w-8" />,
                variant: "morph" as const,
                color: "#8b5cf6",
                title: lang === "en" ? "Deep Thinking Mode" : "وضع التفكير المعمّق",
                body: lang === "en" ? "A tough problem gets deeper reasoning and a complete worked solution, while quick questions go through the instant mode." : "المسألة المعقدة تحصل على تفكير أعمق وحل كامل بالخطوات، والأسئلة السريعة تُجاب فوراً بالوضع الفوري.",
              },
              {
                icon: <KeyRound className="h-8 w-8" />,
                variant: "glow" as const,
                color: "#f59e0b",
                title: lang === "en" ? "Bring Your Own Key" : "مفتاحك الخاص، بلا حصص",
                body: lang === "en" ? "Connect your own OpenAI, Gemini, Groq, or OpenRouter key — replies flow through your provider with no platform quotas." : "اربط مفتاح OpenAI أو Gemini أو Groq أو OpenRouter من إعدادات المساعد — تمر ردودك عبر مزودك مباشرة دون حصص المنصة.",
              },
              {
                icon: <History className="h-8 w-8" />,
                variant: "float" as const,
                color: "#3b82f6",
                title: lang === "en" ? "Conversation Memory" : "ذاكرة تحفظ محادثاتك",
                body: lang === "en" ? "Your last 50 rounds are summarized and stored with your account — revisit any past solution and continue where you left off." : "آخر 50 رسالة تُلخّص وتُحفظ مع حسابك — ارجع إلى أي حل سابق في أي وقت وكمّل من حيث توقفت.",
              },
              {
                icon: <Zap className="h-8 w-8" />,
                variant: "tilt" as const,
                color: "#f43f5e",
                title: lang === "en" ? "Live Streaming, Full Control" : "بث لحظي وتحكم كامل",
                body: lang === "en" ? "Answers stream word by word as they are generated — stop at any moment, copy any step, or clear the chat and start fresh." : "الإجابة تظهر كلمة بكلمة أثناء توليدها — أوقفها في أي لحظة، انسخ أي خطوة، أو امسح المحادثة وابدأ من جديد.",
              },
            ].map((cap, idx) => (
              <BentoCard key={cap.title} delay={(idx % 3) * 0.1} className="p-8">
                <div className="flex flex-col h-full items-center text-center">
                  <AnimatedIcon icon={cap.icon} variant={cap.variant} size="lg" color={cap.color} />
                  <h3 className="mt-6 text-xl font-bold text-foreground">{cap.title}</h3>
                  <p className="mt-3 text-sm leading-relaxed text-text-muted">{cap.body}</p>
                </div>
              </BentoCard>
            ))}
          </div>

          <p className="mt-10 text-center text-xs text-text-muted">
            {lang === "en" ? "The assistant lives on every page — open it anytime from the floating button at the bottom corner of the screen." : "المساعد متاح في كل الصفحات — افتحه في أي وقت من الزر العائم في أسفل زاوية الشاشة."}
          </p>
        </div>
      </section>

      {/* ═══════════════════ FAQ ═══════════════════ */}
      <section className="py-24 cv-auto-section">
        <div className="mx-auto max-w-3xl px-4 lg:px-6">
          <SectionHeader badge={t("faq")} title={t("commonQuestions")} />

          <div>
            {faqData.map((faq) => (
              <FAQItem key={faq.q} question={faq.q} answer={faq.a} />
            ))}
          </div>
        </div>
      </section>

      {/* ═══════════════════ CTA BANNER ═══════════════════ */}
      <section className="border-y border-border py-20 relative overflow-hidden cv-auto-section">
        <div className="relative z-10 mx-auto max-w-3xl px-4 text-center lg:px-6">
          <ScrollReveal>
            <motion.h2 initial={{ opacity: 0, y: 20 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ delay: 0.1 }} className="text-3xl font-bold text-foreground lg:text-4xl">
              {t("readyToPowerUp")}
            </motion.h2>
            <motion.p initial={{ opacity: 0, y: 20 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ delay: 0.2 }} className="mt-3 text-base text-text-muted">
              {lang === "en" ? `Join ${resolvedStats.totalStudents}+ engineers mastering the tools that matter. Start learning today — no credit card required for free courses.` : `انضم لأكثر من ${resolvedStats.totalStudents} مهندس يتقنون الأدوات المهمة. ابدأ التعلم اليوم — لا تحتاج بطاقة ائتمان للكورسات المجانية.`}
            </motion.p>
            <motion.div initial={{ opacity: 0, y: 20 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ delay: 0.3 }} className="mt-8 flex flex-col items-center justify-center gap-4 sm:flex-row">
              <Link to="/courses">
                <Button className="brand-signature-hover glow-btn h-12 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 px-7 text-sm font-semibold text-background" onClick={() => trackEvent("cta_click", { button: "get_started_free", page: "cta_banner" })}>
                  {t("getStartedFree")}
                </Button>
              </Link>
              <Link to="/courses">
                <Button variant="outline" className="h-12 border-border bg-transparent px-7 text-sm font-semibold text-foreground hover:border-accent-secondary hover:text-accent-secondary" onClick={() => trackEvent("cta_click", { button: "view_pricing", page: "cta_banner" })}>
                  {t("viewCoursePricing")}
                </Button>
              </Link>
            </motion.div>
          </ScrollReveal>
        </div>
      </section>
    </div>
  );
}

function FAQItem({ question, answer }: { readonly question: string; readonly answer: string }) {
  const [open, setOpen] = useState(false);
  return (
    <motion.div layout className="border-b border-border overflow-hidden">
      <motion.button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between py-6 text-start" whileTap={{ scale: 0.99 }}>
        <span className="text-base font-semibold text-foreground transition-colors hover:text-accent-secondary">{question}</span>
        <motion.div animate={{ rotate: open ? 180 : 0, color: open ? "var(--color-accent-secondary)" : "var(--color-text-muted)" }} transition={{ duration: 0.3, type: "spring", stiffness: 300, damping: 25 }}>
          {open ? <ChevronUp className="h-4 w-4 shrink-0" /> : <ChevronDown className="h-4 w-4 shrink-0" />}
        </motion.div>
      </motion.button>
      <motion.div initial={false} animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }} transition={{ duration: 0.4, type: "spring", stiffness: 300, damping: 30 }} className="overflow-hidden">
        <p className="pb-6 text-sm leading-relaxed text-text-muted">{answer}</p>
      </motion.div>
    </motion.div>
  );
}

function hexToRgb(hex: string): string {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? `${Number.parseInt(result[1], 16)}, ${Number.parseInt(result[2], 16)}, ${Number.parseInt(result[3], 16)}` : "6, 182, 212";
}
