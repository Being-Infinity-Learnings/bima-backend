const prisma = require("../../config/prisma");
const redis = require("../../config/redis");
const { keys, STANDINGS_CACHE_MS, cacheStandings } = require("../runtime/runtime.store");
const { randomUUID } = require("node:crypto");
const { viewerPlayer, historyResults } = require("../runtime/viewer.snapshot");

const visible = { in: ["SCHEDULED", "LIVE", "COMPLETED"] };

// A partial or damaged Redis slide must never replace the saved result.
function parseStandings(raw) {
  if (!raw) return null;
  let slide;
  try {
    slide = JSON.parse(raw);
  } catch {
    return null;
  }
  if (slide?.phase !== "COMPLETED" || !Array.isArray(slide.leaderboard) ||
      slide.totalParticipants !== slide.leaderboard.length ||
      !slide.leaderboard.every((row, i) =>
        row?.rank === i + 1 && Number.isFinite(row.totalScore) && typeof row.avatar === "string")) {
    return null;
  }
  delete slide.expiresAt;
  return slide;
}

// Import temporary slides only. A temporary Redis link must never become
// permanent without an admin explicitly creating a new link.
async function migrateLegacyViewers() {
  let cursor = "0";
  do {
    const [next, batch] = await redis.scan(cursor, "MATCH", "quiz:*:screen", "COUNT", 200);
    cursor = next;
    for (const key of batch) {
      const quiz = await loadQuiz(key.split(":")[1]);
      if (quiz?.status === "COMPLETED" && !quiz.viewer) await persistSlide(quiz);
    }
  } while (cursor !== "0");
}

// An unavailable optional cache must not hold up DB-backed history reads.
async function optionalCache(operation) {
  if (redis.status !== "ready") return null;
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 250); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Reserve the key before reading PostgreSQL. A concurrent revoke, rotation,
// unpublish or completion deletes it, invalidating even an in-flight fill.
async function screenQuiz(id) {
  const key = keys(id).viewerAccess;
  const cached = await optionalCache(async () => {
    const raw = await redis.get(key);
    return raw?.startsWith("{") ? JSON.parse(raw) : raw;
  });
  if (cached?.id === id) {
    if (cached.completedAt) cached.completedAt = new Date(cached.completedAt);
    return cached;
  }
  const nonce = randomUUID();
  const reserved = !cached && await optionalCache(() => redis.set(key, nonce, "EX", 3, "NX"));
  const quiz = await loadQuiz(id);
  if (reserved) {
    await optionalCache(() => redis.eval(`
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        if ARGV[2] == "" then return redis.call("DEL", KEYS[1]) end
        return redis.call("SET", KEYS[1], ARGV[2], "EX", 30)
      end
    `, 1, key, nonce, quiz ? JSON.stringify(quiz) : ""));
  }
  return quiz;
}

async function loadQuiz(id, participantId) {
  const quiz = await prisma.quiz.findFirst({
    where: {
      id, status: participantId ? "COMPLETED" : visible,
      ...(participantId && { submissions: { some: { userId: participantId } } }),
    },
    select: {
      id: true, title: true, status: true, scheduledStartTime: true, completedAt: true,
      // Authenticate each request without transferring the full standings on cache hits.
      defaultTimer: true, coinRewardsEnabled: true, viewer: { select: { token: true } },
    },
  });
  return quiz;
}

async function invalidateViewer(id) {
  await redis.del(keys(id).viewerAccess, keys(id).link);
}

async function setLink(id, token) {
  const quiz = await loadQuiz(id);
  if (!quiz) return false;
  await prisma.quizViewer.upsert({
    where: { quizId: id }, create: { quizId: id, token }, update: { token }, select: { quizId: true },
  });
  await invalidateViewer(id);
  return true;
}

async function readCachedStandings(id) {
  return parseStandings(await optionalCache(() => redis.get(keys(id).screen)));
}

// Old archives predate the coin column. Match actual quiz payments using
// the same per-quiz player key as the public rows, without exposing balances.
async function addQuizRewards(id, standings) {
  const payments = await prisma.coinTransaction.findMany({
    where: { type: "QUIZ_REWARD", referenceType: "QUIZ", referenceId: id },
    select: { userId: true, amount: true },
  });
  // A retry can finish after completion. Never archive an empty ledger as
  // zero awards while the payout is still pending. A completed zero-award
  // retry also writes the per-player recovery data.
  if (standings.rewardsPending && !payments.length &&
      !await optionalCache(() => redis.exists(`quiz:${id}:deferred-rewards`))) {
    return standings;
  }
  const amounts = new Map(payments.map(({ userId, amount }) => [
    viewerPlayer(id, { userId }).avatar, amount,
  ]));
  return {
    ...standings, coinRewardsEnabled: true,
    ...(standings.rewardsPending && { rewardsPending: false }),
    leaderboard: standings.leaderboard.map(row => ({
      ...row, coinsEarned: amounts.get(row.avatar) ?? 0,
    })),
  };
}

