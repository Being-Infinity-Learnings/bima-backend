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
  // A consistently slow connection must get a longer second attempt.
  t.mock.timers.tick(4000);
  assert.equal(reads[1].signal.aborted, false);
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

test("expired snapshots trigger resync and older versions cannot rewind the viewer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const updates = [];
  const errors = [];
  let version = 4;
  const stop = followViewer({
    read: async () => ({
      phase: version === 5 ? "QUESTION" : "LEADERBOARD",
      version, serverTime: Date.now(),
      endsAt: new Date(version === 5 ? 30000 : 7000).toISOString(),
    }),
    onUpdate: data => updates.push(data.version),
    onError: (_, expired) => errors.push(expired),
  });
  t.after(() => {
    stop();
    delete globalThis.document;
    delete globalThis.window;
  });
  await Promise.resolve();
  t.mock.timers.tick(1600);
  await Promise.resolve();
  assert.deepEqual(errors, [true]);
  version = 5;
  t.mock.timers.tick(250);
  await Promise.resolve();
  version = 4;
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(updates, [4, 5]);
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

test("completed standings refresh deferred coins before switching to access checks", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const reads = [];
  const updates = [];
  const stop = followViewer({
    read: async (_, checkOnly) => {
      reads.push(checkOnly);
      return checkOnly ? null : { phase: "COMPLETED", version: 7, rewardsPending: reads.length === 1 };
    },
    onUpdate: data => updates.push(data.rewardsPending),
    onError: assert.fail,
  });
  t.after(() => {
    stop();
    delete globalThis.document;
    delete globalThis.window;
  });
  await Promise.resolve();
  t.mock.timers.tick(10000);
  await Promise.resolve();
  t.mock.timers.tick(10000);
  await Promise.resolve();
  assert.deepEqual(reads, [false, false, true]);
  assert.deepEqual(updates, [true, false]);
});
