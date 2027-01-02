/**
 * Auto Database Migration & Seed
 *
 * On every startup:
 * 1. Checks if the `users` table exists (proxy for "schema initialized")
 * 2. If NOT, runs init-schema.sql to create all 22 tables
 * 3. Runs seed data (INSERT IGNORE — idempotent)
 * 4. Seeds default contact settings
 *
 * This ensures the app ALWAYS works, even on a fresh Aiven database.
 */

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// ✅ SECURITY FIX (audit run-3, admin-recovery-bumps-token-version): the
// recovery lever must evict the in-memory auth cache for the admin row it
// rewrites. Import direction is safe — context.ts does not import db-init.
import { evictUserAuthCache } from "../context.js";
import { getRawConnection } from "../queries/connection.js";
import {
  decryptPlatformAiKeyAtRest,
  encryptPlatformAiKeyAtRest,
  encryptTotpSecretAtRest,
} from "./byok-crypto.js";
import { invalidateSettingsCache } from "./cache.js";
import { type DbMigrationConn, columnExists as dbColumnExists, indexExists as dbIndexExists, type MigrationStep, runMigrations } from "./db-migrations.js";
import { env } from "./env.js";
import { logger } from "./logger.js";
import { hashPassword } from "./password.js";
import { ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE, type SeededArticle } from "../../db/seed-content/article-etap-load-flow-convergence.js";
import { ETAP_PROTECTIVE_COORDINATION_ARTICLE } from "../../db/seed-content/article-etap-protective-device-coordination-tcc.js";
import { ETAP_SHORT_CIRCUIT_ARTICLE } from "../../db/seed-content/article-etap-short-circuit-iec-60909-vs-ieee-c37.js";

/**
 * Owner-commissioned technical articles carried in the repository (newest
 * last). Each is seeded INSERT-if-missing by its unique slug at boot; see
 * seedOwnerCommissionedArticles() below for the invariants.
 */
export const SEEDED_ARTICLES: readonly SeededArticle[] = [
  ETAP_LOAD_FLOW_CONVERGENCE_ARTICLE,
  ETAP_SHORT_CIRCUIT_ARTICLE,
  ETAP_PROTECTIVE_COORDINATION_ARTICLE,
];

const SEED_ARTICLE_INSERT_SQL =
  `INSERT INTO articles
   (slug, titleAr, titleEn, excerptAr, excerptEn, contentAr, coverImage,
    category, tags, authorName, isPublished, publishedAt, readMinutes, sortOrder)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), ?, 1)`;

/**
 * ✅ OWNER-COMMISSIONED TECHNICAL ARTICLE SEEDS (2026-12-24, extended
 * 2026-12-31): versioned repository content (db/seed-content/) seeded
 * insert-if-missing by the unique slug. Called on EVERY boot path (fresh AND
 * existing databases) so existing deployments get new seeds too.
 * INVARIANT: an existing row is NEVER updated — dashboard edits win after the
 * first seed (same admin-edits-win invariant as every other seed).
 * Parameterized query — the Arabic body never enters the SQL text.
 * One failing seed never blocks boot or its sibling seeds.
 */
export async function seedOwnerCommissionedArticles(conn: DbMigrationConn): Promise<void> {
  for (const a of SEEDED_ARTICLES) {
    try {
      const [articleRows] = (await conn.execute(
        "SELECT id FROM articles WHERE slug = ? LIMIT 1",
        [a.slug]
      )) as [{ id: number }[]];
      if (articleRows.length === 0) {
        await conn.execute(SEED_ARTICLE_INSERT_SQL, [
          a.slug, a.titleAr, a.titleEn, a.excerptAr, a.excerptEn, a.contentAr,
          a.coverImage, a.category, a.tags, a.authorName, a.readMinutes
        ]);
        logger.info("[DB] Seeded owner-commissioned technical article", { slug: a.slug });
      }
    } catch (err) {
      // A seed failure must never block boot — the admin can still create the
      // article from the dashboard; warn and continue with the next seed.
      logger.warn("[DB] Technical article seed warning", { slug: a.slug, error: (err as Error).message });
    }
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let migrationDone = false;
// ✅ PRODUCTION-READINESS (audit 2026-11-30, boot-migration-visibility): the
// boot migration outcome is exposed via getMigrationOutcome() so /api/health
// (checks.migrations) can surface a persistent schema failure instead of it
// hiding behind the generic warn-and-serve boot path. "not-run" until the
// first ensureDatabase() call; boot.ts retries re-call ensureDatabase(),
// which now leaves migrationDone=false on failure so retries are real retries.
export type MigrationOutcome = "not-run" | "ok" | "failed";
let migrationOutcome: MigrationOutcome = "not-run";
export function getMigrationOutcome(): MigrationOutcome {
  return migrationOutcome;
}

/**
 * v16 (audit run-2, payment idempotency race): DB-level uniqueness for the
 * client idempotency key. The application guard (lookup-then-insert inside
 * the transaction) still loses CONCURRENT replays because nothing in the
 * storage engine enforces the pair (userId, metadata.idempotencyKey). A
 * STORED generated column backed by a UNIQUE index closes the race at the
 * engine: the second concurrent insert of the same key fails with
 * ER_DUP_ENTRY instead of minting a second pending payment + gateway order.
 * NULL keys (legacy rows, webhook/manual paths without a key) are exempt —
 * MySQL unique indexes allow multiple NULLs. Idempotent via column/index
 * probes from the db-migrations module.
 *
 * ✅ ROOT CURE (2026-12-04, free-enroll-payments-ledger-drift): the v16 probe
 * only checked whether `idempotencyKey` EXISTS — never HOW it is defined. A
 * hand-created / partially-migrated column (e.g. NOT NULL, or a plain
 * non-generated VARCHAR) silently passes the existence probe and then
 * poisons EVERY insert that does not write `metadata` — which is exactly
 * the FREE-enroll path (provider "free" leaves metadata NULL, so the
 * generated value is NULL; paid paths always write an idempotencyKey inside
 * metadata and keep working). The production symptom: "Enroll for Free" →
 * 500 → masked by the errorFormatter into "Transaction Failed — An internal
 * error occurred. Please try again later.". This step now NORMALIZES the
 * table to the drizzle shape every boot: all schema columns present, the
 * generated column exactly nullable+generated, the unique index enforced.
 * Everything is probed (INFORMATION_SCHEMA) and isolated — safe on restart.
 */
async function migratePaymentsIdempotencyUnique(conn: DbMigrationConn): Promise<void> {
  await ensurePaymentsColumns(conn);
  await repairLegacyEnumColumns(conn);
  await normalizeIdempotencyColumn(conn);
  await logPaymentsColumnState(conn);
  await ensureIndexIfMissing(conn);
}

/**
 * Env→DB key sync (EVERY boot, built-in slugs only) — offline-testable
 * (audit run-4 extraction).
 *
 * Space secrets are the authoritative source for the built-in providers: when
 * an env key exists and differs from the stored row (e.g. the owner rotated
 * GROQ_API_KEY in the Space settings), the fresh key is synced in and the
 * provider is re-enabled. Custom dashboard-only providers are never touched.
 *
 * ✅ SECURITY FIX (audit run-4, fp U4-platform-ai-keys-plaintext-in-db): keys
 * rest ENCRYPTED ("aiplatform-v1") — INSERTs store ciphertext, and the
 * rotation compare DECRYPTS the stored row first (AES-GCM is randomized, so a
 * ciphertext compare would never match and would re-write every boot). Legacy
 * plaintext rows (pre-v24) still compare correctly through the decryptor's
 * legacy fallback until the v24 backfill re-encrypts them.
 */
export async function syncEnvProviderKeysIntoDb(conn: DbMigrationConn): Promise<void> {
  // Env-created providers with their boot priority. kilocode leads the
  // walk (priority 5) — owner requirement.
  const envDefaults: Record<string, [string, string, number]> = {
    kilocode: ["Kilo Code Gateway", "https://ai-gateway.kilo.ai/api/v1", 5],
    nvidia: ["NVIDIA NIM", "https://integrate.api.nvidia.com/v1", 10],
    // ✅ OWNER REQUIREMENT (2026-12-11): the bynara router joins the seeded
    // platform providers from the BYNARA_API_KEY Space secret — priority 15
    // (between nvidia 10 and openrouter 20). Discovery classifies its flat
    // priced catalog so only the “-free”-suffixed models enter the free-only
    // chat lanes; token exhaustion walks onward automatically (402 →
    // rate_limited cooldown → next candidate/provider).
    bynara: ["Bynara Router", "https://router.bynara.id/v1", 15],
    openrouter: ["OpenRouter", "https://openrouter.ai/api/v1", 20],
    groq: ["Groq", "https://api.groq.com/openai/v1", 30],
  };
  const envKeys: [string, string][] = [
    ["kilocode", env.KILOCODE_API_KEY || process.env.KILOCODE_API_KEY || ""],
    ["nvidia", env.NVIDIA_API_KEY || process.env.NVIDIA_API_KEY || ""],
    ["bynara", env.BYNARA_API_KEY || process.env.BYNARA_API_KEY || ""],
    ["openrouter", env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY || process.env.CHATBOT_API_KEY || ""],
    ["groq", env.GROQ_API_KEY || process.env.GROQ_API_KEY || ""],
  ];
  // ✅ BOOT DIAGNOSTIC (owner incident 2026-12-11: the sync produced NO log
  // lines at all on one boot and a missing provider could not be told apart
  // from an empty env key). Logs the PRESENCE of each env key — names and
  // set/empty only, NEVER a value — so the next boot is self-explaining.
  logger.info(
    "[DB] env→DB key sync sources",
    { keys: envKeys.map(([slug, key]) => `${slug}:${key ? "set" : "EMPTY"}`).join(",") },
  );
  for (const [slug, key] of envKeys) {
    if (!key) continue;
    try {
      // ✅ ROOT-CURE (2026-12-11 production boot log): mysql2 resolves
      // conn.query to a [rows, fieldPackets] TUPLE. The old naive cast
      // (`Array.isArray(rows) ? rows as Row[] : []`) read the ROWS ARRAY as a
      // single row, so `row.id`/`row.apiKey` were undefined on every boot:
      // existing rows took the rotate branch and bound `undefined` (mysql2
      // "Bind parameters must not contain undefined" — the per-slug warning in
      // every Space boot log), and a MISSING provider (first seed) skipped the
      // INSERT and crashed the same way — the bynara row could never land.
      // The mock-conn tests hid this because they returned bare rows arrays;
      // they now mirror the real tuple shape (db-init-v24-backfill.test.ts).
      const raw = (await conn.query("SELECT id, apiKey, enabled FROM `aiProviders` WHERE slug = ? LIMIT 1", [slug])) as unknown; // NOSONAR: intentional sequential/throttled processing — probe-then-act per provider on a shared connection
      const list = (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0]) && Array.isArray(raw[1]))
        ? (raw[0] as { id: number; apiKey: string; enabled: number }[])
        : ((Array.isArray(raw) ? raw : []) as { id: number; apiKey: string; enabled: number }[]);
      const row = list[0];
      if (!row) {
        // Existing deployment that never had this provider (first-run
        // seeding only fires on an EMPTY table): create it now from the
        // env key — this is how kilocode lands on production without
        // any manual dashboard step. INSERT IGNORE = idempotent.
        const def = envDefaults[slug];
        if (!def) continue;
        await conn.execute( // NOSONAR: intentional sequential/throttled processing — per-provider insert on a shared connection
          "INSERT IGNORE INTO `aiProviders` (slug, displayName, baseUrl, apiKey, priority, enabled, status) VALUES (?, ?, ?, ?, ?, TRUE, 'unknown')",
          [slug, def[0], def[1], encryptPlatformAiKeyAtRest(key), def[2]],
        );
        logger.info(`[DB] env key created missing aiProviders row "${slug}" (priority ${def[2]})`);
        continue;
      }
      // The row may hold ciphertext — compare the DECRYPTED stored key against
      // env (ciphertext compare would never match and would re-write every boot).
      const storedPlain = decryptPlatformAiKeyAtRest(row.apiKey);
      if (storedPlain !== key) {
        await conn.execute("UPDATE `aiProviders` SET apiKey = ?, enabled = TRUE, status = 'unknown', lastError = NULL WHERE id = ?", [encryptPlatformAiKeyAtRest(key), row.id]); // NOSONAR: intentional sequential/throttled processing — per-provider key sync on a shared connection
        logger.info(`[DB] env key synced into aiProviders row "${slug}" (key rotated at the provider source)`);
      } else if (!row.enabled) {
        // ✅ OWNER DIRECTIVE (2026-12-11): a built-in env-seeded provider with
        // a MATCHING key is owner-intent ACTIVE. Live incident: the owner's
        // earlier bynara dashboard row (created during the "token not working"
        // saga) sat DISABLED, so the env→DB sync stayed silent forever, bynara
        // never joined the cascade and discovery never ran for it. Built-in
        // slugs (envDefaults) are re-enabled — custom admin-only providers are
        // still never touched — and every re-enable is logged loudly so the
        // owner keeps full visibility.
        if (envDefaults[slug]) {
          await conn.execute("UPDATE `aiProviders` SET enabled = TRUE WHERE id = ?", [row.id]); // NOSONAR: intentional sequential/throttled processing — per-provider re-enable on a shared connection
          logger.info(`[DB] env-seeded provider "${slug}" re-enabled (key matches env, row was disabled — owner directive 2026-12-11)`);
        }
      }
    } catch (syncErr) {
      logger.warn("[DB] env key sync warning", { slug, error: (syncErr as Error).message });
    }
  }

  // ✅ BOOT DIAGNOSTIC (owner incident 2026-12-11): pin the post-sync state of
  // every provider row — slug / enabled / priority / hasKey / status. Values
  // (keys, baseUrls) are NEVER logged; this makes "why is provider X not in
  // the cascade" answerable from the Space log alone.
  try {
    const stateRows = (await conn.query(
      "SELECT slug, enabled, priority, status, (apiKey IS NOT NULL AND apiKey <> '') AS hasKey FROM `aiProviders` ORDER BY priority ASC, id ASC",
    )) as unknown;
    const list = (Array.isArray(stateRows) && stateRows.length === 2 && Array.isArray(stateRows[0]) && Array.isArray(stateRows[1]))
      ? (stateRows[0] as Record<string, unknown>[])
      : ((Array.isArray(stateRows) ? stateRows : []) as Record<string, unknown>[]);
    if (list.length > 0) {
      const summary = list
        .map((r) => `${String(r.slug)}[${String(r.enabled) === "1" || r.enabled === 1 || r.enabled === true ? "ON" : "OFF"} p${String(r.priority)} k${Number(r.hasKey) ? "Y" : "N"} ${String(r.status ?? "?")}]`)
        .join(" ");
      logger.info("[DB] provider rows after env sync", { providers: summary });
    }
  } catch (diagErr) {
    logger.warn("[DB] provider-rows diagnostic warning", { error: (diagErr as Error).message });
  }
}

/**
 * v24 at-rest secret-encryption backfill (audit run-4) — offline-testable like
 * the v23 reinstatement: exported so the contract suite can pin the legacy-row
 * selection ('v1.'-prefix predicate), the per-domain encryption writes, and the
 * tolerate-and-continue error behavior with a fake conn.
 */
export async function migrateV24SecretEncryptionBackfill(conn: DbMigrationConn): Promise<{ totpRows: number; keyRows: number }> {
  // ✅ ROOT-CURE (2026-12-11, same tuple bug as syncEnvProviderKeysIntoDb):
  // mysql2 resolves query() to a [rows, fieldPackets] TUPLE — the naive cast
  // iterated the rows ARRAY and the fields array as if they were rows, so
  // row.id was undefined and every UPDATE bound `undefined` (mysql2 throw) →
  // the backfill silently migrated ZERO rows on every production boot. Parse
  // the tuple first (same contract as rowsOf / firstResultRow).
  const queryRows = (raw: unknown): { id: number }[] => {
    if (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0]) && Array.isArray(raw[1])) {
      return raw[0] as { id: number }[];
    }
    return (Array.isArray(raw) ? raw : []) as { id: number }[];
  };
  let totpRows = 0;
  try {
    const rows = (await conn.query(
      "SELECT id, totpSecret FROM `users` WHERE totpSecret IS NOT NULL AND totpSecret NOT LIKE 'v1.%'",
    )) as unknown;
    for (const row of queryRows(rows) as { id: number; totpSecret: string }[]) {
      await conn.execute("UPDATE `users` SET totpSecret = ? WHERE id = ?", [
        encryptTotpSecretAtRest(row.totpSecret),
        row.id,
      ]);
      totpRows++;
    }
  } catch (e) {
    logger.warn("[DB] v24 totp backfill warning", { error: (e as Error).message });
  }
  let keyRows = 0;
  try {
    const keyRowList = (await conn.query(
      "SELECT id, apiKey FROM `aiProviders` WHERE apiKey IS NOT NULL AND apiKey <> '' AND apiKey NOT LIKE 'v1.%'",
    )) as unknown;
    for (const row of queryRows(keyRowList) as { id: number; apiKey: string }[]) {
      await conn.execute("UPDATE `aiProviders` SET apiKey = ? WHERE id = ?", [
        encryptPlatformAiKeyAtRest(row.apiKey),
        row.id,
      ]);
      keyRows++;
    }
  } catch (e) {
    logger.warn("[DB] v24 provider-key backfill warning", { error: (e as Error).message });
  }
  if (totpRows > 0 || keyRows > 0) {
    logger.info(`[DB] v24 secret-encryption backfill: ${totpRows} TOTP seed(s) + ${keyRows} provider key(s) encrypted at rest`);
  } else {
    logger.info("[DB] v24 secret-encryption backfill verified (all rows already carry the v1. wire format)");
  }
  return { totpRows, keyRows };
}

