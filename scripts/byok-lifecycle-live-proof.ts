/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  LIVE BYOK LIFECYCLE PROOF — the chatbot key-icon contract, end to end
 * ───────────────────────────────────────────────────────────────────────────
 *  Owner requirement (2026-12-03): "المستخدم يقدر من خلال علامة المفتاح يضيف
 *  api توكن الخاص ببروفايدر خاص به ويشتغل معاه بطريقة سليمة".
 *
 *  This proof exercises the REAL /api/user-ai-provider endpoints on
 *  production with the probe account, using a FAKE key (never a real secret):
 *    B1 GET  → catalog served, auth required
 *    B2 PUT  → save config (write-only key contract): response carries ONLY
 *              the masked ••••last4 preview — the plaintext key never returns
 *    B3 POST /test (saved) → server decrypts the stored ciphertext and makes
 *              the real outbound provider call; a fake key must yield the
 *              localized 401/403 verdict — proving the whole lane (decrypt →
 *              SSRF re-check → pinned fetch → status mapping) works
 *    B4 PATCH → kill-switch toggle works without touching the key
 *    B5 DELETE → config removed; GET shows null
 *  Exit 0 = every check passed.
 * ═══════════════════════════════════════════════════════════════════════════
 */

const BASE = process.env.LIVE_BASE_URL || "https://ahmedelbaz.qzz.io";
const PROBE_USER = process.env.PROBE_USER || "";
const PROBE_PASSWORD = process.env.PROBE_PASSWORD || "";

const H: Record<string, string> = {
  "Content-Type": "application/json",
  "X-Forwarded-Host": "ahmedelbaz.qzz.io",
  "X-Forwarded-Proto": "https",
};

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ""): void {
  const safeDetail = String(detail).replace(/\p{Cc}+/gu, " ");
  const suffix = safeDetail ? ` — ${safeDetail.slice(0, 200)}` : "";
  if (ok) {
    pass++;
    console.log(`  ✓ ${label}${suffix}`);
  } else {
    fail++;
    console.log(`  ✗ ${label}${suffix}`);
  }
}

/** Login the probe account → cookie jar string (same session a real user gets). */
async function loginProbe(): Promise<string> {
  if (!PROBE_USER || !PROBE_PASSWORD) {
    console.error("PROBE_USER / PROBE_PASSWORD secrets are missing — cannot authenticate the BYOK proof");
    process.exit(2);
  }
  const res = await fetch(`${BASE}/api/trpc/auth.login`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ json: { username: PROBE_USER, password: PROBE_PASSWORD, remember: false } }),
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status !== 200) {
    console.error(`probe login failed: HTTP ${res.status}`);
    process.exit(1);
  }
  const jar: string[] = [];
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") jar.push(...anyHeaders.getSetCookie());
  const sc = res.headers.get("set-cookie");
  if (sc && jar.length === 0) jar.push(sc);
  const pairs = jar.map((c) => c.split(";")[0]).filter(Boolean);
  if (pairs.length === 0) {
    console.error("probe login returned no session cookie");
    process.exit(1);
  }
  console.log(`  probe login OK (${pairs.length} cookie(s))`);
  return pairs.join("; ");
}

async function api(
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  timeoutMs = 45_000,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...H, Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown> | null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function main(): Promise<void> {
  console.log("=== LIVE BYOK lifecycle proof (fake key, real pipeline) ===");
  const cookie = await loginProbe();

  // B0 — clean slate: delete any leftover config from previous runs.
  await api("DELETE", "/api/user-ai-provider", cookie);

  // B1 — GET: auth lane + catalog.
  const get1 = await api("GET", "/api/user-ai-provider", cookie);
  check("B1 GET 200 with provider catalog", get1.status === 200 && Array.isArray(get1.json?.catalog) && get1.json.catalog.length >= 6, `providers=${Array.isArray(get1.json?.catalog) ? get1.json.catalog.length : 0}`);

  // B2 — PUT: save (write-only contract). Fake key — format-valid, not a real secret.
  const fakeKey = "elbaz-proof-fake-key-0001";
  const put = await api("PUT", "/api/user-ai-provider", cookie, {
    provider: "groq",
    baseUrl: "https://api.groq.com/openai/v1",
    modelId: "llama-3.3-70b-versatile",
    apiKey: fakeKey,
    enabled: true,
  });
  const cfg = put.json?.config ?? {};
  check("B2 PUT saved (success:true)", put.status === 200 && put.json?.success === true, `status=${put.status}`);
  check("B2 masked preview only (•••• + last4)", typeof cfg.keyPreview === "string" && cfg.keyPreview.startsWith("••••") && cfg.keyPreview.length === 8, `preview=${cfg.keyPreview}`);
  check("B2 plaintext key NEVER echoed", !JSON.stringify(put.json).includes(fakeKey));
  check("B2 provider+baseUrl+modelId persisted", cfg.provider === "groq" && String(cfg.baseUrl).includes("api.groq.com") && cfg.modelId === "llama-3.3-70b-versatile");

  // B2b — POST /models: the LIVE model-catalog endpoint. With the fake key the
  // provider must reject it → the endpoint answers 502 with the localized
  // verdict (proving the whole lane: inline key → SSRF re-check → pinned
  // fetch → status mapping) — and it must never echo the plaintext key.
  const models = await api("POST", "/api/user-ai-provider/models", cookie, {
    baseUrl: "https://api.groq.com/openai/v1",
    apiKey: fakeKey,
  }, 60_000);
  const modelsErr = String(models.json?.error ?? "");
  check("B2b POST /models reached the real provider (fake key → rejected)", models.status === 502 && /401|403|المفتاح/.test(modelsErr), `status=${models.status}`);
  check("B2b POST /models never echoes the plaintext key", !JSON.stringify(models.json ?? {}).includes(fakeKey));

  // B3 — POST /test on the SAVED config: decrypts + calls Groq for real.
  const test = await api("POST", "/api/user-ai-provider/test", cookie, undefined, 60_000);
  const t = test.json?.test ?? {};
  check("B3 TEST executed against the real provider", test.status === 200 && test.json?.success === true, `status=${test.status}`);
  check("B3 fake key gets localized 401/403 verdict (decrypt→outbound works)", t.ok === false && typeof t.error === "string" && /401|403|المفتاح/.test(t.error), `verdict=${t.error ?? t.error?.slice?.(0, 80)}`);
  check("B3 latency recorded", typeof t.latencyMs === "number");

  // B4 — PATCH: kill-switch toggle (key untouched).
  const patch = await api("PATCH", "/api/user-ai-provider", cookie, { enabled: false });
  check("B4 toggle enabled=false", patch.status === 200 && patch.json?.config?.enabled === false);
  const get2 = await api("GET", "/api/user-ai-provider", cookie);
  check("B4 key preview survives toggle (same last4)", get2.json?.config?.keyPreview === cfg.keyPreview);

  // B5 — DELETE: config removed.
  const del = await api("DELETE", "/api/user-ai-provider", cookie);
  const get3 = await api("GET", "/api/user-ai-provider", cookie);
  check("B5 DELETE + GET null", del.status === 200 && get3.json?.config === null);

  console.log(`\n=== BYOK proof: ${pass} passed, ${fail} failed ===`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("BYOK proof crashed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
