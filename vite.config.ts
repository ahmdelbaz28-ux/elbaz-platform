import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import devServer from "@hono/vite-dev-server"

const __dirname = import.meta.dirname

import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin, type Rollup } from "vite"
import viteCompression from 'vite-plugin-compression'
import { VitePWA } from 'vite-plugin-pwa'

/**
 * Build ID Plugin — generates a unique build-id.json on every build.
 *
 * Why: cache-nuke.js fetches /api/version → server reads build-id.json →
 * returns buildId. If buildId changed vs localStorage → nuke cache + reload.
 *
 * This means EVERY deploy automatically triggers a cache clear for all users,
 * without anyone needing to manually bump a version number.
 */
function buildIdPlugin(): Plugin {
  let buildId = ''

  return {
    name: 'elbaz-build-id',

    buildStart() {
      // Generate a unique build ID: timestamp (base36) + 8 random hex chars
      const ts = Date.now().toString(36)
      const rand = randomBytes(4).toString('hex')
      buildId = `${ts}-${rand}`
      console.log(`[Build ID] ${buildId}`)
    },

    // Replace %%CACHE_BUST%% in index.html to bust Cloudflare/CDN caches.
    // 🐛 DEV FIX: the whole plugin used to be gated by apply:'build', so the
    // dev server served the RAW %%CACHE_BUST%% placeholder in <script src> —
    // every module import then carried a bogus query and vite served the
    // UNTRANSPILLED TypeScript ("Unexpected identifier 'as'" → white page).
    // Production was unaffected; local UI testing (and `npm run dev`) was
    // broken. The html hook must run in BOTH modes — dev falls back to a
    // per-session id because buildStart may not have generated one yet.
    transformIndexHtml(html: string) {
      const id = buildId ?? `dev-${Date.now().toString(36)}`
      return html.replaceAll('%%CACHE_BUST%%', id)
    },

    async writeBundle() {
      const outDir = path.resolve(__dirname, 'dist/public')
      const filePath = path.join(outDir, 'build-id.json')

      const content = JSON.stringify({
        buildId,
        version: process.env.npm_package_version || 'unknown',
        timestamp: new Date().toISOString(),
      }, null, 2)

      await writeFile(filePath, content, 'utf-8')
      console.log(`[Build ID] Written to ${filePath}`)
    },
  }
}

// 🚀 PERF (round-2 LCP): the landing route chunk (Home-*.js) is discovered only
// AFTER index-*.js has finished parsing and executing — the dynamic import()
// runs inside React's first render. On a cold mobile visit that serialises two
// big downloads on the LCP path. Injecting a conditional modulepreload into the
// HTML head lets the browser fetch Home-*.js IN PARALLEL with the main bundle
// (only when the visitor actually lands on "/", so /courses traffic never pays
// for it). The hashed filename is read from the real build output, so it stays
// correct on every rebuild. Repeat visits are unaffected — the SW precache
// already serves both files instantly.
function homeChunkPreloadPlugin(): Plugin {
  return {
    name: 'elbaz-home-chunk-modulepreload',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const homeChunk = ctx.bundle && Object.values(ctx.bundle).find(
          (out): out is Rollup.OutputChunk =>
            'type' in out && out.type === 'chunk' && out.name === 'Home'
        )
        // Dev server has no bundle — nothing to preload.
        if (!homeChunk) return html
        const script =
          `<script>if(location.pathname==='/'){var l=document.createElement('link');` +
          `l.rel='modulepreload';l.href='/${homeChunk.fileName}';` +
          `document.head.appendChild(l);}</script>`
        return html.replace('</head>', `${script}\n  </head>`)
      },
    },
  }
}

// Files that must NEVER be precached by the Service Worker.
// These files need to be fetched fresh from the server on every page load:
// - cache-nuke.js: detects version changes, must be fresh to detect new deploys
// - clarity.js / pii-mask.js: analytics scripts, should always be latest
// - rtl-detect.js: early detection script
// - build-id.json: build identifier
// - manifest.webmanifest: PWA manifest (browser manages its own cache)
const PRECACHE_EXCLUDE = [
  'cache-nuke.js',
  'clarity.js',
  'pii-mask.js',
  'rtl-detect.js',
  'build-id.json',
  'manifest.webmanifest',
]

