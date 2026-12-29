# Setting up the mini PC

These scripts turn an Ubuntu 24.04 (or newer) box into a Holt host. They install
the tools, create the two users that keep the agent away from your keys, and set
up phone notifications.

To install a release, use `install.sh` as [docs/install.md](../docs/install.md)
says: it runs `provision.sh` and does the rest. This page is for a Holt set up
from a checkout.

- `install.sh`, `upgrade.sh` and `uninstall.sh` install, upgrade (with a backup
  and a rollback) and remove a release ([docs/install.md](../docs/install.md),
  [docs/upgrade.md](../docs/upgrade.md)). `install-common.sh` is what they share.
- `provision.sh` skips the LaTeX compiler when run with `HOLT_LATEX=no`
  (`install.sh --no-latex`). It installs speech to text only with
  `HOLT_DICTATION=yes`, which `install.sh` sets unless `--no-dictation` is given.

- `provision.sh` sets everything up. Run it as root. It is safe to run again:
  each step prints `changed`, `unchanged` or `skipped`.
- `verify-boundary.sh` checks the result and prints PASS or FAIL per check.
- `files/` holds the files that `provision.sh` installs.
- `systemd/holt.service` is the unit for the Holt server. `provision.sh`
  installs it and the `holt-admin` command but does not start the service. See
  [docs/operations.md](../docs/operations.md) for installing the app, running,
  checking and stopping it.

## The two users

| User    | Holds                                                                    | Cannot                                              |
| ------- | ------------------------------------------------------------------------ | --------------------------------------------------- |
| `holt`  | the Holt server and every token, in `/etc/holt` and `/var/lib/holt`      | write to `/home/agent`                              |
| `agent` | the Claude Code and Codex logins, the clones in `/srv/agent/oss-contrib` | read anything of `holt`'s, use sudo, push to GitHub |

`holt` can do exactly one thing as `agent`: run
`/usr/local/libexec/holt/agentctl`, through the rule in
`/etc/sudoers.d/holt-agentctl`. That program has `ping`, `clone <owner/repo>`,
`workspace-status <owner/repo>`, the folders of projects (`clone-copy`,
`project-create` and `folder-remove`) and the agent session commands (`start`, `stop`,
`list`, `status`, `capture` and `attach`, see
[docs/operations.md](../docs/operations.md), "Agent sessions"), and checks every
argument itself.

Your own login user joins group `contrib`, so you can work in the same clones.
Log out and back in once for that to take effect.

## The shared clones

`provision.sh` creates `/srv/agent/oss-contrib` (`agent:contrib`, `2770`) under
`/srv/agent`, which only `root` can change (and outside `/srv/holt`, which the
agent guard blocks). `agent` and your login user (group
`contrib`) work there, `holt` can only read through an ACL entry, and every other
user is kept out. Nothing is mounted. If `/srv/holt/oss-contrib` exists from an
earlier install, `provision.sh` moves it into `/srv/agent/oss-contrib` on the
same filesystem so ACLs survive, without leaving a symlink behind. If
`/home/agent/oss-contrib` still holds files, the script stops: move them to
`/srv/agent/oss-contrib` and run it again.
It also installs `/usr/local/bin/holtgit`, adds
`OSS_CONTRIB_DIR=/srv/agent/oss-contrib` to your shell files and
`safe.directory = /srv/agent/oss-contrib/*` to your git config, so git agrees to
work in clones that `agent` owns. That pattern needs git 2.46 or newer; the
script warns when git is older.

