BEGIN;

CREATE TABLE "UserStreak" (
    "userId" TEXT NOT NULL,
    "currentStreak" INTEGER NOT NULL DEFAULT 0,
    "longestStreak" INTEGER NOT NULL DEFAULT 0,
    "lastParticipationDate" DATE,

    CONSTRAINT "UserStreak_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "UserStreak_valid_counts" CHECK (
        "currentStreak" >= 0 AND "longestStreak" >= "currentStreak"
    ),
    CONSTRAINT "UserStreak_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Initialize summaries for any daily credits already stored by the foundation.
-- Subtracting the row number from each date groups consecutive calendar days.
WITH participation AS (
    SELECT "userId", "day",
           "day" - (ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY "day"))::integer AS run_group
    FROM "StreakDay"
), runs AS (
    SELECT "userId", COUNT(*)::integer AS streak_length, MAX("day") AS last_day
    FROM participation
    GROUP BY "userId", run_group
)
INSERT INTO "UserStreak" ("userId", "currentStreak", "longestStreak", "lastParticipationDate")
SELECT DISTINCT ON ("userId")
    "userId", streak_length, MAX(streak_length) OVER (PARTITION BY "userId"), last_day
FROM runs
ORDER BY "userId", last_day DESC;

COMMIT;
