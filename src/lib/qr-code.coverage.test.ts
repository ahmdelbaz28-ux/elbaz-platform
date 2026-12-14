/**
 * Coverage tests for src/lib/qr-code.ts — the dependency-free SVG QR encoder.
 *
 * Pins the deterministic version-selection table, the geometric layout of the
 * generated SVG (viewBox, quiet zone, cell metrics) and the graceful
 * degradation for oversized payloads that exceed the largest supported
 * version — all pure-function behavior, no DOM needed.
 */
import { describe, expect, it } from "vitest";
import { generateQRCodeSVG } from "./qr-code";

describe("generateQRCodeSVG — SVG shell", () => {
  it("emits a complete standalone SVG with the expected root attributes", () => {
    const svg = generateQRCodeSVG("https://elbaz.dev");
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('style="width:100%;height:100%;"');
    expect(svg).toContain('fill="#0f172a"');
  });

  it("renders at least one dark module and every rect uses the brand fill", () => {
    const svg = generateQRCodeSVG("https://elbaz.dev");
    const rects = svg.match(/<rect /g) ?? [];
    expect(rects.length).toBeGreaterThan(50); // finder patterns alone exceed this
    expect(svg).not.toMatch(/<rect(?![^>]*fill="#0f172a")[^>]*fill=(?!#0f172a)/);
  });

  it("is deterministic — identical input yields byte-identical output", () => {
    const a = generateQRCodeSVG("https://elbaz.dev/courses");
    const b = generateQRCodeSVG("https://elbaz.dev/courses");
    expect(a).toBe(b);
  });
});

describe("generateQRCodeSVG — version selection & geometry", () => {
  it("version 1 (≤17 bytes) with the default 90px size → viewBox 107.14", () => {
    // 17 ASCII bytes fits exactly in the version-1 capacity (17 codewords).
    const svg = generateQRCodeSVG("https://ex.com/ab", 90);
    expect(svg).toContain('viewBox="0 0 107.14 107.14"');
    // First scan cell is the top-left finder corner: x = y = 2 quiet-zone
    // cells, cell = 90/21 ≈ 4.2857 (+0.5 bleed) → "8.57" / "4.79".
    expect(svg).toContain('<rect x="8.57" y="8.57" width="4.79" height="4.79" fill="#0f172a"/>');
  });

  it("an 18-byte URL steps up to version 2 (25×25) → viewBox 116.00 at size 100", () => {
    const svg = generateQRCodeSVG("https://ex.com/abc", 100);
    expect(svg).toContain('viewBox="0 0 116.00 116.00"');
    // cell = 100/25 = 4 exactly → first rect at the quiet-zone origin.
    expect(svg).toContain('<rect x="8.00" y="8.00" width="4.50" height="4.50" fill="#0f172a"/>');
  });

  it("17 bytes stays on version 1 (119.05 at size 100) — capacity boundary respected", () => {
    const svg = generateQRCodeSVG("https://ex.com/ab", 100);
    expect(svg).toContain('viewBox="0 0 119.05 119.05"');
  });

  it("cell size scales with the requested pixel size", () => {
    const small = generateQRCodeSVG("https://ex.com/ab", 60);
    // cell = 60/21 ≈ 2.857 → first rect x = 2 × 2.857 = 5.71, w = 3.36.
    expect(small).toContain('<rect x="5.71" y="5.71" width="3.36" height="3.36"');
    // total = 60 + 4 × 2.857 ≈ 71.43
    expect(small).toContain('viewBox="0 0 71.43 71.43"');
  });

  it("encodes multibyte UTF-8 payloads without throwing", () => {
    const svg = generateQRCodeSVG("https://ex.com/سلام-عليكم", 90);
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg).toContain('viewBox="0 0 ');
  });

  it("payload larger than every table capacity still returns a non-throwing SVG", () => {
    // 300 bytes exceeds the version-5 capacity — the encoder clamps to the
    // smallest matrix instead of crashing (caller renders whatever fits).
    const longUrl = `https://ex.com/${"x".repeat(290)}`;
    let svg = "";
    expect(() => {
      svg = generateQRCodeSVG(longUrl, 90);
    }).not.toThrow();
    expect(svg.startsWith("<svg ")).toBe(true);
  });
});
