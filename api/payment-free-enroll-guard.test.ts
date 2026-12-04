/**
 * ROOT FIX regression tests (2026-12-04, free-enroll-blocked-by-paymob-guard).
 *
 * Production incident: clicking "Enroll for Free" on a FREE course threw a
 * masked INTERNAL_SERVER_ERROR ("Transaction Failed — An internal error
 * occurred. Please try again later.") because the frontend free-enroll
 * button sent `paymentMethod: "wallet"` and the production Paymob test-key
 * guard treated ANY wallet intent as an electronic payment — even though a
 * FREE enrollment never touches the gateway. The HF Space runtime log
 * (2026-12-04T07:13:55Z, path payment.create) pinned the refusal at
 * payment-router.ts:342 with exactly this stack.
 *
 * The guard now lives in `assertLivePaymobKeyForPaidIntent` (pure, DB-free,
 * in payments-core.ts) and must NEVER fire for a free course — whatever key
 * is configured. These tests pin the full truth table.
 */
import { describe, it, expect } from "vitest";
import { TRPCError } from "@trpc/server";
import { assertLivePaymobKeyForPaidIntent, PAYMOB_INTENT_METHODS } from "./lib/payments-core";

const TEST_KEY = "egy_sk_test_9f8a7b6c5d4e3f2a1b0c";
const LIVE_KEY = "egy_sk_live_9f8a7b6c5d4e3f2a1b0c";
const MANUAL_METHODS = ["vodafone_cash", "instapay", "bank_transfer"] as const;

describe("free-enroll vs Paymob test-key guard (root fix 2026-12-04)", () => {
  it("THE BUG: a FREE course NEVER hits the guard — even with a TEST key in production", () => {
    // The exact production incident shape: free course + the old client
    // method ("wallet") + production + test key ⇒ must be a silent pass.
    expect(() =>
      assertLivePaymobKeyForPaidIntent({
        isFree: true,
        paymentMethod: "wallet",
        isProduction: true,
        secretKey: TEST_KEY,
      }),
    ).not.toThrow();
  });

  it("free course passes with ANY method and ANY key state in production", () => {
    for (const paymentMethod of ["other", "visa", "vodafone_cash", "wallet", "paypal", "kiosk", "bank_transfer", "instapay"]) {
      expect(() =>
        assertLivePaymobKeyForPaidIntent({ isFree: true, paymentMethod, isProduction: true, secretKey: TEST_KEY }),
      ).not.toThrow();
      expect(() =>
        assertLivePaymobKeyForPaidIntent({ isFree: true, paymentMethod, isProduction: true, secretKey: undefined }),
      ).not.toThrow();
    }
  });

  it("PAID course + electronic intent + TEST key in production → PRECONDITION_FAILED (visible, not masked)", () => {
    let thrown: unknown;
    try {
      assertLivePaymobKeyForPaidIntent({ isFree: false, paymentMethod: "wallet", isProduction: true, secretKey: TEST_KEY });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TRPCError);
    const trpcErr = thrown as TRPCError;
    expect(trpcErr.code).toBe("PRECONDITION_FAILED");
    expect(trpcErr.message).toMatch(/gateway misconfiguration/i);
    // Not the masked INTERNAL_SERVER_ERROR that produced the user-facing bug.
    expect(trpcErr.code).not.toBe("INTERNAL_SERVER_ERROR");
  });

  it("PAID course + manual method + TEST key in production → allowed (manual never calls the gateway)", () => {
    for (const paymentMethod of MANUAL_METHODS) {
      expect(() =>
        assertLivePaymobKeyForPaidIntent({ isFree: false, paymentMethod, isProduction: true, secretKey: TEST_KEY }),
      ).not.toThrow();
    }
  });

  it("PAID course + wallet + TEST key OUTSIDE production → allowed", () => {
    expect(() =>
      assertLivePaymobKeyForPaidIntent({ isFree: false, paymentMethod: "wallet", isProduction: false, secretKey: TEST_KEY }),
    ).not.toThrow();
  });

  it("PAID course + electronic intent + LIVE key in production → allowed", () => {
    for (const paymentMethod of ["visa", "wallet", "paypal", "kiosk", "cash_collection"]) {
      expect(() =>
        assertLivePaymobKeyForPaidIntent({ isFree: false, paymentMethod, isProduction: true, secretKey: LIVE_KEY }),
      ).not.toThrow();
    }
  });

  it("PAID course + unset secret key → allowed (gateway completeness is isConfigured's job)", () => {
    expect(() =>
      assertLivePaymobKeyForPaidIntent({ isFree: false, paymentMethod: "visa", isProduction: true, secretKey: undefined }),
    ).not.toThrow();
  });

  it("the free-enroll client method stays OUTSIDE the electronic intent set", () => {
    // "other" is what the free-enroll button now sends; manual methods never
    // reach the gateway. If someone adds them to the intent set, free enroll
    // would regress into gateway logic — this pins the boundary.
    expect(PAYMOB_INTENT_METHODS.has("wallet")).toBe(true); // PAID wallet IS a gateway intent
    expect(PAYMOB_INTENT_METHODS.has("other")).toBe(false);
    expect(PAYMOB_INTENT_METHODS.has("vodafone_cash")).toBe(false);
    expect(PAYMOB_INTENT_METHODS.has("instapay")).toBe(false);
    expect(PAYMOB_INTENT_METHODS.has("bank_transfer")).toBe(false);
  });
});
