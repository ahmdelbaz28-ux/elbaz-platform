/**
 * PRODUCTION-AUDIT FIX TEST (2026-12-14) — promo hard-delete
 * payment-attribution guard.
 *
 * /apply (recordUsage=false lane) can attach a promo to a payment with ZERO
 * promoCodeUsage rows — usage is booked later by the payment flow at intent
 * and released on rejection/refund (releasePromoUsageForPayment). The admin
 * delete decision must therefore count payments.promoCodeId references too:
 * any reference forces the deactivate path so the FK never silently NULLs
 * the discount attribution on live payment rows. This suite executes the
 * countPromoReferences contract the delete mutation relies on.
 */
import { describe, expect, it, vi } from "vitest";

// ── Module-load mocks: promo-tsrp-router constructs its tRPC router at import
// time, so both heavy collaborators are replaced with inert fakes. The unit
// under test (countPromoReferences) never touches them — it receives an
// explicit db handle — but the mocks keep the import side-effect-free.
const procedure = vi.hoisted(() => () => {
  const builder = {
    input: () => builder,
    use: () => builder,
    mutation: (handler: unknown) => handler,
    query: (handler: unknown) => handler,
  };
  return builder;
});
vi.mock("./middleware", () => ({
  adminQuery: procedure(),
  adminMutation: procedure(),
  authedQuery: procedure(),
  authMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));
vi.mock("./queries/connection.js", () => ({ getDb: () => null }));

import { payments, promoCodeUsage } from "@db/schema";
import { countPromoReferences } from "./promo-tsrp-router";

/** Minimal drizzle-shaped fake: select().from(table).where() resolves the row
 *  list registered for that table object identity (drizzle passes the same
 *  table object through, so identity keys the result). */
type FakeRows = Map<unknown, Array<Record<string, unknown>>>;
function fakeDb(rowsByTable: FakeRows) {
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection: unknown) => ({
      from: (table: unknown) => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        where: async (_condition: unknown) => rowsByTable.get(table) ?? [],
      }),
    }),
  };
  return db as unknown as Parameters<typeof countPromoReferences>[0];
}

describe("promo delete — payment-attribution guard (countPromoReferences)", () => {
  it("reports zero references for a truly unused code — the only hard-delete state", async () => {
    const db = fakeDb(
      new Map<unknown, Array<Record<string, unknown>>>([
        [promoCodeUsage, [{ usageRows: 0 }]],
        [payments, [{ paymentRefs: 0 }]],
      ]),
    );
    const refs = await countPromoReferences(db, 7);
    expect(refs).toEqual({ usageRows: 0, paymentRefs: 0 });
  });

  it("counts payment references even when usage rows are zero — the /apply recordUsage=false lane", async () => {
    const db = fakeDb(
      new Map<unknown, Array<Record<string, unknown>>>([
        [promoCodeUsage, [{ usageRows: 0 }]],
        [payments, [{ paymentRefs: 3 }]],
      ]),
    );
    const refs = await countPromoReferences(db, 9);
    expect(refs.usageRows).toBe(0);
    expect(refs.paymentRefs).toBe(3);
    // The delete guard treats this state as "has history": deactivate, never
    // hard-delete — otherwise the FK would SET NULL the attribution above.
    const mustDeactivate = refs.usageRows > 0 || refs.paymentRefs > 0;
    expect(mustDeactivate).toBe(true);
  });

  it("counts usage-history rows as before (owner-report wire contract stays intact)", async () => {
    const db = fakeDb(
      new Map<unknown, Array<Record<string, unknown>>>([
        [promoCodeUsage, [{ usageRows: 2 }]],
        [payments, [{ paymentRefs: 0 }]],
      ]),
    );
    const refs = await countPromoReferences(db, 11);
    expect(refs.usageRows).toBe(2);
    expect(refs.paymentRefs).toBe(0);
    expect(refs.usageRows > 0 || refs.paymentRefs > 0).toBe(true);
  });
});
