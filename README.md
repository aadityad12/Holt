# <img src="docs/brand/holt-current-symbol.svg" width="47" alt=""> Holt

Holt is a self-hosted workspace for the AI subscriptions you already have. Run Claude Code, Codex and Gemini (Antigravity) on your own Linux machine. Switch providers mid-chat, follow an open-source contribution through review or prepare a job application. Your work keeps running when you close your laptop.

[Website](https://aadityad12.github.io/Holt/) · [Documentation](docs/README.md) · [Set up a host](docs/getting-started.md) · [Next release](docs/roadmap.md#next-release) · [Changelog](CHANGELOG.md) · [Contribute](CONTRIBUTING.md) · [MIT license](LICENSE)

![Holt demo showing model selection, a running task and the same changes on desktop and phone](docs/screenshots/tour.gif)

There are two ways to start:

- **[Try it in a browser](#try-it-in-a-browser).** Sample data, no sign-in, nothing to set up.
- **[Run it on your own machine](#run-it-on-your-own-machine).** Real tasks on your Ubuntu box, with your subscriptions.

## Try it in a browser

[Try the interactive demo](https://aadityad12.github.io/Holt/site/demo.html). Read a sample issue, edit the code in Scout, run checks and review your diff. No sign-in or agent subscription is required. You can also [build the offline walkthrough](docs/demo.md#interactive-walkthrough).

### Try it locally

You need git, [Node.js 22](.nvmrc) (22.12 or newer in the 22.x line) and pnpm (`corepack enable` provides it). On Linux, also install a C++ toolchain, `make` and Python 3 (`build-essential` and `python3` on Ubuntu). Run the demo as your regular user.

```sh
git clone https://github.com/aadityad12/Holt.git
cd Holt
pnpm install --frozen-lockfile
pnpm demo
```

Open the sign-in link on the same computer. Keep the link private. Pick **Keep hot tiles in the cache** from Chats, then open **Changes**. The [demo](docs/demo.md) uses sample data and scripted replies. It needs no subscriptions or Tailscale. Press Ctrl+C to stop it and delete its data.

## Run it on your own machine

You need:

- an always-on Ubuntu 24.04+ x86-64 machine, with a login that can use `sudo`
- a Tailscale account
- a Claude or ChatGPT subscription (one is enough)

Read the [firewall warning](docs/getting-started.md#read-this-before-you-change-the-host) first. Then run the [guided setup](docs/getting-started.md#run-the-guided-setup). It checks the machine, installs Holt, connects a provider and pairs your first browser. Start it from either end.

> Releases up to 0.2.2 include neither script below. Until a newer [release](https://github.com/aadityad12/Holt/releases) is out, [build from source](docs/getting-started.md#build-from-source-instead).

**On the Ubuntu machine**, as your own user:

```sh
curl -fsSLO https://github.com/aadityad12/Holt/releases/latest/download/get-holt.sh
bash get-holt.sh
```

From a checkout on Ubuntu 24.04, run `sudo ./deploy/setup.sh` instead.

**Or from your laptop, over SSH**, with no clone:

```sh
curl -fsSL https://github.com/aadityad12/Holt/releases/latest/download/remote-setup.sh | bash -s -- you@machine
```

Add `--dry-run` to see what it would do first.

After you pair your first browser, Holt guides you through a [first read-only task](docs/getting-started.md#3-run-a-first-read-only-task) and [pairing your phone](docs/getting-started.md#4-pick-it-up-on-another-device) with a QR code from **System → Devices**. On the machine, the `holt` command covers everyday jobs: `holt doctor`, `holt pair`, `holt providers` and `holt notifications`.

Holt is for one owner. Chats share a Linux user and may have network access. **Full access** allows commands without asking first. Review the [security model](docs/threat-model.md) before connecting sensitive projects.

## What you can do

Switch providers in a chat, run projects side by side and [track usage](docs/usage.md) across devices. Optional connectors build on the same subscriptions and host. **OSS Scout** finds issues to work on, **Applier** prepares job applications and **Inbox** turns a saved note or link into a chat.

| Review a change                                                                                            | Check usage                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [![Chat and code diff in dark mode](docs/screenshots/changes-dark.png)](docs/screenshots/changes-dark.png) | [![Usage across providers](docs/screenshots/usage-light.png)](docs/screenshots/usage-light.png) |

[Roadmap](docs/roadmap.md) · [Troubleshooting](docs/troubleshooting.md) · [Upgrades](docs/upgrade.md) · [Report a bug](https://github.com/aadityad12/Holt/issues/new/choose)

## Inspiration

[T3 Code](https://github.com/pingdotgg/t3code) inspired Holt’s approach to using multiple AI providers together and following long-running tasks across devices. Holt extends those ideas to apps that keep track of work over time, from reviewing open-source contributions to preparing job applications.
