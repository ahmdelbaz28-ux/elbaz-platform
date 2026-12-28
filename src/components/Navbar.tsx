import { AnimatePresence, motion } from "framer-motion";
import {BookMarked, BookOpen, ChevronDown, ChevronRight, FileBox, Headphones,Heart, HelpCircle, Home, Info, LayoutDashboard, LogOut,
  Menu, Newspaper,
  Shield,
  SunDim, TrendingUp,
  UserCog, X,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import GlobalSearch from "@/components/GlobalSearch";
import NotificationCenter from "@/components/NotificationCenter";
import { Button } from "@/components/ui/button";
import { EngineeringModeToggle } from "@/components/ui/EngineeringMode";
import { Magnetic } from "@/components/ui/motion";
import { useAuth } from "@/hooks/useAuth";
import { useEyeProtection } from "@/hooks/useEyeProtection";
import { useTranslation } from "@/hooks/useTranslation";
import { useLanguageSwitch } from "@/hooks/useLanguageSwitch";

/** Bilingual label picker — one place for the ar/en choice (ForgotPassword pattern). */
type TFn = (ar: string, en: string) => string;

const navLinkBase = "relative flex items-center gap-1.5 rounded-lg px-4 py-2 text-[13px] font-medium transition-all duration-200";
const navLinkActive = "bg-accent/10 text-accent";
const navLinkInactive = "text-text-secondary hover:text-foreground hover:bg-white/5";

/** Exact match for the root route, prefix match for every other section. */
function isPathActive(path: string, pathname: string): boolean {
  return path === "/" ? pathname === "/" : pathname.startsWith(path);
}

// Scroll detection: glass effect + hide/reveal (extracted from Navbar to keep
// the component's cognitive complexity within the S3776 budget).
function useNavbarScroll(): { scrolled: boolean; hidden: boolean } {
  const [scrolled, setScrolled] = useState(false);
  const [hidden, setHidden] = useState(false);
  const lastScrollY = useRef(0);

  useEffect(() => {
    const onScroll = () => {
      const y = globalThis.scrollY;
      setScrolled(y > 20);
      // Hide on scroll down, reveal on scroll up
      if (y > lastScrollY.current && y > 80) {
        setHidden(true);
      } else {
        setHidden(false);
      }
      lastScrollY.current = y;
    };
    globalThis.addEventListener("scroll", onScroll, { passive: true });
    return () => globalThis.removeEventListener("scroll", onScroll);
  }, []);

  return { scrolled, hidden };
}

/** Wrap Tab focus within the drawer's focusable elements; Escape closes it. */
function handleMenuTabKey(e: KeyboardEvent, container: HTMLElement | null, onClose: (next: boolean) => void): void {
  if (e.key === "Escape") { onClose(false); return; }
  if (e.key !== "Tab" || !container) return;
  const focusable = container.querySelectorAll<HTMLElement>('a[href], button, [tabindex]:not([tabindex="-1"])');
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// Focus trap for the mobile drawer: Esc closes, Tab wraps, body scroll locks.
function useMobileMenuFocusTrap(active: boolean, panelRef: RefObject<HTMLDivElement | null>, onClose: (next: boolean) => void): void {
  useEffect(() => {
    if (!active) return;
    const firstLink = panelRef.current?.querySelector<HTMLElement>('a[href], button:not(.sr-only)');
    firstLink?.focus();

    const handleTab = (e: KeyboardEvent) => handleMenuTabKey(e, panelRef.current, onClose);
    document.addEventListener("keydown", handleTab);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handleTab);
      document.body.style.overflow = "";
    };
  }, [active, onClose, panelRef]);
}

// Close an open surface on outside click OR Escape (a11y: keyboard users must be
// able to dismiss the dropdown without tabbing away).
function useDismissOnOutsideAction(open: boolean, onClose: (next: boolean) => void): void {
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-user-menu]")) onClose(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose(false);
    };
    document.addEventListener("click", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("click", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open, onClose]);
}

