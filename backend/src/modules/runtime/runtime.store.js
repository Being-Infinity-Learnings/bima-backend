// Purpose: Redis-backed persistence for all quiz runtime data. This
// replaces the in-memory `activeQuizzes` Map and the per-runtime
// `leaderboard` / `submissions` / `connectedUsers` Map/Set instances that
// used to live on the Node process. Every app instance and worker process
// reads/writes the same keys, so runtime state now survives restarts and
// is visible to every instance behind a load balancer.
//
// Key layout (all namespaced by quizId):
//   quiz:{id}:state              - JSON blob: phase/timing/current question/
//                                  cached quiz+questions/results. Everything
//                                  that isn't the leaderboard/submissions/
//                                  connected-user set.
//   quiz:{id}:leaderboard        - ZSET, member=userId, score=composite
//                                  (score * 1e13 - aggregateTimeMs) so
//                                  ZREVRANGE gives a first-pass ordering in
//                                  O(log n). Exact tie-breaking (which also
//                                  needs joinedAt) is done in JS against the
//                                  meta hash below — see getLeaderboard().
//   quiz:{id}:leaderboard:meta   - HASH, field=userId, value=JSON
//                                  {score, aggregateTimeMs, joinedAt,
//                                  fullName, profileImage}
//   quiz:{id}:submissions        - HASH, field=userId, value=JSON submission
//                                  (current question only; cleared each
//                                  time a new question starts)
//   quiz:phase-deadlines         - ZSET of active quiz IDs by next deadline
//   quiz:{id}:results            - private results for returning participants
//   quiz:{id}:screen             - final standings, cached until 15 minutes after completion
//   quiz:{id}:viewer-link        - temporary legacy link, discarded on cleanup
//   quiz:{id}:submissions:open   - id of the question currently accepting
//                                  answers. Set when a question opens,
//                                  deleted the instant finishQuestion()
//                                  starts closing it out. See
//                                  saveState()/closeSubmissions() and
//                                  SUBMIT_SCRIPT below for why this is what
//                                  lets submitAnswer() run without the
//                                  per-quiz lock.
//   quiz:{id}:scored-question    - id of the last question whose
//                                  end-of-question leaderboard updates
//                                  (non-submitter time / final-question
//                                  scoring + bonus) have been applied, so a
//                                  retried finishQuestion job never applies
//                                  them twice.
//   quiz:{id}:connected          - SET of connected userIds
//   quiz:{id}:arrivals           - connected players ordered by arrival sequence
const redis = require("../../config/redis");
const { viewerSnapshot } = require("./viewer.snapshot");

// The lock's own traffic (SET NX retries + release) gets a DEDICATED
// connection, separate from `redis` above — same reasoning as BullMQ
// getting its own connection in config/redis.js. Under real contention
// (hundreds+ of callers racing the same quiz's lock), every retry attempt
// and every successful holder's actual work (leaderboard update, state
// save, ...) used to queue on the SAME single TCP connection; a burst of
// simultaneous retries could sit ahead of the current holder's own release
// commands, extending how long the lock stayed held far past the real
// critical-section time and collapsing throughput for everyone. Isolating
// lock traffic here means a retry storm for one quiz can no longer delay
// that quiz's own holder, or any other quiz's unrelated Redis traffic.
const lockRedis = redis.createBullConnection();

// Releases the lock only if the caller still owns it (token match), in one
// atomic round trip — GET-then-DEL from two separate calls would leave a
// window where the key could be deleted by someone else in between.
const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

