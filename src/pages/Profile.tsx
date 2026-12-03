import {
  AlertTriangle,
  Award,
  Calendar,
  Camera,
  CheckCircle2,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  Gift,
  GraduationCap,
  Loader2,
  Lock,
  Mail,
  MailCheck,
  MailWarning,
  Save,
  Send,
  Shield,
  User,
  Users,
  X,
  Zap,
} from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/hooks/useAuth";
import { useTranslation } from "@/hooks/useTranslation";
import { AvatarError, avatarErrorMessage, fileToAvatarDataUrl } from "@/lib/avatar";
import { isValidEmail } from "@/lib/validation";
import { trpc } from "@/providers/trpc";

type UiLang = "en" | "ar";

// Shape of auth.me output — local mirror so the extracted section components
// can be typed without leaking the whole useAuth return type through props.
interface ProfileUser {
  readonly id: number;
  readonly username: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly role: string;
  readonly emailVerifiedAt: Date | null;
  readonly createdAt: Date;
  readonly avatar: string | null;
}

interface EmailSelfTestResult {
  readonly ok: boolean;
  readonly configured: boolean;
  readonly fromEmail: string;
  readonly to: string | null;
  readonly needsDomainVerification: boolean;
  readonly reason: string | null;
}

interface ReferralCoupon {
  readonly code: string;
  readonly discountValue: string;
  readonly validUntil: Date | null;
  readonly isActive: boolean;
}

interface ReferralData {
  readonly referralCode: string;
  readonly invitedCount: number;
  readonly rewardCoupons: readonly ReferralCoupon[];
  readonly welcomeCoupon: ReferralCoupon | null;
}

