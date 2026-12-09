import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Mocks (same hoisted pattern as user-ai-provider-router.test.ts) ──
const resolveOptionalUser = vi.hoisted(() => vi.fn());
vi.mock("./context", () => ({ resolveOptionalUser }));

const getDb = vi.hoisted(() => vi.fn());
vi.mock("./queries/connection", () => ({ getDb }));

const listByokModels = vi.hoisted(() => vi.fn());
const getUserByokTarget = vi.hoisted(() => vi.fn());
vi.mock("./lib/byok-model-catalog", () => ({ listByokModels, getUserByokTarget }));

const getUserByokConfig = vi.hoisted(() => vi.fn());
const testByokProvider = vi.hoisted(() => vi.fn());
vi.mock("./lib/chatbot-byok", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/chatbot-byok")>();
  return { ...actual, getUserByokConfig, testByokProvider };
});

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("./lib/logger", () => ({ logger }));

import { userAiProviderRouter } from "./user-ai-provider-router";

const INLINE_KEY = "sk-inline-user-key-0001";
const SAVED_KEY = "stored-key-abcdef";

beforeEach(() => {
  resolveOptionalUser.mockReset().mockResolvedValue({ id: 42, role: "user" });
  listByokModels.mockReset().mockResolvedValue({ ok: true, models: ["gpt-4o-mini", "gpt-4o"], latencyMs: 42 });
  getUserByokTarget.mockReset();
});

describe("POST /api/user-ai-provider/models — live model catalog", () => {
  it("requires authentication", async () => {
    resolveOptionalUser.mockResolvedValue(null);
    const res = await userAiProviderRouter.request("/models", { method: "POST" });
    expect(res.status).toBe(401);
    expect(listByokModels).not.toHaveBeenCalled();
  });

  it("lists the provider's LIVE models with the inline key and never echoes it", async () => {
    const res = await userAiProviderRouter.request("/models", {
      method: "POST",
      body: JSON.stringify({ baseUrl: "https://api.openai.com/v1", apiKey: INLINE_KEY }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; models: string[]; count: number };
    expect(body.success).toBe(true);
    expect(body.models).toEqual(["gpt-4o-mini", "gpt-4o"]);
    expect(body.count).toBe(2);
    expect(listByokModels).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://api.openai.com/v1", apiKey: INLINE_KEY }),
    );
    expect(JSON.stringify(body)).not.toContain(INLINE_KEY);
  });

  it("uses the STORED key (decrypted server-side) when no key is sent", async () => {
    getUserByokTarget.mockResolvedValue({ baseUrl: "https://api.groq.com/openai/v1", apiKey: SAVED_KEY, modelId: "m" });
    const res = await userAiProviderRouter.request("/models", { method: "POST" });
    expect(res.status).toBe(200);
    expect(listByokModels).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://api.groq.com/openai/v1", apiKey: SAVED_KEY }),
    );
    const raw = await res.text();
    expect(raw).not.toContain(SAVED_KEY);
  });

  it("404s when there is no stored key and the user sent none", async () => {
    getUserByokTarget.mockResolvedValue(null);
    const res = await userAiProviderRouter.request("/models", { method: "POST" });
    expect(res.status).toBe(404);
    expect(listByokModels).not.toHaveBeenCalled();
  });

  it("blocks an internal target (SSRF guard) before any outbound call", async () => {
    const res = await userAiProviderRouter.request("/models", {
      method: "POST",
      body: JSON.stringify({ baseUrl: "http://169.254.169.254/v1", apiKey: INLINE_KEY }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(listByokModels).not.toHaveBeenCalled();
  });

  it("requires the provider URL when a key is supplied", async () => {
    const res = await userAiProviderRouter.request("/models", {
      method: "POST",
      body: JSON.stringify({ apiKey: INLINE_KEY }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(listByokModels).not.toHaveBeenCalled();
  });

  it("rejects a too-short inline key", async () => {
    const res = await userAiProviderRouter.request("/models", {
      method: "POST",
      body: JSON.stringify({ baseUrl: "https://api.openai.com/v1", apiKey: "abc" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(listByokModels).not.toHaveBeenCalled();
  });

  it("surfaces a provider failure as 502 with the localized verdict", async () => {
    listByokModels.mockResolvedValue({
      ok: false,
      models: [],
      latencyMs: 30,
      error: "المفتاح غير صالح أو غير مصرح به (401/403)",
    });
    const res = await userAiProviderRouter.request("/models", {
      method: "POST",
      body: JSON.stringify({ baseUrl: "https://api.openai.com/v1", apiKey: INLINE_KEY }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain("401");
    expect(JSON.stringify(body)).not.toContain(INLINE_KEY);
  });
});
