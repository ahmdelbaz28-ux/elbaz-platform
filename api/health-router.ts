import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { CACHE_TTL, cacheKeys, getCache } from "./lib/cache.js";
import { getMigrationOutcome } from "./lib/db-init.js";
import { env, getPublicEnvKeys } from "./lib/env.js";
import { type HealthCheckSnapshot, isOverallHealthy } from "./lib/health-critical.js";
import { logger } from "./lib/logger.js";
import { resolvePaymobRuntimeConfig } from "./lib/payments-config.js";
import { isPaymobConfigComplete } from "./lib/paymob.js";
import { isResendSendingOnlyKey, RESEND_SENDING_ONLY_DETAIL, RESEND_SENDING_ONLY_PROBE_DETAIL } from "./lib/resend-scope.js";
import { getTelegramBotStatus } from "./lib/telegram-bot.js";
import { db, pool } from "./queries/connection.js";

const healthRouter = new Hono({ strict: false });

/**
 * ✅ SECURITY FIX (pre-launch audit run-2, health.info-leak): the anonymous
 * /api/health body exposed uptime, memory, per-dependency check details
 * (AI provider names, Telegram bot username, Paymob config state) — a free
 * reconnaissance surface. The detailed `checks`/`memory`/`uptime` fields are
 * now only returned to the operator (Authorization: Bearer EDGE_ORIGIN_SECRET,
 * same gate as /health/providers — timing-safe, disguised 404 on mismatch).
 * Anonymous callers still get status + HTTP 200/503 semantics, so HF's
 * container healthcheck, uptime monitors and probes are unaffected.
 */
