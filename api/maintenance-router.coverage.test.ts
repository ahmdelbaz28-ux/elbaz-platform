/**
 * COVERAGE SUITE — api/maintenance-router.ts (Task 4-f, wave F).
 *
 * Executes both operator endpoints (/maintenance/dump + /maintenance/dump/manifest)
 * against the real Hono router with the pool/env/logger boundaries mocked:
 *   • the timing-safe BACKUP_TOKEN operator gate (unset secret, wrong token,
 *     non-Bearer scheme, wrong-length token → disguised 404, pool untouched),
 *   • the manifest lane (table/row counts, no-store cache, release in finally),
 *   • the dump lane (gzipped attachment, JSON-object/array values stringified,
 *     200-row INSERT batching, missing-DDL skip, failure → generic 500).
 * No real database, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { gunzipSync } from "node:zlib";

const envMock = vi.hoisted(() => ({
  BACKUP_TOKEN: undefined as string | undefined,
}));
vi.mock("./lib/env.js", () => ({ env: envMock }));

const poolMock = vi.hoisted(() => ({
  getConnection: vi.fn(),
}));
vi.mock("./queries/connection.js", () => ({ pool: poolMock }));

vi.mock("./lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { maintenanceRouter } from "./maintenance-router";
import { logger } from "./lib/logger.js";

type Row = Record<string, unknown>;

const SHOW_TABLES = "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'";
/** Dummy operator secret (32 chars, test-only — never a real credential). */
const OPERATOR_TOKEN = "unit-test-backup-token-0123456789abcdef";
const AUTH = { Authorization: `Bearer ${OPERATOR_TOKEN}` };

/** Fake mysql2 PoolConnection: `query(sql)` returns [rows] via the dispatcher. */
function makeConn(dispatch: (sql: string) => Row[]) {
  return {
    query: vi.fn(async (sql: string) => [dispatch(sql)] as [Row[]]),
    release: vi.fn(),
  };
}

beforeEach(() => {
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  poolMock.getConnection.mockReset();
});

describe("maintenance-router.coverage — operator gate (timing-safe BACKUP_TOKEN)", () => {
  it("unset BACKUP_TOKEN → disguised 404 on both endpoints without ever touching the pool", async () => {
    envMock.BACKUP_TOKEN = undefined;
    poolMock.getConnection.mockImplementation(async () => {
      throw new Error("pool must never be reached");
    });

    const manifest = await maintenanceRouter.request("/maintenance/dump/manifest");
    expect(manifest.status).toBe(404);
    expect(await manifest.json()).toEqual({ error: "Not Found" });

    const dump = await maintenanceRouter.request("/maintenance/dump", { headers: AUTH });
    expect(dump.status).toBe(404);
    expect(await dump.json()).toEqual({ error: "Not Found" });
    expect(poolMock.getConnection).not.toHaveBeenCalled();
  });

  it("wrong token (same length), different-length token and non-Bearer scheme all 404 invisibly", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const attempts = [
      { Authorization: `Bearer ${OPERATOR_TOKEN.split("").reverse().join("")}` }, // same length, different bytes
      { Authorization: `Bearer ${OPERATOR_TOKEN.slice(0, 8)}` }, // different length → timingSafeEqual not even attempted
      { Authorization: `Basic ${OPERATOR_TOKEN}` }, // not a Bearer scheme → presented token stays empty
    ];
    for (const headers of attempts) {
      const res = await maintenanceRouter.request("/maintenance/dump", { headers });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not Found" });
    }
    expect(poolMock.getConnection).not.toHaveBeenCalled();
  });
});