export default function Profile() {
  const { user, isAuthenticated, isLoading, logout } = useAuth();
  const { t, lang } = useTranslation();
  const navigate = useNavigate();
  // ✅ ROOT FIX (profile email-flow review): toasts + auth.me invalidation
  // replace globalThis.location.reload() — the reload killed every success
  // toast instantly and flashed the whole page for a simple header refresh.
  const utils = trpc.useUtils();

  useEffect(() => {
    if (!isLoading && !isAuthenticated) navigate("/login"); // NOSONAR: S9383 — fire-and-forget by framework contract (void|Promise union)
  }, [isLoading, isAuthenticated, navigate]);

  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  // 6-digit confirmation code — typed from the verification email.
  const [verificationCode, setVerificationCode] = useState("");
  // ✅ ROOT FIX (profile email-flow review): a VERIFIED user who requests an
  // email change receives the code at the NEW address — but the code-entry box
  // only rendered for UNVERIFIED accounts, so the email link was the only
  // path. This local flag (session-scoped) arms the change-confirmation box
  // for verified users too, right after the change is requested.
  // Session-scoped flag, read lazily at mount — derived directly from
  // sessionStorage in the initializer instead of a setState-in-effect
  // (avoids the cascading render on first mount).
  const [emailChangePending, setEmailChangePending] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem("elbaz_email_change_pending") === "1";
    } catch { /* private mode */ }
    return false;
  });

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const updateProfileMutation = trpc.auth.updateProfile.useMutation({
    onSuccess: (data) => {
      // ✅ ROOT FIX (profile email-flow review): truthful branching. The old
      // handler toasted "Profile updated successfully" for EVERY response —
      // including the email-change branch (the address is NOT changed until
      // the new address confirms) and provider-failure responses that used to
      // hide the outage. The panel stays open on a send failure so the user
      // can retry without retyping.
      void utils.auth.me.invalidate();
      if (data.emailVerificationRequired) {
        if (data.success) {
          try { sessionStorage.setItem("elbaz_email_change_pending", "1"); } catch { /* private mode */ }
          setEmailChangePending(true);
          setIsEditing(false);
          toast.success(
            lang === "en"
              ? "Saved — we sent a confirmation code to your NEW email. Enter it below (or click the link in the email) to apply the change."
              : "تم الحفظ — أرسلنا رمز تأكيد إلى بريدك الجديد. أدخل الرمز بالأسفل (أو اضغط الرابط داخل الرسالة) لتثبيت التغيير.",
            { duration: 8000 },
          );
        } else {
          toast.error(
            lang === "en"
              ? "Your other changes were saved, but the confirmation email could NOT be sent. Try saving again."
              : "تم حفظ تعديلاتك، لكن تعذر إرسال بريد التأكيد للبريد الجديد. حاول الحفظ مرة أخرى.",
            { duration: 8000 },
          );
        }
        return;
      }
      setIsEditing(false);
      toast.success(lang === "en" ? "Profile updated successfully" : "تم تحديث الملف الشخصي بنجاح");
    },
    onError: (err) => toast.error(err.message),
  });

  // ─── AVATAR (owner request 2026-11-26) ───
  // Upload pipeline: pick → client-side square-crop + resize + JPEG encode
  // (src/lib/avatar.ts) → updateAvatar mutation → auth.me refresh. The photo
  // never leaves the browser unscaled, so the DB payload stays ~15-40KB.
  const [avatarProcessing, setAvatarProcessing] = useState(false);
  const avatarMutation = trpc.auth.updateAvatar.useMutation({
    onSuccess: (res) => {
      void utils.auth.me.invalidate();
      toast.success(avatarToastMessage(Boolean(res.avatar), lang));
    },
    onError: (err) => toast.error(err.message),
  });

  const handleAvatarPick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // allow re-picking the same file later
    if (!file) return;
    try {
      setAvatarProcessing(true);
      const dataUrl = await fileToAvatarDataUrl(file);
      avatarMutation.mutate({ avatar: dataUrl });
    } catch (err) {
      const code = err instanceof AvatarError ? err.code : "unknown";
      toast.error(avatarErrorMessage(code, lang));
    } finally {
      setAvatarProcessing(false);
    }
  };

  const handleAvatarRemove = () => avatarMutation.mutate({ avatar: null });

  const changePasswordMutation = trpc.auth.changePassword.useMutation({
    onSuccess: () => {
      toast.success(lang === "en" ? "Password changed successfully. Please login again." : "تم تغيير كلمة المرور بنجاح. يرجى تسجيل الدخول مرة أخرى.");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setShowChangePassword(false);
      setTimeout(() => logout(), 2000);
    },
    onError: (err) => toast.error(err.message),
  });

  const { data: myEnrollments } = trpc.course.enrollments.useQuery(undefined, { enabled: isAuthenticated });
  const { data: myCertificates } = trpc.certificate.myCertificates.useQuery(undefined, { enabled: isAuthenticated });

  // Referral program — one code per user, coupons for both sides.
  const { data: referral } = trpc.referral.myReferral.useQuery(undefined, { enabled: isAuthenticated });
  const referralUrl = buildReferralUrl(referral?.referralCode);
  const copyReferralLink = async () => {
    try {
      await navigator.clipboard.writeText(referralUrl);
      toast.success(lang === "ar" ? "اتنسخ رابط الدعوة 🎁" : "Invite link copied 🎁");
    } catch {
      toast.error(lang === "ar" ? "تعذر النسخ — انسخه يدوياً" : "Copy failed — copy manually");
    }
  };
  const copyCouponCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      toast.success(lang === "ar" ? "اتنسخ كود الخصم" : "Coupon code copied");
    } catch {
      toast.error(lang === "ar" ? "تعذر النسخ" : "Copy failed");
    }
  };

  const sendVerificationMutation = trpc.auth.sendVerificationEmail.useMutation({
    onSuccess: (data) => {
      // 🩺 TRUTHFUL FEEDBACK (2026-11-16: "the verification email never
      // arrives"): the endpoint returns success:false (NO throw) when the
      // provider refuses the send — showing that as a green success toast
      // HID the outage. Failure must be an error toast, and the 60s
      // cooldown must NOT start (retry has to stay possible).
      if (data.success) {
        toast.success(data.message || (lang === "en" ? "Verification email sent!" : "تم إرسال بريد التحقق!"));
        setCooldown(60);
      } else {
        toast.error(data.message || (lang === "en" ? "Could not send the verification email." : "تعذر إرسال بريد التحقق."));
      }
    },
    onError: (err) => toast.error(err.message),
  });

  // 🩺 ADMIN TOOL: live email-provider self-test — sends a real email to the
  // admin's own address and returns the raw provider verdict (key? from?
  // ok? exact reason?). Renders only for user.role === "admin".
  const [selfTestResult, setSelfTestResult] = useState<EmailSelfTestResult | null>(null);
  const sendEmailSelfTestMutation = trpc.auth.sendEmailSelfTest.useMutation({
    onSuccess: (data) => {
      setSelfTestResult(data);
      if (data.ok) {
        toast.success(lang === "en" ? "Self-test email sent — check your inbox." : "تم إرسال إيميل الاختبار — تحقق من بريدك.");
      } else {
        toast.error(lang === "en" ? "Email delivery FAILED — see the diagnosis below." : "فشل إرسال البريد — انظر التشخيص أدناه.");
      }
    },
    onError: (err) => toast.error(err.message),
  });

  const verifyCodeMutation = trpc.auth.verifyEmail.useMutation({
    onSuccess: (data) => {
      // ✅ ROOT FIX: no full reload (it killed the toast + flashed the page).
      // auth.me invalidation refreshes the verified badge in place, and the
      // toast now distinguishes a plain verification from an applied email
      // change (emailChanged — the pending address actually switched).
      try { sessionStorage.removeItem("elbaz_email_change_pending"); } catch { /* private mode */ }
      setEmailChangePending(false);
      setVerificationCode("");
      void utils.auth.me.invalidate();
      // ✅ ROOT-CURE (2026-11-26): verified ≠ approved. When the account still
      // awaits the admin approval gate, the toast must say so — never imply the
      // account is done while sign-in stays locked behind the approval.
      if (data.approvalPending) {
        toast.info(
          lang === "en"
            ? "Email verified — your account still awaits admin approval before you can sign in."
            : "تم تأكيد البريد الإلكتروني — حسابك لا يزال بانتظار موافقة الأدمن قبل تسجيل الدخول.",
        );
      } else if (data.emailChanged) {
        toast.success(lang === "en" ? "Your email address has been changed and verified!" : "تم تغيير بريدك الإلكتروني وتأكيده بنجاح!");
      } else {
        toast.success(data.message || (lang === "en" ? "Email verified!" : "تم تأكيد البريد الإلكتروني!"));
      }
    },
    onError: (err) => toast.error(err.message),
  });

  const handleVerifyCode = () => {
    if (!/^\d{6}$/.test(verificationCode.trim())) {
      toast.error(lang === "en" ? "The code must be 6 digits" : "الرمز يجب أن يكون 6 أرقام");
      return;
    }
    if (!user?.id) return;
    verifyCodeMutation.mutate({ userId: user.id, code: verificationCode.trim() });
  };

  const handleStartEdit = () => {
    setEditName(user?.name || "");
    setEditEmail(user?.email || "");
    setIsEditing(true);
  };

  const handleSaveProfile = () => {
    if (!editName.trim()) { toast.error(lang === "en" ? "Name is required" : "الاسم مطلوب"); return; }
    // ✅ ROOT FIX: clearing the email field used to be silently dropped by the
    // backend (email: undefined) with a success toast — tell the truth up front.
    if (!editEmail.trim() && user?.email) { toast.error(lang === "en" ? "The email cannot be removed — it can only be changed." : "لا يمكن حذف البريد الإلكتروني — يمكن تغييره فقط."); return; }
    if (editEmail.trim() && !isValidEmail(editEmail)) { toast.error(lang === "en" ? "Invalid email format" : "صيغة البريد الإلكتروني غير صحيحة"); return; }
    updateProfileMutation.mutate({ name: editName.trim(), email: editEmail.trim() || undefined });
  };

  const handleChangePassword = (e: SyntheticEvent) => {
    e.preventDefault();
    if (!currentPassword || !newPassword) { toast.error(lang === "en" ? "Please fill in all fields" : "يرجى ملء جميع الحقول"); return; }
    if (newPassword.length < 8) { toast.error(lang === "en" ? "New password must be at least 8 characters" : "كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل"); return; }
    if (newPassword !== confirmNewPassword) { toast.error(lang === "en" ? "Passwords do not match" : "كلمات المرور غير متطابقة"); return; }
    if (currentPassword === newPassword) { toast.error(lang === "en" ? "New password must be different from current password" : "كلمة المرور الجديدة يجب أن تختلف عن الحالية"); return; }
    changePasswordMutation.mutate({ currentPassword, newPassword });
  };

  if (isLoading) {
    return <ProfileLoadingScreen />;
  }

  if (!isAuthenticated || !user) return null;

  return (
    <div className="min-h-screen bg-background pt-[calc(6rem+env(safe-area-inset-top,0px))]">
      <div className="mx-auto max-w-4xl px-4 pb-20 lg:px-6">
        <ProfileTitleHeader t={t} lang={lang} />
        <ProfileIdentityCard
          user={user}
          lang={lang}
          t={t}
          avatarPending={avatarMutation.isPending || avatarProcessing}
          onFileSelected={handleAvatarPick}
          onRemoveAvatar={handleAvatarRemove}
          isEditing={isEditing}
          onStartEdit={handleStartEdit}
        />
        <EmailVerificationCard
          user={user}
          lang={lang}
          cooldown={cooldown}
          sendPending={sendVerificationMutation.isPending}
          onSendVerification={() => sendVerificationMutation.mutate()}
          emailChangePending={emailChangePending}
          verifyPending={verifyCodeMutation.isPending}
          verificationCode={verificationCode}
          onCodeChange={setVerificationCode}
          onVerifyCode={handleVerifyCode}
        />
        {user.role === "admin" && (
          <AdminSelfTestCard
            lang={lang}
            pending={sendEmailSelfTestMutation.isPending}
            onRun={() => sendEmailSelfTestMutation.mutate()}
            result={selfTestResult}
          />
        )}
        {isEditing && (
          <EditProfilePanel
            t={t}
            editName={editName}
            onNameChange={setEditName}
            editEmail={editEmail}
            onEmailChange={setEditEmail}
            savePending={updateProfileMutation.isPending}
            onSave={handleSaveProfile}
            onCancel={() => setIsEditing(false)}
          />
        )}
        <ProfileStatsGrid
          t={t}
          lang={lang}
          enrolledCount={myEnrollments?.length || 0}
          certificateCount={myCertificates?.length || 0}
          role={user.role}
        />
        {referral && (
          <ReferralCard
            referral={referral}
            lang={lang}
            referralUrl={referralUrl}
            onCopyLink={copyReferralLink}
            onCopyCoupon={copyCouponCode}
          />
        )}
        <SecurityCard
          t={t}
          lang={lang}
          showChangePassword={showChangePassword}
          onOpenChangePassword={() => setShowChangePassword(true)}
          currentPassword={currentPassword}
          onCurrentPasswordChange={setCurrentPassword}
          newPassword={newPassword}
          onNewPasswordChange={setNewPassword}
          confirmNewPassword={confirmNewPassword}
          onConfirmNewPasswordChange={setConfirmNewPassword}
          showCurrentPassword={showCurrentPassword}
          onToggleCurrentPassword={() => setShowCurrentPassword(!showCurrentPassword)}
          showNewPassword={showNewPassword}
          onToggleNewPassword={() => setShowNewPassword(!showNewPassword)}
          submitPending={changePasswordMutation.isPending}
          onSubmit={handleChangePassword}
          onCancel={() => {
            setShowChangePassword(false);
            setCurrentPassword("");
            setNewPassword("");
            setConfirmNewPassword("");
          }}
        />
        <ProfileQuickLinks
          t={t}
          lang={lang}
          onOpenDashboard={() => navigate("/dashboard")}
          onOpenSupport={() => navigate("/support")}
        />
      </div>
    </div>
  );
}

