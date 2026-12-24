/**
 * RICHTEXT TABLES — safe plain-text pipe-table parsing for article content.
 *
 * The article renderer (ArticleDetail.tsx) is XSS-safe by design: content is
 * plain text and NO raw HTML is ever injected. This module adds ONE more
 * pure-text convention on top of the existing "## heading" / "- item" /
 * blank-line paragraph rules:
 *
 *   | header cell | header cell |
 *   | body cell   | body cell   |
 *
 * A block whose every non-empty line starts with "|" renders as a real
 * <table>. Cell text stays plain text (React escapes it), so this remains
 * injection-safe by construction. A "separator" row made of dashes/colons
 * (markdown-style) is tolerated and skipped.
 */

export interface ParsedTextTable {
  header: string[];
  rows: string[][];
}

/** Split a pipe-table line into trimmed cells (outer pipes optional). */
function parseRow(line: string): string[] {
  let inner = line.trim();
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  return inner.split("|").map((c) => c.trim());
}

/** Markdown separator row like | --- | :---: | — tolerated and skipped. */
function isSeparatorRow(line: string): boolean {
  const cells = parseRow(line);
  return (
    cells.length > 0 &&
    cells.every((c) => /^:?-{2,}:?$/.test(c) || c === "")
  );
}

/** Does this text block qualify as a pipe-table block? */
export function isPipeTableBlock(block: string): boolean {
  const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return false; // a table needs a header + at least one row
  return lines.every((l) => l.startsWith("|"));
}

/**
 * Parse a pipe-table block. Returns null for anything that does not form a
 * coherent table (single row, empty cells only) — callers then fall back to
 * the default paragraph rendering.
 */
export function parsePipeTableBlock(block: string): ParsedTextTable | null {
  const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!isPipeTableBlock(block)) return null;

  const dataLines = lines.filter((l) => !isSeparatorRow(l));
  if (dataLines.length < 2) return null;

  const header = parseRow(dataLines[0]);
  const rows = dataLines.slice(1).map(parseRow);
  const width = header.length;
  if (width === 0 || rows.some((r) => r.length !== width)) return null;

  return { header, rows };
}
