// @vitest-environment jsdom
/**
 * Coverage tests for src/hooks/useTheme.ts — dark-first theme with
 * localStorage persistence, <html data-theme> application and the 300ms
 * transition class lifecycle.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTheme } from "./useTheme";

const STORAGE_KEY = "elbaz-theme";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.head.innerHTML = '<meta name="theme-color" content="#stale">';
  delete document.documentElement.dataset.theme;
  document.documentElement.className = "";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  document.head.innerHTML = "";
  delete document.documentElement.dataset.theme;
  document.documentElement.className = "";
});

describe("useTheme — initial state", () => {
  it("defaults to dark (dark-first design) and persists the choice", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
    // mobile browser chrome follows the dark header
    const meta = document.querySelector('meta[name="theme-color"]');
    expect(meta?.getAttribute("content")).toBe("#0a0e17");
  });

  it("honours an explicit light preference from storage", () => {
    localStorage.setItem(STORAGE_KEY, "light");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#f8fafc");
  });

  it("treats any stored value other than 'light' as dark", () => {
    localStorage.setItem(STORAGE_KEY, "banana");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("dark");
  });
});

describe("useTheme — transitions", () => {
  it("marks <html> with theme-transitioning and removes it after 300ms", () => {
    const { result } = renderHook(() => useTheme());
    expect(document.documentElement.classList.contains("theme-transitioning")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.documentElement.classList.contains("theme-transitioning")).toBe(false);
    expect(result.current.theme).toBe("dark");
  });

  it("toggleTheme flips dark→light, re-applies DOM state and persists", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current.toggleTheme();
    });
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#f8fafc");
    act(() => {
      result.current.toggleTheme();
    });
    expect(result.current.theme).toBe("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
  });

  it("setTheme applies an explicit theme without toggling", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current.setTheme("light");
    });
    expect(result.current.theme).toBe("light");
    act(() => {
      result.current.setTheme("dark");
    });
    expect(result.current.theme).toBe("dark");
  });
});

describe("useTheme — degraded environments", () => {
  it("never crashes when the theme-color meta tag is missing", () => {
    document.head.innerHTML = "";
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
