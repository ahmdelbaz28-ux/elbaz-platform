import zlib from "node:zlib";

// Elbaz Platform — snapshot fetch (restore source resolver).
// Emits the newest valid gzipped SQL dump to stdout. Tries, in order:
//   1. Private `db-snapshots` branch: db-live-snapshot.sql.gz (rolling
//      snapshot written by snapshot-push.mjs every SNAPSHOT_INTERVAL_S)
//   2. Newest dated `db-backup-YYYYMMDD` release (the daily GitHub Action)
//   3. HF private dataset seed (last-resort 2026-12-15 full backup)
// Validates every candidate (gzip magic + CREATE TABLE present) before use.
// Never prints credentials; runs as the appuser inside the container.

const GH_TOKEN = process.env.SNAPSHOT_GH_TOKEN || "";
const HF_TOKEN = process.env.SNAPSHOT_HF_TOKEN || process.env.HF_TOKEN || "";
const REPO = process.env.SNAPSHOT_GH_REPO || "ahmdelbaz28-ux/elbaz-platform";
const SNAPSHOT_BRANCH = process.env.SNAPSHOT_GH_BRANCH || "db-snapshots";
const HF_SEED =
  process.env.SNAPSHOT_HF_SEED_URL ||
  "https://huggingface.co/datasets/ahmdelbaz28/elbaz-db-snapshots/resolve/main/seed-20261215.sql.gz";

const ghHeaders = {
  Authorization: `Bearer ${GH_TOKEN}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "elbaz-snapshot",
};

async function ghJson(url) {
  if (!GH_TOKEN) throw new Error("no GitHub token configured");
  const res = await fetch(url, { headers: ghHeaders });
  if (!res.ok) throw new Error(`GitHub ${url} -> ${res.status}`);
  return res.json();
}

async function downloadAsset(apiAssetUrl) {
  if (!GH_TOKEN) throw new Error("no GitHub token configured");
  const res = await fetch(apiAssetUrl, {
    headers: { ...ghHeaders, Accept: "application/octet-stream" },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`asset ${apiAssetUrl} -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchBranchSnapshot() {
  if (!GH_TOKEN) throw new Error("no GitHub token configured");
  const res = await fetch(
    `https://api.github.com/repos/${REPO}/contents/db-live-snapshot.sql.gz?ref=${SNAPSHOT_BRANCH}`,
    { headers: { ...ghHeaders, Accept: "application/vnd.github.raw" }, redirect: "follow" },
  );
  if (!res.ok) throw new Error(`branch snapshot -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchHfSeed() {
  if (!HF_TOKEN) throw new Error("no HF token configured");
  const res = await fetch(HF_SEED, {
    headers: { Authorization: `Bearer ${HF_TOKEN}` },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HF seed -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function validate(buf) {
  if (!buf || buf.length < 500) return "too small";
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) return "not gzip";
  try {
    const sql = zlib.gunzipSync(buf).toString("utf8");
    if (!sql.includes("CREATE TABLE")) return "no CREATE TABLE";
    return null;
  } catch {
    return "gunzip failed";
  }
}

const rels = await ghJson(
  `https://api.github.com/repos/${REPO}/releases?per_page=30`,
).catch((e) => {
  console.error(`[snapshot-fetch] releases list unavailable: ${e.message}`);
  return [];
});

const candidates = [];
candidates.push(["live-branch", fetchBranchSnapshot]);
const dated = rels
  .filter((r) => /^db-backup-\d{8}$/.test(r.tag_name) && (r.assets || []).length > 0)
  .sort((a, b) => b.tag_name.localeCompare(a.tag_name));
if (dated[0]) candidates.push([`dated-${dated[0].tag_name}`, async () => downloadAsset(dated[0].assets[0].url)]);
if (HF_TOKEN) candidates.push(["hf-seed", fetchHfSeed]);

for (const [name, source] of candidates) {
  try {
    const buf = await source();
    const err = validate(buf);
    if (err) {
      console.error(`[snapshot-fetch] candidate ${name}: INVALID (${err})`);
      continue;
    }
    console.error(`[snapshot-fetch] using source: ${name} (${buf.length} bytes gz)`);
    process.stdout.write(buf);
    process.exit(0);
  } catch (e) {
    console.error(`[snapshot-fetch] candidate ${name} failed: ${e.message}`);
  }
}

console.error("[snapshot-fetch] no valid snapshot source found");
process.exit(1);