// ─── Sonar S3776/S3358 remediation: every page section below moved OUT of the
// Profile component body into module-scope components, and the bilingual label
// helpers replace each nested ternary. Handlers, state wiring, markup and copy
// are unchanged — Profile only composes the sections and passes state down.

function ProfileLoadingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <div className="h-10 w-10 animate-spin rounded-full border-4 border-border border-t-accent-secondary" />
    </div>
  );
}

function localeTag(lang: UiLang): string {
  return lang === "ar" ? "ar-EG" : "en-US";
}

function roleBadgeLabel(role: string, lang: UiLang): string {
  if (lang === "en") return role === "admin" ? "Administrator" : "Student";
  return role === "admin" ? "مدير" : "طالب";
}

function memberSinceLabel(createdAt: Date | null | undefined, lang: UiLang): string {
  if (!createdAt) return "—";
  return new Date(createdAt).toLocaleDateString(localeTag(lang), { year: "numeric", month: "long" });
}

function avatarToastMessage(hasAvatar: boolean, lang: UiLang): string {
  if (lang === "en") return hasAvatar ? "Profile photo updated" : "Profile photo removed";
  return hasAvatar ? "تم تحديث الصورة الشخصية" : "تمت إزالة الصورة الشخصية";
}

function buildReferralUrl(referralCode: string | undefined): string {
  if (!referralCode) return "";
  return `${globalThis.location.origin}/register?ref=${referralCode}`;
}

function referralInvitedLabel(invitedCount: number, lang: UiLang): string {
  if (lang === "ar") return `${invitedCount} ${invitedCount === 1 ? "صديق انضم" : "أصدقاء انضموا"}`;
  return `${invitedCount} ${invitedCount === 1 ? "friend joined" : "friends joined"}`;
}

function couponInactiveSuffix(isActive: boolean, lang: UiLang): string {
  if (isActive === false) return lang === "ar" ? " (منتهي)" : " (inactive)";
  return "";
}

function passwordVisibilityAriaLabel(visible: boolean, isNewPassword: boolean, lang: UiLang): string {
  const fieldEn = isNewPassword ? "new" : "current";
  const fieldAr = isNewPassword ? "الجديدة" : "الحالية";
  if (visible) return lang === "en" ? `Hide ${fieldEn} password` : `إخفاء كلمة المرور ${fieldAr}`;
  return lang === "en" ? `Show ${fieldEn} password` : `إظهار كلمة المرور ${fieldAr}`;
}

function strengthBarColor(strength: number, isActive: boolean): string {
  if (!isActive) return "bg-border";
  if (strength <= 1) return "bg-destructive";
  if (strength <= 2) return "bg-amber-500";
  if (strength <= 3) return "bg-accent-secondary";
  return "bg-emerald-500";
}

interface ProfileTitleHeaderProps {
  readonly t: (key: string) => string;
  readonly lang: UiLang;
}

function ProfileTitleHeader({ t, lang }: ProfileTitleHeaderProps) {
  return (
    <div className="mb-8">
      <h1 className="text-3xl font-bold text-foreground">{t("myProfile")}</h1>
      <p className="mt-1 text-sm text-text-muted">{lang === "en" ? "Manage your account settings and preferences" : "إدارة إعدادات حسابك وتفضيلاتك"}</p>
    </div>
  );
}

