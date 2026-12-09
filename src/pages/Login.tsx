import { useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, Hourglass, ShieldX, Zap } from "lucide-react";
import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/hooks/useTranslation";
import { isNativePlatform, setStoredToken } from "@/lib/auth-storage";
import { identifyUser, trackPlatform } from "@/lib/clarity";
import { initiateGoogleOAuth } from "@/lib/google-auth";
import { fetchPublicEnv } from "@/lib/google-env";
import { bilingualByLang } from "@/lib/i18n";
// ✅ SECURITY FIX (security-audit 2026-11-30, gis-nonce-binding): CSPRNG nonce
// for the GIS credential/session binding.
import { secureRandomHex } from "@/lib/random";
import { trpc } from "@/providers/trpc";

interface GoogleCredentialResponse {
  credential?: string;
  select_by?: string;
  error?: string;
}

type UiLang = "ar" | "en";

// ✅ Sonar S3776 + S3358 remediation (2026-11-26): the approval-gate panels,
// the Google-auth success/gate/error paths and the login-failure copy moved
// OUT of the component body into pure module-scope helpers — Login() and its
// handlers stay under the cognitive-complexity budget and no nested ternary
// remains. Behavior is unchanged (same sentinels, same copy, same order).

function ApprovalPendingPanel({ lang }: { readonly lang: UiLang }) {
  return (
    <output className="mb-4 block rounded-2xl border border-amber-400/30 bg-amber-400/10 p-5" data-testid="approval-pending-panel">
      <div className="flex items-start gap-3">
        <Hourglass className="mt-0.5 h-5 w-5 shrink-0 text-amber-300" />
        <div>
          <h2 className="text-[15px] font-bold text-amber-200">
            {lang === "ar" ? "أهلاً بك في منصة المهندس أحمد الباز! 🌟" : "Welcome to Eng. Ahmed Elbaz's platform! 🌟"}
          </h2>
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-amber-100/90">
            {lang === "ar"
              ? "تم استلام طلب انضمامك بنجاح. المهندس أحمد الباز سيراجع طلبك وسيتم الموافقة عليه في أقرب وقت إن شاء الله — بعدها يمكنك تسجيل الدخول مباشرة. شكراً لانتظارك وصدقك."
              : "Your join request has been received. Eng. Ahmed Elbaz will review it and approve it as soon as possible — you will be able to sign in right after. Thank you for your patience."}
          </p>
          {/* ✅ ROOT-CURE (owner report 2026-11-26, "the admin confirmed my
              email but the site asks me to log in every time"): the gate
              and the email confirmation are two independent milestones.
              This panel says so explicitly — a user who verified their
              email but is still pending understands the REAL blocker
              instead of concluding the site "forgets" them. */}
          <p className="mt-2 text-[12.5px] leading-relaxed text-amber-200/80">
            {lang === "ar"
              ? "ملاحظة: تأكيد البريد الإلكتروني خطوة أولى فقط — فتح الدخول يتم بموافقة الأدمن على الحساب. وإذا سجّلت سابقاً باسم مستخدم وكلمة مرور فاستخدم نفس الطريقة للدخول (دخول جوجل ببريد مختلف ينشئ طلباً جديداً)."
              : "Note: email confirmation is only the first step — sign-in unlocks with the admin's approval of the account. If you previously registered with a username and password, sign in the same way (Google sign-in with a different address creates a new request)."}
          </p>
        </div>
      </div>
    </output>
  );
}

function ApprovalRejectedPanel({ lang }: { readonly lang: UiLang }) {
  return (
    <output className="mb-4 block rounded-2xl border border-red-400/30 bg-red-400/10 p-5" role="alert" data-testid="approval-rejected-panel">
      <div className="flex items-start gap-3">
        <ShieldX className="mt-0.5 h-5 w-5 shrink-0 text-red-300" />
        <div>
          <h2 className="text-[15px] font-bold text-red-200">
            {lang === "ar" ? "لم يتم اعتماد هذا الحساب" : "This account was not approved"}
          </h2>
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-red-100/90">
            {lang === "ar"
              ? "نعتذر — لم يتم قبول طلب الانضمام لهذا الحساب، لذلك لا يمكن تسجيل الدخول به. إن كنت ترى أن هذا خطأ فنحن نأسف لذلك — يرجى التواصل مع الدعم لمراجعة القرار."
              : "We're sorry — the join request for this account was not accepted, so it cannot sign in. If you believe this is a mistake, please contact support to review the decision."}
          </p>
        </div>
      </div>
    </output>
  );
}

