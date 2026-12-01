/**
 * The board in a real browser: every page fits a phone and a desktop, and the main things a person
 * does work end to end. Run with `npm run test:e2e` (it builds the board first).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { checkLayout, startStack, SUGGESTED_CODE, type Stack } from "./harness.ts";

const line = (id: string, type: string, name: string, config: object, x: number) => ({ id, type, name, config, position: { x, y: 0 } });
const wire = (source: string, target: string) => ({ id: `${source}-${target}`, source, target, sourceHandle: null });
const trigger = line("start", "trigger", "Start", { kind: "manual" }, 0);

let stack: Stack;
let run = "";
before(async () => {
  stack = await startStack();
  await stack.api("PUT", "/api/secrets/github_token", { value: "example-value-123456" });
  const hello = await stack.api("GET", "/api/workflows/wf_hello");
  const done = await stack.api("POST", "/api/workflows/wf_hello/runs", { input: hello.graph.nodes[0].config.sampleInput, wait: true });
  run = done.run.id;
});
after(() => stack?.close());

interface Screen {
  page: Page;
  context: BrowserContext;
  phone: boolean;
  go(hash: string): Promise<void>;
}

/** Runs `check` in a fresh browser window of the given width; any script error fails it. */
async function at(width: number, check: (s: Screen) => Promise<void>): Promise<void> {
  const phone = width < 800;
  const context = await stack.browser.newContext({ viewport: { width, height: phone ? 812 : 900 }, hasTouch: phone, isMobile: phone, reducedMotion: "reduce", acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await check({
      page,
      context,
      phone,
      async go(hash) {
        await page.goto("about:blank");
        await page.goto(`${stack.url}/${hash}`);
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

const dialog = (page: Page) => page.getByRole("dialog");
const menu = async (page: Page, item: string) => {
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: item }).or(page.getByRole("menuitemcheckbox", { name: item })).click();
};
const openConsole = (s: Screen) => (s.phone ? s.page.locator(".sheet-bar button").nth(1) : s.page.locator("button.runs-toggle")).click();

for (const width of [375, 1280]) {
  describe(`at ${width}px`, { timeout: 120_000 }, () => {
    test("every page fits", () =>
      at(width, async (s) => {
        const pages: [string, string, () => Promise<unknown>][] = [
          ["board", "#/w/wf_triage", () => s.page.locator(".react-flow__node").first().waitFor()],
          ["approvals", "#/approvals", () => s.page.getByRole("heading", { name: "Approvals" }).waitFor()],
          ["secrets", "#/secrets", () => s.page.getByText("github_token").first().waitFor()],
          ["files", "#/files", () => s.page.getByRole("heading", { name: "No files yet" }).waitFor()],
          ["settings", "#/settings", () => s.page.getByRole("heading", { name: "Approval alerts" }).waitFor()],
          ["time and tokens", "#/spend", () => s.page.getByRole("table").first().waitFor()],
          ["report", `#/runs/${run}/report`, () => s.page.getByRole("heading", { name: "Steps" }).waitFor()],
        ];
        for (const [name, hash, ready] of pages) {
          await s.go(hash);
          await ready();
          await checkLayout(s.page, name);
        }
        if (s.phone) {
          await s.page.getByRole("button", { name: "Open workflow list" }).click();
          await dialog(s.page).waitFor();
          await checkLayout(s.page, "workflow drawer");
        }
      }));

    test("a workflow imports switched off, can be switched on, and exports again", () =>
      at(width, async (s) => {
        const name = `Imported on a ${width}px screen`;
        const file = { name, graph: { nodes: [{ ...trigger, config: { kind: "schedule", cron: "0 9 * * *" } }, line("out", "output", "Out", { value: "{{ secrets.a_rather_long_missing_secret_name }}" }, 260)], edges: [wire("start", "out")] } };
        await s.go("#/spend");
        if (s.phone) await s.page.getByRole("button", { name: "Open workflow list" }).click();
        const chooser = s.page.waitForEvent("filechooser");
        await s.page.getByRole("button", { name: "Import a workflow" }).click();
        await (await chooser).setFiles({ name: "flow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
        await s.page.getByText(/Its trigger is switched off/).waitFor();
        await checkLayout(s.page, "imported board");
        const id = async () => (await stack.api<{ id: string; name: string; enabled: boolean }[]>("GET", "/api/workflows")).find((w) => w.name === name)!;
        assert.equal((await id()).enabled, false);

        await menu(s.page, "Trigger switched on");
        await s.page.getByText("Trigger switched on.").waitFor();
        assert.equal((await id()).enabled, true);
        // Off again, so the schedule can't fire during the tests.
        await stack.api("PUT", `/api/workflows/${(await id()).id}`, { enabled: false });

        const download = s.page.waitForEvent("download");
        await menu(s.page, "Export workflow");
        const saved = JSON.parse(readFileSync(await (await download).path(), "utf8"));
        assert.equal(saved.name, name);
        assert.equal(saved.graph.nodes.length, 2);
      }));

    test("an earlier version comes back, and a saved test reports the same output", () =>
      at(width, async (s) => {
        const wf = await stack.api("POST", "/api/workflows", { name: `History ${width}`, graph: { nodes: [trigger, line("out", "output", "Before", { value: "same" }, 260)], edges: [wire("start", "out")] } });
        await stack.api("PUT", `/api/workflows/${wf.id}`, { graph: { ...wf.graph, nodes: [wf.graph.nodes[0], { ...wf.graph.nodes[1], name: "After" }] } });
        await stack.api("POST", `/api/workflows/${wf.id}/runs`, { wait: true });

        await s.go(`#/w/${wf.id}`);
        await s.page.locator(".react-flow__node").first().waitFor();
        await menu(s.page, "Version history");
        await dialog(s.page).getByText(/changed After/).waitFor();
        await checkLayout(s.page, "version history");
        await s.page.getByRole("button", { name: "Restore version 1" }).click();
        await s.page.getByText("Restored version 1.").waitFor();
        assert.equal((await stack.api("GET", `/api/workflows/${wf.id}`)).graph.nodes[1].name, "Before");

        await openConsole(s);
        await s.page.getByRole("button", { name: /Started by hand/ }).click();
        await s.page.getByRole("slider").waitFor();
        await menu(s.page, "Tests");
        await s.page.getByLabel("Save the run on screen as a test").fill("A long test name that has to wrap on a narrow phone screen");
        await dialog(s.page).getByRole("button", { name: "Save", exact: true }).click();
        await dialog(s.page).getByRole("button", { name: "Run all" }).click();
        await dialog(s.page).getByText("Same output").waitFor();
        await checkLayout(s.page, "tests");
      }));

    test("a suggested fix is shown, applied on request, and the run succeeds", () =>
      at(width, async (s) => {
        const wf = await stack.api("POST", "/api/workflows", { name: `Broken ${width}`, graph: { nodes: [trigger, line("boom", "code", "Boom", { inputs: {}, code: "throw new Error('boom')" }, 260)], edges: [wire("start", "boom")] } });
        await stack.api("POST", `/api/workflows/${wf.id}/runs`, { wait: true });

        await s.go(`#/w/${wf.id}`);
        await openConsole(s);
        await s.page.getByRole("button", { name: /Started by hand/ }).click();
        await s.page.getByRole("tab", { name: "Overview" }).click();
        await s.page.locator(".overview-steps button", { hasText: "Boom" }).click();
        if (s.phone) {
          // Choosing a step opens its settings over the console; close them to get back.
          await dialog(s.page).or(s.page.locator(".inspector.is-open")).getByRole("button", { name: /close/i }).first().click();
          if (!(await s.page.getByRole("button", { name: "Why did this fail?" }).isVisible())) await openConsole(s);
        }
        await s.page.getByRole("button", { name: "Why did this fail?" }).click();
        await dialog(s.page).getByText(SUGGESTED_CODE).waitFor();
        await checkLayout(s.page, "why did this fail");
        assert.equal((await stack.api("GET", `/api/workflows/${wf.id}`)).graph.nodes[1].config.code, "throw new Error('boom')", "nothing changes before Apply");

        await dialog(s.page).getByRole("button", { name: /Apply and run again/ }).click();
        await s.page.getByText("Changed the step and re-running").waitFor();
        await assertEventually(async () => (await stack.api("GET", `/api/workflows/${wf.id}/runs`))[0].status === "succeeded");
      }));
  });
}

async function assertEventually(check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + 10_000;
  while (!(await check())) {
    assert.ok(Date.now() < until, "it never happened");
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("a new approval shows in the tab title and raises one notification", { timeout: 60_000 }, () =>
  at(1280, async (s) => {
    // Stands in for the browser's own, which a headless browser cannot show.
    await s.context.addInitScript(() => {
      const raised: string[] = [];
      class Recorded {
        static permission = "granted";
        static requestPermission = async () => "granted";
        constructor(title: string) {
          raised.push(title);
        }
        close() {}
      }
      Object.assign(window, { Notification: Recorded, raised });
    });
    await s.go("#/settings");
    await s.page.getByText("Notify me about approvals").click();
    await s.page.getByRole("checkbox", { name: "Notify me about approvals" }).and(s.page.locator("[data-state=checked]")).waitFor();
    assert.equal(await s.page.title(), "StepBoard");

    const wf = await stack.api("POST", "/api/workflows", { name: "Needs a person", graph: { nodes: [trigger, line("ok", "approval", "Check", { message: "Go?", details: {} }, 260)], edges: [wire("start", "ok")] } });
    await stack.api("POST", `/api/workflows/${wf.id}/runs`, {});
    await s.page.waitForFunction(() => document.title === "(1) StepBoard");
    assert.deepEqual(await s.page.evaluate(() => (window as unknown as { raised: string[] }).raised), ["StepBoard needs your approval"]);
  }));

test("a browser that refuses to create a notification doesn't break the page, and alerts switch off", { timeout: 60_000 }, () =>
  at(375, async (s) => {
    // Some phone browsers grant permission and then throw from the constructor.
    await s.context.addInitScript(() => {
      class Refuses {
        static permission = "granted";
        static requestPermission = async () => "granted";
        constructor() {
          throw new TypeError("Illegal constructor");
        }
      }
      Object.assign(window, { Notification: Refuses });
    });
    await s.go("#/settings");
    const box = s.page.getByRole("checkbox", { name: "Notify me about approvals" });
    await s.page.getByText("Notify me about approvals").click();
    await box.and(s.page.locator("[data-state=checked]")).waitFor();

    const waiting = (await stack.api<unknown[]>("GET", "/api/approvals?status=pending")).length;
    const wf = await stack.api("POST", "/api/workflows", { name: "Needs a person too", graph: { nodes: [trigger, line("ok", "approval", "Check", { message: "Go?", details: {} }, 260)], edges: [wire("start", "ok")] } });
    await stack.api("POST", `/api/workflows/${wf.id}/runs`, {});
    await s.page.waitForFunction((title) => document.title === title, `(${waiting + 1}) StepBoard`);
    await s.page.waitForFunction(() => localStorage.getItem("stepboard.alerts") === "off");
    await s.page.reload();
    await box.and(s.page.locator("[data-state=unchecked]")).waitFor();
  }));
