const prisma = require("../../config/prisma");

const tagSelection = {
  select: { id: true, name: true },
  orderBy: { name: "asc" },
};

const questionInclude = {
  tags: tagSelection,
  options: { orderBy: { orderIndex: "asc" } },
};

async function validateTagIds(questions) {
  const ids = new Set();
  for (const { tagIds = [] } of questions) {
    if (!Array.isArray(tagIds) || tagIds.some(id => typeof id !== "string" || !id.trim())) {
      return "tagIds must be an array of tag IDs";
    }
    tagIds.forEach(id => ids.add(id));
  }
  if (ids.size && await prisma.questionTag.count({ where: { id: { in: [...ids] } } }) !== ids.size) {
    return "Unknown tag. Refresh the tag list and try again.";
  }
}

function tagLinks(ids = []) {
  return [...new Set(ids)].map(id => ({ id }));
}

async function manageTags(req, res) {
  try {
    const where = { id: req.params.id };
    if (req.method === "GET") {
      const data = await prisma.questionTag.findMany(tagSelection);
      return res.json({ success: true, data });
    }
    if (req.method === "DELETE") {
      await prisma.questionTag.delete({ where });
      return res.json({ success: true });
    }
    const name = req.body?.name;
    if (typeof name !== "string" || name.length > 60 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
      return res.status(400).json({
        success: false,
        message: "Use up to 60 lowercase letters and digits, separating words with single hyphens (e.g. web-development).",
      });
    }
    const data = { name, key: name };
    const select = tagSelection.select;
    const creating = req.method === "POST";
    const tag = creating
      ? await prisma.questionTag.create({ data, select })
      : await prisma.questionTag.update({ where, data, select });
    return res.status(creating ? 201 : 200).json({ success: true, data: tag });
  } catch (error) {
    if (error.code === "P2002") return res.status(409).json({ success: false, message: "Tag already exists." });
    if (error.code === "P2025") return res.status(404).json({ success: false, message: "Tag no longer exists." });
    console.error(error);
    return res.status(500).json({ success: false, message: "Could not process tags." });
  }
}

module.exports = { manageTags, validateTagIds, tagLinks, questionInclude };