interface NavLinkItem {
  readonly path: string;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly extraClass?: string;
}

// ── Desktop Nav Links (S3776 extraction: owns its own translation/auth hooks) ──
function DesktopNavLinks() {
  const { lang } = useTranslation();
  const { isAuthenticated } = useAuth();
  const location = useLocation();
  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);

  const links: NavLinkItem[] = [
    { path: "/", label: t("الرئيسية", "Home") },
    { path: "/courses", label: t("الكورسات", "Courses"), icon: <BookOpen className="h-3.5 w-3.5" /> },
    { path: "/articles", label: t("المقالات", "Articles"), icon: <Newspaper className="h-3.5 w-3.5" /> },
    { path: "/references", label: t("المراجع", "References"), icon: <FileBox className="h-3.5 w-3.5" /> },
    { path: "/faq", label: t("الأسئلة", "FAQ"), icon: <HelpCircle className="h-3.5 w-3.5" /> },
    { path: "/about", label: t("عن أحمد إيتاب", "About") },
    ...(isAuthenticated ? [{ path: "/documents", label: t("المستندات", "Documents"), icon: <BookMarked className="h-3.5 w-3.5" />, extraClass: "max-2xl:hidden" }] : []),
  ];

  return (
    <div className="hidden items-center gap-1 xl:flex">
      {links.map((link) => (
        <Magnetic key={link.path}>
          <Link
            to={link.path}
            aria-current={isPathActive(link.path, location.pathname) ? "page" : undefined}
            className={`${navLinkBase} ${isPathActive(link.path, location.pathname) ? navLinkActive : navLinkInactive} ${link.extraClass || ""}`}
          >
            {link.icon}
            {link.label}
            {isPathActive(link.path, location.pathname) && (
              <motion.span layoutId="nav-underline" className="absolute -bottom-0.5 left-3 right-3 h-0.5 rounded-full bg-accent" />
            )}
          </Link>
        </Magnetic>
      ))}

      {isAuthenticated && (
        <Link to="/dashboard" aria-current={isPathActive("/dashboard", location.pathname) ? "page" : undefined} className={`${navLinkBase} ${isPathActive("/dashboard", location.pathname) ? navLinkActive : navLinkInactive} max-2xl:hidden`}>
          <LayoutDashboard className="h-3.5 w-3.5" />
          {t("لوحتي", "Dashboard")}
        </Link>
      )}
    </div>
  );
}

interface MenuItem {
  readonly to: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly variant?: "default" | "destructive";
  readonly onClick?: () => void;
}

