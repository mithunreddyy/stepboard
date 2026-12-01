/**
 * Encryption for what must not sit readable in the database file: secret values, the AI service
 * key and webhook secrets. AES-256-GCM with a key kept outside the data folder, so a copy of the
 * database (or a backup) is not enough on its own.
 *
 * The key comes from STEPBOARD_KEY, else the macOS Keychain, else a file only you can read.
 * This does not protect against someone who can run programs as you.
 */
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const PREFIX = "enc:v1:";

export interface Vault {
  seal(text: string): string;
  /** The original of a sealed value; a value that was never sealed comes back unchanged. */
  open(stored: string): string;
}

/** No encryption (throwaway databases). It refuses to hand out sealed text as if it were a value. */
export const PLAIN: Vault = {
  seal: (text) => text,
  open: (stored) => {
    if (stored.startsWith(PREFIX)) throw new Error("This database has encrypted values and no key was given");
    return stored;
  },
};

export function vault(key: Buffer): Vault {
  if (key.length !== 32) throw new Error("The secret key must be 32 bytes");
  return {
    seal(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    open(stored) {
      if (!stored.startsWith(PREFIX)) return stored;
      const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      try {
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
      } catch {
        throw new Error("The secret key does not match the one this database was encrypted with");
      }
    },
  };
}

/** Every place a sealed value lives: how to list the stored text and how to write it back. */
const PLACES = [
  { read: "SELECT name AS id, value AS text FROM secrets", write: "UPDATE secrets SET value = ? WHERE name = ?" },
  { read: "SELECT id, hook_secret AS text FROM workflows WHERE hook_secret IS NOT NULL", write: "UPDATE workflows SET hook_secret = ? WHERE id = ?" },
  { read: "SELECT key AS id, json_extract(value, '$.apiKey') AS text FROM settings WHERE key = 'ai' AND json_extract(value, '$.apiKey') != ''", write: "UPDATE settings SET value = json_set(value, '$.apiKey', ?) WHERE key = ?" },
];

const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as { id: string; text: string }[];

/** Whether the database already holds sealed values (so a new key must not be made up). */
export function hasSealed(db: DatabaseSync): boolean {
  return PLACES.some((p) => rows(db, p.read).some((r) => r.text.startsWith(PREFIX)));
}

/**
 * Checks every sealed value opens with this key, then seals those still readable. Returns how many
 * were newly sealed. Nothing is changed if any value fails to open.
 */
export function sealStored(db: DatabaseSync, v: Vault): number {
  const found = PLACES.map((p) => ({ ...p, rows: rows(db, p.read) }));
  for (const p of found) for (const r of p.rows) v.open(r.text);
  const plain = found.flatMap((p) => p.rows.filter((r) => !r.text.startsWith(PREFIX)).map((r) => ({ write: p.write, ...r })));
  if (!plain.length || v === PLAIN) return 0;
  db.exec("BEGIN");
  try {
    for (const r of plain) db.prepare(r.write).run(v.seal(r.text), r.id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  // The readable text would otherwise linger in the file's free pages and its write-ahead log.
  db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
  return plain.length;
}

/** A 32-byte key written as 64 hex characters or base64. */
function parseKey(text: string, from: string): Buffer {
  const t = text.trim();
  const key = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (key.length !== 32) throw new Error(`The key in ${from} is not 32 bytes (64 hex characters or base64)`);
  return key;
}

/** Runs the macOS `security` tool; commands go on stdin so the key never shows in the process list. */
function keychain(command: string): string | null {
  const r = spawnSync("security", ["-i"], { input: `${command}\n`, encoding: "utf8", timeout: 60_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

export interface KeySource {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  file?: string;
}

/**
 * Finds the key, creating one only when `mayCreate` (the database has nothing sealed yet).
 * Returns where it came from, for the startup message.
 */
export function loadKey(mayCreate: boolean, source: KeySource = {}): { key: Buffer; from: string } {
  const env = source.env ?? process.env;
  if (env.STEPBOARD_KEY) return { key: parseKey(env.STEPBOARD_KEY, "STEPBOARD_KEY"), from: "STEPBOARD_KEY" };
  const file = source.file ?? env.STEPBOARD_KEY_FILE ?? join(homedir(), ".config", "stepboard", "secret.key");
  const mac = (source.platform ?? process.platform) === "darwin" && !env.STEPBOARD_KEY_FILE;
  if (mac) {
    const found = keychain("find-generic-password -s stepboard -a secret-key -w");
    if (found) return { key: parseKey(found, "the Keychain item 'stepboard'"), from: "the macOS Keychain" };
  }
  if (existsSync(file)) return { key: parseKey(readFileSync(file, "utf8"), file), from: file };
  if (!mayCreate) {
    throw new Error(`This database has encrypted secrets, but their key was not found. Looked in STEPBOARD_KEY, ${mac ? "the Keychain item 'stepboard' and " : ""}${file}. Restore the key to start; nothing was changed.`);
  }
  const key = randomBytes(32);
  if (mac) {
    keychain(`add-generic-password -s stepboard -a secret-key -w ${key.toString("hex")}`);
    // Read back: only a key that can be found again is safe to encrypt with.
    if (keychain("find-generic-password -s stepboard -a secret-key -w") === key.toString("hex")) return { key, from: "the macOS Keychain" };
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${key.toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  return { key, from: file };
}
