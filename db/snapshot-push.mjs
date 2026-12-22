// Elbaz Platform — rolling snapshot pusher (root cure 2026-12-22).
// Dumps the (fallback-local) database and upserts it as a single committed
// file `db-live-snapshot.sql.gz` on the private `db-snapshots` branch of the
// platform repo (GitHub Releases went immutable account-wide 2026-12, so a
// plain branch blob is the reliable store). Runs every SNAPSHOT_INTERVAL_S
// from db/entrypoint.sh so a container restart restores at most that many
// seconds of data. Never logs credentials or dump contents.
//
// ✅ ROOT-CURE (2026-12-22, live run): the GitHub layer used execFileSync
// ("curl") — and the runtime image has NO curl binary (the Dockerfile installs
// mariadb/mariadb-client/git/tini only), so every push died with
// `spawnSync curl ENOENT` AFTER the dump succeeded. The container went without
// any rolling snapshot while looking healthy. Rewritten on Node's built-in
// fetch: no external binary, no subprocess, and the 500KB base64 body travels
// inside the request — the old E2BIG argv constraint disappears entirely.

import { execFileSync } from "node:child_process";
import zlib from "node:zlib";

const GH_TOKEN = process.env.SNAPSHOT_GH_TOKEN || "";
const REPO = process.env.SNAPSHOT_GH_REPO || "ahmdelbaz28-ux/elbaz-platform";
const API = `https://api.github.com/repos/${REPO}`;
const BRANCH = process.env.SNAPSHOT_GH_BRANCH || "db-snapshots";
const FILE = "db-live-snapshot.sql.gz";

const headers = {
  Authorization: `Bearer ${GH_TOKEN}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "elbaz-snapshot",
  "Content-Type": "application/json",
};

function die(msg) {
  console.error(`[snapshot-push] ${new Date().toISOString()} FAIL: ${msg}`);
  process.exit(1);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** GitHub REST call over fetch (3 attempts, exponential-ish backoff).
 *  Returns the parsed JSON body (or null for an empty 2xx). A 4xx/5xx with a
 *  JSON body still RESOLVES (callers branch on `body.message`, same contract
 *  as the old ghJson); only transport-level failures throw. */
async function ghApi(method, url, body) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "follow",
        signal: AbortSignal.timeout(120_000),
      });
      const text = await res.text();
      if (!text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`${method} ${url}: non-JSON response (HTTP ${res.status}, ${text.slice(0, 80)}...)`);
      }
    } catch (e) {
      lastErr = e;
      if (attempt === 3) throw new Error(`${method} ${url}: ${e.message}`);
      sleepSync(1500 * attempt);
    }
  }
  throw new Error(`${method} ${url}: ${lastErr?.message ?? "unreachable"}`);
}

if (!GH_TOKEN) die("SNAPSHOT_GH_TOKEN not set");
if (!process.env.DATABASE_URL) die("DATABASE_URL not set");

// ── 1. dump the database ────────────────────────────────────────────────────
// Alpine ships the mysqldump symlink; some distros only ship mariadb-dump.
function resolveDumpBinary() {
  for (const bin of ["mysqldump", "mariadb-dump"]) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {
      // not present — try the next name
    }
  }
  throw new Error("neither mysqldump nor mariadb-dump found in PATH");
}

const dbUrl = new URL(process.env.DATABASE_URL.replace(/^mysql2:/, "mysql:"));
const dbName = (dbUrl.pathname || "/defaultdb").replace(/^\//, "");
const dumpBinary = resolveDumpBinary();
const dumpArgs = [
  "-h",
  dbUrl.hostname,
  "-P",
  dbUrl.port || "3306",
  "-u",
  decodeURIComponent(dbUrl.username),
  `-p${decodeURIComponent(dbUrl.password)}`,
  "--single-transaction",
  "--quick",
  "--no-tablespaces",
  "--default-character-set=utf8mb4",
  dbName,
];
let sql;
try {
  const buf = execFileSync(dumpBinary, dumpArgs, {
    maxBuffer: 512 * 1024 * 1024,
    encoding: "buffer",
  });
  sql = buf.toString("utf8");
} catch (e) {
  die(`mysqldump failed: ${e.message}`);
}
if (!sql.includes("CREATE TABLE")) die("dump produced no CREATE TABLE — refusing to upload");
const gz = zlib.gzipSync(Buffer.from(sql, "utf8"));
console.error(
  `[snapshot-push] ${new Date().toISOString()} dump ok (${Math.round(gz.length / 1024)} KB gz)`,
);

// ── 2. ensure the private snapshots branch exists ───────────────────────────
try {
  const ref = await ghApi("GET", `${API}/git/ref/heads/${BRANCH}`);
  if (!ref || ref.message) {
    const main = await ghApi("GET", `${API}/git/ref/heads/main`);
    await ghApi("POST", `${API}/git/refs`, {
      ref: `refs/heads/${BRANCH}`,
      sha: main.object.sha,
    });
    console.error(`[snapshot-push] created branch ${BRANCH}`);
  }
} catch (e) {
  die(`branch ensure failed: ${e.message}`);
}

// ── 3. upsert the snapshot file on the branch ───────────────────────────────
try {
  const existing = await ghApi("GET", `${API}/contents/${FILE}?ref=${BRANCH}`);
  await ghApi("PUT", `${API}/contents/${FILE}`, {
    message: `chore(db-snapshot): rolling snapshot ${new Date().toISOString()}`,
    content: gz.toString("base64"),
    branch: BRANCH,
    ...(existing && existing.sha ? { sha: existing.sha } : {}),
  });
  console.error(
    `[snapshot-push] ${new Date().toISOString()} committed ${FILE} (${Math.round(gz.length / 1024)} KB) on ${BRANCH}`,
  );
} catch (e) {
  die(`snapshot commit failed: ${e.message}`);
}
