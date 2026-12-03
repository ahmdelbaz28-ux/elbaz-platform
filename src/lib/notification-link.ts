/**
 * Notification deep-link engine (owner directive, 2026-12-01).
 *
 * Contract: EVERY notification that asks for a user action must open the
 * screen that action happens on — one tap (mark-read + navigate), zero
 * hunting. This module is the single source of truth for:
 *
 *   1. URL SAFETY      — only site paths ("/courses/x") or http(s) absolute
 *                        URLs may ever become a click target (mirrors the
 *                        audit run-1/run-3 scheme policy in NotificationCenter).
 *   2. URL NORMALIZATION — legacy admin deep links ("/admin?tab=users")
 *                        predate the path-based tab routing (/admin/:tabId);
 *                        cached events + localStorage bell history still
 *                        carry them. normalizeNotificationUrl rewrites them
 *                        so an old record still lands on the right tab.
 *   3. TARGET RESOLUTION — a poll event's click target is event.url, falling
 *                        back to data.url (pushNotificationEvent contract),
 *                        with structured-payload fallbacks so the ONE
 *                        actionable notification class (join requests) can
 *                        never render without a working link, even if a
 *                        server deploy is behind the client.
 */

/** Scheme policy: relative paths + http(s) only — never javascript:/data:.
 *  ✅ SECURITY FIX (cfskill audit run-3, U7-02): protocol-relative URLs
 *  ("//evil.example") are rejected too — url.startsWith("/") alone let them
 *  through and the browser resolves them to a foreign origin, turning an
 *  injected notification record into an off-site redirect. Mirrors
 *  Login.safeRedirectTarget. */
export function isSafeNotificationUrl(url: string): boolean {
  return (url.startsWith("/") && !url.startsWith("//")) || /^https?:\/\//i.test(url);
}

/**
 * /admin?tab=<id>[/query][#hash] → /admin/<id>[query][#hash].
 * Captures tab id, any remaining query pairs, and an optional hash.
 */
const LEGACY_ADMIN_TAB_RE = /^\/admin\?(?:[^#]*&)?tab=([a-z0-9-]+)(?:&([^#]*))?(#.*)?$/i;

/**
 * Rewrite a legacy notification URL into the current routing scheme.
 * - Unsafe schemes → null (caller treats it as "no link").
 * - "/admin?tab=users"           → "/admin/users"
 * - "/admin?tab=users&x=1#frag"  → "/admin/users?x=1#frag"
 * - Modern URLs pass through untouched.
 */
export function normalizeNotificationUrl(url: string): string | null {
  if (!isSafeNotificationUrl(url)) return null;
  // ✅ S6594 (Sonar): RegExp.exec instead of String.match — same result,
  // without the nullish-array union noise.
  const match = LEGACY_ADMIN_TAB_RE.exec(url);
  if (!match) return url;
  const [, tab, rest, hash] = match;
  const query = rest ? `?${rest}` : "";
  return `/admin/${tab}${query}${hash ?? ""}`;
}

/** Structured payloads the approval fan-out embeds in event.data. */
interface ApprovalRequestPayload {
  approvalRequest?: unknown;
}
interface ApprovalAcceptedPayload {
  approvalAccepted?: unknown;
}

export interface ResolvedEventTarget {
  /** Always-normalized click-through URL (null = no safe destination). */
  url: string | null;
  /** Join request awaiting an admin decision (approve/reject screen). */
  approvalRequest: boolean;
  /** Account-approved greeting (user's dashboard is the landing place). */
  approvalAccepted: boolean;
}

/** Where a join request MUST land, even without a server-supplied url. */
export const APPROVAL_QUEUE_URL = "/admin/users?approvals=1";
/** Where an approved user MUST land (they are already signed in). */
export const APPROVED_LANDING_URL = "/dashboard";

/**
 * Resolve the click target of a polled notification event.
 * Order: server url → data.url → structured-payload fallback → null.
 * The result is ALWAYS normalized (legacy ?tab= links rewritten) and safe.
 */
export function resolveNotificationTarget(event: {
  url?: string | null;
  data?: unknown;
}): ResolvedEventTarget {
  const data = (event.data ?? null) as (ApprovalRequestPayload & ApprovalAcceptedPayload) | null;
  const approvalRequest = typeof data?.approvalRequest === "object" && data?.approvalRequest !== null;
  const approvalAccepted = typeof data?.approvalAccepted === "object" && data?.approvalAccepted !== null;

  const rawUrl = event.url ?? (data && typeof (data as { url?: unknown }).url === "string" ? ((data as { url: string }).url) : null);
  const normalized = rawUrl ? normalizeNotificationUrl(rawUrl) : null;

  let url = normalized;
  if (!url && approvalRequest) url = APPROVAL_QUEUE_URL;
  if (!url && approvalAccepted) url = APPROVED_LANDING_URL;
  if (approvalRequest && url && !url.startsWith("/admin/users")) url = APPROVAL_QUEUE_URL;
  if (approvalAccepted && url === "/login") url = APPROVED_LANDING_URL;

  return { url, approvalRequest, approvalAccepted };
}
