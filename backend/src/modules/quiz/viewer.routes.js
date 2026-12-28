const { randomBytes, timingSafeEqual } = require("node:crypto");
const router = require("express").Router({ mergeParams: true });
const auth = require("../../middleware/auth.middleware");
const allowRoles = require("../../middleware/role.middleware");
const prisma = require("../../config/prisma");
const redis = require("../../config/redis");
const { hasViewerRoster, viewerPlayer, viewerSnapshot, viewerScores, voteSummary, isScoredRound } = require("../runtime/viewer.snapshot");
const { keys, lobbyPlayers, getLeaderboard } = require("../runtime/runtime.store");
const { screenQuiz, loadQuiz, completedSlide, setLink, parseStandings } = require("./viewer.service");

function unavailable(res) {
  return res.status(404).json({ message: "This viewer link is no longer available." });
}

router.use((req, res, next) => {
  res.locals.receivedAt = Date.now();
  res.set("Cache-Control", "no-store");
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return unavailable(res);
  next();
});

// A round closed by an older worker can lack the viewer fields. Recover
// from that question's saved answers and scores, never another round's
// live submissions. Only enrich this request, never write back stale state.
async function recoverRound(state) {
  const question = state.currentQuestion;
  if (!question || !isScoredRound(state)) return;
  const sameRound = state.viewerQuestionId === question.id;
  const scores = viewerScores(state);
  if (!sameRound || !hasViewerRoster(state.viewerBoard, scores)) {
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

function sendSlide(res, slide, publicAccess) {
  if (publicAccess && slide.coinRewardsEnabled) {
    slide = {
      ...slide, coinRewardsEnabled: false,
      leaderboard: slide.leaderboard?.map(({ coinsEarned, ...row }) => row),
    };
  }
  res.json({ data: { ...slide, receivedAt: res.locals.receivedAt, serverTime: Date.now() } });
}

async function screen(req, res, publicAccess) {
  const id = req.params.id;
  const provided = req.get("X-Viewer-Token") || "";
  if (publicAccess && !/^[A-Za-z0-9_-]{43}$/.test(provided)) return unavailable(res);
  const quiz = await screenQuiz(id);
  if (!quiz) return unavailable(res);
  if (publicAccess) {
    const token = quiz.viewer?.token;
    if (!token || !timingSafeEqual(Buffer.from(token), Buffer.from(provided))) return unavailable(res);
  }
  if (req.method === "HEAD") return res.sendStatus(204);
  if (quiz.status === "COMPLETED") return sendSlide(res, await completedSlide(quiz), publicAccess);

  const k = keys(id);
  // Read the live runtime and retained final slide in one round trip so
  // completion cannot leave a gap. Never serve a cached in-progress slide.
  const [runtime, retained] = await redis.mget(k.state, k.screen);
  const final = !runtime && parseStandings(retained);
  let slide;
  if (runtime) {
    const state = JSON.parse(runtime);
    await recoverRound(state);
    slide = viewerSnapshot(state);
    if (slide.phase === "LOBBY") {
      const [connected, players] = await Promise.all([redis.scard(k.connected), lobbyPlayers(id)]);
      slide.connected = connected;
      slide.players = players.map(player => viewerPlayer(id, player));
    }
  } else if (final) {
    slide = final;
  } else {
    // The worker may have committed completion between the DB and Redis reads.
    const latest = quiz.status === "LIVE" ? await loadQuiz(id) : quiz;
    if (!latest) return unavailable(res);
    slide = latest.status === "COMPLETED"
      ? await completedSlide(latest)
      : { title: latest.title, phase: "WAITING", endsAt: latest.scheduledStartTime };
  }
  sendSlide(res, slide, publicAccess);
}

router.get("/public", (req, res) => screen(req, res, true));
router.use(auth, allowRoles("ADMIN"));
router.get("/", (req, res) => screen(req, res, false));
router.get("/link", async (req, res) => {
  const quiz = await loadQuiz(req.params.id);
  if (!quiz) return unavailable(res);
  res.json({ data: { token: quiz.viewer?.token ?? null } });
});
router.post("/link", async (req, res) => {
  const token = randomBytes(32).toString("base64url");
  if (!await setLink(req.params.id, token)) return unavailable(res);
  res.json({ data: { token } });
});
router.delete("/link", async (req, res) => {
  if (!await setLink(req.params.id, null)) return unavailable(res);
  res.json({ data: { token: null } });
});

module.exports = router;
