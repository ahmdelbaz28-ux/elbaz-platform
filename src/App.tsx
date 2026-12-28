import { MotionConfig } from "framer-motion";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { Route, Routes, useLocation, useNavigationType } from "react-router";
import { Toaster } from "sonner";
import CookieConsent from "@/components/CookieConsent";
import ErrorBoundary from "@/components/ErrorBoundary";
import FloatingIconsBg from "@/components/FloatingIconsBg";
import Footer from "@/components/Footer";
import InstallAppPrompt from "@/components/InstallAppPrompt";
import Navbar from "@/components/Navbar";
import NotificationPollerBridge from "@/components/NotificationPollerBridge";
import { NotificationProvider } from "@/components/NotificationToast";
import ProtectedRoute from "@/components/ProtectedRoute";
import ScrollToTop from "@/components/ScrollToTop";
import SignatureProgressBar from "@/components/SignatureProgressBar";
import StarfieldBackground from "@/components/StarfieldBackground";
import ThemeProvider from "@/components/ThemeProvider";
import AmbientOrbs from "@/components/ui/AmbientOrbs";
import { EngineeringModeProvider } from "@/components/ui/EngineeringMode";
import { useTranslation } from "@/hooks/useTranslation";
// ✅ CLS ROOT-CURE (Lighthouse 2026-11-20): Home is NOT lazy.
// The landing route used to mount through Suspense: the shell (navbar +
// footer) committed first with the footer inside the first viewport, and when
// the Home chunk arrived ~400ms later the full page pushed it ~9,000px down —
// a single 0.4 layout shift on every landing visit. Home is the entry page,
// so its chunk now ships in the main bundle and the first commit IS the real
// page. All other routes stay lazy (hover-prefetch keeps them instant).
import Home from "./pages/Home";
import "@/engineering-mode.css";

// 🚀 PERFORMANCE (Task ID 7): Lazy-load ChatBot (~50KB compressed).
// It's rendered on every page but only ~5% of users open it. Loading it
// on-demand saves ~50KB from the initial bundle on every page load.
const ChatBot = lazy(() => import("@/components/ChatBot").then(m => ({ default: m.default })));

/**
 * 🚀 PERFORMANCE (root-cause audit, F4): defer the ChatBot chunk until idle.
 * The lazy() boundary above only makes the chunk SEPARATE — this component
 * used to be mounted immediately, so its 41KB still downloaded on EVERY page
 * load while ~95% of visitors never open it, competing with boot-critical
 * requests. Now the download waits for browser idle time (or a 3s hard cap),
 * after which the FAB appears. No functionality is lost: the widget itself
 * lazy-loads its internals on first interaction.
 */
function DeferredChatBot() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if ("requestIdleCallback" in globalThis) {
      const id = (globalThis as {
        requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback: (id: number) => void;
      }).requestIdleCallback(() => setReady(true), { timeout: 3000 });
      return () => {
        (globalThis as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(id);
      };
    }
    const t = setTimeout(() => setReady(true), 1500);
    return () => clearTimeout(t);
  }, []);
  if (!ready) return null;
  return <ChatBot />;
}

const Courses = lazy(() => import("./pages/Courses").then(m => ({ default: m.default })));
const CourseDetail = lazy(() => import("./pages/CourseDetail").then(m => ({ default: m.default })));
const References = lazy(() => import("./pages/References").then(m => ({ default: m.default })));
const About = lazy(() => import("./pages/About").then(m => ({ default: m.default })));
const Faq = lazy(() => import("./pages/Faq").then(m => ({ default: m.default })));
const Wishlist = lazy(() => import("./pages/Wishlist").then(m => ({ default: m.default })));
const LearningJourney = lazy(() => import("./pages/LearningJourney").then(m => ({ default: m.default })));
const Login = lazy(() => import("./pages/Login").then(m => ({ default: m.default })));
const Register = lazy(() => import("./pages/Register").then(m => ({ default: m.default })));
const Dashboard = lazy(() => import("./pages/Dashboard").then(m => ({ default: m.default })));
const Admin = lazy(() => import("./pages/Admin").then(m => ({ default: m.default })));
const Support = lazy(() => import("./pages/Support").then(m => ({ default: m.default })));
const Profile = lazy(() => import("./pages/Profile").then(m => ({ default: m.default })));
const TermsOfService = lazy(() => import("./pages/TermsOfService").then(m => ({ default: m.default })));
const PrivacyPolicy = lazy(() => import("./pages/PrivacyPolicy").then(m => ({ default: m.default })));
const RefundPolicy = lazy(() => import("./pages/RefundPolicy").then(m => ({ default: m.default })));
const NotFound = lazy(() => import("./pages/NotFound").then(m => ({ default: m.default })));
const VerifyEmail = lazy(() => import("./pages/VerifyEmail").then(m => ({ default: m.default })));
const ForgotPassword = lazy(() => import("./pages/ForgotPassword").then(m => ({ default: m.default })));
const ResetPassword = lazy(() => import("./pages/ResetPassword").then(m => ({ default: m.default })));
const Documents = lazy(() => import("./pages/Documents").then(m => ({ default: m.default })));
const Articles = lazy(() => import("./pages/Articles").then(m => ({ default: m.default })));
const ArticleDetail = lazy(() => import("./pages/ArticleDetail").then(m => ({ default: m.default })));