/** Shared tail of a successful Google sign-in — purges the previous
 *  identity's cached queries, identifies the user, toasts, navigates. */
function applyGoogleAuthSuccess(
  user: { id?: number; username?: string; role?: string } | undefined,
  deps: {
    queryClient: { clear: () => void };
    lang: UiLang;
    navigate: (to: string, opts?: { replace: boolean }) => void;
  },
): void {
  trackPlatform("google_login_success");
  // ✅ SECURITY FIX (audit run-1, auth.google-login.query-cache-purge-missing):
  // a Google sign-in that replaces a different identity must purge that
  // identity's cached private queries (persisted copy + in-memory cache) —
  // same contract the local-login path enforces.
  try { localStorage.removeItem("ELBAZ_QUERY_CACHE"); } catch { /* ignore */ }
  deps.queryClient.clear();
  if (user?.id && user?.username) identifyUser(user.id, user.username, { role: user.role || "user", loginMethod: "google" });
  toast.success(deps.lang === "ar" ? "تم تسجيل الدخول بنجاح" : "Logged in successfully");
  deps.navigate(safeRedirectTarget(), { replace: true });
}

/** Stable server sentinels from the GIS flow — "pending" | "rejected" | null. */
function googleAuthGateState(error: unknown): "pending" | "rejected" | null {
  if (error === "approval_pending") return "pending";
  if (error === "approval_rejected") return "rejected";
  return null;
}

/** Generic Google-auth failure copy (never leaks provider internals). */
function googleAuthFallbackMessage(data: { error?: string }, lang: UiLang): string {
  return data.error || (lang === "ar" ? "فشل تسجيل الدخول بجوجل" : "Google login failed");
}

/** ✅ Sonar S3358/S3776: the login-failure copy (incl. the 2FA step) built as
 *  flat branches — no nested ternaries, and the component's onError stays thin. */
function describeLoginFailure(
  errorCode: string | undefined,
  lang: UiLang,
  totpEntered: boolean,
): { needsTotp: boolean; msg: string } {
  if (errorCode === "TOO_MANY_REQUESTS") {
    return { needsTotp: false, msg: lang === "ar" ? "محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى." : "Too many login attempts. Please wait a moment and try again." };
  }
  if (errorCode === "UNAUTHORIZED") {
    if (!totpEntered) {
      return { needsTotp: true, msg: lang === "ar" ? "هذا الحساب محمي بالتحقق بخطوتين — أدخل رمز التحقق" : "This account is protected with 2FA — enter your verification code" };
    }
    return { needsTotp: true, msg: lang === "ar" ? "اسم المستخدم أو كلمة المرور أو رمز التحقق غير صحيح" : "Invalid username, password, or verification code" };
  }
  return { needsTotp: false, msg: lang === "ar" ? "حدث خطأ في النظام. يرجى المحاولة مرة أخرى لاحقاً." : "A system error occurred. Please try again later." };
}

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (config: Record<string, unknown>) => void;
          prompt: (callback?: (response: GoogleCredentialResponse) => void) => void;
          renderButton: (parent: HTMLElement, config: Record<string, unknown>) => void;
          disableAutoSelect: () => void;
        };
      };
    };
  }
}

// ✅ FIX (payment UNAUTHORIZED): the payment flow sends expired-session
// buyers to /login with ?redirect=<course-url> — after re-login they must land
// back on the course they were buying, not the home page. Only same-origin
// absolute paths are accepted (no protocol-relative //, no external URLs).
// Module scope: pure function — stable identity keeps the Google-callback
// effect dependency-honest without a per-render dep churn.
function safeRedirectTarget(): string {
  const target = new URLSearchParams(globalThis.location.search).get("redirect") || "/";
  return target.startsWith("/") && !target.startsWith("//") ? target : "/";
}

