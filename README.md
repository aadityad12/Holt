# Holt

Holt is a self-hosted workstation for AI coding agents, on an always-on Linux box that you own. It runs the official Claude Code and Codex programs, signed in with your own subscriptions. Your laptop and phone are only screens: close the lid and carry on from the other. It is for a developer who wants one private place for agents that cannot write to GitHub.

![A working chat in Holt, with made-up data](docs/screenshots/chat-working-light.png)

## What works today

- **Chats and projects.** Chats that work on one project at the same time get separate copies of the code. You can switch between Claude Code and Codex in one chat, set model, effort and permission level, and read the diff. A web terminal is there too.
- **Phone alerts and approvals.** ntfy tells you when an agent is waiting, finished or asking. You allow or deny one step at a time.
- **OSS Scout (optional).** Shows open source issues picked by [oss-scout](https://github.com/aadityad12/oss-scout), checks that each is still free, and starts work on it. **Publish** pushes a branch you reviewed to your fork and opens the pull request.
- **Applier.** Tracks job roles, scores fit against your profile and builds LaTeX resumes and cover letters. Claude Code only.
- **Inbox.** Save a note or link, get a short summary and open a chat from it. Summaries need Claude Code.
- **Usage.** Token counts, cost estimates and subscription limits ([how](docs/usage.md)). You enter Claude Code limits by hand.
- **Arena (unfinished).** Compares agent setups on the same tasks ([docs](docs/arena.md)). It is still being checked on a real install ([#66](https://github.com/aadityad12/Holt/issues/66)) and may not start there ([#151](https://github.com/aadityad12/Holt/issues/151)).

## Try the demo

This runs the real server and web app on your computer with made-up data. It needs no AI login, no Tailscale and no `sudo`. You need `pnpm` and the Node.js version in [`.nvmrc`](.nvmrc).

```bash
pnpm install
pnpm demo
```

Open the sign-in link it prints. Model replies are scripted, and `Ctrl+C` stops it and deletes its data. More in [docs/demo.md](docs/demo.md).

![A chat beside the diff of the files it changed](docs/screenshots/changes-light.png)

![OSS Scout picks with a briefing](docs/screenshots/picks-light.png)

## Architecture

```mermaid
flowchart TD
  Client["Browser or phone"] -->|"HTTPS"| TS["Tailscale (HTTPS and identity)"]
  TS -->|"local Unix socket"| Holt["holt user: server, database, audit log, tokens"]
  Holt -->|"sudo agentctl"| Agent["agent user: Claude Code, Codex, guard, code copies"]
  Agent -.->|"events and permission requests"| Holt
  Holt -->|"one document"| Latex["LaTeX sandbox: no network"]
  Holt -->|"sudo ownerctl"| Owner["your user: Publish, optional shell"]
  Owner -->|"push and pull request"| Fork["GitHub: your fork"]
  Holt -->|"read only (optional)"| Data["GitHub: scout data"]
  Holt -->|"start a workflow (optional)"| Act["GitHub: act.yml"]
  Holt --> Ntfy["ntfy"]
  Ntfy -->|"phone alerts"| Client
```

The server is TypeScript, the web app is React, and the programs that cross between users are small scripts that `root` owns.

## Security

**How is an agent that a web page has tricked stopped from posting to GitHub as you?** It has nothing to post with. Agents run as their own Linux user, which has no GitHub login, no SSH key, no `sudo` and no way into your home folder. In chats, a guard also blocks commands such as `git push` before they run. Publishing from Holt takes your tap, and OSS Scout's write token never lives on the box.

This does not stop a tricked agent from sending what it can read, its own model login included, somewhere over the network.

- **Separate user for agents**, checked on the installed box ([verify-boundary.sh](deploy/verify-boundary.sh)).
- **A guard that agents cannot edit** blocks pushes and GitHub writes ([guard.test.ts](server/tests/boundaries/guard.test.ts)), and Codex chats also run in a sandbox with no network ([chat-codex-runner.test.ts](server/tests/chat-codex-runner.test.ts)).
- **Publish runs as you**, only after a recent sign-in, checks and your confirmation ([publish.test.ts](server/tests/publish.test.ts), [test_publish.py](deploy/tests/test_publish.py)).
- **OSS Scout writes through GitHub Actions**, mainly [`act.yml`](https://github.com/aadityad12/oss-scout#guardrails); Holt can ask only for listed actions, and `SUBMIT_TOKEN` stays in GitHub ([allowlist.test.ts](server/tests/boundaries/allowlist.test.ts), [check-contract.sh](scripts/check-contract.sh)).
- **Few tokens, kept from agents**: at most a phone alert token and two narrow GitHub tokens, held by systemd and removed from output ([credentials.test.ts](server/tests/credentials.test.ts), [secrets.test.ts](server/tests/boundaries/secrets.test.ts)).
- **Signed-in devices only**: the web app checks who you are and that the device is paired, and refuses requests from other sites ([auth.test.ts](server/tests/boundaries/auth.test.ts)).
- **Text from strangers is not run as code** in your browser, under a strict Content-Security-Policy ([boundaries.spec.ts](web/e2e/boundaries.spec.ts), [security-headers.ts](server/src/security-headers.ts)).
- **An approval covers one step, once**, and no answer means no ([approvals.test.ts](server/tests/approvals.test.ts)). The chat's permission level decides what needs one; **Allow and stop asking** also switches that chat to Full access.
- **The audit log only grows**: the database refuses edits and deletes, and each entry is chained to the one before ([audit.test.ts](server/tests/audit.test.ts)).

The [threat model](docs/threat-model.md) lists every boundary and what is left open.

## Network

Holt uses Tailscale, a private network between your devices, today. The long-term goal is the owner's own private network ([#33](https://github.com/aadityad12/Holt/issues/33)). The server does not listen on the network itself, and only one small file ([tailscale.ts](server/src/identity/tailscale.ts)) knows about Tailscale, so the swap replaces what sits in front.

## Limits

- **Installing is experimental**, and no release has been published yet.
- **One owner, one box.** It is not hardened against hostile local users. A stolen paired device works until you revoke it.
- **Chats share one `agent` user** until each has its own container ([#29](https://github.com/aadityad12/Holt/issues/29)), so they can see each other's files.
- **Agents can use the network.** Most chats start at Full access, and a command it runs can do anything the `agent` user can, such as send what it can read.
- **Codex in the web terminal has no guard**, only the separate user. Codex chats have the guard and a sandbox.
- **Typing in the web terminal is awkward on a phone.** Use the chat.
- **No measured speed numbers yet** ([docs/measurements.md](docs/measurements.md), [#24](https://github.com/aadityad12/Holt/issues/24)).

## Install

You need an x86-64 machine with Ubuntu 24.04 or newer and `sudo`, a Tailscale account, and a Claude or ChatGPT subscription.

Until there is a release, install from a git checkout: [deploy/README.md](deploy/README.md), then [docs/operations.md](docs/operations.md#install). [docs/install.md](docs/install.md) describes the installer for releases and what was tested. See also the [device checklist](docs/install-checklist.md), [upgrades and backups](docs/upgrade.md) and [troubleshooting](docs/troubleshooting.md).

## What is planned

- **Left for v0.1:** Applier ([#120](https://github.com/aadityad12/Holt/issues/120)) and a demo video ([#40](https://github.com/aadityad12/Holt/issues/40)).
- **Next:** work that runs unattended within a budget ([#124](https://github.com/aadityad12/Holt/issues/124)), Gemini chats ([#126](https://github.com/aadityad12/Holt/issues/126)), following pull requests until merged ([#127](https://github.com/aadityad12/Holt/issues/127)), a container per chat ([#29](https://github.com/aadityad12/Holt/issues/29)), agents that coordinate ([#125](https://github.com/aadityad12/Holt/issues/125)) and your own apps ([#67](https://github.com/aadityad12/Holt/issues/67)).

See the [vision](docs/vision.md) and the [roadmap](docs/roadmap.md).

## Development

You need Node.js as in [`.nvmrc`](.nvmrc), `pnpm`, Python 3 and `build-essential`.

```bash
pnpm install --frozen-lockfile
pnpm dev
```

[Local development](docs/operations.md#local-development) explains the settings. Checks:

```bash
pnpm -r typecheck
pnpm lint
pnpm check:prices
pnpm test
pnpm -r build
./scripts/check-threat-model-links.sh
```

`pnpm test:boundaries` also needs a checkout of `oss-scout`, in `OSS_SCOUT_DIR`, beside this repository or at `~/oss-scout`.

## Project rules

Read [CONTRIBUTING.md](CONTRIBUTING.md). Tests come with every change. No tokens or cookies in the repository. No AI attribution in commits, pull requests, code or docs.

## License

[MIT](LICENSE)
