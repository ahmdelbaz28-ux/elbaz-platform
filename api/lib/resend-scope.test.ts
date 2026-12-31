/**
 * Contract for api/lib/resend-scope.ts — Resend's scope answer for a valid
 * SENDING-ONLY key must be told apart from a bad key.
 */
import { describe, expect, it } from "vitest";

import { isResendSendingOnlyKey } from "./resend-scope.js";

describe("isResendSendingOnlyKey", () => {
  it("recognises the exact live answer of a sending-only key on a management endpoint", () => {
    expect(isResendSendingOnlyKey(401, "This API key is restricted to only send emails")).toBe(true);
  });

  it("is case-insensitive and tolerates surrounding whitespace", () => {
    expect(isResendSendingOnlyKey(401, "  this api key is RESTRICTED TO ONLY SEND EMAILS ")).toBe(true);
  });

  it("never matches a non-401 status — the scope answer is always 401", () => {
    for (const status of [200, 400, 403, 429, 500]) {
      expect(isResendSendingOnlyKey(status, "This API key is restricted to only send emails")).toBe(false);
    }
  });

  it("never matches other 401 texts (revoked / bad key) — those must stay unhealthy", () => {
    expect(isResendSendingOnlyKey(401, "API key is revoked")).toBe(false);
    expect(isResendSendingOnlyKey(401, "Invalid API key")).toBe(false);
    expect(isResendSendingOnlyKey(401, "API key is invalid")).toBe(false);
  });

  it("never matches an empty or missing message", () => {
    expect(isResendSendingOnlyKey(401, "")).toBe(false);
    expect(isResendSendingOnlyKey(401, undefined)).toBe(false);
    expect(isResendSendingOnlyKey(401, null)).toBe(false);
  });
});