export default function Login() {
  const queryClient = useQueryClient();
  const { t, lang } = useTranslation();
  const navigate = useNavigate();

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState("");
  // ✅ SECURITY FIX (audit run-1): 2FA code input — revealed after the first
  // login attempt when the account has 2FA enabled.
  const [totpCode, setTotpCode] = useState("");
  const [showTotpInput, setShowTotpInput] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleClientId, setGoogleClientId] = useState("");
  // ✅ ADMIN APPROVAL GATE (owner directive, 2026-11-24): the login page
  // renders the respectful "under review" / "rejected" panel when the
  // server's gate stops a pending/rejected account — set by the server
  // message sentinels, the ?approval= redirect marker (OAuth flow), or the
  // GIS JSON error codes. Presentation only: the gate itself is server-side.
  // Lazy initializer reads the OAuth redirect marker at first paint (no
  // effect-setState cascading render).
  const [approvalState, setApprovalState] = useState<null | "pending" | "rejected">(() => {
    const marker = new URLSearchParams(globalThis.location.search).get("approval");
    return marker === "pending" || marker === "rejected" ? marker : null;
  });
  // ✨ Cinematic login background: the video fades in only once it can play,
  // so users on slow connections see the poster image immediately (no flash).
  const [bgVideoReady, setBgVideoReady] = useState(false);
  const [bgVideoFailed, setBgVideoFailed] = useState(false);
  // ⚡ PERF (site-light pass): the video element is not even CREATED until
  // the page has finished loading — see effect below.
  const [bgVideoAllowed, setBgVideoAllowed] = useState(false);
  const bgVideoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const injected = (globalThis as any).__ENV__ as Record<string, string> | undefined;
    if (injected?.GOOGLE_CLIENT_ID) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setGoogleClientId(injected.GOOGLE_CLIENT_ID);
      return;
    }
    console.warn("[GoogleAuth] globalThis.__ENV__ not found, falling back to /api/env fetch");
    // ✅ PERF (client-fetch dedupe): shared module-scope cache (src/lib/google-env.ts)
    // — revisiting this page (or switching Login ↔ Register) no longer re-fetches /api/env.
    // ✅ Sonar S9383: the rejection is explicit — if /api/env is unreachable the
    // Google button simply doesn't render; there is nothing further to recover here.
    fetchPublicEnv()
      .then(data => { if (data?.GOOGLE_CLIENT_ID) setGoogleClientId(data.GOOGLE_CLIENT_ID); })
      .catch(() => { /* /api/env unreachable — Google sign-in button stays hidden */ });
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(globalThis.location.search);
    // (the ?approval= OAuth marker is consumed by the lazy state initializer
    // above — first paint already shows the respectful panel)
    const googleError = params.get("google_error");
    if (googleError) {
      const googleDetail = params.get("google_detail");
      const errorMessages: Record<string, { ar: string; en: string }> = {
        access_denied: { ar: "تم رفض تسجيل الدخول بجوجل. حاول مرة أخرى أو استخدم اسم المستخدم وكلمة المرور.", en: "Google sign-in was denied. Please try again or use your username and password." },
        totp_required: { ar: "هذا الحساب مفعّل فيه التحقق بخطوتين — استخدم تسجيل الدخول بكلمة المرور لإدخال رمز التحقق.", en: "This account has two-factor authentication enabled — sign in with your username and password to enter the verification code." },
        token_exchange_failed: { ar: "فشل تبادل الرمز مع جوجل. تأكد من إعدادات OAuth في Google Cloud Console ثم حاول مرة أخرى.", en: "Google token exchange failed. Please verify OAuth settings in Google Cloud Console and try again." },
        invalid_token: { ar: "رمز جوجل غير صالح. حاول مرة أخرى.", en: "Invalid Google token. Please try again." },
        state_mismatch: { ar: "خطأ أمني في تسجيل جوجل (state mismatch). أغلق المتصفح وحاول مرة أخرى.", en: "Security error in Google sign-in (state mismatch). Please close your browser and try again." },
        callback_error: { ar: "حدث خطأ غير متوقع أثناء تسجيل الدخول بجوجل. حاول مرة أخرى.", en: "An unexpected error occurred during Google sign-in. Please try again." },
        missing_params: { ar: "بيانات ناقصة من جوجل. حاول مرة أخرى.", en: "Missing parameters from Google. Please try again." },
        no_id_token: { ar: "لم يتم استلام رمز الهوية من جوجل. حاول مرة أخرى.", en: "No ID token received from Google. Please try again." },
        invalid_user_info: { ar: "معلومات المستخدم من جوجل غير مكتملة. حاول مرة أخرى.", en: "Incomplete user info from Google. Please try again." },
        not_configured: { ar: "تسجيل الدخول بجوجل غير مُفعّل على الخادم. تواصل مع الإدارة.", en: "Google sign-in is not configured on the server. Please contact support." },
        origin_mismatch: { ar: "النطاق غير مصرح به في Google Cloud Console. تواصل مع الإدارة.", en: "This domain is not authorized in Google Cloud Console. Please contact support." },
        redirect_uri_mismatch: { ar: "⚠️ رابط إعادة التوجيه غير مسجل في Google Cloud Console. يجب إضافة: https://ahmedelbaz.qzz.io/api/google-auth/callback في Authorized redirect URIs.", en: "⚠️ Redirect URI not registered in Google Cloud Console. Add: https://ahmedelbaz.qzz.io/api/google-auth/callback to Authorized redirect URIs." },
      };
      let msg = errorMessages[googleError]?.[lang] || (lang === "ar" ? `حدث خطأ في تسجيل الدخول بجوجل: ${googleError}` : `Google sign-in error occurred: ${googleError}`);
      if (googleError === "token_exchange_failed" && googleDetail) {
        msg += lang === "ar" ? ` (تفاصيل الخطأ من Google: ${googleDetail})` : ` (Google error detail: ${googleDetail})`;
      }
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setError(msg);
      toast.error(msg, { duration: 10000 });
      globalThis.history.replaceState({}, "", globalThis.location.pathname);
    }
  }, [lang]);

  // ⚡ PERF (site-light pass): the background video must never compete with
  // the critical render path (fonts, JS, API). It only starts downloading
  // AFTER the page load event (+ 300ms idle buffer), and is skipped
  // entirely for data-saver users and very slow connections — they get
  // the static poster, which looks nearly identical.
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conn = (navigator as any).connection ?? (navigator as any).mozConnection ?? (navigator as any).webkitConnection;
    if (conn && (conn.saveData || /^(slow-2g|2g)$/i.test(conn.effectiveType ?? ""))) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let decided = false;
    const allow = () => {
      if (decided) return;
      decided = true;
      timers.push(setTimeout(() => setBgVideoAllowed(true), 300));
    };
    if (document.readyState === "complete") allow();
    else {
      window.addEventListener("load", allow, { once: true });
      // Safety net: if load stalls on a slow third-party script, start anyway.
      timers.push(setTimeout(allow, 1200));
    }
    return () => {
      window.removeEventListener("load", allow);
      timers.forEach(clearTimeout);
    };
  }, []);

  // ⚡ PERF: some browsers keep decoding muted videos while the tab is in
  // the background — pause on hide, resume on show. Saves CPU/battery and
  // keeps the rest of the app snappy on low-end devices.
  useEffect(() => {
    const onVisibility = () => {
      const v = bgVideoRef.current;
      if (!v) return;
      if (document.hidden) {
        v.pause();
      } else {
        void v.play().catch(() => { /* autoplay policy — poster remains visible */ });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const handleGoogleCallback = useCallback(async (response: GoogleCredentialResponse) => {
    if (!response.credential) return;
    setGoogleLoading(true);
    setError("");
    try {
      // ✅ SECURITY FIX (security-audit 2026-11-30, gis-nonce-binding): echo the
      // initialize-time nonce so the server binds this ID token to THIS session.
      const res = await fetch("/api/google-auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: response.credential, nonce: gisNonceRef.current }) });
      const data = await res.json();
      if (data.success && data.user) {
        applyGoogleAuthSuccess(data.user, { queryClient, lang, navigate });
      } else {
        // ✅ ADMIN APPROVAL GATE: GIS flow blocks pending/rejected accounts
        // with these stable error codes (no session is issued server-side).
        const gate = googleAuthGateState(data.error);
        if (gate) {
          setApprovalState(gate);
          return;
        }
        const errMsg = googleAuthFallbackMessage(data, lang);
        setError(errMsg); toast.error(errMsg);
      }
    } catch (err) {
      console.error("[GoogleAuth] Network error:", err);
      const errMsg = bilingualByLang("تعذر الاتصال بالخادم", "Could not connect to server", lang);
      setError(errMsg); toast.error(errMsg);
    } finally { setGoogleLoading(false); }
  }, [lang, navigate, queryClient]);

  // ✅ SECURITY FIX (security-audit 2026-11-30, gis-nonce-binding): the nonce
  // generated at GIS initialize time, echoed in the /api/google-auth POST so
  // the server can bind the ID token to this session.
  const gisNonceRef = useRef<string>("");

  useEffect(() => {
    if (!googleClientId) return;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const waitForGoogle = () => {
      if (disposed) return;
      if (globalThis.google?.accounts?.id) {
        // ✅ SECURITY FIX (security-audit 2026-11-30, gis-nonce-binding): a
        // per-initialization CSPRNG nonce binds every issued ID token to THIS
        // browser session — a captured credential cannot be replayed from
        // elsewhere because the server echoes the same nonce and GIS embeds
        // it in the JWT.
        const nonce = secureRandomHex(16);
        gisNonceRef.current = nonce;
        globalThis.google.accounts.id.initialize({ client_id: googleClientId, callback: handleGoogleCallback, auto_select: false, cancel_on_tap_outside: true, nonce });
      } else if (!document.querySelector('script[src*="accounts.google.com/gsi/client"]')) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (typeof (globalThis as any).__loadGsi === 'function') (globalThis as any).__loadGsi();
        else {
          const s = document.createElement('script');
          s.src = 'https://accounts.google.com/gsi/client';
          s.async = true; s.defer = true; s.crossOrigin = 'anonymous';
          document.head.appendChild(s);
        }
        retryTimer = setTimeout(waitForGoogle, 500);
      } else { retryTimer = setTimeout(waitForGoogle, 200); }
    };
    waitForGoogle();
    return () => { disposed = true; if (retryTimer) clearTimeout(retryTimer); };
  }, [googleClientId, handleGoogleCallback]);

  const handleGoogleSignIn = useCallback(() => {
    setGoogleLoading(true); setError("");
    setTimeout(() => {
      if (!googleClientId) {
        setGoogleLoading(false);
        const errMsg = lang === "ar" ? "تعذر بدء تسجيل الدخول بجوجل. أعد تحميل الصفحة وحاول مرة أخرى." : "Could not start Google sign-in. Please reload the page and try again.";
        setError(errMsg); toast.error(errMsg); return;
      }
      try { initiateGoogleOAuth(googleClientId); }
      catch (err) {
        console.error("[GoogleAuth] Failed to redirect:", err);
        setGoogleLoading(false);
        const errMsg = lang === "ar" ? "تعذر بدء تسجيل الدخول بجوجل. حاول مرة أخرى." : "Could not start Google sign-in. Please try again.";
        setError(errMsg); toast.error(errMsg);
      }
    }, 50);
  }, [lang, googleClientId]);

  const loginMutation = trpc.auth.login.useMutation({
    onSuccess: (data) => {
      trackPlatform("login_success");
      // ✅ SECURITY FIX (audit run-1, auth.query-cache-persist): a login that
      // replaces a different identity must not inherit that identity's cached
      // private queries (persisted copy + in-memory cache).
      try { localStorage.removeItem("ELBAZ_QUERY_CACHE"); } catch { /* ignore */ }
      queryClient.clear();
      if (data?.user?.id && data?.user?.username) identifyUser(data.user.id, data.user.username, { role: data.user.role || "user" });
      if (isNativePlatform() && data?.token) setStoredToken(data.token);
      toast.success(t("loginSuccess"));
      navigate(safeRedirectTarget(), { replace: true }); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
    },
    onError: (err) => {
      trackPlatform("login_failed");
      // ✅ ADMIN APPROVAL GATE: stable message sentinels from the server gate —
      // render the respectful panels instead of a red error box. A pending
      // user retrying does not consume the per-account failure throttle.
      if (err.message === "APPROVAL_PENDING" || err.message === "APPROVAL_REJECTED") {
        setApprovalState(err.message === "APPROVAL_PENDING" ? "pending" : "rejected");
        setError("");
        return;
      }
      const verdict = describeLoginFailure((err.data as { code?: string })?.code, lang, Boolean(totpCode.trim()));
      if (verdict.needsTotp) {
        // ✅ SECURITY FIX (audit run-1): surface the 2FA step — accounts with
        // 2FA enabled now require a TOTP/backup code at login.
        setShowTotpInput(true);
      }
      setError(verdict.msg); toast.error(verdict.msg);
    },
  });

  const handleSubmit = (e: SyntheticEvent) => {
    e.preventDefault();
    setError("");
    if (!username.trim() || !password.trim()) {
      const msg = lang === "en" ? "Please fill in all fields" : "يرجى ملء جميع الحقول";
      setError(msg); toast.error(msg); return;
    }
    // ✅ SECURITY FIX (audit run-1): send the optional 2FA code with the login.
    loginMutation.mutate({
      username: username.trim(),
      password,
      remember,
      ...(totpCode.trim() ? { totpCode: totpCode.trim() } : {}),
    });
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden px-4 py-8">
      {/* ══ Cinematic background — power-grid sunrise video (muted, looped) ══
          Layer order (bottom → top):
            1. Poster image  — instant paint, also the fallback for
               reduced-motion users and when the video fails to load.
            2. <video>       — fades in over the poster once it can play.
            3. Contrast gradient + vignette — keeps the glass card text WCAG
               readable no matter how bright the current frame is.        */}
      <div className="fixed inset-0 z-0" aria-hidden="true">
        <div
          className="absolute inset-0 bg-cover bg-center"
          style={{ backgroundImage: "url('/videos/login-bg-poster.jpg?v=2')" }}
        />
        {bgVideoAllowed && !bgVideoFailed && (
          <video
            ref={bgVideoRef}
            className={`login-bg-video absolute inset-0 h-full w-full object-cover transition-opacity duration-1000 ${bgVideoReady ? "opacity-100" : "opacity-0"}`}
            src="/videos/login-bg.mp4?v=3"
            poster="/videos/login-bg-poster.jpg?v=2"
            autoPlay
            loop
            muted
            playsInline
            preload="auto"
            disablePictureInPicture
            controlsList="nodownload noplaybackrate"
            tabIndex={-1}
            onCanPlay={() => setBgVideoReady(true)}
            onError={() => setBgVideoFailed(true)}
          />
        )}
        {/* Contrast overlay: darker at top/bottom, lighter at the horizon so
            the sunrise stays visible behind the card. */}
        <div className="absolute inset-0 bg-gradient-to-b from-[#0B0F19]/80 via-[#0B0F19]/40 to-[#0B0F19]/85" />
        {/* Soft vignette for a premium, focused look. */}
        <div
          className="absolute inset-0"
          style={{ background: "radial-gradient(ellipse at center, transparent 45%, rgba(11, 15, 25, 0.55) 100%)" }}
        />
      </div>

      <div className="relative z-10 w-full max-w-md">
        {/* Logo */}
        <div className="mb-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-accent-secondary/30 bg-[#111827]/85 shadow-lg">
            <Zap className="h-6 w-6 text-accent-secondary" />
          </div>
          <h1 className="mt-4 text-2xl font-bold text-foreground drop-shadow-lg">{t("welcomeBack")}</h1>
          <p className="mt-1 text-sm text-text-secondary drop-shadow-md">{t("loginToContinue")}</p>
        </div>

        {/* ✅ ADMIN APPROVAL GATE — respectful review/rejection panels (2026-11-24).
            Owner's exact copy: the user is welcomed warmly and told that
            Eng. Ahmed Elbaz will review their request and approve it soon —
            in the language the user chose. NOT styled as an error.
            (Extracted to module components — Sonar S3776/S6819.) */}
        {approvalState === "pending" && <ApprovalPendingPanel lang={lang} />}
        {approvalState === "rejected" && <ApprovalRejectedPanel lang={lang} />}

        {/* Premium panel — everything (Google + form) lives in one dark
            panel so the video stays visible around the edges. Note: NO
            backdrop-blur here — blur over a full-screen moving video forces
            per-frame GPU re-compositing and is the #1 cause of the video
            "stuttering" on mid-range phones. A solid panel composites once. */}
        <div className="rounded-2xl border border-white/10 bg-[#111827]/90 p-6 shadow-2xl">
        {/* Google Sign-In Button */}
        {googleClientId && (
          <div className="mb-4">
            <button
              type="button"
              onClick={handleGoogleSignIn}
              disabled={googleLoading || loginMutation.isPending}
              className="flex w-full items-center justify-center gap-3 rounded-xl border border-border bg-primary/80 px-4 py-3 text-sm font-medium text-foreground transition-all duration-200 hover:border-accent-secondary/60 hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50"
            >
              {googleLoading ? (
                <div className="h-5 w-5 animate-spin rounded-full border-2 border-accent-secondary border-t-transparent" />
              ) : (
                <svg className="h-5 w-5" viewBox="0 0 24 24" role="img" aria-hidden="true">
                  <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/>
                  <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
                  <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
                  <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
                </svg>
              )}
              {googleLoading ? bilingualByLang("جارٍ تسجيل الدخول...", "Signing in...", lang) : bilingualByLang("تسجيل الدخول بجوجل", "Sign in with Google", lang)}
            </button>
          </div>
        )}

        {/* Divider */}
        {googleClientId && (
          <div className="my-4 flex items-center gap-3">
            <span className="h-px flex-1 bg-border/50" />
            <span className="text-xs text-text-muted">{lang === "ar" ? "أو" : "or"}</span>
            <span className="h-px flex-1 bg-border/50" />
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="rounded-xl">
            {error && (
              <div className="mb-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive" role="alert">
                {error}
              </div>
            )}

            <div className="space-y-4">
              <div>
                <Label htmlFor="login-username" className="text-sm text-text-muted">{t("username")}</Label>
                <Input
                  id="login-username"
                  name="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={t("enterUsername")}
                  className="mt-1 border-border bg-background text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                />
              </div>

              <div>
                <div className="flex items-center justify-between">
                  <Label htmlFor="login-password" className="text-sm text-text-muted">{t("password")}</Label>
                  <Link to="/forgot-password" className="text-xs font-medium text-accent-secondary transition-colors hover:text-accent">
                    {t("forgotPassword")}
                  </Link>
                </div>
                <div className="relative mt-1">
                  <Input
                    id="login-password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("enterPassword")}
                    className="border-border bg-background pe-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
                    autoComplete="current-password"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute end-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-secondary"
                    aria-label={showPassword ? bilingualByLang("إخفاء كلمة المرور", "Hide password", lang) : bilingualByLang("إظهار كلمة المرور", "Show password", lang)}
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {/* ✅ SECURITY FIX (audit run-1): 2FA verification code field */}
              {showTotpInput && (
                <div>
                  <Label htmlFor="login-totp" className="text-sm text-text-muted">
                    {lang === "ar" ? "رمز التحقق بخطوتين (TOTP أو رمز نسخ احتياطي)" : "Two-factor code (TOTP or backup code)"}
                  </Label>
                  <Input
                    id="login-totp"
                    name="totpCode"
                    type="text"
                    inputMode="numeric"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder={lang === "ar" ? "6 أرقام أو رمز نسخ احتياطي" : "6 digits or backup code"}
                    className="mt-1 border-border bg-background text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
                    autoComplete="one-time-code"
                    maxLength={8}
                  />
                </div>
              )}

              {/* Remember me */}
              <div className="flex items-center gap-2">
                <Checkbox
                  id="remember-me"
                  checked={remember}
                  onCheckedChange={(v) => setRemember(v === true)}
                  className="border-border data-[state=checked]:bg-accent-secondary data-[state=checked]:border-accent-secondary"
                />
                <Label htmlFor="remember-me" className="text-sm text-text-muted cursor-pointer select-none">
                  {lang === "ar" ? "تذكّرني على هذا الجهاز" : "Remember me on this device"}
                </Label>
              </div>
            </div>

            <Button
              type="submit"
              className="glow-btn mt-6 w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background"
              disabled={loginMutation.isPending || googleLoading}
            >
              {loginMutation.isPending ? t("loading") : t("login")}
            </Button>
          </div>
        </form>
        </div>

        <p className="mt-6 text-center text-sm text-text-secondary drop-shadow-md">
          {t("dontHaveAccount")}{" "}
          <Link to="/register" className="font-medium text-accent-secondary hover:underline">
            {t("register")}
          </Link>
        </p>

        {/* Brand impression strip — ties the cinematic power-grid scene to the
            platform identity (mirrors the og:site_name branding). */}
        <p className="mt-4 text-center text-xs text-text-muted/80 drop-shadow">
          {lang === "ar"
            ? "منصة م. أحمد الباز — كورسات هندسة القوى الكهربية"
            : "Eng. Ahmed Elbaz Platform — Electrical Power Engineering Courses"}
        </p>

        {/* Demo credentials only shown in development */}
        {import.meta.env.DEV && (
          <div className="mt-6 rounded-lg border border-dashed border-border bg-primary p-4 text-center">
            <p className="text-xs text-text-muted">{lang === "en" ? "Demo credentials:" : "بيانات تجريبية:"}</p>
            <p className="mt-1 text-xs text-text-secondary">admin / admin123</p>
            <p className="text-xs text-text-secondary">demo / demo123</p>
          </div>
        )}
      </div>
    </div>
  );
}
