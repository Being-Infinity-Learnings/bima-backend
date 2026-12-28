CREATE TABLE "QuizViewerResult" (
    "quizId" TEXT NOT NULL REFERENCES "QuizViewer"("quizId") ON DELETE CASCADE ON UPDATE CASCADE,
    "avatar" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "totalScore" INTEGER NOT NULL,
    "totalParticipants" INTEGER NOT NULL,
    PRIMARY KEY ("quizId", "avatar")
);

-- Populate snapshots saved before the index existed. Older quizzes without
-- snapshots are reconstructed on demand from submissions.
INSERT INTO "QuizViewerResult"
SELECT v."quizId", r.avatar, r.rank, r."totalScore", (v.standings->>'totalParticipants')::int
FROM "QuizViewer" v
CROSS JOIN LATERAL jsonb_to_recordset(v.standings->'leaderboard')
  AS r(avatar text, rank int, "totalScore" int)
ON CONFLICT DO NOTHING;