// Atomically: reject a submission for a question that isn't the one
// currently open (closed, or already moved on to another question) OR a
// duplicate, optionally update the leaderboard
// (read-modify-write on the submitter's score/aggregate time), buffer the
// submission, and check whether every registered participant has now
// answered — all in ONE round trip. This is what submitAnswer() used to
// do as 7 separate calls (HEXISTS, HGET, HSET, ZADD, HSET, ZCARD, HLEN)
// while holding the per-quiz lock.
//
// The open-question check (KEYS[4] must equal ARGV[8]) is what makes it
// safe for this to run WITHOUT the per-quiz lock at all:
// closeSubmissions() deletes that key as the very first thing
// finishQuestion() does, atomically, before it reads anything about who
// did/didn't submit. Redis processes commands one at a time, so whichever
// of "a late submission" or "the close" actually reaches Redis first
// determines the outcome deterministically — either this submission is
// recorded and finishQuestion will see it, or it's rejected here and
// finishQuestion never has to consider it. There's no window where both
// could happen, which is what used to require the lock to prevent
// finishQuestion's non-submitter credit from double-counting a
// submission that was still in flight.
//
// Comparing against the question id (rather than a plain closed flag)
// matters because the caller validated its questionId against a state
// snapshot it loaded earlier, without any lock. If that caller stalls long
// enough for the quiz to close this question AND open the next one, a
// plain flag would already be cleared again and the stale answer would be
// recorded into the next question's submissions. With the id check it's
// rejected as too late instead.
//
// mode "score": updates the leaderboard — the normal case, every question
// except the last. mode "buffer": only stores the submission, no
// leaderboard write — the last question, where scoring is deferred to
// scoreQuestion() so the top-10 finishing bonus can be applied
// first (unchanged from before this change).
//
// Returns -2 (ARGV[8] isn't the open question — nothing written), -1 (ARGV[1]
// already had a submission — nothing written), 0 (written, not everyone
// has answered yet), or 1 (written, and this was the submission that
// completed the set for every registered participant).
const SUBMIT_SCRIPT = `
if redis.call("GET", KEYS[4]) ~= ARGV[8] then
  return -2
end

if redis.call("HEXISTS", KEYS[3], ARGV[1]) == 1 then
  return -1
end

if ARGV[2] == "score" then
  local raw = redis.call("HGET", KEYS[1], ARGV[1])
  local entry
  if raw then
    entry = cjson.decode(raw)
  else
    entry = { score = 0, aggregateTimeMs = 0, joinedAt = ARGV[6], fullName = "", profileImage = cjson.null }
  end

  entry.score = entry.score + tonumber(ARGV[3])
  entry.aggregateTimeMs = entry.aggregateTimeMs + tonumber(ARGV[4])

  redis.call("HSET", KEYS[1], ARGV[1], cjson.encode(entry))
  redis.call("ZADD", KEYS[2], entry.score * tonumber(ARGV[7]) - entry.aggregateTimeMs, ARGV[1])
end

redis.call("HSET", KEYS[3], ARGV[1], ARGV[5])

local total = redis.call("ZCARD", KEYS[2])
local submitted = redis.call("HLEN", KEYS[3])

if total > 0 and submitted >= total then
  return 1
else
  return 0
end
`;

// Atomically: mark a user connected (idempotent) and, if this is their
// first join, create their leaderboard entry — then return the fresh
// connected count, all in ONE round trip. Replaces what joinQuiz used to
// do as up to 4 separate calls (SADD, HEXISTS, a REDUNDANT second HEXISTS
// inside the old registerParticipant, HSET, ZADD) plus a further
// redundant SCARD from getRuntimeState() right after.
const JOIN_SCRIPT = `
if redis.call("SADD", KEYS[1], ARGV[1]) == 1 then
  redis.call("ZADD", KEYS[4], redis.call("INCR", KEYS[5]), ARGV[1])
end

if redis.call("HEXISTS", KEYS[2], ARGV[1]) == 0 then
  local entry = {
    score = 0,
    aggregateTimeMs = 0,
    joinedAt = ARGV[4],
    fullName = ARGV[2],
    profileImage = (ARGV[3] ~= "" and ARGV[3] or cjson.null),
  }
  redis.call("HSET", KEYS[2], ARGV[1], cjson.encode(entry))
  redis.call("ZADD", KEYS[3], 0, ARGV[1])
end

return redis.call("SCARD", KEYS[1])
`;

const COMPOSITE_MULTIPLIER = 1e13; // aggregateTimeMs is always << this

