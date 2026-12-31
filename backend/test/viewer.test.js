const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const express = require("express");
const { hasViewerRoster, voteSummary, viewerSnapshot } = require("../src/modules/runtime/viewer.snapshot");

const question = {
  id: "q", questionText: "Pick one", questionType: "SINGLE_CORRECT",
  options: [
    { id: "a", optionText: "A", isCorrect: true },
    { id: "b", optionText: "B", isCorrect: false },
  ],
};
const quiz = { visibility: "PUBLIC", id: randomUUID(), title: "Test", scheduledStartTime: new Date(), defaultTimer: 30 };

test("only final standings for reward quizzes expose coins earned, never balances", () => {
  const state = {
    quiz: { ...quiz, coinRewardsEnabled: true }, questions: [question],
    phase: "QUESTION", currentQuestionIndex: 0, finishedQuestionIndex: 0,
    viewerBoard: [{ userId: "a", rank: 1, totalScore: 850 }, { userId: "b", rank: 2, totalScore: 0 }],
  };
  assert.equal(viewerSnapshot(state).leaderboard[0].coinsEarned, null);
  state.finalResults = {
    a: { rank: 1, totalScore: 850, coinsEarned: 28, coinBonus: 5, coinBalance: 550 },
    b: { rank: 2, totalScore: 0, coinsEarned: 0 },
  };
  for (const phase of ["RESULTS", "COMPLETED"]) {
    const final = viewerSnapshot({ ...state, phase });
    assert.equal(final.coinRewardsEnabled, true);
    assert.deepEqual(final.leaderboard.map(row => row.coinsEarned), [28, 0]);
    assert.doesNotMatch(JSON.stringify(final), /coinBalance|coinBonus/);
    const disabled = viewerSnapshot({ ...state, phase, quiz: { ...quiz, coinRewardsEnabled: false } });
    assert.equal(disabled.coinRewardsEnabled, false);
    assert.ok(disabled.leaderboard.every(row => !("coinsEarned" in row)));
  }
  assert.equal(viewerSnapshot({ ...state, phase: "LEADERBOARD" }).leaderboard[0].coinsEarned, undefined);
});

