const assert = require("node:assert/strict");
const { test } = require("node:test");

const prisma = {
  quiz: {
    create() {},
    findUnique() {},
    update() {},
    findMany() {},
    findFirst() {},
    count() {},
  },
  coinTransaction: { findMany() {} },
  quizSubmission: { findMany() {} },
};
const scheduledJobs = [];
const scheduledStreakJobs = [];
let streakScheduleError;
const deletedRuntimes = [];
const dependencies = {
  "../../config/prisma": prisma,
  "../upload/image.service": {},
  "../runtime/runtime.manager": { getRuntimeSnapshot: async () => null },
  "../runtime/runtime.queue": {
    scheduleQuizStart: async (...args) => scheduledJobs.push(args),
    scheduleQuizStreaks: async (quizId) => {
      if (streakScheduleError) throw streakScheduleError;
      scheduledStreakJobs.push(quizId);
    },
    cancelQuizStart: async () => {},
    cancelPhaseAction: async () => {},
  },
  "../runtime/runtime.store": { deleteAll: async (quizId) => deletedRuntimes.push(quizId) },
  "../socket/socket.broadcast": {},
};

for (const [path, exports] of Object.entries(dependencies)) {
  require.cache[require.resolve(path)] = { exports, loaded: true };
}
const controller = require("./quiz.controller");
const quizService = require("./quiz.service");
const RuntimeEngine = require("../runtime/runtime.engine");
const { RuntimeConfig } = require("../runtime/runtime.constants");
const { getStreakDay } = require("../streak/streak.service");
for (const path of Object.keys(dependencies)) {
  delete require.cache[require.resolve(path)];
}

const quizInput = {
  title: "Quiz",
  defaultTimer: 30,
  scheduledStartTime: "2026-12-22T13:30:00Z",
};
const user = { id: "user-1", groupMemberships: [{ groupId: "group-1" }] };

function response() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function existingQuiz(status) {
  return {
    status,
    scheduledStartTime: new Date(quizInput.scheduledStartTime),
    actualStartTime: null,
    coinRewardMin: 5,
    coinRewardMax: 25,
  };
}

test("creation uses visibility defaults and preserves explicit streak choices", async (t) => {
  t.mock.method(prisma.quiz, "create", async ({ data }) => data);

  for (const [input, expected] of [
    [{}, true],
    [{ visibility: "PUBLIC" }, true],
    [{ visibility: "RESTRICTED" }, false],
    [{ visibility: "PUBLIC", streakEnabled: false }, false],
    [{ visibility: "RESTRICTED", streakEnabled: true }, true],
  ]) {
    const res = response();
    await controller.createQuiz(
      { body: { ...quizInput, ...input }, dbUser: user },
      res,
    );
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.data.streakEnabled, expected);
    assert.equal(res.body.data.visibility, input.visibility ?? "PUBLIC");
  }
});

test("creation and editing reject non-boolean streak eligibility values", async (t) => {
  t.mock.method(prisma.quiz, "create", () =>
    assert.fail("Invalid input reached the database"),
  );
  t.mock.method(prisma.quiz, "findUnique", () =>
    assert.fail("Invalid input reached the database"),
  );

  for (const value of ["true", "false", null, 0, 1, {}]) {
    const createRes = response();
    await controller.createQuiz(
      { body: { ...quizInput, streakEnabled: value }, dbUser: user },
      createRes,
    );
    assert.equal(createRes.statusCode, 400);
    assert.equal(createRes.body.message, "streakEnabled must be a boolean");

    const updateRes = response();
    await controller.updateQuiz(
      { params: { id: "quiz-1" }, body: { streakEnabled: value } },
      updateRes,
    );
    assert.equal(updateRes.statusCode, 400);
    assert.equal(updateRes.body.message, "streakEnabled must be a boolean");
  }
});

test("editing changes eligibility only when supplied, including explicit false", async (t) => {
  let status = "DRAFT";
  let stored = false;
  t.mock.method(prisma.quiz, "findUnique", async () => existingQuiz(status));
  t.mock.method(prisma.quiz, "update", async ({ where, data }) => {
    assert.deepEqual(where, { id: "quiz-1", status, actualStartTime: null });
    if (data.streakEnabled !== undefined) stored = data.streakEnabled;
    return { ...data, streakEnabled: stored };
  });

  assert.equal(
    (await quizService.updateQuiz("quiz-1", { streakEnabled: true })).streakEnabled,
    true,
  );
  assert.equal(
    (await quizService.updateQuiz("quiz-1", { visibility: "RESTRICTED" })).streakEnabled,
    true,
  );

  status = "SCHEDULED";
  const res = response();
  await controller.updateQuiz(
    { params: { id: "quiz-1" }, body: { streakEnabled: false } },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.streakEnabled, false);
  assert.equal(
    (await quizService.updateQuiz("quiz-1", { title: "Renamed" })).streakEnabled,
    false,
  );
});

