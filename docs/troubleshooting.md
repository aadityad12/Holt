# Troubleshooting

Each script says what failed and what to do next, and is safe to run again
after you fix it. This page covers what is not obvious from that message.

## Look first

Run this first, as your own user (no `sudo`):

```bash
holt doctor
```

It runs `holt-admin check`, `verify-boundary.sh` and the provider sign-in checks.
`holt status` and `holt logs` show the service and its log. Without the `holt`
command (an older or unfinished install), use:

```bash
systemctl status holt
journalctl -u holt -n 50 -o cat     # the server's own log, one JSON line per event
sudo -u holt holt-admin check       # one PASS, WARN, FAIL or SKIP line per check
```

[operations.md, "Check"](operations.md#check) explains each `check` line and its
exit codes.

## Setup and the installer

`deploy/setup.sh`, `get-holt.sh`, `remote-setup.sh` and `install.sh` can all be run
again. In the commands below, `/opt/holt/app/deploy/` exists once the app is
installed; before that, use the `deploy/` folder you ran them from.

### Setup or an install was interrupted

Run the same command again. Guided setup prints it when it stops; from an
installed machine, `sudo /opt/holt/app/deploy/setup.sh` also works. It checks what
the machine has now and continues with what is missing. Nothing needs to be undone
first.

- **"setup is already running in another terminal".** Go on there, or stop it.
- **Cut off during the firewall step.** A systemd timer puts the firewall back as
  it was within 120 seconds, also when the connection is gone. The next run does
  the same before it asks again. `systemctl list-timers holt-fw-rollback.timer`
  shows a timer that is still waiting.
- **The SSH connection of `remote-setup.sh` ended.** Run it again with the same
  arguments. If the firewall is on by now, give the machine's Tailscale name.
- **"run deploy/upgrade.sh".** Setup does not upgrade. Run
  [`holt upgrade`](upgrade.md).
- **"is from before the guided setup".** That release has no `setup.sh`. Choose a
  newer one, or [build from source](getting-started.md#build-from-source-instead).

### The firewall was skipped

The message names an SSH connection that "does not come through Tailscale", or
setup says `firewall  skipped`. Turning the firewall on would have stopped that
connection from being opened again. Until it is on, your home network can reach
the services of the machine.

1. On your laptop, with Tailscale on, open a new terminal and run
   `ssh you@<machine>.<tailnet>.ts.net`. It must log you in. Keep it open.
2. Then run setup again and follow the firewall step:

   ```bash
   sudo /opt/holt/app/deploy/setup.sh
   ```

   Or, without the guided questions and without a timed trial:

   ```bash
   sudo HOLT_FIREWALL_CONFIRMED=yes /opt/holt/app/deploy/provision.sh --only firewall
   ```

Setup sees both OpenSSH connections over Tailscale and sessions of Tailscale's own
SSH feature. If it still keeps waiting although you are logged in that way, type
`s`, and use the second command once you have checked that you can get in.

**"not confirmed" after the trial.** Setup put the firewall back as it was. Check
step 1, then run it again.

### Port 443 is in use, or Funnel is on

Holt is opened on port 443 of the machine's tailnet address, and phone alerts on
port 8443. When Tailscale is signed in, setup checks both before it installs
anything. For 8443, follow the steps below with that port number. Setup and the
installer never replace what is there, and never accept Tailscale Funnel, which
opens a port to the whole internet. See what is there:

```bash
tailscale serve status
tailscale funnel status
```

- **Something else is served on 443.** If you no longer need it, run
  `sudo tailscale serve --https=443 off`, then setup or the installer again. If you
  do need it, Holt needs a different machine.
- **Funnel is on for 443.** Turn it off (`sudo tailscale funnel reset` turns off
  every Funnel on the machine), check both status commands, then run setup again.
- **"no HTTPS certificates".** Turn on **MagicDNS** and **HTTPS Certificates** in
  the [Tailscale admin page](https://login.tailscale.com/admin/dns).

### Messages from the installer

**"this machine already has a Holt that install.sh did not set up".** A Holt
from a checkout of the repository is on the machine, or files of one are left.
The installer will not touch it: see [install.md, "A Holt set up by
hand"](install.md#a-holt-set-up-by-hand).

**"cannot reach deb.nodesource.com" (or another host).** The machine is offline,
DNS does not work, or a firewall blocks the host. Nothing was changed. Check
with `curl -I https://deb.nodesource.com/`.

**"waiting while another program installs updates".** A new Ubuntu machine updates
itself soon after it starts, and only one program can install software at a time.
Setup goes on by itself when that is done, which can take some minutes. After 30
minutes it stops and names the program. Let that finish, then run the same command
again.

**"needs about N MB free".** Make room on that disk (`df -h` shows which) and
run the command again.

**`config needs you` and "Tailscale is not logged in yet".** Expected on a fresh
machine: run `sudo tailscale up --operator=holt`, then the installer again.

**`credentials needs you`.** Scout is in the config and a GitHub token file is
missing or empty. Make it as [install.md, "Connect OSS
Scout"](install.md#connect-oss-scout) says, or take the three `[scout]` names out
of `/etc/holt/config.toml`, then run the installer again.

**"Holt did not start".** The log lines printed above it say why. Exit status
`78` is a config or token problem: fix it, then
`sudo systemctl reset-failed holt` and run the installer again.

**"the database kept in /var/lib/holt comes from a newer Holt".** You
uninstalled a newer release and are installing an older one. Migrations only go
forward, so install that newer release (or a newer one still).

**"kept /etc/holt/config.toml as it is".** The installer writes the config only
once. Change it with `sudoedit /etc/holt/config.toml`, then
`sudo systemctl restart holt`. After turning on `[owner_shell]` or naming a
`[publish]` user, run the installer again, which sets up their units and sudo
rules.

## verify-boundary.sh on a new machine

**`FAIL holt-arena can start the sandboxes of a run and of its grading`.** Arena
runs will fail. `sudo journalctl -u holt-arena -n 20` shows what `bwrap` said. If
`FAIL agent can make a sandbox with bwrap` is there too, start with that one,
below. The check also fails when a guard, Codex's requirements for Arena or Gemini's hooks
are missing. If the service is not running or was changed, run
`sudo /opt/holt/app/deploy/provision.sh`, then `sudo systemctl restart holt-arena`.

**`FAIL agent can make a sandbox with bwrap`.** Ubuntu 24.04 restricts unprivileged user namespaces
through AppArmor (`sysctl kernel.apparmor_restrict_unprivileged_userns` prints
`1`) and ships no active profile for `/usr/bin/bwrap`. `provision.sh` installs
a narrow profile at `/etc/apparmor.d/holt-bwrap` automatically when no other
profile covers `/usr/bin/bwrap`, while keeping the sysctl at `1`. If these
checks still fail, run `sudo /opt/holt/app/deploy/provision.sh` again and check
`sudo aa-status` and `/etc/apparmor.d/` for an existing or conflicting profile
for `/usr/bin/bwrap` (Holt leaves machines with an existing `bwrap` profile
alone). See [operations.md, "Codex chats"](operations.md#codex-chats).

**`FAIL nobody but <you> can enter /home/<you>`.** Run `chmod 700 ~`.

**`FAIL ufw is on…`, `FAIL tailscale Funnel is off` or `FAIL the box's own tailnet
name is known`.** Tailscale is not logged in yet. Log in, run the installer again
(it turns the firewall on), and run `verify-boundary.sh` again.

**The Holt web checks fail.** They need Holt running and `tailscale serve`
publishing its socket (see [Port 443](#port-443-is-in-use-or-funnel-is-on), and
`sudo tailscale serve --bg --https=443 unix:/run/holt/web.sock`).

## Providers

**System → Providers** shows each chat provider, and **Check** asks again. On the
host, `holt providers` shows the same states.

| State                  | What to do                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| **Sign in required**   | On the host, run `holt providers login <claude\|codex\|gemini>`, then press **Check**               |
| **Sign-in expired**    | A chat was refused for want of a sign-in. Sign in again with the same command, then press **Check** |
| **Not installed**      | For Claude Code or Codex, run `holt setup`. For Gemini, see below                                   |
| **Status unavailable** | Holt could not tell. A chat may still work. See below                                               |

**Gemini shows Not installed.** Holt does not install the Antigravity CLI. Either
[install it](../deploy/README.md#gemini-is-optional), or comment out
`[providers.gemini]` in `/etc/holt/config.toml` and restart Holt.

**Status unavailable** is expected when a provider's command in the config is not
the program Holt installed under `/opt/holt/agent-cli/bin`, or when that program or
its folder is not `root`'s. It also appears after an app update without
provisioning, as the chat broker is then older than the server: run
`sudo /opt/holt/app/deploy/provision.sh`, then
`sudo systemctl restart holt-chat holt` (this ends running chats). To see what the
broker answers:

```bash
sudo -u agent /usr/local/libexec/holt/agentctl provider-status claude
```

## Signing in

**`/pair` says Forbidden, or the page does not load.** Open it from a device on
your tailnet, at exactly the address in `public_origin` of
`/etc/holt/config.toml`, signed in to Tailscale as the login you gave the
installer (`[owner] tailscale_login`). Run `tailscale serve status` on the
machine: it must show `unix:/run/holt/web.sock` on port 443.

**"This device uses another tailnet login".** Switch the Tailscale app on that
device to the owner's account and load the page again.

**"This connection comes through a subnet router or exit node".** Holt cannot tell
who is behind such a device. Use another one, or stop it from offering routes and
an exit node.

**"That code did not work".** A code works once, for 5 minutes. Make a new one in
**System → Devices**, or run `holt pair` again on the host. A code made
in a browser also stops working when that browser is signed out, or when it makes a
newer code.

**A scanned code did not pair.** Scanning only fills in the form. Press **Pair**.

**"This browser was added from another browser".** Only a browser paired with a
code made on the host can add browsers. Use that browser, or run `holt pair` on
the host.

**"Too many codes were made here in the last hour".** A browser can make five codes
an hour, cancelled and replaced ones included. Wait, or run `holt pair` on the host.

**"This browser may not add a device".** Its sign-in may have ended. Pair it
again, then retry.

**"Too many failed attempts".** Wait 10 minutes, then make a new code.

**Owner shell or Publish says the sign-in is older than 12 hours.** Pairing from
another browser does not renew it. Pair this browser with a code from `holt pair`
on the host.

## Upgrades

**"does not match its checksum".** The download is incomplete or not the
release's file. Download both files again.

**"is older than the installed".** Going back is not supported, because
migrations only go forward. To return to an older release, restore a backup
made before the upgrade into that release by hand, as
[upgrade.md](upgrade.md#back-up-and-restore) shows.

### An upgrade was cut off

If `upgrade.sh` says the rollback did not finish, or the machine stopped during
an upgrade, run the same `upgrade.sh` command again. It finds
`/opt/holt/upgrade-state`, puts the old app and database back, and starts them.
If that fails too, this is what it does, by hand:

```bash
sudo systemctl stop holt-local.socket holt
sudo cat /opt/holt/upgrade-state                 # backup= names the database backup
ls /opt/holt                                     # app.old is the old app, if it is there
sudo mv /opt/holt/app /opt/holt/app.failed       # only when app.old is there
sudo mv /opt/holt/app.old /opt/holt/app          # only when app.old is there
sudo -u holt node /opt/holt/app.failed/server/dist/cli.js restore <the backup>
sudo HOLT_OWNER=<owner> HOLT_LATEX=<latex> /opt/holt/app/deploy/provision.sh   # the values in /etc/holt/install.conf
sudo rm /opt/holt/upgrade-state
sudo systemctl start holt-local.socket holt      # omit holt-local.socket if local browser access is off
```
