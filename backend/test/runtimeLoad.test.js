const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { spawnSync } = require("node:child_process");
const { Server } = require("socket.io");
const { io: connect } = require("socket.io-client");

const skip = spawnSync("redis-server", ["--version"]).status !== 0 && "requires redis-server";

test("concurrent player sockets preserve answers and finishing bonuses across retries", {
  skip, timeout: 90000,
}, async t => {
  const { stub } = await require("./viewerFixture")(t);
  let fail = true;
  const saved = [];
  stub("config/prisma", {
    quizSubmission: { createMany: async ({ data }) => {
      if (fail) throw new Error("temporary write failure");
      saved.push(...data);
    } },
  });
  stub("modules/coin-reward/coin-reward.service", {});
  stub("modules/runtime/runtime.queue", { schedulePhaseAction() {}, scheduleEarlyFinish() {} });
  const manager = require("../src/modules/runtime/runtime.manager");
  const store = require("../src/modules/runtime/runtime.store");
  const register = require("../src/modules/socket/quiz.socket");
  const server = require("node:http").createServer();
  const io = new Server(server);
  require("../src/modules/socket/socket.manager").setIO(io);
  io.on("connection", socket => {
    socket.dbUser = { id: socket.handshake.auth.id, fullName: "Player" };
    socket.join("user:" + socket.dbUser.id);
    register(io, socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => io.close());
  for (const count of process.env.QUIZ_LOAD ? [100, 500, 1000] : [20]) {
    const id = "load-" + count;
    await manager.create({
      quiz: { id, visibility: "PUBLIC", defaultTimer: 60 },
      currentQuestionIndex: -1, phase: "WAITING",
      questions: [{ id: "q", questionType: "SINGLE_CORRECT", options: [{ id: "a", isCorrect: true }] }],
    });
    const run = fn => manager.withEngine(id, fn);
    await run(e => e.enterQuestion());
    const players = [];
    try {
      const start = Date.now();
      for (let i = 0; i < count; i++) {
        players.push(connect("http://127.0.0.1:" + server.address().port, {
          auth: { id: String(i) }, transports: ["websocket"], forceNew: true,
        }));
      }
      await Promise.all(players.map(async socket => {
        socket.emit("joinQuiz", { quizId: id });
        await once(socket, "quizJoined");
      }));
      const joined = Date.now();
      await Promise.all(players.map(async socket => {
        socket.emit("submitAnswer", { questionId: "q", selectedOptionIds: ["a"] });
        await once(socket, "answerSubmitted");
      }));
      const submitted = Date.now();
      assert.equal(await store.submissionsCount(id), count);
      const original = new Map(await store.getAllSubmissions(id));
      const version = (await store.loadState(id)).version;
      const resyncStart = Date.now();
      await Promise.all(players.map(async socket => {
        socket.emit("joinQuiz", { quizId: id });
        const [snapshot] = await once(socket, "quizJoined");
        assert.equal(snapshot.data.version, version);
        assert.deepEqual(snapshot.data.selectedOptionIds, ["a"]);
      }));
      t.diagnostic(`${count} simultaneous resyncs: ${Date.now()-resyncStart}ms`);
      assert.equal(await store.submissionsCount(id), count);
      const finishStart = Date.now();
      const results = Promise.all(players.map(socket => once(socket, "questionResults")));
      fail = true;
      await assert.rejects(run(e => e.finishQuestion()), /temporary write failure/);
      const first = await store.getLeaderboard(id);
      fail = false;
      saved.length = 0;
      const retry = Date.now();
      await run(e => e.finishQuestion());
      const delivered = await results;
      t.diagnostic(`${count} sockets: connect/join ${joined-start}ms, answer ${submitted-joined}ms, first finish ${retry-finishStart}ms, retry and deliver ${Date.now()-retry}ms`);
      assert.deepEqual(await store.getLeaderboard(id), first);
      assert.equal(saved.length, count);
      assert.equal(saved.reduce((sum, row) => sum + row.score - original.get(row.userId).score, 0), 55);
      for (const [index, [event]] of delivered.entries()) {
        assert.equal(event.data.totalScore, first.find(row => row.userId === String(index)).totalScore);
      }
    } finally {
      for (const socket of players) socket.disconnect();
    }
  }
});
