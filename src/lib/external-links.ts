/**
 * Resilient external-link navigation.
 * ═══════════════════════════════════════════════════════════════════════════
 * Owner report (2026-12): tapping the footer Facebook icon "does nothing" —
 * measured root causes, in order of real-world frequency:
 *
 * 1. IN-APP WEBVIEWS (Facebook/Instagram/TikTok/WhatsApp built-in browsers):
 *    they silently DROP anchor activations that ask for a new window
 *    (target="_blank") — no tab, no error, nothing. The link data is correct;
 *    the WINDOW OPENING is what dies. Fix: inside a webview we navigate the
 *    CURRENT tab instead, so the user ALWAYS lands on the target.
 * 2. Desktop/mobile popup hardening is a non-issue for user-gesture anchor
 *    clicks (browsers never block those), so normal browsers keep the native
 *    target="_blank" path untouched.
 *
 * `mailto:` is intentionally NEVER intercepted — in-app webviews have no mail
 * client, and hijacking it would kill the OS picker on normal browsers too.
 *
 * Kept framework-free and pure where possible (unit-tested in node).
 */

/** UA markers of WebView-based in-app browsers (superset incl. TikTok/Bytedance). */
const IN_APP_WEBVIEW_RE =
  /FBAN|FBAV|FBSV|FB_IAB|FB4A|FBMD|Instagram|Messenger|Line\/|MicroMessenger|WhatsApp|Twitter|Tumblr|musical_ly|BytedanceWebview|BytedanceTikTok|Trill|;\s*wv\)/;

/**
 * True when the page runs inside another app's embedded browser (Facebook /
 * Instagram / TikTok / WhatsApp / generic Android WebView). These cannot open
 * new windows, so external anchors must navigate the current tab instead.
 */
export function isInAppWebview(userAgent: string): boolean {
  return IN_APP_WEBVIEW_RE.test(userAgent);
}

/** Only http(s) links are rerouted — mailto:/tel: keep native OS handling. */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Internal contract shared by tests: should the click be rerouted? */
export function shouldRerouteExternally(url: string, userAgent: string): boolean {
  return isHttpUrl(url) && isInAppWebview(userAgent);
}

/**
 * Click handler for external anchors. Attach as onClick on every
 * target="_blank" social/contact anchor:
 *   <a href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => openExternal(e, href)}>
 *
 * Normal browsers: the event is left alone — the native anchor activation
 * opens a new tab exactly as before (zero behavior change).
 * In-app webviews: the native activation is cancelled and the CURRENT tab
 * navigates to the URL — the tap ALWAYS lands on the destination.
 */
export function openExternal(e: { preventDefault(): void }, url: string): void {
  if (typeof window === "undefined") return;
  if (!shouldRerouteExternally(url, window.navigator.userAgent)) return;
  e.preventDefault();
  window.location.assign(url);
}