interface ProfileIdentityCardProps {
  readonly user: ProfileUser;
  readonly lang: UiLang;
  readonly t: (key: string) => string;
  readonly avatarPending: boolean;
  readonly onFileSelected: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly onRemoveAvatar: () => void;
  readonly isEditing: boolean;
  readonly onStartEdit: () => void;
}

function ProfileIdentityCard({ user, lang, t, avatarPending, onFileSelected, onRemoveAvatar, isEditing, onStartEdit }: ProfileIdentityCardProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const memberSince = memberSinceLabel(user.createdAt, lang);
  const roleLabel = roleBadgeLabel(user.role, lang);
  return (
    <div className="mb-6 rounded-xl border border-border bg-primary p-8">
      <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-start">
        {/* ✅ AVATAR (owner request 2026-11-26): the initials box becomes a
            real uploadable profile photo — the camera badge opens the file
            picker, the picked image is cropped/resized client-side
            (src/lib/avatar.ts) and persisted via auth.updateAvatar into
            users.avatar (data URL — the HF Space disk is ephemeral).
            Google OAuth pictures render through the same <img>. The name
            sits UNDER the photo, per the owner's layout requirement. */}
        <div className="flex shrink-0 flex-col items-center gap-2">
          <div className="relative">
            {user.avatar ? (
              <img
                src={user.avatar}
                alt={user.name || user.username || "avatar"}
                className="h-24 w-24 rounded-2xl object-cover shadow-[0_0_32px_rgba(6,182,212,0.3)]"
              />
            ) : (
              <div className="flex h-24 w-24 items-center justify-center rounded-2xl bg-gradient-to-br from-accent-secondary to-accent text-4xl font-bold text-background shadow-[0_0_32px_rgba(6,182,212,0.3)]">
                {(user.name || user.username || "U").charAt(0).toUpperCase()}
              </div>
            )}
            {/* Camera badge — bottom-LEFT corner: the admin shield owns
                bottom-right. Double duty: upload + replace. */}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={avatarPending}
              aria-label={lang === "ar" ? "تغيير الصورة الشخصية" : "Change profile photo"}
              title={lang === "ar" ? "تغيير الصورة الشخصية" : "Change profile photo"}
              className="absolute -bottom-1 -left-1 flex h-8 w-8 items-center justify-center rounded-full border-2 border-primary bg-accent-secondary text-background transition-transform hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {avatarPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Camera className="h-4 w-4" />
              )}
            </button>
            {user.role === "admin" && (
              <div className="absolute -bottom-1 -right-1 flex h-7 w-7 items-center justify-center rounded-full border-2 border-primary bg-amber-500">
                <Shield className="h-3.5 w-3.5 text-background" />
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={onFileSelected}
            />
          </div>
          {/* The name lives UNDER the photo (owner layout requirement). */}
          <h2 className="text-center text-lg font-bold leading-tight text-foreground">{user.name || user.username}</h2>
          {user.avatar && (
            <button
              type="button"
              onClick={onRemoveAvatar}
              disabled={avatarPending}
              className="text-[11px] text-text-muted transition-colors hover:text-red-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {lang === "ar" ? "إزالة الصورة" : "Remove photo"}
            </button>
          )}
        </div>

        <div className="flex-1 text-center sm:text-start">
          <p className="text-sm text-accent-secondary">@{user.username}</p>
          {user.email && (
            <p className="mt-1 flex items-center justify-center gap-1.5 text-sm text-text-muted sm:justify-start">
              <Mail className="h-3.5 w-3.5" />
              {user.email}
            </p>
          )}
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2 sm:justify-start">
            <span className="flex items-center gap-1 rounded-full bg-accent-secondary/10 px-3 py-1 text-xs font-medium text-accent-secondary">
              <User className="h-3 w-3" />
              {roleLabel}
            </span>
            <span className="flex items-center gap-1 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-500">
              <Calendar className="h-3 w-3" />
              {lang === "en" ? "Joined" : "انضم"} {memberSince}
            </span>
          </div>
        </div>

        {!isEditing && (
          <Button onClick={onStartEdit} className="gap-2 border border-border bg-transparent text-text-muted hover:border-accent-secondary hover:text-accent-secondary">
            <Edit3 className="h-4 w-4" />
            {t("editProfile")}
          </Button>
        )}
      </div>
    </div>
  );
}

interface EmailVerificationStatusProps {
  readonly user: ProfileUser;
  readonly lang: UiLang;
}

function EmailVerificationStatus({ user, lang }: EmailVerificationStatusProps) {
  return (
    <div className="flex items-start gap-3">
      {user.emailVerifiedAt ? (
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10">
          <MailCheck className="h-5 w-5 text-emerald-500" />
        </div>
      ) : (
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-500/10">
          <MailWarning className="h-5 w-5 text-amber-500" />
        </div>
      )}
      <div>
        <p className="text-sm font-medium text-foreground">{lang === "en" ? "Email Verification" : "التحقق من البريد الإلكتروني"}</p>
        {user.emailVerifiedAt ? (
          <>
            <p className="mt-0.5 text-xs text-emerald-500">{lang === "en" ? "Verified" : "موثق"}</p>
            <p className="mt-0.5 text-[11px] text-text-muted">{new Date(user.emailVerifiedAt).toLocaleDateString(localeTag(lang), { year: "numeric", month: "long", day: "numeric" })}</p>
          </>
        ) : (
          <p className="mt-0.5 text-xs text-amber-500">{lang === "en" ? "Your email is not verified yet" : "بريدك الإلكتروني غير موثق بعد"}</p>
        )}
      </div>
    </div>
  );
}

interface SendVerificationButtonProps {
  readonly lang: UiLang;
  readonly cooldown: number;
  readonly pending: boolean;
  readonly onSend: () => void;
}

function SendVerificationButton({ lang, cooldown, pending, onSend }: SendVerificationButtonProps) {
  const cooldownSendLabel = lang === "en" ? `Resend in ${cooldown}s` : `إعادة الإرسال بعد ${cooldown}ث`;
  const sendVerificationLabel = lang === "en" ? "Send Verification Email" : "أرسل بريد التأكيد";
  const verificationButtonLabel = cooldown > 0 ? cooldownSendLabel : sendVerificationLabel;
  const cooldownOrSendIcon = cooldown > 0 ? <span className="text-xs">{cooldown}s</span> : <Send className="h-4 w-4" />;
  const verificationButtonIcon = pending ? <div className="h-4 w-4 animate-spin rounded-full border-2 border-background border-t-transparent" /> : cooldownOrSendIcon;
  return (
    <Button onClick={onSend} disabled={pending || cooldown > 0} className="gap-2 shrink-0 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 text-background font-semibold">
      {verificationButtonIcon}
      {verificationButtonLabel}
    </Button>
  );
}

