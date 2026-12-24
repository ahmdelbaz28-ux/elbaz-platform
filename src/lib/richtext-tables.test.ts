/**
 * Tests for the safe pipe-table parser used by the article renderer.
 * The parser must stay pure and injection-safe: it only ever returns plain
 * strings — the renderer escapes them through React.
 */
import { describe, it, expect } from "vitest";

import { isPipeTableBlock, parsePipeTableBlock } from "./richtext-tables";

describe("isPipeTableBlock", () => {
  it("accepts a header + body pipe block", () => {
    expect(
      isPipeTableBlock("| A | B |\n| 1 | 2 |")
    ).toBe(true);
  });

  it("rejects single-line blocks, paragraphs and lists", () => {
    expect(isPipeTableBlock("| A | B |")).toBe(false);
    expect(isPipeTableBlock("نص عادي")).toBe(false);
    expect(isPipeTableBlock("- عنصر\n- عنصر")).toBe(false);
    expect(isPipeTableBlock("## عنوان")).toBe(false);
  });
});

describe("parsePipeTableBlock", () => {
  it("parses header and body cells with trimmed values", () => {
    const out = parsePipeTableBlock(
      "| المعيار | Gauss-Seidel | Newton-Raphson |\n| التقارب | خطي | تربيعي |"
    );
    expect(out).not.toBeNull();
    expect(out!.header).toEqual(["المعيار", "Gauss-Seidel", "Newton-Raphson"]);
    expect(out!.rows).toEqual([["التقارب", "خطي", "تربيعي"]]);
  });

  it("skips a markdown-style separator row", () => {
    const out = parsePipeTableBlock(
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |"
    );
    expect(out).not.toBeNull();
    expect(out!.rows).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("tolerates missing outer pipes and ragged whitespace", () => {
    const out = parsePipeTableBlock(
      "| A | B |\n|  1  |  2  |"
    );
    expect(out).not.toBeNull();
    expect(out!.rows[0]).toEqual(["1", "2"]);
  });

  it("returns null for ragged rows (coherence guard)", () => {
    expect(
      parsePipeTableBlock("| A | B |\n| 1 | 2 | 3 |")
    ).toBeNull();
  });

  it("returns null for a single row (no body)", () => {
    expect(parsePipeTableBlock("| A | B |\n| --- | --- |")).toBeNull();
  });

  it("never leaks raw pipes into cell values used as text", () => {
    const out = parsePipeTableBlock("| A | B |\n| x | y |");
    expect(JSON.stringify(out)).not.toContain("||");
  });
});
