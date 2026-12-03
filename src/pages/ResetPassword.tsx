import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
} from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/hooks/useTranslation";
import { trackPlatform } from "@/lib/clarity";
import { bilingualByLang } from "@/lib/i18n";
import { hasPasswordStrengthChars } from "@/lib/validation";
import { trpc } from "@/providers/trpc";

type ResetState = "form" | "submitting" | "success" | "error" | "invalid";

/** Bilingual label picker — one place for the ar/en choice (ForgotPassword pattern). */
type TFn = (ar: string, en: string) => string;

// Module-level validators/helpers (keep ResetPassword's cognitive complexity
// within budget). Messages and check order are preserved exactly.
function validateResetForm(newPassword: string, confirmPassword: string, t: TFn): string | null {
  if (!newPassword.trim()) return t("يرجى إدخال كلمة المرور الجديدة", "Please enter a new password");
  if (newPassword.length < 8) return t("كلمة المرور يجب أن تكون 8 أحرف على الأقل", "Password must be at least 8 characters");
  if (!hasPasswordStrengthChars(newPassword)) return t("كلمة المرور يجب أن تحتوي على حرف كبير وحرف صغير ورقم على الأقل", "Password must contain at least one uppercase letter, one lowercase letter, and a number");
  if (newPassword !== confirmPassword) return t("كلمات المرور غير متطابقة", "Passwords do not match");
  return null;
}

function passwordStrength(pw: string): number {
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^a-zA-Z0-9]/.test(pw)) score++;
  return score;
}

/** Bar/label color for a password-strength score (0-5). */
function strengthColor(score: number): string {
  if (score <= 1) return "#f43f5e";
  if (score === 2) return "#f97316";
  if (score === 3) return "#f59e0b";
  return "#10b981";
}

/** Server wording that means the reset LINK itself is dead (vs a transient
 *  failure) — the invalid screen then names the real message. */
const RESET_LINK_ERROR_MARKERS = ["invalid", "expired", "غير صالح", "منتهي"] as const;

function isInvalidLinkError(err: { message?: string }): boolean {
  const msg = err.message?.toLowerCase() || "";
  return RESET_LINK_ERROR_MARKERS.some((marker) => msg.includes(marker));
}

