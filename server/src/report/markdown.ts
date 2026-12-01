/**
 * The report as Markdown, for notes apps, issues and chat.
 */
import { formatDuration, type Block, type Report, type Section } from "./model.ts";

/** A table cell: pipes escaped, line breaks folded into spaces. */
const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function mdTable(columns: string[], rows: string[][]): string {
  return [`| ${columns.map(mdCell).join(" | ")} |`, `| ${columns.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`)].join("\n");
}

function block(b: Block): string {
  switch (b.kind) {
    case "text":
      return b.paragraphs.join("\n\n");
    case "empty":
      return `_${b.text}_`;
    case "list":
      return b.items.map((i) => `- ${i.replace(/\n/g, " ")}`).join("\n");
    case "fields":
      return mdTable(["Field", "Value"], b.rows);
    case "table":
      return mdTable(b.columns, b.rows) + (b.total > b.rows.length ? `\n\n_Showing the first ${b.rows.length} of ${b.total} rows._` : "");
    case "code": {
      const fence = b.text.includes("```") ? "~~~~" : "```";
      return `${fence}json\n${b.text}\n${fence}`;
    }
  }
}

function sections(list: Section[]): string {
  return list.map((s, i) => `${i === 0 ? "##" : "###"} ${s.heading}\n\n${s.blocks.map(block).join("\n\n")}`).join("\n\n");
}

export function toMarkdown(r: Report): string {
  const steps = mdTable(
    ["Step", "Type", "Status", "Time", "Note"],
    r.steps.map((s) => [s.name, s.type, s.status, s.durationMs === null ? "" : formatDuration(s.durationMs), s.error ?? [s.reused && `reused from ${s.reused}`, s.ai].filter(Boolean).join(", ")]),
  );
  return [
    `# ${r.title}`,
    `Run report, ${r.runId}`,
    "## Summary",
    mdTable(["Field", "Value"], r.meta),
    sections(r.result),
    "## Steps",
    steps,
    sections(r.input),
    ...(r.errors.length ? ["## Errors", r.errors.map((e) => `- ${e}`).join("\n")] : []),
    "",
  ].join("\n\n");
}