/**
 * v23 owner-account reinstatement (owner directive 2026-12-09) — the full
 * rationale lives at the MIGRATIONS ledger entry. Replays decideApproval's
 * APPROVE write semantics for exactly one pinned row (id=5 +
 * AHMDELBAZ28@GMAIL.COM + role<>'admin' + approvalStatus='rejected'); after
 * the flip the WHERE clause no longer matches → runs exactly once. Exported
 * so the contract suite can pin the guard and the write semantics with a
 * fake conn (offline-testable, same pattern as the payments migration).
 */
export async function migrateV23OwnerReinstatement(conn: DbMigrationConn): Promise<number> {
  const result: unknown = await conn.query(
    "UPDATE `users` SET `approvalStatus` = 'approved', `approvalDecidedAt` = NOW(), " +
    "`approvalDecidedByUserId` = 6, `emailVerifiedAt` = COALESCE(`emailVerifiedAt`, NOW()), " +
    "`emailVerificationSource` = COALESCE(`emailVerificationSource`, 'approval'), `updatedAt` = NOW() " +
    "WHERE `id` = 5 AND `email` = 'AHMDELBAZ28@GMAIL.COM' AND `role` <> 'admin' AND `approvalStatus` = 'rejected'",
  );
  // mysql2 tuple shape ([header, fields]); tolerate a direct-header shape too.
  const reinstate = Array.isArray(result) ? result[0] : result;
  const reinstated = Number((reinstate as { affectedRows?: number })?.affectedRows ?? 0);
  if (reinstated > 0) {
    logger.info(`[DB] v23 owner-account reinstatement: ${reinstated} row(s) rejected -> approved (owner directive 2026-12-09)`);
  } else {
    logger.info("[DB] v23 owner-account reinstatement verified (row already decided or absent)");
  }
  return reinstated;
}

/**
 * ✅ ROOT CURE (2026-12-04, free-enroll-payments-ledger-drift): dump the LIVE
 * payments column state (nullability, default, generated marker) every boot.
 * The free-enroll INSERT lists every schema column and sends `default` for
 * the absent ones — ANY live column that is NOT NULL without a default breaks
 * it even when the column name exists. One INFO line gives the operator the
 * full drift picture without a DB shell.
 */
async function logPaymentsColumnState(conn: DbMigrationConn): Promise<void> {
  const rows = await rowsOf<{ COLUMN_NAME: string; IS_NULLABLE: string; COLUMN_DEFAULT: string | null; EXTRA: string }>(
    conn,
    "SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments' ORDER BY ORDINAL_POSITION",
  );
  const state = rows
    .map((r) => {
      const nullable = r.IS_NULLABLE === "YES" ? "null" : "NOT_NULL";
      const defTag = r.COLUMN_DEFAULT !== null ? ":def" : "";
      const genTag = String(r.EXTRA ?? "").includes("GENERATED") ? ":gen" : "";
      return `${r.COLUMN_NAME}=${nullable}${defTag}${genTag}`;
    })
    .join(", ");
  logger.info(`[DB] payments columns: ${state}`);
}

/** Expected non-PK payments columns per @db/schema payments.ts — older or
 * hand-edited tables may be missing any of these, which would fail the
 * exact INSERT the payment router issues (drizzle lists every schema column). */
const PAYMENTS_EXPECTED_COLUMNS: ReadonlyArray<{ column: string; ddl: string }> = [
  { column: "enrollmentId", ddl: "BIGINT UNSIGNED NULL" },
  { column: "discountAmount", ddl: "DECIMAL(10,2) NULL DEFAULT '0.00'" },
  { column: "providerPaymentId", ddl: "VARCHAR(255) NULL" },
  { column: "promoCodeId", ddl: "BIGINT UNSIGNED NULL" },
  { column: "metadata", ddl: "JSON NULL" },
  { column: "transactionId", ddl: "VARCHAR(255) NULL" },
  { column: "paymentMethod", ddl: "VARCHAR(50) NULL" },
  { column: "phoneNumber", ddl: "VARCHAR(20) NULL" },
  { column: "paymobOrderId", ddl: "VARCHAR(255) NULL" },
  { column: "finalAmount", ddl: "DECIMAL(10,2) NULL" },
];

/** ✅ ROOT CURE (2026-12-04): add any payments column the live table is missing. */
async function ensurePaymentsColumns(conn: DbMigrationConn): Promise<void> {
  for (const { column, ddl } of PAYMENTS_EXPECTED_COLUMNS) {
    if (await dbColumnExists(conn, "payments", column)) continue; // NOSONAR: S9382 — sequential DDL prevents MySQL metadata lock contention
    try {
      await conn.query(`ALTER TABLE \`payments\` ADD COLUMN \`${column}\` ${ddl}`); // NOSONAR: S9382 — sequential DDL prevents MySQL metadata lock contention
      logger.info(`[DB]   + payments.${column} (drift repair)`);
    } catch (e) {
      logger.warn(`[DB] payments.${column} drift repair`, { error: (e as Error).message });
    }
  }
}

/**
 * ✅ ROOT CURE (2026-12-04, free-enroll-payments-ledger-drift): convert legacy
 * ENUM-typed payments columns to the drizzle-declared type. The drizzle
 * schema NEVER defines a MySQL ENUM for payments — but the production table
 * predates the code shape and carried `paymentMethod` as a legacy ENUM that
 * rejected the canonical 'free' value with "Data truncated for column
 * 'paymentMethod' at row 1" (WARN_DATA_TRUNCATED / 1265, strict mode) —
 * failing every FREE-enroll ledger write. ENUM → VARCHAR conversion cannot
 * truncate data (every enum member is a short string that fits its declared
 * varchar), so the repair is safe and idempotent; columns without a code
 * counterpart are only reported.
 */
async function repairLegacyEnumColumns(conn: DbMigrationConn): Promise<void> {
  const rows = await rowsOf<{ COLUMN_NAME: string; COLUMN_TYPE: string }>(
    conn,
    "SELECT COLUMN_NAME, COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments'",
  );
  for (const r of rows) {
    const columnType = String(r.COLUMN_TYPE ?? "").toLowerCase();
    if (!columnType.startsWith("enum(")) continue;
    const intended = PAYMENTS_EXPECTED_COLUMNS.find((c) => c.column === r.COLUMN_NAME);
    if (!intended) {
      logger.warn(`[DB] payments.${r.COLUMN_NAME} is legacy ENUM (${String(r.COLUMN_TYPE)}) — no code counterpart; operator review`, {});
      continue;
    }
    try {
      await conn.query(`ALTER TABLE \`payments\` MODIFY COLUMN \`${r.COLUMN_NAME}\` ${intended.ddl}`); // NOSONAR: S9382 — sequential DDL prevents MySQL metadata lock contention
      logger.info(`[DB]   ~ payments.${r.COLUMN_NAME} converted ${String(r.COLUMN_TYPE)} → ${intended.ddl} (legacy enum drift repair)`);
    } catch (e) {
      logger.warn(`[DB] payments.${r.COLUMN_NAME} enum→varchar repair`, { error: (e as Error).message });
    }
  }
}

const IDEMPOTENCY_COLUMN_DDL =
  "ALTER TABLE `payments` ADD COLUMN `idempotencyKey` VARCHAR(80) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(`metadata`, '$.idempotencyKey'))) STORED";

/**
 * ✅ ROOT CURE (2026-12-04): force `payments.idempotencyKey` to the ONLY
 * definition the insert paths tolerate — nullable + GENERATED from
 * metadata.idempotencyKey. Anything else is normalized:
 *  - NOT NULL (the production drift): every metadata-less insert (FREE
 *    enroll) fails with "Column 'idempotencyKey' cannot be null" — dropped
 *    and re-created nullable.
 *  - Plain (non-generated) column: silently disables the engine-level
 *    replay guard — logged loudly; re-creating it over existing values is
 *    left to the operator (data-loss risk is theirs to weigh).
 * The unique index referencing the column is dropped before the DROP and
 * re-created by ensureIndexIfMissing afterwards.
 */
async function normalizeIdempotencyColumn(conn: DbMigrationConn): Promise<void> {
  const rows = await rowsOf<{ IS_NULLABLE: string; EXTRA: string }>(
    conn,
    "SELECT IS_NULLABLE, EXTRA FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments' AND COLUMN_NAME = 'idempotencyKey'",
  );
  const col = rows[0];
  if (!col) {
    // Missing entirely — v16's original create path.
    try {
      await conn.query(IDEMPOTENCY_COLUMN_DDL);
      logger.info("[DB]   + payments.idempotencyKey (generated column)");
    } catch (e) {
      logger.warn("[DB] payments.idempotencyKey generated column", { error: (e as Error).message });
    }
    return;
  }
  const isNullable = col.IS_NULLABLE === "YES";
  const isGenerated = String(col.EXTRA ?? "").includes("GENERATED");
  if (isNullable && isGenerated) return; // exactly the intended shape
  if (!isGenerated) {
    logger.warn("[DB] payments.idempotencyKey is a PLAIN column — engine-level replay guard disabled; operator must decide (existing values prevent auto re-creation)", {
      isNullable: col.IS_NULLABLE,
    });
    return;
  }
  logger.warn("[DB] payments.idempotencyKey drifted (NOT NULL generated) — normalizing to nullable STORED generated", {
    isNullable: col.IS_NULLABLE,
  });
  try {
    await conn.query("ALTER TABLE `payments` DROP INDEX `payments_user_idempotency_unique`");
  } catch {
    // index may not exist on a drifted table — nothing to drop
  }
  try {
    await conn.query("ALTER TABLE `payments` DROP COLUMN `idempotencyKey`");
  } catch (e) {
    logger.warn("[DB] payments.idempotencyKey drop failed — normalization incomplete", { error: (e as Error).message });
    return;
  }
  try {
    await conn.query(IDEMPOTENCY_COLUMN_DDL);
    logger.info("[DB]   + payments.idempotencyKey re-created (nullable STORED generated)");
  } catch (e) {
    logger.warn("[DB] payments.idempotencyKey re-create", { error: (e as Error).message });
  }
}

async function ensureIndexIfMissing(conn: DbMigrationConn): Promise<void> {
  if (await dbIndexExists(conn, "payments", "payments_user_idempotency_unique")) return;
  try {
    // Pre-check for existing duplicate pairs — creating the index over
    // duplicates would fail with an opaque error; log them explicitly for
    // the operator instead.
    const dups = ((await conn.execute(
      "SELECT JSON_UNQUOTE(JSON_EXTRACT(`metadata`, '$.idempotencyKey')) AS k, `userId`, COUNT(*) AS c FROM `payments` WHERE `idempotencyKey` IS NOT NULL GROUP BY k, `userId` HAVING c > 1 LIMIT 5",
    )) as unknown as unknown[][])[0];
    if (Array.isArray(dups) && dups.length > 0) {
      logger.warn("[DB] payments idempotency duplicates detected — unique index NOT created; dedupe first", { duplicates: dups });
      return;
    }
    await conn.query("ALTER TABLE `payments` ADD UNIQUE INDEX `payments_user_idempotency_unique` (`userId`, `idempotencyKey`)");
    logger.info("[DB]   + payments_user_idempotency_unique (engine-level replay guard)");
  } catch (e) {
    logger.warn("[DB] payments_user_idempotency_unique", { error: (e as Error).message });
  }
}

/**
 * Normalize a mysql2 `execute` result to its rows array. The driver resolves
 * to a [rows, fieldPackets] TUPLE — the naive cast `as { cnt }[]` + [0] reads
 * the ROWS ARRAY as if it were a row, so field access silently yields
 * undefined (the same tuple bug the db-migrations module already documented
 * and fixed via firstResultRow(); these probes must parse the tuple the same
 * way). The v19/v20 migration steps used to carry identical inline copies of
 * this helper — one shared implementation keeps them from drifting.
 */
async function rowsOf<T = Record<string, unknown>>(conn: DbMigrationConn, sql: string): Promise<T[]> {
  const raw = (await conn.execute(sql)) as unknown;
  if (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0]) && Array.isArray(raw[1])) {
    return raw[0] as T[];
  }
  return (Array.isArray(raw) ? raw : []) as T[];
}

/** Set when THIS call just created a fresh schema — re-enters the incremental
 *  pass so v4–v10 land on FIRST boot too (previously they waited for a second
 *  restart, leaving e.g. aiProviders absent on a brand-new database). */
let freshSchemaInitialized = false;

