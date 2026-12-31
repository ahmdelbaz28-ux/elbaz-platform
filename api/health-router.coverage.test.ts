/**
 * COVERAGE SUITE — api/health-router.ts (Task 4-a wave A).
 *
 * Executes the four routes (/health cached + fresh, /health/providers,
 * /ready, /live) against mocked collaborators (cache, db pool, env, paymob,
 * telegram, fetch), covering: the operator-only detail gate, the db
 * retry-then-fail contract, every dependency check's healthy/degraded/
 * unhealthy outcomes, and the provider-probe auth matrix.
 *
 * The existing health-router.overall.test.ts pins isOverallHealthy + the
 * checkDatabase source contract; this suite executes the routes themselves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const handlers = vi.hoisted(() => {
  const cacheStore = new Map<string, unknown>();
  return {
    cacheStore,
    cacheGet: vi.fn(async (key: string) => cacheStore.get(key)),
    cacheSet: vi.fn(async (key: string, value: unknown) => {
      cacheStore.set(key, value);
    }),
    cacheDel: vi.fn(async (key: string) => {
      cacheStore.delete(key);
    }),
    migrationOutcome: "ok" as "not-run" | "ok" | "failed",
    paymobComplete: false,
    paymobThrow: null as Error | null,
    telegram: { status: "running", botUsername: "elbaz_bot" } as Record<string, unknown>,
    telegramThrow: false,
  };
});

const envMock = vi.hoisted(() => ({
  EDGE_ORIGIN_SECRET: "",
  REDIS_URL: "",
  R2_ENDPOINT: "",
  R2_ACCOUNT_ID: "",
  R2_ACCESS_KEY_ID: "",
  R2_SECRET_ACCESS_KEY: "",
  R2_BUCKET_NAME: "",
  RESEND_API_KEY: "",
  KILOCODE_API_KEY: "",
  BYNARA_API_KEY: "",
  OPENROUTER_API_KEY: "",
  NVIDIA_API_KEY: "",
  GROQ_API_KEY: "",
}));

const dbMock = vi.hoisted(() => {
  const executeImpl = vi.fn(async () => [{ ok: 1 }]);
  return { execute: executeImpl };
});

vi.mock("./lib/cache.js", () => ({
  CACHE_TTL: { HEALTH_CHECK: 30 },
  cacheKeys: { healthCheck: () => "health:check" },
  getCache: () => ({
    get: handlers.cacheGet,
    set: handlers.cacheSet,
    del: handlers.cacheDel,
  }),
}));

vi.mock("./lib/db-init.js", () => ({ getMigrationOutcome: () => handlers.migrationOutcome }));

vi.mock("./lib/env.js", () => ({ env: envMock, getPublicEnvKeys: () => ({ APP_SECRET: "set", DATABASE_URL: "set" }) }));

vi.mock("./lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("./lib/payments-config.js", () => ({
  resolvePaymobRuntimeConfig: async () => {
    if (handlers.paymobThrow) throw handlers.paymobThrow;
    return {};
  },
}));

vi.mock("./lib/paymob.js", () => ({ isPaymobConfigComplete: () => handlers.paymobComplete }));

vi.mock("./lib/telegram-bot.js", () => ({
  getTelegramBotStatus: () => {
    if (handlers.telegramThrow) throw new Error("worker state lost");
    return handlers.telegram;
  },
}));

vi.mock("./lib/telegram-transport.js", () => ({ telegramApiBase: () => "https://api.telegram.org" }));

vi.mock("./queries/connection.js", () => ({
  db: { execute: dbMock.execute },
  pool: { pool: { connectionCount: 3 } },
}));

import { healthRouter } from "./health-router";
import { logger } from "./lib/logger.js";

const fetchMock = vi.fn();

/** JSON-ish fetch Response stub. */
function jsonRes(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

const get = (path: string, headers: Record<string, string> = {}) =>
  healthRouter.request(path, { method: "GET", headers });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  handlers.cacheStore.clear();
  handlers.cacheGet.mockReset().mockImplementation((key: string) => Promise.resolve(handlers.cacheStore.get(key)));
  handlers.cacheSet.mockReset().mockImplementation((key: string, value: unknown) => {
    handlers.cacheStore.set(key, value);
    return Promise.resolve();
  });
  handlers.cacheDel.mockReset().mockImplementation((key: string) => {
    handlers.cacheStore.delete(key);
    return Promise.resolve();
  });
  handlers.migrationOutcome = "ok";
  handlers.paymobComplete = false;
  handlers.paymobThrow = null;
  handlers.telegram = { status: "running", botUsername: "elbaz_bot" };
  handlers.telegramThrow = false;
  dbMock.execute.mockReset().mockResolvedValue([{ ok: 1 }]);
  fetchMock.mockReset();
  Object.keys(envMock).forEach((k) => {
    (envMock as Record<string, unknown>)[k] = "";
  });
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.info).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("health-router.coverage — /live and /ready", () => {
  it("/live always answers 200 alive (liveness is unconditional)", async () => {
    const res = await get("/live");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "alive" });
    expect(dbMock.execute).not.toHaveBeenCalled();
  });

  it("/ready answers ready when the db ping succeeds", async () => {
    const res = await get("/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready" });
    expect(dbMock.execute).toHaveBeenCalledTimes(1);
  });

  it("/ready answers not_ready 503 when the db ping fails", async () => {
    dbMock.execute.mockRejectedValue(new Error("can't connect"));
    const res = await get("/ready");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready" });
  });
});