function keys(quizId) {
  return {
    state: `quiz:${quizId}:state`,
    results: `quiz:${quizId}:results`,
    screen: `quiz:${quizId}:screen`,
    viewerAccess: `quiz:${quizId}:viewer-access`,
    link: `quiz:${quizId}:viewer-link`,
    leaderboard: `quiz:${quizId}:leaderboard`,
    leaderboardMeta: `quiz:${quizId}:leaderboard:meta`,
    submissions: `quiz:${quizId}:submissions`,
    submissionsOpen: `quiz:${quizId}:submissions:open`,
    scoredQuestion: `quiz:${quizId}:scored-question`,
    connected: `quiz:${quizId}:connected`,
    arrivals: `quiz:${quizId}:arrivals`,
    arrivalSequence: `quiz:${quizId}:arrival-sequence`,
  };
}

// ---- Core state (phase/timing/current question/results) ----

const STANDINGS_CACHE_MS = 15 * 60 * 1000;

const PLAYER_RESULTS_MS = 60 * 60 * 1000;
const deadlines = "quiz:phase-deadlines";

// A paused worker may wake up after its lease was reassigned. Check ownership
// in the same Redis command as each destructive phase write.
const checkLease = `
if ARGV[1] ~= "" and redis.call("GET", KEYS[1]) ~= ARGV[1] then
  return redis.error_reply("Runtime lock lost")
end
`;

async function overdueQuizzes() {
  return redis.zrangebyscore(deadlines, "-inf", Date.now() - 1500, "LIMIT", 0, 100);
}

function cacheStandings(client, quizId, standings, completedAt) {
  const expiresAt = completedAt.getTime() + STANDINGS_CACHE_MS;
  return client.set(keys(quizId).screen, JSON.stringify(standings), "PXAT", expiresAt);
}

// Store the recovery deadline and open the answer window in the same
// commit as the phase. A crash before BullMQ.add can then be recovered.
async function saveState(quizId, state, token = "") {
  const k = keys(quizId);
  const version = (state.version || 0) + 1;
  const next = { ...state, version };
  const opening = state.nextAction === "finishQuestion";
  const expiresAt = state.phase === "RESULTS"
    ? new Date(state.phaseEndsAt).getTime() + STANDINGS_CACHE_MS : 0;
  const final = expiresAt
    ? viewerSnapshot({ ...next, phase: "COMPLETED", phaseEndsAt: null }) : null;
  await redis.eval(checkLease + `
    if ARGV[2] == "1" then
      if redis.call("EXISTS", KEYS[2]) == 1 then return redis.error_reply("Runtime already initialized") end
    elseif redis.call("EXISTS", KEYS[2]) == 0 then
      return redis.error_reply("Runtime removed")
    end
    redis.call("SET", KEYS[2], ARGV[3])
    if ARGV[4] ~= "" then redis.call("ZADD", KEYS[3], ARGV[4], ARGV[5]) end
    if ARGV[6] ~= "" then
      redis.call("DEL", KEYS[4])
      redis.call("SET", KEYS[5], ARGV[6], "PXAT", ARGV[4])
    end
    if ARGV[7] ~= "0" then
      redis.call("SET", KEYS[6], ARGV[8], "PXAT", ARGV[7])
    end
  `, 6, `quiz:${quizId}:lock`, k.state, deadlines, k.submissions, k.submissionsOpen,
  k.screen, token, version, JSON.stringify(next), state.nextDeadline ?? "",
  quizId, opening ? state.currentQuestion.id : "", expiresAt,
  final ? JSON.stringify(final) : "");
  state.version = version;
}

async function loadState(quizId) {
  const raw = await redis.get(keys(quizId).state);
  return raw ? JSON.parse(raw) : null;
}

async function stateExists(quizId) {
  const exists = await redis.exists(keys(quizId).state);
  return exists === 1;
}

