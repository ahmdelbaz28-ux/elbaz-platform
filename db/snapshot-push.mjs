// Elbaz Platform — rolling snapshot pusher (root cure 2026-12-22).
// Dumps the (fallback-local) database and upserts it as a single committed
// file `db-live-snapshot.sql.gz` on the private `db-snapshots` branch of the
// platform repo (GitHub Releases went immutable account-wide 2026-12, so a
// plain branch blob is the reliable store). Runs every SNAPSHOT_INTERVAL_S
// from db/entrypoint.sh so a container restart restores at most that many
// seconds of data. Never logs credentials or dump contents.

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

function ghRaw(method, url, bodyJson) {
  // Body is piped via STDIN (`--data-binary @-`), never passed as an argv —
  // a 500KB base64 snapshot blows the single-argument limit (E2BIG).
  return execFileSync(
    "curl",
    [
      "-sS",
      "--max-time",
      "120",
      "-X",
      method,
      ...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
      url,
      ...(bodyJson ? ["--data-binary", "@-"] : []),
    ],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      ...(bodyJson ? { input: bodyJson } : {}),
    },
  );
}

function ghJson(method, url, body) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = ghRaw(method, url, body ? JSON.stringify(body) : null);
      if (!res.trim()) return null;
      return JSON.parse(res);
    } catch (e) {
      if (attempt === 3) throw new Error(`${method} ${url}: ${e.message}`);
      sleepSync(1500);
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  const ref = ghJson("GET", `${API}/git/ref/heads/${BRANCH}`);
  if (!ref || ref.message) {
    const main = ghJson("GET", `${API}/git/ref/heads/main`);
    ghJson("POST", `${API}/git/refs`, {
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
  const existing = ghJson("GET", `${API}/contents/${FILE}?ref=${BRANCH}`);
  ghJson("PUT", `${API}/contents/${FILE}`, {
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
