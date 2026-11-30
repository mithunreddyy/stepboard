/**
 * A small PDF text reader with no dependencies. It finds objects by scanning (so a damaged
 * cross-reference table does not matter), expands object streams, inflates Flate streams with
 * `node:zlib`, and walks each page's content stream, decoding text through the font's ToUnicode
 * map or a standard encoding. Positions decide line breaks and word gaps.
 *
 * Not covered: scanned pages (no OCR), encrypted files, and filters other than Flate.
 */
import { inflateRawSync, inflateSync } from "node:zlib";

/** A file that cannot be read; the API reports it as 422 with this message. */
export class FileReadError extends Error {
  readonly status = 422;
}

type Ref = { ref: number };
type Name = { name: string };
type Str = { str: string };
type Dict = { dict: Record<string, Val> };
type Val = number | boolean | null | Ref | Name | Str | Dict | Val[] | { op: string };
type PdfObject = { value: Val; stream?: string };

const WS = /[\0\t\n\f\r ]/;
const DELIM = /[()<>[\]{}/%]/;

/** WinAnsi bytes 0x80-0x9F that differ from Latin-1. */
const WIN_ANSI: Record<number, string> = {
  0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰", 0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž",
  0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ",
};

/** MacRoman bytes 0x80-0xFF, as macOS Quartz writes them. */
const MAC_ROMAN = "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ";

/**
 * Advance widths (AFM, thousandths of an em) of characters 32-126 for the standard fonts a PDF may
 * use without a /Widths array; Arial shares Helvetica's metrics. Without them, word gaps in text
 * drawn one glyph at a time are guessed from a fixed width and words split apart.
 */
const STANDARD_WIDTHS: Record<"helvetica" | "times", number[]> = {
  helvetica: [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
    611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222,
    833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ],
  times: [
    250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611,
    556, 722, 722, 333, 389, 722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278,
    778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
  ],
};

/** Standard widths for a simple font that has none, chosen by its base font name. */
function standardWidths(baseFont: string): (code: number) => number | undefined {
  if (/courier|mono/i.test(baseFont)) return () => 600;
  const table = STANDARD_WIDTHS[/times|serif|georgia|garamond/i.test(baseFont) && !/sans/i.test(baseFont) ? "times" : "helvetica"];
  return (code) => table[code - 32];
}

/** Glyph names that `Differences` arrays commonly use, beyond single letters and `uniXXXX`. */
const GLYPHS: Record<string, string> = {
  space: " ", period: ".", comma: ",", colon: ":", semicolon: ";", hyphen: "-", endash: "–", emdash: "—", bullet: "•", quoteright: "’", quoteleft: "‘",
  quotedblleft: "“", quotedblright: "”", quotesingle: "'", parenleft: "(", parenright: ")", slash: "/", at: "@", ampersand: "&", plus: "+", percent: "%",
  numbersign: "#", dollar: "$", question: "?", exclam: "!", underscore: "_", bar: "|", fi: "fi", fl: "fl",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};

/** Tokenizer over a Latin-1 string (one character per byte). */
class Lexer {
  pos: number;
  readonly s: string;
  constructor(s: string, pos = 0) {
    this.s = s;
    this.pos = pos;
  }

  private skip(): void {
    const s = this.s;
    while (this.pos < s.length) {
      const c = s[this.pos]!;
      if (WS.test(c)) this.pos++;
      else if (c === "%") while (this.pos < s.length && s[this.pos] !== "\n" && s[this.pos] !== "\r") this.pos++;
      else break;
    }
  }

  /** Next value; bare words come back as `{ op }`. Returns undefined at the end. */
  next(): Val | undefined {
    this.skip();
    const s = this.s;
    if (this.pos >= s.length) return undefined;
    const c = s[this.pos]!;
    if (c === "(") return { str: this.literal() };
    if (c === "<") {
      if (s[this.pos + 1] === "<") {
        this.pos += 2;
        const dict: Record<string, Val> = {};
        for (;;) {
          this.skip();
          if (s.startsWith(">>", this.pos) || this.pos >= s.length) {
            this.pos += 2;
            return { dict };
          }
          const key = this.next();
          const value = this.value();
          if (key && typeof key === "object" && "name" in key) dict[key.name] = value ?? null;
        }
      }
      const end = s.indexOf(">", this.pos);
      const hex = s.slice(this.pos + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, "");
      this.pos = end < 0 ? s.length : end + 1;
      const padded = hex.length % 2 ? `${hex}0` : hex;
      let out = "";
      for (let i = 0; i < padded.length; i += 2) out += String.fromCharCode(parseInt(padded.slice(i, i + 2), 16));
      return { str: out };
    }
    if (c === "[") {
      this.pos++;
      const arr: Val[] = [];
      for (;;) {
        this.skip();
        if (s[this.pos] === "]" || this.pos >= s.length) {
          this.pos++;
          return arr;
        }
        const v = this.value();
        if (v !== undefined) arr.push(v);
      }
    }
    if (c === "/") {
      let end = this.pos + 1;
      while (end < s.length && !WS.test(s[end]!) && !DELIM.test(s[end]!)) end++;
      const name = s.slice(this.pos + 1, end).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      this.pos = end;
      return { name };
    }
    if (c === ">" || c === "]" || c === ")" || c === "{" || c === "}") {
      this.pos++;
      return { op: c };
    }
    let end = this.pos;
    while (end < s.length && !WS.test(s[end]!) && !DELIM.test(s[end]!)) end++;
    if (end === this.pos) end++;
    const word = s.slice(this.pos, end);
    this.pos = end;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return Number(word);
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    return { op: word };
  }

