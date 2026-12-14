// @vitest-environment jsdom
/**
 * Coverage tests for src/hooks/useInstallPrompt.ts — the React binding of the
 * PWA install-suggestion policy.
 *
 * Uses the REAL pwa-install policy module (storage keys, captured-prompt
 * registry) and only mocks the auth hook — this pins the full wiring:
 * auth settle gate → 5s dwell → visibility gates (installed/standalone/
 * dismissed) → native vs iOS flavor → prompt()/dismiss() side effects.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachInstallPromptCapture,
  clearCapturedInstallPrompt,
  getCapturedInstallPrompt,
  PWA_DISMISS_KEY,
  PWA_INSTALLED_KEY,
} from "@/lib/pwa-install";
import { useInstallPrompt } from "./useInstallPrompt";

const authState = { isAuthenticated: false, isLoading: true };

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

function stubMatchMedia(matches: boolean): void {
  const mq = {
    matches,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => mq),
    writable: true,
  });
}

function restoreNavigator(key: string): void {
  try {
    delete (window.navigator as unknown as Record<string, unknown>)[key];
  } catch {
    Object.defineProperty(window.navigator, key, { configurable: true, value: undefined });
  }
}

/** Make a dispatchable beforeinstallprompt-like event. */
function makePromptEvent(outcome: "accepted" | "dismissed"): Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
} {
  const evt = new Event("beforeinstallprompt") as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
  };
  Object.defineProperty(evt, "prompt", { value: vi.fn(async () => {}) });
  Object.defineProperty(evt, "userChoice", { value: Promise.resolve({ outcome }) });
  return evt;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  authState.isAuthenticated = false;
  authState.isLoading = true;
  stubMatchMedia(false);
  // reset BOTH layers of install-prompt state: the module-scoped captured
  // event and the window flag that makes attachInstallPromptCapture idempotent
  clearCapturedInstallPrompt();
  delete (window as { __elbazInstallPromptCapture?: unknown }).__elbazInstallPromptCapture;
  attachInstallPromptCapture(window);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  restoreNavigator("standalone");
  restoreNavigator("userAgent");
  delete (window as { matchMedia?: unknown }).matchMedia;
});

/** Render + settle auth + elapse the 5s dwell. */
function renderSettled(dwellMs = 5_000) {
  const utils = renderHook(() => useInstallPrompt());
  authState.isAuthenticated = true;
  authState.isLoading = false;
  utils.rerender();
  act(() => {
    vi.advanceTimersByTime(dwellMs);
  });
  return utils;
}

describe("useInstallPrompt — visibility gates", () => {
  it("stays hidden while auth is still loading, even with a prompt event waiting", () => {
    const { result } = renderHook(() => useInstallPrompt());
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.visible).toBe(false);
    expect(result.current.flavor).toBe("native");
  });

  it("shows the native banner after auth settles, the dwell elapses and a prompt event arrived", () => {
    const { result } = renderHook(() => useInstallPrompt());
    authState.isAuthenticated = true;
    authState.isLoading = false;
    act(() => {
      const evt = new Event("beforeinstallprompt");
      window.dispatchEvent(evt);
    });
    // rerender through the state update triggered by the listener
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current.flavor).toBe("native");
    expect(result.current.visible).toBe(true);
  });

  it("never shows without a native prompt event on non-iOS platforms", () => {
    const { result } = renderSettled();
    expect(result.current.visible).toBe(false);
  });

  it("stays hidden for the first 5 seconds after sign-in (dwell not elapsed)", () => {
    const { result } = renderHook(() => useInstallPrompt());
    authState.isAuthenticated = true;
    authState.isLoading = false;
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(result.current.visible).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.visible).toBe(true);
  });

  it("hides permanently once the appinstalled event fired", () => {
    const { result } = renderHook(() => useInstallPrompt());
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    authState.isAuthenticated = true;
    authState.isLoading = false;
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current.visible).toBe(false);
    expect(localStorage.getItem(PWA_INSTALLED_KEY)).toBe("1");
    expect(localStorage.getItem(PWA_DISMISS_KEY)).toBeNull();
  });

  it("hides when a previous session already recorded the install", () => {
    localStorage.setItem(PWA_INSTALLED_KEY, "1");
    const { result } = renderSettled();
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    expect(result.current.visible).toBe(false);
  });

  it("hides inside a standalone (installed-app) session", () => {
    stubMatchMedia(true); // display-mode: standalone
    const { result } = renderSettled();
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    expect(result.current.visible).toBe(false);
  });

  it("hides after dismiss() and persists the 14-day mute timestamp", () => {
    const { result } = renderSettled();
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    expect(result.current.visible).toBe(true);
    act(() => {
      result.current.dismiss();
    });
    expect(result.current.visible).toBe(false);
    expect(Number(localStorage.getItem(PWA_DISMISS_KEY))).toBeGreaterThan(0);
  });
});

