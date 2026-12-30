/**
 * Whether the owner shell may be opened now: it is turned on, the sign-in is
 * fresh, and the clone the owner is about to work in has no git traps. The same
 * check answers `GET /api/owner-shell` and guards every WebSocket.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  isSessionId,
  type AuditFinding,
  type OwnerShellClone,
  type OwnerShellRefusal,
  type OwnerShellResponse,
} from "@holt/shared";
import type { HoltConfig } from "../config.js";
import { auditClone, type CloneAudit } from "../workspaces/audit-clone.js";
import { isWorkspaceRepo } from "../workspaces/repo.js";

/** How far in the future a sign-in may claim to be made before it is not believed. */
const CLOCK_SKEW_MS = 60_000;
/** The most findings of one clone a refusal lists. */
const MAX_LISTED_FINDINGS = 20;
/** Short TTL for reusing an audit across preflight -> WS preValidation -> WS open. */
const AUDIT_CACHE_TTL_MS = 5_000;

function cloneStatStamp(dir: string, plain: boolean): string | null {
  const paths = plain
    ? [dir]
    : [
        dir,
        join(dir, ".git"),
        join(dir, ".git", "config"),
        join(dir, ".git", "hooks"),
        join(dir, ".git", "HEAD"),
      ];
  const parts: string[] = [];
  for (const path of paths) {
    try {
      const st = lstatSync(path);
      parts.push(`${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        parts.push("missing");
      } else {
        return null;
      }
    }
  }
  return parts.join("|");
}

export interface CloneRecord {
  /** The repository, or the project's id for a folder that has none. */
  repo: string;
  dir: string;
  /** A project's folder with no repository: it need not be a clone. */
  plain?: true;
}

/** The clones Holt recorded. `WorkspaceManager` is one. */
export interface CloneDirectory {
  clone(repo: string): CloneRecord | undefined;
  clones(): CloneRecord[];
}

export interface OwnerShellChecksOptions {
  config: HoltConfig["owner_shell"];
  clones: CloneDirectory;
  /** The folder an agent session works in, or undefined when it has none to open. */
  sessionFolder: (sessionId: string) => CloneRecord | undefined;
  /** Scans one clone for git traps. Defaults to `auditClone`; tests may replace it. */
  audit?: (dir: string, repo: string, plain: boolean) => Promise<CloneAudit>;
  now?: () => number;
  logger?: { warn: (fields: object, message: string) => void };
}

/** Which clone the request is about, from its query. */
export interface OwnerShellTarget {
  sessionId?: unknown;
  repo?: unknown;
}

export type OwnerShellCheck =
  | { ok: true; body: OwnerShellResponse; sessionId: string | null; repo: string | null }
  | { ok: false; status: 400 | 403 | 404; refusal: OwnerShellRefusal; repo: string | null };

type Refused = Extract<OwnerShellCheck, { ok: false }>;

function refused(
  status: Refused["status"],
  code: OwnerShellRefusal["code"],
  error: string,
  extra: { repo?: string; clones?: OwnerShellRefusal["clones"] } = {},
): Refused {
  return {
    ok: false,
    status,
    refusal: { code, error, ...(extra.clones === undefined ? {} : { clones: extra.clones }) },
    repo: extra.repo ?? null,
  };
}

export class OwnerShellChecks {
  private readonly now: () => number;
  private readonly audit: NonNullable<OwnerShellChecksOptions["audit"]>;
  private readonly customAudit: boolean;
  private readonly auditCache = new Map<
    string,
    { at: number; stamp: string | null; findings: AuditFinding[] }
  >();

  constructor(private readonly options: OwnerShellChecksOptions) {
    this.now = options.now ?? Date.now;
    this.customAudit = options.audit !== undefined;
    this.audit =
      options.audit ??
      ((dir, repo, plain) => auditClone(dir, plain ? { plain } : { expectedRepo: repo }));
  }

  get enabled(): boolean {
    return this.options.config.enabled;
  }

  get unixUser(): string {
    return this.options.config.unix_user;
  }

  /**
   * True when a sign-in the box vouched for at `verifiedAt` (the session's
   * `verified_at`, never its `created_at`) is too old to open the shell, or
   * cannot be dated.
   */
  stale(verifiedAt: string): boolean {
    const age = this.now() - Date.parse(verifiedAt);
    const limit = this.options.config.max_session_age_hours * 60 * 60 * 1000;
    return !(age >= -CLOCK_SKEW_MS && age < limit);
  }

  async check(
    verifiedAt: string,
    target: OwnerShellTarget,
    options: { fresh?: boolean } = {},
  ): Promise<OwnerShellCheck> {
    if (!this.enabled) {
      return refused(404, "disabled", "the owner shell is turned off");
    }
    if (this.stale(verifiedAt)) {
      const hours = this.options.config.max_session_age_hours;
      return refused(
        403,
        "stale_sign_in",
        `This sign-in is older than ${hours} hours. Pair this browser again with a fresh pairing code from the box (holt-admin pair) to open the owner shell.`,
      );
    }
    const found = this.targets(target);
    if (!found.ok) {
      return found;
    }
    const bad: NonNullable<OwnerShellRefusal["clones"]> = [];
    const clean: OwnerShellClone[] = [];
    // One at a time: each walks a whole clone.
    for (const { repo, dir, plain } of found.clones) {
      const findings = await this.findings(dir, repo, plain === true, options.fresh === true);
      if (findings.length === 0) {
        clean.push({ repo, path: dir });
      } else {
        bad.push({ repo, path: dir, findings: findings.slice(0, MAX_LISTED_FINDINGS) });
      }
    }
    if (bad.length > 0) {
      const names = bad.map((clone) => clone.repo).join(", ");
      return refused(
        403,
        "clone_findings",
        `The owner shell stays closed: the trap audit found problems in the clone of ${names}. Deal with them over SSH (holt-admin workspaces audit), then try again.`,
        { clones: bad, ...(found.repo === null ? {} : { repo: found.repo }) },
      );
    }
    return {
      ok: true,
      sessionId: found.sessionId,
      repo: found.repo,
      body: {
        unix_user: this.unixUser,
        max_session_age_hours: this.options.config.max_session_age_hours,
        clone_path: found.repo === null ? null : (clean[0]?.path ?? null),
        clones: clean,
      },
    };
  }

  /** The clones a request is about. With none named, every clone, so naming none skips nothing. */
  private targets(
    target: OwnerShellTarget,
  ): { ok: true; clones: CloneRecord[]; repo: string | null; sessionId: string | null } | Refused {
    const { sessionId, repo } = target;
    if (sessionId !== undefined && repo !== undefined) {
      return refused(400, "bad_request", "name a session or a repository, not both");
    }
    let clone: CloneRecord | undefined;
    if (sessionId !== undefined) {
      if (!isSessionId(sessionId)) {
        return refused(400, "bad_request", "bad session id");
      }
      clone = this.options.sessionFolder(sessionId);
      if (clone === undefined) {
        return refused(404, "not_found", "no such session, or it has no project folder");
      }
    } else if (repo !== undefined) {
      if (!isWorkspaceRepo(repo)) {
        return refused(400, "bad_request", "bad repository name");
      }
      clone = this.options.clones.clone(repo);
      if (clone === undefined) {
        return refused(404, "not_found", "there is no clone of that project");
      }
    } else {
      return { ok: true, clones: this.options.clones.clones(), repo: null, sessionId: null };
    }
    return {
      ok: true,
      clones: [clone],
      repo: clone.repo,
      sessionId: typeof sessionId === "string" ? sessionId : null,
    };
  }

  /** A clone that cannot be checked counts as one with a finding. */
  private async findings(
    dir: string,
    repo: string,
    plain: boolean,
    fresh = false,
  ): Promise<AuditFinding[]> {
    const key = `${dir}\0${repo}\0${plain ? "1" : "0"}`;
    const nowMs = this.now();
    const cached = this.auditCache.get(key);
    const stamp = this.customAudit ? null : cloneStatStamp(dir, plain);
    const canReuse =
      cached !== undefined &&
      nowMs - cached.at < AUDIT_CACHE_TTL_MS &&
      (!fresh || (!this.customAudit && stamp !== null && cached.stamp === stamp)) &&
      (this.customAudit || (stamp !== null && cached.stamp === stamp));
    if (canReuse) {
      return cached.findings;
    }
    try {
      const found = (await this.audit(dir, repo, plain)).findings;
      if (this.auditCache.size >= 64) this.auditCache.clear();
      this.auditCache.set(key, { at: nowMs, stamp, findings: found });
      return found;
    } catch (error) {
      this.auditCache.delete(key);
      this.options.logger?.warn({ err: error }, "a clone could not be audited");
      return [{ kind: "unreadable", path: dir, detail: "could not be checked" }];
    }
  }
}
