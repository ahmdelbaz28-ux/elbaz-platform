/**
 * Pure helpers for the manual (offline) payment flow — shared by
 * payment-router.ts (createManual) and admin-payments.ts (approve/reject).
 *
 * Kept intentionally free of DB imports so the guards and mappings are
 * unit-testable without mocking the database.
 */

import { TRPCError } from "@trpc/server";

export interface ManualPaymentDetails {
  enabled: boolean;
  vodafoneCashNumber: string;
  instapayHandle: string;
  bankTransferDetails: string;
  notesAr: string;
  notesEn: string;
  // Paymob online-gateway settings (admin-editable, no redeploy needed).
  // Not secrets: the Public Key is designed to be client-safe and integration
  // IDs are account-scoped references. The Secret Key stays env-only.
  paymobPublicKey: string;
  paymobIntegrationCard: string;
  paymobIntegrationWallet: string;
  paymobWalletIframe: string;
}

export type ManualPaymentMethod = "vodafone_cash" | "instapay" | "bank_transfer";

export const MANUAL_PAYMENT_METHODS: readonly ManualPaymentMethod[] = [
  "vodafone_cash",
  "instapay",
  "bank_transfer",
] as const;

/** siteSettings section that stores the manual payment details (admin-editable). */
export const PAYMENT_SETTINGS_SECTION = "payments";

/**
 * Map raw siteSettings rows (section "payments") to structured manual details.
 * enabled=true only when at least one transfer channel has a value, so the
 * frontend never shows a "send money nowhere" screen.
 */
export function mapManualDetailsFromSettings(
  rows: Array<{ key: string; value: string }>,
): ManualPaymentDetails {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const details: ManualPaymentDetails = {
    enabled: false,
    vodafoneCashNumber: map.get("vodafone_cash_number")?.trim() ?? "",
    instapayHandle: map.get("instapay_handle")?.trim() ?? "",
    bankTransferDetails: map.get("bank_transfer_details")?.trim() ?? "",
    notesAr: map.get("notes_ar")?.trim() ?? "",
    notesEn: map.get("notes_en")?.trim() ?? "",
    paymobPublicKey: map.get("paymob_public_key")?.trim() ?? "",
    paymobIntegrationCard: map.get("paymob_integration_card")?.trim() ?? "",
    paymobIntegrationWallet: map.get("paymob_integration_wallet")?.trim() ?? "",
    paymobWalletIframe: map.get("paymob_wallet_iframe")?.trim() ?? "",
  };
  details.enabled =
    details.vodafoneCashNumber !== "" ||
    details.instapayHandle !== "" ||
    details.bankTransferDetails !== "";
  return details;
}

/**
 * Resolve the transfer target for a manual method.
 * Returns null when manual payment is disabled or the specific channel has
 * no configured value (server-side guard against paying into the void).
 */
export function resolveManualChannel(
  details: ManualPaymentDetails,
  method: ManualPaymentMethod,
): string | null {
  if (!details.enabled) return null;
  const instapayOrBank = method === "instapay" ? details.instapayHandle : details.bankTransferDetails;
  const value = method === "vodafone_cash" ? details.vodafoneCashNumber : instapayOrBank;
  return value !== "" ? value : null;
}

export type ManualPaymentAction = "approve" | "reject";
export type ManualPaymentGuardResult =
  | { ok: true; alreadyProcessed: boolean }
  | { ok: false; error: "NOT_MANUAL" | "INVALID_STATUS"; status: string };

/**
 * Methods that reach the Paymob electronic gateway (intention / legacy
 * checkout APIs). Manual transfer methods NEVER belong here — they complete
 * outside the platform and are settled by admin approval, not the gateway.
 */
export const PAYMOB_INTENT_METHODS: ReadonlySet<string> = new Set([
  "visa",
  "wallet",
  "paypal",
  "kiosk",
  "cash_collection",
]);

/**
 * Production test-key guard for PAID electronic intents — fails closed when
 * a `…_sk_test_…` secret key is configured in production.
 *
 * ✅ ROOT FIX (2026-12-04, free-enroll-blocked-by-paymob-guard): this check
 * used to run inside payment.create BEFORE the course price was known, and
 * it treated `wallet` — the method the FREE-enroll button sends — as an
 * electronic intent. With a Paymob TEST key configured in production, every
 * "Enroll for Free" click on a FREE course threw INTERNAL_SERVER_ERROR,
 * which the tRPC errorFormatter masks into the generic "An internal error
 * occurred. Please try again later." the users reported (HF Space runtime
 * log 2026-12-04T07:13:55Z, path payment.create, payment-router.ts:342).
 *
 * A FREE enrollment never touches the gateway, so:
 *  1. `isFree` short-circuits FIRST — free enrollments succeed even while
 *     the gateway is misconfigured (this is the reported bug).
 *  2. Non-gateway (manual) methods stay untouched, as before.
 *  3. The refusal is PRECONDITION_FAILED (412), NOT INTERNAL_SERVER_ERROR —
 *     the errorFormatter masks the latter into a messageless error, hiding
 *     the exact misconfiguration from paid customers (same rationale as
 *     initiatePaymobCheckout in payment-router.ts).
 *
 * Pure function (no DB/env imports) so the free-course exemption is
 * unit-testable in isolation; the call site logs the refusal.
 */
export function assertLivePaymobKeyForPaidIntent(args: {
  isFree: boolean;
  paymentMethod: string;
  isProduction: boolean;
  secretKey: string | undefined;
}): void {
  if (args.isFree) return; // ✅ THE FIX: free enrollments never touch the gateway
  if (!args.isProduction) return;
  if (!PAYMOB_INTENT_METHODS.has(args.paymentMethod)) return; // manual methods never call the gateway
  const secretKey = args.secretKey ?? "";
  if (secretKey.includes("_test_") || secretKey.includes("_sk_test")) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Electronic payment is temporarily unavailable — gateway misconfiguration detected. Manual transfer is still available.",
    });
  }
}

/**
 * State-machine guard for admin approve/reject of manual payments:
 * - Only provider "manual" can be approved/rejected (gateway payments are
 *   settled exclusively by the Paymob webhook — keeps the audit trail honest).
 * - approve on completed → idempotent no-op (alreadyProcessed).
 * - Anything not "pending" cannot transition.
 */
export function guardManualPaymentAction(
  payment: { provider: string; status: string },
  action: ManualPaymentAction,
): ManualPaymentGuardResult {
  if (payment.provider !== "manual") {
    return { ok: false, error: "NOT_MANUAL", status: payment.status };
  }
  if (action === "approve" && payment.status === "completed") {
    return { ok: true, alreadyProcessed: true };
  }
  if (payment.status !== "pending") {
    return { ok: false, error: "INVALID_STATUS", status: payment.status };
  }
  return { ok: true, alreadyProcessed: false };
}
