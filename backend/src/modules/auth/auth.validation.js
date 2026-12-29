// Request validation schemas (Zod) for auth module endpoints.
// Exports `registerProfileSchema` used by `auth.controller.registerProfile`.

const { z } = require("zod");

const optionalTextField = z
  .string()
  .nullable()
  .optional()
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    const trimmed = val.trim();
    return trimmed.length === 0 ? null : trimmed;
  });

const registerProfileSchema = z.object({
  fullName: z.string().min(2),
  gender: z.string(),
  collegeName: optionalTextField,
  rollNumber: optionalTextField,
  email: z.string().email("Invalid email address"),
});

const updateProfileSchema = z.object({
  fullName: z.string().min(2).optional(),
  gender: z.string().optional(),
  collegeName: optionalTextField,
  rollNumber: optionalTextField,
  email: z.string().email("Invalid email address").optional(),
});

module.exports = {
  registerProfileSchema,
  updateProfileSchema,
};