test("quiz eligibility cannot change once a quiz is live, completed or cancelled", async (t) => {
  t.mock.method(console, "error", () => {});
  let status = "LIVE";
  t.mock.method(prisma.quiz, "findUnique", async () => existingQuiz(status));
  t.mock.method(prisma.quiz, "update", () =>
    assert.fail("Non-editable quiz was updated"),
  );

  for (status of ["LIVE", "COMPLETED", "CANCELLED"]) {
    const res = response();
    await controller.updateQuiz(
      { params: { id: "quiz-1" }, body: { streakEnabled: true } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /DRAFT or SCHEDULED/);
  }
});

test("a started quiz stays locked if its status changes back to an editable state", async (t) => {
  t.mock.method(prisma.quiz, "findUnique", async () => ({
    ...existingQuiz("SCHEDULED"),
    actualStartTime: new Date(),
  }));
  t.mock.method(prisma.quiz, "update", () =>
    assert.fail("Started quiz was updated"),
  );

  await assert.rejects(
    quizService.updateQuiz("quiz-1", { streakEnabled: false }),
    { statusCode: 409 },
  );
});

test("a status transition during the update returns a conflict", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(prisma.quiz, "findUnique", async () => existingQuiz("SCHEDULED"));
  t.mock.method(prisma.quiz, "update", async ({ where }) => {
    assert.deepEqual(where, {
      id: "quiz-1",
      status: "SCHEDULED",
      actualStartTime: null,
    });
    throw Object.assign(new Error("No matching quiz"), { code: "P2025" });
  });

  const res = response();
  await controller.updateQuiz(
    { params: { id: "quiz-1" }, body: { streakEnabled: false } },
    res,
  );
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /status has changed/);
});

test("editing a scheduled quiz still reschedules a changed start time", async (t) => {
  scheduledJobs.length = 0;
  t.mock.method(prisma.quiz, "findUnique", async () => existingQuiz("SCHEDULED"));
  t.mock.method(prisma.quiz, "update", async ({ data }) => data);

  const scheduledStartTime = "2026-12-23T13:30:00Z";
  await quizService.updateQuiz("quiz-1", {
    scheduledStartTime,
    streakEnabled: true,
  });
  assert.deepEqual(scheduledJobs, [
    ["quiz-1", new Date(scheduledStartTime), RuntimeConfig.LOBBY_DURATION_MS],
  ]);
});

test("mobile quiz list and details expose eligibility and preserve group targeting", async (t) => {
  const audience = [
    { visibility: "PUBLIC" },
    {
      visibility: "RESTRICTED",
      allowedGroups: { some: { groupId: { in: ["group-1"] } } },
    },
  ];
  const quiz = {
    id: "quiz-1",
    status: "SCHEDULED",
    visibility: "RESTRICTED",
    streakEnabled: true,
  };

  t.mock.method(prisma.quiz, "findMany", async ({ where, select }) => {
    assert.deepEqual(where.OR, audience);
    assert.equal(select.streakEnabled, true);
    return [quiz];
  });
  t.mock.method(prisma.quiz, "findFirst", async ({ where, select }) => {
    assert.deepEqual(where.OR, audience);
    assert.equal(where.id, quiz.id);
    assert.equal(select.streakEnabled, true);
    return quiz;
  });

  assert.deepEqual(await quizService.getMyQuizzes(user), [
    { ...quiz, runtime: null },
  ]);
  assert.deepEqual(await quizService.getMyQuizById(quiz.id, user), {
    ...quiz,
    runtime: null,
  });
});