Because `agent` can write inside `.git/`, check the clones before you run git in
them, and push with `holtgit`, which turns hooks off but not the `http.*`
settings. The clones have only `origin`, the upstream project (a `fork` remote is
planned in #23), so push to your fork by its address, without `-u`:

```bash
holt-admin workspaces audit      # as your own login user
holtgit -C /srv/agent/oss-contrib/<owner>__<repo> push https://github.com/<you>/<repo> <branch>
```

See [docs/operations.md](../docs/operations.md), "Workspaces", for what the audit
covers and what `holtgit` does not.

## Agent sessions

`provision.sh` also creates `/srv/agent/briefings` (`holt:agent`, `2750`: Holt
exports a briefing there, `agent` reads it; migrated from `/srv/holt/briefings`
if present) and `/srv/holt/tmux` (`agent:agent`,
`0700`: the tmux socket of the sessions). It installs `/etc/holt/tmux.conf`
(owned by `root`, so `agent` cannot change the tmux server's settings; `agent`
gets search permission on `/etc/holt` through an ACL) and
`holt-tmux.service`, which runs the tmux server as `agent` in its own cgroup.
The sessions are therefore not in `holt.service`: that unit keeps
`ProtectHome=yes` and `PrivateTmp=yes`, and restarting Holt does not kill the
sessions. `provision.sh` enables and starts `holt-tmux.service` but never
restarts it. Copy the `[sessions]` and `[providers.*]` tables from
`server/config.example.toml` to `/etc/holt/config.toml` and change the
provider command lines if your `claude` or `codex` take other arguments. Keep
the programs as absolute paths (the example uses `/opt/holt/agent-cli/bin`).

The web terminal attaches a shared PTY per session using `node-pty`, whose
native C++ addon is compiled during `pnpm install` (enabled via
`onlyBuiltDependencies` in `pnpm-workspace.yaml`). That build needs a C++
toolchain (`build-essential`: `g++`, `make`) and `python3`. `provision.sh`
installs both on Ubuntu; on any other build host, install a C++ toolchain and
Python 3 before running `pnpm install`.

The agent tells Holt when it needs you through a second socket,
`/run/holt/agent.sock` (`0660`, `holt:agent`), which serves two routes
(`POST /internal/agent-event` and `POST /internal/permission-request`) and checks a
per-session token on each. `/run/holt` is
`0711` (`holt:holt`), so `agent` can traverse it to reach `agent.sock` without
being able to list the directory. `provision.sh`
installs the hook it uses, `/usr/local/libexec/holt/holt-hook` (`root:root`,
`0755`), and names it in `/etc/claude-code/managed-settings.d/50-holt-guard.json`
for `Notification`, `PermissionRequest`, `Stop` and the agent's activity. The
unit runs with the extra group `agent` (`SupplementaryGroups=agent`) so that it
can give the socket to that group; `web.sock` stays `0600 holt`, which `agent`
cannot open. See `docs/operations.md`, "Agent events and notifications".

## Owner shell (off by default)

Holt can show a shell of your own login user in the browser. It is set up only
when `/etc/holt/config.toml` turns it on:

```toml
[owner_shell]
enabled = true
unix_user = "<your login>"
```

Run `sudo HOLT_OWNER=<your login> deploy/provision.sh` after that change. It
creates `/srv/holt/owner-tmux` (yours, `0700`), installs and starts
`holt-owner-shell.service` (a tmux server running as you), gives you search
permission on `/etc/holt` so that server can read `tmux.conf`, and installs
`/etc/sudoers.d/holt-ownerctl`, which lets `holt` run
`/usr/local/libexec/holt/ownerctl attach` as you and nothing else. With the
shell off, the script installs none of that (`ownerctl` itself is always
installed and does nothing for anyone without the rule), and removes the rule if
it was there.

Then run `deploy/verify-boundary.sh`, which checks that `agent` cannot reach the
shell and that `holt` can run nothing else as you. Opening the shell needs a sign-in less than
12 hours old and refuses a clone with git traps: see
[docs/operations.md](../docs/operations.md), "Owner shell".

## Publish

The Work page can push a branch to your fork and open the pull request. It needs
your login user in `[publish]` or `[owner_shell]` (the owner shell itself can
stay off), then `sudo HOLT_OWNER=<your login> deploy/provision.sh`, which
installs `gh`, `/opt/oss-scout` (with a weekly update timer, when `[scout]` is
set in the config),
`/srv/holt/owner-gh` and `/etc/sudoers.d/holt-ownerctl-publish` (`holt` may run
`ownerctl publish` as you and nothing else). Log in once as you:
`GH_CONFIG_DIR=/srv/holt/owner-gh gh auth login --insecure-storage`. See
[docs/operations.md](../docs/operations.md), "Publish".

## LaTeX compiler

`provision.sh` installs pdfLaTeX (about 580 MB from Ubuntu's TeX Live) and
`holt-latex.socket`. Each document is compiled in a sandbox of its own, with no
network, no files of this machine and hard limits. Only `holt` can use it. See
[docs/operations.md](../docs/operations.md), "LaTeX", for the limits and how to check a
file of yours, and [docs/threat-model.md](../docs/threat-model.md), "Compiling LaTeX",
for the design.

## Dictation

With `HOLT_DICTATION=yes`, `provision.sh` downloads a speech model (731 MB, pinned hash) and
installs `holt-dictation.socket`. The service behind it has no network and a user of its own.
See [docs/operations.md](../docs/operations.md), "Dictation".

## Before you start

1. Make sure you can reach the box over Tailscale (for example
   `ssh minipc` from your laptop with Tailscale on). The firewall step blocks
   every connection that does not come through Tailscale, so an SSH session over
   your home network stops working for new connections. A keyboard and screen on
   the box also work as a fallback. (Note: `ufw`'s default `before.rules` still
   permits mDNS on UDP 5353 on the LAN; everything else is denied by default.)
2. In the [Tailscale admin page](https://login.tailscale.com/admin/dns), turn on
   **MagicDNS** and **HTTPS Certificates**. The ntfy step needs both.

## Steps

### On a box where Tailscale is already logged in

```bash
# 1. Set everything up
sudo deploy/provision.sh

# 2. Confirm idempotency (every step should print "unchanged")
sudo deploy/provision.sh

# 3. Log the agent CLIs in, once each, as the agent user
sudo -u agent -i
claude    # follow the login prompts, then /exit
codex     # follow the login prompts, then exit
exit
```

Run `deploy/verify-boundary.sh` last, after Holt is installed and started
(`docs/operations.md`, "Install") and `tailscale serve` publishes its socket
(see "Holt over Tailscale" below). It also checks the live web socket and the
Serve configuration, so its Holt checks FAIL before those exist.

### On a fresh box (Tailscale not installed yet)

```bash
# 1. First pass installs Tailscale and everything else it can before login
sudo deploy/provision.sh

# 2. Log in to Tailscale (keep --operator=holt)
sudo tailscale up --operator=holt

# 3. Second pass turns on the firewall and exposes ntfy over Tailscale HTTPS
sudo deploy/provision.sh

# 4. Confirm idempotency (every step should print "unchanged")
sudo deploy/provision.sh
```

Then log in `claude` and `codex` as `agent` (step 3 of the previous section),
and run `deploy/verify-boundary.sh` once Holt is running and `tailscale serve`
is set up (see "Holt over Tailscale").

If `provision.sh` lists anything under "Needs your attention", fix it and run it
again.

## Holt over Tailscale

Holt serves tailnet requests on the Unix socket `/run/holt/web.sock` (mode
`0600`, owned by `holt`). Agent sessions use `/run/holt/agent.sock` for their
hooks. `tailscaled` runs as root, so it can connect to the web socket and
publish it on the tailnet:

```bash
sudo tailscale serve --bg --https=443 unix:/run/holt/web.sock
tailscale serve status
```

Check first that your Tailscale version accepts `unix:` targets:
`tailscale serve --help` must mention `unix:`. Do not use `tailscale funnel`.

Production requires `unix:` support. A local process can send any
`X-Forwarded-For` over a TCP listener, so the production service refuses
`listen.dev_tcp`. The separate [local browser listener](../docs/operations.md#use-a-browser-on-this-computer)
uses the kernel's client UID and is off by default. Keep the Unix socket
as the Tailscale Serve target.

Tag every subnet router and exit node on your tailnet (for example
`tag:router`), backups included. Holt refuses requests that come from a node
announcing routes or allowed to carry more than its own addresses, because it
can forward other hosts' traffic as itself.

Then run `deploy/verify-boundary.sh`, and sign a browser in: `sudo -u holt holt-admin pair`, and open
`https://<box>.<tailnet>.ts.net/pair`. See `docs/operations.md` for sessions,
revocation and the on-box test checklist.

## Phone notifications (ntfy)

ntfy runs on the box on `127.0.0.1:2586` and is reachable only over Tailscale at
`https://<box>.<tailnet>.ts.net:8443`. Nobody can read or post without logging
in.

- Topic name: `sudo cat /etc/holt/ntfy-topic`
- Phone login: user `phone`, password from
  `sudo cat /etc/holt/credentials/ntfy-phone-password`. This user can only read.
- Holt posts with the `holtpub` user's token in
  `/etc/holt/credentials/ntfy-token`. That user can only write.

On Android, install the ntfy app, add your server
`https://<box>.<tailnet>.ts.net:8443`, log in as `phone`, and subscribe to the
topic. (On iOS, background delivery requires setting
`upstream-base-url: "https://ntfy.sh"` in `/etc/ntfy/server.yml`, which sends
hashed poll requests through `ntfy.sh` to wake APNs.) Then send a test message
from the box:

```bash
topic=$(sudo cat /etc/holt/ntfy-topic)
{
  printf 'header = "Authorization: Bearer '
  sudo tr -d '\r\n' </etc/holt/credentials/ntfy-token
  printf '"\n'
} | curl -K - -d test "https://$(tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")'):8443/$topic"
```

Passing the header through `curl -K -` keeps the token out of `ps` arguments.

**Android: let both apps run unrestricted.** Holt's "session waiting for you"
messages only arrive at once while the ntfy app holds its connection open over
Tailscale. In Android's Settings, Apps, set **Battery** to **Unrestricted** for
both the ntfy app and the Tailscale app, and keep Tailscale connected (Always-on
VPN). With battery restrictions on, Android puts the connection to sleep, and a
message can arrive minutes late, or only when you pick the phone up. There is no
Google push service in the path of a self-hosted server, so this is the only
way to get instant delivery; it stops while the phone is offline or Tailscale is
off. Holt sends at most one message per session and kind a minute, and 30 an
hour in all.

Once Holt is installed, you can also run `holt-admin credentials check --send-test`
through `systemd-run` (see `docs/operations.md`, "Check the scopes").

The same request without the `Authorization` header must get 401 or 403.

## The guard hook and agent CLIs

`provision.sh` installs the guard from
[oss-scout](https://github.com/aadityad12/oss-scout/tree/main/guard) to
`/usr/local/lib/holt/guard/`, pinned to one commit and checked by hash. The files
belong to root, so `agent` cannot change them.

It is registered via a drop-in at
`/etc/claude-code/managed-settings.d/50-holt-guard.json` (which user and project
settings cannot override, and which leaves any existing `managed-settings.json`
alone). The hook runs `/usr/local/lib/holt/guard/run-guard`, a root-owned
Python `-I` wrapper that enforces `guard.py --profile agent` **only** when the
effective user is `agent`, so the guard does not touch your own Claude Code
sessions on the same machine.

Managed settings cannot be limited to one user, though, so the drop-in's
permission settings apply **machine-wide, to your own Claude Code too**:
`permissions.disableBypassPermissionsMode` and `permissions.disableAutoMode` are
both `"disable"`, which means `--dangerously-skip-permissions`,
`bypassPermissions` mode, and `auto` mode (which would skip Holt's phone approval
flow) do not work for you on this box either. The pinned file's
`permissions.deny` list is left out so that nothing else changes for you.

The guard is defense in depth for Claude Code (it blocks `git push`, GitHub
writes, `sudo`, and Holt paths, though shell-level hooks have inherent limits;
the Unix user split and lack of GitHub credentials are the primary barrier). To
update the guard, change `GUARD_COMMIT` and the hashes at the top of
`provision.sh`.

Claude Code and Codex are installed at pinned versions under
`/opt/holt/agent-cli` (`root:agent`, mode `0750`) so `agent` can execute them
but cannot patch or downgrade them.

Codex chats run under the guard too, as a managed `PreToolUse` hook that
`provision.sh` installs under `/usr/local/lib/holt/codex/` and only
`holt-chat.service` sees as `/etc/codex` (`docs/operations.md`, "Codex chats").
**A Codex terminal session has no guard hook**: for those, the user split is the
only barrier until #29 (a container per session).

Holt's own service tokens are a different set, created in
`docs/operations.md` (Credentials). They are not stored under `/home/agent`.

## Optional: a read-only GitHub token for agent

Without a login, `gh` and `git` as `agent` hit GitHub's rate limit for
unauthenticated requests sooner. If that becomes a problem, you can give `agent`
a fine-grained token with read-only access to public repositories only, in
`/home/agent/.config/gh/hosts.yml`. Never give it a token that can write. With
such a token, the `gh` checks in `verify-boundary.sh` show FAIL; verify by hand
that the token has no write permissions.

## Fallback: reaching a session from a phone terminal

Over OpenSSH through Tailscale: `ssh <box>`, then `sudo -u agent tmux -S /srv/holt/tmux/holt.sock attach`.

## Maintenance notes

- **Ubuntu updates vs third-party repos:** `unattended-upgrades` handles Ubuntu
  security updates automatically, but does not upgrade packages from the
  NodeSource or ntfy repositories (or the pinned npm CLIs). Re-run
  `sudo deploy/provision.sh` periodically to pick up newer versions.
- **Desktop login screen (GDM):** On Ubuntu Desktop, `agent` may appear on the
  graphical login screen. To hide it, create
  `/var/lib/AccountsService/users/agent` containing `[User]` and
  `SystemAccount=true`.
- **sudoers on Ubuntu 24.04 vs 26.04:** Ubuntu 26.04 ships `sudo-rs`, which
  supports the trailing `*` wildcard in `holt-agentctl.sudoers` from 0.2.13 on.

## After a reboot

ntfy and tailscaled start by themselves. Run `deploy/verify-boundary.sh` again
to confirm everything still passes.

### Scout settings upgrade

Holt has no Scout repositories of its own any more: they are only in your config.
If `/etc/holt/config.toml` does not name them, add them **before** you install this
version, or your picks stop updating (nothing is deleted, and Holt says so on the
Picks page, in its log and in `holt-admin check`):

```toml
# At the top, above the first [section]. Leave out for no "Submit on ..." link.
submit_url = "https://<your scout page>"

# In the [scout] section, if there is one already.
[scout]
data_repo = "<you>/<your data repository>"
data_branch = "<the branch your scout writes to>"
tool_repo = "<you>/<your copy of oss-scout>"
```

The data repository and its branch are the ones of the copy Holt has made. The
tool repository is the one whose nightly run "Run again" starts:

```bash
sudo -u holt git -C /var/lib/holt/data-repo config --get-regexp '^remote\.origin\.url|^branch\..*\.merge'
```

Then run provisioning, install the app, and check it with
`sudo -u holt holt-admin check`: the `scout` line must name your data repository.

### Projects upgrade

See "Projects" in [docs/operations.md](../docs/operations.md): back up the
database, run provisioning, then restart `holt-chat.service` and `holt.service`.

### General chat upgrade

Run provisioning to create `/srv/agent/chat-workspaces` and install the updated
bridge and broker unit. Restart `holt-chat.service` and then `holt.service` so the
new broker and migration 0021 are active. Restarting the broker ends running
chats. The broker owns workspace creation and deletion as the agent user.
