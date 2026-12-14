// @vitest-environment jsdom
/**
 * Coverage tests for src/hooks/useFabScrollVisibility.ts — the YouTube-style
 * hide-while-scrolling behavior for the FABs, including the soft-keyboard
 * detection via the visual viewport and the "never hide an open UI" flag.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFabScrollVisibility } from "./useFabScrollVisibility";

/** Scroll driver — jsdom's scrollY is a read-only getter; shadow it. */
function setScrollY(y: number): void {
  Object.defineProperty(window, "scrollY", { configurable: true, value: y });
}

/** Visual-viewport stand-in: a real EventTarget with a mutable height. */
const visualViewport = new EventTarget() as EventTarget & { height: number };

beforeEach(() => {
  vi.useFakeTimers();
  visualViewport.height = 800;
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: visualViewport,
  });
  setScrollY(0);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as { scrollY?: unknown }).scrollY;
  delete (window as { visualViewport?: unknown }).visualViewport;
});

function scroll(): void {
  act(() => {
    window.dispatchEvent(new Event("scroll"));
  });
}

function viewportResize(): void {
  act(() => {
    visualViewport.dispatchEvent(new Event("resize"));
  });
}

describe("useFabScrollVisibility — scroll direction", () => {
  it("starts visible", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    expect(result.current).toBe(false);
  });

  it("hides while scrolling DOWN beyond the near-top zone", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    setScrollY(500);
    scroll();
    expect(result.current).toBe(true);
  });

  it("reveals again when scrolling UP", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    setScrollY(500);
    scroll();
    expect(result.current).toBe(true);
    setScrollY(320);
    scroll();
    expect(result.current).toBe(false);
  });

  it("stays visible near the top of the page even on downward scrolls", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    setScrollY(60); // ≤ 120px show-near-top zone
    scroll();
    expect(result.current).toBe(false);
  });

  it("ignores sub-jitter movement but the stop-debounce still reveals", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    setScrollY(500);
    scroll(); // hidden
    setScrollY(502); // +2px ≤ jitter threshold → direction unchanged
    scroll();
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(result.current).toBe(false); // scrolling stopped → reveal
  });

  it("reveals 220ms after scrolling stops", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    setScrollY(600);
    scroll();
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(result.current).toBe(false);
  });

  it("each scroll event postpones the stop-reveal (no flicker mid-scroll)", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    setScrollY(600);
    scroll();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    setScrollY(700);
    scroll();
    act(() => {
      vi.advanceTimersByTime(100); // only 100ms since the LAST event
    });
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(150); // ≥220ms of quiet now
    });
    expect(result.current).toBe(false);
  });
});

describe("useFabScrollVisibility — soft-keyboard (visual viewport)", () => {
  it("hides the FABs when the viewport shrinks below 75% of its rest height", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    visualViewport.height = 500; // 500 < 800×0.75
    viewportResize();
    expect(result.current).toBe(true);
  });

  it("keeps FABs hidden for page scrolling while the keyboard is open", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    visualViewport.height = 400;
    viewportResize();
    expect(result.current).toBe(true);
    setScrollY(900);
    scroll();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current).toBe(true); // keyboard guard beats scroll reveal
  });

  it("reveals after the debounce once the keyboard closes", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    visualViewport.height = 400;
    viewportResize();
    visualViewport.height = 800;
    viewportResize();
    expect(result.current).toBe(true); // reveal scheduled, not instant
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(result.current).toBe(false);
  });

  it("ignores viewport changes above the keyboard threshold", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    visualViewport.height = 700; // 700 > 800×0.75 → just rotation noise
    viewportResize();
    expect(result.current).toBe(false);
  });

  it("tracks the largest viewport height as the new rest height (rotation)", () => {
    const { result } = renderHook(() => useFabScrollVisibility());
    visualViewport.height = 900; // grow → new rest height
    viewportResize();
    expect(result.current).toBe(false);
    visualViewport.height = 800; // 800 > 900×0.75=675 → still not a keyboard
    viewportResize();
    expect(result.current).toBe(false);
    visualViewport.height = 600; // 600 < 900×0.75 → keyboard open
    viewportResize();
    expect(result.current).toBe(true);
  });
});

describe("useFabScrollVisibility — disabled (open chat window must never hide)", () => {
  it("stays visible through scrolls and keyboard changes when disabled", () => {
    const { result } = renderHook(() => useFabScrollVisibility(true));
    setScrollY(800);
    scroll();
    expect(result.current).toBe(false);
    visualViewport.height = 300;
    viewportResize();
    expect(result.current).toBe(false);
  });
});
