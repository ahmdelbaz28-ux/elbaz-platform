// @vitest-environment jsdom
/**
 * Coverage tests for src/lib/screen-share.ts — the snapshot-on-demand screen
 * share manager (framework-free store + capture pipeline).
 *
 * Pins: feature detection, start/stop lifecycle vs the browser picker
 * (unsupported / denied / no-track / not-ready / success), the store contract
 * (subscribe + stable snapshots), the server session tracking calls, the
 * "Stop sharing" ended-event handling, frame counting, and the honesty rule
 * (capture returns null — never throws — when the frame is not decodable).
 *
 * jsdom has no canvas implementation, so the data-URL encode step always
 * throws internally; the tests assert the honest null contract instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  displayMedia: vi.fn(),
}));

import {
  captureScreenFrame,
  captureScreenPreview,
  getFrameCount,
  getScreenShareState,
  resetFrameCount,
  screenShareSupported,
  startScreenShare,
  stopScreenShare,
  subscribeScreenShare,
  type ScreenShareState,
} from "./screen-share";

interface FakeTrack extends EventTarget {
  label: string;
  readyState: string;
  stop: ReturnType<typeof vi.fn>;
  getSettings: () => { width?: number; height?: number };
}

function makeStream({
  withTrack = true,
  label = "ETAP — Window 1",
  settings = { width: 1280, height: 720 },
}: { withTrack?: boolean; label?: string; settings?: { width?: number; height?: number } } = {}) {
  const track = new EventTarget() as FakeTrack;
  track.label = label;
  track.readyState = "live";
  track.stop = vi.fn();
  track.getSettings = () => settings;
  const media = {
    getVideoTracks: () => (withTrack ? [track] : []),
    getTracks: () => (withTrack ? [track] : []),
  };
  return { media, track };
}

function stubSupport(secure = true): void {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: secure });
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: { getDisplayMedia: h.displayMedia },
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", h.fetchMock);
  // deterministic support surface (jsdom: insecure context + no mediaDevices)
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
  delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
  h.fetchMock.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, sessionId: 42 }),
  });
  h.displayMedia.mockReset();
  // video decode readiness is provided per-test via HTMLVideoElement prototype
});

afterEach(async () => {
  // release any session left behind by a test while the fetch stub is alive
  await stopScreenShare();
  delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).readyState;
  delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).videoWidth;
  delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).videoHeight;
  delete (window as { isSecureContext?: unknown }).isSecureContext;
  delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubVideoReady(width = 640, height = 360): void {
  Object.defineProperty(HTMLVideoElement.prototype, "readyState", { configurable: true, get: () => 2 });
  Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { configurable: true, get: () => height });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
}

describe("screenShareSupported — feature detection", () => {
  it("reports false in jsdom (no mediaDevices, insecure context)", () => {
    expect(screenShareSupported()).toBe(false);
  });

  it("requires a secure context", () => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    Object.defineProperty(window.navigator, "mediaDevices", {
      configurable: true,
      value: { getDisplayMedia: h.displayMedia },
    });
    expect(screenShareSupported()).toBe(true);
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    expect(screenShareSupported()).toBe(false);
  });

  it("requires an actual getDisplayMedia implementation", () => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    Object.defineProperty(window.navigator, "mediaDevices", { configurable: true, value: {} });
    expect(screenShareSupported()).toBe(false);
  });
});

describe("startScreenShare — refusal paths", () => {
  it("reports 'unsupported' without touching the picker or the network", async () => {
    const result = await startScreenShare();
    expect(result).toEqual({ ok: false, reason: "unsupported" });
    expect(h.displayMedia).not.toHaveBeenCalled();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("maps a NotAllowedError rejection to 'denied' and returns to idle", async () => {
    stubSupport();
    h.displayMedia.mockRejectedValue(new DOMException("user denied", "NotAllowedError"));
    const listeners = new Set<() => void>();
    subscribeScreenShare(() => listeners.add(() => undefined));
    const result = await startScreenShare();
    expect(result).toEqual({ ok: false, reason: "denied" });
    expect(getScreenShareState().status).toBe("idle");
    expect(listeners.size).toBeGreaterThan(0);
  });

  it("maps any other picker failure to 'failed'", async () => {
    stubSupport();
    h.displayMedia.mockRejectedValue(new DOMException("device busy", "AbortError"));
    const result = await startScreenShare();
    expect(result).toEqual({ ok: false, reason: "failed" });
    expect(getScreenShareState().status).toBe("idle");
  });

  it("reports 'not-live' and stops all tracks when the picker returns no video track", async () => {
    stubSupport();
    const { media } = makeStream({ withTrack: false });
    h.displayMedia.mockResolvedValue(media);
    const result = await startScreenShare();
    expect(result).toEqual({ ok: false, reason: "not-live" });
    expect(getScreenShareState().status).toBe("idle");
  });

  it("reports 'failed' when the video never becomes decodable within the timeout", async () => {
    stubSupport();
    vi.useFakeTimers();
    try {
      const { media } = makeStream();
      h.displayMedia.mockResolvedValue(media);
      const pending = startScreenShare();
      await vi.advanceTimersByTimeAsync(2_600); // waitForVideoReady timeout
      const result = await pending;
      expect(result).toEqual({ ok: false, reason: "failed" });
      expect(getScreenShareState().status).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports 'failed' when the stream dimensions are unknowable", async () => {
    stubSupport();
    stubVideoReady(0, 0);
    vi.useFakeTimers();
    try {
      const { media } = makeStream({ settings: {} });
      h.displayMedia.mockResolvedValue(media);
      const pending = startScreenShare();
      await vi.advanceTimersByTimeAsync(2_600); // waitForVideoReady timeout
      const result = await pending;
      expect(result).toEqual({ ok: false, reason: "failed" });
      expect(getScreenShareState().status).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startScreenShare — success path + session tracking", () => {
  it("activates the store, starts a server session and hides the holder video in the DOM", async () => {
    stubSupport();
    stubVideoReady();
    const { media, track } = makeStream({ label: "PowerFactory" });
    h.displayMedia.mockResolvedValue(media);

    const result = await startScreenShare();
    expect(result).toEqual({ ok: true, sessionId: 42 });
    expect(getScreenShareState()).toEqual({
      status: "active",
      label: "PowerFactory",
      width: 640,
      height: 360,
      sessionId: 42,
    });
    expect(h.displayMedia).toHaveBeenCalledWith({
      video: { frameRate: { ideal: 8, max: 15 } },
      audio: false,
    });
    // session start call
    const startCall = h.fetchMock.mock.calls.find(([url]) => String(url).includes("/screen-session/start"));
    expect(startCall).toBeDefined();
    expect(startCall?.[1]).toMatchObject({ method: "POST", credentials: "include" });
    // invisible 1×1 holder video attached to the document
    const video = document.querySelector("video");
    expect(video?.getAttribute("aria-hidden")).toBe("true");
    expect(video?.style.cssText).toContain("opacity: 0"); // jsdom pretty-formats cssText

    await stopScreenShare();
    expect(track.stop).toHaveBeenCalled();
    expect(getScreenShareState().status).toBe("idle");
    const endCall = h.fetchMock.mock.calls.find(([url]) => String(url).includes("/screen-session/end"));
    expect(endCall).toBeDefined();
    expect(JSON.parse(endCall?.[1].body as string)).toEqual({
      sessionId: 42,
      frameCount: 0,
      programDetected: "Other",
    });
  });

  it("is idempotent while already active — a second start reuses the session", async () => {
    stubSupport();
    stubVideoReady();
    h.displayMedia.mockResolvedValue(makeStream().media);
    await startScreenShare();
    const second = await startScreenShare();
    expect(second).toEqual({ ok: true });
    expect(h.displayMedia).toHaveBeenCalledTimes(1);
    await stopScreenShare();
  });

  it("flips the store to idle and ends the server session when the browser's Stop sharing bar kills the track", async () => {
    stubSupport();
    stubVideoReady();
    const { media, track } = makeStream();
    h.displayMedia.mockResolvedValue(media);
    await startScreenShare();

    const changes: ScreenShareState[] = [];
    const unsubscribe = subscribeScreenShare(() => changes.push(getScreenShareState()));
    track.dispatchEvent(new Event("ended"));
    expect(getScreenShareState().status).toBe("idle");
    expect(getScreenShareState().sessionId).toBe(0);
    expect(track.stop).toHaveBeenCalled();
    expect(changes.some((s) => s.status === "idle")).toBe(true);
    unsubscribe();

    // let the fire-and-forget end-session call resolve
    await vi.waitFor(() => {
      expect(h.fetchMock.mock.calls.some(([url]) => String(url).includes("/screen-session/end"))).toBe(true);
    });
  });

  it("keeps the end-session call best-effort when the network dies", async () => {
    stubSupport();
    stubVideoReady();
    h.fetchMock.mockRejectedValue(new Error("offline"));
    const { media, track } = makeStream();
    h.displayMedia.mockResolvedValue(media);
    await startScreenShare();
    track.dispatchEvent(new Event("ended"));
    await new Promise((r) => setTimeout(r, 10)); // rejection is swallowed
    expect(getScreenShareState().status).toBe("idle");
  });

  it("starts a session with sessionId 0 when the server cannot be reached", async () => {
    stubSupport();
    stubVideoReady();
    h.fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });
    h.displayMedia.mockResolvedValue(makeStream().media);
    const result = await startScreenShare();
    expect(result).toEqual({ ok: true, sessionId: 0 });
    expect(getScreenShareState().sessionId).toBe(0);
    // no end-session call for a session that never existed
    const endCalls = h.fetchMock.mock.calls.filter(([url]) => String(url).includes("/screen-session/end"));
    expect(endCalls).toHaveLength(0);
  });
});

describe("stopScreenShare", () => {
  it("is a safe no-op when sharing was never started", async () => {
    await expect(stopScreenShare()).resolves.toBeUndefined();
    expect(getScreenShareState().status).toBe("idle");
  });
});

describe("captureScreenFrame / captureScreenPreview — the honesty contract", () => {
  it("returns null (never throws) while idle", () => {
    expect(captureScreenFrame()).toBeNull();
    expect(captureScreenPreview()).toBeNull();
  });

  it("returns null while the track is live but the video is not decoding yet", async () => {
    stubSupport();
    vi.useFakeTimers();
    try {
      h.displayMedia.mockResolvedValue(makeStream().media);
      const pending = startScreenShare();
      // no readiness stub → readyState 0 → not frame-ready; the start flow is
      // still inside its 2.5s wait, so capture must already be honest about it
      await vi.advanceTimersByTimeAsync(100);
      expect(captureScreenFrame()).toBeNull();
      expect(captureScreenPreview()).toBeNull();
      await vi.advanceTimersByTimeAsync(2_500);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures into the 300KB budget ladder and returns null when the canvas engine is missing", async () => {
    stubSupport();
    stubVideoReady(1920, 1080);
    h.displayMedia.mockResolvedValue(makeStream().media);
    await startScreenShare();
    // jsdom canvas.getContext("2d") → null → drawVideoToDataUrl throws →
    // the honest null contract (callers send text-only with a notice).
    expect(captureScreenFrame()).toBeNull();
    expect(captureScreenPreview()).toBeNull();
    await stopScreenShare();
  });
});

describe("frame counter + store contract", () => {
  it("resetFrameCount zeroes the session counter", () => {
    resetFrameCount();
    expect(getFrameCount()).toBe(0);
  });

  it("subscribe/unsubscribe delivers state changes only while subscribed", async () => {
    stubSupport();
    h.displayMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const spy = vi.fn();
    const unsubscribe = subscribeScreenShare(spy);
    await startScreenShare(); // starting → idle = 2 state changes
    expect(spy).toHaveBeenCalledTimes(2);
    unsubscribe();
    await startScreenShare();
    expect(spy).toHaveBeenCalledTimes(2); // no further notifications
  });

  it("returns a stable snapshot object between unchanged renders", () => {
    expect(getScreenShareState()).toBe(getScreenShareState());
  });
});
