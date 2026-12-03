/**
 * PWA install-suggestion state model — pure, framework-free, testable.
 * ═══════════════════════════════════════════════════════════════════════════
 * Owner request (2026-12): after ANY user signs in, suggest installing the
 * platform as an app on their phone/computer — faster access + notifications
 * that actually arrive. This module owns the decision policy:
 *
 *   - never inside an installed (standalone) session;
 *   - never again for 14 days after "not now" (a suggestion, not a nag);
 *   - cleared once the app is actually installed;
 *   - two flavors: native (Chrome/Edge/Samsung prompt via beforeinstallprompt)
 *     and manual (iOS Safari: Share → Add to Home Screen).
 *
 * All storage access is defensive (private-mode Safari throws) — the whole
 * module fails open rather than crashing the app.
 */

export const PWA_DISMISS_KEY = "elbaz.pwa.installDismissedAt";
export const PWA_INSTALLED_KEY = "elbaz.pwa.installed";

/** After "not now", stay quiet for this many days. */
export const REASK_AFTER_DAYS = 14;
const REASK_AFTER_MS = REASK_AFTER_DAYS * 24 * 60 * 60 * 1000;

/**
 * iOS Safari (incl. iPadOS 13+ desktop-mode UAs) has no beforeinstallprompt —
 * those users need the manual "Share → Add to Home Screen" steps instead.
 * `touchCapable` is injected by the caller ("ontouchend" in document) so the
 * function stays pure and node-testable.
 */
export function isIosUserAgent(userAgent: string, touchCapable: boolean): boolean {
  const iOSPhone = /iP(hone|od|ad)/.test(userAgent);
  const iPadOsDesktopMode = /Macintosh/.test(userAgent) && touchCapable;
  return iOSPhone || iPadOsDesktopMode;
}

/** Currently running as an installed app (Android/desktop + iOS standalone). */
export function isRunningStandalone(displayModeStandalone: boolean, legacyIosStandalone: boolean): boolean {
  return displayModeStandalone || legacyIosStandalone;
}

/** Milliseconds left until a dismissal expires (0 = expired/never dismissed). */
export function reAskDelayMs(dismissedAt: number, now: number): number {
  if (!Number.isFinite(dismissedAt) || dismissedAt <= 0) return 0;
  return Math.max(0, dismissedAt + REASK_AFTER_MS - now);
}

interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function safeGet(storage: SimpleStorage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(storage: SimpleStorage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // private mode / storage disabled — the policy just won't persist.
  }
}

function safeRemove(storage: SimpleStorage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}

/** Parsed persisted install-suggestion state. */
export interface InstallDecision {
  /** Epoch ms of the last "not now", or 0 when never dismissed. */
  dismissedAt: number;
  /** True once the user actually installed (banner never returns). */
  installed: boolean;
}

export function readInstallDecision(storage: SimpleStorage): InstallDecision {
  const dismissedAt = Number.parseInt(safeGet(storage, PWA_DISMISS_KEY) ?? "0", 10) || 0;
  const installed = safeGet(storage, PWA_INSTALLED_KEY) === "1";
  return { dismissedAt, installed };
}

export function markDismissed(storage: SimpleStorage, now: number): void {
  safeSet(storage, PWA_DISMISS_KEY, String(now));
}

export function markInstalled(storage: SimpleStorage): void {
  safeSet(storage, PWA_INSTALLED_KEY, "1");
  safeRemove(storage, PWA_DISMISS_KEY);
}

export function clearInstallDecision(storage: SimpleStorage): void {
  safeRemove(storage, PWA_DISMISS_KEY);
  safeRemove(storage, PWA_INSTALLED_KEY);
}

/**
 * The full show/hide policy in one total function (the unit-test seam).
 *
 * @param decision   persisted state (dismissal + installed flag)
 * @param standalone matchMedia("(display-mode: standalone)").matches
 * @param legacyIos  navigator.standalone (iOS installed-app flag)
 * @param now        epoch ms
 */
export function shouldSuggestInstall(
  decision: InstallDecision,
  standalone: boolean,
  legacyIos: boolean,
  now: number,
): boolean {
  if (decision.installed) return false;
  if (isRunningStandalone(standalone, legacyIos)) return false;
  if (reAskDelayMs(decision.dismissedAt, now) > 0) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Early install-prompt capture (2026-12).
//
// RACE FIXED: Chrome may dispatch `beforeinstallprompt` while the entry
// stylesheet is still loading — the SPA mounts AFTER `waitForEntryStylesheet()`
// (see main.tsx), so on fast/warm loads the event could fire BEFORE the banner
// hook's own listener existed. A session that hit that race never saw the
// install offer at all. main.tsx now attaches this capture as the FIRST boot
// step; the hook adopts whatever was captured via its lazy useState
// initializer. Module-scoped storage, idempotent, safe on non-browser targets.
// ─────────────────────────────────────────────────────────────────────────────

/** Shape of the deferred browser-install event the suggestion banner needs. */
export type DeferredInstallPrompt = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let capturedInstallPrompt: DeferredInstallPrompt | null = null;

/**
 * Idempotently attach the earliest-possible `beforeinstallprompt` /
 * `appinstalled` listeners. No-op on targets without an EventTarget surface
 * (node tests, exotic runtimes). Called once from main.tsx at boot.
 */
export function attachInstallPromptCapture(
  target: EventTarget = globalThis as unknown as EventTarget,
): void {
  if (typeof target.addEventListener !== "function") return;
  const holder = target as EventTarget & { __elbazInstallPromptCapture?: boolean };
  if (holder.__elbazInstallPromptCapture) return;
  holder.__elbazInstallPromptCapture = true;
  target.addEventListener("beforeinstallprompt", (e: Event) => {
    // Suppress the browser's own mini-infobar — our banner is the single offer.
    e.preventDefault();
    capturedInstallPrompt = e as DeferredInstallPrompt;
  });
  target.addEventListener("appinstalled", () => {
    capturedInstallPrompt = null;
  });
}

/** The event captured pre-mount, if any (read by the hook's lazy state init). */
export function getCapturedInstallPrompt(): DeferredInstallPrompt | null {
  return capturedInstallPrompt;
}

/** Drop the captured reference once adopted/spent so a stale event is never reused. */
export function clearCapturedInstallPrompt(): void {
  capturedInstallPrompt = null;
}