// 🚀 PERFORMANCE (root-cause audit): on-demand chunks must NOT be precached.
// Precaching forced EVERY first-time visitor to download all 52 build files
// (~2.16MB raw / ~620KB compressed) — including hls-vendor (591KB, needed only
// when actually playing an HLS lesson) and Admin (199KB, admins only). Both
// are dynamically imported, so they load fine on demand and get stored in the
// 'js-css-cache' runtime cache (StaleWhileRevalidate on /assets/*.js) the
// first time they're actually fetched. Offline /admin navigation is already
// excluded via navigateFallbackDenylist, and offline video playback was never
// precache-guaranteed. Net effect: SW install drops ~40% with zero UX loss.
const PRECACHE_EXCLUDE_CHUNKS = [
  '**/hls-vendor-*.js',
  '**/Admin-*.js',
]

// https://vite.dev/config/
export default defineConfig({
  root: __dirname,
  // Absolute base — CRITICAL for SPA deep links: with './' any nested route
  // (/courses/:slug, /certificate/:num, /verify/:num) resolves assets against
  // the current path (e.g. /courses/assets/*.js) and 404s into a blank page.
  base: '/',
  plugins: [
    devServer({ entry: "api/boot.ts", exclude: [/^\/(?!api\/).*$/] }),
    react(),
    viteCompression({ algorithm: 'gzip', threshold: 1024 }),
    viteCompression({ algorithm: 'brotliCompress', threshold: 1024, ext: '.br' }),
    buildIdPlugin(),
    homeChunkPreloadPlugin(),
    // 🛡️ Elite: Exclude cache-nuke.js and rtl-detect.js from PWA processing entirely.
    // These files must run BEFORE the Service Worker and cannot be treated as modules.
    {
      name: 'elbaz-exclude-pwa-scripts',
      transformIndexHtml(html: string) {
        // Add data-pwa="exclude" to cache-nuke.js and rtl-detect.js to prevent PWA processing
        return html.replace(/<script src="\/?(cache-nuke|rtl-detect)\.js\?v=%%CACHE_BUST%%"><\/script>/g, (match) => {
          return match.replace('<script', '<script data-pwa="exclude"');
        });
      },
    },
    VitePWA({
      // CRITICAL: 'prompt' means VitePWA only generates the SW file.
      // We register it manually in main.tsx to avoid double-registration.
      registerType: 'prompt',
      // 🚀 PERF (PSI 2026-12-28, render-blocking): injectRegister null removes
      // the auto-injected <script src="/registerSW.js"> from <head>. That sync
      // 1.3KB script was flagged render-blocking AND double-registered the SW
      // alongside main.tsx's own idle-time registration — the manual one already
      // covers everything (build-signed URL, updateViaCache none, visibility
      // checks), so the auto-injection was pure overhead on the critical path.
      injectRegister: null,
      injectManifest: {},
      workbox: {
        // 📢 Web Push: the generated SW also loads our push/notificationclick
        // handlers from /push-sw.js (public/push-sw.js) so notifications reach
        // users even when every tab is closed.
        importScripts: ['/push-sw.js'],
        // 🚀 PERFORMANCE: Only precache critical assets (JS, CSS, ico, manifest).
        // Images and fonts are cached on-demand via runtimeCaching (CacheFirst).
        // This reduces initial SW install size from ~3MB to ~600KB.
        //
        // 🧨 ROOT CURE (2026-11-22, owner report "متصفح آخر يفتح نسخة قديمة"):
        // 'html' is REMOVED from globPatterns — index.html must NEVER be
        // precached. The old NavigationRoute served the PRECACHED shell
        // cache-first for every navigation, so a browser profile with an old
        // SW kept opening a one-deploy-behind (or worse) shell while the app
        // looked "alive" — the exact stale-version report. The shell already
        // carries Cache-Control: no-cache + a versioned cache-nuke token, so
        // navigations must ALWAYS hit the network and revalidate.
        globPatterns: ['**/*.{js,css,ico,webmanifest}'],
        // Exclude critical files from precache — they're served with no-cache headers
        // and must always come fresh from the server to detect new deploys.
        globIgnores: [...PRECACHE_EXCLUDE.map(f => `**/${f}`), ...PRECACHE_EXCLUDE_CHUNKS],
        // Skip waiting: new SW activates immediately instead of waiting for old tabs to close
        skipWaiting: true,
        // Clients claim: new SW takes control of all open pages immediately
        clientsClaim: true,
        // Maximum file size for precache (Reduced from 25MB to 2MB — only critical assets)
        maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
        navigationPreload: false,

        // 🧨 ROOT CURE (2026-11-22): navigateFallback REMOVED entirely.
        // vite-plugin-pwa defaults navigateFallback to "index.html"
        // (defaultWorkbox), which emits NavigationRoute +
        // createHandlerBoundToURL — an OLD shell served cache-first for every
        // navigation (the exact stale-version report). `undefined` here
        // OVERRIDES that default (Object.assign merges own props), so no
        // NavigationRoute is emitted and navigations always pass through to
        // the network; the shell carries no-cache + the cache-nuke token and
        // revalidates on every visit.
        navigateFallback: undefined,
        runtimeCaching: [
          // ── External Fonts: Cache-first with 1-year expiry ──
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-cache',
              expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'gstatic-fonts-cache',
              expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          // ── Static Assets: Cache-first with 30-day expiry ──
          {
            urlPattern: /\.(?:png|jpg|jpeg|svg|webp|ico|woff2?|ttf|eot)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'static-assets-cache',
              expiration: { maxEntries: 100, maxAgeSeconds: 60 * 60 * 24 * 30 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          // ── JS/CSS bundles: Stale-while-revalidate ──
          // Serve from cache immediately, update in background
          {
            urlPattern: /\/(?:assets|src)\/.+\.(?:js|css)$/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'js-css-cache',
              expiration: { maxEntries: 60, maxAgeSeconds: 60 * 60 * 24 * 7 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          // ── tRPC API: Network-only (always fresh data) ──
          {
            urlPattern: /\/api\/trpc\/.*/i,
            handler: 'NetworkOnly',
          },
          // ── Google OAuth: Network-only, NEVER cache ──
          // 🔧 FIX: /api/google-auth/redirect returns a 302, which the SW
          // was trying to cache as a "0" status response (opaque) and serving
          // a blank page on subsequent visits. This pattern must be matched
          // BEFORE the generic /api/* pattern below.
          {
            urlPattern: /\/api\/google-auth\/.*/i,
            handler: 'NetworkOnly',
          },
          // ── All other API routes: Network-only, NEVER cache ──
          // 🔧 ROOT CAUSE FIX: Previously used NetworkFirst with a 5-minute
          // cache fallback. This caused stale 404/error responses to be
          // served from the SW cache even after the server recovered.
          // Combined with HF Space CDN caching, this created prolonged
          // "/api/* returns 404" outages that persisted for 5+ minutes.
          // NetworkOnly ensures the SW always fetches from the network.
          {
            urlPattern: /\/api\/.*/i,
            handler: 'NetworkOnly',
          },
        ],
      },
      manifest: false, // Using custom manifest.webmanifest in public/
    }),
  ],
  server: {
    port: 3000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@contracts": path.resolve(__dirname, "./contracts"),
      "@db": path.resolve(__dirname, "./db"),
      "db": path.resolve(__dirname, "./db"),
    },
  },
  envDir: path.resolve(__dirname),
  build: {
    outDir: path.resolve(__dirname, "dist/public"),
    emptyOutDir: true,
    sourcemap: false,
    cssMinify: 'esbuild',
    target: 'es2022',
    reportCompressedSize: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('@trpc') || id.includes('@tanstack/react-query')) return 'trpc-vendor';
            if (id.includes('sonner') || id.includes('superjson')) return 'ui-vendor';
            if (id.includes('hls.js')) return 'hls-vendor';
            if (id.includes('@aws-sdk')) return 'aws-vendor';
            // 🚀 PERF (PSI 2026-12-28, unused JS −100 KiB): the old
            // 'radix-vendor' / 'lucide-vendor' rules merged EVERY @radix-ui
            // package and EVERY lucide icon into ONE chunk. Only
            // @radix-ui/react-slot is in the eager graph (shadcn Button), so
            // the whole ~37KB-brotli radix chunk was downloaded on first paint
            // while ~32KB of it (dialog/select/dropdown… used only by lazy
            // routes) was dead weight on every page. Without the rule,
            // Rollup places each module in the chunk of its real importers:
            // Slot inlines into the entry chunk (~2KB) and the rest ships
            // inside the lazy route chunks that actually use them. Same for
            // icons not used by the eager graph.
          }
        },
      },
      treeshake: {
        moduleSideEffects: false,
      },
    },
  },
});
