/**
 * ✅ Review fix (2026-12-09, test.placeholder): the agent's merge shipped
 * `expect(1 + 1).toBe(2)` as the only "test" for the whole screen-session
 * feature. This file now covers the pure logic the feature actually relies on:
 * the electrical question heuristic (bilingual), the last-frame/text
 * extraction, the ENUM coercion, and the quota-key/limit constants — all
 * offline (no DB, no Hono), per the repo's pure-module test convention.
 */
import { describe, expect, it } from "vitest";
import type { ChatApiMessage } from "./chatbot.js";
import {
  ELECTRICAL_PROGRAMS,
  checkElectricalQuestion,
  coerceElectricalProgram,
  extractLastFrameUrl,
  lastUserTextOf,
  type ElectricalProgram,
} from "./electrical-gate.js";
import { FREE_SESSION_LIMIT, sessionQuotaKey } from "./screen-session.js";

describe("electrical-gate.checkElectricalQuestion", () => {
  it("fail-open on empty / short questions (possible follow-ups)", () => {
    expect(checkElectricalQuestion("")).toBe(true);
    expect(checkElectricalQuestion("   ")).toBe(true);
    expect(checkElectricalQuestion("short")).toBe(true);
  });

  it("accepts clearly electrical questions (English)", () => {
    expect(checkElectricalQuestion("Explain the load flow analysis results in ETAP for my feeder")).toBe(true);
    expect(checkElectricalQuestion("What is the short circuit level at bus 3 according to SKM?")).toBe(true);
    expect(checkElectricalQuestion("How do I set overcurrent protection settings for this relay?")).toBe(true);
  });

  it("accepts clearly electrical questions (Arabic)", () => {
    expect(checkElectricalQuestion("ارسم لي خط أحادي للمحطة مع قواطع ومحولات وحماية")).toBe(true);
    expect(checkElectricalQuestion("احسب هبوط الجهد على الكابل الرئيسي في اللوحة")).toBe(true);
  });

  it("rejects clearly non-electrical questions", () => {
    expect(checkElectricalQuestion("How do I write a python script to parse json files?")).toBe(false);
    expect(checkElectricalQuestion("ما هو الفرق بين قواعد البيانات mongodb والبوستجرس؟")).toBe(false);
    expect(checkElectricalQuestion("Explain docker and kubernetes deployment strategies")).toBe(false);
  });
});

describe("electrical-gate.lastUserTextOf", () => {
  it("returns an empty string when there is no user message", () => {
    expect(lastUserTextOf([{ role: "assistant", content: "hello" }])).toBe("");
    expect(lastUserTextOf([])).toBe("");
  });

  it("flattens a string content of the last user message", () => {
    const msgs: ChatApiMessage[] = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "second question" },
    ];
    expect(lastUserTextOf(msgs)).toBe("second question");
  });

  it("joins only text parts of a multimodal last user message", () => {
    const msgs: ChatApiMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "look at this SLD" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
          { type: "text", text: "what is wrong?" },
        ],
      },
    ];
    expect(lastUserTextOf(msgs)).toBe("look at this SLD what is wrong?");
  });

  it("returns an empty string for the last user message when content is neither string nor array", () => {
    const msgs: ChatApiMessage[] = [{ role: "user", content: 42 as unknown as string }];
    expect(lastUserTextOf(msgs)).toBe("");
  });
});

describe("electrical-gate.extractLastFrameUrl", () => {
  const frame = "data:image/png;base64,AAA";

  it("returns the image_url of the last user message", () => {
    const msgs: ChatApiMessage[] = [
      { role: "user", content: [{ type: "image_url", image_url: { url: frame } }] },
      { role: "assistant", content: "ack" },
      {
        role: "user",
        content: [{ type: "text", text: "again" }, { type: "image_url", image_url: { url: "data:image/png;base64,BBB" } }],
      },
    ];
    expect(extractLastFrameUrl(msgs)).toBe("data:image/png;base64,BBB");
  });

  it("returns null when the last user message carries no frame", () => {
    const msgs: ChatApiMessage[] = [
      { role: "user", content: [{ type: "image_url", image_url: { url: frame } }] },
      { role: "user", content: "text only follow-up" },
    ];
    expect(extractLastFrameUrl(msgs)).toBeNull();
  });

  it("scans past trailing assistant messages to the last user message", () => {
    const msgs: ChatApiMessage[] = [
      { role: "user", content: [{ type: "image_url", image_url: { url: frame } }] },
      { role: "assistant", content: "ack" },
    ];
    expect(extractLastFrameUrl(msgs)).toBe(frame);
  });

  it("returns null for an empty message list", () => {
    expect(extractLastFrameUrl([])).toBeNull();
  });
});

describe("electrical-gate.coerceElectricalProgram", () => {
  it("accepts every whitelisted ENUM member", () => {
    for (const p of ELECTRICAL_PROGRAMS) {
      expect(coerceElectricalProgram(p)).toBe(p);
    }
  });

  it("coerces anything unknown to Other (MySQL ENUM safety)", () => {
    expect(coerceElectricalProgram("Hack")).toBe("Other");
    expect(coerceElectricalProgram(123)).toBe("Other");
    expect(coerceElectricalProgram(null)).toBe("Other");
    expect(coerceElectricalProgram(undefined)).toBe("Other");
  });
});

describe("screen-session quota constants", () => {
  it("keeps the documented 5-free-sessions allowance", () => {
    expect(FREE_SESSION_LIMIT).toBe(5);
  });

  it("builds stable quota keys (userId#screen)", () => {
    expect(sessionQuotaKey(42)).toBe("42#screen");
    expect(sessionQuotaKey(7)).toBe("7#screen");
  });

  it("ElectricalProgram stays ENUM-compatible with screenShareSessions", () => {
    const expected: ElectricalProgram[] = ["ETAP", "SKM", "PowerFactory", "DIgSILENT", "PowerWorld", "Other"];
    expect([...ELECTRICAL_PROGRAMS]).toEqual(expected);
  });
});
