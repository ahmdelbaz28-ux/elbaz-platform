// Smoke test: run minified cache-nuke.js in a stubbed DOM environment and
// verify the recovery surface (globalThis.__nukeAndReload) still exists and
// the version check doesn't crash. Mirrors the browser boot order loosely —
// enough to catch terser mangling breakage.
const fs = require("node:fs");

const listeners = {};
const elbaz = {
  getElementById: () => null,
  createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, addEventListener() {} }),
  querySelectorAll: () => [],
  body: { appendChild() {} },
  documentElement: {},
  addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
  readyState: "loading",
};
globalThis.document = elbaz;
globalThis.window = { location: { reload() { throw new Error("reload must not fire in smoke test"); } }, addEventListener: (t) => { (listeners[t] ||= []).push(fn => fn); } };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.fetch = () => Promise.reject(new Error("offline (expected in smoke test)"));

const src = fs.readFileSync(process.argv[2], "utf-8");
try {
  (0, eval)(src);
} catch (err) {
  console.error("BOOT CRASH:", err);
  process.exit(1);
}
if (typeof globalThis.__nukeAndReload !== "function") {
  console.error("FAIL: __nukeAndReload missing after minified boot");
  process.exit(1);
}
// Fire the DOMContentLoaded listener (version check path) — must not throw.
for (const fns of listeners["DOMContentLoaded"] || []) {
  try { fns(); } catch (err) { console.error("DOMContentLoaded handler crashed:", err); process.exit(1); }
}
console.log("SMOKE OK — __nukeAndReload:", typeof globalThis.__nukeAndReload, "| listeners:", Object.keys(listeners).join(","));
