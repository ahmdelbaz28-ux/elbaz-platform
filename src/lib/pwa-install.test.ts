/**
 * Unit tests for the PWA install-suggestion policy (src/lib/pwa-install.ts).
 *
 * Contract under test:
 *   - installed/standalone sessions NEVER see the banner;
 *   - "not now" mutes it for exactly REASK_AFTER_DAYS, then it returns;
 *   - actual install clears the dismissal and silences the banner forever;
 *   - iOS UAs (incl. iPadOS desktop-mode) are classified for the manual flow;
 *   - corrupted storage values fail open to "show".
 */
import { describe, expect, it } from "vitest";
import {
  attachInstallPromptCapture,
  clearCapturedInstallPrompt,
  getCapturedInstallPrompt,
  isIosUserAgent,
  markDismissed,
  markInstalled,
  PWA_DISMISS_KEY,
  PWA_INSTALLED_KEY,
  readInstallDecision,
  REASK_AFTER_DAYS,
  reAskDelayMs,
  shouldSuggestInstall,
} from "./pwa-install";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_760_000_000_000; // arbitrary fixed epoch

/** In-memory storage stub mirroring the localStorage surface the module uses. */
function memStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

const NEVER = { dismissedAt: 0, installed: false };

describe("isIosUserAgent", () => {
  it("detects iPhone / iPod / iPad", () => {
    expect(isIosUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1", true)).toBe(true);
    expect(isIosUserAgent("Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15", true)).toBe(true);
  });

  it("detects iPadOS 13+ desktop-mode (Macintosh + touch)", () => {
    expect(isIosUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15", true)).toBe(true);
  });

  it("does not flag desktop Macs without touch", () => {
    expect(isIosUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15", false)).toBe(false);
    expect(isIosUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0", true)).toBe(false);
  });
});

describe("reAskDelayMs", () => {
  it("is 0 when never dismissed", () => {
    expect(reAskDelayMs(0, NOW)).toBe(0);
    expect(reAskDelayMs(Number.NaN, NOW)).toBe(0);
  });

  it("counts down the 14-day mute window", () => {
    const dismissed = NOW - 1 * DAY; // dismissed 1 day ago → 13 days of mute left
    expect(reAskDelayMs(dismissed, NOW)).toBe((REASK_AFTER_DAYS - 1) * DAY);
    expect(reAskDelayMs(dismissed, NOW + 12 * DAY)).toBe(DAY); // 13 days elapsed → 1 left
  });

  it("expires to 0 after REASK_AFTER_DAYS", () => {
    const dismissed = NOW - (REASK_AFTER_DAYS + 1) * DAY;
    expect(reAskDelayMs(dismissed, NOW)).toBe(0);
  });

  it("a future timestamp mutes until it passes (clock-skew tolerant)", () => {
    expect(reAskDelayMs(NOW + DAY, NOW)).toBe((REASK_AFTER_DAYS + 1) * DAY);
    expect(reAskDelayMs(NOW + DAY, NOW + (REASK_AFTER_DAYS + 2) * DAY)).toBe(0);
  });
});

describe("readInstallDecision / markInstalled / markDismissed", () => {
  it("fails open to never-dismissed on unreadable storage", () => {
    const throwing = { getItem(): string | null { throw new Error("blocked"); }, setItem() {}, removeItem() {} };
    expect(readInstallDecision(throwing)).toEqual(NEVER);
  });

  it("parses persisted state", () => {
    const s = memStorage({ [PWA_DISMISS_KEY]: String(NOW), [PWA_INSTALLED_KEY]: "1" });
    expect(readInstallDecision(s)).toEqual({ dismissedAt: NOW, installed: true });
  });

  it("treats corrupt values as never", () => {
    const s = memStorage({ [PWA_DISMISS_KEY]: "not-a-number", [PWA_INSTALLED_KEY]: "yes" });
    expect(readInstallDecision(s)).toEqual(NEVER);
  });

  it("markInstalled sets the flag and clears any dismissal", () => {
    const s = memStorage({ [PWA_DISMISS_KEY]: String(NOW) });
    markInstalled(s);
    expect(readInstallDecision(s)).toEqual({ dismissedAt: 0, installed: true });
  });

  it("markDismissed persists the timestamp", () => {
    const s = memStorage();
    markDismissed(s, NOW);
    expect(readInstallDecision(s)).toEqual({ dismissedAt: NOW, installed: false });
  });
});

describe("shouldSuggestInstall", () => {
  it("shows for a signed-in browser user with a fresh decision", () => {
    expect(shouldSuggestInstall(NEVER, false, false, NOW)).toBe(true);
  });

  it("hides once installed flag is set — even outside standalone", () => {
    expect(shouldSuggestInstall({ ...NEVER, installed: true }, false, false, NOW)).toBe(false);
  });

  it("hides in standalone sessions (both detectors)", () => {
    expect(shouldSuggestInstall(NEVER, true, false, NOW)).toBe(false);
    expect(shouldSuggestInstall(NEVER, false, true, NOW)).toBe(false);
  });

  it("hides inside the 14-day mute window, returns after it", () => {
    const decision = { dismissedAt: NOW - 5 * DAY, installed: false };
    expect(shouldSuggestInstall(decision, false, false, NOW)).toBe(false);
    const expired = { dismissedAt: NOW - (REASK_AFTER_DAYS + 1) * DAY, installed: false };
    expect(shouldSuggestInstall(expired, false, false, NOW)).toBe(true);
  });
});

describe("install prompt early capture", () => {
  it("captures beforeinstallprompt dispatched pre-mount and suppresses it", () => {
    const target = new EventTarget();
    attachInstallPromptCapture(target);
    // beforeinstallprompt is dispatched cancelable in real browsers — mirror that.
    const e = new Event("beforeinstallprompt", { cancelable: true });
    target.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(getCapturedInstallPrompt()).toBe(e);
    clearCapturedInstallPrompt();
    expect(getCapturedInstallPrompt()).toBeNull();
  });

  it("is idempotent — a second attach never double-captures", () => {
    const target = new EventTarget();
    attachInstallPromptCapture(target);
    attachInstallPromptCapture(target);
    const e = new Event("beforeinstallprompt");
    target.dispatchEvent(e);
    expect(getCapturedInstallPrompt()).toBe(e);
    clearCapturedInstallPrompt();
  });

  it("clears the capture when the app is actually installed", () => {
    const target = new EventTarget();
    attachInstallPromptCapture(target);
    target.dispatchEvent(new Event("beforeinstallprompt"));
    expect(getCapturedInstallPrompt()).not.toBeNull();
    target.dispatchEvent(new Event("appinstalled"));
    expect(getCapturedInstallPrompt()).toBeNull();
  });

  it("is a no-op on a target without an EventTarget surface", () => {
    expect(() => attachInstallPromptCapture({} as unknown as EventTarget)).not.toThrow();
    expect(getCapturedInstallPrompt()).toBeNull();
  });
});
