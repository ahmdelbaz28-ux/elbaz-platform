/**
 * Server-side reader for the "approvalGate" siteSettings section.
 * ══════════════════════════════════════════════════════════════════════════
 * OWNER SWITCH (2026-12-01): the admin dashboard can toggle the whole
 * approval gate. When `enabled` is true (the DEFAULT — the owner contract of
 * 2026-11-24 "لا يدخل أحد للمنصة بدون موافقتي") every self-service
 * registration lands `pending` and needs an explicit admin approval.
 * When the owner switches it OFF, registration approves itself immediately
 * and already-pending accounts are allowed through — WITHOUT releasing the
 * accounts the owner explicitly REJECTED (a rejection is a permanent owner
 * decision, never overridden by the switch).
 *
 * Reading goes through the settings cache (identical to
 * settings-cache reader pattern) and FAILS CLOSED: on any read error the gate
 * stays ON — approval-required is never silently disabled.
 *
 * Callers MUST call `evictAllUserAuthCache()` (context.ts) right after
 * flipping the setting, so cached sessions re-evaluate on the next request.
 */

import { siteSettings } from "@db/schema";
import { eq } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { CACHE_TTL, cacheKeys, getCache } from "./cache";
import { logger } from "./logger.js";

export const APPROVAL_GATE_SECTION = "approvalGate";

export interface ApprovalGateConfig {
  /** true (default) = registrations need admin approval. false = direct entry. */
  enabled: boolean;
}

export async function getApprovalGateConfig(): Promise<ApprovalGateConfig> {
  try {
    const cache = getCache();
    const cacheKey = cacheKeys.settingsSection(APPROVAL_GATE_SECTION);
    let raw = await cache.get<Record<string, string>>(cacheKey);
    if (!raw) {
      const db = getDb();
      const rows = await db
        .select()
        .from(siteSettings)
        .where(eq(siteSettings.section, APPROVAL_GATE_SECTION));
      raw = {};
      for (const row of rows) raw[row.key] = row.value;
      await cache.set(cacheKey, raw, CACHE_TTL.SETTINGS_SECTION);
    }
    // Default ON — the owner contract. Only the literal "false" turns it off.
    return { enabled: raw.enabled !== "false" };
  } catch (err) {
    logger.warn("[ApprovalGate] config read failed — failing closed (gate ON)", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { enabled: true };
  }
}
