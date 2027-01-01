import { z } from "zod";
import { githubLabelSchema, githubPersonSchema, pullMessageSchema } from "./pulls.js";

/** The largest file the editor opens, in bytes. The same as in `agentctl`. */
export const MAX_EDIT_BYTES = 1024 * 1024;
/** A path inside the clone. `agentctl` checks each part of it again. */
export const editPathSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (path) =>
      !/[\p{Cc}\\]/u.test(path) &&
      path.split("/").every((part) => !["", ".", "..", ".git"].includes(part.toLowerCase())),
  );
export const fileVersionSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** `GET /api/sessions/:id/files`: the clone's files, without those git ignores. */
export const fileListSchema = z.strictObject({
  state: z.literal("ok"),
  paths: z.array(z.string()),
  /** There are more than are listed. */
  cut: z.boolean(),
});

/** `GET /api/sessions/:id/file?path=`. */
export const fileContentSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ok"),
    version: fileVersionSchema,
    text: z.string(),
    /** Why it cannot be changed here, when it cannot. */
    read_only: z.string().nullable(),
  }),
  z.strictObject({ state: z.enum(["missing", "binary", "too_large", "not_file"]) }),
]);

/** `PUT /api/sessions/:id/file`. `version` is the one the text was made from. */
export const saveFileRequestSchema = z.strictObject({
  path: editPathSchema,
  version: fileVersionSchema,
  text: z.string().max(MAX_EDIT_BYTES),
});
export const saveFileResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("saved"), version: fileVersionSchema }),
  /** `conflict`: somebody else has changed the file since that version. */
  z.strictObject({ state: z.enum(["conflict", "missing", "binary", "too_large", "not_file"]) }),
]);

export type FileList = z.infer<typeof fileListSchema>;
export type FileContent = z.infer<typeof fileContentSchema>;
export type SaveFileRequest = z.infer<typeof saveFileRequestSchema>;
export type SaveFileResponse = z.infer<typeof saveFileResponseSchema>;

/** `GET /api/scout/issues/:owner/:repo/:number`: an issue as GitHub has it. Its text is Markdown. */
export const issueResponseSchema = z.object({
  key: z.string(),
  /** GitHub counts both together: this number is a pull request. */
  is_pull: z.boolean(),
  url: z.string().startsWith("https://github.com/"),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  /** Why it was closed, where GitHub says so. */
  closed_as: z.enum(["completed", "not_planned", "duplicate"]).nullable(),
  updated_at: z.string(),
  labels: z.array(githubLabelSchema),
  assignees: z.array(githubPersonSchema),
  /** What opened it, then the comments, oldest first. */
  messages: z.array(pullMessageSchema),
  messages_cut: z.boolean(),
  read_at: z.string(),
});
export type IssueResponse = z.infer<typeof issueResponseSchema>;
