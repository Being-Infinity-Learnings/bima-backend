const streakQueries = require("./streak-query.service");

async function getMyStreak(req, res) {
  try {
    const data = await streakQueries.getStreakSummary(req.dbUser.id);
    return res.json({ success: true, data });
  } catch (error) {
    console.error("[Streak] Failed to retrieve streak summary:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to retrieve streak summary",
    });
  }
}

async function getMyStreakCalendar(req, res) {
  try {
    const data = await streakQueries.getStreakCalendar(
      req.dbUser.id,
      req.query.month,
    );
    return res.json({ success: true, data });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error("[Streak] Failed to retrieve streak calendar:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to retrieve streak calendar",
    });
  }
}

module.exports = { getMyStreak, getMyStreakCalendar };
