# <img src="docs/brand/holt-current-symbol.svg" width="47" alt=""> Holt

**One place for your developer subscriptions. One machine that keeps working 24/7.**

Holt runs Claude Code, Codex and Gemini (Antigravity) on a Linux machine you own. Start a task on your laptop and close the lid. The host keeps working while you check progress, answer questions or review changes from your phone.

![Holt demo showing model selection, a running task and the same changes on desktop and phone](docs/screenshots/tour.gif)

## Try it locally

You need git, [Node.js 22](.nvmrc) (22.12 or newer in the 22.x line) and pnpm (`corepack enable` provides it). On Linux, also install a C++ toolchain, `make` and Python 3 (`build-essential` and `python3` on Ubuntu). Run the demo as your regular user.

```sh
git clone https://github.com/aadityad12/Holt.git
cd Holt
pnpm install --frozen-lockfile
pnpm demo
```

Open the link it prints. Pick **Keep hot tiles in the cache** from Chats, then open **Changes**. The [demo](docs/demo.md) uses sample data and scripted replies. It needs no subscriptions or Tailscale. Press Ctrl+C to stop it and delete its data.

## Run it on your own machine

Use an always-on Ubuntu 24.04+ x86-64 machine, Tailscale and a Claude, ChatGPT or Antigravity (Gemini) subscription. You can connect any combination.

[Getting started](docs/getting-started.md) takes you from the demo to a source setup, a first read-only task and a second device. Read its firewall warning before you change a machine.

Holt is for one owner. Chats share a Linux user and may have network access. **Full access** allows commands without asking first. Review the [security model](docs/threat-model.md) before connecting sensitive projects.

## What you can do

Switch providers in a chat, run projects side by side and [track usage](docs/usage.md) across devices. Optional connectors build on the same subscriptions and host. **OSS Scout** finds issues to work on, **Applier** prepares job applications and **Inbox** turns a saved note or link into a chat.

| Review a change                                                                                            | Check usage                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [![Chat and code diff in dark mode](docs/screenshots/changes-dark.png)](docs/screenshots/changes-dark.png) | [![Usage across providers](docs/screenshots/usage-light.png)](docs/screenshots/usage-light.png) |

[0.2.0 changes](CHANGELOG.md) · [Roadmap](docs/roadmap.md) · [Troubleshooting](docs/troubleshooting.md) · [Upgrades](docs/upgrade.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
