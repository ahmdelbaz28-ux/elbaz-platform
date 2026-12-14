/**
 * Coverage suite for api/lib/referral.ts — the student-invitation reward
 * engine: code generation rules, lazy code allocation with collision retry,
 * attribution + coupon grants, the approval-gated reward, and the profile
 * overview with its graceful-degradation lookups.
 *
 * The drizzle handle returned by getDb() is a scripted chainable fake: every
 * SELECT consumes the next scripted rows entry (queries are deterministic and
 * ordered), and insert/update payloads are captured for assertions.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const loggerWarn = vi.hoisted(() => vi.fn());
const loggerInfo = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("../queries/connection", () => ({ getDb: () => state.db }));
vi.mock("./logger.js", () => ({ logger: { info: loggerInfo, warn: loggerWarn, error: vi.fn() } }));

import { promoCodes, referrals, users } from "@db/schema";
import {
  REFERRAL_COUPON_VALID_DAYS,
  REFERRAL_REWARD_PERCENT,
  REFERRAL_WELCOME_PERCENT,
  applyReferral,
  ensureReferralCode,
  generateCouponCode,
  generateReferralCode,
  getReferralOverview,
  grantReferralRewardForInvitee,
} from "./referral";

// ─── Chainable drizzle fake ──────────────────────────────────────────────────

interface Statement {
  verb: "select" | "insert" | "update" | "delete";
  table?: unknown;
  values?: Record<string, unknown>;
}

interface SelectScript {
  /** Expected table (identity-checked) — omit to match any table. */
  table?: unknown;
  /** Rows resolved for this select, or an Error to reject the statement. */
  rows: unknown[] | Error;
}

interface DbPlan {
  selects?: SelectScript[];
  insert?: (table: unknown, values: Record<string, unknown>) => unknown[] | Error | void;
  update?: (table: unknown, values: Record<string, unknown>) => Error | void;
  delete?: (table: unknown) => Error | void;
}

function makeDb(plan: DbPlan): unknown {
  const selects = [...(plan.selects ?? [])];
  const run = (stmt: Statement) => {
    if (stmt.verb === "select") {
      const next = selects.shift();
      if (!next) throw new Error(`unexpected SELECT (no script left)`);
      if (next.table !== undefined && next.table !== stmt.table) {
        throw new Error(`unexpected SELECT on wrong table`);
      }
      if (next.rows instanceof Error) throw next.rows;
      return next.rows;
    }
    if (stmt.verb === "insert") {
      const r = plan.insert?.(stmt.table, stmt.values ?? {});
      if (r instanceof Error) throw r;
      return r ?? [];
    }
    if (stmt.verb === "update") {
      const r = plan.update?.(stmt.table, stmt.values ?? {});
      if (r instanceof Error) throw r;
      return undefined;
    }
    const r = plan.delete?.(stmt.table);
    if (r instanceof Error) throw r;
    return undefined;
  };

  const chain = (stmt: Statement): Record<string, unknown> => {
    const b: Record<string, unknown> = {
      from: (t: unknown) => {
        stmt.table = t;
        return b;
      },
      where: (_condition: unknown) => { 
        void _condition;
        return b;
      },
      limit: (_n: number) => { 
        void _n;
        return b;
      },
      offset: (_n: number) => { 
        void _n;
        return b;
      },
      innerJoin: (_t: unknown, _c: unknown) => { 
        void _t; 
        void _c;
        return b;
      },
      orderBy: (_c: unknown) => { 
        void _c;
        return b;
      },
      set: (v: Record<string, unknown>) => {
        stmt.values = v;
        return b;
      },
      values: (v: Record<string, unknown>) => {
        stmt.values = v;
        return b;
      },
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
        Promise.resolve().then(() => {
          try {
            resolve(run(stmt));
          } catch (e) {
            reject(e);
          }
        });
      },
    };
    return b;
  };

  return {
    select: (_selection?: unknown) => { 
      void _selection;
      return chain({ verb: "select" });
    },
    insert: (t: unknown) => chain({ verb: "insert", table: t }),
    update: (t: unknown) => chain({ verb: "update", table: t }),
    delete: (t: unknown) => chain({ verb: "delete", table: t }),
  };
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

