-- AlterTable
ALTER TABLE "Quiz" ADD COLUMN "reminderNotificationEnabled" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN "quizId" TEXT;

-- CreateIndex
CREATE INDEX "Notification_quizId_idx" ON "Notification"("quizId");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_quizId_fkey" FOREIGN KEY ("quizId") REFERENCES "Quiz"("id") ON DELETE CASCADE ON UPDATE CASCADE;
