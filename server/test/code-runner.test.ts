/** Code steps run off the server's thread: a step can be slow, stuck or greedy without taking it down. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { POOL_SIZE, runUserCode } from "../src/sandbox/code-runner.ts";

const spin = (ms: number) => `const end = Date.now() + ${ms}; while (Date.now() < end) {} return 1`;

/** Longest gap between 10 ms ticks while `work` runs: how long the server could not respond. */
async function worstStall(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  await work();
  await new Promise((r) => setTimeout(r, 30));
  clearInterval(tick);
  return worst;
}

test("results, logs and errors come back as before", async () => {
  assert.deepEqual(await runUserCode("console.log('hi', {a:1}); return inputs.n * 2", { n: 21 }), { value: 42, logs: ['hi {"a":1}'] });
  await assert.rejects(runUserCode("throw new Error('nope')", null), /nope/);
  assert.equal((await runUserCode("return typeof process + ':' + typeof require", null)).value, "undefined:undefined");
});

test("the timeout holds after an await, including a loop that never ends", async () => {
  for (const code of [`await 0; ${spin(3000)}`, "await 0; while (true) {}"]) {
    const t = performance.now();
    await assert.rejects(runUserCode(code, null, 500), /timed out/);
    assert.ok(performance.now() - t < 1500, "stopped near the limit");
  }
});

test("a busy step does not stall the server", async () => {
  assert.ok((await worstStall(() => runUserCode(spin(1000), null, 5000))) < 200);
});

test("busy steps run side by side", { skip: POOL_SIZE < 4 && "needs five processor cores" }, async () => {
  await Promise.all([1, 2, 3, 4].map(() => runUserCode("return 1", null))); // start the workers
  const t = performance.now();
  await Promise.all([1, 2, 3, 4].map(() => runUserCode(spin(600), null, 5000)));
  assert.ok(performance.now() - t < 1800, "four 600 ms steps took less than three in a row");
});

test("cancelling stops a stuck step at once", async () => {
  const stop = new AbortController();
  const running = runUserCode("await 0; while (true) {}", null, 60_000, stop.signal);
  setTimeout(() => stop.abort(new Error("Cancelled")), 200);
  const t = performance.now();
  await assert.rejects(running, /Cancelled/);
  assert.ok(performance.now() - t < 1000);
});

test("running out of memory fails the step, not the server", async () => {
  await assert.rejects(runUserCode("const a = []; while (true) a.push(new Array(1e5).fill(Math.random()))", null, 30_000), /memory/i);
  assert.equal((await runUserCode("return 'still here'", null)).value, "still here");
});

test("work left behind by one step cannot hold up the next", async () => {
  await runUserCode("Promise.resolve().then(() => {}).then(() => { while (true) {} }); return 1", null, 1000).catch(() => {});
  for (let i = 0; i < 20; i++) assert.equal((await runUserCode("return 2", null, 1000)).value, 2);
});
