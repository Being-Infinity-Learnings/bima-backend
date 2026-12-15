// Database operations for group management. Exposes functions
// to create, update, delete groups and manage memberships via Prisma.

const prisma = require("../../config/prisma");
const { bulkAssignmentEmailSchema } = require("./group.validation");

// Create a new group if the name is not taken.
async function createGroup({ name, description, createdById }) {
  const existingGroup = await prisma.group.findUnique({
    where: {
      name,
    },
  });

  if (existingGroup) {
    throw new Error("Group already exists");
  }

  return prisma.group.create({
    data: {
      name,
      description,
      createdById,
    },
  });
}

const COMPLETED_GROUP_QUIZ_COUNT_FILTER = {
  where: {
    quiz: {
      status: "COMPLETED",
      visibility: "RESTRICTED",
    },
  },
};

function formatGroupWithQuizCount({ _count, ...group }) {
  return {
    ...group,
    _count: {
      members: _count.members,
    },
    quizCount: _count.allowedQuizzes,
  };
}

async function getAllGroups() {
    // Return a list of groups with member and completed-quiz counts, newest first.
    const groups = await prisma.group.findMany({
      include: {
        _count: {
          select: {
            members: true,
            allowedQuizzes: COMPLETED_GROUP_QUIZ_COUNT_FILTER,
          },
        },
      },

      orderBy: {
        createdAt: "desc",
      },
    });

    return groups.map(formatGroupWithQuizCount);
  }

async function getGroupById(groupId) {
      // Fetch a group by id and include member details.
      const group = await prisma.group.findUnique({
        where: {
          id: groupId,
        },

        include: {
          members: {
            include: {
              user: {
                select: {
                  id: true,
                  fullName: true,
                  email: true,
                  phone: true,
                  role: true,
                  approved: true,
                  blocked: true,
                },
              },
            },
          },

          _count: {
            select: {
              members: true,
              allowedQuizzes: COMPLETED_GROUP_QUIZ_COUNT_FILTER,
            },
          },
        },
      });

      if (!group) {
        throw new Error("Group not found");
      }

      return formatGroupWithQuizCount(group);
    }

async function addUserToGroup(groupId, userId) {
      // Add a user to a group after validating both exist and
      // membership does not already exist.
      const group = await prisma.group.findUnique({
        where: {
          id: groupId,
        },
      });

      if (!group) {
        throw new Error("Group not found");
      }

      const user = await prisma.user.findUnique({
        where: {
          id: userId,
        },
      });

      if (!user) {
        throw new Error("User not found");
      }

      const existingMembership = await prisma.userGroup.findUnique({
        where: {
          userId_groupId: {
            userId,
            groupId,
          },
        },
      });

      if (existingMembership) {
        throw new Error("User already belongs to this group");
      }

      return prisma.userGroup.create({
        data: {
          userId,
          groupId,
        },

        include: {
          user: true,
          group: true,
        },
      });
    }

async function removeUserFromGroup(groupId, userId) {
      // Remove a user from the specified group, ensuring membership exists.
      const membership = await prisma.userGroup.findUnique({
        where: {
          userId_groupId: {
            userId,
            groupId,
          },
        },
      });

      if (!membership) {
        throw new Error("User is not a member of this group");
      }

      await prisma.userGroup.delete({
        where: {
          userId_groupId: {
            userId,
            groupId,
          },
        },
      });

      return {
        message: "User removed from group",
      };
    }

async function getGroupMembers(groupId) {
      // Return the user records for a group's members.
      const group = await prisma.group.findUnique({
        where: {
          id: groupId,
        },
      });

      if (!group) {
        throw new Error("Group not found");
      }

      const memberships = await prisma.userGroup.findMany({
        where: {
          groupId,
        },

        include: {
          user: true,
        },

        orderBy: {
          createdAt: "desc",
        },
      });

      return memberships.map((membership) => membership.user);
    }

async function deleteGroup(groupId) {
      // Delete a group if it exists.
      const group = await prisma.group.findUnique({
        where: {
          id: groupId,
        },
      });

      if (!group) {
        throw new Error("Group not found");
      }

      await prisma.group.delete({
        where: {
          id: groupId,
        },
      });

      return {
        message: "Group deleted successfully",
      };
    }

async function updateGroup(groupId, updateData) {
      // Update group properties; check for name conflicts when renaming.
      const group = await prisma.group.findUnique({
        where: {
          id: groupId,
        },
      });

      if (!group) {
        throw new Error("Group not found");
      }

      if (updateData.name && updateData.name !== group.name) {
        const existingGroup = await prisma.group.findUnique({
          where: {
            name: updateData.name,
          },
        });

        if (existingGroup) {
          throw new Error("Group name already exists");
        }
      }

      return prisma.group.update({
        where: {
          id: groupId,
        },

        data: {
          ...updateData,
        },
      });
    }

// Bulk-assign an array of user IDs to a group.
// Skips duplicates gracefully; returns counts of added and skipped.
async function bulkAssignUsersByIds(groupId, userIds) {
      const group = await prisma.group.findUnique({ where: { id: groupId } });
      if (!group) throw new Error("Group not found");

      // Find which of the given IDs are valid users
      const users = await prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true },
      });
      const validIds = new Set(users.map((u) => u.id));

      // Find already-existing memberships to skip
      const existing = await prisma.userGroup.findMany({
        where: { groupId, userId: { in: [...validIds] } },
        select: { userId: true },
      });
      const existingIds = new Set(existing.map((m) => m.userId));

      const toAdd = [...validIds].filter((id) => !existingIds.has(id));

      if (toAdd.length > 0) {
        await prisma.userGroup.createMany({
          data: toAdd.map((userId) => ({ userId, groupId })),
          skipDuplicates: true,
        });
      }

      return {
        added: toAdd.length,
        skipped: existingIds.size,
        notFound: userIds.length - validIds.size,
      };
    }

