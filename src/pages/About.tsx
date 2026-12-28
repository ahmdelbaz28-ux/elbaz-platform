import { Link } from "react-router";
import { Mail, ArrowLeft, BadgeCheck, GraduationCap } from "lucide-react";
import Seo from "@/components/SEO";
import { OptimizedImage } from "@/components/ui/OptimizedImage";
import { useTranslation } from "@/hooks/useTranslation";
import { openExternal } from "@/lib/external-links";

/**
 * ✅ OWNER BRAND BRIEF (step 4): the /about page — the canonical landing page
 * of the #person entity (the Person JSON-LD "url" points at /about).
 *
 * Identity facts below are byte-identical to the OWNER-APPROVED constants in
 * api/lib/seo-content.ts (PERSON_BIO_AR / PERSON_BIO_EN / OFFICIAL_LINKS /
 * CONTACT_EMAIL / DISPLAY_JOB_TITLE). The server injects the same facts into
 * the RAW HTML of /about (buildAboutStaticContentHtml) so AI crawlers read
 * the identical entity facts; seo-content.test.ts cross-checks BOTH files so
 * they can never drift apart.
 */
const ABOUT_BIO_AR =
  "المهندس أحمد الباز (أحمد إيتاب — AhmedEtap) مهندس تصميم نظم قوى كهربية ومدرّس عملي لبرنامج ETAP — بكالوريوس الهندسة الكهربية من جامعة المنصورة (دفعة 2016)، ويدرس حاليًا تمهيدي الماجستير في تحليل نظم القوى (Pre-Master in Power Analysis)، بخبرة تغطي دورة حياة المشروع الكهربي بالكامل: التنفيذ بالموقع، التصميم، الصيانة الصناعية، وهندسة الشبكات الذكية. يعمل حاليًا مهندس تصميم نظم قوى في Electrical Power Systems Est. (EPSE) — مؤسسة أنظمة الطاقة الكهربية — بالمملكة العربية السعودية، ويشارك في مشاريع كبرى لشبكة الكهرباء السعودية وأرامكو السعودية تشمل أنظمة DMS وADMS وFLISR باستخدام ETAP وzenon وPowerWorld Simulator — داخل شركة متخصصة منذ عام 1989 في الإدارة الذكية للشبكات (Smart Network Management)، وأنظمة المراقبة والتحكم SCADA/HMI، وإدارة الأصول الحرجة في الزمن الحقيقي، والعدادات وقياس جودة الطاقة. قبل الانضمام إلى EPSE: عمل في تأسيسات كهربية وأنظمة ELV بالمستشفيات والبنوك، وتصميم المراكز التجارية (AutoCAD وDIALux والكود المصري)، وصيانة معدات ميناء دمياط، وصيانة كهربية MV/LV للمحولات ولوحات المفاتيح والتوربينات والمحركات (11 ك.ف و6.6 ك.ف وجهد منخفض) في مجمّع السداس للغاز المسيل SEGAS LNG (دمياط للغاز المسيل — DLNG)، أحد مجمّعَي تصدير الغاز المسيل في مصر بطاقة 5 ملايين طن سنويًا — ومن خلال علامة AhmedEtap يقدّم تدريبًا عمليًا بالعربية يركّز على تطبيقات مشاريع ETAP الحقيقية.";

const ABOUT_BIO_EN =
  "Eng. Ahmed Elbaz (AhmedEtap) is a Power Systems Design Engineer and practical ETAP instructor (B.Sc. in Electrical Engineering, Mansoura University, 2016), currently pursuing a Pre-Master in Power Analysis, with full-lifecycle experience spanning site execution, electrical design, industrial maintenance, and smart grid engineering. He currently works at Electrical Power Systems Est. (EPSE) in Saudi Arabia, contributing to major Saudi Electricity Grid and Saudi Aramco projects involving DMS, ADMS, and FLISR systems using ETAP, zenon, and PowerWorld Simulator, within a firm specializing since 1989 in smart network management, SCADA/HMI control and monitoring, real-time critical asset management, and metering. Prior to EPSE, he worked on hospital and bank ELV/electrical installations, commercial mall design (AutoCAD, DIALux, Egyptian Code), port equipment maintenance at Damietta Port, and MV/LV electrical maintenance of transformers, switchgear, turbines, and motors (11 kV, 6.6 kV, and LV) at SEGAS LNG (Damietta LNG / DLNG), one of Egypt's two LNG export complexes (5 Mt/yr capacity). Through AhmedEtap, he delivers hands-on Arabic training focused on real-world ETAP project applications.";

