// @vitest-environment jsdom
/**
 * Coverage tests for src/hooks/useChatFabAnimation.ts — the attention-grabbing
 * shake + sparkle-burst effect for the chatbot FAB.
 *
 * Pins: the 5s initial shake → 25s period schedule, the reduced-motion opt-out,
 * the `enabled` kill switch, sparkle geometry/lifecycle (spawn → animate →
 * fade → remove → container GC) and the unmount cleanup.
 *
 * requestAnimationFrame is stubbed to run its callback synchronously so the
 * two-frame animation trigger is deterministic under fake timers.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatFabAnimation } from "./useChatFabAnimation";

const SPARKLE_COLORS = ["#06b6d4", "#22d3ee", "#67e8f9", "#a5f3fc", "#ffffff", "#fbbf24"];

/** jsdom serializes backgroundColor as rgb(...) — compare in the same space. */
function hexToRgbString(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}
const SPARKLE_RGB = SPARKLE_COLORS.map(hexToRgbString);

const matchMediaMock = vi.fn(() => ({ matches: false, media: "", addEventListener: vi.fn(), removeEventListener: vi.fn() }));
const rafMock = vi.fn((cb: FrameRequestCallback) => {
  cb(0);
  return 0;
});

function mountFab(opts?: Parameters<typeof useChatFabAnimation>[0]) {
  const utils = renderHook(() => useChatFabAnimation(opts));
  const fab = document.createElement("button");
  document.body.appendChild(fab);
  act(() => {
    utils.result.current.current = fab;
  });
  return { ...utils, fab };
}

function sparkleContainer(fab: HTMLButtonElement): HTMLElement | null {
  return fab.querySelector(".sparkle-container") as HTMLElement | null;
}

beforeEach(() => {
  vi.useFakeTimers();
  matchMediaMock.mockClear().mockImplementation(() => ({ matches: false, media: "", addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  rafMock.mockClear();
  vi.stubGlobal("matchMedia", matchMediaMock);
  vi.stubGlobal("requestAnimationFrame", rafMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("useChatFabAnimation — shake scheduling", () => {
  it("runs the first shake after the 5s settle delay", () => {
    const { result, fab } = mountFab();
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
    expect(result.current.current).toBe(fab);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(true);
  });

  it("removes the shake class 700ms after triggering", () => {
    const { fab } = mountFab();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
  });

  it("repeats the shake on the configured interval", () => {
    const { fab } = mountFab({ shakeIntervalMs: 1_000 });
    act(() => {
      vi.advanceTimersByTime(5_000); // initial shake
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(700); // class removed
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
    act(() => {
      vi.advanceTimersByTime(999); // interval tick → shakes again (stops 1ms before its 700ms removal)
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1); // the 700ms removal timer of the second shake
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
    expect(matchMediaMock).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
  });

  it("does nothing when disabled", () => {
    const { fab } = mountFab({ enabled: false });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
    expect(sparkleContainer(fab)).toBeNull();
    expect(matchMediaMock).not.toHaveBeenCalled();
  });

  it("skips the whole effect when the user prefers reduced motion", () => {
    matchMediaMock.mockImplementation(() => ({ matches: true, media: "", addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const { fab } = mountFab();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
    expect(sparkleContainer(fab)).toBeNull();
    expect(matchMediaMock).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
  });
});

describe("useChatFabAnimation — sparkle particles", () => {
  it("bursts the default 8 particles with staggered spawn into a dedicated container", () => {
    const { fab } = mountFab();
    act(() => {
      vi.advanceTimersByTime(5_000 + 60); // shake + first staggered spawn
    });
    const container = sparkleContainer(fab);
    expect(container).not.toBeNull();
    expect(container?.style.pointerEvents).toBe("none");
    expect(container?.style.overflow).toBe("visible");
    act(() => {
      vi.advanceTimersByTime(7 * 60); // remaining staggered spawns fired
    });
    expect(container?.children).toHaveLength(8);
  });

  it("gives every particle DOM-anchored geometry inside the expected ranges", () => {
    const { fab } = mountFab();
    act(() => {
      vi.advanceTimersByTime(5_000 + 8 * 60);
    });
    const container = sparkleContainer(fab);
    expect(container).not.toBeNull();
    for (const node of Array.from(container!.children)) {
      const el = node as HTMLElement;
      const size = Number.parseFloat(el.style.width);
      expect(size).toBeGreaterThanOrEqual(3);
      expect(size).toBeLessThanOrEqual(7);
      expect(el.style.position).toBe("absolute");
      expect(el.style.borderRadius).toBe("50%");
      expect(el.style.pointerEvents).toBe("none");
      expect(SPARKLE_RGB).toContain(el.style.backgroundColor);
      // the synchronous rAF stub already played the "fly out" frame
      expect(el.style.opacity).toBe("1");
      // jsdom normalizes "calc(-50% + -Npx)" into "calc(-50% - Npx)"
      expect(el.style.transform).toMatch(
        /translate\(calc\(-50% [+-] [\d.]+px\), calc\(-50% [+-] [\d.]+px\)\) scale\(\d*\.?\d+\) rotate\(\d+(\.\d+)?deg\)/,
      );
    }
    expect(rafMock).toHaveBeenCalled();
  });

  it("fades particles at half-lifetime and garbage-collects them (and the container) after the tail", () => {
    const { fab } = mountFab();
    act(() => {
      vi.advanceTimersByTime(5_000 + 8 * 60);
    });
    const container = sparkleContainer(fab)!;
    const firstSparkle = container.children[0] as HTMLElement;
    act(() => {
      vi.advanceTimersByTime(600); // SPARKLE_LIFETIME_MS × 0.5
    });
    expect(firstSparkle.style.opacity).toBe("0");
    expect(firstSparkle.style.transform).toContain("scale(0)");
    act(() => {
      vi.advanceTimersByTime(1_200); // fade-out → remove()
    });
    expect(container.children).toHaveLength(0);
    // the empty container is removed from the FAB
    expect(sparkleContainer(fab)).toBeNull();
  });

  it("honours a custom sparklesPerBurst", () => {
    const { fab } = mountFab({ sparklesPerBurst: 2 });
    act(() => {
      vi.advanceTimersByTime(5_000 + 2 * 60);
    });
    expect(sparkleContainer(fab)?.children).toHaveLength(2);
  });
});

describe("useChatFabAnimation — unmount cleanup", () => {
  it("removes the sparkle container and the shake class on unmount", () => {
    const { fab, unmount } = mountFab();
    act(() => {
      vi.advanceTimersByTime(5_000 + 60); // shake + first sparkle
    });
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(true);
    expect(sparkleContainer(fab)).not.toBeNull();
    unmount();
    expect(fab.classList.contains("chatbot-fab-shake")).toBe(false);
    expect(sparkleContainer(fab)).toBeNull();
  });
});
