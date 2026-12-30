# Getting started

To look around, [try the interactive walkthrough](demo.md#interactive-walkthrough) or [watch the tour](screenshots/tour.gif). Neither requires a provider account.

To run real tasks, [set up an Ubuntu host](#2-set-up-the-host), [send a read-only request](#3-run-a-first-read-only-task) and [pair your phone](#4-pick-it-up-on-another-device). The guided installer is experimental. It uses the [published Linux release](install.md).

## Where to run each step

- **Owner:** you, the one person who signs in to Holt. You have a normal Linux
  login with `sudo` on the host.
- **Host:** the always-on machine that runs Holt.
- **Client:** a laptop or phone that opens Holt in a browser.
- **Agent:** a coding tool working for you. On the host it runs as the
  Linux user `agent`. Holt itself runs as the user `holt`.

## 1. Try the demo

For a quick look, try the [offline walkthrough](demo.md#interactive-walkthrough).
Edit a sample project in Scout, run checks and review your changes.

For the full app, [run the local demo](../README.md#try-it-locally). It uses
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

- **The firewall can cut off your SSH session.** Provisioning sets UFW to deny incoming
  connections by default and allow Tailscale. Existing allow rules remain. New SSH
  connections and other services on your home network may stop working. Have a keyboard and screen on the host, or
  check that SSH over Tailscale works.
- **It changes more than Holt's folder.** It adds two users, system services and
  settings that stop your own Claude Code on this host from using bypass or auto
  permission modes. Read [the guard hook](../deploy/README.md#the-guard-hook-and-agent-clis).
  A machine used only for Holt is the simplest choice.

### Guided setup

Use a normal login with sudo on a dedicated host. You need Git, curl and Python 3.
If any are missing, run `sudo apt-get update && sudo apt-get install -y git curl python3`.

```bash
git clone --depth 1 https://github.com/aadityad12/Holt.git
cd Holt
./deploy/setup.sh
```

The launcher prints its plan and checks Ubuntu, systemd, disk space, network
access and the route back to your SSH client. If Tailscale is installed, it
also checks for conflicting services on ports 443 and 8443. Use `./deploy/setup.sh --check`
to stop there. The checks contact download hosts and require no sudo.

After you approve the firewall changes, setup downloads the Linux release
matching the checkout's package version and verifies its SHA-256 checksum.
It installs the published app, so local changes and unreleased features stay
out of the installation. From an unpacked release with this launcher, it uses
that copy directly. The [manual installer](install.md) covers custom settings.
For a development build, follow [provisioning](../deploy/README.md#steps) and
[installing from source](operations.md#install).

1. **Enter your Tailscale login.** Only that account can pair devices. Follow
   the sign-in link if prompted. Leave the terminal open. The launcher runs
   the installer again for you after sign-in.
2. **Review the HTTPS address.** Approve Tailscale Serve on port 443. Holt
   checks the separation between accounts before it offers a pairing code.
   If your home directory has mode 750 or 755, setup asks before changing it
   to 700. This removes access for other users and services. Decline if you
   need to review what depends on that access.
3. **Choose Claude or Codex.** Complete the provider's sign-in as prompted.
   If sign-in fails, retry or switch providers at the same prompt. Skip if
   already connected or to finish sign-in later with `./deploy/connect.sh`.
4. **Pair a browser.** On a different device signed in to Tailscale as the
   owner, open the printed pairing URL and enter the private code within five
   minutes. The host's own tailnet requests are refused.

### If setup stops

- **Before installation** fix the failed check and rerun `./deploy/setup.sh`.
  For SSH, reconnect over Tailscale or switch to the host's console.
- **During installation** rerun the same command from the same checkout.
  It downloads the archive again and reuses the installer's saved choices.
  Changes already made to the host remain in place.
- **During connection** rerun `./deploy/connect.sh` as your normal user.
  Check `tailscale serve status` for a conflicting route. If the account checks
  fail, [resolve the FAIL lines](troubleshooting.md) before pairing.
- **Expired code** run `sudo -u holt holt-admin pair` for a fresh one.

## 3. Run a first read-only task

Open **New chat** and select a model from the provider you signed in to.
On a new workspace, choose **Try a read-only task** to load sample notes.
Review the draft and confirm **Read only**, then press **Send**. A reply
with a short handoff and next steps confirms the provider works.

If your version has no starter, choose **Read only** yourself and send
“Turn these notes into two next steps. The dashboard needs review and the
rollout checklist needs an owner.” A blank chat normally starts at **Full access**.

You can do this without adding a project. When you're ready, use **Project →
New project…** to add a repository. **Read only** blocks edits. Your provider
can still receive files the agent reads. Review the [security model](threat-model.md)
before adding sensitive material.

## 4. Pick it up on another device

1. Install Tailscale on the second client and sign in to the same tailnet with the
   owner's account. That client must not be a
   [subnet router or exit node](operations.md#who-counts-as-the-owner).
2. On the host, make a new one-time code:

   ```bash
   sudo -u holt holt-admin pair
   ```

3. Open the **same chat URL** on your phone. Holt asks for the code and a
   device name, then returns you to that chat. Enter the code within five
   minutes. Keep it separate from the URL.
4. Send a follow-up, such as “Which task still needs an owner?” If you used
   the printed pairing address instead, find the conversation under **Chats**.

The task runs on the host, so you can close the first client's browser.

## Optional next steps

- [Phone notifications](../deploy/README.md#phone-notifications-ntfy), so you know
  when an agent needs you.
- [OSS Scout](operations.md#scout-data) finds open-source issues to work on. It
  needs its own data repository and two GitHub tokens. Holt works without it.