function prepareAssignmentRow({ rowNumber, email = "", phone = "" }) {
      const emailKey = email.trim().toLowerCase();
      const phoneInput = phone.trim();
      let phoneKey = phoneInput.replace(/[\s()-]/g, "");
      if (/^[1-9]\d{9}$/.test(phoneKey)) phoneKey = `+91${phoneKey}`;

      let reason;
      if (!emailKey && !phoneInput) {
        reason = "Enter an email or phone number.";
      } else if (emailKey && !bulkAssignmentEmailSchema.safeParse(emailKey).success) {
        reason = "Enter a valid email address.";
      } else if (phoneInput && !/^\+[1-9]\d{7,14}$/.test(phoneKey)) {
        reason = "Enter a 10-digit Indian number or a phone number with its country code.";
      }

      return { rowNumber, email: emailKey, phone: phoneKey, reason };
    }

async function insertGroupMemberships(groupId, userIds) {
      if (!userIds.size) return [];

      // Overlapping uploads should acquire membership locks in the same order.
      const data = [...userIds].sort().map((userId) => ({ userId, groupId }));
      const maxAttempts = 3;
      for (let attempt = 1; ; attempt++) {
        try {
          return await prisma.userGroup.createManyAndReturn({
            data,
            skipDuplicates: true,
            select: { userId: true },
          });
        } catch (error) {
          const retryable = error?.code === "P2034" ||
            error?.meta?.code === "40P01" || /\b40P01\b/.test(error?.message ?? "");
          if (!retryable || attempt >= maxAttempts) throw error;
        }
      }
    }

async function bulkAssignUsersByRows(groupId, rows) {
      const group = await prisma.group.findUnique({
        where: { id: groupId },
        select: { id: true },
      });
      if (!group) return null;

      const prepared = rows.map(prepareAssignmentRow);
      const validRows = prepared.filter(({ reason }) => !reason);
      const emails = [...new Set(validRows.map(({ email }) => email).filter(Boolean))];
      const phones = [...new Set(validRows.map(({ phone }) => phone).filter(Boolean))];
      /** @type {import("@prisma/client").Prisma.UserWhereInput[]} */
      const filters = [];
      if (emails.length) filters.push({ email: { in: emails, mode: "insensitive" } });
      if (phones.length) filters.push({ phone: { in: phones } });

      const users = filters.length
        ? await prisma.user.findMany({
          where: { OR: filters },
          select: { id: true, email: true, phone: true },
        })
        : [];

      const emailMatches = new Map();
      const phoneMatches = new Map();
      for (const user of users) {
        if (user.email) {
          const key = user.email.toLowerCase();
          emailMatches.set(key, emailMatches.has(key) ? null : user.id);
        }
        if (user.phone) phoneMatches.set(user.phone, user.id);
      }

      const userIds = new Set();
      const resolved = prepared.map(({ rowNumber, email, phone, reason }) => {
        if (reason) return { rowNumber, status: "failed", reason };

        const emailUser = emailMatches.get(email);
        const phoneUser = phoneMatches.get(phone);
        if (emailUser === null) {
          return { rowNumber, status: "failed", reason: "Multiple accounts match this email address." };
        }
        if (emailUser && phoneUser && emailUser !== phoneUser) {
          return { rowNumber, status: "failed", reason: "Email and phone match different users." };
        }

        const userId = emailUser ?? phoneUser;
        if (!userId) {
          return { rowNumber, status: "failed", reason: "No registered user matches the email or phone." };
        }
        if (userIds.has(userId)) return { rowNumber, status: "duplicate" };

        userIds.add(userId);
        return { rowNumber, userId };
      });

      const inserted = await insertGroupMemberships(groupId, userIds);

      const addedUserIds = new Set(inserted.map(({ userId }) => userId));
      const summary = { added: 0, skipped: 0, duplicate: 0, failed: 0 };
      const results = resolved.map(({ rowNumber, userId, status, reason }) => {
        const outcome = status ?? (addedUserIds.has(userId) ? "added" : "skipped");
        summary[outcome]++;
        return reason ? { rowNumber, status: outcome, reason } : { rowNumber, status: outcome };
      });

      return { ...summary, results };
    }

async function bulkAssignUsersByIdentifiers(groupId, identifiers) {
      const rows = identifiers.map((identifier, index) => ({
        rowNumber: index + 1,
        [identifier.includes("@") ? "email" : "phone"]: identifier,
      }));
      const result = await bulkAssignUsersByRows(groupId, rows);
      if (!result) throw new Error("Group not found");

      return { added: result.added, skipped: result.skipped, notFound: result.failed };
    }

module.exports = {
      createGroup,
      getAllGroups,
      getGroupById,
      addUserToGroup,
      removeUserFromGroup,
      getGroupMembers,
      deleteGroup,
      updateGroup,
      bulkAssignUsersByIds,
      bulkAssignUsersByIdentifiers,
      bulkAssignUsersByRows,
    };
