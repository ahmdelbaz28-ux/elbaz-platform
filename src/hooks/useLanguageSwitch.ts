/**
 * useLanguageSwitch.ts — the ONE language toggle handler used by every
 * language button in the Navbar (desktop band + mobile drawer).
 *
 * ✅ /ar/ ROUTES — PHASE 1 (owner brief 2026-12-28): switching language also
 * moves the URL across the /ar/ prefix when the current page has an Arabic
 * twin (/about ↔ /ar/about). This keeps the URL, the UI language and the
 * hreflang contract pointing at the same variant — toggling to English ON an
 * /ar/ URL no longer leaves an Arabic-canonical URL rendering English.
 *
 * Unchanged contract (owner directive 2026-12-28): Arabic is applied ONLY by
 * this explicit user action (persisted in localStorage["language"]) — there
 * is still NO navigator.language / Accept-Language detection anywhere.
 */

import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "@/hooks/useTranslation";
import { arPathnameFor, enPathFromArPathname, isArPathname } from "@/lib/arRoutes";

export function useLanguageSwitch(): () => void {
  const { lang, setLang } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();

  return useCallback(() => {
    const next = lang === "en" ? "ar" : "en";
    setLang(next);
    const path = location.pathname;
    if (next === "ar" && !isArPathname(path)) {
      const arHref = arPathnameFor(path);
      // react-router v7 navigate() returns a Promise: the switch is fire-and-
      // forget by design (void = explicitly ignored, Sonar S9383).
      if (arHref) void navigate(arHref);
    } else if (next === "en" && isArPathname(path)) {
      void navigate(enPathFromArPathname(path));
    }
  }, [lang, setLang, location.pathname, navigate]);
}
