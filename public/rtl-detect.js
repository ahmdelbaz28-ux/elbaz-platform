/**
 * rtl-detect.js — Early language/direction bootstrap to prevent FOUC
 * (Flash of Unstyled Content).
 *
 * ✅ LANG/SEO UNIFICATION (owner directive 2026-12-28):
 * English is the site-wide DEFAULT in every layer. Arabic is applied ONLY
 * when the user has explicitly chosen it via the language toggle
 * (persisted in localStorage["language"] — the SAME key and the SAME
 * default that the React language store in src/hooks/useTranslation.ts
 * reads). There is intentionally NO navigator.language or
 * Accept-Language detection: the raw HTML served to crawlers and the
 * post-JS DOM must agree on one default (<html lang="en" dir="ltr"
 * data-lang="en">).
 *
 * `lang`, `dir` and `data-lang` on <html> always move together so no
 * attribute can contradict the others (the stale data-lang="ar" next to
 * lang="en" seen in the Googlebot Live Test is gone).
 *
 * This file MUST be loaded synchronously before React mounts.
 * It's excluded from Workbox precache in vite.config.ts.
 */
(function () {
  "use strict";

  try {
    // ✅ /ar/ ROUTES (phase 1, owner brief 2026-12-28): a /ar-prefixed URL IS
    // the Arabic version — the URL decides at first paint so this bootstrap
    // agrees with the raw HTML the server serves (lang=ar + Arabic meta) and
    // with useTranslation.readStoredLang after React mounts. Every other URL
    // keeps the explicit-choice-only contract: English default, Arabic only
    // from localStorage["language"] — no navigator.language detection.
    var pathname = window.location ? window.location.pathname : "";
    var isArRoute = pathname === "/ar" || pathname.indexOf("/ar/") === 0;

    // Explicit user choice only — English is the default.
    var lang = isArRoute
      ? "ar"
      : localStorage.getItem("language") === "ar"
        ? "ar"
        : "en";

    var html = document.documentElement;
    html.setAttribute("lang", lang);
    html.setAttribute("dir", lang === "ar" ? "rtl" : "ltr");
    html.setAttribute("data-lang", lang);
  } catch (err) {
    // localStorage might be blocked (private mode) — fall back to the
    // static default, identical to the raw-HTML attributes (an /ar/ URL
    // still boots Arabic even with storage blocked).
    var fallbackPathname = window.location ? window.location.pathname : "";
    var fallbackIsAr = fallbackPathname === "/ar" || fallbackPathname.indexOf("/ar/") === 0;
    var fallbackLang = fallbackIsAr ? "ar" : "en";
    document.documentElement.setAttribute("lang", fallbackLang);
    document.documentElement.setAttribute("dir", fallbackLang === "ar" ? "rtl" : "ltr");
    document.documentElement.setAttribute("data-lang", fallbackLang);
  }
})();
