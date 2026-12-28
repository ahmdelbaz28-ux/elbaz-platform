/**
 * arRoutes.ts — client-side mirror of the server's /ar/ route table
 * (api/lib/seo-meta.ts → AR_SUPPORTED_PATHS).
 *
 * ✅ /ar/ ROUTES — PHASE 1 (owner brief 2026-12-28: server + hreflang):
 * The /ar-prefixed URLs are dedicated Arabic versions of the public pages.
 * The server serves them with <html lang="ar" dir="rtl" data-lang="ar">,
 * Arabic title/description, og:locale ar_EG and hreflang alternates; this
 * module lets the CLIENT agree with that contract:
 *   • useTranslation.readStoredLang boots the Arabic UI on /ar/* URLs so the
 *     post-JS DOM stays consistent with the raw HTML.
 *   • public/rtl-detect.js applies the same URL rule at first paint.
 *   • the Navbar language toggle moves between the en ↔ ar twins
 *     (useLanguageSwitch) instead of flipping language under a fixed URL.
 *
 * Scope discipline mirrors the server: only public, indexable, STATIC routes
 * have an Arabic twin in phase 1 — private areas and course/article detail
 * slugs do NOT (their /ar/ forms are real 404s and carry no hreflang).
 *
 ⚠ MUST stay in lockstep with AR_SUPPORTED_PATHS in api/lib/seo-meta.ts.
 */

export const AR_PATH_PREFIX = "/ar";

/** Public indexable routes that have a dedicated Arabic variant (phase 1). */
const AR_SUPPORTED_PATHS = new Set([
  "/",
  "/about",
  "/courses",
  "/articles",
  "/references",
  "/faq",
  "/verify",
  "/terms",
  "/privacy",
  "/refund",
]);

/** Does this browser path live in the /ar/ namespace? */
export function isArPathname(pathname: string): boolean {
  return pathname === AR_PATH_PREFIX || pathname.startsWith(`${AR_PATH_PREFIX}/`);
}

/** English counterpart of an /ar/ pathname: "/ar" → "/", "/ar/about" → "/about". */
export function enPathFromArPathname(pathname: string): string {
  if (pathname === AR_PATH_PREFIX) return "/";
  return pathname.slice(AR_PATH_PREFIX.length) || "/";
}

/** The /ar/ twin of an English route — null when the route has no AR variant. */
export function arPathnameFor(enPath: string): string | null {
  if (!AR_SUPPORTED_PATHS.has(enPath)) return null;
  return enPath === "/" ? AR_PATH_PREFIX : `${AR_PATH_PREFIX}${enPath}`;
}
