import { randomBytes } from "node:crypto";
import { createMiddleware } from "hono/factory";
import { env } from "../lib/env.js";

export const securityMiddleware = createMiddleware(async (c, next) => {
  c.header("X-Content-Type-Options", "nosniff");
  // ✅ ROOT-CURE (confirmation round 2026-11-30, live embed probe): the HF
  // Space page (huggingface.co/spaces/…) embeds the app in an iframe, and the
  // unconditional X-Frame-Options: DENY below + frame-ancestors 'none' made
  // every browser REFUSE to render that frame (measured: document 200 but no
  // subresource ever fetched + a frame-ancestors csp-report per load —
  // visitors saw a dead shell). For embed-frame requests (sec-fetch-dest:
  // iframe) drop XFO entirely and let the conditional frame-ancestors in
  // applyCspHeaders allow huggingface.co ONLY — every other framer stays
  // blocked (their iframe documents also carry sec-fetch-dest: iframe but
  // their origin is not huggingface.co), so clickjacking protection is
  // unchanged for all non-embed responses.
  if (c.req.header("sec-fetch-dest") === "iframe") {
    c.header("X-Frame-Options", undefined);
  } else {
    c.header("X-Frame-Options", "DENY");
  }
  c.header("X-XSS-Protection", "1; mode=block");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  // ⚠️ ROOT-CURE (2026-11-13): Chromium gates getDisplayMedia (screen share)
  // behind the CAMERA permissions policy — `camera=()` hard-blocks the bot's
  // live screen-teacher lane for every Chrome/Edge user ("Permissions policy
  // violation: camera is not allowed"). camera=(self) only permits the
  // permission CHECK; the app never calls getUserMedia, so the camera stays
  // prompt-gated and effectively unused. display-capture=(self) makes the
  // screen-share intent explicit (Firefox checks this feature).
  c.header("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), display-capture=(self)");

  const path = c.req.path;
  const isApi = path.startsWith("/api/");
  const isAsset = path.match(/\.(js|css|png|jpg|svg|ico|woff2?|ttf|eot|webmanifest|webp|avif|mp4|webm|m4v|ogg|mp3)$/);
  const accept = c.req.header("accept") ?? "";
  const wantsHtml = accept.includes("text/html");

  if (isApi) {
    // Aggressive cache-busting for all API responses.
    // Cache-Control: standard HTTP cache control — respected by browsers.
    // Surrogate-Control: CDN-specific override — respected by HF Space CDN,
    //   Cloudflare, Fastly, etc. Some CDNs ignore Cache-Control but respect
    //   this header. Setting both ensures maximum coverage.
    // Without these, the HF Space CDN caches 404/error responses for minutes,
    // causing "/api/* returns 404" outages that persist well after the app
    // recovers.
    c.header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    c.header("Surrogate-Control", "no-store");
    c.header("Pragma", "no-cache");
    c.header("Expires", "0");
    c.header("Vary", "Authorization, Accept-Language, Accept-Encoding");
  } else if (isAsset) {
    // 🚀 PERFORMANCE: Don't set Cache-Control here — cacheMiddleware handles it.
    // This middleware runs first, but cacheMiddleware (registered before serveStatic)
    // will set the proper Cache-Control: immutable for assets.
    c.header("Vary", "Accept-Encoding");
  }

  // CSP + Report-To (+ no-cache on the HTML branch). Returns the minted nonce
  // when the nonce-based HTML CSP applied, null otherwise.
  const cspNonce = applyCspHeaders((name, value) => c.header(name, value), isApi, !!isAsset, wantsHtml, c.req.header("sec-fetch-dest") === "iframe");
  if (cspNonce) c.set("cspNonce", cspNonce);

  if (env.NODE_ENV === "production") {
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  }

  const method = c.req.method;

  if (isBlockedPath(path)) {
    return c.json({ error: "Not Found" }, 404);
  }

  if (isBlockedMethod(method)) {
    return c.json({ error: "Method Not Allowed" }, 405);
  }

  // ─── Same-origin gate for state-changing requests (audit run-1, CSRF fix) ──
  // The session cookie is SameSite=None (Capacitor/webview + Google flows),
  // so ambient-credential cross-site POSTs are not blocked by the browser.
  // tRPC's multipart handler executes input-less mutations from form posts,
  // so the chain needs explicit cross-origin evidence: when the browser sent
  // Origin/Referer (it always does on cross-site form POSTs), they must match
  // the configured allowlist. Requests WITHOUT Origin/Referer (server-to-
  // server webhooks, curl, native apps using Bearer headers) pass through —
  // they cannot carry the ambient cookie cross-site by themselves.
  // Exemptions: /api/csp-report (anonymous telemetry; its JSON parse never
  // sees ambient credentials) and Paymob webhook paths (HMAC-authenticated
  // S2S, no cookies involved).
  // ✅ SECURITY FIX (audit run-3, csrf-gate-covers-delete): DELETE is a
  // state-changing method that the same-origin gate skipped — it was protected
  // only by CORS preflight. Cross-site DELETEs carry Origin (browser-supplied)
  // and DELETEs without Origin/Referer are S2S/native (no ambient cookie), so
  // extending the gate is a pure defense-in-depth win with no behavior change
  // for first-party callers. NOTE: the Content-Type allowlist below still
  // covers only POST/PUT/PATCH — bodyless DELETEs legitimately omit
  // Content-Type.
  if (isCrossOriginRejected(method, path, (name) => c.req.header(name))) {
    return c.json({ error: "Cross-origin request rejected" }, 403);
  }

  const contentType = c.req.header("Content-Type") ?? "";
  if (isUnsupportedContentType(method, path, contentType)) {
    return c.json({ error: "Unsupported Content-Type" }, 415);
  }

  c.header("X-Request-ID", c.get("requestId") ?? crypto.randomUUID());

  await next();
  return; // NOSONAR — S3626: explicit return needed for noImplicitReturns TypeScript strict mode
});

