/** The notes the owner writes once and Holt gives to the model of each chat they apply to. */
import { z } from "zod";
import { isProjectId } from "./projects.js";

export type ContextScope = "about" | "work" | `project/${string}`;

export const contextScopeSchema = z.custom<ContextScope>(
  (value) =>
    value === "about" ||
    value === "work" ||
    (typeof value === "string" && value.startsWith("project/") && isProjectId(value.slice(8))),
  { error: "must be about, work or project/<id>" },
);

/** How much a note may hold, in UTF-8 bytes. */
export const contextLimit = (scope: ContextScope): number =>
  scope === "about" ? 1000 : scope === "work" ? 2000 : 4000;

/**
 * The notes a chat gets. What the owner says about themselves stays out of every repository, also
 * their own: what an agent writes there can become public.
 */
export function contextScopes(chat: {
  repo: string | null;
  projectId: string | null;
}): ContextScope[] {
  return [
    ...(chat.repo === null ? (["about"] as const) : []),
    "work",
    ...(chat.projectId === null ? [] : ([`project/${chat.projectId}`] as const)),
  ];
}

export const contextNoteSchema = z.strictObject({
  scope: contextScopeSchema,
  text: z.string(),
  /** Counts the changes: 0 for a note that was never written. */
  rev: z.number().int().nonnegative(),
});

/** `GET /api/context`: every note that was written. */
export const contextResponseSchema = z.strictObject({ notes: z.array(contextNoteSchema) });
/** `PUT /api/context`: the whole note, with the `rev` that was read. An empty text removes it. */
export const saveContextRequestSchema = contextNoteSchema;
/** The saved note; beside an `error` of status 409, the one that is there instead. */
export const contextNoteResponseSchema = z.object({ note: contextNoteSchema });

export type ContextNote = z.infer<typeof contextNoteSchema>;
