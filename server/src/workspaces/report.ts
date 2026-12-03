/** `holt-admin workspaces audit`: every clone in the folder, checked and printed. */
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AuditFinding } from "@holt/shared";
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
 * "all clean".
 */
export async function auditWorkspaces(dir: string): Promise<CloneReport[]> {
  // `resolve` drops a trailing slash, which would make lstat follow a symlink.
  if (!(await lstat(resolve(dir))).isDirectory()) {
    throw new Error(`${cleanAuditText(dir)} is not a real directory`);
  }
  const names = (await readdir(dir)).sort();
  const reports: CloneReport[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const stats = await lstat(path);
    const report = (detail: string): void => {
      reports.push({
        name: cleanAuditText(name),
        findings: [{ kind: "git_dir", path: cleanAuditText(path), detail }],
      });
    };
    if (name === ".git") {
      report("makes the folder of the clones a repository itself");
    } else if (stats.isSymbolicLink()) {
      report("is a symlink, not a clone");
    } else if (!stats.isDirectory() && BARE_REPOSITORY_FILES.has(name)) {
      report("could make git take the folder of the clones for a bare repository");
    } else if (stats.isDirectory()) {
      reports.push({ name: cleanAuditText(name), findings: (await auditClone(path)).findings });
    }
  }
  return reports;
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
