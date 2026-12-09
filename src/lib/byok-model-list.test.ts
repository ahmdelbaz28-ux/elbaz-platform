import { describe, expect, it } from "vitest";
import { filterModelIds, isFreshCatalog, MAX_VISIBLE_MODELS } from "./byok-model-list";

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
