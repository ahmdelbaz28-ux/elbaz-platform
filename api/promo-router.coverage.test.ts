/**
 * COVERAGE WAVE B — promo-router.ts executing tests (the REST).
 *
 * promo-internal-replay.test.ts pins the /apply/internal auth chain; this
 * suite covers the remaining surface:
 *   • POST /apply — rate limit (429), invalid JSON, schema rejection,
 *     unauthenticated 401, success without burning quota (recordUsage=false),
 *     and every domain verdict (invalid code / maxUses / per-user cap /
 *     course scoping);
 *   • GET /validate/:code — short code 400, login wall, per-account+IP
 *     throttle, valid/not-found oracle responses;
 *   • applyPromoCodeInternal — payment attachment write + recordUsage=true
 *     lane (usage row + usedCount bump);
 *   • verifyPromoHmac — valid/wrong/odd-hex/no-secret verdicts;
 *   • releasePromoUsageForPayment / reconsumePromoUsageForPayment — idempotent
 *     quota accounting with the default and explicit executors.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const SECRET = vi.hoisted(() => "unit-test-promo-hmac-secret-0123456789abcdef0123456789abcdef");
const envMock = vi.hoisted(() => ({ PAYMOB_HMAC_SECRET: SECRET, FRONTEND_URL: "https://test.example.com" }));

vi.mock("./lib/env.js", () => ({ env: envMock }));

const rateLimitPerWindow = vi.hoisted(() => vi.fn());
vi.mock("./lib/rate-limiter.js", () => ({ rateLimitPerWindow }));

vi.mock("./lib/client-ip.js", () => ({ getClientIpFromHono: () => "203.0.113.9" }));

const resolveOptionalUser = vi.hoisted(() => vi.fn());
vi.mock("./context.js", () => ({ resolveOptionalUser }));

const dbHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("./queries/connection.js", () => ({
  db: {
    select: (...args: unknown[]) => {
      const current = dbHolder.current as { select: (...a: unknown[]) => unknown };
      return current.select(...args);
    },
    insert: (...args: unknown[]) => {
      const current = dbHolder.current as { insert: (...a: unknown[]) => unknown };
      return current.insert(...args);
    },
    update: (...args: unknown[]) => {
      const current = dbHolder.current as { update: (...a: unknown[]) => unknown };
      return current.update(...args);
    },
    delete: (...args: unknown[]) => {
      const current = dbHolder.current as { delete: (...a: unknown[]) => unknown };
      return current.delete(...args);
    },
  },
}));

import { payments, promoCodes, promoCodeUsage } from "@db/schema";
import {
  PROMO_INTERNAL_TS_WINDOW_MS,
  applyPromoCodeInternal,
  promoRouter,
  reconsumePromoUsageForPayment,
  releasePromoUsageForPayment,
  verifyPromoHmac,
} from "./promo-router";

// ── Fake drizzle-shaped db (FIFO select queue + recorded writes) ─────────
interface WriteRec {
  table: unknown;
  values?: unknown;
  set?: unknown;
  where?: unknown;
}

type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.orderBy = () => fakeQuery(rows);
  return base;
}

function fakePromoDb(opts: { selects?: unknown[][] } = {}) {
  const state = { inserts: [] as WriteRec[], updates: [] as WriteRec[], deletes: [] as WriteRec[] };
  const pendingSelects = [...(opts.selects ?? [])];
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => {
        const rows = pendingSelects.length > 0 ? (pendingSelects.shift() as unknown[]) : [];
        return fakeQuery(rows);
      },
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        state.inserts.push({ table, values });
        return Promise.resolve([{ insertId: 1 }]);
      },
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({
        where: (where: unknown) => {
          state.updates.push({ table, set, where });
          return Promise.resolve([{ affectedRows: 1 }]);
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (where: unknown) => {
        state.deletes.push({ table, where });
        return Promise.resolve([{ affectedRows: 1 }]);
      },
    }),
    state,
  };
  return db;
}

let currentDb: ReturnType<typeof fakePromoDb>;

/** Install a fresh scripted fake for BOTH the module-db forwarder and local state. */
function useFakeDb(opts?: { selects?: unknown[][] }) {
  currentDb = fakePromoDb(opts);
  dbHolder.current = currentDb;
  return currentDb;
}

const PROMO = {
  id: 5,
  code: "SAVE20",
  isActive: true,
  validFrom: new Date(Date.now() - 86_400_000),
  validUntil: null,
  maxUses: 100,
  usedCount: 3,
  maxUsesPerUser: 1,
  discountValue: "20",
  courseIds: null,
  isValidForAllCourses: true,
};

const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  promoRouter.request(path, {
    method: "POST",
    body: body === undefined ? "{not-json" : JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...headers },
  });

beforeEach(() => {
  rateLimitPerWindow.mockReset().mockResolvedValue(undefined);
  resolveOptionalUser.mockReset().mockResolvedValue(null);
  useFakeDb();
});

