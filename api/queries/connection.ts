import { randomInt } from "node:crypto";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { env } from "../lib/env.js";
import { logger } from "../lib/logger.js";

function sanitizeDbUri(raw: string): string {
  // ✅ ROOT-CURE (2026-11-13): an unset DATABASE_URL crashed module init with
  // "Cannot read properties of undefined (reading 'replaceAll')" — surfacing
  // in logs as "[AiRouter] pool load failed" on every dynamic-router round.
  // Empty string → the pool creation reports a clear connection error instead.
  return (raw ?? "").replaceAll(/[?&]ssl-mode=[^&]*/g, "").replace(/\?$/, "");
}

function createPoolConfig(): mysql.PoolOptions {
  // ✅ ROOT-CURE (2026-12-22, local-fallback database): when the managed
  // database is unreachable the container boots a fallback MariaDB bound to
  // 127.0.0.1 (see db/entrypoint.sh) and repoints DATABASE_URL at it. A
  // loopback server has no TLS listener — forcing the production SSL path
  // would fail every handshake — and loopback traffic never leaves the host,
  // so SSL adds nothing there. Detect it once from the sanitized URI.
  const dbUri = sanitizeDbUri(env.DATABASE_URL);
  const isLoopbackDb = /@(?:localhost|127\.0\.0\.1|\[::1\]|::1)[:/]/.test(dbUri);
  const baseConfig: mysql.PoolOptions = {
    uri: dbUri,
    connectTimeout: 15000,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 30000,
    namedPlaceholders: true,
    maxIdle: 5,
    idleTimeout: 60000,
    // ✅ SECURITY HARDENING (post-audit): multi-statement capability is NOT
    // needed by any application query (all Drizzle/SQL calls are single
    // statements) and it widens the blast radius of any future SQLi from one
    // statement to arbitrary stacked statements. It stays enabled ONLY on the
    // dedicated schema-init pool (see getRawConnection) which must run
    // db/init-schema.sql as one batch on first boot.
    multipleStatements: false,
  };

  if ((env.NODE_ENV === "production" || env.DATABASE_URL?.includes("aivencloud.com")) && !isLoopbackDb) {
    if (env.DATABASE_SSL_CA) {
      baseConfig.ssl = { ca: env.DATABASE_SSL_CA, rejectUnauthorized: true };
      logger.info("[DB] SSL connection with CA verification enabled (rejectUnauthorized: true)");
      if (env.DATABASE_SSL_CERT && env.DATABASE_SSL_KEY) {
        baseConfig.ssl.cert = env.DATABASE_SSL_CERT;
        baseConfig.ssl.key = env.DATABASE_SSL_KEY;
      }
    } else {
      // ⚠️ SECURITY WARNING: rejectUnauthorized: false allows MITM attacks.
      // STAGED FIX: We keep the connection working to avoid breaking production.
      // NEXT STEP: Download CA cert from Aiven dashboard → add as DATABASE_SSL_CA in HF Secrets.
      // Once set, this code automatically uses proper CA verification.
      if (env.NODE_ENV === "production") {
      logger.error(
        "Security warning: Database SSL without CA verification. Action required — add DATABASE_SSL_CA secret.");
      } else {
        logger.warn("[DB] DATABASE_SSL_CA not set — using rejectUnauthorized: false (development only)");
      }
      baseConfig.ssl = { rejectUnauthorized: false };
    }
  } else if (isLoopbackDb) {
    logger.info("[DB] Loopback database (in-container fallback) — SSL disabled by design");
  }

  return baseConfig;
}

// ── Connection Pool with Self-Healing Retry Logic ────────────────
const poolConfig = createPoolConfig();
// `pool` is created once and never reassigned — declare as `const` so the
// binding cannot be accidentally re-bound elsewhere (SonarCloud S6861:
// mutable `let` exports are a code smell).
const pool: mysql.Pool = mysql.createPool(poolConfig);
// Dedicated pool for schema initialization only (multipleStatements enabled).
// Created lazily on first getRawConnection call (first boot runs db-init).
let initPool: mysql.Pool | null = null;
let isMockMode = false;

