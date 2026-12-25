import { z } from "zod";
import { chatPermissionSchema } from "./permissions.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

/** A project is named `project-` and eight hex digits; so is the folder of one with no repository. */
export const PROJECT_ID_RE = /^project-[0-9a-f]{8}$/;
/** A separate copy of a project's repository, and its folder. */
export const COPY_ID_RE = /^copy-[0-9a-f]{8}$/;

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && PROJECT_ID_RE.test(value);
}

export function isCopyId(value: unknown): value is string {
  return typeof value === "string" && COPY_ID_RE.test(value);
}

export const PROJECT_NAME_LIMIT = 80;
/** Control characters, line breaks and marks that turn the text around are refused. */
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
export const projectNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_NAME_LIMIT)
  .refine((name) => !UNPRINTABLE.test(name), { error: "must be plain text" });

const REPO_PART = "[A-Za-z0-9_.-]{1,100}";
const REPO_RE = new RegExp(`^${REPO_PART}/${REPO_PART}$`);
/** `owner/repo` on GitHub. Neither part is `.` or `..`, or starts with `-`. */
export function isProjectRepo(value: string): boolean {
  return REPO_RE.test(value) && value.split("/").every((part) => !/^(?:\.{1,2}$|-)/.test(part));
}

/** What a chat says of the project it is in. The name is the owner's own text. */
export const projectRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** `owner/repo`; null for a project that is only a folder. */
  repo: z.string().nullable(),
});

export const projectSchema = projectRefSchema.extend({
  dir: z.string(),
  created_at: z.string(),
  /** The mode its chats run in; null while the Scout data does not say. */
  chat_mode: z.enum(["draft", "pair", "own"]).nullable().optional(),
  /** The permission level a new chat starts at. */
  default_permission: chatPermissionSchema.optional(),
});

/** `POST /api/projects`: a public GitHub repository, or an empty folder with a name. */
export const createProjectRequestSchema = z.union([
  z.strictObject({ repo: z.string().refine(isProjectRepo, { error: "must be owner/repo" }) }),
  z.strictObject({ name: projectNameSchema }),
]);

export const renameProjectRequestSchema = z.strictObject({ name: projectNameSchema });

/** `POST /api/projects/:id/remove`. The folder stays unless `delete_files` is set. */
export const removeProjectRequestSchema = z.strictObject({
  delete_files: z.literal(true).optional(),
  /** Delete also what is not committed or not on GitHub. */
  confirm_unsaved: z.literal(true).optional(),
});

/** `POST /api/projects/:id/copies/:copy/delete`. */
export const deleteCopyRequestSchema = z.strictObject({
  confirm_unsaved: z.literal(true).optional(),
});

/** `unknown`: the copy could not be checked, which is not the same as clean. */
export const copyStateSchema = z.enum(["clean", "unsaved", "unknown"]);

export const projectCopySchema = z.object({
  id: z.string(),
  created_at: z.string(),
  state: copyStateSchema,
  /** The checked-out branch, with odd characters replaced. */
  branch: z.string().nullable(),
  /** The newest chat that worked in it, and whether it is still running. */
  session_id: z.string().nullable(),
  in_use: z.boolean(),
});

export const boardStateSchema = z.enum([
  "working",
  "waiting",
  "command_running",
  "idle",
  "paused",
  "resting",
]);

/** What one chat of a project works on. Everything but the ids is text of an agent or a chat. */
export const boardChatSchema = z.object({
  session_id: z.string(),
  title: z.string(),
  /** The first line of the owner's newest message, when it says more than the title. */
  goal: z.string().nullable(),
  state: boardStateSchema,
  branch: z.string().nullable(),
  /** The first changed files; null when they are not known. */
  files: z.array(z.string()).nullable(),
  file_count: z.number().int().nonnegative(),
  /** Files another chat on the board changed too. */
  shared_files: z.array(z.string()),
});

/** Pairs of chats that were on the board together, and how many changed the same file. */
export const boardPairsSchema = z.object({
  pairs: z.number().int().nonnegative(),
  same_file: z.number().int().nonnegative(),
});

/** `GET /api/projects/:id/board`. */
export const projectBoardResponseSchema = z.object({
  chats: z.array(boardChatSchema),
  /** Whether agents are given the board and may write to each other. */
  messages_on: z.boolean(),
  message_count: z.number().int().nonnegative(),
  with_messages: boardPairsSchema,
  without_messages: boardPairsSchema,
});

/** `GET /api/projects`. */
export const projectsResponseSchema = z.object({ projects: z.array(projectSchema) });
/** `POST /api/projects` and `PATCH /api/projects/:id`. */
export const projectResponseSchema = z.object({ project: projectSchema });
/** `GET /api/projects/:id/copies`. */
export const projectCopiesResponseSchema = z.object({ copies: z.array(projectCopySchema) });
export const projectOkResponseSchema = z.object({ ok: z.literal(true) });
/** A refusal. `unsaved` asks for the same request again with `confirm_unsaved`. */
export const projectErrorSchema = z.object({ error: z.string(), unsaved: z.boolean().optional() });

export type ProjectRef = z.infer<typeof projectRefSchema>;
export type ProjectDto = z.infer<typeof projectSchema>;
export type ProjectCopyDto = z.infer<typeof projectCopySchema>;
export type CopyState = z.infer<typeof copyStateSchema>;
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;
export type RemoveProjectRequest = z.infer<typeof removeProjectRequestSchema>;
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;
export type ProjectCopiesResponse = z.infer<typeof projectCopiesResponseSchema>;
export type BoardState = z.infer<typeof boardStateSchema>;
export type BoardChat = z.infer<typeof boardChatSchema>;
export type ProjectBoardResponse = z.infer<typeof projectBoardResponseSchema>;
