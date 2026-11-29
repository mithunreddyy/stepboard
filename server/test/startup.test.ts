import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a busy port stops startup before the database is touched", async () => {
  const blocker = createServer();
  await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
  const { port } = blocker.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "stepboard-startup-"));
  const dbPath = join(dir, "stepboard.db");

  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", STEPBOARD_DB: dbPath, STEPBOARD_AI: "mock" },
      timeout: 10_000,
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise<number | null>((r) => child.on("close", r));

    assert.equal(code, 1);
    assert.match(stderr, /already in use/);
    assert.doesNotMatch(stderr, /at Server\./, "no raw stack trace");
    assert.equal(existsSync(dbPath), false, "recovery must not run against the database");
  } finally {
    blocker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