async function testConnection(retries = 3, delay = 1000): Promise<void> {
  let lastErr: Error | null = null;
  for (let i = 0; i < retries; i++) {
    try {
      await pool.execute("SELECT 1");
      logger.info(`[DB] Connection pool verified (Attempt ${i + 1}/${retries})`);
      return;
    } catch (err) {
      lastErr = err as Error;
      logger.warn(`[DB] Connection attempt ${i + 1}/${retries} failed`, { error: (err as Error).message });
      if (i < retries - 1) {
        await new Promise(res => setTimeout(res, delay)); // NOSONAR: intentional sequential/throttled processing (retry backoff)
      }
    }
  }
  // ✅ SECURITY FIX (audit run-3, sandbox-mode-inmemory-degradation): Sandbox
  // Mode used to engage SILENTLY whenever NODE_ENV ≠ 'production' — a typo
  // ('prod'), a manual container exec, or an unset NODE_ENV degraded the whole
  // platform to an in-memory fake DB where withTransaction() never runs its
  // callback and insert() fabricates success. The fallback is now EXPLICIT
  // OPT-IN: vitest keeps its contract via NODE_ENV=test, humans opt in via
  // ELBAZ_SANDBOX_MODE=1 for local dev without MySQL — anything else fails
  // loudly exactly like production.
  const sandboxAllowed =
    process.env.ELBAZ_SANDBOX_MODE === "1" || process.env.NODE_ENV === "test";
  if (!sandboxAllowed) {
    // ✅ BOOT RACE FIX (review 2026-12-02): this fire-and-forget probe used to
    // process.exit(1) after ~3-4s — killing the process BEFORE boot.ts's
    // designed migration retry path (3 attempts, 5s/15s backoff, ~23s budget)
    // could ever fire. A cold Aiven database (or a HF Space restart racing a
    // DB wake-up) turned every deploy into a crash-loop instead of the
    // intended retry-then-boot-degraded behavior. The probe now REPORTS and
    // lets boot.ts own the retry/reporting contract (checks.migrations in
    // /api/health); the mysql2 pool self-heals once the DB answers, so a
    // slow-to-wake database recovers without operator intervention.
    logger.error("[DB] Initial connection probe failed — boot.ts migration retries will handle the wait", {
      error: lastErr?.message,
      nodeEnv: env.NODE_ENV,
    });
    return;
  }
  logger.error('[DB] Could not connect to MySQL. Enabling "Elite Sandbox Mode" (In-Memory Data) — explicit opt-in (ELBAZ_SANDBOX_MODE=1 / test env).');
  isMockMode = true;
}

// Fire-and-forget: test connection in background. boot.ts calls
// ensureDatabase before any queries. We use `void` rather than `await` so
// module load is not blocked.
// NOSONAR — top-level await would block module load on DB connection, which
// we explicitly want to avoid for sandbox-mode fallback.
void testConnection(); // NOSONAR — top-level await not supported in this module context

// Helper: build the in-memory mock query result used in Sandbox Mode.
// Extracted from the Proxy handler so we do not nest function declarations
// more than four levels deep (SonarCloud S2004). The chained builder
// helpers (`limitFn`, `whereFn`, `fromFn`) are module-scope constants so
// the arrow functions inside `buildMockQueryResult` stay flat (≤4 levels).
const emptyList: unknown[] = [];
const emptyObject: Record<string, unknown> = {};
const limitFn = (): unknown[] => emptyList;
const whereFn = () => ({ limit: limitFn });
const fromFn = () => ({ where: whereFn });

function buildMockQueryResult(): unknown {
  return {
    where: whereFn,
    select: () => ({ from: fromFn }),
    insert: () => ({ values: () => [{ insertId: randomInt(1, 10000) }] }),
    update: () => ({ set: () => ({ where: () => emptyObject }) }),
  };
}

// Proxy DB object to handle Mock Mode
const drizzleDb = drizzle(pool);
const db = new Proxy(drizzleDb, {
  get(target, prop, receiver) {
    if (isMockMode) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
      return (..._args: any[]) => {
        logger.info(`[Sandbox] Intercepted DB call: ${String(prop)}`);
        return buildMockQueryResult();
      };
    }
    return Reflect.get(target, prop, receiver);
  }
});

function getDb() {
  return db;
}

export async function getRawConnection(): Promise<mysql.PoolConnection> {
  // ✅ SECURITY HARDENING (post-audit): db-init is the ONLY consumer of raw
  // connections and the ONLY code path that needs multipleStatements (it runs
  // db/init-schema.sql as a single batch on first boot). Give it its own pool
  // so the shared application pool can keep multipleStatements disabled.
  if (!initPool) {
    const initConfig: mysql.PoolOptions = { ...poolConfig, multipleStatements: true };
    initPool = mysql.createPool(initConfig);
  }
  const conn = await initPool.getConnection();
  try {
    return conn;
  } catch (err) {
    conn.release();
    throw err;
  }
}

// ── Transactions ─────────────────────────────────────────────────
function withTransaction<T>(fn: (tx: typeof db) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    return fn(tx as unknown as typeof db);
  });
}

/**
 * ✅ PRODUCTION-READINESS (audit 2026-11-30, graceful-shutdown): end BOTH
 * pools on SIGTERM/SIGINT so the container drains instead of leaving open
 * sockets that keep the pod alive until the platform kill timeout.
 * Idempotent and best-effort — an already-closed pool never blocks shutdown.
 */
async function closeAllPools(): Promise<void> {
  const jobs: Array<Promise<unknown>> = [];
  if (initPool) {
    jobs.push(initPool.end().catch(() => { /* already closed/closing */ }));
  }
  jobs.push(pool.end().catch(() => { /* already closed/closing */ }));
  await Promise.all(jobs);
}

export { closeAllPools, db, getDb, pool, poolConfig as connectionConfig, withTransaction };
export type Database = typeof db;