  /** Like `next`, but folds `n g R` into a reference. */
  value(): Val | undefined {
    const v = this.next();
    if (typeof v !== "number") return v;
    const save = this.pos;
    const g = this.next();
    if (typeof g === "number") {
      const r = this.next();
      if (r && typeof r === "object" && "op" in r && r.op === "R") return { ref: v };
    }
    this.pos = save;
    return v;
  }

  private literal(): string {
    const s = this.s;
    let depth = 0;
    let out = "";
    this.pos++;
    while (this.pos < s.length) {
      const c = s[this.pos++]!;
      if (c === "\\") {
        const e = s[this.pos++]!;
        const map: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
        if (e in map) out += map[e];
        else if (/[0-7]/.test(e)) {
          let oct = e;
          while (oct.length < 3 && /[0-7]/.test(s[this.pos] ?? "")) oct += s[this.pos++];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else if (e === "\r") {
          if (s[this.pos] === "\n") this.pos++;
        } else if (e !== "\n") out += e;
      } else if (c === "(") {
        depth++;
        out += c;
      } else if (c === ")") {
        if (depth-- === 0) break;
        out += c;
      } else out += c;
    }
    return out;
  }
}

const isDict = (v: Val | undefined): v is Dict => !!v && typeof v === "object" && "dict" in v;
const isName = (v: Val | undefined, n?: string): v is Name => !!v && typeof v === "object" && "name" in v && (n === undefined || v.name === n);
const isRef = (v: Val | undefined): v is Ref => !!v && typeof v === "object" && "ref" in v;
const isStr = (v: Val | undefined): v is Str => !!v && typeof v === "object" && "str" in v;

/** All objects in a file, by number. */
class Document {
  readonly objects = new Map<number, PdfObject>();
  encrypted = false;
  root: Val | undefined;

  constructor(s: string) {
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
      const lex = new Lexer(s, m.index + m[0].length);
      const value = lex.value() ?? null;
      let stream: string | undefined;
      const after = /^\s*stream\r?\n/.exec(s.slice(lex.pos, lex.pos + 20));
      if (after && isDict(value)) {
        const start = lex.pos + after[0].length;
        const len = value.dict.Length;
        const direct = typeof len === "number" && /^\s*endstream/.test(s.slice(start + len, start + len + 20));
        let end = direct ? start + (len as number) : s.indexOf("endstream", start);
        if (end < 0) end = s.length;
        stream = direct ? s.slice(start, end) : s.slice(start, end).replace(/\r?\n$/, "");
        re.lastIndex = end;
      } else re.lastIndex = lex.pos;
      this.objects.set(Number(m[1]), { value, stream });
      if (isDict(value) && isName(value.dict.Type, "XRef")) this.trailer(value);
    }
    for (const m2 of s.matchAll(/trailer\s*<</g)) {
      const t = new Lexer(s, m2.index + "trailer".length).value();
      if (isDict(t)) this.trailer(t);
    }
    for (const [, o] of [...this.objects]) if (isDict(o.value) && isName(o.value.dict.Type, "ObjStm") && o.stream !== undefined) this.expand(o);
    if (this.root === undefined) for (const [, o] of this.objects) if (isDict(o.value) && isName(o.value.dict.Type, "Catalog")) this.root = o.value;
  }

  private trailer(t: Dict): void {
    if (t.dict.Encrypt !== undefined) this.encrypted = true;
    if (t.dict.Root !== undefined) this.root = t.dict.Root;
  }

