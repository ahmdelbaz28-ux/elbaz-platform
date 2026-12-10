import { describe, expect, it } from "vitest";
import { filterModelIds, isFreshCatalog, isFreeModelId, MAX_VISIBLE_MODELS, sortModelsFreeFirst } from "./byok-model-list";

describe("filterModelIds", () => {
  it("returns the first models when the query is empty", () => {
    expect(filterModelIds(["a", "b", "c"], "")).toEqual(["a", "b", "c"]);
  });

  it("matches case-insensitively on a substring", () => {
    const models = ["deepseek/deepseek-chat", "meta-llama/Llama-3.3-70b", "gpt-4o-mini"];
    expect(filterModelIds(models, "DEEPSEEK")).toEqual(["deepseek/deepseek-chat"]);
    expect(filterModelIds(models, "llama")).toEqual(["meta-llama/Llama-3.3-70b"]);
  });

  it("returns an empty list when nothing matches", () => {
    expect(filterModelIds(["gpt-4o"], "zzz-not-here")).toEqual([]);
  });

  it("caps the rendered rows so a huge catalog cannot lock the UI", () => {
    const many = Array.from({ length: MAX_VISIBLE_MODELS + 50 }, (_, i) => `model-${i}`);
    expect(filterModelIds(many, "")).toHaveLength(MAX_VISIBLE_MODELS);
    expect(filterModelIds(many, "model-")).toHaveLength(MAX_VISIBLE_MODELS);
  });
});

describe("isFreshCatalog", () => {
  it("is false when nothing was fetched yet", () => {
    expect(isFreshCatalog(null, Date.now(), 60_000)).toBe(false);
  });

  it("is true inside the TTL window", () => {
    const now = 1_000_000;
    expect(isFreshCatalog(now - 30_000, now, 60_000)).toBe(true);
  });

  it("is false once the TTL expired", () => {
    const now = 1_000_000;
    expect(isFreshCatalog(now - 120_000, now, 60_000)).toBe(false);
  });
});

// ── ✅ FREE-FIRST BROWSER ORDER (owner requirement 2026-12-11): a key with
// an empty credit balance can only run the free lane, so the picker must
// surface “-free”/“:free” ids first — picking from the top can no longer hit
// the 402 credit wall that read as “التوكن مش شغال”.
describe("isFreeModelId / sortModelsFreeFirst", () => {
  it("detects the OpenRouter ':free' and router '-free' suffixes", () => {
    expect(isFreeModelId("google/gemini-2.0-flash-exp:free")).toBe(true);
    expect(isFreeModelId("glm-5.3-flash-free")).toBe(true);
    expect(isFreeModelId("mistral-medium-free")).toBe(true);
    expect(isFreeModelId("MUSE-EMBER-1.1-FREE")).toBe(true); // case-insensitive
  });

  it("never flags mid-string or unrelated ids", () => {
    expect(isFreeModelId("freedom-7b")).toBe(false);
    expect(isFreeModelId("free-tier-proxy")).toBe(false);
    expect(isFreeModelId("glm-5.3-flash")).toBe(false);
    expect(isFreeModelId("claude-opus-5")).toBe(false);
  });

  it("reorders free models first while keeping each group's order", () => {
    const input = ["claude-opus-5", "glm-5.3-flash-free", "qwen3.8-flash", "mistral-medium-free"];
    expect(sortModelsFreeFirst(input)).toEqual(["glm-5.3-flash-free", "mistral-medium-free", "claude-opus-5", "qwen3.8-flash"]);
  });

  it("does not mutate the input array", () => {
    const input = ["b-free", "a"];
    sortModelsFreeFirst(input);
    expect(input).toEqual(["b-free", "a"]);
  });

  it("returns the same order when there are no free ids", () => {
    expect(sortModelsFreeFirst(["a", "b"])).toEqual(["a", "b"]);
  });
});