function needsRewards(quiz, standings) {
  return quiz.coinRewardsEnabled && (!standings.coinRewardsEnabled ||
    standings.leaderboard.some(row => !Number.isInteger(row.coinsEarned)));
}

async function completedSlide(quiz) {
  const { id, completedAt } = quiz;
  const inWindow = completedAt && completedAt.getTime() + STANDINGS_CACHE_MS > Date.now();
  const cached = inWindow ? await readCachedStandings(id) : null;
  if (cached && !needsRewards(quiz, cached)) return cached;

  const standings = await persistSlide(quiz, inWindow ? cached : undefined);
  if (inWindow) {
    await optionalCache(() => cacheStandings(redis, id, standings, completedAt));
  }
  return standings;
}

const pending = new Map();
function persistSlide(quiz, retained) {
  if (!pending.has(quiz.id)) {
    pending.set(quiz.id, loadOrRebuild(quiz, retained).finally(() => pending.delete(quiz.id)));
  }
  return pending.get(quiz.id);
}

async function loadOrRebuild(quiz, retained, retry = true) {
  const { id } = quiz;
  const saved = await prisma.quizViewer.findUnique({
    where: { quizId: id }, select: { standings: true },
  });
  let standings = saved?.standings;
  if (!standings) {
    if (retained === undefined) retained = await readCachedStandings(id);
    standings = retained ?? await reconstructStandings(quiz);
  }
  if (needsRewards(quiz, standings)) standings = await addQuizRewards(id, standings);
  if (standings !== saved?.standings) {
    const results = historyResults(standings);
    const write = {
      where: { quizId: id }, create: { quizId: id, standings, results },
      update: { standings, ...(!saved?.standings && { results }) },
      select: { quizId: true },
    };
    try {
      await prisma.quizViewer.upsert(write);
    } catch (error) {
      // Another worker may have created the viewer during this nested upsert.
      if (!retry || error.code !== "P2002") throw error;
      return loadOrRebuild(quiz, standings, false);
    }
  }
  return standings;
}

async function reconstructStandings(quiz) {
  const id = quiz.id;
  const answers = await prisma.quizSubmission.findMany({
    where: { quizId: id },
    select: {
      userId: true, score: true, correct: true, elapsedMs: true,
      user: { select: { fullName: true } },
      question: { select: { customTimer: true } },
    },
    orderBy: [{ submittedAt: "asc" }, { userId: "asc" }],
  });
  const players = new Map();
  for (const answer of answers) {
    const { userId, user, score, correct, elapsedMs, question } = answer;
    if (!players.has(userId)) {
      players.set(userId, { ...viewerPlayer(id, { userId, fullName: user.fullName }), totalScore: 0, savedMs: 0 });
    }
    const player = players.get(userId);
    player.totalScore += score;
    // Wrong and skipped answers both cost the full duration. Only correct
    // answers save time. Exact ties retain first submission order without join times.
    if (correct) player.savedMs += (question.customTimer || quiz.defaultTimer) * 1000 - elapsedMs;
  }
  const leaderboard = [...players.values()]
    .sort((a, b) => b.totalScore - a.totalScore || b.savedMs - a.savedMs)
    .map(({ fullName, avatar, totalScore }, i) => ({
      fullName, avatar, totalScore, rank: i + 1, previousRank: null,
    }));
  return {
    phase: "COMPLETED", title: quiz.title, endsAt: null,
    leaderboard, totalParticipants: leaderboard.length,
  };
}

// Use the same participation boundary as /quiz/my/history.
async function myLeaderboard(req, res) {
  if (!req.dbUser?.id) return res.sendStatus(403);
  const quiz = await loadQuiz(req.params.quizId, req.dbUser.id);
  if (!quiz || quiz.status !== "COMPLETED") return res.sendStatus(404);
  const { leaderboard, totalParticipants } = await completedSlide(quiz);
  res.set("Cache-Control", "private, no-store");
  res.json({ data: {
    quizId: quiz.id, title: quiz.title, completedAt: quiz.completedAt,
    coinRewardsEnabled: quiz.coinRewardsEnabled === true,
    totalParticipants, podium: leaderboard.slice(0, 3), leaderboard,
  } });
}

module.exports = { invalidateViewer, parseStandings, persistSlide, screenQuiz, loadQuiz, completedSlide, setLink, myLeaderboard, migrateLegacyViewers };
