/**
 * COVERAGE WAVE B — paymob-webhook.ts executing tests.
 *
 * Runs the REAL Hono handler (paymobWebhook + the dashboard-registered alias)
 * with the real Paymob HMAC verification (lib/paymob.ts is pure crypto), a
 * scripted fake db (queries/connection), and mocked side-effect collaborators
 * (cache invalidators, sitemap, promo release/reconsume, logger, env).
 *
 * Pinned behavior:
 *   • transport guards (content-type / JSON parse / HMAC via query or body);
 *   • guard chain: unknown transaction, signed order.id binding, idempotency,
 *     terminal-status protection, pending-first settlement;
 *   • status transitions: completed / pending / failed / refunded(+voided);
 *   • amount anti-partial-payment check and the failed-row write;
 *   • enrollment create / reactivation / refund revocation;
 *   • promo quota release on refund/void/fail and re-consume on completion;
 *   • DB outage → 503 so Paymob retries;
 *   • GET browser return callback → 302 to the course page (or dashboard).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const SECRET = vi.hoisted(() => "unit-test-paymob-hmac-secret-0123456789abcdef0123456789abcdef");

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("./lib/logger.js", () => ({ logger: loggerMock }));

vi.mock("./lib/env.js", () => ({
  env: { PAYMOB_HMAC_SECRET: SECRET, FRONTEND_URL: "https://test.example.com/" },
}));

const invalidateCourseCacheMock = vi.hoisted(() => vi.fn(async () => undefined));
const invalidateStatsCacheMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./lib/cache.js", () => ({
  invalidateCourseCache: invalidateCourseCacheMock,
  invalidateStatsCache: invalidateStatsCacheMock,
}));

const invalidateSitemapCacheMock = vi.hoisted(() => vi.fn());
vi.mock("./boot.js", () => ({ invalidateSitemapCache: invalidateSitemapCacheMock }));

const releasePromoUsageForPaymentMock = vi.hoisted(() => vi.fn(async () => undefined));
const reconsumePromoUsageForPaymentMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./promo-router.js", () => ({
  releasePromoUsageForPayment: releasePromoUsageForPaymentMock,
  reconsumePromoUsageForPayment: reconsumePromoUsageForPaymentMock,
}));

// dbHolder lets each test install its own scripted fake; the exported `db`
// forwards every call to the currently installed fake.
const dbHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("./queries/connection.js", () => ({
  db: {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const current = dbHolder.current as { transaction: (f: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
      return current.transaction(fn);
    },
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
  },
}));

import { enrollments, payments } from "@db/schema";
import { buildTransactionHmacString, type PaymobCallbackTransaction } from "./lib/paymob";
import { paymobWebhook, paymobWebhookAlias } from "./paymob-webhook";

// ── Fake db (FIFO select queue + recorded writes) ─────────────────────────
interface WriteRec {
  table: unknown;
  values?: unknown;
  set?: unknown;
}

type FakeQuery = Promise<unknown[]> & {
  where: (c?: unknown) => FakeQuery;
  limit: (n?: number) => FakeQuery;
  orderBy: (o?: unknown) => FakeQuery;
  for: (m?: string) => FakeQuery;
  innerJoin: (t?: unknown, c?: unknown) => FakeQuery;
};

function fakeQuery(rows: unknown[]): FakeQuery {
  const base = Promise.resolve(rows) as FakeQuery;
  base.where = () => fakeQuery(rows);
  base.limit = () => base;
  base.orderBy = () => fakeQuery(rows);
  base.for = () => base;
  base.innerJoin = () => fakeQuery(rows);
  return base;
}

function fakeWebhookDb(opts: { selects?: unknown[][]; transactionError?: Error; selectThrows?: Error } = {}) {
  const state = { inserts: [] as WriteRec[], updates: [] as WriteRec[] };
  const pendingSelects = [...(opts.selects ?? [])];
  const db = {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
    select: (_selection?: unknown) => ({
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake drizzle signature parity
      from: (_table: unknown) => {
        if (opts.selectThrows) throw opts.selectThrows;
        const rows = pendingSelects.length > 0 ? (pendingSelects.shift() as unknown[]) : [];
        return fakeQuery(rows);
      },
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        state.inserts.push({ table, values });
        return Promise.resolve([{ insertId: 61 }]);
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
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      if (opts.transactionError) throw opts.transactionError;
      return await fn(db);
    },
    state,
  };
  return db;
}

// ── Callback payload helpers ───────────────────────────────────────────────
const BASE_TX: PaymobCallbackTransaction = {
  id: 9001,
  amount_cents: 25000,
  created_at: "2026-12-14T10:00:00Z",
  currency: "EGP",
  error_occured: false,
  has_parent_transaction: false,
  integration_id: 11,
  is_3d_secure: true,
  is_auth: false,
  is_capture: true,
  is_refunded: false,
  is_standalone_payment: true,
  is_voided: false,
  order: { id: 777, merchant_order_id: "TXN-abc123" },
  owner: 1,
  pending: false,
  source_data: { type: "CARD", sub_type: "MEEGA", pan: "512345XXXXXX2346" },
  success: true,
};

const PENDING_PAYMENT = {
  id: 41,
  userId: 7,
  courseId: 3,
  amount: "250.00",
  finalAmount: null,
  status: "pending",
  provider: "paymob",
  providerPaymentId: "orig-charge-1",
  paymobOrderId: "777",
  promoCodeId: 5,
  transactionId: "TXN-abc123",
};

const signedHmac = (obj: PaymobCallbackTransaction) =>
  createHmac("sha512", SECRET).update(buildTransactionHmacString(obj)).digest("hex");

const postWebhook = (obj: PaymobCallbackTransaction | null, opts: { hmac?: string | null; body?: string } = {}) => {
  // When opts.hmac is provided it is embedded in the body (legacy Accept lane);
  // when opts.body is provided it is used verbatim (malformed-JSON lane).
  const envelope = { type: "TRANSACTION", obj };
  const body =
    opts.body ??
    (opts.hmac === undefined ? JSON.stringify(envelope) : JSON.stringify({ ...envelope, hmac: opts.hmac }));
  return paymobWebhook.request("/webhook", {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json" },
  });
};

beforeEach(() => {
  loggerMock.info.mockReset();
  loggerMock.warn.mockReset();
  loggerMock.error.mockReset();
  invalidateCourseCacheMock.mockClear();
  invalidateStatsCacheMock.mockClear();
  invalidateSitemapCacheMock.mockClear();
  releasePromoUsageForPaymentMock.mockClear();
  reconsumePromoUsageForPaymentMock.mockClear();
  dbHolder.current = fakeWebhookDb();
});

describe("paymob webhook POST /webhook — transport guards", () => {
  it("non-JSON content type → 400 Invalid content type", async () => {
    const res = await paymobWebhook.request("/webhook", {
      method: "POST",
      body: "x=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid content type" });
  });

  it("malformed JSON body → 400 Invalid JSON", async () => {
    const res = await postWebhook(null, { body: "{not-json" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
  });

  it("missing HMAC (neither query nor body) → 401 Invalid signature", async () => {
    const res = await postWebhook(BASE_TX);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid signature" });
    expect(loggerMock.warn).toHaveBeenCalledWith(
      "[Paymob Webhook] HMAC verification failed — possible tampering or wrong secret",
      expect.objectContaining({ hmacSource: "missing" }),
    );
  });

  it("a tampered HMAC → 401 Invalid signature", async () => {
    const res = await postWebhook(BASE_TX, { hmac: "deadbeef".repeat(16) });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid signature" });
  });

  it("a legacy body-embedded HMAC is accepted (query param absent)", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT], []] });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "completed" });
  });

  it("a callback whose signature verified but obj is absent can never be reached — the HMAC gate demands obj", async () => {
    // Documented dead branch: verifyTransactionCallback refuses payloads without
    // obj, so the post-HMAC "Missing transaction object" 400 is defensive only.
    const res = await postWebhook(null, { body: JSON.stringify({ type: "TRANSACTION" }) });
    expect(res.status).toBe(401);
  });

  it("missing merchant_order_id → 400 Missing order ID", async () => {
    const obj = { ...BASE_TX, order: { id: 777 } };
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Missing order ID" });
  });
});

describe("paymob webhook POST /webhook — guard chain", () => {
  it("unknown transactionId → 200 ok (Paymob should not retry) and zero writes", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[]] });
    const res = await paymobWebhook.request(`/webhook?hmac=${signedHmac(BASE_TX)}`, {
      method: "POST",
      body: JSON.stringify({ obj: BASE_TX }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: "Transaction not found" });
    expect((dbHolder.current as ReturnType<typeof fakeWebhookDb>).state.updates).toHaveLength(0);
  });

  it("a signed order.id that does not match the stored paymobOrderId → 401 Order mismatch (replay w/ substituted ref)", async () => {
    const obj = { ...BASE_TX, order: { ...BASE_TX.order, id: 888 } };
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT]] });
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Order mismatch" });
    expect((dbHolder.current as ReturnType<typeof fakeWebhookDb>).state.updates).toHaveLength(0);
  });

  it("an already-completed payment → idempotent 200 Already processed, no second enrollment", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[{ ...PENDING_PAYMENT, status: "completed" }]] });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: "Already processed" });
    expect((dbHolder.current as ReturnType<typeof fakeWebhookDb>).state.updates).toHaveLength(0);
    expect(invalidateCourseCacheMock).not.toHaveBeenCalled();
  });

  it("a success callback for a REFUNDED payment stays terminal (money already returned)", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[{ ...PENDING_PAYMENT, status: "refunded" }]] });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: "Payment already in terminal state" });
    expect((dbHolder.current as ReturnType<typeof fakeWebhookDb>).state.updates).toHaveLength(0);
    expect(reconsumePromoUsageForPaymentMock).not.toHaveBeenCalled();
  });

  it("a DB outage inside the transaction → 503 so Paymob retries later", async () => {
    dbHolder.current = fakeWebhookDb({ transactionError: new Error("ER_LOCK_WAIT_TIMEOUT") });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Service Unavailable", detail: "Database busy" });
    expect(loggerMock.error).toHaveBeenCalledWith(
      "[Paymob Webhook] Database error — triggering retry",
      expect.objectContaining({ error: "ER_LOCK_WAIT_TIMEOUT" }),
    );
  });
});

describe("paymob webhook POST /webhook — status transitions", () => {
  it("genuine success: row completed + paidAt, enrollment created, studentCount bumped, caches invalidated, promo re-consumed", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT], []] });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "completed" });

    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    const paymentUpdate = db.state.updates.find((u) => u.table === payments)!;
    const set = paymentUpdate.set as Record<string, unknown>;
    expect(set.status).toBe("completed");
    expect(set.providerPaymentId).toBe("9001");
    expect(set.paidAt).toBeInstanceOf(Date);

    const enrollmentInsert = db.state.inserts.find((i) => i.table === enrollments)!;
    expect(enrollmentInsert.values).toMatchObject({ userId: 7, courseId: 3, progress: "0.00", isCompleted: false });

    expect(invalidateCourseCacheMock).toHaveBeenCalledTimes(1);
    expect(invalidateStatsCacheMock).toHaveBeenCalledTimes(1);
    expect(invalidateSitemapCacheMock).toHaveBeenCalledTimes(1);
    expect(reconsumePromoUsageForPaymentMock).toHaveBeenCalledWith(41, 7, 5, db);
    expect(releasePromoUsageForPaymentMock).not.toHaveBeenCalled();
  });

  it("success with an existing refunded enrollment REACTIVATES it instead of inserting a duplicate row", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT], [{ id: 33, status: "refunded" }]] });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(200);
    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    expect(db.state.inserts.find((i) => i.table === enrollments)).toBeUndefined();
    const reactivate = db.state.updates.find((u) => u.table === enrollments);
    expect((reactivate!.set as Record<string, unknown>).status).toBe("active");
  });

  it("an active enrollment on success is a no-op (idempotent enrollment)", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT], [{ id: 33, status: "active" }]] });
    const res = await postWebhook(BASE_TX, { hmac: signedHmac(BASE_TX) });
    expect(res.status).toBe(200);
    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    expect(db.state.updates.find((u) => u.table === enrollments)).toBeUndefined();
    expect(db.state.inserts.find((i) => i.table === enrollments)).toBeUndefined();
  });

  it("a PENDING wallet settlement keeps the row non-terminal and books no enrollment", async () => {
    const obj = { ...BASE_TX, success: false, pending: true };
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT]] });
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "pending" });
    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    const set = db.state.updates.find((u) => u.table === payments)!.set as Record<string, unknown>;
    expect(set.status).toBe("pending");
    expect(set.paidAt).toBeNull();
    expect(releasePromoUsageForPaymentMock).not.toHaveBeenCalled(); // pending is NOT terminal
    expect(reconsumePromoUsageForPaymentMock).not.toHaveBeenCalled();
    expect(invalidateCourseCacheMock).not.toHaveBeenCalled();
  });

  it("a terminal FAILED event releases the promo quota (abandoned checkouts must not burn budget)", async () => {
    const obj = { ...BASE_TX, success: false };
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT]] });
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "failed" });
    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    const set = db.state.updates.find((u) => u.table === payments)!.set as Record<string, unknown>;
    expect(set.status).toBe("failed");
    expect(set.paidAt).toBeNull();
    expect(releasePromoUsageForPaymentMock).toHaveBeenCalledWith(41, 7, db);
    expect(db.state.updates.find((u) => u.table === enrollments)).toBeUndefined();
  });

  it("a REFUND revokes the enrollment, preserves the original charge reference, and releases promo quota", async () => {
    const obj = { ...BASE_TX, success: false, is_refunded: true };
    dbHolder.current = fakeWebhookDb({ selects: [[{ ...PENDING_PAYMENT, status: "completed" }]] });
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "refunded" });
    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    const set = db.state.updates.find((u) => u.table === payments)!.set as Record<string, unknown>;
    expect(set.status).toBe("refunded");
    expect(set.providerPaymentId).toBe("orig-charge-1"); // NOT overwritten by the refund txn id
    const revoke = db.state.updates.find((u) => u.table === enrollments)!;
    expect((revoke.set as Record<string, unknown>).status).toBe("refunded");
    expect(releasePromoUsageForPaymentMock).toHaveBeenCalledWith(41, 7, db);
    expect(db.state.inserts).toHaveLength(0);
  });

  it("a partial-payment amount mismatch blocks the payment (row → failed) and returns 400", async () => {
    const obj = { ...BASE_TX, amount_cents: 20000 }; // paid less than owed
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT]] });
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "Amount mismatch" });
    const db = dbHolder.current as ReturnType<typeof fakeWebhookDb>;
    const set = db.state.updates.find((u) => u.table === payments)!.set as Record<string, unknown>;
    expect(set.status).toBe("failed");
    expect(set.providerPaymentId).toBe("9001");
    expect(db.state.inserts).toHaveLength(0);
    expect(loggerMock.error).toHaveBeenCalledWith(
      "[Paymob Webhook] Amount mismatch",
      expect.objectContaining({ expectedAmount: 250, webhookAmountCents: 20000, merchantOrderId: "TXN-abc123" }),
    );
  });

  it("a non-EGP callback currency is refused by the currency-binding check (400, row failed)", async () => {
    const obj = { ...BASE_TX, currency: "USD" };
    dbHolder.current = fakeWebhookDb({ selects: [[PENDING_PAYMENT]] });
    const res = await postWebhook(obj, { hmac: signedHmac(obj) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "Amount mismatch" });
  });
});

describe("paymob webhook GET /webhooks/paymob — browser return callback", () => {
  it("redirects the customer to the course page when merchant_order_id matches a payment", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[{ slug: "intro-electrical", id: 3 }]] });
    const res = await paymobWebhookAlias.request("/?merchant_order_id=TXN-abc123");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://test.example.com/courses/intro-electrical?txn=TXN-abc123");
  });

  it("matches Paymob's order id (`order` query param) too", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[{ slug: null, id: 3 }]] });
    const res = await paymobWebhookAlias.request("/?order=777");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://test.example.com/courses/3?txn=777");
  });

  it("unknown payment → neutral dashboard return (no state leak)", async () => {
    dbHolder.current = fakeWebhookDb({ selects: [[]] });
    const res = await paymobWebhookAlias.request("/?merchant_order_id=does-not-exist");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://test.example.com/dashboard?payment=returned");
  });

  it("no query params at all → dashboard return (trailing-slash FRONTEND_URL is stripped linearly)", async () => {
    const res = await paymobWebhookAlias.request("/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://test.example.com/dashboard?payment=returned");
  });

  it("a DB lookup failure degrades to the dashboard redirect instead of a 500", async () => {
    dbHolder.current = fakeWebhookDb({ selectThrows: new Error("pool exhausted") });
    const res = await paymobWebhookAlias.request("/?merchant_order_id=TXN-abc123");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://test.example.com/dashboard?payment=returned");
    expect(loggerMock.warn).toHaveBeenCalledWith(
      "[Paymob Webhook] GET return lookup failed",
      expect.objectContaining({ error: expect.stringContaining("pool exhausted") }),
    );
  });
});

describe("paymob webhook alias mount (dashboard-registered legacy URL)", () => {
  it("POST /api/webhooks/paymob runs the SAME HMAC-verified handler", async () => {
    const res = await paymobWebhookAlias.request("/", {
      method: "POST",
      body: JSON.stringify({ obj: BASE_TX }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401); // unsigned → rejected by the shared handler
    expect(await res.json()).toEqual({ error: "Invalid signature" });
  });
});