// Remove every key associated with a quiz's runtime (state, leaderboard,
// submissions, connected users). Called when moving a quiz back to DRAFT,
// deleting it, or when a runtime completes.
async function deleteAll(quizId, completedState = null, token = "") {
  const { screen, link, results, ...runtimeKeys } = keys(quizId);
  const completedAt = completedState?.completedAt.getTime();
  const expiresAt = completedState ? completedAt + STANDINGS_CACHE_MS : 0;
  await redis.eval(checkLease + `
    if ARGV[3] ~= "0" then
      redis.call("SET", KEYS[3], ARGV[4], "PXAT", ARGV[3])
      redis.call("DEL", KEYS[4])
      redis.call("SET", KEYS[5], ARGV[5], "PXAT", ARGV[6])
    else
      redis.call("DEL", KEYS[3], KEYS[4], KEYS[5])
    end
    redis.call("ZREM", KEYS[2], ARGV[2])
    redis.call("DEL", unpack(KEYS, 6))
  `, 5 + Object.keys(runtimeKeys).length, `quiz:${quizId}:lock`, deadlines,
  screen, link, results, ...Object.values(runtimeKeys), token, quizId, expiresAt,
  completedState ? JSON.stringify(viewerSnapshot(completedState)) : "",
  completedState ? JSON.stringify({
    version: completedState.version,
    standings: completedState.standings,
    finalResults: completedState.finalResults,
  }) : "", completedState ? completedAt + PLAYER_RESULTS_MS : 0);
}

// Reward retries may finish after the live state is removed. Keep a small
// overlay for reconnects, without rewriting a potentially newer phase.
async function saveDeferredRewards(quizId, scores, payout) {
  const key = `quiz:${quizId}:deferred-rewards`;
  const rewards = new Map(payout?.rewards?.map(row => [row.userId, row]));
  const entries = {};
  for (const { userId } of scores) {
    const reward = rewards.get(userId);
    entries[userId] = JSON.stringify({
      rewardsPending: false,
      coinsEarned: reward?.totalCoins ?? 0,
      coinBonus: reward?.bonus ?? 0,
      coinBalance: payout?.balances?.get(userId) ?? null,
    });
  }
  if (scores.length) {
    await redis.multi().hset(key, entries).pexpire(key, PLAYER_RESULTS_MS).exec();
  }
}

async function resolveRewards(quizId, userId, result) {
  if (!result.rewardsPending) return result;
  const payout = await redis.hget(`quiz:${quizId}:deferred-rewards`, userId);
  return payout ? { ...result, ...JSON.parse(payout) } : result;
}

async function completedResults(quizId, userId) {
  const raw = await redis.get(keys(quizId).results);
  if (!raw) return null;
  const { version, standings, finalResults } = JSON.parse(raw);
  if (!finalResults?.[userId]) return null;
  return { version, standings, result: await resolveRewards(quizId, userId, finalResults[userId]) };
}

// ---- Leaderboard ----

// See JOIN_SCRIPT above for exactly what this does atomically. Returns
// the connected count right after this join, so callers (joinQuiz) don't
// need a separate connectedCount() round trip immediately after.
async function joinParticipant(quizId, userId, { fullName, profileImage }) {
  const k = keys(quizId);

  return redis.eval(
    JOIN_SCRIPT,
    5,
    k.connected,
    k.leaderboardMeta,
    k.leaderboard,
    k.arrivals,
    k.arrivalSequence,
    userId,
    fullName,
    profileImage ?? "",
    new Date().toISOString(),
  );
}

// Return every leaderboard entry, ranked by:
//   1. score, descending
//   2. aggregateTimeMs, ascending
//   3. joinedAt, ascending
// The ZSET's composite score gets us close in O(log n), but exact
// tie-breaking needs aggregateTimeMs/joinedAt from the meta hash, so for
// correctness we pull all entries and do the final sort in JS. Fine for
// realistic per-quiz participant counts; if a single quiz's participant
// count ever gets huge, this is the place to optimize.
async function getLeaderboard(quizId) {
  const k = keys(quizId);
  const userIds = await redis.zrevrange(k.leaderboard, 0, -1);

  if (userIds.length === 0) return [];

  const metas = await redis.hmget(k.leaderboardMeta, ...userIds);

  return userIds
    .map((userId, i) => {
      const entry = JSON.parse(metas[i]);
      return {
        userId,
        fullName: entry.fullName,
        profileImage: entry.profileImage,
        totalScore: entry.score,
        aggregateTimeMs: entry.aggregateTimeMs,
        joinedAt: new Date(entry.joinedAt),
      };
    })
    .sort((a, b) => {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      if (a.aggregateTimeMs !== b.aggregateTimeMs)
        return a.aggregateTimeMs - b.aggregateTimeMs;
      return a.joinedAt.getTime() - b.joinedAt.getTime();
    })
    .map((entry, index) => ({ rank: index + 1, ...entry }));
}

