# Install Holt

This experimental installer requires a [published release](https://github.com/aadityad12/Holt/releases) with a Linux archive and checksum. For a first install, use [guided setup](getting-started.md#guided-setup). The steps below are the manual alternative.

Holt is early software. This page installs it on one Ubuntu machine that stays
on, such as a mini PC, and lets you use it from your other devices over
Tailscale. Holt needs no data repository of yours: OSS Scout, which finds GitHub
issues for you, is optional, and needs its own data repository if you want it
(see [Connect OSS Scout](#connect-oss-scout)).

## What you need

- A machine with **Ubuntu 24.04 or newer**, x86-64, that you can use `sudo` on.
  A fresh install is best: Holt adds two users, a firewall and several services.
  8 GB of memory and 100 GB of disk are suggestions; the install itself takes
  about 4 GB.
- A **Tailscale account** (free for personal use). Your laptop and phone join the
  same tailnet. In the [Tailscale admin page](https://login.tailscale.com/admin/dns),
  turn on **MagicDNS** and **HTTPS Certificates**.
- A **Claude** or **ChatGPT** subscription, for the agents. On Ubuntu 24.04,
  the installer adds a narrow AppArmor profile for `/usr/bin/bwrap` when Ubuntu
  does not ship one, so ChatGPT (Codex) chats and Arena runs work while keeping
  Ubuntu's system-wide user-namespace restriction on.
- A keyboard and screen on the machine, or an SSH session over Tailscale. The
  firewall closes every other way in, so an SSH session over your home network
  stops working for new connections once Tailscale is up.
- The machine must be online during the install: it downloads Node.js,
  Tailscale, ntfy, the agent programs and Ubuntu packages.

## 1. Download and check the release

On the machine, download `holt-<version>-linux-x64.tar.gz` and its `.sha256`
from the [releases page](https://github.com/aadityad12/Holt/releases), into the
same folder. Then check it, and unpack it only if the check says `OK`:

```bash
sha256sum --check holt-<version>-linux-x64.tar.gz.sha256
tar -xzf holt-<version>-linux-x64.tar.gz
```

The checksum shows that the file arrived whole and is the one on the releases
page. It is not a signature: it cannot show who built the file. Holt has no
signing keys yet.

## 2. Run the installer

Give it the login you sign in to Tailscale with. Only that login can sign in to
Holt:

```bash
sudo ./holt-<version>-linux-x64/deploy/install.sh --tailscale-login you@example.com
```

It takes 10 to 15 minutes the first time. Each step prints `changed`,
`unchanged`, `skipped` or `needs you`. On a fresh machine it stops once, before
Tailscale is logged in, and prints what to do:

```bash
sudo tailscale up --operator=holt    # prints a link: open it and log in
sudo ./holt-<version>-linux-x64/deploy/install.sh
```

The second run picks up where the first stopped, turns on the firewall, writes
`/etc/holt/config.toml`, starts Holt and runs `holt-admin check`. It ends with
`Holt <version> is installed and running` and a short list of what is left.

Running it again at any time changes nothing that is already right. If it stops
with an error, it says what to fix; fix that and run the same command again.
Ctrl-C is safe too: run it again to finish.

Three parts are optional, each one flag:

- `--no-latex` leaves out the LaTeX compiler (about 580 MB). Only Applier's
  resumes need it.
- `--owner-shell` adds a terminal of your own login user in the browser, next to
  the agent's. It is off without the flag; see
  [operations.md, "Owner shell"](operations.md#owner-shell).
- `--scout <data repo> <branch> <tool repo>` connects OSS Scout; see
  [Connect OSS Scout](#connect-oss-scout).

`sudo ./holt-<version>-linux-x64/deploy/install.sh --help` lists every flag.

## 3. Connect and pair

If your release includes `deploy/connect.sh` and you use the default Tailscale
origin, run it as your normal user. It guides you through the steps below.

1. Serve Holt privately on your tailnet. Check `tailscale serve status` first
   to avoid replacing an existing route.

   ```bash
   sudo tailscale serve --bg --https=443 unix:/run/holt/web.sock
   ```

2. Check the separation between users as your normal login.

   ```bash
   /opt/holt/app/deploy/verify-boundary.sh
   ```

   Resolve [any failures](troubleshooting.md) before proceeding. Holt requires
   your home directory to have mode 700. If needed, review the impact on other
   accounts and services before running `chmod 700 ~`.

3. Sign in to one provider. For Claude use `sudo -u agent -i /opt/holt/agent-cli/bin/claude auth login`.
   For ChatGPT use `sudo -u agent -i /opt/holt/agent-cli/bin/codex login --device-auth`.
4. Run `sudo -u holt holt-admin pair`. Open the printed address on another
   device signed in to Tailscale as the owner. Enter the private code within
   five minutes. Pair each device with a fresh code.

Phone alerts are optional: [deploy/README.md, "Phone notifications
(ntfy)"](../deploy/README.md#phone-notifications-ntfy) sets up the ntfy app.

## Connect OSS Scout

OSS Scout finds GitHub issues for you each night and Holt shows them on the Picks
page. It needs three things of yours on GitHub: a **data repository** that the
scout writes to, the **branch** it writes to, and your **copy of
[oss-scout](https://github.com/aadityad12/oss-scout)** that runs the nightly
job. Set those up as the oss-scout README says, then:

1. Make the two fine-grained GitHub tokens, as
   [operations.md, "Create the GitHub tokens"](operations.md#create-the-github-tokens)
   says. They go in files that only root can read, through an editor, so they are
   never on a command line or in your shell history.
2. Run the installer with the three names:

   ```bash
   sudo ./holt-<version>-linux-x64/deploy/install.sh --scout you/scout-data scout/data you/oss-scout
   ```

   On a machine where Holt is already installed, the installer does not change
   your config: add the `[scout]` names with `sudoedit /etc/holt/config.toml`,
   then run the installer again. Until both token files exist, it says
   `credentials needs you` and does not start Holt.

## What the installer sets up

It runs `deploy/provision.sh` from the release, which is what
[deploy/README.md](../deploy/README.md) describes: the users `holt` and `agent`,
Node.js, Tailscale, the firewall, ntfy, the guard hook, the pinned Claude Code and
Codex, and the systemd units. Then it:

- copies the app to `/opt/holt/app` (root's, so Holt cannot change its own code);
- writes `/etc/holt/config.toml` from the example in the release, with your
  address, login and names in it, once. Later runs never change it;
- turns on `holt-backup.timer`, which copies the database to
  `/var/lib/holt/backups` every day and keeps the last 7
  ([upgrade.md](upgrade.md#back-up-and-restore));
- starts `holt.service` and runs `sudo -u holt holt-admin check`;
- writes `/etc/holt/install.conf`, its own record that it set this Holt up.

No token is ever passed on a command line, printed or written anywhere but
`/etc/holt/credentials`, whose files are `root:root` `0600`.

## A Holt set up by hand

If this machine already runs a Holt that was set up from a checkout of the
repository ([operations.md, "Install"](operations.md#install)), the installer
stops and changes nothing. To let it manage that Holt from now on, back the
database up ([upgrade.md](upgrade.md#back-up-and-restore)), then add `--adopt`.
It keeps your config and data, and then replaces the app with the release's
when you run [upgrade.sh](upgrade.md).

## Uninstall

```bash
sudo /opt/holt/app/deploy/uninstall.sh
```

This stops and removes Holt's services, programs, and any AppArmor profile
Holt added for `/usr/bin/bwrap` (`/etc/apparmor.d/holt-bwrap`, leaving any
profile shipped by Ubuntu or added by you alone). It keeps the database and
its backups, the config and tokens, the agent's logins and clones, and the
users, so running `install.sh` of the same release or a newer one puts Holt
back as it was.

```bash
sudo /opt/holt/app/deploy/uninstall.sh --purge
```

This also deletes all of that, for good, after you type `purge`. Both leave the
packages that other programs may use (Node.js, Tailscale, ntfy, TeX Live, gh,
tmux), the firewall rules and Tailscale's login.

## How this was tested

### Guided setup on Ubuntu 24.04.5

We tested a fresh Ubuntu cloud image with 3 GB of RAM, a normal login with
passwordless sudo and the published 0.2.2 archive. To repeat the checks on
a disposable VM, use [guided setup](getting-started.md#guided-setup).

1. From a non-Tailscale SSH session, run `./deploy/setup.sh --check`. It should
   stop before provisioning. Switch to the VM console and repeat the check.
2. Run `./deploy/setup.sh` and follow the prompts. At the Tailscale sign-in
   link, press Ctrl+C and rerun the same command. We saw the marker and app
   stay unchanged, the firewall stay inactive and the sign-in prompt return.
3. Without a tailnet, `./deploy/connect.sh` must stop before pairing. In a
   separate service check we used the manual installer's `--origin` option
   with a reserved test address. The service started, `holt-admin check`
   passed and the local health endpoint returned `{"ok":true}`.
4. With the owner's home set to mode 700, 222 boundary checks passed. The
   three failures were the offline Tailscale node, inactive firewall and
   missing tailnet name. Do not pair with failed checks. A real tailnet,
   provider sign-in and second device still need end-to-end verification.

### Earlier manual installer tests

On clean Ubuntu 24.04 virtual machines (2 CPUs, 3 GB of memory), following only
this page: a fresh install to a running service and a passing `holt-admin check`,
a second run that changed nothing, Ctrl-C during provisioning followed by a
second run that finished, the upgrade and failed-migration rollback of
[upgrade.md](upgrade.md) (both with local browser access off and with
`[local_browser] enabled = true` while connections hit port 844 throughout), a
backup and a restore, uninstall and a reinstall that kept the data, local
certificate and signed-in devices, a `--purge` that left no Holt unit, file or
`/etc/hosts` line, and `verify-boundary.sh`. Tailscale cannot log in there, so
the steps after its login were checked against a stand-in for its local API (as
the server's tests use), and not against a real tailnet; the three
`verify-boundary.sh` checks that need a real tailnet (`ufw`, `tailscale serve`,
and the tailnet HTTPS probe) failed as expected, while the `bwrap` and Arena
namespace checks passed with `kernel.apparmor_restrict_unprivileged_userns = 1`.