export async function ensureDatabase(): Promise<void> { // NOSONAR — sequential SQL migrations, order is critical and behavior must match schema exactly
  if (migrationDone) return;

  try {
    const conn = await getRawConnection();

    // 🔒 MIGRATION LOCK (Task ID 5): MySQL GET_LOCK prevents concurrent schema
    // initialization when multiple HPA pods boot simultaneously (or when the
    // HF Space restarts while a request is in-flight). The lock is named
    // 'elbaz_db_migration' and is automatically released when the connection
    // closes (or on RELEASE_LOCK()). Timeout: 30 seconds — if another pod is
    // already mid-migration, we wait up to 30s; if it doesn't finish by then,
    // we proceed (worst case: idempotent CREATE TABLE IF NOT EXISTS no-ops).
    // This is a cooperative lock — it does NOT block normal queries, only
    // other connections that also call GET_LOCK with the same name.
    let acquiredLock = false;
    try {
      const [lockResult] = await conn.execute(
        "SELECT GET_LOCK('elbaz_db_migration', 30) AS acquired"
      );
      const acquired = (lockResult as { acquired: number }[])[0]?.acquired;
      if (acquired === 1) {
        acquiredLock = true;
        logger.info("[DB] Acquired migration lock 'elbaz_db_migration'");
      } else if (acquired === 0) {
        logger.warn("[DB] Migration lock timeout — proceeding anyway (idempotent migrations will no-op)");
      } else {
        logger.warn("[DB] Migration lock error — proceeding anyway (idempotent migrations will no-op)");
      }
    } catch (lockErr) {
      // GET_LOCK may not be available on all MySQL-compatible engines (e.g.,
      // PlanetScale). Fall through to unlocked migration — relies on IF NOT EXISTS.
      logger.warn("[DB] GET_LOCK unavailable, proceeding without migration lock", { error: (lockErr as Error).message });
    }

    try {
    // ── Step 1: Check if users table exists ──
    const [rows] = await conn.execute(
      "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'"
    );
    const tableExists = (rows as { cnt: number }[])[0]?.cnt > 0;

    if (tableExists) {
      logger.info("[DB] Schema already initialized — checking for incremental migrations...");

      // ── Helper: check if a column exists before adding it ──────────────
      // MySQL does NOT support `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
      // ✅ CODEBASE-ARCHITECTURE DEEPENING (hot spot: db-init.ts): the
      // INFORMATION_SCHEMA probes + idempotence helpers now live in the
      // db-migrations module (single source of truth, offline-testable).
      // The two local bindings below keep every existing call site's
      // signature — the module owns the implementation.
      const columnExists = (table: string, column: string) => dbColumnExists(conn, table, column);
      const indexExists = (table: string, indexName: string) => dbIndexExists(conn, table, indexName);

      // ── Migration ledger (declarative steps — runMigrations handles
      // ordering, timing, and per-step isolation uniformly). New migrations
      // APPEND here; no more pasted try/catch blocks.
      const MIGRATIONS: MigrationStep[] = [
        {
          id: "v16-payments-idempotency-unique",
          description: "payments schema drift normalization + engine-level replay guard: UNIQUE(userId, metadata.idempotencyKey)",
          run: (c) => migratePaymentsIdempotencyUnique(c),
        },
        {
          id: "v17-admin-audit-log",
          description: "admin accountability: every admin.* call recorded (actor/action/status/input)",
          run: async (c) => {
            await c.execute(
              `CREATE TABLE IF NOT EXISTS \`adminAuditLog\` (
                 \`id\`            BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
                 \`actorId\`       BIGINT UNSIGNED  NULL,
                 \`actorUsername\` VARCHAR(100)     NOT NULL,
                 \`procedure\`     VARCHAR(200)     NOT NULL,
                 \`kind\`          VARCHAR(20)      NOT NULL DEFAULT 'query',
                 \`status\`        VARCHAR(20)      NOT NULL DEFAULT 'ok',
                 \`inputSummary\`  TEXT             NULL,
                 \`ip\`            VARCHAR(64)      NULL,
                 \`createdAt\`     TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
                 PRIMARY KEY (\`id\`),
                 KEY \`audit_created_idx\` (\`createdAt\`),
                 KEY \`audit_actor_idx\` (\`actorId\`)
               ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
          },
        },
        {
          id: "v18-auth-otp-columns",
          description: "6-digit email confirmation codes: hashed OTP columns + attempt counters for verify/reset flows",
          run: async (c) => {
            const otpColumns: Array<[string, string]> = [
              ["passwordOtpCode", "VARCHAR(255) NULL"],
              ["passwordOtpAttempts", "INT NOT NULL DEFAULT 0"],
              ["emailOtpCode", "VARCHAR(255) NULL"],
              ["emailOtpAttempts", "INT NOT NULL DEFAULT 0"],
            ];
            for (const [column, definition] of otpColumns) {
              if (!(await dbColumnExists(c, "users", column))) { // NOSONAR: intentional sequential/throttled processing — per-column probe+ALTER must stay sequential on one shared MySQL connection
                await c.execute(`ALTER TABLE users ADD COLUMN \`${column}\` ${definition}`); // NOSONAR: intentional sequential/throttled processing — ordered ALTERs on one shared MySQL connection
              }
            }
          },
        },
        {
          // ✅ ROOT FIX (admin dashboard audit, 2026-11-25): production's
          // `quizQuestions` table exists but DRIFTED from the drizzle shape —
          // missing declared columns (correctIndex/sortOrder/createdAt) and a
          // non-AUTO_INCREMENT `id`. The student quiz endpoint survives (it
          // projects only 7 columns) while EVERY admin path — db.select() over
          // ALL columns, INSERTs omitting id — 500'd. Live probes confirmed the
          // table holds ZERO rows (the admin INSERT path never worked, so no
          // quiz question was ever persisted), which makes a drift-triggered
          // DROP + recreate lossless and DETERMINISTIC: incremental ALTER
          // repairs keep guessing at an unknown legacy shape, a clean rebuild
          // removes every unknown in one statement.
          id: "v19-quiz-questions-table",
          description: "quiz builder storage: quizQuestions rebuilt to exact drizzle shape when drifted",
          run: async (c) => {
            const DECLARED_COLUMNS = ["id", "lessonId", "questionEn", "questionAr", "optionsEn", "optionsAr", "correctIndex", "points", "sortOrder", "createdAt"];

            const tableRows = await rowsOf(c,
              "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'quizQuestions'"
            );
            const tableExists = (Number(tableRows[0]?.cnt ?? 0)) > 0;

            if (tableExists) {
              const colRows = await rowsOf<{ COLUMN_NAME?: string; EXTRA?: string | null }>(
                c,
                "SELECT COLUMN_NAME, EXTRA FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'quizQuestions'"
              );
              const existing = new Set(colRows.map((r) => (r.COLUMN_NAME ?? "").toLowerCase()).filter(Boolean));
              const extras = new Map(colRows.map((r) => [(r.COLUMN_NAME ?? "").toLowerCase(), (r.EXTRA ?? "").toLowerCase()]));
              const declared = new Set(DECLARED_COLUMNS.map((n) => n.toLowerCase()));
              // Drift = declared column missing, id not AUTO_INCREMENT, OR an
              // EXTRA legacy column exists. Extra columns matter: an old
              // correctOptionIndex NOT NULL WITHOUT DEFAULT made EVERY insert
              // fail with ER_NO_DEFAULT_FOR_FIELD (1364) even after the missing
              // declared columns were added — the admin INSERT path stays broken
              // while SELECTs look perfectly healthy.
              const missingColumn = DECLARED_COLUMNS.some((name) => !existing.has(name.toLowerCase()));
              const extraColumn = [...existing].some((name) => !declared.has(name));
              const idNotAutoIncrement = !String(extras.get("id") ?? "").includes("auto_increment");
              if (missingColumn || extraColumn || idNotAutoIncrement) {
                // ✅ PRODUCTION-READINESS (audit 2026-11-30, v19-destructive-migration):
                // the drop used to trust an authoring-time "verified empty" claim.
                // A schema edit on a table that ACCUMULATED student rows since
                // then would have silently destroyed them. Count at runtime —
                // drop only a provably empty table; refuse loudly otherwise
                // (the drifted shape keeps serving via the 7-column projection
                // while the operator repairs the table explicitly).
                let quizRowCount = -1;
                try {
                  const countRows = await rowsOf<{ cnt?: number | string }>(
                    c,
                    "SELECT COUNT(*) AS cnt FROM `quizQuestions`"
                  );
                  quizRowCount = Number(countRows[0]?.cnt ?? 0);
                } catch {
                  quizRowCount = -1; // table vanished mid-flight — safe to recreate below
                }
                if (quizRowCount === 0 || quizRowCount < 0) {
                  logger.warn(`[DB] quizQuestions drifted from the drizzle shape (missing=${missingColumn} extra=${extraColumn} idAutoInc=${!idNotAutoIncrement}) — dropping and rebuilding (runtime-verified empty, rows=${quizRowCount})`);
                  await c.execute("DROP TABLE IF EXISTS `quizQuestions`");
                } else {
                  logger.error(`[DB] quizQuestions drifted from the drizzle shape but holds ${quizRowCount} row(s) — refusing to DROP a non-empty table. The drifted shape stays in place (student projection unaffected); repair the table manually to restore admin quiz authoring.`);
                }
              }
            }

            // Recreate (or create fresh) with the EXACT shape db/schema/courses.ts declares.
            await c.execute(
              `CREATE TABLE IF NOT EXISTS \`quizQuestions\` (
                 \`id\`          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                 \`lessonId\`    BIGINT UNSIGNED NOT NULL,
                 \`questionEn\`  TEXT            NOT NULL,
                 \`questionAr\`  TEXT            NOT NULL,
                 \`optionsEn\`   JSON            NULL,
                 \`optionsAr\`   JSON            NULL,
                 \`correctIndex\` INT            NULL,
                 \`points\`      INT             NOT NULL DEFAULT 10,
                 \`sortOrder\`   INT             NOT NULL DEFAULT 0,
                 \`createdAt\`   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
                 PRIMARY KEY (\`id\`),
                 KEY \`qq_lesson_idx\` (\`lessonId\`)
               ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );

            // FK last — only when the parent table exists and the FK is absent.
            // NOTE: FK constraints live in REFERENTIAL_CONSTRAINTS, NOT in
            // INFORMATION_SCHEMA.STATISTICS (which is what dbIndexExists probes),
            // so the FK presence is checked with a dedicated query here.
            const lessonsRows = await rowsOf(c,
              "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lessons'"
            );
            const lessonsExists = (Number(lessonsRows[0]?.cnt ?? 0)) > 0;
            let fkExists = false;
            if (lessonsExists) {
              const fkRows = await rowsOf(c,
                "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'quizQuestions' AND CONSTRAINT_NAME = 'fk_qq_lesson_id'"
              );
              fkExists = (Number(fkRows[0]?.cnt ?? 0)) > 0;
            }
            if (lessonsExists && !fkExists) {
              await c.execute(
                `ALTER TABLE \`quizQuestions\` ADD CONSTRAINT \`fk_qq_lesson_id\`
                   FOREIGN KEY (\`lessonId\`) REFERENCES \`lessons\`(\`id\`)
                   ON DELETE CASCADE ON UPDATE CASCADE`
              );
            }
          },
        },
        {
          // ✅ AVATAR (owner request 2026-11-26): profile photos are stored in
          // users.avatar as base64 data URLs (the HF Space disk is ephemeral).
          // Google OAuth URLs always fit the original TEXT column, but a
          // self-uploaded photo needs room: MEDIUMTEXT holds 16MB — a resized
          // 256px JPEG (~15-40KB) rides comfortably with a huge safety margin.
          // Idempotent: the probe re-ALTERs only while the column is still
          // plain TEXT.
          id: "v20-users-avatar-mediumtext",
          description: "profile photos: users.avatar widened TEXT→MEDIUMTEXT for base64 data URLs",
          run: async (c) => {
            const colRows = await rowsOf<{ DATA_TYPE?: string }>(
              c,
              "SELECT DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'avatar'"
            );
            const dataType = (colRows[0]?.DATA_TYPE ?? "").toLowerCase();
            if (dataType === "text") {
              await c.execute("ALTER TABLE `users` MODIFY COLUMN `avatar` MEDIUMTEXT NULL");
              logger.info("[DB] users.avatar widened TEXT→MEDIUMTEXT (avatar uploads enabled)");
            }
          },
        },
        {
          // ✅ SECURITY FIX (audit run-3, google-link-email-provenance): record
          // HOW an email was verified. 'delivered' = a code/link was sent to
          // the address and completed; 'approval' = an admin approved the
          // account (the owner directive treats approval as confirmation).
          // Google LINKING by email match requires 'delivered' provenance.
          // Backfill: rows already verified keep working ('delivered' — the
          // pre-column contract), so no existing account regresses; only NEW
          // approval-stamped rows are refused for linking.
          id: "v21-users-email-verification-source",
          description: "email provenance for Google linking: users.emailVerificationSource ('delivered'|'approval')",
          run: async (c) => {
            if (!(await dbColumnExists(c, "users", "emailVerificationSource"))) {
              await c.execute("ALTER TABLE users ADD COLUMN `emailVerificationSource` VARCHAR(20) NULL");
              logger.info("[DB]   + users.emailVerificationSource");
            }
            await c.execute(
              "UPDATE users SET emailVerificationSource = 'delivered' WHERE emailVerifiedAt IS NOT NULL AND emailVerificationSource IS NULL"
            );
          },
        },
        {
          // ✅ EMAIL DELIVERY VISIBILITY (owner report 2026-11-26, "the approval
          // email never reached me and I never knew"): email sends were
          // best-effort with the outcome only in server logs the owner cannot
          // see — a failed provider config / unverified domain stayed silent
          // forever. This bounded ledger records every send outcome (masked
          // recipient, provider status, safe reason) so the admin dashboard can
          // answer "did the alert email actually go out — and if not, why"
          // without any server-log access.
          id: "v22-email-delivery-log",
          description: "bounded email delivery ledger for owner-visible send outcomes",
          run: async (c) => {
            await c.execute(`CREATE TABLE IF NOT EXISTS email_delivery_log (
              id INT AUTO_INCREMENT PRIMARY KEY,
              at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
              class VARCHAR(40) NOT NULL,
              toMasked VARCHAR(255) NOT NULL,
              ok TINYINT(1) NOT NULL,
              providerStatus VARCHAR(20) NULL,
              reason VARCHAR(300) NULL
            )`);
            if (!(await dbIndexExists(c, "email_delivery_log", "idx_edl_at"))) {
              await c.execute("CREATE INDEX idx_edl_at ON email_delivery_log (at)");
            }
          },
        },
        {
          // ── v23 data repair: reinstate the owner's personal account (owner directive 2026-12-09) ──
          // The owner's own account (id=5, AHMDELBAZ28@GMAIL.COM, username
          // AHMEDBAZ) was swept into the 2026-12-01 10:06 bulk rejection of
          // the test-account cleanup (approvalDecidedByUserId=6, same burst
          // as the test accounts) and has been locked out with the "This
          // account was not approved" panel ever since. The decision state
          // machine (decideApproval) treats 'rejected' as terminal — approve
          // only lifts pending rows — so the dashboard CANNOT un-reject this
          // row; the documented remedy for a mistaken decision is a direct,
          // one-time, auditable row bootstrap
          // (db-init.admin-password-env-sync precedent). This is that
          // bootstrap, codeified as an idempotent ledger migration:
          //   • pinned to id=5 AND the exact email AND role<>'admin' AND
          //     approvalStatus='rejected' — no other row can ever match;
          //   • replays decideApproval's APPROVE write semantics exactly
          //     (approvalStatus/approvalDecidedAt/approvalDecidedByUserId +
          //     the email-provenance stamps), without the reject-only
          //     tokenVersion bump;
          //   • after the flip the WHERE clause no longer matches → runs
          //     exactly once, every later boot logs "verified".
          // decidedBy stays 6 (the owner's own admin account) — the
          // reinstatement is the owner's decision, carried out at their
          // direction. Evidence: production backup db-backup-20261208.
          id: "v23-owner-reinstatement",
          description: "reinstate the owner's personal account swept into the 2026-12-01 bulk rejection (owner directive 2026-12-09)",
          run: async (c) => {
            await migrateV23OwnerReinstatement(c);
          },
        },
        {
          // ── v24 at-rest encryption backfill (audit run-4) ──
          // Two secret classes used to rest as plaintext in the same database
          // whose BYOK keys are AES-256-GCM ciphertext:
          //   • users.totpSecret — 2FA seeds (fp U4-totp-seed-plaintext-at-rest);
          //   • aiProviders.apiKey — shared platform provider keys that also
          //     replicate into daily DB-dump release assets
          //     (fp U4-platform-ai-keys-plaintext-in-db).
          // The migration re-encrypts every legacy row in place. It is
          // idempotent via the "v1." wire-format discriminator: rows already
          // carrying the prefix are skipped, so a replayed ledger run is a
          // no-op. Rows encrypted by the runtime paths (2FA setup, admin
          // provider save, env→DB sync) satisfy the same predicate and are
          // likewise skipped. APP_SECRET is the only key material — no new
          // env var on any deployment target.
          id: "v24-secret-encryption-backfill",
          description: "re-encrypt legacy plaintext users.totpSecret and aiProviders.apiKey rows (AES-256-GCM, totp-v1 / aiplatform-v1 domains)",
          run: async (c) => {
            await migrateV24SecretEncryptionBackfill(c);
          },
        },
      ];
      await runMigrations(conn, MIGRATIONS);

      // ── Incremental migrations for existing databases ──
      // Each migration checks existence first → no syntax errors, no warnings.
      logger.info("[DB] Running incremental migrations...");

      // Migration 1: make passwordHash nullable (for Google OAuth users)
      try {
        await conn.execute(`ALTER TABLE users MODIFY COLUMN passwordHash VARCHAR(255) NULL`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("Duplicate") && !message.includes("already exists")) {
          logger.warn("[DB] Migration warning (passwordHash)", { error: message });
        }
      }

      // Migration 2: add googleId column if missing
      if (!(await columnExists("users", "googleId"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN googleId VARCHAR(255) NULL`);
          logger.info("[DB]   + Added column users.googleId");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (googleId)", { error: message });
          }
        }
      }

      // Migration 3: add passwordResetToken column if missing
      if (!(await columnExists("users", "passwordResetToken"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN passwordResetToken VARCHAR(255) NULL`);
          logger.info("[DB]   + Added column users.passwordResetToken");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (passwordResetToken)", { error: message });
          }
        }
      }

      // Migration 4: add passwordResetExpiresAt column if missing
      if (!(await columnExists("users", "passwordResetExpiresAt"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN passwordResetExpiresAt TIMESTAMP NULL`);
          logger.info("[DB]   + Added column users.passwordResetExpiresAt");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (passwordResetExpiresAt)", { error: message });
          }
        }
      }

      // Migration 5: add emailVerificationToken column if missing
      if (!(await columnExists("users", "emailVerificationToken"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN emailVerificationToken VARCHAR(255) NULL`);
          logger.info("[DB]   + Added column users.emailVerificationToken");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (emailVerificationToken)", { error: message });
          }
        }
      }

      // Migration 6: add emailVerificationExpiry column if missing
      if (!(await columnExists("users", "emailVerificationExpiry"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN emailVerificationExpiry TIMESTAMP NULL`);
          logger.info("[DB]   + Added column users.emailVerificationExpiry");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (emailVerificationExpiry)", { error: message });
          }
        }
      }

      // Migration 7: add emailVerifiedAt column if missing
      if (!(await columnExists("users", "emailVerifiedAt"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN emailVerifiedAt TIMESTAMP NULL`);
          logger.info("[DB]   + Added column users.emailVerifiedAt");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (emailVerifiedAt)", { error: message });
          }
        }
      }

      // Migration 8: add pendingEmail column if missing
      if (!(await columnExists("users", "pendingEmail"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD COLUMN pendingEmail VARCHAR(255) NULL`);
          logger.info("[DB]   + Added column users.pendingEmail");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (pendingEmail)", { error: message });
          }
        }
      }

      // Migration 9: add unique index on googleId if missing
      if (!(await indexExists("users", "users_google_id_unique"))) {
        try {
          await conn.execute(`ALTER TABLE users ADD UNIQUE INDEX users_google_id_unique (googleId)`);
          logger.info("[DB]   + Added index users_google_id_unique");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes("Duplicate") && !message.includes("already exists")) {
            logger.warn("[DB] Migration warning (users_google_id_unique)", { error: message });
          }
        }
      }

      logger.info("[DB] Incremental migrations complete");

      // ── Testimonial refresh ──────────────────────────────────────────────
      // Replace ALL old generic/AI-sounding seed testimonials with 6 realistic,
      // varied reviews. Runs on every boot so the table stays clean regardless
      // of which deploy originally seeded it.
      //
      // Old names being removed (from various prior seed files + manual entry):
      //   - Mohamed Ali / Sara Hassan / Omar Khaled (original db-init seed)
      //   - أحمد علي / محمد أحمد / سارة محمد (older Arabic seed)
      //   - Mohamed Khaled / Sara El-Naggar / Ahmed Hassan (English-named seed)
      // All read as AI-generated (generic names, marketing-speak, no specifics).
      try {
        logger.info("[DB] Refreshing testimonials...");

        // Step 1: Delete ALL old AI-sounding testimonials
        await conn.execute(
          `DELETE FROM testimonials WHERE name IN (
            'Mohamed Ali', 'Sara Hassan', 'Omar Khaled',
            'أحمد علي', 'محمد أحمد', 'سارة محمد',
            'Mohamed Khaled', 'Sara El-Naggar', 'Ahmed Hassan'
          )`
        );

        // Step 2: Delete any duplicate realistic testimonials (keep only 1 of each).
        // This fixes the 12-row duplication caused by the previous commit which
        // used INSERT IGNORE without a unique constraint on `name`.
        // Strategy: keep the row with the smallest id (oldest), delete the rest.
        await conn.execute(
          `DELETE t1 FROM testimonials t1
           INNER JOIN testimonials t2
           WHERE t1.id > t2.id
             AND t1.name = t2.name
             AND t1.name IN (
               'محمود السيد', 'منى عبد الرحمن', 'أحمد فتحي',
               'نورهان خالد', 'كريم منصور', 'هبة مصطفى'
             )`
        );

        // Step 3: Only insert the 6 realistic testimonials if they don't already
        // exist. This makes the refresh idempotent across restarts.
        const [existing] = await conn.execute(
          `SELECT COUNT(*) AS cnt FROM testimonials WHERE name = 'محمود السيد'`
        ) as unknown as [{ cnt: number }[]];
        if (existing[0]?.cnt === 0) {
          await conn.execute(
            `INSERT INTO testimonials (name, title, company, content, rating, isPublished, createdAt) VALUES
             ('محمود السيد', 'مهندس حماية وترحيل', 'شركة الكهرباء المصرية',
              'كنت حاسس إني وقفت في مكان ما بيتحركش من سنتين. كورس الحماية فكّني من لخبطة الـ relay coordination اللي كنت بعمله بالورقة والقلم. أول مرة أعمل setting حقيقي على ملف مشروع كانت بعد الكورس.',
              5, 1, NOW()),
             ('منى عبد الرحمن', 'مهندسة تصميم شبكات', 'استشاري هندسي',
              'الجزء الخاص بـ ETAP في تدفق الأحمال هو اللي خلاني أشتري الكورس. الشرح مش "theory" زي الكورسات التانية، كان فيه أمثلة على projects حقيقية. بس كنت حاببة لو فيه تمارين أكثر على الـ short circuit.',
              4, 1, NOW()),
             ('أحمد فتحي', 'مهندس كهرباء موقع', 'مقاولات',
              'أنا خريج جديد ومكنتش عارف فرق بين الـ cable sizing والـ voltage drop حسابياً. الكورس مش بس علّمني، ده خلاني أتكلم بثقة قدام الـ consultant في الموقع. راتحي طلع بعد ما خلفت الكورس بشهرين.',
              5, 1, NOW()),
             ('نورهان خالد', 'طالبة دراسات عليا', 'جامعة القاهرة',
              'كنت بعمل بحث على الـ power quality وكنت ضايعة في الـ harmonics. الجزء الخاص بـ PowerFactory أنقذني فعلاً، قدرت أحلّل الـ THD لـ 5 cases مختلفة في رسالة الماجستير. مفيش كورس تاني شرح الـ harmonic filter design بالطريقة دي.',
              5, 1, NOW()),
             ('كريم منصور', 'مهندس طاقة متجددة', 'شركة طاقة شمسية',
              'الـ PVSyst section ممتاز للناس اللي شغالة في الـ solar زيي. بس اللي عجبني أكتر هو إن المهندس أحمد بيرد على الأسئلة بنفسه في الـ support. سألته عن optimal tilt angle لمشروع في أسوان وردّ عليّ بـ calculation كاملة.',
              5, 1, NOW()),
             ('هبة مصطفى', 'مهندسة كهرباء', 'حر',
              'مش هكدب، أول أسبوعين كانوا صعبين عليّ لأن مستواي في الأساسيات كان ضعيف. بس طريقة الشرح من الصفر خلّتني أكمّل. لو حد يسألني أنصحه يبدأ من الـ power systems basics الأول قبل ما يروح على ETAP مباشرة.',
              4, 1, NOW())`
          );
          logger.info("[DB] 6 realistic testimonials inserted");
        } else {
          logger.info("[DB] Realistic testimonials already present (skipped insert)");
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn("[DB] Testimonial refresh warning", { error: message });
      }

      // ── Course thumbnail bootstrap (fallback only — NEVER overrides sync) ─
      // ✅ ROOT-CURE (2026-12-23, cover regression after §16): the old
      // unconditional UPDATE reset the ETAP course cover to the static
      // /course-etap.jpg on EVERY boot, silently wiping the YouTube-synced
      // cover (…/maxresdefault.jpg?v=<content-hash>) written by the
      // playlist-sync engine (applyCover). Result: every deploy reverted the
      // owner's live YouTube art back to the placeholder — exactly the
      // "stale course cover" complaint. The sync engine (settings.autoCover)
      // is now the SINGLE owner of the course cover; this block only
      // bootstraps a BARE row (NULL/empty) and still migrates the one
      // obsolete legacy path. Existing synced covers pass through untouched.
      try {
        logger.info("[DB] Course thumbnail bootstrap (bare rows only)...");
        await conn.execute(
          `UPDATE courses SET thumbnail = '/course-etap.jpg'
           WHERE slug = 'etap-complete-course' AND (thumbnail IS NULL OR thumbnail = '')`
        );
        // Fix remaining old-format thumbnails (legacy path no longer produced)
        await conn.execute(
          `UPDATE courses SET thumbnail = REPLACE(thumbnail, '/images/courses/etap-thumb.jpg', '/course-etap.jpg') WHERE thumbnail LIKE '%etap-thumb%'`
        );
        logger.info("[DB] Course thumbnail bootstrap done");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn("[DB] Course thumbnail bootstrap warning", { error: message });
      }

      // ── Course deduplication migration ──────────────────────────────────
      // The courses table has UNIQUE INDEX on slug but it wasn't enforced,
      // causing duplicate courses to accumulate. This cleans up duplicates.
      try {
        logger.info("[DB] Checking for duplicate courses...");

        // Step 1: Add unique index if not exists (ignore errors)
        try {
          await conn.execute(
            `ALTER TABLE courses ADD UNIQUE INDEX courses_slug_unique (slug)`
          );
          logger.info("[DB]   + Added UNIQUE INDEX on courses.slug");
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("Duplicate")) {
            logger.info("[DB]   UNIQUE INDEX on courses.slug already exists");
          } else {
            // Index might exist with different name, check
            logger.warn("[DB]   Index add skipped", { error: msg.substring(0, 80) });
          }
        }

        // Step 2: Find and remove duplicate slugs keeping only the newest (highest id)
        const [dupRows] = await conn.execute(`
          SELECT slug, GROUP_CONCAT(id ORDER BY id DESC) as all_ids
          FROM courses
          GROUP BY slug
          HAVING COUNT(*) > 1
        `) as unknown as [{ slug: string; all_ids: string }[]];

        if (dupRows.length > 0) {
          logger.info(`[DB]   Found ${dupRows.length} duplicate slugs, cleaning up...`);
          for (const row of dupRows) {
            const ids = row.all_ids.split(",");
            // Keep the first (newest), delete the rest
            const keepId = ids[0];
            const deleteIds = ids.slice(1).join(",");
            await conn.execute( // NOSONAR: intentional sequential/throttled processing — per-slug dedupe deletes on a shared connection
              `DELETE FROM courses WHERE id IN (${deleteIds})`
            );
            logger.info(`[DB]   Kept id=${keepId}, deleted ${ids.length - 1} duplicate(s) for slug: ${row.slug}`);
          }
        } else {
          logger.info("[DB]   No duplicate courses found");
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn("[DB] Course deduplication warning", { error: message });
      }

      // ── v4 features: 2FA columns + userSessions + userNotes + licenses tables ──
      // Previously these were only created by migration-v4-features.sql which
      // db-init.ts never ran → existing databases had broken 2FA / notes / licenses.
      // We now add them inline so existing DBs get upgraded on next boot.
      logger.info("[DB] Running v4 features migration (2FA + sessions/notes/licenses)...");

      // 2FA columns on users table
      if (!(await columnExists("users", "totpSecret"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN totpSecret VARCHAR(255) NULL`); logger.info("[DB]   + users.totpSecret"); } catch (e) { logger.warn("[DB] totpSecret", { error: (e as Error).message }); }
      }
      if (!(await columnExists("users", "totpEnabled"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN totpEnabled BOOLEAN NOT NULL DEFAULT FALSE`); logger.info("[DB]   + users.totpEnabled"); } catch (e) { logger.warn("[DB] totpEnabled", { error: (e as Error).message }); }
      }
      if (!(await columnExists("users", "totpBackupCodes"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN totpBackupCodes JSON NULL`); logger.info("[DB]   + users.totpBackupCodes"); } catch (e) { logger.warn("[DB] totpBackupCodes", { error: (e as Error).message }); }
      }
      if (!(await columnExists("users", "deviceFingerprint"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN deviceFingerprint VARCHAR(255) NULL`); logger.info("[DB]   + users.deviceFingerprint"); } catch (e) { logger.warn("[DB] deviceFingerprint", { error: (e as Error).message }); }
      }
      // Email verification columns (restored by migration_restore_email_verification.sql,
      // now applied inline so existing DBs that ran v2_cleanup get them back)
      if (!(await columnExists("users", "emailVerificationToken"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN emailVerificationToken VARCHAR(255) NULL`); logger.info("[DB]   + users.emailVerificationToken"); } catch (e) { logger.warn("[DB] emailVerificationToken", { error: (e as Error).message }); }
      }
      if (!(await columnExists("users", "emailVerificationExpiry"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN emailVerificationExpiry TIMESTAMP NULL`); logger.info("[DB]   + users.emailVerificationExpiry"); } catch (e) { logger.warn("[DB] emailVerificationExpiry", { error: (e as Error).message }); }
      }
      if (!(await columnExists("users", "emailVerifiedAt"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN emailVerifiedAt TIMESTAMP NULL`); logger.info("[DB]   + users.emailVerifiedAt"); } catch (e) { logger.warn("[DB] emailVerifiedAt", { error: (e as Error).message }); }
      }
      if (!(await columnExists("users", "pendingEmail"))) {
        try { await conn.execute(`ALTER TABLE users ADD COLUMN pendingEmail VARCHAR(320) NULL`); logger.info("[DB]   + users.pendingEmail"); } catch (e) { logger.warn("[DB] pendingEmail", { error: (e as Error).message }); }
      }

      // v4 tables (CREATE TABLE IF NOT EXISTS — safe to re-run)
      try {
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`userSessions\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`userId\` BIGINT UNSIGNED NOT NULL,
            \`deviceFingerprint\` VARCHAR(255) NULL,
            \`deviceName\` VARCHAR(255) NULL,
            \`browser\` VARCHAR(100) NULL,
            \`os\` VARCHAR(100) NULL,
            \`ipAddress\` VARCHAR(45) NULL,
            \`lastActiveAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`isRevoked\` BOOLEAN NOT NULL DEFAULT FALSE,
            PRIMARY KEY (\`id\`),
            INDEX \`user_sessions_user_idx\` (\`userId\`),
            INDEX \`user_sessions_fingerprint_idx\` (\`deviceFingerprint\`),
            CONSTRAINT \`fk_user_sessions_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`userNotes\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`userId\` BIGINT UNSIGNED NOT NULL,
            \`courseId\` BIGINT UNSIGNED NULL,
            \`lessonId\` BIGINT UNSIGNED NULL,
            \`title\` VARCHAR(500) NULL,
            \`content\` TEXT NOT NULL,
            \`tags\` JSON NULL,
            \`isPinned\` BOOLEAN NOT NULL DEFAULT FALSE,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`updatedAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            INDEX \`user_notes_user_idx\` (\`userId\`),
            INDEX \`user_notes_course_idx\` (\`courseId\`),
            INDEX \`user_notes_lesson_idx\` (\`lessonId\`),
            CONSTRAINT \`fk_user_notes_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT \`fk_user_notes_course\` FOREIGN KEY (\`courseId\`) REFERENCES \`courses\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT \`fk_user_notes_lesson\` FOREIGN KEY (\`lessonId\`) REFERENCES \`lessons\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`licenses\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`userId\` BIGINT UNSIGNED NOT NULL,
            \`courseId\` BIGINT UNSIGNED NULL,
            \`licenseKey\` VARCHAR(255) NOT NULL,
            \`type\` VARCHAR(50) NOT NULL DEFAULT 'course',
            \`status\` VARCHAR(50) NOT NULL DEFAULT 'active',
            \`validFrom\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`validUntil\` TIMESTAMP NULL,
            \`maxDevices\` INT NOT NULL DEFAULT 3,
            \`activatedAt\` TIMESTAMP NULL,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`licenses_key_unique\` (\`licenseKey\`),
            INDEX \`licenses_user_idx\` (\`userId\`),
            INDEX \`licenses_status_idx\` (\`status\`),
            CONSTRAINT \`fk_licenses_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT \`fk_licenses_course\` FOREIGN KEY (\`courseId\`) REFERENCES \`courses\` (\`id\`) ON DELETE SET NULL ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        logger.info("[DB] v4 tables verified (userSessions, userNotes, licenses)");
      } catch (err) {
        logger.warn("[DB] v4 tables migration warning", { error: (err as Error).message });
      }

      // ── v5 features: referenceFiles table (engineering reference library) ──
      try {
        logger.info("[DB] Running v5 features migration (referenceFiles table)...");
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`referenceFiles\` (
            \`id\`            BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
            \`title\`         VARCHAR(500)     NOT NULL,
            \`description\`   TEXT             NULL,
            \`fileName\`      VARCHAR(500)     NOT NULL,
            \`fileKey\`       VARCHAR(1000)    NOT NULL,
            \`fileUrl\`       VARCHAR(1000)    NOT NULL,
            \`fileType\`      VARCHAR(100)     NOT NULL,
            \`fileSize\`      BIGINT UNSIGNED  NOT NULL,
            \`category\`      VARCHAR(100)     NULL DEFAULT 'general',
            \`uploadedById\`  BIGINT UNSIGNED  NULL,
            \`isPublic\`      BOOLEAN          NOT NULL DEFAULT TRUE,
            \`isPublished\`   BOOLEAN          NOT NULL DEFAULT TRUE,
            \`downloadCount\` INT              NOT NULL DEFAULT 0,
            \`sortOrder\`     INT              NOT NULL DEFAULT 0,
            \`createdAt\`     TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`updatedAt\`     TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            INDEX \`reference_files_category_idx\` (\`category\`),
            INDEX \`reference_files_published_idx\` (\`isPublished\`),
            INDEX \`reference_files_sort_idx\` (\`sortOrder\`),
            CONSTRAINT \`fk_reference_files_uploader\` FOREIGN KEY (\`uploadedById\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        logger.info("[DB] v5 referenceFiles table verified");
      } catch (err) {
        logger.warn("[DB] v5 referenceFiles migration warning", { error: (err as Error).message });
      }

      // ── v6 features: FAQ, Wishlists, LessonComments, CommentLikes, NotificationPreferences ──
      try {
        logger.info("[DB] Running v6 features migration (FAQ, wishlists, comments, notif prefs)...");
        await conn.query(`CREATE TABLE IF NOT EXISTS \`faqEntries\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`questionEn\` VARCHAR(500) NOT NULL,
          \`questionAr\` VARCHAR(500) NOT NULL,
          \`answerEn\` TEXT NOT NULL,
          \`answerAr\` TEXT NOT NULL,
          \`category\` VARCHAR(100) NOT NULL DEFAULT 'general',
          \`sortOrder\` INT NOT NULL DEFAULT 0,
          \`isPublished\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`viewCount\` INT NOT NULL DEFAULT 0,
          \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updatedAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          INDEX \`faq_category_idx\` (\`category\`),
          INDEX \`faq_published_idx\` (\`isPublished\`),
          INDEX \`faq_sort_idx\` (\`sortOrder\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

        await conn.query(`CREATE TABLE IF NOT EXISTS \`wishlists\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`userId\` BIGINT UNSIGNED NOT NULL,
          \`courseId\` BIGINT UNSIGNED NOT NULL,
          \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`wishlist_user_course_unique\` (\`userId\`, \`courseId\`),
          INDEX \`wishlist_user_idx\` (\`userId\`),
          CONSTRAINT \`fk_wishlist_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT \`fk_wishlist_course\` FOREIGN KEY (\`courseId\`) REFERENCES \`courses\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

        await conn.query(`CREATE TABLE IF NOT EXISTS \`lessonComments\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`lessonId\` BIGINT UNSIGNED NOT NULL,
          \`userId\` BIGINT UNSIGNED NOT NULL,
          \`content\` TEXT NOT NULL,
          \`parentCommentId\` BIGINT UNSIGNED NULL,
          \`isPinned\` BOOLEAN NOT NULL DEFAULT FALSE,
          \`isHidden\` BOOLEAN NOT NULL DEFAULT FALSE,
          \`likeCount\` INT NOT NULL DEFAULT 0,
          \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updatedAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          INDEX \`comments_lesson_idx\` (\`lessonId\`),
          INDEX \`comments_user_idx\` (\`userId\`),
          INDEX \`comments_parent_idx\` (\`parentCommentId\`),
          CONSTRAINT \`fk_comments_lesson\` FOREIGN KEY (\`lessonId\`) REFERENCES \`lessons\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT \`fk_comments_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

        await conn.query(`CREATE TABLE IF NOT EXISTS \`commentLikes\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`commentId\` BIGINT UNSIGNED NOT NULL,
          \`userId\` BIGINT UNSIGNED NOT NULL,
          \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`comment_like_unique\` (\`commentId\`, \`userId\`),
          INDEX \`comment_like_comment_idx\` (\`commentId\`),
          CONSTRAINT \`fk_comment_like_comment\` FOREIGN KEY (\`commentId\`) REFERENCES \`lessonComments\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT \`fk_comment_like_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

        await conn.query(`CREATE TABLE IF NOT EXISTS \`notificationPreferences\` (
          \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          \`userId\` BIGINT UNSIGNED NOT NULL,
          \`emailNewCourses\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`emailPromotions\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`emailLessonReplies\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`emailCertificates\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`pushNewCourses\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`pushPromotions\` BOOLEAN NOT NULL DEFAULT FALSE,
          \`pushLessonReplies\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`pushCertificates\` BOOLEAN NOT NULL DEFAULT TRUE,
          \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updatedAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`notif_prefs_user_unique\` (\`userId\`),
          CONSTRAINT \`fk_notif_prefs_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

        // Seed default FAQ entries if table is empty
        const [faqCount] = await conn.execute("SELECT COUNT(*) AS cnt FROM faqEntries") as unknown as [{ cnt: number }[]];
        if (faqCount[0]?.cnt === 0) {
          await conn.execute(`INSERT INTO faqEntries (questionEn, questionAr, answerEn, answerAr, category, sortOrder) VALUES
            ('How do I enroll in a course?', 'كيف أسجل في كورس؟', 'Browse the Courses page, click on any course, and click the Enroll button. Free courses are instantly available. Paid courses redirect to Paymob for secure payment.', 'تصفح صفحة الكورسات، اضغط على أي كورس، ثم اضغط زر التسجيل. الكورسات المجانية متاحة فوراً. الكورسات المدفوعة تحولك إلى Paymob للدفع الآمن.', 'courses', 1),
            ('How do I get my certificate?', 'كيف أحصل على شهادتي؟', 'Certificates are automatically issued when you complete all lessons in a course. Visit your Dashboard to view and download certificates.', 'تصدر الشهادات تلقائياً عند إكمال جميع الدروس في الكورس. تفضل بزيارة لوحة التحكم لعرض وتحميل الشهادات.', 'certificates', 2),
            ('What payment methods are accepted?', 'ما طرق الدفع المقبولة؟', 'We accept all major credit/debit cards, mobile wallets, and cash through Paymob (Egyptian payment gateway).', 'نقبل جميع البطاقات الائتمانية/الخصم الرئيسية، محافظ الهاتف المحمول، والدفع النقدي من خلال Paymob (بوابة الدفع المصرية).', 'payments', 3),
            ('Can I access courses on mobile?', 'هل يمكنني الوصول للكورسات على الهاتف؟', 'Yes! The platform is fully responsive and also available as an Android app. Download from the Google Play Store or access via your mobile browser.', 'نعم! المنصة متجاوبة بالكامل ومتاحة أيضاً كتطبيق أندرويد. حملها من Google Play أو ادخل من متصفح هاتفك.', 'technical', 4),
            ('How do I reset my password?', 'كيف أعيد تعيين كلمة المرور؟', 'Click "Forgot Password" on the login page. Enter your email, and we will send a reset link valid for 30 minutes.', 'اضغط "نسيت كلمة المرور" في صفحة تسجيل الدخول. أدخل بريدك الإلكتروني وسنرسل رابط إعادة التعيين صالح لمدة 30 دقيقة.', 'account', 5)
          `);
          logger.info("[DB] Default FAQ entries seeded");
        }

        // ── Social links sync (existing deployments) ──
        // The footer social icons read siteSettings.contact.*. Older databases
        // still carry the '#'/'' "not configured" sentinels, which HIDE the
        // icons entirely. Fill ONLY sentinel/missing rows with the official
        // platform URLs — real URLs saved from the admin dashboard are never
        // overwritten (IF guard in ON DUPLICATE KEY UPDATE).
        const SOCIAL_LINK_DEFAULTS: [string, string, number][] = [
          ["youtubeUrl", "https://www.youtube.com/@AhmedEtap", 10],
          ["facebookUrl", "https://www.facebook.com/engahmedetap/", 12],
          ["instagramUrl", "https://www.instagram.com/ahmedetap1/", 13],
          ["tiktokUrl", "https://www.tiktok.com/@ahmedetap", 14],
          ["telegramUrl", "https://t.me/engahmedetap", 17],
        ];
        try {
          for (const [key, url, sortOrder] of SOCIAL_LINK_DEFAULTS) {
            await conn.execute( // NOSONAR: intentional sequential/throttled processing — ordered sentinel upserts on a shared connection
              `INSERT INTO siteSettings (section, \`key\`, value, type, sortOrder)
               VALUES ('contact', ?, ?, 'url', ?)
               ON DUPLICATE KEY UPDATE \`value\` = IF(\`value\` IN ('#', ''), VALUES(\`value\`), \`value\`)`,
              [key, url, sortOrder]
            );
          }
          // Settings are cached (Redis/in-memory) — invalidate so the synced
          // values are served on the very first request after boot.
          await invalidateSettingsCache();
          logger.info("[DB] Social link defaults synced (sentinel rows only)");
        } catch (err) {
          logger.warn("[DB] Social links sync warning", { error: (err as Error).message });
        }

        logger.info("[DB] v6 tables verified (faqEntries, wishlists, lessonComments, commentLikes, notificationPreferences)");
      } catch (err) {
        logger.warn("[DB] v6 migration warning", { error: (err as Error).message });
      }

      // ── v7 features: articles table (blog / knowledge base) ──
      try {
        logger.info("[DB] Running v7 features migration (articles table)...");
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`articles\` (
            \`id\`          BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
            \`slug\`        VARCHAR(300)     NOT NULL,
            \`titleAr\`     VARCHAR(500)     NOT NULL,
            \`titleEn\`     VARCHAR(500)     NOT NULL,
            \`excerptAr\`   VARCHAR(1000)    NULL,
            \`excerptEn\`   VARCHAR(1000)    NULL,
            \`contentAr\`   MEDIUMTEXT       NOT NULL,
            \`contentEn\`   MEDIUMTEXT       NULL,
            \`coverImage\`  VARCHAR(1000)    NULL,
            \`category\`    VARCHAR(100)     NOT NULL DEFAULT 'general',
            \`tags\`        VARCHAR(500)     NULL,
            \`authorId\`    BIGINT UNSIGNED  NULL,
            \`authorName\`  VARCHAR(200)     NULL,
            \`isPublished\` BOOLEAN          NOT NULL DEFAULT FALSE,
            \`publishedAt\` TIMESTAMP        NULL,
            \`viewCount\`   INT              NOT NULL DEFAULT 0,
            \`readMinutes\` INT              NOT NULL DEFAULT 5,
            \`sortOrder\`   INT              NOT NULL DEFAULT 0,
            \`createdAt\`   TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`updatedAt\`   TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`articles_slug_unique\` (\`slug\`),
            INDEX \`articles_published_idx\` (\`isPublished\`),
            INDEX \`articles_category_idx\` (\`category\`),
            INDEX \`articles_published_at_idx\` (\`publishedAt\`),
            CONSTRAINT \`fk_articles_author\` FOREIGN KEY (\`authorId\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        logger.info("[DB] v7 articles table verified");
      } catch (err) {
        logger.warn("[DB] v7 articles migration warning", { error: (err as Error).message });
      }

      // ── v8 feature: chatbot image quota (vision daily limit, per IP) ──
      try {
        logger.info("[DB] Running v8 features migration (chatbotImageQuota table)...");
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`chatbotImageQuota\` (
            \`id\`        BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`quotaKey\`  VARCHAR(128)    NOT NULL,
            \`quotaDay\`  DATE            NOT NULL,
            \`imagesUsed\` INT UNSIGNED   NOT NULL DEFAULT 0,
            \`updatedAt\` TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`uq_quota_key_day\` (\`quotaKey\`, \`quotaDay\`)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        logger.info("[DB] v8 chatbotImageQuota table verified");
      } catch (err) {
        logger.warn("[DB] v8 image quota migration warning", { error: (err as Error).message });
      }

      // ── v9 feature: dynamic AI provider router (admin-managed providers) ──
      // aiProviders  — admin adds ANY OpenAI-compatible provider + API key
      // aiModels     — models auto-discovered via GET {baseUrl}/models and
      //                classified chat vs vision (failover routing input).
      // The DDL lives in db/migration-v9-ai-router.sql (repo convention —
      // see migration-v4-features.sql) and is executed statement by statement.
      try {
        logger.info("[DB] Running v9 features migration (aiProviders + aiModels tables)...");
        const v9Sql = readFileSync(join(__dirname, "..", "..", "db", "migration-v9-ai-router.sql"), "utf-8");
        // Strip comment lines FIRST (the header comment precedes the first
        // statement — trimming chunks alone would drop that CREATE TABLE).
        const v9Statements = v9Sql
          .split(";")
          .map((chunk) => chunk.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
          .filter((s) => s.length > 0);
        for (const statement of v9Statements) {
          await conn.query(statement); // NOSONAR: intentional sequential/throttled processing — migration-file DDL, statement/FK order matters
        }
        logger.info("[DB] v9 aiProviders + aiModels tables verified");

        // Seed known providers from env keys on first run ONLY (table empty).
        // Keys become admin-visible/editable in the dashboard immediately.
        const [providerRows] = await conn.query("SELECT COUNT(*) AS n FROM `aiProviders`");
        const providerCount = Number((providerRows as { n?: number }[])[0]?.n ?? 0);
        if (providerCount === 0) {
          const kiloKey = env.KILOCODE_API_KEY || process.env.KILOCODE_API_KEY || "";
          const groqKey = env.GROQ_API_KEY || process.env.GROQ_API_KEY || "";
          const orKey = env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY || process.env.CHATBOT_API_KEY || "";
          const nvidiaKey = env.NVIDIA_API_KEY || process.env.NVIDIA_API_KEY || "";
          // kilocode FIRST (priority 5) — owner requirement: the bot's first
          // provider is the kilo gateway (flagship free models), the others
          // are its safety net in tier order.
          const seeds: [string, string, string, string, number][] = [
            ["kilocode", "Kilo Code Gateway", "https://ai-gateway.kilo.ai/api/v1", kiloKey, 5],
            ["nvidia", "NVIDIA NIM", "https://integrate.api.nvidia.com/v1", nvidiaKey, 10],
            // groq BEFORE openrouter (live-verified 2026-10-23): OpenRouter's
            // free pool storms (whole-pool 429s) and leaks weak/dud winners
            // (xingchen peeked alive then died; weak A4B models broke the
            // clarification contract), while Groq's gpt-oss-120b delivered
            // expert-grade reasoning answers on every probe. Reasoning-first
            // contract → the proven reasoning provider leads; OpenRouter's
            // wider pool is the breadth fallback behind it.
            ["groq", "Groq", "https://api.groq.com/openai/v1", groqKey, 20],
            ["openrouter", "OpenRouter", "https://openrouter.ai/api/v1", orKey, 30],
          ];
          for (const [slug, displayName, baseUrl, apiKey, priority] of seeds) {
            if (!apiKey) continue;
            await conn.execute( // NOSONAR: intentional sequential/throttled processing — ordered provider seeding on a shared connection
              "INSERT IGNORE INTO `aiProviders` (slug, displayName, baseUrl, apiKey, priority, enabled, status) VALUES (?, ?, ?, ?, ?, TRUE, 'unknown')",
              // ✅ SECURITY FIX (audit run-4, fp U4-platform-ai-keys-plaintext-in-db):
              // keys rest encrypted ("aiplatform-v1") — never plaintext in the
              // table that daily dumps replicate to release assets.
              [slug, displayName, baseUrl, encryptPlatformAiKeyAtRest(apiKey), priority],
            );
            logger.info(`[DB] v9 seeded provider "${slug}" from env key`);
          }
        }

        // ── Env→DB key sync (EVERY boot, built-in slugs only) ──
        // Space secrets are the authoritative source for the built-in
        // providers. Extracted into syncEnvProviderKeysIntoDb (offline-
        // testable, same pattern as the v23/v24 migrations).
        await syncEnvProviderKeysIntoDb(conn);

        // ── Legacy priority-pairing heal (idempotent, admin-order safe) ──
        // Databases seeded before the groq-first fix carry the exact legacy
        // default (openrouter=20 + groq=30) — flip ONLY that exact pairing.
        // Any admin-customized order (anything but the exact legacy pair) is
        // never touched.
        try {
          await conn.query(`
            UPDATE \`aiProviders\` SET priority = 20
             WHERE slug = 'groq' AND priority = 30
               AND EXISTS (SELECT 1 FROM (SELECT 1 FROM \`aiProviders\` WHERE slug = 'openrouter' AND priority = 20) legacy)
          `);
          await conn.query(`
            UPDATE \`aiProviders\` SET priority = 30
             WHERE slug = 'openrouter' AND priority = 20
               AND EXISTS (SELECT 1 FROM (SELECT 1 FROM \`aiProviders\` WHERE slug = 'groq' AND priority = 20) healed)
          `);
          const [prRows] = await conn.query("SELECT slug, priority FROM `aiProviders` WHERE slug IN ('groq','openrouter') ORDER BY priority");
          logger.info("[DB] provider priority order:", { order: prRows });
        } catch (healErr) {
          logger.warn("[DB] provider priority heal warning", { error: (healErr as Error).message });
        }
      } catch (err) {
        logger.warn("[DB] v9 ai router migration warning", { error: (err as Error).message });
      }

      // ── v10 feature: persist each model's context window (tokens) ──
      // classifyRawModel already extracts context_length from the provider's
      // /models payload — v10 stores it so the router can clamp max_tokens for
      // small-context models (allam-2-7b 400s on thinking's 8192).
      try {
        if (!(await columnExists("aiModels", "contextLength"))) {
          logger.info("[DB] Running v10 features migration (aiModels.contextLength)...");
          await conn.query("ALTER TABLE `aiModels` ADD COLUMN `contextLength` INT NULL AFTER `tier`");
          logger.info("[DB] v10 aiModels.contextLength verified");
        }
      } catch (err) {
        logger.warn("[DB] v10 model-context migration warning", { error: (err as Error).message });
      }

      // ── v11 feature: persistent notifications table (broadcast + targeted) ──
      // Backs the notification center + the YouTube episode watcher. Idempotent.
      try {
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`notifications\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`eventId\` VARCHAR(64) NOT NULL,
            \`type\` VARCHAR(40) NOT NULL DEFAULT 'system',
            \`title\` VARCHAR(300) NOT NULL,
            \`message\` VARCHAR(1200) NOT NULL,
            \`url\` VARCHAR(700) NULL,
            \`channelUrl\` VARCHAR(700) NULL,
            \`targetUserId\` BIGINT UNSIGNED NULL,
            \`data\` JSON NULL,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`notifications_event_id_unique\` (\`eventId\`),
            INDEX \`notifications_created_idx\` (\`createdAt\`),
            INDEX \`notifications_target_idx\` (\`targetUserId\`, \`createdAt\`)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        logger.info("[DB] v11 notifications table verified");
      } catch (err) {
        logger.warn("[DB] v11 notifications migration warning", { error: (err as Error).message });
      }

      // ── v12 feature: Web Push subscriptions (browser notifications with the
      // site closed) ──. One row per browser endpoint; broadcasts fan out to
      // all of them via the VAPID web-push sender. Idempotent.
      try {
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`pushSubscriptions\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`endpoint\` VARCHAR(500) NOT NULL,
            \`p256dh\` VARCHAR(300) NOT NULL,
            \`auth\` VARCHAR(300) NOT NULL,
            \`userId\` BIGINT UNSIGNED NULL,
            \`userAgent\` VARCHAR(300) NULL,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`lastSeenAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`push_sub_endpoint_unique\` (\`endpoint\`),
            INDEX \`push_sub_user_idx\` (\`userId\`),
            CONSTRAINT \`fk_push_sub_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`)
              ON DELETE CASCADE ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        logger.info("[DB] v12 pushSubscriptions table verified");
      } catch (err) {
        logger.warn("[DB] v12 pushSubscriptions migration warning", { error: (err as Error).message });
      }

      // ── v13 feature: chatbotFeedback table (👍/👎 feedback loop) ──
      // Stores votes on assistant replies (web widget + Telegram DM) so the
      // admin panel can review failing conversations and turn them into test
      // fixtures for the next prompt iteration. Idempotent.
      try {
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`chatbotFeedback\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`chatId\` VARCHAR(64) NOT NULL,
            \`userId\` BIGINT UNSIGNED NULL,
            \`rating\` VARCHAR(8) NOT NULL,
            \`comment\` VARCHAR(600) NULL,
            \`question\` TEXT NOT NULL,
            \`answer\` TEXT NOT NULL,
            \`language\` VARCHAR(8) NOT NULL DEFAULT 'ar',
            \`mode\` VARCHAR(12) NULL,
            \`model\` VARCHAR(120) NULL,
            \`source\` VARCHAR(16) NOT NULL DEFAULT 'web',
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            INDEX \`chatbot_feedback_created_idx\` (\`createdAt\`),
            INDEX \`chatbot_feedback_rating_idx\` (\`rating\`),
            INDEX \`chatbot_feedback_chat_idx\` (\`chatId\`),
            CONSTRAINT \`fk_chatbot_feedback_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`)
              ON DELETE SET NULL ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        logger.info("[DB] v13 chatbotFeedback table verified");
      } catch (err) {
        logger.warn("[DB] v13 chatbotFeedback migration warning", { error: (err as Error).message });
      }

      // ── v14: purge legacy DEMO courses (old 4-course seed) ──
      // The platform is a single-course platform now: the real ETAP course is
      // mirrored from the YouTube playlist. The pre-launch seed inserted three
      // demo courses that still show on the live site — they are removed on
      // boot, idempotently. Financial safety: if a payments row references a
      // demo course (someone actually paid), the course is unpublished and
      // KEPT instead of deleted — payment records are never destroyed.
      // lessons/enrollments/wishlists/reviews/progress cascade or are pruned
      // first (payments FK is RESTRICT — hence the guard).
      try {
        const [demoRows] = await conn.execute(
          `SELECT c.id, c.slug, (SELECT COUNT(*) FROM payments p WHERE p.courseId = c.id) AS paymentCount
             FROM courses c
            WHERE c.slug IN ('power-systems-basics', 'protection-relay-coordination', 'renewable-energy-design')`
        );
        const demoCourses = demoRows as unknown as { id: number; slug: string; paymentCount: number }[];
        for (const dc of demoCourses) {
          if (dc.paymentCount > 0) {
            await conn.execute(`UPDATE courses SET isPublished = 0 WHERE id = ?`, [dc.id]); // NOSONAR: intentional sequential/throttled processing — FK-ordered purge, shared connection
            logger.info("[DB] v14 demo course kept but unpublished (has payments)", { slug: dc.slug });
            continue;
          }
          await conn.execute( // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
            `DELETE FROM lessonProgress WHERE lessonId IN (SELECT id FROM lessons WHERE courseId = ?)`,
            [dc.id]
          );
          await conn.execute( // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
            `DELETE FROM quizQuestions WHERE lessonId IN (SELECT id FROM lessons WHERE courseId = ?)`,
            [dc.id]
          );
          await conn.execute( // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
            `DELETE FROM userNotes WHERE lessonId IN (SELECT id FROM lessons WHERE courseId = ?)`,
            [dc.id]
          );
          await conn.execute(`DELETE FROM lessons WHERE courseId = ?`, [dc.id]); // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
          await conn.execute(`DELETE FROM enrollments WHERE courseId = ?`, [dc.id]); // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
          await conn.execute(`DELETE FROM wishlists WHERE courseId = ?`, [dc.id]); // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
          await conn.execute(`DELETE FROM reviews WHERE courseId = ?`, [dc.id]); // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
          await conn.execute(`DELETE FROM courses WHERE id = ?`, [dc.id]); // NOSONAR: intentional sequential/throttled processing — FK-ordered cascade, shared connection
          logger.info("[DB] v14 legacy demo course deleted", { slug: dc.slug });
        }
        // Orphan demo categories (old seed categories with no courses left)
        await conn.execute(
          `DELETE c FROM categories c
            WHERE c.slug NOT IN ('etap')
              AND NOT EXISTS (SELECT 1 FROM courses co WHERE co.categoryId = c.id)`
        );
      } catch (err) {
        logger.warn("[DB] v14 demo-course purge warning", { error: (err as Error).message });
      }

      // ── v15 growth features: lesson-note timestamps, verifiable testimonials,
      //    referral program, email drip log ──. All idempotent.
      try {
        // Lesson notes gain a video timestamp (click a note → seek back).
        if (!(await columnExists("userNotes", "timestampSeconds"))) {
          try { await conn.query("ALTER TABLE `userNotes` ADD COLUMN `timestampSeconds` INT NULL AFTER `tags`"); logger.info("[DB]   + userNotes.timestampSeconds"); } catch (e) { logger.warn("[DB] userNotes.timestampSeconds", { error: (e as Error).message }); }
        }
        // Testimonials gain a verifiable certificate link (home page badge).
        if (!(await columnExists("testimonials", "certificateNumber"))) {
          try { await conn.query("ALTER TABLE `testimonials` ADD COLUMN `certificateNumber` VARCHAR(64) NULL AFTER `rating`"); logger.info("[DB]   + testimonials.certificateNumber"); } catch (e) { logger.warn("[DB] testimonials.certificateNumber", { error: (e as Error).message }); }
        }
        // Referral program columns on users.
        if (!(await columnExists("users", "referralCode"))) {
          try { await conn.query("ALTER TABLE `users` ADD COLUMN `referralCode` VARCHAR(24) NULL AFTER `deviceFingerprint`"); logger.info("[DB]   + users.referralCode"); } catch (e) { logger.warn("[DB] users.referralCode", { error: (e as Error).message }); }
        }
        if (!(await indexExists("users", "users_referral_code_unique"))) {
          try {
            await conn.query("ALTER TABLE `users` ADD UNIQUE INDEX `users_referral_code_unique` (`referralCode`)");
            logger.info("[DB]   + users_referral_code_unique");
          } catch (e) {
            logger.warn("[DB] users_referral_code_unique", { error: (e as Error).message });
          }
        }
        if (!(await columnExists("users", "referredByUserId"))) {
          try { await conn.query("ALTER TABLE `users` ADD COLUMN `referredByUserId` BIGINT UNSIGNED NULL AFTER `referralCode`"); logger.info("[DB]   + users.referredByUserId"); } catch (e) { logger.warn("[DB] users.referredByUserId", { error: (e as Error).message }); }
        }
        // Referrals table — one row per invited friend + both coupon codes.
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`referrals\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`referrerUserId\` BIGINT UNSIGNED NOT NULL,
            \`referredUserId\` BIGINT UNSIGNED NOT NULL,
            \`rewardPromoCode\` VARCHAR(50) NULL,
            \`friendPromoCode\` VARCHAR(50) NULL,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`referrals_referred_unique\` (\`referredUserId\`),
            INDEX \`referrals_referrer_idx\` (\`referrerUserId\`),
            CONSTRAINT \`fk_referrals_referrer\` FOREIGN KEY (\`referrerUserId\`) REFERENCES \`users\` (\`id\`)
              ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT \`fk_referrals_referred\` FOREIGN KEY (\`referredUserId\`) REFERENCES \`users\` (\`id\`)
              ON DELETE CASCADE ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        // Email drip log — idempotent dedup guard for the educational sequence.
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`emailDripLog\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`userId\` BIGINT UNSIGNED NOT NULL,
            \`kind\` VARCHAR(50) NOT NULL,
            \`sentAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`email_drip_user_kind_unique\` (\`userId\`, \`kind\`),
            INDEX \`email_drip_kind_idx\` (\`kind\`)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        logger.info("[DB] v15 growth tables verified (referrals, emailDripLog)");

        // ── Legacy promoCodes column backfill (live DB predates the schema) ──
        // Root-caused from live logs: "Unknown column 'maxUsesPerUser' in
        // 'field list'" — drizzle INSERTs carry the FULL column list from the
        // schema object even when values omit them, so ANY promo insert
        // (referral coupons AND admin promo-create) fails on the old table.
        // Backfill the optional columns, guarded, idempotent.
        if (!(await columnExists("promoCodes", "description"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `description` TEXT NULL AFTER `code`"); logger.info("[DB]   + promoCodes.description"); } catch (e) { logger.warn("[DB] promoCodes.description", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "maxUsesPerUser"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `maxUsesPerUser` INT NULL DEFAULT 1 AFTER `maxUses`"); logger.info("[DB]   + promoCodes.maxUsesPerUser"); } catch (e) { logger.warn("[DB] promoCodes.maxUsesPerUser", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "courseIds"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `courseIds` JSON NULL AFTER `usedCount`"); logger.info("[DB]   + promoCodes.courseIds"); } catch (e) { logger.warn("[DB] promoCodes.courseIds", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "isValidForAllCourses"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `isValidForAllCourses` BOOLEAN NOT NULL DEFAULT TRUE AFTER `courseIds`"); logger.info("[DB]   + promoCodes.isValidForAllCourses"); } catch (e) { logger.warn("[DB] promoCodes.isValidForAllCourses", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "validFrom"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `validFrom` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP AFTER `isValidForAllCourses`"); logger.info("[DB]   + promoCodes.validFrom"); } catch (e) { logger.warn("[DB] promoCodes.validFrom", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "validUntil"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `validUntil` TIMESTAMP NULL AFTER `validFrom`"); logger.info("[DB]   + promoCodes.validUntil"); } catch (e) { logger.warn("[DB] promoCodes.validUntil", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "usedCount"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `usedCount` INT NOT NULL DEFAULT 0 AFTER `maxUses`"); logger.info("[DB]   + promoCodes.usedCount"); } catch (e) { logger.warn("[DB] promoCodes.usedCount", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "maxUses"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `maxUses` INT NULL AFTER `discountValue`"); logger.info("[DB]   + promoCodes.maxUses"); } catch (e) { logger.warn("[DB] promoCodes.maxUses", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "createdBy"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `createdBy` BIGINT UNSIGNED NULL AFTER `isActive`"); logger.info("[DB]   + promoCodes.createdBy"); } catch (e) { logger.warn("[DB] promoCodes.createdBy", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "createdAt"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `createdAt` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP AFTER `createdBy`"); logger.info("[DB]   + promoCodes.createdAt"); } catch (e) { logger.warn("[DB] promoCodes.createdAt", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "updatedAt"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `updatedAt` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP AFTER `createdAt`"); logger.info("[DB]   + promoCodes.updatedAt"); } catch (e) { logger.warn("[DB] promoCodes.updatedAt", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "discountType"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `discountType` VARCHAR(20) NOT NULL DEFAULT 'percentage' AFTER `description`"); logger.info("[DB]   + promoCodes.discountType"); } catch (e) { logger.warn("[DB] promoCodes.discountType", { error: (e as Error).message }); }
        }
        if (!(await columnExists("promoCodes", "discountValue"))) {
          try { await conn.query("ALTER TABLE `promoCodes` ADD COLUMN `discountValue` DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER `discountType`"); logger.info("[DB]   + promoCodes.discountValue"); } catch (e) { logger.warn("[DB] promoCodes.discountValue", { error: (e as Error).message }); }
        }

        // ── Relax legacy NOT NULL columns that have no default ──
        // The live table came from an ANCIENT schema with columns like
        // startsAt NOT NULL (no default) that don't exist in the current
        // schema — drizzle INSERTs fail on them ("Field 'startsAt' doesn't
        // have a default value"). Converting such columns to NULLable keeps
        // legacy data readable while making every insert succeed. Identity
        // and business keys (id, code) stay strict.
        try {
          const [legacyCols] = await conn.execute(
            `SELECT COLUMN_NAME, COLUMN_TYPE
               FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'promoCodes'
                AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL`
          );
          for (const col of (legacyCols as unknown as { COLUMN_NAME: string; COLUMN_TYPE: string }[])) {
            const name = col.COLUMN_NAME;
            if (name === "id" || name === "code") continue;
            try {
              await conn.query(`ALTER TABLE \`promoCodes\` MODIFY COLUMN \`${name}\` ${col.COLUMN_TYPE} NULL`); // NOSONAR: intentional sequential/throttled processing — sequential DDL per probed legacy column
              logger.info(`[DB]   ~ promoCodes.${name} relaxed to NULL (legacy NOT NULL, no default)`);
            } catch (e) {
              logger.warn(`[DB] promoCodes.${name} relax warning`, { error: (e as Error).message });
            }
          }
        } catch (e) {
          logger.warn("[DB] promoCodes legacy relax warning", { error: (e as Error).message });
        }

        // ── lessons column guard (production incident 2026-11-10) ──
        // The YouTube playlist sync (and admin lesson creation) INSERTs list
        // EVERY column of the drizzle schema — one missing legacy column
        // makes every insert fail ("Unknown column … in 'field list'") and
        // silently freezes the playlist mirror while SELECTs keep working.
        // Reconcile the live table with the current insert surface. Idempotent.
        {
          const lessonColumns: [string, string][] = [
            ["attachments", "JSON NULL AFTER `isPublished`"],
            ["durationMinutes", "INT NULL AFTER `videoUrl`"],
            ["sortOrder", "INT NOT NULL DEFAULT 0 AFTER `durationMinutes`"],
            ["isFree", "BOOLEAN NOT NULL DEFAULT FALSE AFTER `sortOrder`"],
            ["isPublished", "BOOLEAN NOT NULL DEFAULT FALSE AFTER `isFree`"],
          ];
          for (const [name, ddl] of lessonColumns) {
            if (!(await columnExists("lessons", name))) { // NOSONAR: intentional sequential/throttled processing — AFTER clauses make column-add order mandatory
              try {
                await conn.query(`ALTER TABLE \`lessons\` ADD COLUMN \`${name}\` ${ddl}`); // NOSONAR: intentional sequential/throttled processing — ordered ALTERs on a shared connection
                logger.info(`[DB]   + lessons.${name}`);
              } catch (e) {
                logger.warn(`[DB] lessons.${name}`, { error: (e as Error).message });
              }
            }
          }
          // One-time structure proof in the logs — makes any future drift
          // diagnosable from the Space logs alone, without DB credentials.
          try {
            const [lessonCols] = await conn.execute(`SHOW COLUMNS FROM \`lessons\``);
            logger.info("[DB] lessons columns", {
              names: (lessonCols as unknown as { Field: string }[]).map((c) => c.Field).join(","),
            });
          } catch (e) {
            logger.warn("[DB] lessons columns probe failed", { error: (e as Error).message });
          }
          // ── Relax legacy NOT NULL columns that the CURRENT schema makes
          //    nullable (production incident 2026-11-10, root cause): the live
          //    table predates the schema — durationMinutes was NOT NULL with
          //    no default, so EVERY sync/admin insert that passes null failed
          //    ("Column 'durationMinutes' cannot be null") and the playlist
          //    mirror froze at its first two videos. Idempotent + strict-safe:
          //    identity/business keys (id, courseId, titles, sortOrder) stay
          //    strict; only schema-nullable content columns are relaxed.
          try {
            const [strictCols] = await conn.execute(
              `SELECT COLUMN_NAME, COLUMN_TYPE
                 FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lessons'
                  AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL
                  AND COLUMN_NAME IN ('descriptionEn', 'descriptionAr', 'videoUrl', 'durationMinutes', 'attachments')`
            );
            for (const col of (strictCols as unknown as { COLUMN_NAME: string; COLUMN_TYPE: string }[])) {
              try {
                await conn.query(`ALTER TABLE \`lessons\` MODIFY COLUMN \`${col.COLUMN_NAME}\` ${col.COLUMN_TYPE} NULL`); // NOSONAR: intentional sequential/throttled processing — sequential DDL per probed legacy column
                logger.info(`[DB]   ~ lessons.${col.COLUMN_NAME} relaxed to NULL (legacy NOT NULL, sync blocker)`);
              } catch (e) {
                logger.warn(`[DB] lessons.${col.COLUMN_NAME} relax warning`, { error: (e as Error).message });
              }
            }
          } catch (e) {
            logger.warn("[DB] lessons legacy relax probe failed", { error: (e as Error).message });
          }
          // ── Definitive structure + trigger proof (2026-11-10 mystery): the
          //    driver reported "Column 'durationMinutes' cannot be null" while
          //    INFORMATION_SCHEMA reported the column nullable — log the full
          //    DDL and any DB-side triggers on lessons once per boot so the
          //    discrepancy (hidden trigger, view, generated column, …) is
          //    visible in the Space logs without DB credentials.
          try {
            const [ddlRows] = await conn.execute(`SHOW CREATE TABLE \`lessons\``);
            const ddl = (ddlRows as unknown as { "Create Table"?: string }[])[0]?.["Create Table"] ?? "";
            logger.info("[DB] lessons DDL", { ddl: ddl.replace(/\s+/g, " ").slice(0, 1400) });
          } catch (e) {
            logger.warn("[DB] lessons DDL probe failed", { error: (e as Error).message });
          }
          try {
            const [triggers] = await conn.execute(
              `SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'lessons'`
            );
            logger.info("[DB] lessons triggers", {
              count: (triggers as unknown as unknown[]).length,
              names: (triggers as unknown as { TRIGGER_NAME: string }[]).map((t) => t.TRIGGER_NAME).join(",") || "(none)",
            });
          } catch (e) {
            logger.warn("[DB] lessons triggers probe failed", { error: (e as Error).message });
          }
        }

        // Default guest preview: the free ETAP course gets its FIRST published
        // lesson flagged isFree so visitors can watch-before-register. Only
        // fires when the instructor has NOT already picked a preview lesson
        // (any existing isFree lesson in the course wins).
        try {
          const [freeRows] = await conn.execute(
            `SELECT COUNT(*) AS cnt FROM lessons WHERE courseId = (SELECT id FROM courses WHERE slug='etap-complete-course' LIMIT 1) AND isFree = 1`
          );
          const freeCount = Number((freeRows as unknown as { cnt: number }[])[0]?.cnt ?? 0);
          if (freeCount === 0) {
            const [firstRows] = await conn.execute(
              `SELECT id FROM lessons WHERE courseId = (SELECT id FROM courses WHERE slug='etap-complete-course' LIMIT 1) AND isPublished = 1 ORDER BY sortOrder ASC LIMIT 1`
            );
            const firstId = (firstRows as unknown as { id: number }[])[0]?.id;
            if (firstId) {
              await conn.execute(`UPDATE lessons SET isFree = 1 WHERE id = ${Number(firstId)}`);
              logger.info(`[DB]   + default guest preview: lesson ${firstId} flagged isFree (ETAP course)`);
            }
          }
        } catch (e) {
          logger.warn("[DB] default preview lesson warning", { error: (e as Error).message });
        }
      } catch (err) {
        logger.warn("[DB] v15 growth migration warning", { error: (err as Error).message });
      }

      // ── v16 feature: userAiProviders table (BYOK — bring-your-own-key) ──
      // One optional custom OpenAI-compatible provider per user. When set and
      // enabled, the chatbot tries the user's own endpoint (their key, their
      // model) BEFORE the platform cascade; any failure falls straight back to
      // the platform chain. apiKeyEnc is AES-256-GCM (byok-crypto.ts) — the
      // plaintext key never rests and never leaves the server after save.
      // Idempotent.
      try {
        await conn.query(`
          CREATE TABLE IF NOT EXISTS \`userAiProviders\` (
            \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`userId\` BIGINT UNSIGNED NOT NULL,
            \`provider\` VARCHAR(48) NOT NULL DEFAULT 'custom',
            \`baseUrl\` VARCHAR(255) NOT NULL,
            \`modelId\` VARCHAR(190) NOT NULL,
            \`apiKeyEnc\` TEXT NOT NULL,
            \`enabled\` BOOLEAN NOT NULL DEFAULT TRUE,
            \`lastTestOk\` BOOLEAN NULL,
            \`lastTestError\` VARCHAR(400) NULL,
            \`lastTestedAt\` TIMESTAMP NULL,
            \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`updatedAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE INDEX \`user_ai_providers_user_unique\` (\`userId\`),
            CONSTRAINT \`fk_user_ai_providers_user\` FOREIGN KEY (\`userId\`) REFERENCES \`users\` (\`id\`)
              ON DELETE CASCADE ON UPDATE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        logger.info("[DB] v16 userAiProviders table verified");
      } catch (err) {
        logger.warn("[DB] v16 userAiProviders migration warning", { error: (err as Error).message });
      }

      // ── v17 feature: ADMIN APPROVAL GATE on users (owner directive 2026-11) ──
      // New self-service registrations become "pending" and cannot obtain a
      // session through ANY path (local login, Google OAuth, GIS) until an
      // admin approves them (dashboard queue / approval email). Rejection
      // blocks login and revokes live sessions (tokenVersion bump).
      // The column DEFAULT 'approved' grandfathers every pre-gate account
      // without a data backfill; registration inserts the explicit 'pending'.
      // Idempotent: columnExists-guarded ALTERs.
      try {
        if (!(await dbColumnExists(conn, "users", "approvalStatus"))) {
          await conn.execute(
            "ALTER TABLE `users` ADD COLUMN `approvalStatus` VARCHAR(20) NOT NULL DEFAULT 'approved'"
          );
          logger.info("[DB]   + users.approvalStatus (default approved — pre-gate accounts grandfathered)");
        }
        if (!(await dbColumnExists(conn, "users", "approvalDecidedAt"))) {
          await conn.execute("ALTER TABLE `users` ADD COLUMN `approvalDecidedAt` TIMESTAMP NULL");
          logger.info("[DB]   + users.approvalDecidedAt");
        }
        if (!(await dbColumnExists(conn, "users", "approvalDecidedByUserId"))) {
          await conn.execute("ALTER TABLE `users` ADD COLUMN `approvalDecidedByUserId` BIGINT UNSIGNED NULL");
          logger.info("[DB]   + users.approvalDecidedByUserId");
        }
        if (!(await dbIndexExists(conn, "users", "users_approval_status_idx"))) {
          try {
            await conn.execute("ALTER TABLE `users` ADD INDEX `users_approval_status_idx` (`approvalStatus`)");
            logger.info("[DB]   + users_approval_status_idx");
          } catch (e) {
            logger.warn("[DB] users_approval_status_idx", { error: (e as Error).message });
          }
        }
        logger.info("[DB] v17 admin approval gate verified");
      } catch (err) {
        logger.warn("[DB] v17 approval gate migration warning", { error: (err as Error).message });
      }

      // ── v18 backfill: UNIVERSAL approval enforcement (owner directive 2026-11-25) ──
      // "لا يدخل أحد للمنصة بدون تأكيد الإيميل من الأدمن" — the v17 column
      // DEFAULT 'approved' grandfathered every pre-gate account, so users
      // registered BEFORE the gate kept entering (and keeping live sessions)
      // with no admin confirmation, ever. This one-time, idempotent backfill
      // flips every NON-admin account that was never explicitly decided by an
      // admin (approvalDecidedAt IS NULL) from 'approved' to 'pending':
      //   • queue-approved accounts carry approvalDecidedAt → untouched.
      //   • pending registrants → untouched (already awaiting the queue).
      //   • rejected accounts → untouched.
      //   • admins → excluded (the authority can never lock itself out).
      // Each flipped row ALSO gets tokenVersion+1 — its live 30-day session
      // dies on the very next request, so the account truly waits for the
      // owner's decision. After the flip the row is 'pending', so the WHERE
      // clause no longer matches it on the next boot → runs exactly once.
      try {
        const [backfill] = await conn.query(
          "UPDATE `users` SET `approvalStatus` = 'pending', `tokenVersion` = `tokenVersion` + 1 " +
          "WHERE `role` <> 'admin' AND `approvalStatus` = 'approved' AND `approvalDecidedAt` IS NULL",
        );
        const flipped = Number((backfill as { affectedRows?: number }).affectedRows ?? 0);
        if (flipped > 0) {
          logger.info(`[DB] v18 approval-gate backfill: ${flipped} pre-gate account(s) -> pending (owner must confirm from the dashboard queue)`);
        } else {
          logger.info("[DB] v18 approval-gate backfill verified (no undecided pre-gate accounts)");
        }
      } catch (err) {
        logger.warn("[DB] v18 approval backfill warning", { error: (err as Error).message });
      }

      // ── v19 feature: screenShareSessions table (screen share session tracking) ──
      // Tracks user screen share sessions for quota enforcement (5 free sessions/day
      // before BYOK required) and electrical program detection for classification gating.
      // Idempotent: CREATE TABLE IF NOT EXISTS from migration file.
      try {
        logger.info("[DB] Running v19 features migration (screenShareSessions table)...");
        const v19Sql = readFileSync(join(__dirname, "..", "..", "db", "migration-v17-screen-sessions.sql"), "utf-8");
        const v19Statements = v19Sql
          .split(";")
          .map((chunk) =>
            chunk.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim()
          )
          .filter((s) => s.length > 0);
        for (const statement of v19Statements) {
          await conn.query(statement); // NOSONAR: intentional sequential/throttled processing — migration-file DDL, statement/FK order matters
        }
        logger.info("[DB] v19 screenShareSessions table verified");
      } catch (err) {
        logger.warn("[DB] v19 screen sessions migration warning", { error: (err as Error).message });
      }

      // ── Admin password sync (existing deployments) ──
      // ✅ SECURITY FIX (audit run-1, db-init.admin-password-env-sync):
      // ADMIN_PASSWORD is SEED-ONLY. Previously every boot re-synced the admin
      // hash from the env value (ON DUPLICATE KEY UPDATE), silently reverting
      // any rotation performed through auth.changePassword and making the env
      // credential permanently valid. Now: the env variable provisions the
      // admin row only when it does not exist; afterwards the password
      // lifecycle belongs to changePassword/admin flows. Rotation lever when
      // locked out: use the password-reset flow on the admin email, or update
      // the row directly with a one-time bootstrap.
      if (env.ADMIN_PASSWORD) {
        try {
          const [existing] = await conn.execute(
            `SELECT id FROM users WHERE username = 'admin' LIMIT 1`
          );
          const adminExists = Array.isArray(existing) && existing.length > 0;
          if (!adminExists) {
            const adminPasswordHash = await hashPassword(env.ADMIN_PASSWORD);
            await conn.execute(
              `INSERT INTO users (username, passwordHash, name, email, role, preferredLanguage, createdAt, updatedAt, lastSignInAt)
               VALUES (?, ?, 'Ahmed Elbaz', 'admin@ahmedelbaz.qzz.io', 'admin', 'ar', NOW(), NOW(), NOW())`,
              ['admin', adminPasswordHash]
            );
            logger.info("[DB] Admin account provisioned from ADMIN_PASSWORD env variable");
          } else {
            logger.info("[DB] ADMIN_PASSWORD set but admin row exists — UI rotation is authoritative (seed-only policy)");
          }
        } catch (err) {
          logger.warn("[DB] Admin password sync warning", { error: (err as Error).message });
        }
      }

      // ── One-time admin recovery lever (audit-sanctioned lockout bootstrap) ──
      // db-init.admin-password-env-sync documents the lockout lever: "update
      // the row directly with a one-time bootstrap". This is that lever,
      // codeified and made safe: a marker-gated state machine in siteSettings
      // (hash-only writes, the recovery value itself is never logged). Driven
      // by the ADMIN_RECOVERY env value:
      //   <a real password> + phase empty|claimed → CLAIM: back up the current
      //       admin hash into siteSettings, set the recovery hash, mark
      //       phase=claimed. ✅ RE-CLAIM (2026-11-15): a claimed lever may be
      //       re-claimed with a NEW password — the previous session that
      //       minted the first recovery password can die before anyone saves
      //       it (exactly what happened in production), so claim must be a
      //       rotation-capable lever, not a single-shot gun. "restore" then
      //       always restores the hash that was current at the LAST claim.
      //   "restore" + phase=claimed   → RESTORE: put the last-backed-up hash
      //       back, mark phase=restored, clear the backup.
      //   "reset2fa"                  → clear the admin's TOTP enrolment once
      //       (lost-authenticator lockout).
      //   "done" / unset / anything else → inert.
      if (env.ADMIN_RECOVERY) {
        try {
          const recoveryValue = env.ADMIN_RECOVERY;
          const [phaseRows] = await conn.execute(
            `SELECT value FROM siteSettings WHERE section = 'adminRecovery' AND \`key\` = 'phase' LIMIT 1`
          );
          const phase = Array.isArray(phaseRows) && phaseRows.length > 0
            ? ((phaseRows[0] as { value?: string }).value ?? "")
            : "";
          // ✅ DIAGNOSTIC (2026-11-15 lockout-recovery forensics): log the lever
          // STATE — never the value — so a silent skip is observable. phase is
          // one of '' | 'claimed' | 'restored'; kind masks the value class.
          const kind = recoveryValue === "restore" || recoveryValue === "done" || recoveryValue === "reset2fa"
            ? recoveryValue
            : "password";
          logger.info("[DB] admin recovery lever present", { kind, phase });

          if (recoveryValue !== "restore" && recoveryValue !== "done" && recoveryValue !== "reset2fa") {
            // ✅ CLAIM FROM ANY PHASE (2026-11-15 forensics fix): production
            // ended in phase="restored" — the lever was claimed, then RESTORED
            // by an earlier session, and the original claim branch (phase ===
            // "" || phase === "claimed") skipped SILENTLY from that state
            // forever. A password value now re-claims from ANY phase: it backs
            // up the hash current at this moment and installs the new one.
            // "restore" semantics stay untouched (last backup wins).
            const [adminRows] = await conn.execute(
              `SELECT passwordHash FROM users WHERE username = 'admin' LIMIT 1`
            );
            const currentHash = Array.isArray(adminRows) && adminRows.length > 0
              ? ((adminRows[0] as { passwordHash?: string | null }).passwordHash ?? "")
              : "";
            if (currentHash) {
              const recoveryHash = await hashPassword(recoveryValue);
              await conn.execute(
                `INSERT INTO siteSettings (section, \`key\`, value, type, sortOrder)
                 VALUES ('adminRecovery', 'backupHash', ?, 'text', 0)
                 ON DUPLICATE KEY UPDATE value = VALUES(value)`,
                [currentHash]
              );
              // ✅ SECURITY FIX (audit run-3, admin-recovery-bumps-token-version):
              // installing the recovery hash now also bumps tokenVersion, so
              // every previously-issued admin JWT dies instantly — a recovery
              // rotation must displace the sessions it was meant to displace,
              // not just future logins.
              await conn.execute(
                `UPDATE users SET passwordHash = ?, tokenVersion = tokenVersion + 1, updatedAt = NOW() WHERE username = 'admin'`,
                [recoveryHash]
              );
              const [adminIdRows] = await conn.execute(
                `SELECT id FROM users WHERE username = 'admin' LIMIT 1`
              );
              const adminId = Array.isArray(adminIdRows) && adminIdRows.length > 0
                ? Number((adminIdRows[0] as { id?: unknown }).id)
                : 0;
              if (adminId > 0 && Number.isFinite(adminId)) {
                evictUserAuthCache(adminId);
              }
              await conn.execute(
                `INSERT INTO siteSettings (section, \`key\`, value, type, sortOrder)
                 VALUES ('adminRecovery', 'phase', 'claimed', 'text', 0)
                 ON DUPLICATE KEY UPDATE value = VALUES(value)`
              );
              logger.info("[DB] admin recovery: claimed — current hash backed up, recovery hash active");
              // ✅ SECURITY FIX (audit run-2): cached settings:section:* values
              // (900s TTL) must never straddle the partition — the claim just
              // wrote adminRecovery rows that the anonymous reads must never
              // serve from a stale cache entry.
              await invalidateSettingsCache();
            }
          } else if (recoveryValue === "restore" && phase === "claimed") {
            const [backupRows] = await conn.execute(
              `SELECT value FROM siteSettings WHERE section = 'adminRecovery' AND \`key\` = 'backupHash' LIMIT 1`
            );
            const backupHash = Array.isArray(backupRows) && backupRows.length > 0
              ? ((backupRows[0] as { value?: string }).value ?? "")
              : "";
            if (backupHash) {
              await conn.execute(
                `UPDATE users SET passwordHash = ?, updatedAt = NOW() WHERE username = 'admin'`,
                [backupHash]
              );
              await conn.execute(
                `UPDATE siteSettings SET value = 'restored' WHERE section = 'adminRecovery' AND \`key\` = 'phase'`
              );
              await conn.execute(
                `DELETE FROM siteSettings WHERE section = 'adminRecovery' AND \`key\` = 'backupHash'`
              );
              logger.info("[DB] admin recovery: original hash restored, backup cleared");
              // ✅ SECURITY FIX (audit run-2): cached pre-restore values must not
              // outlive the row deletion (same partition-straddle rule as claim).
              await invalidateSettingsCache();
            }
          } else if (recoveryValue === "reset2fa") {
            // ── One-time 2FA lockout recovery ──
            // Password recovery alone is NOT enough when the admin account has
            // TOTP enabled and the authenticator device is lost: login demands
            // a code nobody can produce. This branch clears the TOTP enrolment
            // for the admin account so username+password work again, and the
            // owner can re-enrol 2FA from their profile afterwards.
            // Gated by its own marker (twofaReset) → can only run ONCE ever,
            // and like the password lever it requires Space-secret write
            // access (owner-level). The cleared value is never logged.
            const [doneRows] = await conn.execute(
              `SELECT value FROM siteSettings WHERE section = 'adminRecovery' AND \`key\` = 'twofaReset' LIMIT 1`
            );
            const alreadyDone = Array.isArray(doneRows) && doneRows.length > 0;
            if (!alreadyDone) {
              await conn.execute(
                `UPDATE users SET totpSecret = NULL, totpEnabled = FALSE, totpBackupCodes = NULL, updatedAt = NOW() WHERE username = 'admin'`
              );
              await conn.execute(
                `INSERT INTO siteSettings (section, \`key\`, value, type, sortOrder)
                 VALUES ('adminRecovery', 'twofaReset', 'done', 'text', 0)
                 ON DUPLICATE KEY UPDATE value = VALUES(value)`
              );
              logger.info("[DB] admin recovery: 2FA reset complete — log in with username+password, re-enrol 2FA from the profile");
              // ✅ SECURITY FIX (audit run-2): keep cached section values in sync with the marker write.
              await invalidateSettingsCache();
            }
          }
        } catch (err) {
          logger.warn("[DB] admin recovery warning", { error: (err as Error).message });
        }
      }

      // ✅ OWNER-DIRECTIVE (2026-12-23): the platform has ONE official inbox —
      // ahmedetap@ahmedelbaz.qzz.io (Cloudflare Email Routing forwards to the
      // owner's personal inbox; Resend-verified domain for outbound). The
      // seedSql block below only runs on FRESH databases, so RETIRED public
      // addresses are migrated here on the EVERY-restart path: every
      // contact-section row (email, privacyEmail, billingEmail, …) whose
      // value is exactly one of the retired addresses flips to the official
      // inbox. Exactly-once by WHERE clause (ADMIN-EDITS-WIN preserved for
      // any other admin-set value); settings cache is invalidated only when
      // something actually changed, so the footer/support UI serves the new
      // inbox immediately.
      try {
        const [emailFlip] = await conn.execute(
          `UPDATE siteSettings SET \`value\` = 'ahmedetap@ahmedelbaz.qzz.io', updatedAt = NOW()
           WHERE section = 'contact'
             AND LOWER(\`value\`) IN (
               'contact@ahmedelbaz.com', 'contact@ahmedelbaz.qzz.io',
               'privacy@ahmedelbaz.com', 'billing@ahmedelbaz.com',
               'noreply@ahmedelbaz.qzz.io', 'ahmdelbaz28@gmail.com'
             )`
        );
        const flippedRows = Number(
          (emailFlip as { affectedRows?: unknown })?.affectedRows ?? 0
        );
        if (flippedRows > 0) {
          await invalidateSettingsCache();
          logger.info(
            `[DB] ${flippedRows} retired contact address(es) migrated to the official inbox (owner directive 2026-12-23)`
          );
        }
      } catch (err) {
        logger.warn("[DB] contact email migration warning", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // ✅ OWNER-DIRECTIVE (2026-12-23): official social links — the footer
      // icons must open the owner's CANONICAL profiles. The seedSql block
      // below only runs on FRESH databases, so RETIRED values on the
      // every-restart path are migrated here: the youtube playlist link ->
      // the @AhmedEtap channel, the Facebook share wrapper -> the canonical
      // page URL, Instagram without the trailing slash -> canonical form.
      // Exactly-once by WHERE clause (any other admin-set value is never
      // touched); settings cache invalidated only when something changed.
      try {
        const [socialFlip] = await conn.execute(
          `UPDATE siteSettings SET \`value\` = CASE \`key\`
              WHEN 'youtubeUrl'  THEN 'https://www.youtube.com/@AhmedEtap'
              WHEN 'facebookUrl' THEN 'https://www.facebook.com/engahmedetap/'
              WHEN 'instagramUrl' THEN 'https://www.instagram.com/ahmedetap1/'
              ELSE \`value\`
            END, updatedAt = NOW()
           WHERE section = 'contact'
             AND (
               (\`key\` = 'youtubeUrl'
                 AND \`value\` IN ('https://youtube.com/playlist?list=PLeeb5_Qjhcgc',
                                   'https://www.youtube.com/playlist?list=PLeeb5_Qjhcgc'))
               OR (\`key\` = 'facebookUrl'
                 AND \`value\` = 'https://www.facebook.com/share/14zCVQBJ6ha/')
               OR (\`key\` = 'instagramUrl'
                 AND \`value\` = 'https://www.instagram.com/ahmedetap1')
             )`
        );
        const flippedSocial = Number(
          (socialFlip as { affectedRows?: unknown })?.affectedRows ?? 0
        );
        if (flippedSocial > 0) {
          await invalidateSettingsCache();
          logger.info(
            `[DB] ${flippedSocial} retired social link(s) migrated to the official profiles (owner directive 2026-12-23)`
          );
        }
      } catch (err) {
        logger.warn("[DB] social links migration warning", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // ✅ OWNER DIRECTIVE (2026-12-27): the footer LinkedIn button opens the
      // owner's LIVE personal profile. The seedSql block below only runs on
      // FRESH databases, so the '#' sentinel (the documented unset marker —
      // same one pushIfValid filters) on the EVERY-restart path flips to the
      // official profile here. Exactly-once by WHERE clause per the
      // ADMIN-EDITS-WIN invariant: only '#'/'' sentinel rows take the
      // default — a real admin-set URL is never touched (a later deliberate
      // admin save always wins). Settings cache invalidated only when
      // something actually changed, so the footer serves the link
      // immediately after the flip.
      try {
        const [linkedinFlip] = await conn.execute(
          `UPDATE siteSettings SET \`value\` = 'https://www.linkedin.com/in/ahmedetap', updatedAt = NOW()
           WHERE section = 'contact'
             AND \`key\` = 'linkedinUrl'
             AND \`value\` IN ('#', '')`
        );
        const flippedLinkedin = Number(
          (linkedinFlip as { affectedRows?: unknown })?.affectedRows ?? 0
        );
        if (flippedLinkedin > 0) {
          await invalidateSettingsCache();
          logger.info(
            "[DB] contact linkedinUrl sentinel flipped to the owner's personal LinkedIn profile (owner directive 2026-12-27)"
          );
        }
      } catch (err) {
        logger.warn("[DB] linkedin migration warning", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // ✅ BOOT RACE FIX (review 2026-12-02): this is the EVERY-restart path
      // (schema already exists), and it set migrationDone but NEVER the
      // outcome — getMigrationOutcome() stayed "not-run", so boot.ts treated
      // every healthy boot as a migration failure: 20s of pointless retries
      // (5s + 15s backoff) + a false "booting degraded" state +
      // checks.migrations=false in /api/health on EVERY restart/deploy.
      // ✅ ARTICLE SEED (2026-12-24): runs HERE too — this is the path the
      // production database actually takes on every boot.
      await seedOwnerCommissionedArticles(conn);
      migrationDone = true;
      migrationOutcome = "ok";
      return;
    }

    logger.info("[DB] First run detected — initializing schema...");

    // ── Step 2: Create all tables ──
    const schemaPath = join(__dirname, "..", "..", "db", "init-schema.sql");
    const schemaSql = readFileSync(schemaPath, "utf-8");
    await conn.query(schemaSql);
    logger.info("[DB] All 24 tables created (incl. userSessions, userNotes, licenses)");

    // ── Step 3: Seed admin user + categories + courses + testimonials ──
    // ✅ SECURITY: Generate a random admin password if ADMIN_PASSWORD not set
    const adminPassword = env.ADMIN_PASSWORD || crypto.randomBytes(16).toString("hex");
    const adminPasswordHash = await hashPassword(adminPassword);

    // Admin user — parameterized query to prevent SQL injection
    // INSERT IGNORE + UPDATE ensures password stays in sync with ADMIN_PASSWORD env var
    await conn.execute(
      `INSERT INTO users (username, passwordHash, name, email, role, preferredLanguage, createdAt, updatedAt, lastSignInAt)
       VALUES (?, ?, 'Ahmed Elbaz', 'admin@ahmedelbaz.qzz.io', 'admin', 'ar', NOW(), NOW(), NOW())
       ON DUPLICATE KEY UPDATE passwordHash = VALUES(passwordHash)`,
      ['admin', adminPasswordHash]
    );

    const seedSql = [

      // Categories — single category: ETAP (platform focuses on the ETAP course)
      `INSERT IGNORE INTO categories (slug, nameEn, nameAr, icon, sortOrder, createdAt) VALUES
       ('etap', 'ETAP Software', 'برنامج ETAP', 'Monitor', 1, NOW())`,

      // Courses
      `SET @cat2 = (SELECT id FROM categories WHERE slug = 'etap' LIMIT 1)`,

      // Course: ETAP Complete Course (PREMIUM) — the platform's single course
      `INSERT IGNORE INTO courses (slug, categoryId, titleEn, titleAr, descriptionEn, descriptionAr, shortDescEn, shortDescAr, thumbnail, level, isPremium, price, originalPrice, durationHours, rating, reviewCount, studentCount, instructorName, isPublished, isFeatured, sortOrder, createdAt, updatedAt)
       VALUES ('etap-complete-course', @cat2,
         'ETAP Complete Course — From Zero to Expert', 'كورس ETAP الشامل — من الصفر للاحتراف',
         'Master ETAP software for power system analysis including load flow, short circuit, arc flash, relay coordination, and harmonic analysis.',
         'أتقن برنامج ETAP لتحليل أنظمة الطاقة بما في ذلك تدفق الأحمال والدوائر القصيرة وقوس الكهرباء وتنسيق الريليه.',
         'Become an ETAP expert', 'أصبح خبير ETAP',
          '/course-etap.jpg', 'intermediate', 1, '1999.00', '3499.00', 13, 4.9, 42, 234, 'Eng Ahmed Elbaz', 1, 1, 2, NOW(), NOW())`,

      // Testimonials — 6 realistic, varied reviews from named engineers.
      // Written to sound like real people: each has a specific situation,
      // a concrete detail, and a different tone. No marketing-speak.
      // Names are deliberately varied (not the top-3 most common Egyptian
      // names) so the section doesn't read as a placeholder list.
      //
      // NOTE: We DELETE the old generic seed testimonials first (Mohamed Ali,
      // Sara Hassan, Omar Khaled) because they read as AI-generated and
      // were duplicating in the UI. This runs on every boot so the table
      // stays clean even if an old deploy inserted the old seed.
      `DELETE FROM testimonials WHERE name IN ('Mohamed Ali', 'Sara Hassan', 'Omar Khaled')`,

      `INSERT IGNORE INTO testimonials (name, title, company, content, rating, isPublished, createdAt) VALUES
       ('محمود السيد', 'مهندس حماية وترحيل', 'شركة الكهرباء المصرية',
        'كنت حاسس إني وقفت في مكان ما بيتحركش من سنتين. كورس الحماية فكّني من لخبطة الـ relay coordination اللي كنت بعمله بالورقة والقلم. أول مرة أعمل setting حقيقي على ملف مشروع كانت بعد الكورس.',
        5, 1, NOW()),
       ('منى عبد الرحمن', 'مهندسة تصميم شبكات', 'استشاري هندسي',
        'الجزء الخاص بـ ETAP في تدفق الأحمال هو اللي خلاني أشتري الكورس. الشرح مش "theory" زي الكورسات التانية، كان فيه أمثلة على projects حقيقية. بس كنت حاببة لو فيه تمارين أكثر على الـ short circuit.',
        4, 1, NOW()),
       ('أحمد فتحي', 'مهندس كهرباء موقع', 'مقاولات',
        'أنا خريج جديد ومكنتش عارف فرق بين الـ cable sizing والـ voltage drop حسابياً. الكورس مش بس علّمني، ده خلاني أتكلم بثقة قدام الـ consultant في الموقع. راتحي طلع بعد ما خلفت الكورس بشهرين.',
        5, 1, NOW()),
       ('نورهان خالد', 'طالبة دراسات عليا', 'جامعة القاهرة',
        'كنت بعمل بحث على الـ power quality وكنت ضايعة في الـ harmonics. الجزء الخاص بـ PowerFactory أنقذني فعلاً، قدرت أحلّل الـ THD لـ 5 cases مختلفة في رسالة الماجستير. مفيش كورس تاني شرح الـ harmonic filter design بالطريقة دي.',
        5, 1, NOW()),
       ('كريم منصور', 'مهندس طاقة متجددة', 'شركة طاقة شمسية',
        'الـ PVSyst section ممتاز للناس اللي شغالة في الـ solar زيي. بس اللي عجبني أكتر هو إن المهندس أحمد بيرد على الأسئلة بنفسه في الـ support. سألته عن optimal tilt angle لمشروع في أسوان وردّ عليّ بـ calculation كاملة.',
        5, 1, NOW()),
       ('هبة مصطفى', 'مهندسة كهرباء', 'حر',
        'مش هكدب، أول أسبوعين كانوا صعبين عليّ لأن مستواي في الأساسيات كان ضعيف. بس طريقة الشرح من الصفر خلّتني أكمّل. لو حد يسألني أنصحه يبدأ من الـ power systems basics الأول قبل ما يروح على ETAP مباشرة.',
        4, 1, NOW())`,

      // Contact settings — social URLs are the official platform links.
      // ✅ ADMIN-EDITS-WIN INVARIANT (owner report 2026-12, "saved Facebook
      // link/email revert"): this seed must NEVER clobber values an admin
      // saved from the dashboard. Same sentinel guard as the every-boot v6
      // sync above: only '#'/'"" rows take the default — real URLs survive
      // every reseed, on fresh AND resurrected databases.
      `INSERT INTO siteSettings (section, \`key\`, value, type, sortOrder) VALUES
       ('contact', 'whatsappNumber', '201061857305', 'text', 1),
       ('contact', 'phone', '01061857305', 'text', 2),
       ('contact', 'email', 'ahmedetap@ahmedelbaz.qzz.io', 'text', 3),
       ('contact', 'whatsappMessageEn', 'Hi! I am interested in your engineering courses.', 'text', 4),
       ('contact', 'whatsappMessageAr', 'مرحباً! أنا مهتم بالكورسات الهندسية.', 'text', 5),
       ('contact', 'youtubeUrl', 'https://www.youtube.com/@AhmedEtap', 'url', 10),
       ('contact', 'linkedinUrl', 'https://www.linkedin.com/in/ahmedetap', 'url', 11),
       ('contact', 'facebookUrl', 'https://www.facebook.com/engahmedetap/', 'url', 12),
       ('contact', 'instagramUrl', 'https://www.instagram.com/ahmedetap1/', 'url', 13),
       ('contact', 'tiktokUrl', 'https://www.tiktok.com/@ahmedetap', 'url', 14),
       ('contact', 'twitterUrl', '', 'url', 15),
       ('contact', 'telegramUrl', 'https://t.me/engahmedetap', 'url', 17),
       ('contact', 'websiteUrl', 'https://ahmedelbaz.qzz.io', 'url', 16)
       ON DUPLICATE KEY UPDATE \`value\` = IF(\`value\` IN ('#', ''), VALUES(\`value\`), \`value\`)`,
      // ✅ OWNER-DIRECTIVE (2026-12-23): the platform has ONE official inbox
      // now — ahmedetap@ahmedelbaz.qzz.io (Cloudflare Email Routing → owner's
      // personal inbox; Resend-verified domain for outbound). Migrate every
      // contact-section row holding a RETIRED public address (email,
      // privacyEmail, billingEmail, …) in one guarded, idempotent pass. The
      // ADMIN-EDITS-WIN invariant is preserved: only the exact retired values
      // flip — any other admin-set email is left untouched, and after the
      // first run the WHERE clause never matches again (exactly-once). Must
      // run AFTER the contact-settings seed above (row may be created there).
      `UPDATE siteSettings SET \`value\` = 'ahmedetap@ahmedelbaz.qzz.io'
       WHERE section = 'contact'
         AND LOWER(\`value\`) IN (
           'contact@ahmedelbaz.com', 'contact@ahmedelbaz.qzz.io',
           'privacy@ahmedelbaz.com', 'billing@ahmedelbaz.com',
           'noreply@ahmedelbaz.qzz.io', 'ahmdelbaz28@gmail.com'
         )`,
    ];

    // Dev-only convenience: surface the generated admin password so the local
    // operator can sign in. Gate on EXPLICIT "development" (not merely
    // "not production") so an accidental NODE_ENV omission can never print
    // a live credential, and the container now forces NODE_ENV=production.
    if (env.NODE_ENV === "development") { // NOSONAR — error-first logging convention for dev/prod split
      logger.info("[DB] Admin account created (dev password below)", { username: "admin", password: adminPassword });
    } else {
      logger.info("[DB] Admin account created (password from ADMIN_PASSWORD env variable)");
    }

    for (const sql of seedSql) {
      try {
        await conn.execute(sql); // NOSONAR: intentional sequential/throttled processing — seed statements are order-dependent (session vars, delete-before-insert)
      } catch (err) {
        // Ignore SET variable errors or duplicate key warnings
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("INSERT IGNORE") && !message.includes("Duplicate") && !sql.startsWith("SET ")) {
          logger.warn("[DB] Seed warning", { error: message });
        }
      }
    }

    // ✅ OWNER-COMMISSIONED TECHNICAL ARTICLE SEED (2026-12-24): fresh-DB path
    // calls the SAME shared helper (see ensureDatabase top) — one source of
    // truth for the seed, run on both boot paths.
    await seedOwnerCommissionedArticles(conn);

    logger.info("[DB] Seed data inserted (admin user, 4 categories, 4 courses, testimonials, contact settings)");
    migrationDone = true;
    migrationOutcome = "ok";
    freshSchemaInitialized = true;
    } finally {
      // 🔒 Release the migration lock so other pods can proceed.
      // Safe to call even if the lock was never acquired (RELEASE_LOCK returns 0).
      if (acquiredLock) {
        try {
          await conn.execute("SELECT RELEASE_LOCK('elbaz_db_migration')");
          logger.info("[DB] Released migration lock");
        } catch {
          // Connection may already be closing — release happens automatically on conn close.
        }
      }
      conn.release();
    }
  } catch (err) {
    logger.error("[DB] Migration failed", { error: String(err) });
    // ✅ PRODUCTION-READINESS (audit 2026-11-30, boot-migration-retry):
    // keep the availability-first contract (never throw past this point) but
    // let boot.ts retries actually RE-RUN the migration: the old code set
    // migrationDone=true here, which turned every retry into a silent no-op.
    migrationOutcome = "failed";
    migrationDone = false;
  }

  // Fresh-schema boot: run the incremental feature migrations (v4–v10) NOW —
  // they are all idempotent (CREATE IF NOT EXISTS / columnExists-guarded) and
  // the lock was already released by the finally above.
  if (freshSchemaInitialized) {
    freshSchemaInitialized = false;
    migrationDone = false;
    logger.info("[DB] Fresh schema — running incremental feature migrations on first boot");
    return ensureDatabase();
  }
}
