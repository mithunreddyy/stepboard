/**
 * Builds small, valid PDFs by hand for the PDF reader's tests: plain or Flate-compressed content,
 * a Type0 font with a ToUnicode map, object and cross-reference streams, an encryption entry, an
 * image-only page, and text drawn one glyph at a time.
 */
import { deflateSync } from "node:zlib";

export interface PdfOptions {
  /** Each page is a list of lines. */
  pages: string[][];
  compress?: boolean;
  toUnicode?: boolean;
  objectStreams?: boolean;
  encrypted?: boolean;
  imageOnly?: boolean;
  perGlyph?: boolean;
  /** A TrueType font with MacRomanEncoding, as macOS Quartz writes. */
  macRoman?: boolean;
  /** `Tf 1` with the size in the text matrix, as macOS Quartz writes. */
  matrixSize?: boolean;
  /** Adds a /Widths array to the simple font (most producers do). */
  widths?: boolean;
}

/** Helvetica advance widths (AFM, thousandths of an em) for characters 32-126. */
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
  611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222,
  833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
/** Monaco, the monospaced font macOS Quartz uses for plain text, advances 600 for every glyph. */
const MONACO = 600;

const FONT_SIZE = 12;
const LEADING = 14;

type Obj = { body: Buffer; stream: boolean };

/** A PDF literal string for Latin-1 text. */
function literal(text: string, macRoman = false): string {
  const t = macRoman ? text.replace(/ü/g, "\x9f") : text;
  return `(${t.replace(/[\\()]/g, (c) => `\\${c}`)})`;
}

