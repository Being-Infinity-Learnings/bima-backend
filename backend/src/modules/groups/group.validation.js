const { z } = require("zod");

const createGroupSchema = z.object({
  name: z
    .string()
    .min(1, "Group name is required")
    .max(100, "Group name cannot exceed 100 characters"),

  description: z
    .string()
    .max(500, "Description cannot exceed 500 characters")
    .optional(),
});

const updateGroupSchema = z.object({
  name: z
    .string()
    .min(1, "Group name is required")
    .max(100, "Group name cannot exceed 100 characters")
    .optional(),

  description: z
    .string()
    .max(500, "Description cannot exceed 500 characters")
    .optional(),
});

const MAX_BULK_ASSIGNMENT_ROWS = 2000;

const bulkAssignRowsSchema = z.strictObject({
  rows: z
    .array(
      z.strictObject({
        rowNumber: z.number().int().positive(),
        email: z.string().optional(),
        phone: z.string().optional(),
      }),
    )
    .min(1, "Provide at least one upload row")
    .max(
      MAX_BULK_ASSIGNMENT_ROWS,
      `Upload at most ${MAX_BULK_ASSIGNMENT_ROWS} rows at a time`,
    )
    .refine(
      (rows) =>
        new Set(rows.map(({ rowNumber }) => rowNumber)).size === rows.length,
      "Upload row numbers must be unique",
    ),
});

const bulkAssignmentEmailSchema = z.email().max(254);

module.exports = {
  createGroupSchema,
  updateGroupSchema,
  bulkAssignRowsSchema,
  bulkAssignmentEmailSchema,
  MAX_BULK_ASSIGNMENT_ROWS,
};
