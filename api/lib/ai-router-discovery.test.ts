import { describe, expect, it, vi } from "vitest";

// ═══════════════════════════════════════════════════════════════════════════
// ✅ ROOT-CURE REGRESSION (2026-12-11, at-rest v24 × discovery): the boot
// discovery used to dial providers with the ENCRYPTED at-rest key — every
// auth-required /models endpoint (groq, bynara) answered 401, the provider
// was marked dead and its 10-minute auth cooldown skipped the lane after
// every boot. The open-catalog providers (kilo/nvidia/openrouter — public
// GET /models) masked the bug for weeks. This pins the
// decrypt-at-the-data-access-boundary contract.
// ═══════════════════════════════════════════════════════════════════════════
const discoveryFetches = vi.hoisted(() => [] as { url: string; auth?: string }[]);
vi.mock("./public-url-dispatcher.js", () => ({
  pinnedPublicFetch: vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    discoveryFetches.push({ url, auth: init?.headers?.["Authorization"] });
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "glm-5.3-flash-free", context_window: 200000, input_idr_per_1k: 0.19, output_idr_per_1k: 0.62, vision: true }] }),
    } as unknown as Response;
  }),
}));

const discoverySelectQueue = vi.hoisted(() => [] as unknown[][]);
vi.mock("../queries/connection.js", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: async () => discoverySelectQueue.shift() ?? [],
        limit: async () => discoverySelectQueue.shift() ?? [],
      }),
    }),
    insert: () => ({ values: async () => [{}] }),
    update: () => ({ set: () => ({ where: async () => [{ affectedRows: 1 }] }) }),
  }),
}));

import { discoverAllProviders, resetDiscoveredModelRegistry } from "./ai-router.js";
import { encryptPlatformAiKeyAtRest } from "./byok-crypto.js";

describe("discoverAllProviders — decrypts at-rest keys before dialing", () => {
  it("sends the PLAINTEXT key (never the v1. ciphertext) to the provider", async () => {
    resetDiscoveredModelRegistry();
    discoveryFetches.length = 0;
    const stored = encryptPlatformAiKeyAtRest("sk-live-plain-byok-123");
    discoverySelectQueue.push(
      [{ id: 42, slug: "bynara", baseUrl: "https://router.bynara.id/v1", apiKey: stored, enabled: true, priority: 15 }],
      [], // no existing aiModels rows → insert branch
    );
    await discoverAllProviders();
    expect(discoveryFetches).toHaveLength(1);
    expect(discoveryFetches[0]!.url).toBe("https://router.bynara.id/v1/models");
    expect(discoveryFetches[0]!.auth).toBe("Bearer sk-live-plain-byok-123");
    expect(discoveryFetches[0]!.auth).not.toContain("v1.");
  });
});