describe("health-router.coverage — /health fresh run (all checks gathered)", () => {
  it("healthy platform → 200 ok, public payload hides checks/memory/uptime, snapshot is cached", async () => {
    const res = await get("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.cached).toBe(false);
    expect(body.env).toEqual({ APP_SECRET: "set", DATABASE_URL: "set" });
    expect(body).not.toHaveProperty("checks");
    expect(body).not.toHaveProperty("memory");
    expect(body).not.toHaveProperty("uptime");
    // database check succeeded with the mocked pool alive
    expect(dbMock.execute).toHaveBeenCalledTimes(1);
    // snapshot stored for the cached path
    expect(handlers.cacheSet).toHaveBeenCalledWith("health:check", expect.objectContaining({ checks: expect.any(Object) }), 30);
    const cached = handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string }> };
    expect(cached.checks.database.status).toBe("healthy");
    expect(cached.checks.migrations.status).toBe("healthy");
  });

  it("operator request adds checks + memory + uptime + version to the payload", async () => {
    envMock.EDGE_ORIGIN_SECRET = "operator-secret-1";
    const res = await get("/health", { Authorization: "Bearer operator-secret-1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.checks).toBeDefined();
    expect(body.memory).toBeDefined();
    expect(typeof body.uptime).toBe("number");
    expect(typeof body.version).toBe("string"); // process.env.npm_package_version ?? "unknown"
  });

  it("operator check is timing-safe: wrong bearer token gets the anonymous payload", async () => {
    envMock.EDGE_ORIGIN_SECRET = "operator-secret-1";
    const res = await get("/health", { Authorization: "Bearer operator-secret-2" });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("checks");
    // and so does an unset secret
    envMock.EDGE_ORIGIN_SECRET = "";
    const res2 = await get("/health", { Authorization: "Bearer operator-secret-1" });
    expect(((await res2.json()) as Record<string, unknown>).checks).toBeUndefined();
  });

  it("degraded side-checks never flip public health to 503 (critical set = db + migrations)", async () => {
    handlers.paymobComplete = false; // payments degraded
    handlers.telegram = { status: "disabled" }; // telegram degraded
    envMock.RESEND_API_KEY = ""; // email degraded
    envMock.R2_ENDPOINT = "https://r2.example.com"; // storage degraded (incomplete creds)
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).status).toBe("ok");
  });

  it("db ping failing TWICE → database unhealthy, 503, error never echoes the driver message", async () => {
    dbMock.execute.mockRejectedValue(new Error("ECONNREFUSED 10.0.0.1:3306"));
    const res = await get("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("unhealthy");
    expect(String(JSON.stringify(body))).not.toContain("ECONNREFUSED");
    expect(logger.error).toHaveBeenCalledWith("[Health] Database check failed", expect.objectContaining({ error: "ECONNREFUSED 10.0.0.1:3306" }));
  });

  it("db ping failing ONCE is absorbed by the immediate retry → healthy", async () => {
    dbMock.execute.mockRejectedValueOnce(new Error("lost packet"));
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(dbMock.execute).toHaveBeenCalledTimes(2);
  });

  it("cache probe set/get/del roundtrip → healthy; broken read → degraded", async () => {
    const healthy = await get("/health");
    const checks1 = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; type: string; detail?: string }> }).checks;
    expect(checks1.cache.status).toBe("healthy");
    expect(checks1.cache.type).toBe("memory");
    expect(checks1.cache.detail).toContain("In-memory LRU");
    expect(healthy.status).toBe(200);

    // now a cache whose read returns garbage → degraded (never unhealthy on its own)
    handlers.cacheStore.clear();
    handlers.cacheGet.mockImplementation(async () => undefined);
    const res2 = await get("/health");
    const checks2 = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string }> }).checks;
    expect(checks2.cache.status).toBe("degraded");
    expect(res2.status).toBe(200); // cache is not critical
  });

  it("a throwing cache backend degrades the cache probe — and the route's own snapshot WRITE has no try/catch, so the request fails 500", async () => {
    handlers.cacheGet.mockRejectedValue(new Error("redis down"));
    handlers.cacheSet.mockRejectedValue(new Error("redis down"));
    const res = await get("/health");
    // checkCache's probe failure is caught → checks.cache = degraded; but the
    // fresh path then awaits cache.set() for the snapshot itself UNPROTECTED,
    // so the route 500s. Both behaviors are pinned here.
    expect(res.status).toBe(500);
  });

  it("R2 fully configured + HEAD 403 → healthy storage (auth-required proves the endpoint is alive)", async () => {
    envMock.R2_ENDPOINT = "https://acc.r2.cloudflarestorage.com/";
    envMock.R2_ACCESS_KEY_ID = "k";
    envMock.R2_SECRET_ACCESS_KEY = "s";
    envMock.R2_BUCKET_NAME = "b";
    fetchMock.mockResolvedValue(jsonRes(403, {}));
    await get("/health");
    const checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.storage.status).toBe("healthy");
    expect(checks.storage.detail).toBe("R2 endpoint reachable (auth required for listing)");
    expect(fetchMock).toHaveBeenCalledWith("https://acc.r2.cloudflarestorage.com", expect.objectContaining({ method: "HEAD" }));
  });

  it("R2 endpoint derived from the account id when R2_ENDPOINT is unset; HEAD 400 also proves liveness", async () => {
    envMock.R2_ACCOUNT_ID = "abc123";
    envMock.R2_ACCESS_KEY_ID = "k";
    envMock.R2_SECRET_ACCESS_KEY = "s";
    envMock.R2_BUCKET_NAME = "b";
    fetchMock.mockResolvedValue(jsonRes(400, {}));
    await get("/health");
    const checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.storage.status).toBe("healthy");
    expect(checks.storage.detail).toBe("R2 endpoint reachable (S3 API responding)");
    expect(fetchMock).toHaveBeenCalledWith("https://abc123.r2.cloudflarestorage.com", expect.anything());
  });

  it("R2 configured but HEAD 5xx → degraded storage; network failure → unhealthy", async () => {
    envMock.R2_ENDPOINT = "https://acc.r2.cloudflarestorage.com";
    envMock.R2_ACCESS_KEY_ID = "k";
    envMock.R2_SECRET_ACCESS_KEY = "s";
    envMock.R2_BUCKET_NAME = "b";
    fetchMock.mockResolvedValue(jsonRes(500, {}));
    await get("/health");
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.storage).toMatchObject({ status: "degraded", detail: "R2 responded with 500" });

    handlers.cacheStore.clear();
    fetchMock.mockRejectedValue(new Error("ENETUNREACH"));
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; error?: string }> }).checks;
    expect(checks.storage).toMatchObject({ status: "unhealthy", error: "R2 endpoint unreachable" });
  });

  it("Resend 401 → unhealthy 'key invalid or revoked' with the provider message surfaced", async () => {
    envMock.RESEND_API_KEY = "re-key";
    fetchMock.mockResolvedValue(jsonRes(401, { message: "API key is revoked" }));
    await get("/health");
    const checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string; error?: string }> }).checks;
    expect(checks.email.status).toBe("unhealthy");
    expect(checks.email.detail).toBe("Resend key invalid or revoked");
    expect(checks.email.error).toBe("API key is revoked");
  });

  it("Resend 401 'restricted to only send emails' → HEALTHY: the key is valid, only its scope is narrower", async () => {
    envMock.RESEND_API_KEY = "re-sending-only";
    // the exact live answer of the Space's sending-only key on GET /domains (probe run 2026-12-30)
    fetchMock.mockResolvedValue(jsonRes(401, { name: "restricted_api_key", message: "This API key is restricted to only send emails" }));
    await get("/health");
    const checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string; error?: string }> }).checks;
    expect(checks.email.status).toBe("healthy");
    expect(checks.email.detail).toBe("Resend sending-only key (list-domains needs full access — verified-domain count unavailable)");
    expect(checks.email.error).toBeUndefined();
  });

  it("Resend verified-domain count decides healthy (2 verified) vs degraded sandbox (0 verified)", async () => {
    envMock.RESEND_API_KEY = "re-key";
    fetchMock.mockResolvedValue(jsonRes(200, { data: [{ status: "verified" }, { status: "verified" }, { status: "pending" }] }));
    await get("/health");
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.email.status).toBe("healthy");
    expect(checks.email.detail).toBe("Resend reachable — 2 verified domain(s)");

    handlers.cacheStore.clear();
    fetchMock.mockResolvedValue(jsonRes(200, { data: [{ status: "pending" }] }));
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.email.status).toBe("degraded");
    expect(checks.email.detail).toContain("NO verified domain");
  });

  it("Resend HTTP 500 with provider message → degraded with suffix; fetch failure → unhealthy unreachable", async () => {
    envMock.RESEND_API_KEY = "re-key";
    fetchMock.mockResolvedValue(jsonRes(500, { message: "quota exceeded" }));
    await get("/health");
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.email).toMatchObject({ status: "degraded", detail: "Resend HTTP 500: quota exceeded" });

    handlers.cacheStore.clear();
    fetchMock.mockRejectedValue(new Error("dns fail"));
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; error?: string }> }).checks;
    expect(checks.email).toMatchObject({ status: "unhealthy", error: "Resend endpoint unreachable" });
  });

  it("AI cascade: no keys → degraded; partial keys → healthy with missing list; full cascade noted", async () => {
    await get("/health");
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.ai).toMatchObject({ status: "degraded", detail: "No AI provider configured" });

    handlers.cacheStore.clear();
    envMock.OPENROUTER_API_KEY = "sk-or-x";
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.ai.status).toBe("healthy");
    expect(checks.ai.detail).toBe("providers: openrouter — missing: kilo, bynara, nvidia, groq");

    handlers.cacheStore.clear();
    envMock.KILOCODE_API_KEY = "k1";
    envMock.BYNARA_API_KEY = "k2";
    envMock.NVIDIA_API_KEY = "k3";
    envMock.GROQ_API_KEY = "k4";
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.ai.detail).toBe("providers: kilo + bynara + openrouter + nvidia + groq — full cascade");
  });

  it("payments: complete config → healthy; incomplete → degraded manual-transfer note; config read throwing → degraded without leaking the error", async () => {
    handlers.paymobComplete = true;
    await get("/health");
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.payments).toMatchObject({ status: "healthy", detail: "Paymob gateway configured" });

    handlers.cacheStore.clear();
    handlers.paymobComplete = false;
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.payments.status).toBe("degraded");
    expect(checks.payments.detail).toContain("manual transfer");

    handlers.cacheStore.clear();
    handlers.paymobThrow = new Error("mysql2 host leaked");
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.payments).toMatchObject({ status: "degraded", detail: "Payments config check failed" });
    expect(logger.error).toHaveBeenCalledWith("[Health] Payments config check failed", expect.objectContaining({ error: "mysql2 host leaked" }));
    expect(JSON.stringify(checks)).not.toContain("mysql2 host leaked");
  });

  it("telegram worker statuses map to healthy/degraded/unhealthy with detail parts", async () => {
    handlers.telegram = { status: "running", botUsername: "elbaz_bot", handledUpdates: 42, lastPollOkAt: Date.now() - 5000, bootAttempts: 1, conflicts: 0 };
    await get("/health");
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.telegram.status).toBe("healthy");
    expect(checks.telegram.detail).toContain("worker=running");
    expect(checks.telegram.detail).toContain("transport=direct");
    expect(checks.telegram.detail).toContain("bot=@elbaz_bot");
    expect(checks.telegram.detail).toContain("handled=42");

    handlers.cacheStore.clear();
    handlers.telegram = { status: "disabled" };
    await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string }> }).checks;
    expect(checks.telegram.status).toBe("degraded");

    handlers.cacheStore.clear();
    handlers.telegram = { status: "crashed" }; // unknown status → unhealthy
    const res2 = await get("/health");
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string }> }).checks;
    expect(checks.telegram.status).toBe("unhealthy");
    // still 200: telegram is informational for overall health
    expect(res2.status).toBe(200);
  });

  it("telegram status read throwing → degraded 'Telegram worker status unavailable'", async () => {
    handlers.telegramThrow = true;
    await get("/health");
    const checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.telegram).toMatchObject({ status: "degraded", detail: "Telegram worker status unavailable" });
  });

  it("boot migrations: failed outcome → unhealthy + 503; ok/not-run → healthy detail", async () => {
    envMock.EDGE_ORIGIN_SECRET = "op-1";
    handlers.migrationOutcome = "failed";
    const res = await get("/health", { Authorization: "Bearer op-1" });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; checks: Record<string, { status: string; error?: string }> };
    expect(body.status).toBe("unhealthy");
    expect(body.checks.migrations).toMatchObject({ status: "unhealthy", error: "boot migrations failed — schema may be drifted (see server logs)" });

    handlers.cacheStore.clear();
    handlers.migrationOutcome = "not-run";
    await get("/health", { Authorization: "Bearer op-1" });
    let checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.migrations).toMatchObject({ status: "healthy", detail: "boot migrations not-run" });

    handlers.cacheStore.clear();
    handlers.migrationOutcome = "ok";
    await get("/health", { Authorization: "Bearer op-1" });
    checks = (handlers.cacheStore.get("health:check") as { checks: Record<string, { status: string; detail?: string }> }).checks;
    expect(checks.migrations.detail).toBe("boot migrations ok");
  });
});

