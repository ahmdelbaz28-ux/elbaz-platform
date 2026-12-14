// @vitest-environment jsdom
/**
 * Coverage tests for src/hooks/useWatchTracker.ts — heartbeat-based watch
 * time tracking.
 *
 * Pins the full lifecycle contract: saved-position load + auto-resume seek,
 * play→interval heartbeat payloads, pause→final save, ended→markWatched (once
 * per lesson) + onLessonCompleted, hidden-tab pause+save, beforeunload beacon
 * (with the 120s cap) and the disabled / null-lesson no-op guarantees.
 *
 * tRPC is mocked at the provider boundary; the video element is a plain
 * EventTarget double so play/pause/ended/seeked events are dispatchable.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  heartbeatMutate: vi.fn(),
  markWatchedMutate: vi.fn(),
  heartbeatOpts: { current: null as null | { onError?: (err: { message: string }) => void } },
  markWatchedOpts: { current: null as null | { onSuccess?: () => void; onError?: (err: { message: string }) => void } },
  saved: { current: null as null | { lastPosition?: number; watchedSeconds?: number } },
  beacon: vi.fn(),
}));

vi.mock("@/providers/trpc", () => ({
  trpc: {
    course: {
      heartbeat: {
        useMutation: (opts: { onError?: (err: { message: string }) => void }) => {
          h.heartbeatOpts.current = opts;
          return { mutate: h.heartbeatMutate };
        },
      },
      markWatched: {
        useMutation: (opts: { onSuccess?: () => void; onError?: (err: { message: string }) => void }) => {
          h.markWatchedOpts.current = opts;
          return { mutate: h.markWatchedMutate };
        },
      },
      getSavedPosition: {
        useQuery: () => ({ data: h.saved.current }),
      },
    },
  },
}));

vi.mock("@/lib/watch-beacon", () => ({
  sendHeartbeatBeacon: h.beacon,
}));

import { useWatchTracker } from "./useWatchTracker";

type FakeVideo = EventTarget & { currentTime: number; paused: boolean; pause: () => void };

function makeVideo(): FakeVideo {
  const el = new EventTarget() as FakeVideo;
  el.currentTime = 0;
  el.paused = true;
  el.pause = vi.fn();
  return el;
}

interface RenderOptions {
  lessonId?: number | null;
  video?: FakeVideo;
  enabled?: boolean;
  heartbeatIntervalMs?: number;
  onLessonCompleted?: () => void;
}

function renderTracker({ lessonId = 5, video = makeVideo(), enabled = true, heartbeatIntervalMs = 60_000, onLessonCompleted }: RenderOptions = {}) {
  const videoRef = { current: video };
  const utils = renderHook(() =>
    useWatchTracker({ lessonId, videoRef, enabled, heartbeatIntervalMs, onLessonCompleted }),
  );
  return { ...utils, video, videoRef };
}

function fire(video: FakeVideo, type: string): void {
  act(() => {
    video.dispatchEvent(new Event(type));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  h.heartbeatMutate.mockClear();
  h.markWatchedMutate.mockClear();
  h.beacon.mockClear();
  h.heartbeatOpts.current = null;
  h.markWatchedOpts.current = null;
  h.saved.current = null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // jsdom reports visible tabs; individual tests override this
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (document as unknown as Record<string, unknown>).hidden;
});

describe("useWatchTracker — saved position", () => {
  it("loads the saved position and total watch time for the lesson", () => {
    h.saved.current = { lastPosition: 120, watchedSeconds: 45 };
    const { result } = renderTracker();
    expect(result.current.resumePosition).toBe(120);
    expect(result.current.savedWatchTime).toBe(45);
    expect(result.current.isTracking).toBe(false);
  });

  it("auto-resumes 3 seconds before the saved position once metadata loads", () => {
    h.saved.current = { lastPosition: 120, watchedSeconds: 45 };
    const { result, video } = renderTracker();
    expect(result.current.resumePosition).toBe(120);
    fire(video, "loadedmetadata");
    expect(video.currentTime).toBe(117);
  });

  it("does not auto-resume for tiny saved positions (≤5s)", () => {
    h.saved.current = { lastPosition: 4, watchedSeconds: 9 };
    const { result, video } = renderTracker();
    expect(result.current.resumePosition).toBe(4);
    fire(video, "loadedmetadata");
    expect(video.currentTime).toBe(0);
  });
});

describe("useWatchTracker — play/pause heartbeat cycle", () => {
  it("starts tracking on play and sends a heartbeat payload every interval", () => {
    const { result, video } = renderTracker();
    fire(video, "play");
    expect(result.current.isTracking).toBe(true);

    video.currentTime = 42;
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(h.heartbeatMutate).toHaveBeenCalledTimes(1);
    expect(h.heartbeatMutate).toHaveBeenCalledWith({
      lessonId: 5,
      watchedSeconds: 60,
      lastPosition: 42,
    });
  });

  it("pauses tracking on pause and saves the final position immediately", () => {
    const { result, video } = renderTracker();
    fire(video, "play");
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    video.currentTime = 77;
    fire(video, "pause");
    expect(result.current.isTracking).toBe(false);
    expect(h.heartbeatMutate).toHaveBeenCalledWith({
      lessonId: 5,
      watchedSeconds: 3,
      lastPosition: 77,
    });
  });

  it("does not send a heartbeat when nothing was watched and nothing moved", () => {
    const { video } = renderTracker();
    fire(video, "play");
    act(() => {
      vi.advanceTimersByTime(500); // <1s and position unchanged
    });
    fire(video, "pause");
    expect(h.heartbeatMutate).not.toHaveBeenCalled();
  });

  it("re-starts tracking after pause→play without duplicating timers", () => {
    const { result, video } = renderTracker();
    fire(video, "play");
    fire(video, "pause");
    fire(video, "play");
    expect(result.current.isTracking).toBe(true);
    video.currentTime = 10;
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    // exactly one interval is live — one heartbeat for this play session
    expect(h.heartbeatMutate).toHaveBeenCalledTimes(1);
    expect(h.heartbeatMutate).toHaveBeenCalledWith({ lessonId: 5, watchedSeconds: 60, lastPosition: 10 });
  });

  it("syncs the last position on seeked so the next save reports the new spot", () => {
    const { video } = renderTracker();
    fire(video, "play");
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    video.currentTime = 300;
    fire(video, "seeked");
    fire(video, "pause");
    expect(h.heartbeatMutate).toHaveBeenCalledWith({ lessonId: 5, watchedSeconds: 2, lastPosition: 300 });
  });
});

describe("useWatchTracker — completion", () => {
  it("marks the lesson watched exactly once when the video ends", () => {
    const { video } = renderTracker();
    fire(video, "ended");
    expect(h.markWatchedMutate).toHaveBeenCalledTimes(1);
    expect(h.markWatchedMutate).toHaveBeenCalledWith({ lessonId: 5 });
    fire(video, "ended");
    expect(h.markWatchedMutate).toHaveBeenCalledTimes(1); // guard against spam
  });

  it("stops tracking when the video ends", () => {
    const { result, video } = renderTracker();
    fire(video, "play");
    fire(video, "ended");
    expect(result.current.isTracking).toBe(false);
  });

  it("invokes onLessonCompleted when the markWatched mutation succeeds", () => {
    const onCompleted = vi.fn();
    renderTracker({ onLessonCompleted: onCompleted });
    expect(h.markWatchedOpts.current).not.toBeNull();
    act(() => {
      h.markWatchedOpts.current?.onSuccess?.();
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it("warns (but never throws) when the heartbeat mutation fails", () => {
    const warnSpy = vi.spyOn(console, "warn");
    renderTracker();
    expect(h.heartbeatOpts.current).not.toBeNull();
    act(() => {
      h.heartbeatOpts.current?.onError?.({ message: "network unreachable" });
    });
    expect(warnSpy).toHaveBeenCalledWith("[WatchTracker] Heartbeat failed:", "network unreachable");
  });

  it("warns (but never throws) when the markWatched mutation fails", () => {
    const warnSpy = vi.spyOn(console, "warn");
    renderTracker();
    act(() => {
      h.markWatchedOpts.current?.onError?.({ message: "upstream 500" });
    });
    expect(warnSpy).toHaveBeenCalledWith("[WatchTracker] markWatched failed:", "upstream 500");
  });
});

describe("useWatchTracker — page lifecycle", () => {
  it("pauses the video and saves progress when the tab is hidden mid-play", () => {
    const { video } = renderTracker();
    fire(video, "play");
    video.paused = false;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(h.heartbeatMutate).toHaveBeenCalledWith({ lessonId: 5, watchedSeconds: 5, lastPosition: 0 });
  });

  it("does not pause an already-paused video on tab hide", () => {
    const { video } = renderTracker();
    fire(video, "play"); // sets isPlayingRef, video.paused stays true
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(video.pause).not.toHaveBeenCalled();
    // position unchanged + <1s watched → no heartbeat either
    expect(h.heartbeatMutate).not.toHaveBeenCalled();
  });

  it("fires the beforeunload beacon capped at 120 watched seconds", () => {
    // long heartbeat interval → no intermediate heartbeat resets the tick clock,
    // so the full 130s since `play` is attributed to the unload save
    const { video } = renderTracker({ heartbeatIntervalMs: 600_000 });
    fire(video, "play");
    act(() => {
      vi.advanceTimersByTime(130_000);
    });
    video.currentTime = 50;
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(h.beacon).toHaveBeenCalledTimes(1);
    expect(h.beacon).toHaveBeenCalledWith({
      lessonId: 5,
      watchedSeconds: 120, // min(130, 120)
      lastPosition: 50,
    });
  });

  it("does not beacon when the video is not playing", () => {
    const { video } = renderTracker();
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    fire(video, "play");
    fire(video, "pause");
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(h.beacon).not.toHaveBeenCalled();
  });
});

describe("useWatchTracker — no-op guarantees", () => {
  it("never tracks or saves when disabled", () => {
    const { result, video } = renderTracker({ enabled: false });
    h.saved.current = { lastPosition: 100, watchedSeconds: 10 };
    fire(video, "play");
    expect(result.current.isTracking).toBe(false);
    fire(video, "pause");
    fire(video, "ended");
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    expect(h.heartbeatMutate).not.toHaveBeenCalled();
    expect(h.markWatchedMutate).not.toHaveBeenCalled();
    expect(h.beacon).not.toHaveBeenCalled();
  });

  it("never tracks when no lesson is selected", () => {
    const { result, video } = renderTracker({ lessonId: null });
    fire(video, "play");
    expect(result.current.isTracking).toBe(false);
    fire(video, "pause");
    expect(h.heartbeatMutate).not.toHaveBeenCalled();
  });
});
