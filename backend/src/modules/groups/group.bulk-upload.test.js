const assert = require("node:assert/strict");
const { test } = require("node:test");
const prisma = {
  group: { findUnique() {} },
  user: { findMany() {} },
  userGroup: { createManyAndReturn() {} },
};
const prismaPath = require.resolve("../../config/prisma");
require.cache[prismaPath] = { exports: prisma };
const {
  bulkAssignUsersByRows,
  bulkAssignUsersByIdentifiers,
} = require("./group.service");
delete require.cache[prismaPath];
const { bulkAssignRowsSchema } = require("./group.validation");

test("validates row numbers and request size while letting the service report missing identifiers", () => {
  assert.equal(
    bulkAssignRowsSchema.safeParse({ rows: [{ rowNumber: 2 }] }).success,
    true,
  );
  assert.equal(
    bulkAssignRowsSchema.safeParse({ rows: [{ rowNumber: 2, email: 5 }] })
      .success,
    false,
  );
  assert.equal(
    bulkAssignRowsSchema.safeParse({
      rows: [{ rowNumber: 2 }, { rowNumber: 2 }],
    }).success,
    false,
  );
  assert.equal(
    bulkAssignRowsSchema.safeParse({ rows: [{ rowNumber: 0 }] }).success,
    false,
  );
  assert.equal(
    bulkAssignRowsSchema.safeParse({ rows: [], identifiers: [] }).success,
    false,
  );
  assert.equal(
    bulkAssignRowsSchema.safeParse({
      rows: Array.from({ length: 2001 }, (_, i) => ({ rowNumber: i + 1 })),
    }).success,
    false,
  );
});

test("resolves at most one user per record and reports only actual inserts as added", async (t) => {
  t.mock.method(prisma.group, "findUnique", async () => ({ id: "group" }));
  t.mock.method(prisma.user, "findMany", async ({ where }) => {
    assert.equal(where.OR[0].email.mode, "insensitive");
    assert.ok(where.OR[1].phone.in.includes("+919876500001"));
    assert.ok(where.OR[1].phone.in.includes("+12125550123"));
    return [
      { id: "first", email: "First@Example.com", phone: "+919876500001" },
      { id: "second", email: "second@example.com", phone: "+12125550123" },
      { id: "third", email: "Ambiguous@example.com", phone: null },
      { id: "fourth", email: "ambiguous@example.com", phone: null },
    ];
  });
  t.mock.method(prisma.userGroup, "createManyAndReturn", async (args) => {
    assert.equal(args.skipDuplicates, true);
    assert.deepEqual(args.data, [
      { userId: "first", groupId: "group" },
      { userId: "second", groupId: "group" },
    ]);
    return [{ userId: "first" }];
  });

  const result = await bulkAssignUsersByRows("group", [
    { rowNumber: 2, email: " FIRST@example.com ", phone: "9876500001" },
    { rowNumber: 3, email: "missing@example.com", phone: "+1 (212) 555-0123" },
    { rowNumber: 4, phone: "+919876500001" },
    { rowNumber: 5, email: "second@example.com", phone: "+919876500001" },
    { rowNumber: 6, email: "ambiguous@example.com" },
    { rowNumber: 7, phone: "+919876500009" },
    { rowNumber: 8, phone: "9.8765E+9" },
    { rowNumber: 9 },
    { rowNumber: 10, email: "invalid" },
  ]);

  assert.deepEqual(
    result.results.map(({ rowNumber, status }) => [rowNumber, status]),
    [
      [2, "added"],
      [3, "skipped"],
      [4, "duplicate"],
      [5, "failed"],
      [6, "failed"],
      [7, "failed"],
      [8, "failed"],
      [9, "failed"],
      [10, "failed"],
    ],
  );
  assert.match(result.results[3].reason, /different users/);
  assert.match(result.results[4].reason, /Multiple accounts/);
  assert.deepEqual(
    {
      added: result.added,
      skipped: result.skipped,
      duplicate: result.duplicate,
      failed: result.failed,
    },
    { added: 1, skipped: 1, duplicate: 1, failed: 6 },
  );
});

test("preserves the legacy response and excludes repeated matches from notFound", async (t) => {
  t.mock.method(prisma.group, "findUnique", async () => ({ id: "group" }));
  t.mock.method(prisma.user, "findMany", async () => [
    { id: "first", email: "first@example.com", phone: "+919876500001" },
  ]);
  t.mock.method(prisma.userGroup, "createManyAndReturn", async () => [
    { userId: "first" },
  ]);
  assert.deepEqual(
    await bulkAssignUsersByIdentifiers("group", [
      "first@example.com",
      "+919876500001",
      "missing@example.com",
    ]),
    { added: 1, skipped: 0, notFound: 1 },
  );
});

test("leaves the database untouched for unusable rows or a missing group", async (t) => {
  t.mock.method(prisma.group, "findUnique", async ({ where }) =>
    where.id === "group" ? { id: "group" } : null,
  );
  t.mock.method(prisma.user, "findMany", () =>
    assert.fail("Invalid rows should not look up users"),
  );
  t.mock.method(prisma.userGroup, "createManyAndReturn", () =>
    assert.fail("Invalid rows should not create memberships"),
  );
  assert.equal(
    (await bulkAssignUsersByRows("group", [{ rowNumber: 1 }])).failed,
    1,
  );
  assert.equal(
    await bulkAssignUsersByRows("missing-group", [
      { rowNumber: 1, email: "first@example.com" },
    ]),
    null,
  );
});

test("writes memberships in a stable order and retries only transient contention", async (t) => {
  t.mock.method(prisma.group, "findUnique", async () => ({ id: "group" }));
  t.mock.method(prisma.user, "findMany", async () => [
    { id: "z", email: "z@example.com", phone: null },
    { id: "a", email: "a@example.com", phone: null },
  ]);
  let failWith;
  let writeCount = 0;
  t.mock.method(prisma.userGroup, "createManyAndReturn", async ({ data }) => {
    assert.deepEqual(
      data.map(({ userId }) => userId),
      ["a", "z"],
    );
    writeCount++;
    if (failWith) throw failWith;
    if (writeCount === 1)
      throw new Error(
        'PostgresError { code: "40P01", message: "deadlock detected" }',
      );
    return [{ userId: "a" }];
  });

  const rows = [
    { rowNumber: 2, email: "z@example.com" },
    { rowNumber: 3, email: "a@example.com" },
  ];
  const result = await bulkAssignUsersByRows("group", rows);
  assert.deepEqual(result.results, [
    { rowNumber: 2, status: "skipped" },
    { rowNumber: 3, status: "added" },
  ]);
  assert.equal(writeCount, 2);

  writeCount = 0;
  failWith = Object.assign(new Error("Transient write conflict"), {
    code: "P2034",
  });
  await assert.rejects(() => bulkAssignUsersByRows("group", rows), failWith);
  assert.equal(writeCount, 3);

  writeCount = 0;
  failWith = Object.assign(new Error("Foreign key constraint"), {
    code: "P2003",
  });
  await assert.rejects(() => bulkAssignUsersByRows("group", rows), failWith);
  assert.equal(writeCount, 1);
});
