const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const express = require("express");

test("scheduled rounds reach the viewer through Redis and BullMQ", {
  skip: spawnSync("redis-server", ["--version"]).status !== 0 && "requires redis-server",
  timeout: 20000,
}, async t => {
  const { redis, stub } = await require("./viewerFixture")(t);
  const id = randomUUID();
  const quiz = { id, title: "Scheduled", defaultTimer: 1, scheduledStartTime: new Date() };
  const questions = [1, 2, 3].map(n => ({
    id: "q" + n, questionText: "Round " + n, questionType: "SINGLE_CORRECT",
    options: [{ id: "yes", optionText: "Yes", isCorrect: true }],
  }));
  const saved = [];
  const awards = [];
  const quizViewer = require("./viewerDatabase")();
  stub("config/prisma", {
    quizViewer,
    quiz: {
      update: async ({ where, data }) => {
        if (data.viewer) await quizViewer.upsert({ where: { quizId: where.id }, ...data.viewer.upsert });
      },
      findFirst: async () => {
        const viewer = quizViewer.rows.get(id);
        return { ...quiz, viewer, status: viewer?.standings ? "COMPLETED" : "LIVE" };
      },
    },
    quizSubmission: { createMany: async ({ data }) => saved.push(...data) },
  });
  stub("middleware/auth.middleware", (req, res, next) => {
    req.user = { uid: "test" };
    req.dbUser = { role: "ADMIN" };
    next();
  });
  stub("modules/coin-reward/coin-reward.service", {
    awardQuizCoins: async (quizId, leaderboard, maxScore) => {
      awards.push({ quizId, leaderboard, maxScore });
    },
  });
  const constants = require("../src/modules/runtime/runtime.constants");
  constants.RuntimeConfig = {
    ...constants.RuntimeConfig, LEADERBOARD_DURATION_MS: 800,
    REVEAL_DELAY_MS: 200, RESULTS_DURATION_MS: 400,
  };
  const app = express();
  app.use("/quiz/:id/viewer", require("../src/modules/quiz/viewer.routes"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const io = new (require("socket.io").Server)(server);
  require("../src/modules/socket/socket.manager").setIO(io);
  t.after(() => io.close());
  const manager = require("../src/modules/runtime/runtime.manager");
  const store = require("../src/modules/runtime/runtime.store");
  const { runtimeQueue } = require("../src/modules/runtime/runtime.queue");
  const { runtimeWorker } = require("../src/modules/runtime/runtime.worker");
  t.after(async () => {
    await runtimeWorker.close();
    await runtimeQueue.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/quiz/${id}/viewer`;
  const { followViewer } = await import("../../dashboard/src/pages/quizzes/followViewer.js");
  global.window = new EventTarget();
  global.document = new EventTarget();
  await manager.create({ quiz, questions, currentQuestionIndex: -1, phase: "WAITING" });
  await store.joinParticipant(id, "player", { fullName: "Player" });
  // Start a second quiz at the same time, already past its lobby deadline.
  // Delay its lobby save to exercise the start/first question race.
  const instant = randomUUID();
  await manager.create({
    quiz: { ...quiz, id: instant, defaultTimer: 30, scheduledStartTime: new Date(0) },
    questions: [questions[0]], currentQuestionIndex: -1, phase: "WAITING",
  });
  const save = store.saveState;
  store.saveState = async (quizId, state, token) => {
    if (quizId === instant && state.phase === "LOBBY") {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return save(quizId, state, token);
  };
  // No viewer or link for this quiz. Both participants answering must
  // advance it before the 30-second timer, through the normal phase worker.
  const participants = ["one", "two"];
  for (const userId of participants) {
    await store.joinParticipant(instant, userId, { fullName: userId });
  }
  await manager.start(instant);
  const startDeadline = Date.now() + 5000;
  while ((await store.loadState(instant))?.phase !== "QUESTION") {
    assert.ok(Date.now() < startDeadline, "first question did not start");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await Promise.all(participants.map(userId => manager.withEngine(instant, engine =>
    engine.submitAnswer({ userId, questionId: "q1", selectedOptionIds: ["yes"] }))));

  await manager.withEngine(id, engine => engine.enterLobby(600));
  const seen = [];
  let dropped = false;
  const errors = [];
  await new Promise((resolve, reject) => {
    const stop = followViewer({
      async read(signal) {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error("Viewer HTTP " + response.status);
        const { data } = await response.json();
        if (data.phase === "LEADERBOARD" && data.number === 1 && !dropped) {
          dropped = true;
          await redis.set(store.keys(id).screen, JSON.stringify(data));
          setTimeout(() => window.dispatchEvent(new Event("online")), 150);
          throw new Error("Simulated network outage");
        }
        return data;
      },
      onError(denied) { errors.push(denied); },
      onUpdate(slide) {
        try {
          if (slide.phase === "COMPLETED") return resolve();
          const mark = slide.number ? slide.phase + "-" + slide.number : slide.phase;
          if (seen.at(-1) !== mark) {
            seen.push(mark);
            if (slide.phase === "QUESTION") {
              assert.equal(slide.question.text, "Round " + slide.number);
              assert.ok(Date.parse(slide.endsAt) > slide.serverTime);
              assert.equal(slide.leaderboard, undefined);
            }
          }
        } catch (error) { reject(error); }
      },
    });
    t.after(() => { stop(); delete global.window; delete global.document; });
  });
  assert.deepEqual(errors, [false]);
  assert.deepEqual(seen, ["LOBBY", "QUESTION-1", "LEADERBOARD-1", "QUESTION-2", "LEADERBOARD-2", "QUESTION-3", "RESULTS-3"]);
  assert.equal(await redis.exists(store.keys(id).state), 0);
  assert.equal(quizViewer.rows.get(instant).standings.phase, "COMPLETED");
  assert.equal(await manager.exists(instant), false);
  assert.equal(await redis.exists(store.keys(instant).link), 0);
  const rewards = awards.filter(entry => entry.quizId === instant);
  assert.equal(rewards.length, 1);
  assert.equal(rewards[0].maxScore, 1000);
  assert.equal(rewards[0].leaderboard.length, 2);
  assert.equal(saved.length, 2);
  for (const { userId, totalScore, rank } of rewards[0].leaderboard) {
    const answer = saved.find(row => row.userId === userId);
    assert.equal(answer.quizId, instant);
    assert.equal(answer.correct, true);
    const base = Math.round(1000 * (30000 - answer.elapsedMs) / 30000);
    assert.equal(answer.score, base + (rank === 1 ? 10 : 9));
    assert.equal(totalScore, answer.score);
  }
});