const CertificateView = lazy(() => import("./pages/CertificateView"));
const CertificateVerify = lazy(() => import("./components/CertificateVerify"));

/**
 * 🚀 PERFORMANCE (round-2, F9): route-chunk prefetch on intent (hover/focus).
 *
 * BrowserRouter (react-router) does not support <Link prefetch>, so before
 * this, clicking a nav link started downloading that page's chunk ONLY after
 * the click — a 100-300ms blank PageLoader spinner on 3G/4G even though the
 * user had been HOVERING the link for hundreds of ms before clicking.
 *
 * One delegated listener pair (pointerover + focusin on <document>) matches
 * the hovered/focused anchor against PUBLIC route patterns and triggers the
 * exact same dynamic import the lazy() route uses. Repeat imports resolve
 * from the module registry (free), and a Set guards the regex work. The
 * fetch happens during hover dead-time, so navigation becomes near-instant.
 *
 * Auth-gated routes (dashboard/profile/admin/…) are deliberately excluded:
 * guests would prefetch chunks they can never open (Admin alone is 199KB).
 */
const PREFETCHABLE_ROUTES: ReadonlyArray<readonly [RegExp, () => Promise<unknown>]> = [
  [/^\/$/, () => import("./pages/Home")],
  [/^\/courses$/, () => import("./pages/Courses")],
  [/^\/courses\/[^/]+$/, () => import("./pages/CourseDetail")],
  [/^\/articles$/, () => import("./pages/Articles")],
  [/^\/articles\/[^/]+$/, () => import("./pages/ArticleDetail")],
  [/^\/references$/, () => import("./pages/References")],
  [/^\/faq$/, () => import("./pages/Faq")],
  [/^\/login$/, () => import("./pages/Login")],
  [/^\/register$/, () => import("./pages/Register")],
  [/^\/forgot-password$/, () => import("./pages/ForgotPassword")],
  [/^\/reset-password$/, () => import("./pages/ResetPassword")],
  [/^\/verify-email$/, () => import("./pages/VerifyEmail")],
  [/^\/terms$/, () => import("./pages/TermsOfService")],
  [/^\/privacy$/, () => import("./pages/PrivacyPolicy")],
  [/^\/refund$/, () => import("./pages/RefundPolicy")],
  [/^\/certificate\/[^/]+$/, () => import("./pages/CertificateView")],
  [/^\/verify(\/[^/]+)?$/, () => import("./components/CertificateVerify")],
];

const prefetchedRoutes = new Set<string>();

