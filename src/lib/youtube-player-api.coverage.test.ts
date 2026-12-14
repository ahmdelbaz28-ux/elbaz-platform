// @vitest-environment jsdom
/**
 * Coverage tests for src/lib/youtube-player-api.ts — the IFrame API loader
 * singleton.
 *
 * The module keeps module-scope singleton state (loaderPromise), so every
 * test re-imports it after vi.resetModules() to get a fresh loader.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const API_SRC = "https://www.youtube.com/iframe_api";

interface FakeNamespace {
  Player: () => void;
  PlayerState: Record<string, number>;
}

function fakeNamespace(): FakeNamespace {
  return {
    Player: function PlayerCtor() {},
    PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
  };
}

async function freshModule() {
  return await import("./youtube-player-api");
}

beforeEach(() => {
  vi.resetModules();
  delete window.YT;
  delete window.onYouTubeIframeAPIReady;
  document.head.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  delete window.YT;
  delete window.onYouTubeIframeAPIReady;
  document.head.innerHTML = "";
});

describe("YT_STATE — stable public contract", () => {
  it("pins the player-state codes the heartbeat/completion logic depends on", async () => {
    const mod = await freshModule();
    expect(mod.YT_STATE).toEqual({ ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3 });
  });
});

describe("loadYouTubeIframeApi — happy paths", () => {
  it("resolves immediately when window.YT.Player is already present", async () => {
    const ns = fakeNamespace();
    window.YT = ns;
    const mod = await freshModule();
    await expect(mod.loadYouTubeIframeApi()).resolves.toBe(ns);
    // no script injection needed
    expect(document.querySelector(`script[src="${API_SRC}"]`)).toBeNull();
  });

  it("injects the API script once, installs the ready callback and settles with window.YT", async () => {
    const previous = vi.fn();
    window.onYouTubeIframeAPIReady = previous;
    const mod = await freshModule();

    const promise = mod.loadYouTubeIframeApi();
    // singleton: a second caller joins the SAME promise
    expect(mod.loadYouTubeIframeApi()).toBe(promise);

    const script = document.querySelector(`script[src="${API_SRC}"]`);
    expect(script).not.toBeNull();
    expect(script?.getAttribute("async")).toBe("");
    // a second load call must not inject a duplicate script tag
    expect(document.querySelectorAll(`script[src="${API_SRC}"]`)).toHaveLength(1);

    const ns = fakeNamespace();
    window.YT = ns;
    window.onYouTubeIframeAPIReady?.();
    await expect(promise).resolves.toBe(ns);
    // a stale consumer callback is preserved and invoked exactly once
    expect(previous).toHaveBeenCalledTimes(1);
  });
});

describe("loadYouTubeIframeApi — failure paths (never hang, never cache the failure)", () => {
  it("rejects after the timeout and a retry starts a fresh load", async () => {
    vi.useFakeTimers();
    const mod = await freshModule();
    const first = mod.loadYouTubeIframeApi(1_000);
    const rejected = expect(first).rejects.toThrow("YouTube IFrame API load timed out");
    await vi.advanceTimersByTimeAsync(1_001);
    await rejected;

    // the rejection was NOT cached — a retry re-installs the ready callback
    const retry = mod.loadYouTubeIframeApi(1_000);
    expect(retry).not.toBe(first);
    const ns = fakeNamespace();
    window.YT = ns;
    window.onYouTubeIframeAPIReady?.();
    await expect(retry).resolves.toBe(ns);
  });

  it("rejects when the script element fires an error event", async () => {
    const mod = await freshModule();
    const promise = mod.loadYouTubeIframeApi(5_000);
    const script = document.querySelector(`script[src="${API_SRC}"]`);
    expect(script).not.toBeNull();
    script?.dispatchEvent(new Event("error"));
    await expect(promise).rejects.toThrow("YouTube IFrame API script failed to load");
  });

  it("rejects when onYouTubeIframeAPIReady fires while window.YT is still undefined", async () => {
    const mod = await freshModule();
    const promise = mod.loadYouTubeIframeApi(5_000);
    window.onYouTubeIframeAPIReady?.();
    await expect(promise).rejects.toThrow("YouTube IFrame API failed to initialize");
    // loader state was reset — the script tag stays so a retry won't re-add it
    expect(document.querySelectorAll(`script[src="${API_SRC}"]`)).toHaveLength(1);
  });
});