// ---- Submissions (current question only) ----

async function getSubmission(quizId, userId) {
  const raw = await redis.hget(keys(quizId).submissions, userId);
  return raw ? JSON.parse(raw) : null;
}

async function getAllSubmissions(quizId) {
  const raw = await redis.hgetall(keys(quizId).submissions);
  return Object.entries(raw).map(([userId, value]) => [
    userId,
    JSON.parse(value),
  ]);
}

async function submissionsCount(quizId) {
  return redis.hlen(keys(quizId).submissions);
}

async function closeSubmissions(quizId, token = "") {
  await redis.eval(checkLease + 'return redis.call("DEL", KEYS[2])', 2,
    `quiz:${quizId}:lock`, keys(quizId).submissionsOpen, token);
}

// Apply missing time, buffered final scores and finishing bonuses together.
// A retry after a lost Redis response sees the marker and does no work.
async function scoreQuestion(quizId, questionId, duration, last, token = "") {
  const k = keys(quizId);
  await redis.eval(checkLease + `
    if redis.call("GET", KEYS[2]) == ARGV[2] then return end
    local duration = tonumber(ARGV[3])
    local last = ARGV[4] == "1"
    local ranked = {}
    for _, id in ipairs(redis.call("ZREVRANGE", KEYS[3], 0, -1)) do
      local raw = redis.call("HGET", KEYS[5], id)
      if last or not raw then
        local entry = cjson.decode(redis.call("HGET", KEYS[4], id))
        local answer = raw and cjson.decode(raw)
        entry.score = entry.score + (answer and answer.score or 0)
        entry.aggregateTimeMs = entry.aggregateTimeMs +
          (answer and answer.correct and answer.elapsedMs or duration)
        table.insert(ranked, {id=id, entry=entry, answer=answer})
      end
    end
    if last then
      table.sort(ranked, function(a, b)
        local x, y = a.entry, b.entry
        if x.score ~= y.score then return x.score > y.score end
        if x.aggregateTimeMs ~= y.aggregateTimeMs then return x.aggregateTimeMs < y.aggregateTimeMs end
        if x.joinedAt ~= y.joinedAt then return x.joinedAt < y.joinedAt end
        return a.id > b.id
      end)
    end
    for rank, row in ipairs(ranked) do
      local entry = row.entry
      if last and rank <= 10 and row.answer then
        entry.score = entry.score + 11 - rank
        row.answer.score = row.answer.score + 11 - rank
        redis.call("HSET", KEYS[5], row.id, cjson.encode(row.answer))
      end
      redis.call("HSET", KEYS[4], row.id, cjson.encode(entry))
      redis.call("ZADD", KEYS[3], entry.score * tonumber(ARGV[5]) - entry.aggregateTimeMs, row.id)
    end
    redis.call("SET", KEYS[2], ARGV[2])
  `, 5, `quiz:${quizId}:lock`, k.scoredQuestion, k.leaderboard, k.leaderboardMeta,
  k.submissions, token, questionId, duration, last ? 1 : 0, COMPOSITE_MULTIPLIER);
}

