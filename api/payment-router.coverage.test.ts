/**
 * COVERAGE WAVE B — payment-router.ts executing tests.
 *
 * Covers the payment checkout engine end-to-end with the established
 * procedure-builder mock pattern (see promo-delete-guard.test.ts):
 *   • create — NOT_FOUND / duplicate-replay / already-enrolled CONFLICT /
 *     paid Paymob happy path (card) / wallet legacy dispatch / gateway-failure
 *     412 + failed-row write / test-key-guard refusal / FREE enroll with
 *     ledger-failure resilience / re-purchase reactivation / promo discount
 *     (with usage recording) / invalid-promo 400 / 100%-off free path.
 *   • createManual — channel-unconfigured 400 / paid pending row /
 *     engine-level ER_DUP_ENTRY replay / free-course instant enroll.
 *   • history, verify, isConfigured (public vs admin surface), manualDetails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

// ── Module-load mocks (payment-router builds its router at import time) ──
const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./lib/logger", () => ({ logger: loggerMock }));

vi.mock("./lib/env", () => ({
  env: {
    FRONTEND_URL: "https://test.example.com",
    isProduction: false,
    PAYMOB_SECRET_KEY: "egy_sk_test_ci_dummy_key",
  },
}));

vi.mock("./lib/cache", () => ({
  invalidateCourseCache: vi.fn(async () => undefined),
  invalidateStatsCache: vi.fn(async () => undefined),
}));

const resolvePaymobRuntimeConfigMock = vi.hoisted(() => vi.fn());
const getManualPaymentDetailsMock = vi.hoisted(() => vi.fn());
vi.mock("./lib/payments-config", () => ({
  resolvePaymobRuntimeConfig: resolvePaymobRuntimeConfigMock,
  getManualPaymentDetails: getManualPaymentDetailsMock,
}));

const createIntentionMock = vi.hoisted(() => vi.fn());
const createLegacyWalletCheckoutMock = vi.hoisted(() => vi.fn());
vi.mock("./lib/paymob", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/paymob")>();
  return {
    ...actual,
    createIntention: createIntentionMock,
    createLegacyWalletCheckout: createLegacyWalletCheckoutMock,
  };
});

// Real guards stay; only the paid-intent key guard is controllable so the
// refusal/rethrow branch can be executed deterministically.
const assertLivePaymobKeyForPaidIntentMock = vi.hoisted(() => vi.fn());
vi.mock("./lib/payments-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/payments-core")>();
  return {
    ...actual,
    assertLivePaymobKeyForPaidIntent: assertLivePaymobKeyForPaidIntentMock,
  };
});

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
  authQuery: procedure(),
  authMutation: procedure(),
  publicQuery: procedure(),
  publicMutation: procedure(),
  createRouter: (routes: unknown) => routes,
}));

const withTransactionMock = vi.hoisted(() => vi.fn());
const getDbMock = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection", () => ({
  getDb: getDbMock,
  withTransaction: withTransactionMock,
  db: getDbMock,
}));

import { courses, enrollments, payments, promoCodeUsage, promoCodes } from "@db/schema";
import { paymentRouter } from "./payment-router";

// ── Fake drizzle-shaped db ────────────────────────────────────────────────
// select() FIFO-consumes `selects` (code order is deterministic, including
// Promise.all batches); insert/update/delete are recorded for assertions.
interface WriteRec {
  table: unknown;
  values?: unknown;
  set?: unknown;
}

type FakeQuery = Promise<unknown[]> & {
  where: (condition?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  offset: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
  groupBy: (g?: unknown) => FakeQuery;
  for: (mode?: string) => FakeQuery;
  innerJoin: (t?: unknown, c?: unknown) => FakeQuery;
  leftJoin: (t?: unknown, c?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.offset = () => base;
  base.orderBy = () => fakeQuery(rows);
  base.groupBy = () => fakeQuery(rows);
  base.for = () => base;
  base.innerJoin = () => fakeQuery(rows);
  base.leftJoin = () => fakeQuery(rows);
  return base;
}

function fakeDb(opts: { selects?: unknown[][]; insertFailures?: Array<{ table: unknown; error: Error }> } = {}) {
  const state = { inserts: [] as WriteRec[], updates: [] as WriteRec[] };
  const pendingSelects = [...(opts.selects ?? [])];
  const pendingFailures = [...(opts.insertFailures ?? [])];
  let insertId = 500;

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
        const failIdx = pendingFailures.findIndex((f) => f.table === table);
        if (failIdx >= 0) {
          const [fail] = pendingFailures.splice(failIdx, 1);
          return Promise.reject(fail!.error);
        }
        const result = table === payments ? [{ insertId: ++insertId }] : [{}];
        return Promise.resolve(result);
      },
    }),
    update: (table: unknown) => ({
      set: (_set: unknown) => ({
        where: (where: unknown) => {
          state.updates.push({ table, set: where === undefined ? undefined : _set });
          return Promise.resolve([{ affectedRows: 1 }]);
        },
      }),
    }),
    execute: async () => [[]],
    state,
  };
  return db;
}

const USER = { id: 7, name: "Ahmed Hassan", username: "ahmedh", email: "ahmed@test.example.com", role: "user" };

const PUBLISHED_COURSE = {
  id: 3,
  slug: "intro-electrical",
  titleAr: "دورة التمديدات",
  titleEn: "Intro Electrical",
  price: "250.00",
  isPremium: true,
  isPublished: true,
};

const ACTIVE_PROMO = {
  id: 5,
  isActive: true,
  validFrom: new Date(Date.now() - 86_400_000),
  validUntil: null,
  maxUses: 100,
  usedCount: 3,
  maxUsesPerUser: 1,
  discountType: "percentage",
  discountValue: "20",
  isValidForAllCourses: true,
  courseIds: null,
};

let currentDb: ReturnType<typeof fakeDb>;

const call = (name: keyof typeof paymentRouter, args: { ctx?: unknown; input?: unknown } = {}) =>
  (paymentRouter[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: USER },
    input: args.input,
  });

beforeEach(() => {
  loggerMock.info.mockReset();
  loggerMock.warn.mockReset();
  loggerMock.error.mockReset();
  resolvePaymobRuntimeConfigMock.mockReset();
  getManualPaymentDetailsMock.mockReset();
  createIntentionMock.mockReset();
  createLegacyWalletCheckoutMock.mockReset();
  assertLivePaymobKeyForPaidIntentMock.mockReset().mockImplementation(() => undefined);
  currentDb = fakeDb();
  withTransactionMock.mockReset().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(currentDb));
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("payment.create — validation and guard branches", () => {
  it("unknown/unpublished course → NOT_FOUND before any write", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(call("create", { input: { courseId: 999, paymentMethod: "visa", idempotencyKey: "abcdefgh12" } }))
      .rejects.toMatchObject({ code: "NOT_FOUND", message: "Course not found" });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("replay with a persisted idempotency key returns the original transaction (duplicate:true, no insert)", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [{ id: 41, status: "pending", transactionId: "TXN-original" }]] });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; duplicate: boolean; transactionId: string };
    expect(result.success).toBe(true);
    expect(result.duplicate).toBe(true);
    expect(result.transactionId).toBe("TXN-original");
    expect(currentDb.state.inserts).toHaveLength(0);
    expect(createIntentionMock).not.toHaveBeenCalled();
  });

  it("an ACTIVE enrollment blocks a new purchase with CONFLICT", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], [{ id: 9, status: "active" }]] });
    await expect(call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12" } }))
      .rejects.toMatchObject({ code: "CONFLICT", message: "Already enrolled in this course" });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("a refunded (non-active) enrollment does NOT block the re-purchase lane", async () => {
    // Course, idempotency-miss, refunded enrollment, then paid flow proceeds:
    // the pending insert happens and the gateway intent is created.
    resolvePaymobRuntimeConfigMock.mockResolvedValue({
      secretKey: "egy_sk_test_ci_dummy_key",
      publicKey: "pk_test",
      hmacSecret: "hmac",
      apiKey: "api",
      cardIntegrationId: 11,
      walletIntegrationId: null,
      walletIframeId: null,
      baseUrl: "https://accept.paymob.com",
      frontendUrl: "https://test.example.com",
      webhookUrl: "https://test.example.com/api/paymob/webhook",
    });
    createIntentionMock.mockResolvedValue({
      intentionId: 1,
      paymobOrderId: 9099,
      clientSecret: "cs",
      checkoutUrl: "https://accept.paymob.com/unifiedcheckout/?clientSecret=cs",
    });
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], [{ id: 9, status: "refunded" }]] });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; requiresRedirect: boolean; paymentId: number; transactionId: string };
    expect(result.success).toBe(true);
    expect(result.requiresRedirect).toBe(true);
    expect(result.transactionId).toMatch(/^TXN-/);
    const paymentInsert = currentDb.state.inserts.find((i) => i.table === payments);
    expect(paymentInsert).toBeDefined();
    expect((paymentInsert!.values as Record<string, unknown>).status).toBe("pending");
    expect((paymentInsert!.values as Record<string, unknown>).provider).toBe("paymob");
  });
});

describe("payment.create — paid Paymob checkout (happy path + failure lanes)", () => {
  const completeConfig = {
    secretKey: "egy_sk_test_ci_dummy_key",
    publicKey: "pk_test",
    hmacSecret: "hmac",
    apiKey: "legacy-api-key",
    cardIntegrationId: 11,
    walletIntegrationId: 22,
    walletIframeId: 33,
    baseUrl: "https://accept.paymob.com",
    frontendUrl: "https://test.example.com",
    webhookUrl: "https://test.example.com/api/paymob/webhook",
  };

  beforeEach(() => {
    resolvePaymobRuntimeConfigMock.mockResolvedValue(completeConfig);
    createIntentionMock.mockResolvedValue({
      intentionId: 1,
      paymobOrderId: 9099,
      clientSecret: "cs",
      checkoutUrl: "https://accept.paymob.com/unifiedcheckout/?clientSecret=cs",
    });
  });

  it("card checkout: pending row persisted with idempotency metadata, intention created, paymobOrderId stored", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], []] });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", phoneNumber: "+201234567890" },
    })) as { success: boolean; paymentId: number; paymentUrl: string; transactionId: string; requiresRedirect: boolean };

    expect(result.success).toBe(true);
    expect(result.requiresRedirect).toBe(true);
    expect(result.paymentUrl).toContain("unifiedcheckout");
    expect(result.paymentId).toBe(501);

    const insert = currentDb.state.inserts.find((i) => i.table === payments)!;
    const values = insert.values as Record<string, unknown>;
    expect(values.metadata).toEqual({ idempotencyKey: "abcdefgh12" });
    expect(values.transactionId).toBe(result.transactionId);
    expect(values.amount).toBe("250.00");
    expect(values.phoneNumber).toBe("+201234567890");

    expect(createIntentionMock).toHaveBeenCalledTimes(1);
    const intentionArgs = createIntentionMock.mock.calls[0]![1] as Record<string, unknown>;
    const extras = intentionArgs.extras as Record<string, unknown>;
    expect(extras.payment_id).toBe(result.paymentId);
    expect(extras.course_id).toBe(3);
    expect(extras.user_id).toBe(USER.id);
    expect(extras.discount).toBeNull();
    expect(intentionArgs.specialReference).toBe(result.transactionId);
    expect(intentionArgs.redirectionUrl).toBe(
      `https://test.example.com/courses/intro-electrical?txn=${result.transactionId}`,
    );

    const orderUpdate = currentDb.state.updates.find((u) => u.table === payments);
    expect((orderUpdate!.set as Record<string, unknown>).paymobOrderId).toBe("9099");
  });

  it("wallet checkout dispatches to the legacy Accept flow instead of the Intention API", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], []] });
    createLegacyWalletCheckoutMock.mockResolvedValue({
      intentionId: 0,
      paymobOrderId: 4321,
      clientSecret: "",
      checkoutUrl: "https://accept.paymob.com/api/acceptance/iframes/33?payment_token=t",
    });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "wallet", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; paymentUrl: string };

    expect(createIntentionMock).not.toHaveBeenCalled();
    expect(createLegacyWalletCheckoutMock).toHaveBeenCalledTimes(1);
    expect(result.paymentUrl).toContain("iframes/33");
    const orderUpdate = currentDb.state.updates.find((u) => u.table === payments);
    expect((orderUpdate!.set as Record<string, unknown>).paymobOrderId).toBe("4321");
  });

  it("gateway failure marks the pending row failed and rethrows PRECONDITION_FAILED with the gateway detail", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], []] });
    createIntentionMock.mockRejectedValue(new Error("Paymob intention failed: Integration does not exist"));
    await expect(call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12" } }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "Paymob intention failed: Integration does not exist" });
    const failUpdate = currentDb.state.updates.find((u) => u.table === payments);
    expect((failUpdate!.set as Record<string, unknown>).status).toBe("failed");
  });

  it("incomplete gateway config → PRECONDITION_FAILED listing the missing items, before any Paymob call", async () => {
    resolvePaymobRuntimeConfigMock.mockResolvedValue({
      ...completeConfig,
      cardIntegrationId: null,
      walletIntegrationId: null,
      walletIframeId: null,
    });
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], []] });
    const err = await call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12" } }).then(
      () => null,
      (e: unknown) => e as TRPCError,
    );
    expect(err).toBeInstanceOf(TRPCError);
    expect((err as TRPCError).code).toBe("PRECONDITION_FAILED");
    expect((err as TRPCError).message).toContain("Payment gateway is not fully configured");
    expect((err as TRPCError).message).toContain("at least one Integration ID");
    expect(currentDb.state.inserts).toHaveLength(0);
    expect(createIntentionMock).not.toHaveBeenCalled();
  });

  it("test-key guard refusal for a PAID electronic intent is rethrown after a loud log", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], []] });
    assertLivePaymobKeyForPaidIntentMock.mockImplementation(() => {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "gateway misconfiguration detected" });
    });
    await expect(call("create", { input: { courseId: 3, paymentMethod: "wallet", idempotencyKey: "abcdefgh12" } }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "gateway misconfiguration detected" });
    expect(loggerMock.error).toHaveBeenCalledWith(
      "[Payments] Refused Paymob intent: TEST secret key configured in production",
    );
    expect(currentDb.state.inserts).toHaveLength(0);
  });
});

describe("payment.create — free enrollment engine", () => {
  const FREE_COURSE = { ...PUBLISHED_COURSE, price: "0.00" };

  it("free course enrolls immediately: free ledger row + enrollment + studentCount bump, no gateway call", async () => {
    currentDb = fakeDb({ selects: [[FREE_COURSE], [], []] });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "wallet", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; transactionId: string; paymentId: number; requiresRedirect: boolean; message: string };

    expect(result.success).toBe(true);
    expect(result.requiresRedirect).toBe(false);
    expect(result.message).toBe("Enrolled successfully!");
    expect(result.transactionId).toMatch(/^FREE-/);
    expect(result.paymentId).toBe(501);

    const ledger = currentDb.state.inserts.find((i) => i.table === payments)!;
    const ledgerValues = ledger.values as Record<string, unknown>;
    expect(ledgerValues.provider).toBe("free");
    expect(ledgerValues.paymentMethod).toBe("free");
    expect(ledgerValues.status).toBe("completed");
    expect(ledgerValues.currency).toBe("EGP");

    const enrollmentInsert = currentDb.state.inserts.find((i) => i.table === enrollments);
    expect(enrollmentInsert).toBeDefined();
    const courseUpdate = currentDb.state.updates.find((u) => u.table === courses);
    expect(courseUpdate).toBeDefined();
    expect(Object.keys(courseUpdate!.set as Record<string, unknown>)).toContain("studentCount");

    expect(createIntentionMock).not.toHaveBeenCalled();
    expect(assertLivePaymobKeyForPaidIntentMock).not.toHaveBeenCalled();
  });

  it("a drifted/broken payments ledger NEVER blocks free access — enrollment continues and the cause chain is logged", async () => {
    const root = new Error("ECONNRESET on insert");
    const middle = new Error("Failed query: insert into payments");
    (middle as Error & { cause?: unknown }).cause = root;
    // The production chain: drizzle wraps the driver error two levels deep —
    // the errno code lives on the FIRST cause, which is where the walker starts.
    (middle as Error & { code?: string }).code = "ER_NO_DEFAULT_FOR_FIELD";
    const top = new Error("drizzle insert failed");
    (top as Error & { cause?: unknown }).cause = middle;
    currentDb = fakeDb({
      selects: [[FREE_COURSE], [], []],
      insertFailures: [{ table: payments, error: top }],
    });

    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "wallet", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; paymentId: number };

    expect(result.success).toBe(true);
    expect(result.paymentId).toBe(0); // ledger write failed — enrollment is the product promise
    const enrollmentInsert = currentDb.state.inserts.find((i) => i.table === enrollments);
    expect(enrollmentInsert).toBeDefined();
    expect(loggerMock.error).toHaveBeenCalledWith(
      "[Payments] FREE-enroll ledger write failed — enrollment continues (free access is a product promise)",
      expect.objectContaining({
        userId: USER.id,
        courseId: 3,
        causeChain: expect.stringContaining("ER_NO_DEFAULT_FOR_FIELD"),
      }),
    );
  });

  it("re-purchase of a free course REACTIVATES the existing enrollment row instead of inserting", async () => {
    // 4 selects: course, idempotency-miss, already-enrolled guard (empty),
    // then the enrollment-existence lookup inside enrollInFreeCourse.
    currentDb = fakeDb({ selects: [[FREE_COURSE], [], [], [{ id: 33, status: "refunded" }]] });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "wallet", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean };

    expect(result.success).toBe(true);
    expect(currentDb.state.inserts.find((i) => i.table === enrollments)).toBeUndefined();
    const enrollUpdate = currentDb.state.updates.find((u) => u.table === enrollments);
    expect((enrollUpdate!.set as Record<string, unknown>).status).toBe("active");
    expect(currentDb.state.updates.find((u) => u.table === courses)).toBeUndefined(); // no second student bump
  });
});

describe("payment.create — promo discount lanes", () => {
  beforeEach(() => {
    resolvePaymobRuntimeConfigMock.mockResolvedValue({
      secretKey: "egy_sk_test_ci_dummy_key",
      publicKey: "pk_test",
      hmacSecret: "hmac",
      apiKey: "legacy-api-key",
      cardIntegrationId: 11,
      walletIntegrationId: null,
      walletIframeId: null,
      baseUrl: "https://accept.paymob.com",
      frontendUrl: "https://test.example.com",
      webhookUrl: "https://test.example.com/api/paymob/webhook",
    });
    createIntentionMock.mockResolvedValue({
      intentionId: 1,
      paymobOrderId: 9099,
      clientSecret: "cs",
      checkoutUrl: "https://accept.paymob.com/unifiedcheckout/?clientSecret=cs",
    });
  });

  it("percentage promo: discount computed under FOR UPDATE lock, recorded in the row and usage booked in-tx", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], [], [ACTIVE_PROMO], []] });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", promoCodeId: 5 },
    })) as { success: boolean; paymentId: number };

    expect(result.success).toBe(true);
    const insert = currentDb.state.inserts.find((i) => i.table === payments)!;
    const values = insert.values as Record<string, unknown>;
    expect(values.amount).toBe("200"); // finalAmount = 250 - 50
    expect(values.discountAmount).toBe("50.00");
    expect(values.promoCodeId).toBe(5);

    const usageInsert = currentDb.state.inserts.find((i) => i.table === promoCodeUsage)!;
    expect(usageInsert.values).toMatchObject({ promoCodeId: 5, userId: USER.id, paymentId: result.paymentId });
    const promoUpdate = currentDb.state.updates.find((u) => u.table === promoCodes);
    expect(promoUpdate).toBeDefined();
    expect(Object.keys(promoUpdate!.set as Record<string, unknown>)).toContain("usedCount");

    const extras = (createIntentionMock.mock.calls[0]![1] as Record<string, unknown>).extras as Record<string, unknown>;
    expect(extras.discount).toBe("50.00");
  });

  it("an invalid/inactive promo → BAD_REQUEST with the Arabic expiry message, before any write", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], [], [{ ...ACTIVE_PROMO, isActive: false }], []] });
    await expect(
      call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", promoCodeId: 5 } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "كود الخصم غير صالح أو منتهي الصلاحية" });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("an expired promo (validUntil in the past) is rejected", async () => {
    currentDb = fakeDb({
      selects: [
        [PUBLISHED_COURSE],
        [],
        [],
        [{ ...ACTIVE_PROMO, validUntil: new Date(Date.now() - 86_400_000) }],
        [],
      ],
    });
    await expect(
      call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", promoCodeId: 5 } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a course-scoped promo that does not include the requested course is rejected", async () => {
    currentDb = fakeDb({
      selects: [[PUBLISHED_COURSE], [], [], [{ ...ACTIVE_PROMO, isValidForAllCourses: false, courseIds: [99] }], []],
    });
    await expect(
      call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", promoCodeId: 5 } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("the per-user usage cap (FOR UPDATE count) stops a repeat use", async () => {
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], [], [ACTIVE_PROMO], [{ id: 71 }]] });
    await expect(
      call("create", { input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", promoCodeId: 5 } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a 100%-off promo turns the paid course into a free enrollment and books usage against the free payment", async () => {
    currentDb = fakeDb({
      selects: [[PUBLISHED_COURSE], [], [], [{ ...ACTIVE_PROMO, discountType: "fixed", discountValue: "250" }], []],
    });
    const result = (await call("create", {
      input: { courseId: 3, paymentMethod: "visa", idempotencyKey: "abcdefgh12", promoCodeId: 5 },
    })) as { success: boolean; transactionId: string; paymentId: number; requiresRedirect: boolean };

    expect(result.requiresRedirect).toBe(false);
    expect(result.transactionId).toMatch(/^FREE-/);
    const usageInsert = currentDb.state.inserts.find((i) => i.table === promoCodeUsage)!;
    expect(usageInsert.values).toMatchObject({ promoCodeId: 5, userId: USER.id, paymentId: result.paymentId });
    expect((usageInsert.values as Record<string, unknown>).paymentId).toBeGreaterThan(0);
    expect(createIntentionMock).not.toHaveBeenCalled();
  });
});

describe("payment.createManual", () => {
  const channelDetails = {
    enabled: true,
    vodafoneCashNumber: "01001234567",
    instapayHandle: "",
    bankTransferDetails: "",
    notesAr: "",
    notesEn: "",
    paymobPublicKey: "",
    paymobIntegrationCard: "",
    paymobIntegrationWallet: "",
    paymobWalletIframe: "",
  };

  it("unconfigured manual channel → BAD_REQUEST before any write", async () => {
    getManualPaymentDetailsMock.mockResolvedValue({ ...channelDetails, enabled: false });
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE]] });
    await expect(
      call("createManual", { input: { courseId: 3, paymentMethod: "vodafone_cash", idempotencyKey: "abcdefgh12" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Selected manual payment channel is not available." });
    expect(currentDb.state.inserts).toHaveLength(0);
  });

  it("paid manual checkout writes a pending manual row (provider manual, reference in metadata) awaiting admin approval", async () => {
    getManualPaymentDetailsMock.mockResolvedValue(channelDetails);
    currentDb = fakeDb({ selects: [[PUBLISHED_COURSE], [], []] });
    const result = (await call("createManual", {
      input: {
        courseId: 3,
        paymentMethod: "vodafone_cash",
        idempotencyKey: "abcdefgh12",
        phoneNumber: "+201234567890",
        reference: "  TRX-777  ",
      },
    })) as { success: boolean; transactionId: string; paymentId: number; requiresAdminApproval: boolean };

    expect(result.success).toBe(true);
    expect(result.requiresAdminApproval).toBe(true);
    expect(result.transactionId).toMatch(/^MANUAL-/);
    const insert = currentDb.state.inserts.find((i) => i.table === payments)!;
    const values = insert.values as Record<string, unknown>;
    expect(values.provider).toBe("manual");
    expect(values.status).toBe("pending");
    expect(values.metadata).toEqual({ reference: "TRX-777", idempotencyKey: "abcdefgh12" });
  });

  it("a CONCURRENT replay (ER_DUP_ENTRY from the unique index) returns the winner's transactionId", async () => {
    getManualPaymentDetailsMock.mockResolvedValue(channelDetails);
    currentDb = fakeDb({
      selects: [[PUBLISHED_COURSE], [], [], [{ id: 9, status: "pending", transactionId: "MANUAL-existing" }]],
      insertFailures: [{ table: payments, error: Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" }) }],
    });
    const result = (await call("createManual", {
      input: { courseId: 3, paymentMethod: "vodafone_cash", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; duplicate: boolean; transactionId: string };

    expect(result.duplicate).toBe(true);
    expect(result.transactionId).toBe("MANUAL-existing");
    // Only the failed insert was attempted — no second payment row was minted.
    expect(currentDb.state.inserts.filter((i) => i.table === payments)).toHaveLength(1);
  });

  it("free course manual enroll completes instantly without admin approval", async () => {
    getManualPaymentDetailsMock.mockResolvedValue(channelDetails);
    currentDb = fakeDb({ selects: [[{ ...PUBLISHED_COURSE, price: "0.00" }], [], []] });
    const result = (await call("createManual", {
      input: { courseId: 3, paymentMethod: "vodafone_cash", idempotencyKey: "abcdefgh12" },
    })) as { success: boolean; transactionId: string; requiresAdminApproval?: boolean };

    expect(result.success).toBe(true);
    expect(result.transactionId).toMatch(/^FREE-/);
    expect(result.requiresAdminApproval).toBeUndefined();
    expect(currentDb.state.inserts.find((i) => i.table === enrollments)).toBeDefined();
  });
});

describe("payment.read procedures", () => {
  it("history returns the user's payment rows (query returned directly, ordered by createdAt)", async () => {
    const rows = [{ id: 1, status: "completed", amount: "250.00" }];
    currentDb = fakeDb({ selects: [rows] });
    const result = (await call("history")) as unknown[];
    expect(result).toEqual(rows);
  });

  it("verify returns the user's own transaction record", async () => {
    const row = { id: 4, transactionId: "TXN-x", status: "completed" };
    currentDb = fakeDb({ selects: [[row]] });
    const result = (await call("verify", { input: { transactionId: "TXN-x" } })) as Record<string, unknown>;
    expect(result).toEqual(row);
  });

  it("verify returns null when no row matches (other users' transactions stay invisible)", async () => {
    currentDb = fakeDb({ selects: [[]] });
    const result = (await call("verify", { input: { transactionId: "TXN-unknown" } }));
    expect(result).toBeNull();
  });

  it("isConfigured hides mode/missing from anonymous callers but reports per-method availability", async () => {
    resolvePaymobRuntimeConfigMock.mockResolvedValue({
      secretKey: "egy_sk_test_ci_dummy_key",
      publicKey: "pk",
      hmacSecret: "hmac",
      apiKey: "api",
      cardIntegrationId: 11,
      walletIntegrationId: 22,
      walletIframeId: 33,
      baseUrl: "",
      frontendUrl: "",
      webhookUrl: "",
    });
    const result = (await call("isConfigured", { ctx: { user: undefined } })) as {
      configured: boolean;
      mode?: string;
      missing?: string[];
      methods: { card: boolean; wallet: boolean };
    };
    expect(result.configured).toBe(true);
    expect(result.mode).toBeUndefined();
    expect(result.missing).toBeUndefined();
    expect(result.methods).toEqual({ card: true, wallet: true });
  });

  it("isConfigured gives the admin the full diagnostics (test-mode detection + missing list)", async () => {
    resolvePaymobRuntimeConfigMock.mockResolvedValue({
      secretKey: "egy_sk_test_ci_dummy_key",
      publicKey: "",
      hmacSecret: "",
      apiKey: "",
      cardIntegrationId: null,
      walletIntegrationId: null,
      walletIframeId: null,
      baseUrl: "",
      frontendUrl: "",
      webhookUrl: "",
    });
    const result = (await call("isConfigured", { ctx: { user: { ...USER, role: "admin" } } })) as {
      configured: boolean;
      mode?: string;
      missing?: string[];
      methods: { card: boolean; wallet: boolean };
    };
    expect(result.configured).toBe(false);
    expect(result.mode).toBe("test");
    expect(result.missing).toContain("PAYMOB_HMAC_SECRET");
    expect(result.missing).toContain("at least one Integration ID (env PAYMOB_INTEGRATION_CARD / PAYMOB_INTEGRATION_WALLET or dashboard settings paymob_integration_card / paymob_integration_wallet)");
    expect(result.missing!.length).toBeGreaterThanOrEqual(3);
    expect(result.methods).toEqual({ card: false, wallet: false });
  });

  it("manualDetails proxies the admin-editable transfer details", async () => {
    const details = { enabled: true, vodafoneCashNumber: "01001234567" };
    getManualPaymentDetailsMock.mockResolvedValue(details);
    const result = (await call("manualDetails", { ctx: { user: undefined } })) as typeof details;
    expect(result).toEqual(details);
  });
});
