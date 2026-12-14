// @vitest-environment jsdom
/**
 * Coverage tests for src/lib/approval-chime.ts — the admin attention chime.
 *
 * Pins the Web-Audio bell-graph contract (5 voices × 3 partials, A-major
 * arpeggio frequencies, envelope ramp calls), the autoplay/resume defense,
 * the closed-context refusal, the never-throw guarantees, and the haptic +
 * device-notification side channels.
 *
 * NOTE on ordering: the module caches its AudioContext singleton, so the
 * "missing constructor" / "constructor throws" tests run BEFORE any
 * successful acquisition and the later tests manipulate the shared context.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  playApprovalChime,
  requestDeviceNotificationPermission,
  showDeviceNotification,
  vibrateApproval,
} from "./approval-chime";

interface RecordingOsc {
  type: string;
  frequency: { value: number };
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface SharedCtx {
  currentTime: number;
  state: "running" | "suspended" | "closed";
  resume: ReturnType<typeof vi.fn>;
  destination: Record<string, never>;
  createOscillator: ReturnType<typeof vi.fn>;
  createGain: ReturnType<typeof vi.fn>;
}

const sharedCtx: SharedCtx = {
  currentTime: 0.5,
  state: "running",
  resume: vi.fn(async () => {}),
  destination: {},
  createOscillator: vi.fn((): RecordingOsc => ({
    type: "",
    frequency: { value: 0 },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  })),
  createGain: vi.fn(() => ({
    gain: {
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    },
    connect: vi.fn(),
  })),
};

// Must be a function expression (not an arrow): the module does `new AC()`,
// and arrow functions are not constructible.
const AudioContextCtor = vi.fn(function AudioContextMock() {
  return sharedCtx;
});

beforeEach(() => {
  vi.stubGlobal("AudioContext", AudioContextCtor);
  sharedCtx.currentTime = 0.5;
  sharedCtx.state = "running";
  sharedCtx.createOscillator.mockClear();
  sharedCtx.createGain.mockClear();
  sharedCtx.resume.mockClear();
  AudioContextCtor.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playApprovalChime — acquisition failures", () => {
  it("returns false when the environment has no AudioContext at all", () => {
    vi.stubGlobal("AudioContext", undefined);
    expect(playApprovalChime()).toBe(false);
  });

  it("returns false when the AudioContext constructor throws (no audio hw)", () => {
    vi.stubGlobal("AudioContext", function AudioContextBroken() {
      throw new Error("audio hardware unavailable");
    });
    expect(playApprovalChime()).toBe(false);
  });
});

describe("playApprovalChime — the signature triple-bell graph", () => {
  it("plays 5 bell voices × 3 partials and reports success", () => {
    expect(playApprovalChime()).toBe(true);
    // 5 voices (A4 warmth, A5, C♯6, E6, A6 sparkle) × 3 partials each.
    expect(sharedCtx.createOscillator).toHaveBeenCalledTimes(15);
    expect(sharedCtx.createGain).toHaveBeenCalledTimes(15);
  });

  it("the arpeggio pitches land on the A-major motif (440→880→1108.73→1318.51→1760)", () => {
    playApprovalChime();
    const oscs = (sharedCtx.createOscillator.mock.results ?? []).map(
      (r) => r.value,
    ) as RecordingOsc[];
    // fundamentals: warmth A4, then the three rising motif notes, then the tail.
    expect(oscs[0].frequency.value).toBeCloseTo(440, 2);
    expect(oscs[3].frequency.value).toBeCloseTo(880, 2);
    expect(oscs[6].frequency.value).toBeCloseTo(1108.73, 2);
    expect(oscs[9].frequency.value).toBeCloseTo(1318.51, 2);
    expect(oscs[12].frequency.value).toBeCloseTo(1760, 2);
    // every voice layers its 2nd/3rd harmonic above the fundamental
    expect(oscs[1].frequency.value).toBeCloseTo(880, 2); // A4 warmth 2nd harmonic
    expect(oscs[2].frequency.value).toBeCloseTo(1320, 2); // A4 warmth 3rd harmonic
    expect(oscs.every((o) => o.type === "sine")).toBe(true);
  });

  it("routes every partial through a gain node into the destination with envelope ramps", () => {
    playApprovalChime();
    const created = (sharedCtx.createOscillator.mock.results ?? []).map((r) => r.value) as RecordingOsc[];
    const gains = (sharedCtx.createGain.mock.results ?? []).map((r) => r.value) as Array<{
      gain: { setValueAtTime: ReturnType<typeof vi.fn>; exponentialRampToValueAtTime: ReturnType<typeof vi.fn> };
      connect: ReturnType<typeof vi.fn>;
    }>;
    expect(created).toHaveLength(15);
    // voice start offsets: warmth/motif-note-1 at 0, then 0.14 / 0.28 / 0.42
    const voiceOffsets = [0, 0, 0.14, 0.28, 0.42];
    created.forEach((o, i) => {
      const expectedAt = 0.5 + voiceOffsets[Math.floor(i / 3)];
      expect(o.connect).toHaveBeenCalledTimes(1);
      expect(o.connect).toHaveBeenCalledWith(gains[i]);
      expect(gains[i].connect).toHaveBeenCalledWith(sharedCtx.destination);
      expect(o.start).toHaveBeenCalledWith(expectedAt);
      expect(o.stop).toHaveBeenCalled();
      expect(gains[i].gain.setValueAtTime).toHaveBeenCalledWith(0.0001, expectedAt);
      expect(gains[i].gain.exponentialRampToValueAtTime).toHaveBeenCalledTimes(2);
    });
  });

  it("resumes a suspended context instead of skipping silently", async () => {
    sharedCtx.state = "suspended";
    expect(playApprovalChime()).toBe(true);
    expect(sharedCtx.resume).toHaveBeenCalledTimes(1);
    await Promise.resolve(); // the void resume().catch chain settles
    sharedCtx.state = "running";
  });
});

describe("playApprovalChime — runtime refusals", () => {
  it("returns false when the cached context is closed (autoplay policy lost)", () => {
    sharedCtx.state = "closed";
    expect(playApprovalChime()).toBe(false);
    expect(sharedCtx.createOscillator).not.toHaveBeenCalled();
    sharedCtx.state = "running";
  });

  it("returns false when the audio graph construction throws mid-phrase", () => {
    sharedCtx.createOscillator.mockImplementation(function throwOnCreate(): RecordingOsc {
      throw new Error("oscillator budget exhausted");
    });
    expect(playApprovalChime()).toBe(false);
    sharedCtx.createOscillator.mockImplementation((): RecordingOsc => ({
      type: "",
      frequency: { value: 0 },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }));
  });
});

describe("vibrateApproval — haptics are best-effort", () => {
  it("buzzes the signature [90, 60, 120] pattern when the API exists", () => {
    const vibrate = vi.fn();
    Object.defineProperty(window.navigator, "vibrate", { configurable: true, value: vibrate });
    vibrateApproval();
    expect(vibrate).toHaveBeenCalledWith([90, 60, 120]);
    delete (window.navigator as { vibrate?: unknown }).vibrate;
  });

  it("is a silent no-op without the Vibration API and when it throws", () => {
    expect(() => vibrateApproval()).not.toThrow();
    Object.defineProperty(window.navigator, "vibrate", {
      configurable: true,
      value: () => {
        throw new Error("no haptics");
      },
    });
    expect(() => vibrateApproval()).not.toThrow();
    delete (window.navigator as { vibrate?: unknown }).vibrate;
  });
});

describe("device notifications — permission + lock-screen surface", () => {
  it("requestDeviceNotificationPermission reports denied without the Notification API", async () => {
    vi.stubGlobal("Notification", undefined);
    await expect(requestDeviceNotificationPermission()).resolves.toBe("denied");
  });

  it("forwards the browser permission answer", async () => {
    vi.stubGlobal("Notification", {
      requestPermission: vi.fn(async () => "granted"),
    });
    await expect(requestDeviceNotificationPermission()).resolves.toBe("granted");
  });

  it("maps a rejected permission request to denied instead of throwing", async () => {
    vi.stubGlobal("Notification", {
      requestPermission: vi.fn(async () => {
        throw new Error("user gesture required");
      }),
    });
    await expect(requestDeviceNotificationPermission()).resolves.toBe("denied");
  });

  it("showDeviceNotification fires a tagged notification only when permission is granted", () => {
    const constructed: Array<{ title: string; options: Record<string, unknown> }> = [];
    class FakeNotification {
      constructor(title: string, options: Record<string, unknown>) {
        constructed.push({ title, options });
      }
      static permission = "granted";
    }
    vi.stubGlobal("Notification", FakeNotification);
    showDeviceNotification("طلب انضمام", "مستخدم جديد", "join-7");
    expect(constructed).toHaveLength(1);
    expect(constructed[0].title).toBe("طلب انضمام");
    expect(constructed[0].options).toEqual({
      body: "مستخدم جديد",
      tag: "join-7",
      icon: "/icon-192.png",
      silent: false,
    });
  });

  it("showDeviceNotification stays silent without permission or a working constructor", () => {
    class DeniedNotification {
      static permission = "denied";
    }
    vi.stubGlobal("Notification", DeniedNotification);
    expect(() => showDeviceNotification("t", "b", "tag")).not.toThrow();

    class ThrowingNotification {
      static permission = "granted";
      constructor() {
        throw new Error("no service worker registration");
      }
    }
    vi.stubGlobal("Notification", ThrowingNotification);
    expect(() => showDeviceNotification("t", "b", "tag")).not.toThrow();

    vi.stubGlobal("Notification", undefined);
    expect(() => showDeviceNotification("t", "b", "tag")).not.toThrow();
  });
});
