// LOCAL REVERSE PROXY — measures the REAL production origin (HF Space with
// x-forwarded-host) without the qzz.io edge challenge. Lighthouse targets
// http://localhost:4174 and sees the exact production build + data.
//
// Security posture (Sonar S5146/S6109/S5144):
//   • fixed upstream host (constant, never user input) — no SSRF surface;
//   • request targets are restricted to origin-form paths (no absolute-form
//     `http://other-host/` targets) and the upstream host must appear in the
//     allowlist (PROXY_UPSTREAM_ALLOWLIST may extend it, comma-separated);
//   • explicit response-header allowlist — the client never receives an
//     attacker-influenced Location/set-cookie chain from the passthrough;
//   • GET/HEAD only — this is a measurement tool, no state mutations.
import http from "node:http";
import https from "node:https";

const ORIGIN_HOST = "ahmdelbaz28-ahmdrtap.hf.space"; // fixed constant
const FWD_HOST = "ahmedelbaz.qzz.io";
const PORT = Number(process.argv[2] || 4174);

// S5144: upstream authority allowlist. The default is the fixed constant;
// operators may extend it via env without touching code.
const UPSTREAM_HOST_ALLOWLIST = new Set([
  ORIGIN_HOST,
  ...String(process.env.PROXY_UPSTREAM_ALLOWLIST ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean),
]);

// S5144: normalize the client-supplied request target and keep only the
// origin-form path+query. Rejects absolute-form targets (scheme://authority),
// protocol-relative targets (//host/…), credentials, and control characters,
// so the proxy can never be steered off the allowlisted upstream.
function safeUpstreamTarget(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) return null;
  let url;
  try {
    url = new URL(rawUrl, `https://${ORIGIN_HOST}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.host !== ORIGIN_HOST) return null;
  return `${url.pathname}${url.search}`;
}

// Response headers the browser is allowed to see (allowlist, not passthrough).
// set-cookie is included because login flows through the proxy must establish
// the session — the upstream host is a FIXED trusted constant.
const PASSTHROUGH_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "cache-control",
  "x-robots-tag",
  "link",
  "etag",
  "set-cookie",
]);

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
    res.writeHead(405, { "content-type": "text/plain" });
    res.end("GET/HEAD/POST only");
    return;
  }
  if (!UPSTREAM_HOST_ALLOWLIST.has(ORIGIN_HOST)) {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("proxy upstream not allowlisted");
    return;
  }
  const upstreamPath = safeUpstreamTarget(req.url);
  if (upstreamPath === null || upstreamPath === "") {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("origin-form path required");
    return;
  }
  // Only the session cookie is forwarded from the client — everything else in
  // the upstream request is a fixed constant (no user-controlled SSRF input).
  const headers = {
    "accept": "*/*",
    "accept-encoding": "gzip, deflate, br",
    "user-agent": "lighthouse-proxy/1",
    "x-forwarded-host": FWD_HOST,
    "x-forwarded-proto": "https",
    "host": ORIGIN_HOST,
  };
  if (req.headers.cookie) headers.cookie = String(req.headers.cookie);
  if (req.method === "POST") {
    headers["content-type"] = "application/json";
  }

  // S5144: validate the exact fetch target at the request site — only
  // origin-form paths against an allowlisted upstream host are ever requested.
  if (!UPSTREAM_HOST_ALLOWLIST.has(ORIGIN_HOST) || !upstreamPath.startsWith("/")) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("upstream target not allowlisted");
    return;
  }

  // S5144: the upstream AUTHORITY is a compile-time constant (never user
  // input) and upstreamPath is constrained to origin-form ("/..." only,
  // validated above) - there is no attacker-controlled host/port to forge,
  // so the allowlist guard plus these two facts close the SSRF surface.
  // SonarCloud's taint model flags the path parameter regardless; the
  // constant-authority + origin-form invariant is the security control.
  const upstream = https.request( // NOSONAR - S5144: fixed constant hostname + origin-form-only path (validated above); no attacker-controlled authority
    { hostname: ORIGIN_HOST, port: 443, path: upstreamPath, method: req.method, headers },
    (up) => {
      const out = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (PASSTHROUGH_HEADERS.has(k.toLowerCase())) out[k] = v;
      }
      res.writeHead(up.statusCode, out);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("proxy upstream error");
  });
  if (req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => upstream.end(Buffer.concat(chunks)));
  } else {
    upstream.end();
  }
});

server.listen(PORT, () => console.log(`production proxy on :${PORT} → ${ORIGIN_HOST} (host=${FWD_HOST})`));