/** Sensitive-path probe guard — common scanner/probe targets get a flat 404. */
const BLOCKED_PATH_PATTERNS: RegExp[] = [
  /\.env/i,
  /\.git/i,
  /wp-admin/i,
  /wp-login/i,
  /phpmyadmin/i,
  /adminer/i,
  /\.bak$/i,
  /\.sql$/i,
  /\.log$/i,
  /\/proc\//i,
  /\/etc\//i,
];

function isBlockedPath(path: string): boolean {
  return BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

/** Trace-class methods are rejected outright (never used by the app). */
function isBlockedMethod(method: string): boolean {
  return method === "TRACE" || method === "TRACK" || method === "DEBUG";
}

/**
 * Content-Security-Policy + Report-To for the response. The nonce-based CSP
 * arms HTML pages; API/assets get the fallback CSP so CDN-cached HTML never
 * breaks the site. Returns the minted nonce for the HTML branch (stored as
 * the cspNonce variable for the SPA renderer), null otherwise.
 */
function applyCspHeaders(
  header: (name: string, value: string) => void,
  isApi: boolean,
  isAsset: boolean,
  wantsHtml: boolean,
  isEmbedFrame: boolean,
): string | null {
  if (wantsHtml && !isApi && !isAsset) {
    const nonce = randomBytes(16).toString("base64url");

    const cspDirectives = [
      "default-src 'self'",
      // ✅ SECURITY FIX (audit run-3, csp-remove-unused-jsdelivr + csp-object-none):
      // cdn.jsdelivr.net was allowlisted but nothing in src/public/api/electron
      // loads from it — an unused script host lets any future HTML-injection
      // sink pull arbitrary npm-published code past the nonce layer. Also added
      // object-src 'none' + upgrade-insecure-requests (defense in depth).
      `script-src 'self' 'nonce-${nonce}' https://www.clarity.ms https://accounts.google.com https://oauth2.googleapis.com https://www.youtube.com https://s.ytimg.com`,
      "object-src 'none'",
      "upgrade-insecure-requests",
      "worker-src 'self'",
      // ✅ ROOT-CURE (2026-11-13, live CSP violations on /login): Google
      // Identity Services injects its own stylesheet
      // (https://accounts.google.com/gsi/style) when rendering the Sign-In
      // button — without it in style-src the browser blocked the sheet and
      // every /login visit filed a CSP violation report.
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      // 🐛 FIX (E2E purchase→certificate journey): media-src was MISSING —
      // <video> fell back to default-src 'self', so R2 presigned URLs
      // (https://<account>.r2.cloudflarestorage.com) and MSE blob: sources
      // were CSP-blocked: the player rendered but the browser refused to
      // fetch ("no supported sources") in production too.
      "media-src 'self' blob: https:",
      // 🎬 YOUTUBE-BASED LESSON PLAYBACK: lessons stream from the channel's
      // YouTube playlist INSIDE the site's own player screen — nothing is
      // hosted on our server. frame-src allows the embedded player, the
      // script hosts feed the IFrame API (www.youtube.com/iframe_api →
      // s.ytimg.com widget bundle). Everything else stays locked down.
      "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com",
      "connect-src 'self' https://api.openrouter.ai https://*.aivencloud.com https://www.clarity.ms https://www.googleapis.com https://accounts.google.com",
      // ✅ ROOT-CURE (confirmation round 2026-11-30): embed-frame documents
      // (sec-fetch-dest: iframe — the HF Space page surface) need
      // huggingface.co in frame-ancestors or the browser refuses to render
      // the frame outright; every other parent origin stays blocked.
      isEmbedFrame ? "frame-ancestors https://huggingface.co" : "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self' https://accounts.google.com",
      "report-uri /api/csp-report",
    ].join("; ");

    header("Content-Security-Policy", cspDirectives);
    header("Report-To", JSON.stringify({
      group: "csp",
      max_age: 86400,
      endpoints: [{ url: "/api/csp-report" }],
    }));

    // Don't cache HTML pages (they contain dynamic nonces)
    header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    header("Surrogate-Control", "no-store");
    header("Pragma", "no-cache");
    header("Expires", "0");
    return nonce;
  }

  if (!isApi) {
    // For API/assets, set a minimal CSP. Include 'unsafe-inline' in script-src
    // as a fallback for when Cloudflare CDN caches HTML responses (the cached
    // version may not have the per-request nonce). This is less secure than
    // nonce-based CSP but prevents the site from breaking on the custom domain.
    const cspDirectives = [
      "default-src 'self'",
      // ✅ Same jsdelivr removal + object-src/upgrade additions as the nonce
      // branch above (see that block for the rationale).
      "script-src 'self' 'unsafe-inline' https://www.clarity.ms https://accounts.google.com https://oauth2.googleapis.com https://www.youtube.com https://s.ytimg.com",
      "object-src 'none'",
      "upgrade-insecure-requests",
      "worker-src 'self'",
      // ✅ Same accounts.google.com style-src allowance as the nonce CSP
      // above (Google Identity Services stylesheet, see the nonce block).
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      // 🐛 FIX (E2E purchase→certificate journey): media-src was MISSING —
      // <video> fell back to default-src 'self', so R2 presigned URLs
      // (https://<account>.r2.cloudflarestorage.com) and MSE blob: sources
      // were CSP-blocked: the player rendered but the browser refused to
      // fetch ("no supported sources") in production too.
      "media-src 'self' blob: https:",
      // 🎬 Same YouTube allowances for the CDN-cached fallback CSP (see the
      // nonce block above for the full rationale).
      "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com",
      "connect-src 'self' https://api.openrouter.ai https://*.aivencloud.com https://www.clarity.ms https://www.googleapis.com https://accounts.google.com",
      // ✅ Same conditional frame-ancestors as the nonce CSP branch above
      // (embed documents need huggingface.co; everything else stays 'none').
      isEmbedFrame ? "frame-ancestors https://huggingface.co" : "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self' https://accounts.google.com",
      "report-uri /api/csp-report",
    ].join("; ");

    header("Content-Security-Policy", cspDirectives);
    header("Report-To", JSON.stringify({
      group: "csp",
      max_age: 86400,
      endpoints: [{ url: "/api/csp-report" }],
    }));
  }

  return null;
}

/**
 * Same-origin gate for state-changing requests: when the browser sent
 * Origin/Referer evidence, it must match the configured allowlist exactly
 * (✅ pre-launch audit: exact-origin comparison — the previous startsWith()
 * prefix match let a sibling domain like `https://ahmedelbaz.qzz.io.evil.com`
 * pass the gate). Unparseable evidence (e.g. the opaque "null" origin,
 * explicitly NOT allowlisted anymore) is rejected.
 */
function isCrossOriginRejected(
  method: string,
  path: string,
  getHeader: (name: string) => string | undefined,
): boolean {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE") return false;

  // ✅ HARDENING (review 2026-12-02): exact-prefix match instead of substring
  // — a substring exemption silently strips CSRF protection from any future
  // route whose path merely CONTAINS these fragments.
  const isCsrfExempt =
    path === "/api/csp-report" ||
    path.startsWith("/api/paymob/webhook") ||
    path.startsWith("/api/webhooks/paymob");
  if (isCsrfExempt) return false;

  const origin = getHeader("Origin");
  const referer = getHeader("Referer");
  const evidence = origin ?? referer;
  if (!evidence) return false;

  const allowed = getAllowedOrigins();
  const matched = allowed.some((o) => {
    try {
      return new URL(evidence).origin === o;
    } catch {
      return evidence === o;
    }
  });
  return !matched;
}

/** CSP violation reports use application/csp-report or application/reports+json. */
const ALLOWED_CONTENT_TYPES = [
  "application/json",
  "multipart/form-data",
  "application/x-www-form-urlencoded",
  "application/csp-report",
  "application/reports+json",
];

/** POST/PUT/PATCH bodies must use an allowlisted Content-Type. */
function isUnsupportedContentType(method: string, path: string, contentType: string): boolean {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") return false;
  const isCspReport = path === "/api/csp-report";
  return !isCspReport && !ALLOWED_CONTENT_TYPES.some((t) => contentType.includes(t));
}

/** Origins allowed to send state-changing browser requests (CORS allowlist + FRONTEND_URL). */
function getAllowedOrigins(): string[] {
  const origins = new Set<string>();
  try {
    const frontend = new URL(env.FRONTEND_URL);
    origins.add(frontend.origin);
  } catch { /* FRONTEND_URL validated by env schema; ignore */ }
  for (const raw of (env.CORS_ORIGINS ?? "").split(",")) {
    const v = raw.trim();
    if (!v) continue;
    try { origins.add(new URL(v).origin); } catch { origins.add(v); }
  }
  // ✅ SESSION PERSISTENCE FIX: the shipped native shells are FIRST-PARTY
  // surfaces of this platform, not third-party sites — the Capacitor Android
  // WebView posts from https://localhost (iOS capacitor://localhost).
  // ✅ SECURITY FIX (pre-launch audit): "null" (Electron file:// opaque origin)
  // was REMOVED — Electron production loads the live site since the
  // session-persistence fix, so it sends the real first-party origin.
  // An allowlisted "null" would let a sandboxed <iframe sandbox> bypass this
  // CSRF gate and drive authenticated mutations with the victim's cookies.
  origins.add("https://localhost");
  origins.add("http://localhost");
  origins.add("capacitor://localhost");
  return [...origins];
}
