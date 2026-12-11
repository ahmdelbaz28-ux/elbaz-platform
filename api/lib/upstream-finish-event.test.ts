/**
 * ✅ LENGTH-CUT CONTINUATION (owner report 2026-12-11) — protocol tests.
 *
 * A winner stream that ends with finish_reason="length" is PROTOCOL-clean but
 * TEXTUALLY incomplete (the token cap cut the answer mid-sentence). The
 * normalized-SSE seam now surfaces the captured marker as an internal
 * `data: {"finish":"length"}` event right before [DONE] so the stream
 * endpoint can run its bounded continuation chain. Locks:
 *   1. buildUpstreamSSETransform emits the finish event ONLY for the
 *      length family (length / max_tokens / max_output_tokens).
 *   2. "stop" (and missing markers) emit NO finish event.
 *   3. The event ordering contract: text … finish, [DONE] last.
 *   4. Split-chunk safety: the finish_reason arrives in the same chunk as
 *      [DONE] (common terminal framing) and is still captured.
 */
import { describe, expect, it } from "vitest";
import { buildUpstreamSSETransform } from "./ai-router.js";

const enc = new TextEncoder();

/** Pipe raw upstream SSE bytes through the transform and collect the
 *  normalized events (parsed JSON payloads in emission order). */
async function normalize(rawChunks: string[]): Promise<Record<string, unknown>[]> {
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of rawChunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  const events: Record<string, unknown>[] = [];
  const rawLines: string[] = [];
  const out = upstream.pipeThrough(buildUpstreamSSETransform(new TextEncoder()));
  const reader = out.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const l of lines) if (l.trim()) rawLines.push(l.trim());
  }
  if (buf.trim()) rawLines.push(buf.trim());
  for (const l of rawLines) {
    if (l === "data: [DONE]") { events.push({ done: true }); continue; }
    if (!l.startsWith("data: ")) continue;
    try { events.push(JSON.parse(l.slice(6)) as Record<string, unknown>); } catch { /* skip */ }
  }
  return events;
}

const sse = (obj: Record<string, unknown>) => `data: ${JSON.stringify(obj)}\n\n`;
/** OpenAI-style terminal chunk: no delta content, only the finish marker. */
const finishChunk = (fr: string) => ({ choices: [{ delta: {}, finish_reason: fr }] });

describe("buildUpstreamSSETransform — length-cut finish event", () => {
  it.each(["length", "max_tokens", "max_output_tokens", "LENGTH"])("emits {finish:'length'} before [DONE] for finish_reason=%s", async (fr) => {
    const events = await normalize([
      sse({ choices: [{ delta: { content: "إجابة مقطوعة في المنتصف" } }] }),
      sse(finishChunk(fr)),
      "data: [DONE]\n\n",
    ]);
    const textEvents = events.filter((e) => typeof e.text === "string");
    expect(textEvents).toHaveLength(1);
    expect(events.some((e) => e.finish === "length")).toBe(true);
    // Ordering contract: the finish event precedes [DONE], nothing follows it.
    const finishIdx = events.findIndex((e) => e.finish === "length");
    expect(events[events.length - 1]).toEqual({ done: true });
    expect(finishIdx).toBeLessThan(events.length - 1);
  });

  it.each(["stop", "tool_calls", "content_filter"])("emits NO finish event for finish_reason=%s", async (fr) => {
    const events = await normalize([
      sse({ choices: [{ delta: { content: "Complete answer." } }] }),
      sse(finishChunk(fr)),
      "data: [DONE]\n\n",
    ]);
    expect(events.some((e) => "finish" in e)).toBe(false);
    expect(events[events.length - 1]).toEqual({ done: true });
  });

  it("no finish marker at all → no finish event (premature-death lane unchanged)", async () => {
    const events = await normalize([sse({ choices: [{ delta: { content: "partial" } }] }), "data: [DONE]\n\n"]);
    expect(events.some((e) => "finish" in e)).toBe(false);
  });

  it("captures finish_reason arriving in the SAME chunk as [DONE] (terminal framing)", async () => {
    const events = await normalize([
      sse({ choices: [{ delta: { content: "part" } }] }),
      `${sse(finishChunk("length"))}data: [DONE]\n\n`,
    ]);
    expect(events.some((e) => e.finish === "length")).toBe(true);
    expect(events[events.length - 1]).toEqual({ done: true });
  });

  it("text deltas still stream through unchanged (regression guard)", async () => {
    const events = await normalize([
      sse({ choices: [{ delta: { content: "أ" } }] }),
      sse({ choices: [{ delta: { content: "ب" } }] }),
      sse(finishChunk("length")),
      "data: [DONE]\n\n",
    ]);
    const joined = events.filter((e) => typeof e.text === "string").map((e) => e.text).join("");
    expect(joined).toBe("أب");
  });
});
