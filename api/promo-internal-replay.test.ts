/**
 * AUDIT RUN-4 REGRESSION TESTS — promo /apply/internal replay contract.
 *
 * fp promo.apply-internal.dead-endpoint-eternal-replay-lane: the internal HMAC
 * used to sign the constant payload `code:userId:courseId` with NO freshness
 * binding — a captured tuple replayed forever, and paymentId sat OUTSIDE the
 * signature so a captured tuple could re-aim the promo attachment at any
 * payment row of the signed user. The retired contract is now:
 *   • `x-promo-ts` (epoch ms) REQUIRED, refused outside ±10 minutes;
 *   • signature covers `code:userId:courseId:paymentId:ts`.
 * These pins mirror the yt-sync ingest replay-lane retirement tests.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repo = (p: string) => readFileSync(join(here, p), "utf-8");

describe("audit run-4 — promo internal replay lane retired", () => {
  const src = repo("./promo-router.ts");

  it("requires the x-promo-ts freshness header (legacy timestamp-less lane hard-401)", () => {
    expect(src).toContain('c.req.header("x-promo-ts")');
    expect(src).toContain("promoInternalFreshnessOk(promoTsHeader)");
    // fail-closed on a missing header
    expect(src).toContain("if (tsHeader === undefined) return false;");
  });

  it("binds a 10-minute freshness window (mirrors yt-sync TS_WINDOW_MS)", () => {
    expect(src).toContain("PROMO_INTERNAL_TS_WINDOW_MS = 10 * 60_000");
    expect(src).toContain("Math.abs(Date.now() - ts) <= PROMO_INTERNAL_TS_WINDOW_MS");
  });

  it("signs the timestamp AND paymentId — no eternal, re-aimable signature", () => {
    expect(src).toContain('`${parsed.data.code}:${parsed.data.userId}:${parsed.data.courseId}:${parsed.data.paymentId ?? ""}:${promoTsHeader?.trim() ?? ""}`');
    // the old constant-payload signature is gone
    expect(src).not.toContain("`${parsed.data.code}:${parsed.data.userId}:${parsed.data.courseId}`");
  });

  it("keeps the timing-safe comparison and the fail-closed no-secret guard", () => {
    expect(src).toContain("timingSafeEqual(");
    expect(src).toContain('if (!env.PAYMOB_HMAC_SECRET) return false;');
  });

  it("keeps the per-IP rate-limit cap on the internal lane (run-2 pin, updated)", () => {
    expect(src).toContain('rateLimitPerWindow("promo-internal"');
  });
});
