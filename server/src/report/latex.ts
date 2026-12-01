/**
 * The report as a LaTeX document that compiles on a stock TeX Live (pdflatex) and in Overleaf.
 * Only standard packages are used, and every value goes through one escaper.
 */
import { formatDuration, type Block, type Report, type Section } from "./model.ts";

/** Typographic characters pdflatex knows by name; anything else outside Latin-1 becomes "?". */
const UNICODE: Record<string, string> = {
  "\u2018": "`", "\u2019": "'", "\u201C": "``", "\u201D": "''", "\u2013": "--", "\u2014": "---", "\u2026": "\\ldots{}", "\u2022": "\\textbullet{}",
  "\u2192": "$\\rightarrow$", "\u2190": "$\\leftarrow$", "\u2265": "$\\geq$", "\u2264": "$\\leq$", "\u00D7": "$\\times$", "\u2260": "$\\neq$", "\u20AC": "EUR", "\u20B9": "INR",
};

/**
 * Replaces characters a stock pdflatex can't typeset. With `keepKnown`, characters that have a
 * macro in UNICODE are left for the caller to map after escaping (prose); without it (verbatim
 * code, where macros aren't read) they become "?" like any other.
 */
function latin(s: string, keepKnown: boolean): string {
  return [...s].map((ch) => (keepKnown && UNICODE[ch] ? ch : ch.codePointAt(0)! > 0xff ? "?" : ch)).join("");
}

/** Escapes LaTeX specials. Backslash is parked first so later replacements don't double-escape it. */
export function escapeLatex(s: string): string {
  const parked = latin(s.replace(/\\/g, "\u0000"), true);
  const escaped = parked
    .replace(/([&%$#_{}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}")
    .replace(/</g, "\\textless{}")
    .replace(/>/g, "\\textgreater{}")
    .replace(/\|/g, "\\textbar{}")
    .replace(/\u0000/g, "\\textbackslash{}");
  // Typographic unicode is mapped after escaping, because its macros must stay unescaped.
  return [...s].some((ch) => UNICODE[ch]) ? [...escaped].map((ch) => UNICODE[ch] ?? ch).join("") : escaped;
}

/**
 * Escaped text where newlines become line breaks. Blank lines are dropped: a \newline at the start
 * of a cell or item, or two in a row, is a "no line here to end" error in pdflatex.
 */
const lines = (s: string) =>
  escapeLatex(s)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\\newline ");

/** A raggedright paragraph column of the given share of the line width. */
const col = (share: number) => `>{\\raggedright\\arraybackslash}p{${share.toFixed(3)}\\linewidth}`;

function block(b: Block): string {
  switch (b.kind) {
    case "text":
      return b.paragraphs.map(lines).join("\n\n");
    case "empty":
      return `\\textit{${escapeLatex(b.text)}}`;
    case "list":
      // `\item{}` so an item starting with [ isn't read as a custom label.
      return `\\begin{itemize}\n${b.items.map((i) => `  \\item{} ${lines(i)}`).join("\n")}\n\\end{itemize}`;
    case "fields":
      return [`\\begin{longtable}{@{}${col(0.28)}${col(0.66)}@{}}`, ...b.rows.map(([k, v]) => `\\textbf{${escapeLatex(k)}} & ${lines(v)} \\\\`), "\\end{longtable}"].join("\n");
    case "table": {
      const share = 0.94 / b.columns.length;
      // The `{}` stops the previous row's \\ reading a leading [ or * as its own argument.
      const row = (cells: string[]) => `{}${cells.map((c) => escapeLatex(c.replace(/\s*\n\s*/g, " "))).join(" & ")} \\\\`;
      const note = b.total > b.rows.length ? `\n\n\\textit{Showing the first ${b.rows.length} of ${b.total} rows.}` : "";
      return [`\\begin{longtable}{@{}${b.columns.map(() => col(share)).join("")}@{}}`, "\\toprule", `\\textbf{${b.columns.map(escapeLatex).join("} & \\textbf{")}} \\\\`, "\\midrule", "\\endhead", ...b.rows.map(row), "\\bottomrule", "\\end{longtable}"].join("\n") + note;
    }
    case "code": {
      // A line spelling \end{Verbatim} would close the block early; a space keeps it inert.
      const safe = latin(b.text, false).replace(/\\(begin|end)\{/g, "\\$1 {");
      return `\\begin{Verbatim}[fontsize=\\small]\n${safe}\n\\end{Verbatim}`;
    }
  }
}

/** The first section is a numbered-looking heading; the ones it spawns are subsections. */
function sections(list: Section[]): string {
  return list.map((s, i) => `\\${i === 0 ? "section" : "subsection"}*{${escapeLatex(s.heading)}}\n${s.blocks.map(block).join("\n\n")}`).join("\n\n");
}

export function toLatex(r: Report): string {
  const steps = [
    `\\begin{longtable}{@{}${col(0.3)}${col(0.14)}${col(0.13)}>{\\raggedleft\\arraybackslash}p{0.1\\linewidth}${col(0.25)}@{}}`,
    "\\toprule",
    "\\textbf{Step} & \\textbf{Type} & \\textbf{Status} & \\textbf{Time} & \\textbf{Note} \\\\",
    "\\midrule",
    "\\endhead",
    ...r.steps.map((s) => `{}${escapeLatex(s.name)} &${escapeLatex(s.type)} & ${s.status} & ${s.durationMs === null ? "" : formatDuration(s.durationMs)} & ${escapeLatex(s.error ?? [s.reused && `reused from ${s.reused}`, s.ai].filter(Boolean).join(", "))} \\\\`),
    "\\bottomrule",
    "\\end{longtable}",
  ].join("\n");
  return [
    "\\documentclass[11pt]{article}",
    "\\usepackage[T1]{fontenc}",
    "\\usepackage[utf8]{inputenc}",
    "\\usepackage{lmodern}",
    "\\usepackage[margin=2.2cm]{geometry}",
    "\\usepackage{array,booktabs,longtable}",
    "\\usepackage{fancyvrb}",
    "\\usepackage{xcolor}",
    "\\usepackage[hidelinks]{hyperref}",
    "\\setlength{\\parindent}{0pt}",
    "\\setlength{\\parskip}{6pt}",
    "\\begin{document}",
    `{\\LARGE\\bfseries ${escapeLatex(r.title)}\\par}`,
    `{\\color{darkgray}Run report, ${escapeLatex(r.runId)}\\par}`,
    "\\section*{Summary}",
    block({ kind: "fields", rows: r.meta }),
    sections(r.result),
    "\\section*{Steps}",
    steps,
    sections(r.input),
    ...(r.errors.length ? ["\\section*{Errors}", block({ kind: "list", items: r.errors })] : []),
    "\\end{document}",
    "",
  ].join("\n");
}