describe("health-router.coverage — /health cached path", () => {
  it("cached healthy snapshot → 200 cached:true and NO re-gathering (db untouched, no cache write)", async () => {
    handlers.cacheStore.set("health:check", {
      checks: { database: { status: "healthy", latency_ms: 1 }, migrations: { status: "healthy", latency_ms: 0 } },
    });
    const res = await get("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.cached).toBe(true);
    expect(body.status).toBe("ok");
    expect(dbMock.execute).not.toHaveBeenCalled();
    expect(handlers.cacheSet).not.toHaveBeenCalled();
  });

  it("cached snapshot with unhealthy database → 503 without re-gathering", async () => {
    handlers.cacheStore.set("health:check", {
      checks: { database: { status: "unhealthy", latency_ms: 1, error: "database unavailable" }, migrations: { status: "healthy", latency_ms: 0 } },
    });
    const res = await get("/health");
    expect(res.status).toBe(503);
    expect(((await res.json()) as Record<string, unknown>).status).toBe("unhealthy");
    expect(dbMock.execute).not.toHaveBeenCalled();
  });

  it("cached snapshot with only side-check failures stays 200 (unified critical set on the cached path)", async () => {
    handlers.cacheStore.set("health:check", {
      checks: {
        database: { status: "healthy", latency_ms: 1 },
        migrations: { status: "healthy", latency_ms: 0 },
        email: { status: "unhealthy", latency_ms: 0, error: "Resend key invalid or revoked" },
      },
    });
    const res = await get("/health");
    expect(res.status).toBe(200);
  });
});

describe("health-router.coverage — /health/providers deep probe", () => {
  const SECRET = "probe-secret";

  it("no EDGE_ORIGIN_SECRET → disguised 404 without any probe", async () => {
    const res = await get("/health/providers", { Authorization: "Bearer anything" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not Found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("wrong bearer token → disguised 404", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    const res = await get("/health/providers", { Authorization: "Bearer wrong" });
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("all keys configured and healthy → 200 with per-provider rows and summary", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.KILOCODE_API_KEY = "kilo-key";
    envMock.BYNARA_API_KEY = "bynara-key";
    envMock.OPENROUTER_API_KEY = "or-key";
    envMock.NVIDIA_API_KEY = "nv-key";
    envMock.GROQ_API_KEY = "groq-key";
    envMock.RESEND_API_KEY = "re-key";
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes("kilo.ai") || u.includes("integrate.api.nvidia.com")) return jsonRes(200, { choices: [] });
      if (u.includes("bynara.id")) return jsonRes(200, { data: [{ id: "m1" }, { id: "m2" }] });
      if (u.includes("openrouter.ai")) return jsonRes(200, { label: "ok" });
      if (u.includes("api.groq.com")) return jsonRes(200, { data: [{ id: "g1" }] });
      return jsonRes(200, { data: [{ status: "verified" }] }); // resend
    });

    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      summary: string;
      providers: Array<{ name: string; configured: boolean; status: string; detail: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.summary).toBe("configured=6/6 failing=0");
    const byName = Object.fromEntries(body.providers.map((p) => [p.name, p]));
    expect(byName.kilo.detail).toBe("1-token chat OK via Qwen/Qwen3-235B-A22B-Instruct");
    expect(byName.bynara.detail).toBe("2 models visible");
    expect(byName.openrouter.detail).toBe("HTTP 200");
    expect(byName.groq.detail).toBe("1 models visible");
    expect(byName.resend.detail).toBe("1 verified domain(s)");
    // chat probes POST a 1-token completion; GET probes carry the bearer key
    const kiloCall = fetchMock.mock.calls.find((c) => String(c[0]).includes("kilo.ai")) as unknown[];
    expect(kiloCall[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse((kiloCall[1] as { body: string }).body)).toMatchObject({ max_tokens: 1, model: "Qwen/Qwen3-235B-A22B-Instruct" });
  });

  it("missing keys → MISSING rows; configuredCount 0 → ok:false 503", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; summary: string; providers: Array<{ name: string; status: string; detail: string }> };
    expect(body.ok).toBe(false);
    expect(body.summary).toBe("configured=0/6 failing=0");
    for (const row of body.providers) {
      expect(row).toMatchObject({ status: "MISSING", configured: false, detail: "key not configured" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("kilo UNHEALTHY alone forces ok:false (the chat lane must never be silently down)", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.KILOCODE_API_KEY = "kilo-key";
    fetchMock.mockResolvedValue(jsonRes(401, { message: "bad key" }));
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; providers: Array<{ name: string; status: string; detail: string }> };
    expect(body.ok).toBe(false);
    expect(body.providers[0]).toMatchObject({ name: "kilo", status: "UNHEALTHY", detail: "HTTP 401 — bad key" });
  });

  it("nvidia 404 'Function not found' proves AUTH → HEALTHY via the auth-OK heuristic", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.NVIDIA_API_KEY = "nv-key";
    fetchMock.mockResolvedValue(jsonRes(404, { detail: "Function load: Not found for account" }));
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    const body = (await res.json()) as { ok: boolean; providers: Array<{ name: string; status: string; detail: string }> };
    const nvidia = body.providers.find((p) => p.name === "nvidia");
    expect(nvidia?.status).toBe("HEALTHY");
    expect(nvidia?.detail).toContain('auth OK — model "ibm/granite-3.0-8b-instruct" not served (HTTP 404)');
    expect(body.ok).toBe(true); // everything else missing, kilo not configured, no failing rows
  });

  it("bynara UNHEALTHY (a non-kilo failing probe) → ok:false 503", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.KILOCODE_API_KEY = "kilo-key";
    envMock.BYNARA_API_KEY = "bynara-key";
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("bynara.id")) return jsonRes(403, { error: { message: "gateway says no" } });
      return jsonRes(200, { choices: [] });
    });
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; providers: Array<{ name: string; status: string; detail: string }> };
    const bynara = body.providers.find((p) => p.name === "bynara");
    expect(bynara?.status).toBe("UNHEALTHY");
    expect(bynara?.detail).toBe("HTTP 403 — gateway says no");
  });

  it("probe network failure → UNHEALTHY with the error text; non-JSON error body degrades without a suffix", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.KILOCODE_API_KEY = "kilo-key";
    envMock.GROQ_API_KEY = "groq-key";
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("kilo.ai")) throw new Error("connect ECONNRESET");
      return jsonRes(502, "<html>bad gateway</html>");
    });
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; providers: Array<{ name: string; status: string; detail: string }> };
    const byName = Object.fromEntries(body.providers.map((p) => [p.name, p]));
    expect(byName.kilo.status).toBe("UNHEALTHY");
    expect(byName.kilo.detail).toBe("connect ECONNRESET");
    expect(byName.groq.status).toBe("UNHEALTHY");
    expect(byName.groq.detail).toBe("HTTP 502"); // no parseable message → no suffix
  });

  it("resend probe with a non-domain body falls back to 'key accepted' (verified stays -1)", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.OPENROUTER_API_KEY = "or-key";
    envMock.RESEND_API_KEY = "re-key";
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("resend.com")) return jsonRes(200, { data: "not-an-array" });
      return jsonRes(200, {});
    });
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { providers: Array<{ name: string; status: string; detail: string }> };
    const resend = body.providers.find((p) => p.name === "resend");
    expect(resend?.status).toBe("HEALTHY");
    expect(resend?.detail).toBe("key accepted");
  });

  it("resend probe: a sending-only key's 401 scope answer is HEALTHY, so the scheduled Provider probe stops failing", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.OPENROUTER_API_KEY = "or-key";
    envMock.RESEND_API_KEY = "re-sending-only";
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("resend.com")) {
        return jsonRes(401, { name: "restricted_api_key", message: "This API key is restricted to only send emails" });
      }
      return jsonRes(200, {});
    });
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    // 200 — no provider is failing any more (was 503 while resend was UNHEALTHY)
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; providers: Array<{ name: string; status: string; detail: string }> };
    expect(body.ok).toBe(true);
    const resend = body.providers.find((p) => p.name === "resend");
    expect(resend).toMatchObject({ status: "HEALTHY", detail: "sending-only key (scope answer proves auth)" });
  });

  it("resend probe: any other 401 text stays UNHEALTHY (a revoked key is never excused)", async () => {
    envMock.EDGE_ORIGIN_SECRET = SECRET;
    envMock.RESEND_API_KEY = "re-key";
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("resend.com")) return jsonRes(401, { message: "API key is revoked" });
      return jsonRes(200, {});
    });
    const res = await get("/health/providers", { Authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; providers: Array<{ name: string; status: string; detail: string }> };
    expect(body.ok).toBe(false);
    expect(body.providers.find((p) => p.name === "resend")).toMatchObject({ status: "UNHEALTHY", detail: "HTTP 401 — API key is revoked" });
  });
});
