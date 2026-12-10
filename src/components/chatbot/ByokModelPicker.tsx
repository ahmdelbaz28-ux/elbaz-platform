/**
 * BYOK MODEL PICKER — the live model browser inside the chatbot key menu.
 *
 * Contract (owner requirement): once the user enters their provider + API key,
 * the arrow next to the model field MUST open the REAL list of models that
 * this key can reach, fetched live from the provider's `GET {baseUrl}/models`
 * — not a hard-coded example list — and it must follow the provider's own
 * catalog changes.
 *
 * Behaviour:
 *   • the text field ALWAYS accepts a manual model id (a provider without a
 *     /models endpoint must never block the user),
 *   • the chevron opens the catalog (fetched on demand, re-fetched when stale),
 *   • a search box filters the catalog (providers can return hundreds of ids),
 *   • the key never leaves the browser except to our own backend over the
 *     same TLS channel the "test connection" button already uses.
 */

import { AlertTriangle, ChevronDown, Loader2, RefreshCw, Search } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { filterModelIds, isFreshCatalog, isFreeModelId, sortModelsFreeFirst } from "@/lib/byok-model-list";

const API_BASE = globalThis.Capacitor?.isNativePlatform()
  ? (import.meta.env.VITE_API_URL || "https://ahmedelbaz.qzz.io")
  : "";

/** A catalog older than this is re-fetched the next time the dropdown opens. */
const CATALOG_TTL_MS = 5 * 60_000;

type Lang = "ar" | "en";
type CatalogStatus = "idle" | "loading" | "ready" | "error";

/** The catalog belongs to ONE (provider URL, API key) pair. */
interface CatalogState {
  context: string;
  models: string[];
  status: CatalogStatus;
  error: string;
  fetchedAt: number | null;
}

const EMPTY_CATALOG: CatalogState = { context: "", models: [], status: "idle", error: "", fetchedAt: null };

interface Props {
  readonly lang: Lang;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly hasSavedKey: boolean;
  readonly hintModels?: readonly string[];
  readonly inputClassName: string;
}