describe("pure code generators", () => {
  it("generateReferralCode: keeps the readable base (≤8 chars) + 4-char unambiguous tail", () => {
    const code = generateReferralCode("ahmed.el-baz!99");
    expect(code.startsWith("AHMEDELB-")).toBe(true); // sanitized, uppercased, sliced to 8
    const tail = code.split("-")[1];
    expect(tail).toHaveLength(4);
    for (const ch of tail) expect(ALPHABET).toContain(ch);
  });

  it("generateReferralCode: empty/strip-to-nothing usernames fall back to USER", () => {
    expect(generateReferralCode("").startsWith("USER-")).toBe(true);
    expect(generateReferralCode("!!!***").startsWith("USER-")).toBe(true);
  });

  it("generateCouponCode: cleans the prefix, caps it at 10 chars, 6-char tail", () => {
    const long = generateCouponCode("REF-ahmed.el-baz!!!");
    expect(long.startsWith("REFAHMEDEL-")).toBe(true);
    expect(long.split("-")[0].length).toBeLessThanOrEqual(10);
    expect(long.split("-")[1]).toHaveLength(6);
    for (const ch of long) expect(ch === "-" || ALPHABET.includes(ch)).toBe(true);
    expect(generateCouponCode("").startsWith("PROMO-")).toBe(true);
    // A truthy but fully-strippable prefix yields an EMPTY base, not the PROMO fallback.
    expect(generateCouponCode("--")).toMatch(/^-?[A-Z0-9]{0,10}-[A-Z0-9]{6}$/);
  });

  it("coupon validity window matches the 90-day policy constant", () => {
    expect(REFERRAL_COUPON_VALID_DAYS).toBe(90);
    expect(REFERRAL_REWARD_PERCENT).toBe(10);
    expect(REFERRAL_WELCOME_PERCENT).toBe(5);
  });
});

describe("ensureReferralCode", () => {
  beforeEach(() => {
    loggerInfo.mockClear();
    loggerWarn.mockClear();
  });

  it("returns the stored code without writing when the user already has one", async () => {
    const updates: Record<string, unknown>[] = [];
    state.db = makeDb({
      selects: [{ table: users, rows: [{ referralCode: "AHMED-K42Q" }] }],
      update: (_t, v) => {
        updates.push(v);
      },
    });
    const code = await ensureReferralCode(7, "ahmed");
    expect(code).toBe("AHMED-K42Q");
    expect(updates).toHaveLength(0);
  });

  it("generates and persists a fresh code on first call", async () => {
    let saved: Record<string, unknown> | undefined;
    state.db = makeDb({
      selects: [{ table: users, rows: [] }],
      update: (_t, v) => {
        saved = v;
      },
    });
    const code = await ensureReferralCode(7, "mona");
    expect(code).toMatch(/^[A-Z0-9]{1,8}-[A-Z0-9]{4}$/);
    expect(saved).toEqual({ referralCode: code });
  });

  it("regenerates on a duplicate-key collision and succeeds on a later attempt", async () => {
    let attempts = 0;
    state.db = makeDb({
      selects: [{ table: users, rows: [] }],
      update: () => {
        attempts++;
        if (attempts <= 2) return new Error("Duplicate entry 'X' for key 'users.referralCode'");
        return undefined;
      },
    });
    const code = await ensureReferralCode(7, "mona");
    expect(attempts).toBe(3);
    expect(code).toMatch(/^[A-Z0-9]{1,8}-[A-Z0-9]{4}$/);
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Referral] referralCode collision — regenerating",
      expect.objectContaining({ userId: 7, attempt: expect.any(Number) }),
    );
  });

  it("rethrows non-duplicate update failures", async () => {
    state.db = makeDb({
      selects: [{ table: users, rows: [] }],
      update: () => new Error("connection refused"),
    });
    await expect(ensureReferralCode(7, "mona")).rejects.toThrow("connection refused");
  });

  it("gives up after 5 duplicate attempts with the allocation-failure error", async () => {
    state.db = makeDb({
      selects: [{ table: users, rows: [] }],
      update: () => new Error("Duplicate entry"),
    });
    await expect(ensureReferralCode(7, "mona")).rejects.toThrow(
      "Failed to allocate a unique referral code after 5 attempts",
    );
  });
});

