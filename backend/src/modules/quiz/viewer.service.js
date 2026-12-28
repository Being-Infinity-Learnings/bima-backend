const prisma = require("../../config/prisma");
const redis = require("../../config/redis");
const { keys, STANDINGS_CACHE_MS, cacheStandings } = require("../runtime/runtime.store");
const { viewerPlayer } = require("../runtime/viewer.snapshot");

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

// Copy still-valid pre-migration links without overwriting a rotation or revocation.
async function importLegacy(quiz) {
  const k = keys(quiz.id);
  const [token, raw] = await redis.mget(k.link, k.screen);
  const standings = quiz.status === "COMPLETED" && parseStandings(raw);
  if (!token && !standings) return null;
  await prisma.quizViewer.createMany({
    data: [{ quizId: quiz.id, token, ...(standings && { standings }) }],
    skipDuplicates: true,
  });
  return prisma.quizViewer.findUnique({ where: { quizId: quiz.id } });
}

async function migrateLegacyViewers() {
  // SCAN is incremental. Avoid reading the entire quiz history at startup.
  for (const pattern of ["quiz:*:viewer-link", "quiz:*:screen"]) {
    let cursor = "0";
    do {
      const [next, batch] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 200);
      cursor = next;
      for (const key of batch) await loadQuiz(key.split(":")[1]);
    } while (cursor !== "0");
  }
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
  if (quiz && !quiz.viewer) quiz.viewer = await importLegacy(quiz);
  return quiz;
}

async function setLink(id, token) {
  const quiz = await loadQuiz(id);
  if (!quiz) return false;
  await prisma.quizViewer.upsert({
    where: { quizId: id }, create: { quizId: id, token }, update: { token },
  });
  return true;
}

async function readCachedStandings(id) {
  if (redis.status !== "ready") return null;
  return parseStandings(await redis.get(keys(id).screen).catch(() => null));
}

// Old archives predate the coin column. Match actual quiz payments using
// the same per-quiz player key as the public rows, without exposing balances.
async function addQuizRewards(id, standings) {
  const payments = await prisma.coinTransaction.findMany({
    where: { type: "QUIZ_REWARD", referenceType: "QUIZ", referenceId: id },
    select: { userId: true, amount: true },
  });
  const amounts = new Map(payments.map(({ userId, amount }) => [
    viewerPlayer(id, { userId }).avatar, amount,
  ]));
  return {
    ...standings, coinRewardsEnabled: true,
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

  const saved = await prisma.quizViewer.findUnique({
    where: { quizId: id }, select: { standings: true },
  });
  let standings = saved?.standings;
  if (!standings) {
    // Older quizzes may only have a legacy slide or bonus-inclusive submissions.
    const retained = inWindow ? cached : await readCachedStandings(id);
    standings = retained ?? await reconstructStandings(quiz);
  }
  if (needsRewards(quiz, standings)) standings = await addQuizRewards(id, standings);
  if (standings !== saved?.standings) {
    await prisma.quizViewer.upsert({
      where: { quizId: id }, create: { quizId: id, standings }, update: { standings },
    });
  }
  if (inWindow && redis.status === "ready") {
    // Restore evicted entries for the remaining time only.
    await cacheStandings(redis, id, standings, completedAt).catch(() => {});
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

module.exports = { parseStandings, reconstructStandings, loadQuiz, completedSlide, setLink, myLeaderboard, migrateLegacyViewers };
