const { randomBytes, timingSafeEqual } = require("node:crypto");
const router = require("express").Router({ mergeParams: true });
const auth = require("../../middleware/auth.middleware");
const allowRoles = require("../../middleware/role.middleware");
const prisma = require("../../config/prisma");
const redis = require("../../config/redis");
const { viewerPlayer, viewerSnapshot, viewerScores, voteSummary, isScoredRound } = require("../runtime/viewer.snapshot");
const { FINAL_VIEW_MS, keys, lobbyPlayers, getLeaderboard } = require("../runtime/runtime.store");

function unavailable(res) {
  return res.status(404).json({ message: "This viewer link is no longer available." });
}

router.use((req, res, next) => {
  res.locals.receivedAt = Date.now();
  res.set("Cache-Control", "no-store");
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return unavailable(res);
  next();
});

async function scheduledQuiz(id) {
  return prisma.quiz.findFirst({
    where: { id, status: { in: ["SCHEDULED", "LIVE"] } },
    select: { title: true, scheduledStartTime: true },
  });
}

// A round closed by an older worker can lack the viewer fields. Recover
// from that question's saved answers and scores, never another round's
// live submissions. Only enrich this request, never write back stale state.
async function recoverRound(state) {
  const question = state.currentQuestion;
  if (!question || !isScoredRound(state)) return;
  const sameRound = state.viewerQuestionId === question.id;
  const scores = viewerScores(state);
  const complete = sameRound && Array.isArray(state.viewerBoard) &&
    (!scores || state.viewerBoard.length === Object.keys(scores).length) &&
    state.viewerBoard.every(row => scores ? scores[row.userId] :
      Number.isFinite(row.totalScore) && Number.isInteger(row.rank));
  if (!complete) {
    const rows = await getLeaderboard(state.quiz.id);
    state.viewerBoard = rows
      .filter(row => !scores || scores[row.userId])
      .map(row => ({
        ...row,
        previousRank: state.previousRanks?.[row.userId] ?? null,
      }));
  }
  if (!sameRound || !Number.isInteger(state.viewerResponses) ||
      question.options.some(({ id }) => !Number.isInteger(state.viewerCounts?.[id]))) {
    const answers = await prisma.quizSubmission.findMany({
      where: { quizId: state.quiz.id, questionId: question.id },
      select: { userId: true, selectedOptionIds: true },
    });
    Object.assign(state, voteSummary(question, new Map(answers.map(a => [a.userId, a]))));
  }
}

// A worker may have cleaned up the runtime without retaining its final slide.
// Use persisted, bonus-inclusive answers only within the original viewing window.
async function recoverFinal(id) {
  const quiz = await prisma.quiz.findFirst({
    where: { id, status: "COMPLETED", completedAt: { gt: new Date(Date.now() - FINAL_VIEW_MS) } },
    select: { title: true, completedAt: true, defaultTimer: true },
  });
  if (!quiz?.completedAt) return null;
  const expiresAt = quiz.completedAt.getTime() + FINAL_VIEW_MS;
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
  if (expiresAt <= Date.now()) return null;
  const slide = {
    phase: "COMPLETED", title: quiz.title, endsAt: null, expiresAt,
    leaderboard, totalParticipants: leaderboard.length,
  };
  await redis.set(keys(id).screen, JSON.stringify(slide), "PXAT", expiresAt, "NX");
  return slide;
}

async function screen(req, res, publicAccess) {
  const id = req.params.id;
  const k = keys(id);
  if (publicAccess) {
    const token = await redis.get(k.link);
    const provided = req.get("X-Viewer-Token") || "";
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(provided) ||
        !timingSafeEqual(Buffer.from(token), Buffer.from(provided))) {
      return unavailable(res);
    }
  }

  // Read the live runtime and retained final slide in one round trip so
  // completion cannot leave a gap. Never serve a cached in-progress slide.
  const [runtime, retained] = await redis.mget(k.state, k.screen);
  const final = !runtime && retained ? JSON.parse(retained) : null;
  let slide;
  if (runtime) {
    const state = JSON.parse(runtime);
    await recoverRound(state);
    slide = viewerSnapshot(state);
    // Older workers can publish player results without archiving the viewer.
    // Preserve the complete roster before their live keys disappear.
    if (state.phase === "RESULTS" && !retained && state.phaseEndsAt && slide.leaderboard) {
      const expiresAt = Date.parse(state.phaseEndsAt) + FINAL_VIEW_MS;
      const archive = viewerSnapshot({ ...state, phase: "COMPLETED", phaseEndsAt: null });
      await redis.set(k.screen, JSON.stringify({ ...archive, expiresAt }), "PXAT", expiresAt, "NX");
    }
    if (slide.phase === "LOBBY") {
      const [connected, players] = await Promise.all([redis.scard(k.connected), lobbyPlayers(id)]);
      slide.connected = connected;
      slide.players = players.map(player => viewerPlayer(id, player));
    }
  } else if (final?.phase === "COMPLETED") {
    if (final.expiresAt && final.expiresAt <= Date.now()) return unavailable(res);
    slide = final;
  } else {
    const quiz = await scheduledQuiz(id);
    slide = quiz
      ? { title: quiz.title, phase: "WAITING", endsAt: quiz.scheduledStartTime }
      : await recoverFinal(id);
    if (!slide) return unavailable(res);
  }
  res.json({ data: { ...slide, receivedAt: res.locals.receivedAt, serverTime: Date.now() } });
}

router.get("/public", (req, res) => screen(req, res, true));
router.use(auth, allowRoles("ADMIN"));
router.get("/", (req, res) => screen(req, res, false));
router.get("/link", async (req, res) => {
  res.json({ data: { token: await redis.get(keys(req.params.id).link) } });
});
router.post("/link", async (req, res) => {
  const id = req.params.id;
  const quiz = await scheduledQuiz(id);
  if (!quiz) return unavailable(res);
  const token = randomBytes(32).toString("base64url");
  const start = Math.max(Date.now(), quiz.scheduledStartTime.getTime());
  await redis.set(keys(id).link, token, "PXAT", start + 86400000);
  res.json({ data: { token } });
});
router.delete("/link", async (req, res) => {
  await redis.del(keys(req.params.id).link);
  res.json({ data: { token: null } });
});

module.exports = router;