  private expand(o: PdfObject): void {
    const d = (o.value as Dict).dict;
    const data = this.decode(o);
    if (data === null) return;
    const n = Number(d.N) || 0;
    const first = Number(d.First) || 0;
    const head = new Lexer(data);
    const pairs: [number, number][] = [];
    for (let i = 0; i < n; i++) pairs.push([Number(head.next()), Number(head.next())]);
    for (const [num, off] of pairs) if (!this.objects.has(num) || this.objects.get(num)!.value === null) this.objects.set(num, { value: new Lexer(data, first + off).value() ?? null });
  }

  get(v: Val | undefined): Val | undefined {
    let cur = v;
    for (let i = 0; i < 10 && isRef(cur); i++) cur = this.objects.get(cur.ref)?.value;
    return cur;
  }

  object(v: Val | undefined): PdfObject | undefined {
    return isRef(v) ? this.objects.get(v.ref) : undefined;
  }

  /** A stream's decoded bytes as Latin-1, or null for filters this reader does not handle. */
  decode(o: PdfObject): string | null {
    if (o.stream === undefined || !isDict(o.value)) return null;
    const f = this.get(o.value.dict.Filter);
    const filters = (Array.isArray(f) ? f : f ? [f] : []).map((x) => (isName(this.get(x)) ? (this.get(x) as Name).name : ""));
    let buf = Buffer.from(o.stream, "latin1");
    for (const name of filters) {
      if (name !== "FlateDecode" && name !== "Fl") return null;
      try {
        buf = inflateSync(buf);
      } catch {
        try {
          buf = inflateRawSync(buf.subarray(2));
        } catch {
          return null;
        }
      }
    }
    return buf.toString("latin1");
  }
}

/** How one font turns string bytes into text and widths. */
interface Font {
  bytes: number;
  decode(code: number): string;
  /** Advance in thousandths of the font size. */
  width(code: number): number;
}

function utf16(hex: string): string {
  let out = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return out;
}

/** Parses a ToUnicode CMap into a code-to-text map and the code length in bytes. */
function parseCMap(text: string): { map: Map<number, string>; bytes: number } {
  const map = new Map<number, string>();
  let bytes = 0;
  const hexOf = (v: Val | undefined) => (isStr(v) ? [...v.str].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("") : "");
  const lex = new Lexer(text);
  const stack: Val[] = [];
  for (let v = lex.value(); v !== undefined; v = lex.value()) {
    if (v && typeof v === "object" && "op" in v) {
      if (v.op === "endcodespacerange" && stack[0] !== undefined) bytes ||= (isStr(stack[0]) ? stack[0].str.length : 1);
      if (v.op === "endbfchar") for (let i = 0; i + 1 < stack.length; i += 2) {
        const src = stack[i];
        if (isStr(src)) {
          bytes ||= src.str.length;
          map.set(parseInt(hexOf(src), 16), utf16(hexOf(stack[i + 1])));
        }
      }
      if (v.op === "endbfrange") for (let i = 0; i + 2 < stack.length; i += 3) {
        const lo = parseInt(hexOf(stack[i]), 16);
        const hi = parseInt(hexOf(stack[i + 1]), 16);
        if (isStr(stack[i])) bytes ||= (stack[i] as Str).str.length;
        const dst = stack[i + 2];
        if (Array.isArray(dst)) dst.forEach((d, k) => lo + k <= hi && map.set(lo + k, utf16(hexOf(d))));
        else {
          const base = hexOf(dst);
          const head = base.slice(0, -4);
          const tail = parseInt(base.slice(-4), 16);
          for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, head ? utf16(head) + String.fromCharCode(tail + c - lo) : String.fromCharCode(tail + c - lo));
        }
      }
      stack.length = 0;
    } else stack.push(v);
  }
  return { map, bytes: bytes || 1 };
}

