/**
 * AUDIT RUN-4 EXECUTING TESTS — promo /apply/internal replay contract.
 *
 * fp promo.apply-internal.dead-endpoint-eternal-replay-lane: the internal HMAC
 * signed the constant payload `code:userId:courseId` with NO freshness binding —
 * a captured tuple replayed forever, and paymentId sat OUTSIDE the signature so
 * a captured tuple could re-aim the promo attachment at any payment row of the
 * signed user. The retired contract is now executed end-to-end:
 *   • `x-promo-ts` (epoch ms) REQUIRED — missing header is a hard 401;
 *   • timestamps outside ±10 minutes are refused;
 *   • the HMAC covers `code:userId:courseId:paymentId:ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const SECRET = vi.hoisted(() => "unit-test-paymob-hmac-secret-0123456789abcdef0123456789abcdef");

vi.mock("./lib/env.js", () => ({
  env: {
    PAYMOB_HMAC_SECRET: SECRET,
    FRONTEND_URL: "https://test.example.com",
    isProduction: false,
  },
}));

const rateLimitPerWindow = vi.hoisted(() => vi.fn());
vi.mock("./lib/rate-limiter.js", () => ({ rateLimitPerWindow }));
vi.mock("./lib/client-ip.js", () => ({ getClientIpFromHono: () => "203.0.113.9" }));
vi.mock("./context.js", () => ({ resolveOptionalUser: vi.fn(async () => null) }));

// Chainable thenable db fake: every builder call returns the proxy; awaiting
// it resolves [] — enough for the not-found promo path (no INSERT happens).
// vi.hoisted because the vi.mock factory is hoisted above top-level consts.
const dbProxy = vi.hoisted(() => {
  const p: unknown = new Proxy(() => p, {
    get(_t, prop) {
      if (prop === "then") return (res: (v: unknown) => void) => Promise.resolve([]).then(res);
      return () => p;
    },
  });
  return p;
});
vi.mock("./queries/connection.js", () => ({ db: dbProxy }));

import { promoRouter } from "./promo-router";

const signed = (payload: string): string =>
  createHmac("sha512", SECRET).update(payload).digest("hex");

const post = (body: Record<string, unknown>, headers: Record<string, string>) =>
  promoRouter.request("/apply/internal", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...headers },
  });

const BASE = { code: "SAVE20", userId: 5, courseId: 3, paymentId: 77 };

describe("audit run-4 — promo /apply/internal replay contract (executed)", () => {
  beforeEach(() => {
    rateLimitPerWindow.mockReset().mockResolvedValue(undefined);
  });

  it("retires the legacy timestamp-less lane — missing x-promo-ts is a hard 401", async () => {
    const res = await post(BASE, { "x-promo-hmac": signed(`${BASE.code}:${BASE.userId}:${BASE.courseId}`) });
    expect(res.status).toBe(401);
    expect(rateLimitPerWindow).not.toHaveBeenCalled();
  });

  it("refuses timestamps outside the ±10-minute window (stale replay)", async () => {
    const ts = String(Date.now() - 11 * 60_000);
    const res = await post(BASE, { "x-promo-ts": ts, "x-promo-hmac": signed(`${BASE.code}:${BASE.userId}:${BASE.courseId}::${ts}`) });
    expect(res.status).toBe(401);
  });

  it("refuses far-future timestamps (clock-skew abuse)", async () => {
    const ts = String(Date.now() + 11 * 60_000);
    const res = await post(BASE, { "x-promo-ts": ts, "x-promo-hmac": signed(`${BASE.code}:${BASE.userId}:${BASE.courseId}::${ts}`) });
    expect(res.status).toBe(401);
  });

  it("refuses a wrong signature even with a fresh timestamp", async () => {
    const ts = String(Date.now());
    const res = await post(BASE, { "x-promo-ts": ts, "x-promo-hmac": "deadbeef".repeat(16) });
    expect(res.status).toBe(401);
  });

  it("refuses the OLD eternal signature shape (code:userId:courseId without ts/paymentId)", async () => {
    const ts = String(Date.now());
    const legacySig = signed(`${BASE.code}:${BASE.userId}:${BASE.courseId}`);
    const res = await post(BASE, { "x-promo-ts": ts, "x-promo-hmac": legacySig });
    expect(res.status).toBe(401);
  });

  it("a fresh, correctly-signed request (paymentId + ts inside the HMAC) passes auth and reaches the promo gate", async () => {
    const ts = String(Date.now());
    const sig = signed(`${BASE.code}:${BASE.userId}:${BASE.courseId}:${BASE.paymentId}:${ts}`);
    const res = await post(BASE, { "x-promo-ts": ts, "x-promo-hmac": sig });
    // The fake db has no promo rows → the handler completes the auth chain and
    // lands on the domain-level "invalid code" verdict (400), proving the
    // signature contract no longer blocks legitimate-shaped requests.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; message: string };
    expect(body.success).toBe(false);
    expect(body.message).toContain("غير صالح");
    expect(rateLimitPerWindow).toHaveBeenCalledWith("promo-internal", "203.0.113.9", 20, 60);
  });

  it("malformed JSON with a fresh timestamp → 400 Invalid JSON payload", async () => {
    const ts = String(Date.now());
    const res = await promoRouter.request("/apply/internal", {
      method: "POST",
      body: "{not-json",
      headers: { "Content-Type": "application/json", "x-promo-ts": ts },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Invalid JSON payload");
  });

  it("schema-invalid payload (missing code) with a fresh timestamp → 400 Invalid payload", async () => {
    const ts = String(Date.now());
    const res = await post({ userId: 5, courseId: 3 }, { "x-promo-ts": ts });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Invalid payload");
  });

  it("keeps the per-IP cap as the abuse brake (rate-limited before any DB work)", async () => {
    rateLimitPerWindow.mockRejectedValue(new Error("limit"));
    const ts = String(Date.now());
    const sig = signed(`${BASE.code}:${BASE.userId}:${BASE.courseId}:${BASE.paymentId}:${ts}`);
    const res = await post(BASE, { "x-promo-ts": ts, "x-promo-hmac": sig });
    expect(res.status).toBe(429);
  });
});