function isHealthOperator(c: { req: { header(name: string): string | undefined } }): boolean {
  const secret = env.EDGE_ORIGIN_SECRET;
  if (!secret) return false;
  const auth = c.req.header("Authorization") ?? "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!presented) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(secret, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}


const TELEGRAM_HEALTH_BY_STATUS: Record<string, string> = {
  running: "healthy",
  disabled: "degraded",
};

/** Operator-only response payload — shared by the cached and fresh paths. */
function healthPayload(
  isHealthy: boolean,
  operator: boolean,
  checks: Record<string, HealthCheckSnapshot>,
  options: { cached: boolean; includeVersion?: boolean },
): Record<string, unknown> {
  return {
    status: isHealthy ? "ok" : "unhealthy",
    timestamp: new Date().toISOString(),
    ...(operator
      ? {
          uptime: process.uptime(),
          memory: process.memoryUsage(),
          ...(options.includeVersion ? { version: process.env.npm_package_version ?? "unknown" } : {}),
          checks,
        }
      : {}),
    env: getPublicEnvKeys(),
    cached: options.cached,
  };
}

/** 1. Database check — ping + pool-status detail line. */
// ✅ ROOT-CURE (health 503 windows): the bare `db.execute(SELECT 1)` had NO
// timeout — a pool-wait/network stall hung the whole health request and every
// such stall was snapshotted as unhealthy (the 30s cache then flipped public
// health to 503 in recurring windows while /api/ready and the app itself were
// fine). The check now races a hard 4s deadline and retries ONCE before it
// may report unhealthy — absorbing sub-second blips, never hanging.
const DB_CHECK_TIMEOUT_MS = 4_000;

async function timedDbPing(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`db ping exceeded ${DB_CHECK_TIMEOUT_MS}ms`)), DB_CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([db.execute(sql`SELECT 1 AS ok`), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkDatabase(): Promise<HealthCheckSnapshot> {
  const dbStart = Date.now();
  // ✅ CONTRACT: "throw = unhealthy, reaching the return = healthy". The first
  // cut of this refactor kept the legacy `result ? "healthy" : "unhealthy"`
  // truthiness check on a function that now returns void — that made the db
  // check report unhealthy on EVERY invocation (a live 503 that /api/ready,
  // running the same query, contradicted within a minute). The verdict now
  // follows from control flow alone: only a double failure throws, and the
  // healthy return is unconditional.
  try {
    await timedDbPing();
  } catch (firstErr) {
    // One immediate retry — a single lost packet or pool hiccup must not
    // mark the platform unhealthy (the retry shares the same deadline).
    try {
      await timedDbPing();
    } catch (secondErr) {
      logger.error("[Health] Database check failed twice", {
        first: firstErr instanceof Error ? firstErr.message : String(firstErr),
        second: secondErr instanceof Error ? secondErr.message : String(secondErr),
      });
      throw secondErr;
    }
  }
  const poolStatus = pool.pool ? "active" : "created";
  return {
    status: "healthy",
    latency_ms: Date.now() - dbStart,
    detail: `pool=${poolStatus}, connectionLimit=10`,
  };
}

/** 2. Cache (Redis / in-memory) check — set/get/del a probe key. */
async function checkCache(cache: ReturnType<typeof getCache>): Promise<HealthCheckSnapshot> {
  const redisStart = Date.now();
  const testKey = `health:test:${Date.now()}`;
  await cache.set(testKey, "ok", 5);
  const val = await cache.get(testKey);
  await cache.del(testKey);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const isRedis = typeof (cache as any).getClient === "function";
  const redisType = env.REDIS_URL ? "redis" : "memory_fallback";
  const cacheType = isRedis ? redisType : "memory";
  return {
    status: val === "ok" ? "healthy" : "degraded",
    latency_ms: Date.now() - redisStart,
    type: cacheType,
    detail: cacheType === "redis" ? "Redis distributed cache" : "In-memory LRU cache (max 500 entries)",
  };
}

/** R2 HEAD-probe detail — 403/400 still prove the S3 API endpoint is alive. */
function describeR2Status(status: number): string {
  if (status === 403) return "R2 endpoint reachable (auth required for listing)";
  if (status === 400) return "R2 endpoint reachable (S3 API responding)";
  return `R2 responded with ${status}`;
}

/** 3. Storage (R2) check — verify config + endpoint reachability. */
async function checkStorage(): Promise<HealthCheckSnapshot> {
  const r2Start = Date.now();
  // Derive endpoint from account ID if not set (matching r2.ts logic)
  const r2Endpoint = env.R2_ENDPOINT || (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : "");
  const r2Configured = r2Endpoint && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_NAME;
  if (!r2Configured) {
    return {
      status: "degraded",
      latency_ms: 0,
      detail: env.R2_ENDPOINT ? "R2 credentials incomplete" : "R2 not configured",
    };
  }
  const r2BaseUrl = r2Endpoint.replace(/\/$/, "");
  const r2Response = await fetch(r2BaseUrl, {
    method: "HEAD",
    signal: AbortSignal.timeout(5000),
  });
  // S3-compatible APIs (including R2) return:
  // - 200: public bucket listing enabled (rare)
  // - 400: Bad request (missing auth params) — endpoint IS reachable
  // - 403: Forbidden (auth required) — endpoint IS reachable
  // All three mean the endpoint is healthy. Only 5xx or network errors mean unhealthy.
  const isReachable = r2Response.ok || r2Response.status === 400 || r2Response.status === 403;
  return {
    status: isReachable ? "healthy" : "degraded",
    latency_ms: Date.now() - r2Start,
    detail: r2Response.ok ? "R2 endpoint reachable" : describeR2Status(r2Response.status),
  };
}

/** Resend check outcome — the verified-domain count decides healthy/degraded. */
function emailCheckFor(verified: number, emailLatency: number): HealthCheckSnapshot {
  if (verified > 0) {
    return { status: "healthy", latency_ms: emailLatency, detail: `Resend reachable — ${verified} verified domain(s)` };
  }
  if (verified === 0) {
    return {
      status: "degraded",
      latency_ms: emailLatency,
      detail: "Resend reachable — NO verified domain (sandbox: only the account owner receives)",
    };
  }
  return { status: "healthy", latency_ms: emailLatency, detail: "Resend API reachable" };
}

/** 4. Resend (Email) check — REAL readiness via /domains (see block comment below). */
async function checkEmail(): Promise<HealthCheckSnapshot> {
  const emailStart = Date.now();
  if (!env.RESEND_API_KEY) {
    return { status: "degraded", latency_ms: 0, detail: "RESEND_API_KEY not configured" };
  }
  const emailResponse = await fetch("https://api.resend.com/domains", {
    method: "GET",
    signal: AbortSignal.timeout(5000),
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}` },
  });
  const emailLatency = Date.now() - emailStart;
  const emailBody = await emailResponse.text().catch(() => "");
  const resendMsg = (() => {
    try {
      const parsed = JSON.parse(emailBody) as { message?: string };
      return typeof parsed?.message === "string" ? parsed.message.slice(0, 140) : "";
    } catch {
      return "";
    }
  })();
  if (!emailResponse.ok) {
    if (emailResponse.status === 401) {
      // Sending-only key on a management endpoint — VALID key, narrower scope
      // (api/lib/resend-scope.ts). The domain count is unknowable here, so the
      // plain "reachable" verdict is the honest one.
      if (isResendSendingOnlyKey(emailResponse.status, resendMsg)) {
        return { status: "healthy", latency_ms: emailLatency, detail: RESEND_SENDING_ONLY_DETAIL };
      }
      return {
        status: "unhealthy",
        latency_ms: emailLatency,
        detail: "Resend key invalid or revoked",
        error: resendMsg || "HTTP 401 — rotate the key at resend.com/api-keys",
      };
    }
    const resendSuffix = resendMsg ? `: ${resendMsg}` : "";
    return {
      status: "degraded",
      latency_ms: emailLatency,
      detail: `Resend HTTP ${emailResponse.status}${resendSuffix}`,
      error: resendMsg || undefined,
    };
  }
  // Verified-domain count = the actual sending-readiness signal.
  let verified = -1;
  try {
    const data = (JSON.parse(emailBody) as { data?: Array<{ status?: string }> }).data;
    if (Array.isArray(data)) verified = data.filter((d) => d.status === "verified").length;
  } catch {
    // body shape changed — verified stays -1, plain healthy below
  }
  return emailCheckFor(verified, emailLatency);
}

/** 5. AI check — provider cascade readiness (configured keys only, no network). */
function checkAi(): HealthCheckSnapshot {
  const providerMap: Array<[string, string | undefined]> = [
    ["kilo", env.KILOCODE_API_KEY],
    ["bynara", env.BYNARA_API_KEY],
    ["openrouter", env.OPENROUTER_API_KEY],
    ["nvidia", env.NVIDIA_API_KEY],
    ["groq", env.GROQ_API_KEY],
  ];
  const configured = providerMap.filter(([, v]) => Boolean(v)).map(([name]) => name);
  const missing = providerMap.filter(([, v]) => !v).map(([name]) => name);
  if (configured.length === 0) {
    return { status: "degraded", latency_ms: 0, detail: "No AI provider configured" };
  }
  const missingSuffix = missing.length ? ` — missing: ${missing.join(", ")}` : " — full cascade";
  return {
    status: "healthy",
    latency_ms: 0,
    detail: `providers: ${configured.join(" + ")}${missingSuffix}`,
  };
}

/** 6. Payments check — Paymob gateway (env + dashboard settings) readiness. */
async function checkPayments(): Promise<HealthCheckSnapshot> {
  const paymobCfg = await resolvePaymobRuntimeConfig();
  if (!isPaymobConfigComplete(paymobCfg)) {
    return { status: "degraded", latency_ms: 0, detail: "Paymob not fully configured — manual transfer only (if admin filled siteSettings payments section)" };
  }
  return { status: "healthy", latency_ms: 0, detail: "Paymob gateway configured" };
}

/** 7. Telegram worker check — liveness of the bot's supervised poller. */
async function checkTelegram(): Promise<HealthCheckSnapshot> {
  const { telegramApiBase } = await import("./lib/telegram-transport.js");
  const st = getTelegramBotStatus();
  const transport = telegramApiBase() === "https://api.telegram.org" ? "direct" : "relay";
  const detailParts = [`worker=${st.status}`, `transport=${transport}`];
  if (st.botUsername) detailParts.push(`bot=@${st.botUsername}`);
  if (st.lastPollOkAt) detailParts.push(`lastPollOk=${Math.max(0, Math.round((Date.now() - st.lastPollOkAt) / 1000))}s ago`);
  if (st.handledUpdates > 0) detailParts.push(`handled=${st.handledUpdates}`);
  if (st.bootAttempts > 1) detailParts.push(`bootAttempts=${st.bootAttempts}`);
  if (st.conflicts > 0) detailParts.push(`conflicts=${st.conflicts}`);
  if (st.lastError) detailParts.push(`lastError=${st.lastError.slice(0, 100)}`);
  return {
    status: TELEGRAM_HEALTH_BY_STATUS[st.status] ?? "unhealthy",
    latency_ms: 0,
    detail: detailParts.join(", "),
  };
}

/** 8. Boot migrations check — outcome of the startup ensureDatabase() run. */
function checkMigrations(): HealthCheckSnapshot {
  const outcome = getMigrationOutcome();
  if (outcome === "failed") {
    return {
      status: "unhealthy",
      latency_ms: 0,
      error: "boot migrations failed — schema may be drifted (see server logs)",
    };
  }
  return {
    status: "healthy",
    latency_ms: 0,
    detail: `boot migrations ${outcome}`,
  };
}

/**
 * Run every dependency check into one snapshot map. Extracted from the
 * /health route handler (SonarCloud S3776) — the handler now only decides
 * cache vs fresh, overall status, and the response payload.
 */
async function gatherChecks(cache: ReturnType<typeof getCache>): Promise<Record<string, HealthCheckSnapshot>> {
  const checks: Record<string, HealthCheckSnapshot> = {};
  const startTime = Date.now();

  // 1. Database Check
  try {
    checks.database = await checkDatabase();
  } catch (error) {
    // ✅ SECURITY HARDENING (post-audit): never echo raw driver errors
    // (mysql2 messages include host/port/protocol details) to unauthenticated
    // callers. Full detail goes to structured logs only.
    logger.error("[Health] Database check failed", { error: error instanceof Error ? error.message : String(error) });
    checks.database = {
      status: "unhealthy",
      latency_ms: Date.now() - startTime,
      error: "database unavailable",
    };
  }

  // 2. Cache (Redis / In-Memory) Check
  try {
    checks.cache = await checkCache(cache);
  } catch {
    checks.cache = { status: "degraded", latency_ms: 0, error: "Cache check failed", type: "unknown" };
  }

  // 3. Storage (R2) Check — verify config + endpoint reachability
  try {
    checks.storage = await checkStorage();
  } catch {
    checks.storage = { status: "unhealthy", latency_ms: 0, error: "R2 endpoint unreachable" };
  }

  // 4. Resend (Email) Check — REAL readiness, not a black-box ping.
  // ROOT-CURE (2026-10-29): the old probe (GET /audiences) answered an opaque
  // "400" with zero actionable detail. /domains is the endpoint that actually
  // governs sending (a verified domain = production email allowed; sandbox
  // mode can only reach the account owner), and EVERY failure now surfaces
  // Resend's own message so the next diagnosis is instant.
  try {
    checks.email = await checkEmail();
  } catch {
    checks.email = { status: "unhealthy", latency_ms: 0, error: "Resend endpoint unreachable" };
  }

  // 5. AI Check — provider cascade readiness (configured keys only, no network).
  checks.ai = checkAi();

  // 6. Payments Check — Paymob gateway (env + dashboard settings) or manual transfer fallback
  try {
    checks.payments = await checkPayments();
  } catch (error) {
    // ✅ SECURITY FIX (audit run-1, health-router.payments-check): mirror the
    // database-check hardening — mysql2 driver errors include host/port and
    // must never reach the unauthenticated response. Log the real error
    // instead (the DB check at the top of this file established the pattern).
    logger.error("[Health] Payments config check failed", { error: error instanceof Error ? error.message : String(error) });
    checks.payments = { status: "degraded", latency_ms: 0, detail: "Payments config check failed" };
  }

  // 7. Telegram worker check — liveness of the bot's supervised poller
  // (join-request auto-approval + DM expert brain). Informational only: a
  // dead worker must NOT mark the whole platform unhealthy — but it must be
  // VISIBLE (root-cure of the silent-death incident where the bot stopped
  // answering DMs with zero external signal).
  try {
    checks.telegram = await checkTelegram();
  } catch {
    checks.telegram = { status: "degraded", latency_ms: 0, detail: "Telegram worker status unavailable" };
  }

  // 8. Boot migrations check — ✅ PRODUCTION-READINESS (audit 2026-11-30,
  // boot-migration-visibility): a failed boot migration used to surface only
  // as a boot-time warn while /api/health kept answering healthy. It now has
  // its own check so persistent schema drift is VISIBLE to the operator and
  // to the container orchestrator's healthcheck.
  try {
    checks.migrations = checkMigrations();
  } catch {
    checks.migrations = { status: "degraded", latency_ms: 0, detail: "migration status unavailable" };
  }

  return checks;
}

healthRouter.get("/health", async (c) => {
  const cache = getCache();
  const cached = await cache.get<{ checks: Record<string, HealthCheckSnapshot> }>(cacheKeys.healthCheck());

  if (cached) {
    const isHealthy = isOverallHealthy(cached.checks);
    return c.json(
      healthPayload(isHealthy, isHealthOperator(c), cached.checks, { cached: true }),
      isHealthy ? 200 : 503
    );
  }

  const checks = await gatherChecks(cache);

  await cache.set(cacheKeys.healthCheck(), { checks }, CACHE_TTL.HEALTH_CHECK);

  const allHealthy = isOverallHealthy(checks); // Database + schema are the only critical dependencies

  return c.json(
    healthPayload(allHealthy, isHealthOperator(c), checks, { cached: false, includeVersion: true }),
    allHealthy ? 200 : 503
  );
});

// ═══════════════════════════════════════════════════════════════════════
// Deep provider probe — GET /health/providers
// ROOT-CURE (Proposal ③, layer 2): the daily GH probe only sees the keys
// mirrored into GitHub secrets — but the cascade actually runs on THIS
// process with the Space's own env. This endpoint probes every configured
// provider key with a real, cheap call (same semantics as
// scripts/provider-probe.ts) and reports STATUSES ONLY — never key material.
//
// Gate: Authorization: Bearer <EDGE_ORIGIN_SECRET>, compared timing-safe.
// Unset secret or wrong token → disguised 404, same as the shield's rejection.
// ═══════════════════════════════════════════════════════════════════════
const PROVIDER_PROBE_TIMEOUT_MS = 8_000;

interface ProviderProbeRow {
  name: string;
  configured: boolean;
  status: "HEALTHY" | "UNHEALTHY" | "MISSING";
  latency_ms: number;
  detail: string;
}

function probeJsonMessage(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { message?: string; detail?: string; error?: { message?: string } };
    // `detail` is NVIDIA's error field ("Function ...: Not found for account"),
    // `message` is OpenAI-style, `error.message` is gateway-style.
    const msg =
      (typeof parsed?.message === "string" && parsed.message) ||
      (typeof parsed?.detail === "string" && parsed.detail) ||
      (typeof parsed?.error === "object" && parsed?.error !== null && typeof (parsed.error as { message?: string }).message === "string"
        ? (parsed.error as { message: string }).message
        : "");
    return msg.slice(0, 120);
  } catch {
    return "";
  }
}

/**
 * REAL key validation for gateways whose GET /models is PUBLIC (kilo, NVIDIA):
 * a 1-token chat completion is the honest check — the exact lane the chatbot
 * uses, costing one token per probe. A model-not-served error still proves
 * AUTH (the gateway validates the key before the model).
 */
async function probeAuthChat(name: string, key: string | undefined, baseUrl: string, fallbackModel: string): Promise<ProviderProbeRow> {
  if (!key?.trim()) return { name, configured: false, status: "MISSING", latency_ms: 0, detail: "key not configured" };
  const started = Date.now();
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key.trim()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: fallbackModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
      signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
    });
    const latency = Date.now() - started;
    const text = await res.text().catch(() => "");
    if (res.ok) return { name, configured: true, status: "HEALTHY", latency_ms: latency, detail: `1-token chat OK via ${fallbackModel}` };
    const msg = probeJsonMessage(text);
    // Auth-OK heuristic: NVIDIA validates the key BEFORE the model — a fake key
    // answers 403 "Authorization failed" (live-verified 2026-10-29) while a
    // valid key on a missing/EOL model answers 404 "Function ... Not found for
    // account" or 410 "model ... end of life". Both prove the key is alive.
    if (res.status !== 401 && res.status !== 403 && /model|function|end.of.life/i.test(msg)) {
      return { name, configured: true, status: "HEALTHY", latency_ms: latency, detail: `auth OK — model "${fallbackModel}" not served (HTTP ${res.status})` };
    }
    const detailSuffix = msg ? ` — ${msg}` : "";
    return { name, configured: true, status: "UNHEALTHY", latency_ms: latency, detail: `HTTP ${res.status}${detailSuffix}` };
  } catch (err) {
    return { name, configured: true, status: "UNHEALTHY", latency_ms: Date.now() - started, detail: (err instanceof Error ? err.message : String(err)).slice(0, 140) };
  }
}

async function probeAuthGet(name: string, key: string | undefined, url: string, describeBody?: (body: unknown) => string): Promise<ProviderProbeRow> {
  if (!key?.trim()) return { name, configured: false, status: "MISSING", latency_ms: 0, detail: "key not configured" };
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key.trim()}` },
      signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
    });
    const latency = Date.now() - started;
    const text = await res.text().catch(() => "");
    if (res.ok) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // body shape drift — describe falls back to plain accepted
      }
      return { name, configured: true, status: "HEALTHY", latency_ms: latency, detail: describeBody?.(parsed) ?? `HTTP ${res.status}` };
    }
    const msg = probeJsonMessage(text);
    // Resend's scope answer for a VALID sending-only key (GET /domains needs full
    // access; the site only ever sends) — auth is proven, so the row is healthy.
    if (isResendSendingOnlyKey(res.status, msg)) {
      return { name, configured: true, status: "HEALTHY", latency_ms: latency, detail: RESEND_SENDING_ONLY_PROBE_DETAIL };
    }
    const detailSuffix = msg ? ` — ${msg}` : "";
    return { name, configured: true, status: "UNHEALTHY", latency_ms: latency, detail: `HTTP ${res.status}${detailSuffix}` };
  } catch (err) {
    return { name, configured: true, status: "UNHEALTHY", latency_ms: Date.now() - started, detail: (err instanceof Error ? err.message : String(err)).slice(0, 140) };
  }
}

