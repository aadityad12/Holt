/**
 * Does a request name an action the guard blocks? The guard (deploy/files/holt-guard-hook,
 * guard.py) refuses a GitHub write and `git push` for the agent whatever the owner
 * answers here, so the decision card says so: approving cannot make it work.
 *
 * This reads text the way the guard does, loosely: the words `gh` and a write word
 * anywhere in it, or `git` and `push`, count. A harmless command that only mentions
 * them is flagged too, and that is the right way to be wrong. The note changes only
 * what the owner is told. It never lets anything through and never blocks anything.
 */

const word = (...names: string[]): RegExp =>
  new RegExp(String.raw`(?<![\w.-])(?:${names.join("|")})(?![\w.-])`, "i");

const GH = word(String.raw`gh(?:\.exe)?`);
const GH_WRITE = word(
  "create",
  "new",
  "comment",
  "review",
  "merge",
  "close",
  "reopen",
  "edit",
  "delete",
  "fork",
  "ready",
  "lock",
  "unlock",
  "transfer",
  "archive",
  "unarchive",
  "rename",
  "sync",
  "set",
  "upload",
  "enable",
  "disable",
  "cancel",
  "rerun",
  "pin",
  "unpin",
  "develop",
  "remove",
  "revert",
  "update-branch",
  "approve",
  "login",
  "logout",
  "refresh",
  "stop",
  "link",
  "unlink",
  "copy",
  "secret",
  "variable",
  "ssh-key",
  "gpg-key",
  "deploy-key",
);
const GH_WORKFLOW = word("workflow");
const RUN = word("run");
const GH_API = word("api");
const GH_API_METHOD = /(?<![\w-])(?:-[A-Za-z]*?X|--method)(?:[\s=]+|(?=\S))([^\s;&|()<>]*)/g;
const GH_API_BODY = /(?<![\w-])(?:-[ih]*[fF]|--(?:field|raw-field|input)(?![\w-]))/;
const GIT = word(String.raw`git(?:\.exe)?`);
const PUSH = word("push");
const PUSH_PROGRAMS = word("git-push", String.raw`(?:git-)?(?:send-pack|http-push|receive-pack)`);

/** The longest text read; a longer one is flagged unread, as the guard blocks it. */
const MAX_TEXT = 100_000;

function ghApiWrites(text: string): boolean {
  const methods = [...text.matchAll(GH_API_METHOD)].map((match) =>
    (match[1] ?? "").replace(/['"\\=]/g, "").toUpperCase(),
  );
  if (methods.some((method) => method !== "GET")) return true;
  return (GH_API_BODY.test(text) && methods.length === 0) || /mutation/i.test(text);
}

/** True when `text` mentions a GitHub write or a push, which the guard blocks. */
export function mentionsGuardedAction(text: string): boolean {
  if (text.length > MAX_TEXT) return true;
  if (GIT.test(text) && PUSH.test(text)) return true;
  if (PUSH_PROGRAMS.test(text)) return true;
  if (!GH.test(text)) return false;
  if (GH_WRITE.test(text)) return true;
  if (GH_WORKFLOW.test(text) && RUN.test(text)) return true;
  return GH_API.test(text) && ghApiWrites(text);
}
