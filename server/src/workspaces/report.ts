/** `holt-admin workspaces audit`: every clone in the folder, checked and printed. */
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isProjectId, type AuditFinding } from "@holt/shared";
import { auditClone, cleanAuditText } from "./audit-clone.js";

/** What git looks for in a folder to take it for a repository with no `.git`. */
const BARE_REPOSITORY_FILES: ReadonlySet<string> = new Set(["HEAD", "commondir", "config"]);

export interface CloneReport {
  name: string;
  findings: AuditFinding[];
}

/**
 * Checks everything in `dir`. A plain file is not a clone and is passed over,
 * unless it is one that would make git take `dir` itself, or any folder below,
 * for a repository: `.git`, `HEAD`, `commondir` or `config`. Throws
 * when `dir` cannot be read or is not a real folder, so that is never taken for
 * "all clean". The folder is held open, and each clone looked up in it by name.
 */
export async function auditWorkspaces(dir: string): Promise<CloneReport[]> {
  const notFolder = `${cleanAuditText(dir)} is not a real directory`;
  // `resolve` drops a trailing slash, which would make lstat follow a symlink.
  if (!(await lstat(resolve(dir))).isDirectory()) {
    throw new Error(notFolder);
  }
  const handle = await open(
    resolve(dir),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const held = `/proc/self/fd/${handle.fd}`;
    const names = (await readdir(held)).sort();
    const reports: CloneReport[] = [];
    for (const name of names) {
      const path = join(dir, name);
      const at = `${held}/${name}`;
      const report = (kind: AuditFinding["kind"], detail: string): void => {
        reports.push({
          name: cleanAuditText(name),
          findings: [{ kind, path: cleanAuditText(path), detail }],
        });
      };
      let stats;
      try {
        stats = await lstat(at);
      } catch (error) {
        // It went away, or its name is not UTF-8.
        const code = (error as NodeJS.ErrnoException).code ?? "error";
        report("unreadable", `could not be checked (${code})`);
        continue;
      }
      if (name === ".git") {
        report("git_dir", "makes the folder of the clones a repository itself");
      } else if (stats.isSymbolicLink()) {
        report("git_dir", "is a symlink, not a clone");
      } else if (!stats.isDirectory() && BARE_REPOSITORY_FILES.has(name)) {
        report("git_dir", "could make git take the folder of the clones for a bare repository");
      } else if (stats.isDirectory()) {
        // The folder of a project with no repository, named by its id.
        const { findings } = await auditClone(path, { openAt: at, plain: isProjectId(name) });
        reports.push({ name: cleanAuditText(name), findings });
      }
    }
    return reports;
  } finally {
    await handle.close();
  }
}

export function formatReports(reports: readonly CloneReport[]): string {
  const lines: string[] = [];
  for (const { name, findings } of reports) {
    if (findings.length === 0) {
      lines.push(`PASS ${name}`);
      continue;
    }
    lines.push(`FAIL ${name}: ${findings.length} finding(s)`);
    for (const finding of findings) {
      const key = finding.key === undefined ? "" : ` ${finding.key}`;
      lines.push(`  ${finding.kind} ${finding.path}${key}: ${finding.detail}`);
    }
  }
  return lines.map((line) => `${line}\n`).join("");
}
