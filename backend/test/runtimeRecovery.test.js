const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");
const { spawnSync } = require("node:child_process");

const skip = spawnSync("redis-server", ["--version"]).status !== 0 && "requires redis-server";

test("expired lock owners cannot commit and overdue phases recover without a job", {
  skip, timeout: 10000,
}, async t => {
  const { redis, stub } = await require("./viewerFixture")(t);
  stub("config/prisma", {});
  stub("modules/coin-reward/coin-reward.service", {});
  const manager = require("../src/modules/runtime/runtime.manager");
  const store = require("../src/modules/runtime/runtime.store");
  const { runtimeQueue, cancelPhaseAction } = require("../src/modules/runtime/runtime.queue");
  const { runtimeWorker } = require("../src/modules/runtime/runtime.worker");
  t.after(async () => {
    await runtimeWorker.close();
    await runtimeQueue.close();
  });
  const id = "recovery";
  const seen = [];
  require("../src/modules/socket/socket.manager").setIO({
    to: () => ({ emit: (_, { data }) => seen.push(data) }),
  });
  await manager.create({
    quiz: { id, defaultTimer: 30 }, phase: "WAITING", currentQuestionIndex: -1,
    questions: [{ id: "q", options: [] }],
  });
  await store.withLock(id, async token => {
    await sleep(350);
    assert.equal(await redis.get("quiz:recovery:lock"), token);
    await redis.set("quiz:recovery:lock", "replacement");
    await assert.rejects(manager.withEngine(id, e => e.enterLobby(10), token), /lock lost/);
    assert.equal(seen.length, 0);
  }, { ttlMs: 150 });
  assert.equal(await redis.get("quiz:recovery:lock"), "replacement");
  await redis.del("quiz:recovery:lock");
  await manager.withEngine(id, e => e.enterLobby(300));
  await cancelPhaseAction(id);
  while (seen.length < 2) await sleep(50);
  assert.deepEqual(seen.map(s => s.phase), ["LOBBY", "QUESTION"]);
  assert.equal((await store.loadState(id)).version, seen[1].version);
  await runtimeQueue.add("enterQuestion", { quizId: id, questionIndex: -1, version: 2 });
  await sleep(200);
  assert.equal(seen.length, 2);
});
