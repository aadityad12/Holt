# Holt

Holt is a self-hosted workstation for AI coding agents on an always-on Linux box owned by one person. It runs the official CLIs of the subscriptions you already pay for (Claude Code and Codex today, signed in with your own accounts) and hosts focused apps on a shared core. Your laptop and phone are only screens: start work on one device, close the lid, and keep going from another while the box runs and alerts you when it needs input. It is built for developers who want one private, locked-down place to run agents daily, starting with taking open source picks from [oss-scout](https://github.com/aadityad12/oss-scout) from "found" to a reviewed pull request.

## What works today

- **OSS Scout dashboard, picks, and actions.** Syncs `dashboard.json` from a read-only copy of `oss-scout-data`, shows the dashboard header, activity feed, picks list, and workflow runs, dispatches allowlisted scout actions through `act.yml`, and triggers `nightly.yml` with confirmation.
- **Agent sessions in tmux and phone-first chat.** Starts Claude Code or Codex sessions as the `agent` Unix user in one shared clone per project (`/srv/agent/oss-contrib`), enforcing project modes (`draft`, `pair`, `own`). Includes a full-page chat view for Claude Code and Codex (with model, effort, and provider switching; `own` refuses Codex) and a shared PTY web terminal with a 2 MiB ring buffer, reconnect, controller resize, and an optional opt-in owner shell tab.
- **Phone approvals and notifications.** Self-hosted `ntfy` alerts tell you when a session waits, finishes, needs permission, or crosses a subscription limit threshold. You approve or deny agent tool calls from your phone or laptop.
- **Publish, cleanup, and audit log.** The Publish flow pushes a reviewed fix branch to your fork and opens a pull request as your login user via `ownerctl publish` after text checks, a `.git` audit, and explicit confirmation. Session cleanup archives redacted transcripts, and every decision is written to an append-only, hash-chained `/audit` log.
- **Usage, cost meter, and subscription limits.** An isolated, network-free usage broker reads Claude Code and Codex token logs, computes API-equivalent USD estimates with CSV export, and tracks 5-hour and 7-day subscription limit windows (automatic from Codex logs, manual readings for Claude Code) with runway projections and threshold alerts. See [`docs/usage.md`](docs/usage.md).
- **Applier.** Drafts tailored resumes and cover letters from your private Markdown context documents (Claude Code only today), with version comparison and PDF export.
- **Installable web app and observability.** Installable PWA shell with light, dark, and system themes, Prometheus `/metrics`, and latency/reconnect benchmark scripts in `bench/`.

## What is planned

- **Milestone 1 and 2 remaining:** hardware verification of Mac Dock and Android home-screen installs ([#20](https://github.com/aadityad12/Holt/issues/20)), shared build cache and disk budget for large C++ repositories ([#28](https://github.com/aadityad12/Holt/issues/28)), and usage import from other machines ([#36](https://github.com/aadityad12/Holt/issues/36)).
- **Milestone 3 (Hardening and launch):** opt-in rootless Podman containers per session ([#29](https://github.com/aadityad12/Holt/issues/29)), an app format for owner-written apps with permission manifests ([#67](https://github.com/aadityad12/Holt/issues/67)), Arena head-to-head agent setup comparisons on starter bulk-implementation tasks ([#66](https://github.com/aadityad12/Holt/issues/66)), evaluations on real outcomes ([#30](https://github.com/aadityad12/Holt/issues/30)), install by other people ([#31](https://github.com/aadityad12/Holt/issues/31)), native wrappers only if the web app falls short ([#32](https://github.com/aadityad12/Holt/issues/32)), and a public launch ([#40](https://github.com/aadityad12/Holt/issues/40)).
- **Milestone 4 (Depth):** optional Arena tuning ([#68](https://github.com/aadityad12/Holt/issues/68)), more Arena task kinds with L/XL tiers and blind voting ([#69](https://github.com/aadityad12/Holt/issues/69)), quota-based job scheduling ([#70](https://github.com/aadityad12/Holt/issues/70)), a model gateway ([#37](https://github.com/aadityad12/Holt/issues/37)), Accordion context management ([#38](https://github.com/aadityad12/Holt/issues/38)), and project memory ([#39](https://github.com/aadityad12/Holt/issues/39)).
- **Future:** the owner's own private network replacing Tailscale ([#33](https://github.com/aadityad12/Holt/issues/33)), the public Arena exchange repository ([#71](https://github.com/aadityad12/Holt/issues/71)), and a C++ session core only if measurements show TypeScript is too slow ([#41](https://github.com/aadityad12/Holt/issues/41)).

See [`docs/vision.md`](docs/vision.md) and [`docs/roadmap.md`](docs/roadmap.md) for the full plan and the ideas deliberately left out.

## Architecture

```mermaid
flowchart TD
  Client["Browser or phone (installed web app)"] -->|"HTTPS"| TS["Tailscale (tailscale serve)"]
  TS -->|"Unix socket /run/holt/web.sock (0600 holt)"| Holt["holt user (holt.service: server, SQLite holt.db + audit, LoadCredential tokens, read-only data-repo)"]
  Holt -->|"sudo agentctl"| Agent["agent user (holt-tmux.service + holt-chat.service: tmux, Claude Code and Codex CLIs, guard.py --profile agent, /srv/agent/oss-contrib)"]
  Holt -->|"sudo agentctl usage-read"| Usage["holt-usage.service (agent user, /srv/holt/usage/sock, no network)"]
  Agent -.->|"holt-hook to /run/holt/agent.sock (0660 holt:agent, session token)"| Holt
  Holt -->|"sudo ownerctl (attach: opt-in owner shell; publish: Publish)"| Owner["owner user (holt-owner-shell.service, gh login in /srv/holt/owner-gh)"]
  Holt -->|"github-read (holt-askpass)"| DataRepo["GitHub: oss-scout-data (read-only clone)"]
  Holt -->|"github-dispatch (allowlisted actions)"| Act["GitHub: act.yml (only scout writer; SUBMIT_TOKEN in Actions secrets)"]
  Owner -->|"ownerctl publish / owner shell"| GitHubPR["GitHub: owner fork and PRs"]
  Holt -->|"ntfy-token to 127.0.0.1:2586"| Ntfy["ntfy (local server to Tailscale HTTPS :8443)"]
  Ntfy -->|"read-only phone user"| Client
```

## Security model

Full details and the access matrix live in [`docs/threat-model.md`](docs/threat-model.md).

### Protections

- **Unix user split (`holt` vs `agent`).** The `agent` user has no GitHub write login, no SSH keys, no `sudo`, and no filesystem access to `/var/lib/holt`, `/etc/holt/credentials`, `/run/holt/web.sock`, or the owner's home. `holt` reaches `agent` only through `sudo agentctl` ([`deploy/verify-boundary.sh`](deploy/verify-boundary.sh), [`deploy/files/holt-agentctl.sudoers`](deploy/files/holt-agentctl.sudoers), [`docs/threat-model.md`](docs/threat-model.md#4-who-may-do-what)).
- **Managed guard hook and Codex chat sandbox.** Claude Code runs under root-owned `guard.py --profile agent` in `/etc/claude-code/managed-settings.d/` with `onFailure: block` and `bypassPermissions` and `auto` modes disabled. Codex chats run inside a workspace-write, no-network sandbox with root-owned `/etc/codex` requirements and `guard.py --profile agent` as a managed `PreToolUse` hook ([`server/tests/boundaries/guard.test.ts`](server/tests/boundaries/guard.test.ts), [`server/tests/chat-codex-runner.test.ts`](server/tests/chat-codex-runner.test.ts), [`deploy/tests/test_deploy.py`](deploy/tests/test_deploy.py)).
- **Only `act.yml` writes scout data.** `SUBMIT_TOKEN` stays in `oss-scout-data`'s GitHub Actions secrets and is never on the box. Holt dispatches only allowlisted actions matching the vendored `act-dispatch.json` contract; see `act.yml`'s role in [oss-scout Guardrails](https://github.com/aadityad12/oss-scout#guardrails) ([`server/tests/boundaries/allowlist.test.ts`](server/tests/boundaries/allowlist.test.ts), [`scripts/check-contract.sh`](scripts/check-contract.sh)).
- **Scoped service tokens in systemd credentials.** Holt holds three tokens (`github-read`, `github-dispatch`, `ntfy-token`), loaded via systemd `LoadCredential=` from `0600` root-owned files, wrapped in `Secret`, and redacted from logs, errors, and responses ([`server/tests/credentials.test.ts`](server/tests/credentials.test.ts), [`server/tests/boundaries/secrets.test.ts`](server/tests/boundaries/secrets.test.ts), [`deploy/systemd/holt.service`](deploy/systemd/holt.service)).
- **Tailnet identity, pairing cookie, `Origin`, and CSP.** Protected routes and WebSockets require a tailnet `whois` check for the owner's login (rejecting own-node and routing nodes), a `__Host-holt_session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`), and exact `Origin` checks on non-GET requests and WebSocket upgrades. Every response carries a strict CSP (`default-src 'none'; script-src 'self'`) ([`server/tests/boundaries/auth.test.ts`](server/tests/boundaries/auth.test.ts), [`server/src/security-headers.ts`](server/src/security-headers.ts)).
- **Sanitized rendering and terminal escape blocking.** Issue and briefing text renders through `SafeMarkdown`, ESLint forbids unsafe DOM sinks in `web/src`, and the terminal blocks OSC 52 clipboard escapes ([`web/tests/SafeMarkdown.test.tsx`](web/tests/SafeMarkdown.test.tsx), [`web/e2e/boundaries.spec.ts`](web/e2e/boundaries.spec.ts), [`web/tests/eslint-rules.test.ts`](web/tests/eslint-rules.test.ts)).
- **Project modes and phone approvals.** Project modes (`draft`, `pair`, `own`) narrow what a session may run. Phone approvals require owner auth, apply once to a single request, deny on timeout or restart, and never bypass the guard ([`server/tests/boundaries/modes.test.ts`](server/tests/boundaries/modes.test.ts), [`server/tests/approvals.test.ts`](server/tests/approvals.test.ts), [`web/tests/ApprovalCard.test.tsx`](web/tests/ApprovalCard.test.tsx)).
- **Owner-only Publish and opt-in owner shell.** Pushing a branch and opening a pull request run as the owner user via `ownerctl publish`, gated by a sign-in under 12 hours old, scout text checks, a `.git` trap audit, and explicit confirmation. The interactive owner shell is off by default and requires the same fresh sign-in and `.git` audit ([`server/tests/publish.test.ts`](server/tests/publish.test.ts), [`deploy/tests/test_publish.py`](deploy/tests/test_publish.py), [`server/tests/owner-shell.test.ts`](server/tests/owner-shell.test.ts), [`server/tests/workspace-audit.test.ts`](server/tests/workspace-audit.test.ts)).
- **Append-only hash-chained audit log.** Every decision is appended to SQLite's `audit` table with SHA-256 hash chaining over canonical rows and credential redaction ([`server/tests/audit.test.ts`](server/tests/audit.test.ts), [`server/src/audit.ts`](server/src/audit.ts)).
- **Isolated usage and private document runs.** Usage extraction runs in a network-free `holt-usage.service` whose allowlist extractor drops prompts and answers. Applier context documents stay under `holt` (`0700`/`0600`) and reach the CLI on stdin only, never on disk on the agent side ([`deploy/tests/test_usage_extract.py`](deploy/tests/test_usage_extract.py), [`deploy/tests/test_applier.py`](deploy/tests/test_applier.py), [`server/tests/applier.test.ts`](server/tests/applier.test.ts)).

### Limits

- **Codex terminal sessions have no guard hook.** On the default host runtime, the Unix user split and lack of GitHub write credentials are the only barrier for Codex terminal sessions until opt-in per-session Podman containers ([#29](https://github.com/aadityad12/Holt/issues/29)). Codex chats are guarded and sandboxed as described above ([`docs/threat-model.md`](docs/threat-model.md#6-residual-risks), [`docs/decisions/chat-auth.md`](docs/decisions/chat-auth.md)).
- **Approved commands leave the Codex sandbox and run as `agent`.** Approving a Codex command runs it outside the sandbox with network access and write access to everything `agent` can write, just like an approved Claude Code command. Even inside the Codex sandbox, reading is not limited to the clone, so a command can read what `agent` can read (including model logins) and print it to the provider or chat (where known credential shapes are removed). A tap approves one call shown as text, and the guard checks the command line, not what a script it starts will do; the Unix user split bounds the impact ([`docs/threat-model.md`](docs/threat-model.md#6-residual-risks)).
- **Concurrent host sessions share the `agent` UID.** Until per-session containers ([#29](https://github.com/aadityad12/Holt/issues/29)), concurrent sessions can read each other's `HOLT_SESSION_TOKEN` (limited to status and approval events on `agent.sock`) and can race a concurrent Applier document run's pipes via `/proc/<pid>/fd` while it runs (`LimitCORE=0` blocks core dumps and Yama `ptrace_scope=1` blocks ptrace). Outbound network from agent sessions is unrestricted ([`docs/threat-model.md`](docs/threat-model.md#6-residual-risks), [`docs/decisions/app-boundary-gaps.md`](docs/decisions/app-boundary-gaps.md#security)).
- **`holt` is high-trust and paired devices stay valid until revoked.** Because `holt` holds sudoers rules to `ownerctl publish` (and `ownerctl attach` while `[owner_shell] enabled = true`), a compromised `holt` process could invoke any installed `ownerctl` rule. A stolen paired device passes auth until revoked with `holt-admin revoke` ([`docs/threat-model.md`](docs/threat-model.md#6-residual-risks)).
- **One owner, one box, and phone terminal limits.** Holt is not built for multiple tenants or hostile local/root users. Phone soft keyboards are awkward in a full web terminal (use the chat view on a phone), and Android requires unrestricted battery for ntfy and Tailscale so alerts arrive on time ([`docs/threat-model.md`](docs/threat-model.md#7-out-of-scope-threats), [`deploy/README.md`](deploy/README.md#phone-notifications-ntfy)).

## Network

Holt uses Tailscale today. The long-term plan is to replace Tailscale with the owner's own private network ([#33](https://github.com/aadityad12/Holt/issues/33)).

In production, Holt listens only on a local Unix socket (`/run/holt/web.sock`, mode `0600`, owned by `holt`) and refuses TCP listeners. It does not embed Tailscale (`tsnet`): `tailscale serve` terminates HTTPS in front of the socket and forwards the peer address. Inside the server, only [`server/src/identity/tailscale.ts`](server/src/identity/tailscale.ts) knows about Tailscale; everything else depends on the small [`IdentityCheck`](server/src/identity/identity.ts) interface. Swapping networks later replaces what sits in front of the local socket and that one identity module, without rewriting the server.

## Quick start

1. Provision an Ubuntu 24.04 (or newer) machine (users, firewall, Tailscale, ntfy, guard hook, agent CLIs, and `deploy/verify-boundary.sh`) using [`deploy/README.md`](deploy/README.md).
2. Configure, build, and start `holt.service` following [`docs/operations.md`](docs/operations.md#install).
3. Pair devices and check Mac Dock and Android home-screen installs with [`docs/install-checklist.md`](docs/install-checklist.md).

## Development

Prerequisites: Node.js matching [`.nvmrc`](.nvmrc), `pnpm`, Python 3, and a C++ toolchain (`build-essential` on Ubuntu, required to compile `node-pty`).

```bash
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` starts the `@holt/server` and `@holt/web` development servers (see [`docs/operations.md`](docs/operations.md#local-development) for `HOLT_DEV=1` and `dev_tcp`).

Checks and tests:

```bash
pnpm -r typecheck
pnpm lint
pnpm check:prices
pnpm test
pnpm -r build
```

Run the boundary suite (requires a checkout of `oss-scout` in `OSS_SCOUT_DIR`, beside this repo, or at `~/oss-scout`) and document link checks:

```bash
pnpm test:boundaries
./scripts/check-threat-model-links.sh
```

## Project rules

- See [`CONTRIBUTING.md`](CONTRIBUTING.md): no AI attribution anywhere in commits, pull requests, code, or docs (checked in CI by [`scripts/check-attribution.mjs`](scripts/check-attribution.mjs) against [`scripts/ai-markers.txt`](scripts/ai-markers.txt)).
- Tests ship with every change; security-sensitive folders require a test per branch and at least 85% line coverage in boundary CI.
- Never commit tokens, cookies, or credentials anywhere in the repository, fixtures, or logs.

## License

[MIT](LICENSE)
