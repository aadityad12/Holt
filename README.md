# Holt

Holt is a self-hosted workstation for AI coding agents, on an always-on Linux box that one person owns. It runs the official command-line tools of the subscriptions you already pay for (Claude Code and Codex today, signed in with your own accounts), and hosts small apps on top of them. Your laptop and phone are only screens: start work on one, close the lid, and carry on from the other. Holt alerts you when an agent needs you.

The first use is open source work: Holt takes a pick from [oss-scout](https://github.com/aadityad12/oss-scout) from "found" to a reviewed pull request.

## What works today

- **Chat with an agent about a pick.** Switch between Claude Code and Codex, and change model or effort, in the same chat. There is a web terminal too.
- **Approve from your phone.** Holt sends an alert when an agent waits, finishes or needs permission. You allow or deny one request at a time.
- **OSS Scout.** The picks, their briefings and the activity feed, with buttons to snooze, skip or start work.
- **Publish.** Pushes a reviewed branch to your fork and opens the pull request, after checks and your confirmation.
- **Usage and limits.** Tokens, the cost at API prices, and how full each subscription window is ([docs/usage.md](docs/usage.md)). Claude Code's limit readings are entered by hand.
- **Applier.** Tracks the roles you apply for, scores how well you fit, and drafts a resume and cover letter from your own profile. Claude Code only.
- **Inbox.** Save a thought or a link, get a short summary and a suggestion, and start a chat from it with one tap.
- **Audit log.** Every decision, append-only.

## Try the demo

Run Holt locally with made-up data, with no provider login, no Tailscale and no `sudo`:

```bash
pnpm install
pnpm demo
```

It builds the web app, starts Holt on `127.0.0.1` in a temporary folder, and prints one link to open in your browser. Nothing it does leaves your computer, every model answer is scripted, and Ctrl+C stops it and removes its data. See [docs/demo.md](docs/demo.md) to edit the sample data, regenerate the screenshots (`pnpm demo:screenshots`), or read the video shot list.

![Chat with a working agent in the demo](docs/screenshots/chat-working-light.png)

![Changes view beside a chat in the demo](docs/screenshots/changes-light.png)

![OSS Scout picks and briefing in the demo](docs/screenshots/picks-light.png)

![Usage cost and token breakdown in the demo](docs/screenshots/usage-light.png)

![Applier role tracker in the demo](docs/screenshots/applier-light.png)

## What is planned

- **First public release (v0.1):** Applier's role tracker with a fit score ([#120](https://github.com/aadityad12/Holt/issues/120)) and LaTeX resumes ([#121](https://github.com/aadityad12/Holt/issues/121)), a demo on made-up data ([#122](https://github.com/aadityad12/Holt/issues/122)), and an install other people can follow ([#31](https://github.com/aadityad12/Holt/issues/31)).
- **Next:** work that carries on unattended within a quota budget ([#124](https://github.com/aadityad12/Holt/issues/124)), Gemini chats ([#126](https://github.com/aadityad12/Holt/issues/126)), following a pull request until it is merged ([#127](https://github.com/aadityad12/Holt/issues/127)), a container per session ([#29](https://github.com/aadityad12/Holt/issues/29)), and a format for your own apps ([#67](https://github.com/aadityad12/Holt/issues/67)).
- **Later:** a model gateway ([#37](https://github.com/aadityad12/Holt/issues/37)), context management ([#38](https://github.com/aadityad12/Holt/issues/38)) and project memory ([#39](https://github.com/aadityad12/Holt/issues/39)).

The [vision](docs/vision.md) has the full picture. The [roadmap](docs/roadmap.md) has the order, and the ideas left out with the reasons.

## Architecture

```mermaid
flowchart TD
  Client["Browser or phone"] -->|"HTTPS"| TS["Tailscale"]
  TS -->|"Unix socket web.sock"| Holt["holt user: server, SQLite, three service tokens"]
  Holt -->|"sudo agentctl"| Agent["agent user: tmux, Claude Code and Codex, guard hook, project clones"]
  Agent -.->|"agent.sock: events and permission requests"| Holt
  Holt -->|"sudo ownerctl"| Owner["owner user: Publish, optional owner shell"]
  Owner -->|"push and pull request"| PR["GitHub: your fork"]
  Holt -->|"read-only token"| Data["GitHub: scout data"]
  Holt -->|"dispatch token"| Act["GitHub: act.yml, holds SUBMIT_TOKEN"]
  Holt --> Ntfy["ntfy"]
  Ntfy -->|"alerts"| Client
```

The dashed arrow is started by the untrusted side. The `agent` user can also reach the internet.

## Security model

The [threat model](docs/threat-model.md) has the details: who may do what, and the test or script that shows each block.

### Protections

- **Agents run as their own Unix user.** `agent` has no GitHub write login, no SSH key and no `sudo`, and cannot read Holt's or your files. This is the main barrier against an agent that was tricked by text it read ([verify-boundary.sh](deploy/verify-boundary.sh)).
- **A guard hook checks commands.** Claude Code and Codex chats run it before every tool call it covers. It refuses `git push` and GitHub writes, and the agent cannot edit it ([guard.test.ts](server/tests/boundaries/guard.test.ts), [chat-codex-runner.test.ts](server/tests/chat-codex-runner.test.ts)).
- **The token that posts for the scout is never on the box.** It stays in GitHub Actions. Holt can only ask `act.yml` for actions on a fixed list ([allowlist.test.ts](server/tests/boundaries/allowlist.test.ts)).
- **Holt's own tokens stay with Holt.** They are loaded as systemd credentials and removed from logs, errors and answers ([secrets.test.ts](server/tests/boundaries/secrets.test.ts)).
- **Signing in takes your Tailscale account and a paired device.** Changes and live connections also need the exact origin ([auth.test.ts](server/tests/boundaries/auth.test.ts)).
- **Text from the internet is shown as text.** Issue text is sanitized, and a strict content policy blocks foreign scripts ([boundaries.spec.ts](web/e2e/boundaries.spec.ts), [security-headers.ts](server/src/security-headers.ts)).
- **An approval counts once.** It covers one request, and no answer means no ([approvals.test.ts](server/tests/approvals.test.ts)).
- **Only you publish.** Publish runs as your user and needs a recent sign-in, checks on the text and the clone, and your confirmation ([publish.test.ts](server/tests/publish.test.ts)).
- **The audit log is hash-chained,** so a changed row shows ([audit.test.ts](server/tests/audit.test.ts)).

### Limits

- **Codex terminal sessions have no guard hook.** Only the Unix user split holds them. Codex chats have the guard and a sandbox.
- **A command you approve runs as `agent`, with the network.** The guard sees the command line, not what a script it starts will do.
- **Agents can reach the internet** and can read their own model logins, so a tricked agent can leak what it can read.
- **Sessions share one Unix user** until each has its own container ([#29](https://github.com/aadityad12/Holt/issues/29)), so one can interfere with another.
- **A stolen paired device works until you revoke it.** The `holt` user is trusted: whoever controls it can use the bridge to your account.
- **One owner, one box.** Holt does not protect against someone with root on it.

These come from [section 6 of the threat model](docs/threat-model.md#6-residual-risks), which has the full list.

## Network

Holt uses Tailscale today. The long-term plan is the owner's own private network ([#33](https://github.com/aadityad12/Holt/issues/33)).

In production the server listens only on a local Unix socket, and Tailscale sits in front of it. Only [one small module](server/src/identity/tailscale.ts) knows about Tailscale, so changing networks replaces that module and what sits in front, not the server.

## Quick start

Installing is experimental. On an Ubuntu 24.04 (or newer) machine:

1. Download a release, check it and run `deploy/install.sh`, as [`docs/install.md`](docs/install.md) says. [`docs/upgrade.md`](docs/upgrade.md) covers upgrades and backups, and [`docs/troubleshooting.md`](docs/troubleshooting.md) what can go wrong. To set Holt up from a checkout instead, see [`deploy/README.md`](deploy/README.md) and [`docs/operations.md`](docs/operations.md#install).
2. Pair devices and check Mac Dock and Android home-screen installs with [`docs/install-checklist.md`](docs/install-checklist.md).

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
