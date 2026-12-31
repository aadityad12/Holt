# Troubleshooting

Each script says what failed and what to do next, and is safe to run again
after you fix it. This page covers what is not obvious from that message.

## Look first

```bash
systemctl status holt
journalctl -u holt -n 50 -o cat     # the server's own log, one JSON line per event
sudo -u holt holt-admin check       # one PASS, WARN, FAIL or SKIP line per check
```

[operations.md, "Check"](operations.md#check) explains each `check` line and its
exit codes.

## The installer

**"this machine already has a Holt that install.sh did not set up".** A Holt
from a checkout of the repository is on the machine, or files of one are left.
The installer will not touch it: see [install.md, "A Holt set up by
hand"](install.md#a-holt-set-up-by-hand).

**"cannot reach deb.nodesource.com" (or another host).** The machine is offline,
DNS does not work, or a firewall blocks the host. Nothing was changed. Check
with `curl -I https://deb.nodesource.com/`.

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

**`FAIL /home/<you> is 0700 and owned by <you>`.** Run `chmod 700 ~`.

**`FAIL ufw is on…`, `FAIL tailscale Funnel is off` or `FAIL the box's own tailnet
name is known`.** Tailscale is not logged in yet. Log in, run the installer again
(it turns the firewall on), and run `verify-boundary.sh` again.

**The Holt web checks fail.** They need Holt running and `tailscale serve`
publishing its socket ([install.md, step 3](install.md#3-the-steps-a-script-cannot-do)).

## Signing in

**`/pair` says Forbidden, or the page does not load.** Open it from a device on
your tailnet, at exactly the address in `public_origin` of
`/etc/holt/config.toml`, signed in to Tailscale as the login you gave the
installer (`[owner] tailscale_login`). Run `tailscale serve status` on the
machine: it must show `unix:/run/holt/web.sock` on port 443.

**"That code did not work".** A code works once, for 5 minutes. Run
`sudo -u holt holt-admin pair` again.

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
