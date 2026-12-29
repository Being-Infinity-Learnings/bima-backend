export function filterQuestions(questions, search, { ids = [], all, sort }) {
  const query = search.trim().toLowerCase();
  const result = questions.filter(({ questionText, tags = [] }) => {
    const has = id => tags.some(tag => tag.id === id);
    return (!ids.length || (all ? ids.every(has) : ids.some(has))) &&
      questionText.toLowerCase().includes(query);
  });
  if (sort === "text") result.sort((a, b) => a.questionText.localeCompare(b.questionText));
  if (sort === "tags") {
    const keys = new Map(result.map(q => [q, (q.tags ?? []).map(t => t.name.toLowerCase()).sort().join(", ")]));
    result.sort((a, b) => {
      const left = keys.get(a);
      const right = keys.get(b);
      return Number(!left) - Number(!right) || left.localeCompare(right);
    });
  }
  return result;
}

export function validTagName(name) {
  return name.length <= 60 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);
}

function tagKey(name) {
  return name.normalize("NFC").replace(/\u200b/g, "").trim().replace(/\s+/g, "-").toLowerCase();
}

export function findMatchingTag(tags, name, editingId = null) {
  const key = tagKey(name);
  return tags.find(tag => tag.id !== editingId && tagKey(tag.name) === key);
}

export function parseTags(value, tags, errors) {
  const ids = new Set();
  for (const name of value.split(",").map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean)) {
    const tag = findMatchingTag(tags, name);
    if (tag) ids.add(tag.id);
    else errors.push("Unknown tag: " + name);
  }
  return [...ids];
}

export function questionPage(questions, search, filters, page, pageSize) {
  const matches = filterQuestions(questions, search, filters);
  const totalPages = Math.max(1, Math.ceil(matches.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const start = (currentPage - 1) * pageSize;
  return {
    items: matches.slice(start, start + pageSize),
    totalItems: matches.length,
    currentPage,
    totalPages,
  };
}

const tagOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function tagDirectory(tags, page, revealId) {
  const size = 10;
  const sorted = [...tags].sort((a, b) => tagOrder.compare(a.name, b.name));
  const pages = Math.max(1, Math.ceil(sorted.length / size));
  const index = sorted.findIndex(tag => tag.id === revealId);
  const current = index < 0 ? Math.min(page, pages) : Math.floor(index / size) + 1;
  const start = (current - 1) * size;
  return { items: sorted.slice(start, start + size), current, pages };
}
