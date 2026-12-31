// Purpose: Manage active runtime instances via Redis (see runtime.store.js)
// instead of an in-memory Map, so any app instance or worker process can
// initialize, load, mutate, and destroy a quiz's runtime.
//
const store = require("./runtime.store");
const RuntimeEngine = require("./runtime.engine");
const { NotFoundError, ConflictError } = require("./runtime.state");
const socketBroadcast = require("../socket/socket.broadcast");

// Check whether a runtime exists for the given quiz id.
async function exists(quizId) {
  return store.stateExists(quizId);
}

// Create a runtime entry from an initial core-state object (see
// runtime.loader.js). Throws if one already exists for this quiz.
async function create(initialState) {
  if (await store.stateExists(initialState.quiz.id)) {
    throw new ConflictError("Runtime already initialized");
  }

  await store.saveState(initialState.quiz.id, initialState);

  return initialState;
}

// Load a quiz's core state from Redis and wrap it in a RuntimeEngine, or
// throw if no runtime is initialized for this quiz.
async function loadEngine(quizId) {
  const state = await store.loadState(quizId);

  if (!state) {
    throw new NotFoundError("Runtime not initialized");
  }

  return new RuntimeEngine(reviveDates(state));
}

// Phase methods commit explicitly before emitting. Never save an engine
// implicitly here, as a concurrent submission could overwrite a transition.
async function withEngine(quizId, fn, token) {
  const engine = await loadEngine(quizId);
  engine.token = token;
  return fn(engine);
}

// A lobby with no time left queues the first question immediately.
// Serialize startup with the phase worker so a late lobby save cannot
// overwrite question one or make its finish job look stale.
async function start(quizId) {
  return store.withLock(quizId, token => withEngine(quizId, engine => engine.start(), token));
}

// Presence changes only affect lobby counts. Never replay a timed
// question or leaderboard to other participants on reconnect.
async function broadcastIfCurrent(quizId, expectedVersion, snapshot) {
  if (snapshot.phase !== "LOBBY") return;
  const raw = await store.loadState(quizId);

  if (raw && raw.version === expectedVersion) {
    socketBroadcast.broadcastRuntimeState(quizId, snapshot);
  }
}

// Destroy every Redis key associated with a quiz's runtime (core state,
// leaderboard, submissions, connected users).
async function destroy(quizId) {
  await store.deleteAll(quizId);
}

// Convenience: return the raw core-state snapshot for a quiz id, or null.
// Used by read-only endpoints (e.g. getMyQuizById) that just need current
// phase/timing without needing a full engine instance.
async function getRuntimeSnapshot(quizId) {
  const state = await store.loadState(quizId);
  return state ? reviveDates(state) : null;
}

// JSON.parse turns our Date fields back into strings — convert the ones
// the engine relies on being real Dates back.
function reviveDates(state) {
  return {
    ...state,
    phaseStartedAt: state.phaseStartedAt
      ? new Date(state.phaseStartedAt)
      : null,
    phaseEndsAt: state.phaseEndsAt ? new Date(state.phaseEndsAt) : null,
    initializedAt: state.initializedAt ? new Date(state.initializedAt) : null,
    startedAt: state.startedAt ? new Date(state.startedAt) : null,
    completedAt: state.completedAt ? new Date(state.completedAt) : null,
  };
}

module.exports = {
  exists,
  create,
  loadEngine,
  withEngine,
  start,
  broadcastIfCurrent,
  destroy,
  getRuntimeSnapshot,
};
