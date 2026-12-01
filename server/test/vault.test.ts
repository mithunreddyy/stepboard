/**
 * Secrets at rest: unreadable in the database file, readable to the app, and never lost to a
 * missing or wrong key.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp } from "../src/app.ts";
import { SettingsRepo } from "../src/db/repositories.ts";
import { loadKey, vault } from "../src/db/vault.ts";
import { DatabaseSync } from "node:sqlite";

async function inTemp(check: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "stepboard-vault-"));
  try {
    await check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const open = (dir: string, key?: Buffer) => createApp({ dbPath: join(dir, "stepboard.db"), ai: new MockProvider(), cron: false, ...(key ? { secretKey: () => key } : {}) });
/** Everything in the database file and its log, as text. */
const onDisk = (dir: string) => readdirSync(dir).filter((f) => f.startsWith("stepboard.db")).map((f) => readFileSync(join(dir, f), "latin1")).join("");

test("values saved readable are encrypted on the next start, and still work", () =>
  inTemp(async (dir) => {
    let app = open(dir);
    app.secrets.set("token", "plain-token-value");
    app.workflows.create({ id: "wf", name: "W", graph: { nodes: [], edges: [] } });
    app.workflows.setHookSecret("wf", "plain-hook-value");
    await app.close();
    const raw = new DatabaseSync(join(dir, "stepboard.db"));
    new SettingsRepo(raw).setAi({ baseUrl: "https://example.test/v1", model: "m", apiKey: "plain-api-key" });
    raw.close();
    assert.match(onDisk(dir), /plain-token-value/);

    const key = randomBytes(32);
    app = open(dir, key);
    assert.equal(app.secrets.all().token, "plain-token-value");
    assert.equal(app.workflows.hookSecret("wf"), "plain-hook-value");
    app.secrets.set("later", "another-secret-value");
    await app.close();
    for (const value of ["plain-token-value", "plain-hook-value", "plain-api-key", "another-secret-value"]) assert.ok(!onDisk(dir).includes(value), value);

    app = open(dir, key);
    assert.deepEqual(app.secrets.all(), { token: "plain-token-value", later: "another-secret-value" });
    await app.close();
  }));

test("a missing or wrong key stops the start and changes nothing", () =>
  inTemp(async (dir) => {
    const key = randomBytes(32);
    let app = open(dir, key);
    app.secrets.set("token", "keep-me");
    await app.close();
    assert.throws(() => open(dir), /no key was given/);
    assert.throws(() => open(dir, randomBytes(32)), /does not match/);
    app = open(dir, key);
    assert.equal(app.secrets.all().token, "keep-me");
    await app.close();
  }));

test("the key comes from the environment or a private file, and is only created when allowed", () =>
  inTemp((dir) => {
    const file = join(dir, "sub", "secret.key");
    const source = { env: {}, platform: "linux" as const, file };
    assert.throws(() => loadKey(false, source), /key was not found/);
    const made = loadKey(true, source).key;
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(loadKey(false, source).key, made);
    const given = randomBytes(32);
    assert.deepEqual(loadKey(false, { ...source, env: { STEPBOARD_KEY: given.toString("base64") } }).key, given);
    assert.throws(() => loadKey(true, { ...source, env: { STEPBOARD_KEY: "short" } }), /not 32 bytes/);
    assert.equal(vault(made).open(vault(made).seal("round trip ✓")), "round trip ✓");
  }));