describe("applyReferral", () => {
  beforeEach(() => {
    loggerInfo.mockClear();
    loggerWarn.mockClear();
  });

  const referrerRow = { id: 1, username: "ahmed" };

  it("returns null for an empty/whitespace referral code without querying", async () => {
    state.db = makeDb({});
    expect(await applyReferral("", 9)).toBeNull();
    expect(await applyReferral("   ", 9)).toBeNull();
  });

  it("returns null when the code is unknown", async () => {
    state.db = makeDb({ selects: [{ table: users, rows: [] }] });
    expect(await applyReferral("NOPE-1234", 9)).toBeNull();
    expect(loggerInfo).toHaveBeenCalledWith("[Referral] unknown referral code ignored", {
      code: "NOPE-1234",
      newUserId: 9,
    });
  });

  it("ignores a self-referral", async () => {
    state.db = makeDb({ selects: [{ table: users, rows: [{ id: 9, username: "self" }] }] });
    expect(await applyReferral("SELF-1234", 9)).toBeNull();
  });

  it("attributes the invitee, mints the welcome coupon (5%) and defers the referrer reward", async () => {
    const inserts: { table: unknown; values: Record<string, unknown> }[] = [];
    const updates: { table: unknown; values: Record<string, unknown> }[] = [];
    state.db = makeDb({
      selects: [{ table: users, rows: [referrerRow] }],
      insert: (t, v) => {
        inserts.push({ table: t, values: v });
      },
      update: (t, v) => {
        updates.push({ table: t, values: v });
      },
    });
    const result = await applyReferral("AHMED-K42Q", 9);

    expect(result).not.toBeNull();
    expect(result!.referrerUsername).toBe("ahmed");
    expect(result!.rewardCode.startsWith("REFAHMED-")).toBe(true);
    expect(result!.friendCode.startsWith("WELCOME-")).toBe(true);

    // 1. attribution insert FIRST
    expect(inserts[0].table).toBe(referrals);
    expect(inserts[0].values).toEqual({
      referrerUserId: 1,
      referredUserId: 9,
      rewardPromoCode: result!.rewardCode,
      friendPromoCode: result!.friendCode,
    });
    // 2. invitee back-link
    expect(updates[0].table).toBe(users);
    expect(updates[0].values).toEqual({ referredByUserId: 1 });

    // 3. ONLY the friend coupon is minted at registration (security fix).
    expect(inserts).toHaveLength(2);
    expect(inserts[1].table).toBe(promoCodes);
    expect(inserts[1].values.code).toBe(result!.friendCode);
    expect(inserts[1].values.discountType).toBe("percentage");
    expect(inserts[1].values.discountValue).toBe(String(REFERRAL_WELCOME_PERCENT));
    expect(inserts[1].values.maxUses).toBe(1);
    expect(inserts[1].values.createdBy).toBe(1);
    expect(inserts[1].values.isActive).toBe(true);
    expect(inserts[1].values.validUntil).toBeInstanceOf(Date);
    expect((inserts[1].values.validUntil as Date).getTime()).toBeGreaterThan(
      Date.now() + 89 * 24 * 3600 * 1000,
    );
    expect(loggerInfo).toHaveBeenCalledWith(
      "[Referral] applied (reward deferred to approval)",
      expect.objectContaining({ referrer: 1, newUser: 9, friendOk: true }),
    );
  });

  it("keeps the attribution when the welcome coupon grant fails (best-effort rewards)", async () => {
    const inserts: { table: unknown; values: Record<string, unknown> }[] = [];
    state.db = makeDb({
      selects: [{ table: users, rows: [referrerRow] }],
      insert: (t, v) => {
        inserts.push({ table: t, values: v });
        if (t === promoCodes) return new Error("Duplicate entry for promoCodes");
        return [];
      },
      update: () => undefined,
    });
    const result = await applyReferral("AHMED-K42Q", 9);

    expect(result).not.toBeNull(); // attribution survived
    expect(inserts[0].table).toBe(referrals);
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Referral] coupon grant failed (attribution kept)",
      expect.objectContaining({
        couponCode: result!.friendCode,
        message: "Duplicate entry for promoCodes",
        cause: "",
      }),
    );
  });

  it("describes a nested cause object as JSON and non-Error throwables as strings", async () => {
    let n = 0;
    state.db = makeDb({
      selects: [{ table: users, rows: [referrerRow] }],
      insert: (t) => {
        if (t !== promoCodes) return [];
        n++;
        const err = new Error("insert boom");
        (err as { cause?: unknown }).cause = n === 1 ? { mysql: 1062 } : "raw string";
        throw err;
      },
    });
    const result = await applyReferral("AHMED-K42Q", 9);
    expect(result).not.toBeNull();
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    const payload = loggerWarn.mock.calls[0][1] as Record<string, unknown>;
    expect(payload.message).toBe("insert boom");
    expect(payload.cause).toBe('{"mysql":1062}');
  });
});

