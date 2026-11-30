/**
 * Text helpers for the page-changed trigger: visible text from HTML, and a line diff that a
 * workflow (or a local model) can read without parsing a unified diff.
 */

/** Tags that start a new line of visible text. Everything else is inline and just dropped. */
const BLOCK = /<\/?(?:p|div|li|ul|ol|br|h[1-6]|tr|td|th|table|thead|tbody|section|article|header|footer|nav|main|aside|blockquote|pre|hr|dl|dt|dd|form|title|figure|figcaption)\b[^>]*>/gi;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", nbsp: " " };

/** Visible text, one block per line, whitespace collapsed, empty lines dropped. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(BLOCK, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
      if (ENTITIES[e.toLowerCase()] !== undefined) return ENTITIES[e.toLowerCase()]!;
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return m;
    })
    .split("\n")
    .map((l) => l.replace(/[\s ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** Lines in `after` but not `before`, and the reverse, counting repeats; blank lines ignored. */
export function lineDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const lines = (s: string) => s.split("\n").filter((l) => l.trim());
  /** Lines of `a` left over after matching each one against a copy in `b`. */
  const extra = (a: string[], b: string[]) => {
    const left = new Map<string, number>();
    for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
    return a.filter((l) => {
      const n = left.get(l) ?? 0;
      if (n > 0) left.set(l, n - 1);
      return n === 0;
    });
  };
  const a = lines(before);
  const b = lines(after);
  return { added: extra(b, a), removed: extra(a, b) };
}
