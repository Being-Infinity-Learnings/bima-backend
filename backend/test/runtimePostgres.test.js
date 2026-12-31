const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

// Run with QUIZ_POSTGRES=1. Use a private Unix socket and a disposable
// cluster so this test cannot write to an existing application database.
test("a complete quiz survives a failed payout and credits each player once", {
  skip: !process.env.QUIZ_POSTGRES, timeout: 45000,
}, async t => {
  const dir = mkdtempSync("/tmp/quiz-pg-");
  const data = join(dir, "data");
  const pg = (...args) => execFileSync("pg_ctl", ["-D", data, "-w", ...args]);
  execFileSync("initdb", ["-D", data, "-U", "quiztest", "-A", "trust", "--no-sync", "--locale=C", "-E", "UTF8"]);
  pg("-l", join(dir, "log"), "-o", `-k ${dir} -c listen_addresses=''`, "start");
  t.after(() => {
    pg("stop");
    rmSync(dir, { recursive: true });
  });
  process.env.DATABASE_URL = `postgresql://quiztest@localhost/postgres?host=${encodeURIComponent(dir)}`;
  execFileSync("node_modules/.bin/prisma", ["migrate", "deploy"], { cwd: join(__dirname, "..") });
  await require("./viewerFixture")(t);
  const prisma = require("../src/config/prisma");
  t.after(() => prisma.$disconnect());
  const constants = require("../src/modules/runtime/runtime.constants");
  constants.RuntimeConfig = { ...constants.RuntimeConfig,
    REVEAL_DELAY_MS: 150, LEADERBOARD_DURATION_MS: 200, RESULTS_DURATION_MS: 300 };
  const { runtimeQueue } = require("../src/modules/runtime/runtime.queue");
  const { runtimeWorker } = require("../src/modules/runtime/runtime.worker");
  t.after(async () => {
    await runtimeWorker.close();
    await runtimeQueue.close();
  });
  const store = require("../src/modules/runtime/runtime.store");
  const manager = require("../src/modules/runtime/runtime.manager");
  const loader = require("../src/modules/runtime/runtime.loader");
  const phases = [];
  const io = new (require("socket.io").Server)();
  const server = require("node:http").createServer();
  io.attach(server);
  require("../src/modules/socket/socket.manager").setIO(io);
  const register = require("../src/modules/socket/quiz.socket");
  const users = ["one", "two", "three", "four"].map(id => ({ id, firebaseUid: id, fullName: id }));
  await prisma.user.createMany({ data: users });
  const quiz = await prisma.quiz.create({ data: {
    title: "Recovery", status: "SCHEDULED", scheduledStartTime: new Date(),
    defaultTimer: 2, createdById: "one",
    quizQuestions: { create: [1, 2].map(orderIndex => ({
      orderIndex, question: { create: {
        questionText: "Round " + orderIndex,
        options: { create: [{ orderIndex: 1, optionText: "Yes", isCorrect: true }] },
      } },
    })) },
  } });
  const id = quiz.id;
  const state = await loader.load(id);
  await manager.create(state);
  // Fail only ledger inserts. Quiz status and answer persistence remain available.
  await prisma.$executeRawUnsafe('ALTER TABLE "CoinTransaction" ADD CONSTRAINT simulate_failure CHECK (false)');
  io.on("connection", socket => {
    socket.dbUser = users[Number(socket.handshake.auth.index)];
    socket.join("user:" + socket.dbUser.id);
    register(io, socket);
  });
  server.listen(0, "127.0.0.1");
  const { once } = require("node:events");
  await once(server, "listening");
  const clients = users.map((_, index) => require("socket.io-client").io(
    "http://127.0.0.1:" + server.address().port, { transports: ["websocket"], auth: { index } },
  ));
  t.after(() => {
    clients.forEach(client => client.disconnect());
    io.close();
  });
  await Promise.all(clients.map(async client => {
    client.emit("joinQuiz", { quizId: id });
    await once(client, "quizJoined");
  }));
  const errors = [];
  const finals = [];
  clients.forEach((client, index) => {
    client.on("answerSubmissionError", event => errors.push(event.message));
    client.on("finalResults", ({ data }) => finals.push(data));
    // Existing app protocol. No version or new fields required on requests.
    client.on("runtimeUpdated", ({ data }) => {
      if (!index) phases.push(data.phase);
      if (data.phase === "QUESTION" && index !== 3) {
        client.emit("submitAnswer", {
          questionId: data.question.id, selectedOptionIds: [data.question.options[0].id],
        });
      }
    });
  });
  await manager.start(id);
  async function waitFor(predicate) {
    const end = Date.now() + 12000;
    while (!(await predicate())) {
      assert.ok(Date.now() < end, "timed out after " + phases.join(", "));
      await sleep(30);
    }
  }
  await waitFor(() => phases.includes("COMPLETED"));
  assert.deepEqual(phases, ["LOBBY", "QUESTION", "LEADERBOARD", "QUESTION", "RESULTS", "COMPLETED"]);
  assert.deepEqual(errors, []);
  assert.equal(finals.length, 4);
  assert.ok(finals.every(result => result.rewardsPending));
  assert.equal(await store.stateExists(id), false);
  assert.equal(await prisma.quizSubmission.count(), 6);
  assert.equal(await prisma.coinTransaction.count(), 0);
  assert.equal((await prisma.quiz.findUnique({ where: { id } })).status, "COMPLETED");
  const { completedSlide, loadQuiz } = require("../src/modules/quiz/viewer.service");
  const completed = await loadQuiz(id);
  const pendingSlide = await completedSlide(completed);
  assert.equal(pendingSlide.rewardsPending, true);
  assert.ok(pendingSlide.leaderboard.every(row => row.coinsEarned === null));
  const retry = await runtimeQueue.getJob("quiz-rewards-" + id);
  assert.ok(retry);
  await prisma.$executeRawUnsafe('ALTER TABLE "CoinTransaction" DROP CONSTRAINT simulate_failure');
  await waitFor(async () => await prisma.coinTransaction.count() === 3);
  await waitFor(async () => !(await store.completedResults(id, "one")).result.rewardsPending);
  const settled = await completedSlide(completed);
  assert.equal(settled.rewardsPending, false);
  assert.deepEqual((await prisma.quizViewer.findUnique({ where: { quizId: id } })).standings, settled);
  const { awardQuizCoins } = require("../src/modules/coin-reward/coin-reward.service");
  await awardQuizCoins(id, retry.data.scores, retry.data.maxPossibleScore);
  const ledger = await prisma.coinTransaction.findMany();
  assert.equal(ledger.length, 3);
  for (const user of await prisma.user.findMany()) {
    const amount = ledger.find(row => row.userId === user.id)?.amount ?? 0;
    assert.equal(user.coinBalance, amount);
    const saved = await store.completedResults(id, user.id);
    assert.equal(saved.result.rewardsPending, false);
    assert.equal(saved.result.coinsEarned, amount);
    assert.equal(settled.leaderboard.find(row => row.fullName === user.id).coinsEarned, amount);
    assert.equal(amount > 0, user.id !== "four");
  }
});
