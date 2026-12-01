/**
 * Requests addressed to a host name this server doesn't answer to are refused, so a web page that
 * points its own name at 127.0.0.1 (DNS rebinding) cannot read anything.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MockProvider } from "../src/ai/provider.ts";
import { createApp, type AppOptions } from "../src/app.ts";
import { edge, graph, step } from "./helpers.ts";

/** Sends a request with whatever Host header the test wants (fetch refuses to set it). */
function call(port: number, path: string, host: string, method = "GET"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host, "content-type": "application/json" } }, (res) => {
      resolve(res.statusCode!);
      res.destroy();
    });
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
}

async function withServer(extra: Partial<AppOptions>, check: (send: (path: string, host: string, method?: string) => Promise<number>, secretUrl: string) => Promise<void>) {
  const app = createApp({ dbPath: ":memory:", ai: new MockProvider(), cron: false, ...extra });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address() as AddressInfo;
  try {
    app.workflows.create({ id: "wf", name: "W", graph: graph([step("t", "trigger", { kind: "webhook" }), step("o", "output", { value: 1 })], [edge("t", "o")]) });
    const secretUrl = ((await (await fetch(`http://127.0.0.1:${port}/api/workflows/wf/hook-secret`, { method: "POST" })).json()) as { url: string }).url;
    await check((path, host, method) => call(port, path, host, method), secretUrl);
  } finally {
    await app.close();
  }
}

test("reads, the event stream and the open webhook are refused for a foreign host name", () =>
  withServer({}, async (send) => {
    for (const path of ["/api/workflows", "/api/workflows/wf/hook-secret", "/api/events?runId=x", "/"]) assert.equal(await send(path, "evil.example:4317"), 403, path);
    assert.equal(await send("/hooks/wf", "evil.example", "POST"), 403);
    // A name that only looks local.
    assert.equal(await send("/api/workflows", "127.0.0.1.evil.example"), 403);
  }));

test("local names are accepted on any port, and a secret webhook URL on any name", () =>
  withServer({}, async (send, secretUrl) => {
    for (const host of ["127.0.0.1:4317", "localhost:5173", "[::1]:4317", "LOCALHOST"]) assert.equal(await send("/api/workflows", host), 200, host);
    assert.equal(await send(secretUrl, "hooks.example.com", "POST"), 200);
  }));

test("extra host names can be allowed", () =>
  withServer({ allowedHosts: ["board.lan"] }, async (send) => {
    assert.equal(await send("/api/workflows", "board.lan:4317"), 200);
    assert.equal(await send("/api/workflows", "other.lan"), 403);
  }));
