import { AnimatePresence, motion } from "framer-motion";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/hooks/useTranslation";
import { formatDate, formatDateTime } from "@/lib/format";
import { trpc } from "@/providers/trpc";
import "@/elite-animations.css";
import {ArrowUpRight, Bell, BellRing, BookOpen, Bot, 
  CalendarDays, CheckCircle, ChevronDown,ChevronLeft, ChevronRight, ChevronUp, DollarSign, Download,ExternalLink, Eye, FileText, 
  FolderTree, GraduationCap, Headphones, HelpCircle, Hourglass, ImageOff,
  LayoutDashboard, ListChecks, ListVideo,Loader2, 
  LogOut, MailPlus,Megaphone, Menu, MessageSquareText, Newspaper, Palette, Pencil, Phone, PlayCircle, 
  Plus, Quote,RefreshCw, RotateCcw, Save, Shield, ShieldCheck, Star,Tag, ThumbsDown, ThumbsUp, Trash2, TrendingUp, 
  UserCheck, UserMinus, UserPlus, Users, UserX, X, 
  Zap, 
} from "lucide-react";
import { toast } from "sonner";
import AdminNotificationPanel from "@/components/AdminNotificationPanel";
import { AiProvidersPanel } from "@/components/admin/AiProvidersPanel";
import { YoutubeIcon } from "@/components/BrandIcons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { playApprovalChime, requestDeviceNotificationPermission } from "@/lib/approval-chime";
import { bilingual } from "@/lib/i18n";
import { buildYouTubeThumbnailUrl, extractYouTubeId } from "@/lib/youtube-url";

interface SettingItem { id?: string; key: string; value: string; section: string; type?: string; }
interface ThemeItem { id: string; slug?: string; name: string; primaryColor: string; secondaryColor: string; accentColor: string; bgColor: string; textColor: string; cardBgColor: string; borderColor: string; isActive: boolean; createdAt: string; }

/** Rows of the channel's YouTube playlist for the lesson-import dialog.
 *  OWNER RULE: this list mirrors YouTube exactly — only videos that really
 *  exist there (server drops placeholders + verifies via oEmbed) and ONLY
 *  their exact YouTube titles; picking a row fills BOTH the link and the
 *  verbatim title, so a hand-invented name can never reach a lesson. */