interface VerificationCodeEntryProps {
  readonly inputId: string;
  readonly buttonLabel: string;
  readonly verifyPending: boolean;
  readonly value: string;
  readonly onCodeChange: (code: string) => void;
  readonly onVerifyCode: () => void;
}

function VerificationCodeEntry({ inputId, buttonLabel, verifyPending, value, onCodeChange, onVerifyCode }: VerificationCodeEntryProps) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <Input
        id={inputId}
        name="code"
        inputMode="numeric"
        maxLength={6}
        value={value}
        onChange={(e) => onCodeChange(e.target.value.replace(/\D/g, ""))}
        placeholder="123456"
        dir="ltr"
        className="w-full bg-background text-center text-lg tracking-[0.4em] text-foreground placeholder:text-text-faint focus:border-accent-secondary focus:ring-accent-secondary sm:w-44"
        autoComplete="one-time-code"
        disabled={verifyPending}
      />
      <Button
        onClick={onVerifyCode}
        disabled={verifyPending || value.trim().length !== 6}
        variant="outline"
        className="shrink-0 gap-2 border-accent-secondary/40 text-accent-secondary hover:bg-accent-secondary/10"
      >
        {verifyPending ? (
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-accent-secondary border-t-transparent" />
        ) : (
          <MailCheck className="h-4 w-4" />
        )}
        {buttonLabel}
      </Button>
    </div>
  );
}

interface EmailVerificationCardProps {
  readonly user: ProfileUser;
  readonly lang: UiLang;
  readonly cooldown: number;
  readonly sendPending: boolean;
  readonly onSendVerification: () => void;
  readonly emailChangePending: boolean;
  readonly verifyPending: boolean;
  readonly verificationCode: string;
  readonly onCodeChange: (code: string) => void;
  readonly onVerifyCode: () => void;
}

function EmailVerificationCard(props: EmailVerificationCardProps) {
  const { user, lang, cooldown, sendPending, onSendVerification, emailChangePending, verifyPending, verificationCode, onCodeChange, onVerifyCode } = props;
  if (!user.email) return null;
  return (
    <div className="mb-6 rounded-xl border border-border bg-primary p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <EmailVerificationStatus user={user} lang={lang} />
        {!user.emailVerifiedAt && (
          <SendVerificationButton lang={lang} cooldown={cooldown} pending={sendPending} onSend={onSendVerification} />
        )}
      </div>

      {!user.emailVerifiedAt && (
        <div className="mt-4 border-t border-border pt-4">
          <p className="mb-2 text-xs text-text-muted">
            {lang === "en"
              ? "Enter the 6-digit code from the verification email to confirm instantly:"
              : "أدخل الرمز المكوّن من 6 أرقام من رسالة التأكيد للتأكيد فورًا:"}
          </p>
          <VerificationCodeEntry
            inputId="email-verification-code"
            buttonLabel={lang === "en" ? "Confirm code" : "تأكيد الرمز"}
            verifyPending={verifyPending}
            value={verificationCode}
            onCodeChange={onCodeChange}
            onVerifyCode={onVerifyCode}
          />
        </div>
      )}

      {/* ✅ ROOT FIX (profile email-flow review): email-change confirmation
          box for VERIFIED users. The change code is delivered to the NEW
          address; previously the only way to confirm was the email link —
          the in-page code box existed for unverified accounts only. */}
      {user.emailVerifiedAt && emailChangePending && (
        <div className="mt-4 border-t border-border pt-4" data-testid="email-change-confirm">
          <div className="mb-2 flex items-start gap-2 rounded-lg bg-amber-500/8 border border-amber-500/20 p-3">
            <MailWarning className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <p className="text-xs text-amber-500">
              {lang === "en"
                ? "Your email is NOT changed yet — we sent a confirmation code to your NEW address. Enter it here (or click the link in that email) to apply the change."
                : "بريدك لم يتغير بعد — أرسلنا رمز تأكيد إلى بريدك الجديد. أدخل الرمز هنا (أو اضغط الرابط داخل تلك الرسالة) لتثبيت التغيير."}
            </p>
          </div>
          <VerificationCodeEntry
            inputId="email-change-verification-code"
            buttonLabel={lang === "en" ? "Confirm new email" : "تأكيد البريد الجديد"}
            verifyPending={verifyPending}
            value={verificationCode}
            onCodeChange={onCodeChange}
            onVerifyCode={onVerifyCode}
          />
        </div>
      )}
    </div>
  );
}

interface AdminSelfTestCardProps {
  readonly lang: UiLang;
  readonly pending: boolean;
  readonly onRun: () => void;
  readonly result: EmailSelfTestResult | null;
}

function AdminSelfTestCard({ lang, pending, onRun, result }: AdminSelfTestCardProps) {
  return (
    <div className="mb-6 rounded-xl border border-accent-secondary/30 bg-primary p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm font-medium text-foreground">{lang === "en" ? "Email Delivery Self-Test (admin)" : "اختبار إرسال البريد (للمسؤول)"}</p>
          <p className="mt-0.5 text-xs text-text-muted">{lang === "en" ? "Sends a real test email to your own address and reports the provider verdict — answers 'why do emails never arrive'." : "يرسل إيميل اختبار حقيقي لعنوانك ويعرض نتيجة المزوّد بدقة — يجيب على سؤال «ليه الإيميلات مش بتوصل»."}</p>
        </div>
        <Button onClick={onRun} disabled={pending} className="gap-2 shrink-0 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 text-background font-semibold">
          {pending ? <div className="h-4 w-4 animate-spin rounded-full border-2 border-background border-t-transparent" /> : <Send className="h-4 w-4" />}
          {lang === "en" ? "Run self-test" : "تشغيل الاختبار"}
        </Button>
      </div>
      {result && <EmailSelfTestPanel lang={lang} result={result} />}
    </div>
  );
}

interface EmailSelfTestPanelProps {
  readonly lang: UiLang;
  readonly result: EmailSelfTestResult;
}