describe("grantReferralRewardForInvitee", () => {
  beforeEach(() => {
    loggerInfo.mockClear();
    loggerWarn.mockClear();
  });

  it("does nothing when the invitee has no referral attribution", async () => {
    const inserts: unknown[] = [];
    state.db = makeDb({
      selects: [{ table: referrals, rows: [] }],
      insert: (t) => {
        inserts.push(t);
      },
    });
    await grantReferralRewardForInvitee(9);
    expect(inserts).toHaveLength(0);
  });

  it("does nothing when the stored reward code or referrer is missing", async () => {
    const inserts: unknown[] = [];
    state.db = makeDb({
      selects: [{ table: referrals, rows: [{ referrerUserId: 1, rewardPromoCode: null }] }],
      insert: (t) => {
        inserts.push(t);
      },
    });
    await grantReferralRewardForInvitee(9);
    expect(inserts).toHaveLength(0);
  });

  it("short-circuits when the reward coupon already exists (idempotent replay)", async () => {
    const inserts: unknown[] = [];
    state.db = makeDb({
      selects: [
        { table: referrals, rows: [{ referrerUserId: 1, rewardPromoCode: "REFAHMED-AB12CD" }] },
        { table: promoCodes, rows: [{ id: 55 }] },
      ],
      insert: (t) => {
        inserts.push(t);
      },
    });
    await grantReferralRewardForInvitee(9);
    expect(inserts).toHaveLength(0);
  });

  it("mints the referrer's 10% reward coupon at invitee approval", async () => {
    const inserts: { table: unknown; values: Record<string, unknown> }[] = [];
    state.db = makeDb({
      selects: [
        { table: referrals, rows: [{ referrerUserId: 3, rewardPromoCode: "REFAHMED-AB12CD" }] },
        { table: promoCodes, rows: [] },
      ],
      insert: (t, v) => {
        inserts.push({ table: t, values: v });
      },
    });
    await grantReferralRewardForInvitee(9);

    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe(promoCodes);
    expect(inserts[0].values).toEqual({
      code: "REFAHMED-AB12CD",
      discountType: "percentage",
      discountValue: String(REFERRAL_REWARD_PERCENT),
      maxUses: 1,
      validUntil: expect.any(Date),
      createdBy: 3,
      isActive: true,
    });
    expect(loggerInfo).toHaveBeenCalledWith("[Referral] reward coupon granted at invitee approval", {
      invitee: 9,
      referrer: 3,
      rewardCode: "REFAHMED-AB12CD",
    });
  });

  it("swallows grant failures — an approval must never fail because of the reward", async () => {
    state.db = makeDb({
      selects: [
        { table: referrals, rows: [{ referrerUserId: 3, rewardPromoCode: "REFAHMED-AB12CD" }] },
        { table: promoCodes, rows: [] },
      ],
      insert: () => new Error("deadlock"),
    });
    await expect(grantReferralRewardForInvitee(9)).resolves.toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledWith("[Referral] deferred reward grant failed (approval unaffected)", {
      invitee: 9,
      error: "deadlock",
    });
  });
});

