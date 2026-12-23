# Chat authentication: Path A

Decision recorded 2026-12-16. Source read on that date: [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md).

Under _Can customers offer Claude Code in their products?_:

> **The Claude Code binary must not be modified.** Claude Code must be installed and run as published by Anthropic, and customers may not remove, disable, or restrict any authentication method built into it (including methods that permit signing in with a Claude account or the user's own API key).

Under _Authentication and credential use_:

> **OAuth authentication** is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications.
>
> **Developers** building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow.
>
> Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code as described under _Can customers offer Claude Code in their products?_ above.

Path A runs the unmodified Claude Code binary for the owner, using the owner's own subscription or API key. Holt never collects, stores, or intermediates Claude.ai credentials or session tokens. Claude Code's managed settings and Holt's guard hook apply automatically.

On `claude 2.1.346 (Claude Code)`, the verified flags are `--print`, `--input-format=stream-json`, `--output-format=stream-json`, `--verbose`, `--permission-mode` (`manual`, `acceptEdits`, `plan`, `dontAsk`, `auto`, `bypassPermissions`), `--permission-prompts` (`host` or `none`), and `--disallowed-tools`. `--permission-prompts host` is used together with `--permission-prompt-tool stdio`, a hidden flag in `claude 2.1.346` that `claude --permission-prompts --help` refers to.

Phone approvals (#22) rest on these flags. `draft` chat sessions keep `--permission-mode acceptEdits` and now use `--permission-prompts host --permission-prompt-tool stdio` too, in place of `--permission-prompts none`, so a request the mode does not accept is asked of the owner and no longer denied unseen; `pair` and `own` are unchanged (`manual`, with host prompts; `own` without the edit tools). For terminal sessions, the `PermissionRequest` hook of Claude Code is answered with `{"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow" | "deny", "message"?: ...}}}` (checked against `https://code.claude.com/docs/en/hooks.md` and the validation text of `claude 2.1.346`; `permissionDecision` is the field of `PreToolUse`, not of this event). The hook also runs for a chat session, which asks through its own chat, so Holt answers the hook with no decision for one.

The chat page's model and effort controls (2026-12-21) add `--include-partial-messages`, `--model`, `--effort` and `--resume`, and the stream-json control requests `initialize` (for the model list), `set_model` and `apply_flag_settings` with `{"effortLevel": ...}` only. Verified on `claude 2.1.332` and `2.1.353` with the owner's own login. `--resume` is used only when a CLI cannot take a change while running. `apply_flag_settings` can carry any setting, so the runner builds that one object itself and passes nothing of Holt's into it. No new flag or request touches permissions.

The permission levels (2026-12-23) add the control request `set_permission_mode` (`manual` or `acceptEdits` only) and, in `initialize`, `hooks` with one `PreToolUse` entry, which the CLI answers with a `hook_callback` request for every tool call. Checked with the unmodified `claude 2.1.332` and `2.1.353` against a scripted stand-in for the model's API, so with no account: the mode applies from the next tool call of a running turn; the hook sees sub-agents' calls too; its `deny` wins over an allow rule in the folder's `.claude/settings.local.json` and over a repository sub-agent with `permissionMode: acceptEdits`, both of which get past the mode alone; its `ask` brings the question to Holt even where a rule allows the call.

## Codex chats (2026-12-21)

The same path for OpenAI: Holt runs the unmodified `codex` CLI that `provision.sh` installs, as `codex app-server`, and the owner signs that CLI in with their own ChatGPT account on the box (`codex login --device-auth`, as the agent user). The login is Codex's own file under `~agent/.codex`; Holt never reads, copies or stores it. The runner asks the CLI only for the kind of account (`account/read`), refuses anything but `chatgpt`, and keeps and logs neither the address nor anything else of the answer.

Verified with `codex-cli 0.172.0` and the owner's own login. The command line is fixed: `app-server` and `-c` settings that only narrow (no `danger-full-access`, no bypass flag, sandbox writes and network pinned, approvals to the user, notifier and optional features off). Nothing from the provider's `argv` except a model name reaches it. Root-owned requirements, which `holt-chat.service` alone sees as `/etc/codex`, allow only the `read-only` and `workspace-write` sandboxes, the `untrusted` and `on-request` approval policies and managed hooks, and register Holt's guard as a `PreToolUse` hook. The runner checks over the protocol that the CLI took them before it gives it a turn.

The permission levels (2026-12-23) use the `sandboxPolicy` of `turn/start` (`readOnly` with `networkAccess: false`, or `workspaceWrite`) and `sandbox` of `thread/start`. Checked with `codex-cli 0.172.0` against a scripted stand-in for the model's API: a write in a read-only turn fails and the next turn can write again. Its protocol has no way to change the sandbox of a turn that runs: `thread/settings/update` is for the turns after it, and `turn/settings/update` carries neither sandbox nor approvals. The page therefore says that such a change starts with the next reply.
