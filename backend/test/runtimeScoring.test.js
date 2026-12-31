const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

// Reference the pre-batching rules: rank after applying the final answer,
// then award the bonus at the original rank only to players who answered.
function reference(players, duration) {
  const ranked = players.map(({ id, score, time, joined, answer }) => ({
    id, joined, score: score + (answer?.score ?? 0),
    time: time + (answer?.correct ? answer.elapsedMs : duration),
    answerScore: answer?.score,
  }));
  const compare = (a, b) => b.score - a.score || a.time - b.time ||
    a.joined - b.joined || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id));
  ranked.sort(compare);
  ranked.slice(0, 10).forEach((row, i) => {
    if (row.answerScore == null) return;
    row.score += 10 - i;
    row.answerScore += 10 - i;
  });
  return ranked.sort(compare);
}

test("batched final scores match previous tie breaks, time penalties and bonuses", {
  skip: spawnSync("redis-server", ["--version"]).status !== 0 && "requires redis-server",
}, async t => {
  const { redis } = await require("./viewerFixture")(t);
  const store = require("../src/modules/runtime/runtime.store");
  const correct = { correct: true, score: 500, elapsedMs: 5000 };
  const wrong = { correct: false, score: 0, elapsedMs: 1234 };
  const cases = [
    [null], [wrong], [correct, wrong, null],
    Array(12).fill(correct), Array(8).fill(null),
    [null, wrong, correct, null, correct, wrong, correct, correct, correct, wrong, wrong, correct],
  ];
  for (const [i, answers] of cases.entries()) {
    const id = "tie-" + i;
    const keys = store.keys(id);
    const players = answers.map((answer, j) => ({
      id: "user-" + j, score: i === 5 && j === 0 ? 1000 : 0,
      time: i === 5 ? j % 2 : 0, joined: i === 3 ? 0 : j % 3, answer,
    }));
    for (const player of players) {
      await redis.zadd(keys.leaderboard, player.score, player.id);
      await redis.hset(keys.leaderboardMeta, player.id, JSON.stringify({
        score: player.score, aggregateTimeMs: player.time, joinedAt: new Date(player.joined),
      }));
      if (player.answer) await redis.hset(keys.submissions, player.id, JSON.stringify(player.answer));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await store.scoreQuestion(id, "last", 10000, true);
      const board = await store.getLeaderboard(id);
      const saved = new Map(await store.getAllSubmissions(id));
      assert.deepEqual(board.map(row => ({
        id: row.userId, joined: row.joinedAt.getTime(), score: row.totalScore,
        time: row.aggregateTimeMs, answerScore: saved.get(row.userId)?.score,
      })), reference(players, 10000));
    }
  }
});