test("incomplete and duplicate rosters cannot be archived as final results", () => {
  const scores = { one: { rank: 1 }, two: { rank: 2 } };
  const first = { userId: "one" };
  assert.equal(hasViewerRoster([first], scores), false);
  assert.equal(hasViewerRoster([first, first], scores), false);
  assert.equal(hasViewerRoster([first, { userId: "two" }], scores), true);
});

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
  let quizReads = 0;
  const deletedId = randomUUID();
  const quizViewer = require("./viewerDatabase")();
  const lookup = t.mock.method(quizViewer, "findUnique");
  stub("config/prisma", {
    quizViewer,
    coinTransaction: {
      findMany: async () => [{ userId: "1", amount: 24 }],
    },
    user: {
      findUnique: async ({ where: { firebaseUid } }) => firebaseUid === "missing" ? null : {
        id: firebaseUid === "STUDENT" ? "1" : firebaseUid,
        role: firebaseUid === "blocked" ? "ADMIN" : firebaseUid, blocked: firebaseUid === "blocked",
      },
    },
    quiz: {
      findFirst: async ({ where, select }) => {
        quizReads++;
        if (where.id !== quiz.id) return null;
        if (where.status === "COMPLETED" && !completedAt) return null;
        if (where.submissions && !saved.some(row => row.userId === where.submissions.some.userId)) return null;
        assert.deepEqual(select.viewer, { select: { token: true } });
        const viewer = quizViewer.rows.get(quiz.id);
        return { ...quiz, completedAt, status: completedAt ? "COMPLETED" : "LIVE",
          viewer: viewer ? { token: viewer.token } : null };
      },
      update: async ({ where, data }) => {
        if (where.id === deletedId) {
          await redis.del(store.keys(deletedId).state);
          throw Object.assign(new Error("Quiz deleted"), { code: "P2025" });
        }
        if (data.viewer) await quizViewer.upsert({ where: { quizId: where.id }, ...data.viewer.upsert });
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
  const original = (await (await fetchSlide(admin, "/link", "POST")).json()).data.token;
  const old = { "X-Viewer-Token": original };
  assert.equal((await fetchSlide(old)).status, 200);
  await fetchSlide(admin, "/link", "DELETE");
  assert.equal((await fetchSlide(old)).status, 404);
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
  const mobile = headers => fetch(new URL("/quiz/my/" + quiz.id + "/leaderboard", base), { headers });
  assert.equal((await mobile(student)).status, 404);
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
  const beforePoll = quizReads;
  const lobby = await watch();
  await watch();
  assert.equal(quizReads, beforePoll);
  assert.equal((await fetchSlide(headers, "/public", "HEAD")).status, 204);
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
  // A worker without stored per-player results must still restore a reconnect.
  const round = await store.loadState(quiz.id);
  await redis.set(store.keys(quiz.id).state, JSON.stringify({ ...round, lastQuestionResults: null }));
  const fallbackResult = once(players[0], "questionResults");
  players[0].emit("joinQuiz", { quizId: quiz.id });
  assert.deepEqual((await fallbackResult)[0].data, result.data);
  await redis.set(store.keys(quiz.id).state, JSON.stringify(round));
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
  lookup.mock.resetCalls();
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
  assert.equal(await redis.exists(k.state, k.link), 0);
  const ttl = await redis.pttl(k.screen);
  assert.ok(ttl > 895000 && ttl <= 900000);
  assert.ok(Math.abs(Date.now() + ttl - completedAt.getTime() - 900000) < 1000);
  assert.deepEqual(JSON.parse(await redis.get(k.screen)).leaderboard, slide.leaderboard);
  assert.equal((await mobile(student)).status, 200);
  assert.equal((await fetchSlide({ "X-Viewer-Token": "x".repeat(43) })).status, 404);
  assert.equal(lookup.mock.callCount(), 0);
  for (const damaged of ["{", JSON.stringify({ ...slide, leaderboard: slide.leaderboard.slice(0, 2) })]) {
    await redis.set(k.screen, damaged);
    assert.deepEqual((await watch()).leaderboard, slide.leaderboard);
    assert.deepEqual(JSON.parse(await redis.get(k.screen)).leaderboard, slide.leaderboard);
  }
  lookup.mock.resetCalls();
  // An eviction 14 minutes in cannot extend the cache beyond minute 15.
  await redis.del(k.viewerAccess);
  completedAt = new Date(Date.now() - 14 * 60000);
  await redis.del(k.screen);
  assert.deepEqual((await watch()).leaderboard, slide.leaderboard);
  assert.equal(lookup.mock.callCount(), 1);
  const remaining = await redis.pttl(k.screen);
  assert.ok(remaining > 55000 && remaining <= 60000);
  await watch();
  assert.equal(lookup.mock.callCount(), 1);
  assert.ok(await redis.pttl(k.screen) <= remaining);
  await redis.pexpire(k.screen, 1);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(slide.expiresAt, undefined);
  assert.equal(quizViewer.rows.get(quiz.id).token, data.token);
  await redis.del(k.viewerAccess);
  completedAt = new Date(Date.now() - 365 * 86400000);
  assert.deepEqual((await watch()).leaderboard, slide.leaderboard);
  assert.equal((await mobile(headers)).status, 401);
  assert.equal((await mobile({ Authorization: "Bearer outsider" })).status, 404);
  const mobileResult = (await (await mobile(student)).json()).data;
  assert.deepEqual(mobileResult.podium, slide.leaderboard.slice(0, 3));
  assert.deepEqual(mobileResult.leaderboard, slide.leaderboard);
  assert.equal(mobileResult.totalParticipants, 12);
  assert.equal(mobileResult.token, undefined);
  assert.equal(await redis.exists(k.screen), 0);
  assert.equal(lookup.mock.callCount(), 3);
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
  // Import legacy records, then clear the cache. Revocation must survive another import.
  const { migrateLegacyViewers } = require("../src/modules/quiz/viewer.service");
  await redis.del(k.viewerAccess);
  quizViewer.rows.clear();
  await redis.set(k.link, data.token);
  await redis.set(k.screen, JSON.stringify({ ...slide, expiresAt: Date.now() + 10000 }));
  await migrateLegacyViewers();
  await redis.del(k.screen);
  assert.equal((await fetchSlide(headers)).status, 404);
  const imported = (await (await fetchSlide(admin, "")).json()).data;
  assert.deepEqual(imported.leaderboard, slide.leaderboard);
  assert.equal(imported.expiresAt, undefined);
  assert.equal(quizViewer.rows.get(quiz.id).token, undefined);
  await fetchSlide(admin, "/link", "DELETE");
  await migrateLegacyViewers();
  assert.equal((await fetchSlide(headers)).status, 404);
  assert.equal((await fetchSlide(admin, "")).status, 200);
  const replacement = (await (await fetchSlide(admin, "/link", "POST")).json()).data.token;
  assert.notEqual(replacement, data.token);
  assert.equal((await fetchSlide(headers)).status, 404);
  assert.equal((await fetchSlide({ "X-Viewer-Token": replacement })).status, 200);

  await fetchSlide(admin, "/link", "DELETE");
  assert.equal((await fetchSlide({ "X-Viewer-Token": replacement }, "/public", "HEAD")).status, 404);

  // With only historical answers left, recover and save the leaderboard once.
  await redis.del(k.viewerAccess);
  quizViewer.rows.clear();
  await redis.del(k.link);
  const fallback = (await (await fetchSlide(admin, "")).json()).data;
  assert.equal(fallback.phase, "COMPLETED");
  assert.equal(fallback.leaderboard.length, 3);
  assert.equal(fallback.leaderboard[0].fullName, "Player 1");
  assert.deepEqual(quizViewer.rows.get(quiz.id).standings.leaderboard, fallback.leaderboard);
  assert.equal((await fetchSlide(headers)).status, 404);

  // A cached roster can include players who never submitted an answer.
  const { completedSlide } = require("../src/modules/quiz/viewer.service");
  const rewardQuiz = { ...quiz, coinRewardsEnabled: true, completedAt: new Date() };
  quizViewer.rows.set(quiz.id, { token: replacement });
  await redis.set(k.screen, JSON.stringify({
    phase: "COMPLETED", title: quiz.title, totalParticipants: 12, leaderboard: slide.leaderboard,
  }));
  const upgraded = await completedSlide(rewardQuiz);
  assert.deepEqual(upgraded.leaderboard, slide.leaderboard.map(row => ({
    ...row, coinsEarned: row.fullName === "Player 1" ? 24 : 0,
  })));
  assert.equal(quizViewer.rows.get(quiz.id).token, replacement);
  await redis.del(k.viewerAccess);
  const shared = (await (await fetchSlide({ "X-Viewer-Token": replacement })).json()).data;
  assert.ok(shared.leaderboard.every(row => !("coinsEarned" in row)));
  assert.ok((await (await fetchSlide(admin, "")).json()).data.leaderboard.every(row => Number.isInteger(row.coinsEarned)));
  await redis.del(k.screen);
  assert.deepEqual(await completedSlide(rewardQuiz), upgraded);
});