function prefetchRoute(rawPath: string): void {
  // Normalize: strip query/hash + trailing slash (except root) — same rule
  // the SPA handler uses server-side. String ops instead of the old
  // ^(\/.{1,}?)\/+$ regex, whose overlapping quantifiers backtrack
  // super-linearly on adversarial paths (S8786/S6353). Equivalence: the old
  // lazy match stripped ALL trailing slashes when a non-slash char exists
  // after the leading "/" (else, for 3+ slashes, collapsed to "//"); "/",
  // "//" and non-slash-rooted paths were left untouched.
  const base = rawPath.split(/[?#]/)[0];
  let path = base;
  if (base.startsWith("/") && base.length >= 3 && base.endsWith("/")) {
    // S8786: `\/+$` is a single quantifier over one character, anchored at the
    // end — no nesting and no alternation, so the runtime is linear.
    const stripped = base.replace(/\/+$/, ""); // NOSONAR — S8786: bounded single-quantifier pattern (anchored char run), provably linear
    path = stripped.length >= 2 ? stripped : "//";
  }
  path ||= "/";
  if (prefetchedRoutes.has(path)) return;
  for (const [pattern, load] of PREFETCHABLE_ROUTES) {
    if (pattern.test(path)) {
      prefetchedRoutes.add(path);
      void load().catch(() => {
        // Offline / chunk error — navigation will surface it normally.
        prefetchedRoutes.delete(path);
      });
      return;
    }
  }
}

function useRoutePrefetch(): void {
  useEffect(() => {
    // 🚀 IDLE prefetch of the top public journeys (owner SEO round, 2026-11-22).
    // Hover-intent prefetch (below) can only help AFTER the visitor decides to
    // move; these three chunks cover nearly every guest path (browse → course
    // → login). Warming them during idle dead-time means a route mount lands
    // in the SAME paint as the click — inside the 500ms hadRecentInput window,
    // so the route-swap layout shift is excluded from CLS by the spec, and
    // navigation is visually instant. Repeat imports are registry-free.
    const IDLE_ROUTES: ReadonlyArray<() => Promise<unknown>> = [
      () => import("./pages/Courses"),
      () => import("./pages/CourseDetail"),
      () => import("./pages/Login"),
    ];
    const idleWarm = (): void => {
      for (const load of IDLE_ROUTES) void load().catch(() => { /* offline */ });
    };
    if ("requestIdleCallback" in globalThis) {
      const id = (globalThis as { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number })
        .requestIdleCallback(idleWarm, { timeout: 4000 });
      return () => {
        (globalThis as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(id);
      };
    }
    const t = setTimeout(idleWarm, 2000);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    const handle = (event: Event): void => {
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest("a[href^='/']");
      if (!anchor) return;
      prefetchRoute(anchor.getAttribute("href") ?? "");
    };
    // pointerover (not mouseenter — delegation needs bubbling); focusin covers
    // keyboard tabbing and fires for focus events that don't bubble natively.
    document.addEventListener("pointerover", handle, { passive: true });
    document.addEventListener("focusin", handle);
    return () => {
      document.removeEventListener("pointerover", handle);
      document.removeEventListener("focusin", handle);
    };
  }, []);
}

function PageLoader() {
  const { t } = useTranslation();
  return (
    <ErrorBoundary fallback={<div>{t("loadingError")}</div>}>
      <div className="flex min-h-[60vh] items-center justify-center" role="status" aria-label={t("loading")}> {/* NOSONAR - shadcn/ui ARIA role pattern */}
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-[#1f2d44] border-t-[#06b6d4]" />
        <span className="sr-only">{t("loading")}</span>
      </div>
    </ErrorBoundary>
  );
}

/**
 * ✅ FIX (opened at the footer): React Router keeps the previous scroll offset
 * across navigations. Clicking a category card (e.g. ETAP Software) from the
 * middle of the homepage then landed the new page at the old offset — past a
 * shorter target page the browser clamps to the bottom, so users saw the
 * FOOTER first (most visible on mobile). Every LINK navigation (PUSH, and
 * REPLACE) scrolls back to the top — including search-only changes like
 * /courses?category=10 → /courses via a footer link. #anchor links jump to
 * their target. Back/forward (POP) keeps natural browser behavior.
 */
function ScrollReset() {
  const location = useLocation();
  const navType = useNavigationType();
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname/search/hash are intentional re-run triggers (scroll-reset on navigation), not read values
  useEffect(() => {
    if (navType === "POP") return undefined;
    if (location.hash) {
      const targetId = decodeURIComponent(location.hash.slice(1));
      const timer = setTimeout(() => {
        document.getElementById(targetId)?.scrollIntoView();
      }, 80);
      return () => clearTimeout(timer);
    }
    window.scrollTo(0, 0);
    return undefined;
  }, [navType, location.pathname, location.search, location.hash]);
  return null;
}

function Layout({ children }: { readonly children: React.ReactNode }) {
  const { t } = useTranslation();
  const location = useLocation();
  const AUTH_PAGES = new Set(["/login", "/register", "/forgot-password", "/reset-password"]);
  const isAuthPage = AUTH_PAGES.has(location.pathname);
  // Admin is a standalone app-like dashboard with its own sidebar navigation —
  // the site chrome (navbar/footer/bottom-nav/widgets) would overlap its sticky
  // top bar and floating UI on mobile.
  const isAdminPage = location.pathname.startsWith("/admin");

  return (
    <div className="min-h-screen overflow-x-hidden w-full relative flex flex-col">
      {/* ── Animated starfield + shooting stars background (all pages) ── */}
      <StarfieldBackground />
      {/* ── Ambient floating orbs for visual depth ── */}
      <AmbientOrbs />
      {/* ── Floating AI-style SVG icons in background (all pages) ── */}
      <FloatingIconsBg />
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[9999] focus:rounded-lg focus:bg-[#06b6d4] focus:px-4 focus:py-2 focus:text-[#0a0e17] focus:font-semibold focus:outline-none focus:ring-2 focus:ring-[#06b6d4]">
        {t("skipToContent")}
      </a>
      {!isAdminPage && <Navbar />}
      {/* Brand signature scroll-progress bar — orange→cyan gradient (Brand Kit #3) */}
      {!isAdminPage && <SignatureProgressBar />}
      <ScrollReset />
      <ScrollToTop />
      <main id="main-content" tabIndex={-1}><Suspense fallback={<PageLoader />}>{children}</Suspense></main>
      {!isAuthPage && !isAdminPage && <Footer />}
      {/* 📲 Post-login install suggestion (faster access + reliable push) —
          hidden on auth/admin pages; policy in src/lib/pwa-install.ts */}
      {!isAuthPage && !isAdminPage && <InstallAppPrompt />}
      {/* 🚀 PERFORMANCE: ChatBot wrapped in Suspense — downloaded only during idle time */}
      {!isAdminPage && <Suspense fallback={null}><DeferredChatBot /></Suspense>}
      <CookieConsent />
    </div>
  );
}

// ── /ar/ ROUTES — Phase 1 (owner brief 2026-12-28: server + hreflang) ──────
// The /ar-prefixed paths are the ARABIC VERSIONS of the public pages. The
// server already serves them with <html lang="ar" dir="rtl" data-lang="ar">,
// Arabic title/description, og:locale ar_EG and the hreflang en + ar +
// x-default triple; this gate boots the SAME page components with the Arabic
// UI active (readStoredLang also honors the /ar/ URL at module load, so the
// raw HTML and the post-JS DOM stay consistent). SEO.tsx then renders
// og:locale ar_EG and the /ar/ canonical from the live pathname. Private and
// protected areas intentionally stay English-only (no /ar twin).
function ArGate({ children }: { children: ReactNode }) {
  const { setLang } = useTranslation();
  useEffect(() => {
    setLang("ar");
  }, [setLang]);
  return <>{children}</>;
}

export default function App() {
  // 🚀 Prefetch route chunks on hover/focus (see PREFETCHABLE_ROUTES above).
  useRoutePrefetch();
  return (
    <ErrorBoundary>
      {/* ♿ Accessibility quality floor (frontend-design pass): honor the OS
          "reduce motion" setting globally. framer-motion turns transform/
          layout animations into fade-only for users who opted out — one
          switch instead of auditing every motion.* call site. Canvas
          backgrounds already check the media query individually. */}
      <MotionConfig reducedMotion="user">
      <NotificationProvider>
        {/* 🔔 Live server notifications → toasts + bell (polls /api/notifications/poll,
            only active while logged in; no-ops silently for guests) */}
        <NotificationPollerBridge />
        <EngineeringModeProvider>
          <ThemeProvider>
            <Toaster theme="dark" richColors position="top-center" />
            <Layout>
              <Routes>
                {/* ── Public Routes ── */}
                <Route path="/forgot-password" element={<ForgotPassword />} />
                <Route path="/reset-password" element={<ResetPassword />} />
                <Route path="/verify-email" element={<VerifyEmail />} />
                <Route path="/" element={<Home />} />
                <Route path="/about" element={<About />} />
                <Route path="/courses" element={<Courses />} />
                <Route path="/courses/:slug" element={<CourseDetail />} />
                <Route path="/articles" element={<Articles />} />
                {/* ✅ OWNER DIRECTIVE (2026-12-27, supersedes the 2026-11-22
                    login-first contract): published articles are OPEN READING —
                    the detail page serves any visitor without an account, and a
                    newly published slug works immediately (dynamic :slug route,
                    no per-article registration). A draft / unknown slug renders
                    the generic unavailable state — no content, no login bounce;
                    the real protection is the published-only API filter.
                    Other protected areas (dashboard/admin/…) keep their guards. */}
                <Route path="/articles/:slug" element={<ArticleDetail />} />
                <Route path="/references" element={<References />} />
                <Route path="/faq" element={<Faq />} />
                <Route path="/login" element={<Login />} />
                <Route path="/register" element={<Register />} />
                <Route path="/terms" element={<TermsOfService />} />
                <Route path="/privacy" element={<PrivacyPolicy />} />
                <Route path="/refund" element={<RefundPolicy />} />

                {/* ── Arabic Routes (/ar/ — phase 1: server + hreflang) ──
                    Mirrors the public indexable set in api/lib/seo-meta.ts
                    (AR_SUPPORTED_PATHS) and src/lib/arRoutes.ts. Detail
                    slugs and private areas have no /ar twin in phase 1 —
                    unknown /ar/… paths hit the catch-all NotFound. */}
                <Route path="/ar" element={<ArGate><Home /></ArGate>} />
                <Route path="/ar/about" element={<ArGate><About /></ArGate>} />
                <Route path="/ar/courses" element={<ArGate><Courses /></ArGate>} />
                <Route path="/ar/articles" element={<ArGate><Articles /></ArGate>} />
                <Route path="/ar/references" element={<ArGate><References /></ArGate>} />
                <Route path="/ar/faq" element={<ArGate><Faq /></ArGate>} />
                <Route path="/ar/verify" element={<ArGate><CertificateVerify /></ArGate>} />
                <Route path="/ar/terms" element={<ArGate><TermsOfService /></ArGate>} />
                <Route path="/ar/privacy" element={<ArGate><PrivacyPolicy /></ArGate>} />
                <Route path="/ar/refund" element={<ArGate><RefundPolicy /></ArGate>} />

                {/* ── Certificate Routes (public) ── */}
                <Route path="/certificate/:certificateNumber" element={<CertificateView />} />
                <Route path="/verify" element={<CertificateVerify />} />
                <Route path="/verify/:certificateNumber" element={<CertificateVerify />} />

                {/* ── Protected Routes (requires login) ── */}
                <Route path="/dashboard" element={
                  <ProtectedRoute><Dashboard /></ProtectedRoute>
                } />
                <Route path="/profile" element={
                  <ProtectedRoute><Profile /></ProtectedRoute>
                } />
                <Route path="/support" element={
                  <ProtectedRoute><Support /></ProtectedRoute>
                } />
                <Route path="/wishlist" element={
                  <ProtectedRoute><Wishlist /></ProtectedRoute>
                } />
                <Route path="/journey" element={
                  <ProtectedRoute><LearningJourney /></ProtectedRoute>
                } />
                <Route path="/documents" element={
                  <ProtectedRoute><Documents /></ProtectedRoute>
                } />


                {/* ── Admin Route (requires admin role) ── */}
                {/* ✅ URL-SYNCED TABS (owner report 2026-12-01): /admin/:tabId
                    makes every dashboard tab a real history entry — the phone's
                    back button returns to the previous screen instead of
                    exiting the site, and tabs are deep-linkable
                    (/admin/users, /admin/payments…). Unknown slugs render the
                    dashboard inside Admin.tsx. */}
                <Route path="/admin" element={
                  <ProtectedRoute requireAdmin><Admin /></ProtectedRoute>
                } />
                <Route path="/admin/:tabId" element={
                  <ProtectedRoute requireAdmin><Admin /></ProtectedRoute>
                } />

                <Route path="*" element={<NotFound />} />
              </Routes>
            </Layout>
          </ThemeProvider>
        </EngineeringModeProvider>
      </NotificationProvider>
      </MotionConfig>
    </ErrorBoundary>
  );
}
