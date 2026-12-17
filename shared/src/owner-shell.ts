import { z } from "zod";
import { auditFindingSchema } from "./workspaces.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

/**
 * The owner shell: a terminal that runs as the owner's own login user.
 * `GET /api/owner-shell` answers whether it may be opened now, and
 * `GET /ws/owner-shell` opens it, after the same checks, with the terminal
 * protocol of terminal.ts. Both take `?sessionId=` or `?repo=` to name the
 * clone that is checked; with neither, every clone is.
 */

/** A project's clone, as the shell's banner lists it. */
export const ownerShellCloneSchema = z.object({ repo: z.string(), path: z.string() });

/** `GET /api/owner-shell` when the shell may be opened. */
export const ownerShellResponseSchema = z.object({
  /** The Linux user the shell runs as. */
  unix_user: z.string(),
  max_session_age_hours: z.number().positive(),
  /** The clone of the named session or project. null when none was named. */
  clone_path: z.string().nullable(),
  /** The clones that were checked and have no findings. */
  clones: z.array(ownerShellCloneSchema),
});

export const OWNER_SHELL_REFUSAL_CODES = [
  /** `[owner_shell] enabled = false`. Answered 404. */
  "disabled",
  /** The sign-in is older than `max_session_age_hours`. */
  "stale_sign_in",
  /** A clone has git traps (or could not be checked). */
  "clone_findings",
  /** The request came over the agent socket, or carries no signed-in browser. */
  "forbidden",
  /** No such session or clone. */
  "not_found",
  /** The query does not name one session or project. */
  "bad_request",
] as const;

export const ownerShellRefusalSchema = z.object({
  /** A sentence that is safe to show. */
  error: z.string(),
  code: z.enum(OWNER_SHELL_REFUSAL_CODES),
  /** With `clone_findings`: the clones that have findings. */
  clones: z
    .array(ownerShellCloneSchema.extend({ findings: z.array(auditFindingSchema) }))
    .optional(),
});

export type OwnerShellClone = z.infer<typeof ownerShellCloneSchema>;
export type OwnerShellResponse = z.infer<typeof ownerShellResponseSchema>;
export type OwnerShellRefusalCode = (typeof OWNER_SHELL_REFUSAL_CODES)[number];
export type OwnerShellRefusal = z.infer<typeof ownerShellRefusalSchema>;