function EmailSelfTestPanel({ lang, result }: EmailSelfTestPanelProps) {
  return (
    <div className="mt-4 rounded-lg border border-border bg-background/40 p-4 text-xs text-text-muted" data-testid="email-selftest-result">
      <p><span className="font-semibold">{lang === "en" ? "API key configured" : "مفتاح المزوّد مضبوط"}:</span> {result.configured ? "yes" : "NO"}</p>
      <p><span className="font-semibold">{lang === "en" ? "From address" : "عنوان المُرسِل"}:</span> {result.fromEmail}</p>
      <p><span className="font-semibold">{lang === "en" ? "Sent to" : "أُرسل إلى"}:</span> {result.to ?? "—"}</p>
      <p><span className="font-semibold">{lang === "en" ? "Delivered" : "التسليم"}:</span> <span className={result.ok ? "text-emerald-500" : "text-red-400"}>{result.ok ? "OK" : "FAILED"}</span></p>
      {result.needsDomainVerification && (
        <p className="mt-2 text-amber-500">{lang === "en" ? "The sending domain is NOT verified in the provider account — verify it (DNS records) to deliver to anyone." : "نطاق الإرسال غير موثّق في حساب المزوّد — وثّقه (سجلات DNS) ليصل البريد للجميع."}</p>
      )}
      {result.reason && <p className="mt-2 break-words">{lang === "en" ? "Provider reason" : "سبب المزوّد"}: {result.reason}</p>}
    </div>
  );
}

interface EditProfilePanelProps {
  readonly t: (key: string) => string;
  readonly editName: string;
  readonly onNameChange: (name: string) => void;
  readonly editEmail: string;
  readonly onEmailChange: (email: string) => void;
  readonly savePending: boolean;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}

function EditProfilePanel({ t, editName, onNameChange, editEmail, onEmailChange, savePending, onSave, onCancel }: EditProfilePanelProps) {
  return (
    <div className="mb-6 rounded-xl border border-accent-secondary/30 bg-primary p-6">
      <h3 className="mb-4 flex items-center gap-2 text-lg font-semibold text-foreground">
        <Edit3 className="h-5 w-5 text-accent-secondary" />
        {t("editProfile")}
      </h3>
      <div className="space-y-4">
        <div>
          <Label className="text-sm text-text-muted">{t("name")}</Label>
          <Input value={editName} onChange={(e) => onNameChange(e.target.value)} placeholder={t("enterName")} className="mt-1 border-border bg-background text-foreground placeholder:text-text-faint focus:border-accent-secondary" />
        </div>
        <div>
          <Label className="text-sm text-text-muted">{t("email")}</Label>
          <Input type="email" value={editEmail} onChange={(e) => onEmailChange(e.target.value)} placeholder={t("enterEmail")} className="mt-1 border-border bg-background text-foreground placeholder:text-text-faint focus:border-accent-secondary" />
        </div>
        <div className="flex gap-3">
          <Button onClick={onSave} disabled={savePending} className="gap-2 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 text-background font-semibold">
            {savePending ? <div className="h-4 w-4 animate-spin rounded-full border-2 border-background border-t-transparent" /> : <Save className="h-4 w-4" />}
            {t("save")}
          </Button>
          <Button onClick={onCancel} variant="ghost" className="gap-2 text-text-muted hover:text-foreground">
            <X className="h-4 w-4" />
            {t("cancel")}
          </Button>
        </div>
      </div>
    </div>
  );
}

interface ProfileStatsGridProps {
  readonly t: (key: string) => string;
  readonly lang: UiLang;
  readonly enrolledCount: number;
  readonly certificateCount: number;
  readonly role: string;
}

function ProfileStatsGrid({ t, lang, enrolledCount, certificateCount, role }: ProfileStatsGridProps) {
  const roleLabel = roleBadgeLabel(role, lang);
  return (
    <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
      <div className="rounded-xl border border-border bg-primary p-5 text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-accent-secondary/10">
          <GraduationCap className="h-5 w-5 text-accent-secondary" />
        </div>
        <p className="text-2xl font-bold text-foreground">{enrolledCount}</p>
        <p className="mt-1 text-xs text-text-muted">{lang === "en" ? "Enrolled Courses" : "كورسات مسجل بها"}</p>
      </div>
      <div className="rounded-xl border border-border bg-primary p-5 text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/10">
          <Award className="h-5 w-5 text-emerald-500" />
        </div>
        <p className="text-2xl font-bold text-foreground">{certificateCount}</p>
        <p className="mt-1 text-xs text-text-muted">{t("myCertificates")}</p>
      </div>
      <div className="rounded-xl border border-border bg-primary p-5 text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-amber-500/10">
          <Zap className="h-5 w-5 text-amber-500" />
        </div>
        {/* ✅ i18n FIX (profile review): reuse the bilingual roleLabel — the
            card used to hardcode English "Admin"/"Student" in the Arabic UI. */}
        <p className="text-2xl font-bold text-foreground">{roleLabel}</p>
        <p className="mt-1 text-xs text-text-muted">{lang === "en" ? "Account Level" : "مستوى الحساب"}</p>
      </div>
    </div>
  );
}

interface ReferralCardProps {
  readonly referral: ReferralData;
  readonly lang: UiLang;
  readonly referralUrl: string;
  readonly onCopyLink: () => void;
  readonly onCopyCoupon: (code: string) => void;
}

