import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nonStreamPersistDeadlineMs,
  streamPersistDeadlineMs,
  streamRoundGapMs,
  VISION_READ_BUDGET_MS,
} from "./chatbot-deadlines.js";

/**
 * Pure deadline policy (2026-12-11 vision-awareness root-cure): a vision
 * round pays the PASS-1 image read first, so vision requests must get the
 * read budget ON TOP of the mode's base persistence window — otherwise an
 * instant+vision request burns its whole budget inside round 1 and the user
 * sees the soft-busy copy while plain text sails through.
 */
describe("chatbot-deadlines", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("text requests keep the historical mode deadlines (instant 55s / thinking 100s)", () => {
    expect(streamPersistDeadlineMs("instant", false)).toBe(55_000);
    expect(streamPersistDeadlineMs("thinking", false)).toBe(100_000);
  });

  it("vision requests extend the deadline by exactly the PASS-1 read budget", () => {
    expect(streamPersistDeadlineMs("instant", true)).toBe(55_000 + VISION_READ_BUDGET_MS);
    expect(streamPersistDeadlineMs("thinking", true)).toBe(100_000 + VISION_READ_BUDGET_MS);
  });

  it("the env override wins over every mode/vision combination", () => {
    vi.stubEnv("CHATBOT_STREAM_PERSIST_MS", "12345");
    expect(streamPersistDeadlineMs("instant", true)).toBe(12345);
    expect(streamPersistDeadlineMs("thinking", false)).toBe(12345);
  });

  it("non-stream deadline: 30s for text, read-budget extension for vision", () => {
    expect(nonStreamPersistDeadlineMs(false)).toBe(30_000);
    expect(nonStreamPersistDeadlineMs(true)).toBe(30_000 + VISION_READ_BUDGET_MS);
  });

  it("non-stream env override wins too", () => {
    vi.stubEnv("CHATBOT_NONSTREAM_PERSIST_MS", "999");
    expect(nonStreamPersistDeadlineMs(true)).toBe(999);
  });

  it("round gap stays mode-scoped (instant rotates cooldowns faster)", () => {
    expect(streamRoundGapMs("instant")).toBe(2_000);
    expect(streamRoundGapMs("thinking")).toBe(3_000);
  });
});
