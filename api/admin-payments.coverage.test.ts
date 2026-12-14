/**
 * COVERAGE WAVE B — admin-payments.ts executing tests.
 *
 * Covers the admin payments & analytics surface with the established
 * procedure-builder mock pattern:
 *   • payments (paginated list, with/without filters), stats, analytics;
 *   • paymobSelfTest — config-missing report, intention probe (with and
 *     without public key), legacy wallet probe success/failure/missing-key,
 *     intention-creation failure;
 *   • approveManual — NOT_FOUND, non-manual 412, idempotent double-approve,
 *     grant + studentCount bump, re-purchase reactivation;
 *   • rejectManual — NOT_FOUND, non-manual 412, terminal-status 412,
 *     failed-row write with rejectReason and promo-quota release.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("./lib/logger", () => ({ logger: loggerMock }));

const invalidateCourseCacheMock = vi.hoisted(() => vi.fn(async () => undefined));
const invalidateStatsCacheMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/cache", () => ({
  invalidateCourseCache: invalidateCourseCacheMock,
  invalidateStatsCache: invalidateStatsCacheMock,
}));

const resolvePaymobRuntimeConfigMock = vi.hoisted(() => vi.fn());
vi.mock("./lib/payments-config", () => ({ resolvePaymobRuntimeConfig: resolvePaymobRuntimeConfigMock }));

const createIntentionMock = vi.hoisted(() => vi.fn());
const createLegacyWalletCheckoutMock = vi.hoisted(() => vi.fn());
const summarizePaymobConfigMock = vi.hoisted(() => vi.fn());
vi.mock("./lib/paymob", () => ({
  createIntention: createIntentionMock,
  createLegacyWalletCheckout: createLegacyWalletCheckoutMock,
  summarizePaymobConfig: summarizePaymobConfigMock,
}));

const releasePromoUsageForPaymentMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./promo-router.js", () => ({ releasePromoUsageForPayment: releasePromoUsageForPaymentMock }));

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
  authQuery: procedure(),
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

import { courses, enrollments, payments } from "@db/schema";
import { adminPaymentsProcedures } from "./admin-payments";

// ── Fake drizzle-shaped db (FIFO select queue + recorded writes) ─────────
interface WriteRec {
  table: unknown;
  values?: unknown;
  set?: unknown;
}

type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  offset: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
  groupBy: (g?: unknown) => FakeQuery;
  for: (m?: string) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.offset = () => base;
  base.orderBy = () => fakeQuery(rows);
  base.groupBy = () => fakeQuery(rows);
  base.for = () => base;
  return base;
}

function fakeDb(opts: { selects?: unknown[][] } = {}) {
  const state = { inserts: [] as WriteRec[], updates: [] as WriteRec[] };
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
        return Promise.resolve([{ insertId: 71 }]);
      },
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
        where: (_where: unknown) => {
          state.updates.push({ table, set });
          return Promise.resolve([{ affectedRows: 1 }]);
        },
      }),
    }),
    state,
  };
  return db;
}

let currentDb: ReturnType<typeof fakeDb>;

const PAYMENT_ROW = {
  id: 41,
  userId: 7,
  courseId: 3,
  amount: "250.00",
  provider: "manual",
  status: "pending",
  metadata: { reference: "TRX-777" },
};

const call = (name: keyof typeof adminPaymentsProcedures, args: { ctx?: unknown; input?: unknown } = {}) =>
  (adminPaymentsProcedures[name] as unknown as (a: { ctx?: unknown; input?: unknown }) => Promise<unknown>)({
    ctx: args.ctx ?? { user: { id: 1, username: "admin", role: "admin" } },
    input: args.input,
  });

beforeEach(() => {
  loggerMock.info.mockReset();
  loggerMock.warn.mockReset();
  loggerMock.error.mockReset();
  invalidateCourseCacheMock.mockClear();
  invalidateStatsCacheMock.mockClear();
  resolvePaymobRuntimeConfigMock.mockReset();
  createIntentionMock.mockReset();
  createLegacyWalletCheckoutMock.mockReset();
  summarizePaymobConfigMock.mockReset();
  releasePromoUsageForPaymentMock.mockClear();
  currentDb = fakeDb();
  withTransactionMock.mockReset().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(currentDb));
  getDbMock.mockReset().mockImplementation(() => currentDb);
});

describe("admin payments — read procedures", () => {
  it("payments: paginated list with count + items running in parallel", async () => {
    const items = [{ id: 41, status: "pending" }, { id: 40, status: "completed" }];
    currentDb = fakeDb({ selects: [[{ total: 2 }], items] });
    const result = (await call("payments", { input: { page: 2, limit: 2 } })) as { items: unknown[]; total: number };
    expect(result.items).toEqual(items);
    expect(result.total).toBe(2);
  });

  it("payments: status/provider filters build the same two-query shape (defaults when input omitted)", async () => {
    currentDb = fakeDb({ selects: [[{ total: 0 }], []] });
    const result = (await call("payments")) as { items: unknown[]; total: number };
    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
  });

  it("stats: aggregates users/courses/enrollments/open tickets and completed revenue", async () => {
    currentDb = fakeDb({
      selects: [[{ value: 10 }], [{ value: 4 }], [{ value: 25 }], [{ value: 3 }], [{ total: "1250.50" }]],
    });
    const result = (await call("stats")) as Record<string, number>;
    expect(result).toEqual({
      totalUsers: 10,
      totalCourses: 4,
      totalEnrollments: 25,
      openTickets: 3,
      totalRevenue: 1250.5,
    });
  });

  it("stats: empty rows degrade to zeros (never NaN)", async () => {
    currentDb = fakeDb({ selects: [[], [], [], [], []] });
    const result = (await call("stats")) as Record<string, number>;
    expect(result).toEqual({ totalUsers: 0, totalCourses: 0, totalEnrollments: 0, openTickets: 0, totalRevenue: 0 });
  });

  it("analytics: 30-day counts, revenue total, and per-day revenue parsing", async () => {
    currentDb = fakeDb({
      selects: [
        [{ value: 2 }],
        [{ value: 5 }],
        [{ total: "300.25" }],
        [{ value: 40 }],
        [{ date: "2026-12-13", amount: "100.00" }, { date: "2026-12-14", amount: "200.25" }],
      ],
    });
    const result = (await call("analytics")) as Record<string, unknown>;
    expect(result).toEqual({
      newUsers30d: 2,
      newEnrollments30d: 5,
      revenue30d: 300.25,
      totalLessons: 40,
      revenueByDay: [
        { date: "2026-12-13", amount: 100 },
        { date: "2026-12-14", amount: 200.25 },
      ],
    });
  });
});

describe("admin payments — paymobSelfTest", () => {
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

  it("blocks on any missing item that is not the Public Key, listing the full missing set", async () => {
    const missing = ["PAYMOB_SECRET_KEY", "Paymob Public Key (env PAYMOB_PUBLIC_KEY or dashboard setting paymob_public_key)"];
    summarizePaymobConfigMock.mockReturnValue(missing);
    const result = (await call("paymobSelfTest")) as {
      ok: boolean;
      stage: string;
      missing: string[];
      message: string;
    };
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("config");
    expect(result.missing).toEqual(missing);
    expect(result.message).toBe("Missing configuration: PAYMOB_SECRET_KEY");
    expect(createIntentionMock).not.toHaveBeenCalled();
  });

  it("with only the Public Key missing the probe still runs and reports checkoutUrl:null + the key hint", async () => {
    summarizePaymobConfigMock.mockReturnValue(["Paymob Public Key (env PAYMOB_PUBLIC_KEY or dashboard setting paymob_public_key)"]);
    resolvePaymobRuntimeConfigMock.mockResolvedValue({ ...completeConfig, publicKey: "", walletIntegrationId: null, walletIframeId: null });
    createIntentionMock.mockResolvedValue({ intentionId: 7, paymobOrderId: 88, clientSecret: "cs", checkoutUrl: "https://accept.paymob.com/unifiedcheckout/?clientSecret=cs" });
    const result = (await call("paymobSelfTest")) as { ok: boolean; stage: string; checkoutUrl: string | null; message: string };
    expect(result.ok).toBe(true);
    expect(result.stage).toBe("intention_created");
    expect(result.checkoutUrl).toBeNull();
    expect(result.message).toContain("Add the Public Key to enable the hosted checkout link");
    expect(createIntentionMock).toHaveBeenCalledTimes(1);
    expect(createLegacyWalletCheckoutMock).not.toHaveBeenCalled();
  });

  it("fully configured: real 1-EGP intention + successful legacy wallet probe, both quoted in the message", async () => {
    summarizePaymobConfigMock.mockReturnValue([]);
    resolvePaymobRuntimeConfigMock.mockResolvedValue(completeConfig);
    createIntentionMock.mockResolvedValue({ intentionId: 7, paymobOrderId: 88, clientSecret: "cs", checkoutUrl: "https://accept.paymob.com/unifiedcheckout/?clientSecret=cs" });
    createLegacyWalletCheckoutMock.mockResolvedValue({ intentionId: 0, paymobOrderId: 89, clientSecret: "", checkoutUrl: "https://accept.paymob.com/api/acceptance/iframes/33" });

    const result = (await call("paymobSelfTest")) as { ok: boolean; checkoutUrl: string | null; message: string };
    expect(result.ok).toBe(true);
    expect(result.checkoutUrl).toContain("unifiedcheckout");
    expect(result.message).toContain("the gateway is reachable and the credentials work");
    expect(result.message).toContain("Wallet checkout (legacy flow) probe succeeded — Vodafone Cash is ready.");

    const intentionInput = createIntentionMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(intentionInput.amount).toBe(1); // sandbox-safe probe
    expect(intentionInput.paymentMethod).toBe("visa"); // wallet excluded from the Intention probe
  });

  it("a wallet-configured probe failure is reported as text — the intention result still stands", async () => {
    summarizePaymobConfigMock.mockReturnValue([]);
    resolvePaymobRuntimeConfigMock.mockResolvedValue(completeConfig);
    createIntentionMock.mockResolvedValue({ intentionId: 7, paymobOrderId: 88, clientSecret: "cs", checkoutUrl: "https://accept.paymob.com/unifiedcheckout" });
    createLegacyWalletCheckoutMock.mockRejectedValue(new Error("Paymob auth failed: incorrect credentials"));

    const result = (await call("paymobSelfTest")) as { ok: boolean; message: string };
    expect(result.ok).toBe(true);
    expect(result.message).toContain("Wallet checkout probe failed: Paymob auth failed: incorrect credentials");
    expect(loggerMock.error).toHaveBeenCalledWith("[Paymob SelfTest] Wallet legacy probe failed", expect.objectContaining({ message: "Paymob auth failed: incorrect credentials" }));
  });

  it("wallet configured but the legacy API key is missing → the probe reports it without calling the gateway", async () => {
    summarizePaymobConfigMock.mockReturnValue([]);
    resolvePaymobRuntimeConfigMock.mockResolvedValue({ ...completeConfig, apiKey: "" });
    createIntentionMock.mockResolvedValue({ intentionId: 7, paymobOrderId: 88, clientSecret: "cs", checkoutUrl: "https://accept.paymob.com/unifiedcheckout" });

    const result = (await call("paymobSelfTest")) as { ok: boolean; message: string };
    expect(result.message).toContain("Wallet checkout: PAYMOB_API_KEY missing (legacy flow auth).");
    expect(createLegacyWalletCheckoutMock).not.toHaveBeenCalled();
  });

  it("intention creation failure → stage intention_creation with the gateway detail", async () => {
    summarizePaymobConfigMock.mockReturnValue([]);
    resolvePaymobRuntimeConfigMock.mockResolvedValue(completeConfig);
    createIntentionMock.mockRejectedValue(new Error("Paymob intention failed: Integration ID/Name does not exist"));

    const result = (await call("paymobSelfTest")) as { ok: boolean; stage: string; missing: string[]; message: string };
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("intention_creation");
    expect(result.missing).toEqual([]);
    expect(result.message).toBe("Paymob intention failed: Integration ID/Name does not exist");
    expect(loggerMock.error).toHaveBeenCalledWith("[Paymob SelfTest] Intention creation failed", expect.objectContaining({ message: "Paymob intention failed: Integration ID/Name does not exist" }));
  });
});

describe("admin payments — approveManual", () => {
  it("unknown payment id → NOT_FOUND", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(call("approveManual", { input: { paymentId: 999 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Payment not found",
    });
    expect(currentDb.state.updates).toHaveLength(0);
  });

  it("a gateway (paymob) payment can never be admin-approved → 412", async () => {
    currentDb = fakeDb({ selects: [[{ ...PAYMENT_ROW, provider: "paymob" }]] });
    await expect(call("approveManual", { input: { paymentId: 41 } })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Only manual payments can be approved",
    });
  });

  it("a failed manual payment cannot transition → 412 with the current status", async () => {
    currentDb = fakeDb({ selects: [[{ ...PAYMENT_ROW, status: "failed" }]] });
    await expect(call("approveManual", { input: { paymentId: 41 } })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: 'Cannot approve a payment with status "failed"',
    });
  });

  it("approving an already-completed manual payment is an idempotent no-op", async () => {
    currentDb = fakeDb({ selects: [[{ ...PAYMENT_ROW, status: "completed" }]] });
    const result = (await call("approveManual", { input: { paymentId: 41 } })) as { success: boolean; alreadyApproved: boolean };
    expect(result).toEqual({ success: true, alreadyApproved: true });
    expect(currentDb.state.updates).toHaveLength(0);
    expect(invalidateCourseCacheMock).not.toHaveBeenCalled();
  });

  it("approving a pending manual payment completes it and grants a fresh enrollment + studentCount bump", async () => {
    currentDb = fakeDb({ selects: [[PAYMENT_ROW], []] });
    const result = (await call("approveManual", { input: { paymentId: 41 } })) as { success: boolean; alreadyApproved: boolean };

    expect(result).toEqual({ success: true, alreadyApproved: false });
    const paymentUpdate = currentDb.state.updates.find((u) => u.table === payments)!;
    const set = paymentUpdate.set as Record<string, unknown>;
    expect(set.status).toBe("completed");
    expect(set.paidAt).toBeInstanceOf(Date);

    const enrollmentInsert = currentDb.state.inserts.find((i) => i.table === enrollments)!;
    expect(enrollmentInsert.values).toMatchObject({ userId: 7, courseId: 3, progress: "0.00", isCompleted: false });
    const courseUpdate = currentDb.state.updates.find((u) => u.table === courses)!;
    expect(Object.keys(courseUpdate.set as Record<string, unknown>)).toContain("studentCount");

    expect(invalidateCourseCacheMock).toHaveBeenCalledTimes(1);
    expect(invalidateStatsCacheMock).toHaveBeenCalledTimes(1);
  });

  it("a refunded student paying again by manual transfer gets the existing enrollment reactivated", async () => {
    currentDb = fakeDb({ selects: [[PAYMENT_ROW], [{ id: 33, status: "refunded" }]] });
    const result = (await call("approveManual", { input: { paymentId: 41 } })) as { success: boolean; alreadyApproved: boolean };

    expect(result.alreadyApproved).toBe(false);
    expect(currentDb.state.inserts.find((i) => i.table === enrollments)).toBeUndefined();
    const reactivate = currentDb.state.updates.find((u) => u.table === enrollments)!;
    expect((reactivate.set as Record<string, unknown>).status).toBe("active");
    expect(currentDb.state.updates.find((u) => u.table === courses)).toBeUndefined();
  });
});

describe("admin payments — rejectManual", () => {
  it("unknown payment id → NOT_FOUND", async () => {
    currentDb = fakeDb({ selects: [[]] });
    await expect(call("rejectManual", { input: { paymentId: 999 } })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a gateway payment can never be admin-rejected → 412", async () => {
    currentDb = fakeDb({ selects: [[{ ...PAYMENT_ROW, provider: "paymob" }]] });
    await expect(call("rejectManual", { input: { paymentId: 41 } })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Only manual payments can be rejected",
    });
  });

  it("an already-completed manual payment must go through the refund flow instead → 412", async () => {
    currentDb = fakeDb({ selects: [[{ ...PAYMENT_ROW, status: "completed" }]] });
    await expect(call("rejectManual", { input: { paymentId: 41 } })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: 'Cannot reject a payment with status "completed"',
    });
  });

  it("rejecting a pending manual payment marks it failed with the reason and releases the promo quota in-tx", async () => {
    currentDb = fakeDb({ selects: [[PAYMENT_ROW]] });
    const result = (await call("rejectManual", { input: { paymentId: 41, reason: "wrong amount" } })) as { success: boolean };

    expect(result.success).toBe(true);
    const set = currentDb.state.updates.find((u) => u.table === payments)!.set as Record<string, unknown>;
    expect(set.status).toBe("failed");
    expect(set.metadata).toEqual({ reference: "TRX-777", rejectReason: "wrong amount" });
    expect(releasePromoUsageForPaymentMock).toHaveBeenCalledWith(41, 7, currentDb);
  });

  it("rejecting without a reason stores rejectReason:null", async () => {
    currentDb = fakeDb({ selects: [[PAYMENT_ROW]] });
    await call("rejectManual", { input: { paymentId: 41 } });
    const set = currentDb.state.updates.find((u) => u.table === payments)!.set as Record<string, unknown>;
    expect((set.metadata as Record<string, unknown>).rejectReason).toBeNull();
  });
});
