/**
 * Unit tests for the resilient external-link navigation model
 * (src/lib/external-links.ts).
 *
 * Contract under test:
 *   - in-app webview UAs reroute http(s) links to the SAME tab (the measured
 *     root cause of "tapping the Facebook icon does nothing" inside the
 *     Facebook/Instagram/TikTok built-in browsers);
 *   - normal browsers keep the native target="_blank" path (no reroute);
 *   - mailto:/tel: are never rerouted anywhere;
 *   - the regex catches every embedded browser family the platform's own
 *     share/traffic actually uses (FB, IG, TikTok, WhatsApp, Messenger…).
 */
import { describe, expect, it } from "vitest";
import {
  isInAppWebview,
  isHttpUrl,
  openExternal,
  shouldRerouteExternally,
} from "./external-links";

const WEBVIEW_UAS = [
  ["Facebook Android", "Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 [FB_IAB/Orca-Android;FBAV/450.0.0.0]"],
  ["Facebook iOS", "[FBAN/FBIOS;FBAV/450.0.0.0;FBSV/17.0;] Safari/604.1"],
  ["Instagram iOS", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0"],
  ["TikTok Android", "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 BytedanceWebview/d849cf54"],
  ["TikTok iOS (musical_ly)", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 musical_ly_2023xxx JsSdk/2.0"],
  ["WhatsApp Android", "Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 WhatsApp/2.23"],
  ["Messenger", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Mobile/15E148 Messenger/300.0"],
  ["Generic Android WebView", "Mozilla/5.0 (Linux; Android 13; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36"],
] as const;

const NORMAL_UAS = [
  ["Android Chrome", "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"],
  ["iPhone Safari", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"],
  ["Windows Chrome", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"],
  ["macOS Safari", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"],
] as const;

describe("isInAppWebview", () => {
  it.each(WEBVIEW_UAS)("detects %s", (_name, ua) => {
    expect(isInAppWebview(ua)).toBe(true);
  });

  it.each(NORMAL_UAS)("does not flag %s", (_name, ua) => {
    expect(isInAppWebview(ua)).toBe(false);
  });
});

describe("isHttpUrl", () => {
  it("accepts http and https", () => {
    expect(isHttpUrl("https://www.facebook.com/share/14zCVQBJ6ha/")).toBe(true);
    expect(isHttpUrl("http://example.com")).toBe(true);
  });

  it("rejects non-http schemes so mailto:/tel: keep native handling", () => {
    expect(isHttpUrl("mailto:ahmedetap@ahmedelbaz.qzz.io")).toBe(false);
    expect(isHttpUrl("tel:+201061857305")).toBe(false);
    expect(isHttpUrl("")).toBe(false);
  });
});

describe("shouldRerouteExternally", () => {
  it("reroutes http links inside every embedded browser", () => {
    for (const [, ua] of WEBVIEW_UAS) {
      expect(shouldRerouteExternally("https://www.facebook.com/share/14zCVQBJ6ha/", ua)).toBe(true);
    }
  });

  it("never reroutes on normal browsers — native target=_blank stays", () => {
    for (const [, ua] of NORMAL_UAS) {
      expect(shouldRerouteExternally("https://www.facebook.com/share/14zCVQBJ6ha/", ua)).toBe(false);
    }
  });

  it("never reroutes mailto even inside webviews", () => {
    const fb = WEBVIEW_UAS[0][1];
    expect(shouldRerouteExternally("mailto:ahmedetap@ahmedelbaz.qzz.io", fb)).toBe(false);
  });
});

describe("openExternal", () => {
  it("is a safe no-op outside a browser runtime (node/SSR)", () => {
    // In the vitest node environment there is no window — the guard must
    // return BEFORE touching preventDefault so callers can never crash.
    let prevented = false;
    expect(() => openExternal({ preventDefault: () => { prevented = true; } }, "https://www.facebook.com/share/14zCVQBJ6ha/")).not.toThrow();
    expect(prevented).toBe(false);
  });
});
