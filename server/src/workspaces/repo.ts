/** Names of projects and their folders, checked as `deploy/files/agentctl` checks them. */

/** Where every project is cloned once, as `<owner>__<repo>` (the `/contribute` skill's layout). */
export const DEFAULT_CONTRIB_DIR = "/srv/agent/oss-contrib";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_NAME_CHARS = 100;

/** True for `owner/repo` where neither part is `.`, `..` or starts with `-`. */
export function isWorkspaceRepo(value: unknown): value is string {
  if (typeof value !== "string" || !REPO_PATTERN.test(value)) {
    return false;
  }
  return value
    .split("/")
    .every(
      (part) =>
        part !== "." && part !== ".." && !part.startsWith("-") && part.length <= MAX_NAME_CHARS,
    );
}

/** True when `url` is the github.com address of `repo`, in any case, with or without `.git`. */
export function isCloneOf(url: string | null, repo: string): boolean {
  const address = `https://github.com/${repo}`.toLowerCase();
  const found = url?.toLowerCase();
  return found === address || found === `${address}.git`;
}

/** The folder name of a project's clone. */
export function cloneFolderName(repo: string): string {
  return repo.replace("/", "__");
}
