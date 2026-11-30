/**
 * StepScript: a small, side-effect-free expression language used inside `{{ }}` templates.
 *
 * Hand-written pipeline: tokenizer → recursive-descent (precedence-climbing) parser → AST →
 * tree-walking evaluator. There is no `eval`/`Function`, prototype access is blocked, and only a
 * whitelist of pure builtins can be called. Parsed ASTs are memoised because the same templates
 * are evaluated on every run.
 *
 * Grammar (lowest to highest precedence):
 *   ternary   := or ('?' ternary ':' ternary)?
 *   or        := and ('||' and)*            also '??'
 *   and       := equality ('&&' equality)*
 *   equality  := compare (('=='|'!=') compare)*
 *   compare   := additive (('<'|'<='|'>'|'>=') additive)*
 *   additive  := mult (('+'|'-') mult)*
 *   mult      := unary (('*'|'/'|'%') unary)*
 *   unary     := ('!'|'-') unary | postfix
 *   postfix   := primary ('.' ident | '[' ternary ']')*
 *   primary   := number | string | true | false | null | ident | ident '(' args ')'
 *              | '(' ternary ')' | '[' items ']' | '{' pairs '}'
 */
import type { Json } from "./types.ts";

/** Token kinds produced by the tokenizer. */
type TokenKind = "num" | "str" | "ident" | "op" | "eof";

/** A lexical token with its source offset (for error messages). */
interface Token {
  kind: TokenKind;
  value: string;
  pos: number;
}

/** AST node shapes. */
export type Ast =
  | { k: "lit"; v: Json }
  | { k: "id"; name: string }
  | { k: "member"; obj: Ast; prop: Ast }
  | { k: "call"; fn: string; args: Ast[] }
  | { k: "unary"; op: string; arg: Ast }
  | { k: "bin"; op: string; left: Ast; right: Ast }
  | { k: "cond"; test: Ast; yes: Ast; no: Ast }
  | { k: "arr"; items: Ast[] }
  | { k: "obj"; pairs: { key: string; value: Ast }[] };

/** Error raised for malformed expressions or evaluation failures; carries the source offset. */
export class ExpressionError extends Error {
  pos: number;
  /** Builds an error that remembers where in the expression it happened. */
  constructor(message: string, pos = -1) {
    super(message);
    this.name = "ExpressionError";
    this.pos = pos;
  }
}

/** Multi-character operators, longest first so the tokenizer is greedy. */
const OPERATORS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "??", "<", ">", "+", "-", "*", "/", "%", "!", "?", ":", ".", ",", "(", ")", "[", "]", "{", "}", "|"];

/** Closing quote for each opening quote; curly quotes come from local models and macOS text fields. */
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "\u201c": "\u201d", "\u2018": "\u2019" };

/** Jinja-style filter names that mean an existing function: `items | length` is `len(items)`. */
const FILTER_ALIASES: Record<string, string> = { length: "len", count: "len", tojson: "json", int: "number", float: "number", d: "default" };

/** Property names that could reach the host prototype chain. */
const FORBIDDEN_PROPS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Splits an expression into tokens. Supports single/double-quoted strings with escapes,
 * decimal numbers, identifiers ($ and _ allowed) and the operator set above.
 */
