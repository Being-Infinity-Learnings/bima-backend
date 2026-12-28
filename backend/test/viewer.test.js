const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const express = require("express");
const { voteSummary, viewerSnapshot } = require("../src/modules/runtime/viewer.snapshot");

const question = {
  id: "q", questionText: "Pick one", questionType: "SINGLE_CORRECT",
  options: [
    { id: "a", optionText: "A", isCorrect: true },
    { id: "b", optionText: "B", isCorrect: false },
  ],
};
const quiz = { visibility: "PUBLIC", id: randomUUID(), title: "Test", scheduledStartTime: new Date(), defaultTimer: 30 };

test("no future content or stale answers during voting, even after an expired timer", () => {
  const state = {
    quiz, phase: "QUESTION", phaseEndsAt: new Date(0),
    questions: [question, question, { questionText: "secret" }],
    currentQuestion: question, currentQuestionIndex: 1, finishedQuestionIndex: 0,
    viewerCounts: { a: 10 }, lastQuestionResults: { secret: true },
  };
  const slide = viewerSnapshot(state);
  assert.deepEqual(slide.question.options, [{ text: "A" }, { text: "B" }]);
  assert.doesNotMatch(JSON.stringify(slide), /secret/);
  state.finishedQuestionIndex = 1;
  state.phase = "LEADERBOARD";
  state.viewerCounts = null;
  assert.equal(viewerSnapshot(state).question.options[0].votes, undefined);
  Object.assign(state, voteSummary(question, new Map([["u", { selectedOptionIds: ["a", "a"] }]])));
  assert.deepEqual(viewerSnapshot(state).question.options, [
    { text: "A", correct: true, votes: 1 },
    { text: "B", correct: false, votes: 0 },
  ]);
});