describe("maintenance-router.coverage — /maintenance/dump/manifest", () => {
  it("authorized manifest → per-table row counts, no-store cache header, connection released", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const conn = makeConn((sql) => {
      if (sql === SHOW_TABLES) return [{ t: "users" }, { t: "courses" }];
      if (sql.startsWith("SELECT COUNT(*)")) {
        const table = sql.slice("SELECT COUNT(*) AS n FROM ".length);
        return table === "`users`" ? [{ n: 5 }] : [{ n: 0 }];
      }
      throw new Error(`unexpected sql: ${sql}`);
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump/manifest", { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { generated_at: string; tables: Array<{ name: string; rows: number }> };
    expect(body.tables).toEqual([
      { name: "users", rows: 5 },
      { name: "courses", rows: 0 },
    ]);
    expect(Number.isNaN(new Date(body.generated_at).getTime())).toBe(false);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith("[Backup] manifest served", { tables: 2 });
  });

  it("manifest db failure → generic 500 'backup failed', release still runs, driver error only in logs", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const conn = makeConn(() => {
      throw new Error("ECONNRESET db-host:3306");
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump/manifest", { headers: AUTH });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("backup failed");
    expect(JSON.stringify(body)).not.toContain("ECONNRESET");
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("[Backup] manifest failed", { error: "ECONNRESET db-host:3306" });
  });
});

describe("maintenance-router.coverage — /maintenance/dump", () => {
  it("authorized dump → gzipped attachment; JSON objects/arrays stringified, quotes escaped, null/Buffer passthrough", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const ddl = "CREATE TABLE `users` (`id` int NOT NULL)";
    const rows: Row[] = [
      { id: 1, name: "O'Brien", meta: { a: 1 }, tags: [1, 2], created: new Date("2026-01-02T03:04:05.000Z"), note: null },
      { id: 2, name: 'quote"comma,row', meta: { b: null }, tags: [], created: null, note: "ok" },
      { id: 3, name: "plain", meta: null, tags: null, created: null, note: null },
      { id: 4, name: "bin", meta: null, tags: null, created: null, note: Buffer.from([1, 2]) },
    ];
    const conn = makeConn((sql) => {
      if (sql === SHOW_TABLES) return [{ t: "users" }];
      if (sql.startsWith("SHOW CREATE TABLE")) return [{ "Create Table": ddl }];
      if (sql.startsWith("SHOW COLUMNS FROM")) return [
        { Field: "id", Extra: "" },
        { Field: "name", Extra: "" },
        { Field: "meta", Extra: "" },
        { Field: "tags", Extra: "" },
        { Field: "created", Extra: "" },
        { Field: "note", Extra: "" },
      ];
      if (sql.startsWith("SELECT ")) return rows;
      throw new Error(`unexpected sql: ${sql}`);
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump", { headers: AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    const stamp = new Date().toISOString().slice(0, 10);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="elbaz-db-${stamp}.sql.gz"`);
    expect(res.headers.get("x-backup-tables")).toBe("1");
    expect(res.headers.get("x-backup-rows")).toBe("4");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const sqlText = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
    expect(sqlText).toContain("-- Elbaz Platform — full database backup");
    expect(sqlText).toContain("SET NAMES utf8mb4;");
    expect(sqlText).toContain("SET SQL_MODE='NO_AUTO_VALUE_ON_ZERO,ANSI_QUOTES';");
    expect(sqlText).toContain("DROP TABLE IF EXISTS `users`;");
    expect(sqlText).toContain(`${ddl};`);
    expect(sqlText).toContain("`id`, `name`, `meta`, `tags`, `created`, `note`");
    // JSON object/array cell values leave as quoted scalar strings (audit run-1 fix);
    // mysql2 escapes the inner double quotes as \" inside single-quoted literals.
    expect(sqlText).toContain(`'{\\"a\\":1}'`);
    expect(sqlText).toContain(`'[1,2]'`);
    // mysql2 string escaping: apostrophes and double quotes inside single-quoted SQL literals
    expect(sqlText).toContain(`'O\\'Brien'`);
    expect(sqlText).toContain(`'quote\\"comma,row'`);
    // Date and null are NOT JSON-stringified — native SQL fragments
    expect(sqlText).not.toContain(`'"2026-01-02`);
    expect(sqlText).toContain("NULL");
    expect(sqlText).toContain("X'0102'"); // Buffer passthrough → hex literal
    expect(sqlText).toContain("SET FOREIGN_KEY_CHECKS=1;");
    expect(sqlText).toContain("-- end of backup");
    expect(logger.info).toHaveBeenCalledWith(
      "[Backup] dump generated",
      expect.objectContaining({ tables: 1, rows: 4 }),
    );
  });

  it("rows are batched into INSERT statements of at most 200 tuples", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const rows: Row[] = Array.from({ length: 201 }, (_, i) => ({ id: i + 1, name: `n${i}` }));
    const conn = makeConn((sql) => {
      if (sql === SHOW_TABLES) return [{ t: "users" }];
      if (sql.startsWith("SHOW CREATE TABLE")) return [{ "Create Table": "CREATE TABLE `users` (`id` int)" }];
      if (sql.startsWith("SHOW COLUMNS FROM")) return [{ Field: "id", Extra: "" }, { Field: "name", Extra: "" }];
      if (sql.startsWith("SELECT ")) return rows;
      throw new Error(`unexpected sql: ${sql}`);
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump", { headers: AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-backup-rows")).toBe("201");
    const sqlText = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
    const insertStatements = sqlText.match(/INSERT INTO `users`/g) ?? [];
    expect(insertStatements).toHaveLength(2); // 200-tuple batch + 1-tuple tail batch
    const tuples = sqlText.match(/\(\d+, 'n\d+'\)/g) ?? [];
    expect(tuples).toHaveLength(201);
  });

  it("generated (STORED/VIRTUAL) columns are excluded from SELECT and INSERT — restore stays valid on MySQL", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const ddl = "CREATE TABLE `payments` (`id` int, `amount` decimal, `idempotencyKey` varchar(80) GENERATED ALWAYS AS (json_unquote(json_extract(`metadata`, '$.idempotencyKey'))) STORED)";
    const rows: Row[] = [
      { id: 1, amount: "1999.00", idempotencyKey: null },
      { id: 2, amount: "499.00", idempotencyKey: "PAY-abc" },
    ];
    let selectSql = "";
    const conn = makeConn((sql) => {
      if (sql === SHOW_TABLES) return [{ t: "payments" }];
      if (sql.startsWith("SHOW CREATE TABLE")) return [{ "Create Table": ddl }];
      if (sql.startsWith("SHOW COLUMNS FROM")) return [
        { Field: "id", Extra: "" },
        { Field: "amount", Extra: "" },
        { Field: "idempotencyKey", Extra: "STORED GENERATED" },
      ];
      if (sql.startsWith("SELECT ")) { selectSql = sql; return rows; }
      throw new Error(`unexpected sql: ${sql}`);
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump", { headers: AUTH });
    expect(res.status).toBe(200);
    const sqlText = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
    // the SELECT must project only the data columns — never SELECT *
    expect(selectSql).toContain("`id`, `amount`");
    expect(selectSql).not.toContain("idempotencyKey");
    // the INSERT column list excludes the generated column entirely
    // (the DDL above legitimately still defines it — only the INSERT must not)
    expect(sqlText).toContain("INSERT INTO `payments` (`id`, `amount`) VALUES");
    expect(sqlText).not.toContain("(`id`, `amount`, `idempotencyKey`");
  });

  it("a table whose SHOW CREATE TABLE yields no DDL is skipped entirely (continue branch)", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const conn = makeConn((sql) => {
      if (sql === SHOW_TABLES) return [{ t: "empty_table" }];
      if (sql.startsWith("SHOW CREATE TABLE")) return [{}]; // no "Create Table" column
      if (sql.startsWith("SELECT * FROM")) return [{ id: 1 }];
      throw new Error(`unexpected sql: ${sql}`);
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump", { headers: AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-backup-tables")).toBe("1"); // tables listed before the DDL gate
    expect(res.headers.get("x-backup-rows")).toBe("0");
    const sqlText = gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
    expect(sqlText).not.toContain("INSERT INTO");
    expect(sqlText).toContain("-- end of backup"); // footer still emitted
  });

  it("dump failure mid-way → generic 500, connection released, driver error never in the response", async () => {
    envMock.BACKUP_TOKEN = OPERATOR_TOKEN;
    const conn = makeConn((sql) => {
      if (sql === SHOW_TABLES) return [{ t: "users" }];
      throw new Error("driver died mid-dump");
    });
    poolMock.getConnection.mockImplementation(async () => conn);

    const res = await maintenanceRouter.request("/maintenance/dump", { headers: AUTH });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("backup failed");
    expect(JSON.stringify(body)).not.toContain("driver died");
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("[Backup] dump failed", { error: "driver died mid-dump" });
  });
});
