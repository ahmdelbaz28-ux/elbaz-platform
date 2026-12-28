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
    // Explicit user choice only — English is the default.
    var lang = localStorage.getItem("language") === "ar" ? "ar" : "en";

    var html = document.documentElement;
    html.setAttribute("lang", lang);
    html.setAttribute("dir", lang === "ar" ? "rtl" : "ltr");
    html.setAttribute("data-lang", lang);
  } catch (err) {
    // localStorage might be blocked (private mode) — fall back to the
    // static default, identical to the raw-HTML attributes.
    document.documentElement.setAttribute("lang", "en");
    document.documentElement.setAttribute("dir", "ltr");
    document.documentElement.setAttribute("data-lang", "en");
  }
})();