test("completed quiz history exposes streak eligibility alongside existing results", async (t) => {
  t.mock.method(prisma.quiz, "count", async () => 1);
  t.mock.method(prisma.quiz, "findMany", async ({ select }) => {
    assert.equal(select.streakEnabled, true);
    return [
      {
        id: "quiz-1",
        title: "Quiz",
        completedAt: new Date(),
        streakEnabled: false,
        _count: { quizQuestions: 1 },
      },
    ];
  });
  t.mock.method(prisma.coinTransaction, "findMany", async () => [
    { referenceId: "quiz-1", amount: 7 },
  ]);
  t.mock.method(prisma.quizSubmission, "findMany", async () => [
    { userId: user.id, score: 100 },
  ]);

  const { results } = await quizService.getMyHistory(user);
  assert.equal(results[0].streakEnabled, false);
  assert.equal(results[0].coinsEarned, 7);
  assert.equal(results[0].rank, 1);
});

test("runtime start refreshes streak eligibility from the row marked LIVE", async (t) => {
  const scheduledStartTime = new Date();
  let enabled = true;
  t.mock.method(prisma.quiz, "update", async ({ where, data, select }) => {
    assert.deepEqual(where, { id: "quiz-1" });
    assert.equal(data.status, "LIVE");
    assert.deepEqual(select, { streakEnabled: true, scheduledStartTime: true });
    return { streakEnabled: enabled, scheduledStartTime };
  });

  for (enabled of [true, false]) {
    const engine = new RuntimeEngine({
      phase: "WAITING",
      quiz: {
        id: "quiz-1",
        streakEnabled: !enabled,
        scheduledStartTime: new Date(),
      },
    });
    t.mock.method(engine, "enterLobby", async () => {
      assert.equal(engine.runtime.quiz.streakEnabled, enabled);
    });
    await engine.start();
  }
});

test("runtime start uses the updated schedule across IST midnight", async (t) => {
  const oldSchedule = new Date("2026-12-23T18:29:00Z");
  const newSchedule = new Date("2026-12-23T18:31:00Z");
  t.mock.method(Date, "now", () => Date.parse("2026-12-23T18:30:30Z"));
  t.mock.method(prisma.quiz, "update", async () => ({
    streakEnabled: true,
    scheduledStartTime: newSchedule,
  }));

  const engine = new RuntimeEngine({
    phase: "WAITING",
    quiz: { id: "quiz-1", streakEnabled: false, scheduledStartTime: oldSchedule },
  });
  t.mock.method(engine, "enterLobby", async (duration) => {
    assert.equal(duration, 30000);
    assert.equal(engine.runtime.quiz.streakEnabled, true);
    assert.equal(engine.runtime.quiz.scheduledStartTime, newSchedule);
    assert.equal(
      getStreakDay(engine.runtime.quiz.scheduledStartTime).toISOString(),
      "2026-12-24T00:00:00.000Z",
    );
  });
  await engine.start();
});

test("quiz completion schedules streak processing only for enabled quizzes", async (t) => {
  scheduledStreakJobs.length = 0;
  deletedRuntimes.length = 0;
  let enabled = true;
  t.mock.method(prisma.quiz, "update", async ({ data, select }) => {
    assert.equal(data.status, "COMPLETED");
    assert.deepEqual(select, { streakEnabled: true });
    return { streakEnabled: enabled };
  });

  for (enabled of [true, false]) {
    const id = String(enabled);
    const engine = new RuntimeEngine({ phase: "RESULTS", quiz: { id } });
    t.mock.method(engine, "broadcastRuntimeState", async () => {
      assert.equal(engine.runtime.phase, "COMPLETED");
      assert.equal(scheduledStreakJobs.includes(id), enabled);
      assert.equal(deletedRuntimes.includes(id), false);
    });
    await engine.complete();
    assert.equal(engine._destroyed, true);
  }
  assert.deepEqual(scheduledStreakJobs, ["true"]);
  assert.deepEqual(deletedRuntimes, ["true", "false"]);
});

test("a failed streak enqueue leaves completion retryable without deleting the runtime", async (t) => {
  scheduledStreakJobs.length = 0;
  deletedRuntimes.length = 0;
  streakScheduleError = new Error("Queue unavailable");
  t.after(() => { streakScheduleError = undefined; });
  t.mock.method(prisma.quiz, "update", async () => ({ streakEnabled: true }));
  const engine = new RuntimeEngine({ phase: "RESULTS", quiz: { id: "quiz-1" } });
  t.mock.method(engine, "broadcastRuntimeState", () => assert.fail("Completion broadcast before enqueue"));

  await assert.rejects(() => engine.complete(), streakScheduleError);
  assert.equal(engine.runtime.phase, "RESULTS");
  assert.deepEqual(deletedRuntimes, []);
});
