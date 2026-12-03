import {
  ArrowLeft,
  Inbox,
  KeyRound,
  Loader2,
  Mail,
  ShieldCheck,
} from "lucide-react";
import { useState, type ReactNode, type SyntheticEvent } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/hooks/useTranslation";
import { trackPlatform } from "@/lib/clarity";
import { hasPasswordStrengthChars, isValidEmail } from "@/lib/validation";
import { trpc } from "@/providers/trpc";

type Step = "enterEmail" | "sending" | "sent" | "resetDone";

/** Bilingual label picker — one place for the ar/en choice. */
type TFn = (ar: string, en: string) => string;

// Module-level validators (keep ForgotPassword's cognitive complexity within
// budget). Messages and check order are preserved exactly.
function validateForgotEmail(email: string, t: TFn): string | null {
  if (!email.trim()) return t("يرجى إدخال البريد الإلكتروني", "Please enter your email address");
  if (!isValidEmail(email.trim())) return t("صيغة البريد الإلكتروني غير صحيحة", "Invalid email format");
  return null;
}

function validateCodeReset(resetCode: string, newPassword: string, confirmPassword: string, t: TFn): string | null {
  if (resetCode.trim().length !== 6 || !/^\d{6}$/.test(resetCode.trim())) return t("الرمز يجب أن يكون 6 أرقام", "The code must be 6 digits");
  if (newPassword.length < 8) return t("كلمة المرور يجب أن تكون 8 أحرف على الأقل", "Password must be at least 8 characters");
  if (!hasPasswordStrengthChars(newPassword)) return t("كلمة المرور يجب أن تحتوي على حرف كبير وحرف صغير ورقم", "Password must contain an uppercase letter, a lowercase letter, and a number");
  if (newPassword !== confirmPassword) return t("كلمتا المرور غير متطابقتين", "Passwords do not match");
  return null;
}

/** Busy/idle content for the submit-style buttons (spinner block repeated 3×). */
function PendingLabel({ pending, busy, idle }: { readonly pending: boolean; readonly busy: ReactNode; readonly idle: ReactNode }) {
  return pending ? busy : idle;
}

