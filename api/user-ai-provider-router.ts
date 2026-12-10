/**
 * USER AI PROVIDER ROUTER — BYOK (bring-your-own-key) management for the
 * chatbot's key menu.
 *
 * Product contract (owner, 2026-11): the platform runs on owner-managed
 * models by default. A LOGGED-IN user may optionally register ONE custom
 * OpenAI-compatible provider (baseUrl + API key + model id); when enabled,
 * the chatbot tries their endpoint first and falls back to the platform
 * cascade on any failure (api/lib/chatbot-byok.ts).
 *
 * Endpoints (all require auth — anonymous users get 401):
 *   GET  /api/user-ai-provider        — masked config + provider catalog
 *   PUT  /api/user-ai-provider        — create/update (key write-only)
 *   DELETE /api/user-ai-provider      — remove the stored config
 *   POST /api/user-ai-provider/test   — connectivity test (saved or unsaved)
 *
 * SECURITY:
 *   - The API key is write-only: AES-256-GCM at rest (byok-crypto.ts), only
 *     a ••••last4 preview is ever returned, never logged, never echoed back.
 *   - baseUrl is user-writable → validated with zod AND the shared
 *     isPublicProviderUrl SSRF guard at save time; the chat lane re-checks
 *     fail-closed on every use.
 *   - Mutation endpoints are rate-limited per user (in-memory bucket, same
 *     pattern as the chatbot router's limiter).
 */

import { userAiProviders } from "@db/schema";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { resolveOptionalUser } from "./context.js";
import { isPublicProviderUrl, maskApiKey } from "./lib/ai-router.js";
import { decryptByokKey, encryptByokKey } from "./lib/byok-crypto.js";
import { getUserByokTarget, listByokModels } from "./lib/byok-model-catalog.js";
import { getUserByokConfig, isKnownUserProvider, testByokProvider, USER_PROVIDER_CATALOG } from "./lib/chatbot-byok.js";
import { logger } from "./lib/logger.js";
import { getDb } from "./queries/connection";

const userAiProviderRouter = new Hono();

// ── Per-user rate limit for config mutations + tests (in-memory, same
//    bounded-map pattern as chatbot-router.ts) ──
type ByokBucket = Map<number, { count: number; resetAt: number }>;
const byokMutations: ByokBucket = new Map();
const BYOK_MUTATION_LIMIT = 20; // saves + tests per 5 minutes — generous for a human menu
// Model-catalog reads get their OWN bucket: browsing the provider's catalog
// (the dropdown may refresh several times) must never exhaust the save/test
// budget — and the save/test budget must never throttle a read.
const byokDiscovery: ByokBucket = new Map();
const BYOK_DISCOVERY_LIMIT = 60; // catalog reads per 5 minutes
const BYOK_WINDOW_MS = 5 * 60_000;
const BYOK_MAP_MAX_SIZE = 10_000;

function checkBucket(map: ByokBucket, limit: number, userId: number): boolean {
  const now = Date.now();
  if (map.size >= BYOK_MAP_MAX_SIZE) {
    for (const [k, e] of map) if (now > e.resetAt) map.delete(k);
  }
  const entry = map.get(userId);
  if (!entry || now > entry.resetAt) {
    map.set(userId, { count: 1, resetAt: now + BYOK_WINDOW_MS });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

function checkByokRateLimit(userId: number): boolean {
  return checkBucket(byokMutations, BYOK_MUTATION_LIMIT, userId);
}

function checkByokDiscoveryRateLimit(userId: number): boolean {
  return checkBucket(byokDiscovery, BYOK_DISCOVERY_LIMIT, userId);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, e] of byokMutations) if (now > e.resetAt) byokMutations.delete(k);
  for (const [k, e] of byokDiscovery) if (now > e.resetAt) byokDiscovery.delete(k);
}, 5 * 60_000).unref();

/** ✅ Sonar S8786: replaces `replace(/\/+$/, "")` — the greedy quantifier plus
 *  end-anchor rescans every offset on non-matching tails (quadratic worst
 *  case). A backward scan is linear and exactly equivalent (JS `$` without
 *  the m flag matches only at the very end of the string). */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

