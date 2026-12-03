import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import './index.css'
import { attachInstallPromptCapture } from "@/lib/pwa-install"
import { TRPCProvider } from "@/providers/trpc"
import App from './App.tsx'

/**
 * PWA Service Worker Registration — v4 (build-signed URL, cache-proof)
 * ═══════════════════════════════════════════════════
 *
 * CRITICAL ARCHITECTURE DECISION:
 * - cache-nuke.js handles VERSION CHANGES: full cache clear + SW unregister + reload
 * - This code handles IN-PLACE SW updates: new precache manifest, SAME version
 * - We NEVER auto-reload here — cache-nuke.js is the ONLY mechanism that reloads
 * - This prevents the double-reload race condition that was breaking the site
 *
 * The session guard 'elbaz-cache-nuke-reloading' is SET by cache-nuke.js
 * when it triggers a reload. We check it here to avoid racing with cache-nuke.
 *
 * 🚀 PERFORMANCE (root-cause audit, F2): registration must NEVER delay the
 * first render. Previously this module had a TOP-LEVEL
 * `await import('virtual:pwa-register')` — the whole app waited for an extra
 * network round-trip (workbox-window chunk) BEFORE createRoot() even ran,
 * putting it on the critical path of every cold visit. Now React renders
 * first, and registration starts during idle time (requestIdleCallback with
 * a hard timeout fallback) so the precache download runs in the background,
 * never competing with boot-critical requests.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
if ('serviceWorker' in navigator && !(globalThis as any).Capacitor?.isNativePlatform?.()) {
  const idle = (cb: () => void): void => {
    if ('requestIdleCallback' in globalThis) {
      (globalThis as { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => void })
        .requestIdleCallback(cb, { timeout: 2000 });
    } else {
      setTimeout(cb, 1200);
    }
  };

  idle(() => {
    void (async () => {
      try {
        // 🚨 ROOT CURE (owner report 2026-12-03 — same deploy works on one
        // phone and stays dead on another): before 2026-11-26 the server
        // served /sw.js WITHOUT Cache-Control, so phones from that era held
        // a heuristic-fresh ancient sw.js in their HTTP cache and skipped
        // every SW update — the pre-fix bundle (dead footer taps) never got
        // replaced. A BUILD-SIGNED script URL removes the HTTP cache from
        // the update path entirely: each deploy the registration URL is new,
        // so a stale cached sw.js can never answer it, the fresh worker
        // installs (skipWaiting + clientsClaim) and cleanupOutdatedCaches
        // purges the old precache — stuck devices heal within one reload.
        // Build token = the ?v= stamped into the shell's own cache-nuke tag.
        let token = "";
        try {
          const nuke = document.querySelectorAll("script[src*='cache-nuke.js']");
          const src = nuke[nuke.length - 1]?.getAttribute("src") || "";
          const match = /cache-nuke\.js\?v=([^&"' ]+)/.exec(src);
          token = match ? decodeURIComponent(match[1]) : "";
        } catch { /* shell lookup failed — fall back to plain /sw.js */ }

        const swUrl = token
          ? `/sw.js?v=${encodeURIComponent(token)}`
          : "/sw.js";

        const SW_UPDATE_INTERVAL = 5 * 60 * 1000; // 5 minutes
        let intervalId: ReturnType<typeof setInterval> | null = null;

        const checkForUpdate = () => {
          if (!document.hidden && registration) {
            registration.update().catch(() => { });
          }
        };

        const startInterval = () => {
          intervalId ??= setInterval(checkForUpdate, SW_UPDATE_INTERVAL);
        };

        const stopInterval = () => {
          if (intervalId !== null) {
            clearInterval(intervalId);
            intervalId = null;
          }
        };

        const handleVisibilityChange = () => {
          if (document.hidden) {
            stopInterval();
          } else {
            checkForUpdate(); // Check immediately on becoming visible
            startInterval();
          }
        };

        const registration: ServiceWorkerRegistration = await navigator.serviceWorker.register(swUrl, {
          scope: "/",
          // Belt & braces for the same root cause: SW update checks must
          // never be answered from the HTTP cache (sw.js + importScripts).
          updateViaCache: "none",
        });
        startInterval(); // Initial start
        document.addEventListener('visibilitychange', handleVisibilityChange);
        globalThis.addEventListener('beforeunload', stopInterval);

        if (navigator.serviceWorker.controller) {
          navigator.serviceWorker.controller.postMessage({ type: 'SKIP_WAITING' });
        }
      } catch (error) {
        console.warn('[PWA] Service worker registration failed — site works without it', error);
      }
    })();
  });
}