function loadFont(doc: Document, ref: Val | undefined): Font {
  const d = doc.get(ref);
  const dict = isDict(d) ? d.dict : {};
  const type0 = isName(doc.get(dict.Subtype), "Type0");
  let toUnicode: { map: Map<number, string>; bytes: number } | null = null;
  const tu = doc.object(dict.ToUnicode);
  if (tu) {
    const text = doc.decode(tu);
    if (text !== null) toUnicode = parseCMap(text);
  }
  // Simple-font encodings: a base table plus Differences.
  const diffs = new Map<number, string>();
  const enc = doc.get(dict.Encoding);
  const baseName = isName(enc) ? enc.name : isDict(enc) && isName(doc.get(enc.dict.BaseEncoding)) ? (doc.get(enc.dict.BaseEncoding) as Name).name : "WinAnsiEncoding";
  if (isDict(enc) && Array.isArray(doc.get(enc.dict.Differences))) {
    let code = 0;
    for (const item of doc.get(enc.dict.Differences) as Val[]) {
      if (typeof item === "number") code = item;
      else if (isName(item)) {
        const n = item.name;
        const ch = /^uni([0-9A-Fa-f]{4})/.exec(n) ? String.fromCharCode(parseInt(n.slice(3, 7), 16)) : n.length === 1 ? n : GLYPHS[n];
        if (ch !== undefined) diffs.set(code, ch);
        code++;
      }
    }
  }
  // Widths.
  const widths = new Map<number, number>();
  let fallback = 500;
  if (type0) {
    const descs = doc.get(dict.DescendantFonts);
    const desc = doc.get(Array.isArray(descs) ? descs[0] : undefined);
    if (isDict(desc)) {
      if (typeof doc.get(desc.dict.DW) === "number") fallback = doc.get(desc.dict.DW) as number;
      const w = doc.get(desc.dict.W);
      if (Array.isArray(w)) for (let i = 0; i < w.length; ) {
        const c = doc.get(w[i]) as number;
        const next = doc.get(w[i + 1]);
        if (Array.isArray(next)) {
          next.forEach((x, k) => widths.set(c + k, Number(doc.get(x)) || fallback));
          i += 2;
        } else {
          const last = Number(next);
          const width = Number(doc.get(w[i + 2]));
          for (let k = c; k <= last && k - c < 65536; k++) widths.set(k, width);
          i += 3;
        }
      }
    }
  } else {
    const first = Number(doc.get(dict.FirstChar)) || 0;
    const ws = doc.get(dict.Widths);
    if (Array.isArray(ws)) ws.forEach((x, k) => widths.set(first + k, Number(doc.get(x)) || 0));
    else {
      const base = doc.get(dict.BaseFont);
      const std = standardWidths(isName(base) ? base.name : "");
      for (let c = 32; c <= 126; c++) widths.set(c, std(c) ?? fallback);
    }
  }
  const bytes = toUnicode ? toUnicode.bytes : type0 ? 2 : 1;
  return {
    bytes,
    width: (code) => widths.get(code) || fallback,
    decode(code) {
      const mapped = toUnicode?.map.get(code);
      if (mapped !== undefined) return mapped;
      if (diffs.has(code)) return diffs.get(code)!;
      if (type0) return "";
      if (baseName === "WinAnsiEncoding" && WIN_ANSI[code]) return WIN_ANSI[code]!;
      if (baseName === "MacRomanEncoding" && code >= 0x80) return MAC_ROMAN[code - 0x80] ?? "";
      if (baseName === "StandardEncoding" && code === 0x27) return "’";
      if (baseName === "StandardEncoding" && code === 0x60) return "‘";
      return code >= 32 ? String.fromCharCode(code) : "";
    },
  };
}

/** Collects text runs with their positions into lines. */
class Page {
  private lines: string[] = [];
  private line = "";
  private lastY: number | null = null;
  private endX = 0;

  add(text: string, x: number, y: number, endX: number, size: number): void {
    if (!text) return;
    if (this.lastY !== null && Math.abs(y - this.lastY) > size * 0.5) {
      this.lines.push(this.line);
      this.line = "";
    } else if (this.lastY !== null && x - this.endX > size * 0.2 && !this.line.endsWith(" ") && !text.startsWith(" ")) this.line += " ";
    this.line += text;
    this.lastY = y;
    this.endX = endX;
  }

  /** Adds a word gap from a large `TJ` adjustment. */
  gap(): void {
    if (this.line && !this.line.endsWith(" ")) this.line += " ";
  }

  text(): string {
    const all = [...this.lines, this.line].map((l) => l.replace(/\s+$/, ""));
    while (all.length && !all[0]) all.shift();
    while (all.length && !all.at(-1)) all.pop();
    return all.join("\n");
  }
}

function resourcesOf(doc: Document, node: Dict): Record<string, Val> {
  for (let cur: Val | undefined = node, i = 0; isDict(cur) && i < 50; cur = doc.get(cur.dict.Parent), i++) {
    const r = doc.get(cur.dict.Resources);
    if (isDict(r)) return r.dict;
  }
  return {};
}

