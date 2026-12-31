// In-memory stand-in for the one-to-one viewer record, independent of Redis.
module.exports = function viewerDatabase() {
  const rows = new Map();
  return {
    rows,
    async findUnique({ where }) { return rows.get(where.quizId) ?? null; },
    async createMany({ data }) {
      for (const row of data) {
        if (!rows.has(row.quizId)) rows.set(row.quizId, structuredClone(row));
      }
    },
    async upsert({ where, create, update }) {
      const old = rows.get(where.quizId);
      const row = structuredClone(old ? { ...old, ...update } : { quizId: where.quizId, ...create });
      rows.set(where.quizId, row);
      return row;
    },
  };
};