/**
 * ✅ CLS ROOT-CURE (Lighthouse 2026-11-20): wait for the entry stylesheet
 * before mounting.
 *
 * Module (deferred) scripts do NOT wait for stylesheets — on any load where
 * the JS bundle arrives before the CSS bundle (cold cache, slow origin, thin
 * pipe), React used to mount into an UNSTYLED document: every section had
 * zero height and the footer sat at ~y494 inside the first viewport. When the
 * stylesheet landed ~400ms later, the whole document expanded at once and
 * pushed the footer ~9,500px down — the single 0.4 layout-shift that capped
 * the homepage CLS (measured identically on the production origin and
 * locally). The stylesheet is render-blocking anyway, so users never saw the
 * unstyled frame — but the CLS recorder did.
 *
 * The wait is effectively free: CSS and JS download in parallel; this only
 * aligns the mount to the slower of the two (the boot splash from index.html
 * stays up meanwhile — it is replaced by the styled first render).
 */
async function waitForEntryStylesheet(): Promise<void> {
  try {
    const links = Array.from(
      document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
    ).filter((l) => /\/assets\/index-.*\.css/.test(l.href));
    await Promise.all(
      links.map(
        (link) =>
          new Promise<void>((resolve) => {
            if (link.sheet) return resolve(); // already applied
            const done = () => resolve();
            link.addEventListener("load", done, { once: true });
            link.addEventListener("error", done, { once: true });
            // Hard failsafe — never hold the app hostage to a stalled CSS request
            setTimeout(done, 4000);
          }),
      ),
    );
  } catch {
    // Any surprise here must never block boot — render anyway.
  }
}

// ✅ SECURITY FIX (audit run-2, auth.google-login.query-cache-purge-missing):
// The Google OAuth redirect callback completes a FULL-PAGE identity flip and
// lands on bare '/' with a short-lived marker cookie (elbaz_identity_switch,
// set server-side by the callback). This pre-render hook — it runs BEFORE
// createRoot().render(), i.e. BEFORE PersistQueryClientProvider rehydrates
// ELBAZ_QUERY_CACHE — purges the previous account's persisted private queries
// and consumes the marker. A fresh JS context has no in-memory cache, so the
// localStorage purge is sufficient on this path; the window flag lets
// trpc.tsx add a belt-and-braces in-memory clear for defense in depth.
try {
  if (document.cookie.includes('elbaz_identity_switch=1')) {
    // biome-ignore lint/suspicious/noDocumentCookie: cookie-store API is async and unavailable pre-hydration; expiry-only clear of a short-lived switch flag is safe here
    document.cookie = 'elbaz_identity_switch=; Max-Age=0; Path=/';
    localStorage.removeItem('ELBAZ_QUERY_CACHE');
    (window as unknown as { __elbazIdentitySwitchPurged?: boolean }).__elbazIdentitySwitchPurged = true;
  }
} catch {
  // Never block boot on the purge.
}

// 📲 Install-suggestion early capture (2026-12): Chrome can dispatch
// beforeinstallprompt while the entry stylesheet is still in flight — i.e.
// BEFORE React mounts and the banner hook attaches its listener. A session
// hitting that race never saw the post-login install offer ("ثبّت المنصة")
// on exactly the fast/warm loads real users hit. Attaching here — before the
// await below — adopts every event; the hook picks it up via its lazy state
// initializer (see src/lib/pwa-install.ts).
attachInstallPromptCapture();

await waitForEntryStylesheet();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <TRPCProvider>
        <App />
      </TRPCProvider>
    </BrowserRouter>
  </StrictMode>,
);