/** Show/hide affordance for a password input (shared by both fields). */
function PasswordVisibilityToggle({ shown, onToggle, lang }: {
  readonly shown: boolean;
  readonly onToggle: () => void;
  readonly lang: string;
}) {
  return (
    <button type="button" onClick={onToggle} className="absolute right-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-secondary" aria-label={shown ? bilingualByLang("إخفاء كلمة المرور", "Hide password", lang) : bilingualByLang("إظهار كلمة المرور", "Show password", lang)}>
      {shown ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
    </button>
  );
}

/** Strength label + 4 bars for the new-password field. */
function PasswordStrengthMeter({ score, t }: { readonly score: number; readonly t: TFn }) {
  const labels = ["", t("ضعيفة جداً", "Very Weak"), t("ضعيفة", "Weak"), t("متوسطة", "Fair"), t("قوية", "Strong"), t("قوية جداً", "Very Strong")];
  const color = strengthColor(score);
  return (
    <div className="mt-2">
      <div className="flex items-center justify-between">
        <span className="text-xs text-text-muted">{t("قوة كلمة المرور", "Password strength")}</span>
        <span className="text-xs font-medium" style={{ color }}>{score > 0 ? labels[score] : ""}</span>
      </div>
      <div className="mt-1 flex gap-1">
        {[1, 2, 3, 4].map((level) => (
          <div key={level} className="h-1 flex-1 rounded-full transition-colors duration-300" style={{ backgroundColor: score >= level ? color : "var(--color-border)" }} />
        ))}
      </div>
    </div>
  );
}

function NewPasswordField({ value, shown, onToggle, onChange, disabled, score, t, lang }: {
  readonly value: string;
  readonly shown: boolean;
  readonly onToggle: () => void;
  readonly onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  readonly disabled: boolean;
  readonly score: number;
  readonly t: TFn;
  readonly lang: string;
}) {
  return (
    <div>
      <Label htmlFor="new-password" className="text-sm text-text-muted">
        {t("كلمة المرور الجديدة", "New Password")}
      </Label>
      <div className="relative mt-1">
        <Input
          id="new-password"
          name="newPassword"
          type={shown ? "text" : "password"}
          value={value}
          onChange={onChange}
          placeholder={t("أدخل كلمة المرور الجديدة", "Enter new password")}
          className="border-border bg-background pr-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary"
          autoComplete="new-password"
          disabled={disabled}
          required
        />
        <PasswordVisibilityToggle shown={shown} onToggle={onToggle} lang={lang} />
      </div>

      {value.length > 0 && <PasswordStrengthMeter score={score} t={t} />}
    </div>
  );
}

function ConfirmPasswordField({ value, newValue, shown, onToggle, onChange, disabled, t, lang }: {
  readonly value: string;
  readonly newValue: string;
  readonly shown: boolean;
  readonly onToggle: () => void;
  readonly onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  readonly disabled: boolean;
  readonly t: TFn;
  readonly lang: string;
}) {
  const mismatch = value.length > 0 && newValue !== value;
  const matches = value.length > 0 && newValue === value && newValue.length > 0;
  return (
    <div>
      <Label htmlFor="confirm-password" className="text-sm text-text-muted">
        {t("تأكيد كلمة المرور", "Confirm Password")}
      </Label>
      <div className="relative mt-1">
        <Input
          id="confirm-password"
          name="confirmPassword"
          type={shown ? "text" : "password"}
          value={value}
          onChange={onChange}
          placeholder={t("أعد إدخال كلمة المرور", "Re-enter password")}
          className={`border-border bg-background pr-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary ${mismatch ? "border-destructive focus:border-destructive" : ""}`}
          autoComplete="new-password"
          disabled={disabled}
          required
        />
        <PasswordVisibilityToggle shown={shown} onToggle={onToggle} lang={lang} />
      </div>
      {mismatch && (
        <p className="mt-1 text-xs text-destructive">{t("كلمات المرور غير متطابقة", "Passwords do not match")}</p>
      )}
      {matches && (
        <p className="mt-1 flex items-center gap-1 text-xs text-emerald-500">
          <CheckCircle2 className="h-3 w-3" />
          {t("كلمات المرور متطابقة", "Passwords match")}
        </p>
      )}
    </div>
  );
}

function PasswordRequirements({ password, t }: { readonly password: string; readonly t: TFn }) {
  return (
    <div className="mt-4 rounded-lg bg-background p-3">
      <p className="mb-2 text-xs font-medium text-text-muted">{t("متطلبات كلمة المرور:", "Password requirements:")}</p>
      <ul className="space-y-1.5">
        {[
          { test: password.length >= 8, label: t("8 أحرف على الأقل", "At least 8 characters") },
          { test: /[A-Z]/.test(password) && /[a-z]/.test(password), label: t("حرف كبير وحرف صغير", "Uppercase and lowercase letters") },
          { test: /\d/.test(password), label: t("رقم واحد على الأقل", "At least one number") },
        ].map((req) => (
          <li key={req.label} className="flex items-center gap-2 text-xs">
            <div className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: req.test ? "#10b981" : "var(--color-border)" }} />
            <span className={req.test ? "text-emerald-500" : "text-text-muted"}>{req.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── First screen: create the new password (S3776 extraction) ──
function ResetFormScreen({ t, lang, state, error, newPassword, confirmPassword, showPassword, showConfirm, score, onNewPasswordChange, onConfirmPasswordChange, onToggleNewPassword, onToggleConfirm, onSubmit }: {
  readonly t: TFn;
  readonly lang: string;
  readonly state: ResetState;
  readonly error: string;
  readonly newPassword: string;
  readonly confirmPassword: string;
  readonly showPassword: boolean;
  readonly showConfirm: boolean;
  readonly score: number;
  readonly onNewPasswordChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  readonly onConfirmPasswordChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  readonly onToggleNewPassword: () => void;
  readonly onToggleConfirm: () => void;
  readonly onSubmit: (e: SyntheticEvent) => void;
}) {
  const resetButtonLabel = t("إعادة تعيين كلمة المرور", "Reset Password");
  return (
    <>
      <Link to="/login" className="mb-6 inline-flex items-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
        <ArrowLeft className="h-3.5 w-3.5" />
        {t("العودة لتسجيل الدخول", "Back to login")}
      </Link>

      <div className="mb-8 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-accent-secondary/10">
          <Lock className="h-8 w-8 text-accent-secondary" />
        </div>
        <h1 className="mt-5 text-2xl font-bold text-foreground">
          {t("إنشاء كلمة مرور جديدة", "Create New Password")}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-text-muted">
          {t("أدخل كلمة المرور الجديدة لحسابك. تأكد من اختيار كلمة مرور قوية لم تكن تستخدمها من قبل.", "Enter a new password for your account. Make sure to choose a strong password you haven't used before.")}
        </p>
      </div>

      <form onSubmit={onSubmit} className="space-y-4">
        <div className="rounded-xl border border-border bg-primary p-6">
          {error && (
            <div className="mb-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive" role="alert">
              {error}
            </div>
          )}

          <div className="space-y-4">
            <NewPasswordField
              value={newPassword}
              shown={showPassword}
              onToggle={onToggleNewPassword}
              onChange={onNewPasswordChange}
              disabled={state === "submitting"}
              score={score}
              t={t}
              lang={lang}
            />

            <ConfirmPasswordField
              value={confirmPassword}
              newValue={newPassword}
              shown={showConfirm}
              onToggle={onToggleConfirm}
              onChange={onConfirmPasswordChange}
              disabled={state === "submitting"}
              t={t}
              lang={lang}
            />
          </div>

          <PasswordRequirements password={newPassword} t={t} />

          <Button type="submit" className="glow-btn mt-6 w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background" disabled={state === "submitting"}>
            {state === "submitting" ? (
              <span className="flex items-center justify-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("جاري إعادة التعيين...", "Resetting...")}
              </span>
            ) : resetButtonLabel}
          </Button>
        </div>
      </form>
    </>
  );
}

// ── Success screen ──
function ResetSuccessScreen({ t, onSignIn }: { readonly t: TFn; readonly onSignIn: () => void }) {
  return (
    <div className="space-y-6">
      <div className="text-center">
        <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-2xl bg-emerald-500/10">
          <ShieldCheck className="h-10 w-10 text-emerald-500" />
        </div>
        <h1 className="mt-5 text-2xl font-bold text-foreground">
          {t("تم إعادة التعيين بنجاح!", "Password Reset!")}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-text-muted">
          {t("تم تغيير كلمة المرور بنجاح. يمكنك الآن تسجيل الدخول باستخدام كلمة المرور الجديدة.", "Your password has been changed successfully. You can now sign in with your new password.")}
        </p>
      </div>

      <div className="mx-auto flex w-fit items-center gap-2 rounded-full bg-emerald-500/10 border border-emerald-500/20 px-4 py-2">
        <CheckCircle2 className="h-4 w-4 text-emerald-500" />
        <span className="text-sm font-medium text-emerald-500">
          {t("تم تحديث كلمة المرور", "Password updated")}
        </span>
      </div>

      <div className="rounded-lg border border-dashed border-border bg-primary p-4">
        <div className="flex items-start gap-3">
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-accent-secondary" />
          <p className="text-xs leading-relaxed text-text-muted">
            {t("لأسباب أمنية، تم تسجيل خروج جميع الأجهزة الأخرى. ستحتاج لتسجيل الدخول مرة أخرى على كل جهاز.", "For security, all other devices have been signed out. You'll need to sign in again on each device.")}
          </p>
        </div>
      </div>

      <Button onClick={onSignIn} className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
        {t("تسجيل الدخول الآن", "Sign In Now")}
      </Button>
    </div>
  );
}

// ── Invalid/expired-link screen ──
function ResetInvalidScreen({ t, error }: { readonly t: TFn; readonly error: string }) {
  return (
    <>
      <Link to="/login" className="mb-6 inline-flex items-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
        <ArrowLeft className="h-3.5 w-3.5" />
        {t("العودة لتسجيل الدخول", "Back to login")}
      </Link>

      <div className="space-y-6">
        <div className="text-center">
          <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-2xl bg-destructive/10">
            <AlertTriangle className="h-10 w-10 text-destructive" />
          </div>
          <h1 className="mt-5 text-2xl font-bold text-foreground">
            {t("رابط غير صالح", "Invalid Link")}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-text-muted">
            {error || t("رابط إعادة تعيين كلمة المرور هذا غير صالح أو منتهي الصلاحية. يرجى طلب رابط جديد.", "This password reset link is invalid or has expired. Please request a new one.")}
          </p>
        </div>

        <div className="flex flex-col gap-3">
          <Link to="/forgot-password">
            <Button className="glow-btn w-full bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
              {t("طلب رابط جديد", "Request New Link")}
            </Button>
          </Link>
          <Link to="/login" className="flex items-center justify-center gap-2 text-sm text-text-muted transition-colors hover:text-accent-secondary">
            {t("العودة لتسجيل الدخول", "Back to login")}
          </Link>
        </div>
      </div>
    </>
  );
}

export default function ResetPassword() {
  const { lang } = useTranslation();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const t: TFn = (ar, en) => (lang === "ar" ? ar : en);

  const token = searchParams.get("token");
  const uid = searchParams.get("uid");
  const linkIsIncomplete = !token || uid;
  const invalidLinkMessage = t("رابط إعادة التعيين غير مكتمل. يرجى التأكد من نسخ الرابط كاملاً من البريد الإلكتروني.", "Invalid reset link. Please make sure you copied the full link from the email.");

  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState(linkIsIncomplete ? "" : invalidLinkMessage);
  const [state, setState] = useState<ResetState>(linkIsIncomplete ? "form" : "invalid");

  const resetMutation = trpc.auth.resetPassword.useMutation({
    onSuccess: (data) => {
      if (data.success) {
        setState("success");
        trackPlatform("password_reset_success");
        toast.success(data.message);
      }
    },
    onError: (err) => {
      trackPlatform("password_reset_error");
      setError(err.message);
      if (isInvalidLinkError(err)) {
        setState("invalid");
      } else {
        toast.error(err.message);
      }
    },
  });

  /** Field onChange that also clears a visible form error while typing. */
  const changePasswordField = (setValue: (value: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setValue(e.target.value);
    if (error) setError("");
  };

  const submitReset = () => {
    if (!token || !uid) { setState("invalid"); return; }
    setState("submitting");
    resetMutation.mutate({ userId: Number.parseInt(uid, 10), token, newPassword });
  };

  const handleSubmit = (e: SyntheticEvent) => {
    e.preventDefault();
    setError("");
    setState("form");

    const msg = validateResetForm(newPassword, confirmPassword, t);
    if (msg) {
      setError(msg); toast.error(msg); return;
    }
    submitReset();
  };

  const score = passwordStrength(newPassword);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-md">
        {(state === "form" || state === "submitting") && (
          <ResetFormScreen
            t={t}
            lang={lang}
            state={state}
            error={error}
            newPassword={newPassword}
            confirmPassword={confirmPassword}
            showPassword={showPassword}
            showConfirm={showConfirm}
            score={score}
            onNewPasswordChange={changePasswordField(setNewPassword)}
            onConfirmPasswordChange={changePasswordField(setConfirmPassword)}
            onToggleNewPassword={() => setShowPassword(!showPassword)}
            onToggleConfirm={() => setShowConfirm(!showConfirm)}
            onSubmit={handleSubmit}
          />
        )}

        {state === "success" && (
          <ResetSuccessScreen t={t} onSignIn={() => navigate("/login")} />
        )}

        {state === "invalid" && <ResetInvalidScreen t={t} error={error} />}
      </div>
    </div>
  );
}