describe("POST /apply — throttles, validation walls, and domain verdicts", () => {
  it("rate limited → 429 with the Arabic retry message, keyed promo-apply per IP", async () => {
    rateLimitPerWindow.mockRejectedValue(new Error("limit"));
    const res = await post("/apply", { code: "SAVE20", courseId: 3 });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "طلبات كثيرة جداً، حاول لاحقاً" });
    expect(rateLimitPerWindow).toHaveBeenCalledWith("promo-apply", "203.0.113.9", 5, 60);
  });

  it("invalid JSON body → 400", async () => {
    const res = await post("/apply");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "بيانات غير صالحة" });
  });

  it("schema-invalid body (code too short) → 400", async () => {
    const res = await post("/apply", { code: "AB", courseId: 3 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "بيانات غير صالحة" });
  });

  it("unauthenticated caller → 401 before any DB work", async () => {
    const res = await post("/apply", { code: "SAVE20", courseId: 3 });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "يجب تسجيل الدخول أولاً" });
    expect(rateLimitPerWindow).toHaveBeenCalledTimes(1); // throttle runs first
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("a valid code applies the discount WITHOUT burning quota (recordUsage=false lane)", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({ selects: [[PROMO], [{ userUsage: 0 }]] });
    const res = await post("/apply", { code: "SAVE20", courseId: 3 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; discount: number; message: string };
    expect(body.success).toBe(true);
    expect(body.discount).toBe(20);
    expect(body.message).toContain("تم تطبيق الخصم بنجاح");
    expect(currentDb.state.inserts).toHaveLength(0); // no usage row booked
    expect(currentDb.state.updates).toHaveLength(0); // no payment attachment (no paymentId)
  });

  it("an unknown/expired code → 400 with the domain message", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({ selects: [[]] });
    const res = await post("/apply", { code: "NOPE99", courseId: 3 });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; message: string };
    expect(body.success).toBe(false);
    expect(body.message).toBe("كود الخصم غير صالح أو منتهي الصلاحية");
  });

  it("a code at its global maxUses → 400", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({ selects: [[{ ...PROMO, usedCount: 100 }], [{ userUsage: 0 }]] });
    const res = await post("/apply", { code: "SAVE20", courseId: 3 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("تم استخدام هذا الكود بالحد الأقصى المسموح");
  });

  it("a user who already used the code → 400 per-user cap", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({ selects: [[PROMO], [{ userUsage: 1 }]] });
    const res = await post("/apply", { code: "SAVE20", courseId: 3 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("لقد استخدمت هذا الكود من قبل");
  });

  it("a course-scoped code that excludes the requested course → 400", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({
      selects: [[{ ...PROMO, isValidForAllCourses: false, courseIds: [99] }], [{ userUsage: 0 }]],
    });
    const res = await post("/apply", { code: "SAVE20", courseId: 3 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("هذا الكود غير متاح لهذه الدورة");
  });
});

describe("GET /validate/:code — login-walled validity oracle", () => {
  it("a code shorter than 3 chars → 400 invalid shape (no enumeration)", async () => {
    const res = await promoRouter.request("/validate/AB");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ valid: false });
  });

  it("anonymous callers → 401", async () => {
    const res = await promoRouter.request("/validate/SAVE20");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "يجب تسجيل الدخول" });
  });

  it("the per-account+IP probe throttle fires before the DB lookup", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    rateLimitPerWindow.mockRejectedValue(new Error("limit"));
    const res = await promoRouter.request("/validate/SAVE20");
    expect(res.status).toBe(429);
    expect(rateLimitPerWindow).toHaveBeenCalledWith("promo-validate", "7:203.0.113.9", 1, 60);
  });

  it("an active code within its window → valid + promoId + numeric discount", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({ selects: [[{ id: 5, discountValue: "12.50", validUntil: null, maxUses: null, usedCount: 0 }]] });
    const res = await promoRouter.request("/validate/SAVE20");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ valid: true, promoId: 5, discount: 12.5 });
  });

  it("an unknown code → 404 { valid:false }", async () => {
    resolveOptionalUser.mockResolvedValue({ id: 7 });
    useFakeDb({ selects: [[]] });
    const res = await promoRouter.request("/validate/NOPE99");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ valid: false });
  });
});