test("admin and shared screens follow a real Redis runtime without joining", {
  skip: spawnSync("redis-server", ["--version"]).status !== 0 && "requires redis-server",
  timeout: 15000,
}, async t => {
  const { redis, stub } = await require("./viewerFixture")(t);
  const saved = [];
  let completedAt;
  const deletedId = randomUUID();
  stub("config/prisma", {
    user: {
      findUnique: async ({ where: { firebaseUid } }) => firebaseUid === "missing" ? null : {
        role: firebaseUid === "blocked" ? "ADMIN" : firebaseUid, blocked: firebaseUid === "blocked",
      },
    },
    quiz: {
      findFirst: async ({ where }) => {
        if (where.status === "COMPLETED") {
          return completedAt > where.completedAt.gt ? { ...quiz, completedAt } : null;
        }
        return completedAt ? null : quiz;
      },
      update: async ({ where, data }) => {
        if (where.id === deletedId) {
          await redis.del(store.keys(deletedId).state);
          throw Object.assign(new Error("Quiz deleted"), { code: "P2025" });
        }
        completedAt = data.completedAt;
      },
    },
    quizSubmission: {
      createMany: async ({ data }) => saved.push(...data),
      findMany: async ({ where }) => saved.filter(row =>
        row.quizId === where.quizId && (!where.questionId || row.questionId === where.questionId))
        .map(row => ({ ...row, user: { fullName: "Player " + row.userId }, question })),
    },
  });
  // Exercise the real authentication and role middleware without external services.
  stub("config/firebase", {
    auth: () => ({
      verifyIdToken: async token => {
        if (!token || token === "invalid") throw new Error("Invalid ID token");
        return { uid: token };
      },
    }),
  });
  const noop = () => {};
  stub("modules/runtime/runtime.queue", {
    schedulePhaseAction: noop, cancelPhaseAction: noop,
  });
  stub("modules/coin-reward/coin-reward.service", { awardQuizCoins: noop });
  let playerBoard, playerState, playerResults;
  stub("modules/socket/socket.broadcast", {
    broadcastRuntimeState: (_, state) => { playerState = state; }, broadcastQuestionResults: noop,
    broadcastFinalResults: results => { playerResults = results; },
    broadcastLeaderboard: (_, board) => { playerBoard = board; },
  });
  const manager = require("../src/modules/runtime/runtime.manager");
  const store = require("../src/modules/runtime/runtime.store");
  await manager.create({ quiz: { ...quiz, id: deletedId }, phase: "WAITING" });
  await manager.start(deletedId);
  assert.equal(await manager.exists(deletedId), false);

  stub("modules/quiz/quiz.service", {
    getQuizById: async id => ({ id }),
    getMyQuizzes: async () => [quiz],
  });
  const app = express();
  app.use("/quiz", require("../src/modules/quiz/quiz.routes"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/quiz/${quiz.id}/viewer`;
  const admin = { Authorization: "Bearer ADMIN" };
  const fetchSlide = (headers, suffix = "/public", method = "GET") =>
    fetch(base + suffix, { headers, method });
  assert.equal((await fetchSlide({}, "")).status, 401);
  for (const [token, status] of [["invalid", 401], ["missing", 404], ["blocked", 403], ["AUTHOR", 403], ["STUDENT", 403]]) {
    const denied = { Authorization: "Bearer " + token };
    for (const [suffix, method] of [["", "GET"], ["/link", "GET"], ["/link", "POST"], ["/link", "DELETE"]]) {
      assert.equal((await fetchSlide(denied, suffix, method)).status, status);
    }
  }
  assert.equal((await fetchSlide(admin, "")).status, 200);
  const { data } = await (await fetchSlide(admin, "/link", "POST")).json();
  const headers = { "X-Viewer-Token": data.token };
  assert.equal((await fetchSlide(headers, "")).status, 401);
  assert.equal((await fetchSlide(headers, "/link", "DELETE")).status, 401);
  assert.equal((await fetchSlide(admin)).status, 404);
  // Public viewers cannot use the link as a player or dashboard credential.
  const detail = base.replace("/viewer", "");
  const mine = new URL("/quiz/my", base);
  assert.equal((await fetch(detail, { headers })).status, 401);
  assert.equal((await fetch(mine, { headers })).status, 401);
  const student = { Authorization: "Bearer STUDENT" };
  assert.equal((await fetch(mine, { headers: student })).status, 200);
  assert.equal((await fetch(detail, { headers: student })).status, 403);
  assert.equal((await fetch(detail, { headers: { Authorization: "Bearer AUTHOR" } })).status, 200);
  const watch = async () => (await (await fetchSlide(headers)).json()).data;
  assert.equal((await fetchSlide({})).status, 404);
  assert.equal((await fetchSlide({ "X-Viewer-Token": "a".repeat(43) })).status, 404);
  assert.equal((await watch()).phase, "WAITING");
  await manager.create({ quiz, questions: ["q", "q2", "q3", "q4"].map(id => ({ ...question, id })), currentQuestionIndex: -1, phase: "WAITING" });
  const run = fn => manager.withEngine(quiz.id, fn);
  await run(engine => engine.enterLobby());
  const lobby = await watch();
  assert.equal(lobby.connected, 0);
  assert.deepEqual(lobby.players, []);
  for (const view of [lobby, (await (await fetchSlide(admin, "")).json()).data]) {
    assert.equal(view.phase, "LOBBY");
    assert.equal(view.number, undefined);
    assert.equal(view.question, undefined);
    assert.doesNotMatch(JSON.stringify(view), /Pick one|options|correct/);
    assert.equal(view.endsAt, playerState.phaseEndsAt);
  }
  assert.equal(lobby.durationMs, 600000);
  assert.equal(lobby.leaderboard, undefined);
  const io = new (require("socket.io").Server)(server);
  t.after(() => io.close());
  const register = require("../src/modules/socket/quiz.socket");
  io.on("connection", socket => {
    socket.dbUser = { id: socket.handshake.auth.id, fullName: "Player " + socket.handshake.auth.id };
    register(io, socket);
  });
  const players = [];
  for (let i = 0; i < 3; i++) {
    const socket = require("socket.io-client").io(new URL(base).origin, {
      auth: { id: String(i) }, transports: ["websocket"],
    });
    t.after(() => socket.disconnect());
    players.push(socket);
    socket.emit("joinQuiz", { quizId: quiz.id });
    await once(socket, "quizJoined");
  }
  async function submit(index, questionId, optionId, expected = "answerSubmitted") {
    const socket = players[index];
    socket.emit("submitAnswer", { questionId, selectedOptionIds: [optionId] });
    await once(socket, expected);
  }
  for (let i = 3; i < 12; i++) {
    await store.joinParticipant(quiz.id, String(i), { fullName: "Player " + i });
  }
  const populated = await watch();
  assert.equal(populated.connected, 12);
  assert.equal(populated.players.length, 12);
  assert.equal(populated.players[0].fullName, "Player 11");
  assert.deepEqual(Object.keys(populated.players[0]).sort(), ["avatar", "fullName"]);
  assert.equal(new Set(populated.players.map(p => p.avatar)).size, 12);
  await store.joinParticipant(quiz.id, "0", { fullName: "Player 0" });
  assert.deepEqual((await watch()).players, populated.players);
  await store.removeConnected(quiz.id, "0");
  assert.equal((await watch()).players.length, 11);
  await store.joinParticipant(quiz.id, "0", { fullName: "Player 0" });
  assert.deepEqual((await watch()).players[0], populated.players.at(-1));

  const largeId = randomUUID();
  for (let i = 0; i < 17; i++) await store.joinParticipant(largeId, String(i), { fullName: "Sam" });
  assert.equal(await store.connectedCount(largeId), 17);
  assert.equal((await store.lobbyPlayers(largeId)).length, 12);
  await store.deleteAll(largeId);
  assert.equal(await redis.exists(store.keys(largeId).arrivals, store.keys(largeId).arrivalSequence), 0);

  await run(engine => engine.enterQuestion());
  const live = await watch();
  assert.equal(live.endsAt, playerState.phaseEndsAt);
  assert.equal(live.question.text, playerState.question.questionText);
  assert.equal(live.phase, "QUESTION");
  assert.equal(live.durationMs, 30000);
  assert.equal(live.players, undefined);
  assert.ok(Date.parse(live.endsAt) > live.serverTime);
  assert.equal(live.question.text, "Pick one");
  assert.equal(live.question.options[0].correct, undefined);
  await Promise.all([submit(0, "q", "a"), submit(1, "q", "b"), submit(2, "q", "a")]);
  const prior = playerState;
  players[0].emit("joinQuiz", { quizId: quiz.id });
  const [answerSnapshot] = await once(players[0], "quizJoined");
  assert.deepEqual(answerSnapshot.data.selectedOptionIds, ["a"]);
  assert.equal(answerSnapshot.data.version, prior.version);
  assert.equal(playerState, prior);
  await submit(0, "q", "b", "answerSubmissionError");
  assert.equal(await store.submissionsCount(quiz.id), 3);
  assert.equal((await watch()).responses, undefined);
  assert.equal((await watch()).question.options[0].votes, undefined);
  await run(engine => engine.finishQuestion());
  await submit(1, "q", "a", "answerSubmissionError");
  const reveal = await watch();
  assert.equal(reveal.leaderboard.length, 12);
  assert.ok(reveal.leaderboard[0].totalScore > 0);
  const closedState = await store.loadState(quiz.id);
  // Simulate a worker that persisted the players' scores but not viewer fields.
  const partial = { ...closedState, viewerBoard: null, viewerCounts: null, viewerResponses: null };
  delete partial.viewerQuestionId;
  await redis.set(store.keys(quiz.id).state, JSON.stringify(partial));
  const recovered = await watch();
  assert.deepEqual(recovered.leaderboard, reveal.leaderboard);
  assert.deepEqual(recovered.question.options, reveal.question.options);
  assert.equal(recovered.responses, 3);
  await redis.set(store.keys(quiz.id).state, JSON.stringify(closedState));
  assert.equal(reveal.phase, "LEADERBOARD");
  assert.equal(reveal.question.options[0].correct, true);
  assert.deepEqual(reveal.question.options.map(o => o.votes), [2, 1]);
  assert.equal(reveal.endsAt, null);
  await run(engine => engine.enterLeaderboard());
  const rejoin = Promise.all(["quizJoined", "leaderboardUpdated", "questionResults"]
    .map(event => once(players[0], event)));
  players[0].emit("joinQuiz", { quizId: quiz.id });
  const [[joined], [top], [result]] = await rejoin;
  assert.equal(joined.data.phase, "LEADERBOARD");
  assert.equal(top.data.leaderboard.length, 10);
  assert.equal(top.data.totalParticipants, 12);
  assert.equal(result.data.correct, true);
  assert.equal(result.data.totalScore, reveal.leaderboard.find(row => row.fullName === "Player 0").totalScore);
  const board = await watch();
  assert.deepEqual(board.leaderboard, reveal.leaderboard);
  assert.equal(board.endsAt, playerState.phaseEndsAt);
  assert.equal(board.phase, "LEADERBOARD");
  assert.equal(board.responses, 3);
  assert.deepEqual(board.question.options.map(o => o.votes), [2, 1]);
  assert.equal(board.leaderboard.length, 12);
  assert.ok(board.leaderboard.every(row => row.previousRank === null));
  await run(engine => engine.enterQuestion());
  await redis.set(store.keys(quiz.id).screen, JSON.stringify(board));
  const second = await watch();
  assert.equal(second.phase, playerState.phase);
  assert.equal(second.endsAt, playerState.phaseEndsAt);
  assert.equal(second.question.text, playerState.question.questionText);
  assert.equal(second.number, 2);
  assert.equal(second.leaderboard, undefined);
  assert.equal(second.question.options[0].votes, undefined);
  let penultimate;
  for (const id of ["q2", "q3"]) {
    await submit(1, id, "a");
    await run(engine => engine.finishQuestion());
    await run(engine => engine.enterLeaderboard());
    penultimate = await watch();
    await run(engine => engine.enterQuestion());
  }
  assert.notEqual(board.leaderboard[0].fullName, "Player 1");
  assert.equal(penultimate.leaderboard[0].fullName, "Player 1");
  await submit(1, "q4", "b");
  await run(engine => engine.finishQuestion());
  const firstFinal = await watch();
  assert.deepEqual(firstFinal.question.options.map(o => o.votes), [0, 1]);
  const bonusScore = saved.find(row => row.questionId === "q4").score;
  assert.ok(bonusScore > 0);
  assert.equal(firstFinal.leaderboard[0].totalScore, penultimate.leaderboard[0].totalScore + bonusScore);
  const last = await store.loadState(quiz.id);
  await redis.set(store.keys(quiz.id).state, JSON.stringify({ ...last, viewerCounts: { a: 0 } }));
  const restored = await watch();
  assert.deepEqual(restored.question.options.map(o => o.votes), [0, 1]);
  assert.equal(restored.responses, 1);
  // A stale but well-formed viewer board must never override player results.
  const stale = { ...last, viewerBoard: closedState.viewerBoard };
  await redis.set(store.keys(quiz.id).state, JSON.stringify(stale));
  assert.equal((await watch()).leaderboard[0].totalScore, firstFinal.leaderboard[0].totalScore);
  await run(engine => engine.enterResults());
  assert.equal(playerBoard.leaderboard.length, 10);
  assert.deepEqual((await watch()).leaderboard, firstFinal.leaderboard);
  const k = store.keys(quiz.id);
  // Even a request in the middle of teardown can read the archived ranks.
  const finalState = await store.loadState(quiz.id);
  // Simulate a worker that only writes player results and live runtime keys.
  await redis.del(k.screen);
  assert.deepEqual((await watch()).leaderboard, firstFinal.leaderboard);
  assert.deepEqual(JSON.parse(await redis.get(k.screen)).leaderboard, firstFinal.leaderboard);
  assert.deepEqual(finalState.viewerBoard, last.viewerBoard);
  const runtime = JSON.stringify({
    ...finalState, lastQuestionResults: closedState.lastQuestionResults,
    viewerBoard: closedState.viewerBoard.map(row => ({
      ...row, previousRank: last.previousRanks[row.userId],
    })),
  });
  await redis.set(k.state, runtime);
  assert.deepEqual((await watch()).leaderboard, firstFinal.leaderboard);
  await redis.del(k.state);
  const duringCleanup = await watch();
  assert.equal(duringCleanup.phase, "COMPLETED");
  assert.equal(duringCleanup.leaderboard.length, 12);
  await redis.set(k.state, runtime);
  await run(engine => engine.complete());
  players[0].emit("joinQuiz", { quizId: quiz.id });
  const [recoveredFinal] = await once(players[0], "finalResults");
  assert.equal(recoveredFinal.data.totalScore, playerResults.get("0").totalScore);
  const slide = await watch();
  assert.equal(slide.phase, "COMPLETED");
  assert.equal(slide.leaderboard.length, 12);
  assert.deepEqual(Object.keys(slide.leaderboard[0]).sort(), ["avatar", "fullName", "previousRank", "rank", "totalScore"]);
  assert.equal(slide.question, undefined);
  assert.deepEqual(slide.leaderboard, duringCleanup.leaderboard);
  assert.deepEqual(slide.leaderboard, firstFinal.leaderboard);
  assert.deepEqual((await (await fetchSlide(admin, "")).json()).data.leaderboard, slide.leaderboard);
  for (const key of [k.screen, k.link]) {
    const ttl = await redis.pttl(key);
    assert.ok(ttl > 3590000 && ttl <= 3600000);
    assert.ok(Math.abs(Date.now() + ttl - slide.expiresAt) < 1000);
  }
  assert.ok(slide.leaderboard[0].totalScore > 0);
  for (const row of slide.leaderboard) {
    const id = row.fullName.split(" ")[1];
    const result = playerResults.get(id);
    assert.equal(row.rank, result.rank);
    assert.equal(row.totalScore, result.totalScore);
    assert.equal(row.totalScore, saved.filter(a => a.userId === id).reduce((sum, a) => sum + a.score, 0));
    assert.equal(row.avatar, populated.players.find(p => p.fullName === row.fullName).avatar);
    assert.equal(row.previousRank, penultimate.leaderboard.find(old => old.fullName === row.fullName).rank);
  }
  const Engine = require("../src/modules/runtime/runtime.engine");
  const engine = new Engine({ quiz, previousRanks: { one: 6, two: 2 } });
  engine.prepareStandings([
    { userId: "one", fullName: "Sam", rank: 2, totalScore: 900 },
    { userId: "two", fullName: "Sam", rank: 6, totalScore: 300 },
  ]);
  assert.deepEqual(engine.runtime.viewerBoard.map(r => r.previousRank), [6, 2]);
  const sameNames = viewerSnapshot({ ...engine.runtime, questions: [], phase: "RESULTS" });
  assert.notEqual(sameNames.leaderboard[0].avatar, sameNames.leaderboard[1].avatar);
  assert.equal(await manager.exists(quiz.id), false);
  // A fresh viewer can still recover scores when the entire slide is gone.
  await redis.del(k.screen);
  const fallback = await watch();
  assert.equal(fallback.phase, "COMPLETED");
  assert.equal(fallback.expiresAt, slide.expiresAt);
  assert.equal(fallback.leaderboard.length, 3);
  assert.equal(fallback.leaderboard[0].fullName, "Player 1");
  for (const row of fallback.leaderboard) {
    assert.equal(row.totalScore, slide.leaderboard.find(r => r.avatar === row.avatar).totalScore);
    assert.equal(row.userId, undefined);
  }
  assert.deepEqual((await (await fetchSlide(admin, "")).json()).data.leaderboard, fallback.leaderboard);
  await fetchSlide(admin, "/link", "DELETE");
  assert.equal((await fetchSlide(headers)).status, 404);
  assert.equal((await fetchSlide(admin, "")).status, 200);
  await redis.del(k.screen);
  completedAt = new Date(Date.now() - store.FINAL_VIEW_MS - 1000);
  assert.equal((await fetchSlide(admin, "")).status, 404);
  await redis.set(k.link, data.token, "PX", 50);
  assert.equal((await fetchSlide(headers)).status, 404);
  await redis.pexpire(k.screen, 50);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await fetchSlide(headers)).status, 404);
});
