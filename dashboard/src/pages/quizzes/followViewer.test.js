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

test("completed screens check access, refresh on resume and stop on revocation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const reads = [];
  const errors = [];
  let revoked = false;
  const stop = followViewer({
    read: async (_, checkOnly) => {
      reads.push(checkOnly);
      if (revoked) throw { status: 404 };
      return checkOnly ? null : { phase: "COMPLETED" };
    },
    onUpdate: data => assert.equal(data.phase, "COMPLETED"),
    onError: denied => errors.push(denied),
  });
  t.after(() => {
    stop();
    delete globalThis.document;
    delete globalThis.window;
  });
  await Promise.resolve();
  t.mock.timers.tick(10000);
  await Promise.resolve();
  document.hidden = true;
  t.mock.timers.tick(10000);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();
  revoked = true;
  t.mock.timers.tick(10000);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(20000);
  assert.deepEqual(reads, [false, true, false, true]);
  assert.deepEqual(errors, [true]);
});
