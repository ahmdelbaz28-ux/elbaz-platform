/**
 * RESEND KEY SCOPE — recognise Resend's "sending-only key" answer.
 *
 * Resend keys carry a permission: full access or sending access only. The
 * health probes call a MANAGEMENT endpoint (GET /domains — the verified-domain
 * count is the real sending-readiness signal), which a sending-only key may
 * not use. Resend then answers:
 *
 *   401 {"name":"restricted_api_key","message":"This API key is restricted to only send emails"}
 *
 * That answer proves the key is VALID — only its scope is narrower. The site
 * needs exactly that scope (POST /emails in api/lib/email.ts). A bad key is
 * answered differently (live-verified 2026-12-31 with a fake key: HTTP 400
 * "API key is invalid"), so this match can never hide a revoked key.
 *
 * Without this distinction the key was reported "invalid or revoked" on every
 * health probe — the scheduled Provider probe run has been RED daily since
 * 2026-12-28 for a key that sends mail fine.
 */

const SENDING_ONLY_MARK = "restricted to only send emails";

/** True when `status`/`message` is Resend's scope answer for a valid sending-only key. */
export function isResendSendingOnlyKey(status: number, message: string | undefined | null): boolean {
  return status === 401 && typeof message === "string" && message.toLowerCase().includes(SENDING_ONLY_MARK);
}

/** Detail text shared by both probes (the /health check and /health/providers). */
export const RESEND_SENDING_ONLY_DETAIL = "Resend sending-only key (list-domains needs full access — verified-domain count unavailable)";

/** Shorter detail for the provider table (one table cell). */
export const RESEND_SENDING_ONLY_PROBE_DETAIL = "sending-only key (scope answer proves auth)";
