/**
 * Turns an uploaded file into the text steps read and, for CSV and JSON, a parsed value.
 */
import type { FrozenFile, Json, JsonObject } from "../engine/types.ts";
import { extractPdfText, FileReadError } from "./pdf.ts";

export { FileReadError };

export type FileType = FrozenFile["type"];
export const FILE_TYPES: FileType[] = ["pdf", "text", "markdown", "csv", "json"];

const BY_EXTENSION: Record<string, FileType> = { pdf: "pdf", txt: "text", text: "text", md: "markdown", markdown: "markdown", csv: "csv", json: "json" };

/** The file's type from its extension; a `.pdf` must also look like one. */
export function detectType(fileName: string, bytes: Uint8Array): FileType {
  const ext = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? "";
  const type = BY_EXTENSION[ext];
  if (!type) throw new FileReadError("Supported files: PDF, text, Markdown, CSV and JSON");
  if (type === "pdf" && !Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-")) throw new FileReadError("This file is not a PDF");
  return type;
}

/** UTF-8 text without a byte order mark. */
function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
}

/** RFC 4180 CSV: rows become objects keyed by the header row. */
export function parseCsv(text: string): JsonObject[] {
  const src = text.replace(/^﻿/, "");
  const rows: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let cell = "";
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const endRow = () => {
    cells.push(cell);
    if (!(cells.length === 1 && cells[0] === "")) rows.push({ cells, line: rowLine });
    cells = [];
    cell = "";
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' && cell === "") {
      const start = line;
      i++;
      for (;;) {
        if (i >= src.length) throw new FileReadError(`CSV line ${start}: a quoted value is not closed`);
        const q = src[i]!;
        if (q === '"') {
          if (src[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (q === "\n") line++;
        cell += q;
        i++;
      }
      continue;
    }
    if (c === ",") {
      cells.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      endRow();
      line++;
      rowLine = line;
    } else cell += c;
    i++;
  }
  if (cell !== "" || cells.length) endRow();
  if (!rows.length) return [];
  const header = rows[0]!.cells.map((h, k) => h.trim() || `column_${k + 1}`);
  return rows.slice(1).map(({ cells: r }) => Object.fromEntries(header.map((h, k) => [h, r[k] ?? ""])));
}

/** The text steps read and, for CSV and JSON, the parsed value. */
export function readFile(type: FileType, bytes: Uint8Array): { text: string; data: Json | null } {
  if (type === "pdf") return { text: extractPdfText(bytes), data: null };
  const text = utf8(bytes);
  if (type === "csv") return { text, data: parseCsv(text) };
  if (type === "json") {
    try {
      return { text, data: JSON.parse(text) as Json };
    } catch (err) {
      throw new FileReadError(`JSON: ${(err as Error).message}`);
    }
  }
  return { text, data: null };
}