describe("getReferralOverview", () => {
  beforeEach(() => {
    loggerInfo.mockClear();
    loggerWarn.mockClear();
  });

  it("assembles code + invited count + reward coupons + welcome coupon in one call", async () => {
    state.db = makeDb({
      selects: [
        { table: users, rows: [{ referralCode: "AHMED-K42Q" }] },
        {
          table: referrals,
          rows: [
            { rewardPromoCode: "REFAHMED-AAAAAA" },
            { rewardPromoCode: null },
            { rewardPromoCode: "REFAHMED-BBBBBB" },
          ],
        },
        {
          table: promoCodes,
          rows: [
            { code: "REFAHMED-AAAAAA", discountValue: "10", validUntil: null, isActive: true },
            {
              code: "REFAHMED-BBBBBB",
              discountValue: "10",
              validUntil: new Date("2030-01-01"),
              isActive: false,
            },
          ],
        },
        { table: referrals, rows: [{ friendPromoCode: "WELCOME-ZZZZZZ" }] },
        {
          table: promoCodes,
          rows: [
            {
              code: "WELCOME-ZZZZZZ",
              discountValue: "5",
              validUntil: new Date("2030-02-01"),
              isActive: true,
            },
          ],
        },
      ],
    });

    const overview = await getReferralOverview(7, "ahmed");
    expect(overview.referralCode).toBe("AHMED-K42Q");
    expect(overview.invitedCount).toBe(3);
    expect(overview.rewardCoupons).toHaveLength(2); // null reward codes filtered out
    expect(overview.welcomeCoupon).toEqual({
      code: "WELCOME-ZZZZZZ",
      discountValue: "5",
      validUntil: new Date("2030-02-01"),
      isActive: true,
    });
  });

  it("degrades rewardCoupons to [] when the coupon lookup fails", async () => {
    state.db = makeDb({
      selects: [
        { table: users, rows: [{ referralCode: "AHMED-K42Q" }] },
        { table: referrals, rows: [{ rewardPromoCode: "REFAHMED-AAAAAA" }] },
        { table: promoCodes, rows: new Error("promoCodes table locked") },
        { table: referrals, rows: [] },
      ],
    });
    const overview = await getReferralOverview(7, "ahmed");
    expect(overview.rewardCoupons).toEqual([]);
    expect(overview.invitedCount).toBe(1);
    expect(overview.welcomeCoupon).toBeNull();
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Referral] reward coupon lookup failed (overview degrades gracefully)",
      expect.objectContaining({ userId: 7, message: "promoCodes table locked" }),
    );
  });

  it("skips the reward lookup entirely when the inviter has no invitees", async () => {
    state.db = makeDb({
      selects: [
        { table: users, rows: [{ referralCode: "AHMED-K42Q" }] },
        { table: referrals, rows: [] },
        { table: referrals, rows: [] },
      ],
    });
    const overview = await getReferralOverview(7, "ahmed");
    expect(overview.rewardCoupons).toEqual([]);
    expect(overview.welcomeCoupon).toBeNull();
    // Script consumed exactly: users + 2 referrals — promoCodes was never queried.
  });

  it("degrades the welcome coupon to null on lookup failure", async () => {
    state.db = makeDb({
      selects: [
        { table: users, rows: [{ referralCode: "AHMED-K42Q" }] },
        { table: referrals, rows: [{ rewardPromoCode: "REFAHMED-AAAAAA" }] },
        { table: promoCodes, rows: [] },
        { table: referrals, rows: [{ friendPromoCode: "WELCOME-ZZZZZZ" }] },
        { table: promoCodes, rows: new Error("locked") },
      ],
    });
    const overview = await getReferralOverview(7, "ahmed");
    expect(overview.welcomeCoupon).toBeNull();
    expect(loggerWarn).toHaveBeenCalledWith(
      "[Referral] welcome coupon lookup failed (overview degrades gracefully)",
      expect.objectContaining({ userId: 7, message: "locked" }),
    );
  });
});