// ── Validation ──
const baseUrlSchema = z.string().trim().min(1).max(255)
  .refine((v) => /^https:\/\//i.test(v), { message: "عنوان المزود يجب أن يبدأ بـ https://" })
  .refine((v) => isPublicProviderUrl(`${stripTrailingSlashes(v)}/chat/completions`), { message: "عنوان المزود غير مسموح — يجب أن يشير إلى نقطة نهاية عامة" });

const saveSchema = z.object({
  provider: z.string().trim().max(48).refine((v) => isKnownUserProvider(v), { message: "مزود غير معروف" }).default("custom"),
  baseUrl: baseUrlSchema,
  modelId: z.string().trim().min(1, "اسم النموذج مطلوب").max(190),
  /**
   * Omit / empty → keep the stored key on update; required for creates.
   * ✅ SECURITY HARDENING (isolation review 2026-11): the ≥8 length floor is
   * enforced SERVER-SIDE too (the panel checked it only client-side, so a
   * direct API caller could store a 1-char key). An empty/whitespace value
   * normalizes to undefined — identical to omission (write-only contract).
   */
  apiKey: z.string().trim().max(512)
    .transform((v) => (v.length === 0 ? undefined : v))
    .refine((v) => v === undefined || v.length >= 8, { message: "مفتاح API قصير جداً — 8 أحرف على الأقل" })
    .optional(),
  enabled: z.boolean().default(true),
});

const toggleSchema = z.object({
  enabled: z.boolean(),
});

const testInlineBodySchema = z.object({
  baseUrl: baseUrlSchema,
  modelId: z.string().trim().min(1).max(190),
  // ✅ ROOT-CURE (owner report 2026-12-11, “زرار التيست دايماً بيجيب إن
  // التوكن مش شغال”): the panel used to send NO body whenever the key field
  // was empty, so a re-test of NEWLY-TYPED baseUrl/modelId silently tested
  // the STALE saved config (live incident: a stale NVIDIA target answered
  // “Invalid JWT serialization” while the user was testing the bynara URL).
  // The key is now OPTIONAL in the inline body: typed baseUrl/modelId run
  // against the STORED key (write-only contract). A key typed inline always
  // wins (test-before-save is unchanged and still persists nothing).
  apiKey: z.string().trim().min(8, "مفتاح API قصير جداً — 8 أحرف على الأقل").max(512).optional(),
});

type ParsedTestBody =
  | { kind: "empty" }
  | { kind: "invalid"; error: string }
  | { kind: "inline"; baseUrl: string; modelId: string; apiKey: string }
  | { kind: "inlineSavedKey"; baseUrl: string; modelId: string };

/** Parse the POST /test body into one of four shapes (pure, unit-tested). */
function parseTestBody(raw: string): ParsedTestBody {
  if (raw.trim().length === 0) return { kind: "empty" };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { kind: "invalid", error: "جسم الطلب غير صالح" };
  }
  const parsed = testInlineBodySchema.safeParse(body);
  if (!parsed.success) {
    return { kind: "invalid", error: parsed.error.issues[0]?.message ?? "مدخلات غير صالحة" };
  }
  const baseUrl = stripTrailingSlashes(parsed.data.baseUrl);
  const { modelId, apiKey } = parsed.data;
  if (apiKey) return { kind: "inline", baseUrl, modelId, apiKey };
  return { kind: "inlineSavedKey", baseUrl, modelId };
}

function unauthorized(c: Context): Response {
  return c.json({ success: false, error: "سجّل الدخول أولاً لاستخدام إعدادات النموذج الخاص", code: "unauthorized" }, 401);
}

async function requireUser(c: Context): Promise<{ id: number } | null> {
  const user = await resolveOptionalUser(c.req.raw);
  return user ? { id: user.id } : null;
}

