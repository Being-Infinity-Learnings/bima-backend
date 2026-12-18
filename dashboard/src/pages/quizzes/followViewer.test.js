import test from "node:test";
import assert from "node:assert/strict";
import { followViewer } from "./followViewer.js";

test("a stalled leaderboard read cannot overwrite the next question or stop polling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const reads = [];
  const updates = [];
  const errors = [];
  const stop = followViewer({
    read: signal => new Promise(resolve => reads.push({ signal, resolve })),
    onUpdate: data => updates.push(data.phase),
    onError: denied => errors.push(denied),
  });
  t.after(() => {
    stop();
    delete globalThis.document;
    delete globalThis.window;
  });
  t.mock.timers.tick(3000);
  assert.equal(reads[0].signal.aborted, true);
  assert.deepEqual(errors, [false]);
  reads[1].resolve({ phase: "QUESTION" });
  await Promise.resolve();
  reads[0].resolve({ phase: "LEADERBOARD" });
  await Promise.resolve();
  assert.deepEqual(updates, ["QUESTION"]);
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads.length, 3);
  stop();
  t.mock.timers.tick(10000);
  assert.equal(reads.length, 3);
});
