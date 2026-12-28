import { test } from "node:test";
import assert from "node:assert/strict";
import { clockSample, nextTick, nextSlide, canExportStandings, screenMode, rankMovement } from "./viewerTiming.js";

const question = {
  number: 1, phase: "QUESTION", serverTime: 10000,
  endsAt: new Date(40000).toISOString(), question: { text: "Pick one" },
};

const scored = {
  ...question, leaderboard: [{ rank: 1, totalScore: 900 }], responses: 1,
  question: { options: [{ votes: 1 }, { votes: 0 }] },
};

test("standings require scores, and intermediate rounds also require vote counts", () => {
  for (const phase of ["LEADERBOARD", "RESULTS"]) {
    const round = { ...scored, phase };
    assert.equal(screenMode({ ...round, leaderboard: undefined }), "scoring");
    assert.equal(screenMode({ ...round, leaderboard: [{ rank: 1 }] }), "scoring");
    assert.equal(screenMode({ ...round, question: { options: [{ votes: 1 }, {}] } }),
      phase === "RESULTS" ? "standings" : "scoring");
    assert.equal(screenMode(round), "standings");
    assert.equal(screenMode({ ...round, responses: 0, leaderboard: [], question: { options: [{ votes: 0 }] } }), "standings");
  }
  assert.equal(screenMode({ phase: "COMPLETED", leaderboard: [] }), "standings");
});

test("the podium opens with scores alone after the last question", () => {
  const last = { number: 4, totalQuestions: 4, leaderboard: scored.leaderboard };
  for (const phase of ["RESULTS", "LEADERBOARD", "COMPLETED"]) {
    assert.equal(screenMode({ ...last, phase }), "standings");
  }
  assert.equal(screenMode({ ...last, phase: "QUESTION" }), "question");
  assert.equal(screenMode({ ...last, phase: "LEADERBOARD", number: 3 }), "scoring");
});

test("exports wait for all coin awards and accept zero as a final award", () => {
  const pending = { ...scored, phase: "RESULTS", coinRewardsEnabled: true,
    leaderboard: [{ rank: 1, totalScore: 900, coinsEarned: 20 }, { rank: 2, totalScore: 0, coinsEarned: null }] };
  assert.equal(screenMode(pending), "standings");
  assert.equal(canExportStandings(pending), false);
  assert.equal(canExportStandings({ ...pending, coinRewardsEnabled: false }), true);
  assert.equal(canExportStandings({ ...pending, leaderboard: [] }), false);
  const ready = { ...pending, leaderboard: [pending.leaderboard[0], { ...pending.leaderboard[1], coinsEarned: 0 }] };
  assert.equal(canExportStandings(ready), true);
  assert.equal(canExportStandings({ ...ready, phase: "COMPLETED" }), true);
  assert.equal(canExportStandings({ ...ready, phase: "LEADERBOARD" }), false);
});

test("timer uses server time, stays stable and waits for server confirmation", () => {
  const first = nextSlide(null, question, 300);
  assert.equal(first.deadline, 30300);
  const updated = nextSlide(first, { ...question, serverTime: 11000 }, 1400);
  assert.equal(updated.deadline, first.deadline);
  assert.equal(screenMode(updated, 31000), "question");
});

test("lobby hides even a legacy preview until the server opens voting", () => {
  const preview = nextSlide(null, { ...question, phase: "LOBBY", endsAt: new Date(11000).toISOString() }, 0);
  assert.equal(screenMode(preview), "lobby");
  assert.equal(preview.deadline, 1000);
  const first = nextSlide(preview, question, 1000);
  assert.equal(screenMode(first), "question");
  assert.equal(first.deadline, 31000);
  const closed = nextSlide(first, { ...scored, phase: "LEADERBOARD", endsAt: null }, 2000);
  assert.equal(screenMode(closed), "standings");
  assert.equal(closed.deadline, null);
  const board = nextSlide(closed, { ...scored, phase: "LEADERBOARD" }, 3000);
  assert.equal(screenMode(board), "standings");
  assert.equal(board.deadline, 33000);
  const second = nextSlide(board, { ...question, number: 2 }, 15000);
  assert.equal(screenMode(second, 15000), "question");
  assert.equal(second.deadline, 45000);
});

test("a missed reveal goes directly to final standings", () => {
  const first = nextSlide(null, question, 0);
  const results = { ...scored, phase: "RESULTS" };
  const final = nextSlide(first, results, 2000);
  assert.equal(screenMode(final), "standings");
  assert.equal(screenMode(nextSlide(null, results, 2000), 2000), "standings");
});

test("rank changes animate in either direction and large jumps stay bounded", () => {
  assert.deepEqual(rankMovement({ previousRank: 6, rank: 2 }), { change: 4, offset: 4 });
  assert.deepEqual(rankMovement({ previousRank: 2, rank: 6 }), { change: -4, offset: -4 });
  assert.deepEqual(rankMovement({ previousRank: 82, rank: 2 }), { change: 80, offset: 10 });
  assert.deepEqual(rankMovement({ previousRank: 2, rank: 82 }), { change: -80, offset: -10 });
  assert.deepEqual(rankMovement({ previousRank: 102, rank: 98 }), { change: 4, offset: 4 });
  assert.deepEqual(rankMovement({ previousRank: null, rank: 1 }), { change: 0, offset: 0 });
});

test("a slow first response accounts for transit and improves on the next clock sample", () => {
  const slow = { ...question, sentAt: 1000, headersAt: 2600, receivedAt: 9600 };
  assert.deepEqual(clockSample(slow, 2700), { latency: 600, offset: 8000 });
  const first = nextSlide(null, slow, 2700);
  assert.equal(first.deadline, 32000);
  const quick = nextSlide(first, {
    ...question, sentAt: 3000, headersAt: 3120, receivedAt: 11250, serverTime: 11270,
  }, 3130);
  assert.equal(quick.deadline, 31800);
  assert.equal(nextTick(quick.deadline - 3130), 670);
  assert.equal(nextTick(1000), 1000);
  assert.equal(nextTick(1), 1);
  assert.equal(nextTick(0), null);
});

test("completed boards stay open even with an old cached expiry", () => {
  const completed = nextSlide(null, { phase: "COMPLETED", expiresAt: 3610000, serverTime: 10000 }, 95000);
  assert.equal(completed.expiresLocally, undefined);
  assert.equal(completed.deadline, null);
});
