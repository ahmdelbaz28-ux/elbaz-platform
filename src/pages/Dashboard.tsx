import { motion } from "framer-motion";
import {
  ArrowRight,
  Award,
  BookOpen,
  CheckCircle2,
  Clock,
  ExternalLink,
  GraduationCap,
  TrendingUp,
  Zap,
} from "lucide-react";
import { useEffect } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/hooks/useTranslation";
import { formatNumber, formatDate } from "@/lib/format";
import { trpc } from "@/providers/trpc";

function DashboardStatCards({ lang, t, enrolledCoursesCount, watchTimeLabel, certificatesCount, totalSpent }: {
  readonly lang: "ar" | "en";
  readonly t: (key: string) => string;
  readonly enrolledCoursesCount: number;
  readonly watchTimeLabel: string;
  readonly certificatesCount: number;
  readonly totalSpent: number;
}) {
  return (
    <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {[
        // ✅ UX FIX (pre-launch audit): stat cards had cursor-pointer + hover
        // motion but were not clickable (false affordance). Now each card
        // navigates to the section it summarizes.
        { icon: <GraduationCap className="h-5 w-5" />, label: lang === "en" ? "Enrolled Courses" : "الكورسات المسجل بها", value: enrolledCoursesCount, to: "/dashboard#my-courses" },
        { icon: <Clock className="h-5 w-5" />, label: lang === "en" ? "Total Watch Time" : "إجمالي وقت المشاهدة", value: watchTimeLabel, to: "/journey" },
        { icon: <Award className="h-5 w-5" />, label: t("myCertificates"), value: certificatesCount, to: "/dashboard#certificates" },
        { icon: <TrendingUp className="h-5 w-5" />, label: lang === "en" ? "Total Spent" : "إجمالي المدفوع", value: `${formatNumber(totalSpent)} ${lang === "ar" ? "ج.م" : "EGP"}`, to: "/dashboard#payments" },
      ].map((stat, i) => (
        <motion.div key={stat.label} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.1, type: "spring", stiffness: 200, damping: 20 }} whileHover={{ y: -4, scale: 1.02, boxShadow: "0 8px 30px rgba(6,182,212,0.12)" }} whileTap={{ scale: 0.98 }}>
          <Link to={stat.to} className="block rounded-xl border border-border bg-primary p-5 cursor-pointer">
            <motion.div whileHover={{ rotate: [0, -8, 8, -4, 4, 0], scale: 1.1 }} transition={{ duration: 0.4 }} className="text-accent-secondary">
              {stat.icon}
            </motion.div>
            <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mt-2 text-2xl font-bold text-foreground">{stat.value}</motion.p>
            <p className="mt-1 text-xs text-text-muted">{stat.label}</p>
          </Link>
        </motion.div>
      ))}
    </div>
  );
}

function DashboardQuickLinks({ lang, t }: { readonly lang: "ar" | "en"; readonly t: (key: string) => string }) {
  return (
    <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
      {[
        // ✅ UX FIX (pre-launch audit): the "Certificates" card linked to
        // /courses — a dead end (no certificates there). It now anchors to
        // the certificates panel on this same dashboard.
        { to: "/courses", icon: <GraduationCap className="h-6 w-6" />, title: t("exploreCourses"), desc: lang === "en" ? "Browse the catalog" : "تصفح القائمة" },
        { to: "/support", icon: <Zap className="h-6 w-6" />, title: t("support"), desc: lang === "en" ? "Get help" : "احصل على مساعدة" },
        { to: "/dashboard#certificates", icon: <Award className="h-6 w-6" />, title: t("certificates"), desc: lang === "en" ? "View your achievements" : "عرض إنجازاتك" },
      ].map((item, i) => (
        <motion.div key={item.title} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.5 + i * 0.1, type: "spring", stiffness: 200 }} whileHover={{ y: -4, scale: 1.02, borderColor: "rgba(6,182,212,0.4)" }} whileTap={{ scale: 0.98 }}>
          <Link to={item.to} className="flex items-center gap-3 rounded-xl border border-border bg-primary p-5 transition-colors hover:border-accent-secondary">
            <motion.div whileHover={{ rotate: [0, -15, 15, -8, 8, 0], scale: 1.15 }} transition={{ duration: 0.4 }} className="text-accent-secondary">{item.icon}</motion.div>
            <div>
              <p className="font-medium text-foreground">{item.title}</p>
              <p className="text-xs text-text-muted">{item.desc}</p>
            </div>
          </Link>
        </motion.div>
      ))}
    </div>
  );
}

