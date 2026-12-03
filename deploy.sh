#!/bin/bash
set -e

# ✅ FIX: Use dynamic script directory instead of hardcoded path.
# Previously: cd /home/z/my-project/elbaz-platform (hardcoded, breaks on other machines)
# Now: cd to the directory where this script lives
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

echo "=== Current directory ==="
pwd
echo "=== Git remote ==="
git remote -v
echo "=== Git status (before add) ==="
git status --short

echo "=== Configuring git user ==="
git config user.email "ahmdelbaz28@users.noreply.github.com"
git config user.name "ahmdelbaz28-ux"

echo "=== Staging changes (explicit paths, never a blind add of everything) ==="
# ✅ PRODUCTION-READINESS (audit 2026-11-30, deploy-sh-blind-add): `git add -A`
# shipped ANY untracked file in the worktree — a misnamed .env or a stray
# credentials dump would go straight to the repo. Stage the known source
# surfaces only; anything else must be added deliberately.
git add api src public db contracts scripts tests infra docs \
        package.json package-lock.json vite.config.ts vitest.config.ts \
        playwright.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json \
        tsconfig.server.json index.html Dockerfile .dockerignore .github

echo "=== Secret gate on staged diff ==="
# ✅ PRODUCTION-READINESS (audit 2026-11-30): a token-like string in the
# STAGED additions fails the deploy before anything is committed.
# ✅ SECURITY FIX (cfskill audit run-3, U6-04): the pattern families actually
# used by this platform's providers (Resend re_, Groq gsk_, NVIDIA nvapi-,
# Modal modal-, credentialed mysql:// URLs, Paymob secret keys) are covered
# too — the original gate missed the four providers the app calls the most.
if git diff --cached -U0 --no-color | grep -EIn 'github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{10,}|hf_[A-Za-z0-9]{20,}|cfut_[A-Za-z0-9_]{10,}|sk-or-v1-[A-Za-z0-9_-]{10,}|sk-ant-[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|egy_sk_[a-z]+_[A-Za-z0-9]{10,}|re_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|nvapi-[A-Za-z0-9_-]{20,}|modal-[A-Za-z0-9]{10,}|mysql:\/\/[^"'"'"'[:space:]]+:[^"'"'"'[:space:]]+@|fx_secret_key_[A-Za-z0-9]{10,}'; then
  echo "FATAL: token-like string staged — remove it before committing." >&2
  git reset >/dev/null
  exit 1
fi
echo "No token-like strings in staged additions."

echo "=== Git status (after add) ==="
git status --short

echo "=== Committing ==="
git commit -m "fix: resolve critical build failures - broken imports, stale lockfile, silent npm errors

Root causes fixed:
1. api/queries/connection.ts: wrong import path ./env.js -> ../lib/env.js
2. api/promo-router.ts: 3 wrong imports using ../ instead of ./
3. package-lock.json: stale v14 vs package.json v16, missing rate-limiter-flexible
4. Dockerfile: pipe to tail silently swallowed npm ci exit codes

Preventive guards added:
- prebuild-guard.js: auto-validates lockfile sync, import paths, critical files
- Dockerfile: set -o pipefail, import guard, startup guard, node_modules verify
- .dockerignore: exclude unnecessary files from Docker context"

echo "=== Pushing to GitHub ==="
git push origin main

echo "=== Done! ==="
