import { z } from "zod";

export const changesScopeSchema = z.enum(["everything", "uncommitted"]);
export const changeIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const changeFileSchema = z.strictObject({
  id: changeIdSchema,
  version: changeIdSchema,
  path: z.string(),
  old_path: z.string().nullable(),
  status: z.enum(["A", "D", "M", "R", "T", "C"]),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  binary: z.boolean(),
  link: z.boolean(),
  submodule: z.boolean(),
});
export const changesListSchema = z.strictObject({
  state: z.literal("ok"),
  files: z.array(changeFileSchema),
});
export const changeDetailSchema = z.strictObject({
  state: z.enum(["ok", "binary", "too_large"]),
  version: changeIdSchema,
  patch: z.string(),
  text: z.string().nullable(),
});
export const changesUnavailableSchema = z.strictObject({
  state: z.enum(["clone_missing", "base_missing", "file_missing"]),
});

export type ChangesScope = z.infer<typeof changesScopeSchema>;
export type ChangeFile = z.infer<typeof changeFileSchema>;
export type ChangeDetail = z.infer<typeof changeDetailSchema>;