function PlaylistImportList({ isRTL, onPick }: { readonly isRTL: boolean; readonly onPick: (picked: { watchUrl: string; title: string }) => void }) {
  const { data, isLoading, isError } = trpc.admin.youtubePlaylistVideos.useQuery(undefined, {
    staleTime: 10 * 60 * 1000,
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-text-muted">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span className="text-sm">{isRTL ? "جاري جلب البلايليست..." : "Fetching the playlist..."}</span>
      </div>
    );
  }

  if (isError || data?.error) {
    return (
      <p className="py-10 text-center text-sm text-destructive">
        {isRTL ? "تعذّر جلب البلايليست — جرّب تاني بعد شوية" : "Couldn't fetch the playlist — try again shortly"}
      </p>
    );
  }

  const items = data?.items ?? [];
  if (items.length === 0) {
    return (
      <p className="py-10 text-center text-sm text-text-muted">
        {isRTL ? "البلايليست فاضية أو مش متاحة حالياً" : "The playlist is empty or currently unavailable"}
      </p>
    );
  }

  return (
    <div className="space-y-2">
      {data?.verified === false && (
        <p className="rounded-lg border border-amber-500/30 bg-[rgba(245,158,11,0.08)] px-3 py-2 text-[11px] leading-relaxed text-amber-400">
          {isRTL
            ? "تعذّر التحقق النهائي من يوتيوب الآن (شبكة) — القائمة من مصادر يوتيوب مباشرة وبدون الفيديوهات غير المتاحة، بس مش مؤكّدة 100%"
            : "Live YouTube verification unavailable right now — list comes straight from YouTube sources without unavailable videos, but is not 100% confirmed"}
        </p>
      )}
      <div className="max-h-[46vh] space-y-1.5 overflow-y-auto pr-1">
        {items.map((item: { videoId: string; title: string; watchUrl: string; thumbnailUrl: string }) => (
          <button
            key={item.videoId}
            type="button"
            dir={isRTL ? "rtl" : "ltr"}
            onClick={() => onPick({ watchUrl: item.watchUrl, title: item.title })}
            className="flex w-full items-center gap-3 rounded-lg border border-border bg-background p-2 text-start transition-colors hover:bg-[rgba(6,182,212,0.06)]"
          >
            <img
              src={item.thumbnailUrl}
              alt=""
              loading="lazy"
              className="h-11 w-20 shrink-0 rounded-md object-cover"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = "hidden"; }}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-foreground">{item.title}</span>
              <span dir="ltr" className="block truncate font-mono text-[10px] text-text-muted">{item.videoId}</span>
            </span>
            <span className="shrink-0 rounded-md bg-[rgba(6,182,212,0.12)] px-2 py-1 text-[10px] font-bold text-[#22d3ee]">
              {isRTL ? "اختيار" : "Pick"}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
interface PromoItem { id: string; code: string; discount: number; type: "percentage" | "fixed"; maxUses: number; usedCount: number; status: "scheduled" | "active" | "expired" | "used_up" | "inactive"; isActive?: boolean; validFrom: string; validUntil: string; createdAt: string; }
interface PromotionItem { id: string; titleEn: string; titleAr: string; subtitleEn?: string | null; subtitleAr?: string | null; discountText?: string | null; ctaTextEn?: string | null; ctaTextAr?: string | null; ctaUrl?: string | null; startsAt: string | Date; endsAt: string | Date; bgGradientFrom?: string | null; bgGradientTo?: string | null; textColor?: string | null; position: "top" | "hero_above" | "hero_below" | "floating"; showCountdown: boolean; isActive: boolean; createdAt: string | Date; }
interface CourseItem { id: number; slug: string; titleEn: string; titleAr: string; descriptionEn: string | null; descriptionAr: string | null; shortDescEn?: string | null; shortDescAr?: string | null; thumbnailUrl: string | null; price: number; currency: string; isFeatured: boolean; isPublished: boolean; level: string; category: number | null; studentCount: number; createdAt: Date; updatedAt: Date; }
interface LessonItem { id: number; courseId: number; titleEn: string; titleAr: string; descriptionEn: string | null; descriptionAr: string | null; videoUrl: string | null; durationMinutes: number | null; sortOrder: number; isFree: boolean; isPublished: boolean; }
interface CategoryItem { id: number; slug: string; nameEn: string; nameAr: string; icon?: string; sortOrder?: number; }
interface ArticleRow { id: number; slug: string; titleAr: string; titleEn: string; excerptAr: string | null; excerptEn: string | null; contentAr: string; contentEn: string | null; coverImage: string | null; category: string; tags: string | null; authorName: string | null; isPublished: boolean; viewCount: number; readMinutes: number; sortOrder: number; publishedAt: Date | string | null; createdAt: Date; updatedAt: Date; }
const emptyArticleForm = { id: 0, slug: "", titleAr: "", titleEn: "", excerptAr: "", excerptEn: "", contentAr: "", contentEn: "", coverImage: "", category: "كهرباء القوى", tags: "", isPublished: false };

function toDateInputValue(raw: string | Date | null | undefined): string {
  if (!raw) return "";
  const d = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  return "";
}

function slugifyThemeName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .split("-")
    .filter(Boolean)
    .join("-");
  return slug || `theme-${Date.now().toString(36)}`;
}

const CMS_SECTIONS: Record<string, { labelEn: string; labelAr: string; keys: string[] }> = {
  hero: { labelEn: "Hero Section", labelAr: "قسم البطل", keys: ["titleEn", "titleAr", "subtitleEn", "subtitleAr", "ctaTextEn", "ctaTextAr", "backgroundImage"] },
  features: { labelEn: "Features Section", labelAr: "قسم المميزات", keys: ["feature1TitleEn", "feature1DescEn", "feature1Icon", "feature2TitleEn", "feature2DescEn", "feature2Icon", "feature3TitleEn", "feature3DescEn", "feature3Icon", "feature4TitleEn", "feature4DescEn", "feature4Icon"] },
  instructor: { labelEn: "Instructor Section", labelAr: "قسم المدرب", keys: ["name", "title", "bioEn", "bioAr", "avatarUrl"] },
  footer: { labelEn: "Footer", labelAr: "التذييل", keys: ["copyrightText", "facebookUrl", "instagramUrl", "youtubeUrl", "linkedinUrl"] },
  cta: { labelEn: "CTA Section", labelAr: "قسم الدعوة للإجراء", keys: ["titleEn", "titleAr", "subtitleEn", "subtitleAr"] },
};

function inferSettingType(key: string): "text" | "textarea" | "color" | "url" {
  const lk = key.toLowerCase();
  if (lk.includes("color")) return "color";
  if (lk.includes("url") || lk.includes("image") || lk.includes("avatar") || lk.includes("link")) return "url";
  if (lk.includes("bio") || lk.includes("desc") || lk.includes("subtitle")) return "textarea";
  return "text";
}

const SIDEBAR_ITEMS = [
  { id: "dashboard", icon: LayoutDashboard, labelEn: "Dashboard", labelAr: "لوحة التحكم" },
  { id: "users", icon: Users, labelEn: "Users", labelAr: "المستخدمين" },
  { id: "courses", icon: BookOpen, labelEn: "Courses", labelAr: "الكورسات" },
  { id: "articles", icon: Newspaper, labelEn: "Articles", labelAr: "المقالات" },
  { id: "faq", icon: HelpCircle, labelEn: "FAQ", labelAr: "الأسئلة الشائعة" },
  { id: "moderation", icon: Eye, labelEn: "Moderation", labelAr: "الإشراف" },
  { id: "tickets", icon: Headphones, labelEn: "Tickets", labelAr: "التذاكر" },
  { id: "payments", icon: DollarSign, labelEn: "Payments", labelAr: "المدفوعات" },
  { id: "ai", icon: Bot, labelEn: "AI Models", labelAr: "النماذج الذكية" },
  { id: "chatbot", icon: MessageSquareText, labelEn: "Chatbot", labelAr: "تقييمات الشات بوت" },
  { id: "contact", icon: Phone, labelEn: "Contact", labelAr: "التواصل" },
  { id: "cms", icon: FileText, labelEn: "CMS", labelAr: "المحتوى" },
  { id: "themes", icon: Palette, labelEn: "Themes", labelAr: "الثيمات" },
  { id: "promos", icon: Tag, labelEn: "Promo Codes", labelAr: "أكواد الخصم" },
  { id: "promotions", icon: Megaphone, labelEn: "Promotions", labelAr: "العروض" },
  { id: "testimonials", icon: Quote, labelEn: "Testimonials", labelAr: "آراء الطلاب" },
  { id: "notifications", icon: Bell, labelEn: "Notifications", labelAr: "الإشعارات" },
  { id: "audit", icon: ShieldCheck, labelEn: "Audit Log", labelAr: "سجل العمليات" },
];

/** ✅ URL-SYNCED TABS (owner report 2026-12-01): the valid /admin/:tabId
 *  slugs — the single source of truth for tab routing (unknown slugs render
 *  the dashboard instead of a broken tab).
 *  ✅ S7776 (Sonar): membership lookups only — a Set with .has() is the
 *  right structure (and silences the scanner's array-includes finding). */
const ADMIN_TAB_IDS: ReadonlySet<string> = new Set(SIDEBAR_ITEMS.map((i) => i.id));

// ─── ✅ S3358/S4624 (Sonar): flat message builders — the approval-gate and
// ─── batch-decision toasts carried nested ternaries + nested template
// ─── literals; each is now a single-purpose function with if/else only.
function approvalGateToastText(enabled: boolean, isRTL: boolean): string {
  if (enabled) {
    return isRTL
      ? "بوابة الموافقة مفعّلة — أي تسجيل جديد ينتظر موافقتك قبل الدخول"
      : "Approval gate ON — every new registration now waits for your approval";
  }
  return isRTL
    ? "بوابة الموافقة معطّلة — التسجيلات الجديدة تدخل مباشرة (المرفوضون يظلون ممنوعين)"
    : "Approval gate OFF — new registrations enter directly (rejected accounts stay blocked)";
}

function bulkApproveToastText(isRTL: boolean, decided: number, skipped: number): string {
  if (decided <= 0) {
    return isRTL
      ? "لم يُقبل أي حساب — الحسابات المحددة لم تعد في انتظار الموافقة"
      : "Nothing approved — the selected accounts are no longer pending";
  }
  if (isRTL) {
    let msg = `تم قبول ${decided} حساب دفعة واحدة — وصلهم إشعار القبول ويمكنهم الدخول الآن`;
    if (skipped > 0) {
      msg += ` (تم تجاهل ${skipped} حساب لم يعد في انتظار الموافقة)`;
    }
    return msg;
  }
  let msg = `Approved ${decided} accounts in one batch — acceptance notifications sent`;
  if (skipped > 0) {
    msg += ` (${skipped} skipped: no longer pending)`;
  }
  return msg;
}

function bulkRejectToastText(isRTL: boolean, decided: number, skipped: number): string {
  if (decided <= 0) {
    return isRTL
      ? "لم يُرفض أي حساب — الحسابات المحددة محمية أو منتهية مسبقًا"
      : "Nothing rejected — the selected accounts are protected or already decided";
  }
  if (isRTL) {
    let msg = `تم رفض ${decided} حساب دفعة واحدة — تم منعهم من الدخول وإيقاف أي جلسة نشطة`;
    if (skipped > 0) {
      msg += ` (تم تجاهل ${skipped} حساب محمي أو منتهي)`;
    }
    return msg;
  }
  let msg = `Rejected ${decided} accounts in one batch — blocked with sessions revoked`;
  if (skipped > 0) {
    msg += ` (${skipped} skipped: protected/already decided)`;
  }
  return msg;
}

function approvalGateStateText(enabled: boolean, isRTL: boolean): string {
  if (enabled) {
    return isRTL ? "بوابة الموافقة: مفعّلة" : "Approval gate: ON";
  }
  return isRTL ? "بوابة الموافقة: معطّلة" : "Approval gate: OFF";
}

function approvalGateHintText(enabled: boolean, isRTL: boolean): string {
  if (enabled) {
    return isRTL ? "كل تسجيل جديد ينتظر موافقتك" : "new registrations wait for you";
  }
  return isRTL ? "التسجيلات تدخل مباشرة" : "registrations enter directly";
}

/** Radix Checkbox tri-state for the approvals select-all — flat, no nesting. */
function selectAllCheckboxState(allSelected: boolean, selectedCount: number): boolean | "indeterminate" {
  if (allSelected) return true;
  if (selectedCount > 0) return "indeterminate";
  return false;
}

// Sidebar sections — grouped nav so the entries don't read as one flat wall.
const SIDEBAR_GROUPS: { labelAr: string; labelEn: string; ids: string[] }[] = [
  { labelAr: "عام", labelEn: "Overview", ids: ["dashboard"] },
  { labelAr: "الإدارة", labelEn: "Management", ids: ["users", "courses", "articles", "faq", "tickets", "payments"] },
  { labelAr: "المنصة", labelEn: "Platform", ids: ["ai", "chatbot", "contact", "cms", "themes"] },
  { labelAr: "التسويق", labelEn: "Marketing", ids: ["promos", "promotions", "testimonials", "notifications"] },
  { labelAr: "الأمن والرقابة", labelEn: "Safety & Oversight", ids: ["moderation", "audit"] },
];

// Avatar colour cycle for the dashboard's newest-users list.
const AVATAR_COLORS = ["#06b6d4", "#10b981", "#f59e0b", "#8b5cf6", "#f43f5e", "#38bdf8"];

export default function Admin() { // NOSONAR — admin dashboard with many CMS/CMS-settings panels, user management, and conditional rendering; extraction would require prop-drilling 15+ hooks
  const { isAuthenticated, isAdmin, isLoading } = useAuth();
  const { t, lang } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  // ✅ ROOT FIX (owner report 2026-12-01, "مش بعرف أرجع للقايمة السابقة"):
  // the tabs were pure React state — the URL NEVER changed, so the browser
  // history had no entry per tab and the phone's back button exited the site
  // entirely. activeTab is now DERIVED from /admin/<tabId>: every tab switch
  // pushes a history entry (sidebar click / quick action / deep link), the
  // phone back button walks back through tabs and out to the previous page,
  // and any tab is deep-linkable (/admin/users, /admin/payments…).
  // The in-content back arrow complements it with a one-tap "previous screen".
  const urlTab = /^(?:\/admin\/([a-z-]+))?/i.exec(location.pathname)?.[1] ?? null;
  const activeTab = ADMIN_TAB_IDS.has(urlTab ?? "") ? (urlTab as string) : "dashboard";

  // Single navigation helper — every tab switch goes through the URL.
  const goToTab = useCallback((id: string) => {
    if (!ADMIN_TAB_IDS.has(id) || id === activeTab) return;
    navigate(`/admin/${id}`); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
  }, [navigate, activeTab]);

  // Back arrow: use the browser's history when this SPA actually has one
  // (react-router stamps `idx` into history.state); when /admin was the
  // landing entry (idx 0 — nothing to go back to) land on the dashboard tab
  // instead of exiting the site.
  const goBack = useCallback(() => {
    const idx = (window.history.state && typeof window.history.state.idx === "number") ? window.history.state.idx : 0;
    if (idx > 0) navigate(-1); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
    else navigate("/admin/dashboard", { replace: true }); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
  }, [navigate]);

  // ✅ NOTIFICATION DEEP-LINK TARGET (owner directive, 2026-12-01): the
  // join-request notification lands on /admin/users?approvals=1 — the users
  // tab opens AND the accept/reject queue auto-scrolls into view with a
  // short highlight, so ONE tap from the notification ends exactly at the
  // decision screen (no hunting through the users table).
  const wantsApprovalFocus =
    activeTab === "users" &&
    new URLSearchParams(location.search).get("approvals") === "1";
  const [approvalsHighlight, setApprovalsHighlight] = useState(false);
  useEffect(() => {
    if (!wantsApprovalFocus) {
      // Deferred reset (react-hooks set-state-in-effect): the synchronous
      // reset cascaded a render; one macrotask later the outcome is identical
      // (the highlight is never rendered outside the approvals-focus path).
      const resetTimer = window.setTimeout(() => setApprovalsHighlight(false), 0);
      return () => window.clearTimeout(resetTimer);
    }
    let cancelled = false;
    let highlightTimer: number | undefined;
    const tryScroll = (attempt: number) => {
      if (cancelled) return;
      const card = document.querySelector<HTMLElement>('[data-testid="approvals-card"]');
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "start" });
        setApprovalsHighlight(true);
        highlightTimer = window.setTimeout(() => {
          if (!cancelled) setApprovalsHighlight(false);
        }, 2600);
      } else if (attempt < 8) {
        // The queue renders after the first paint — retry until it exists.
        window.setTimeout(() => tryScroll(attempt + 1), 250);
      }
    };
    const startTimer = window.setTimeout(() => tryScroll(0), 300);
    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      if (highlightTimer) window.clearTimeout(highlightTimer);
    };
  }, [wantsApprovalFocus]);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // Mobile: sidebar becomes an off-canvas drawer (slides from the side) instead of
  // a permanently visible column that squeezes the content on small screens.
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  // Guards against accidental tab activation right after a drag-to-close gesture
  const adminDragGuard = useRef(false);
  const [isDesktop, setIsDesktop] = useState(() => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = (e: MediaQueryListEvent) => {
      setIsDesktop(e.matches);
      if (e.matches) setMobileSidebarOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Mobile drawer: lock body scroll + close on Escape
  useEffect(() => {
    if (isDesktop || !mobileSidebarOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMobileSidebarOpen(false); };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [mobileSidebarOpen, isDesktop]);

  useEffect(() => {
    if (!isLoading && (!isAuthenticated || !isAdmin)) navigate("/"); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
  }, [isLoading, isAuthenticated, isAdmin, navigate]);

  const utils = trpc.useUtils();
  const [usersPage, setUsersPage] = useState(1);
  const [coursesPage, setCoursesPage] = useState(1);
  const [ticketsPage, setTicketsPage] = useState(1);
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [expandedTicketId, setExpandedTicketId] = useState<number | null>(null);
  const { data: stats } = trpc.admin.stats.useQuery(undefined, { enabled: !!isAdmin });
  const { data: analytics } = trpc.admin.analytics.useQuery(undefined, { enabled: !!isAdmin && activeTab === "dashboard" });
  // Also fetched on the dashboard tab — the overview's "Newest users" card reads it.
  const { data: usersData, refetch: refetchUsers } = trpc.admin.users.useQuery(
    { page: activeTab === "users" ? usersPage : 1, limit: 20 },
    { enabled: !!isAdmin && (activeTab === "users" || activeTab === "dashboard") },
  );
  // ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): live join-request
  // queue — refreshed every 15s so the sidebar badge stays honest from any
  // tab, and the sidebar "users" badge lights up the moment someone
  // registers (the chime + device notification fire via the poller bridge).
  const { data: approvalsData, refetch: refetchApprovals } = trpc.admin.pendingApprovals.useQuery(undefined, {
    enabled: !!isAdmin,
    refetchInterval: 15_000,
  });
  // Stable per-query-result reference (react-hooks exhaustive-deps): the bare
  // `?? []` rebuilt the array on every render, so every callback/effect that
  // depended on it saw a new dependency each render.
  const pendingApprovals = useMemo(() => approvalsData?.items ?? [], [approvalsData]);
  const pendingApprovalsCount = approvalsData?.total ?? 0;

  // ✅ OWNER SWITCH (owner request 2026-12-01): a dashboard toggle for the
  // WHOLE approval gate. ON (default): every registration waits for the
  // owner's approval — the 2026-11-24 contract. OFF: registrations enter
  // directly (existing pending accounts too); explicitly REJECTED accounts
  // stay blocked in both modes. Server-side state in the approvalGate
  // settings section; the mutation evicts the auth caches so the flip is
  // effective on the very next request.
  const { data: gateData, isLoading: gateLoading } = trpc.admin.approvalGate.useQuery(undefined, { enabled: !!isAdmin });
  const gateEnabled = gateData?.enabled ?? true; // optimistic default = the server's fail-closed default
  const setGateMutation = trpc.admin.setApprovalGate.useMutation({
    onSuccess: (res) => {
      utils.admin.approvalGate.invalidate().catch(() => {}).catch(() => {});
      utils.admin.pendingApprovals.invalidate().catch(() => {}).catch(() => {});
      utils.admin.users.invalidate().catch(() => {}).catch(() => {});
      toast.success(approvalGateToastText(res.enabled, isRTL));
    },
    onError: (err) => toast.error(err.message),
  });
  // ✅ EMAIL DELIVERY VISIBILITY (owner report 2026-11-26): the last email
  // send outcomes from the server's bounded ledger — the approval card can
  // now TELL the owner whether the alert email really went out and, when it
  // did not, the exact provider reason (missing key / unverified domain /
  // validation error) instead of the send failing silently forever.
  const { data: emailDeliveryLog } = trpc.admin.emailDeliveryLog.useQuery(undefined, {
    enabled: !!isAdmin,
    refetchInterval: 60_000,
  });
  const lastAlertOutcome = emailDeliveryLog?.lastAlert ?? null;
  const recentEmailOutcomes = (emailDeliveryLog?.items ?? []).slice(0, 3);
  // IDs already sitting in the approval queue — the users table hides its
  // re-review button for them (they are already gated).
  const pendingApprovalIds = useMemo(() => new Set(pendingApprovals.map((u) => u.id)), [pendingApprovals]);
  const invalidateUsersLists = useCallback(() => {
    void refetchApprovals();
    void refetchUsers();
  }, [refetchApprovals, refetchUsers]);
  const approveUserMutation = trpc.admin.approveUser.useMutation({
    onSuccess: () => {
      toast.success(isRTL ? "تم قبول الحساب — صاحبه يستطيع تسجيل الدخول الآن" : "Account approved — its owner can now sign in");
      invalidateUsersLists();
    },
    onError: (err) => toast.error(err.message),
  });
  const rejectUserMutation = trpc.admin.rejectUser.useMutation({
    onSuccess: () => {
      toast.success(isRTL ? "تم رفض الطلب — لن يستطيع هذا الحساب تسجيل الدخول" : "Request rejected — this account can no longer sign in");
      invalidateUsersLists();
    },
    onError: (err) => toast.error(err.message),
  });

  // ── ✅ BULK DECISIONS (owner directive, 2026-12-01): "امكانية اختيار مجموعة
  // كبيرة وعملها موافقة مرة واحدة — واختيار كمية كبيرة ورفضهم مرة واحدة".
  // Checkbox per row + a select-all in the card header + a batch toolbar with
  // confirm-guarded buttons. Selection is pruned to live pending rows on
  // every queue refresh (the 15s poll keeps it honest) and cleared after a
  // successful batch. Server caps a batch at 200 — the queue itself returns
  // at most 200 rows, so one click always covers the whole visible queue.
  const [selectedApprovalIds, setSelectedApprovalIds] = useState<Set<number>>(new Set());
  const selectedApprovalCount = selectedApprovalIds.size;
  // Prune to still-pending rows whenever the queue changes — an id that got
  // decided elsewhere (email action link, second admin) must not ride the
  // next batch silently. The functional update is deferred one macrotask
  // (react-hooks set-state-in-effect) so it never cascades synchronously;
  // the pruned set commits before any frame a user can interact with.
  useEffect(() => {
    const pruneTimer = window.setTimeout(() => {
      setSelectedApprovalIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => pendingApprovalIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
    }, 0);
    return () => window.clearTimeout(pruneTimer);
  }, [pendingApprovalIds]);
  const toggleApprovalSelection = useCallback((id: number) => {
    setSelectedApprovalIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);
  const approvalAllSelected = pendingApprovals.length > 0 && pendingApprovals.every((u) => selectedApprovalIds.has(u.id));
  const approvalSelectAllState = selectAllCheckboxState(approvalAllSelected, selectedApprovalCount);
  const toggleAllApprovalSelection = useCallback(() => {
    setSelectedApprovalIds(approvalAllSelected ? new Set() : new Set(pendingApprovals.map((u) => u.id)));
  }, [approvalAllSelected, pendingApprovals]);
  const clearApprovalSelection = useCallback(() => setSelectedApprovalIds(new Set()), []);
  const bulkApproveMutation = trpc.admin.bulkApproveUsers.useMutation({
    onSuccess: (res) => {
      toast.success(bulkApproveToastText(isRTL, res.decided, res.skipped.length));
      setSelectedApprovalIds(new Set());
      invalidateUsersLists();
    },
    onError: (err) => toast.error(err.message),
  });
  const bulkRejectMutation = trpc.admin.bulkRejectUsers.useMutation({
    onSuccess: (res) => {
      toast.success(bulkRejectToastText(isRTL, res.decided, res.skipped.length));
      setSelectedApprovalIds(new Set());
      invalidateUsersLists();
    },
    onError: (err) => toast.error(err.message),
  });
  const bulkApproveSelected = () => {
    const userIds = [...selectedApprovalIds];
    if (userIds.length === 0) return;
    if (!window.confirm(isRTL
      ? `سيتم قبول ${userIds.length} حساب دفعة واحدة، وسيتم إرسال إشعار قبول احترافي (بريد + إشعار داخل المنصة) لكل مستخدم. متأكد من المتابعة؟`
      : `Approve ${userIds.length} accounts in one batch — each user receives a professional acceptance notification (email + in-app). Continue?`)) return;
    bulkApproveMutation.mutate({ userIds });
  };
  const bulkRejectSelected = () => {
    const userIds = [...selectedApprovalIds];
    if (userIds.length === 0) return;
    if (!window.confirm(isRTL
      ? `سيتم رفض ${userIds.length} حساب نهائيًا ومنعهم من الدخول وإيقاف أي جلسة نشطة لهم. هل أنت متأكد تمامًا؟`
      : `Reject ${userIds.length} accounts permanently — blocked from signing in with active sessions revoked. Are you absolutely sure?`)) return;
    bulkRejectMutation.mutate({ userIds });
  };
  const resendApprovalEmailMutation = trpc.admin.resendApprovalEmail.useMutation({
    onSuccess: () => {
      toast.success(isRTL ? "أعيد إرسال بريد الموافقة إلى صندوقك" : "Approval email re-sent to your inbox");
    },
    onError: (err) => toast.error(err.message),
  });
  // ✅ ROOT FIX (owner report 2026-11-24): pre-gate accounts were grandfathered
  // 'approved' — the owner's authority must reach them too. Re-open puts any
  // non-admin account back into the pending queue (gate + alert email) and
  // kills its live session.
  const reopenApprovalMutation = trpc.admin.reopenApproval.useMutation({
    onSuccess: () => {
      toast.success(isRTL
        ? "أعيد الحساب لطابور المراجعة — جلسته أُوقفت وبريد الموافقة في طريقه إلى صندوقك"
        : "Account re-opened for review — its session was revoked and the approval email is on its way");
      invalidateUsersLists();
    },
    onError: (err) => toast.error(err.message),
  });
  const { data: coursesData } = trpc.admin.listCourses.useQuery({ page: coursesPage, limit: 20 }, { enabled: !!isAdmin && activeTab === "courses" });
  const { data: allTickets } = trpc.admin.tickets.useQuery({ page: ticketsPage, limit: 20 }, { enabled: !!isAdmin && activeTab === "tickets" });
  const { data: expandedTicketReplies } = trpc.admin.ticketReplies.useQuery(
    { ticketId: expandedTicketId ?? 0 },
    { enabled: !!isAdmin && activeTab === "tickets" && expandedTicketId !== null },
  );
  const [feedbackRatingFilter, setFeedbackRatingFilter] = useState<"all" | "up" | "down">("all");
  const { data: chatbotFeedbackData, refetch: refetchChatbotFeedback } = trpc.admin.chatbotFeedback.useQuery(
    { limit: 100, rating: feedbackRatingFilter },
    { enabled: !!isAdmin && activeTab === "chatbot" }
  );
  // Also fetched on the dashboard tab — the overview's "Latest payments" card reads it.
  const { data: paymentsData } = trpc.admin.payments.useQuery(
    { page: activeTab === "payments" ? paymentsPage : 1, limit: 20 },
    { enabled: !!isAdmin && (activeTab === "payments" || activeTab === "dashboard") },
  );
  const { data: manualPayDetails, refetch: refetchManualPayDetails } = trpc.payment.manualDetails.useQuery(undefined, { enabled: !!isAdmin && activeTab === "payments" });
  const { data: paymobStatusAdmin } = trpc.payment.isConfigured.useQuery(undefined, { enabled: !!isAdmin && activeTab === "payments" });

  // ── FAQ tab ──
  const { data: faqAdminData, isLoading: faqLoading } = trpc.faq.adminList.useQuery(undefined, { enabled: !!isAdmin && activeTab === "faq" });
  const [faqForm, setFaqForm] = useState({ id: 0, questionEn: "", questionAr: "", answerEn: "", answerAr: "", category: "general", sortOrder: 0, isPublished: true });
  const [showFaqForm, setShowFaqForm] = useState(false);
  const upsertFaq = trpc.faq.create.useMutation({ onSuccess: () => { utils.faq.adminList.invalidate().catch(() => {}).catch(() => {}); utils.faq.list.invalidate().catch(() => {}).catch(() => {}); setShowFaqForm(false); toast.success(isRTL ? "تم إضافة السؤال" : "FAQ added"); }, onError: (err) => toast.error(err.message) });
  const updateFaq = trpc.faq.update.useMutation({ onSuccess: () => { utils.faq.adminList.invalidate().catch(() => {}).catch(() => {}); utils.faq.list.invalidate().catch(() => {}).catch(() => {}); setShowFaqForm(false); toast.success(isRTL ? "تم تحديث السؤال" : "FAQ updated"); }, onError: (err) => toast.error(err.message) });
  const deleteFaq = trpc.faq.delete.useMutation({ onSuccess: () => { utils.faq.adminList.invalidate().catch(() => {}).catch(() => {}); utils.faq.list.invalidate().catch(() => {}).catch(() => {}); toast.success(isRTL ? "تم حذف السؤال" : "FAQ deleted"); }, onError: (err) => toast.error(err.message) });

  // ── Moderation tab (course reviews + lesson comments) ──
  const [modReviewPage, setModReviewPage] = useState(1);
  const [modCommentPage, setModCommentPage] = useState(1);
  const { data: modReviews } = trpc.review.adminList.useQuery({ page: modReviewPage, limit: 20 }, { enabled: !!isAdmin && activeTab === "moderation" });
  const { data: modComments } = trpc.comments.adminList.useQuery({ page: modCommentPage, limit: 20 }, { enabled: !!isAdmin && activeTab === "moderation" });
  const toggleReviewPublish = trpc.review.adminTogglePublish.useMutation({ onSuccess: () => { utils.review.adminList.invalidate().catch(() => {}).catch(() => {}); toast.success(isRTL ? "تم تحديث حالة المراجعة" : "Review updated"); }, onError: (err) => toast.error(err.message) });
  const toggleCommentHide = trpc.comments.hide.useMutation({ onSuccess: () => { utils.comments.adminList.invalidate().catch(() => {}).catch(() => {}); toast.success(isRTL ? "تم تحديث حالة التعليق" : "Comment updated"); }, onError: (err) => toast.error(err.message) });
  const toggleCommentPin = trpc.comments.pin.useMutation({ onSuccess: () => { utils.comments.adminList.invalidate().catch(() => {}).catch(() => {}); toast.success(isRTL ? "تم تحديث التثبيت" : "Pin updated"); }, onError: (err) => toast.error(err.message) });
  const deleteComment = trpc.comments.delete.useMutation({ onSuccess: () => { utils.comments.adminList.invalidate().catch(() => {}).catch(() => {}); toast.success(isRTL ? "تم حذف التعليق" : "Comment deleted"); }, onError: (err) => toast.error(err.message) });

  // ── Audit log tab (append-only accountability trail) ──
  const [auditPage, setAuditPage] = useState(1);
  const { data: auditData } = trpc.admin.auditLog.useQuery({ page: auditPage, limit: 50 }, { enabled: !!isAdmin && activeTab === "audit" });

  const updateTicket = trpc.admin.updateTicketStatus.useMutation({ onSuccess: () => { utils.admin.tickets.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Ticket updated" : "تم تحديث التذكرة"); }, onError: (err) => toast.error(err.message) });
  const [replyText, setReplyText] = useState("");
  const [replyingTo, setReplyingTo] = useState<number | null>(null);
  const replyMutation = trpc.admin.replyTicket.useMutation({
    onSuccess: (_data, variables) => {
      setReplyText("");
      setReplyingTo(null);
      utils.admin.tickets.invalidate().catch(() => {});
      utils.admin.ticketReplies.invalidate({ ticketId: variables.ticketId }).catch(() => {});
      toast.success(lang === "en" ? "Reply sent" : "تم إرسال الرد");
    },
    onError: (err) => toast.error(err.message),
  });
  const updateUserRole = trpc.admin.updateUserRole.useMutation({ onSuccess: () => { utils.admin.users.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Role updated" : "تم تحديث الدور"); }, onError: (err) => toast.error(err.message) });
  const updateCourse = trpc.admin.updateCourse.useMutation({ onSuccess: () => { utils.admin.listCourses.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Course updated" : "تم تحديث الكورس"); }, onError: (err) => toast.error(err.message) });
  const { data: adminCategories } = trpc.course.categories.useQuery(undefined, { enabled: !!isAdmin && activeTab === "courses" });
  const createCourse = trpc.admin.createCourse.useMutation({ onSuccess: () => { utils.admin.listCourses.invalidate().catch(() => {}).catch(() => {}); setShowCourseForm(false); toast.success(lang === "en" ? "Course created" : "تم إنشاء الكورس"); }, onError: (err) => toast.error(err.message) });
  const deleteCourse = trpc.admin.deleteCourse.useMutation({ onSuccess: () => { utils.admin.listCourses.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Course deleted" : "تم حذف الكورس"); }, onError: (err) => toast.error(err.message) });
  // NOTE: lessonsCourse state must be declared BEFORE the listLessons useQuery below —
  // it previously lived after it, causing a TDZ ReferenceError that crashed the Admin page on every render.
  const [lessonsCourse, setLessonsCourse] = useState<CourseItem | null>(null);
  const { data: lessonsData } = trpc.admin.listLessons.useQuery({ courseId: lessonsCourse?.id ?? 0 }, { enabled: !!isAdmin && !!lessonsCourse });
  const createLesson = trpc.admin.createLesson.useMutation({ onSuccess: () => { utils.admin.listLessons.invalidate().catch(() => {}).catch(() => {}); setShowLessonForm(false); toast.success(lang === "en" ? "Lesson added" : "تمت إضافة الدرس"); }, onError: (err) => toast.error(err.message) });
  const updateLesson = trpc.admin.updateLesson.useMutation({ onSuccess: () => { utils.admin.listLessons.invalidate().catch(() => {}).catch(() => {}); setShowLessonForm(false); toast.success(lang === "en" ? "Lesson updated" : "تم تحديث الدرس"); }, onError: (err) => toast.error(err.message) });
  const deleteLesson = trpc.admin.deleteLesson.useMutation({ onSuccess: () => { utils.admin.listLessons.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Lesson deleted" : "تم حذف الدرس"); }, onError: (err) => toast.error(err.message) });
  // OWNER RULE enforcement: lesson titles for YouTube videos must be the exact
  // title written on YouTube — this button pulls it live from YouTube (oEmbed)
  // and fills BOTH title fields verbatim, so no hand-invented title survives.
  const syncYouTubeTitle = trpc.admin.youtubeVideoTitle.useMutation({
    onSuccess: (data) => {
      const title = data.title;
      if (!title) {
        toast.error(isRTL ? "تعذّر جلب العنوان من يوتيوب — اتأكد إن الفيديو موجود ومتاح" : "Couldn't fetch the YouTube title — make sure the video exists and is available");
        return;
      }
      setLessonForm((f) => ({ ...f, titleAr: title, titleEn: title }));
      toast.success(isRTL ? "العنوان اتنسخ من يوتيوب حرفياً ✓" : "Title copied verbatim from YouTube ✓");
    },
    onError: (err) => toast.error(err.message),
  });
  // ── Full playlist control: reorder + bulk import ──
  const moveLesson = trpc.admin.moveLesson.useMutation({
    onSuccess: () => { utils.admin.listLessons.invalidate().catch(() => {}).catch(() => {}); },
    onError: (err) => toast.error(err.message),
  });
  const importAllPlaylist = trpc.admin.importPlaylistVideos.useMutation({
    onSuccess: (res) => {
      utils.admin.listLessons.invalidate().catch(() => {}).catch(() => {});
      if (res.created > 0) {
        toast.success(isRTL
          ? `اتضاف ${res.created} درس بعناوين يوتيوب الرسمية حرفياً ✓ (متخطّى ${res.skipped} موجود مسبقاً)`
          : `Imported ${res.created} lessons with exact YouTube titles ✓ (skipped ${res.skipped} already linked)`);
      } else {
        toast.info(isRTL ? "كل فيديوهات البلايليست مستوردة بالفعل — مفيش جديد" : "All playlist videos are already imported — nothing new");
      }
    },
    onError: (err) => toast.error(err.message),
  });

  // ─── Playlist AUTO-SYNC engine (course mirrors the channel playlist) ───────
  // The watcher tick (15 min) applies the same oEmbed-verified import
  // automatically + re-titles drifted lessons + keeps the cover = first video.
  // This is the dashboard's control surface: status, manual sync, full-sync
  // cleanup, and the three policy toggles.
  const { data: ytSync, refetch: refetchYtSync } = trpc.admin.youtubeSyncStatus.useQuery(undefined, {
    enabled: !!isAdmin && activeTab === "courses",
    refetchInterval: 90_000, // stays honest while auto-import works in the background
  });
  const syncPlaylistNow = trpc.admin.syncPlaylistNow.useMutation({
    onSuccess: (summary) => {
      refetchYtSync().catch(() => {});
      utils.admin.listCourses.invalidate().catch(() => {}).catch(() => {});
      utils.admin.listLessons.invalidate().catch(() => {}).catch(() => {});
      if (summary.ok) {
        const coverNoteEn = summary.coverUpdated ? " · cover updated" : "";
        const coverNoteAr = summary.coverUpdated ? " · تحديث الغلاف" : "";
        toast.success(
          lang === "en"
            ? `Synced: +${summary.added} added · ${summary.updated} retitled · ${summary.removed} removed${coverNoteEn}`
            : `تمت المزامنة: ${summary.added} إضافة · ${summary.updated} تحديث عنوان · ${summary.removed} حذف${coverNoteAr}`,
        );
      } else {
        toast.error(summary.message ?? (lang === "en" ? "Playlist fetch failed — auto-retry runs every 15 min" : "فشل سحب البلاي ليست — الإعادة التلقائية كل 15 دقيقة"));
      }
    },
    onError: (err) => toast.error(err.message),
  });
  const updateSyncSettings = trpc.admin.updateYoutubeSyncSettings.useMutation({
    onSuccess: () => { void refetchYtSync(); toast.success(lang === "en" ? "Sync settings saved" : "تم حفظ إعدادات المزامنة"); },
    onError: (err) => toast.error(err.message),
  });
  const toggleSyncSetting = (key: "autoImport" | "autoImportFree" | "autoCover", value: boolean) => {
    if (!ytSync) return;
    updateSyncSettings.mutate({ [key]: value });
  };

  // ─── Categories manager (dashboard CRUD — previously SQL-only) ───
  const { data: adminCats, refetch: refetchAdminCats } = trpc.admin.adminCategories.useQuery(undefined, { enabled: !!isAdmin && activeTab === "courses" });
  const [showCats, setShowCats] = useState(false);
  interface CatItem { id: number; slug: string; nameEn: string; nameAr: string; icon: string; sortOrder: number; courseCount: number; }
  const [catForm, setCatForm] = useState<{ id?: number; slug: string; nameEn: string; nameAr: string; icon: string; sortOrder: number }>({ slug: "", nameEn: "", nameAr: "", icon: "book", sortOrder: 0 });
  const invalidateCatCaches = () => { refetchAdminCats().catch(() => {}); utils.course.categories.invalidate().catch(() => {}).catch(() => {}); utils.admin.listCourses.invalidate().catch(() => {}).catch(() => {}); };
  const createCategory = trpc.admin.createCategory.useMutation({ onSuccess: () => { invalidateCatCaches(); setShowCats(false); toast.success(lang === "en" ? "Category created" : "تم إنشاء التصنيف"); }, onError: (err) => toast.error(err.message) });
  const updateCategory = trpc.admin.updateCategory.useMutation({ onSuccess: () => { invalidateCatCaches(); setShowCats(false); toast.success(lang === "en" ? "Category updated" : "تم تحديث التصنيف"); }, onError: (err) => toast.error(err.message) });
  const deleteCategory = trpc.admin.deleteCategory.useMutation({ onSuccess: () => { invalidateCatCaches(); toast.success(lang === "en" ? "Category deleted" : "تم حذف التصنيف"); }, onError: (err) => toast.error(err.message) });
  const submitCatForm = () => {
    if (!catForm.nameEn.trim() || !catForm.nameAr.trim()) { toast.error(isRTL ? "الاسمان مطلوبان" : "Both names are required"); return; }
    if (catForm.id) {
      updateCategory.mutate({ id: catForm.id, nameEn: catForm.nameEn.trim(), nameAr: catForm.nameAr.trim(), icon: catForm.icon.trim() || "book", sortOrder: catForm.sortOrder });
    } else {
      // S8786: every regex here is a single quantifier over one bounded character
      // class ([^a-z0-9]+ / ^-+ / -+$) — no nesting, provably linear.
      const slug = catForm.slug.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").replace(/-+$/, ""); // NOSONAR — S8786: bounded single-quantifier patterns, provably linear
      if (!slug) { toast.error(isRTL ? "أدخل معرفاً لاتينياً صالحاً" : "Enter a valid latin slug"); return; }
      createCategory.mutate({ slug, nameEn: catForm.nameEn.trim(), nameAr: catForm.nameAr.trim(), icon: catForm.icon.trim() || "book", sortOrder: catForm.sortOrder });
    }
  };

  // ─── Quiz question bank (per lesson — previously no write path at all) ───
  const [quizLesson, setQuizLesson] = useState<LessonItem | null>(null);
  const { data: quizData, refetch: refetchQuiz } = trpc.admin.adminQuizByLesson.useQuery(
    { lessonId: quizLesson?.id ?? 0 },
    { enabled: !!isAdmin && !!quizLesson },
  );
  interface QuizItem { id: number; lessonId: number; questionEn: string; questionAr: string; optionsEn: string[] | null; optionsAr: string[] | null; correctIndex: number | null; points: number; sortOrder: number; }
  const [quizForm, setQuizForm] = useState<{ id?: number; questionAr: string; questionEn: string; optionsAr: string; optionsEn: string; correctIndex: number; points: number }>({ questionAr: "", questionEn: "", optionsAr: "", optionsEn: "", correctIndex: 0, points: 10 });
  const invalidateQuiz = () => { void refetchQuiz(); };
  const createQuizQuestion = trpc.admin.createQuizQuestion.useMutation({ onSuccess: () => { invalidateQuiz(); setShowQuizForm(false); toast.success(isRTL ? "تمت إضافة السؤال" : "Question added"); }, onError: (err) => toast.error(err.message) });
  const updateQuizQuestion = trpc.admin.updateQuizQuestion.useMutation({ onSuccess: () => { invalidateQuiz(); setShowQuizForm(false); toast.success(isRTL ? "تم تحديث السؤال" : "Question updated"); }, onError: (err) => toast.error(err.message) });
  const deleteQuizQuestion = trpc.admin.deleteQuizQuestion.useMutation({ onSuccess: () => { invalidateQuiz(); toast.success(isRTL ? "تم حذف السؤال" : "Question deleted"); }, onError: (err) => toast.error(err.message) });
  const [showQuizForm, setShowQuizForm] = useState(false);
  const openQuizForm = (q?: QuizItem) => {
    if (q) {
      setQuizForm({ id: q.id, questionAr: q.questionAr, questionEn: q.questionEn, optionsAr: (q.optionsAr ?? []).join("\n"), optionsEn: (q.optionsEn ?? []).join("\n"), correctIndex: q.correctIndex ?? 0, points: q.points });
    } else {
      setQuizForm({ questionAr: "", questionEn: "", optionsAr: "", optionsEn: "", correctIndex: 0, points: 10 });
    }
    setShowQuizForm(true);
  };
  const submitQuizForm = () => {
    const optionsAr = quizForm.optionsAr.split("\n").map((s) => s.trim()).filter(Boolean);
    const optionsEn = quizForm.optionsEn.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!quizForm.questionAr.trim() || !quizForm.questionEn.trim()) { toast.error(isRTL ? "نص السؤال مطلوب باللغتين" : "Both question texts are required"); return; }
    if (optionsAr.length < 2 || optionsEn.length < 2) { toast.error(isRTL ? "خياران على الأقل لكل لغة" : "At least 2 options per language"); return; }
    if (quizForm.correctIndex < 0 || quizForm.correctIndex >= optionsAr.length || quizForm.correctIndex >= optionsEn.length) {
      toast.error(isRTL ? "الإجابة الصحيحة خارج نطاق الخيارات" : "Correct answer is out of range");
      return;
    }
    const payload = { questionAr: quizForm.questionAr.trim(), questionEn: quizForm.questionEn.trim(), optionsAr, optionsEn, correctIndex: quizForm.correctIndex, points: quizForm.points };
    if (!quizLesson) return;
    if (quizForm.id) updateQuizQuestion.mutate({ id: quizForm.id, ...payload });
    else createQuizQuestion.mutate({ lessonId: quizLesson.id, ...payload });
  };

  // ─── Course roster (enrollments: list / grant / revoke / reactivate) ───
  const [rosterCourse, setRosterCourse] = useState<CourseItem | null>(null);
  const [rosterStatus, setRosterStatus] = useState<"all" | "active" | "completed" | "refunded" | "cancelled">("all");
  const [rosterSearch, setRosterSearch] = useState("");
  const { data: rosterData, refetch: refetchRoster } = trpc.admin.courseEnrollments.useQuery(
    { courseId: rosterCourse?.id ?? 0, status: rosterStatus, search: rosterSearch },
    { enabled: !!isAdmin && !!rosterCourse },
  );
  const { data: rosterCounts } = trpc.admin.enrollmentCounts.useQuery(
    { courseId: rosterCourse?.id ?? 0 },
    { enabled: !!isAdmin && !!rosterCourse },
  );
  interface RosterRow { id: number; userId: number; username: string; email: string; fullName: string | null; status: string; progress: string; isCompleted: boolean | null; enrolledAt: string | Date; completedAt: string | Date | null; }
  const invalidateRoster = () => { refetchRoster().catch(() => {}); utils.admin.enrollmentCounts.invalidate({ courseId: rosterCourse?.id ?? 0 }).catch(() => {}); utils.admin.listCourses.invalidate().catch(() => {}).catch(() => {}); };
  const grantEnrollment = trpc.admin.grantEnrollment.useMutation({
    onSuccess: (res) => { invalidateRoster(); if (res.alreadyActive) toast.info(isRTL ? "الطالب مسجل فعلاً في هذا الكورس" : "Student is already active in this course"); else toast.success(isRTL ? "تم تسجيل الطالب في الكورس" : "Student enrolled"); },
    onError: (err) => toast.error(err.message),
  });
  const revokeEnrollment = trpc.admin.revokeEnrollment.useMutation({ onSuccess: () => { invalidateRoster(); toast.success(isRTL ? "تم سحب الوصول" : "Access revoked"); }, onError: (err) => toast.error(err.message) });
  const reactivateEnrollment = trpc.admin.reactivateEnrollment.useMutation({ onSuccess: () => { invalidateRoster(); toast.success(isRTL ? "تم تفعيل الوصول مجدداً" : "Access reactivated"); }, onError: (err) => toast.error(err.message) });
  const [grantQuery, setGrantQuery] = useState("");
  const { data: grantUsers } = trpc.admin.searchUsers.useQuery({ q: grantQuery }, { enabled: !!rosterCourse && grantQuery.trim().length >= 2 });

  // ── Articles (blog) management ──
  const { data: articlesData } = trpc.articles.adminList.useQuery(undefined, { enabled: !!isAdmin && activeTab === "articles" });
  const createArticle = trpc.articles.create.useMutation({ onSuccess: () => { utils.articles.adminList.invalidate().catch(() => {}).catch(() => {}); setShowArticleForm(false); toast.success(lang === "en" ? "Article saved" : "تم حفظ المقال"); }, onError: (err) => toast.error(err.message) });
  const updateArticle = trpc.articles.update.useMutation({ onSuccess: () => { utils.articles.adminList.invalidate().catch(() => {}).catch(() => {}); setShowArticleForm(false); toast.success(lang === "en" ? "Article updated" : "تم تحديث المقال"); }, onError: (err) => toast.error(err.message) });
  const toggleArticlePublish = trpc.articles.togglePublish.useMutation({ onSuccess: () => { utils.articles.adminList.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Publish state updated" : "تم تحديث حالة النشر"); }, onError: (err) => toast.error(err.message) });
  const deleteArticle = trpc.articles.delete.useMutation({ onSuccess: () => { utils.articles.adminList.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Article deleted" : "تم حذف المقال"); }, onError: (err) => toast.error(err.message) });

  // ✅ Manual payment approval (Vodafone Cash / InstaPay / bank transfer)
  const approveManualPayment = trpc.admin.approveManual.useMutation({ onSuccess: () => { utils.admin.payments.invalidate().catch(() => {}).catch(() => {}); utils.admin.stats.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Payment approved — course activated" : "تم اعتماد الدفع وتفعيل الكورس"); }, onError: (err) => toast.error(err.message) });
  const rejectManualPayment = trpc.admin.rejectManual.useMutation({ onSuccess: () => { utils.admin.payments.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Payment rejected" : "تم رفض الدفع"); }, onError: (err) => toast.error(err.message) });
  const bulkUpsertPaymentSettings = trpc.settings.bulkUpsert.useMutation({ onSuccess: () => { utils.invalidate().catch(() => {}).catch(() => {}); refetchManualPayDetails().catch(() => {}); toast.success(lang === "en" ? "Payment details saved" : "تم حفظ تفاصيل الدفع اليدوي"); }, onError: (err) => toast.error(err.message) });
  const paymobSelfTest = trpc.admin.paymobSelfTest.useMutation({
    onSuccess: (res) => {
      if (res.ok) {
        toast.success(lang === "en" ? "Paymob is reachable — intention created!" : "Paymob يستجيب — تم إنشاء نية دفع!");
        if (res.checkoutUrl) globalThis.open(res.checkoutUrl, "_blank", "noopener");
      } else {
        toast.error(`${lang === "en" ? "Self-test failed" : "فشل الاختبار"} (${res.stage}): ${res.message}`);
      }
    },
    onError: (err) => toast.error(err.message),
  });

  /* ✅ Manual payment transfer details editor state (siteSettings section "payments") */
  const [paySettings, setPaySettings] = useState({
    vodafone_cash_number: "",
    instapay_handle: "",
    bank_transfer_details: "",
    notes_ar: "",
    notes_en: "",
    paymob_public_key: "",
    paymob_integration_card: "",
    paymob_integration_wallet: "",
  });
  const [paySettingsLoaded, setPaySettingsLoaded] = useState(false);
  useEffect(() => {
    if (manualPayDetails && !paySettingsLoaded) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPaySettings({
        vodafone_cash_number: manualPayDetails.vodafoneCashNumber ?? "",
        instapay_handle: manualPayDetails.instapayHandle ?? "",
        bank_transfer_details: manualPayDetails.bankTransferDetails ?? "",
        notes_ar: manualPayDetails.notesAr ?? "",
        notes_en: manualPayDetails.notesEn ?? "",
        paymob_public_key: manualPayDetails.paymobPublicKey ?? "",
        paymob_integration_card: manualPayDetails.paymobIntegrationCard ?? "",
        paymob_integration_wallet: manualPayDetails.paymobIntegrationWallet ?? "",
      });
      setPaySettingsLoaded(true);
    }
  }, [manualPayDetails, paySettingsLoaded]);

  const savePaymentSettings = () => {
    bulkUpsertPaymentSettings.mutate({
      section: "payments",
      settings: [
        { key: "vodafone_cash_number", value: paySettings.vodafone_cash_number.trim(), type: "text", sortOrder: 1 },
        { key: "instapay_handle", value: paySettings.instapay_handle.trim(), type: "text", sortOrder: 2 },
        { key: "bank_transfer_details", value: paySettings.bank_transfer_details.trim(), type: "text", sortOrder: 3 },
        { key: "notes_ar", value: paySettings.notes_ar.trim(), type: "text", sortOrder: 4 },
        { key: "notes_en", value: paySettings.notes_en.trim(), type: "text", sortOrder: 5 },
        { key: "paymob_public_key", value: paySettings.paymob_public_key.trim(), type: "text", sortOrder: 6 },
        { key: "paymob_integration_card", value: paySettings.paymob_integration_card.trim(), type: "text", sortOrder: 7 },
        { key: "paymob_integration_wallet", value: paySettings.paymob_integration_wallet.trim(), type: "text", sortOrder: 8 },
      ],
    });
  };

  /* Course & lesson management state */
  const [showCourseForm, setShowCourseForm] = useState(false);
  // ── Articles form state ──
  const [showArticleForm, setShowArticleForm] = useState(false);
  const [articleForm, setArticleForm] = useState(emptyArticleForm);
  const [courseForm, setCourseForm] = useState({ slug: "", categoryId: 0, titleEn: "", titleAr: "", shortDescEn: "", shortDescAr: "", descriptionEn: "", descriptionAr: "", thumbnailUrl: "/course-etap.jpg", level: "beginner", isPremium: false, price: 0, isPublished: false, isFeatured: false });
  const [showLessonForm, setShowLessonForm] = useState(false);
  const [editingLesson, setEditingLesson] = useState<LessonItem | null>(null);
  const [lessonForm, setLessonForm] = useState({ titleEn: "", titleAr: "", descriptionEn: "", descriptionAr: "", videoUrl: "", durationMinutes: 30, isFree: false, isPublished: true });
  const [showPlaylistImport, setShowPlaylistImport] = useState(false);

  const openLessonForm = (lesson?: LessonItem) => {
    if (lesson) {
      setEditingLesson(lesson);
      setLessonForm({ titleEn: lesson.titleEn, titleAr: lesson.titleAr, descriptionEn: lesson.descriptionEn ?? "", descriptionAr: lesson.descriptionAr ?? "", videoUrl: lesson.videoUrl ?? "", durationMinutes: lesson.durationMinutes ?? 30, isFree: lesson.isFree, isPublished: lesson.isPublished });
    } else {
      setEditingLesson(null);
      setLessonForm({ titleEn: "", titleAr: "", descriptionEn: "", descriptionAr: "", videoUrl: "", durationMinutes: 30, isFree: false, isPublished: true });
    }
    setShowLessonForm(true);
  };

  const submitCourseForm = () => {
    if (!courseForm.slug.trim() || !courseForm.titleEn.trim() || !courseForm.titleAr.trim()) {
      toast.error(lang === "en" ? "Slug and titles are required" : "الـ slug والعناوين مطلوبة");
      return;
    }
    createCourse.mutate({
      slug: courseForm.slug.trim().toLowerCase(),
      categoryId: courseForm.categoryId || (adminCategories as unknown as CategoryItem[] | undefined)?.[0]?.id || 1,
      titleEn: courseForm.titleEn, titleAr: courseForm.titleAr,
      shortDescEn: courseForm.shortDescEn || undefined, shortDescAr: courseForm.shortDescAr || undefined,
      descriptionEn: courseForm.descriptionEn || undefined, descriptionAr: courseForm.descriptionAr || undefined,
      thumbnailUrl: courseForm.thumbnailUrl || undefined,
      level: courseForm.level as "beginner" | "intermediate" | "advanced",
      isPremium: courseForm.isPremium, price: courseForm.price,
      isPublished: courseForm.isPublished, isFeatured: courseForm.isFeatured,
    });
  };

  const submitLessonForm = () => {
    if (!lessonsCourse) return;
    if (!lessonForm.titleEn.trim() || !lessonForm.titleAr.trim()) {
      toast.error(lang === "en" ? "Lesson titles are required" : "عنوان الدرس مطلوب");
      return;
    }
    if (editingLesson) {
      updateLesson.mutate({ id: editingLesson.id, ...lessonForm, videoUrl: lessonForm.videoUrl || null });
    } else {
      createLesson.mutate({ courseId: lessonsCourse.id, ...lessonForm, videoUrl: lessonForm.videoUrl || undefined });
    }
  };

  /* CMS */
  const [cmsSection, setCmsSection] = useState("hero");
  const { data: cmsData, isLoading: cmsLoading } = trpc.settings.getSection.useQuery({ section: cmsSection }, { enabled: !!isAdmin && activeTab === "cms" });
  const [cmsValues, setCmsValues] = useState<Record<string, string>>({});
  const cmsSave = trpc.settings.bulkUpsert.useMutation({ onSuccess: () => { utils.settings.getSection.invalidate({ section: cmsSection }).catch(() => {}); toast.success(lang === "en" ? "Content saved" : "تم حفظ المحتوى"); }, onError: (err) => toast.error(err.message) });
  useEffect(() => {
    if (cmsData) {
      if (Array.isArray(cmsData)) { const map: Record<string, string> = {}; (cmsData as SettingItem[]).forEach((s) => { map[s.key] = s.value; });
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCmsValues(map); }
      else setCmsValues(cmsData as Record<string, string>);
    }
  }, [cmsData]);
  const handleCmsSave = () => { cmsSave.mutate({ section: cmsSection, settings: Object.entries(cmsValues).map(([key, value]) => ({ key, value })) }); };

  /* Themes */
  const { data: themes, isLoading: themesLoading } = trpc.settings.listThemes.useQuery(undefined, { enabled: !!isAdmin && activeTab === "themes" });
  const seedThemes = trpc.settings.seedThemes.useMutation({ onSuccess: () => { utils.settings.listThemes.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Themes seeded" : "تم تحميل الثيمات"); } });
  const createTheme = trpc.settings.createTheme.useMutation({ onSuccess: () => { utils.settings.listThemes.invalidate().catch(() => {}).catch(() => {}); setThemeDialogOpen(false); toast.success(lang === "en" ? "Theme created" : "تم إنشاء الثيم"); }, onError: (err) => toast.error(err.message) });
  const activateTheme = trpc.settings.activateTheme.useMutation({ onSuccess: () => { utils.settings.listThemes.invalidate().catch(() => {}).catch(() => {}); utils.settings.getActiveTheme.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Theme activated" : "تم تفعيل الثيم"); }, onError: (err) => toast.error(err.message) });
  const updateTheme = trpc.settings.updateTheme.useMutation({ onSuccess: () => { utils.settings.listThemes.invalidate().catch(() => {}).catch(() => {}); utils.settings.getActiveTheme.invalidate().catch(() => {}).catch(() => {}); setThemeDialogOpen(false); toast.success(lang === "en" ? "Theme updated" : "تم تحديث الثيم"); }, onError: (err) => toast.error(err.message) });
  const deleteTheme = trpc.settings.deleteTheme.useMutation({ onSuccess: () => { utils.settings.listThemes.invalidate().catch(() => {}).catch(() => {}); utils.settings.getActiveTheme.invalidate().catch(() => {}).catch(() => {}); setDeleteConfirmId(null); toast.success(lang === "en" ? "Theme deleted" : "تم حذف الثيم"); }, onError: (err) => toast.error(err.message) });
  const [themeDialogOpen, setThemeDialogOpen] = useState(false);
  const [editingTheme, setEditingTheme] = useState<Partial<ThemeItem> | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const blankTheme: Partial<ThemeItem> = { name: "", slug: "", primaryColor: "#06b6d4", secondaryColor: "#0e7490", accentColor: "#22d3ee", bgColor: "#0a0e17", textColor: "#f0f4f8", cardBgColor: "#111827", borderColor: "#1f2d44" };

  /* Promos */
  const { data: promoCodes } = trpc.promo.list.useQuery(undefined, { enabled: !!isAdmin && activeTab === "promos" });

  /* Testimonials — home-page reviews with certificate verification links */
  const { data: testimonialsAdmin, refetch: refetchTestimonials } = trpc.admin.listTestimonials.useQuery(undefined, { enabled: !!isAdmin && activeTab === "testimonials" });
  const [testimonialForm, setTestimonialForm] = useState<{ id?: number; name: string; title: string; company: string; content: string; rating: number; certificateNumber: string; isPublished: boolean }>({ name: "", title: "", company: "", content: "", rating: 5, certificateNumber: "", isPublished: true });
  const [showTestimonialForm, setShowTestimonialForm] = useState(false);
  const saveTestimonial = trpc.admin.upsertTestimonial.useMutation({
    onSuccess: (res) => {
      if (res?.success === false) { toast.error(isRTL ? "الرأي مش موجود" : "Testimonial not found"); return; }
      void refetchTestimonials(); setShowTestimonialForm(false);
      toast.success(isRTL ? "تم حفظ الرأي ✅" : "Testimonial saved ✅");
    },
    onError: (err) => toast.error(err.message),
  });
  const deleteTestimonial = trpc.admin.deleteTestimonial.useMutation({
    onSuccess: () => { void refetchTestimonials(); toast.success(isRTL ? "تم الحذف" : "Deleted"); },
    onError: (err) => toast.error(err.message),
  });

  // 🔔 Manual broadcast — fires a real notification to every registered user.
  // ✅ ROOT FIX (dashboard audit): feedback now lives in AdminNotificationPanel,
  // which awaits this promise — success toast only after the server confirms,
  // error toast on failure. Duplicating toasts here masked the panel's honest
  // flow (both fired at once, and the panel's fired even on failure).
  const sendBroadcast = trpc.admin.sendBroadcast.useMutation();
  const createPromo = trpc.promo.create.useMutation({ onSuccess: () => { utils.promo.list.invalidate().catch(() => {}).catch(() => {}); setShowPromoForm(false); toast.success(lang === "en" ? "Promo created" : "تم إنشاء الكود"); }, onError: (err) => toast.error(err.message) });
  const updatePromo = trpc.promo.update.useMutation({ onSuccess: () => { utils.promo.list.invalidate().catch(() => {}).catch(() => {}); setShowPromoForm(false); toast.success(lang === "en" ? "Promo updated" : "تم تحديث الكود"); }, onError: (err) => toast.error(err.message) });
  // ✅ FIX (owner report 2026-12-14, promo-delete-stays-in-list): the list
  // serializes ids as strings while promo.delete wanted a number, so every
  // click died in input validation and the code never left the table. Send a
  // real number, and tell the admin whether the code was hard-deleted or
  // just deactivated (kept because it has usage history).
  const deletePromo = trpc.promo.delete.useMutation({ onSuccess: (res) => { utils.promo.list.invalidate().catch(() => {}).catch(() => {}); toast.success(res?.deactivated ? (lang === "en" ? "Code has usage history — it was deactivated instead of deleted" : "الكود له استخدامات سابقة — تم تعطيله بدل حذفه") : lang === "en" ? "Promo deleted" : "تم حذف الكود"); }, onError: (err) => toast.error(err.message) });
  const [showPromoForm, setShowPromoForm] = useState(false);
  const [editingPromo, setEditingPromo] = useState<Partial<PromoItem> | null>(null);

  /* Promotions */
  const { data: promotions } = trpc.settings.listPromotions.useQuery(undefined, { enabled: !!isAdmin && activeTab === "promotions" });
  const createPromotion = trpc.settings.createPromotion.useMutation({ onSuccess: () => { utils.settings.listPromotions.invalidate().catch(() => {}).catch(() => {}); setShowPromotionForm(false); toast.success(lang === "en" ? "Promotion created" : "تم إنشاء العرض"); }, onError: (err) => toast.error(err.message) });
  const updatePromotion = trpc.settings.updatePromotion.useMutation({ onSuccess: () => { utils.settings.listPromotions.invalidate().catch(() => {}).catch(() => {}); setShowPromotionForm(false); toast.success(lang === "en" ? "Promotion updated" : "تم تحديث العرض"); }, onError: (err) => toast.error(err.message) });
  const deletePromotion = trpc.settings.deletePromotion.useMutation({ onSuccess: () => { utils.settings.listPromotions.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Promotion deleted" : "تم حذف العرض"); }, onError: (err) => toast.error(err.message) });
  const [showPromotionForm, setShowPromotionForm] = useState(false);
  const [editingPromotion, setEditingPromotion] = useState<Partial<PromotionItem> | null>(null);

  /* Contact */
  const { data: contactData, isLoading: contactLoading } = trpc.settings.getSection.useQuery({ section: "contact" }, { enabled: !!isAdmin && activeTab === "contact" });
  const [contactValues, setContactValues] = useState<Record<string, string>>({});
  const contactSave = trpc.settings.bulkUpsert.useMutation({ onSuccess: () => { utils.settings.getSection.invalidate({ section: "contact" }).catch(() => {}); utils.settings.getAll.invalidate().catch(() => {}).catch(() => {}); toast.success(lang === "en" ? "Contact info saved" : "تم حفظ معلومات التواصل"); }, onError: (err) => toast.error(err.message) });
  useEffect(() => {
    if (contactData) {
      if (Array.isArray(contactData)) { const map: Record<string, string> = {}; (contactData as SettingItem[]).forEach((s) => { map[s.key] = s.value; });
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setContactValues(map); }
      else setContactValues(contactData as Record<string, string>);
    }
  }, [contactData]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handleContactSave = () => { contactSave.mutate({ section: "contact", settings: Object.entries(contactValues).map(([key, value]) => ({ key, value, type: (key.includes("Url") ? "url" : "text") as any })) }); };

  const isRTL = lang === "ar";
  const allUsers = usersData?.items ?? [];
  const allPayments = paymentsData?.items ?? [];

  // ── Dashboard overview helpers ──
  // "Now" is captured once per mount (impure reads must not run on every render).
  const [nowMs] = useState(() => Date.now());
  const hourNow = new Date(nowMs).getHours();
  const dashGreeting = greetingLabel(hourNow, isRTL);
  const todayLabel = new Intl.DateTimeFormat(isRTL ? "ar-EG" : "en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(nowMs));
  // 30-day revenue series: the API only returns days that had payments, so we
  // rebuild a dense 30-day axis and map the sparse amounts onto it.
  const revenueSeries = analytics?.revenueByDay ?? [];
  const revenue30dTotal = revenueSeries.reduce((sum, r) => sum + r.amount, 0);
  const chartMax = Math.max(...revenueSeries.map((r) => r.amount), 1);
  const revenueMap = new Map(revenueSeries.map((r) => [r.date, r.amount]));
  const DAY_MS = 86400000;
  const chartDays = Array.from({ length: 30 }, (_, i) => {
    const key = new Date(nowMs - (29 - i) * DAY_MS).toISOString().slice(0, 10);
    const amount = revenueMap.get(key) ?? 0;
    return { key, amount, pct: Math.max((amount / chartMax) * 100, 2), title: `${key} — ${Math.round(amount).toLocaleString("en-US")} EGP` };
  });
  const chartStartLabel = chartDays[0]?.key.slice(5) ?? "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allCourses = (coursesData as any)?.items ?? [];
  const allArticles = (articlesData?.items ?? []) as unknown as ArticleRow[];

  // Status badge colour lookup maps — replace multi-branch ternaries that
  // SonarCloud S3358 flags.
  const ticketStatusBadgeClass: Record<string, string> = {
    open: "bg-[rgba(16,185,129,0.15)] text-emerald-500",
    in_progress: "bg-accent-secondary/15 text-accent-secondary",
    resolved: "bg-[rgba(34,211,238,0.15)] text-[#22d3ee]",
    closed: "bg-[#1a2233] text-text-muted",
  };
  const paymentStatusBadgeClass: Record<string, string> = {
    completed: "bg-[rgba(16,185,129,0.15)] text-emerald-500",
    pending: "bg-[rgba(245,158,11,0.15)] text-amber-500",
  };
  const localeTag = isRTL ? "ar-EG" : "en-GB";
  const collapsedSidebarWidth = sidebarCollapsed ? 64 : 240;
  // Label/class lookups — replace nested ternaries that SonarCloud S3358 flags.
  const feedbackFilterLabel: Record<string, string> = {
    all: bilingual("الكل", "All", isRTL),
    up: `👍 ${bilingual("مفيد", "Up", isRTL)}`,
    down: `👎 ${bilingual("مش دقيق", "Down", isRTL)}`,
  };
  const rosterStatusLabel: Record<string, string> = {
    all: bilingual("الكل", "All", isRTL),
    active: bilingual("نشط", "Active", isRTL),
    completed: bilingual("مكتمل", "Completed", isRTL),
    refunded: bilingual("مسترد", "Refunded", isRTL),
    cancelled: bilingual("ملغى", "Cancelled", isRTL),
  };
  const rosterStatusBadgeClass: Record<string, string> = {
    active: "bg-[rgba(16,185,129,0.15)] text-emerald-500",
    completed: "bg-[rgba(6,182,212,0.15)] text-accent-secondary",
  };
  const paymobModeSuffix = paymobStatusAdmin?.mode ? ` (${paymobStatusAdmin.mode})` : "";
  const paymobGatewayState = paymobStatusAdmin?.configured
    ? `${bilingual("مفعّلة", "configured", isRTL)}${paymobModeSuffix}`
    : bilingual("غير مكتملة", "incomplete", isRTL);

  const sidebarWidth = isDesktop ? collapsedSidebarWidth : 264;
  const sidebarHidden = !isDesktop && !mobileSidebarOpen;

  if (isLoading) return <div className="flex min-h-screen items-center justify-center bg-background"><div className="h-10 w-10 animate-spin rounded-full border-4 border-border border-t-[#06b6d4]" /></div>;
  if (!isAdmin) return null;

  return (
    <div className="flex min-h-screen bg-background">
      {/* Mobile backdrop (drawer mode only) */}
      <AnimatePresence>
        {!isDesktop && mobileSidebarOpen && (
          <motion.div
            key="admin-sidebar-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={() => setMobileSidebarOpen(false)}
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm lg:hidden"
            aria-hidden="true"
          />
        )}
      </AnimatePresence>

      {/* Sidebar — fixed column on desktop, slide-in drawer from the side on mobile */}
      <motion.aside
        initial={{ width: sidebarWidth, x: sidebarHidden ? "-100%" : 0 }}
        animate={{ width: sidebarWidth, x: sidebarHidden ? "-100%" : 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        drag={isDesktop ? false : "x"}
        dragDirectionLock
        dragConstraints={{ left: 0, right: 0 }}
        dragElastic={{ left: 0.55, right: 0 }}
        onDragStart={() => { adminDragGuard.current = true; }}
        onDragEnd={(_, info) => {
          if (!isDesktop && (info.offset.x < -90 || info.velocity.x < -600)) setMobileSidebarOpen(false);
          globalThis.setTimeout(() => { adminDragGuard.current = false; }, 250);
        }}
        onClickCapture={(e) => {
          if (adminDragGuard.current) {
            e.preventDefault();
            e.stopPropagation();
            adminDragGuard.current = false;
          }
        }}
        className="admin-sidebar fixed left-0 top-0 z-50 h-[100dvh] flex flex-col shadow-2xl rounded-r-2xl lg:rounded-none lg:shadow-none"
        aria-label={isRTL ? "قائمة لوحة التحكم" : "Admin navigation"}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border p-4">
          {(!isDesktop || !sidebarCollapsed) ? (
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#06b6d4] to-[#0e7490] shadow-[0_0_18px_rgba(6,182,212,0.35)]">
                <Shield className="h-4 w-4 text-white" />
              </div>
              <div className="leading-tight">
                <p className="text-sm font-extrabold tracking-wide text-foreground">ELBAZ</p>
                <p className="text-[11px] text-text-muted">{t("adminPanel")}</p>
              </div>
            </div>
          ) : (
            <div className="mx-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#06b6d4] to-[#0e7490] shadow-[0_0_18px_rgba(6,182,212,0.35)]">
              <Shield className="h-4 w-4 text-white" />
            </div>
          )}
          {isDesktop ? (
            <button onClick={() => setSidebarCollapsed(!sidebarCollapsed)} aria-label={sidebarCollapsed ? bilingual("توسيع القائمة", "Expand sidebar", isRTL) : bilingual("تصغير القائمة", "Collapse sidebar", isRTL)} className="rounded-lg p-1.5 hover:bg-[#1f2d44] text-text-muted transition-colors hover:text-foreground">
              {sidebarCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
            </button>
          ) : (
            <button onClick={() => setMobileSidebarOpen(false)} aria-label={isRTL ? "إغلاق القائمة" : "Close menu"} className="rounded-lg p-1.5 hover:bg-[#1f2d44] text-text-muted transition-colors hover:text-foreground">
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <nav className="flex-1 space-y-1 overflow-y-auto p-3">
          {SIDEBAR_GROUPS.map((group) => (
            <div key={group.labelEn}>
              {(!isDesktop || !sidebarCollapsed) && (
                <p className="admin-sidebar-label">{isRTL ? group.labelAr : group.labelEn}</p>
              )}
              {group.ids.map((id) => {
                const item = SIDEBAR_ITEMS.find((i) => i.id === id);
                if (!item) return null;
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                const expanded = !isDesktop || !sidebarCollapsed;
                const openTickets = stats?.openTickets ?? 0;
                return (
                  <motion.button
                    key={item.id}
                    whileHover={{ x: 4 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={() => { goToTab(item.id); if (!isDesktop) setMobileSidebarOpen(false); }}
                    title={isDesktop && sidebarCollapsed ? bilingual(item.labelAr, item.labelEn, isRTL) : undefined}
                    className={`admin-sidebar-item w-full ${isActive ? "active" : ""}`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    {expanded && <span>{isRTL ? item.labelAr : item.labelEn}</span>}
                    {item.id === "tickets" && openTickets > 0 && expanded && (
                      <span className="ms-auto rounded-full bg-[rgba(244,63,94,0.16)] px-1.5 py-0.5 text-[10px] font-bold text-[#fb7185]">
                        {openTickets > 99 ? "99+" : openTickets}
                      </span>
                    )}
                    {item.id === "tickets" && openTickets > 0 && !expanded && (
                      <span className="admin-nav-badge">{openTickets > 9 ? "9+" : openTickets}</span>
                    )}
                    {/* ✅ ADMIN APPROVAL GATE: the join-request count rides the
                        users tab — the owner sees pending registrations from
                        ANY tab (mirrors the open-tickets pattern above). */}
                    {item.id === "users" && pendingApprovalsCount > 0 && expanded && (
                      <span className="ms-auto rounded-full bg-[rgba(245,158,11,0.18)] px-1.5 py-0.5 text-[10px] font-bold text-amber-300" data-testid="approvals-nav-badge">
                        {pendingApprovalsCount > 99 ? "99+" : pendingApprovalsCount}
                      </span>
                    )}
                    {item.id === "users" && pendingApprovalsCount > 0 && !expanded && (
                      <span className="admin-nav-badge" data-testid="approvals-nav-badge-mini">{pendingApprovalsCount > 9 ? "9+" : pendingApprovalsCount}</span>
                    )}
                  </motion.button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="p-3 border-t border-border">
          <button onClick={() => { navigate("/"); /* NOSONAR: S9383 — react-router navigate is fire-and-forget by framework contract */ if (!isDesktop) setMobileSidebarOpen(false); }} className="admin-sidebar-item w-full text-destructive hover:bg-[rgba(244,63,94,0.08)]">
            <LogOut className="h-4 w-4 shrink-0" />
            {(!isDesktop || !sidebarCollapsed) && <span>{isRTL ? "خروج" : "Exit Admin"}</span>}
          </button>
        </div>
      </motion.aside>

      {/* Main Content */}
      {/* ✅ ROOT FIX (owner report 2026-12-01, mobile edges cut off): a flex
          item defaults to min-width:auto, so the wide admin tables forced
          <main> wider than the phone viewport — EVERY tab stretched past the
          right screen edge and looked clipped. min-w-0 lets this column
          shrink to the real viewport; wide children (tables, long URLs) now
          scroll inside their own overflow-x-auto wrappers instead of
          breaking the page layout. */}
      <div className="min-w-0 flex-1 transition-all" style={{ marginLeft: isDesktop ? collapsedSidebarWidth : 0 }}>
        {/* Mobile top bar with back arrow + hamburger to open the drawer */}
        <div className="sticky top-0 z-30 flex items-center gap-1 border-b border-border bg-[rgba(10,14,23,0.9)] backdrop-blur-xl px-3 py-3 lg:hidden">
          {/* ✅ BACK ARROW (owner report 2026-12-01): one-tap return to the
              previous screen — walks back through visited tabs first, then
              out to the page that led here. Falls back to the dashboard tab
              when /admin was the landing entry (nothing to go back to). */}
          <button
            data-testid="admin-back"
            onClick={goBack}
            aria-label={isRTL ? "رجوع للصفحة السابقة" : "Go back"}
            className="shrink-0 rounded-lg p-2 text-text-secondary transition-colors hover:bg-white/5 hover:text-foreground"
          >
            {isRTL ? <ChevronRight className="h-5 w-5" /> : <ChevronLeft className="h-5 w-5" />}
          </button>
          <button
            data-testid="admin-mobile-menu"
            onClick={() => setMobileSidebarOpen(true)}
            aria-label={isRTL ? "فتح قائمة التحكم" : "Open admin menu"}
            aria-expanded={mobileSidebarOpen}
            className="rounded-lg p-2 text-text-secondary transition-colors hover:bg-white/5 hover:text-foreground"
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="text-sm font-bold text-foreground">
            {(() => { const cur = SIDEBAR_ITEMS.find((i) => i.id === activeTab); return cur ? bilingual(cur.labelAr, cur.labelEn, isRTL) : t("adminPanel"); })()}
          </span>
        </div>
        <div className="mx-auto max-w-[1400px] p-4 sm:p-6 lg:p-8">
          <AnimatePresence mode="wait">
            <motion.div key={activeTab} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }} transition={{ duration: 0.2 }}>

              {/* ═══════════════════ DASHBOARD ═══════════════════ */}
              {activeTab === "dashboard" && (
                <div className="space-y-6">
                  {/* Welcome hero band */}
                  <div className="admin-hero-band px-5 py-6 sm:px-7">
                    <div className="relative z-10 flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <p className="text-xs font-semibold text-[#22d3ee]">{dashGreeting}</p>
                        <h1 className="mt-1 text-2xl font-extrabold text-foreground sm:text-3xl">{isRTL ? "لوحة التحكم" : "Dashboard"}</h1>
                        <p className="mt-1.5 text-sm text-text-muted">{isRTL ? "نظرة عامة على أداء المنصة" : "Platform performance overview"}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-[rgba(17,24,39,0.65)] px-3 py-1.5 text-xs text-text-muted">
                          <CalendarDays className="h-3.5 w-3.5 text-[#22d3ee]" />
                          {todayLabel}
                        </span>
                        <Button variant="outline" size="sm" onClick={() => navigate("/")} className="gap-1.5">
                          <ExternalLink className="h-3.5 w-3.5" />
                          {isRTL ? "عرض الموقع" : "View site"}
                        </Button>
                      </div>
                    </div>
                  </div>

                  {/* Stats Grid */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
                    {[
                      { icon: Users, label: t("totalUsers"), value: (stats?.totalUsers || 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#06b6d4", change: analytics?.newUsers30d },
                      { icon: BookOpen, label: t("totalCourses"), value: (stats?.totalCourses || 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#22d3ee" },
                      { icon: TrendingUp, label: t("totalEnrollments"), value: (stats?.totalEnrollments || 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#10b981", change: analytics?.newEnrollments30d },
                      { icon: DollarSign, label: t("totalRevenue"), value: `${Math.round(stats?.totalRevenue || 0).toLocaleString("en-US")} EGP`, color: "#f59e0b", change: analytics?.revenue30d },
                      { icon: Headphones, label: t("openTickets"), value: (stats?.openTickets || 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#f43f5e" },
                    ].map((stat) => (
                      <motion.div
                        key={stat.label}
                        whileHover={{ y: -4 }}
                        className="admin-stat-card p-5"
                        style={{ "--stat-accent": stat.color, "--stat-accent-rgb": hexToRgb(stat.color) } as CSSProperties}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex h-10 w-10 items-center justify-center rounded-xl" style={{ background: `rgba(${hexToRgb(stat.color)}, 0.12)` }}>
                            <stat.icon className="h-5 w-5" style={{ color: stat.color }} />
                          </div>
                          {stat.change !== undefined && stat.change > 0 && (
                            <span className="flex items-center gap-0.5 rounded-full bg-[rgba(16,185,129,0.12)] px-2 py-0.5 text-[11px] font-semibold text-emerald-500">
                              <ArrowUpRight className="h-3 w-3" />+{Math.round(stat.change).toLocaleString("en-US")}
                            </span>
                          )}
                        </div>
                        <p className="mt-3 text-[1.65rem] font-extrabold leading-tight tracking-tight text-foreground">{stat.value}</p>
                        <p className="mt-1 text-xs text-text-muted">{stat.label}</p>
                      </motion.div>
                    ))}
                  </div>

                  {/* 30-day pulse: revenue chart + quick summary */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                    <div className="admin-panel-card p-5 sm:p-6 lg:col-span-2">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <h3 className="text-base font-semibold text-foreground">{isRTL ? "إيرادات آخر 30 يوماً" : "Revenue — last 30 days"}</h3>
                          <p className="mt-0.5 text-xs text-text-muted">{isRTL ? "المدفوعات المكتملة يوم بيوم" : "Completed payments, day by day"}</p>
                        </div>
                        <span className="rounded-full bg-[rgba(6,182,212,0.12)] px-3 py-1 text-xs font-bold text-[#22d3ee]">
                          {Math.round(analytics?.revenue30d ?? 0).toLocaleString("en-US")} EGP
                        </span>
                      </div>
                      <div className="relative mt-6">
                        <div className="flex h-36 items-end gap-1" dir="ltr" aria-hidden="true">
                          {chartDays.map((d) => (
                            <div key={d.key} className="flex h-full flex-1 flex-col justify-end" title={d.title}>
                              <div className="admin-chart-bar w-full" style={{ height: `${d.pct}%` }} />
                            </div>
                          ))}
                        </div>
                        {revenue30dTotal === 0 && (
                          <p className="absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-xs text-text-faint">
                            {isRTL ? "لا توجد مدفوعات مسجلة في آخر 30 يوماً" : "No recorded payments in the last 30 days"}
                          </p>
                        )}
                      </div>
                      <div className="mt-2 flex justify-between text-[10px] text-text-faint" dir="ltr">
                        <span>{chartStartLabel}</span>
                        <span>{isRTL ? "اليوم" : "Today"}</span>
                      </div>
                    </div>
                    <div className="admin-panel-card p-5 sm:p-6">
                      <h3 className="text-base font-semibold text-foreground">{isRTL ? "نبض آخر 30 يوماً" : "Last 30 days"}</h3>
                      <div className="mt-4 space-y-2.5">
                        {[
                          { icon: Users, label: isRTL ? "مستخدمون جدد" : "New users", value: (analytics?.newUsers30d ?? 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#06b6d4" },
                          { icon: TrendingUp, label: isRTL ? "اشتراكات جديدة" : "New enrollments", value: (analytics?.newEnrollments30d ?? 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#10b981" },
                          { icon: DollarSign, label: isRTL ? "الإيرادات" : "Revenue", value: `${Math.round(analytics?.revenue30d ?? 0).toLocaleString("en-US")} EGP`, color: "#f59e0b" },
                          { icon: PlayCircle, label: isRTL ? "إجمالي الدروس" : "Total lessons", value: (analytics?.totalLessons ?? 0).toLocaleString(isRTL ? "ar-EG" : "en-US"), color: "#8b5cf6" },
                        ].map((row) => (
                          <div key={row.label} className="flex items-center gap-3 rounded-xl border border-border/60 bg-[rgba(15,23,42,0.5)] px-3.5 py-2.5">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg" style={{ background: `rgba(${hexToRgb(row.color)}, 0.12)` }}>
                              <row.icon className="h-4 w-4" style={{ color: row.color }} />
                            </div>
                            <span className="flex-1 text-xs text-text-muted">{row.label}</span>
                            <span className="text-sm font-bold text-foreground">{row.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Quick Actions */}
                  <div>
                    <h3 className="mb-3 text-sm font-semibold text-text-secondary">{isRTL ? "إجراءات سريعة" : "Quick actions"}</h3>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                      {[
                        { icon: BookOpen, label: isRTL ? "إدارة الكورسات" : "Manage Courses", tab: "courses", color: "#06b6d4" },
                        { icon: Users, label: isRTL ? "إدارة المستخدمين" : "Manage Users", tab: "users", color: "#10b981" },
                        { icon: Newspaper, label: isRTL ? "المقالات" : "Articles", tab: "articles", color: "#f59e0b" },
                        { icon: Headphones, label: isRTL ? "التذاكر" : "Tickets", tab: "tickets", color: "#f43f5e" },
                        { icon: FileText, label: isRTL ? "تعديل المحتوى" : "Edit Content", tab: "cms", color: "#8b5cf6" },
                        { icon: Palette, label: isRTL ? "تخصيص الثيم" : "Customize Theme", tab: "themes", color: "#38bdf8" },
                      ].map((action) => (
                        <motion.button
                          key={action.tab}
                          whileHover={{ y: -3 }}
                          whileTap={{ scale: 0.98 }}
                          onClick={() => goToTab(action.tab)}
                          className="admin-quick-action group p-5 text-start"
                          style={{ "--stat-accent-rgb": hexToRgb(action.color) } as CSSProperties}
                        >
                          <div className="flex items-center justify-between">
                            <div className="flex h-11 w-11 items-center justify-center rounded-xl" style={{ background: `rgba(${hexToRgb(action.color)}, 0.12)` }}>
                              <action.icon className="h-5 w-5" style={{ color: action.color }} />
                            </div>
                            <ArrowUpRight className="qa-arrow h-4 w-4" style={{ color: action.color }} />
                          </div>
                          <p className="mt-4 text-sm font-semibold text-foreground">{action.label}</p>
                        </motion.button>
                      ))}
                    </div>
                  </div>

                  {/* Recent Activity: newest users + latest payments (real data) */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className="admin-panel-card p-5 sm:p-6">
                      <div className="mb-2 flex items-center justify-between">
                        <h3 className="text-base font-semibold text-foreground">{isRTL ? "أحدث المستخدمين" : "Newest users"}</h3>
                        <button onClick={() => goToTab("users")} className="text-xs font-medium text-[#22d3ee] hover:underline">
                          {isRTL ? "عرض الكل" : "View all"}
                        </button>
                      </div>
                      <div className="space-y-1">
                        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                        {allUsers.slice(0, 5).map((u: any) => (
                          <div key={u.id} className="flex items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-[rgba(15,23,42,0.6)]">
                            <div
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold"
                              style={{ background: `rgba(${hexToRgb(AVATAR_COLORS[u.id % AVATAR_COLORS.length])}, 0.15)`, color: AVATAR_COLORS[u.id % AVATAR_COLORS.length] }}
                            >
                              {(u.name || u.username || "?").charAt(0).toUpperCase()}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm text-foreground">{u.name || u.username}</p>
                              <p className="truncate text-xs text-text-faint">{u.email || "—"}</p>
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-1">
                              <Badge variant="outline" className="border-border text-[10px] text-text-faint">{u.role}</Badge>
                              <span className="text-[10px] text-text-faint">{u.createdAt ? new Date(u.createdAt).toLocaleDateString(localeTag) : "—"}</span>
                            </div>
                          </div>
                        ))}
                        {allUsers.length === 0 && <p className="py-8 text-center text-sm text-text-faint">{isRTL ? "لا يوجد مستخدمون بعد" : "No users yet"}</p>}
                      </div>
                    </div>
                    <div className="admin-panel-card p-5 sm:p-6">
                      <div className="mb-2 flex items-center justify-between">
                        <h3 className="text-base font-semibold text-foreground">{isRTL ? "آخر المدفوعات" : "Latest payments"}</h3>
                        <button onClick={() => goToTab("payments")} className="text-xs font-medium text-[#22d3ee] hover:underline">
                          {isRTL ? "عرض الكل" : "View all"}
                        </button>
                      </div>
                      <div className="space-y-1">
                        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                        {allPayments.slice(0, 5).map((p: any) => (
                          <div key={p.id} className="flex items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-[rgba(15,23,42,0.6)]">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[rgba(245,158,11,0.12)]">
                              <DollarSign className="h-4 w-4 text-[#f59e0b]" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-bold text-foreground">{Number(p.amount).toLocaleString("en-US")} {p.currency}</p>
                              <p className="truncate text-xs text-text-faint">{p.provider}{p.createdAt ? ` · ${new Date(p.createdAt).toLocaleDateString(localeTag)}` : ""}</p>
                            </div>
                            <Badge className={`border-0 text-[10px] ${paymentStatusBadgeClass[p.status] ?? "bg-[rgba(148,163,184,0.15)] text-text-muted"}`}>{p.status}</Badge>
                          </div>
                        ))}
                        {allPayments.length === 0 && <p className="py-8 text-center text-sm text-text-faint">{isRTL ? "لا توجد مدفوعات بعد" : "No payments yet"}</p>}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* ═══════════════════ USERS ═══════════════════ */}
              {activeTab === "users" && (
                <div className="space-y-6">
                  <div className="flex items-center justify-between">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{t("totalUsers")}</h1>
                      <p className="text-sm text-text-muted mt-1">{usersData?.total ?? allUsers.length} {isRTL ? "مستخدم" : "users"}</p>
                    </div>
                  </div>

                  {/* ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): the
                      owner's authority over who enters the platform — approve
                      or reject every registration before it can sign in. */}
                  <div
                    id="pending-approvals"
                    className={`scroll-mt-24 rounded-xl border border-amber-500/30 bg-[rgba(245,158,11,0.04)] overflow-hidden transition-shadow duration-500 ${
                      approvalsHighlight
                        ? "ring-2 ring-amber-400/80 shadow-[0_0_0_6px_rgba(245,158,11,0.18)] border-amber-400/70"
                        : ""
                    }`}
                    data-testid="approvals-card"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/20 px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Hourglass className="h-4 w-4 text-amber-300" />
                        <h2 className="text-sm font-bold text-foreground">
                          {isRTL ? "طلبات الانضمام بانتظار موافقتك" : "Join requests awaiting your approval"}
                        </h2>
                        {pendingApprovalsCount > 0 && (
                          <span className="rounded-full bg-[rgba(245,158,11,0.18)] px-2 py-0.5 text-[11px] font-bold text-amber-300" data-testid="approvals-card-count">
                            {pendingApprovalsCount}
                          </span>
                        )}
                        {/* ✅ BULK DECISIONS: select-all — one checkbox grabs the
                            WHOLE visible queue (up to 200) for a one-shot
                            approve/reject (owner directive 2026-12-01). */}
                        {pendingApprovals.length > 0 && (
                          <div
                            className="ms-1 flex items-center gap-1.5 text-xs font-medium text-text-secondary select-none"
                            data-testid="approval-select-all-label"
                          >
                            <Checkbox
                              data-testid="approval-select-all"
                              checked={approvalSelectAllState}
                              onCheckedChange={() => toggleAllApprovalSelection()}
                              aria-label={isRTL ? "تحديد كل الطلبات المعروضة" : "Select all displayed requests"}
                              className="size-4 rounded border-amber-400/60 bg-[rgba(245,158,11,0.05)] transition-all data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-400 data-[state=checked]:text-[#04121c] data-[state=checked]:shadow-[0_0_8px_rgba(245,158,11,0.55)]"
                            />
                            <button
                              type="button"
                              onClick={() => toggleAllApprovalSelection()}
                              className="cursor-pointer hover:text-foreground"
                            >
                              {isRTL ? "تحديد الكل" : "Select all"}
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {/* ✅ OWNER SWITCH (owner request 2026-12-01): turn the
                            whole approval gate ON/OFF from the dashboard.
                            ON (default): registrations need your approval.
                            OFF: registrations enter directly; rejected accounts
                            stay blocked. Server-enforced + instant (auth caches
                            evicted on flip).
                            ✅ PROFESSIONAL GLOW (owner report 2026-12-01): the
                            control is now unmissable at a glance — when the
                            gate is ENFORCING, the whole card, the live status
                            dot and the switch itself glow amber; OFF is plain
                            gray. No more hunting for a dim circle. */}
                        <div
                          className={`flex items-center gap-3 rounded-xl border px-3.5 py-2 transition-all duration-300 ${
                            gateEnabled
                              ? "border-amber-400/50 bg-[rgba(245,158,11,0.08)] shadow-[0_0_16px_rgba(245,158,11,0.16),inset_0_0_10px_rgba(245,158,11,0.05)]"
                              : "border-border bg-background/60"
                          }`}
                          data-testid="approval-gate-switch"
                        >
                          {/* Live status dot — pulses while the gate enforces */}
                          <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
                            {gateEnabled && (
                              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-50" />
                            )}
                            <span
                              className={`relative inline-flex h-2.5 w-2.5 rounded-full transition-colors ${
                                gateEnabled ? "bg-amber-400 shadow-[0_0_8px_rgba(245,158,11,0.9)]" : "bg-slate-600"
                              }`}
                            />
                          </span>
                          <div className="leading-tight">
                            <p
                              className={`text-xs font-bold transition-colors ${
                                gateEnabled ? "text-amber-300" : "text-text-secondary"
                              }`}
                              data-testid="approval-gate-state"
                            >
                              {approvalGateStateText(gateEnabled, isRTL)}
                            </p>
                            <p className="text-[10px] text-text-muted">
                              {approvalGateHintText(gateEnabled, isRTL)}
                            </p>
                          </div>
                          <Switch
                            checked={gateEnabled}
                            onCheckedChange={(v) => setGateMutation.mutate({ enabled: v })}
                            disabled={gateLoading || setGateMutation.isPending}
                            aria-label={isRTL ? "تفعيل/تعطيل بوابة الموافقة" : "Toggle the approval gate"}
                            className={
                              gateEnabled
                                ? "data-[state=checked]:bg-amber-400 ring-1 ring-amber-300/60 data-[state=checked]:shadow-[0_0_14px_rgba(245,158,11,0.65)]"
                                : "data-[state=unchecked]:bg-input"
                            }
                          />
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          className="border-amber-500/40 text-amber-200 hover:bg-amber-500/10"
                          data-testid="enable-approval-notifications"
                          onClick={async () => {
                            const perm = await requestDeviceNotificationPermission();
                            if (perm === "granted") {
                              playApprovalChime();
                              toast.success(isRTL ? "تم تفعيل تنبيهات الجهاز والصوت — سيصلك إشعار فور تسجيل أي مستخدم" : "Device notifications + sound enabled — you'll be alerted on every registration");
                            } else {
                              toast.info(isRTL ? "لم يُسمح بإشعارات الجهاز — سيصلك التنبيه داخل المنصة مع الصوت فقط" : "Device notifications not granted — in-app alerts with sound will still fire");
                            }
                          }}
                        >
                          <BellRing className="h-4 w-4" />
                          {isRTL ? "تفعيل صوت وتنبيهات الجهاز" : "Enable sound + device alerts"}
                        </Button>
                      </div>
                    </div>
                    {/* ✅ OWNER SWITCH: when the gate is OFF the queue header
                        must say so — otherwise an empty pending list reads like
                        a broken pipeline instead of a deliberate open door. */}
                    {!gateEnabled && (
                      <div className="border-b border-cyan-500/20 bg-[rgba(6,182,212,0.06)] px-4 py-2 text-xs leading-relaxed text-cyan-300" data-testid="approval-gate-off-banner">
                        {isRTL
                          ? "البوابة معطّلة حالياً: أي حساب يسجّل الآن يدخل المنصة مباشرة بدون انتظار موافقتك — والحسابات المعلّقة القديمة تقدر تدخل هي كمان. الحسابات المرفوضة تبقى ممنوعة، وإعادة تفعيل البوابة توقف الدخول المباشر فوراً."
                          : "The gate is OFF: anyone who signs up now enters the platform immediately — including previously pending accounts. Rejected accounts stay blocked, and switching the gate back ON stops direct entry instantly."}
                      </div>
                    )}
                    {/* ✅ EMAIL DELIVERY VISIBILITY: the alert-email verdict is
                        shown ON the approval card — a failed send is never
                        silent again (reason straight from the provider). */}
                    {pendingApprovalsCount > 0 && lastAlertOutcome && (
                      <div
                        className={`flex flex-wrap items-center gap-2 border-b px-4 py-2 text-xs ${
                          lastAlertOutcome.ok
                            ? "border-emerald-500/20 bg-[rgba(16,185,129,0.06)] text-emerald-300"
                            : "border-red-500/30 bg-[rgba(239,68,68,0.08)] text-red-300"
                        }`}
                        data-testid="approval-email-verdict"
                      >
                        {lastAlertOutcome.ok ? (
                          <>
                            <span className="font-bold">✅ بريد التنبيه أُرسل فعلاً</span>
                            <span className="text-text-muted">
                              إلى {lastAlertOutcome.toMasked} — تحقق من صندوق الوارد ومجلد البريد غير المرغوب، أو اعتمد من هذه اللوحة مباشرة.
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="font-bold">⚠️ فشل إرسال بريد التنبيه</span>
                            <span className="text-text-muted">
                              ({lastAlertOutcome.providerStatus || "غير معروف"}) {lastAlertOutcome.reason || "سبب غير معروف"} — اعتمد/ارفض من هذه اللوحة مباشرة، أو أصلح إعدادات مزوّد البريد.
                            </span>
                            <button
                              type="button"
                              className="ms-auto rounded-md border border-red-400/40 px-2 py-0.5 font-bold text-red-200 transition-colors hover:bg-red-500/10"
                              onClick={() => {
                                const first = pendingApprovals[0];
                                if (first) resendApprovalEmailMutation.mutate({ userId: first.id });
                              }}
                            >
                              إعادة الإرسال
                            </button>
                          </>
                        )}
                      </div>
                    )}
                    {recentEmailOutcomes.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-amber-500/10 bg-[rgba(245,158,11,0.03)] px-4 py-1.5 text-[11px] text-text-muted" data-testid="email-delivery-ledger">
                        <span className="font-bold text-text-secondary">سجل توصيل البريد (الأحدث أولاً):</span>
                        {recentEmailOutcomes.map((r) => (
                          <span key={r.id} className={r.ok ? "text-emerald-400/80" : "text-red-400/80"}>
                            {r.ok ? "✅" : "❌"} {r.class} → {r.toMasked}{r.providerStatus ? ` [${r.providerStatus}]` : ""}
                          </span>
                        ))}
                        {emailDeliveryLog?.fromEmail && (
                          <span className="ms-auto">المُرسِل: {emailDeliveryLog.fromEmail}</span>
                        )}
                      </div>
                    )}
                    {pendingApprovals.length === 0 ? (
                      <p className="px-4 py-5 text-sm text-text-muted" data-testid="approvals-empty">
                        {isRTL
                          ? "لا توجد طلبات معلّقة حالياً — كل التسجيلات الجديدة ستظهر هنا فور حدوثها مع إشعار صوتي."
                          : "No pending requests right now — new registrations will appear here instantly with a sound alert."}
                      </p>
                    ) : (
                      <>
                        {/* ✅ BULK DECISIONS — FLOATING ACTION BAR (owner report
                            2026-12-01, "مش قادر أختار كذا يوزر وأطبق عليهم"):
                            the toolbar used to be an INLINE row above the queue —
                            every first selection inserted ~50px and shifted the
                            whole list under the finger mid-tap. It is now a
                            viewport-fixed bar (portaled to <body> so no ancestor
                            containment can trap it): ZERO layout shift, the
                            queue holds still while ticking rows, and the
                            approve/reject actions stay thumb-reachable at the
                            bottom on every screen size (Gmail-style). */}
                        {selectedApprovalCount > 0 &&
                          createPortal(
                            <div
                              className="fixed inset-x-3 bottom-3 z-[45] flex items-center gap-2 rounded-2xl border border-emerald-500/45 bg-[rgba(5,16,12,0.94)] px-3.5 py-2.5 shadow-[0_12px_40px_rgba(0,0,0,0.6)] backdrop-blur-xl sm:inset-x-auto sm:left-1/2 sm:right-auto sm:w-[min(94%,620px)] sm:-translate-x-1/2"
                              data-testid="bulk-approval-toolbar"
                              style={{ marginBottom: "env(safe-area-inset-bottom, 0px)" }}
                            >
                              <span
                                className="whitespace-nowrap text-xs font-bold text-emerald-300"
                                data-testid="bulk-selection-count"
                              >
                                {isRTL ? `تم تحديد ${selectedApprovalCount}` : `${selectedApprovalCount} selected`}
                              </span>
                              <div className="ms-auto flex items-center gap-2">
                                <Button
                                  size="sm"
                                  className="bg-emerald-600 text-[#04121c] hover:bg-emerald-500"
                                  data-testid="bulk-approve-btn"
                                  disabled={bulkApproveMutation.isPending || bulkRejectMutation.isPending}
                                  onClick={bulkApproveSelected}
                                >
                                  {bulkApproveMutation.isPending ? (
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                  ) : (
                                    <UserCheck className="h-4 w-4" />
                                  )}
                                  {isRTL ? `قبول (${selectedApprovalCount})` : `Approve (${selectedApprovalCount})`}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="border-red-500/40 text-red-300 hover:bg-red-500/10"
                                  data-testid="bulk-reject-btn"
                                  disabled={bulkApproveMutation.isPending || bulkRejectMutation.isPending}
                                  onClick={bulkRejectSelected}
                                >
                                  {bulkRejectMutation.isPending ? (
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                  ) : (
                                    <UserX className="h-4 w-4" />
                                  )}
                                  {isRTL ? `رفض (${selectedApprovalCount})` : `Reject (${selectedApprovalCount})`}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="text-text-muted hover:text-amber-200"
                                  data-testid="bulk-clear-selection-btn"
                                  disabled={bulkApproveMutation.isPending || bulkRejectMutation.isPending}
                                  onClick={clearApprovalSelection}
                                >
                                  {isRTL ? "إلغاء" : "Clear"}
                                </Button>
                              </div>
                            </div>,
                            document.body,
                          )}
                        <ul className="divide-y divide-border/50">
                          {pendingApprovals.map((u) => (
                            <li key={u.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3" data-testid={`approval-row-${u.username}`}>
                              <div className="flex items-center gap-3">
                                {/* ✅ BULK DECISIONS: per-row selection checkbox —
                                    tap any subset of the queue, then one button
                                    decides them all. */}
                                <Checkbox
                                  data-testid={`approval-check-${u.username}`}
                                  checked={selectedApprovalIds.has(u.id)}
                                  onCheckedChange={() => toggleApprovalSelection(u.id)}
                                  aria-label={isRTL ? `تحديد الطلب ${u.name || u.username}` : `Select request ${u.name || u.username}`}
                                  className="size-4 rounded border-amber-400/60 bg-[rgba(245,158,11,0.05)] transition-all data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-400 data-[state=checked]:text-[#04121c] data-[state=checked]:shadow-[0_0_8px_rgba(245,158,11,0.55)]"
                                />
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[rgba(245,158,11,0.12)] text-xs font-bold text-amber-300">{(u.name || u.username || "?").charAt(0).toUpperCase()}</div>
                              {/* ✅ MOBILE FIX (owner report 2026-12-02, "users tab cropped
                                  on phone"): the text block had no min-w-0, so a long
                                  unbreakable email token pushed the row wider than the
                                  card and the card's overflow-hidden CLIPPED it. min-w-0
                                  lets the block shrink to the real row width. */}
                              <div className="min-w-0 flex-1">
                                <p className="text-sm font-medium text-foreground">
                                  {u.name || u.username}
                                  {/* ✅ ROOT-CURE (2026-11-26): the queue tells the
                                      owner the registrant already finished THEIR
                                      part — "email confirmed but can't enter"
                                      reports diagnose at a glance: only the
                                      approval click remains. */}
                                  {u.emailVerifiedAt && (
                                    <span className="ms-2 inline-flex items-center rounded-full border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                                      {isRTL ? "البريد مؤكد ✓" : "Email confirmed ✓"}
                                    </span>
                                  )}
                                </p>
                                {/* ✅ MOBILE FIX: break-all lets long email tokens wrap
                                    inside a 320px row instead of overflowing/clipping. */}
                                <p className="text-xs text-text-faint break-all">
                                  @{u.username}{u.email ? ` · ${u.email}` : ""}{u.createdAt ? ` · ${formatDate(u.createdAt, lang)}` : ""}
                                </p>
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              <Button
                                size="sm"
                                className="bg-emerald-600 text-[#04121c] hover:bg-emerald-500"
                                disabled={approveUserMutation.isPending}
                                data-testid={`approve-${u.username}`}
                                onClick={() => approveUserMutation.mutate({ userId: u.id })}
                              >
                                <UserCheck className="h-4 w-4" />
                                {isRTL ? "قبول" : "Approve"}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="border-red-500/40 text-red-300 hover:bg-red-500/10"
                                disabled={rejectUserMutation.isPending}
                                data-testid={`reject-${u.username}`}
                                onClick={() => {
                                  if (!window.confirm(isRTL
                                    ? "رفض الطلب سيمنع هذا الحساب من الدخول نهائياً ويوقف أي جلسة نشطة له. متأكد؟"
                                    : "Rejecting will permanently block this account from signing in and kill any active session. Continue?")) return;
                                  rejectUserMutation.mutate({ userId: u.id });
                                }}
                              >
                                <UserX className="h-4 w-4" />
                                {isRTL ? "رفض" : "Reject"}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-text-muted hover:text-amber-200"
                                disabled={resendApprovalEmailMutation.isPending}
                                aria-label={isRTL ? "إعادة إرسال بريد الموافقة إلى صندوقك" : "Re-send the approval email to your inbox"}
                                title={isRTL ? "إعادة إرسال بريد الموافقة إلى صندوقك" : "Re-send the approval email to your inbox"}
                                onClick={() => resendApprovalEmailMutation.mutate({ userId: u.id })}
                              >
                                <MailPlus className="h-4 w-4" />
                              </Button>
                            </div>
                          </li>
                        ))}
                        </ul>
                      </>
                    )}
                  </div>

                  {/* ✅ RESPONSIVE TABLE (owner report 2026-12-01): the 6-column
                      users table is wider than a phone viewport — it now
                      scrolls INSIDE its card (overflow-x-auto + min-w) and the
                      low-priority "Joined" column hides below sm, so the page
                      edges stay clean on every screen size. */}
                  <div className="rounded-xl border border-border bg-primary overflow-hidden">
                    <div className="overflow-x-auto">
                    <table className="w-full min-w-[720px] text-start text-sm sm:min-w-[880px]">
                      <thead>
                        <tr className="border-b border-border bg-[#0d1117]">
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "المستخدم" : "User"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{t("email")}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{t("role")}</th>
                          <th className="hidden p-4 text-text-muted text-start font-medium sm:table-cell">{isRTL ? "تاريخ التسجيل" : "Joined"}</th>
                          {/* ✅ ROOT-CURE (owner report 2026-11-26): the gate state
                              is now visible on EVERY row — a pending user can no
                              longer masquerade as a done account (the exact blind
                              spot behind the "admin confirmed his email but the
                              site asks him to log in every time" report). */}
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "حالة الدخول" : "Entry status"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "إجراءات" : "Actions"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                        {(allUsers || []).map((u: any) => (
                          <tr key={u.id} className="border-b border-border/50 hover:bg-[rgba(6,182,212,0.02)] transition-colors">
                            <td className="p-4">
                              <div className="flex items-center gap-3">
                                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[rgba(6,182,212,0.1)] text-xs font-bold text-accent-secondary">{(u.name || u.username || "?").charAt(0).toUpperCase()}</div>
                                <div>
                                  <p className="text-sm font-medium text-foreground">{u.name || u.username}</p>
                                  <p className="text-xs text-text-faint">@{u.username}</p>
                                </div>
                              </div>
                            </td>
                            <td className="break-words p-4 text-text-muted">{u.email || "—"}</td>
                            <td className="p-4">
                              <Select value={u.role} onValueChange={(val) => updateUserRole.mutate({ userId: u.id, role: val as "user" | "admin" })}>
                                <SelectTrigger className="w-28 border-border bg-background text-foreground text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent className="border-border bg-primary">
                                  <SelectItem value="user" className="text-foreground">{bilingual("مستخدم", "User", isRTL)}</SelectItem>
                                  <SelectItem value="admin" className="text-foreground">{bilingual("أدمن", "Admin", isRTL)}</SelectItem>
                                </SelectContent>
                              </Select>
                            </td>
                            <td className="hidden p-4 text-text-faint text-xs sm:table-cell">{u.createdAt ? formatDate(u.createdAt, lang) : "—"}</td>
                            <td className="p-4">
                              <UserApprovalGateCell user={u} isRTL={isRTL} approvePending={approveUserMutation.isPending} onApprove={(userId) => approveUserMutation.mutate({ userId })} />
                            </td>
                            <td className="p-4">
                              <UserRoleGateCell user={u} isRTL={isRTL} pendingIds={pendingApprovalIds} reopenPending={reopenApprovalMutation.isPending} onReopen={(userId) => reopenApprovalMutation.mutate({ userId })} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </div>
                  {(usersData?.total ?? 0) > 20 && (
                    <div className="flex items-center justify-center gap-2">
                      <Button size="sm" variant="outline" disabled={usersPage <= 1} onClick={() => setUsersPage((p) => Math.max(1, p - 1))} className="h-8 border-border">
                        <ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Previous"}
                      </Button>
                      <span className="text-xs text-text-muted">{usersPage}</span>
                      <Button size="sm" variant="outline" disabled={usersPage * 20 >= (usersData?.total ?? 0)} onClick={() => setUsersPage((p) => p + 1)} className="h-8 border-border">
                        {isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ COURSES ═══════════════════ */}
              {activeTab === "courses" && (
                <div className="space-y-6">
                  <div className="flex items-start justify-between gap-4 flex-wrap">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{isRTL ? "إدارة الكورسات" : "Course Management"}</h1>
                      <p className="text-sm text-text-muted mt-1">{(coursesData as { total?: number } | undefined)?.total ?? allCourses.length} {isRTL ? "كورس" : "courses"}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" onClick={() => setShowCats(true)} className="border-border text-accent-secondary hover:bg-[rgba(6,182,212,0.06)]" data-testid="manage-categories">
                        <FolderTree className="h-4 w-4 mr-1" />{isRTL ? "التصنيفات" : "Categories"}
                      </Button>
                      <Button onClick={() => setShowCourseForm(true)} className="bg-[#06b6d4] text-background hover:bg-[#0891b2]">
                        <Plus className="h-4 w-4 mr-1" />{isRTL ? "كورس جديد" : "New Course"}
                      </Button>
                    </div>
                  </div>

                  {/* ═══ YouTube playlist AUTO-SYNC — the course mirrors the channel ═══ */}
                  <div className="rounded-xl border border-border bg-primary p-5 space-y-4" data-testid="yt-sync-panel">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[rgba(244,63,94,0.12)]">
                          <YoutubeIcon className="h-5 w-5 text-[#ff5f57]" />
                        </div>
                        <div>
                          <h2 className="text-base font-semibold text-foreground">{isRTL ? "مزامنة بلاي ليست اليوتيوب" : "YouTube Playlist Sync"}</h2>
                          <p className="mt-0.5 text-xs text-text-muted">
                            {isRTL
                              ? "أي فيديو جديد على اليوتيوب يظهر هنا تلقائياً بنفس الاسم الحرفي خلال دقائق — والغلاف يتبع أول فيديو. العناوين من يوتيوب نفسه (oEmbed) — ممنوع أي عنوان مبتكر."
                              : "Any new YouTube video appears here automatically under its exact name within minutes — the cover follows the first video. Titles come from YouTube itself (oEmbed) — nothing invented."}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          className="bg-[#06b6d4] text-background hover:bg-[#0891b2]"
                          data-testid="yt-sync-now"
                          onClick={() => syncPlaylistNow.mutate({ replace: false })}
                          disabled={syncPlaylistNow.isPending}
                        >
                          {syncPlaylistNow.isPending
                            ? <><Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />{isRTL ? "جارٍ السحب..." : "Syncing…"}</>
                            : <><RefreshCw className="mr-1 h-3.5 w-3.5" />{isRTL ? "مزامنة الآن" : "Sync now"}</>}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="border-[rgba(244,63,94,0.4)] text-[#fb7185] hover:bg-[rgba(244,63,94,0.08)]"
                          data-testid="yt-sync-full"
                          onClick={() => {
                            if (window.confirm(
                              isRTL
                                ? "⚠️ المزامنة الكاملة تحذف أي درس في الكورس ليس فيديو حقيقياً من البلاي ليست (تقدم الفيديوهات الحقيقية يظل محفوظاً). متأكد؟"
                                : "⚠️ Full sync deletes any lesson that is not a real playlist video (progress for real videos is kept). Continue?",
                            )) {
                              syncPlaylistNow.mutate({ replace: true });
                            }
                          }}
                          disabled={syncPlaylistNow.isPending}
                        >
                          <Trash2 className="mr-1 h-3.5 w-3.5" />{isRTL ? "مزامنة كاملة + تنظيف" : "Full sync + cleanup"}
                        </Button>
                      </div>
                    </div>

                    {/* Status row */}
                    {ytSync && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <div className="rounded-lg border border-border/70 bg-background p-3">
                          <p className="text-[10px] uppercase tracking-wider text-text-faint">{isRTL ? "آخر مزامنة" : "Last sync"}</p>
                          <p className="mt-1 text-sm font-medium text-foreground">
                            {ytSync.state?.lastSuccessAt
                              ? new Date(ytSync.state.lastSuccessAt).toLocaleString(localeTag, { dateStyle: "short", timeStyle: "short" })
                              : bilingual("لم تبدأ بعد", "not yet", isRTL)}
                          </p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-background p-3">
                          <p className="text-[10px] uppercase tracking-wider text-text-faint">{isRTL ? "فيديوهات البلاي ليست" : "Playlist videos"}</p>
                          <p className="mt-1 text-sm font-medium text-foreground">{ytSync.state?.videosFound ?? "—"}</p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-background p-3">
                          <p className="text-[10px] uppercase tracking-wider text-text-faint">{isRTL ? "دروس حقيقية / إجمالي" : "Real lessons / total"}</p>
                          <p className="mt-1 text-sm font-medium text-foreground">{ytSync.youtubeLessonCount} / {ytSync.lessonCount}</p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-background p-3">
                          <p className="text-[10px] uppercase tracking-wider text-text-faint">{isRTL ? "الغلاف الحالي" : "Current cover"}</p>
                          {ytSync.cover ? (
                            <img src={ytSync.cover} alt="cover" className="mt-1 h-10 w-16 rounded object-cover" onError={(e) => { e.currentTarget.style.opacity = "0.25"; }} />
                          ) : (
                            <p className="mt-1 flex items-center gap-1 text-sm text-text-muted"><ImageOff className="h-3.5 w-3.5" />{isRTL ? "بدون غلاف" : "no cover"}</p>
                          )}
                        </div>
                      </div>
                    )}

                    {ytSync?.state?.lastError && (
                      <p className="text-xs text-amber-400/90">
                        ⚠️ {isRTL ? "آخر خطأ سحب: " : "Last fetch error: "}<span dir="ltr">{ytSync.state.lastError}</span>
                        {isRTL ? " — الإعادة التلقائية كل 15 دقيقة، والمحتوى الحالي محفوظ." : " — auto-retry every 15 min; current content is preserved."}
                      </p>
                    )}

                    {/* Playlist link */}
                    {ytSync?.playlistUrl && (
                      <p className="break-all text-xs text-text-muted" dir="ltr">
                        <span className="inline-flex items-center gap-1">
                          <ExternalLink className="h-3 w-3" />
                          <a href={ytSync.playlistUrl} target="_blank" rel="noopener noreferrer" className="text-accent-secondary hover:underline">{ytSync.playlistUrl}</a>
                        </span>
                      </p>
                    )}

                    {/* Policy toggles */}
                    {ytSync && (
                      <div className="flex flex-wrap gap-x-8 gap-y-3 border-t border-border/60 pt-3">
                        <div className="flex items-center gap-2">
                          <Switch checked={ytSync.settings?.autoImport} onCheckedChange={(v) => toggleSyncSetting("autoImport", v)} data-testid="yt-auto-import" />
                          <Label className="text-xs text-text-muted">{isRTL ? "استيراد تلقائي للفيديوهات الجديدة (كل 15 دقيقة)" : "Auto-import new videos (every 15 min)"}</Label>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch checked={ytSync.settings?.autoImportFree} onCheckedChange={(v) => toggleSyncSetting("autoImportFree", v)} />
                          <Label className="text-xs text-text-muted">{isRTL ? "الفيديوهات المستوردة مجانية لأي مستخدم مسجل" : "Imported videos are free for signed-in users"}</Label>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch checked={ytSync.settings?.autoCover} onCheckedChange={(v) => toggleSyncSetting("autoCover", v)} />
                          <Label className="text-xs text-text-muted">{isRTL ? "الغلاف يتبع صورة أول فيديو في اليوتيوب" : "Cover follows the first video's thumbnail"}</Label>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {(allCourses || []).map((course: CourseItem) => (
                      <motion.div key={course.id} whileHover={{ y: -4 }} className="rounded-xl border border-border bg-primary overflow-hidden">
                        <div className="h-32 bg-background relative">
                          {course.thumbnailUrl ? (
                            <img src={course.thumbnailUrl} alt={lang === "en" ? course.titleEn : course.titleAr} className="w-full h-full object-cover" />
                          ) : (
                            <div className="flex items-center justify-center h-full"><BookOpen className="h-8 w-8 text-[#1f2d44]" /></div>
                          )}
                          <div className="absolute top-2 right-2 flex gap-1">
                            {course.isPublished && <Badge className="bg-[rgba(16,185,129,0.15)] text-emerald-500 text-[10px]">{isRTL ? "منشور" : "Published"}</Badge>}
                            {course.isFeatured && <Badge className="bg-[rgba(245,158,11,0.15)] text-amber-500 text-[10px]">{isRTL ? "مميز" : "Featured"}</Badge>}
                          </div>
                        </div>
                        <div className="p-4 space-y-3">
                          <h3 className="text-sm font-semibold text-foreground truncate">{lang === "en" ? course.titleEn : course.titleAr}</h3>
                          <div className="flex items-center justify-between text-xs text-text-muted">
                            <span>{course.price} {course.currency}</span>
                            <span>{course.studentCount} {isRTL ? "طالب" : "students"}</span>
                          </div>
                          <div className="flex gap-2">
                            <Button size="sm" variant="ghost" className="flex-1 text-xs text-accent-secondary hover:bg-[rgba(6,182,212,0.05)]" onClick={() => {
                              const newPublished = !course.isPublished;
                              updateCourse.mutate({ id: course.id, isPublished: newPublished });
                            }}>
                              <Eye className="h-3 w-3 mr-1" />
                              {course.isPublished ? bilingual("إخفاء", "Hide", isRTL) : bilingual("نشر", "Publish", isRTL)}
                            </Button>
                            <Button size="sm" variant="ghost" className="flex-1 text-xs text-amber-500 hover:bg-[rgba(245,158,11,0.05)]" onClick={() => {
                              updateCourse.mutate({ id: course.id, isFeatured: !course.isFeatured });
                            }}>
                              <Zap className="h-3 w-3 mr-1" />
                              {course.isFeatured ? bilingual("إزالة التميز", "Unfeature", isRTL) : bilingual("تمييز", "Feature", isRTL)}
                            </Button>
                          </div>
                          <div className="flex gap-2">
                            <Button size="sm" variant="ghost" className="flex-1 text-xs text-emerald-500 hover:bg-[rgba(16,185,129,0.05)]" onClick={() => setLessonsCourse(course)}>
                              <PlayCircle className="h-3 w-3 mr-1" />
                              {isRTL ? "الدروس" : "Lessons"}
                            </Button>
                            <Button size="sm" variant="ghost" className="flex-1 text-xs text-violet-400 hover:bg-[rgba(139,92,246,0.08)]" onClick={() => { setRosterCourse(course); setRosterStatus("all"); setRosterSearch(""); setGrantQuery(""); }} data-testid={`roster-${course.id}`}>
                              <GraduationCap className="h-3 w-3 mr-1" />
                              {isRTL ? "الطلاب" : "Students"}
                            </Button>
                          </div>
                          <div className="flex gap-2">
                            <Button size="sm" variant="ghost" className="flex-1 text-xs text-destructive hover:bg-[rgba(244,63,94,0.08)]" onClick={() => {
                              if (window.confirm(isRTL ? "⚠️ حذف الكورس سيحذف كل دروسه وتسجيلاته. متأكد؟" : "⚠️ Deleting this course removes all its lessons and enrollments. Continue?")) {
                                deleteCourse.mutate({ id: course.id });
                              }
                            }}>
                              <Trash2 className="h-3 w-3 mr-1" />
                              {isRTL ? "حذف" : "Delete"}
                            </Button>
                          </div>
                        </div>
                      </motion.div>
                    ))}
                  </div>
                  {((coursesData as { total?: number } | undefined)?.total ?? 0) > 20 && (
                    <div className="flex items-center justify-center gap-2">
                      <Button size="sm" variant="outline" disabled={coursesPage <= 1} onClick={() => setCoursesPage((p) => Math.max(1, p - 1))} className="h-8 border-border">
                        <ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Previous"}
                      </Button>
                      <span className="text-xs text-text-muted">{coursesPage}</span>
                      <Button size="sm" variant="outline" disabled={coursesPage * 20 >= ((coursesData as { total?: number } | undefined)?.total ?? 0)} onClick={() => setCoursesPage((p) => p + 1)} className="h-8 border-border">
                        {isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ TICKETS ═══════════════════ */}
              {activeTab === "articles" && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2 className="text-lg font-bold text-foreground">{isRTL ? "إدارة المقالات" : "Manage Articles"}</h2>
                    <Button onClick={() => openArticleForm()} className="bg-[#06b6d4] text-background"><Plus className="h-4 w-4 mr-1" />{isRTL ? "مقال جديد" : "New Article"}</Button>
                  </div>
                  {allArticles.length === 0 && (
                    <p className="text-sm text-text-muted text-center py-10">{isRTL ? "لا توجد مقالات بعد — اضغط مقال جديد" : "No articles yet — click New Article"}</p>
                  )}
                  <div className="grid gap-3">
                    {allArticles.map((a) => (
                      <div key={a.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-primary p-4">
                        <div className="flex-1 min-w-[200px]">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="text-sm font-semibold text-foreground">{isRTL ? a.titleAr : a.titleEn}</p>
                            <Badge className={a.isPublished ? "bg-[rgba(16,185,129,0.15)] text-emerald-500 text-[10px]" : "bg-[rgba(245,158,11,0.15)] text-amber-500 text-[10px]"}>{a.isPublished ? bilingual("منشور", "Published", isRTL) : bilingual("مسودة", "Draft", isRTL)}</Badge>
                          </div>
                          <p className="break-all text-xs text-text-muted mt-1" dir="ltr">/articles/{a.slug} · {a.category} · {a.viewCount} {isRTL ? "مشاهدة" : "views"}</p>
                        </div>
                        <div className="flex gap-1">
                          <Button size="sm" variant="ghost" className="h-8 text-xs text-accent-secondary" onClick={() => toggleArticlePublish.mutate({ id: a.id, isPublished: !a.isPublished })}>{a.isPublished ? bilingual("إلغاء النشر", "Unpublish", isRTL) : bilingual("نشر", "Publish", isRTL)}</Button>
                          <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-accent-secondary" onClick={() => openArticleForm(a)}><Pencil className="h-3.5 w-3.5" /></Button>
                          <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" onClick={() => { if (window.confirm(isRTL ? "حذف هذا المقال؟" : "Delete this article?")) deleteArticle.mutate({ id: a.id }); }}><Trash2 className="h-3.5 w-3.5" /></Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {/* ═══════════════════ FAQ ═══════════════════ */}
              {activeTab === "faq" && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{isRTL ? "إدارة الأسئلة الشائعة" : "Manage FAQ"}</h2>
                      <p className="text-xs text-text-muted mt-1">{isRTL ? "كل ما يظهر في صفحة /faq — إضافة وتعديل ونشر وحذف" : "Everything shown on /faq — create, edit, publish, delete"}</p>
                    </div>
                    <Button onClick={() => { setFaqForm({ id: 0, questionEn: "", questionAr: "", answerEn: "", answerAr: "", category: "general", sortOrder: 0, isPublished: true }); setShowFaqForm(true); }} className="bg-[#06b6d4] text-background"><Plus className="h-4 w-4 mr-1" />{isRTL ? "سؤال جديد" : "New Question"}</Button>
                  </div>
                  {faqLoading && (
                    <p className="text-sm text-text-muted flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> {isRTL ? "جارٍ التحميل..." : "Loading..."}</p>
                  )}
                  {!faqLoading && (faqAdminData?.items ?? []).length === 0 && (
                    <p className="text-sm text-text-muted text-center py-10">{isRTL ? "لا توجد أسئلة بعد — اضغط سؤال جديد" : "No FAQ entries yet — click New Question"}</p>
                  )}
                  <div className="grid gap-3">
                    {(faqAdminData?.items ?? []).map((f) => (
                      <div key={f.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-primary p-4">
                        <div className="flex-1 min-w-[220px]">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="text-sm font-semibold text-foreground">{f.questionAr}</p>
                            <Badge variant="outline" className="border-border text-[10px] text-text-muted">{f.category}</Badge>
                            <Badge className={f.isPublished ? "bg-[rgba(16,185,129,0.15)] text-emerald-500 text-[10px]" : "bg-[rgba(245,158,11,0.15)] text-amber-500 text-[10px]"}>{f.isPublished ? bilingual("منشور", "Published", isRTL) : bilingual("مسودة", "Draft", isRTL)}</Badge>
                          </div>
                          <p className="text-xs text-text-muted mt-1">{f.questionEn} · {f.viewCount} {isRTL ? "مشاهدة" : "views"} · #{f.sortOrder}</p>
                        </div>
                        <div className="flex gap-1">
                          <Button size="sm" variant="ghost" className="h-8 text-xs text-accent-secondary" onClick={() => updateFaq.mutate({ id: f.id, isPublished: !f.isPublished })}>{f.isPublished ? bilingual("إلغاء النشر", "Unpublish", isRTL) : bilingual("نشر", "Publish", isRTL)}</Button>
                          <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-accent-secondary" onClick={() => { setFaqForm({ id: f.id, questionEn: f.questionEn, questionAr: f.questionAr, answerEn: f.answerEn, answerAr: f.answerAr, category: f.category, sortOrder: f.sortOrder, isPublished: f.isPublished }); setShowFaqForm(true); }}><Pencil className="h-3.5 w-3.5" /></Button>
                          <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" onClick={() => { if (window.confirm(isRTL ? "حذف هذا السؤال؟" : "Delete this FAQ entry?")) deleteFaq.mutate({ id: f.id }); }}><Trash2 className="h-3.5 w-3.5" /></Button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <Dialog open={showFaqForm} onOpenChange={setShowFaqForm}>
                    <DialogContent className="max-w-2xl bg-[#0d1420] border-border max-h-[85vh] overflow-y-auto">
                      <DialogHeader>
                        <DialogTitle className="text-foreground">{faqForm.id ? bilingual("تعديل السؤال", "Edit FAQ", isRTL) : bilingual("سؤال جديد", "New FAQ", isRTL)}</DialogTitle>
                      </DialogHeader>
                      <div className="grid gap-3">
                        <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "السؤال (عربي)" : "Question (AR)"}</Label><Input value={faqForm.questionAr} onChange={(e) => setFaqForm({ ...faqForm, questionAr: e.target.value })} className="bg-background border-border text-foreground" /></div>
                        <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "السؤال (إنجليزي)" : "Question (EN)"}</Label><Input value={faqForm.questionEn} onChange={(e) => setFaqForm({ ...faqForm, questionEn: e.target.value })} dir="ltr" className="bg-background border-border text-foreground" /></div>
                        <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الإجابة (عربي)" : "Answer (AR)"}</Label><Textarea rows={4} value={faqForm.answerAr} onChange={(e) => setFaqForm({ ...faqForm, answerAr: e.target.value })} className="bg-background border-border text-foreground" /></div>
                        <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الإجابة (إنجليزي)" : "Answer (EN)"}</Label><Textarea rows={4} dir="ltr" value={faqForm.answerEn} onChange={(e) => setFaqForm({ ...faqForm, answerEn: e.target.value })} className="bg-background border-border text-foreground" /></div>
                        <div className="grid grid-cols-2 gap-3">
                          <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "التصنيف" : "Category"}</Label><Input value={faqForm.category} onChange={(e) => setFaqForm({ ...faqForm, category: e.target.value })} className="bg-background border-border text-foreground" /></div>
                          <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "ترتيب العرض" : "Sort order"}</Label><Input type="number" value={faqForm.sortOrder} onChange={(e) => setFaqForm({ ...faqForm, sortOrder: Number(e.target.value) || 0 })} className="bg-background border-border text-foreground" /></div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch checked={faqForm.isPublished} onCheckedChange={(v) => setFaqForm({ ...faqForm, isPublished: v })} />
                          <span className="text-sm text-text-muted">{isRTL ? "منشور للجمهور" : "Published to the public"}</span>
                        </div>
                      </div>
                      <DialogFooter>
                        <Button variant="ghost" onClick={() => setShowFaqForm(false)} className="text-text-muted">{t("cancel")}</Button>
                        <Button
                          disabled={!faqForm.questionAr.trim() || !faqForm.questionEn.trim() || !faqForm.answerAr.trim() || !faqForm.answerEn.trim() || upsertFaq.isPending || updateFaq.isPending}
                          onClick={() => {
                            const payload = { questionEn: faqForm.questionEn.trim(), questionAr: faqForm.questionAr.trim(), answerEn: faqForm.answerEn.trim(), answerAr: faqForm.answerAr.trim(), category: faqForm.category.trim() || "general", sortOrder: faqForm.sortOrder, isPublished: faqForm.isPublished };
                            if (faqForm.id) updateFaq.mutate({ id: faqForm.id, ...payload });
                            else upsertFaq.mutate(payload);
                          }}
                          className="bg-[#06b6d4] text-background"
                        >
                          <Save className="h-4 w-4 mr-1" />{t("save")}
                        </Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>
                </div>
              )}

              {/* ═══════════════════ MODERATION ═══════════════════ */}
              {activeTab === "moderation" && (
                <div className="space-y-8">
                  {/* Course reviews */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h2 className="text-lg font-bold text-foreground">{isRTL ? "مراجعات الكورسات" : "Course Reviews"}</h2>
                      <span className="text-xs text-text-muted">{modReviews?.total ?? 0}</span>
                    </div>
                    {(modReviews?.items ?? []).length === 0 && <p className="text-sm text-text-muted py-6 text-center">{isRTL ? "لا توجد مراجعات" : "No reviews yet"}</p>}
                    <div className="grid gap-3">
                      {(modReviews?.items ?? []).map((r, ri) => (
                        // cv-auto-row: moderation queue grows unbounded — past
                        // the first screenful, offscreen rows skip rendering.
                        <div key={r.id} className={`flex flex-wrap items-start gap-3 rounded-xl border border-border bg-primary p-4${ri >= 8 ? " cv-auto-row" : ""}`}>
                          <div className="flex-1 min-w-[220px]">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-foreground">{r.userName || r.userUsername || `#${r.userId}`}</span>
                              <span className="flex" role="img" aria-label={`${r.rating}/5`}>
                                {Array.from({ length: 5 }).map((_, i) => (
                                  <Star key={i} className={`h-3.5 w-3.5 ${i < r.rating ? "fill-amber-400 text-amber-400" : "text-slate-600"}`} />
                                ))}
                              </span>
                              <Badge className={r.isPublished ? "bg-[rgba(16,185,129,0.15)] text-emerald-500 text-[10px]" : "bg-[rgba(244,63,94,0.15)] text-rose-500 text-[10px]"}>{r.isPublished ? bilingual("منشور", "Published", isRTL) : bilingual("مخفي", "Hidden", isRTL)}</Badge>
                            </div>
                            <p className="text-xs text-text-muted mt-0.5">{r.courseTitle || "—"}</p>
                            {r.comment && <p className="mt-1.5 text-sm text-text-muted line-clamp-3">{r.comment}</p>}
                          </div>
                          <Button size="sm" variant="ghost" className="h-8 text-xs text-accent-secondary" onClick={() => toggleReviewPublish.mutate({ id: r.id })}>{r.isPublished ? bilingual("إخفاء", "Hide", isRTL) : bilingual("إظهار", "Show", isRTL)}</Button>
                        </div>
                      ))}
                    </div>
                    {(modReviews?.total ?? 0) > 20 && (
                      <div className="flex items-center justify-center gap-3 pt-1">
                        <Button size="sm" variant="outline" disabled={modReviewPage <= 1} onClick={() => setModReviewPage((p) => Math.max(1, p - 1))} className="h-8 border-border"><ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Prev"}</Button>
                        <span className="text-xs text-text-muted">{modReviewPage}</span>
                        <Button size="sm" variant="outline" disabled={modReviewPage * 20 >= (modReviews?.total ?? 0)} onClick={() => setModReviewPage((p) => p + 1)} className="h-8 border-border">{isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" /></Button>
                      </div>
                    )}
                  </div>

                  {/* Lesson comments */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h2 className="text-lg font-bold text-foreground">{isRTL ? "تعليقات الدروس" : "Lesson Comments"}</h2>
                      <span className="text-xs text-text-muted">{modComments?.total ?? 0}</span>
                    </div>
                    {(modComments?.items ?? []).length === 0 && <p className="text-sm text-text-muted py-6 text-center">{isRTL ? "لا توجد تعليقات" : "No comments yet"}</p>}
                    <div className="grid gap-3">
                      {(modComments?.items ?? []).map((c) => (
                        <div key={c.id} className="flex flex-wrap items-start gap-3 rounded-xl border border-border bg-primary p-4">
                          <div className="flex-1 min-w-[220px]">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-foreground">{c.name || c.username || `#${c.userId}`}</span>
                              {c.isHidden && <Badge className="bg-[rgba(244,63,94,0.15)] text-rose-500 text-[10px]">{isRTL ? "مخفي" : "Hidden"}</Badge>}
                              {c.isPinned && <Badge className="bg-[rgba(6,182,212,0.15)] text-cyan-400 text-[10px]">{isRTL ? "مثبت" : "Pinned"}</Badge>}
                              <span className="text-xs text-text-faint">{c.createdAt ? formatDate(c.createdAt, lang) : ""}</span>
                            </div>
                            <p className="text-xs text-text-muted mt-0.5">{isRTL ? `${c.courseTitle || "—"} ← ${c.lessonTitle || "—"}` : `${c.lessonTitleEn || c.lessonTitle || "—"}`}</p>
                            <p className="mt-1.5 text-sm text-text-muted line-clamp-3">{c.content}</p>
                          </div>
                          <div className="flex gap-1">
                            <Button size="sm" variant="ghost" className="h-8 text-xs text-accent-secondary" onClick={() => toggleCommentHide.mutate({ id: c.id, isHidden: !c.isHidden })}>{c.isHidden ? bilingual("إظهار", "Show", isRTL) : bilingual("إخفاء", "Hide", isRTL)}</Button>
                            <Button size="sm" variant="ghost" className="h-8 text-xs text-accent-secondary" onClick={() => toggleCommentPin.mutate({ id: c.id, isPinned: !c.isPinned })}>{c.isPinned ? bilingual("إلغاء التثبيت", "Unpin", isRTL) : bilingual("تثبيت", "Pin", isRTL)}</Button>
                            <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" onClick={() => { if (window.confirm(isRTL ? "حذف هذا التعليق؟" : "Delete this comment?")) deleteComment.mutate({ id: c.id }); }}><Trash2 className="h-3.5 w-3.5" /></Button>
                          </div>
                        </div>
                      ))}
                    </div>
                    {(modComments?.total ?? 0) > 20 && (
                      <div className="flex items-center justify-center gap-3 pt-1">
                        <Button size="sm" variant="outline" disabled={modCommentPage <= 1} onClick={() => setModCommentPage((p) => Math.max(1, p - 1))} className="h-8 border-border"><ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Prev"}</Button>
                        <span className="text-xs text-text-muted">{modCommentPage}</span>
                        <Button size="sm" variant="outline" disabled={modCommentPage * 20 >= (modComments?.total ?? 0)} onClick={() => setModCommentPage((p) => p + 1)} className="h-8 border-border">{isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" /></Button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* ═══════════════════ AUDIT LOG ═══════════════════ */}
              {activeTab === "audit" && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{isRTL ? "سجل العمليات الإدارية" : "Admin Audit Log"}</h2>
                      <p className="text-xs text-text-muted mt-1">{isRTL ? "كل عملية إدارية تُسجَّل تلقائياً: من فعل ماذا ومتى ومن أي IP — سجل للقراءة فقط" : "Every admin action is recorded automatically: who, what, when, from where — append-only"}</p>
                    </div>
                    <Badge variant="outline" className="border-border text-xs text-text-muted">{isRTL ? `إجمالي: ${auditData?.total ?? 0}` : `Total: ${auditData?.total ?? 0}`}</Badge>
                  </div>
                  {(auditData?.items ?? []).length === 0 && (
                    <p className="text-sm text-text-muted text-center py-10">{isRTL ? "السجل فارغ — ستظهر العمليات هنا تلقائياً" : "Empty — admin actions will appear here automatically"}</p>
                  )}
                  <div className="grid gap-2">
                    {(auditData?.items ?? []).map((row, ri) => (
                      <div key={row.id} className={`flex flex-wrap items-center gap-2 rounded-lg border border-border bg-primary px-3 py-2 text-xs${ri >= 12 ? " cv-auto-row" : ""}`}>
                        <span className="text-text-faint shrink-0">{row.createdAt ? formatDateTime(row.createdAt, lang) : "—"}</span>
                        <Badge variant="outline" className="border-border text-[10px] text-accent-secondary shrink-0">{row.actorUsername}</Badge>
                        <span dir="ltr" className="min-w-0 max-w-full truncate font-mono text-[11px] text-foreground">{row.procedure}</span>
                        <Badge className={row.status === "ok" ? "bg-[rgba(16,185,129,0.15)] text-emerald-500 text-[10px]" : "bg-[rgba(244,63,94,0.15)] text-rose-500 text-[10px]"}>{row.status}</Badge>
                        <Badge variant="outline" className="border-border text-[10px] text-text-faint shrink-0">{row.kind}</Badge>
                        {row.inputSummary && <span dir="ltr" className="font-mono text-[10px] text-text-faint truncate flex-1 min-w-[140px]" title={row.inputSummary}>{row.inputSummary}</span>}
                        <span dir="ltr" className="text-[10px] text-text-faint shrink-0 ms-auto">{row.ip}</span>
                      </div>
                    ))}
                  </div>
                  {(auditData?.total ?? 0) > 50 && (
                    <div className="flex items-center justify-center gap-3">
                      <Button size="sm" variant="outline" disabled={auditPage <= 1} onClick={() => setAuditPage((p) => Math.max(1, p - 1))} className="h-8 border-border"><ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Prev"}</Button>
                      <span className="text-xs text-text-muted">{auditPage}</span>
                      <Button size="sm" variant="outline" disabled={auditPage * 50 >= (auditData?.total ?? 0)} onClick={() => setAuditPage((p) => p + 1)} className="h-8 border-border">{isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" /></Button>
                    </div>
                  )}
                </div>
              )}

              {activeTab === "tickets" && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-2xl font-bold text-foreground">{t("allTickets")}</h1>
                    <p className="text-sm text-text-muted mt-1">{ticketCountSummaryText((allTickets || []).length, ticketsPage, isRTL)}</p>
                  </div>
                  <div className="space-y-4">
                    {(allTickets || []).map((ticket) => (
                      <AdminTicketCard
                        key={ticket.id}
                        ticket={ticket}
                        lang={lang}
                        isRTL={isRTL}
                        badgeClass={ticketStatusBadgeClass[ticket.status] ?? "bg-[#1a2233] text-text-faint"}
                        isExpanded={expandedTicketId === ticket.id}
                        isReplying={replyingTo === ticket.id}
                        replies={expandedTicketId === ticket.id ? (expandedTicketReplies ?? []) : []}
                        replyText={replyText}
                        onReplyTextChange={setReplyText}
                        onToggleExpand={() => setExpandedTicketId((cur) => (cur === ticket.id ? null : ticket.id))}
                        onStartReply={() => { setReplyingTo(ticket.id); setExpandedTicketId(ticket.id); }}
                        onCancelReply={() => setReplyingTo(null)}
                        onSendReply={() => replyMutation.mutate({ ticketId: ticket.id, message: replyText })}
                        onUpdateStatus={(status) => updateTicket.mutate({ id: ticket.id, status })}
                        sendLabel={t("send")}
                        cancelLabel={t("cancel")}
                      />
                    ))}
                  </div>
                  {(ticketsPage > 1 || (allTickets || []).length >= 20) && (
                    <div className="flex items-center justify-center gap-2">
                      <Button size="sm" variant="outline" disabled={ticketsPage <= 1} onClick={() => setTicketsPage((p) => Math.max(1, p - 1))} className="h-8 border-border">
                        <ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Previous"}
                      </Button>
                      <span className="text-xs text-text-muted">{ticketsPage}</span>
                      <Button size="sm" variant="outline" disabled={(allTickets || []).length < 20} onClick={() => setTicketsPage((p) => p + 1)} className="h-8 border-border">
                        {isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ PAYMENTS ═══════════════════ */}
              {activeTab === "payments" && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-2xl font-bold text-foreground">{isRTL ? "سجل المدفوعات" : "Payment History"}</h1>
                    <p className="text-sm text-text-muted mt-1">{paymentsData?.total ?? allPayments.length} {isRTL ? "معاملة" : "transactions"}</p>
                  </div>

                  {/* ✅ Payment gateway status + manual transfer details editor */}
                  <div className="rounded-xl border border-border bg-primary p-6 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-lg font-semibold text-foreground">{isRTL ? "إعدادات وسائل الدفع" : "Payment Methods Setup"}</h2>
                        <p className="text-sm text-text-muted mt-1">
                          {isRTL ? "اضبط تفاصيل التحويل اليدوي التي سيراها الطلاب في صفحة الكورس" : "Configure the manual transfer details students will see on the course page"}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Badge className={`text-xs ${paymobStatusAdmin?.configured ? "bg-[rgba(16,185,129,0.15)] text-emerald-400" : "bg-[rgba(245,158,11,0.15)] text-amber-400"}`}>
                          {isRTL ? "بوابة إلكترونية: " : "Electronic gateway: "}
                          {paymobGatewayState}
                        </Badge>
                        <Badge className={`text-xs ${manualPayDetails?.enabled ? "bg-[rgba(16,185,129,0.15)] text-emerald-400" : "bg-[rgba(244,63,94,0.15)] text-destructive"}`}>
                          {isRTL ? "تحويل يدوي: " : "Manual transfer: "}
                          {manualPayDetails?.enabled ? bilingual("مفعّل", "enabled", isRTL) : bilingual("معطّل (أدخل التفاصيل بالأسفل)", "disabled (fill details below)", isRTL)}
                        </Badge>
                      </div>
                    </div>
                    {paymobStatusAdmin && !paymobStatusAdmin.configured && (
                      <p className="text-xs text-amber-400/90" dir="ltr">
                        {isRTL ? "الناقص: " : "Missing: "}{(paymobStatusAdmin.missing ?? []).join(" · ")}
                      </p>
                    )}
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div className="grid gap-1.5">
                        <Label className="text-sm text-text-muted">{isRTL ? "رقم فودافون كاش" : "Vodafone Cash number"}</Label>
                        <Input value={paySettings.vodafone_cash_number} onChange={(e) => setPaySettings((p) => ({ ...p, vodafone_cash_number: e.target.value }))} placeholder="01001234567" className="border-border bg-background text-foreground" dir="ltr" />
                      </div>
                      <div className="grid gap-1.5">
                        <Label className="text-sm text-text-muted">{isRTL ? "عنوان InstaPay (رقم/رابط)" : "InstaPay handle (number/link)"}</Label>
                        <Input value={paySettings.instapay_handle} onChange={(e) => setPaySettings((p) => ({ ...p, instapay_handle: e.target.value }))} placeholder="01001234567 أو https://ipn.example/..." className="border-border bg-background text-foreground" dir="ltr" />
                      </div>
                      <div className="grid gap-1.5 sm:col-span-2">
                        <Label className="text-sm text-text-muted">{isRTL ? "تفاصيل التحويل البنكي (اسم البنك / رقم الحساب / IBAN)" : "Bank transfer details (bank / account number / IBAN)"}</Label>
                        <Textarea value={paySettings.bank_transfer_details} onChange={(e) => setPaySettings((p) => ({ ...p, bank_transfer_details: e.target.value }))} placeholder={isRTL ? "مثال: بنك مصر — حساب 1234567890 — IBAN EG12..." : "e.g. Banque Misr — account 1234567890 — IBAN EG12..."} rows={2} className="border-border bg-background text-foreground" dir="ltr" />
                      </div>
                      <div className="grid gap-1.5">
                        <Label className="text-sm text-text-muted">{isRTL ? "ملاحظات للطالب (عربي)" : "Student notes (Arabic)"}</Label>
                        <Input value={paySettings.notes_ar} onChange={(e) => setPaySettings((p) => ({ ...p, notes_ar: e.target.value }))} placeholder={isRTL ? "مثال: التحويل باسم شخصي فقط" : ""} className="border-border bg-background text-foreground" />
                      </div>
                      <div className="grid gap-1.5">
                        <Label className="text-sm text-text-muted">{isRTL ? "ملاحظات للطالب (إنجليزي)" : "Student notes (English)"}</Label>
                        <Input value={paySettings.notes_en} onChange={(e) => setPaySettings((p) => ({ ...p, notes_en: e.target.value }))} placeholder={isRTL ? "" : "e.g. personal transfers only"} className="border-border bg-background text-foreground" dir="ltr" />
                      </div>
                      {/* ── Paymob electronic gateway (Intention API) ── */}
                      <div className="sm:col-span-2 pt-3 border-t border-border/60">
                        <h3 className="text-sm font-semibold text-foreground">
                          {isRTL ? "بوابة Paymob الإلكترونية (بطاقة / محفظة)" : "Paymob electronic gateway (card / wallet)"}
                        </h3>
                        <p className="text-xs text-text-muted mt-1" dir="ltr">
                          {isRTL
                            ? "من لوحة Paymob: Settings → API Keys → Public Key، و Settings → Payment Integrations → معرّفات Test لكل وسيلة."
                            : "From the Paymob dashboard: Settings → API Keys → Public Key, and Settings → Payment Integrations → the Test ID per method."}
                        </p>
                      </div>
                      <div className="grid gap-1.5 sm:col-span-2">
                        <Label className="text-sm text-text-muted">{isRTL ? "المفتاح العام (Public Key)" : "Public Key"}</Label>
                        <Input value={paySettings.paymob_public_key} onChange={(e) => setPaySettings((p) => ({ ...p, paymob_public_key: e.target.value }))} placeholder="pk_test_… / egy_pk_test_…" className="border-border bg-background text-foreground font-mono text-xs" dir="ltr" />
                      </div>
                      <div className="grid gap-1.5">
                        <Label className="text-sm text-text-muted">{isRTL ? "معرّف تكامل البطاقات (Test)" : "Card Integration ID (Test)"}</Label>
                        <Input value={paySettings.paymob_integration_card} onChange={(e) => setPaySettings((p) => ({ ...p, paymob_integration_card: e.target.value }))} placeholder="1234567" className="border-border bg-background text-foreground font-mono text-xs" dir="ltr" />
                      </div>
                      <div className="grid gap-1.5">
                        <Label className="text-sm text-text-muted">{isRTL ? "معرّف تكامل المحافظ (Test)" : "Wallet Integration ID (Test)"}</Label>
                        <Input value={paySettings.paymob_integration_wallet} onChange={(e) => setPaySettings((p) => ({ ...p, paymob_integration_wallet: e.target.value }))} placeholder="1234568" className="border-border bg-background text-foreground font-mono text-xs" dir="ltr" />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <Button
                        className="bg-gradient-to-r from-[#06b6d4] to-[#0891b2] text-[#0a0e17] hover:from-[#22d3ee] hover:to-[#06b6d4]"
                        onClick={savePaymentSettings}
                        disabled={bulkUpsertPaymentSettings.isPending}
                      >
                        {bulkUpsertPaymentSettings.isPending ? bilingual("جاري الحفظ...", "Saving...", isRTL) : bilingual("حفظ تفاصيل الدفع", "Save payment details", isRTL)}
                      </Button>
                      <Button
                        variant="outline"
                        className="border-border text-foreground hover:bg-background"
                        onClick={() => paymobSelfTest.mutate()}
                        disabled={paymobSelfTest.isPending}
                      >
                        {paymobSelfTest.isPending ? bilingual("جاري الاختبار...", "Testing…", isRTL) : bilingual("اختبار الاتصال بـ Paymob", "Test Paymob connection", isRTL)}
                      </Button>
                    </div>
                  </div>

                  {/* ✅ RESPONSIVE TABLE (owner report 2026-12-01): 7 columns —
                      scrolls inside its card on phones instead of stretching
                      the page past the right edge. */}
                  <div className="rounded-xl border border-border bg-primary overflow-hidden">
                    <div className="overflow-x-auto">
                    <table className="w-full min-w-[840px] text-start text-sm">
                      <thead>
                        <tr className="border-b border-border bg-[#0d1117]">
                          <th className="p-4 text-text-muted text-start font-medium">ID</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "المبلغ" : "Amount"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "الطريقة" : "Method"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "المصدر" : "Provider"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{t("status")}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "التاريخ" : "Date"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "إجراء" : "Actions"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                        {(allPayments || []).map((p: any) => {
                          const meta = (p.metadata ?? {}) as { reference?: string | null; rejectReason?: string | null };
                          const isPendingManual = p.provider === "manual" && p.status === "pending";
                          return (
                          <tr key={p.id} className="border-b border-border/50 hover:bg-[rgba(6,182,212,0.02)] transition-colors">
                            <td className="p-4 text-foreground font-mono text-xs">#{p.id}</td>
                            <td className="p-4 font-semibold text-accent-secondary">{p.amount} {p.currency}</td>
                            <td className="p-4 text-text-muted">
                              {p.paymentMethod}
                              {(p.phoneNumber || meta.reference) && (
                                <span className="block break-all text-xs text-text-faint" dir="ltr">
                                  {p.phoneNumber}{p.phoneNumber && meta.reference ? " · " : ""}{meta.reference}
                                </span>
                              )}
                            </td>
                            <td className="p-4">
                              <Badge variant="outline" className={`text-[10px] ${p.provider === "manual" ? "border-[rgba(245,158,11,0.4)] text-amber-400" : "border-border text-text-faint"}`}>{p.provider}</Badge>
                            </td>
                            <td className="p-4">
                              <Badge className={`text-xs ${paymentStatusBadgeClass[p.status] ?? "bg-[rgba(244,63,94,0.15)] text-destructive"}`}>{p.status}</Badge>
                              {meta.rejectReason && <span className="block text-xs text-destructive mt-1">{meta.rejectReason}</span>}
                            </td>
                            <td className="p-4 text-text-faint text-xs">{p.createdAt ? formatDate(p.createdAt, lang) : "—"}</td>
                            <td className="p-4">
                              {isPendingManual ? (
                                <div className="flex gap-2">
                                  <Button
                                    size="sm"
                                    className="bg-[rgba(16,185,129,0.15)] text-emerald-400 hover:bg-[rgba(16,185,129,0.25)]"
                                    onClick={() => approveManualPayment.mutate({ paymentId: p.id })}
                                    disabled={approveManualPayment.isPending}
                                  >
                                    {isRTL ? "اعتماد" : "Approve"}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="border-[rgba(244,63,94,0.4)] text-destructive hover:bg-[rgba(244,63,94,0.1)]"
                                    onClick={() => {
                                      const reason = window.prompt(isRTL ? "سبب الرفض (اختياري):" : "Rejection reason (optional):", "");
                                      if (reason === null) return;
                                      rejectManualPayment.mutate({ paymentId: p.id, reason: reason.trim() || undefined });
                                    }}
                                    disabled={rejectManualPayment.isPending}
                                  >
                                    {isRTL ? "رفض" : "Reject"}
                                  </Button>
                                </div>
                              ) : (
                                <span className="text-text-faint text-xs">—</span>
                              )}
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    </div>
                  </div>
                  {(paymentsData?.total ?? 0) > 20 && (
                    <div className="flex items-center justify-center gap-2">
                      <Button size="sm" variant="outline" disabled={paymentsPage <= 1} onClick={() => setPaymentsPage((p) => Math.max(1, p - 1))} className="h-8 border-border">
                        <ChevronRight className="h-3.5 w-3.5" />{isRTL ? "السابق" : "Previous"}
                      </Button>
                      <span className="text-xs text-text-muted">{paymentsPage}</span>
                      <Button size="sm" variant="outline" disabled={paymentsPage * 20 >= (paymentsData?.total ?? 0)} onClick={() => setPaymentsPage((p) => p + 1)} className="h-8 border-border">
                        {isRTL ? "التالي" : "Next"}<ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ CONTACT ═══════════════════ */}
              {activeTab === "ai" && <AiProvidersPanel />}

              {activeTab === "contact" && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-2xl font-bold text-foreground">{isRTL ? "معلومات التواصل" : "Contact Information"}</h1>
                    <p className="text-sm text-text-muted mt-1">{isRTL ? "تحديث معلومات الاتصال وروابط التواصل الاجتماعي" : "Update contact info and social media links"}</p>
                  </div>
                  {contactLoading ? <div className="flex justify-center py-12"><div className="h-8 w-8 animate-spin rounded-full border-4 border-border border-t-[#06b6d4]" /></div> : (
                    <div className="rounded-xl border border-border bg-primary p-6 space-y-8">
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <div className="grid gap-1.5">
                          <Label className="text-sm text-text-muted">{isRTL ? "رقم واتساب" : "WhatsApp Number"}</Label>
                          <Input value={contactValues.whatsappNumber || ""} onChange={(e) => setContactValues((p) => ({ ...p, whatsappNumber: e.target.value }))} placeholder="201061857305" className="border-border bg-background text-foreground" dir="ltr" />
                        </div>
                        <div className="grid gap-1.5">
                          <Label className="text-sm text-text-muted">{isRTL ? "رقم الهاتف" : "Phone Number"}</Label>
                          <Input value={contactValues.phone || ""} onChange={(e) => setContactValues((p) => ({ ...p, phone: e.target.value }))} placeholder="01061857305" className="border-border bg-background text-foreground" dir="ltr" />
                        </div>
                      </div>
                      <div className="grid gap-1.5 sm:max-w-md">
                        <Label className="text-sm text-text-muted">{isRTL ? "البريد الإلكتروني" : "Email Address"}</Label>
                        <Input value={contactValues.email || ""} onChange={(e) => setContactValues((p) => ({ ...p, email: e.target.value }))} placeholder="ahmedetap@ahmedelbaz.qzz.io" className="border-border bg-background text-foreground" dir="ltr" />
                      </div>
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        {(["youtubeUrl", "linkedinUrl", "facebookUrl", "instagramUrl", "tiktokUrl", "twitterUrl", "telegramUrl"] as const).map((key) => (
                          <div key={key} className="grid gap-1.5">
                            <Label className="text-sm text-text-muted">{key.replaceAll("Url", "").charAt(0).toUpperCase() + key.replaceAll("Url", "").slice(1)}</Label>
                            <Input value={contactValues[key] || ""} onChange={(e) => setContactValues((p) => ({ ...p, [key]: e.target.value }))} placeholder="https://..." className="border-border bg-background text-foreground" dir="ltr" />
                          </div>
                        ))}
                      </div>
                      <div className="flex justify-end pt-4 border-t border-border">
                        <Button onClick={handleContactSave} disabled={contactSave.isPending} className="bg-[#06b6d4] text-background hover:bg-[#22d3ee]">
                          {contactSave.isPending ? <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-[#0a0e17] border-t-transparent" /> : <Save className="mr-2 h-4 w-4" />}
                          {isRTL ? "حفظ التغييرات" : "Save Changes"}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ CMS ═══════════════════ */}
              {activeTab === "cms" && (
                <div className="space-y-6">
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{isRTL ? "إدارة المحتوى" : "Content Management"}</h1>
                      <p className="text-sm text-text-muted mt-1">{isRTL ? "تعديل نصوص ومحتوى صفحات الموقع" : "Edit texts and content across the site"}</p>
                    </div>
                    <Select value={cmsSection} onValueChange={setCmsSection}>
                      <SelectTrigger className="w-full border-border bg-background text-foreground sm:w-64">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-border bg-primary">
                        {Object.entries(CMS_SECTIONS).map(([key, sec]) => (
                          <SelectItem key={key} value={key} className="text-foreground focus:bg-[#1f2d44]">{isRTL ? sec.labelAr : sec.labelEn}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {cmsLoading ? <div className="flex justify-center py-12"><div className="h-8 w-8 animate-spin rounded-full border-4 border-border border-t-[#06b6d4]" /></div> : (
                    <div className="rounded-xl border border-border bg-primary p-6 space-y-4">
                      {CMS_SECTIONS[cmsSection]?.keys.map((key) => {
                        const type = inferSettingType(key);
                        const label = key.replaceAll(/([A-Z])/g, " $1").replace(/^./, (s) => s.toUpperCase());
                        const textInputDir = key.endsWith("Ar") ? "rtl" : "ltr";
                        const textInputElement = type === "textarea" ? (
                          <Textarea value={cmsValues[key] || ""} onChange={(e) => setCmsValues((p) => ({ ...p, [key]: e.target.value }))} className="min-h-24 border-border bg-background text-foreground" dir={textInputDir} />
                        ) : (
                          <Input value={cmsValues[key] || ""} onChange={(e) => setCmsValues((p) => ({ ...p, [key]: e.target.value }))} className="border-border bg-background text-foreground" dir={textInputDir} />
                        );
                        return (
                          <div key={key} className="grid gap-1.5">
                            <div className="flex items-center gap-2">
                              <Label className="text-sm text-text-muted">{label}</Label>
                              <Badge variant="outline" className="border-border text-[10px] text-text-faint">{type}</Badge>
                            </div>
                            {type === "color" ? (
                              <div className="flex items-center gap-3">
                                <input type="color" value={cmsValues[key] || "#000000"} onChange={(e) => setCmsValues((p) => ({ ...p, [key]: e.target.value }))} className="h-10 w-14 cursor-pointer rounded border border-border bg-background" />
                                <Input value={cmsValues[key] || ""} onChange={(e) => setCmsValues((p) => ({ ...p, [key]: e.target.value }))} className="flex-1 border-border bg-background text-foreground" dir="ltr" />
                              </div>
                            ) : textInputElement}
                          </div>
                        );
                      })}
                      <div className="flex justify-end pt-4 border-t border-border">
                        <Button onClick={handleCmsSave} disabled={cmsSave.isPending} className="bg-[#06b6d4] text-background hover:bg-[#22d3ee]">
                          {cmsSave.isPending ? <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-[#0a0e17] border-t-transparent" /> : <Save className="mr-2 h-4 w-4" />}
                          {isRTL ? "حفظ التغييرات" : "Save Changes"}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ THEMES ═══════════════════ */}
              {activeTab === "themes" && (
                <div className="space-y-6">
                  {/* ✅ MOBILE FIX: flex-wrap — the "Load Default Themes" +
                      "Create Theme" buttons are whitespace-nowrap/shrink-0, so the
                      non-wrapping header overflowed a 320–360px phone viewport. */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{isRTL ? "الثيمات" : "Themes"}</h1>
                      <p className="text-sm text-text-muted mt-1">{isRTL ? "تخصيص مظهر الموقع" : "Customize site appearance"}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {(!themes || themes.length === 0) && <Button onClick={() => seedThemes.mutate()} variant="outline" className="border-border hover:bg-[#1f2d44]" disabled={seedThemes.isPending}>{isRTL ? "تحميل الثيمات الافتراضية" : "Load Default Themes"}</Button>}
                      <Button onClick={() => { setEditingTheme({ ...blankTheme }); setThemeDialogOpen(true); }} className="bg-[#06b6d4] text-background hover:bg-[#22d3ee]"><Plus className="mr-2 h-4 w-4" />{isRTL ? "إنشاء ثيم" : "Create Theme"}</Button>
                    </div>
                  </div>
                  {themesLoading ? <div className="flex justify-center py-12"><div className="h-8 w-8 animate-spin rounded-full border-4 border-border border-t-[#06b6d4]" /></div> : (
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                      {(themes as ThemeItem[] | undefined)?.map((theme) => (
                        <motion.div key={theme.id} whileHover={{ y: -4 }} className="rounded-xl border border-border bg-primary overflow-hidden">
                          <div className="flex h-16">
                            <div className="flex-1" style={{ backgroundColor: theme.primaryColor }} />
                            <div className="flex-1" style={{ backgroundColor: theme.secondaryColor }} />
                            <div className="flex-1" style={{ backgroundColor: theme.accentColor }} />
                            <div className="flex-1" style={{ backgroundColor: theme.cardBgColor }} />
                            <div className="flex-1" style={{ backgroundColor: theme.borderColor }} />
                          </div>
                          <div className="p-4">
                            <div className="flex items-center justify-between">
                              <h3 className="font-medium text-foreground">{theme.name}</h3>
                              {theme.isActive && <Badge className="bg-[rgba(16,185,129,0.15)] text-emerald-500 border-[#10b981]/30"><Zap className="mr-1 h-3 w-3" />{isRTL ? "نشط" : "Active"}</Badge>}
                            </div>
                            <div className="mt-3 flex gap-2">
                              <Button size="sm" variant="ghost" onClick={() => openEditTheme(theme)} className="flex-1 border border-border text-text-muted hover:bg-[#1f2d44] hover:text-foreground"><Pencil className="mr-1 h-3 w-3" />{isRTL ? "تعديل" : "Edit"}</Button>
                              {!theme.isActive && <Button size="sm" variant="ghost" onClick={() => activateTheme.mutate({ id: Number(theme.id) })} className="border border-[#06b6d4]/30 text-accent-secondary hover:bg-[rgba(6,182,212,0.1)]"><Zap className="h-3 w-3" /></Button>}
                              {!theme.isActive && <Button size="sm" variant="ghost" onClick={() => setDeleteConfirmId(theme.id)} className="border border-[#f43f5e]/30 text-destructive hover:bg-[rgba(244,63,94,0.1)]"><Trash2 className="h-3 w-3" /></Button>}
                            </div>
                          </div>
                        </motion.div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* ═══════════════════ TESTIMONIALS (certificate-verified reviews) ═══════════════════ */}
              {activeTab === "testimonials" && (
                <div className="space-y-6">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{isRTL ? "آراء الطلاب" : "Testimonials"}</h1>
                      <p className="mt-1 text-sm text-text-muted">
                        {isRTL
                          ? "تظهر على الصفحة الرئيسية — لصق رقم الشهادة يجعل الرأي «موثّق» بضغطة تحقق رسمية."
                          : "Shown on the home page — attaching a certificate number marks the review as verified."}
                      </p>
                    </div>
                    <Button
                      onClick={() => { setTestimonialForm({ name: "", title: "", company: "", content: "", rating: 5, certificateNumber: "", isPublished: true }); setShowTestimonialForm(true); }}
                      className="gap-2 bg-gradient-to-r from-[#06b6d4] to-[#0891b2] font-semibold text-[#0a0e17]"
                    >
                      <Plus className="h-4 w-4" />
                      {isRTL ? "رأي جديد" : "Add testimonial"}
                    </Button>
                  </div>

                  {showTestimonialForm && (
                    <div className="rounded-xl border border-accent-secondary/30 bg-primary p-5">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label htmlFor="testimonial-name" className="text-xs text-text-muted">{isRTL ? "الاسم *" : "Name *"}</label>
                          <input id="testimonial-name" value={testimonialForm.name} onChange={(e) => setTestimonialForm({ ...testimonialForm, name: e.target.value })} className="mt-1 w-full rounded-lg border border-[#1f2d44] bg-background p-2.5 text-sm text-foreground outline-none focus:border-accent-secondary" />
                        </div>
                        <div>
                          <label htmlFor="testimonial-cert" className="text-xs text-text-muted">{isRTL ? "رقم الشهادة (للتحقق)" : "Certificate number (for verification)"}</label>
                          <input id="testimonial-cert" value={testimonialForm.certificateNumber} onChange={(e) => setTestimonialForm({ ...testimonialForm, certificateNumber: e.target.value })} placeholder="ELB-2026-..." className="mt-1 w-full rounded-lg border border-[#1f2d44] bg-background p-2.5 font-mono text-sm text-foreground outline-none focus:border-accent-secondary" />
                        </div>
                        <div>
                          <label htmlFor="testimonial-title" className="text-xs text-text-muted">{isRTL ? "الوظيفة" : "Title"}</label>
                          <input id="testimonial-title" value={testimonialForm.title} onChange={(e) => setTestimonialForm({ ...testimonialForm, title: e.target.value })} className="mt-1 w-full rounded-lg border border-[#1f2d44] bg-background p-2.5 text-sm text-foreground outline-none focus:border-accent-secondary" />
                        </div>
                        <div>
                          <label htmlFor="testimonial-company" className="text-xs text-text-muted">{isRTL ? "جهة العمل" : "Company"}</label>
                          <input id="testimonial-company" value={testimonialForm.company} onChange={(e) => setTestimonialForm({ ...testimonialForm, company: e.target.value })} className="mt-1 w-full rounded-lg border border-[#1f2d44] bg-background p-2.5 text-sm text-foreground outline-none focus:border-accent-secondary" />
                        </div>
                        <div className="sm:col-span-2">
                          <label htmlFor="testimonial-content" className="text-xs text-text-muted">{isRTL ? "نص الرأي *" : "Content *"}</label>
                          <textarea id="testimonial-content" value={testimonialForm.content} onChange={(e) => setTestimonialForm({ ...testimonialForm, content: e.target.value })} rows={3} className="mt-1 w-full resize-none rounded-lg border border-[#1f2d44] bg-background p-2.5 text-sm text-foreground outline-none focus:border-accent-secondary" />
                        </div>
                        <div className="flex items-center gap-4">
                          <div>
                            <label htmlFor="testimonial-rating" className="text-xs text-text-muted">{isRTL ? "التقييم" : "Rating"}</label>
                            <select id="testimonial-rating" value={testimonialForm.rating} onChange={(e) => setTestimonialForm({ ...testimonialForm, rating: Number(e.target.value) })} className="mt-1 rounded-lg border border-[#1f2d44] bg-background p-2.5 text-sm text-foreground outline-none focus:border-accent-secondary">
                              {[5, 4, 3, 2, 1].map((r) => <option key={r} value={r}>{r} ★</option>)}
                            </select>
                          </div>
                          <label className="mt-4 flex items-center gap-2 text-sm text-foreground">
                            <input type="checkbox" checked={testimonialForm.isPublished} onChange={(e) => setTestimonialForm({ ...testimonialForm, isPublished: e.target.checked })} className="h-4 w-4 accent-[#06b6d4]" />
                            {isRTL ? "منشور" : "Published"}
                          </label>
                        </div>
                      </div>
                      <div className="mt-4 flex gap-2">
                        <Button
                          onClick={() => saveTestimonial.mutate({
                            ...(testimonialForm.id ? { id: testimonialForm.id } : {}),
                            name: testimonialForm.name,
                            ...(testimonialForm.title ? { title: testimonialForm.title } : {}),
                            ...(testimonialForm.company ? { company: testimonialForm.company } : {}),
                            content: testimonialForm.content,
                            rating: testimonialForm.rating,
                            ...(testimonialForm.certificateNumber ? { certificateNumber: testimonialForm.certificateNumber } : {}),
                            isPublished: testimonialForm.isPublished,
                          })}
                          disabled={!testimonialForm.name.trim() || !testimonialForm.content.trim() || saveTestimonial.isPending}
                          className="gap-2 bg-gradient-to-r from-[#06b6d4] to-[#0891b2] font-semibold text-[#0a0e17]"
                        >
                          <Save className="h-4 w-4" />
                          {saveTestimonial.isPending ? bilingual("جاري الحفظ...", "Saving...", isRTL) : bilingual("حفظ", "Save", isRTL)}
                        </Button>
                        <Button variant="ghost" onClick={() => setShowTestimonialForm(false)} className="text-text-muted hover:text-foreground">
                          {isRTL ? "إلغاء" : "Cancel"}
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="space-y-3">
                    {(testimonialsAdmin?.items ?? []).map((item: { id: number; name: string; title: string | null; company: string | null; content: string; rating: number; certificateNumber: string | null; isPublished: boolean }) => (
                      <motion.div key={item.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="rounded-xl border border-border bg-primary p-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-foreground">{item.name}</span>
                              <span className="text-xs text-amber-500">{"★".repeat(item.rating)}</span>
                              {item.certificateNumber ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-[#10b981]/40 bg-[rgba(16,185,129,0.12)] px-2 py-0.5 text-[10px] font-semibold text-[#10b981]">
                                  {isRTL ? "شهادة موثّقة" : "Verified"} · {item.certificateNumber}
                                </span>
                              ) : (
                                <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-text-muted">{isRTL ? "بدون شهادة" : "No certificate"}</span>
                              )}
                              {!item.isPublished && <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-500">{isRTL ? "مخفي" : "Hidden"}</span>}
                            </div>
                            <p className="mt-1.5 line-clamp-2 text-sm text-text-muted">{item.content}</p>
                          </div>
                          <div className="flex gap-2">
                            <Button size="sm" variant="outline" onClick={() => { setTestimonialForm({ id: item.id, name: item.name, title: item.title ?? "", company: item.company ?? "", content: item.content, rating: item.rating, certificateNumber: item.certificateNumber ?? "", isPublished: item.isPublished }); setShowTestimonialForm(true); }} className="border-border text-text-muted hover:border-accent-secondary hover:text-accent-secondary">
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => { if (globalThis.confirm(isRTL ? "تأكيد الحذف؟" : "Delete this testimonial?")) deleteTestimonial.mutate({ id: item.id }); }} className="text-destructive hover:bg-destructive/10">
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </motion.div>
                    ))}
                    {(testimonialsAdmin?.items ?? []).length === 0 && (
                      <div className="rounded-xl border border-border bg-primary p-8 text-center text-sm text-text-muted">
                        {isRTL ? "لا توجد آراء بعد — أضف أول رأي موثّق." : "No testimonials yet — add the first verified one."}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* ═══════════════════ PROMO CODES ═══════════════════ */}
              {activeTab === "promos" && (
                <div className="space-y-6">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{isRTL ? "أكواد الخصم" : "Promo Codes"}</h1>
                      <p className="text-sm text-text-muted mt-1">{(promoCodes || []).length} {isRTL ? "كود" : "codes"}</p>
                    </div>
                    <Button onClick={() => { setEditingPromo({ code: "", discount: 10, type: "percentage", maxUses: 100, status: "active", validFrom: "", validUntil: "" }); setShowPromoForm(true); }} className="bg-[#06b6d4] text-background hover:bg-[#22d3ee]"><Plus className="mr-2 h-4 w-4" />{isRTL ? "إنشاء كود" : "Create Code"}</Button>
                  </div>
                  {/* ✅ RESPONSIVE TABLE (owner report 2026-12-01): scrolls
                      inside its card on phones instead of stretching the
                      page. */}
                  <div className="rounded-xl border border-border bg-primary overflow-hidden">
                    <div className="overflow-x-auto">
                    <table className="w-full min-w-[600px] text-start text-sm">
                      <thead>
                        <tr className="border-b border-border bg-[#0d1117]">
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "الكود" : "Code"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "الخصم" : "Discount"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "الاستخدامات" : "Uses"}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{t("status")}</th>
                          <th className="p-4 text-text-muted text-start font-medium">{isRTL ? "إجراءات" : "Actions"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                        {(promoCodes || []).map((p: any) => (
                          <tr key={p.id} className="border-b border-border/50 hover:bg-[rgba(6,182,212,0.02)] transition-colors">
                            <td className="p-4 font-mono text-sm text-accent-secondary">{p.code}</td>
                            <td className="p-4 text-foreground">{p.discount}{p.type === "percentage" ? "%" : " EGP"}</td>
                            <td className="p-4 text-text-muted">{p.usedCount}/{p.maxUses}</td>
                            <td className="p-4"><Badge className={`text-xs ${p.status === "active" ? "bg-[rgba(16,185,129,0.15)] text-emerald-500" : p.status === "expired" ? "bg-[rgba(245,158,11,0.15)] text-amber-500" : p.status === "used_up" ? "bg-[rgba(249,115,22,0.15)] text-orange-500" : p.status === "scheduled" ? "bg-[rgba(6,182,212,0.15)] text-cyan-500" : "bg-[#1a2233] text-text-faint"}`}>{p.status === "inactive" && isRTL ? "معطل" : p.status}</Badge></td>
                            <td className="p-4">
                              <div className="flex gap-1">
                                <Button size="sm" variant="ghost" onClick={() => { setEditingPromo(p); setShowPromoForm(true); }} className="text-accent-secondary hover:bg-[rgba(6,182,212,0.05)]"><Pencil className="h-3 w-3" /></Button>
                                <Button size="sm" variant="ghost" onClick={() => { if (confirm(isRTL ? "هل أنت متأكد من حذف هذا الكود؟" : "Delete this promo code?")) deletePromo.mutate({ id: Number(p.id) }); }} className="text-destructive hover:bg-[rgba(244,63,94,0.05)]"><Trash2 className="h-3 w-3" /></Button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              )}

              {/* ═══════════════════ PROMOTIONS ═══════════════════ */}
              {activeTab === "promotions" && (
                <div className="space-y-6">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h1 className="text-2xl font-bold text-foreground">{isRTL ? "العروض الترويجية" : "Promotions"}</h1>
                      <p className="text-sm text-text-muted mt-1">{(promotions || []).length} {isRTL ? "عرض" : "promotions"}</p>
                    </div>
                    <Button onClick={() => { setEditingPromotion({ titleEn: "", titleAr: "", subtitleEn: "", subtitleAr: "", discountText: "", ctaTextEn: "", ctaTextAr: "", ctaUrl: "", startsAt: toDateInputValue(new Date()), endsAt: "", bgGradientFrom: "#06b6d4", bgGradientTo: "#8b5cf6", textColor: "#ffffff", position: "top", showCountdown: true, isActive: true }); setShowPromotionForm(true); }} className="bg-[#06b6d4] text-background hover:bg-[#22d3ee]"><Plus className="mr-2 h-4 w-4" />{isRTL ? "إنشاء عرض" : "Create Promotion"}</Button>
                  </div>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                    {(promotions || []).map((p: any) => (
                      <motion.div key={p.id} whileHover={{ y: -4 }} className="rounded-xl border border-border bg-primary p-5">
                        <div className="flex items-start justify-between">
                          <div>
                            <h3 className="font-semibold text-foreground">{lang === "en" ? p.titleEn : p.titleAr}</h3>
                            <p className="text-sm text-text-muted mt-1">{lang === "en" ? p.subtitleEn : p.subtitleAr}</p>
                          </div>
                          <Badge className={p.isActive ? "bg-[rgba(16,185,129,0.15)] text-emerald-500" : "bg-[#1a2233] text-text-faint"}>{p.isActive ? bilingual("نشط", "Active", isRTL) : bilingual("غير نشط", "Inactive", isRTL)}</Badge>
                        </div>
                        <div className="mt-3 flex gap-2">
                          <Button size="sm" variant="ghost" onClick={() => { setEditingPromotion(p); setShowPromotionForm(true); }} className="text-accent-secondary hover:bg-[rgba(6,182,212,0.05)]"><Pencil className="mr-1 h-3 w-3" />{isRTL ? "تعديل" : "Edit"}</Button>
                          <Button size="sm" variant="ghost" onClick={() => { if (confirm(isRTL ? "هل أنت متأكد؟" : "Are you sure?")) deletePromotion.mutate({ id: p.id }); }} className="text-destructive hover:bg-[rgba(244,63,94,0.05)]"><Trash2 className="h-3 w-3" /></Button>
                        </div>
                      </motion.div>
                    ))}
                  </div>
                </div>
              )}

              {/* ═══════════════════ NOTIFICATIONS (manual broadcast) ═══════════════════ */}
              {activeTab === "notifications" && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-2xl font-bold text-foreground">{isRTL ? "الإشعارات" : "Notifications"}</h1>
                    <p className="text-sm text-text-muted mt-1">
                      {isRTL
                        ? "ابعت إشعار يدوي لكل المستخدمين المسجلين — بيظهر فورًا في جرس المنصة عند الكل"
                        : "Broadcast a notification to every registered user's bell in real time"}
                    </p>
                  </div>
                  <AdminNotificationPanel
                    onSend={(n) =>
                      // ✅ ROOT FIX: forward the composer's REAL type (the old
                      // code hardcoded "promo" and ignored the picked type —
                      // the other values weren't even in the server enum) plus
                      // the optional click-through link, and return the
                      // promise so the panel can only claim success after the
                      // backend confirms.
                      sendBroadcast.mutateAsync({
                        type: n.type,
                        title: n.titleAr || n.title,
                        message: n.messageAr || n.message,
                        titleEn: n.titleEn || undefined,
                        messageEn: n.messageEn || undefined,
                        url: n.url || undefined,
                      })
                    }
                  />
                </div>
              )}

              {/* ═══════════════════ CHATBOT (👍/👎 feedback review) ═══════════════════ */}
              {activeTab === "chatbot" && (() => {
                const fbStats = chatbotFeedbackData?.stats ?? { up: 0, down: 0, total: 0 };
                const fbItems = chatbotFeedbackData?.items ?? [];
                const satisfaction = fbStats.total > 0 ? Math.round((fbStats.up / fbStats.total) * 100) : null;
                const exportFeedback = () => {
                  // Export as eval fixtures — failing conversations feed the
                  // next prompt-iteration test suite (live-chatbot-eval).
                  const blob = new Blob([JSON.stringify(fbItems, null, 2)], { type: "application/json" });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `chatbot-feedback-${new Date().toISOString().slice(0, 10)}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                };
                return (
                  <div className="space-y-6">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h1 className="text-2xl font-bold text-foreground">{isRTL ? "تقييمات الشات بوت" : "Chatbot Feedback"}</h1>
                        <p className="text-sm text-text-muted mt-1">
                          {isRTL
                            ? "كل 👍/👎 من المستخدمين الحقيقيين — التقييمات السلبية هي وقود الجولة القادمة من تطوير البرومبت"
                            : "Every 👍/👎 from real users — downvotes fuel the next prompt iteration"}
                        </p>
                      </div>
                      <Button variant="outline" size="sm" onClick={exportFeedback} disabled={fbItems.length === 0}>
                        <Download className="h-4 w-4 me-1.5" />
                        {isRTL ? "تحميل كقصص اختبار" : "Export as eval fixtures"}
                      </Button>
                    </div>

                    {/* Stats cards */}
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div className="rounded-xl border border-border bg-primary p-4">
                        <div className="flex items-center gap-2 text-emerald-400"><ThumbsUp className="h-4 w-4" /><span className="text-xs text-text-muted">{isRTL ? "مفيد" : "Helpful"}</span></div>
                        <p className="mt-1 text-2xl font-bold text-foreground">{fbStats.up}</p>
                      </div>
                      <div className="rounded-xl border border-border bg-primary p-4">
                        <div className="flex items-center gap-2 text-red-400"><ThumbsDown className="h-4 w-4" /><span className="text-xs text-text-muted">{isRTL ? "مش دقيق" : "Not accurate"}</span></div>
                        <p className="mt-1 text-2xl font-bold text-foreground">{fbStats.down}</p>
                      </div>
                      <div className="rounded-xl border border-border bg-primary p-4">
                        <p className="text-xs text-text-muted">{isRTL ? "إجمالي التقييمات" : "Total votes"}</p>
                        <p className="mt-1 text-2xl font-bold text-foreground">{fbStats.total}</p>
                      </div>
                      <div className="rounded-xl border border-border bg-primary p-4">
                        <p className="text-xs text-text-muted">{isRTL ? "نسبة الرضا" : "Satisfaction"}</p>
                        <p className="mt-1 text-2xl font-bold text-foreground">{satisfaction === null ? "—" : `${satisfaction}%`}</p>
                      </div>
                    </div>

                    {/* Filter row */}
                    <div className="flex items-center gap-2">
                      {(["all", "up", "down"] as const).map((r) => (
                        <button
                          key={r}
                          onClick={() => setFeedbackRatingFilter(r)}
                          className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                            feedbackRatingFilter === r
                              ? "bg-cyan-500/15 text-cyan-300 border border-cyan-500/30"
                              : "text-text-muted border border-border hover:text-foreground"
                          }`}
                        >
                          {feedbackFilterLabel[r]}
                        </button>
                      ))}
                      <Button variant="ghost" size="sm" className="ms-auto" onClick={() => refetchChatbotFeedback()}>
                        {isRTL ? "تحديث" : "Refresh"}
                      </Button>
                    </div>

                    {/* Feedback list */}
                    {fbItems.length === 0 ? (
                      <div className="rounded-xl border border-border bg-primary p-10 text-center text-sm text-text-muted">
                        {isRTL ? "لسه مفيش تقييمات — أول ما المستخدمين يقيّموا ردود البوت هتظهر هنا" : "No votes yet — user ratings will appear here"}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {fbItems.map((fb) => (
                          <div key={fb.id} className="rounded-xl border border-border bg-primary p-4">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className={fb.rating === "up" ? "text-emerald-400" : "text-red-400"}>
                                {fb.rating === "up" ? "👍" : "👎"}
                              </span>
                              <Badge variant="outline">{fb.source === "telegram" ? "Telegram" : "Web"}</Badge>
                              {fb.mode && <Badge variant="outline">{fb.mode}</Badge>}
                              <Badge variant="outline">{fb.language === "en" ? "EN" : "AR"}</Badge>
                              {fb.model && <span className="text-text-muted">{fb.model}</span>}
                              <span className="ms-auto text-text-muted">{new Date(fb.createdAt).toLocaleString(isRTL ? "ar-EG" : "en-GB")}</span>
                            </div>
                            <p className="mt-2 break-words text-sm text-foreground"><span className="text-text-muted">{isRTL ? "السؤال: " : "Q: "}</span>{fb.question}</p>
                            <p className="mt-1 line-clamp-3 break-words text-xs text-text-muted"><span>{isRTL ? "الرد: " : "A: "}</span>{fb.answer}</p>
                            {fb.comment && (
                              <p className="mt-2 rounded-lg bg-amber-400/10 border border-amber-400/20 px-3 py-1.5 text-xs text-amber-300">💬 {fb.comment}</p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

            </motion.div>
          </AnimatePresence>
        </div>
      </div>

      {/* ═══════════════════ DIALOGS ═══════════════════ */}

      {/* Theme Dialog */}
      <Dialog open={themeDialogOpen} onOpenChange={setThemeDialogOpen}>
        <DialogContent className="border-border bg-primary sm:max-w-2xl">
          <DialogHeader><DialogTitle className="text-foreground">{editingTheme?.id ? bilingual("تعديل الثيم", "Edit Theme", isRTL) : bilingual("إنشاء ثيم جديد", "Create New Theme", isRTL)}</DialogTitle></DialogHeader>
          <div className="space-y-4 max-h-[60vh] overflow-y-auto">
            <div className="grid gap-1.5">
              <Label className="text-text-muted">{isRTL ? "اسم الثيم" : "Theme Name"}</Label>
              <Input value={editingTheme?.name || ""} onChange={(e) => setEditingTheme((prev) => (prev ? { ...prev, name: e.target.value } : prev))} className="border-border bg-background text-foreground" />
            </div>
            {!editingTheme?.id && (
              <div className="grid gap-1.5">
                <Label className="text-text-muted">{isRTL ? "المعرّف (Slug — اختياري)" : "Slug (optional)"}</Label>
                <Input value={editingTheme?.slug || ""} onChange={(e) => setEditingTheme((prev) => (prev ? { ...prev, slug: e.target.value } : prev))} placeholder={editingTheme?.name ? slugifyThemeName(editingTheme.name) : "custom-theme"} dir="ltr" className="border-border bg-background text-foreground" />
              </div>
            )}
            {(["primaryColor", "secondaryColor", "accentColor", "bgColor", "textColor", "cardBgColor", "borderColor"] as const).map((field) => (
              <div key={field} className="grid gap-1.5">
                <Label className="text-text-muted">{field.replaceAll(/([A-Z])/g, " $1")}</Label>
                <div className="flex items-center gap-3">
                  <input type="color" value={editingTheme?.[field] || "#000000"} onChange={(e) => setEditingTheme((prev) => (prev ? { ...prev, [field]: e.target.value } : prev))} className="h-10 w-14 cursor-pointer rounded border border-border bg-background" />
                  <Input value={editingTheme?.[field] || ""} onChange={(e) => setEditingTheme((prev) => (prev ? { ...prev, [field]: e.target.value } : prev))} className="flex-1 border-border bg-background text-foreground" dir="ltr" />
                </div>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setThemeDialogOpen(false)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button
              onClick={() => {
                const name = editingTheme?.name?.trim() || "";
                if (!name) { toast.error(isRTL ? "اسم الثيم مطلوب" : "Theme name is required"); return; }
                const colorPayload = {
                  name,
                  primaryColor: editingTheme?.primaryColor || "#06b6d4",
                  secondaryColor: editingTheme?.secondaryColor || "#0891b2",
                  accentColor: editingTheme?.accentColor || "#f59e0b",
                  bgColor: editingTheme?.bgColor || "#0a0e17",
                  cardBgColor: editingTheme?.cardBgColor || "#111827",
                  textColor: editingTheme?.textColor || "#f0f4f8",
                  borderColor: editingTheme?.borderColor || "#1f2d44",
                };
                if (editingTheme?.id) {
                  updateTheme.mutate({ id: Number(editingTheme.id), ...colorPayload });
                } else {
                  const slug = slugifyThemeName(editingTheme?.slug?.trim() || name);
                  createTheme.mutate({ slug, ...colorPayload });
                }
              }}
              className="bg-[#06b6d4] text-background"
            >
              {isRTL ? "حفظ" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Theme Confirmation */}
      <Dialog open={!!deleteConfirmId} onOpenChange={() => setDeleteConfirmId(null)}>
        <DialogContent className="border-border bg-primary sm:max-w-md">
          <DialogHeader><DialogTitle className="text-foreground">{isRTL ? "حذف الثيم" : "Delete Theme"}</DialogTitle><DialogDescription className="text-text-muted">{isRTL ? "هل أنت متأكد من حذف هذا الثيم؟" : "Are you sure you want to delete this theme?"}</DialogDescription></DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteConfirmId(null)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button variant="destructive" onClick={() => deleteTheme.mutate({ id: Number(deleteConfirmId) })} className="bg-[#e11d48] text-white">{isRTL ? "حذف" : "Delete"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Promo Form Dialog */}
      <Dialog open={showPromoForm} onOpenChange={setShowPromoForm}>
        <DialogContent className="border-border bg-primary sm:max-w-lg">
          <DialogHeader><DialogTitle className="text-foreground">{editingPromo?.id ? bilingual("تعديل الكود", "Edit Promo", isRTL) : bilingual("إنشاء كود جديد", "Create Promo", isRTL)}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الكود" : "Code"}</Label><Input value={editingPromo?.code || ""} onChange={(e) => setEditingPromo((p) => (p ? { ...p, code: e.target.value } : p))} className="border-border bg-background text-foreground" dir="ltr" /></div>
            <div className="grid grid-cols-2 gap-4">
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الخصم" : "Discount"}</Label><Input type="number" min={1} max={editingPromo?.type === "percentage" ? 100 : undefined} value={editingPromo?.discount || 0} onChange={(e) => setEditingPromo((p) => (p ? { ...p, discount: Number(e.target.value) } : p))} className="border-border bg-background text-foreground" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "النوع" : "Type"}</Label><Select value={editingPromo?.type || "percentage"} onValueChange={(v) => setEditingPromo((p) => (p ? { ...p, type: v as "percentage" | "fixed" } : p))}><SelectTrigger className="border-border bg-background text-foreground"><SelectValue /></SelectTrigger><SelectContent className="border-border bg-primary"><SelectItem value="percentage" className="text-foreground">{isRTL ? "نسبة مئوية" : "Percentage"}</SelectItem><SelectItem value="fixed" className="text-foreground">{isRTL ? "مبلغ ثابت" : "Fixed"}</SelectItem></SelectContent></Select></div>
            </div>
            <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الحد الأقصى للاستخدامات" : "Max Uses"}</Label><Input type="number" min={1} value={editingPromo?.maxUses || 100} onChange={(e) => setEditingPromo((p) => (p ? { ...p, maxUses: Number(e.target.value) } : p))} className="border-border bg-background text-foreground" /></div>
            <div className="grid grid-cols-2 gap-4">
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "يبدأ من (اختياري)" : "Valid From (optional)"}</Label><Input type="date" value={toDateInputValue(editingPromo?.validFrom)} onChange={(e) => setEditingPromo((p) => (p ? { ...p, validFrom: e.target.value } : p))} className="border-border bg-background text-foreground" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "تاريخ الانتهاء (اختياري)" : "Expires At (optional)"}</Label><Input type="date" value={toDateInputValue(editingPromo?.validUntil)} onChange={(e) => setEditingPromo((p) => (p ? { ...p, validUntil: e.target.value } : p))} className="border-border bg-background text-foreground" /></div>
            </div>
            {editingPromo?.id && (
              <div className="flex items-center gap-3">
                <Switch checked={editingPromo.isActive ?? editingPromo.status === "active"} onCheckedChange={(v) => setEditingPromo((p) => (p ? { ...p, isActive: v } : p))} />
                <Label className="text-text-muted">{isRTL ? "مفعّل" : "Active"}</Label>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowPromoForm(false)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button onClick={submitPromoForm} className="bg-[#06b6d4] text-background">
              {isRTL ? "حفظ" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Promotion Form Dialog */}
      <Dialog open={showPromotionForm} onOpenChange={setShowPromotionForm}>
        <DialogContent className="border-border bg-primary sm:max-w-lg max-h-[80vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-foreground">{editingPromotion?.id ? bilingual("تعديل العرض", "Edit Promotion", isRTL) : bilingual("إنشاء عرض جديد", "Create Promotion", isRTL)}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "العنوان (إنجليزي)" : "Title (English)"}</Label><Input value={editingPromotion?.titleEn || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, titleEn: e.target.value } : p))} className="border-border bg-background text-foreground" dir="ltr" /></div>
            <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "العنوان (عربي)" : "Title (Arabic)"}</Label><Input value={editingPromotion?.titleAr || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, titleAr: e.target.value } : p))} className="border-border bg-background text-foreground" dir="rtl" /></div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الوصف (عربي)" : "Subtitle (Arabic)"}</Label><Input value={editingPromotion?.subtitleAr || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, subtitleAr: e.target.value } : p))} className="border-border bg-background text-foreground" dir="rtl" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الوصف (إنجليزي)" : "Subtitle (English)"}</Label><Input value={editingPromotion?.subtitleEn || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, subtitleEn: e.target.value } : p))} className="border-border bg-background text-foreground" dir="ltr" /></div>
            </div>
            <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "نص الخصم" : "Discount Text"}</Label><Input value={editingPromotion?.discountText || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, discountText: e.target.value } : p))} className="border-border bg-background text-foreground" dir="ltr" /></div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "نص الزر (عربي)" : "CTA Text (Arabic)"}</Label><Input value={editingPromotion?.ctaTextAr || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, ctaTextAr: e.target.value } : p))} className="border-border bg-background text-foreground" dir="rtl" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "نص الزر (إنجليزي)" : "CTA Text (English)"}</Label><Input value={editingPromotion?.ctaTextEn || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, ctaTextEn: e.target.value } : p))} className="border-border bg-background text-foreground" dir="ltr" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "رابط الزر (CTA URL)" : "CTA URL"}</Label><Input value={editingPromotion?.ctaUrl || ""} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, ctaUrl: e.target.value } : p))} placeholder="/courses" dir="ltr" className="border-border bg-background text-foreground" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "الموضع" : "Position"}</Label><Select value={editingPromotion?.position || "top"} onValueChange={(v) => setEditingPromotion((p) => (p ? { ...p, position: v as PromotionItem["position"] } : p))}><SelectTrigger className="border-border bg-background text-foreground"><SelectValue /></SelectTrigger><SelectContent className="border-border bg-primary"><SelectItem value="top" className="text-foreground">Top Banner</SelectItem><SelectItem value="hero_above" className="text-foreground">Hero Above</SelectItem><SelectItem value="hero_below" className="text-foreground">Hero Below</SelectItem><SelectItem value="floating" className="text-foreground">Floating</SelectItem></SelectContent></Select></div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "تاريخ البداية" : "Start Date"}</Label><Input type="date" value={toDateInputValue(editingPromotion?.startsAt)} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, startsAt: e.target.value } : p))} className="border-border bg-background text-foreground" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted">{isRTL ? "تاريخ النهاية" : "End Date"}</Label><Input type="date" value={toDateInputValue(editingPromotion?.endsAt)} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, endsAt: e.target.value } : p))} className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="grid gap-1.5"><Label className="text-text-muted text-xs">{isRTL ? "لون البداية" : "Gradient From"}</Label><input type="color" value={editingPromotion?.bgGradientFrom || "#06b6d4"} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, bgGradientFrom: e.target.value } : p))} className="h-9 w-full cursor-pointer rounded border border-border bg-background" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted text-xs">{isRTL ? "لون النهاية" : "Gradient To"}</Label><input type="color" value={editingPromotion?.bgGradientTo || "#8b5cf6"} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, bgGradientTo: e.target.value } : p))} className="h-9 w-full cursor-pointer rounded border border-border bg-background" /></div>
              <div className="grid gap-1.5"><Label className="text-text-muted text-xs">{isRTL ? "لون النص" : "Text Color"}</Label><input type="color" value={editingPromotion?.textColor || "#ffffff"} onChange={(e) => setEditingPromotion((p) => (p ? { ...p, textColor: e.target.value } : p))} className="h-9 w-full cursor-pointer rounded border border-border bg-background" /></div>
            </div>
            <div className="flex items-center gap-3"><Switch checked={editingPromotion?.showCountdown ?? true} onCheckedChange={(v) => setEditingPromotion((p) => (p ? { ...p, showCountdown: v } : p))} /><Label className="text-text-muted">{isRTL ? "إظهار العد التنازلي" : "Show Countdown"}</Label></div>
            <div className="flex items-center gap-3"><Switch checked={editingPromotion?.isActive ?? true} onCheckedChange={(v) => setEditingPromotion((p) => (p ? { ...p, isActive: v } : p))} /><Label className="text-text-muted">{isRTL ? "نشط" : "Active"}</Label></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowPromotionForm(false)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button
              onClick={() => {
                const titleEn = editingPromotion?.titleEn?.trim() || "";
                const titleAr = editingPromotion?.titleAr?.trim() || "";
                const startsAt = toDateInputValue(editingPromotion?.startsAt);
                const endsAt = toDateInputValue(editingPromotion?.endsAt);
                if (!titleEn || !titleAr) { toast.error(isRTL ? "العنوان مطلوب بالعربي والإنجليزي" : "English and Arabic titles are required"); return; }
                if (!startsAt || !endsAt) { toast.error(isRTL ? "تاريخ البداية والنهاية مطلوبان" : "Start and end dates are required"); return; }
                if (new Date(endsAt) < new Date(startsAt)) { toast.error(isRTL ? "تاريخ النهاية يجب أن يكون بعد البداية" : "End date must be after start date"); return; }
                const payload = {
                  titleEn,
                  titleAr,
                  subtitleEn: editingPromotion?.subtitleEn?.trim() || undefined,
                  subtitleAr: editingPromotion?.subtitleAr?.trim() || undefined,
                  discountText: editingPromotion?.discountText?.trim() || undefined,
                  ctaTextEn: editingPromotion?.ctaTextEn?.trim() || undefined,
                  ctaTextAr: editingPromotion?.ctaTextAr?.trim() || undefined,
                  ctaUrl: editingPromotion?.ctaUrl?.trim() || undefined,
                  bgGradientFrom: editingPromotion?.bgGradientFrom || "#06b6d4",
                  bgGradientTo: editingPromotion?.bgGradientTo || "#8b5cf6",
                  textColor: editingPromotion?.textColor || "#ffffff",
                  startsAt,
                  endsAt,
                  isActive: editingPromotion?.isActive ?? true,
                  showCountdown: editingPromotion?.showCountdown ?? true,
                  position: editingPromotion?.position || "top",
                };
                if (editingPromotion?.id) {
                  updatePromotion.mutate({ id: Number(editingPromotion.id), ...payload });
                } else {
                  createPromotion.mutate(payload);
                }
              }}
              className="bg-[#06b6d4] text-background"
            >
              {isRTL ? "حفظ" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════ NEW COURSE DIALOG ═══════════════ */}
      <Dialog open={showCourseForm} onOpenChange={setShowCourseForm}>
        <DialogContent className="bg-[#0d1420] border-border max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-foreground">{isRTL ? "إنشاء كورس جديد" : "Create New Course"}</DialogTitle>
            <DialogDescription className="text-text-muted">{isRTL ? "أضف كورساً جديداً ثم أضف دروسه من زر الدروس" : "Create a course, then add lessons via the Lessons button"}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 py-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label className="text-text-muted">{isRTL ? "الـ Slug (رابط)" : "Slug (URL)"}</Label>
                <Input value={courseForm.slug} onChange={(e) => setCourseForm((f) => ({ ...f, slug: e.target.value }))} placeholder="etap-basics" className="border-border bg-background text-foreground" />
              </div>
              <div className="space-y-1">
                <Label className="text-text-muted">{isRTL ? "التصنيف" : "Category"}</Label>
                <Select value={courseForm.categoryId ? String(courseForm.categoryId) : undefined} onValueChange={(v) => setCourseForm((f) => ({ ...f, categoryId: Number(v) }))}>
                  <SelectTrigger className="border-border bg-background text-foreground"><SelectValue placeholder={isRTL ? "اختر" : "Select"} /></SelectTrigger>
                  <SelectContent>
                    {((adminCategories as unknown as CategoryItem[] | undefined) ?? []).map((c) => (
                      <SelectItem key={c.id} value={String(c.id)}>{lang === "en" ? c.nameEn : c.nameAr}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "العنوان (إنجليزي)" : "Title (EN)"}</Label><Input value={courseForm.titleEn} onChange={(e) => setCourseForm((f) => ({ ...f, titleEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "العنوان (عربي)" : "Title (AR)"}</Label><Input value={courseForm.titleAr} onChange={(e) => setCourseForm((f) => ({ ...f, titleAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "وصف قصير (إنجليزي)" : "Short desc (EN)"}</Label><Input value={courseForm.shortDescEn} onChange={(e) => setCourseForm((f) => ({ ...f, shortDescEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "وصف قصير (عربي)" : "Short desc (AR)"}</Label><Input value={courseForm.shortDescAr} onChange={(e) => setCourseForm((f) => ({ ...f, shortDescAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الوصف الكامل (إنجليزي)" : "Full description (EN)"}</Label><Textarea rows={3} value={courseForm.descriptionEn} onChange={(e) => setCourseForm((f) => ({ ...f, descriptionEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
            <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الوصف الكامل (عربي)" : "Full description (AR)"}</Label><Textarea rows={3} value={courseForm.descriptionAr} onChange={(e) => setCourseForm((f) => ({ ...f, descriptionAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "السعر (EGP)" : "Price (EGP)"}</Label><Input type="number" min={0} value={courseForm.price} onChange={(e) => setCourseForm((f) => ({ ...f, price: Number(e.target.value) }))} className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1">
                <Label className="text-text-muted">{isRTL ? "المستوى" : "Level"}</Label>
                <Select value={courseForm.level} onValueChange={(v) => setCourseForm((f) => ({ ...f, level: v }))}>
                  <SelectTrigger className="border-border bg-background text-foreground"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="beginner">{isRTL ? "مبتدئ" : "Beginner"}</SelectItem>
                    <SelectItem value="intermediate">{isRTL ? "متوسط" : "Intermediate"}</SelectItem>
                    <SelectItem value="advanced">{isRTL ? "متقدم" : "Advanced"}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "رابط الصورة" : "Thumbnail URL"}</Label><Input value={courseForm.thumbnailUrl} onChange={(e) => setCourseForm((f) => ({ ...f, thumbnailUrl: e.target.value }))} placeholder="/course-etap.jpg" className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="flex items-center gap-6 pt-1">
              <div className="flex items-center gap-2"><Switch checked={courseForm.isPremium} onCheckedChange={(v) => setCourseForm((f) => ({ ...f, isPremium: v }))} /><Label className="text-text-muted">{isRTL ? "مدفوع" : "Premium"}</Label></div>
              <div className="flex items-center gap-2"><Switch checked={courseForm.isPublished} onCheckedChange={(v) => setCourseForm((f) => ({ ...f, isPublished: v }))} /><Label className="text-text-muted">{isRTL ? "منشور" : "Published"}</Label></div>
              <div className="flex items-center gap-2"><Switch checked={courseForm.isFeatured} onCheckedChange={(v) => setCourseForm((f) => ({ ...f, isFeatured: v }))} /><Label className="text-text-muted">{isRTL ? "مميز" : "Featured"}</Label></div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCourseForm(false)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button onClick={submitCourseForm} disabled={createCourse.isPending} className="bg-[#06b6d4] text-background">{createCourse.isPending ? bilingual("جارٍ الإنشاء...", "Creating...", isRTL) : bilingual("إنشاء", "Create", isRTL)}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════ LESSONS MANAGER DIALOG ═══════════════ */}
      <Dialog open={!!lessonsCourse} onOpenChange={(open) => { if (!open) setLessonsCourse(null); }}>
        <DialogContent className="bg-[#0d1420] border-border max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-foreground">{isRTL ? `دروس: ${lessonsCourse?.titleAr ?? ""}` : `Lessons: ${lessonsCourse?.titleEn ?? ""}`}</DialogTitle>
            <DialogDescription className="text-text-muted">{(lessonsData?.items as LessonItem[] | undefined)?.length ?? 0} {isRTL ? "درس — الفيديو رابط يوتيوب من البلايليست (يُبث جوه الموقع) أو مفتاح R2" : "lessons — each video is a YouTube playlist link (streams in-site) or an R2 key"}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            {((lessonsData?.items as LessonItem[] | undefined) ?? []).length === 0 && (
              <p className="text-sm text-text-muted text-center py-6">{isRTL ? "لا توجد دروس بعد — اضغط إضافة درس" : "No lessons yet — click Add Lesson"}</p>
            )}
            {((lessonsData?.items as LessonItem[] | undefined) ?? []).map((lesson, idx) => {
              const lessonYtId = extractYouTubeId(lesson.videoUrl);
              // ✅ MOBILE FIX: flex-wrap — the row's fixed children (number chip +
              //    thumbnail + 5 action buttons ≈ 330px) exceeded the ~240px content
              //    box of a phone-width dialog and painted outside it. Wrapping keeps
              //    every control visible; the thumbnail hides on the smallest
              //    screens where there is simply no room for it.
              return (
              <div key={lesson.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background p-3">
                <span className="w-6 h-6 shrink-0 rounded-full bg-[#1f2d44] text-accent-secondary text-xs flex items-center justify-center">{idx + 1}</span>
                {lessonYtId && (
                  <img
                    src={buildYouTubeThumbnailUrl(lessonYtId, "mq")}
                    alt=""
                    loading="lazy"
                    className="h-10 w-[72px] shrink-0 rounded-md object-cover border border-border max-sm:hidden"
                    onError={(e) => { e.currentTarget.style.opacity = "0.2"; }}
                  />
                )}
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">{lang === "en" ? lesson.titleEn : lesson.titleAr}</p>
                  <div className="mt-0.5 flex items-center gap-2 text-xs text-text-muted">
                    <LessonSourceBadge videoUrl={lesson.videoUrl} isRTL={isRTL} />
                    <span>{lesson.durationMinutes ?? 0} min</span>
                  </div>
                </div>
                <div className="flex gap-1">
                  {lesson.isFree && <Badge className="bg-[rgba(16,185,129,0.15)] text-emerald-500 text-[10px]">{isRTL ? "مجاني" : "Free"}</Badge>}
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-text-muted" aria-label={isRTL ? "تحريك لأعلى" : "Move up"} disabled={idx === 0 || moveLesson.isPending} onClick={() => moveLesson.mutate({ id: lesson.id, direction: "up" })} data-testid={`lesson-move-up-${lesson.id}`}><ChevronUp className="h-3.5 w-3.5" /></Button>
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-text-muted" aria-label={isRTL ? "تحريك لأسفل" : "Move down"} disabled={idx === (((lessonsData?.items as LessonItem[] | undefined) ?? []).length - 1) || moveLesson.isPending} onClick={() => moveLesson.mutate({ id: lesson.id, direction: "down" })} data-testid={`lesson-move-down-${lesson.id}`}><ChevronDown className="h-3.5 w-3.5" /></Button>
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-accent-secondary" title={isRTL ? "بنك أسئلة الاختبار" : "Quiz question bank"} aria-label={isRTL ? "بنك أسئلة الاختبار" : "Quiz question bank"} onClick={() => { setQuizLesson(lesson); setShowQuizForm(false); }} data-testid={`lesson-quiz-${lesson.id}`}><ListChecks className="h-3.5 w-3.5" /></Button>
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-accent-secondary" onClick={() => openLessonForm(lesson)}><Pencil className="h-3.5 w-3.5" /></Button>
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" onClick={() => { if (window.confirm(isRTL ? "حذف هذا الدرس؟" : "Delete this lesson?")) deleteLesson.mutate({ id: lesson.id }); }}><Trash2 className="h-3.5 w-3.5" /></Button>
                </div>
              </div>
              );
            })}
                <div className="flex flex-wrap items-center gap-2 py-2">
                  <Button variant="outline" className="flex-1 border-dashed border-border text-accent-secondary hover:bg-[rgba(6,182,212,0.05)] min-h-11" onClick={() => openLessonForm()}>
                    <Plus className="h-4 w-4 mr-1" />{isRTL ? "إضافة درس" : "Add Lesson"}
                  </Button>
                  <Button
                    variant="outline"
                    className="flex-1 border-[rgba(255,59,48,0.35)] text-[#ff5f57] hover:bg-[rgba(255,59,48,0.08)] min-h-11"
                    onClick={() => { if (lessonsCourse) importAllPlaylist.mutate({ courseId: lessonsCourse.id }); }}
                    disabled={importAllPlaylist.isPending}
                    data-testid="import-all-playlist"
                  >
                    {importAllPlaylist.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <ListVideo className="h-4 w-4 mr-1" />}
                    {importAllPlaylist.isPending
                      ? bilingual("جارٍ الاستيراد...", "Importing...", isRTL)
                      : bilingual("استيراد كل فيديوهات البلايليست", "Import ALL playlist videos", isRTL)}
                  </Button>
                </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ═══════════════ LESSON FORM DIALOG ═══════════════ */}
      <Dialog open={showLessonForm} onOpenChange={setShowLessonForm}>
        <DialogContent className="bg-[#0d1420] border-border max-w-xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-foreground">{editingLesson ? bilingual("تعديل الدرس", "Edit Lesson", isRTL) : bilingual("درس جديد", "New Lesson", isRTL)}</DialogTitle>
            <DialogDescription className="text-text-muted">{isRTL ? "رابط يوتيوب من بلايليست القناة (يُبث جوه الموقع) أو مفتاح R2 مثل etap/lesson01.mp4" : "A YouTube playlist link (streams in-site) or an R2 key like etap/lesson01.mp4"}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 py-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "العنوان (إنجليزي)" : "Title (EN)"}</Label><Input value={lessonForm.titleEn} onChange={(e) => setLessonForm((f) => ({ ...f, titleEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "العنوان (عربي)" : "Title (AR)"}</Label><Input value={lessonForm.titleAr} onChange={(e) => setLessonForm((f) => ({ ...f, titleAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الوصف (إنجليزي)" : "Description (EN)"}</Label><Textarea rows={2} value={lessonForm.descriptionEn} onChange={(e) => setLessonForm((f) => ({ ...f, descriptionEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الوصف (عربي)" : "Description (AR)"}</Label><Textarea rows={2} value={lessonForm.descriptionAr} onChange={(e) => setLessonForm((f) => ({ ...f, descriptionAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-text-muted">{isRTL ? "رابط الفيديو" : "Video URL"}</Label>
                <button
                  type="button"
                  onClick={() => setShowPlaylistImport(true)}
                  className="inline-flex items-center gap-1 rounded-md bg-[rgba(255,59,48,0.08)] px-2 py-1 text-[11px] font-semibold text-[#ff5f57] transition-colors hover:bg-[rgba(255,59,48,0.16)]"
                >
                  <YoutubeIcon className="h-3.5 w-3.5" />
                  {isRTL ? "استيراد من بلايليست اليوتيوب" : "Import from YouTube playlist"}
                </button>
              </div>
              <Input value={lessonForm.videoUrl} onChange={(e) => setLessonForm((f) => ({ ...f, videoUrl: e.target.value }))} placeholder={isRTL ? "https://www.youtube.com/watch?v=... أو etap/lesson01.mp4" : "https://www.youtube.com/watch?v=... or etap/lesson01.mp4"} dir={extractYouTubeId(lessonForm.videoUrl) ? "ltr" : undefined} className="border-border bg-background text-foreground" />
              {extractYouTubeId(lessonForm.videoUrl) && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex items-center gap-1 text-[11px] font-medium text-[#22d3ee]">
                    <YoutubeIcon className="h-3 w-3" />
                    {isRTL ? "يوتيوب ✓ — هيُبث جوه الموقع من البلايليست بدون تحميل على السيرفر" : "YouTube ✓ — streams inside the site from the playlist, nothing hosted here"}
                  </p>
                  <button
                    type="button"
                    onClick={() => syncYouTubeTitle.mutate({ url: lessonForm.videoUrl })}
                    disabled={syncYouTubeTitle.isPending}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[rgba(34,211,238,0.1)] px-2 py-1 text-[11px] font-semibold text-[#22d3ee] transition-colors hover:bg-[rgba(34,211,238,0.2)] disabled:opacity-50"
                  >
                    <YoutubeIcon className="h-3 w-3" />
                    {syncYouTubeTitle.isPending
                      ? bilingual("جاري الجلب...", "Fetching...", isRTL)
                      : bilingual("استخدم عنوان اليوتيوب الرسمي", "Use official YouTube title", isRTL)}
                  </button>
                </div>
              )}
              {!extractYouTubeId(lessonForm.videoUrl) && lessonForm.videoUrl.trim() && (
                <p className="text-[11px] text-text-muted">{isRTL ? "رابط مباشر / مفتاح R2 — هيُبث من مشغل المنصة المحمي" : "Direct link / R2 key — plays in the protected self-hosted player"}</p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "المدة (دقائق)" : "Duration (min)"}</Label><Input type="number" min={0} max={1440} value={lessonForm.durationMinutes} onChange={(e) => setLessonForm((f) => ({ ...f, durationMinutes: Number(e.target.value) }))} className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="flex items-center gap-6 pt-1">
              <div className="flex items-center gap-2"><Switch checked={lessonForm.isFree} onCheckedChange={(v) => setLessonForm((f) => ({ ...f, isFree: v }))} /><Label className="text-text-muted">{isRTL ? "معاينة مجانية" : "Free preview"}</Label></div>
              <div className="flex items-center gap-2"><Switch checked={lessonForm.isPublished} onCheckedChange={(v) => setLessonForm((f) => ({ ...f, isPublished: v }))} /><Label className="text-text-muted">{isRTL ? "منشور" : "Published"}</Label></div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowLessonForm(false)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button onClick={submitLessonForm} disabled={createLesson.isPending || updateLesson.isPending} className="bg-[#06b6d4] text-background">{isRTL ? "حفظ" : "Save"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════ YOUTUBE PLAYLIST IMPORT DIALOG ═══════════════ */}
      {/* One-click lesson → playlist-video binding: lists the channel's
          playlist (the same multi-source pipeline the notification watcher
          uses), and fills the lesson form with the chosen watch link. */}
      <Dialog open={showPlaylistImport} onOpenChange={setShowPlaylistImport}>
        <DialogContent className="bg-[#0d1420] border-border max-w-xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-foreground">
              <YoutubeIcon className="h-4 w-4 text-[#ff5f57]" />
              {isRTL ? "فيديوهات بلايليست القناة" : "Channel playlist videos"}
            </DialogTitle>
            <DialogDescription className="text-text-muted">
              {isRTL
                ? "قائمة حية من بلايليست القناة — نفس الفيديوهات الموجودة فعلاً على يوتيوب ونفس عناوينها حرفياً. اختار فيديو والرابط والعنوان بيتملّوا لوحدهم"
                : "Live view of the channel playlist — exactly the videos that exist on YouTube with their exact titles. Pick one and both the link and the title auto-fill"}
            </DialogDescription>
          </DialogHeader>
          <PlaylistImportList
            isRTL={isRTL}
            onPick={({ watchUrl, title }) => {
              setLessonForm((f) => ({ ...f, videoUrl: watchUrl, titleAr: title, titleEn: title }));
              setShowPlaylistImport(false);
              toast.success(isRTL ? "الفيديو اتحط بعنوانه الرسمي من يوتيوب حرفياً — اضغط حفظ" : "Video set with its exact YouTube title — press Save");
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowPlaylistImport(false)} className="border-border text-text-muted">{isRTL ? "إغلاق" : "Close"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* ═══════════════ ARTICLE FORM DIALOG ═══════════════ */}
      <Dialog open={showArticleForm} onOpenChange={setShowArticleForm}>
        <DialogContent className="bg-[#0d1420] border-border max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-foreground">{articleForm.id ? bilingual("تعديل المقال", "Edit Article", isRTL) : bilingual("مقال جديد", "New Article", isRTL)}</DialogTitle>
            <DialogDescription className="text-text-muted">{isRTL ? "المحتوى نصي — فقرات بأسطر فارغة، ## للعناوين الفرعية، - للقوائم" : "Plain text — blank-line paragraphs, ## subheadings, - list items"}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 py-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "العنوان (عربي)" : "Title (AR)"}</Label><Input value={articleForm.titleAr} onChange={(e) => setArticleForm((f) => ({ ...f, titleAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "العنوان (إنجليزي)" : "Title (EN)"}</Label><Input value={articleForm.titleEn} onChange={(e) => setArticleForm((f) => ({ ...f, titleEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الـ Slug (اختياري)" : "Slug (optional)"}</Label><Input value={articleForm.slug} onChange={(e) => setArticleForm((f) => ({ ...f, slug: e.target.value }))} placeholder="etap-guide" dir="ltr" className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الفئة" : "Category"}</Label><Input value={articleForm.category} onChange={(e) => setArticleForm((f) => ({ ...f, category: e.target.value }))} className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "المقتطف (عربي)" : "Excerpt (AR)"}</Label><Textarea rows={2} value={articleForm.excerptAr} onChange={(e) => setArticleForm((f) => ({ ...f, excerptAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "المقتطف (إنجليزي)" : "Excerpt (EN)"}</Label><Textarea rows={2} value={articleForm.excerptEn} onChange={(e) => setArticleForm((f) => ({ ...f, excerptEn: e.target.value }))} className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "الوسوم (فاصلة بينها)" : "Tags (comma-separated)"}</Label><Input value={articleForm.tags} onChange={(e) => setArticleForm((f) => ({ ...f, tags: e.target.value }))} placeholder="ETAP, تحليل أنظمة" className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "رابط صورة الغلاف" : "Cover image URL"}</Label><Input value={articleForm.coverImage} onChange={(e) => setArticleForm((f) => ({ ...f, coverImage: e.target.value }))} placeholder="/course-etap.jpg" dir="ltr" className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "المحتوى (عربي)" : "Content (AR)"}</Label><Textarea rows={10} value={articleForm.contentAr} onChange={(e) => setArticleForm((f) => ({ ...f, contentAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground leading-relaxed" /></div>
            <div className="space-y-1"><Label className="text-text-muted">{isRTL ? "المحتوى (إنجليزي — اختياري)" : "Content (EN — optional)"}</Label><Textarea rows={8} value={articleForm.contentEn} onChange={(e) => setArticleForm((f) => ({ ...f, contentEn: e.target.value }))} dir="ltr" className="border-border bg-background text-foreground leading-relaxed" /></div>
            <div className="flex items-center gap-6 pt-1">
              <div className="flex items-center gap-2"><Switch checked={articleForm.isPublished} onCheckedChange={(v) => setArticleForm((f) => ({ ...f, isPublished: v }))} /><Label className="text-text-muted">{isRTL ? "نشر" : "Published"}</Label></div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowArticleForm(false)} className="border-border text-text-muted">{isRTL ? "إلغاء" : "Cancel"}</Button>
            <Button onClick={submitArticleForm} disabled={createArticle.isPending || updateArticle.isPending} className="bg-[#06b6d4] text-background">{isRTL ? "حفظ" : "Save"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════ CATEGORIES MANAGER DIALOG ═══════════════ */}
      <Dialog open={showCats} onOpenChange={setShowCats}>
        <DialogContent className="bg-[#0d1420] border-border max-w-2xl max-h-[85vh] overflow-y-auto" data-testid="categories-dialog">
          <DialogHeader>
            <DialogTitle className="text-foreground">{isRTL ? "إدارة التصنيفات" : "Manage Categories"}</DialogTitle>
            <DialogDescription className="text-text-muted">{isRTL ? "التصنيفات تظهر في صفحة الكورسات والفلاتر — لا يمكن حذف تصنيف فيه كورسات" : "Categories appear on the courses page and filters — a category with courses cannot be deleted"}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            {((adminCats?.items as CatItem[] | undefined) ?? []).length === 0 && (
              <p className="text-sm text-text-muted text-center py-4">{isRTL ? "لا توجد تصنيفات بعد" : "No categories yet"}</p>
            )}
            {((adminCats?.items as CatItem[] | undefined) ?? []).map((cat) => (
              <div key={cat.id} className="flex items-center gap-3 rounded-lg border border-border bg-background p-3" data-testid={`category-row-${cat.id}`}>
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[rgba(6,182,212,0.12)]"><FolderTree className="h-4 w-4 text-accent-secondary" /></div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">{isRTL ? cat.nameAr : cat.nameEn} <span className="text-text-faint" dir="ltr">/{cat.slug}</span></p>
                  <p className="text-xs text-text-muted">{cat.courseCount} {isRTL ? "كورس" : "courses"} · {isRTL ? "ترتيب" : "order"} {cat.sortOrder}</p>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-accent-secondary" aria-label={isRTL ? "تعديل" : "Edit"} onClick={() => { setCatForm({ id: cat.id, slug: cat.slug, nameEn: cat.nameEn, nameAr: cat.nameAr, icon: cat.icon, sortOrder: cat.sortOrder }); }}><Pencil className="h-3.5 w-3.5" /></Button>
                  <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" aria-label={isRTL ? "حذف" : "Delete"} disabled={cat.courseCount > 0 || deleteCategory.isPending} onClick={() => { if (window.confirm(isRTL ? `حذف التصنيف «${cat.nameAr}»؟` : `Delete category "${cat.nameEn}"?`)) deleteCategory.mutate({ id: cat.id }); }}><Trash2 className="h-3.5 w-3.5" /></Button>
                </div>
              </div>
            ))}
            <Button variant="outline" className="w-full border-dashed border-border text-accent-secondary hover:bg-[rgba(6,182,212,0.05)] min-h-11" onClick={() => setCatForm({ slug: "", nameEn: "", nameAr: "", icon: "book", sortOrder: 0 })} data-testid="add-category">
              <Plus className="h-4 w-4 mr-1" />{isRTL ? "تصنيف جديد" : "New Category"}
            </Button>
          </div>
          <div className="grid gap-3 border-t border-border pt-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "الاسم (عربي)" : "Name (AR)"}</Label><Input value={catForm.nameAr} onChange={(e) => setCatForm((f) => ({ ...f, nameAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" data-testid="category-name-ar" /></div>
              <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "الاسم (إنجليزي)" : "Name (EN)"}</Label><Input value={catForm.nameEn} onChange={(e) => setCatForm((f) => ({ ...f, nameEn: e.target.value }))} className="border-border bg-background text-foreground" data-testid="category-name-en" /></div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "المعرف (slug)" : "Slug"}</Label><Input value={catForm.slug} onChange={(e) => setCatForm((f) => ({ ...f, slug: e.target.value }))} placeholder="power-systems" dir="ltr" disabled={!!catForm.id} className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "الأيقونة" : "Icon"}</Label><Input value={catForm.icon} onChange={(e) => setCatForm((f) => ({ ...f, icon: e.target.value }))} dir="ltr" className="border-border bg-background text-foreground" /></div>
              <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "الترتيب" : "Sort order"}</Label><Input type="number" value={catForm.sortOrder} onChange={(e) => setCatForm((f) => ({ ...f, sortOrder: Number(e.target.value) || 0 }))} className="border-border bg-background text-foreground" /></div>
            </div>
            <div className="flex justify-end gap-2">
              {catForm.id && <Button variant="outline" className="border-border text-text-muted" onClick={() => setCatForm({ slug: "", nameEn: "", nameAr: "", icon: "book", sortOrder: 0 })}>{isRTL ? "جديد" : "New"}</Button>}
              <Button onClick={submitCatForm} disabled={createCategory.isPending || updateCategory.isPending} className="bg-[#06b6d4] text-background" data-testid="save-category">
                <Save className="h-3.5 w-3.5 mr-1" />{catForm.id ? bilingual("حفظ التعديل", "Save changes", isRTL) : bilingual("إنشاء", "Create", isRTL)}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ═══════════════ QUIZ QUESTION BANK DIALOG ═══════════════ */}
      <Dialog open={!!quizLesson} onOpenChange={(open) => { if (!open) { setQuizLesson(null); setShowQuizForm(false); } }}>
        <DialogContent className="bg-[#0d1420] border-border max-w-2xl max-h-[85vh] overflow-y-auto" data-testid="quiz-dialog">
          <DialogHeader>
            <DialogTitle className="text-foreground">{isRTL ? `أسئلة اختبار: ${quizLesson?.titleAr ?? ""}` : `Quiz: ${quizLesson?.titleEn ?? ""}`}</DialogTitle>
            <DialogDescription className="text-text-muted">
              {isRTL
                ? "الشهادة تشترط معدلاً ≥70% — أضف أسئلة بخيارات صحيحة واضحة. الإجابة الصحيحة تُخبَّر للطالب أبداً."
                : "Certificates require a ≥70% average — add clear questions. The correct answer is never sent to students."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            {((quizData?.items as QuizItem[] | undefined) ?? []).length === 0 && (
              <p className="text-sm text-text-muted text-center py-4" data-testid="quiz-empty">{isRTL ? "لا توجد أسئلة بعد — أضف أول سؤال" : "No questions yet — add the first one"}</p>
            )}
            {((quizData?.items as QuizItem[] | undefined) ?? []).map((q, i) => (
              <div key={q.id} className="rounded-lg border border-border bg-background p-3" data-testid={`quiz-row-${q.id}`}>
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-medium text-foreground">{i + 1}. {isRTL ? q.questionAr : q.questionEn}</p>
                  <div className="flex gap-1 shrink-0">
                    <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-accent-secondary" aria-label={isRTL ? "تعديل" : "Edit"} onClick={() => openQuizForm(q)}><Pencil className="h-3.5 w-3.5" /></Button>
                    <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" aria-label={isRTL ? "حذف" : "Delete"} onClick={() => { if (window.confirm(isRTL ? "حذف هذا السؤال؟" : "Delete this question?")) deleteQuizQuestion.mutate({ id: q.id }); }}><Trash2 className="h-3.5 w-3.5" /></Button>
                  </div>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {(isRTL ? (q.optionsAr ?? []) : (q.optionsEn ?? [])).map((opt, oi) => (
                    <span key={`${q.id}-opt-${oi}`} className={`rounded px-2 py-0.5 text-[11px] ${oi === q.correctIndex ? "bg-[rgba(16,185,129,0.15)] text-emerald-500 font-semibold" : "bg-[rgba(31,45,68,0.6)] text-text-muted"}`}>
                      {oi === q.correctIndex ? "✓ " : ""}{opt}
                    </span>
                  ))}
                  <span className="rounded bg-[rgba(245,158,11,0.12)] px-2 py-0.5 text-[10px] text-amber-500">{q.points} {isRTL ? "نقطة" : "pts"}</span>
                </div>
              </div>
            ))}
            <Button variant="outline" className="w-full border-dashed border-border text-accent-secondary hover:bg-[rgba(6,182,212,0.05)] min-h-11" onClick={() => openQuizForm()} data-testid="add-quiz-question">
              <Plus className="h-4 w-4 mr-1" />{isRTL ? "سؤال جديد" : "New Question"}
            </Button>
          </div>
          {showQuizForm && (
            <div className="grid gap-3 border-t border-border pt-3" data-testid="quiz-form">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "السؤال (عربي)" : "Question (AR)"}</Label><Textarea rows={2} value={quizForm.questionAr} onChange={(e) => setQuizForm((f) => ({ ...f, questionAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" data-testid="quiz-question-ar" /></div>
                <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "السؤال (إنجليزي)" : "Question (EN)"}</Label><Textarea rows={2} value={quizForm.questionEn} onChange={(e) => setQuizForm((f) => ({ ...f, questionEn: e.target.value }))} className="border-border bg-background text-foreground" data-testid="quiz-question-en" /></div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "الخيارات العربية (خيار في كل سطر)" : "Arabic options (one per line)"}</Label><Textarea rows={4} value={quizForm.optionsAr} onChange={(e) => setQuizForm((f) => ({ ...f, optionsAr: e.target.value }))} dir="rtl" className="border-border bg-background text-foreground" data-testid="quiz-options-ar" /></div>
                <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "الخيارات الإنجليزية (خيار في كل سطر)" : "English options (one per line)"}</Label><Textarea rows={4} value={quizForm.optionsEn} onChange={(e) => setQuizForm((f) => ({ ...f, optionsEn: e.target.value }))} className="border-border bg-background text-foreground" data-testid="quiz-options-en" /></div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label className="text-text-muted text-xs">{isRTL ? "رقم الإجابة الصحيحة" : "Correct option index"}</Label>
                  <Select value={String(quizForm.correctIndex)} onValueChange={(v) => setQuizForm((f) => ({ ...f, correctIndex: Number(v) }))}>
                    <SelectTrigger className="border-border bg-background text-foreground" data-testid="quiz-correct-index"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {[0, 1, 2, 3, 4, 5].map((n) => <SelectItem key={n} value={String(n)}>{isRTL ? `الخيار ${n + 1}` : `Option ${n + 1}`}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1"><Label className="text-text-muted text-xs">{isRTL ? "النقاط" : "Points"}</Label><Input type="number" min={1} max={100} value={quizForm.points} onChange={(e) => setQuizForm((f) => ({ ...f, points: Number(e.target.value) || 10 }))} className="border-border bg-background text-foreground" /></div>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="outline" className="border-border text-text-muted" onClick={() => setShowQuizForm(false)}>{isRTL ? "إلغاء" : "Cancel"}</Button>
                <Button onClick={submitQuizForm} disabled={createQuizQuestion.isPending || updateQuizQuestion.isPending} className="bg-[#06b6d4] text-background" data-testid="save-quiz-question">
                  <Save className="h-3.5 w-3.5 mr-1" />{quizForm.id ? bilingual("حفظ التعديل", "Save changes", isRTL) : bilingual("إضافة السؤال", "Add question", isRTL)}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ═══════════════ COURSE ROSTER (ENROLLMENTS) DIALOG ═══════════════ */}
      <Dialog open={!!rosterCourse} onOpenChange={(open) => { if (!open) setRosterCourse(null); }}>
        <DialogContent className="bg-[#0d1420] border-border max-w-3xl max-h-[85vh] overflow-y-auto" data-testid="roster-dialog">
          <DialogHeader>
            <DialogTitle className="text-foreground">{isRTL ? `طلاب: ${rosterCourse?.titleAr ?? ""}` : `Students: ${rosterCourse?.titleEn ?? ""}`}</DialogTitle>
            <DialogDescription className="text-text-muted">{isRTL ? "منح وصول يدوياً لمن دفع خارج المنصة، أو اسحب الوصول — كل شيء يُحدَّث فوراً" : "Grant access manually (e.g. paid off-platform) or revoke it — everything updates instantly"}</DialogDescription>
          </DialogHeader>

          {/* Status filter chips */}
          <div className="flex flex-wrap gap-1.5 py-1" data-testid="roster-filters">
            {(["all", "active", "completed", "refunded", "cancelled"] as const).map((s) => (
              <button
                key={s}
                onClick={() => setRosterStatus(s)}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition ${rosterStatus === s ? "bg-[#06b6d4] text-background" : "border border-border text-text-muted hover:bg-[rgba(6,182,212,0.06)]"}`}
                data-testid={`roster-filter-${s}`}
              >
                {rosterStatusLabel[s]}
                {rosterCounts && typeof rosterCounts[s] === "number" ? ` (${rosterCounts[s]})` : ""}
              </button>
            ))}
          </div>

          {/* Manual grant */}
          <div className="rounded-lg border border-border bg-background p-3 space-y-2" data-testid="grant-box">
            <div className="flex items-center gap-2">
              <UserPlus className="h-4 w-4 text-emerald-500" />
              <p className="text-sm font-medium text-foreground">{isRTL ? "منح وصول يدوي" : "Manual grant"}</p>
            </div>
            <Input value={grantQuery} onChange={(e) => setGrantQuery(e.target.value)} placeholder={isRTL ? "ابحث بالبريد أو اسم المستخدم (حرفان على الأقل)..." : "Search by email or username (min 2 chars)..."} className="border-border bg-primary text-foreground" data-testid="grant-search" />
            {grantQuery.trim().length >= 2 && ((grantUsers?.items as { id: number; username: string; email: string; fullName: string | null }[] | undefined) ?? []).length > 0 && (
              <div className="grid gap-1 max-h-40 overflow-y-auto">
                {((grantUsers?.items as { id: number; username: string; email: string; fullName: string | null }[] | undefined) ?? []).map((u) => (
                  <button
                    key={u.id}
                    className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-start hover:bg-[rgba(6,182,212,0.06)]"
                    onClick={() => { if (rosterCourse) grantEnrollment.mutate({ courseId: rosterCourse.id, userId: u.id }); }}
                    data-testid={`grant-user-${u.id}`}
                  >
                    <span className="text-sm text-foreground truncate">{u.fullName || u.username} <span className="text-text-faint" dir="ltr">({u.email})</span></span>
                    <span className="text-xs font-semibold text-emerald-500">{isRTL ? "تسجيل" : "Enroll"}</span>
                  </button>
                ))}
              </div>
            )}
            {grantQuery.trim().length >= 2 && ((grantUsers?.items as unknown[] | undefined) ?? []).length === 0 && (
              <p className="text-xs text-text-faint">{isRTL ? "لا نتائج مطابقة" : "No matching users"}</p>
            )}
          </div>

          {/* Roster list */}
          <div className="space-y-2" data-testid="roster-list">
            <Input value={rosterSearch} onChange={(e) => setRosterSearch(e.target.value)} placeholder={isRTL ? "تصفية القائمة الحالية..." : "Filter current list..."} className="border-border bg-background text-foreground" />
            {((rosterData?.items as RosterRow[] | undefined) ?? []).length === 0 && (
              <p className="text-sm text-text-muted text-center py-4" data-testid="roster-empty">{isRTL ? "لا يوجد طلاب مطابقون" : "No matching students"}</p>
            )}
            {((rosterData?.items as RosterRow[] | undefined) ?? []).map((row, ri) => (
              <div key={row.id} className={`flex items-center gap-3 rounded-lg border border-border bg-background p-3${ri >= 8 ? " cv-auto-row" : ""}`} data-testid={`roster-row-${row.id}`}>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[rgba(139,92,246,0.14)] text-sm font-bold text-violet-400">{(row.fullName || row.username || "?").charAt(0).toUpperCase()}</div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">{row.fullName || row.username}</p>
                  <p className="text-xs text-text-muted truncate" dir="ltr">{row.email} · {Math.round(Number(row.progress))}% {isRTL ? "تقدم" : "progress"}</p>
                </div>
                <Badge className={`text-[10px] ${rosterStatusBadgeClass[row.status] ?? "bg-[rgba(244,63,94,0.12)] text-destructive"}`}>
                  {rosterStatusLabel[row.status] ?? bilingual("ملغى", "Cancelled", isRTL)}
                </Badge>
                <div className="flex gap-1">
                  {row.status !== "active" ? (
                    <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-emerald-500" title={bilingual("إعادة تفعيل", "Reactivate", isRTL)} aria-label={bilingual("إعادة تفعيل", "Reactivate", isRTL)} onClick={() => reactivateEnrollment.mutate({ enrollmentId: row.id })} data-testid={`reactivate-${row.id}`}><RotateCcw className="h-3.5 w-3.5" /></Button>
                  ) : (
                    <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-destructive" title={bilingual("سحب الوصول", "Revoke access", isRTL)} aria-label={bilingual("سحب الوصول", "Revoke access", isRTL)} onClick={() => { if (window.confirm(bilingual(`سحب وصول ${row.fullName || row.username} من هذا الكورس؟`, `Revoke ${row.fullName || row.username}'s access to this course?`, isRTL))) revokeEnrollment.mutate({ enrollmentId: row.id }); }} data-testid={`revoke-${row.id}`}><UserMinus className="h-3.5 w-3.5" /></Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );

  function openArticleForm(a?: ArticleRow) {
    setArticleForm(a ? { id: a.id, slug: a.slug, titleAr: a.titleAr, titleEn: a.titleEn, excerptAr: a.excerptAr ?? "", excerptEn: a.excerptEn ?? "", contentAr: a.contentAr, contentEn: a.contentEn ?? "", coverImage: a.coverImage ?? "", category: a.category, tags: a.tags ?? "", isPublished: a.isPublished } : { ...emptyArticleForm });
    setShowArticleForm(true);
  }

  function submitArticleForm() {
    if (!articleForm.titleAr.trim() || !articleForm.titleEn.trim() || !articleForm.contentAr.trim()) {
      toast.error(isRTL ? "العنوانان والمحتوى العربي مطلوبة" : "Both titles and Arabic content are required");
      return;
    }
    const payload = { titleAr: articleForm.titleAr.trim(), titleEn: articleForm.titleEn.trim(), excerptAr: articleForm.excerptAr || undefined, excerptEn: articleForm.excerptEn || undefined, contentAr: articleForm.contentAr, contentEn: articleForm.contentEn || undefined, coverImage: articleForm.coverImage || undefined, category: articleForm.category.trim() || "general", tags: articleForm.tags || undefined, isPublished: articleForm.isPublished, sortOrder: 0 };
    if (articleForm.id) updateArticle.mutate({ id: articleForm.id, ...payload });
    else createArticle.mutate({ slug: articleForm.slug || undefined, ...payload });
  }

  function openEditTheme(theme: ThemeItem) { setEditingTheme({ ...theme }); setThemeDialogOpen(true); }

  function submitPromoForm() {
    const code = editingPromo?.code?.trim() || "";
    const discount = Number(editingPromo?.discount ?? 0);
    const promoType = editingPromo?.type || "percentage";
    const maxUses = Number(editingPromo?.maxUses ?? 1);
    if (code.length < 2) { toast.error(isRTL ? "الكود يجب أن يكون حرفين على الأقل" : "Code must be at least 2 characters"); return; }
    if (!Number.isFinite(discount) || discount <= 0) { toast.error(isRTL ? "قيمة الخصم يجب أن تكون أكبر من صفر" : "Discount must be positive"); return; }
    if (promoType === "percentage" && discount > 100) { toast.error(isRTL ? "النسبة لا يمكن أن تتجاوز 100%" : "Percentage cannot exceed 100%"); return; }
    if (!Number.isFinite(maxUses) || maxUses < 1) { toast.error(isRTL ? "الحد الأقصى يجب أن يكون 1 على الأقل" : "Max uses must be at least 1"); return; }
    const validFromVal = editingPromo?.validFrom ? toDateInputValue(editingPromo.validFrom) : undefined;
    const expiresAtVal = editingPromo?.validUntil ? toDateInputValue(editingPromo.validUntil) : "";
    if (editingPromo?.id) {
      updatePromo.mutate({
        id: Number(editingPromo.id),
        code,
        discount,
        type: promoType,
        maxUses: Math.floor(maxUses),
        expiresAt: expiresAtVal,
        validFrom: validFromVal || undefined,
        isActive: editingPromo.isActive ?? editingPromo.status === "active",
      });
    } else {
      createPromo.mutate({
        code,
        discount,
        type: promoType,
        maxUses: Math.floor(maxUses),
        expiresAt: expiresAtVal || undefined,
        validFrom: validFromVal || undefined,
      });
    }
  }
}

interface TicketRow {
  id: number;
  status: string;
  category: string;
  subject: string;
  message: string;
  createdAt?: string | Date | null;
}

interface TicketReplyItem {
  id: number;
  message: string;
  isAdminReply: boolean;
  createdAt?: string | Date | null;
}

function ticketCountSummaryText(count: number, page: number, isRTL: boolean): string {
  const noun = isRTL ? "تذكرة" : "tickets";
  if (page <= 1) return `${count} ${noun}`;
  const pageWord = isRTL ? "صفحة" : "Page";
  return `${count} ${noun} · ${pageWord} ${page}`;
}

function replyAuthorBadgeText(isAdminReply: boolean, isRTL: boolean): string {
  if (isAdminReply) return isRTL ? "رد الإدارة" : "Admin";
  return isRTL ? "المستخدم" : "User";
}

function AdminTicketCard({
  ticket,
  lang,
  isRTL,
  badgeClass,
  isExpanded,
  isReplying,
  replies,
  replyText,
  onReplyTextChange,
  onToggleExpand,
  onStartReply,
  onCancelReply,
  onSendReply,
  onUpdateStatus,
  sendLabel,
  cancelLabel,
}: {
  readonly ticket: TicketRow;
  readonly lang: "ar" | "en";
  readonly isRTL: boolean;
  readonly badgeClass: string;
  readonly isExpanded: boolean;
  readonly isReplying: boolean;
  readonly replies: ReadonlyArray<TicketReplyItem>;
  readonly replyText: string;
  readonly onReplyTextChange: (val: string) => void;
  readonly onToggleExpand: () => void;
  readonly onStartReply: () => void;
  readonly onCancelReply: () => void;
  readonly onSendReply: () => void;
  readonly onUpdateStatus: (status: "open" | "in_progress" | "resolved" | "closed") => void;
  readonly sendLabel: string;
  readonly cancelLabel: string;
}) {
  const expandLabel = isExpanded
    ? bilingual("إخفاء الردود", "Hide replies", isRTL)
    : bilingual("عرض الردود", "View replies", isRTL);
  return (
    <motion.div whileHover={{ y: -2 }} className="rounded-xl border border-border bg-primary p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge className={`text-xs ${badgeClass}`}>{ticket.status}</Badge>
            <Badge variant="outline" className="border-border text-[10px] text-text-muted">{ticket.category}</Badge>
            <span className="text-xs text-text-faint">{ticket.createdAt ? formatDate(ticket.createdAt, lang) : ""}</span>
          </div>
          <h3 className="mt-2 font-medium text-foreground">{ticket.subject}</h3>
          <p className="mt-1 text-sm text-text-muted line-clamp-3">{ticket.message}</p>
        </div>
        <div className="flex flex-wrap shrink-0 gap-2">
          {ticket.status === "open" && (
            <Button size="sm" variant="ghost" onClick={() => onUpdateStatus("in_progress")} className="text-accent-secondary hover:bg-[rgba(6,182,212,0.05)]">
              <CheckCircle className="mr-1 h-4 w-4" />{isRTL ? "بدء" : "Start"}
            </Button>
          )}
          {(ticket.status === "open" || ticket.status === "in_progress") && (
            <Button size="sm" variant="ghost" onClick={() => onUpdateStatus("resolved")} className="text-emerald-500 hover:bg-[rgba(16,185,129,0.05)]">
              <CheckCircle className="mr-1 h-4 w-4" />{isRTL ? "حل" : "Resolve"}
            </Button>
          )}
          {ticket.status !== "closed" && (
            <Button size="sm" variant="ghost" onClick={() => onUpdateStatus("closed")} className="text-text-muted hover:bg-white/5">
              {isRTL ? "إغلاق" : "Close"}
            </Button>
          )}
          {(ticket.status === "resolved" || ticket.status === "closed") && (
            <Button size="sm" variant="ghost" onClick={() => onUpdateStatus("open")} className="text-amber-400 hover:bg-[rgba(245,158,11,0.08)]">
              {isRTL ? "إعادة فتح" : "Reopen"}
            </Button>
          )}
        </div>
      </div>
      {isExpanded && (
        <div className="mt-3 space-y-2 rounded-lg border border-border/70 bg-background/60 p-3">
          {replies.length === 0 ? (
            <p className="text-xs text-text-faint">{isRTL ? "لا توجد ردود بعد" : "No replies yet"}</p>
          ) : (
            replies.map((reply) => (
              <div key={reply.id} className="rounded-md border border-border/50 bg-primary/60 p-2.5 text-xs">
                <div className="flex items-center justify-between gap-2 text-text-faint mb-1">
                  <span className={reply.isAdminReply ? "font-semibold text-accent-secondary" : "font-semibold text-foreground"}>
                    {replyAuthorBadgeText(reply.isAdminReply, isRTL)}
                  </span>
                  <span>{reply.createdAt ? formatDate(reply.createdAt, lang) : ""}</span>
                </div>
                <p className="text-foreground whitespace-pre-wrap">{reply.message}</p>
              </div>
            ))
          )}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onToggleExpand} className="text-xs text-text-muted hover:text-foreground">
          {expandLabel}
        </Button>
        {isReplying ? (
          <div className="flex flex-1 min-w-[220px] gap-2">
            <Input value={replyText} onChange={(e) => onReplyTextChange(e.target.value)} placeholder={isRTL ? "اكتب رداً..." : "Write a reply..."} className="flex-1 border-border bg-background text-foreground" />
            <Button size="sm" onClick={onSendReply} disabled={!replyText.trim()} className="bg-[#06b6d4] text-background">{sendLabel}</Button>
            <Button size="sm" variant="ghost" onClick={onCancelReply} className="text-text-muted">{cancelLabel}</Button>
          </div>
        ) : (
          <Button size="sm" variant="ghost" onClick={onStartReply} className="text-xs text-accent-secondary hover:bg-[rgba(6,182,212,0.05)]">{isRTL ? "رد" : "Reply"}</Button>
        )}
      </div>
    </motion.div>
  );
}

function hexToRgb(hex: string): string {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? `${Number.parseInt(result[1], 16)}, ${Number.parseInt(result[2], 16)}, ${Number.parseInt(result[3], 16)}` : "6, 182, 212";
}

function greetingLabel(hour: number, isRTL: boolean): string {
  if (hour < 12) return bilingual("صباح الخير", "Good morning", isRTL);
  if (hour < 17) return bilingual("طاب يومك", "Good afternoon", isRTL);
  return bilingual("مساء الخير", "Good evening", isRTL);
}

// ─── Extracted row cells (S3776: keeps the big list callbacks under the
//     cognitive-complexity budget without changing rendering) ───
interface AdminUserRow { id: number; name: string | null; username: string; email: string | null; role: string; approvalStatus?: string | null; createdAt?: string | null; }

function UserApprovalGateCell({ user, isRTL, approvePending, onApprove }: { readonly user: AdminUserRow; readonly isRTL: boolean; readonly approvePending: boolean; readonly onApprove: (userId: number) => void }) {
  if (user.role === "admin") {
    return <Badge variant="outline" className="border-border text-xs text-text-muted">{bilingual("أدمن — بدون بوابة", "Admin — bypasses gate", isRTL)}</Badge>;
  }
  if (user.approvalStatus === "approved") {
    return <Badge variant="outline" className="border-emerald-500/40 text-xs text-emerald-300" data-testid={`status-approved-${user.username}`}>{bilingual("موافق عليه ✓", "Approved ✓", isRTL)}</Badge>;
  }
  if (user.approvalStatus === "rejected") {
    return <Badge variant="outline" className="border-red-500/40 text-xs text-red-300" data-testid={`status-rejected-${user.username}`}>{bilingual("مرفوض ✗", "Rejected ✗", isRTL)}</Badge>;
  }
  return (
    <span className="inline-flex items-center gap-2">
      <Badge variant="outline" className="border-amber-500/40 text-xs text-amber-300" data-testid={`status-pending-${user.username}`}>{bilingual("بانتظار موافقتك", "Awaiting your approval", isRTL)}</Badge>
      <Button
        size="sm"
        className="h-7 bg-emerald-600 px-2 text-xs text-[#04121c] hover:bg-emerald-500"
        disabled={approvePending}
        title={bilingual("قبول الحساب من هنا مباشرة — الدخول سيتاح فورًا", "Approve right here — sign-in unlocks immediately", isRTL)}
        data-testid={`approve-row-${user.username}`}
        onClick={() => onApprove(user.id)}
      >
        <UserCheck className="h-3.5 w-3.5" />
        {bilingual("قبول", "Approve", isRTL)}
      </Button>
    </span>
  );
}

function UserRoleGateCell({ user, isRTL, pendingIds, reopenPending, onReopen }: { readonly user: AdminUserRow; readonly isRTL: boolean; readonly pendingIds: Set<number>; readonly reopenPending: boolean; readonly onReopen: (userId: number) => void }) {
  return (
    <>
      <Badge variant="outline" className={`border-border text-xs ${user.role === "admin" ? "text-accent-secondary border-[#06b6d4]/30" : "text-text-muted"}`}>
        {user.role === "admin" ? <Shield className="h-3 w-3 mr-1" /> : <Users className="h-3 w-3 mr-1" />}
        {user.role}
      </Badge>
      {/* ✅ ROOT FIX (owner report 2026-11-24): re-gate any
          non-admin account from the users table — it leaves
          with revoked access and lands in the approval queue. */}
      {user.role !== "admin" && !pendingIds.has(user.id) && (
        <Button
          size="sm"
          variant="ghost"
          className="ms-2 h-7 px-2 text-xs text-amber-300 hover:bg-amber-500/10 hover:text-amber-200"
          disabled={reopenPending}
          title={bilingual("إعادة الحساب لطابور المراجعة: يُوقف دخوله فورًا ويصلك بريد القبول/الرفض", "Re-open for review: access is revoked now and the approval email is sent to you", isRTL)}
          data-testid={`reopen-${user.username}`}
          onClick={() => {
            if (!window.confirm(bilingual("إعادة فتح المراجعة ستوقف دخول هذا الحساب فورًا وتعيده لطابور الموافقة حتى تقبله أنت. متأكد؟", "Re-opening for review will revoke this account's access immediately and put it back into the approval queue until you approve it. Continue?", isRTL))) return;
            onReopen(user.id);
          }}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {bilingual("إعادة مراجعة", "Re-review", isRTL)}
        </Button>
      )}
    </>
  );
}

function LessonSourceBadge({ videoUrl, isRTL }: { readonly videoUrl: string | null; readonly isRTL: boolean }) {
  if (extractYouTubeId(videoUrl)) {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-[rgba(255,59,48,0.14)] px-1.5 py-0.5 text-[10px] font-semibold text-[#ff6b6b]">
        <YoutubeIcon className="h-3 w-3" />{bilingual("يوتيوب", "YouTube", isRTL)}
      </span>
    );
  }
  if (videoUrl) {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-[rgba(6,182,212,0.14)] px-1.5 py-0.5 text-[10px] font-semibold text-accent-secondary">
        <Shield className="h-3 w-3" />{bilingual("R2 / رابط", "R2 / link", isRTL)}
      </span>
    );
  }
  return <span>{bilingual("بدون فيديو", "no video", isRTL)}</span>;
}
