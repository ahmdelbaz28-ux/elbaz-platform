/**
 * BYOK MODEL LIST — pure helpers for the chatbot key menu's model browser.
 *
 * The browser shows the LIVE catalog returned by the user's provider, so the
 * list can be long (hundreds of ids). These helpers keep the rendering
 * bounded and the filter predictable — and they are unit-tested directly
 * (no DOM required).
 */

/** Maximum rows rendered at once — keeps the dropdown light on mobile. */
export const MAX_VISIBLE_MODELS = 200;

/** Case-insensitive substring filter, bounded to MAX_VISIBLE_MODELS rows. */
export function filterModelIds(models: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models.slice(0, MAX_VISIBLE_MODELS);
  const out: string[] = [];
  for (const model of models) {
    if (model.toLowerCase().includes(needle)) {
      out.push(model);
      if (out.length >= MAX_VISIBLE_MODELS) break;
    }
  }
  return out;
}

/** True when a catalog fetched at `fetchedAt` is still inside its TTL. */
export function isFreshCatalog(fetchedAt: number | null, now: number, ttlMs: number): boolean {
  if (fetchedAt === null) return false;
  return now - fetchedAt < ttlMs;
}

/**
 * FREE-FIRST MODEL LIST (owner requirement 2026-12-11): a key with an empty
 * credit balance can only run the provider's free lane, so the browser must
 * surface those ids FIRST — a user who picks from the top can no longer
 * burn a "Test connection" click on a credit-gated model (the 402 wall that
 * read as "التوكن مش شغال").
 *
 * Detection is the provider-agnostic suffix rule the platform router also
 * uses: OpenRouter's ":free" and routers that name their lane "-free"
 * (live: bynara → glm-5.3-flash-free). Within each group the original order
 * (server-side alphabetical) is kept — sort is stable.
 */
export function isFreeModelId(modelId: string): boolean {
  return /(:free|[-_]free)$/i.test(modelId.trim());
}

/** Stable free-first reorder (non-mutating). */
export function sortModelsFreeFirst(models: string[]): string[] {
  const free: string[] = [];
  const rest: string[] = [];
  for (const model of models) {
    (isFreeModelId(model) ? free : rest).push(model);
  }
  return [...free, ...rest];
}
