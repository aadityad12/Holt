# Getting started

To look around, [watch the tour](screenshots/tour.gif) or [try the demo](#1-try-the-demo). Neither requires a provider account.

To run real tasks, [set up an Ubuntu host](#2-set-up-the-host), [send a read-only request](#3-run-a-first-read-only-task) and [pair your phone](#4-pick-it-up-on-another-device). This guide uses a source checkout. The [release installer](install.md) is experimental.

## Where to run each step

- **Owner:** you, the one person who signs in to Holt. You have a normal Linux
  login with `sudo` on the host.
- **Host:** the always-on machine that runs Holt.
- **Client:** a laptop or phone that opens Holt in a browser.
- **Agent:** a coding tool working for you. On the host it runs as the
  Linux user `agent`. Holt itself runs as the user `holt`.

## 1. Try the demo

[Run the demo](../README.md#try-it-locally) on any computer you like. It uses
sample data and scripted replies, so it needs no subscription and changes nothing
on a real Holt. Open the sign-in link on the same computer and try any of these paths.

- In **Chats**, choose **Keep hot tiles in the cache** and open **Changes** to see the patch.
- In **Picks**, open **Tiles at the antimeridian render with a seam** to see how OSS Scout presents an issue.
- In **Applier**, open **Roles** to see the status of each application.

Stop the demo with Ctrl+C to delete its temporary data. The [demo guide](demo.md) explains what runs locally and which actions are simulated.

## 2. Set up the host

You need:

- an Ubuntu 24.04 or newer x86-64 machine that stays on
- a Tailscale account, with **MagicDNS** and **HTTPS Certificates** turned on
- a Claude or ChatGPT subscription for this walkthrough (one is enough)

Holt also supports Gemini via the Antigravity CLI. If you already use Antigravity,
review the [Gemini guard limitations](decisions/gemini-provider.md) before connecting it.
Sign in as the Linux user `agent` with `agy login --no-browser` after provisioning.

### Read this before you change the host

- **The firewall can cut off your SSH session.** Provisioning denies all incoming
  connections except those over Tailscale. New SSH connections and other services
  on your home network stop working. Have a keyboard and screen on the host, or
  check that SSH over Tailscale works.
- **It changes more than Holt's folder.** It adds two users, system services and
  settings that stop your own Claude Code on this host from using bypass or auto
  permission modes. Read [the guard hook](../deploy/README.md#the-guard-hook-and-agent-clis).
  A machine used only for Holt is the simplest choice.

### Run the steps

1. On the host, as the owner, get the source:

   ```bash
   sudo apt-get update && sudo apt-get install -y git rsync
   git clone https://github.com/aadityad12/Holt.git
   cd Holt
   ```

2. Follow [Before you start](../deploy/README.md#before-you-start), then the
   [provisioning and sign-in steps](../deploy/README.md#steps) for your kind of
   box. Sign in as `agent` only to the providers you use. For Codex on a host
   without a browser, use the [device sign-in](operations.md#codex-chats) at that
   step.

3. Back in your normal account, in the Holt checkout, enable pnpm and check
   the tools needed for the build. Use Node.js 22.12 or later in the 22.x line.

   ```bash
   sudo corepack enable pnpm
   node --version
   pnpm --version
   ```

4. Follow [Install](operations.md#install) **from step 2**. You already ran its
   step 1. Without OSS Scout, leave the `[scout]` names empty and create no GitHub
   tokens.

5. Check that the agent cannot browse your home directory. On a dedicated
   host, you can limit access to your account with the command below. It also
   removes access for other users and services that rely on that directory.

   ```bash
   chmod 700 ~
   ```

6. Follow [Holt over Tailscale](../deploy/README.md#holt-over-tailscale) to make
   Holt reachable on your private network, run the boundary checks and pair
   your first browser. Run the checks as the owner from the checkout and
   [resolve failures](troubleshooting.md) before pairing.

## 3. Run a first read-only task

On the paired client:

1. Open **New chat**.
2. Choose **Project → New project…** and add a small public GitHub repository that you do not mind
   sending to your provider.
3. Choose a model. Set permission to
   [**Read only**](operations.md#chat-sessions) and check it before you send.
   A chat with no project starts at **Full access**, so do not rely on the
   default.
4. Send:

   > Explain how this project is laid out and name three files to read first.
   > Do not change anything.

**Read only** blocks edits. Your provider can still receive the files the agent reads. See the
[security model](threat-model.md) before you add anything sensitive.

## 4. Pick it up on another device

1. Install Tailscale on the second client and sign in to the same tailnet with the
   owner's account. That client must not be a
   [subnet router or exit node](operations.md#who-counts-as-the-owner).
2. On the host, make a new one-time code:

   ```bash
   sudo -u holt holt-admin pair
   ```

3. On the client, open `https://<host>.<tailnet>.ts.net/pair` and enter the code
   within 5 minutes.
4. Open the same chat from **Chats** and send a follow-up.

The task runs on the host, so you can close the first client's browser.

## Optional next steps

- [Phone notifications](../deploy/README.md#phone-notifications-ntfy), so you know
  when an agent needs you.
- [OSS Scout](operations.md#scout-data) finds open-source issues to work on. It
  needs its own data repository and two GitHub tokens. Holt works without it.
