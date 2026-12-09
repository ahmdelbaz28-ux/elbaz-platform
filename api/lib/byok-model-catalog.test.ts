import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Mocks: the network + DB lanes are the ONLY thing stubbed here ──
const pinnedPublicFetch = vi.hoisted(() => vi.fn());
vi.mock("./public-url-dispatcher", () => ({ pinnedPublicFetch }));

const isPublicProviderUrl = vi.hoisted(() => vi.fn(() => true));
vi.mock("./ai-router", () => ({ isPublicProviderUrl }));

const getDb = vi.hoisted(() => vi.fn());
vi.mock("../queries/connection.js", () => ({ getDb }));

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("./logger", () => ({ logger }));

import { encryptByokKey } from "./byok-crypto";
import { getUserByokTarget, listByokModels, normalizeModelIds } from "./byok-model-catalog";

beforeEach(() => {
  pinnedPublicFetch.mockReset();
  isPublicProviderUrl.mockReset().mockReturnValue(true);
  getDb.mockReset();
});

describe("normalizeModelIds", () => {
  it("reads the OpenAI shape { data: [{ id }] }", () => {
    expect(normalizeModelIds({ data: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }] })).toEqual(["gpt-4o", "gpt-4o-mini"]);
  });

  it("reads the Gemini shape { models: [{ name }] }", () => {
    expect(normalizeModelIds({ models: [{ name: "gemini-2.0-flash" }] })).toEqual(["gemini-2.0-flash"]);
  });

  it("strips the provider-wide 'models/' prefix (Gemini native catalogs)", () => {
    expect(
      normalizeModelIds({ models: [{ name: "models/gemini-2.0-flash" }, { name: "models/gemini-2.5-pro" }] }),
    ).toEqual(["gemini-2.0-flash", "gemini-2.5-pro"]);
  });

  it("never strips a prefix from a MIXED list", () => {
    expect(normalizeModelIds({ data: [{ id: "models/a" }, { id: "b" }] })).toEqual(["b", "models/a"]);
  });

  it("dedups and sorts", () => {
    expect(normalizeModelIds({ data: [{ id: "b" }, { id: "a" }, { id: "b" }] })).toEqual(["a", "b"]);
  });

  it("ignores junk payloads", () => {
    expect(normalizeModelIds(null)).toEqual([]);
    expect(normalizeModelIds("nope")).toEqual([]);
    expect(normalizeModelIds({ data: "not-an-array" })).toEqual([]);
    expect(normalizeModelIds({ data: [null, 42, { nope: 1 }] })).toEqual([]);
  });

  it("caps the catalog size", () => {
    const many = Array.from({ length: 900 }, (_, i) => `m-${i}`);
    expect(normalizeModelIds({ data: many.map((id) => ({ id })) })).toHaveLength(500);
  });
});

describe("listByokModels", () => {
  it("fetches {baseUrl}/models with the user's key and returns the live ids", async () => {
    pinnedPublicFetch.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: "llama-3.3-70b-versatile" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const result = await listByokModels({ baseUrl: "https://api.groq.com/openai/v1/", apiKey: "user-key-123456" });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["llama-3.3-70b-versatile"]);
    const [url, init] = pinnedPublicFetch.mock.calls[0] as [string, { headers: Record<string, string>; redirect?: string }];
    expect(url).toBe("https://api.groq.com/openai/v1/models");
    expect(init.headers.Authorization).toBe("Bearer user-key-123456");
    // No redirect may be followed past the SSRF guard.
    expect(init.redirect).toBe("error");
  });

  it("maps a 401 into the localized verdict and returns NO models", async () => {
    pinnedPublicFetch.mockResolvedValue(new Response("unauthorized", { status: 401 }));
    const result = await listByokModels({ baseUrl: "https://api.groq.com/openai/v1", apiKey: "bad-key" });
    expect(result.ok).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.error).toContain("401");
  });

  it("maps a 404 into the 'no discovery support' verdict", async () => {
    pinnedPublicFetch.mockResolvedValue(new Response("not found", { status: 404 }));
    const result = await listByokModels({ baseUrl: "https://api.example.com/v1", apiKey: "k-123456" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("404");
  });

  it("refuses a non-public target BEFORE any outbound request", async () => {
    isPublicProviderUrl.mockReturnValue(false);
    const result = await listByokModels({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: "k-123456" });
    expect(result.ok).toBe(false);
    expect(pinnedPublicFetch).not.toHaveBeenCalled();
  });

  it("reports an empty catalog without pretending it succeeded", async () => {
    pinnedPublicFetch.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const result = await listByokModels({ baseUrl: "https://api.example.com/v1", apiKey: "k-123456" });
    expect(result.ok).toBe(false);
    expect(result.models).toEqual([]);
  });
});

describe("getUserByokTarget", () => {
  function fakeDb(rows: unknown[]) {
    getDb.mockReturnValue({
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => rows }),
        }),
      }),
    });
  }

  it("decrypts the stored key server-side for the saved-key path", async () => {
    const enc = encryptByokKey("stored-user-key-9876");
    fakeDb([{ baseUrl: "https://api.groq.com/openai/v1/", apiKeyEnc: enc, modelId: "m" }]);
    const target = await getUserByokTarget(42);
    expect(target).toEqual({ baseUrl: "https://api.groq.com/openai/v1", apiKey: "stored-user-key-9876", modelId: "m" });
  });

  it("returns null when no row exists", async () => {
    fakeDb([]);
    expect(await getUserByokTarget(42)).toBeNull();
  });

  it("returns null when the stored ciphertext is corrupt (fail-closed)", async () => {
    fakeDb([{ baseUrl: "https://api.groq.com/openai/v1", apiKeyEnc: "v1.broken", modelId: "m" }]);
    expect(await getUserByokTarget(42)).toBeNull();
  });
});
