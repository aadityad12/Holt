/** `holt-admin workspaces audit`: every clone in the folder, checked and printed. */
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AuditFinding } from "@holt/shared";
import { auditClone, cleanAuditText } from "./audit-clone.js";

export interface CloneReport {
  name: string;
  findings: AuditFinding[];
}

/**
 * Checks everything in `dir`. A plain file is not a clone and is passed over,
 * unless it is a `.git`, which git would find from any folder below. Throws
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
