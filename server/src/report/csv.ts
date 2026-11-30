/**
 * A result table as RFC 4180 CSV (CRLF line ends, quotes doubled), which spreadsheets open as is.
 */
import type { TableBlock } from "./model.ts";

const field = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCsv(table: TableBlock): string {
  return [table.columns, ...table.rows].map((r) => r.map(field).join(",")).join("\r\n") + "\r\n";
}
