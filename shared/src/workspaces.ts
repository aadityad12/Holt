import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

const MAX_REF_CHARS = 255;

/**
 * Sanitizes a branch name from a clone for display: control, bidirectional and
 * other invisible characters are replaced, and a long one is cut. Replaced and
 * not removed, so a changed name does not read as another branch.
 */
export function sanitizeRefName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "\uFFFD");
  return clean.length <= MAX_REF_CHARS ? clean : `${clean.slice(0, MAX_REF_CHARS - 1)}…`;
}

/** What `agentctl workspace-status` prints (exact raw ref names preserved). */
export const workspaceStatusSchema = z.object({
  exists: z.boolean(),
  /** The clone folder's name as spelled on disk; absent when there is no clone. */
  dir_name: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
  /**
   * The one `remote.origin.url` of the clone, when it is a plain github.com
   * address. null when it is missing, there are several, it is another kind of
   * address or there is no clone.
   */
  origin_url: z.string().nullable(),
  /** The checked-out branch; null when HEAD is detached or there is no clone. */
  branch: z.string().nullable(),
  dirty: z.boolean(),
  /** Local branches with commits that no remote-tracking ref reaches. */
  unpushed_branches: z.array(z.string()),
  /** HEAD is detached at a commit that no remote-tracking ref reaches. */
  detached_unpushed: z.boolean().optional(),
  /** There is stashed work. */
  stashed: z.boolean().optional(),
  /** The commit HEAD is at; null for a clone with none. */
  head: z.string().nullable().optional(),
  /** Each local branch with the commit it is at. */
  branch_heads: z.record(z.string(), z.string()).optional(),
  /** SHA-256 of the work tree's `git status --porcelain=v2 -z`; null with no clone. */
  porcelain_sha256: z.string().nullable().optional(),
  default_branch: z.string().nullable(),
  size_kb: z.number().int().nonnegative(),
});

/** Sanitizes branch names in a `WorkspaceStatus` before displaying them in the UI. */
export function sanitizeWorkspaceStatus(status: WorkspaceStatus): WorkspaceStatus {
  // What the sessions compare a clone by is not for the UI.
  const shown: WorkspaceStatus = { ...status };
  delete shown.head;
  delete shown.branch_heads;
  delete shown.porcelain_sha256;
  return {
    ...shown,
    branch: status.branch === null ? null : sanitizeRefName(status.branch),
    unpushed_branches: status.unpushed_branches.map(sanitizeRefName),
    default_branch: status.default_branch === null ? null : sanitizeRefName(status.default_branch),
  };
}

/**
 * `hook`: something in a hooks folder. `config`: a git setting that can run a
 * program or send a push elsewhere. `include`: an included config file that
 * cannot be trusted. `git_dir`: the repository is not laid out as a plain
 * clone. `unreadable`: part of the clone could not be checked. `limit`: there
 * was more than the scan covers.
 */
export const auditFindingKindSchema = z.enum([
  "hook",
  "config",
  "include",
  "git_dir",
  "unreadable",
  "limit",
]);

/** One git trap in a clone. Text comes from the clone, with control characters replaced. */
export const auditFindingSchema = z.object({
  kind: auditFindingKindSchema,
  path: z.string(),
  /** The git config key, such as `core.fsmonitor`, when the finding is a setting. */
  key: z.string().optional(),
  detail: z.string(),
});

/** The one piece of work allowed per folder at a time. */
export const activeSessionSchema = z.object({ id: z.string(), key: z.string() });

export const workspaceSummarySchema = z.object({
  repo: z.string(),
  dir: z.string(),
  created_at: z.string(),
  last_used_at: z.string(),
  /** null when the clone's state could not be read. */
  status: workspaceStatusSchema.nullable(),
  active_session: activeSessionSchema.nullable(),
  size_kb: z.number().int().nonnegative().nullable(),
  /** null when the server cannot read the clone, so it was not checked. */
  audit_findings: z.array(auditFindingSchema).nullable(),
});

/** `GET /api/workspaces`. */
export const workspacesResponseSchema = z.object({
  workspaces: z.array(workspaceSummarySchema),
});

export type WorkspaceStatus = z.infer<typeof workspaceStatusSchema>;
export type AuditFindingKind = z.infer<typeof auditFindingKindSchema>;
export type AuditFinding = z.infer<typeof auditFindingSchema>;
export type ActiveSessionDto = z.infer<typeof activeSessionSchema>;
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;
export type WorkspacesResponse = z.infer<typeof workspacesResponseSchema>;
