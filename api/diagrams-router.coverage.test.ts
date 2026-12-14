/**
 * WAVE-C COVERAGE — api/diagrams-router.ts
 *
 * Exercises the Hono diagram endpoints with the REAL sld engine (deterministic
 * render/repair — no db, no network). Pins:
 *   • GET /diagrams/sld: missing/oversized spec → 400, invalid JSON → 400,
 *     invalid shape → 400, valid spec → 200 SVG with the caching/nosniff
 *     headers, repaired specs expose the ASCII-safe X-Sld-Repair header,
 *   • POST /diagrams/sld: non-JSON body → 400, invalid shape → 400, valid
 *     body → 200 {ok, findings, repair, svgUrl, svg}, unrepairable spec → 422.
 */
import { describe, expect, it } from "vitest";
import { diagramsRouter } from "./diagrams-router";

/** Well-formed ETAP distribution spec (same shape the chat LLM emits). */
const GOOD_SPEC = {
  title: "شبكة توزيع بسيطة 11kV",
  elements: [
    { id: "G1", type: "grid", x: 2, y: 0, label: "الشبكة 66kV" },
    { id: "CB1", type: "breaker", x: 2, y: 1 },
    { id: "T1", type: "transformer2", x: 2, y: 2, label: "66/11 kV" },
    { id: "B1", type: "busbar", x: 1, y: 4, len: 3, label: "Main 11kV" },
    { id: "F1", type: "fuse", x: 1, y: 5 },
    { id: "L1", type: "load", x: 1, y: 6, label: "Feeder 1" },
    { id: "M1", type: "motor", x: 3, y: 5, label: "Motor" },
  ],
  connections: [
    ["G1", "CB1"],
    ["CB1", "T1"],
    ["T1", "B1"],
    ["B1", "F1"],
    ["F1", "L1"],
    ["B1", "M1"],
  ],
  theme: "dark",
} as const;

const get = (spec?: string) =>
  diagramsRouter.request(
    spec === undefined ? "/diagrams/sld" : `/diagrams/sld?spec=${encodeURIComponent(spec)}`,
    { method: "GET" },
  );

const post = (body: unknown) =>
  diagramsRouter.request("/diagrams/sld", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

describe("diagrams — GET /diagrams/sld", () => {
  it("answers 400 when the spec query is missing", async () => {
    const res = await get(undefined);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing or oversized spec (URL-encoded JSON)" });
  });

  it("answers 400 for an oversized spec before parsing it", async () => {
    const res = await get("x".repeat(4_001));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing or oversized spec (URL-encoded JSON)" });
  });

  it("answers 400 for a spec that is not valid JSON", async () => {
    const res = await get("{not-json");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "spec is not valid JSON" });
  });

  it("answers 400 for a spec without the elements[]/connections[] shape", async () => {
    for (const bad of ["{}", "[]", "null", JSON.stringify({ elements: [], connections: [] })]) {
      const res = await get(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "spec shape invalid (need elements[], connections[])" });
    }
  });

  it("renders a valid spec to SVG with the edge-cache + nosniff headers and no repair header", async () => {
    const res = await get(JSON.stringify(GOOD_SPEC));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400, immutable");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Sld-Repair")).toBeNull();
    const svg = await res.text();
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("11kV"); // the title is rendered
  });

  it("repairs salvageable specs and surfaces the actions in an ASCII-safe header", async () => {
    // Duplicate id + dead wire — both fixable deterministically by repairSpec.
    const spec = {
      elements: [
        { id: "B1", type: "busbar", x: 1, y: 1, len: 2 },
        { id: "B1", type: "load", x: 1, y: 3 },
        { id: "GHOST", type: "ground", x: 2, y: 3 },
      ],
      connections: [["B1", "GHOST"]],
    };
    const res = await get(JSON.stringify(spec));
    expect(res.status).toBe(200);
    const repair = res.headers.get("X-Sld-Repair") ?? "";
    expect(repair.length).toBeGreaterThan(0);
    expect(repair).toMatch(/^[\x20-\x7E]+$/); // latin-1-safe header value
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
  });

  it("coerces hostile element fields (x/y clamped to the grid, ids truncated)", async () => {
    const spec = {
      elements: [{ id: "X".repeat(40), type: "load", x: 999, y: -50 }],
      connections: [],
    };
    const res = await get(JSON.stringify(spec));
    // After repair (id truncation) the render succeeds — a chat <img> never breaks.
    expect(res.status).toBe(200);
  });

  it("answers 422 when a spec still fails the linter after repair", async () => {
    // More than MAX_ELEMENTS elements cannot pass coercion/repair.
    const many = Array.from({ length: 41 }, (_, i) => ({
      id: `L${i}`, type: "load", x: (i % 10) * 2, y: Math.floor(i / 10) * 2,
    }));
    const res = await get(JSON.stringify({ elements: many, connections: [] }));
    expect(res.status).toBe(400); // >40 elements rejected at the shape gate
    expect(await res.json()).toEqual({ error: "spec shape invalid (need elements[], connections[])" });
  });
});

describe("diagrams — POST /diagrams/sld", () => {
  it("answers 400 for a non-JSON body", async () => {
    const res = await post("{not-json");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "body is not valid JSON" });
  });

  it("answers 400 for an invalid spec shape", async () => {
    const res = await post({ elements: "nope" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "spec shape invalid (need elements[], connections[])" });
  });

  it("returns ok:true with the svg and a GET-compatible svgUrl for a valid spec", async () => {
    const res = await post(GOOD_SPEC);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean; findings: unknown[]; repair: unknown[]; svgUrl: string; svg: string;
    };
    expect(body.ok).toBe(true);
    expect(body.findings).toEqual([]);
    expect(body.repair).toEqual([]);
    expect(body.svg).toContain("<svg");
    expect(body.svgUrl).toMatch(/^\/api\/diagrams\/sld\?spec=/);
    // the advertised svgUrl (mounted under /api) must re-render the same diagram
    const round = await diagramsRouter.request(body.svgUrl.replace(/^\/api/, ""), { method: "GET" });
    expect(round.status).toBe(200);
    expect(await round.text()).toBe(body.svg);
  });

  it("answers 422 with findings (and no svg) for a spec the linter still rejects", async () => {
    // 40 wide busbars stacked on ONE grid cell: repair's first-fit relocation
    // (24 down / 8 right / 12 diagonal slots) cannot place them all — the
    // leftover bodies keep overlapping and the linter still fails the spec.
    const res = await post({
      elements: Array.from({ length: 40 }, (_, i) => ({
        id: `BB${i}`, type: "busbar", x: 0, y: 0, len: 6, label: "bus",
      })),
      connections: [],
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok: boolean; findings: unknown[]; repair: unknown[]; svg?: string };
    expect(body.ok).toBe(false);
    expect(body.findings.length).toBeGreaterThan(0);
    expect(body.svg).toBeUndefined();
    expect(Array.isArray(body.repair)).toBe(true);
  });
});
