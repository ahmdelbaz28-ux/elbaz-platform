/**
 * Unit tests — the ONE overall-health decision shared by the cached and the
 * fresh /health paths (semantic unification of the health 503 windows cure).
 *
 * Contract: the critical set is database + boot migrations ONLY. Every other
 * check (email / storage / telegram / payments / ai / cache) is informational
 * for the operator payload and must never flip public health to 503 on its
 * own — but a degraded migration outcome or a dead database always must.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isOverallHealthy, type HealthCheckSnapshot } from "./lib/health-critical.js";

/**
 * REGRESSION GUARD (2026-12-03, live-caught): the first cut of the db-check
 * refactor kept `result ? "healthy" : "unhealthy"` while timedDbPing returns
 * void — every db check then reported unhealthy with a reachable database
 * (/api/ready 200 contradicted /api/health 503 live within a minute). A unit
 * test cannot invoke checkDatabase without a live DB, so — following the
 * sessions-router.sql.test.ts source-pin pattern — the pinned contract is:
 * the healthy verdict follows from control flow (throw = unhealthy), and no
 * truthiness conditional on the ping's (void) result may reappear.
 */
describe("checkDatabase verdict contract (source pin — throw = unhealthy)", () => {
  const source = readFileSync(fileURLToPath(new URL("./health-router.ts", import.meta.url)), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

  it("never gates the healthy verdict on the ping's void result", () => {
    expect(source).not.toContain('result ? "healthy"');
  });

  it("returns healthy unconditionally after the (retried) ping", () => {
    const fn = source.slice(source.indexOf("async function checkDatabase"), source.indexOf("/** 2. Cache"));
    expect(fn).toContain('status: "healthy"');
    expect(fn).toContain("await timedDbPing()");
    expect((fn.match(/await timedDbPing\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2); // original + retry
    expect(fn).toContain("throw secondErr");
  });
});

function snap(status: string, extra: Partial<HealthCheckSnapshot> = {}): HealthCheckSnapshot {
  return { status, latency_ms: 0, ...extra };
}

function fullChecks(overrides: Record<string, HealthCheckSnapshot> = {}): Record<string, HealthCheckSnapshot> {
  return {
    database: snap("healthy", { detail: "pool=active" }),
    cache: snap("healthy", { type: "memory" }),
    storage: snap("healthy"),
    email: snap("healthy"),
    ai: snap("healthy"),
    payments: snap("healthy"),
    telegram: snap("degraded", { detail: "worker=disabled" }),
    migrations: snap("healthy", { detail: "boot migrations applied" }),
    ...overrides,
  };
}

describe("isOverallHealthy — unified critical set (db + migrations)", () => {
  it("healthy when every check is healthy", () => {
    expect(isOverallHealthy(fullChecks())).toBe(true);
  });

  it("degraded side-checks never flip public health (the 503-windows cure)", () => {
    expect(isOverallHealthy(fullChecks({ email: snap("degraded"), storage: snap("degraded") }))).toBe(true);
    expect(isOverallHealthy(fullChecks({ telegram: snap("degraded") }))).toBe(true);
    expect(isOverallHealthy(fullChecks({ cache: snap("degraded", { error: "probe failed" }) }))).toBe(true);
  });

  it("a UNHEALTHY side-check alone must NOT mark the platform down (fresh/cached parity)", () => {
    // Regression: the cached path used `every(healthy||degraded)` so a single
    // unhealthy Resend/R2 snapshot produced public 503 while the fresh path
    // (db+migrations only) said healthy on the very same snapshot.
    expect(isOverallHealthy(fullChecks({ email: snap("unhealthy", { error: "Resend key invalid" }) }))).toBe(true);
    expect(isOverallHealthy(fullChecks({ storage: snap("unhealthy", { error: "R2 endpoint unreachable" }) }))).toBe(true);
  });

  it("unhealthy database always marks the platform down", () => {
    expect(isOverallHealthy(fullChecks({ database: snap("unhealthy", { error: "database unavailable" }) }))).toBe(false);
  });

  it("failed boot migrations always mark the platform down", () => {
    expect(isOverallHealthy(fullChecks({ migrations: snap("unhealthy", { error: "boot migrations failed" }) }))).toBe(false);
  });

  it("missing database entry is treated as down (fail-closed)", () => {
    const checks = fullChecks();
    delete checks.database;
    expect(isOverallHealthy(checks)).toBe(false);
  });

  it("missing migrations entry is treated as healthy (informational-only by contract)", () => {
    const checks = fullChecks();
    delete checks.migrations;
    expect(isOverallHealthy(checks)).toBe(true);
  });
});