function ReferralCard({ referral, lang, referralUrl, onCopyLink, onCopyCoupon }: ReferralCardProps) {
  // ─── Referral program — invite a friend, both win ───
  return (
    <div className="mb-6 rounded-xl border border-accent-secondary/30 bg-primary p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-lg font-semibold text-foreground">
          <Gift className="h-5 w-5 text-accent-secondary" />
          {lang === "ar" ? "ادعُ صديقاً — الاثنين يكسبون" : "Invite a friend — you both win"}
        </h3>
        <span className="flex items-center gap-1.5 rounded-full bg-accent-secondary/10 px-3 py-1 text-xs font-medium text-accent-secondary">
          <Users className="h-3 w-3" />
          {referralInvitedLabel(referral.invitedCount, lang)}
        </span>
      </div>
      <p className="mt-2 text-sm text-text-muted">
        {lang === "ar"
          ? "ابعت رابط الدعوة لزمايلك — صاحب الرابط يجيب خصم 10% لما يجي شخص جديد، وصديقك ياخد خصم ترحيبي 5%."
          : "Share your invite link — for every friend who joins you earn a 10% coupon and they get a 5% welcome coupon."}
      </p>

      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <Input
          readOnly
          value={referralUrl}
          onFocus={(e) => e.currentTarget.select()}
          className="flex-1 border-border bg-background font-mono text-xs text-foreground"
          aria-label={lang === "ar" ? "رابط الدعوة" : "Invite link"}
        />
        <Button onClick={onCopyLink} className="gap-2 shrink-0 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 font-semibold text-background">
          <Copy className="h-4 w-4" />
          {lang === "ar" ? "نسخ الرابط" : "Copy link"}
        </Button>
      </div>

      {(referral.rewardCoupons.length > 0 || referral.welcomeCoupon) && (
        <div className="mt-4 space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
            {lang === "ar" ? "كوبونات الخصم بتاعتك" : "Your discount coupons"}
          </p>
          {referral.rewardCoupons.map((coupon) => (
            <button
              key={coupon.code}
              onClick={() => onCopyCoupon(coupon.code)}
              className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2.5 text-start transition-colors hover:bg-emerald-500/10"
            >
              <span className="font-mono text-sm font-bold text-emerald-500">{coupon.code}</span>
              <span className="text-xs text-text-muted">
                {lang === "ar" ? `خصم ${Number(coupon.discountValue)}% — مكافأة دعوة` : `${Number(coupon.discountValue)}% off — referral reward`}
                {couponInactiveSuffix(coupon.isActive, lang)}
              </span>
            </button>
          ))}
          {referral.welcomeCoupon && (
            <button
              onClick={() => onCopyCoupon(referral.welcomeCoupon!.code)}
              className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-start transition-colors hover:bg-amber-500/10"
            >
              <span className="font-mono text-sm font-bold text-amber-500">{referral.welcomeCoupon.code}</span>
              <span className="text-xs text-text-muted">
                {lang === "ar" ? `خصم ${Number(referral.welcomeCoupon.discountValue)}% — الترحيبي بتاعك` : `${Number(referral.welcomeCoupon.discountValue)}% off — your welcome coupon`}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface PasswordSecurityInfoProps {
  readonly lang: UiLang;
}

function PasswordSecurityInfo({ lang }: PasswordSecurityInfoProps) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 rounded-lg bg-background p-4">
        <CheckCircle2 className="h-5 w-5 text-emerald-500" />
        <div>
          <p className="text-sm font-medium text-foreground">{lang === "en" ? "Password Protection" : "حماية كلمة المرور"}</p>
          <p className="text-xs text-text-muted">{lang === "en" ? "Your account is secured with an encrypted password (bcrypt)" : "حسابك محمي بكلمة مرور مشفرة (bcrypt)"}</p>
        </div>
      </div>
      <div className="flex items-center gap-3 rounded-lg bg-background p-4">
        <CheckCircle2 className="h-5 w-5 text-emerald-500" />
        <div>
          <p className="text-sm font-medium text-foreground">{lang === "en" ? "JWT Authentication" : "مصادقة JWT"}</p>
          <p className="text-xs text-text-muted">{lang === "en" ? "Secure token-based authentication with automatic expiration" : "مصادقة آمنة بالرمز مع انتهاء صلاحية تلقائي"}</p>
        </div>
      </div>
    </div>
  );
}

interface PasswordVisibilityToggleProps {
  readonly visible: boolean;
  readonly isNewPassword: boolean;
  readonly lang: UiLang;
  readonly onToggle: () => void;
}

function PasswordVisibilityToggle({ visible, isNewPassword, lang, onToggle }: PasswordVisibilityToggleProps) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="absolute end-3 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-secondary"
      aria-label={passwordVisibilityAriaLabel(visible, isNewPassword, lang)}
    >
      {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
    </button>
  );
}

interface ChangePasswordFormProps {
  readonly t: (key: string) => string;
  readonly lang: UiLang;
  readonly currentPassword: string;
  readonly onCurrentPasswordChange: (value: string) => void;
  readonly newPassword: string;
  readonly onNewPasswordChange: (value: string) => void;
  readonly confirmNewPassword: string;
  readonly onConfirmNewPasswordChange: (value: string) => void;
  readonly showCurrentPassword: boolean;
  readonly onToggleCurrentPassword: () => void;
  readonly showNewPassword: boolean;
  readonly onToggleNewPassword: () => void;
  readonly submitPending: boolean;
  readonly onSubmit: (event: SyntheticEvent) => void;
  readonly onCancel: () => void;
}

function ChangePasswordForm(props: ChangePasswordFormProps) {
  const {
    t, lang,
    currentPassword, onCurrentPasswordChange,
    newPassword, onNewPasswordChange,
    confirmNewPassword, onConfirmNewPasswordChange,
    showCurrentPassword, onToggleCurrentPassword,
    showNewPassword, onToggleNewPassword,
    submitPending, onSubmit, onCancel,
  } = props;
  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div>
        <Label className="text-sm text-text-muted">{lang === "en" ? "Current Password" : "كلمة المرور الحالية"}</Label>
        <div className="relative mt-1">
          <Input type={showCurrentPassword ? "text" : "password"} value={currentPassword} onChange={(e) => onCurrentPasswordChange(e.target.value)} placeholder={lang === "en" ? "Enter current password" : "أدخل كلمة المرور الحالية"} className="border-border bg-background pe-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary" />
          <PasswordVisibilityToggle visible={showCurrentPassword} isNewPassword={false} lang={lang} onToggle={onToggleCurrentPassword} />
        </div>
      </div>
      <div>
        <Label className="text-sm text-text-muted">{lang === "en" ? "New Password" : "كلمة المرور الجديدة"}</Label>
        <div className="relative mt-1">
          <Input type={showNewPassword ? "text" : "password"} value={newPassword} onChange={(e) => onNewPasswordChange(e.target.value)} placeholder={lang === "en" ? "Enter new password (min 8 chars)" : "أدخل كلمة المرور الجديدة (8 أحرف على الأقل)"} className="border-border bg-background pe-10 text-foreground placeholder:text-text-faint focus:border-accent-secondary" />
          <PasswordVisibilityToggle visible={showNewPassword} isNewPassword={true} lang={lang} onToggle={onToggleNewPassword} />
        </div>
        {newPassword.length > 0 && (
          <div className="mt-2">
            <div className="flex gap-1">
              {[1, 2, 3, 4].map((level) => {
                const strength = getNewPasswordStrength(newPassword);
                const isActive = level <= strength;
                const barColor = strengthBarColor(strength, isActive);
                return <div key={level} className={`h-1 flex-1 rounded-full transition-all ${barColor}`} />;
              })}
            </div>
            <p className="mt-1 text-[11px] text-text-muted">{getNewPasswordStrengthLabel(newPassword, lang)}</p>
          </div>
        )}
      </div>
      <div>
        <Label className="text-sm text-text-muted">{lang === "en" ? "Confirm New Password" : "تأكيد كلمة المرور الجديدة"}</Label>
        <Input type="password" value={confirmNewPassword} onChange={(e) => onConfirmNewPasswordChange(e.target.value)} placeholder={lang === "en" ? "Confirm new password" : "أكد كلمة المرور الجديدة"} className="mt-1 border-border bg-background text-foreground placeholder:text-text-faint focus:border-accent-secondary" />
        {confirmNewPassword && newPassword !== confirmNewPassword && <p className="mt-1 text-xs text-destructive">{lang === "en" ? "Passwords do not match" : "كلمات المرور غير متطابقة"}</p>}
      </div>

      <div className="flex items-start gap-2 rounded-lg bg-amber-500/8 border border-amber-500/20 p-3">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
        <p className="text-xs text-amber-500">{lang === "en" ? "After changing your password, you will be logged out and need to sign in again." : "بعد تغيير كلمة المرور، سيتم تسجيل خروجك وستحتاج لتسجيل الدخول مرة أخرى."}</p>
      </div>

      <div className="flex gap-3">
        <Button type="submit" disabled={submitPending} className="gap-2 bg-gradient-to-r from-accent-secondary to-accent-secondary/80 text-background font-semibold">
          {submitPending ? <div className="h-4 w-4 animate-spin rounded-full border-2 border-background border-t-transparent" /> : <Save className="h-4 w-4" />}
          {t("changePassword")}
        </Button>
        <Button type="button" onClick={onCancel} variant="ghost" className="gap-2 text-text-muted hover:text-foreground">
          <X className="h-4 w-4" />
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}

interface SecurityCardProps {
  readonly t: (key: string) => string;
  readonly lang: UiLang;
  readonly showChangePassword: boolean;
  readonly onOpenChangePassword: () => void;
  readonly currentPassword: string;
  readonly onCurrentPasswordChange: (value: string) => void;
  readonly newPassword: string;
  readonly onNewPasswordChange: (value: string) => void;
  readonly confirmNewPassword: string;
  readonly onConfirmNewPasswordChange: (value: string) => void;
  readonly showCurrentPassword: boolean;
  readonly onToggleCurrentPassword: () => void;
  readonly showNewPassword: boolean;
  readonly onToggleNewPassword: () => void;
  readonly submitPending: boolean;
  readonly onSubmit: (event: SyntheticEvent) => void;
  readonly onCancel: () => void;
}

function SecurityCard(props: SecurityCardProps) {
  const { t, lang, showChangePassword, onOpenChangePassword } = props;
  return (
    <div className="mb-6 rounded-xl border border-border bg-primary p-6">
      <div className="flex items-center justify-between mb-4">
        <h3 className="flex items-center gap-2 text-lg font-semibold text-foreground">
          <Lock className="h-5 w-5 text-accent-secondary" />
          {t("securitySettings")}
        </h3>
        {!showChangePassword && (
          <Button onClick={onOpenChangePassword} variant="outline" size="sm" className="gap-2 border-border text-text-muted hover:border-accent-secondary hover:text-accent-secondary">
            <Lock className="h-3.5 w-3.5" />
            {t("changePassword")}
          </Button>
        )}
      </div>

      {!showChangePassword && <PasswordSecurityInfo lang={lang} />}

      {showChangePassword && (
        <ChangePasswordForm
          t={t}
          lang={lang}
          currentPassword={props.currentPassword}
          onCurrentPasswordChange={props.onCurrentPasswordChange}
          newPassword={props.newPassword}
          onNewPasswordChange={props.onNewPasswordChange}
          confirmNewPassword={props.confirmNewPassword}
          onConfirmNewPasswordChange={props.onConfirmNewPasswordChange}
          showCurrentPassword={props.showCurrentPassword}
          onToggleCurrentPassword={props.onToggleCurrentPassword}
          showNewPassword={props.showNewPassword}
          onToggleNewPassword={props.onToggleNewPassword}
          submitPending={props.submitPending}
          onSubmit={props.onSubmit}
          onCancel={props.onCancel}
        />
      )}
    </div>
  );
}

interface ProfileQuickLinksProps {
  readonly t: (key: string) => string;
  readonly lang: UiLang;
  readonly onOpenDashboard: () => void;
  readonly onOpenSupport: () => void;
}

function ProfileQuickLinks({ t, lang, onOpenDashboard, onOpenSupport }: ProfileQuickLinksProps) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <button onClick={onOpenDashboard} className="flex items-center gap-3 rounded-xl border border-border bg-primary p-5 text-start transition-all hover:border-accent-secondary hover:shadow-[0_8px_24px_rgba(6,182,212,0.08)]">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent-secondary/10">
          <GraduationCap className="h-5 w-5 text-accent-secondary" />
        </div>
        <div>
          <p className="font-medium text-foreground">{t("myDashboard")}</p>
          <p className="text-xs text-text-muted">{lang === "en" ? "View your courses and progress" : "عرض كورساتك وتقدمك"}</p>
        </div>
      </button>
      <button onClick={onOpenSupport} className="flex items-center gap-3 rounded-xl border border-border bg-primary p-5 text-start transition-all hover:border-accent-secondary hover:shadow-[0_8px_24px_rgba(6,182,212,0.08)]">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent-secondary/10">
          <Zap className="h-5 w-5 text-accent-secondary" />
        </div>
        <div>
          <p className="font-medium text-foreground">{t("support")}</p>
          <p className="text-xs text-text-muted">{lang === "en" ? "Get help with your account" : "احصل على مساعدة بخصوص حسابك"}</p>
        </div>
      </button>
    </div>
  );
}

function getNewPasswordStrength(password: string): number {
  let score = 0;
  if (password.length >= 8) score++;
  if (password.length >= 12) score++;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score++;
  if (/\d/.test(password)) score++;
  if (/[^A-Za-z0-9]/.test(password)) score++;
  return Math.min(score, 4);
}

function getNewPasswordStrengthLabel(password: string, lang: "en" | "ar"): string {
  const strength = getNewPasswordStrength(password);
  if (strength <= 1) return lang === "en" ? "Weak" : "ضعيفة";
  if (strength <= 2) return lang === "en" ? "Fair" : "مقبولة";
  if (strength <= 3) return lang === "en" ? "Good" : "جيدة";
  return lang === "en" ? "Strong" : "قوية";
}
