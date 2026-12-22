#!/bin/sh
# ─────────────────────────────────────────────────────────────────────────────
# Elbaz Platform — resilient DB boot orchestrator (ROOT CURE, 2026-12-22)
#
# Why this exists: the managed Aiven MySQL free tier was retired on 2026-12-21
# and the service powered off -> DNS dead -> every login/registration/health
# check failed platform-wide. The owner wants a free, self-contained runtime.
#
# What it does:
#   1. Probe the primary DATABASE_URL (the managed-DB Space secret).
#   2. Reachable   -> boot straight into the app (managed-DB path unchanged,
#                     zero behavior drift).
#   3. Unreachable -> boot a fallback MariaDB bound to 127.0.0.1 inside the
#                     container, provision the app DB + user, restore the
#                     newest available snapshot (GitHub db-snapshots branch ->
#                     dated db-backup releases -> HF private dataset seed),
#                     repoint DATABASE_URL at the loopback server, and start a
#                     snapshot pusher so a container restart never loses more
#                     than SNAPSHOT_INTERVAL_S seconds of data.
#
# Registered users are preserved: restore order always prefers the newest
# data, and the seed carries the full user table with bcrypt hashes intact.
# ─────────────────────────────────────────────────────────────────────────────
set -eu

APP_DIR="/app"
DATA_DIR="$APP_DIR/dbdata"
DB_NAME="defaultdb"
DB_USER="elbaz"
SOCKET="$DATA_DIR/mysql.sock"
SNAPSHOT_INTERVAL_S="${SNAPSHOT_INTERVAL_S:-900}"

# Random per-boot password for the loopback-only DB (traffic never leaves the
# container; the URL is rebuilt below, the value is never logged).
DB_PW="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"

log() { echo "[entrypoint] $(date -u '+%Y-%m-%dT%H:%M:%SZ') $*" >&2; }

# ── 1. probe the primary database (TCP only, ~6s worst case on dead DNS) ────
probe_primary_db() {
  [ -n "${DATABASE_URL:-}" ] || return 1
  node --input-type=module -e '
    import net from "node:net";
    let u;
    try {
      const raw = (process.env.DATABASE_URL || "").replace(/^mysql2:/, "http:").replace(/^mysql:/, "http:");
      u = new URL(raw);
    } catch { process.exit(1); }
    const s = net.connect({ host: u.hostname, port: Number(u.port || 3306), timeout: 6000 });
    const fail = () => { s.destroy(); process.exit(1); };
    s.on("error", fail);
    s.on("timeout", fail);
    s.on("connect", () => { s.end(); process.exit(0); });
  '
}

# ── 2. local fallback database ───────────────────────────────────────────────
run_install_db() {
  mariadb-install-db \
    --datadir="$DATA_DIR/mysql" \
    --auth-root-authentication-method=normal \
    --skip-test-db --skip-name-resolve \
    > "$DATA_DIR/install-db.log" 2>&1 \
    || { log "FATAL: mariadb-install-db failed"; cat "$DATA_DIR/install-db.log" >&2; exit 1; }
}

start_mariadbd() {
  mariadbd --no-defaults \
    --datadir="$DATA_DIR/mysql" \
    --socket="$SOCKET" \
    --port=3306 \
    --bind-address=127.0.0.1 \
    --skip-name-resolve \
    --performance-schema=off \
    --innodb-buffer-pool-size="${LOCAL_DB_BUFFER_POOL:-128M}" \
    --max-connections="${LOCAL_DB_MAX_CONNECTIONS:-50}" \
    --tmpdir="$DATA_DIR/tmp" \
    >> "$DATA_DIR/mariadb.out" 2>&1 &
  i=0
  while [ "$i" -lt 30 ]; do
    if mariadb --socket="$SOCKET" -u root -e "SELECT 1" >/dev/null 2>&1; then
      log "local MariaDB ready (waited ${i}s)"
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  log "local MariaDB did not become ready — recent server output:"
  tail -20 "$DATA_DIR/mariadb.out" >&2 || true
  return 1
}

