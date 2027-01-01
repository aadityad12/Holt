# Install Holt

Holt is early software, and this installer is experimental. This page installs it
on one Ubuntu machine that stays on, such as a mini PC, and lets you use it from
your other devices over Tailscale. Holt needs no data repository of yours: OSS
Scout, which finds GitHub issues for you, is optional, and needs its own data
repository if you want it (see [Connect OSS Scout](#connect-oss-scout)).

There are two ways in:

- **[Guided setup](#guided-setup)**, for a person at a terminal. It asks a few
  questions, installs, and helps you sign in and pair.
- **[`install.sh`](#run-installsh-yourself)**, the installer underneath, for when
  you want each step under your own control or are scripting it.

Both need a [published release](https://github.com/aadityad12/Holt/releases) with a
Linux archive and checksum, or a source checkout on Ubuntu 24.04.

> Releases up to 0.2.3 do not include the guided setup, and their `install.sh`
> differs from what this page describes. Until a newer release is out, use
> [a source build](getting-started.md#build-from-source-instead), or follow the
> `docs/install.md` inside the release you downloaded.

## What you need

- A machine with **Ubuntu 24.04 or newer**, x86-64, that you can use `sudo` on
  from your own login user. A fresh install is best: Holt adds two users, a
  firewall and several services. 4 GB of memory or more is better for agents that
  build code. The install needs about 3.4 GB of free disk, or 4 GB with LaTeX.
- A **Tailscale account** (free for personal use). Your laptop and phone join the
  same tailnet. In the [Tailscale admin page](https://login.tailscale.com/admin/dns),
  turn on **MagicDNS** and **HTTPS Certificates**.
- A **Claude** or **ChatGPT** subscription, for the agents. On Ubuntu 24.04,
  the installer adds a narrow AppArmor profile for `/usr/bin/bwrap` when Ubuntu
  does not ship one, so ChatGPT (Codex) chats and Arena runs work while keeping
  Ubuntu's system-wide user-namespace restriction on.
- A keyboard and screen on the machine, or an SSH session. The firewall lets new
  connections in through Tailscale only, so SSH over your home network stops
  working for new connections once it is on. See [The firewall](#the-firewall).
- The machine must be online during the install: it downloads Node.js,
  Tailscale, ntfy, the agent programs and Ubuntu packages.

## Guided setup

### On the machine

As your own user:

```bash
curl -fsSLO https://github.com/aadityad12/Holt/releases/latest/download/get-holt.sh
bash get-holt.sh
```

Save the file and then run it. `curl | bash` would leave setup unable to ask you
anything. `get-holt.sh` downloads the release, checks it against its `.sha256`,
unpacks it in a temporary folder and runs its `deploy/setup.sh` with `sudo`. It
deletes the folder when setup ends.

| `get-holt.sh` option  | What it does                                    |
| --------------------- | ----------------------------------------------- |
| `--version <version>` | Get that release, not the latest one            |
| `--repo <owner/name>` | Get it from another GitHub repository           |
| `--dir <folder>`      | Unpack there for the time of setup (`/var/tmp`) |
| `--dry-run`           | Show what would be downloaded and run, and stop |
| `--verify-only`       | Download and check the release, then delete it  |
| `--save <folder>`     | Download and check it, and only keep the files  |
| `--print-latest`      | Print the version of the latest release         |

Other options go on to `setup.sh`, for example `bash get-holt.sh --latex`.

The checksum shows that the file arrived whole and is the one on the releases
page. It is not a signature: it cannot show who built the file. Holt has no
signing keys yet.

### From your laptop

From Linux or macOS, with no clone:

```bash
curl -fsSL https://github.com/aadityad12/Holt/releases/latest/download/remote-setup.sh | bash -s -- you@machine
```

The release's `remote-setup.sh` also works as a downloaded file
(`bash remote-setup.sh you@machine`). In a checkout, run it directly:

```bash
deploy/remote-setup.sh you@machine
deploy/remote-setup.sh you@machine -- --latex    # setup.sh options go after --
```

`you@machine` is your own user there, or a name from `~/.ssh/config`. The script
uses your system's `ssh` and keys, checks the machine before it sends anything,
and runs setup in your terminal. Without a `get-holt.sh` beside it, the machine
downloads that file from the release itself (with `curl` or Python, over HTTPS
only). It installs the latest release unless you choose one of these:

- `--release <version>` (or `--version`) for a particular release;
- `--archive <holt-...-linux-x64.tar.gz>` to send a release file from your laptop;
- `--from-source` to send this checkout and build it on the machine (Ubuntu 24.04
  only). Files that git ignores are not sent.

`--repo <owner/name>` takes the release from another repository, and `--dry-run`
shows what would be done over SSH and does nothing.

### From an unpacked release or a checkout

```bash
sudo ./holt-<version>-linux-x64/deploy/setup.sh   # an unpacked release
sudo deploy/setup.sh                             # a checkout, Ubuntu 24.04
```

### What setup asks and does

It checks the machine without changing it, shows its plan and waits for Enter.
When Tailscale is already signed in, the checks include ports 443 (Holt) and 8443
(phone alerts) in Tailscale Serve: on a first install, something else on either
one, or Funnel, stops setup before anything changes.
Then it signs the machine in to Tailscale if needed, confirms the login that may
open Holt, checks for HTTPS certificates and turns on the
[firewall](#the-firewall). The install then runs by itself. At the end it helps you
sign in to Claude Code or Codex, offers `chmod 700` on your home folder if the
agents can look into it, runs `verify-boundary.sh`, shows a pairing code with a
QR code and offers to set up [phone notifications](#the-holt-command). It ends with a list of anything still to do.

`setup.sh` takes `--tailscale-login`, `--owner`, `--latex`, `--no-latex`,
`--scout`, `--owner-shell`, `--adopt` and `--yes`; `--help` explains each. `--yes`
asks nothing and takes the default answers, which includes closing your home
folder. It needs a machine that is signed in to Tailscale already, and leaves
provider sign-in and pairing on the list for you.

## The `holt` command

The install puts `/usr/local/bin/holt` on the machine. Run it as your own user. It
holds no rights of its own and runs each job through `sudo`.

| Command                                        | What it does                                              |
| ---------------------------------------------- | --------------------------------------------------------- |
| `holt setup`                                   | Guided setup again, or go on with one that stopped        |
| `holt doctor`                                  | Check Holt, the walls between its users, and the sign-ins |
| `holt status`                                  | The `holt` service and `tailscale serve status`           |
| `holt logs`                                    | The last 50 lines of the log; takes `journalctl` options  |
| `holt pair`                                    | A pairing code, with a QR code on a terminal              |
| `holt sessions`                                | List the paired devices                                   |
| `holt revoke <id>` or `--all`                  | Sign a device out                                         |
| `holt providers`                               | Which providers are signed in                             |
| `holt providers login <claude\|codex\|gemini>` | Sign in, as the `agent` user                              |
| `holt notifications`                           | Set up alerts on your phone                               |
| `holt add latex`                               | Add the LaTeX compiler                                    |
| `holt upgrade`                                 | Change to the latest release ([upgrade.md](upgrade.md))   |
| `holt help`                                    | This list                                                 |

Run `holt doctor` without `sudo`: as root it skips the boundary checks. Of those it
shows what failed and how many passed; `--verbose` shows every line.

`holt notifications` prints the ntfy server URL, the topic, the username `phone`,
the steps for Android and iPhone, and a QR code in the terminal. The QR code holds
the server and topic only: the password is in no QR code or URL. To see the
password, pass `--show-password` or answer `y` when asked at a terminal.
`--no-qr` leaves the code out. `holt notifications --test` sends a test alert.

## Run `install.sh` yourself

`install.sh` asks at most for your Tailscale login and never signs in to anything
for you.

### 1. Download and check the release

On the machine, download `holt-<version>-linux-x64.tar.gz` and its `.sha256`
from the [releases page](https://github.com/aadityad12/Holt/releases), into the
same folder. Then check it, and unpack it only if the check says `OK`:

```bash
sha256sum --check holt-<version>-linux-x64.tar.gz.sha256
tar -xzf holt-<version>-linux-x64.tar.gz
```

### 2. Run the installer

```bash
sudo ./holt-<version>-linux-x64/deploy/install.sh
```

Only one Tailscale login may sign in to Holt. On a machine that is signed in to
Tailscale, the installer finds that login and asks you to confirm it; without a
terminal it uses it and says so. To name it yourself, or on a machine with a
Tailscale tag (which belongs to no person), add
`--tailscale-login you@example.com`.

It takes 10 to 15 minutes the first time. Each step prints `changed`,
`unchanged`, `skipped` or `needs you`. On a fresh machine it stops once, before
Tailscale is logged in, and prints what to do:

```bash
sudo tailscale up --operator=holt    # prints a link: open it and log in
sudo ./holt-<version>-linux-x64/deploy/install.sh
```

The second run picks up where the first stopped, turns on the firewall, writes
`/etc/holt/config.toml`, starts Holt, publishes it on your tailnet with
`tailscale serve` on port 443 and runs `holt-admin check`. It ends with
`Holt <version> is installed and running` and a short list of what is left.

It never replaces something else that already uses port 443, and never accepts
Tailscale Funnel, which would open Holt to the internet. In either case, and when
the tailnet has no HTTPS certificates, it reports `tailscale-serve needs you` and
says what to do.

| Flag                             | What it does                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `--tailscale-login <login>`      | Who may sign in to Holt                                                       |
| `--owner <user>`                 | Your login user on the machine (default: who ran `sudo`)                      |
| `--origin <https://...>`         | The address you open Holt at (default: the machine's Tailscale name)          |
| `--latex`                        | Add the LaTeX compiler (about 580 MB), for Applier's resumes                  |
| `--no-latex`                     | Leave it out. The default on a new install; one that has it keeps it          |
| `--owner-shell`                  | A browser terminal of your own user ([operations](operations.md#owner-shell)) |
| `--scout <data> <branch> <tool>` | Connect OSS Scout ([below](#connect-oss-scout))                               |
| `--adopt`                        | Manage a Holt that was [set up by hand](#a-holt-set-up-by-hand)               |

`sudo ./holt-<version>-linux-x64/deploy/install.sh --help` lists them too.

### 3. The steps a script cannot do

Each of these needs you in a browser or at an account.

1. **Sign in to a provider.** One is enough. It prints a link to open in your
   browser:

   ```bash
   holt providers login claude    # or codex
   ```

2. **Sign your browser in.** On the machine:

   ```bash
   holt pair
   ```

   On your laptop or phone, with Tailscale on, scan the QR code or open the
   address it prints (`https://<machine>.<tailnet>.ts.net/pair`) and enter the
   code within 5 minutes. For more devices, use **System → Devices** in the
   browser you just paired.

3. **Close your home folder** if other users can look into it. The `0750` that
   Ubuntu gives a new home folder is closed enough, as its group holds only you:

   ```bash
   chmod 700 ~
   ```

4. **Check the walls between the users:**

   ```bash
   holt doctor
   ```

   Nothing should have failed. A skipped check is for something you did not
   turn on. [troubleshooting.md](troubleshooting.md) explains the `FAIL` lines
   that are common on a new machine.

Phone alerts are optional: run `holt notifications`, or see [deploy/README.md,
"Phone notifications (ntfy)"](../deploy/README.md#phone-notifications-ntfy).

## The firewall

The firewall (`ufw`) lets new connections in through Tailscale only. Turning it on
while you are connected over your home network would stop you from coming back, so
the scripts do not do that without your word.

- **Guided setup**, when you are connected from outside your tailnet, asks you to
  open a second connection with `ssh you@<machine>.<tailnet>.ts.net` and goes on
  when it sees it, over OpenSSH or Tailscale SSH. You can also say that you have a keyboard and screen on the
  machine, or skip the firewall. Over an SSH connection, it then turns the
  firewall on for a 120-second trial and puts it back unless you confirm. With
  `--yes` there is nobody to ask: it runs no trial, and skips the firewall when you
  are connected from outside the tailnet unless `HOLT_FIREWALL_CONFIRMED=yes` is
  set.
- **`install.sh` and `provision.sh`** leave the firewall off while an SSH
  connection from outside the tailnet is open, and say so. They recognize a
  Tailscale SSH session as one that comes through Tailscale. After you have checked
  that SSH over Tailscale works, run:

  ```bash
  sudo HOLT_FIREWALL_CONFIRMED=yes /opt/holt/app/deploy/provision.sh --only firewall
  ```

- `HOLT_SKIP_FIREWALL=yes` (as `sudo HOLT_SKIP_FIREWALL=yes .../install.sh`)
  leaves the step out. Your home network can then reach the services of the
  machine. It does not turn off a firewall that is on already.

## If an install is interrupted

Run the same command again. Each step looks at what the machine has now and does
only what is missing, so Ctrl-C, a dropped connection or a reboot do not need
undoing. If a script stops with an error, fix what it names first.

- Guided setup prints the command that continues it. Answers that are not saved
  yet are asked again.
- If it stopped during the firewall trial, the firewall goes back by itself within
  120 seconds, and the next run asks afresh.
- `remote-setup.sh` can be run again with the same arguments. Once the firewall is
  on, use the machine's Tailscale name.

These scripts install, and do not upgrade. For a machine that runs an older
version, use [upgrade.sh](upgrade.md).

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

   Guided setup takes the same `--scout` option.

   On a machine where Holt is already installed, the installer does not change
   your config: add the `[scout]` names with `sudoedit /etc/holt/config.toml`,
   then run the installer again. Until both token files exist, it says
   `credentials needs you` and does not start Holt.

## What the installer sets up

It runs `deploy/provision.sh` from the release, which is what
[deploy/README.md](../deploy/README.md) describes: the users `holt` and `agent`,
Node.js, Tailscale, the firewall, ntfy, the guard hook, the pinned Claude Code and
Codex, and the systemd units. It does not install the Antigravity CLI for
[Gemini](../deploy/README.md#gemini-is-optional). Then it:

- copies the app to `/opt/holt/app` (root's, so Holt cannot change its own code);
- writes `/etc/holt/config.toml` from the example in the release, with your
  address, login and names in it, once. Later runs never change it;
- turns on `holt-backup.timer`, which copies the database to
  `/var/lib/holt/backups` every day and keeps the last 7
  ([upgrade.md](upgrade.md#back-up-and-restore));
- starts `holt.service`, hands port 443 of your tailnet address to it with
  `tailscale serve` and runs `sudo -u holt holt-admin check`;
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

On clean Ubuntu 24.04 virtual machines (2 CPUs, 3 GB of memory), following the
`install.sh` steps of this page as they were before the guided setup: a fresh install to a running service and a passing `holt-admin check`,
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

The guided setup (`setup.sh`, `get-holt.sh`, `remote-setup.sh`), the automatic
`tailscale serve` step and the firewall checks were added later. They are tested
with stand-ins for the system commands (`deploy/tests/test_setup.py`,
`deploy/tests/test_install.py`, `deploy/tests/test_deploy.py`). This page records
no run of them on a real machine yet.