export function makePdf(opts: PdfOptions): Uint8Array {
  const objs: Obj[] = [];
  /** Adds an object and returns its number. */
  const add = (body: string | Buffer, stream = false): number => {
    objs.push({ body: typeof body === "string" ? Buffer.from(body, "latin1") : body, stream });
    return objs.length;
  };
  const reserve = (): number => add("null");
  const set = (n: number, body: string) => (objs[n - 1] = { body: Buffer.from(body, "latin1"), stream: false });
  const addStream = (dict: string, data: Buffer, compressible = true): number => {
    const z = compressible && opts.compress;
    const bytes = z ? deflateSync(data) : data;
    const head = Buffer.from(`<< ${dict} ${z ? "/Filter /FlateDecode " : ""}/Length ${bytes.length} >>\nstream\n`, "latin1");
    return add(Buffer.concat([head, bytes, Buffer.from("\nendstream", "latin1")]), true);
  };

  // Codes for the ToUnicode font: every distinct character gets a 2-byte code from 1.
  const codes = new Map<string, number>();
  for (const page of opts.pages) for (const line of page) for (const ch of line) if (ch !== " " || !opts.perGlyph) if (!codes.has(ch)) codes.set(ch, codes.size + 1);
  const hex4 = (n: number) => n.toString(16).padStart(4, "0");
  const utf16 = (ch: string) => [...Buffer.from(ch, "utf16le").swap16()].map((b) => b.toString(16).padStart(2, "0")).join("");
  const show = (text: string): string => (opts.toUnicode ? `<${[...text].map((c) => hex4(codes.get(c)!)).join("")}>` : literal(text, opts.macRoman));

  const catalog = reserve();
  const pagesObj = reserve();
  let font: number;
  if (opts.toUnicode) {
    const entries = [...codes];
    const chars = entries.filter((_, i) => i % 2 === 0).map(([c, n]) => `<${hex4(n)}> <${utf16(c)}>`);
    const ranges = entries.filter((_, i) => i % 2 === 1).map(([c, n]) => `<${hex4(n)}> <${hex4(n)}> <${utf16(c)}>`);
    const cmap = [
      "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
      "1 begincodespacerange <0000> <FFFF> endcodespacerange",
      `${chars.length} beginbfchar ${chars.join(" ")} endbfchar`,
      `${ranges.length} beginbfrange ${ranges.join(" ")} endbfrange`,
      "endcmap CMapName currentdict /CMap defineresource pop end end",
    ].join("\n");
    const toUni = addStream("", Buffer.from(cmap, "latin1"));
    const desc = add("<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fake /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 500 >>");
    font = add(`<< /Type /Font /Subtype /Type0 /BaseFont /Fake /Encoding /Identity-H /DescendantFonts [${desc} 0 R] /ToUnicode ${toUni} 0 R >>`);
  } else {
    const widths = opts.widths ? ` /FirstChar 32 /LastChar 126 /Widths [${HELVETICA.join(" ")}]` : "";
    font = add(opts.macRoman ? `<< /Type /Font /Subtype /TrueType /BaseFont /Monaco /Encoding /MacRomanEncoding /FirstChar 32 /LastChar 255 /Widths [${Array(224).fill(MONACO).join(" ")}] >>` : `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding${widths} >>`);
  }

  const kids: number[] = [];
  for (const lines of opts.pages) {
    let content: string;
    let resources = `/Font << /F1 ${font} 0 R >>`;
    if (opts.imageOnly) {
      const img = addStream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", Buffer.from([0xff]), false);
      resources += ` /XObject << /Im1 ${img} 0 R >>`;
      content = "q 100 0 0 100 72 600 cm /Im1 Do Q";
    } else if (opts.perGlyph) {
      const ops = [`BT /F1 ${opts.matrixSize ? 1 : FONT_SIZE} Tf`];
      const m = opts.matrixSize ? FONT_SIZE : 1;
      lines.forEach((line, i) => {
        let x = 72;
        const y = 720 - LEADING * i;
        for (const ch of line) {
          if (ch !== " ") ops.push(`${m} 0 0 ${m} ${x.toFixed(3)} ${y} Tm ${show(ch)} Tj`);
          // Real producers place each glyph at its font's advance width.
          x += ((opts.macRoman ? MONACO : (HELVETICA[ch.charCodeAt(0) - 32] ?? 556)) / 1000) * FONT_SIZE;
        }
      });
      content = [...ops, "ET"].join("\n");
    } else {
      const ops = [`BT /F1 ${FONT_SIZE} Tf 72 720 Td`];
      lines.forEach((line, i) => {
        if (i) ops.push(`0 -${LEADING} Td`);
        // Compressed pages also exercise TJ arrays, with word gaps as kerning instead of spaces.
        ops.push(opts.compress ? `[${line.split(" ").map(show).join(" -300 ")}] TJ` : `${show(line)} Tj`);
      });
      content = [...ops, "ET"].join("\n");
    }
    const contents = addStream("", Buffer.from(content, "latin1"));
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents ${contents} 0 R >>`));
  }
  set(pagesObj, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  set(catalog, `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`);
  const encrypt = opts.encrypted ? add("<< /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >>") : 0;
  const trailerExtra = `/Root ${catalog} 0 R${encrypt ? ` /Encrypt ${encrypt} 0 R` : ""}`;

  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let size = parts[0]!.length;
  const push = (b: Buffer) => {
    parts.push(b);
    size += b.length;
  };
  const offsets = new Map<number, number>();
  const writeObj = (n: number, body: Buffer) => {
    offsets.set(n, size);
    push(Buffer.concat([Buffer.from(`${n} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]));
  };

  if (opts.objectStreams) {
    // Plain objects go into one object stream; streams stay at the top level.
    const packed = objs.map((o, i) => ({ n: i + 1, o })).filter(({ o }) => !o.stream);
    let header = "";
    let data = "";
    for (const { n, o } of packed) {
      header += `${n} ${data.length} `;
      data += `${o.body.toString("latin1")}\n`;
    }
    const raw = Buffer.from(header + data, "latin1");
    const objStmNo = objs.length + 1;
    for (const { n, o } of objs.map((o, i) => ({ n: i + 1, o }))) if (o.stream) writeObj(n, o.body);
    const z = opts.compress ? deflateSync(raw) : raw;
    writeObj(objStmNo, Buffer.concat([Buffer.from(`<< /Type /ObjStm /N ${packed.length} /First ${header.length} ${opts.compress ? "/Filter /FlateDecode " : ""}/Length ${z.length} >>\nstream\n`, "latin1"), z, Buffer.from("\nendstream", "latin1")]));
    const xrefNo = objStmNo + 1;
    const xrefAt = size;
    const rows: Buffer[] = [Buffer.from([0, 0, 0, 0, 0, 0xff, 0xff])];
    for (let n = 1; n <= xrefNo; n++) {
      const row = Buffer.alloc(7);
      const idx = packed.findIndex((p) => p.n === n);
      if (idx >= 0) {
        row[0] = 2;
        row.writeUInt32BE(objStmNo, 1);
        row.writeUInt16BE(idx, 5);
      } else {
        row[0] = 1;
        row.writeUInt32BE(n === xrefNo ? xrefAt : offsets.get(n)!, 1);
      }
      rows.push(row);
    }
    const table = Buffer.concat(rows);
    offsets.set(xrefNo, xrefAt);
    push(Buffer.concat([Buffer.from(`${xrefNo} 0 obj\n<< /Type /XRef /Size ${xrefNo + 1} /W [1 4 2] ${trailerExtra} /Length ${table.length} >>\nstream\n`, "latin1"), table, Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`, "latin1")]));
  } else {
    objs.forEach((o, i) => writeObj(i + 1, o.body));
    const xrefAt = size;
    const lines = [`xref\n0 ${objs.length + 1}\n`, "0000000000 65535 f \n", ...objs.map((_, i) => `${String(offsets.get(i + 1)).padStart(10, "0")} 00000 n \n`)];
    push(Buffer.from(`${lines.join("")}trailer\n<< /Size ${objs.length + 1} ${trailerExtra} >>\nstartxref\n${xrefAt}\n%%EOF\n`, "latin1"));
  }
  return new Uint8Array(Buffer.concat(parts));
}