export default function ByokModelPicker({
  lang,
  value,
  onChange,
  baseUrl,
  apiKey,
  hasSavedKey,
  hintModels,
  inputClassName,
}: Props) {
  const t = useCallback((ar: string, en: string) => (lang === "ar" ? ar : en), [lang]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [catalog, setCatalog] = useState<CatalogState>(EMPTY_CATALOG);
  const abortRef = useRef<AbortController | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // A catalog fetched for another (provider, key) pair is meaningless. It is
  // DERIVED away here — no effect, no imperative clear — so the UI can never
  // show one provider's models next to another provider's URL.
  const context = `${baseUrl}|${apiKey}`;
  const isStale = catalog.context !== context;
  const status = isStale ? "idle" : catalog.status;
  const error = isStale ? "" : catalog.error;

  // FREE-FIRST BEFORE the row cap: sorting the FULL catalog then letting
  // filterModelIds cap the output guarantees the free ids are always inside
  // the visible window, even for providers whose alphabetical first 200 are
  // all paid (the cap cannot amputate the free lane anymore).
  const visible = useMemo(
    () => filterModelIds(sortModelsFreeFirst(isStale ? [] : catalog.models), query),
    [catalog.models, isStale, query],
  );

  const fetchCatalog = useCallback(async (force = false, via: "auto" | "user" = "user") => {
    const url = baseUrl.trim();
    const inlineKey = apiKey.trim().length >= 8 ? apiKey.trim() : "";
    if (!url) {
      setCatalog({ context, models: [], status: "error", error: t("أدخل عنوان المزود أولاً", "Enter the provider URL first"), fetchedAt: null });
      return;
    }
    if (!inlineKey && !hasSavedKey) {
      setCatalog({ context, models: [], status: "error", error: t("أدخل مفتاح API أولاً", "Enter your API key first"), fetchedAt: null });
      return;
    }
    if (!force && isFreshCatalog(isStale ? null : catalog.fetchedAt, Date.now(), CATALOG_TTL_MS)) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setCatalog((prev) => ({
      context,
      models: [],
      status: "loading",
      error: "",
      fetchedAt: prev.context === context ? prev.fetchedAt : null,
    }));
    try {
      const res = await fetch(`${API_BASE}/api/user-ai-provider/models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: url, ...(inlineKey ? { apiKey: inlineKey } : {}) }),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => null) as
        { success?: boolean; models?: string[]; error?: string } | null;
      if (controller.signal.aborted) return;
      if (!res.ok || !data?.success) {
        setCatalog({ context, models: [], status: "error", error: data?.error ?? t("تعذر جلب النماذج من المزود", "Couldn't fetch the provider's models"), fetchedAt: null });
        return;
      }
      setCatalog({ context, models: data.models ?? [], status: "ready", error: "", fetchedAt: Date.now() });
      setHighlight(0);
      // ✅ AUTO-OPEN — the models must APPEAR without an extra click. Only the
      // auto-triggered fetch opens the list (manual chevron/refresh clicks
      // never hijack the user's open/closed choice). Effectively once per
      // (provider, key) pair: the TTL guard suppresses re-fetches right after.
      if (via === "auto" && Array.isArray(data.models) && data.models.length > 0) setOpen(true);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setCatalog({ context, models: [], status: "error", error: t("تعذر الاتصال بالخادم", "Couldn't reach the server"), fetchedAt: null });
    }
  }, [apiKey, baseUrl, catalog.fetchedAt, context, hasSavedKey, isStale, t]);

  // Abort an in-flight catalog request when the panel unmounts.
  useEffect(() => () => abortRef.current?.abort(), []);

  // ✅ ROOT-CURE (owner requirement 2026-12-11, “محملش اتوماتيك كل الموديل”):
  // the catalog used to load ONLY when the chevron was clicked, so entering a
  // provider URL + key loaded NOTHING until an extra click nobody knew about.
  // Now the browser AUTO-FETCHES (debounced) as soon as the (URL, key) pair
  // becomes testable — typed key OR a saved key — and the successful fetch
  // AUTO-OPENS the list, so every available model appears with zero clicks.
  const canAutoLoad = baseUrl.trim().length > 0 && (apiKey.trim().length >= 8 || hasSavedKey);
  useEffect(() => {
    if (!canAutoLoad) return;
    const timer = setTimeout(() => { void fetchCatalog(false, "auto"); }, 450);
    return () => clearTimeout(timer);
  }, [canAutoLoad, fetchCatalog]);

  // Click outside closes the dropdown.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  function pick(model: string): void {
    onChange(model);
    setOpen(false);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "Escape") {
      setOpen(false);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        void fetchCatalog();
        return;
      }
      setHighlight((h) => Math.min(h + 1, Math.max(visible.length - 1, 0)));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
      return;
    }
    if (e.key === "Enter" && open && visible[highlight]) {
      e.preventDefault();
      pick(visible[highlight]);
    }
  }

  return (
    <div className="relative" ref={rootRef}>
      <div className="relative">
        <input
          id="byok-model"
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls="byok-model-listbox"
          aria-autocomplete="list"
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={hintModels?.[0] ?? "model-id"}
          className={`${inputClassName} pe-10`}
          dir="ltr"
          spellCheck={false}
        />
        <button
          type="button"
          data-testid="byok-model-toggle"
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) void fetchCatalog();
          }}
          aria-label={t("عرض النماذج المتاحة", "Show available models")}
          title={t("عرض النماذج المتاحة", "Show available models")}
          className="absolute end-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 transition-colors hover:text-cyan-300"
        >
          {status === "loading"
            ? <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
            : <ChevronDown className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`} />}
        </button>
      </div>

      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-lg border border-[#1e2d3d] bg-[#0d1520] shadow-2xl">
          <div className="flex items-center gap-2 border-b border-[#1e2d3d] p-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <input
              type="text"
              data-testid="byok-model-search"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setHighlight(0); }}
              placeholder={t("ابحث في النماذج...", "Search models...")}
              className="min-w-0 flex-1 bg-transparent text-[12px] text-slate-100 outline-none placeholder:text-slate-500"
              dir="ltr"
            />
            <button
              type="button"
              onClick={() => void fetchCatalog(true)}
              title={t("تحديث القائمة", "Refresh the list")}
              aria-label={t("تحديث القائمة", "Refresh the list")}
              className="rounded p-1 text-slate-500 transition-colors hover:text-cyan-300"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${status === "loading" ? "animate-spin" : ""}`} />
            </button>
          </div>

          <div
            id="byok-model-listbox"
            data-testid="byok-model-listbox"
            role="listbox"
            aria-label={t("نماذج المزود المتاحة", "Available provider models")}
            className="max-h-56 overflow-y-auto p-1"
          >
            {status === "loading" && (
              <p className="px-2 py-3 text-center text-[12px] text-slate-400">
                {t("جارٍ جلب النماذج من المزود...", "Fetching the provider's models...")}
              </p>
            )}
            {status === "error" && (
              <p className="flex items-start gap-1.5 px-2 py-3 text-[12px] text-amber-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{error}</span>
              </p>
            )}
            {status === "ready" && visible.length === 0 && (
              <p className="px-2 py-3 text-center text-[12px] text-slate-400">
                {t("لا توجد نماذج مطابقة — اكتب اسم النموذج يدوياً", "No matching models — type the model id manually")}
              </p>
            )}
            {visible.map((model, index) => (
              <button
                key={model}
                type="button"
                role="option"
                aria-selected={value === model}
                onClick={() => pick(model)}
                onMouseEnter={() => setHighlight(index)}
                className={
                  "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-start font-mono text-[12px] transition-colors " +
                  (index === highlight ? "bg-cyan-500/15 text-cyan-200" : "text-slate-300 hover:bg-cyan-500/10")
                }
                dir="ltr"
              >
                <span className="min-w-0 truncate">{model}</span>
                {isFreeModelId(model) && (
                  <span
                    className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300"
                    dir={lang === "ar" ? "rtl" : "ltr"}
                  >
                    {t("مجاني", "free")}
                  </span>
                )}
              </button>
            ))}
          </div>

          {status === "ready" && (
            <p className="border-t border-[#1e2d3d] px-2 py-1.5 text-[11px] text-slate-500">
              {t(`تم جلب ${catalog.models.length} نموذجاً من المزود — المجانية أولاً`, `Fetched ${catalog.models.length} models — free ones first`)}
            </p>
          )}

          {hintModels && hintModels.length > 0 && (
            <p className="border-t border-[#1e2d3d] px-2 py-1.5 text-[11px] text-slate-500">
              {t("أمثلة من المزود:", "Provider examples:")} <span dir="ltr">{hintModels.join(" · ")}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
