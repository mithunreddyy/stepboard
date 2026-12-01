/**
 * What the browser tests share: a StepBoard server on a throwaway database with a stand-in AI
 * service, a browser, and the layout check.
 *
 * The browser is the one `npx playwright-core install chromium` downloads, else an installed
 * Google Chrome. STEPBOARD_BROWSER names another Chromium-based browser's executable.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

const root = join(import.meta.dirname, "..", "..");

/** The code the stand-in suggests when asked why a step failed. */
export const SUGGESTED_CODE = "return { fixed: true, averylongidentifierthatcannotwrapeasilyonaphonescreen: 1 };";

/** An OpenAI-compatible service that answers everything with a suggested fix. */
async function standIn() {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url!.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "stand-in" }] }));
    const content = JSON.stringify({ explanation: "The code throws on purpose, so the step can never finish.", changes: { code: SUGGESTED_CODE } });
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 300, completion_tokens: 40 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

export interface Stack {
  url: string;
  browser: Browser;
  /** Calls the server's API; fails the test on an error status. */
  api<T = any>(method: string, path: string, body?: unknown): Promise<T>;
  close(): Promise<void>;
}

export async function startStack(): Promise<Stack> {
  const ai = await standIn();
  const data = mkdtempSync(join(tmpdir(), "stepboard-e2e-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [join(root, "server", "src", "index.ts")], {
    env: {
      PATH: process.env.PATH,
      HOME: data,
      PORT: String(port),
      STEPBOARD_DB: join(data, "stepboard.db"),
      // A throwaway key, so a test run never touches the Keychain.
      STEPBOARD_KEY: randomBytes(32).toString("hex"),
      STEPBOARD_KEEP_BACKUPS: "0",
      STEPBOARD_AI: "openai",
      STEPBOARD_AI_URL: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`,
      STEPBOARD_MODEL: "stand-in",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stop = () => {
    server.kill("SIGTERM");
    ai.closeAllConnections();
    ai.close();
    rmSync(data, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((ready, fail) => {
      server.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("listening") && ready());
      server.on("exit", (code) => fail(new Error(`The server stopped while starting (${code})`)));
    });
    const executablePath = process.env.STEPBOARD_BROWSER;
    const browser = await chromium.launch(executablePath ? { executablePath } : {}).catch((err: Error) => {
      if (executablePath) throw err;
      return chromium.launch({ channel: "chrome" }).catch(() => {
        throw new Error(`No browser to test with. Run "npx playwright-core install chromium" in web/, or set STEPBOARD_BROWSER.\n${err.message}`);
      });
    });
    return {
      url,
      browser,
      async api(method, path, body) {
        const res = await fetch(url + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        const json = await res.json();
        assert.ok(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
        return json as never;
      },
      async close() {
        await browser.close();
        stop();
      },
    };
  } catch (err) {
    stop();
    throw err;
  }
}

/**
 * Fails if the page scrolls sideways or something sticks out of it, and on a phone if a button or
 * field is too small to tap.
 */
export async function checkLayout(page: Page, where: string): Promise<void> {
  // Wait out entrance animations; endless ones (spinners, pulses) are left alone.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));
  const found = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const label = (e: Element) => `${e.tagName.toLowerCase()} "${(e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 30)}"`;
    // Only these may be wider than their box: the canvas pans, tables and code scroll, fields
    // scroll their own text. Anywhere else, hidden or scrolled-away content is a layout fault.
    const mayScroll = ".react-flow,[data-slot=table-container],.report-table-wrap,pre,input,textarea,select,.sr-only,[inert]";
    // Text cut short with an ellipsis is meant to be.
    const shortened = (e: Element) => getComputedStyle(e).textOverflow === "ellipsis";
    const outside: string[] = [];
    const small: string[] = [];
    for (const e of document.querySelectorAll("body *")) {
      const box = e.getBoundingClientRect();
      const style = getComputedStyle(e);
      if (!box.width || style.visibility === "hidden") continue;
      if (!e.closest(mayScroll)) {
        if (box.right > width + 1 || box.left < -1) outside.push(`${label(e)} ${Math.round(box.left)}..${Math.round(box.right)}`);
        else if (style.overflowX !== "visible" && e.clientWidth > 1 && e.scrollWidth > e.clientWidth + 1 && !shortened(e)) outside.push(`${label(e)} holds ${e.scrollWidth}px in ${e.clientWidth}px`);
      }
      const control = e.matches("button,select,input:not([type=file],[type=hidden]),textarea") && !e.matches("[data-slot=checkbox],[data-slot=radio-group-item],[data-slot=slider-thumb],[aria-hidden=true],[role=slider]") && !e.closest("label,.react-flow,[inert]");
      if (control && width < 800 && (box.height < 43 || box.width < 43) && box.right > 0 && box.left < width) small.push(`${label(e)} ${Math.round(box.width)}x${Math.round(box.height)}`);
    }
    return { scroll: document.documentElement.scrollWidth, width, outside, small };
  });
  assert.ok(found.scroll <= found.width, `${where}: scrolls sideways (${found.scroll}px in ${found.width}px)`);
  assert.deepEqual(found.outside, [], `${where}: off the edge of the screen`);
  assert.deepEqual(found.small, [], `${where}: too small to tap`);
}