export default function ForgotPassword() {
  const { lang } = useTranslation();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState<Step>("enterEmail");
  const [deliveryWarning, setDeliveryWarning] = useState<string | null>(null);
  // Code-entry state — the email carries a 6-digit code + a link. Both work.
  const [resetCode, setResetCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);

  const forgotMutation = trpc.auth.forgotPassword.useMutation({
    onSuccess: (data) => {
      trackPlatform("forgot_password_requested");
      setStep("sent");
      // ✅ Localized confirmation — the generic server message is English-only,
      // the user-facing toast must speak the language the user works with.
      toast.success(
        t("تم إرسال رمز إعادة التعيين — إن لم تصلك الرسالة فافحص مجلد الرسائل غير المرغوبة (Spam)", "Reset code sent — if you don't see it, please check your Spam folder"),
      );
      // ✅ SECURITY FIX (audit run-1): deliveryWarning removed from the API
      // response — it was a registered-vs-unknown email enumeration oracle on
      // the delivery-failure path. Delivery failures are logged server-side.
      if (typeof data.deliveryWarning === "string" && data.deliveryWarning.length > 0) {
        setDeliveryWarning(data.deliveryWarning);
      }
    },
    onError: (err) => {
      trackPlatform("forgot_password_error");
      setError(err.message);
      toast.error(err.message);
    },
  });

  const resetMutation = trpc.auth.resetPassword.useMutation({
    onSuccess: (data) => {
      trackPlatform("password_reset_success");
      toast.success(data.message);
      setStep("resetDone");
    },
    onError: (err) => {
      trackPlatform("password_reset_error");
      toast.error(err.message);
    },
  });

  const submitForgotPassword = () => {
    setStep("sending");
    forgotMutation.mutate({ email: email.trim().toLowerCase() });
  };

  const handleSubmit = (e: SyntheticEvent) => {
    e.preventDefault();
    setError("");
    const msg = validateForgotEmail(email, t);
    if (msg) {
      setError(msg); toast.error(msg); return;
    }
    submitForgotPassword();
  };

  const handleResend = () => {
    setError("");
    submitForgotPassword();
  };

  const handleCodeReset = (e: SyntheticEvent) => {
    e.preventDefault();
    setError("");
    const msg = validateCodeReset(resetCode, newPassword, confirmPassword, t);
    if (msg) {
      setError(msg); toast.error(msg); return;
    }
    resetMutation.mutate({ email: email.trim().toLowerCase(), code: resetCode.trim(), newPassword });
  };

  const sending = forgotMutation.isPending || step === "sending";
  const sendingSpinner = (
    <span className="flex items-center justify-center gap-2">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t("جاري الإرسال...", "Sending...")}
    </span>
  );
  const settingSpinner = (
    <span className="flex items-center justify-center gap-2">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t("جاري التعيين...", "Setting...")}
    </span>
  );
  const resendingSpinner = (
    <span className="flex items-center justify-center gap-2">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t("جاري الإعادة...", "Resending...")}
    </span>
  );

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-md">
        {(step === "enterEmail" || step === "sending") && (
          <>
            <Link to="/login" className="mb-6 inline-flex items-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
              <ArrowLeft className="h-3.5 w-3.5" />
              {t("العودة لتسجيل الدخول", "Back to login")}
            </Link>

            <div className="mb-8 text-center">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-accent-secondary/10">
                <KeyRound className="h-8 w-8 text-accent-secondary" />
              </div>
              <h1 className="mt-5 text-2xl font-bold text-foreground">
                {t("نسيت كلمة المرور؟", "Forgot your password?")}
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-text-muted">
                {t(
                  "لا تقلق! أدخل بريدك الإلكتروني وسنرسل لك رابط لإعادة تعيين كلمة المرور.",
                  "No worries! Enter your email address and we'll send you a link to reset your password.",
                )}
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="rounded-xl border border-border bg-primary p-6">
                {error && (
                  <div className="mb-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive" role="alert">
                    {error}
                  </div>
                )}

                <div className="space-y-4">
                  <div>
                    <Label htmlFor="forgot-email" className="text-sm text-text-muted">
                      {t("البريد الإلكتروني", "Email Address")}
                    </Label>
                    <div className="relative mt-1">
                      <Input
                        id="forgot-email"
                        name="email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="example@email.com"
                        className="border-border bg-background pl-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
                        autoComplete="email"
                        disabled={sending}
                        required
                      />
                      <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
                    </div>
                  </div>
                </div>

                <Button
                  type="submit"
                  className="glow-btn mt-6 w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background"
                  disabled={sending}
                >
                  <PendingLabel
                    pending={sending}
                    busy={sendingSpinner}
                    idle={t("إرسال رابط إعادة التعيين", "Send Reset Link")}
                  />
                </Button>
              </div>
            </form>

            <div className="mt-6 rounded-lg border border-dashed border-border bg-primary p-4">
              <div className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-accent-secondary" />
                <p className="text-xs leading-relaxed text-text-muted">
                  {t(
                    "لأسباب أمنية، لن نخبرك ما إذا كان البريد الإلكتروني مسجلاً أم لا. ستصلك رسالة فقط إذا كان الحساب موجوداً.",
                    "For security reasons, we won't tell you if the email is registered or not. You'll only receive a message if an account exists.",
                  )}
                </p>
              </div>
            </div>
          </>
        )}

        {step === "sent" && (
          <>
            <Link to="/login" className="mb-6 inline-flex items-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
              <ArrowLeft className="h-3.5 w-3.5" />
              {t("العودة لتسجيل الدخول", "Back to login")}
            </Link>

            <div className="space-y-6">
              <div className="text-center">
                <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-2xl bg-emerald-500/10">
                  <Inbox className="h-10 w-10 text-emerald-500" />
                </div>
                <h1 className="mt-5 text-2xl font-bold text-foreground">
                  {t("تم إرسال الرمز بنجاح!", "Check your email!")}
                </h1>
                <p className="mt-2 text-sm leading-relaxed text-text-muted">
                  {t(`إذا كان هناك حساب مرتبط بـ `, `If an account exists for `)}
                  <span className="font-medium text-foreground">{email}</span>
                  {t(" فستصلك رسالة تحتوي على رمز من 6 أرقام لإعادة تعيين كلمة المرور، مع رابط بديل داخل الرسالة نفسها.", ", you'll receive an email with a 6-digit reset code plus a backup link inside it.")}
                </p>
              </div>

              <div className="rounded-xl border border-border bg-primary p-5">
                {deliveryWarning && (
                  <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
                    <p className="text-sm font-medium text-amber-500">
                      {t("⚠️ ملاحظة حول البريد الإلكتروني", "⚠️ Email delivery notice")}
                    </p>
                    <p className="mt-2 text-xs leading-relaxed text-text-muted">{deliveryWarning}</p>
                  </div>
                )}

                <div className="space-y-3">
                  {[
                    { num: "1", ar: "افتح صندوق الوارد، وإن لم تجد الرسالة افحص مجلد الرسائل غير المرغوبة (Spam) فغالبًا تهبط هناك — وإن وجدتها هناك اضغط «ليست رسالة غير مرغوبة» لتصلك مباشرة المرة القادمة", en: 'Open your inbox — if nothing arrived, check the Spam folder (new domains often land there). If you find it there, mark it as "Not spam" so it reaches you directly next time' },
                    { num: "2", ar: "ابحث عن رسالة من \"Ahmed Elbaz Platform\" فيها رمز من 6 أرقام", en: 'Look for an email from "Ahmed Elbaz Platform" containing a 6-digit code' },
                    { num: "3", ar: "أدخل الرمز أدناه مع كلمة المرور الجديدة، أو استخدم زر الرابط داخل الرسالة نفسها", en: "Enter the code below with your new password, or use the link button inside the email" },
                  ].map((item) => (
                    <div key={item.num} className="flex items-start gap-3">
                      <div className="mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-secondary/15">
                        <span className="text-xs font-bold text-accent-secondary">{item.num}</span>
                      </div>
                      <p className="text-sm text-text-muted">{t(item.ar, item.en)}</p>
                    </div>
                  ))}
                </div>

                <div className="mt-4 flex items-center gap-2 rounded-lg bg-amber-500/8 p-3">
                  <div className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
                  <p className="text-xs text-amber-500">
                    {t(
                      "الرمز والرابط ينتهيان خلال 15 دقيقة. تحقق من مجلد الرسائل غير المرغوب فيها إذا لم تجد الرسالة.",
                      "The code and link expire in 15 minutes. Check your spam folder if you don't see the email.",
                    )}
                  </p>
                </div>
              </div>

              {/* ── Code entry: set the new password directly with the 6-digit code ── */}
              <form onSubmit={handleCodeReset} className="rounded-xl border border-border bg-primary p-5">
                <h2 className="mb-1 text-base font-semibold text-foreground">
                  {t("عندك الرمز؟ عيّن كلمة المرور مباشرة", "Have the code? Set your new password")}
                </h2>
                <p className="mb-4 text-xs leading-relaxed text-text-muted">
                  {t(
                    "أدخل الرمز المكوّن من 6 أرقام الموجود في رسالة البريد مع كلمة المرور الجديدة.",
                    "Enter the 6-digit code from the email along with your new password.",
                  )}
                </p>
                <div className="space-y-3">
                  <div>
                    <Label htmlFor="reset-code" className="text-sm text-text-muted">
                      {t("رمز التأكيد (6 أرقام)", "Confirmation code (6 digits)")}
                    </Label>
                    <Input
                      id="reset-code"
                      name="code"
                      inputMode="numeric"
                      maxLength={6}
                      value={resetCode}
                      onChange={(e) => setResetCode(e.target.value.replace(/\D/g, ""))}
                      placeholder="123456"
                      dir="ltr"
                      className="mt-1 border-border bg-background text-center text-lg tracking-[0.4em] text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
                      autoComplete="one-time-code"
                      disabled={resetMutation.isPending}
                    />
                  </div>
                  <div>
                    <Label htmlFor="fp-new-password" className="text-sm text-text-muted">
                      {t("كلمة المرور الجديدة", "New password")}
                    </Label>
                    <Input
                      id="fp-new-password"
                      name="newPassword"
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      className="mt-1 border-border bg-background text-foreground focus:border-accent-secondary focus:ring-accent-secondary"
                      autoComplete="new-password"
                      disabled={resetMutation.isPending}
                    />
                  </div>
                  <div>
                    <Label htmlFor="fp-confirm-password" className="text-sm text-text-muted">
                      {t("تأكيد كلمة المرور", "Confirm new password")}
                    </Label>
                    <Input
                      id="fp-confirm-password"
                      name="confirmPassword"
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="mt-1 border-border bg-background text-foreground focus:border-accent-secondary focus:ring-accent-secondary"
                      autoComplete="new-password"
                      disabled={resetMutation.isPending}
                    />
                  </div>
                  <Button
                    type="submit"
                    className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background"
                    disabled={resetMutation.isPending}
                  >
                    <PendingLabel
                      pending={resetMutation.isPending}
                      busy={settingSpinner}
                      idle={t("تأكيد الرمز وتعيين كلمة المرور", "Confirm code & set password")}
                    />
                  </Button>
                </div>
              </form>

              <div className="flex flex-col gap-3">
                <Button
                  onClick={handleResend}
                  disabled={forgotMutation.isPending}
                  variant="outline"
                  className="w-full border-border bg-primary text-text-muted hover:border-accent-secondary hover:text-accent-secondary"
                >
                  <PendingLabel
                    pending={forgotMutation.isPending}
                    busy={resendingSpinner}
                    idle={t("إعادة إرسال الرابط", "Resend Link")}
                  />
                </Button>
                <Link to="/login" className="flex items-center justify-center gap-2 text-sm text-accent-secondary transition-colors hover:text-accent">
                  {t("العودة لتسجيل الدخول", "Back to login")}
                </Link>
              </div>
            </div>
          </>
        )}

        {step === "resetDone" && (
          <div className="space-y-6">
            <div className="text-center">
              <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-2xl bg-emerald-500/10">
                <ShieldCheck className="h-10 w-10 text-emerald-500" />
              </div>
              <h1 className="mt-5 text-2xl font-bold text-foreground">
                {t("تم تغيير كلمة المرور بنجاح!", "Password updated!")}
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-text-muted">
                {t(
                  "تم تعيين كلمة المرور الجديدة بنجاح. سجّل الدخول الآن بكلمة المرور الجديدة.",
                  "Your new password has been set. Sign in with it now.",
                )}
              </p>
            </div>
            <Button
              onClick={() => navigate("/login")}
              className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background"
            >
              {t("تسجيل الدخول الآن", "Sign In Now")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
