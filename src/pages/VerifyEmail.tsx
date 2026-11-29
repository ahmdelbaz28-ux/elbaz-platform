import {
  ArrowLeft,
  Loader2,
  MailCheck,
  MailX,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/hooks/useTranslation";
import { bilingualByLang } from "@/lib/i18n";
import { trpc } from "@/providers/trpc";

type VerifyState = "idle" | "loading" | "success" | "error" | "expired" | "already";

// Module-level helper (keeps VerifyEmail under the cognitive-complexity
// budget): maps a verifyEmail failure message to the UI state + localized
// copy. Branch order and messages are preserved exactly.
function classifyVerifyError(message: string, lang: string): { state: VerifyState; errorMessage: string } {
  const msg = message?.toLowerCase() || "";
  if (msg.includes("already verified") || msg.includes("التحقق")) {
    return { state: "already", errorMessage: bilingualByLang("بريدك الإلكتروني مؤكد بالفعل. لا حاجة لإعادة التحقق.", "Your email is already verified. No need to verify again.", lang) };
  }
  if (msg.includes("expired") || msg.includes("منتهي")) {
    return { state: "expired", errorMessage: bilingualByLang("رابط التحقق منتهي الصلاحية. يرجى طلب رابط جديد من صفحة الملف الشخصي.", "This verification link has expired. Please request a new one from your profile.", lang) };
  }
  if (msg.includes("invalid") || msg.includes("token") || msg.includes("غير صالح")) {
    return { state: "error", errorMessage: bilingualByLang("رابط التحقق غير صالح. يرجى التأكد من أنك نسخت الرابط كاملاً من البريد الإلكتروني.", "Invalid verification link. Please make sure you copied the full link from the email.", lang) };
  }
  return { state: "error", errorMessage: message };
}

export default function VerifyEmail() {
  const { lang } = useTranslation();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const token = searchParams.get("token");
  const uid = searchParams.get("uid");

  const incompleteLinkMessage = bilingualByLang(
    "رابط التحقق غير مكتمل. يرجى التأكد من نسخ الرابط كاملاً من البريد الإلكتروني.",
    "Incomplete verification link. Please make sure you copied the full link from the email.",
    lang,
  );

  // ✅ FIX (pre-launch audit): the condition was inverted (`!token || uid`)
  // — a link missing `uid` rendered an ETERNAL spinner because the effect
  // below requires BOTH params while the initial state read "has uid" as OK.
  const [state, setState] = useState<VerifyState>(token && uid ? "loading" : "error");
  const [errorMessage, setErrorMessage] = useState(token && uid ? "" : incompleteLinkMessage);
  // ✅ ROOT-CURE (2026-11-26): the server now reports whether the account still
  // awaits the ADMIN APPROVAL GATE — the success screen must never claim the
  // account is "fully secured" while sign-in is still locked behind approval.
  const [approvalPending, setApprovalPending] = useState(false);

  const verifyMutation = trpc.auth.verifyEmail.useMutation({
    onSuccess: (data) => {
      if (data.success) {
        setState("success");
        setApprovalPending(Boolean(data.approvalPending));
        toast.success(bilingualByLang("تم تأكيد بريدك الإلكتروني بنجاح!", "Your email has been verified successfully!", lang));
      }
    },
    onError: (err) => {
      const { state: failureState, errorMessage: failureMessage } = classifyVerifyError(err.message, lang);
      setState(failureState);
      setErrorMessage(failureMessage);
    },
  });

  useEffect(() => {
    if (!token || !uid) return;
    verifyMutation.mutate({ userId: Number.parseInt(uid, 10), token });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verifyMutation.mutate, uid, token]);

  const iconWrapper = (children: React.ReactNode, bg: string, text: string) => (
    <div className={`mx-auto flex h-20 w-20 items-center justify-center rounded-2xl ${bg}`}>
      <div className={text}>{children}</div>
    </div>
  );

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-md text-center">
        {state === "loading" && (
          <div className="space-y-6">
            {iconWrapper(<Loader2 className="h-10 w-10 animate-spin text-accent-secondary" />, "bg-accent-secondary/10", "text-accent-secondary")}
            <div>
              <h1 className="text-2xl font-bold text-foreground">{bilingualByLang("جاري التحقق من بريدك الإلكتروني...", "Verifying your email...", lang)}</h1>
              <p className="mt-2 text-sm text-text-muted">{bilingualByLang("يرجى الانتظار بينما نتأكد من صحة رابط التحقق", "Please wait while we verify your email", lang)}</p>
            </div>
          </div>
        )}

        {state === "success" && (
          <div className="space-y-6">
            {iconWrapper(<ShieldCheck className="h-10 w-10 text-emerald-500" />, "bg-emerald-500/10", "text-emerald-500")}
            <div>
              <h1 className="text-2xl font-bold text-foreground">{bilingualByLang("تم التحقق بنجاح!", "Email Verified!", lang)}</h1>
              <p className="mt-2 text-sm text-text-muted">{bilingualByLang("تم تأكيد بريدك الإلكتروني بنجاح. حسابك الآن موثق ومؤمن بالكامل.", "Your email has been verified successfully. Your account is now fully verified and secured.", lang)}</p>
            </div>

            {/* ✅ ROOT-CURE (2026-11-26): verified ≠ approved. A pending account
                must see the REAL reason it cannot sign in yet, in the same
                breath as the success message — this is the exact confusion the
                "admin confirmed my email but the site asks me to log in every
                time" report came from. */}
            {approvalPending && (
              <output className="block rounded-2xl border border-amber-400/30 bg-amber-400/10 p-4 text-start" data-testid="approval-pending-note">
                <p className="text-[13.5px] leading-relaxed text-amber-200">
                  {bilingualByLang(
                    "ملاحظة مهمة: تأكيد البريد خطوة أولى فقط — الدخول إلى المنصة يتطلب موافقة الأدمن على حسابك أولاً. ستتمكن من تسجيل الدخول مباشرة بعد قبول طلبك.",
                    "Important note: email confirmation is only the first step — entering the platform requires the admin's approval of your account first. You will be able to sign in right after your request is accepted.",
                    lang,
                  )}
                </p>
              </output>
            )}

            <div className="mx-auto flex w-fit items-center gap-2 rounded-full bg-emerald-500/10 border border-emerald-500/20 px-4 py-2">
              <MailCheck className="h-4 w-4 text-emerald-500" />
              <span className="text-sm font-medium text-emerald-500">{bilingualByLang("البريد الإلكتروني موثق", "Email Verified", lang)}</span>
            </div>

            <Button onClick={() => navigate("/dashboard")} className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
              {bilingualByLang("الذهاب للوحة التحكم", "Go to Dashboard", lang)}
            </Button>
          </div>
        )}

        {state === "already" && (
          <div className="space-y-6">
            {iconWrapper(<MailCheck className="h-10 w-10 text-emerald-500" />, "bg-emerald-500/10", "text-emerald-500")}
            <div>
              <h1 className="text-2xl font-bold text-foreground">{bilingualByLang("الحساب موثق بالفعل!", "Already Verified!", lang)}</h1>
              <p className="mt-2 text-sm text-text-muted">{errorMessage}</p>
            </div>
            <Button onClick={() => navigate("/dashboard")} className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
              {bilingualByLang("الذهاب للوحة التحكم", "Go to Dashboard", lang)}
            </Button>
          </div>
        )}

        {state === "expired" && (
          <div className="space-y-6">
            {iconWrapper(<RefreshCw className="h-10 w-10 text-amber-500" />, "bg-amber-500/10", "text-amber-500")}
            <div>
              <h1 className="text-2xl font-bold text-foreground">{bilingualByLang("رابط منتهي الصلاحية", "Link Expired", lang)}</h1>
              <p className="mt-2 text-sm text-text-muted">{errorMessage}</p>
            </div>
            <div className="flex flex-col gap-3">
              <Button onClick={() => navigate("/profile")} className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
                {bilingualByLang("طلب رابط جديد", "Request New Link", lang)}
              </Button>
              <Link to="/" className="flex items-center justify-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
                <ArrowLeft className="h-3.5 w-3.5" />
                {bilingualByLang("العودة للرئيسية", "Back to Home", lang)}
              </Link>
            </div>
          </div>
        )}

        {(state === "error" || state === "idle") && (
          <div className="space-y-6">
            {iconWrapper(<MailX className="h-10 w-10 text-destructive" />, "bg-destructive/10", "text-destructive")}
            <div>
              <h1 className="text-2xl font-bold text-foreground">{bilingualByLang("فشل التحقق", "Verification Failed", lang)}</h1>
              <p className="mt-2 text-sm text-text-muted">{errorMessage || bilingualByLang("حدث خطأ أثناء التحقق من بريدك الإلكتروني. يرجى المحاولة مرة أخرى.", "An error occurred while verifying your email. Please try again.", lang)}</p>
            </div>
            <div className="flex flex-col gap-3">
              <Button onClick={() => { setState("loading"); setErrorMessage(""); if (token && uid) verifyMutation.mutate({ userId: Number.parseInt(uid, 10), token }); }} disabled={verifyMutation.isPending} className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
                {verifyMutation.isPending ? bilingualByLang("جاري إعادة المحاولة...", "Retrying...", lang) : bilingualByLang("إعادة المحاولة", "Retry", lang)}
              </Button>
              <Link to="/" className="flex items-center justify-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
                <ArrowLeft className="h-3.5 w-3.5" />
                {bilingualByLang("العودة للرئيسية", "Back to Home", lang)}
              </Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