// ── Authenticated user dropdown (S3776 extraction: trigger + animated menu) ──
function UserMenu() {
  const { lang } = useTranslation();
  const { user, isAdmin, logout } = useAuth();
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);
  const displayName = user?.name || user?.username;

  useDismissOnOutsideAction(userMenuOpen, setUserMenuOpen);

  const menuItems: MenuItem[] = [
    { to: "/profile", icon: <UserCog className="h-4 w-4" />, label: t("الملف الشخصي", "Profile") },
    { to: "/wishlist", icon: <Heart className="h-4 w-4" />, label: t("المفضلة", "Wishlist") },
    { to: "/journey", icon: <TrendingUp className="h-4 w-4" />, label: t("رحلتي", "My Journey") },
    ...(isAdmin ? [{ to: "/admin", icon: <Shield className="h-4 w-4" />, label: t("لوحة التحكم", "Admin Panel") }] : []),
    { to: "/support", icon: <Headphones className="h-4 w-4" />, label: t("الدعم الفني", "Support"), variant: "default" as const },
    { to: "#", icon: <LogOut className="h-4 w-4" />, label: t("تسجيل الخروج", "Sign Out"), variant: "destructive" as const, onClick: () => { logout().catch(() => {}); setUserMenuOpen(false); } },
  ];

  return (
    <div className="relative" data-user-menu>
      <button onClick={() => setUserMenuOpen(!userMenuOpen)} aria-expanded={userMenuOpen} aria-haspopup="true" aria-label={t("قائمة المستخدم", "User menu")} className="flex items-center gap-2 rounded-lg border border-border bg-primary px-3 py-1.5 text-[13px] transition-all hover:border-accent">
        {/* ✅ AVATAR (owner request 2026-11-26): the chip shows the
            user's profile photo when one is set (uploaded via
            /profile or the Google picture) — initials fallback. */}
        {user?.avatar ? (
          <img src={user.avatar} alt="" className="h-6 w-6 rounded-full object-cover" />
        ) : (
          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-[#0a0e17]">{(displayName || "U").charAt(0).toUpperCase()}</div>
        )}
        <span className="max-w-[100px] truncate text-text-secondary">{displayName}</span>
        <ChevronDown className={`h-3.5 w-3.5 text-text-muted transition-transform duration-200 ${userMenuOpen ? "rotate-180" : ""}`} />
      </button>

      <AnimatePresence>
        {userMenuOpen && (
          <motion.div role="menu" initial={{ opacity: 0, y: -8, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -8, scale: 0.96 }} transition={{ duration: 0.15 }} className="absolute end-0 top-full mt-2 w-48 overflow-hidden rounded-xl border border-border bg-primary shadow-2xl backdrop-blur-xl">
            {menuItems.map((item) => {
              const itemClass = item.variant === "destructive" ? "text-destructive hover:bg-destructive/10" : "text-text-secondary hover:text-accent hover:bg-accent/5";
              return item.to === "#" ? (
                <button key={item.to} role="menuitem" onClick={item.onClick} className={`flex w-full items-center gap-2 px-4 py-3 text-start text-[13px] transition-colors ${itemClass}`}>
                  {item.icon}
                  {item.label}
                </button>
              ) : (
                <Link key={item.to} to={item.to} role="menuitem" onClick={item.onClick} className={`flex items-center gap-2 px-4 py-3 text-[13px] transition-colors ${itemClass}`}>
                  {item.icon}
                  {item.label}
                </Link>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ── Guest actions (S3776 extraction) ──
function AuthActions() {
  const { lang } = useTranslation();
  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);

  return (
    <div className="flex items-center gap-2">
      <Link to="/login">
        <Button variant="ghost" size="sm" className="h-8 border border-border bg-transparent text-[13px] text-text-secondary hover:border-accent hover:bg-white/5 hover:text-foreground">
          {t("تسجيل الدخول", "Sign In")}
        </Button>
      </Link>
      <Link to="/register">
        <Button size="sm" className="h-8 btn-primary">{t("ابدأ مجاناً", "Start Free")}</Button>
      </Link>
    </div>
  );
}

// ── Mobile drawer footer: language toggle + sign out / auth buttons ──
function MobileMenuFooter({ close }: { readonly close: () => void }) {
  const { lang } = useTranslation();
  const toggleLanguage = useLanguageSwitch();
  const { isAuthenticated, logout } = useAuth();
  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);

  return (
    <div className="space-y-3 border-t border-border px-5 py-4">
      <button onClick={toggleLanguage} className="w-full rounded-xl border border-border px-4 py-2.5 text-sm font-medium text-text-secondary transition-colors hover:border-accent hover:text-accent">
        {lang === "en" ? "العربية" : "English"}
      </button>
      {isAuthenticated ? (
        <button onClick={() => { logout().catch(() => {}); close(); }} className="w-full rounded-xl px-4 py-2.5 text-sm font-medium text-destructive transition-colors hover:bg-destructive/10">
          {t("تسجيل الخروج", "Sign Out")}
        </button>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <Link to="/login" onClick={close} className="rounded-xl border border-border px-3 py-2.5 text-center text-sm font-medium text-text-secondary transition-colors hover:border-accent hover:text-accent">
            {t("دخول", "Sign In")}
          </Link>
          <Link to="/register" onClick={close} className="btn-primary rounded-xl px-3 py-2.5 text-center text-sm font-semibold">
            {t("ابدأ مجاناً", "Start Free")}
          </Link>
        </div>
      )}
    </div>
  );
}

// ── Mobile slide-in side drawer (S3776 extraction; panelRef + close stay in
//    Navbar so the focus trap keeps its exact open/close lifecycle) ──
function MobileMenu({ close, panelRef }: { readonly close: () => void; readonly panelRef: RefObject<HTMLDivElement | null> }) {
  const { lang } = useTranslation();
  const { isAuthenticated, isAdmin } = useAuth();
  const location = useLocation();
  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);
  // Guards against a tap firing right after a drag-to-close gesture
  const drawerDragGuard = useRef(false);

  return (
    <motion.aside
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("قائمة التنقل", "Navigation menu")}
      initial={{ x: "100%" }}
      animate={{ x: 0 }}
      exit={{ x: "100%" }}
      transition={{ type: "spring", stiffness: 320, damping: 32 }}
      drag="x"
      dragDirectionLock
      dragConstraints={{ left: 0, right: 0 }}
      dragElastic={{ left: 0, right: 0.55 }}
      onDragStart={() => { drawerDragGuard.current = true; }}
      onDragEnd={(_, info) => {
        if (info.offset.x > 90 || info.velocity.x > 600) close();
        globalThis.setTimeout(() => { drawerDragGuard.current = false; }, 250);
      }}
      onClickCapture={(e) => {
        if (drawerDragGuard.current) {
          e.preventDefault();
          e.stopPropagation();
          drawerDragGuard.current = false;
        }
      }}
      className="mobile-menu-backdrop fixed z-[60] flex w-[300px] max-w-[85vw] flex-col rounded-[20px] shadow-[0_24px_60px_rgba(0,0,0,0.5)] xl:hidden"
      /* SidebarX floating card: inset from every screen edge by 10px
         (EdgeInsets.all(10) in the Flutter original) + safe-area aware. */
      style={{
        top: "calc(10px + env(safe-area-inset-top, 0px))",
        bottom: "calc(10px + env(safe-area-inset-bottom, 0px))",
        right: "calc(10px + env(safe-area-inset-right, 0px))",
      }}
    >
      {/* Panel header */}
      <div className="flex items-center justify-between px-5 py-4">
        <div className="flex items-center gap-2.5">
          {/* 🚀 PERF (PSI 2026-12-28): 96px WebP (5.4KB) instead of the 540px
              49KB PNG for a 36px avatar; original PNG stays as fallback. */}
          <picture>
            <source srcSet="/logo-circle-96.webp?v=2" type="image/webp" />
            <img src="/logo-circle.png?v=2" alt="" width="36" height="36" className="h-9 w-9 rounded-full object-cover" />
          </picture>
          <span className="text-[13px] font-extrabold text-foreground">
            {t("أحمد الباز", "Eng. Ahmed Elbaz")}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {isAuthenticated && <NotificationCenter />}
          <button
            onClick={close}
            aria-label={t("إغلاق القائمة", "Close menu")}
            className="rounded-lg p-2 text-text-secondary transition-colors hover:bg-white/5 hover:text-foreground"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>
      <div className="h-px w-full bg-gradient-to-r from-transparent via-accent/60 to-transparent" />

      {/* Links */}
      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4">
        {[
          { path: "/", label: t("الرئيسية", "Home"), icon: <Home className="h-5 w-5" /> },
          { path: "/courses", label: t("الكورسات", "Courses"), icon: <BookOpen className="h-5 w-5" /> },
          { path: "/articles", label: t("المقالات", "Articles"), icon: <Newspaper className="h-5 w-5" /> },
          { path: "/references", label: t("المراجع", "References"), icon: <FileBox className="h-5 w-5" /> },
          { path: "/faq", label: t("الأسئلة الشائعة", "FAQ"), icon: <HelpCircle className="h-5 w-5" /> },
          { path: "/about", label: t("عن أحمد إيتاب", "About"), icon: <Info className="h-5 w-5" /> },
          ...(isAuthenticated ? [
            { path: "/dashboard", label: t("لوحتي", "Dashboard"), icon: <LayoutDashboard className="h-5 w-5" /> },
            { path: "/wishlist", label: t("المفضلة", "Wishlist"), icon: <Heart className="h-5 w-5" /> },
            { path: "/journey", label: t("رحلتي", "My Journey"), icon: <TrendingUp className="h-5 w-5" /> },
            { path: "/documents", label: t("المستندات", "Documents"), icon: <BookMarked className="h-5 w-5" /> },
            { path: "/profile", label: t("الملف الشخصي", "Profile"), icon: <UserCog className="h-5 w-5" /> },
            { path: "/support", label: t("الدعم", "Support"), icon: <Headphones className="h-5 w-5" /> },
          ] : []),
          ...(isAdmin ? [{ path: "/admin", label: t("التحكم", "Admin"), icon: <Shield className="h-5 w-5" /> }] : []),
        ].map((link, i) => (
          <motion.div key={link.path} initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.04 * i, duration: 0.25 }} whileTap={{ scale: 0.97 }}>
            <Link
              to={link.path}
              onClick={close}
              aria-current={isPathActive(link.path, location.pathname) ? "page" : undefined}
              /* SidebarX cell: every item carries a 10px-radius border; the
                 selected one gets the signature gradient fill + glow
                 (selectedItemDecoration: gradient + border + boxShadow 30). */
              className={`sidebarx-cell flex items-center gap-3 rounded-[10px] border px-4 py-3 text-[15px] font-medium transition-all duration-300 ${isPathActive(link.path, location.pathname) ? "sidebarx-cell-active border-accent/40 bg-gradient-to-b from-accent/25 via-accent/10 to-transparent text-accent" : "border-transparent text-text-secondary hover:bg-foreground/5 hover:text-foreground"}`}
            >
              {link.icon}
              {link.label}
            </Link>
          </motion.div>
        ))}
      </nav>

      {/* Footer actions */}
      <MobileMenuFooter close={close} />

      {/* SidebarX signature: collapse toggle pinned at the panel's very
          bottom (sidebarx_base.dart _buildToggleButton). The chevron points
          toward the panel's anchored edge (right) — the collapse direction. */}
      <button
        type="button"
        onClick={close}
        aria-label={t("إغلاق القائمة", "Close menu")}
        data-testid="mobile-menu-toggle"
        className="flex items-center justify-center py-3 text-text-secondary transition-colors hover:text-accent"
      >
        <ChevronRight className="h-4 w-4" />
      </button>
    </motion.aside>
  );
}

export default function Navbar() {
  const { lang } = useTranslation();
  const toggleLanguage = useLanguageSwitch();
  const { isAuthenticated } = useAuth();
  const { isEyeProtectionActive, toggleEyeProtection } = useEyeProtection();
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  const mobileMenuRef = useRef<HTMLDivElement>(null);
  const { scrolled, hidden } = useNavbarScroll();

  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);

  // Close mobile menu on route change (deps MUST include pathname — otherwise the
  // fullscreen overlay stays open after navigating and the page seems "frozen")
  // biome-ignore lint/correctness/useExhaustiveDependencies: location.pathname is an intentional navigation trigger, not a read value
  useEffect(() => { setMobileOpen(false); }, [location.pathname]); // eslint-disable-line react-hooks/set-state-in-effect

  // Focus trap for the mobile drawer (Esc closes, Tab wraps within the panel)
  useMobileMenuFocusTrap(mobileOpen, mobileMenuRef, setMobileOpen);

  const isAuthPage = ["/login", "/register", "/forgot-password", "/reset-password", "/verify-email"].includes(location.pathname);

  if (isAuthPage) return null;

  const closeMobileMenu = () => setMobileOpen(false);

  return (
    <>
      <nav
        aria-label={t("التنقل الرئيسي", "Main navigation")}
        className={`fixed top-0 left-0 right-0 z-50 h-16 transition-all duration-300 ${
          hidden ? "-translate-y-full" : "translate-y-0"
        }`}
        /* MOBILE FIX: with viewport-fit=cover the page is edge-to-edge on
           notched phones — without safe-area padding the brand/actions sit
           UNDER the sensor notch (landscape) or the status bar (PWA).
           env() evaluates to 0 on ordinary displays → zero visual change. */
        style={{
          paddingLeft: "env(safe-area-inset-left, 0px)",
          paddingRight: "env(safe-area-inset-right, 0px)",
          paddingTop: "env(safe-area-inset-top, 0px)",
        }}
      >
        <div
          className={`mx-auto flex h-full max-w-7xl items-center justify-between px-4 lg:px-6 transition-all duration-300 ${
            scrolled
              ? "border-b border-border bg-[rgba(11,15,25,0.92)] shadow-lg backdrop-blur-2xl"
              : "bg-transparent"
          }`}
        >
          {/* ── Brand Mark ── */}
          <Link to="/" className="group flex shrink-0 items-center gap-3 outline-none">
            <picture>
              <source srcSet="/logo-circle-96.webp?v=2" type="image/webp" />
              <img src="/logo-circle.png?v=2" alt="Eng. Ahmed Elbaz Logo" width="40" height="40" className="h-10 w-10 object-cover rounded-full transition-transform duration-300 group-hover:scale-105" />
            </picture>
            <div className="flex flex-col leading-none">
              <span className="whitespace-nowrap text-[13px] font-extrabold tracking-tight text-foreground">
                {t("أحمد الباز", "Eng. Ahmed Elbaz")}
              </span>
              <span className="whitespace-nowrap text-[10px] font-medium uppercase tracking-[0.12em] text-accent">
                {t("كورسات الهندسة الكهربية", "Electrical Engineering")}
              </span>
            </div>
          </Link>

          {/* ── Desktop Nav Links ── */}
          <DesktopNavLinks />

          {/* ── Right Controls ── */}
          <div className="hidden items-center gap-2 xl:flex">
            <GlobalSearch />

            {isAuthenticated && <NotificationCenter />}

            <button onClick={toggleEyeProtection} aria-label={t("حماية العين", "Eye protection")} title={t("فلتر حماية العين", "Blue light filter")} className={`rounded-lg p-2 text-[13px] transition-all duration-200 ${isEyeProtectionActive ? "text-amber-400 bg-amber-400/10" : "text-text-secondary hover:text-foreground hover:bg-white/5"}`}>
              <SunDim className="h-4 w-4" />
            </button>

            <button data-testid="language-toggle" onClick={toggleLanguage} aria-label={t("Switch to English", "Switch to Arabic")} className="rounded-lg border border-border bg-primary px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-text-secondary transition-all hover:border-accent hover:text-accent">
              {t("EN", "عربي")}
            </button>

            <EngineeringModeToggle />

            {isAuthenticated ? <UserMenu /> : <AuthActions />}
          </div>

          {/* ── Mobile Hamburger ── */}
          <button className="rounded-lg p-2 text-text-secondary transition-colors hover:bg-white/5 hover:text-foreground xl:hidden" onClick={() => setMobileOpen(!mobileOpen)} aria-label={t("فتح القائمة", "Toggle menu")} aria-expanded={mobileOpen}>
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </nav>

      {/* ── Mobile Menu: professional slide-in side drawer ── */}
      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            key="mobile-menu-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 z-[55] bg-black/60 backdrop-blur-sm xl:hidden"
            onClick={closeMobileMenu}
            aria-hidden="true"
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {mobileOpen && (
          <MobileMenu key="mobile-menu-panel" close={closeMobileMenu} panelRef={mobileMenuRef} />
        )}
      </AnimatePresence>
    </>
  );
}
