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
