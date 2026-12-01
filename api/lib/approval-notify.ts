/**
 * USER APPROVAL NOTIFICATION — the acceptance notice (owner directive,
 * 2026-12-01: "اما المستخدم يتم قبوله لازم يتبعت له اشعار بالطريقة المناسبة
 * انه تم قبول دعوته للدخول للمنصة بطريقة احترافية").
 *
 * Channels, chosen by usefulness AT DECISION TIME:
 *   1. EMAIL — a pending account cannot hold a session, so the applicant is
 *      OFFLINE when the decision lands; email is the only channel that
 *      actually reaches them. The dedicated template (email-templates.ts,
 *      buildAccountApprovedEmail) carries a professional verdict banner +
 *      one call to action (sign in), in the applicant's own language. The
 *      send rides the email_delivery_log ledger under the delivery class
 *      "approval-accepted" so the dashboard can show its outcome like every
 *      other email flow.
 *   2. IN-APP stream — pushNotificationEvent into the user's own
 *      notification stream (24h TTL, per-user key): the first thing they see
 *      right after they sign in, wherever they enter the platform.
 *
 * BEST-EFFORT by contract (mirrors notifyAdminsOfRegistration): a failed
 * notification must NEVER fail the approval decision itself — every error is
 * logged and swallowed, and the email gets ONE retry for transient provider
 * failures only (unreachable / 5xx), because a config failure would fail
 * identically again.
 */

import { pushNotificationEvent } from "../notification-poll-router.js";
import { sendEmailWithDiagnostics } from "./email.js";
import { buildAccountApprovedEmail, resolveEmailLang } from "./email-templates.js";
import { env } from "./env.js";
import { logger, maskEmail } from "./logger.js";

/** Ledger bucket for the acceptance email — visible in the admin dashboard delivery strip. */
export const APPROVAL_ACCEPTED_DELIVERY_CLASS = "approval-accepted";

export interface ApprovalNoticeOutcome {
  emailAttempted: boolean;
  /** true/false when attempted; null when skipped (account has no email address). */
  emailOk: boolean | null;
  emailReason: string | null;
  /** True when the in-app stream push did not throw (the push itself is best-effort inside). */
  inAppPushed: boolean;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Same transient contract as approval.ts's admin alert retry — config/4xx failures would repeat identically, so only network/5xx get ONE retry. */
function isTransientEmailFailure(result: { ok: boolean; reason?: string }): boolean {
  if (result.ok) return false;
  const r = result.reason || "";
  return r.startsWith("Resend unreachable:") || /error 5\d\d/.test(r);
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** Where the acceptance email (and the in-app notification) send the approved user. */
export function approvalAcceptedLoginUrl(): string {
  return `${stripTrailingSlashes(env.FRONTEND_URL)}/login`;
}

/**
 * Notify ONE approved user that their invitation was accepted. Explicit
 * fields (not a DB re-read) — the caller (decideApproval) already holds the
 * row, so an approval costs zero extra SELECTs. Never throws.
 */
export async function notifyUserOfApproval(params: {
  userId: number;
  username: string;
  name: string | null;
  email: string | null;
  preferredLanguage?: string | null;
  /** Defaults to FRONTEND_URL + /login. */
  loginUrl?: string;
}): Promise<ApprovalNoticeOutcome> {
  const { userId, username, name, email, preferredLanguage } = params;
  const loginUrl = params.loginUrl ?? approvalAcceptedLoginUrl();
  const lang = resolveEmailLang(preferredLanguage);
  const outcome: ApprovalNoticeOutcome = {
    emailAttempted: false,
    emailOk: null,
    emailReason: null,
    inAppPushed: false,
  };

  // ── 1. Acceptance EMAIL first (one transient retry) — the channel that
  // reaches the offline approved user. ──
  if (email) {
    outcome.emailAttempted = true;
    try {
      const doc = buildAccountApprovedEmail({ name, username, loginUrl, lang });
      const send = () =>
        sendEmailWithDiagnostics({
          to: email,
          subject: doc.subject,
          html: doc.html,
          text: doc.text,
          deliveryClass: APPROVAL_ACCEPTED_DELIVERY_CLASS,
        });
      let result = await send();
      if (!result.ok && isTransientEmailFailure(result)) {
        await new Promise((r) => setTimeout(r, 3000));
        result = await send();
      }
      outcome.emailOk = result.ok;
      outcome.emailReason = result.ok ? null : (result.reason || "سبب غير معروف من مزوّد البريد");
      if (result.ok) {
        logger.info("[Approval] acceptance email sent to the approved user", { userId, to: maskEmail(email) });
      } else {
        logger.warn("[Approval] acceptance email failed (best-effort)", { userId, reason: outcome.emailReason });
      }
    } catch (err) {
      outcome.emailReason = errorText(err);
      logger.warn("[Approval] acceptance email threw (best-effort)", { userId, error: outcome.emailReason });
    }
  } else {
    logger.info("[Approval] approved account has no email — acceptance email skipped", { userId });
  }

  // ── 2. In-app stream — greets them inside the platform the moment they
  // sign in (per-user key, 24h TTL, consumed by the poller bridge toast). ──
  try {
    const displayName = name || username;
    const isEn = lang === "en";
    const title = isEn ? "Your join request was approved" : "تم قبول انضمامك إلى المنصة";
    const message = isEn
      ? `Welcome, ${displayName} — your invitation to join the platform has been officially approved. Your account is active; sign in and start learning.`
      : `مرحبًا ${displayName} — تم قبول طلب انضمامك رسميًا إلى منصة أحمد الباز. حسابك مفعّل الآن؛ سجّل الدخول وابدأ رحلتك.`;
    await pushNotificationEvent("system", title, message, userId, {
      // ✅ DEEP-LINK FIX (owner report 2026-12-01): the approved user reads
      // this notification WHILE signed in — /login sent them to the auth
      // screen they just left. The dashboard is their actual landing place.
      url: "/dashboard",
      approvalAccepted: { username },
    });
    outcome.inAppPushed = true;
  } catch (err) {
    logger.warn("[Approval] in-app acceptance notification failed (best-effort)", {
      userId,
      error: errorText(err),
    });
  }

  return outcome;
}
