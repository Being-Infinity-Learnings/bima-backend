// Estimate the server clock at the midpoint of the network round trip.
// Exclude token acquisition, server processing and client JSON parsing.
export function clockSample(data, now) {
  const sent = data.sentAt ?? now;
  const received = data.headersAt ?? now;
  const work = Math.max(0, data.serverTime - (data.receivedAt ?? data.serverTime));
  const latency = Math.max(0, received - sent - work) / 2;
  return { latency, offset: data.serverTime + latency - received };
}

export function nextSlide(previous, data, now) {
  const sample = clockSample(data, now);
  const prior = previous?.clock;
  // Prefer the quickest recent sample. Re-sync after sleep or clock changes.
  const clock = prior && now >= prior.at && now - prior.at < 15000 &&
    prior.latency <= sample.latency && Math.abs(prior.offset - sample.offset) < 1000
    ? prior : { ...sample, at: now };
  return {
    ...data,
    clock,
    deadline: data.endsAt ? Date.parse(data.endsAt) - clock.offset : null,
  };
}

// Schedule the next displayed second on its boundary, even when the first
// response arrived partway through a second.
export function nextTick(remaining) {
  if (remaining <= 0) return null;
  return Math.max(1, remaining % 1000 || 1000);
}

export function isFinalSlide(slide) {
  return slide?.phase === "RESULTS" || slide?.phase === "COMPLETED" ||
    (slide?.phase === "LEADERBOARD" && slide.number > 0 && slide.number === slide.totalQuestions);
}

// The podium can appear before the reward transaction finishes.
export function canExportStandings({ phase, leaderboard, coinRewardsEnabled }) {
  return (phase === "RESULTS" || phase === "COMPLETED") &&
    Array.isArray(leaderboard) && leaderboard.length > 0 &&
    (!coinRewardsEnabled || leaderboard.every(row => Number.isInteger(row.coinsEarned)));
}

export function screenMode(slide) {
  if (["LEADERBOARD", "RESULTS", "COMPLETED"].includes(slide.phase)) {
    const scoresReady = Array.isArray(slide.leaderboard) &&
      slide.leaderboard.every(row => Number.isFinite(row.totalScore) && Number.isInteger(row.rank));
    const votesReady = isFinalSlide(slide) ||
      (Number.isInteger(slide.responses) && slide.question?.options?.every(o => Number.isInteger(o.votes)));
    return scoresReady && votesReady ? "standings" : "scoring";
  }
  return slide.phase === "QUESTION" ? "question" : "lobby";
}

// Rows on another page enter from the corresponding edge of the list.
export function rankMovement({ previousRank, rank }, page, pageSize) {
  if (!previousRank) return { change: 0, offset: 0 };
  const first = page * pageSize + 1;
  const origin = Math.max(first - 1, Math.min(first + pageSize, previousRank));
  return { change: previousRank - rank, offset: origin - rank };
}
