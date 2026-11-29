/**
 * Markdown renderer — DocSpec → GitHub-flavored Markdown text.
 * The user asked for "PDF, markdown or docx" — MD is the instant, copyable
 * form. Tables become GFM pipe tables (cells are escaped); citations become
 * a numbered source list. Deterministic, pure text.
 */
import type { DocSection, DocTable, NormalizedDocSpec } from "./spec.js";

function cell(s: string): string {
  return s.replaceAll("|", String.raw`\|`).replaceAll("\n", " ").trim();
}

function pushSection(out: string[], s: DocSection): void {
  if (s.heading) {
    out.push(`## ${s.heading}`, "");
  }
  if (s.paragraphs?.length) {
    for (const p of s.paragraphs) {
      out.push(p, "");
    }
  }
  if (s.bullets?.length) {
    for (const b of s.bullets) out.push(`- ${b}`);
    out.push("");
  }
  if (s.table) pushTable(out, s.table);
}

function pushTable(out: string[], table: DocTable): void {
  const { headers, rows } = table;
  out.push(`| ${headers.map(cell).join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`);
  for (const r of rows) out.push(`| ${r.map(cell).join(" | ")} |`);
  out.push("");
}

function pushCitations(out: string[], citations: readonly string[]): void {
  out.push("## المصادر والمراجع", "");
  for (const [i, c] of citations.entries()) out.push(`- [${i + 1}] ${c}`);
  out.push("");
}

export function renderMarkdown(spec: NormalizedDocSpec): string {
  const out: string[] = [];
  out.push(`# ${spec.title}`);
  if (spec.subtitle) out.push(`*${spec.subtitle}*`);
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  out.push(`> مُولَّد آليًا بواسطة ELBAZ Platform — ${stamp} UTC`, "");
  for (const s of spec.sections) pushSection(out, s);
  if (spec.citations?.length) pushCitations(out, spec.citations);
  return `${out.join("\n").replaceAll(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