async function recordSubmission(
  quizId,
  userId,
  { questionId, mode, scoreDelta = 0, aggregateTimeDeltaMs = 0, submissionJson },
) {
  const k = keys(quizId);

  const result = await redis.eval(
    SUBMIT_SCRIPT,
    4,
    k.leaderboardMeta,
    k.leaderboard,
    k.submissions,
    k.submissionsOpen,
    userId,
    mode,
    scoreDelta,
    aggregateTimeDeltaMs,
    submissionJson,
    new Date().toISOString(),
    COMPOSITE_MULTIPLIER,
    questionId,
  );

  if (result === -2) {
    return { tooLate: true, duplicate: false, everyoneAnswered: false };
  }

  if (result === -1) {
    return { tooLate: false, duplicate: true, everyoneAnswered: false };
  }

  return { tooLate: false, duplicate: false, everyoneAnswered: result === 1 };
}

// ---- Connected users (lobby presence) ----
// Note: there's no addConnected() — that's now folded into
// joinParticipant()/JOIN_SCRIPT above, atomically with registration.

async function removeConnected(quizId, userId) {
  const k = keys(quizId);
  await redis.multi().srem(k.connected, userId).zrem(k.arrivals, userId).exec();
}

// Bound each lobby read even during a burst of hundreds of joins.
async function lobbyPlayers(quizId) {
  const k = keys(quizId);
  const ids = await redis.zrevrange(k.arrivals, 0, 11);
  if (!ids.length) return [];
  const entries = await redis.hmget(k.leaderboardMeta, ...ids);
  return entries.flatMap((raw, i) => raw
    ? [{ userId: ids[i], fullName: JSON.parse(raw).fullName }]
    : []);
}

async function connectedCount(quizId) {
  return redis.scard(keys(quizId).connected);
}

// ---- Simple distributed lock (used to serialize concurrent mutations
// on the same quiz across instances, e.g. two submitAnswer calls racing
// on different app instances) ----

async function withLock(
  quizId,
  fn,
  // retries*retryDelayMs ~= 6s give-up budget. The original defaults here
  // (20 * 50ms = ~1s) gave up almost immediately under any real concurrent
  // burst: 6s is long enough that a genuine burst of a few thousand
  // concurrent submissions to one quiz mostly clears instead of erroring
  // out, without leaving a caller waiting indefinitely.
  { ttlMs = 4000, retries = 60, retryDelayMs = 100 } = {},
) {
  const lockKey = `quiz:${quizId}:lock`;
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;

  let acquired = false;
  for (let i = 0; i < retries; i++) {
    const result = await lockRedis.set(lockKey, token, "PX", ttlMs, "NX");
    if (result === "OK") {
      acquired = true;
      break;
    }
    // Jittered delay (0.5x-1.5x of retryDelayMs), not a fixed interval —
    // with a fixed delay, every one of N waiters retries on the exact same
    // tick, which just recreates the same thundering-herd burst every
    // retryDelayMs instead of spreading attempts out. The jitter keeps the
    // *average* wait (and so the overall ~retries*retryDelayMs give-up
    // budget) about the same as before; it only breaks the lockstep.
    const jitteredDelay = retryDelayMs * (0.5 + Math.random());
    await new Promise((r) => setTimeout(r, jitteredDelay));
  }

  if (!acquired) {
    throw new Error("Could not acquire runtime lock, please retry.");
  }

  const renewal = setInterval(async () => {
    try {
      await lockRedis.eval(checkLease + 'return redis.call("PEXPIRE", KEYS[1], ARGV[2])',
        1, lockKey, token, ttlMs);
    } catch (error) {
      console.error("[quiz-runtime] lock renewal failed", quizId, error.message);
    }
  }, Math.max(1, Math.floor(ttlMs / 3)));
  try {
    return await fn(token);
  } finally {
    clearInterval(renewal);
    await lockRedis.eval(RELEASE_SCRIPT, 1, lockKey, token);
  }
}

module.exports = {
  STANDINGS_CACHE_MS,
  cacheStandings,
  keys,
  saveState,
  loadState,
  stateExists,
  deleteAll,

  joinParticipant,
  getLeaderboard,

  getSubmission,
  getAllSubmissions,
  submissionsCount,
  overdueQuizzes,
  completedResults,
  saveDeferredRewards,
  resolveRewards,
  closeSubmissions,
  scoreQuestion,
  recordSubmission,

  removeConnected,
  connectedCount,
  lobbyPlayers,

  withLock,
};