function runContent(doc: Document, content: string, resources: Record<string, Val>, page: Page, depth = 0): void {
  const fonts = new Map<string, Font>();
  const fontDict = doc.get(resources.Font);
  const xobjects = doc.get(resources.XObject);
  let font: Font | null = null;
  let size = 12;
  let leading = 0;
  // Text position, line start, and the text matrix's scale (Quartz sets the size there with `Tf 1`).
  let tx = 0, ty = 0, lx = 0, ly = 0, sx = 1, sy = 1;
  const operands: Val[] = [];
  const show = (s: string) => {
    if (!font) return;
    let text = "";
    let w = 0;
    for (let i = 0; i + font.bytes <= s.length; i += font.bytes) {
      let code = 0;
      for (let k = 0; k < font.bytes; k++) code = code * 256 + s.charCodeAt(i + k);
      text += font.decode(code);
      w += (font.width(code) / 1000) * size * sx;
    }
    page.add(text, tx, ty, tx + w, size * sy);
    tx += w;
  };
  const lex = new Lexer(content);
  for (let v = lex.value(); v !== undefined; v = lex.value()) {
    if (!(v && typeof v === "object" && "op" in v)) {
      operands.push(v);
      continue;
    }
    const n = (i: number) => Number(operands[i]) || 0;
    switch (v.op) {
      case "BT":
        tx = ty = lx = ly = 0;
        sx = sy = 1;
        break;
      case "Tf": {
        const name = operands[0];
        if (isName(name)) {
          if (!fonts.has(name.name)) fonts.set(name.name, loadFont(doc, isDict(fontDict) ? fontDict.dict[name.name] : undefined));
          font = fonts.get(name.name)!;
        }
        size = Math.abs(n(1)) || size;
        break;
      }
      case "TL":
        leading = n(0);
        break;
      case "Td":
      case "TD":
        if (v.op === "TD") leading = -n(1);
        lx += n(0) * sx;
        ly += n(1) * sy;
        tx = lx;
        ty = ly;
        break;
      case "Tm":
        lx = tx = n(4);
        ly = ty = n(5);
        sx = Math.hypot(n(0), n(1)) || 1;
        sy = Math.hypot(n(2), n(3)) || 1;
        break;
      case "T*":
        ly -= leading * sy;
        tx = lx;
        ty = ly;
        break;
      case "Tj":
        if (isStr(operands[0])) show(operands[0].str);
        break;
      case "'":
      case '"': {
        ly -= leading * sy;
        tx = lx;
        ty = ly;
        const s = operands.at(-1);
        if (isStr(s)) show(s.str);
        break;
      }
      case "TJ": {
        const arr = operands[0];
        if (Array.isArray(arr))
          for (const item of arr) {
            if (isStr(item)) show(item.str);
            else if (typeof item === "number") {
              if (item < -200) page.gap();
              tx -= (item / 1000) * size * sx;
            }
          }
        break;
      }
      case "Do": {
        const name = operands[0];
        if (depth < 5 && isName(name) && isDict(xobjects)) {
          const o = doc.object(xobjects.dict[name.name]);
          if (o && isDict(o.value) && isName(doc.get(o.value.dict.Subtype), "Form")) {
            const inner = doc.decode(o);
            const r = doc.get(o.value.dict.Resources);
            if (inner !== null) runContent(doc, inner, isDict(r) ? r.dict : resources, page, depth + 1);
          }
        }
        break;
      }
    }
    operands.length = 0;
  }
}

function collectPages(doc: Document, node: Val | undefined, out: Dict[], depth = 0): void {
  const d = doc.get(node);
  if (!isDict(d) || depth > 50) return;
  const kids = doc.get(d.dict.Kids);
  if (Array.isArray(kids)) for (const k of kids) collectPages(doc, k, out, depth + 1);
  else if (isName(doc.get(d.dict.Type), "Page") || d.dict.Contents !== undefined) out.push(d);
}

/** The text of a PDF, pages separated by a blank line. */
export function extractPdfText(bytes: Uint8Array): string {
  const s = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  if (!s.slice(0, 1024).includes("%PDF-")) throw new FileReadError("This file is not a PDF");
  const doc = new Document(s);
  if (doc.encrypted) throw new FileReadError("This PDF is password-protected");
  const root = doc.get(doc.root);
  const pages: Dict[] = [];
  if (isDict(root)) collectPages(doc, root.dict.Pages, pages);
  const texts: string[] = [];
  for (const p of pages) {
    const contents = doc.get(p.dict.Contents);
    const refs = Array.isArray(contents) ? contents : [p.dict.Contents];
    const content = refs.map((r) => {
      const o = doc.object(r);
      return o ? doc.decode(o) ?? "" : "";
    }).join("\n");
    const page = new Page();
    runContent(doc, content, resourcesOf(doc, p), page);
    texts.push(page.text());
  }
  const text = texts.join("\n\n").trim();
  if (!text) throw new FileReadError("No text found; this PDF may be a scanned image");
  return texts.join("\n\n").replace(/^\n+|\n+$/g, "");
}
