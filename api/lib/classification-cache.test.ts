/**
 * Pure tests for the classification cache (✅ review fix 2026-12-09: the old
 * inline cache keyed with Date.now() never hit its TTL and grew unbounded)
 * and for the extracted classification parser (S6594/S8786 fixes).
 */
import { describe, expect, it, vi } from "vitest";
import {
  CLASSIFICATION_CACHE_MAX,
  classificationCacheGet,
  classificationCacheKey,
  classificationCacheSet,
  classificationCacheSize,
} from "./classification-cache.js";
import { parseClassification } from "./chatbot-vision.js";

const RESULT = {
  isElectrical: true,
  program: "ETAP" as const,
  confidence: 0.9,
  evidence: ["load flow window"],
};

describe("classification-cache", () => {
  it("keys are content-addressed and stable", () => {
    const a = classificationCacheKey("data:image/png;base64,AAA");
    const b = classificationCacheKey("data:image/png;base64,AAA");
    const c = classificationCacheKey("data:image/png;base64,BBB");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });

  it("round-trips a result; misses return null", () => {
    const key = classificationCacheKey("frame-x");
    expect(classificationCacheGet(key)).toBeNull();
    classificationCacheSet(key, RESULT);
    expect(classificationCacheGet(key)).toEqual(RESULT);
  });

  it("expired entries are dropped on read", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
      const key = classificationCacheKey("frame-ttl");
      classificationCacheSet(key, RESULT);
      expect(classificationCacheGet(key)).toEqual(RESULT);
      // past the 10-minute TTL → miss
      vi.setSystemTime(new Date("2026-12-09T10:11:00Z"));
      expect(classificationCacheGet(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps size and evicts oldest entries (no unbounded growth)", () => {
    for (let i = 0; i < CLASSIFICATION_CACHE_MAX + 50; i++) {
      classificationCacheSet(classificationCacheKey(`frame-${i}`), RESULT);
    }
    expect(classificationCacheSize()).toBeLessThanOrEqual(CLASSIFICATION_CACHE_MAX);
    // newest entries survive; oldest evicted
    expect(classificationCacheGet(classificationCacheKey(`frame-${CLASSIFICATION_CACHE_MAX + 49}`))).toEqual(RESULT);
    expect(classificationCacheGet(classificationCacheKey("frame-0"))).toBeNull();
  });
});

describe("parseClassification", () => {
  it("parses a clean JSON answer", () => {
    const out = parseClassification('{"isElectrical": true, "program": "ETAP", "confidence": 0.9, "evidence": ["load flow window"]}');
    expect(out).toEqual({ isElectrical: true, program: "ETAP", confidence: 0.9, evidence: ["load flow window"] });
  });

  it("parses JSON embedded in chatter around it", () => {
    const out = parseClassification('Sure! Here is my analysis: {"isElectrical": false, "program": "Other", "confidence": 0.7, "evidence": ["spreadsheet"]} done.');
    expect(out.isElectrical).toBe(false);
    expect(out.program).toBe("Other");
  });

  it("falls back to keyword detection when no JSON is present", () => {
    const out = parseClassification("The screen shows a single line diagram with breakers and transformers");
    expect(out.isElectrical).toBe(true);
    expect(out.program).toBe("Other");
    expect(out.confidence).toBe(0.6);
    expect(out.evidence).toEqual(["keyword detection fallback"]);
  });

  it("falls back to non-electrical when keywords are absent", () => {
    const out = parseClassification("This is a photo of a cat on a keyboard");
    expect(out.isElectrical).toBe(false);
    expect(out.confidence).toBe(0.1);
    expect(out.evidence).toEqual([]);
  });

  it("normalizes unknown program names to Other", () => {
    const out = parseClassification('{"isElectrical": true, "program": "Excel", "confidence": 0.8, "evidence": []}');
    expect(out.program).toBe("Other");
    expect(out.isElectrical).toBe(true);
  });

  it("clamps out-of-range confidence values", () => {
    const hi = parseClassification('{"isElectrical": true, "program": "ETAP", "confidence": 7, "evidence": []}');
    expect(hi.confidence).toBe(1);
    const nan = parseClassification('{"isElectrical": true, "program": "ETAP", "confidence": "high", "evidence": []}');
    expect(nan.confidence).toBe(0.1);
  });

  it("drops non-string evidence entries", () => {
    const out = parseClassification('{"isElectrical": true, "program": "SKM", "confidence": 0.5, "evidence": ["bus ok", 42, null]}');
    expect(out.evidence).toEqual(["bus ok"]);
  });

  it("treats empty input as non-electrical fallback", () => {
    expect(parseClassification("").isElectrical).toBe(false);
  });
});
