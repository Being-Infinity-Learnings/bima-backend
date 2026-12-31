const test = require("node:test");
const assert = require("node:assert/strict");

function stub(name, exports) {
  const filename = require.resolve("../src/" + name);
  require.cache[filename] = { filename, loaded: true, exports };
}

test("history persists one shared reconstruction and subsequently reads only player summaries without Redis", async () => {
  const quiz = {
    id: "quiz", title: "Legacy", defaultTimer: 10, completedAt: new Date(),
    _count: { quizQuestions: 1 },
  };
  const quizViewer = require("./viewerDatabase")();
  let reads = 0;
  stub("config/redis", { status: "reconnecting", createBullConnection: () => ({}) });
  stub("config/prisma", {
    quizViewer,
    quiz: {
      count: async () => 1,
      findMany: async ({ select }) => {
        assert.equal(select.viewer, undefined);
        return [quiz];
      },
    },
    quizViewerResult: {
      findMany: async ({ where }) => {
        const { quizId, avatar } = where.OR[0];
        const rows = quizViewer.rows.get(quizId)?.results.createMany.data ?? [];
        return rows.filter(r => r.avatar === avatar).map(r => ({ ...r, quizId }));
      },
    },
    coinTransaction: { findMany: async () => [] },
    quizSubmission: {
      findMany: async () => {
        reads++;
        return ["a", "b"].map((userId, i) => ({
          userId, user: { fullName: userId }, score: 100, question: {},
          correct: true, elapsedMs: 500 - i * 100,
        }));
      },
    },
  });
  for (const name of ["runtime/runtime.manager", "runtime/runtime.queue", "quiz/quiz-validation.service", "upload/image.service"]) {
    stub("modules/" + name, {});
  }
  const { getMyHistory } = require("../src/modules/quiz/quiz.service");
  const [a, b] = await Promise.all(["a", "b"].map(id => getMyHistory({ id })));
  assert.equal(a.results[0].rank, 2);
  assert.equal(b.results[0].rank, 1);
  assert.equal(b.results[0].totalParticipants, 2);
  quizViewer.findUnique = () => assert.fail("unexpected full leaderboard read");
  assert.deepEqual(await getMyHistory({ id: "a" }), a);
  assert.equal(reads, 1);
});