export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))!;
      tokens.push({ kind: "num", value: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    if (Object.hasOwn(QUOTES, ch)) {
      const close = QUOTES[ch]!;
      let j = i + 1;
      let out = "";
      while (j < src.length && src[j] !== close) {
        if (src[j] === "\\") {
          const next = src[j + 1];
          out += next === "n" ? "\n" : next === "t" ? "\t" : (next ?? "");
          j += 2;
        } else {
          out += src[j];
          j++;
        }
      }
      if (j >= src.length) throw new ExpressionError("Unterminated string", i);
      tokens.push({ kind: "str", value: out, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      tokens.push({ kind: "ident", value: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExpressionError(`Unexpected character '${ch}'`, i);
    tokens.push({ kind: "op", value: op, pos: i });
    i += op.length;
  }
  tokens.push({ kind: "eof", value: "", pos: src.length });
  return tokens;
}

/** Recursive-descent parser over a token array. One instance per parse. */
class Parser {
  private tokens: Token[];
  private i = 0;

  /** One parser per expression; instances are never reused. */
  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  /** Returns the current token without consuming it. */
  private peek(): Token {
    return this.tokens[this.i]!;
  }

  /** Consumes and returns the current token. */
  private next(): Token {
    return this.tokens[this.i++]!;
  }

  /** Consumes the operator `op` if it is next; reports whether it did. */
  private accept(op: string): boolean {
    const t = this.peek();
    if (t.kind === "op" && t.value === op) {
      this.i++;
      return true;
    }
    return false;
  }

  /** Consumes the operator `op` or throws a positioned syntax error. */
  private expect(op: string): void {
    if (!this.accept(op)) {
      const t = this.peek();
      throw new ExpressionError(`Expected '${op}' but found '${t.value || "end"}'`, t.pos);
    }
  }

  /** Parses a whole expression and checks that nothing is left over. */
  parseAll(): Ast {
    const ast = this.ternary();
    const t = this.peek();
    if (t.kind !== "eof") throw new ExpressionError(`Unexpected '${t.value}'`, t.pos);
    return ast;
  }

  /** ternary := or ('?' ternary ':' ternary)? */
  private ternary(): Ast {
    const test = this.or();
    if (this.accept("?")) {
      const yes = this.ternary();
      this.expect(":");
      const no = this.ternary();
      return { k: "cond", test, yes, no };
    }
    return test;
  }

  /** Generic left-associative binary level: parses `sub (op sub)*` for the given operators. */
  private binary(ops: string[], sub: () => Ast): Ast {
    let left = sub();
    for (;;) {
      const t = this.peek();
      if (t.kind === "op" && ops.includes(t.value)) {
        this.i++;
        left = { k: "bin", op: t.value, left, right: sub() };
      } else return left;
    }
  }

  /** or := and (('||' | '??') and)* */
  private or(): Ast {
    return this.binary(["||", "??"], () => this.and());
  }

  /** and := equality ('&&' equality)* */
  private and(): Ast {
    return this.binary(["&&"], () => this.equality());
  }

  /** equality := compare (('=='|'!='|'==='|'!==') compare)* */
  private equality(): Ast {
    return this.binary(["==", "!=", "===", "!=="], () => this.compare());
  }

  /** compare := additive (('<'|'<='|'>'|'>=') additive)* */
  private compare(): Ast {
    return this.binary(["<", "<=", ">", ">="], () => this.additive());
  }

  /** additive := mult (('+'|'-') mult)* */
  private additive(): Ast {
    return this.binary(["+", "-"], () => this.mult());
  }

  /** mult := unary (('*'|'/'|'%') unary)* */
  private mult(): Ast {
    return this.binary(["*", "/", "%"], () => this.unary());
  }

  /** unary := ('!'|'-') unary | postfix */
  private unary(): Ast {
    if (this.accept("!")) return { k: "unary", op: "!", arg: this.unary() };
    if (this.accept("-")) return { k: "unary", op: "-", arg: this.unary() };
    return this.postfix();
  }

  /** postfix := primary ('.' ident | '[' expr ']' | '|' ident ('(' args ')')?)* */
  private postfix(): Ast {
    let obj = this.primary();
    for (;;) {
      if (this.accept("|")) {
        // A filter is a call with the value so far as its first argument, binding as tightly as '.'.
        const t = this.next();
        if (t.kind !== "ident") throw new ExpressionError("Expected a function name after '|'", t.pos);
        const fn = FILTER_ALIASES[t.value] ?? t.value;
        if (!Object.hasOwn(BUILTINS, fn)) throw new ExpressionError(`Unknown function '${t.value}'`, t.pos);
        const args: Ast[] = [obj];
        if (this.accept("(") && !this.accept(")")) {
          do args.push(this.ternary());
          while (this.accept(","));
          this.expect(")");
        }
        obj = { k: "call", fn, args };
        continue;
      }
      if (this.accept(".")) {
        const t = this.next();
        if (t.kind !== "ident") throw new ExpressionError("Expected a property name after '.'", t.pos);
        obj = { k: "member", obj, prop: { k: "lit", v: t.value } };
      } else if (this.accept("[")) {
        const prop = this.ternary();
        this.expect("]");
        obj = { k: "member", obj, prop };
      } else return obj;
    }
  }

  /** primary := literal | identifier | call | group | array | object */
  private primary(): Ast {
    const t = this.next();
    if (t.kind === "num") return { k: "lit", v: Number(t.value) };
    if (t.kind === "str") return { k: "lit", v: t.value };
    if (t.kind === "ident") {
      if (t.value === "true") return { k: "lit", v: true };
      if (t.value === "false") return { k: "lit", v: false };
      if (t.value === "null") return { k: "lit", v: null };
      if (this.accept("(")) {
        if (!Object.hasOwn(BUILTINS, t.value)) throw new ExpressionError(`Unknown function '${t.value}'`, t.pos);
        const args: Ast[] = [];
        if (!this.accept(")")) {
          do args.push(this.ternary());
          while (this.accept(","));
          this.expect(")");
        }
        return { k: "call", fn: t.value, args };
      }
      return { k: "id", name: t.value };
    }
    if (t.kind === "op" && t.value === "(") {
      const inner = this.ternary();
      this.expect(")");
      return inner;
    }
    if (t.kind === "op" && t.value === "[") {
      const items: Ast[] = [];
      if (!this.accept("]")) {
        do items.push(this.ternary());
        while (this.accept(","));
        this.expect("]");
      }
      return { k: "arr", items };
    }
    if (t.kind === "op" && t.value === "{") {
      const pairs: { key: string; value: Ast }[] = [];
      if (!this.accept("}")) {
        do {
          const key = this.next();
          if (key.kind !== "ident" && key.kind !== "str") throw new ExpressionError("Expected an object key", key.pos);
          this.expect(":");
          pairs.push({ key: key.value, value: this.ternary() });
        } while (this.accept(","));
        this.expect("}");
      }
      return { k: "obj", pairs };
    }
    throw new ExpressionError(`Unexpected '${t.value || "end of expression"}'`, t.pos);
  }
}

/** Converts any value to a display string (objects become compact JSON). */
export function toText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/** Structural equality for JSON values (used by `==`, so objects compare by content). */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Whitelisted pure functions callable from expressions. */
const BUILTINS: Record<string, (...args: unknown[]) => unknown> = {
  /** Length of a string, array or object (key count). */
  len: (v) => (typeof v === "string" || Array.isArray(v) ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0),
  /** Upper-cases text. */
  upper: (v) => toText(v).toUpperCase(),
  /** Lower-cases text. */
  lower: (v) => toText(v).toLowerCase(),
  /** Trims surrounding whitespace. */
  trim: (v) => toText(v).trim(),
  /** Serialises a value to JSON text. */
  json: (v) => JSON.stringify(v ?? null),
  /** Parses JSON text; returns null when invalid. */
  parse: (v) => {
    try {
      return JSON.parse(toText(v));
    } catch {
      return null;
    }
  },
  /** Substring test for text, membership test for arrays. */
  contains: (hay, needle) => (Array.isArray(hay) ? hay.some((x) => jsonEqual(x, needle)) : toText(hay).includes(toText(needle))),
  /** Object keys. */
  keys: (v) => (v && typeof v === "object" ? Object.keys(v) : []),
  /** Joins an array into text. */
  join: (v, sep) => (Array.isArray(v) ? v.map(toText).join(sep === undefined ? "," : toText(sep)) : toText(v)),
  /** Splits text into an array. */
  split: (v, sep) => toText(v).split(sep === undefined ? "," : toText(sep)),
  /** Rounds to `digits` decimals (default 0). */
  round: (v, digits) => {
    const f = 10 ** (Number(digits) || 0);
    return Math.round(Number(v) * f) / f;
  },
  /** Converts to a number (NaN becomes null so it stays JSON-safe). */
  number: (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  },
  /** Converts to text. */
  string: (v) => toText(v),
  /** Returns `fallback` when `v` is null/undefined/empty string. */
  default: (v, fallback) => (v === null || v === undefined || v === "" ? fallback : v),
  /** First `n` items of an array (or characters of text). */
  first: (v) => (Array.isArray(v) ? (v[0] ?? null) : typeof v === "string" ? (v[0] ?? null) : null),
  last: (v) => (Array.isArray(v) ? (v.at(-1) ?? null) : typeof v === "string" ? (v.at(-1) ?? null) : null),
  take: (v, n) => (Array.isArray(v) || typeof v === "string" ? v.slice(0, Number(n)) : v),
  /** Picks one field from every object in an array. */
  pluck: (v, key) => (Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>)[toText(key)] ?? null : null)) : []),
  /** Sums an array of numbers. */
  sum: (v) => (Array.isArray(v) ? v.reduce((a: number, x) => a + (Number(x) || 0), 0) : 0),
  /** Percent-encodes text for use inside a URL (e.g. "M&M.NS" → "M%26M.NS"). */
  encode: (v) => encodeURIComponent(toText(v)),
  /** Current time as an ISO string (not memoisation-safe; steps using it should disable caching). */
  now: () => new Date().toISOString(),
};

/** Names of the builtins, exposed for the board's autocomplete and the Composer prompt. */
export const BUILTIN_NAMES = Object.keys(BUILTINS);

/** Parsed-AST cache keyed by source text. Bounded so pathological inputs cannot grow it forever. */
const AST_CACHE = new Map<string, Ast>();

/** Parses an expression (memoised). Throws ExpressionError on syntax errors. */
export function parseExpression(src: string): Ast {
  const hit = AST_CACHE.get(src);
  if (hit) return hit;
  const ast = new Parser(tokenize(src)).parseAll();
  if (AST_CACHE.size > 5000) AST_CACHE.clear();
  AST_CACHE.set(src, ast);
  return ast;
}

/** Reads `prop` from `obj` safely: own properties only, prototype names blocked, missing → undefined. */
function getMember(obj: unknown, prop: unknown): unknown {
  if (obj === null || obj === undefined) return undefined;
  const key = typeof prop === "number" ? prop : toText(prop);
  if (typeof key === "string" && FORBIDDEN_PROPS.has(key)) throw new ExpressionError(`Access to '${key}' is not allowed`);
  if (typeof obj === "string") {
    if (key === "length") return obj.length;
    return typeof key === "number" ? obj[key] : undefined;
  }
  if (Array.isArray(obj)) {
    if (key === "length") return obj.length;
    const idx = typeof key === "number" ? key : Number(key);
    return Number.isInteger(idx) ? obj[idx < 0 ? obj.length + idx : idx] : undefined;
  }
  if (typeof obj === "object") return Object.hasOwn(obj, key) ? (obj as Record<string | number, unknown>)[key] : undefined;
  return undefined;
}

/** Evaluates an AST against a scope of variables. Arithmetic on text follows JS `+` concatenation. */
export function evaluateAst(ast: Ast, scope: Record<string, unknown>): unknown {
  switch (ast.k) {
    case "lit":
      return ast.v;
    case "id":
      return Object.hasOwn(scope, ast.name) ? scope[ast.name] : undefined;
    case "member":
      return getMember(evaluateAst(ast.obj, scope), evaluateAst(ast.prop, scope));
    case "call":
      return BUILTINS[ast.fn]!(...ast.args.map((a) => evaluateAst(a, scope)));
    case "unary": {
      const v = evaluateAst(ast.arg, scope);
      return ast.op === "!" ? !v : -Number(v);
    }
    case "cond":
      return evaluateAst(ast.test, scope) ? evaluateAst(ast.yes, scope) : evaluateAst(ast.no, scope);
    case "arr":
      return ast.items.map((a) => evaluateAst(a, scope));
    case "obj": {
      const out: Record<string, unknown> = {};
      for (const p of ast.pairs) {
        if (FORBIDDEN_PROPS.has(p.key)) throw new ExpressionError(`Key '${p.key}' is not allowed`);
        out[p.key] = evaluateAst(p.value, scope);
      }
      return out;
    }
    case "bin":
      return evaluateBinary(ast.op, ast.left, ast.right, scope);
  }
}

/** Evaluates binary operators, short-circuiting the logical ones. */
function evaluateBinary(op: string, l: Ast, r: Ast, scope: Record<string, unknown>): unknown {
  if (op === "&&") return evaluateAst(l, scope) && evaluateAst(r, scope);
  if (op === "||") return evaluateAst(l, scope) || evaluateAst(r, scope);
  if (op === "??") return evaluateAst(l, scope) ?? evaluateAst(r, scope);
  const a = evaluateAst(l, scope);
  const b = evaluateAst(r, scope);
  switch (op) {
    case "==":
    case "===":
      return jsonEqual(a, b);
    case "!=":
    case "!==":
      return !jsonEqual(a, b);
    case "<":
      return (a as number) < (b as number);
    case "<=":
      return (a as number) <= (b as number);
    case ">":
      return (a as number) > (b as number);
    case ">=":
      return (a as number) >= (b as number);
    case "+":
      return typeof a === "string" || typeof b === "string" ? toText(a) + toText(b) : Number(a) + Number(b);
    case "-":
      return Number(a) - Number(b);
    case "*":
      return Number(a) * Number(b);
    case "/":
      return Number(a) / Number(b);
    case "%":
      return Number(a) % Number(b);
  }
  throw new ExpressionError(`Unknown operator '${op}'`);
}

/** Parses and evaluates in one go. Undefined results are normalised to null (JSON-safe). */
export function evaluate(src: string, scope: Record<string, unknown>): Json {
  const v = evaluateAst(parseExpression(src), scope);
  return v === undefined ? null : (v as Json);
}

/**
 * Lists the step ids an expression reads through `steps.<id>` or `steps["<id>"]`.
 * Used by the validator to reject references to steps that are not upstream.
 */
/** `steps.<id>.<field>` reads with a literal field, as `{ step, field }` pairs (`sub` for `steps.<id>.<field>.<sub>`). */
export function collectStepFields(src: string): { step: string; field: string; sub?: string }[] {
  const out: { step: string; field: string; sub?: string }[] = [];
  const stepOf = (a: Ast): string | null => (a.k === "member" && a.obj.k === "id" && a.obj.name === "steps" && a.prop.k === "lit" && typeof a.prop.v === "string" ? a.prop.v : null);
  const walk = (a: Ast): void => {
    if (a.k === "member") {
      const o = a.obj;
      const step = stepOf(o);
      if (step && a.prop.k === "lit" && typeof a.prop.v === "string") out.push({ step, field: a.prop.v });
      if (o.k === "member" && o.prop.k === "lit" && typeof o.prop.v === "string" && a.prop.k === "lit" && typeof a.prop.v === "string") {
        const outer = stepOf(o.obj);
        if (outer) out.push({ step: outer, field: o.prop.v, sub: a.prop.v });
      }
      walk(a.obj);
      walk(a.prop);
    } else if (a.k === "call") a.args.forEach(walk);
    else if (a.k === "unary") walk(a.arg);
    else if (a.k === "bin") {
      walk(a.left);
      walk(a.right);
    } else if (a.k === "cond") {
      walk(a.test);
      walk(a.yes);
      walk(a.no);
    } else if (a.k === "arr") a.items.forEach(walk);
    else if (a.k === "obj") a.pairs.forEach((p) => walk(p.value));
  };
  walk(parseExpression(src));
  return out;
}

export function collectStepRefs(src: string): string[] {
  const refs = new Set<string>();
  /** Walks the AST looking for member accesses rooted at the `steps` identifier. */
  const walk = (a: Ast): void => {
    switch (a.k) {
      case "member":
        if (a.obj.k === "id" && a.obj.name === "steps" && a.prop.k === "lit" && typeof a.prop.v === "string") refs.add(a.prop.v);
        walk(a.obj);
        walk(a.prop);
        break;
      case "call":
        a.args.forEach(walk);
        break;
      case "unary":
        walk(a.arg);
        break;
      case "bin":
        walk(a.left);
        walk(a.right);
        break;
      case "cond":
        walk(a.test);
        walk(a.yes);
        walk(a.no);
        break;
      case "arr":
        a.items.forEach(walk);
        break;
      case "obj":
        a.pairs.forEach((p) => walk(p.value));
        break;
    }
  };
  walk(parseExpression(src));
  return [...refs];
}
