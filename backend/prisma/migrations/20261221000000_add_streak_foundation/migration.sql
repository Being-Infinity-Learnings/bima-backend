BEGIN;

-- Default public quizzes to streak-enabled and existing restricted quizzes to disabled.
ALTER TABLE "Quiz" ADD COLUMN "streakEnabled" BOOLEAN NOT NULL DEFAULT true;
UPDATE "Quiz" SET "streakEnabled" = false WHERE "visibility" = 'RESTRICTED';

-- A user can receive at most one credit per IST calendar day.
CREATE TABLE "StreakDay" (
    "userId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "sourceQuizId" TEXT,
    "creditedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StreakDay_pkey" PRIMARY KEY ("userId", "day")
);

CREATE INDEX "StreakDay_sourceQuizId_idx" ON "StreakDay"("sourceQuizId");

ALTER TABLE "StreakDay" ADD CONSTRAINT "StreakDay_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StreakDay" ADD CONSTRAINT "StreakDay_sourceQuizId_fkey"
    FOREIGN KEY ("sourceQuizId") REFERENCES "Quiz"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Reward amounts can be configured when milestone rewards are implemented.
CREATE TABLE "StreakMilestone" (
    "days" INTEGER NOT NULL,
    "coinReward" INTEGER NOT NULL,

    CONSTRAINT "StreakMilestone_pkey" PRIMARY KEY ("days"),
    CONSTRAINT "StreakMilestone_days_positive" CHECK ("days" > 0),
    CONSTRAINT "StreakMilestone_coinReward_positive" CHECK ("coinReward" > 0)
);

-- The existing CoinTransaction uniqueness constraint can deduplicate awards
-- using the milestone day threshold as the referenceId for each user.
ALTER TYPE "CoinTransactionType" ADD VALUE 'STREAK_REWARD';
ALTER TYPE "CoinReferenceType" ADD VALUE 'STREAK_MILESTONE';

COMMIT;