// ✅ OWNER-APPROVED official channels (seo-content.ts OFFICIAL_LINKS — the
// single source of truth; parity-guarded by seo-content.test.ts).
const OFFICIAL_CHANNELS: Array<{ label: string; href: string }> = [
  { label: "YouTube — @AhmedEtap", href: "https://www.youtube.com/@AhmedEtap" },
  { label: "Facebook", href: "https://www.facebook.com/engahmedetap/" },
  { label: "Instagram", href: "https://www.instagram.com/ahmedetap1/" },
  { label: "TikTok", href: "https://www.tiktok.com/@ahmedetap" },
  { label: "Telegram", href: "https://t.me/engahmedetap" },
  // ✅ OWNER DIRECTIVE (2026-12-27): the owner's live personal LinkedIn
  // profile (mirrors api/lib/seo-content.ts OFFICIAL_LINKS.linkedin).
  { label: "LinkedIn", href: "https://www.linkedin.com/in/ahmedetap" },
];

const SPECIALTIES_AR = [
  "تدفق الأحمال (Load Flow)",
  "القصر على الدوائر (Short Circuit)",
  "قوس العطل (Arc Flash)",
  "مكتبة ETAP Library",
  "DIgSILENT PowerFactory",
  "SKM",
  "PVsyst",
  "تصميم اللوحات الكهربية",
];

const QUICK_LINKS: Array<{ to: string; ar: string; en: string }> = [
  { to: "/courses", ar: "جميع الكورسات", en: "All Courses" },
  { to: "/articles", ar: "المقالات الهندسية", en: "Engineering Articles" },
  { to: "/faq", ar: "الأسئلة الشائعة", en: "FAQ" },
  { to: "/verify", ar: "التحقق من الشهادات", en: "Verify a Certificate" },
];

