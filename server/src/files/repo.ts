/**
 * The Files library. Metadata lives in `files`, each version's text (and CSV/JSON value) in
 * `file_texts` keyed by the SHA-256 of the text plus the file type (the same text parses differently as CSV and as plain text), and the original bytes in a folder beside the
 * database, named by their own hash. A run freezes the versions it reads into `run_files`, so a
 * later replace, edit or delete never changes what that run sees.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ConflictError, MEMORY_KEY, NotFoundError, ValidationError } from "../db/repositories.ts";
import type { FrozenFile, Json } from "../engine/types.ts";
import { detectType, readFile, type FileType } from "./parse.ts";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface FileMeta {
  name: string;
  type: FileType;
  originalName: string;
  size: number;
  version: string;
  edited: boolean;
  createdAt: string;
  updatedAt: string;
}

export type { FrozenFile };

type Row = { name: string; type: string; original_name: string; size: number; bytes_hash: string; version: string; edited: number; created_at: string; updated_at: string };

const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

function toMeta(r: Row): FileMeta {
  return { name: r.name, type: r.type as FileType, originalName: r.original_name, size: r.size, version: r.version, edited: !!r.edited, createdAt: r.created_at, updatedAt: r.updated_at };
}

function checkName(name: string): void {
  if (!MEMORY_KEY.test(name)) throw new ValidationError("File names are letters, digits or _ (up to 64)");
}

export class FileRepo {
  private db: DatabaseSync;
  private dir: string;

  constructor(db: DatabaseSync, dir: string) {
    this.db = db;
    this.dir = dir;
  }

  list(): FileMeta[] {
    return (this.db.prepare("SELECT * FROM files ORDER BY name").all() as Row[]).map(toMeta);
  }

  get(name: string): FileMeta | undefined {
    const r = this.db.prepare("SELECT * FROM files WHERE name = ?").get(name) as Row | undefined;
    return r && toMeta(r);
  }

  text(name: string): { text: string; data: Json | null } | undefined {
    const r = this.db.prepare("SELECT t.text, t.data FROM files f JOIN file_texts t ON t.version = f.version AND t.type = f.type WHERE f.name = ?").get(name) as { text: string; data: string | null } | undefined;
    return r && { text: r.text, data: r.data === null ? null : (JSON.parse(r.data) as Json) };
  }

  bytes(name: string): Uint8Array | undefined {
    const r = this.db.prepare("SELECT bytes_hash FROM files WHERE name = ?").get(name) as { bytes_hash: string } | undefined;
    const path = r && join(this.dir, r.bytes_hash);
    return path && existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
  }

  /** Adds a file, or replaces it when `replace` is set; extraction happens here, once. */
  put(name: string, originalName: string, bytes: Uint8Array, opts: { replace?: boolean } = {}): FileMeta {
    checkName(name);
    if (bytes.length > MAX_FILE_BYTES) throw new ValidationError("File is larger than 10 MB");
    const old = this.get(name);
    if (old && !opts.replace) throw new ConflictError(`A file named '${name}' already exists`);
    const type = detectType(originalName, bytes);
    const { text, data } = readFile(type, bytes);
    const bytesHash = sha256(bytes);
    const version = this.storeText(type, text, data);
    mkdirSync(this.dir, { recursive: true });
    const path = join(this.dir, bytesHash);
    if (!existsSync(path)) writeFileSync(path, bytes);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO files (name, type, original_name, size, bytes_hash, version, edited, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (name) DO UPDATE SET type = excluded.type, original_name = excluded.original_name, size = excluded.size, bytes_hash = excluded.bytes_hash, version = excluded.version, edited = 0, updated_at = excluded.updated_at`,
      )
      .run(name, type, originalName, bytes.length, bytesHash, version, now, now);
    if (old) this.gc();
    return this.get(name)!;
  }

  /** Saves hand-corrected text as a new version. */
  saveText(name: string, text: string): FileMeta {
    const meta = this.get(name);
    if (!meta) throw new NotFoundError(`File '${name}' is not in the library`);
    if (meta.type === "csv" || meta.type === "json") throw new ValidationError("Only PDF, text and Markdown files have editable text");
    const version = this.storeText(meta.type, text, null);
    this.db.prepare("UPDATE files SET version = ?, edited = 1, updated_at = ? WHERE name = ?").run(version, new Date().toISOString(), name);
    this.gc();
    return this.get(name)!;
  }

  rename(from: string, to: string): void {
    checkName(to);
    if (!this.get(from)) throw new NotFoundError(`File '${from}' is not in the library`);
    if (this.get(to)) throw new ConflictError(`A file named '${to}' already exists`);
    this.db.prepare("UPDATE files SET name = ?, updated_at = ? WHERE name = ?").run(to, new Date().toISOString(), from);
  }

  delete(name: string): boolean {
    const gone = Number(this.db.prepare("DELETE FROM files WHERE name = ?").run(name).changes) > 0;
    if (gone) this.gc();
    return gone;
  }

  /** The current versions of `names`, without recording them for a run (Composer test runs). */
  current(names: string[]): Record<string, FrozenFile> {
    const out: Record<string, FrozenFile> = {};
    for (const name of new Set(names)) {
      const meta = this.get(name);
      const t = meta && this.text(name);
      if (meta && t) out[name] = { name, type: meta.type, version: meta.version, text: t.text, data: t.data };
    }
    return out;
  }

  /** Records the current versions of `names` for a run; names not in the library are left out. */
  freeze(runId: string, names: string[]): Record<string, FrozenFile> {
    const insert = this.db.prepare("INSERT OR REPLACE INTO run_files (run_id, name, version, type) VALUES (?, ?, ?, ?)");
    for (const name of new Set(names)) {
      const meta = this.get(name);
      if (meta) insert.run(runId, name, meta.version, meta.type);
    }
    return this.frozen(runId);
  }

  /** The files a run froze, as it froze them. */
  frozen(runId: string): Record<string, FrozenFile> {
    const rows = this.db.prepare("SELECT r.name, r.type, r.version, t.text, t.data FROM run_files r JOIN file_texts t ON t.version = r.version AND t.type = r.type WHERE r.run_id = ? ORDER BY r.name").all(runId) as { name: string; type: string; version: string; text: string; data: string | null }[];
    const out: Record<string, FrozenFile> = {};
    for (const r of rows) out[r.name] = { name: r.name, type: r.type as FileType, version: r.version, text: r.text, data: r.data === null ? null : (JSON.parse(r.data) as Json) };
    return out;
  }

  /** Deletes texts no file or run refers to, and bytes no file refers to. */
  gc(): void {
    this.db.prepare("DELETE FROM run_files WHERE run_id NOT IN (SELECT id FROM runs)").run();
    this.db
      .prepare(
        `DELETE FROM file_texts WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.version = file_texts.version AND f.type = file_texts.type)
         AND NOT EXISTS (SELECT 1 FROM run_files r WHERE r.version = file_texts.version AND r.type = file_texts.type)`,
      )
      .run();
    if (!existsSync(this.dir)) return;
    const used = new Set((this.db.prepare("SELECT bytes_hash FROM files").all() as { bytes_hash: string }[]).map((r) => r.bytes_hash));
    for (const f of readdirSync(this.dir)) if (/^[0-9a-f]{64}$/.test(f) && !used.has(f)) unlinkSync(join(this.dir, f));
  }

  private storeText(type: FileType, text: string, data: Json | null): string {
    const version = sha256(text);
    this.db.prepare("INSERT OR IGNORE INTO file_texts (version, type, text, data) VALUES (?, ?, ?, ?)").run(version, type, text, data === null ? null : JSON.stringify(data));
    return version;
  }
}