start_local_db() {
  log "starting fallback MariaDB (loopback only)"
  mkdir -p "$DATA_DIR/tmp"

  # Fresh install uses 'normal' root auth (empty password, socket-local) rather
  # than the unix_socket plugin: alpine's default maps the OS username, and our
  # client runs as appuser while requesting root, so socket auth always denies.
  if [ ! -d "$DATA_DIR/mysql/mysql" ]; then
    run_install_db
  fi

  if ! start_mariadbd; then
    # Stale datadir from a boot that used the unix_socket auth method: the
    # server starts but every root auth is denied. Wipe and reinstall once.
    log "wiping datadir and reinstalling"
    pkill -f "mariadbd" 2>/dev/null || true
    sleep 2
    rm -rf "$DATA_DIR/mysql"
    run_install_db
    start_mariadbd || { log "FATAL: local MariaDB unusable"; exit 1; }
  fi

  # Provision the app database + user (loopback-only grants, random per-boot
  # password; the app reads it from the DATABASE_URL exported below).
  mariadb --socket="$SOCKET" -u root <<SQL
CREATE DATABASE IF NOT EXISTS defaultdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'elbaz'@'127.0.0.1' IDENTIFIED BY '$DB_PW';
CREATE USER IF NOT EXISTS 'elbaz'@'localhost' IDENTIFIED BY '$DB_PW';
GRANT ALL PRIVILEGES ON defaultdb.* TO 'elbaz'@'127.0.0.1';
GRANT ALL PRIVILEGES ON defaultdb.* TO 'elbaz'@'localhost';
FLUSH PRIVILEGES;
SQL
  log "app database + user provisioned"
}

# ── 3. snapshot restore (only when the schema is empty) ──────────────────────
restore_snapshot() {
  local_tables="$(mariadb --socket="$SOCKET" -u root -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$DB_NAME'")"
  if [ "${local_tables:-0}" -gt 0 ]; then
    log "schema already populated ($local_tables tables) — skipping restore"
    return 0
  fi
  log "fetching newest snapshot for restore"
  if node "$APP_DIR/db/snapshot-fetch.mjs" > "$DATA_DIR/restore.sql.gz" 2> "$DATA_DIR/snapshot-fetch.log"; then
    log "snapshot source validated — importing"
    if gunzip -c "$DATA_DIR/restore.sql.gz" | mariadb --socket="$SOCKET" -u root --default-character-set=utf8mb4 "$DB_NAME"; then
      log "snapshot restored OK"
    else
      log "WARN: snapshot import reported errors — see output above"
    fi
    rm -f "$DATA_DIR/restore.sql.gz"
  else
    log "WARN: no valid snapshot source — booting with empty DB; the app's ensureDatabase will recreate the schema (register a new admin via ADMIN_PASSWORD if needed). See snapshot-fetch.log:"
    tail -5 "$DATA_DIR/snapshot-fetch.log" >&2 || true
  fi
}

# ── 4. rolling snapshot pusher ───────────────────────────────────────────────
start_snapshot_loop() {
  if [ -z "${SNAPSHOT_GH_TOKEN:-}" ]; then
    log "WARN: SNAPSHOT_GH_TOKEN not set — rolling snapshot pusher disabled"
    return 0
  fi
  (
    # ✅ ROOT-CURE (2026-12-22): push IMMEDIATELY after boot (protects any data
    # written between the last snapshot and a crash) and mirror the pusher's
    # output to stderr so failures are visible in the HF run logs.
    node "$APP_DIR/db/snapshot-push.mjs" 2>&1 | tee -a "$DATA_DIR/snapshot-push.log" >&2 || true
    while true; do
      sleep "$SNAPSHOT_INTERVAL_S"
      node "$APP_DIR/db/snapshot-push.mjs" 2>&1 | tee -a "$DATA_DIR/snapshot-push.log" >&2 || true
    done
  ) &
  log "snapshot pusher started (immediate + every ${SNAPSHOT_INTERVAL_S}s)"
}

# ── main ─────────────────────────────────────────────────────────────────────
mkdir -p "$DATA_DIR/tmp"
if probe_primary_db; then
  log "primary database reachable — booting against it (no fallback needed)"
else
  log "primary database unreachable — engaging local fallback DB"
  start_local_db
  restore_snapshot
  export DATABASE_URL="mysql://${DB_USER}:${DB_PW}@127.0.0.1:3306/${DB_NAME}"
  start_snapshot_loop
fi

cd "$APP_DIR"
exec ./node_modules/.bin/tsx api/boot.ts
