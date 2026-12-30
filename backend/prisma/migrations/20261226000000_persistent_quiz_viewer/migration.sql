CREATE TABLE "QuizViewer" (
    "quizId" TEXT NOT NULL,
    "token" TEXT,
    "standings" JSONB,
    CONSTRAINT "QuizViewer_pkey" PRIMARY KEY ("quizId"),
    CONSTRAINT "QuizViewer_quizId_fkey" FOREIGN KEY ("quizId")
        REFERENCES "Quiz"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
