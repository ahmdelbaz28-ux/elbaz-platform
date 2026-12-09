/**
 * SCREEN-CLASSIFICATION CACHE — pure, size-capped TTL cache for the
 * electrical screen gate.
 *
 * ✅ Review fix (2026-12-09, vision.classification-cache-unbounded): the old
 * cache lived inline in chatbot-vision.ts keyed on
 * `${sessionId}-${dataUrl.slice(0,50)}` where sessionId embedded `Date.now()`
 * — a fresh key per request, so the 10-minute TTL was unreachable dead code
 * AND the Map grew without bound across a busy screen-sharing day. Now:
 *   - keyed by sha256 of the frame content itself (same frame → hit),
 *   - 10-minute TTL,
 *   - hard size cap with expired-entry sweep, oldest-insert eviction.
 * PURE (only node:crypto + a Map) so it is unit-tested directly.
 */
import { createHash } from "node:crypto";
import type { ElectricalClassification } from "./electrical-gate.js";

export const CLASSIFICATION_CACHE_MAX = 500;
export const CLASSIFICATION_CACHE_TTL_MS = 10 * 60 * 1000;

const cache = new Map<string, { result: ElectricalClassification; expiresAt: number }>();

/** Stable content-addressed cache key for a frame (sha256, 32 hex chars). */
export function classificationCacheKey(dataUrl: string): string {
  return createHash("sha256").update(dataUrl).digest("hex").slice(0, 32);
}

/** Cached classification for a frame, or null when missing/expired. */
export function classificationCacheGet(key: string): ElectricalClassification | null {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.result;
  if (hit) cache.delete(key); // lazily drop expired entries on read
  return null;
}

/** Insert/refresh a classification, sweeping expired entries and evicting
 * oldest-inserted once the size cap is reached. */
export function classificationCacheSet(key: string, result: ElectricalClassification): void {
  cache.delete(key); // refresh moves the entry to the insertion tail
  if (cache.size >= CLASSIFICATION_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (v.expiresAt <= now) cache.delete(k);
    }
    while (cache.size >= CLASSIFICATION_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, { result, expiresAt: Date.now() + CLASSIFICATION_CACHE_TTL_MS });
}

/** Test/diagnostic hook — current live entry count. */
export function classificationCacheSize(): number {
  return cache.size;
}
