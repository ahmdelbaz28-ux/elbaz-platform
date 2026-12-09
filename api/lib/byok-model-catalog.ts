/**
 * BYOK MODEL CATALOG — LIVE `GET {baseUrl}/models` for the user's OWN key.
 *
 * Why this module exists (owner requirement): the chatbot key menu used to
 * offer a STATIC example list (`USER_PROVIDER_CATALOG.exampleModels`) — it
 * could never show what the user's key can actually reach, and it never
 * updated when a provider rotated its catalog. The model browser MUST read
 * the provider's live /models endpoint with the user's key.
 *
 * SECURITY (identical contract to every other BYOK lane):
 *   - SSRF guard re-checked fail-closed on the exact /models URL.
 *   - The request goes through the DNS-pinned dispatcher (a rebinding
 *     hostname cannot aim this key-bearing request at an internal target).
 *   - No redirect is followed (a 30x would carry the key past the guard).
 *   - The plaintext key lives in memory for this one request only: never
 *     logged, never persisted here, never returned to any client.
 *   - The response is bounded (ids capped + truncated) so a verbose or
 *     hostile provider cannot blow up the panel.
 *
 * READ-ONLY by design: it never writes to the platform's provider/model
 * tables — a user's key can never mutate the platform's AI registry.
 */

import { userAiProviders } from "@db/schema";
import { eq } from "drizzle-orm";
import { getDb } from "../queries/connection.js";
import { headerTimeoutSignal } from "./abort-utils.js";
import { isPublicProviderUrl } from "./ai-router.js";
import { decryptByokKey } from "./byok-crypto.js";
import { logger } from "./logger.js";
import { pinnedPublicFetch } from "./public-url-dispatcher.js";

/** Hard caps — a provider may not return an unbounded catalog. */
const MAX_DISCOVERED_MODELS = 500;
const MAX_MODEL_ID_LENGTH = 190;

export interface ByokModelCatalogResult {
  ok: boolean;
  models: string[];
  latencyMs: number;
  error?: string;
}

export interface ByokTarget {
  baseUrl: string;
  apiKey: string;
  modelId: string;
}

/** `.replace(/\/+$/, "")` without the super-linear regex (Sonar S8786). */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/**
 * Normalize the many /models payload shapes into a flat, deduped, sorted list
 * of model ids. PURE (no network, no DB) so it is unit-tested directly.
 *
 * Shapes handled: OpenAI (`{data:[{id}]}`), Gemini-native (`{models:[{name}]}`),
 * wrapped (`{body:[...]}`), and bare string arrays.
 */
export function normalizeModelIds(payload: unknown): string[] {
  if (payload === null || typeof payload !== "object") return [];
  let list: unknown[] = [];
  if (Array.isArray(payload)) {
    list = payload;
  } else {
    const obj = payload as { data?: unknown; models?: unknown; body?: unknown };
    if (Array.isArray(obj.data)) list = obj.data;
    else if (Array.isArray(obj.models)) list = obj.models;
    else if (Array.isArray(obj.body)) list = obj.body;
  }
  const ids: string[] = [];
  for (const item of list) {
    let id: string | null = null;
    if (typeof item === "string") {
      id = item;
    } else if (item && typeof item === "object") {
      const rec = item as { id?: unknown; name?: unknown; model?: unknown };
      const candidate = rec.id ?? rec.name ?? rec.model;
      if (typeof candidate === "string") id = candidate;
    }
    if (!id) continue;
    const trimmed = id.trim();
    if (!trimmed) continue;
    ids.push(trimmed.slice(0, MAX_MODEL_ID_LENGTH));
  }
  // Gemini-style native catalogs prefix EVERY id with "models/", while the
  // OpenAI-compatible layer expects the bare id ("gemini-2.0-flash"). The
  // prefix is stripped PROVIDER-WIDE (all-or-nothing) so a mixed list can
  // never end up half-prefixed / half-bare.
  const allPrefixed = ids.length > 0 && ids.every((id) => id.startsWith("models/"));
  const cleaned = allPrefixed ? ids.map((id) => id.slice("models/".length)) : ids;
  const unique = Array.from(new Set(cleaned.filter((id) => id.length > 0)));
  unique.sort((a, b) => a.localeCompare(b));
  return unique.slice(0, MAX_DISCOVERED_MODELS);
}

/** Localized verdict for a rejected /models request (per-status, not generic). */
function byokModelsFailureMessage(status: number): string {
  if (status === 401 || status === 403) return "المفتاح غير صالح أو غير مصرح به (401/403)";
  if (status === 404) return "هذا المزود لا يدعم جلب النماذج تلقائياً (404) — اكتب اسم النموذج يدوياً";
  if (status === 429) return "تجاوز حد الاستخدام لدى المزود (429)";
  return `المزود رفض طلب قائمة النماذج (HTTP ${status})`;
}

/**
 * Fetch the LIVE model catalog of the user's provider with the user's key.
 */
export async function listByokModels(params: {
  baseUrl: string;
  apiKey: string;
  abortSignal?: AbortSignal;
}): Promise<ByokModelCatalogResult> {
  const startedAt = Date.now();
  const baseUrl = stripTrailingSlashes(params.baseUrl);
  const url = `${baseUrl}/models`;
  if (!isPublicProviderUrl(url)) {
    return { ok: false, models: [], latencyMs: 0, error: "عنوان المزود غير مسموح (يجب أن يكون نقطة نهاية عامة https)" };
  }
  const headerTimeout = headerTimeoutSignal(params.abortSignal, 15_000);
  try {
    const response = await pinnedPublicFetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        "Content-Type": "application/json",
      },
      signal: headerTimeout.signal,
      // Same redirect contract as the chat lanes (SSRF hardening).
      redirect: "error",
    });
    headerTimeout.done();
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const detail = await response.text().catch(() => "").then((t) => t.slice(0, 200));
      const friendly = byokModelsFailureMessage(response.status);
      return { ok: false, models: [], latencyMs, error: detail ? `${friendly} — ${detail}` : friendly };
    }

    const payload = await response.json().catch(() => null);
    const models = normalizeModelIds(payload);
    if (models.length === 0) {
      return { ok: false, models: [], latencyMs, error: "لم يُرجع المزود أي نماذج — يمكنك كتابة اسم النموذج يدوياً" };
    }
    logger.info("[Chatbot/Byok] live model catalog fetched", { count: models.length, latencyMs });
    return { ok: true, models, latencyMs };
  } catch {
    headerTimeout.done();
    if (params.abortSignal?.aborted) {
      return { ok: false, models: [], latencyMs: Date.now() - startedAt, error: "أُلغيت عملية جلب النماذج" };
    }
    return { ok: false, models: [], latencyMs: Date.now() - startedAt, error: "تعذر الوصول إلى المزود — تحقق من العنوان والاتصال" };
  }
}

/**
 * Load the user's stored provider target (baseUrl + decrypted key) REGARDLESS
 * of the enabled flag — the model browser must work even while the user's own
 * model is temporarily disabled. The plaintext key never leaves the server.
 */
export async function getUserByokTarget(userId: number): Promise<ByokTarget | null> {
  try {
    const db = getDb();
    const [row] = await db
      .select()
      .from(userAiProviders)
      .where(eq(userAiProviders.userId, userId))
      .limit(1);
    if (!row) return null;
    const apiKey = decryptByokKey(row.apiKeyEnc);
    if (!apiKey) return null;
    return { baseUrl: stripTrailingSlashes(row.baseUrl), apiKey, modelId: row.modelId };
  } catch (err) {
    logger.warn("[Chatbot/Byok] target load failed", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
