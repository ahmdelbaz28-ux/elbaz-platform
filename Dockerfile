# ✅ SECURITY FIX (audit run-1, fp Dockerfile.node22-alpine.mutable-base-tag):
# the production base image is pinned to an IMMUTABLE digest — a mutable tag is
# re-resolved by Docker Hub on every build, so an upstream tag-mutation or
# compromise silently ships into the production runtime (which holds the
# runtime env secrets). The digest is the multi-arch OCI index for node:22-alpine
# resolved 2026-11-25; updating the base = a reviewed, explicit commit.
# hadolint ignore=DL3006
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
WORKDIR /app

# ✅ FIX: Install dependencies with proper error handling.
# Previously, npm ci errors were silently swallowed by `|| true` patterns,
# causing the build to continue with broken/missing dependencies.
# Note: apk packages are pinned to major versions via Alpine 3.20 repos;
# pinning exact versions would break on Alpine point releases.
# hadolint ignore=DL3018
RUN apk add --no-cache ca-certificates git git-lfs tini mariadb mariadb-client

# Install Node.js dependencies FIRST (better Docker layer caching)
COPY package.json package-lock.json ./
# pipefail not supported in Alpine POSIX sh; npm ci is a single command with
# no pipes, so pipe failures are not a concern here.
# S6505: --ignore-scripts — runtime deps are pure JS (bcryptjs/mysql2/@aws-sdk);
# esbuild ships platform binaries via optionalDependencies, no install scripts needed.
# hadolint ignore=DL4006
RUN npm ci --ignore-scripts --prefer-offline --no-audit --no-fund && \
    echo "=== Dependencies installed ===" && \
    find node_modules -maxdepth 1 -type d | wc -l

# Copy source directories explicitly instead of `COPY . .` to satisfy
# SonarCloud docker:S6470 (recursive copy could leak secrets). The
# .dockerignore at the repo root also excludes .env*, .git*, infra/,
# docs/, etc. — these explicit COPYs are belt-and-braces.
COPY src/ ./src/
COPY api/ ./api/
COPY db/ ./db/
COPY public/ ./public/
COPY scripts/ ./scripts/
COPY contracts/ ./contracts/
COPY index.html vite.config.ts tsconfig*.json tailwind.config.js postcss.config.js capacitor.config.ts drizzle.config.ts vitest.config.ts ./

# LFS NOTE (2026-12-23): HF Spaces smudges LFS files in the build context, so
# the COPY above receives real binaries. The previous `git init && git lfs
# fetch --all && git lfs checkout` block here was a NO-OP (empty repo, no
# remote, every step `|| true`) that merely LOOKED like an LFS fix — one
# failed Space build shipped 131-byte pointers for public/videos/* while
# every image smudged fine, and nothing caught it. The REAL guard now runs
# after `npm run build` below: any surviving pointer FAILS the image build.

ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=1024"

# Build the frontend — fail fast if build fails.
# Create non-root user for security (merged into one RUN to reduce layers,
# per SonarCloud docker:S7031).
RUN set -e && \
    npm run build && \
    echo "=== Build complete ===" && \
    # ✅ LFS MATERIALIZE FALLBACK (2026-12-23): the Space build context has
    # repeatedly failed to materialize THIS ONE LFS object from Xet storage
    # (every image smudged fine; the mp4 vanished from the context entirely —
    # verified via the build log + production 404 with SPA-shell fallback
    # body). HF pre-receive also REJECTS plain binary pushes, so the file
    # must stay LFS. Root cure: if the build output lacks the real video,
    # fetch it from the Space's own public resolve endpoint (different serving
    # path than the build smudge; byte-identical object, sha-verified upstream).
    if [ ! -f dist/public/videos/login-bg.mp4 ] || [ "$(wc -c < dist/public/videos/login-bg.mp4)" -lt 100000 ]; then \
      echo "⚠️  login-bg.mp4 missing/pointer in build output — fetching from HF resolve fallback"; \
      mkdir -p dist/public/videos && \
      wget -q -O dist/public/videos/login-bg.mp4 \
        "https://huggingface.co/spaces/ahmdelbaz28/AHMDRTAP/resolve/main/public/videos/login-bg.mp4" \
        || { echo "❌ FATAL: resolve fallback failed"; exit 1; }; \
    fi && \
    # ✅ LFS POINTER GUARD (2026-12-23): a partial LFS smudge in the Space
    # build shipped pointer files (131B) instead of real assets — silent 404s
    # in production (the login background video). Any surviving Git-LFS
    # pointer in the build output now FAILS the image build loudly.
    if grep -rlI "git-lfs.github.com/spec" dist/public --include="*" >/dev/null 2>&1 || \
       grep -rl "git-lfs.github.com/spec" dist/public >/dev/null 2>&1; then \
      echo "❌ FATAL: Git-LFS pointers leaked into dist/public:" && \
      grep -rl "git-lfs.github.com/spec" dist/public && \
      exit 1; \
    fi && \
    if [ ! -f dist/public/videos/login-bg.mp4 ]; then \
      echo "❌ FATAL: dist/public/videos/login-bg.mp4 is MISSING from the build output"; \
      exit 1; \
    fi && \
    if [ "$(wc -c < dist/public/videos/login-bg.mp4)" -lt 100000 ]; then \
      echo "❌ FATAL: dist/public/videos/login-bg.mp4 is not a real video ($(wc -c < dist/public/videos/login-bg.mp4) bytes)"; \
      exit 1; \
    fi && \
    echo "✅ LFS guard passed: no pointers, login video present ($(wc -c < dist/public/videos/login-bg.mp4) bytes)" && \
    # ✅ SECURITY FIX (audit run-3, docker-scripts-not-in-runtime): the ops
    # scripts directory (E2E harnesses, live-probe tooling) was previously
    # shipped inside the PRODUCTION image and therefore into the public HF
    # Space. The build needs scripts/prebuild-guard.js (npm prebuild lifecycle)
    # but the runtime does not — delete it from the final filesystem.
    rm -rf /app/scripts && \
    addgroup -g 1001 -S appgroup && \
    adduser -S appuser -u 1001 -G appgroup && \
    chown -R appuser:appgroup /app
USER appuser

EXPOSE 7860
# Fail-secure: the container must always boot with production semantics
# (validated env, masked error messages) even if the Space secrets omit
# NODE_ENV. The CMD below runs tsx directly and does NOT set NODE_ENV,
# so without this line the image silently defaulted to development mode.
ENV NODE_ENV=production
# ✅ SECURITY FIX (audit run-3, docker-healthcheck-port-aware): the healthcheck
# hardcoded 7860 while the app honors env.PORT — a deployment that overrides
# PORT shipped an image whose own healthcheck always fails. Respect the env.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- "http://localhost:${PORT:-7860}/api/health" || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
# was: CMD ["npx", "tsx", "api/boot.ts"] (S8543 — no unpinned npx in prod);
# direct binary avoids on-demand package installs in the production image.
# ROOT CURE (2026-12-22): boot via db/entrypoint.sh — the DB orchestrator.
# It probes the managed DATABASE_URL first; when that is unreachable (e.g. the
# Aiven free tier was retired and the service powered off) it boots a fallback
# MariaDB inside the container, restores the newest snapshot (GitHub rolling
# snapshot -> dated backups -> HF seed), repoints DATABASE_URL at 127.0.0.1,
# and starts the rolling snapshot pusher. When a managed DB is reachable the
# script exec's the exact same tsx boot as before — zero behavior drift.
CMD ["sh", "db/entrypoint.sh"]
