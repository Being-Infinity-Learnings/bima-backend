import test from "node:test";
import assert from "node:assert/strict";
import { validTagName, findMatchingTag, filterQuestions, parseTags, questionPage, tagDirectory } from "./questionTags.js";

const a = { id: "1", name: "Life Cover" };
const b = { id: "2", name: "Health" };
const bank = [
  { questionText: "One" },
  { questionText: "Two", tags: [a] },
  { questionText: "Three", tags: [b, a] },
];

test("any and all combine with question-only search", () => {
  const ids = [a.id, b.id];
  assert.deepEqual(filterQuestions(bank, "", { ids }), bank.slice(1));
  assert.deepEqual(filterQuestions(bank, "", { ids, all: true }), [bank[2]]);
  assert.deepEqual(filterQuestions(bank, "two", { ids: [b.id] }), []);
  assert.deepEqual(filterQuestions(bank, "COVER", {}), []);
  assert.deepEqual(filterQuestions(bank, " TWO ", { ids }), [bank[1]]);
});

test("tag sort puts untagged last without changing the source order", () => {
  assert.deepEqual(filterQuestions(bank, "", { sort: "tags" }).map(q => q.questionText), ["Three", "Two", "One"]);
  assert.equal(bank[0].questionText, "One");
});

test("imports resolve existing tags once and report unknown names", () => {
  const errors = [];
  assert.deepEqual(parseTags("life  cover, HEALTH, Health, Other", [a, b], errors), ["1", "2"]);
  assert.deepEqual(errors, ["Unknown tag: Other"]);
});

test("pagination applies search, tag matching and sorting across the entire bank", () => {
  const ids = [a.id, b.id];
  const first = questionPage(bank, "t", { ids, sort: "text" }, 1, 1);
  assert.deepEqual(first.items, [bank[2]]);
  assert.equal(first.totalItems, 2);
  assert.equal(first.totalPages, 2);
  assert.deepEqual(questionPage(bank, "t", { ids, sort: "text" }, 2, 1).items, [bank[1]]);
  assert.deepEqual(questionPage(bank, "", { ids, all: true }, 1, 1).items, [bank[2]]);
});

test("pagination handles a deleted final page, empty results and page size changes", () => {
  const last = questionPage(bank.slice(0, 2), "", {}, 2, 2);
  assert.equal(last.currentPage, 1);
  assert.deepEqual(last.items, bank.slice(0, 2));
  assert.deepEqual(questionPage(bank, "missing", {}, 3, 1).items, []);
  assert.deepEqual(questionPage(bank, "", {}, 1, 12).items, bank);
});

test("tag manager sorts numbered names and pages large collections", () => {
  const tags = Array.from({ length: 50 }, (_, i) => ({ id: String(i), name: "tag-" + (i + 1) })).reverse();
  const first = tagDirectory(tags, 1);
  assert.equal(first.pages, 5);
  assert.equal(first.items.length, 10);
  assert.equal(first.items[1].name, "tag-2");
  assert.equal(tagDirectory(tags, 5).items.length, 10);
  assert.equal(tagDirectory(tags.slice(0, 20), 1).pages, 2);
  assert.equal(tagDirectory(tags, 1, "49").current, 5);
  assert.equal(tagDirectory(tags.slice(10), 5).current, 4);
  assert.deepEqual(tagDirectory([], 1).items, []);
});

test("duplicate names are blocked across pages for create and rename", () => {
  const existing = { id: "web", name: "web development" };
  const tags = [...Array.from({length: 15}, (_, i) => ({id: String(i), name: "a" + i})), existing];
  for (const name of ["web development", " Web   DEVELOPMENT ", "web\u00a0development", "web\u200b development"]) {
    assert.equal(findMatchingTag(tags, name), existing);
    assert.equal(findMatchingTag(tags, name, "1"), existing);
  }
  assert.equal(findMatchingTag(tags, "Web Development", "web"), undefined);
  assert.equal(findMatchingTag(tags, "web development basics"), undefined);
});

test("tags allow lowercase words and digits separated by single hyphens", () => {
  for (const name of ["web-development", "dsa", "tag-10", "a".repeat(60)]) {
    assert.equal(validTagName(name), true, name);
  }
  for (const name of ["", "Web", "web development", "-web", "web-", "web--dev", "web_dev", "a".repeat(61)]) {
    assert.equal(validTagName(name), false, name);
  }
  const tags = [{ id: "web", name: "web-development" }];
  assert.deepEqual(parseTags("Web Development, web-development", tags, []), ["web"]);
});
