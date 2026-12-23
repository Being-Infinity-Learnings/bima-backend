const express = require("express");
const authenticate = require("../../middleware/auth.middleware");
const controller = require("./streak.controller");

const router = express.Router();

/**
 * @swagger
 * /streak/me:
 *   get:
 *     summary: Get the current user's quiz participation streak
 *     description: >
 *       Returns the current and longest streak, daily credit status, awarded
 *       milestone history and progress toward the next configured milestone.
 *       Dates use the Asia/Kolkata calendar. Yesterday's streak remains active
 *       until the end of today. Streak processing runs after quiz completion.
 *     tags: [Streak]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User streak summary
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     currentStreak:
 *                       type: integer
 *                       example: 10
 *                     longestStreak:
 *                       type: integer
 *                       example: 10
 *                     completedToday:
 *                       type: boolean
 *                       example: true
 *                     lastParticipationDate:
 *                       type: string
 *                       format: date
 *                       nullable: true
 *                       example: "2026-12-23"
 *                     today:
 *                       type: string
 *                       format: date
 *                       example: "2026-12-23"
 *                     timeZone:
 *                       type: string
 *                       example: Asia/Kolkata
 *                     todayCredit:
 *                       type: object
 *                       nullable: true
 *                       description: The quiz that first credited today's streak. Null when today has no credit.
 *                       properties:
 *                         sourceQuizId:
 *                           type: string
 *                           format: uuid
 *                           nullable: true
 *                         creditedAt:
 *                           type: string
 *                           format: date-time
 *                     achievedMilestones:
 *                       type: array
 *                       description: Previously awarded milestone rewards, including configurations that have since changed.
 *                       items:
 *                         type: object
 *                         properties:
 *                           days:
 *                             type: integer
 *                             example: 10
 *                           coinsAwarded:
 *                             type: integer
 *                             example: 50
 *                           achievedAt:
 *                             type: string
 *                             format: date-time
 *                     nextMilestone:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         days:
 *                           type: integer
 *                           example: 50
 *                         coinReward:
 *                           type: integer
 *                           example: 250
 *                         progressDays:
 *                           type: integer
 *                           example: 10
 *                         remainingDays:
 *                           type: integer
 *                           example: 40
 *       401:
 *         description: Missing or invalid Firebase ID token
 *       403:
 *         description: Account blocked
 *       404:
 *         description: User profile not found
 *       500:
 *         description: Unexpected server error
 */
router.get("/me", authenticate, controller.getMyStreak);

/**
 * @swagger
 * /streak/me/calendar:
 *   get:
 *     summary: Get the current user's monthly streak participation dates
 *     description: Dates are returned in ascending order using the IST calendar.
 *     tags: [Streak]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: month
 *         description: Calendar month in YYYY-MM format. Defaults to the current IST month.
 *         schema:
 *           type: string
 *           example: "2026-12"
 *     responses:
 *       200:
 *         description: Monthly participation dates
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     month:
 *                       type: string
 *                       example: "2026-12"
 *                     timeZone:
 *                       type: string
 *                       example: Asia/Kolkata
 *                     today:
 *                       type: string
 *                       format: date
 *                       example: "2026-12-23"
 *                     days:
 *                       type: array
 *                       items:
 *                         type: string
 *                         format: date
 *                       example: ["2026-12-21", "2026-12-22", "2026-12-23"]
 *       400:
 *         description: Invalid calendar month
 *       401:
 *         description: Missing or invalid Firebase ID token
 *       403:
 *         description: Account blocked
 *       404:
 *         description: User profile not found
 *       500:
 *         description: Unexpected server error
 */
router.get("/me/calendar", authenticate, controller.getMyStreakCalendar);

module.exports = router;
