/**
 * BYOK ROOT-CURE VERIFICATION — runs the UPDATED production BYOK lanes
 * against bynara (env: BYOK_URL / BYOK_KEY). Never prints the key.
 * Verifies:
 *   1. listByokModels → full catalog (model dropdown backend)
 *   2. testByokProvider on the free model → ok (Test-connection backend)
 *   3. testByokProvider on a PAID model → actionable 402 message
 *   4. testByokProvider on a WRONG model id → actionable 404 message
 */
import { testByokProvider } from "../api/lib/chatbot-byok.js";
import { listByokModels } from "../api/lib/byok-model-catalog.js";

const baseUrl = process.env.BYOK_URL ?? "";
const apiKey = process.env.BYOK_KEY ?? "";

async function main(): Promise<void> {
  const models = await listByokModels({ baseUrl, apiKey });
  console.log("1) listByokModels:", JSON.stringify({ ok: models.ok, count: models.models.length, error: models.error }));

  const free = await testByokProvider({ baseUrl, apiKey, modelId: "glm-5.3-flash-free" });
  console.log("2) test FREE model:", JSON.stringify({ ok: free.ok, latencyMs: free.latencyMs, error: free.error ?? null }));

  const paid = await testByokProvider({ baseUrl, apiKey, modelId: "claude-opus-5" });
  console.log("3) test PAID model:", JSON.stringify({ ok: paid.ok, error: (paid.error ?? "").slice(0, 160) }));

  const wrong = await testByokProvider({ baseUrl, apiKey, modelId: "z-ai/glm-5.3-flash" });
  console.log("4) test WRONG id:", JSON.stringify({ ok: wrong.ok, error: (wrong.error ?? "").slice(0, 160) }));
}

void main();