healthRouter.get("/health/providers", async (c) => {
  const secret = env.EDGE_ORIGIN_SECRET;
  if (!secret) return c.json({ error: "Not Found" }, 404);
  const auth = c.req.header("Authorization") ?? "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return c.json({ error: "Not Found" }, 404);

  const rows: ProviderProbeRow[] = await Promise.all([
    probeAuthChat("kilo", env.KILOCODE_API_KEY, "https://ai-gateway.kilo.ai/api/v1", "Qwen/Qwen3-235B-A22B-Instruct"),
    // ✅ OWNER REQUIREMENT (2026-12-11): bynara joined the seeded cascade —
    // its /models REQUIRES auth, so the read-only GET is a REAL key check.
    probeAuthGet("bynara", env.BYNARA_API_KEY, "https://router.bynara.id/v1/models", (body) => {
      const n = Array.isArray((body as { data?: unknown[] } | null)?.data) ? (body as { data: unknown[] }).data.length : 0;
      return n ? `${n} models visible` : "key accepted";
    }),
    probeAuthGet("openrouter", env.OPENROUTER_API_KEY, "https://openrouter.ai/api/v1/auth/key"),
    probeAuthChat("nvidia", env.NVIDIA_API_KEY, "https://integrate.api.nvidia.com/v1", "ibm/granite-3.0-8b-instruct"),
    probeAuthGet("groq", env.GROQ_API_KEY, "https://api.groq.com/openai/v1/models", (body) => {
      const n = Array.isArray((body as { data?: unknown[] } | null)?.data) ? (body as { data: unknown[] }).data.length : 0;
      return n ? `${n} models visible` : "key accepted";
    }),
    probeAuthGet("resend", env.RESEND_API_KEY, "https://api.resend.com/domains", (body) => {
      const list = (body as { data?: Array<{ status?: string }> } | null)?.data;
      const verified = Array.isArray(list) ? list.filter((d) => d?.status === "verified").length : -1;
      return verified >= 0 ? `${verified} verified domain(s)` : "key accepted";
    }),
  ]);

  const kilo = rows[0];
  const failing = rows.filter((r) => r.status === "UNHEALTHY");
  const configuredCount = rows.filter((r) => r.configured).length;
  const ok = configuredCount > 0 && !(kilo.configured && kilo.status === "UNHEALTHY") && failing.length === 0;

  return c.json(
    {
      ok,
      checked_at: new Date().toISOString(),
      summary: `configured=${configuredCount}/${rows.length} failing=${failing.length}`,
      providers: rows,
    },
    ok ? 200 : 503,
  );
});

healthRouter.get("/ready", async (c) => {
  try {
    await db.execute(sql`SELECT 1`);
    return c.json({ status: "ready" }, 200);
  } catch {
    return c.json({ status: "not_ready" }, 503);
  }
});

healthRouter.get("/live", (c) => {
  return c.json({ status: "alive" }, 200);
});

export { healthRouter };