describe("applyPromoCodeInternal — attachment and recordUsage lanes", () => {
  it("attaches the promo to the caller's payment row when paymentId is provided", async () => {
    useFakeDb({ selects: [[PROMO], [{ userUsage: 0 }]] });
    const result = await applyPromoCodeInternal({ code: "SAVE20", courseId: 3, userId: 7, paymentId: 41 });
    expect(result.success).toBe(true);
    const update = currentDb.state.updates.find((u) => u.table === payments)!;
    expect((update.set as Record<string, unknown>).promoCodeId).toBe(5);
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("recordUsage=true books the usage row and advances the global counter in the same lane", async () => {
    useFakeDb({ selects: [[PROMO], [{ userUsage: 0 }]] });
    const result = await applyPromoCodeInternal({ code: "SAVE20", courseId: 3, userId: 7, paymentId: 41 }, true);
    expect(result.success).toBe(true);
    const usageInsert = currentDb.state.inserts.find((i) => i.table === promoCodeUsage)!;
    expect(usageInsert.values).toMatchObject({ promoCodeId: 5, userId: 7, paymentId: 41 });
    const counterUpdate = currentDb.state.updates.find((u) => u.table === promoCodes)!;
    expect(Object.keys(counterUpdate.set as Record<string, unknown>)).toContain("usedCount");
  });

  it("the internal window constant stays at ±10 minutes (replay contract)", () => {
    expect(PROMO_INTERNAL_TS_WINDOW_MS).toBe(600_000);
  });
});

describe("verifyPromoHmac — fail-closed signature gate", () => {
  const sign = (payload: string) => createHmac("sha512", SECRET).update(payload).digest("hex");

  it("accepts a correctly-signed payload", () => {
    expect(verifyPromoHmac("SAVE20:7:3:41:1700000000000", sign("SAVE20:7:3:41:1700000000000"))).toBe(true);
  });

  it("rejects a wrong signature", () => {
    expect(verifyPromoHmac("SAVE20:7:3:41:1700000000000", "deadbeef".repeat(16))).toBe(false);
  });

  it("rejects malformed (non-hex) signatures without throwing", () => {
    expect(verifyPromoHmac("payload", "zz-not-hex")).toBe(false);
  });

  it("rejects everything when the HMAC secret is unset (fail closed)", () => {
    const original = envMock.PAYMOB_HMAC_SECRET;
    envMock.PAYMOB_HMAC_SECRET = "";
    try {
      expect(verifyPromoHmac("payload", sign("payload"))).toBe(false);
    } finally {
      envMock.PAYMOB_HMAC_SECRET = original;
    }
  });
});

describe("releasePromoUsageForPayment — idempotent quota release", () => {
  it("a payment without usage rows is a no-op (no delete, no counter update)", async () => {
    useFakeDb({ selects: [[]] });
    await releasePromoUsageForPayment(41, 7, currentDb as never);
    expect(currentDb.state.deletes).toHaveLength(0);
    expect(currentDb.state.updates).toHaveLength(0);
  });

  it("deletes the usage rows and decrements each affected promo once per code (n aggregated)", async () => {
    useFakeDb({
      selects: [[{ id: 1, promoCodeId: 5 }, { id: 2, promoCodeId: 5 }, { id: 3, promoCodeId: 8 }]],
    });
    await releasePromoUsageForPayment(41, 7, currentDb as never);
    expect(currentDb.state.deletes).toHaveLength(1);
    expect(currentDb.state.deletes[0]!.table).toBe(promoCodeUsage);
    const counterUpdates = currentDb.state.updates.filter((u) => u.table === promoCodes);
    expect(counterUpdates).toHaveLength(2); // promo 5 (n=2) and promo 8 (n=1)
    for (const u of counterUpdates) {
      expect(Object.keys(u.set as Record<string, unknown>)).toContain("usedCount");
    }
  });

  it("without an explicit executor it uses the module db (default lane)", async () => {
    useFakeDb({ selects: [[]] });
    await releasePromoUsageForPayment(41, 7);
    expect(currentDb.state.deletes).toHaveLength(0);
  });
});

describe("reconsumePromoUsageForPayment — 3DS retry re-count", () => {
  it("an existing usage row for the payment makes it a no-op (idempotent)", async () => {
    useFakeDb({ selects: [[{ id: 1 }]] });
    await reconsumePromoUsageForPayment(41, 7, 5, currentDb as never);
    expect(currentDb.state.inserts).toHaveLength(0);
    expect(currentDb.state.updates).toHaveLength(0);
  });

  it("a missing usage row is re-inserted and the counter re-advanced", async () => {
    useFakeDb({ selects: [[]] });
    await reconsumePromoUsageForPayment(41, 7, 5, currentDb as never);
    const usageInsert = currentDb.state.inserts.find((i) => i.table === promoCodeUsage)!;
    expect(usageInsert.values).toMatchObject({ promoCodeId: 5, userId: 7, paymentId: 41 });
    const counterUpdate = currentDb.state.updates.find((u) => u.table === promoCodes)!;
    expect(Object.keys(counterUpdate.set as Record<string, unknown>)).toContain("usedCount");
  });

  it("uses the module db when no executor is passed (default lane)", async () => {
    useFakeDb({ selects: [[]] });
    await reconsumePromoUsageForPayment(41, 7, 5);
    expect(currentDb.state.inserts.find((i) => i.table === promoCodeUsage)).toBeDefined();
  });
});