export default function Dashboard() {
  const { user, isAuthenticated, isLoading } = useAuth();
  const { t, lang } = useTranslation();
  const navigate = useNavigate();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) navigate("/login"); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
  }, [isLoading, isAuthenticated, navigate]);

  const { data: myCertificates } = trpc.certificate.myCertificates.useQuery(undefined, { enabled: isAuthenticated });
  const { data: payments } = trpc.payment.history.useQuery(undefined, { enabled: isAuthenticated });
  const { data: watchTime } = trpc.course.myWatchTime.useQuery(undefined, { enabled: isAuthenticated });
  const { data: myEnrollments } = trpc.course.enrollments.useQuery(undefined, { enabled: isAuthenticated });

  const enrolledCoursesCount = myEnrollments?.length || 0;
  const certificatesCount = myCertificates?.length || 0;
  // ✅ FIX (pre-launch audit): "Total Spent" previously summed EVERY payment
  // row — failed, pending and refunded purchases included — inflating the
  // number students see. journey-router already filters completed; align it.
  const totalSpent = Array.isArray(payments)
    ? payments.filter((p) => p.status === "completed").reduce((sum, p) => sum + (Number.parseFloat(String(p.amount)) || 0), 0)
    : 0;

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-border border-t-accent-secondary" />
      </div>
    );
  }

  if (!isAuthenticated) return null;

  return (
    <div className="min-h-screen bg-background pt-[calc(6rem+env(safe-area-inset-top,0px))]">
      <div className="mx-auto max-w-7xl px-4 pb-20 lg:px-6">
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-foreground">{t("myDashboard")}</h1>
          <p className="mt-1 text-sm text-text-muted">{lang === "en" ? "Welcome back," : "مرحباً بعودتك،"} {user?.name || user?.username}</p>
        </div>

        <DashboardStatCards lang={lang} t={t} enrolledCoursesCount={enrolledCoursesCount} watchTimeLabel={watchTime?.formatted || "0m"} certificatesCount={certificatesCount} totalSpent={totalSpent} />

        <div className="mb-8" id="my-courses">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-lg font-semibold text-foreground">{t("myCourses")}</h2>
            <BookOpen className="h-5 w-5 text-accent-secondary" />
          </div>

          {myEnrollments && myEnrollments.length > 0 ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {myEnrollments.map((enrollment, idx) => {
                const progress = Number.parseFloat(enrollment.progress || "0");
                const isComplete = progress >= 100;
                const courseSlug = enrollment.course?.slug || enrollment.courseId;
                const knownCourseTitle = lang === "ar" ? enrollment.course?.titleAr : enrollment.course?.titleEn;
                const unknownCourseTitle = lang === "en" ? "Unknown Course" : "كورس غير معروف";
                const courseTitle = enrollment.course ? knownCourseTitle : unknownCourseTitle;

                return (
                  <motion.div key={enrollment.id} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: idx * 0.08, type: "spring", stiffness: 200, damping: 20 }}>
                    {/* content-visibility render-skip past the 7th course card:
                        first screenful paints fully; the stagger animation only
                        plays near the fold anyway (delay = idx * 0.08s). */}
                    <Link to={`/courses/${courseSlug}`} className={`group block rounded-xl border border-border bg-primary p-5 transition-all hover:border-accent-secondary/40 hover:shadow-[0_8px_24px_rgba(6,182,212,0.08)]${idx >= 6 ? " cv-auto-md" : ""}`}>
                      <div className="mb-3 flex items-start justify-between gap-2">
                        <h3 className="line-clamp-2 text-sm font-semibold text-foreground group-hover:text-accent-secondary transition-colors">{courseTitle}</h3>
                        {isComplete ? (
                          <motion.span animate={{ scale: [1, 1.05, 1] }} transition={{ duration: 2, repeat: Infinity }} className="shrink-0 flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-500">
                            <CheckCircle2 className="h-3 w-3" />
                            {t("completed")}
                          </motion.span>
                        ) : (
                          <span className="shrink-0 flex items-center gap-1 rounded-full bg-accent-secondary/10 px-2 py-0.5 text-[10px] font-medium text-accent-secondary">{t("inProgress")}</span>
                        )}
                      </div>

                      <div className="mb-2">
                        <div className="mb-1 flex items-center justify-between text-xs">
                          <span className="text-text-muted">{t("progress")}</span>
                          <span className={`font-medium ${isComplete ? "text-emerald-500" : "text-accent-secondary"}`}>{Math.min(progress, 100)}%</span>
                        </div>
                        <div className="relative h-2 overflow-hidden rounded-full bg-border">
                          <motion.div initial={{ width: 0 }} animate={{ width: `${Math.min(progress, 100)}%` }} transition={{ duration: 1, delay: idx * 0.1, type: "spring", stiffness: 100 }} className="absolute inset-y-0 start-0 rounded-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80" />
                          <motion.div animate={{ x: ["100%", "-100%"] }} transition={{ duration: 1.5, repeat: Infinity, ease: "linear" }} className="absolute inset-y-0 w-8 bg-gradient-to-r from-transparent via-white/20 to-transparent" />
                        </div>
                      </div>

                      <div className="mt-3 flex items-center justify-between">
                        <span className="text-[10px] text-text-muted">
                          {enrollment.lastAccessedAt ? `${t("lastAccessed")}: ${formatDate(enrollment.lastAccessedAt, lang)}` : ""}
                        </span>
                        {isComplete ? (
                          <Link to={`/courses/${courseSlug}`} className="flex items-center gap-1 rounded-md bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-500 transition-colors hover:bg-amber-500/20">
                            <Award className="h-3 w-3" />
                            {lang === "en" ? "Get Certificate" : "احصل على الشهادة"}
                          </Link>
                        ) : (
                          <motion.span animate={{ x: [0, 4, 0] }} transition={{ duration: 1.5, repeat: Infinity }} className="flex items-center gap-1 text-xs font-medium text-accent-secondary opacity-0 group-hover:opacity-100">
                            {t("continueCourse")}
                            <ArrowRight className="h-3 w-3" />
                          </motion.span>
                        )}
                      </div>
                    </Link>
                  </motion.div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-primary py-16">
              <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-accent-secondary/8">
                <BookOpen className="h-8 w-8 text-border" />
              </div>
              <p className="mt-4 text-base font-medium text-text-muted">{t("noEnrolledCourses")}</p>
              <p className="mt-1 text-sm text-text-muted">{t("noEnrolledCoursesDesc")}</p>
              <Link to="/courses" className="glow-btn mt-6 inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-accent-secondary to-accent-secondary/80 px-5 py-2.5 text-sm font-semibold text-background">
                <GraduationCap className="h-4 w-4" />
                {t("exploreCourses")}
              </Link>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
          <motion.div id="certificates" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.3, type: "spring", stiffness: 150 }} className="min-w-0 overflow-hidden rounded-xl border border-border bg-primary p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-foreground">{t("myCertificates")}</h2>
              <motion.div whileHover={{ rotate: [0, -10, 10, 0], scale: 1.1 }} transition={{ duration: 0.3 }} className="text-accent-secondary">
                <Award className="h-5 w-5" />
              </motion.div>
            </div>
            {myCertificates && myCertificates.length > 0 ? (
              <div className="space-y-3">
                {myCertificates.map((cert) => {
                  const innerGradeColor = cert.grade?.toLowerCase() === "merit" ? "bg-indigo-500/15 text-indigo-400" : "bg-emerald-500/15 text-emerald-500";
                  const gradeColor = cert.grade?.toLowerCase() === "distinction" ? "bg-amber-500/15 text-amber-500" : innerGradeColor;
                  return (
                    <motion.div key={cert.id} whileHover={{ x: 4, borderColor: "rgba(6,182,212,0.35)" }} whileTap={{ scale: 0.99 }}>
                      <Link to={`/certificate/${cert.certificateNumber}`} className="group flex min-w-0 items-center gap-3 rounded-lg bg-background p-3 transition-all hover:border-accent-secondary/40 hover:bg-secondary">
                        <motion.div whileHover={{ rotate: 360, scale: 1.1 }} transition={{ duration: 0.5 }} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent-secondary/10">
                          <Award className="h-5 w-5 text-accent-secondary" />
                        </motion.div>
                        <div className="flex-1 min-w-0">
                          <p className="truncate text-sm font-medium text-foreground group-hover:text-accent-secondary transition-colors">{cert.courseName}</p>
                          <div className="flex items-center gap-2">
                            <p className="truncate text-xs text-text-muted">{cert.certificateNumber}</p>
                            {cert.grade && <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${gradeColor}`}>{cert.grade}</span>}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <motion.span animate={{ opacity: [0.6, 1, 0.6] }} transition={{ duration: 2, repeat: Infinity }} className="rounded bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-500">
                            {t("verified")}
                          </motion.span>
                          <ExternalLink className="h-3.5 w-3.5 text-text-muted opacity-0 transition-opacity group-hover:opacity-100" />
                        </div>
                      </Link>
                    </motion.div>
                  );
                })}
              </div>
            ) : (
              <div className="py-8 text-center">
                <motion.div animate={{ opacity: [0.3, 0.6, 0.3] }} transition={{ duration: 2, repeat: Infinity }}>
                  <Award className="mx-auto h-10 w-10 text-border" />
                </motion.div>
                <p className="mt-3 text-sm text-text-muted">{t("noCertificates")}</p>
                <p className="mt-1 text-xs text-text-muted">{t("completeCourse")}</p>
              </div>
            )}
          </motion.div>

          <motion.div id="payments" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.4, type: "spring", stiffness: 150 }} className="rounded-xl border border-border bg-primary p-6">
            <div className="mb-4 flex items-center justify-between">
              {/* ✅ UX FIX: this panel renders PAYMENTS, not enrollments — label now matches content. */}
              <h2 className="text-lg font-semibold text-foreground">{lang === "en" ? "Recent Payments" : "المدفوعات الأخيرة"}</h2>
              <motion.div animate={{ opacity: [0.5, 1, 0.5] }} transition={{ duration: 1.5, repeat: Infinity }}>
                <Zap className="h-5 w-5 text-accent-secondary" />
              </motion.div>
            </div>
            {payments && payments.length > 0 ? (
              <div className="space-y-3">
                {payments.slice(0, 5).map((p, idx) => (
                  <motion.div key={p.id} initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: idx * 0.05 }} whileHover={{ x: 4 }} className="flex items-center justify-between rounded-lg bg-background p-3 cursor-pointer">
                    <div>
                      <p className="text-sm font-medium text-foreground">{lang === "en" ? "Course Purchase" : "شراء كورس"}</p>
                      <p className="text-xs text-text-muted">{p.paymentMethod} — {p.createdAt ? formatDate(p.createdAt, lang) : "—"}</p>
                    </div>
                    <motion.span whileHover={{ scale: 1.05 }} className="text-sm font-semibold text-accent-secondary">{p.amount} {p.currency}</motion.span>
                  </motion.div>
                ))}
              </div>
            ) : (
              <div className="py-8 text-center">
                <GraduationCap className="mx-auto h-10 w-10 text-border" />
                <p className="mt-3 text-sm text-text-muted">{lang === "en" ? "No payments yet" : "لا توجد مدفوعات بعد"}</p>
              </div>
            )}
          </motion.div>
        </div>

        <DashboardQuickLinks lang={lang} t={t} />
      </div>
    </div>
  );
}