/** Row → client-safe shape (decrypts in-memory ONLY to build the last-4 mask). */
function toClientShape(row: typeof userAiProviders.$inferSelect): Record<string, unknown> {
  const plaintext = decryptByokKey(row.apiKeyEnc);
  return {
    configured: true,
    provider: row.provider,
    baseUrl: row.baseUrl,
    modelId: row.modelId,
    keyPreview: plaintext ? maskApiKey(plaintext) : null,
    enabled: row.enabled,
    lastTestOk: row.lastTestOk,
    lastTestError: row.lastTestError,
    lastTestedAt: row.lastTestedAt,
    updatedAt: row.updatedAt,
  };
}

// ═════════════════════════════════════════════════════════════════════════
// GET — masked config + catalog (no rate limit: read-only, cheap)
// ═════════════════════════════════════════════════════════════════════════
userAiProviderRouter.get("/", async (c) => {
  const user = await requireUser(c);
  if (!user) return unauthorized(c);
  try {
    const db = getDb();
    const [row] = await db.select().from(userAiProviders).where(eq(userAiProviders.userId, user.id)).limit(1);
    return c.json({
      success: true,
      config: row ? toClientShape(row) : null,
      catalog: USER_PROVIDER_CATALOG,
    });
  } catch (err) {
    logger.warn("[ByokRoute] get failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ success: false, error: "تعذر تحميل الإعدادات — أعد المحاولة" }, 500);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// PUT — create/update the stored config (full save)
// ═════════════════════════════════════════════════════════════════════════
userAiProviderRouter.put("/", async (c) => {
  const user = await requireUser(c);
  if (!user) return unauthorized(c);
  if (!checkByokRateLimit(user.id)) {
    return c.json({ success: false, error: "عدد كبير من المحاولات — انتظر قليلاً ثم أعد المحاولة", code: "rate_limited" }, 429);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "جسم الطلب غير صالح" }, 400);
  }
  const parsed = saveSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ success: false, error: parsed.error.issues[0]?.message ?? "مدخلات غير صالحة" }, 400);
  }
  const input = parsed.data;
  try {
    const db = getDb();
    const [existing] = await db.select().from(userAiProviders).where(eq(userAiProviders.userId, user.id)).limit(1);
    if (!input.apiKey && !existing) {
      return c.json({ success: false, error: "مفتاح API مطلوب عند إضافة نموذج جديد" }, 400);
    }
    // Write-only contract: an omitted key keeps the stored ciphertext; a
    // provided key re-encrypts. The plaintext never rests and never returns.
    const apiKeyEnc = input.apiKey
      ? encryptByokKey(input.apiKey)
      : existing?.apiKeyEnc ?? "";
    await db
      .insert(userAiProviders)
      .values({
        userId: user.id,
        provider: input.provider,
        baseUrl: stripTrailingSlashes(input.baseUrl),
        modelId: input.modelId,
        apiKeyEnc,
        enabled: input.enabled,
      })
      .onDuplicateKeyUpdate({
        set: {
          provider: input.provider,
          baseUrl: stripTrailingSlashes(input.baseUrl),
          modelId: input.modelId,
          ...(input.apiKey ? { apiKeyEnc } : {}),
          enabled: input.enabled,
        },
      });
    logger.info("[ByokRoute] config saved", { userId: user.id, provider: input.provider });
    const [row] = await db.select().from(userAiProviders).where(eq(userAiProviders.userId, user.id)).limit(1);
    return c.json({ success: true, config: row ? toClientShape(row) : null });
  } catch (err) {
    logger.warn("[ByokRoute] save failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ success: false, error: "تعذر حفظ الإعدادات — أعد المحاولة" }, 500);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// PATCH — toggle the kill switch without touching the stored key
// ═════════════════════════════════════════════════════════════════════════
userAiProviderRouter.patch("/", async (c) => {
  const user = await requireUser(c);
  if (!user) return unauthorized(c);
  if (!checkByokRateLimit(user.id)) {
    return c.json({ success: false, error: "عدد كبير من المحاولات — انتظر قليلاً ثم أعد المحاولة", code: "rate_limited" }, 429);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "جسم الطلب غير صالح" }, 400);
  }
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ success: false, error: "قيمة التفعيل غير صالحة" }, 400);
  }
  try {
    const db = getDb();
    const result = await db
      .update(userAiProviders)
      .set({ enabled: parsed.data.enabled })
      .where(eq(userAiProviders.userId, user.id));
    const affected = Array.isArray(result) ? (result[0]?.affectedRows ?? 0) : 0;
    if (!affected) {
      return c.json({ success: false, error: "لا يوجد إعداد محفوظ لتفعيله — أضف النموذج أولاً" }, 404);
    }
    const [row] = await db.select().from(userAiProviders).where(eq(userAiProviders.userId, user.id)).limit(1);
    return c.json({ success: true, config: row ? toClientShape(row) : null });
  } catch (err) {
    logger.warn("[ByokRoute] toggle failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ success: false, error: "تعذر تحديث الإعدادات — أعد المحاولة" }, 500);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// DELETE — remove the stored config entirely
// ═════════════════════════════════════════════════════════════════════════
userAiProviderRouter.delete("/", async (c) => {
  const user = await requireUser(c);
  if (!user) return unauthorized(c);
  if (!checkByokRateLimit(user.id)) {
    return c.json({ success: false, error: "عدد كبير من المحاولات — انتظر قليلاً ثم أعد المحاولة", code: "rate_limited" }, 429);
  }
  try {
    const db = getDb();
    await db.delete(userAiProviders).where(eq(userAiProviders.userId, user.id));
    logger.info("[ByokRoute] config deleted", { userId: user.id });
    return c.json({ success: true, config: null });
  } catch (err) {
    logger.warn("[ByokRoute] delete failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ success: false, error: "تعذر حذف الإعدادات — أعد المحاولة" }, 500);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// POST /test — connectivity test. Two modes:
//   • no body        → test the SAVED config (decrypts the stored key,
//                      records lastTest* on the row)
//   • inline config  → test BEFORE save (never persists anything)
// ═════════════════════════════════════════════════════════════════════════

type TestTarget = { baseUrl: string; apiKey: string; modelId: string };

type TestTargetResolution =
  | { ok: true; target: TestTarget; isSavedTest: boolean }
  | { ok: false; status: 400 | 404; error: string };

/** ✅ Sonar S3776: POST /test target resolution (extracted from the handler).
 *  Four modes, in priority order:
 *   • typed baseUrl+modelId+apiKey → full inline test (nothing persisted)
 *   • typed baseUrl+modelId only  → STORED key against the typed target
 *                                   (re-test without re-typing the key)
 *   • empty body                  → the whole SAVED config
 *   • anything unparseable        → 400 / no stored config → 404
 *  Responses are identical to the previous inline branches. */
async function resolveTestTarget(userId: number, raw: string): Promise<TestTargetResolution> {
  const parsed = parseTestBody(raw);
  if (parsed.kind === "invalid") {
    return { ok: false, status: 400, error: parsed.error };
  }
  if (parsed.kind === "empty") {
    const config = await getUserByokConfig(userId);
    if (!config) {
      return { ok: false, status: 404, error: "لا يوجد إعداد محفوظ لاختباره — أدخل النموذج والمفتاح أولاً" };
    }
    return { ok: true, target: { baseUrl: config.baseUrl, apiKey: config.apiKey, modelId: config.modelId }, isSavedTest: true };
  }
  if (parsed.kind === "inline") {
    return { ok: true, target: { baseUrl: parsed.baseUrl, apiKey: parsed.apiKey, modelId: parsed.modelId }, isSavedTest: false };
  }
  // inlineSavedKey — the stored key never leaves the server. getUserByokTarget
  // (not getUserByokConfig) so a DISABLED config stays testable: the kill
  // switch pauses routing, it must not brick the test button.
  const saved = await getUserByokTarget(userId);
  if (!saved) {
    return { ok: false, status: 404, error: "لا يوجد مفتاح محفوظ — أدخل مفتاح API أولاً لاختباره" };
  }
  return { ok: true, target: { baseUrl: parsed.baseUrl, apiKey: saved.apiKey, modelId: parsed.modelId }, isSavedTest: false };
}

userAiProviderRouter.post("/test", async (c) => {
  const user = await requireUser(c);
  if (!user) return unauthorized(c);
  if (!checkByokRateLimit(user.id)) {
    return c.json({ success: false, error: "عدد كبير من المحاولات — انتظر قليلاً ثم أعد المحاولة", code: "rate_limited" }, 429);
  }

  const raw = await c.req.text();
  const resolution = await resolveTestTarget(user.id, raw);
  if (!resolution.ok) {
    return c.json({ success: false, error: resolution.error }, resolution.status);
  }
  const { target, isSavedTest } = resolution;

  const result = await testByokProvider(target);
  if (isSavedTest) {
    try {
      const db = getDb();
      await db
        .update(userAiProviders)
        .set({
          lastTestOk: result.ok,
          lastTestError: result.ok ? null : (result.error ?? "فشل الاختبار").slice(0, 400),
          lastTestedAt: new Date(),
        })
        .where(eq(userAiProviders.userId, user.id));
    } catch (err) {
      logger.warn("[ByokRoute] test-state persist failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return c.json({ success: true, test: result });
});

// ═════════════════════════════════════════════════════════════════════════
// POST /models — LIVE model catalog for the user's own provider.
//
// The model field in the key menu MUST list the models the user's key can
// actually reach — not a hard-coded example list — and it must follow the
// provider's own catalog changes. Two modes:
//   • inline  { baseUrl, apiKey } → the key the user just typed
//   • saved   (no key in the body) → the STORED key, decrypted server-side
// The plaintext key never leaves the server and never appears in a response.
// ═════════════════════════════════════════════════════════════════════════
const discoverSchema = z.object({
  baseUrl: z.string().trim().max(255).optional(),
  apiKey: z.string().trim().min(8, "مفتاح API قصير جداً — 8 أحرف على الأقل").max(512).optional(),
}).refine((v) => !(v.apiKey && !v.baseUrl), { message: "عنوان المزود مطلوب مع المفتاح" });

userAiProviderRouter.post("/models", async (c) => {
  const user = await requireUser(c);
  if (!user) return unauthorized(c);
  if (!checkByokDiscoveryRateLimit(user.id)) {
    return c.json({ success: false, error: "عدد كبير من الطلبات — انتظر قليلاً ثم أعد المحاولة", code: "rate_limited" }, 429);
  }

  let body: unknown = {};
  try {
    const raw = await c.req.text();
    if (raw.trim().length > 0) body = JSON.parse(raw);
  } catch {
    return c.json({ success: false, error: "جسم الطلب غير صالح" }, 400);
  }
  const parsed = discoverSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ success: false, error: parsed.error.issues[0]?.message ?? "مدخلات غير صالحة" }, 400);
  }

  let baseUrl: string;
  let apiKey: string;
  if (parsed.data.apiKey) {
    // Inline mode — the key the user typed in the panel (never stored here).
    baseUrl = parsed.data.baseUrl ?? "";
    apiKey = parsed.data.apiKey;
  } else {
    // Saved mode — the stored key is decrypted in-process and never returned.
    const saved = await getUserByokTarget(user.id);
    if (!saved) {
      return c.json({ success: false, error: "لا يوجد مفتاح محفوظ — أدخل مفتاح API أولاً" }, 404);
    }
    baseUrl = parsed.data.baseUrl ?? saved.baseUrl;
    apiKey = saved.apiKey;
  }

  const urlCheck = baseUrlSchema.safeParse(baseUrl);
  if (!urlCheck.success) {
    return c.json({ success: false, error: urlCheck.error.issues[0]?.message ?? "عنوان المزود غير صالح" }, 400);
  }

  const result = await listByokModels({ baseUrl: stripTrailingSlashes(urlCheck.data), apiKey });
  if (!result.ok) {
    return c.json({ success: false, error: result.error ?? "تعذر جلب النماذج", models: [], latencyMs: result.latencyMs }, 502);
  }
  return c.json({ success: true, models: result.models, count: result.models.length, latencyMs: result.latencyMs });
});

export { userAiProviderRouter };
