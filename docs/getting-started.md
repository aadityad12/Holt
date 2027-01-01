# Getting started

To look around, [watch the tour](screenshots/tour.gif) or [try the demo](#1-try-the-demo). Neither requires a provider account.

To run real tasks, [set up an Ubuntu host](#2-set-up-the-host), [send a read-only request](#3-run-a-first-read-only-task) and [pair your phone](#4-pick-it-up-on-another-device). A guided setup takes you through all three. Holt and its [release installer](install.md) are still experimental.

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

- an Ubuntu 24.04 or newer x86-64 machine that stays on, with your own login
  user that can use `sudo`
- a Tailscale account, with **MagicDNS** and **HTTPS Certificates** turned on
- a Claude or ChatGPT subscription (one is enough)

Holt also supports Gemini through the Antigravity CLI, which Holt does not
install. If you already use Antigravity, review the
[Gemini guard limitations](decisions/gemini-provider.md), then follow
[Gemini is optional](../deploy/README.md#gemini-is-optional).

### Read this before you change the host

- **The firewall can cut off your SSH session.** It denies all incoming
  connections except those over Tailscale. New SSH connections and other services
  on your home network stop working. Setup checks how you are connected and asks
  before it turns the firewall on. A keyboard and screen on the host is the
  simplest fallback.
- **It changes more than Holt's folder.** It adds two users, system services and
  settings that stop your own Claude Code on this host from using bypass or auto
  permission modes. Read [the guard hook](../deploy/README.md#the-guard-hook-and-agent-clis).
  A machine used only for Holt is the simplest choice.

### Run the guided setup

> The guided setup is new. Releases up to 0.2.3 do not include it. Until a newer
> [release](https://github.com/aadityad12/Holt/releases) is out, use
> [a source build](#build-from-source-instead).

On the host, as your own user (not root):

```bash
curl -fsSLO https://github.com/aadityad12/Holt/releases/latest/download/get-holt.sh
bash get-holt.sh
```

It downloads the latest release, checks its checksum and starts `deploy/setup.sh`
with `sudo`. If `curl` is missing, run `sudo apt-get install -y curl` first.

Or start from your laptop and let it connect over SSH. No clone is needed:

```bash
curl -fsSL https://github.com/aadityad12/Holt/releases/latest/download/remote-setup.sh | bash -s -- you@machine
```

You can also download `remote-setup.sh` from the release and run it with `bash`,
or run `deploy/remote-setup.sh you@machine` in a checkout.

Setup asks its questions first:

1. It checks the machine and shows what it will change.
   If Tailscale is already signed in, it also checks that nothing else uses port
   443 (Holt's page) or port 8443 (phone alerts) in Tailscale Serve. On a first
   install, a conflict stops setup before anything changes.
2. It offers the LaTeX compiler (about 580 MB). Only Applier's resumes need it, so
   the default is no. You can add it later, or pass `--latex`. Nothing has changed
   yet: it starts when you press Enter.
3. It signs the machine in to Tailscale with a link and QR code, confirms which
   login may open Holt and checks for HTTPS certificates.
4. It turns on the firewall. If you are connected over SSH (OpenSSH or Tailscale
   SSH, which setup detects), you get 120 seconds to
   confirm that a new connection over Tailscale works. Without your answer, the
   firewall goes back to how it was.

Then it installs by itself for about 10 to 15 minutes, including
`tailscale serve` on port 443. At the end it helps you sign in to Claude or
ChatGPT, offers to close your home folder to the agents, runs the boundary checks
and shows a pairing code and QR code for your first browser. Scan it or type the
code on a laptop or phone that is on your tailnet. It also offers to set up
[phone notifications](../deploy/README.md#phone-notifications-ntfy).

If anything is interrupted or left undone, run the same command again. Setup looks
at what the machine has now and continues with what is missing. See
[troubleshooting](troubleshooting.md#setup-and-the-installer) for the common
stops.

### The `holt` command

Setup installs `/usr/local/bin/holt` on the host. Run it as yourself; it asks for
your `sudo` password when a command needs it.

```bash
holt doctor                        # check Holt, the walls between users and the sign-ins
holt status                        # the service and its Tailscale address
holt logs                          # the last lines of Holt's log
holt pair                          # pair a phone or browser
holt sessions                      # list paired devices
holt revoke <id>                   # sign a device out (or --all)
holt providers                     # which providers are signed in
holt providers login <claude|codex>
holt notifications                 # set up alerts on your phone
holt add latex                     # add the LaTeX compiler
holt upgrade                       # change to the latest release
holt setup                         # run setup again, or go on with one that stopped
```

`holt help` lists them all. Releases up to 0.2.3 do not include this command.

### Build from source instead

On Ubuntu 24.04, the same guided setup builds Holt from a checkout first. Keep the
checkout in your home folder:

```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/aadityad12/Holt.git
cd Holt
sudo deploy/setup.sh
```

From your laptop, `deploy/remote-setup.sh you@machine --from-source` sends your
checkout and does the same on the host. On a newer Ubuntu, use a release, or set
Holt up by hand with [operations.md, "Install"](operations.md#install) and
[deploy/README.md](../deploy/README.md#steps).

## 3. Run a first read-only task

On the first launch, the home page shows a **Finish setting up** list: connect a
provider, try a read-only task and pair your phone. Each step gets a check mark as
you do it, and **Dismiss** hides the list.

Under **Try a read-only task**, press **Start read-only task**. Holt clones a small
public repository (you can enter another), starts a chat in **Read only** and asks
the agent to explain the layout.

To do the same yourself:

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

If no model can be chosen, open **System → Providers**. It shows whether each
provider is signed in, with the command to run on the host.

## 4. Pick it up on another device

1. Install Tailscale on the phone or second computer and sign in to the same
   tailnet with the owner's account. That device must not be a
   [subnet router or exit node](operations.md#who-counts-as-the-owner).
2. In the browser you already paired, open **System → Devices** and press
   **Pair a device**, then **Show QR code**. You do not need to go back to the host.
3. Scan it with the phone's camera, check the code and press **Pair**.
   Or open the address shown and type the code. It works once, for 5 minutes.
4. Open the same chat from **Chats** and send a follow-up.

The task runs on the host, so you can close the first browser.

A browser added this way cannot add another browser, and it does not count as a
fresh sign-in for the owner shell or Publish. For either, pair from the host:

```bash
holt pair
```

## Optional next steps

- [Phone notifications](../deploy/README.md#phone-notifications-ntfy), so you know
  when an agent needs you: run `holt notifications` on the host.
- [OSS Scout](operations.md#scout-data) finds open-source issues to work on. It
  needs its own data repository and two GitHub tokens. Holt works without it.