describe("useInstallPrompt — iOS flavor", () => {
  it("shows the manual-steps banner without a prompt event on iOS Safari", () => {
    Object.defineProperty(window.navigator, "userAgent", { configurable: true, value: IPHONE_UA });
    const { result } = renderSettled();
    expect(result.current.flavor).toBe("ios");
    expect(result.current.visible).toBe(true);
  });

  it("keeps the native flavor (and the banner hidden) on desktop Safari", () => {
    const { result } = renderSettled();
    expect(result.current.flavor).toBe("native");
    expect(result.current.visible).toBe(false);
  });
});

describe("useInstallPrompt — promptInstall()", () => {
  it("returns 'unavailable' when no install prompt event exists", async () => {
    const { result } = renderSettled();
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe("unavailable");
  });

  it("fires the native prompt, records an acceptance and spends the event", async () => {
    const { result } = renderHook(() => useInstallPrompt());
    authState.isAuthenticated = true;
    authState.isLoading = false;
    const evt = makePromptEvent("accepted");
    act(() => {
      window.dispatchEvent(evt);
    });
    // adopt the captured event the same way a pre-mount capture would
    attachInstallPromptCapture(window);
    expect(getCapturedInstallPrompt()).not.toBeNull();
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(evt.prompt).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("accepted");
    expect(localStorage.getItem(PWA_INSTALLED_KEY)).toBe("1");
    expect(getCapturedInstallPrompt()).toBeNull();
    // the event is spent — a second call cannot re-prompt
    let second: string | undefined;
    await act(async () => {
      second = await result.current.promptInstall();
    });
    expect(second).toBe("unavailable");
    expect(evt.prompt).toHaveBeenCalledTimes(1);
  });

  it("returns 'dismissed' without writing the installed flag", async () => {
    const { result } = renderHook(() => useInstallPrompt());
    const evt = makePromptEvent("dismissed");
    act(() => {
      window.dispatchEvent(evt);
    });
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe("dismissed");
    expect(localStorage.getItem(PWA_INSTALLED_KEY)).toBeNull();
    expect(getCapturedInstallPrompt()).toBeNull();
  });
});

describe("useInstallPrompt — auth churn resets the dwell", () => {
  it("every fresh sign-in waits a new 5s dwell before re-showing", () => {
    const { result, rerender } = renderHook(() => useInstallPrompt());
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });

    authState.isAuthenticated = true;
    authState.isLoading = false;
    rerender();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current.visible).toBe(true);

    // sign out → banner must drop
    authState.isAuthenticated = false;
    rerender();
    act(() => {
      vi.advanceTimersByTime(0); // deferred dwell reset
    });
    expect(result.current.visible).toBe(false);

    // sign back in → the full dwell applies again
    authState.isAuthenticated = true;
    rerender();
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(result.current.visible).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.visible).toBe(true);
  });
});