export default function About() {
  const { lang } = useTranslation();
  const isAr = lang === "ar";

  return (
    <>
      {/* Title matches the server-side ROUTE_META["/about"] literal
          byte-for-byte (owner brief step 3; SEO.tsx keeps titles already
          carrying the brand as-is). */}
      <Seo
        title={isAr ? "عن أحمد إيتاب — م. أحمد الباز | مهندس نظم قوى ومدرّس ETAP" : "About — Who is Ahmed Etap?"}
        description={
          isAr
            ? "أحمد إيتاب — م. أحمد الباز: مهندس تصميم نظم قوى كهربية ومدرّس ETAP، بكالوريوس هندسة المنصورة 2016، ومشاريع شبكة السعودية وأرامكو."
            : "Who is Ahmed Etap? Eng. Ahmed Elbaz — Power Systems Design Engineer and practical ETAP instructor. Hands-on Arabic ETAP training with verifiable certificates."
        }
      />

      <div className="min-h-screen bg-background pt-16 text-foreground" dir={isAr ? "rtl" : "ltr"}>
        {/* ─── Hero ─── */}
        <div className="relative overflow-hidden border-b border-border bg-gradient-to-br from-cyan-600/10 to-blue-600/10">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_120%,rgba(6,182,212,0.15),transparent_60%)]" />
          <div className="relative mx-auto max-w-4xl px-4 py-12 sm:px-6 lg:px-8 text-center">
            <OptimizedImage
              src="/instructor-ahmed-elbaz.jpg"
              alt={isAr ? "م. أحمد الباز — أحمد إيتاب" : "Eng. Ahmed Elbaz — Ahmed Etap"}
              width={224}
              height={224}
              loading="eager"
              decoding="async"
              className="mx-auto mb-5 h-28 w-28 rounded-full border border-border object-cover shadow-lg shadow-accent-secondary/20"
            />
            <h1 className="text-3xl font-bold leading-snug md:text-4xl">
              {isAr ? "أحمد إيتاب — م. أحمد الباز" : "Ahmed Etap — Eng. Ahmed Elbaz"}
            </h1>
            <p className="mx-auto mt-3 max-w-2xl text-sm font-semibold text-accent md:text-base">
              Power Systems Design Engineer & Practical ETAP Instructor
            </p>
            <p className="mx-auto mt-2 max-w-2xl text-sm text-text-muted">
              {isAr
                ? "أحمد إيتاب — م. أحمد الباز. تدريب عملي بالعربي على برنامج ETAP وتحليل أنظمة القوى، من مهندس يعمل يوميًا على مشاريع شبكات حقيقية."
                : "Ahmed Etap — Eng. Ahmed Elbaz. Hands-on Arabic ETAP training, delivered by an engineer who works on real grid projects every day."}
            </p>
            <a
              href="mailto:ahmedetap@ahmedelbaz.qzz.io"
              className="mt-5 inline-flex items-center gap-2 rounded-xl border border-border bg-primary px-4 py-2 text-sm font-medium transition-colors hover:border-accent hover:text-accent"
            >
              <Mail className="h-4 w-4" />
              ahmedetap@ahmedelbaz.qzz.io
            </a>
          </div>
        </div>

        <div className="mx-auto max-w-4xl px-4 py-10 sm:px-6 lg:px-8">
          {/* ─── Bio ─── */}
          <section aria-label={isAr ? "نبذة تعريفية" : "Biography"}>
            <h2 className="mb-4 flex items-center gap-2 text-xl font-bold">
              <GraduationCap className="h-5 w-5 text-accent" />
              {isAr ? "نبذة عن م. أحمد الباز" : "About Eng. Ahmed Elbaz"}
            </h2>
            <p className="text-[15px] leading-loose text-text-secondary">
              {isAr ? ABOUT_BIO_AR : ABOUT_BIO_EN}
            </p>
          </section>

          {/* ─── Specialties ─── */}
          <section className="mt-10" aria-label={isAr ? "التخصصات" : "Specialties"}>
            <h2 className="mb-4 flex items-center gap-2 text-xl font-bold">
              <BadgeCheck className="h-5 w-5 text-accent" />
              {isAr ? "ماذا تتعلم هنا؟" : "What you learn here"}
            </h2>
            <div className="flex flex-wrap gap-2">
              {SPECIALTIES_AR.map((s) => (
                <span
                  key={s}
                  className="rounded-lg border border-border bg-primary px-3 py-1.5 text-[13px] font-medium text-text-secondary transition-all hover:border-accent hover:text-foreground"
                >
                  {s}
                </span>
              ))}
            </div>
          </section>

          {/* ─── Official channels ─── */}
          <section className="mt-10" aria-label={isAr ? "القنوات الرسمية" : "Official channels"}>
            <h2 className="mb-4 text-xl font-bold">
              {isAr ? "القنوات الرسمية — أحمد إيتاب" : "Official channels — Ahmed Etap"}
            </h2>
            <ul className="grid gap-2 sm:grid-cols-2">
              {OFFICIAL_CHANNELS.map((c) => (
                <li key={c.href}>
                  <a
                    href={c.href}
                    target="_blank"
                    rel="me noopener noreferrer"
                    onClick={(e) => openExternal(e, c.href)}
                    className="flex items-center justify-between rounded-xl border border-border bg-primary px-4 py-2.5 text-[13px] font-medium text-text-secondary transition-colors hover:border-accent hover:text-accent"
                  >
                    <span>{c.label}</span>
                    <ArrowLeft className="h-3.5 w-3.5 rtl:rotate-180" />
                  </a>
                </li>
              ))}
            </ul>
          </section>

          {/* ─── Quick links ─── */}
          <section className="mt-10" aria-label={isAr ? "روابط سريعة" : "Quick links"}>
            <h2 className="mb-4 text-xl font-bold">
              {isAr ? "ابدأ من هنا" : "Start here"}
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {QUICK_LINKS.map((l) => (
                <Link
                  key={l.to}
                  to={l.to}
                  className="flex items-center justify-between rounded-xl border border-border bg-primary px-4 py-3 text-sm font-semibold transition-all hover:border-accent hover:shadow-[0_0_16px_rgba(6,182,212,0.12)]"
                >
                  <span>{isAr ? l.ar : l.en}</span>
                  <ArrowLeft className="h-4 w-4 text-accent rtl:rotate-180" />
                </Link>
              ))}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
