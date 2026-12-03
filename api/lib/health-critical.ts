/**
 * The ONE overall-health decision shared by the cached and the fresh /health
 * paths — extracted as a dependency-free pure module so unit tests can pin
 * the semantics without importing the DB-backed router.
 *
 * ✅ SEMANTIC UNIFICATION (health 503 windows root-cure, 2026-12-03): the
 * cached path used to flip public health to 503 when ANY side-check (email /
 * storage / telegram / …) was unhealthy, while the fresh path counted only
 * db + migrations as critical — so a 30s Resend blip or a transient R2
 * timeout contradicted the fresh path and produced recurring public 503
 * windows (UptimeRobot DOWN/UP flapping) while the app and /api/ready were
 * fine. Both paths now share this decision: the critical set is database +
 * boot migrations. Side-checks stay fully visible in the operator payload;
 * they just no longer redefine "the platform is down" on their own.
 */

export interface HealthCheckSnapshot {
  status: string;
  latency_ms: number;
  error?: string;
  type?: string;
  detail?: string;
}

export function isOverallHealthy(checks: Record<string, HealthCheckSnapshot>): boolean {
  const dbHealthy = checks.database?.status === "healthy";
  const migrationsHealthy = checks.migrations?.status !== "unhealthy";
  return dbHealthy && migrationsHealthy;
}
