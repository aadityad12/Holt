/**
 * What holds a Codex chat, beside what the driver (chat-codex.mjs) puts to the owner: the command
 * line of the app server, the sandbox and approval policy of each level, and the checks that the
 * agent's own files and the managed requirements do not loosen them.
 * Installed root-owned beside the runner; Node's built-ins only.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { GUARD } from "./chat-common.mjs";

/** The hook command of the managed requirements: any failure of the guard blocks. */
export const HOOK_COMMAND = `${GUARD} || { echo 'Holt guard: refused' >&2; exit 2; }`;

/** Features of Codex a chat has no use for: each is another way out of what holds it. */
const FEATURES_OFF = [
  "apps",
  "plugins",
  "plugin_sharing",
  "remote_plugin",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "browser_annotation_api",
  "computer_use",
  "image_generation",
  "in_app_browser",
  "in_app_chat",
  "in_app_dictation",
  "in_app_local_automation",
  "in_app_updates",
  "in_app_voice",
  "guardian_approval",
  "multi_agent",
  "multi_agent_v2",
  "goals",
  "memories",
  "tool_suggest",
  "skill_mcp_dependency_install",
  "shell_snapshot",
  "unified_exec",
  "exec_permission_approvals",
  "request_permissions_tool",
  "workspace_dependencies",
  "daemon_auto_start",
];

/** The whole command line of the app server: nothing of Holt's config or the owner's is in it. */
export const APP_SERVER_ARGS = [
  "app-server",
  ...[
    'model_provider="openai"',
    "notify=[]",
    'web_search="disabled"',
    "allow_login_shell=false",
    'approvals_reviewer="user"',
    // Whatever the agent's config.toml or a repository says about the sandbox.
    "sandbox_workspace_write.writable_roots=[]",
    "sandbox_workspace_write.network_access=false",
    "sandbox_workspace_write.exclude_tmpdir_env_var=true",
    "sandbox_workspace_write.exclude_slash_tmp=true",
    "features.hooks=true",
    ...FEATURES_OFF.map((name) => `features.${name}=false`),
  ].flatMap((setting) => ["-c", setting]),
];

/**
 * `draft` works inside the sandbox and asks to leave it; `pair` asks about all but plain reading,
 * until the owner gives it Full access.
 */
export const approvalPolicyOf = (mode, level) =>
  mode === "draft" || (mode === "pair" && level === "full") ? "on-request" : "untrusted";

/** Writes in the clone only, and no network. */
export const sandboxPolicy = () => ({
  type: "workspaceWrite",
  writableRoots: [],
  networkAccess: false,
  excludeTmpdirEnvVar: true,
  excludeSlashTmp: true,
});

/** The sandbox of a turn at a permission level. There is none without a sandbox. */
export const sandboxOf = (level) =>
  level === "read" ? { type: "readOnly", networkAccess: false } : sandboxPolicy();

/**
 * Why the files of `codexHome` would let Codex do more than a chat allows, or
 * undefined. Each of these is read by Codex itself, and none can be overridden.
 * @param {string} codexHome
 */
export function codexHomeProblem(codexHome) {
  if (existsSync(join(codexHome, ".env")))
    return `${join(codexHome, ".env")} can set variables that run code before the guard. Remove it.`;
  if (existsSync(join(codexHome, "environments.toml")))
    return `${join(codexHome, "environments.toml")} can run commands somewhere else. Remove it.`;
  const rules = join(codexHome, "rules");
  if (existsSync(rules)) {
    const found = readdirSync(rules).find(
      (name) => name.endsWith(".rules") && statSync(join(rules, name)).size > 0,
    );
    if (found !== undefined)
      return `${join(rules, found)} lets Codex run commands outside its sandbox without asking. Remove it.`;
  }
  return undefined;
}

/** Why the requirements Codex reports are not Holt's, or undefined. */
export function requirementsProblem(requirements, hooks, hookCommand) {
  const r = requirements;
  const only = (list, allowed) =>
    Array.isArray(list) && list.length > 0 && list.every((v) => allowed.includes(v));
  if (r === null || typeof r !== "object") return "there are no managed requirements";
  if (r.allowManagedHooksOnly !== true) return "hooks of other sources are allowed";
  if (!only(r.allowedSandboxModes, ["read-only", "workspace-write"]))
    return "the sandbox may be turned off";
  if (!only(r.allowedApprovalPolicies, ["untrusted", "on-request"]))
    return "approvals may be turned off";
  if (!only(r.allowedApprovalsReviewers, ["user"])) return "approvals may go to a model";
  if (r.featureRequirements?.hooks !== true) return "hooks may be turned off";
  if (r.featureRequirements?.unified_exec !== false) return "interactive shells are allowed";
  const guard = (Array.isArray(hooks) ? hooks : []).find(
    (h) =>
      h?.eventName === "preToolUse" &&
      h.command === hookCommand &&
      h.isManaged === true &&
      h.enabled === true &&
      h.async !== true &&
      (h.matcher === null || h.matcher === "*"),
  );
  return guard === undefined ? "the guard hook is not in force" : undefined;
}
