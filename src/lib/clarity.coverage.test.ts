/**
 * Coverage tests for src/lib/clarity.ts — the GDPR-gated Clarity event layer.
 *
 * Contract under test:
 *  - NOTHING reaches Clarity unless (a) the production build loaded the
 *    global clarity() function AND (b) the cookie-consent store grants
 *    analytics.
 *  - consent/revoke bypass the consent gate by design (they ARE the gate).
 *  - analytics failures never break the app (silent catch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  grantConsent,
  identifyUser,
  revokeConsent,
  setUserAttribute,
  trackEvent,
  trackLearning,
  trackPlatform,
} from "./clarity";

const CONSENT_KEY = "elbaz_cookie_consent";

const clarityFn = vi.fn();
const store = new Map<string, string>();

beforeEach(() => {
  vi.stubGlobal("clarity", clarityFn);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  store.set(CONSENT_KEY, JSON.stringify({ analytics: true }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  store.clear();
  clarityFn.mockClear();
});

describe("clarity gating — no call escapes without prod build + analytics consent", () => {
  it("development builds never touch Clarity even with consent + global present", () => {
    // vitest runs with import.meta.env.DEV = true by default.
    trackEvent("ui_cta_click", { page: "home" });
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("production build without analytics consent stays silent", () => {
    vi.stubEnv("DEV", false);
    store.set(CONSENT_KEY, JSON.stringify({ analytics: false }));
    trackPlatform("login_success");
    trackLearning("course_view");
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("malformed consent JSON is treated as no consent", () => {
    vi.stubEnv("DEV", false);
    store.set(CONSENT_KEY, "{{not-json");
    trackEvent("ui_search");
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("missing consent key is treated as no consent", () => {
    vi.stubEnv("DEV", false);
    store.delete(CONSENT_KEY);
    trackEvent("ui_search");
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("production build without the Clarity global stays silent", () => {
    vi.stubEnv("DEV", false);
    vi.stubGlobal("clarity", undefined);
    trackEvent("ui_search");
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("a throwing Clarity global never propagates into the caller", () => {
    vi.stubEnv("DEV", false);
    vi.stubGlobal("clarity", () => {
      throw new Error("clarity exploded");
    });
    expect(() => trackEvent("ui_search")).not.toThrow();
    expect(() => trackPlatform("login_success", { plan: "pro" })).not.toThrow();
    expect(() => identifyUser(7, "eng-user", { role: "student" })).not.toThrow();
  });
});

describe("trackEvent / trackPlatform / trackLearning — payload contracts", () => {
  beforeEach(() => {
    vi.stubEnv("DEV", false);
  });

  it("trackEvent fires clarity('event', name, meta) verbatim", () => {
    const meta = { button: "Start Free", page: "homepage" };
    trackEvent("ui_cta_click", meta);
    expect(clarityFn).toHaveBeenCalledTimes(1);
    expect(clarityFn).toHaveBeenCalledWith("event", "ui_cta_click", meta);
  });

  it("trackEvent without meta still fires with undefined metadata", () => {
    trackEvent("ui_video_play");
    expect(clarityFn).toHaveBeenCalledWith("event", "ui_video_play", undefined);
  });

  it("trackPlatform sets the action tag then the platform_* event", () => {
    trackPlatform("payment_initiated", { plan: "pro", amount: 250 });
    const calls = clarityFn.mock.calls as unknown as Array<[string, string, unknown]>;
    expect(calls[0]).toEqual(["set", "baz_plat_payment_initiated", "1"]);
    expect(calls[1]).toEqual(["set", "baz_plat_plan", "pro"]);
    expect(calls[2]).toEqual(["set", "baz_plat_amount", "250"]);
    expect(calls[3][0]).toBe("event");
    expect(calls[3][1]).toBe("platform_payment_initiated");
    expect(calls[3][2]).toEqual({ plan: "pro", amount: 250 });
  });

  it("trackPlatform skips undefined meta values instead of stringifying them", () => {
    trackPlatform("support_open", { ticket: undefined, channel: "chat" });
    const sets = (clarityFn.mock.calls as unknown as Array<[string, string]>).filter(
      ([verb]) => verb === "set",
    );
    expect(sets).toEqual([
      ["set", "baz_plat_support_open", "1"],
      ["set", "baz_plat_channel", "chat"],
    ]);
  });

  it("trackPlatform without meta only tags the action and fires the event", () => {
    trackPlatform("register_success");
    const calls = clarityFn.mock.calls as unknown as Array<[string, string, unknown]>;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(["set", "baz_plat_register_success", "1"]);
    expect(calls[1]).toEqual(["event", "platform_register_success", undefined]);
  });

  it("trackLearning mirrors the platform contract with the baz_learn_ prefix", () => {
    trackLearning("quiz_passed", { courseId: 12, score: 0.9, optional: undefined });
    const calls = clarityFn.mock.calls as unknown as Array<[string, string, unknown]>;
    expect(calls[0]).toEqual(["set", "baz_learn_quiz_passed", "1"]);
    expect(calls[1]).toEqual(["set", "baz_learn_courseId", "12"]);
    expect(calls[2]).toEqual(["set", "baz_learn_score", "0.9"]);
    expect(calls[3]).toEqual(["event", "learning_quiz_passed", { courseId: 12, score: 0.9, optional: undefined }]);
  });
});

describe("consent + identity APIs", () => {
  it("grantConsent / revokeConsent bypass the analytics-consent gate", () => {
    vi.stubEnv("DEV", false);
    store.delete(CONSENT_KEY); // consent state is irrelevant for these two
    grantConsent();
    revokeConsent();
    const calls = clarityFn.mock.calls as unknown as Array<[string]>;
    expect(calls).toEqual([["consent"], ["revoke"]]);
  });

  it("grantConsent is a no-op when Clarity is absent (DEV)", () => {
    // DEV default → getClarity() null → nothing thrown, nothing called.
    expect(() => grantConsent()).not.toThrow();
    expect(() => revokeConsent()).not.toThrow();
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("identifyUser sends the Clarity identify payload plus user attribute tags", () => {
    vi.stubEnv("DEV", false);
    identifyUser(42, "م. أحمد", { role: "admin", plan: "pro", empty: undefined });
    const calls = clarityFn.mock.calls as unknown as Array<[string, string, unknown]>;
    expect(calls[0]).toEqual(["identify", "42"]);
    expect(calls[1]).toEqual(["set", "baz_user_id", "42"]);
    expect(calls[2]).toEqual(["set", "baz_username", "م. أحمد"]);
    expect(calls[3]).toEqual(["set", "baz_user_role", "admin"]);
    expect(calls[4]).toEqual(["set", "baz_user_plan", "pro"]);
    expect(calls).toHaveLength(5); // undefined meta value skipped
  });

  it("identifyUser is silent without consent", () => {
    vi.stubEnv("DEV", false);
    store.delete(CONSENT_KEY);
    identifyUser(1, "x");
    expect(clarityFn).not.toHaveBeenCalled();
  });

  it("setUserAttribute forwards key/value verbatim behind the consent gate", () => {
    vi.stubEnv("DEV", false);
    setUserAttribute("baz_lang", "ar");
    expect(clarityFn).toHaveBeenCalledWith("set", "baz_lang", "ar");
    store.delete(CONSENT_KEY);
    setUserAttribute("baz_lang", "en");
    expect(clarityFn).toHaveBeenCalledTimes(1);
  });
});
