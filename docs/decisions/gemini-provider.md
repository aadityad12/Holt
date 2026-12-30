# Gemini as the third chat provider

Decision recorded 2026-12-24 for step 1 of [#126](https://github.com/aadityad12/Holt/issues/126). Every source below was read on that date. Nothing was installed, run or signed in to, so what the tool does is what Google's documents and its users' reports say, not something Holt has seen.

**Recommendation: offer Gemini for Read only chats, once the four checks at the end pass.** The terms allow it and the tool can ask Holt before it acts. What fails is the guard: on a personal account a broken hook lets the call through, and a repository can bring hooks of its own.

| Question                                              | Answer                                       | How sure                        |
| ----------------------------------------------------- | -------------------------------------------- | ------------------------------- |
| 1. An official tool with the owner's own login        | Yes: Antigravity CLI (`agy`), not Gemini CLI | High                            |
| 2. The terms allow this use                           | Yes, since 2026-12-01                        | High today; the wording is new  |
| 3. Permission requests, stream, resume, model, effort | Yes, through `agy acp`                       | High on paper, not tried        |
| 4. Holt's guard applies and fails closed              | No, not on a personal account                | High                            |
| 5. Use and limits can be read                         | Yes: `agy usage --json`                      | High; its exact fields not seen |

## 1. The tool

Gemini CLI is no longer the one. [Google's notice of 2026-05-19](https://github.com/google-gemini/gemini-cli/discussions/27274):

> On June 18, 2026, Gemini CLI will stop serving requests for Google AI Pro and Ultra, as well as those using it free of charge. These tiers are now supported via Antigravity CLI.

[A second notice](https://github.com/google-gemini/gemini-cli/discussions/28017) confirmed it on the day. Gemini CLI still gets releases, for API keys and company licences.

Antigravity CLI was at 1.6.4 (2026-12-24). It signs in over SSH by printing an address and taking a code back ([install](https://antigravity.google/docs/install/?tab=cli)); `agy login --no-browser` does the same since 1.5.28 ([changelog](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)). Without a system keyring it keeps the login in a file. The Antigravity SDK is no way in: it takes [API keys and Google Cloud credentials](https://antigravity.google/docs/sdk/authentication/), not a subscription.

## 2. The terms

[Google Antigravity Additional Terms of Service](https://antigravity.google/terms). Not allowed:

> (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users.

Allowed, in the next sentence:

> However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted.

That is Holt's use: the unmodified program, the owner's own login kept by that program, one user, Holt as the screen. The [FAQ](https://antigravity.google/docs/faq/) says the same. A Google collaborator [answered a like question on 2026-12-02](https://github.com/google-antigravity/antigravity-cli/issues/2065#issuecomment-7354368702): a local tool for one user "fits within the updated Terms across individual consumer plans", if it "does not bundle or modify the agy runtime". So Holt may have the box fetch `agy` from Google, but must not ship it.

Two cautions:

- **This is three weeks old.** Before 2026-12-01 the same section called third-party tools a breach, and many pages on the web still quote that. Read the terms again before building.
- **Google may read the chats.** "Google employees and contractors may access, view, review and use Interactions", and "Please don't submit confidential information". There is a setting to turn this use off. Applier's private documents must not go to Gemini.

## 3. Talking to Holt

`agy acp` speaks the [Agent Client Protocol](https://antigravity.google/docs/ide/extensions/acp/), version 1, over stdin and stdout, much as `codex app-server` does:

- **Permission**: "Permission requests pause the turn until you allow or deny the action."
- **Stream, stop and resume**: steps and edits arrive as they happen; a turn can be cancelled; sessions can be loaded, resumed and listed.
- **Model and effort**: session options `model` and `thought_level`, with the models of the owner's account.
- **Modes**: `default` ("Ask before edits and commands"), `accept-edits`, `auto` and `plan`. None is a read-only mode: `plan` is an instruction to the model.

[Headless mode](https://antigravity.google/docs/cli/headless/) (`agy -p`) is no use here. It cannot ask, and it ends the session on a `control_request`.

## 4. The guard

There is a `PreToolUse` hook that can deny a call ([hooks](https://antigravity.google/docs/hooks/)). It is not enough, for three reasons.

**A broken hook lets the call run.** The same page:

> Because user and workspace `PreToolUse` hooks fail open on execution errors, a crashing or timed-out script does not block the tool call. [...] Organization-required `PreToolUse` hooks configured by enterprise administrators remain fail-closed.

A wrapper that answers "deny" to every failure it can catch covers most cases, as `holt-codex-guard` does, but not a timeout or a hook that cannot start. A setting to change this is [asked for, not built](https://github.com/google-antigravity/antigravity-cli/issues/2298).

**A repository can bring its own hooks.** `.agents/hooks.json` in a clone runs commands, and can rewrite a call's arguments (`overwrite`) or approve it (`auto_approve`). Users report that `agy acp` runs these [without asking whether the folder is trusted](https://github.com/google-antigravity/antigravity-cli/issues/1449), as soon as a session starts, and that nothing turns them off. That was on 1.5.2. The headless case was [seen again on 1.5.21 on Linux](https://github.com/google-antigravity/antigravity-cli/issues/1400). Both reports are open, and the changelog up to 1.6.4 names no fix. For somebody else's repository this alone rules out a normal chat.

**Holt cannot forbid it with a managed policy.** Codex has `allow_managed_hooks_only`. Here, hooks an organization requires come with a company account. A managed `admin_settings.json` exists since 1.5.32, "for organizations", with controls for agent, browser, MCP servers and features. No document found gives its path on Linux, says it holds for a personal login, or says it can carry a hook. `holt-chat.service` can make the agent user's own `hooks.json` and `settings.json` read-only, but that does not stop the repository's.

Users also report calls that skip the hook ([MCP calls](https://github.com/google-antigravity/antigravity-cli/issues/2550), [swarm workers](https://github.com/google-antigravity/antigravity-cli/issues/2761)) and, in `auto` mode, a risky command that [ran without a permission request](https://github.com/google-antigravity/antigravity-cli/issues/1964).

## 5. Use and limits

[`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/) gives each limit (five hours, a week), what is left and when it resets, without a model call. `/usage` does so inside an `agy acp` session, with the session's tokens. Holt needs no access to the login for either. The JSON fields are not documented.

## Why Read only, and how it would hold

#126 says: if only the permission part fails, offer Read only chats. The guard is that part, so this is the answer, but only if a repository cannot run its hooks in such a chat either.

The way to do that is to start `agy` in an empty folder that root owns, not in the clone. It looks for hooks, MCP servers and plugins only from the start folder [up to its repository root](https://antigravity.google/docs/customization-discovery/), and in the agent user's home. The clone is then "outside the workspace", where by default [reads and writes ask first](https://antigravity.google/docs/permissions/?tab=cli). Holt answers each request itself: yes to a read inside the clone or a command that only looks, after its own guard has passed it, and no to everything else, also when anything fails. The guard then no longer depends on the tool's hook.

This is drawn from the documents, not tested. Some tools may never ask (web search, timers, subagents), so the hook stays as a second line for those.

## Plan

First, with the owner's go-ahead, on a throwaway user and a made-up repository. **If any of these fails, leave Gemini out:**

1. Hooks, MCP servers and plugins planted in the clone do not run, at the start or after a resume.
2. Every read, write, command and MCP call outside the start folder sends a permission request, from subagents too. A refusal stops it.
3. Tools that send no request are refused by the hook, or can do no harm in a Read only chat.
4. The agent user cannot change the hook, the settings or the start folder.

Then:

- `agent-runner/chat-gemini.mjs` (new): drives `agy acp` with a fixed command line, mode `default`, and refuses any version that was not checked. `runner.mjs` and `chat-common.mjs` learn the third kind.
- `server/src/sessions/providers.ts`, `server/src/sessions/chat-backend.ts`, `server/src/chat/models.ts`: the kind `gemini`, Read only as its only level, not offered to Applier. The server and the runner both refuse a higher level.
- `web/src`: the permission picker shows Read only, with the reason.
- `deploy/files/holt-gemini-guard` (new), `deploy/provision.sh`, `deploy/uninstall.sh`, `deploy/systemd/holt-chat.service`: a pinned version fetched from Google with updates off (`AGY_CLI_DISABLE_AUTO_UPDATE`), the hook, read-only settings and the empty folder.
- `deploy/verify-boundary.sh`, `server/tests/`, `deploy/tests/`: the four checks above, against a fake CLI and on the box.
- `docs/operations.md`, `docs/threat-model.md`: sign-in, and what is not held.
- Step 4 of #126: the general adapter is then what the three drivers share.

## What would change this

- **To full support**: `agy acp` ignores a repository's hooks until the folder is trusted or has a switch for it, **and** a personal account can have a hook that fails closed or a managed policy that carries one. If the checks above show that every call asks Holt first, "Can edit" is worth a fresh look even without that.
- **To leaving it out**: a check fails, or the terms go back to what they were.

## Implementation status (2026-12-25)

Per owner direction for the post-v0.1 (`next`) release, Gemini via `agy acp` is implemented across chats, model/effort switching, Arena, Usage, and Limits alongside Claude Code and Codex:

- `agent-runner/chat-gemini.mjs` drives `agy acp --stdio --disable-telemetry` in ACP mode `default`, runs `holt-gemini-guard` fail-closed on every `session/request_permission` before applying `read` / `edit` / `full` levels (never selecting `allow_always`), and records turn token usage to `~/.gemini/holt-usage/<sessionId>.jsonl`.
- `server/src/sessions/providers.ts`, `server/src/chat/models.ts`, `server/src/arena/`, `server/src/usage/`, `server/src/limits/`, `shared/src/limits.ts`, `prices/models.toml`, and migration `0033_gemini_provider.sql` wire `gemini` across every surface Claude and Codex share.
- `deploy/files/holt-gemini-guard`, `deploy/provision.sh`, `deploy/systemd/holt-chat.service`, `deploy/files/arena_broker.py`, `deploy/agentctl/usage_extract.py`, and `deploy/verify-boundary.sh` install and verify the guard, runner module, and usage extraction.
- Live verification on the box with a signed-in `agy` account (the four checks in the Plan above) should still be run on a throwaway user before trusting Gemini on untrusted third-party repositories.
