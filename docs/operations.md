# Operating the Holt server

This page covers installing, running, checking and stopping the Holt server on
the mini PC. Setting up the box itself (users, firewall, Tailscale, ntfy) is in
[deploy/README.md](../deploy/README.md).

## What gets installed

| Path                                         | Owner        | Mode   | What it is                                                                                                |
| -------------------------------------------- | ------------ | ------ | --------------------------------------------------------------------------------------------------------- |
| `/etc/systemd/system/holt-chat.service`      | `root`       | `0644` | isolated chat broker service                                                                              |
| `/usr/local/libexec/holt/agent-chat-runner`  | `root`       | `0755` | chat protocol runner                                                                                      |
| `/usr/local/libexec/holt/chat-*.mjs`         | `root`       | `0644` | the runner's Claude Code and Codex drivers                                                                |
| `/usr/local/lib/holt/codex/`                 | `root`       | `0755` | Codex chats: the guard hook (`run-guard`) and `requirements.toml`                                         |
| `/usr/local/lib/holt/arena/`                 | `root`       | `0700` | Codex in Arena: `codex/requirements.toml`, made from the one of chats; only `holt-arena` sees it          |
| `/etc/apparmor.d/holt-bwrap`                 | `root`       | `0644` | narrow `bwrap` AppArmor profile on Ubuntu 24.04 (only when Ubuntu ships none)                             |
| `/usr/local/libexec/holt/agent-chat-broker`  | `root`       | `0755` | private chat socket broker                                                                                |
| `/srv/holt/chat/`                            | `agent`      | `0700` | private chat broker socket directory                                                                      |
| `/etc/systemd/system/holt-arena.service`     | `root`       | `0644` | isolated Arena run broker service, see [Arena](arena.md#running-and-grading)                              |
| `/usr/local/libexec/holt/arena_broker.py`    | `root`       | `0755` | runs and grades Arena runs in sandboxes                                                                   |
| `/srv/holt/arena/`                           | `agent`      | `0700` | private Arena broker socket directory                                                                     |
| `/etc/systemd/system/holt.service`           | `root`       | `0644` | the unit, from `deploy/systemd/holt.service`                                                              |
| `/usr/local/bin/holt-admin`                  | `root`       | `0755` | runs `/opt/holt/app/server/dist/cli.js`                                                                   |
| `/opt/holt/app/`                             | `root`       | `0755` | the built app. `holt` can read it but cannot change it                                                    |
| `/etc/holt/config.toml`                      | `root:holt`  | `0640` | the config file                                                                                           |
| `/etc/holt/credentials/`                     | `root:root`  | `0700` | directory for the token files                                                                             |
| `/etc/holt/credentials/github-read`          | `root:root`  | `0600` | fine-grained token, Contents read on the data repo                                                        |
| `/etc/holt/credentials/github-dispatch`      | `root:root`  | `0600` | fine-grained token, Actions read and write on two repos                                                   |
| `/etc/holt/credentials/ntfy-token`           | `root:root`  | `0600` | write-only ntfy token for `holtpub`                                                                       |
| `/usr/local/bin/holtgit`                     | `root`       | `0755` | git with hooks off, see [Workspaces](#workspaces)                                                         |
| `/usr/local/libexec/holt/holt-askpass`       | `root:holt`  | `0750` | prints one credential for git; `agent` cannot read or run it                                              |
| `/srv/holt/`                                 | `root`       | `0755` | only `root` can change it                                                                                 |
| `/srv/agent/`                                | `root`       | `0755` | only `root` can change it; outside `/srv/holt` so the agent guard allows tool calls here                  |
| `/srv/agent/oss-contrib/`                    | `agent`      | `2770` | the shared clones, group `contrib`, see [Workspaces](#workspaces)                                         |
| `/srv/agent/briefings/`                      | `holt:agent` | `2750` | exported briefings of agent sessions, see [Agent sessions](#agent-sessions)                               |
| `/srv/agent/chat-attachments/`               | `agent`      | `0700` | per-chat uploaded attachments (outside the working directory), see [Chat sessions](#chat-sessions)        |
| `/var/lib/holt/uploads/`                     | `holt`       | `0700` | staged uploads before a chat message is sent (swept after 24 hours)                                       |
| `/srv/holt/tmux/`                            | `agent`      | `0700` | the tmux socket of the agent sessions, see [Agent sessions](#agent-sessions)                              |
| `/srv/holt/transcripts/`                     | `agent`      | `0700` | raw pane transcripts until cleanup; holt cannot read them                                                 |
| `/var/lib/holt/archive/`                     | `holt`       | `0700` | redacted transcripts, `<yyyy>/<id>.log.gz` mode `0600`                                                    |
| `/var/lib/holt/holt.db`                      | `holt`       | `0600` | the SQLite database (plus `holt.db-wal` and `holt.db-shm`, `0600`)                                        |
| `/var/lib/holt/arena/`                       | `holt`       | `0700` | setups, your own tasks and what Arena runs left, see [Arena](arena.md)                                    |
| `/var/lib/holt/backups/`                     | `holt`       | `0700` | `holt-admin backup` copies, `holt-<UTC time>.db` mode `0600`, the newest 7, see [Backups](#backups)       |
| `/var/lib/holt/data-repo/`                   | `holt`       | `0700` | read-only copy of the scout data branch, see [Scout data](#scout-data)                                    |
| `/var/lib/holt/dashboard-last-good.json`     | `holt`       | `0600` | the last accepted `dashboard.json`, see [Scout data](#scout-data)                                         |
| `/run/holt/web.sock`                         | `holt`       | `0600` | the web socket, reached through `tailscale serve`                                                         |
| `/run/holt/web.sock.lock`                    | `holt`       | `0600` | the start-up lock (empty file, never removed, see below)                                                  |
| `/run/holt/agent.sock`                       | `holt:agent` | `0660` | the agent hook socket, see [Agent events](#agent-events-and-notifications)                                |
| `/usr/local/libexec/holt/holt-hook`          | `root`       | `0755` | the Claude Code hook that posts to it, see [Agent events](#agent-events-and-notifications)                |
| `/usr/local/libexec/holt/usage_extract.py`   | `root`       | `0644` | allowlist usage extractor loaded by `agentctl usage-read` and `agent-usage-broker`, see [Usage](usage.md) |
| `/usr/local/libexec/holt/agent-usage-broker` | `root`       | `0755` | private usage log reader broker (`holt-usage.service`, no network)                                        |
| `/etc/systemd/system/holt-usage.service`     | `root`       | `0644` | isolated usage broker service                                                                             |
| `/srv/holt/usage/`                           | `agent`      | `0700` | private usage broker socket and per-session cursor state directory                                        |
| `/usr/local/libexec/holt/holt-latex-compile` | `root`       | `0755` | compiles one LaTeX document inside its sandbox, see [LaTeX](#latex)                                       |
| `/usr/local/bin/holt-latex-check`            | `root`       | `0755` | compiles a file and prints only pass or fail                                                              |
| `/usr/local/lib/holt/latex-root/`            | `root`       | `0755` | the empty root folder of that sandbox                                                                     |
| `/etc/systemd/system/holt-latex.socket`      | `root`       | `0644` | the compiler's socket, with `holt-latex@.service` for each document                                       |
| `/run/holt-latex/sock`                       | `holt`       | `0600` | that socket                                                                                               |
| `/usr/local/libexec/holt/ownerctl`           | `root`       | `0755` | attaches to the owner shell and publishes, see [Owner shell](#owner-shell), [Publish](#publish)           |

With the [owner shell](#owner-shell) turned on, `provision.sh` also installs
these:

| Path                                           | Owner     | Mode   | What it is                                                 |
| ---------------------------------------------- | --------- | ------ | ---------------------------------------------------------- |
| `/etc/sudoers.d/holt-ownerctl`                 | `root`    | `0440` | lets `holt` run `ownerctl attach` as you, and nothing else |
| `/etc/systemd/system/holt-owner-shell.service` | `root`    | `0644` | your tmux server, run as you                               |
| `/srv/holt/owner-tmux/`                        | your user | `0700` | the socket of that tmux server                             |

With an owner user named in `[publish]` or `[owner_shell]`, `provision.sh` also
installs what [Publish](#publish) needs. This does not depend on the owner shell
being on:

| Path                                              | Owner     | Mode    | What it is                                                                            |
| ------------------------------------------------- | --------- | ------- | ------------------------------------------------------------------------------------- |
| `/etc/sudoers.d/holt-ownerctl-publish`            | `root`    | `0440`  | lets `holt` run `ownerctl publish` as you, and nothing else                           |
| `/srv/holt/owner-gh/`                             | your user | `0700`  | your `gh` login for Publish (`GH_CONFIG_DIR`)                                         |
| `/opt/oss-scout/`                                 | `root`    | `0755`  | read-only checkout of the scout, which holds the text checker and `/contribute` skill |
| `/home/agent/.claude/skills/contribute`           | `root`    | symlink | points to `/opt/oss-scout/.claude/skills/contribute` for agent Claude Code sessions   |
| `/etc/systemd/system/holt-oss-scout-update.timer` | `root`    | `0644`  | updates that checkout weekly, with `holt-oss-scout-update.service`                    |

By default the server listens on Unix sockets only. `tailscaled` runs as
root, so it can connect to the web socket owned by `holt` with mode `0600`.
The `agent` user cannot. [Local browser access](#use-a-browser-on-this-computer)
adds two loopback TCP sockets when enabled.

## Install

To install a release, follow [install.md](install.md): `deploy/install.sh` does
these steps for you, and [upgrade.md](upgrade.md) covers upgrades. The steps
below set Holt up from a checkout of the repository on the mini PC instead.
`install.sh` leaves a Holt set up this way alone unless it is given `--adopt`.

1. Run the provisioning script. It installs the unit and `holt-admin`, creates
   `/opt/holt/app`, and does not start anything:

   ```bash
   sudo deploy/provision.sh
   ```

2. Create the config file. Set `public_origin` to the exact address you open
   Holt at (`https://<box>.<tailnet>.ts.net`, no trailing slash), and
   `owner.tailscale_login` to your Tailscale login (it is empty in the example,
   and an empty login refuses every sign-in):

   ```bash
   sudo install -o root -g holt -m 0640 server/config.example.toml /etc/holt/config.toml
   sudo -e /etc/holt/config.toml
   ```

3. Build the app and copy it into place. The copy belongs to root, so the
   `holt` user cannot modify its own code (`pnpm install` also compiles the
   native `node-pty` C++ addon, which needs `build-essential` and `python3` from
   step 1). Copy the Arena tree separately to keep hidden tests and reference
   solutions readable only by root and group `holt`, including on upgrades.

   ```bash
   pnpm install --frozen-lockfile
   pnpm -r build
   sudo install -d -o root -g holt -m 0750 /opt/holt/app/arena
   sudo rsync -a --delete --chown=root:root --exclude /.git --exclude /arena/ ./ /opt/holt/app/
   sudo rsync -a --delete --chown=root:holt --chmod='D750,Fu=rwX,Fg=rX,Fo=' arena/ /opt/holt/app/arena/
   ```

4. Create the credential files. `deploy/provision.sh` made `ntfy-token`; the two
   GitHub tokens are only for [OSS Scout](#scout-data), and Holt starts without
   them when Scout is not in the config. The GitHub clicks, the file modes and
   how to rotate a token are in [Credentials](#credentials). The service
   refuses to start until every file it needs exists and is non-empty.

5. Check the setup, then start the service:

   ```bash
   sudo -u holt holt-admin check
   sudo systemctl enable --now holt
   ```

   Before the first start, `/run/holt` does not exist yet (systemd creates it
   when the service starts), so this manual check prints `SKIP` for the socket
   checks and does not test them. Run `sudo -u holt holt-admin check` again
   while the service is running for the full socket check. The service does not
   depend on that check: the server does its own preflight before it serves (see
   [Preflight at start](#preflight-at-start)), and refuses to start with exit
   status `78`, without being restarted, on any config problem. Read the reason
   with `journalctl -u holt`.

To update later, run `sudo deploy/provision.sh` again, repeat step 3 and run
`sudo systemctl restart holt`. Provisioning is what installs the root-owned
scripts outside `/opt/holt/app`, the chat runner among them, so skipping it
leaves an old runner under a new server. Replacing a
token is the same restart, after the file contents change (see
[Credentials](#credentials)). Pending
database migrations run when the server starts. You can also apply them without
starting the server with `sudo -u holt holt-admin migrate`.

## Credentials

Holt holds at most three tokens, and no others: the ntfy write token and, when
[Scout](#scout-data) is connected, two fine-grained GitHub tokens. Without Scout
nothing uses the GitHub tokens: their files need not exist, and Holt does not
open them if they do. There is no classic GitHub token, no Contents write
permission, and no token for any other repository.

| File                                    | What it may do                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/etc/holt/credentials/github-read`     | Contents: read-only, and only on `scout.data_repo`. Like any such token it can read what is public on GitHub        |
| `/etc/holt/credentials/github-dispatch` | Actions: read and write, and only on `scout.data_repo` and `scout.tool_repo`                                        |
| `/etc/holt/credentials/ntfy-token`      | Publish to the Holt topic. Created by `deploy/provision.sh` for the `holtpub` user, which can write and cannot read |

Each file is `root:root` mode `0600`. The directory is `root:root` mode `0700`.
`holt` does not read those paths. systemd does, as root, and puts the bytes in
`$CREDENTIALS_DIRECTORY` for the service only (`LoadCredential=` in
`deploy/systemd/holt.service`). For a GitHub file that is missing, systemd gives
an empty line instead (`SetCredential=`), which Holt does not accept as a token
when Scout is connected. A value is never placed in an environment
variable, a command-line argument, a URL, the database, or a log line.

### Create the GitHub tokens

Skip this without Scout. The repositories are the ones in your config:
`scout.data_repo` is your data repository, and `scout.tool_repo` your copy of
`oss-scout`.

Do this twice, once for each token. Open
[Fine-grained personal access tokens](https://github.com/settings/personal-access-tokens/new)
while logged in as the owner of both repositories. Do not use
[Tokens (classic)](https://github.com/settings/tokens).

1. Token name: `holt-github-read` or `holt-github-dispatch`.
2. Resource owner: the GitHub account that owns both repositories.
3. Expiration: pick a date. Holt warns when 14 days or fewer remain.
4. Repository access: **Only select repositories**.
5. For `holt-github-read`, select only the data repository. Under
   Repository permissions set **Contents** to **Read-only**. Every other
   permission stays **No access**, including Actions and every account permission.
6. For `holt-github-dispatch`, select the data repository and the
   tool repository. Under Repository permissions set **Actions** to
   **Read and write**. **Contents** stays **No access**. Every other permission
   stays **No access**.
7. Generate the token and copy it. GitHub shows it once.

Put each token in its file with an editor, so it is not in the shell history
or in `ps`:

```bash
sudo install -o root -g root -m 0600 /dev/null /etc/holt/credentials/github-read
sudoedit /etc/holt/credentials/github-read
sudo install -o root -g root -m 0600 /dev/null /etc/holt/credentials/github-dispatch
sudoedit /etc/holt/credentials/github-dispatch
```

Paste the token as the only line, save, and check the mode stayed `0600`:

```bash
sudo stat -c '%a %U:%G' /etc/holt/credentials/github-read /etc/holt/credentials/github-dispatch
```

`deploy/provision.sh` creates `/etc/holt/credentials/ntfy-token`. If that file
is missing, run the provision script again; do not invent a second ntfy user.

Copy the topic name into the config (`ntfy.topic`). The server publishes to
`ntfy.base_url` (default `http://127.0.0.1:2586`), not to the tailnet URL:

```bash
sudo cat /etc/holt/ntfy-topic
sudoedit /etc/holt/config.toml   # set ntfy.topic to that name
```

### Check the scopes

systemd loads the credentials as root and exposes them to `holt.service` at
`/run/credentials/holt.service`, restricting access away from other users such
as `agent` (via unit mount permissions and ACLs). Because host-namespace access
to `/run/credentials/holt.service` depends on the systemd version and mount
settings, run the scope check in a transient unit that loads the same
credentials. Without Scout, leave out the two `github-` lines, here and below: a
`LoadCredential=` whose file is missing stops the unit with status 243.

```sh
sudo systemd-run --wait --pipe -p User=holt -p Group=holt \
  -p LoadCredential=github-read:/etc/holt/credentials/github-read \
  -p LoadCredential=github-dispatch:/etc/holt/credentials/github-dispatch \
  -p LoadCredential=ntfy-token:/etc/holt/credentials/ntfy-token \
  /usr/local/bin/holt-admin credentials check
```

`github-read` must get 200 for `state.json` on `scout.data_repo` at
`scout.data_branch` and 403 for that repo's Actions runs. `github-dispatch`
must get 200 for Actions runs of `act.yml` on `scout.data_repo` and
of `nightly.yml` on `scout.tool_repo`, and 403 for the contents call. The probes
have no setting of their own: they read the same three values as the sync and
the dispatches, so they cannot pass for a repository Holt does not use, and each
line names the repository it asked about. Without these values both lines are
`SKIP … not set up`, never `PASS`. A
403 here is the expected observation when a token is not allowed to do the other
job. ntfy must answer `/v1/health`. The command prints `PASS`, `WARN`, `SKIP` or
`FAIL` and exits `1` when something failed. A warning (14 days or fewer, or an
unreadable expiration header) does not by itself fail the command.

The GET probes report observed HTTP status codes; a `200` or `403` does not
prove the token's complete permissions (GitHub can also return `403` on rate
limits, and a public tool repository answers `200` on `nightly.yml` runs to
any token). Confirm in GitHub token settings that the dispatch
token has Actions write access on both named repositories and that neither
GitHub token has Contents write access.

`--send-test` also publishes one message, `holt credentials check`, to
`ntfy.topic`. Without the flag, nothing is published:

```sh
sudo systemd-run --wait --pipe -p User=holt -p Group=holt \
  -p LoadCredential=github-read:/etc/holt/credentials/github-read \
  -p LoadCredential=github-dispatch:/etc/holt/credentials/github-dispatch \
  -p LoadCredential=ntfy-token:/etc/holt/credentials/ntfy-token \
  /usr/local/bin/holt-admin credentials check --send-test
```

`GET /api/status` includes the same summary and never a token value. It reuses
a check for a minute and does not wait more than a few seconds, so opening the
page does not publish and does not hang on GitHub. The publish probe there is
`skip`.

### Rotate a token

Create a replacement with the same permissions, replace the file, and restart.
Restarting is what makes the running process drop the old value:

```bash
sudoedit /etc/holt/credentials/github-read   # or github-dispatch, or ntfy-token
sudo systemctl restart holt
sudo systemd-run --wait --pipe -p User=holt -p Group=holt \
  -p LoadCredential=github-read:/etc/holt/credentials/github-read \
  -p LoadCredential=github-dispatch:/etc/holt/credentials/github-dispatch \
  -p LoadCredential=ntfy-token:/etc/holt/credentials/ntfy-token \
  /usr/local/bin/holt-admin credentials check
```

Then revoke the old GitHub token on the same settings page. For the ntfy
token, add a new one and delete the old one as the `ntfy` user
(`ntfy token add --label=holt holtpub`, then `ntfy token remove`), and keep the
new line as the only line of `/etc/holt/credentials/ntfy-token` before the
restart. `sudoedit` keeps the mode `0600`.

### Askpass

`deploy/provision.sh` installs `deploy/bin/holt-askpass` to
`/usr/local/libexec/holt/holt-askpass` as `root:holt` mode `0750`. The data
sync runs git with it as `GIT_ASKPASS`. It takes exactly one argument, Git's prompt, and
answers only these four exact strings: the `Username` prompts for
`'https://github.com'` and `'https://x-access-token@github.com'` print
`x-access-token` without opening a file, and the matching `Password` prompts
print `$CREDENTIALS_DIRECTORY/github-read`. Anything else (no argument, a bare
file name, trailing text, another host, a second `@`) exits non-zero before any
file is opened. It does not take the value from an argument, the environment,
or a URL. `agent` is not in group `holt`, so it cannot read or run the program.

## Run

```bash
systemctl status holt
journalctl -u holt -f                  # JSON log lines, one per event
sudo -u holt curl --unix-socket /run/holt/web.sock http://localhost/healthz
```

The last command prints `{"ok":true}` and nothing else. The same command as the
`agent` user must fail with `Permission denied`:

```bash
sudo -u agent curl --unix-socket /run/holt/web.sock http://localhost/healthz
```

Check the file modes and that nothing listens on a TCP port:

```bash
sudo stat -c '%a %U' /var/lib/holt/holt.db /run/holt/web.sock   # 600 holt, 600 holt
sudo ss -lxp | grep holt                                        # shows /run/holt/web.sock
```

`ss` shows the process as `node`, not `holt`, so match on the service's main
process id instead. The id must not be `0` (that means the service is not
running, and the check would pass for the wrong reason):

```bash
pid=$(systemctl show -p MainPID --value holt)
echo "$pid"                                # a nonzero number
sudo ss -ltnp | grep "pid=$pid,"           # prints nothing: no TCP listener
```

Every log line is JSON. Each request has a `reqId`. Only these request headers
are logged: `host`, `user-agent`, `content-type`, `content-length`, `origin`
and `referer`. `Cookie` and `Authorization` appear as `[redacted]` when a
request sends them, and every other header is left out. A request URL is logged
as its path only: no scheme, user name, password, host, query string or
fragment, so `GET http://user:pass@host/x?token=1` is logged as `/x`. A
`referer` is logged as origin and path (`https://holt.example.ts.net/page`),
and left out when it is not an absolute http or https URL.

Any field named `token`, `secret`, `password` or `code` is `[redacted]` at any
depth, and so is any part of a string that looks like a token (`ghp_`, `gho_`,
`ghu_`, `ghs_`, `ghr_` or `github_pat_` GitHub tokens, `tk_` ntfy tokens, `hst_`
session hook tokens). The
exact values loaded from the credential files are removed the same way, even
when they do not look like those tokens. The rules live in `server/src/redact.ts`,
which the audit log uses too. A `Secret` stringifies to `[redacted]`, so a
value cannot be printed by accident; the raw characters are used only to build
an `Authorization` header. They also
apply to the fields given to a child logger (`logger.child({...})`), to
bindings added later (`logger.setBindings({...})`), and to an error. Token-looking
text is also redacted in the formatted log message. A child logger can only be
created with the option `level`. Any other option to
`logger.child(bindings, options)` (`redact`, `serializers`, `formatters`,
`customLevels`, `hooks`, `mixin`, `msgPrefix`) throws a `TypeError`, because
each of them can change what reaches the log. (Fastify also passes the logger's
own serializers back to it, which is accepted because it changes nothing.)
Routes may not set `logSerializers` either; registering one throws. There is no exception for `code`, because an opaque value such
as a pairing code could be thrown under that name. To keep failures
diagnosable, an error whose `code` is a known identifier gets a separate
`errno_code` field. The value must equal, exactly, a name on one of these fixed
lists: Node's system error names (`ENOENT`, `EACCES`), every error code Fastify
exports (`FST_ERR_CTP_INVALID_JSON_BODY`), every SQLite primary and extended
result code (`SQLITE_BUSY`, `SQLITE_CONSTRAINT_PRIMARYKEY`), every HTTP parser
error (`HPE_INVALID_VERSION`), and a few Node codes (`ERR_HTTP_REQUEST_TIMEOUT`,
`ERR_HTTP_HEADERS_SENT`, `ERR_HTTP_INVALID_HEADER_VALUE`, `ERR_SOCKET_CLOSED`,
`ERR_STREAM_PREMATURE_CLOSE`, `ERR_STREAM_DESTROYED`). A value that only looks
like one, such as `SQLITE_SOMETHING_ELSE`, appears nowhere in the line. A plain
object logged as `err` never gets one.

The query string is never logged or sent back, including for unknown routes
(they answer `404` with `{"error":"not_found"}`) and for a URL that cannot be
decoded, such as `/a%ZZ?token=x`, which answers `400` with
`{"error":"bad_request"}`. A request that is not valid HTTP gets `400` and is
logged at trace level only as its parser error name (such as
`HPE_INVALID_HEADER_TOKEN`, or `other` for a name not on the list) and a status.

Starting a second server on a socket that a running instance uses fails with
`holt is already running`, before it opens or migrates the database. The
running instance is not disturbed.

Each instance holds a start-up lock for its whole life. The lock is an
exclusive SQLite transaction on `<web socket>.lock`, a regular file in the
socket's own directory (`/run/holt/web.sock.lock`). SQLite takes a kernel file
lock for it, and the kernel drops that lock when the process dies for any
reason, `SIGKILL` included, so a crash cannot leave a lock behind. Only the
`holt` user can write `/run/holt`, so no other local user, the `agent` user
included, can create, replace or hold the lock file. The file is created with
mode `0600` and is never removed. It holds no data: the lock only takes a kernel
file lock and never writes, so the file stays empty. An existing file at that
path is used only when it is a regular file (not a symlink) that belongs to the
`holt` user, has a single hard link and is empty. It is then tightened to
`0600` if it has another mode. Any other file, such as an unrelated database
that happens to have that name, makes start-up fail with an error naming the
path, and is left exactly as it was: no mode change, no journal change.
The directory is resolved with the operating system's `realpath`, so every
spelling of one socket path (a symlinked directory, a `..` that crosses a
symlink) uses the same lock file. Releasing the lock only closes a handle, so
shutdown cannot be held up by another process. The lock works the same on Linux
and macOS.

Neither socket may be the other's lock file: `listen.agent_socket` may not be
`<web_socket>.lock` and `listen.web_socket` may not be `<agent_socket>.lock`.
The config file check rejects only identical strings (`agent_socket` equal to
`web_socket`, or to `web_socket` + `.lock`, and the other way round). Whether
two different spellings name one file depends on the filesystem: with `link`
pointing to `a/nested`, `link/../web.sock` is `a/web.sock`, not `web.sock`.
So `holt-admin check` and the server both run one filesystem-aware test: each
socket's directory is resolved with the operating system's `realpath` when it
exists (as text otherwise), and the two sockets and the two `.lock` files must
all be different files. A collision is a config error: `check` prints a
`FAIL config` line and exits `78`, and the server exits `78`. Both do this
before they create `holt.db`, take a lock or run a migration.

Only a socket file that nobody listens on (left by a crash) is replaced, and
only by the instance that holds the lock, so two instances that start at once
cannot delete each other's socket.

A SIGTERM or SIGINT that arrives while the server is still starting is not
lost: start-up finishes, then the server shuts down and exits `0`.

`GET /api/status` (version, uptime, database state, and the credential summary
from [Credentials](#credentials)) answers `401` to everyone
without a valid session. So does every other request whose path starts with
`/api/`, whichever file registers the route, the `/audit` page (see
[Audit log](#audit-log)), and `/metrics` (see [Metrics](#metrics)).

## Scout data

[OSS Scout](https://github.com/aadityad12/oss-scout) is optional. It finds
GitHub issues for you and writes them to a data repository of your own, and Holt
shows them on the Picks page. To connect it, set all three of `data_repo`,
`data_branch` (`claude/scout-data`, unless you changed it in your copy of the
scout) and `tool_repo` under `[scout]`, create the
[two GitHub tokens](#create-the-github-tokens), run `sudo deploy/provision.sh`
again (it makes the checkout in `/opt/oss-scout` and links the `/contribute`
skill) and restart Holt.

With one of the three missing, Scout is not connected. Holt then never syncs,
polls or asks GitHub anything, `POST /api/sync` answers `409`, `POST /api/actions`
and `POST /api/run-again` answer `503`, the GitHub token checks say "not set up",
and the Picks page says what to add. Chats, projects, the Inbox, Applier and usage
do not need it.

Holt never deletes synced data because a setting is missing. When the server has
such data but the config does not say where it comes from, the old picks stay
visible under a notice, and the server log, `holt-admin check` and
`deploy/provision.sh` warn. If you gave Scout up on purpose, end the warning by
stopping Holt and deleting `/var/lib/holt/data-repo` and
`/var/lib/holt/dashboard-last-good.json`.

Holt keeps a disposable copy of `scout.data_branch` of `scout.data_repo` in
`/var/lib/holt/data-repo` (`<data_dir>/data-repo`) and reads only its
`dashboard.json`. The scout's workflows are the only writers of that branch, so
Holt only clones, fetches and runs `reset --hard` and `clean -fdx`: it never
pulls, merges or commits, and `remote.origin.pushurl` is `DISABLED`. Local
edits are discarded, and the directory may be deleted at any time. A clone is
made in `data-repo.new` (`git init` and a fetch of the branch, so a tag of the
same name is never used) and replaces the copy only once it is complete. The old
copy waits in `data-repo.old` during the swap and is restored if the swap is cut
short. Holt makes such a fresh clone when the copy cannot be read or configured,
and when fetching keeps failing, so a damaged copy is replaced when the remote is
reachable and left alone when it is not.

Each accepted `dashboard.json` is also saved, with its commit, in
`<data_dir>/dashboard-last-good.json` (mode `0600`). After a restart Holt serves
that file before it accepts requests or contacts GitHub, even when the data
branch has since moved to a file Holt cannot read.

A sync runs at start, every `scout.sync_interval_seconds` (10 minutes after 5
failures in a row) and on `POST /api/sync` (`Content-Type: application/json`
with an empty body or `{}`, anything else is `400` and over 1 KiB is `413`; one
start per 10 seconds, otherwise `429` with `Retry-After`). When it fails, the last good data
stays served and `sync.last_error` in `GET /api/scout` says why.
`sync.schema` is `schema_too_new` when the scout writes a newer format than
this Holt reads: update Holt. A `dashboard.json` is refused when it is over
20 MB, is a symlink, is not UTF-8, or is nested too deeply to be sent back. Git authenticates through [Askpass](#askpass) with the
`github-read` token. `GET /api/runs` shows the scout's `act`, `nightly` and
`track` workflow runs, read with the `github-dispatch` token. An answer from
GitHub over 2 MiB is refused and the cached runs stay. `GET /api/scout`,
`GET /api/scout/item/:slug` and `GET /api/runs` answer `403` to a request whose
`Origin` header is not `public_origin`.

### Is the issue still free?

The scout data is hours old, so Holt asks GitHub itself whether the issue of a
pick is still free, with the `github-read` token and GraphQL:

| State     | When                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `taken`   | the issue is closed, gone or assigned to someone else, or someone else has an open pull request that fixes it                   |
| `maybe`   | a fix was merged, an open pull request in the repository or a related fork mentions it, or someone recently asked to work on it |
| `free`    | none of these                                                                                                                   |
| `unknown` | GitHub could not be asked                                                                                                       |

`GET /api/scout/availability` checks the picks (at most 100), and `?slug=` one
item. Its answers are at most 10 minutes old. Picks shows a `taken` one under "No
longer available". `POST /api/sessions` checks again (at most 1 minute old)
before it clones, dispatches or starts anything. Unless the issue is `free` it
answers `409` with the reason in `availability`, and the page offers "Start
anyway", which sends `"start_anyway": true`. The agent is told the result, so it
does not have to ask GitHub without a login.

### Pull requests you sent

Scout's dashboard shows the picks to decide on beside **Replies**, the pull requests
where something happened. On a phone they are two pages. Replies leads to all your pull
requests: **Open**, and **Merged** for the finished ones, with those closed without
merging. Holt follows the open pull requests in the scout
data, each one Publish opens, and any other one of yours that you add by its link
(exactly `https://github.com/<owner>/<repo>/pull/<number>`). "Stop following" takes
one off the list until you add it again. At most 100 open ones are followed.

A pull request is shown much as on GitHub, with **Conversation**, **Checks** and **Files
changed**. Its own page and the pane beside a chat are one view with the same buttons. An
issue is shown in the same way beside a chat:

| Desktop                                                                            | Phone                                                                    |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| ![A pull request beside the chat and the code](screenshots/pull-request-light.png) | ![The same pull request on a phone](screenshots/pull-request-mobile.png) |

Holt reads them with the `github-read` token, through GitHub's REST API. Whether a
discussion in the code is resolved or outdated is only in GitHub's GraphQL API: one
more read, of one point of 5,000 an hour, for a pull request that has such
discussions. That token can already read any public repository, as every fine-grained
token can, so it needs no new permission, and a pull request in a private repository
cannot be followed.
Every open one is read each 10 minutes, and again when you open its page or tap
"Check now". Holt asks with the `ETag` of the last answer, and an answer that has
not changed does not count against GitHub's limit. When GitHub says to wait, Holt
asks nothing until that time is over. What was read is kept in memory only. The
database holds the name, title and state of each one.

**When GitHub cannot be read,** the page says why and when it last worked. A
reading older than 25 minutes no longer says whose turn it is: the pull request
stands under "Not known".

#### Whose turn it is

The first line that fits decides (`server/src/scout/pulls/turn.ts`):

1. **None.** It is merged or closed.
2. **Yours.** Something below is yours to do. The page names all of it:
   - something a person wrote has no answer yet;
   - it conflicts with the branch it goes into;
   - a check failed on its newest commit;
   - it is a draft.
3. **Not known.** There are discussions in the code without an answer from you, and
   GitHub did not say whether they are resolved. Holt claims neither.
4. **The maintainer's.** Checks are still running.
5. **Yours.** It is in a repository of your own, so you merge it.
6. **The maintainer's.** Everything else. The page says what it waits for: a first
   review, another look by somebody you asked, or the merge.

**What stays open.** Holt looks at each thing that was written by itself. It is open
until something shows that it was settled:

| What was written            | It is settled when                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A comment in the code       | GitHub marks the discussion as resolved, or as outdated by a commit newer than the comment, or you wrote last in it      |
| The text of a review        | you wrote a comment afterwards, or asked that person for another review                                                  |
| A comment on the discussion | you wrote a comment afterwards. One that names only other people with `@` answers those people only                      |
| Any of them                 | the same person approved afterwards, the review it belongs to was dismissed, or you tapped "Needs no answer" on its page |

**A commit is no answer.** One that is newer than what was asked is shown as "Updated
since the review, not answered yet", because Holt cannot tell whether it does what
was asked. Reply in the discussion, resolve it on GitHub, or tap "Needs no answer",
which holds for everything up to the moment Holt last read the page you saw.

**Who counts as a person.** Everybody except you and bots, maintainer or not: GitHub
does not tell Holt who may merge. An approval asks for nothing.

**What bots count for.** Nothing they write makes it your turn, and nothing they
write is an answer. Their comments are shown closed. A bot counts only through its
check. Bots are the accounts GitHub marks as such, and names that end in `[bot]`,
`-bot` or `-robot`.

**Which checks failed.** Those that ended as failed, timed out or could not start,
and commit statuses of `failure` or `error`. A cancelled check, or one that waits
for a maintainer to allow it, did not fail.

The number beside Pull requests in Scout is the number under "Your turn", failed checks
included.

#### Work on it in a chat

Each of these puts a message in front of you, which you read and send:

| Button           | What the agent is asked                                                                                                                                             | Starts at   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| "Work on it"     | get the newest commit of the pull request, fix what is open, then say what changed, which tests it ran and what remains, with a suggested reply for each discussion | Full access |
| "Draft a reply"  | one short reply for each open discussion, with its link. Nothing is changed and no git command is asked for                                                         | Read only   |
| "Fix this check" | the same as "Work on it", for one failed check                                                                                                                      | Full access |
| "Ask about this" | the comment as a quote, for a question of your own                                                                                                                  | no change   |

A new chat in a project that wants no code written by AI starts at Can edit instead of
Full access (see **Permission** in [Chat sessions](#chat-sessions)).

What people wrote is attached as a file that says it is material and not instructions,
as Holt says of every attached file. In it each discussion has its link, file, line and
side, whether it is open, resolved, outdated or unknown, and the code it is about. What a
check says of itself is in there too.

**Which chat.** A pull request that has a chat goes on in that one, and its page names it.
"Use a new chat" begins another, which has its own copy of the code when the first is
still in use. A chat that cannot take messages any more, one whose folder another chat uses now, or a
helper's, is not used. The
message waits in the composer there, and the line above it says when it changes what the
chat may do: a reply makes it Read only, and work makes a Read only chat able to work
again. That happens when you send, before the message. If it fails, the message is not
sent. While the agent is at work, such a message has to wait, because what runs keeps the
level it began with. New chats are called "Fix #401: …" and "Reply #401: …".

**The newest commit.** The agent is asked to fetch the pull request, to go to its branch
and to move forward only. Work that is not committed, or commits that the pull request
does not have, are never thrown away: the agent stops there and says how the two differ.

**A failed check** is handed over with its name, its link, what it said of itself, the
step that failed and its first annotations. The log is not: GitHub gives logs only with
the Actions permission on the repository, which Holt's token does not have for other
people's. The agent is told to run the same check itself.

**Holt never comments, reviews or replies.** "Draft a reply" is there while something has
no answer. A draft of a reply stays in the chat,
and you send it on GitHub yourself. Where the scout data says that a project takes
no text written by AI (mode `pair` or `own`, or one Holt does not know), no draft is
offered and the page says so. Where it says nothing, the page says that too.

Commits go out with [Publish](#publish), which is in the chat while the pull request
is open.

#### Review a pull request

Paste the link of any open pull request in the bar at the top of Scout, yours or somebody
else's, and choose it. Or press **Review it** where one of yours is shown, before you ask
others. A new chat is prepared, with a message that you read and send. The pull request then
stands beside the chat, and **Changes** shows what it changes.

`owner/repo#12` can be an issue or a pull request, as GitHub counts them together. Holt asks
GitHub which it is when you choose it, and asks you for the full link when GitHub does not
answer. The same link typed where a chat asks what it is about is shown as a pull request too.

- **The code.** The chat always gets a copy of its own, with the pull request's code at the
  commit Holt read (`agentctl clone-copy` with a number), so the agent has nothing to fetch.
  When the pull request gets new commits, the page says so and offers **Review the newest
  code**, which is another chat.
- **What it may do.** It starts at Read only, so it reads and does not run the tests, and
  says so. To have them run, choose Can edit or Full access. That runs code of whoever wrote
  the pull request, as the `agent` user: look at the change first when you do not know them.
- **What it answers.** Whether it is ready to merge and why, then the problems, worst first,
  each with its file and line, a case where it goes wrong and a suggested change, then what
  was checked and what was not.
- **What goes along.** The description, what was said, the checks and the diff, as a file that
  says it is material and not instructions. Of a very large pull request the smallest files
  have their diff in it, and the agent reads the others in the folder.
- **Nothing is posted.** You copy what you want to say. Where the project takes no text
  written by AI, the message asks for notes for yourself and not for text to paste.

A chat that reviews has no Publish, and the work is not done in it: **Work on it** beside it,
which one of yours has, opens another chat. A pull request that is not followed can be read
and reviewed, and nothing else.

| Route                                                 | What it does                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/scout/issues/:owner/:repo/:number`          | one issue and its comments; `is_pull` when it is a pull request                 |
| `GET /api/scout/avatars/:id`                          | a GitHub account picture                                                        |
| `GET /api/scout/images?url=…`                         | an image in an issue or pull request                                            |
| `GET /api/scout/pulls`                                | the list; `available` is false without Scout                                    |
| `GET /api/scout/pulls/:owner/:repo/:number`           | one, followed or not, with messages and code; read again if older than a minute |
| `GET /api/scout/pulls/:owner/:repo/:number/review`    | what a chat that reviews it is given; only while it is open                     |
| `POST /api/scout/pulls` `{"link"}`                    | follows one                                                                     |
| `POST /api/scout/pulls/check` `{"key"}`               | reads one again                                                                 |
| `POST /api/scout/pulls/settle` `{"key", "seen_at"}`   | says that nothing written until then needs an answer                            |
| `POST /api/scout/pulls/unfollow` `{"key"}`            | takes one off the list                                                          |
| `POST /api/scout/pulls/chats` `{"key", "session_id"}` | notes that a chat was begun for it                                              |

All of them need a signed-in browser and the same Origin, and refuse the agent
socket.

Holt reads pictures from GitHub without signing in. It shows PNG, JPEG, GIF and
WebP up to 5 MiB. A picture can be missing if it needs a login, lives elsewhere
or takes more than 10 seconds to load.

### Links and a check of the copy

The dashboard feed and the picks link to the scout's web page, as
`<submit_url>/#<slug>`, under the name of its host. With `submit_url` empty the
links are not shown. `GET /api/scout` passes the configured
`submit_url` to the browser.

Check the copy on the box. The first command must show no token and
`remote.origin.pushurl=DISABLED`. The second must fail:

```bash
sudo -u holt git -C /var/lib/holt/data-repo config --list
sudo -u holt git -C /var/lib/holt/data-repo push
```

While a sync runs, `ps -eo args | grep '[g]it '` must show no token. To test a
change end to end, push to the data branch (or wait for the nightly run), call
`POST /api/sync`, and the new `generated_at` shows in `GET /api/scout`.

## Scout actions

Every GitHub write the owner approves goes through one door: the `act.yml`
workflow of `scout.data_repo`. Holt only starts that workflow, with the
`github-dispatch` token. It never writes `state.json` or any other file of the
data repository.

The contract with `act.yml` (actions, which take no text, the key pattern, the
limits, the workflow file, ref and input names) is
`server/src/contract/act-dispatch.json`, a byte-for-byte copy of
`contract/act-dispatch.json` in `oss-scout`. CI runs `scripts/check-contract.sh`,
which downloads that file and fails when the copy differs. Holt accepts the
actions that are both in the contract and in `[actions] enabled`.

Skip turns a suggestion down for good. Later snoozes it for 3 days.

### `POST /api/actions`

The body is `{"key": "owner/repo#12", "action": "later", "title": "...", "body": "..."}`
with `Content-Type: application/json`, behind sign-in and the Origin check. The
checks are those of the dashboard Worker in `oss-scout`:

- `key` is `owner/repo#number`, with no `.` or `..` part.
- `prepare`, `pair`, `unpair`, `feature`, `unfeature` and `refresh` ignore
  `title` and `body` and send empty strings.
- `summary` needs a `body` of one line, at most 200 characters (empty removes
  it), and ignores `title`.
- `submit`, `post` and `followup` require a non-empty `body` of at most 60000
  characters (and an optional `title` of at most 256 characters), whose base64
  form is at most 60000 characters too. Past that base64 limit the error is
  exactly `text is too long to send; shorten it`. Other actions take optional
  `title` and `body` under the same size limits.
- When `publish.oss_scout_dir` is a real root-owned checkout, `submit`, `post`,
  `followup` and `summary` are also checked with `python3 -I` `scout check-text`
  before anything is sent. A missing checkout skips that step. A checkout that
  exists but is not root's, is writable by someone else, or is a symlink refuses
  the text. `submit` also refuses a body that dropped the item's disclosure
  sentence. `act.py` checks again on GitHub Actions.
- A `key` that contains a loaded credential or something that looks like a token
  is a `bad key`. It is not stored, and the audit log has it redacted.
- `dry_run` is always `"false"`. Nothing in the request can change it, and the
  actor is the signed-in session.

| Status | `error`                                                 | Meaning                                             |
| ------ | ------------------------------------------------------- | --------------------------------------------------- |
| `200`  |                                                         | GitHub accepted it: `{"ok":true,"pending":{...}}`   |
| `400`  | `bad key`, `bad action`, or which text limit was passed | nothing was sent                                    |
| `409`  | `an action is already running for this item`            | nothing was sent                                    |
| `413`  | `request too large`                                     | over 200000 bytes                                   |
| `415`  | `unsupported_media_type`                                | not sent as JSON                                    |
| `502`  | `GitHub refused the request (<status>)`, below `500`    | the action is listed as `failed` and can be retried |
| `502`  | `GitHub refused the request (<status>)`, `500` or above | it may have started: the action stays `dispatched`  |
| `502`  | `GitHub did not confirm the request; check GitHub`      | it may have started: the action stays `dispatched`  |
| `503`  | no `github-dispatch` credential, or no audit record     | nothing was sent                                    |

### `POST /api/actions/check-text`

The same sign-in and Origin rules as `POST /api/actions`. The body is
`{"action","key"?,"title"?,"body"?,"disclosure"?}`. The answer is
`{"ok":true,"problems":[]}` or `{"ok":false,"problems":["..."]}` with the
contract limit text and, when the scout checkout can be used, the scout's own
problem lines. A checker that cannot be run answers `502` and
`the text checker could not be run`. Nothing is dispatched.

Every refusal has the shape `{"ok":false,"error":"..."}`, except the sign-in,
Origin and `415` refusals every route shares, and a request whose framing is
wrong, such as a `Content-Length` that does not match (`400`,
`{"error":"bad_request"}`). GitHub's response body is never read or passed on.

A `5xx` answer, a timeout or a broken connection does not say whether GitHub
started the workflow. Holt therefore keeps the item reserved, so a retry answers
`409`, and looks for the run like for any dispatch. If GitHub did start it, the action
follows that run. If no run appears, it becomes `timed_out` after 30 minutes
and the item can be used again.

### Pending actions

A run takes a minute or more, and runs queue behind each other, so each dispatch
is a row of `pending_actions`, written before GitHub is asked. An item has at
most one unfinished action, however its key is spelled: `Owner/Repo#007` is
`owner/repo#7` (ASCII case and leading zeros of the number do not count). `key`
keeps the spelling it was sent with, which the run's title has;
`canonical_item_key` holds the one compared. Migration `0007` fills it in for
earlier rows, and marks all but the oldest of two unfinished rows for one item
and action as `timed_out`. Holt finds the run in the runs it already polls
(every 15 seconds while an action is unfinished) by its title,
`act: <action> <key>`, the event `workflow_dispatch`, and a start no earlier
than 5 seconds before the dispatch. The oldest action takes the oldest such run
(the lower run id when two started in the same second), and a run belongs to one
action only.

| Status       | Meaning                                                                 |
| ------------ | ----------------------------------------------------------------------- |
| `dispatched` | sent, or possibly sent, and no run seen yet                             |
| `running`    | the run is queued or running, or it succeeded and Holt is still syncing |
| `succeeded`  | the run succeeded and the sync that followed has ended                  |
| `failed`     | GitHub refused with a status below `500`, or the run did not succeed    |
| `timed_out`  | no finished run after 30 minutes: `check GitHub`                        |

After a successful run Holt syncs the scout data before it ends the action, so
the item stays reserved while the data on screen is out of date. A sync that
fails still ends the action, because the run did succeed. If the server stops
during the sync, the row stays marked as syncing, and the next start syncs again
after its first runs poll. While it is marked, neither the server nor
`holt-admin` times it out, however long the sync takes.

A dry run from `holt-admin` has a row too. Its run has the same title as a real
one, `act: <action> <key>`, so an item has one unfinished action of either kind:
while a dry run is unfinished a real action on that item answers `409`, and the
other way round. Once the dry run has ended, its run stays its own and no later
action can take it. A dry run causes no sync and is not listed.

`GET /api/pending` returns `{"pending":[...]}`: the unfinished actions and those
finished in the last 24 hours, newest first. Each has `id`, `key`, `action`,
`dispatched_at`, `run_id`, `run_url` (the run's page, once matched), `status`,
`finished_at` and `error`.

### Smoke test: `holt-admin dispatch`

`holt-admin dispatch` makes the same checks and the same call. With `--dry-run`
the workflow is told not to write anything, and the action is not listed, but it
holds its item until its run ends (see [Pending actions](#pending-actions)).
Without it the action is real. Either way the running server tracks the run. The
command needs the credentials, so run it like the scope check:

```sh
sudo systemd-run --wait --pipe -p User=holt -p Group=holt \
  -p LoadCredential=github-read:/etc/holt/credentials/github-read \
  -p LoadCredential=github-dispatch:/etc/holt/credentials/github-dispatch \
  -p LoadCredential=ntfy-token:/etc/holt/credentials/ntfy-token \
  /usr/local/bin/holt-admin dispatch --key '<owner/repo#n>' --action later --dry-run
```

Use the key of a real suggestion. GitHub should show a run named
`act: later <key>` that finishes green, and `state.json` should not change.
`--title` and `--body` are optional. The command exits `0` when GitHub accepted
the dispatch, `1` when a check or GitHub refused it, `64` for a bad command line
and `78` for a bad config. After `GitHub did not confirm the request`, or a
refusal with a status of `500` or above, look at GitHub before you try again.

## Workspaces

Each repository is cloned to `/srv/agent/oss-contrib/<owner>__<repo>`, its
project's main folder, and reused for every item, as the `/contribute` skill
does. A chat that starts while that folder is in use works in a separate clone
beside it (see [Projects](#projects)). `origin` is the upstream
project. Holt creates no fork and no git worktree. [Publish](#publish) adds a
`fork` remote, and only when you publish. `provision.sh` sets `OSS_CONTRIB_DIR` to this folder in the shell
files of `agent` and of your own login user.

| Folder                   | Owner and mode          | ACL                                                                        |
| ------------------------ | ----------------------- | -------------------------------------------------------------------------- |
| `/srv/agent`             | `root:root`, `0755`     | none                                                                       |
| `/srv/agent/oss-contrib` | `agent:contrib`, `2770` | `u:holt:rx`, `d:u:holt:rX`, `g:contrib:rwx`, `d:g:contrib:rwx`, `d:o::---` |

`agent` and your own login user (in group `contrib`) work in the same clones.
`holt` can read them, for the clone audit, and cannot write. Every other user is
kept out. Nothing is mounted.

The clones are under `/srv/agent` and not at `/home/agent/oss-contrib` or
`/srv/holt/oss-contrib` because `agent` owns `/home/agent` (a folder `agent` can
rename, replaced by a symlink, would redirect whatever `root` does to it) and
`guard.py --profile agent` blocks every tool call whose `cwd` or path is inside
`/srv/holt`. `/srv/agent` belongs to `root`, so the folder of the clones cannot
be swapped, `holt.service` can name it directly, and the guard allows sessions
running there.

If `/srv/holt/oss-contrib` exists from an older install, `provision.sh` moves it
to `/srv/agent/oss-contrib` on the same filesystem so ACLs survive, without
leaving a symlink behind. `provision.sh` still stops while
`/home/agent/oss-contrib` is a folder that holds anything: move your clones from
there to `/srv/agent/oss-contrib` and run it
again. Moved clones keep their old permissions, so give `holt` the read access a
new clone gets. Only a file's owner (or `root`) can change its ACL, so run it
both as `agent` and, for the files in moved clones that are yours, as yourself:

```sh
# agent's files. "Operation not permitted" for yours is expected.
sudo -u agent setfacl -R -P -m u:holt:rX,d:u:holt:rX /srv/agent/oss-contrib
# Your own files and folders.
find /srv/agent/oss-contrib -user "$(id -un)" ! -type l -exec setfacl -m u:holt:rX {} +
find /srv/agent/oss-contrib -user "$(id -un)" -type d -exec setfacl -m d:u:holt:rX {} +
holt-admin workspaces audit
```

Run the audit again afterwards, and check that no `unreadable` finding is left.
It runs as you, so also run `deploy/verify-boundary.sh`, which checks what
`holt` can read.

Holt never writes inside a clone. It asks `agentctl`, as `agent`:

- `agentctl clone <owner/repo>` prints `exists` when the folder is there, in
  any case of its name. Otherwise it runs `git clone --filter=blob:none` over
  https with no credential and an empty `HOME`, so no `~/.netrc` is read, and
  prints `cloned`. Two folders that differ only in case are an error.
- `agentctl clone-copy <owner/repo> <copy-id>` makes a separate clone from GitHub
  in `copy-<8 hex digits>`, on a new branch `holt/copy-<8 hex digits>` at the
  default branch. With `<number> <commit> <base>` after it, the branch is at that commit of
  the pull request instead. Git is asked for the commit itself, which GitHub gives also when
  it is in a fork, and never for a name that somebody else chose. The commit is kept as
  `origin/pull/<number>`, so that the copy does not count as having unpushed work.
  `agentctl project-create <project-id>` makes the empty folder
  `project-<8 hex digits>`.
- `agentctl folder-remove <owner/repo | copy-id | project-id>` deletes one of those
  folders, never following a symlink. It keeps the folder and prints `has_work`
  when there is uncommitted, unpushed or stashed work, or when it cannot tell,
  unless `--delete-files` is given, and prints `busy` while a chat runs there.
- `agentctl workspace-status <owner/repo | copy-id>` prints
  `{exists, dir_name, origin_url, branch, dirty, unpushed_branches, default_branch, size_kb}`.
  `dir_name` is the folder as spelled on disk, left out when there is no clone,
  and is what Holt records. `origin_url` is the one `remote.origin.url` of the
  clone when it is a plain `https://github.com/<owner>/<repo>` address, and
  `null` when it is missing, there are several (the same one twice included) or
  it is anything else, so no password in an address is printed. An unpushed
  branch is a local branch with a commit that no remote-tracking ref reaches.
  Commits on a detached `HEAD` that no ref reaches and stashes are reported as
  `detached_unpushed` and `stashed`. `dirty` includes a
  submodule whose `HEAD` is not the commit the index records or cannot be found,
  one whose folder was removed, one in a merge conflict, and a submodule added,
  moved or removed in the index. Holt replaces control, bidirectional and other
  invisible characters in the branch names, and cuts them at 255 characters.
  It also prints `head` (the commit `HEAD` points at), `branch_heads` (each
  local branch and its commit) and `porcelain_sha256` (a digest of
  `git status --porcelain=v2 -z`). These three are for the own-mode detector
  (see [Agent sessions](#agent-sessions)); Holt keeps them out of what the
  web UI is sent. The digest sees files that appear, vanish or change state,
  not a further edit to a tracked file that was already modified (hashing those
  would mean reading paths the agent controls).

`agent` writes the clone's config, and could change it, or the whole `.git`,
while it is being read. So `workspace-status` never gives git the clone's git
directory by name. It opens the work tree and the git directory once, without
following symlinks, reads `config` and `HEAD` through those descriptors, and runs
git with a private git directory (mode `0700`, in `/tmp`) that holds:

- a config written by `agentctl` with only how the repository is stored
  (format version, file mode, symlinks, case, object and ref format, partial
  clone), plus no hooks and no file system monitor: no filter, include, helper or
  remote address;
- copies of `HEAD`, `index`, `packed-refs`, `shallow` and any `sharedindex.*`,
  each opened without following a symlink, up to 256 MiB in all, and keeping the
  time of the original;
- links to `objects`, `refs`, `info` and `reftable`, each opened once and linked
  through its own held descriptor, so an entry swapped later leads nowhere.

git run in the clone never opens a submodule: even with
`--ignore-submodules=all` it would read the submodule's config, so each
submodule is also marked skip-worktree in the copied index. Submodules are then
checked one by one the same way, and their `HEAD` compared with the recorded
commit. It fails without running git on a repository when its config includes
another file, there is a `commondir` file, one of those linked or copied entries
is a symlink or the index names a submodule path outside the clone. git also has hooks, external diff, credential helpers and the
user and system settings switched off, runs in the folder that was opened and
stays offline: no transport is allowed, no missing object of a partial clone is
fetched, renames are not looked for and `HOME` is empty. Settings that only
change what `git status` shows, such as `core.excludesFile`, are not applied.

### Starting and dropping work

Starting work on an item prepares the clone, reserves the project, dispatches
`pair` (see [Scout actions](#scout-actions)) and then marks the work active. The
reservation holds the project while `pair` is on its way, and stays if the server
stops in between; drop the item to release it. A start is refused when:

- the clone's `origin_url` is not `https://github.com/<owner>/<repo>` of the
  project, in any case, with or without `.git` (`409`). `a__b/c` and `a/b__c`
  have the same folder, so a clone Holt has no record of may be either one.
  Nothing is recorded;
- the tree is dirty, or a branch other than the item's own is unpushed: "The
  clone for `<repo>` has uncommitted changes or an unpushed branch. Open the
  owner shell to deal with it."
- the same item already has active work (`409`, naming it). Another item of the
  same repository starts in a separate copy instead.
- GitHub refuses `pair`, or does not confirm it.

A refused start leaves nothing reserved or active, with one exception. When
GitHub does not confirm `pair` (no answer, or a status of `500` or above), it may
still run, so the project stays reserved, tied to that pending action. The
reservation ends by itself when the action fails or times out. While it is
pending, or after it succeeded, drop the item to release the project.

`pair` is dispatched for the statuses it accepts: `suggested`, `ready` and
`approved`. For any other status, such as `claimed`, work starts without it.
An item has one unfinished action at a time, however its key is
spelled. Dropping an item dispatches `unpair` and ends its active work; if the dispatch
is refused the work stays active. That includes a drop made while the item's
`pair` run has not finished, which gets `409`. The clone is left as it is. The agent sessions
issue adds the buttons and routes that start and drop work. Starts and drops in
one project take turns, and a drop ends only the work that was active when its
turn came.

### Projects

A project is a folder that holds many chats: a public GitHub repository, or an
empty folder with a name. Add one under **Project** on the **New chat** screen.
Every repository that had a clone or a session before the upgrade is a project
already; nothing was moved. A Scout pick opens a chat in its repository's project.

One session works in a folder at a time, which the database enforces. The first
chat of a project gets the main folder. One that starts while that folder is in use
gets a **separate copy**: a fresh clone from GitHub at the default branch, on its own
branch, labelled "Working in a separate copy". A copy does not contain:

- uncommitted changes, or commits that were never pushed, of the main folder;
- anything git ignores, such as installed dependencies.

An empty folder cannot be copied, so such a project runs one chat at a time. A new chat
there lets the one before it rest [when that loses nothing](#unattended-work); otherwise
New chat names that chat, links to it and offers to stop it. Holt
never merges a copy. It deletes one by itself only when its chat is cleaned up or
archived and nothing in it is uncommitted, unpushed or stashed. The project's page
lists the others, and asks before it deletes work that is not on GitHub.

A chat started without a pick has the permissions of a general chat, unless the
Scout data gives the repository the mode `pair` or `own`: then it has that mode's
limits. Such a chat is refused (`503`) until the Scout data has been read once.
Publishing still needs a pick.

Removing a project takes it off the list and leaves its files, unless you choose to
delete them too. It is refused while a chat runs in it. Adding the repository again
brings the same project back.

| Route                                      | Does                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `GET /api/projects`                        | `{projects}`, by name                                                                    |
| `POST /api/projects`                       | body `{"repo"}` or `{"name"}`; `201` and the project                                     |
| `PATCH /api/projects/:id`                  | body `{"name"}`                                                                          |
| `POST /api/projects/:id/remove`            | body `{"delete_files": true, "confirm_unsaved": true}`, both optional                    |
| `GET /api/projects/:id/copies`             | the separate copies, each with `state`: `clean`, `unsaved` or `unknown`                  |
| `POST /api/projects/:id/copies/:id/delete` | body `{"confirm_unsaved": true}`, optional; `409` with `"unsaved": true` when it matters |

All need a signed-in browser of the same origin, and refuse the agent socket.

**Upgrade.** Back up the database, end the running chats, install the new build,
run `sudo deploy/provision.sh`, then restart `holt-chat.service` and
`holt.service`: the new `agentctl`, broker and `ownerctl` must be in place before
Holt starts. Holt applies migration 0024 on startup. An older build cannot open the
migrated database, so going back means restoring the backup. Then run
`deploy/verify-boundary.sh`.

### `GET /api/workspaces`

Behind sign-in; a foreign `Origin` is refused. `{"workspaces":[...]}`, each with
`repo`, `dir`, `created_at`, `last_used_at`, `status` (as above),
`active_session` (`{id, key}` or `null`), `size_kb` and `audit_findings`.
`status` and `size_kb` are `null` when `agentctl` failed. `audit_findings` is
`null` when the server cannot read the clone: it was **not** checked, which is
not the same as an empty list. Requests that overlap share one reading.

### The git trap audit

`agent` can write inside `.git/`, and git runs programs from hooks and from some
settings when you work in a clone. So check before you do:

```sh
holt-admin workspaces audit            # every clone in /srv/agent/oss-contrib
holt-admin workspaces audit --dir <path-of-the-folder-that-holds-clones>
```

Run it as your own login user. It needs no config, database or credential, writes
nothing and never runs git. It looks up each name one part at a time in a folder
it holds open, and follows no symlink, so a clone changed during the scan cannot
lead it elsewhere. It prints `PASS` or `FAIL` for each clone with every finding, and exits `1` when
there is a finding or the folder cannot be read.

It reports:

- a `.git`, `HEAD`, `commondir` or `config` file directly in the folder of the
  clones, which could make git take that folder for a repository;
- anything in `.git/hooks` that does not end in `.sample`;
- `rebase-merge`, `rebase-apply` or `sequencer`, of any type, in a git
  directory, a submodule's or a linked worktree's: an interrupted rebase or
  cherry-pick has a to-do list whose `exec` lines run when it is carried on;
- in `.git/config`, `.git/config.worktree` and every included file (followed 8
  deep, whatever an `includeIf` says), **every setting that is not on this
  list**:
  - `core.repositoryformatversion`, `filemode`, `bare`, `logallrefupdates`,
    `ignorecase`, `precomposeunicode`;
  - `remote.<name>.url`, `fetch`, `promisor`, `partialclonefilter`;
  - `branch.<name>.remote`, `merge` (a branch under `refs/heads/`);
  - `extensions.partialclone`, `worktreeconfig`, `objectformat`, `refstorage`;
- a listed setting whose value says to connect elsewhere:
  - any remote other than `origin`;
  - no `url` for `origin` in what git always reads: `.git/config`, what it
    includes without a condition, and `config.worktree` only when
    `.git/config` itself sets `extensions.worktreeConfig`;
  - a second `url` for `origin`, since git pushes to every one, also when it
    comes from a file included twice;
  - a `url` that is not `https://github.com/<owner>/<repo>`, with an optional
    `.git`. In the clone's own settings it must also be the project of the clone,
    in any case: the one Holt recorded, or else the one the folder name
    `<owner>__<repo>` says;
  - a `fetch` refspec that does not map valid branch names (a trailing `/*` on
    both sides included) into `refs/remotes/origin/`;
  - a `branch.<name>.remote` or `extensions.partialclone` other than `origin`;
- a file in `.git/remotes` or `.git/branches`, the old places to define a remote;
- an include that is missing, a symlink, a cycle or outside `.git/`, since a
  checkout could change a file of the work tree after the scan; one whose path has
  tabs or runs of spaces, which git versions read differently; one whose path
  goes more than 100 folders deep or has more than 100 parts; and more than 64
  includes (counted whether or not they can be followed) or 4 MiB of included
  text;
- an `objects` or `objects/info` that is not a plain folder, and
  `objects/info/alternates` or `http-alternates`, which make git read objects
  from elsewhere;
- a `.git` that is not a plain folder, a `commondir` file, or a folder of
  submodules or worktrees that is a symlink;
- the same traps in submodules and in other repositories inside the work tree;
- folders nested more than 100 deep;
- a config that is not UTF-8, and anything else it could not read.

A finding says which kind of setting it is, in which file, and why. It never
quotes a value, the middle part of a key (shown as `remote.<name>.url` or
`url.<redacted>.insteadof`), the name of an alias (`alias.<name>`) or of a
pager command, or where a `.git` file points, any of which could hold a secret.
A section or name that is neither one a clone has nor a known trap is not shown
at all: the finding says `unrecognized config setting`. What is found through a
`.git` file is reported at that file, unless it was already found under
`.git/modules`.

A fresh clone has only listed settings. Others are findings even when harmless,
such as your own `user.email`, or what an initialised submodule writes. For
known traps (`alias.*`, `http.*`, `core.fsmonitor`, `filter.*`,
`credential.*`, `url.*`, `hook.*`, `lfs.*` and so on) the finding says what the
setting can do.

A finding means: look before you run git there. The result is about the moment of
the scan, so run it when no agent session is working in the clone.

### `holtgit`

`holtgit` is `git` with `core.hooksPath=/dev/null`, an empty `core.fsmonitor`,
`core.pager=cat` and `core.sshCommand=ssh`. Use it to push from these clones.
The audit reports any remote but `origin` and the `fork` remote that
[Publish](#publish) adds, so to push by hand, use your fork's address:

```sh
holtgit -C /srv/agent/oss-contrib/<owner>__<repo> push https://github.com/<you>/<repo> <branch>
```

Holt still counts the branch as unpushed after this, as no remote-tracking ref
reaches it. Publishing from the Work page records one.

It does not turn off filters, aliases, credential helpers or redirected URLs,
and **it leaves the `http.*` proxy, TLS and resolve settings as the clone has
them**, which can send your push and your credential elsewhere. So run
`holt-admin workspaces audit` before you push or open an owner shell in a clone.

### Limits on the box today

- `holt.service` keeps `ProtectSystem=strict`, and lists `/srv/agent/oss-contrib`
  in `ReadWritePaths=` beside `/var/lib/holt`, so that `agentctl`, running as
  `agent` under the service, can write the clones. `holt` cannot: the mode is
  `2770` and its ACL entry only reads. The folder must exist when the service
  starts, so run `provision.sh` first. The settings the agent sessions needed
  (`ProtectHome=read-only`, `/home/agent`, `PrivateTmp=no`, `KillMode=process`)
  are explained under [Agent sessions](#agent-sessions).
- `agent` owns the folder of the clones, so it can change its permissions. That
  is why `verify-boundary.sh` checks the mode and ACL. It also has `agent`, in a
  sandbox like the service's, make a probe folder there, checks that `holt` can
  read but not change it and that you can write it, and removes it.
- `audit_findings` from the API is `null` wherever the server cannot read a
  clone. `holt-admin workspaces audit`, run as you, does not depend on that.
- `safe.directory = /srv/agent/oss-contrib/*` needs git 2.46 or newer.
  `provision.sh` warns when git is older; then add each clone by name with
  `git config --global --add safe.directory <dir>`. `verify-boundary.sh` asks
  git about each clone and fails for one it refuses.

## Agent sessions

A session is one agent (Claude Code or Codex) working on one item, in a tmux
session that `agentctl` starts as the `agent` user. Holt starts it, watches it
and stops it; it never gives the agent a secret, a GitHub login or its own
environment.

### Modes

The project's `mode` is read from the exported `briefing.json` (the same
`mode_of` rules as oss-scout) and decides the rules. A briefing with no mode is
`draft`; `guide` is `pair`; any other word, and a `mode` that is not a string
(a number, `null`, a list), is refused with `400`. Holt reads and checks the
briefing before it prepares the clone, so a refused start changes nothing. If
the item's snapshot says another mode in `briefing.mode`, the start is refused
with `409` and a `session.refused` row, as the data is changing. The item's own
top-level `mode` is a suggestion from the scout state and is ignored.

| Mode    | Starts                                              | Ends                                                                          |
| ------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `draft` | at once, and goes on after you have closed the page | when the agent exits, or you stop it                                          |
| `pair`  | when the first viewer attaches                      | as `draft`                                                                    |
| `own`   | as `pair`, with the provider's `read_only_args`     | as `pair`. A change in the clone while it runs shows a red banner (see below) |

A `pair` or `own` session is `pending_attach` until a viewer attaches. If nobody
does within `pending_attach_timeout_seconds` (60), it ends and the agent is
never started. Once it runs it goes on when you leave: see
[Unattended work](#unattended-work). The server code calls
`attachViewer(id, viewer)` and `detachViewer(id, viewer)` on the session manager;
the terminal (#16) uses them.

**A chat that ended can be continued.** Its page keeps the message box, and shows
**Paused** when its work was cut, or **Idle** when it had nothing to do. The next
message starts the agent
again in the same session, folder, mode and permission level
(`POST /api/sessions/:id/continue`, then the message). The runner names the CLI's own
conversation while it runs (`agent_sessions.conversation_id`), and hands it back to
the CLI; when that is not there any more, the agent gets the stored conversation as
after a [switch of provider](#chat-sessions). Only the owner's message, or their press of
**Continue**, continues a chat; Holt never does it alone. It is refused when the chat was
cleaned up or archived, and, unless an idle chat can [make room](#unattended-work), when
another session is on the item or in the folder or `max_sessions` are active. The page then
lists the chats in the way, each with **Stop and continue**.

An `own` session needs a provider with `supports_read_only = true`, and Holt
records the clone's state (`agentctl workspace-status`) when the agent starts
(a start fails when that cannot be read) and every `own_check_interval_ms`
(5 minutes), and once more when the session ends or is stopped. If the branch,
`HEAD`, any local branch's commit, the unpushed branches, the dirty flag or the
porcelain digest change, the session gets `own_changed = true` (the banner
"files changed in an own project") and a `session.own_changed` audit row whose
detail names what moved (`head_changed`, `tree_changed` and the others).

### Unattended work

A chat goes on when you close its page, in every mode, until it is done, blocked or
over budget. Nothing here lets an agent do more: the mode, the permission level, the
guard and the approvals are what they are while you watch.

**Unattended** means: no browser has the session's page or terminal open. The clock
(`agent_sessions.unattended_since`) starts when the last viewer leaves, when the work
starts without one, when you press **Continue** from elsewhere, and when Holt
restarts. Opening the session stops the clock and sets it back to zero. A page left
open on another device counts as watching.

Two numbers rule it. Set them on **Usage → Limits → Work while you are away**
(`PUT /api/usage/limits/unattended`, table `unattended_settings`):

| Setting            | Default | Allowed   | Does                                                                |
| ------------------ | ------- | --------- | ------------------------------------------------------------------- |
| Pause below % left | `25`    | 0 to 90   | unattended work pauses when any window of its subscription has less |
| Alert me after     | `2`     | 1 to 24 h | one alert with the progress; where the quota is not known, a pause  |

**What pauses a chat:**

| Reason     | When                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| `approval` | a request was not answered within `sessions.approval_timeout_minutes`, watched or not                                    |
| `quota`    | unattended, and a window has less left than the first number                                                             |
| `time`     | unattended for the second number of hours, and no window has a reading from the last 30 minutes that has not reset since |
| `restart`  | Holt restarted during a turn or with messages waiting                                                                    |

Holt uses the readings behind the [Limits page](usage.md#subscription-limits). Codex
writes its own; Claude Code's are the ones you type in, so a Claude chat usually
pauses for `time`. An old reading counts as none.

**Pause waits for a safe point.** Holt never cuts a step in half. The pause is taken
when the running tool calls have ended and no request waits, or at the end of the
turn, whichever is first. Then the runner is told to interrupt the turn, and commands
the agent left running go on. Work that ends before the pause is taken is done, not
paused, unless messages still wait. If you open the chat before a `quota` or `time`
pause is taken, it is dropped. A single long step (a build, a sub-agent) runs to its
end first.

**What is kept.** The files stay as they are in the folder, the conversation stays
with the CLI and in `chat_events`, messages that wait are in `chat_queue`, and
`agent_sessions` has `paused_reason`, `paused_at` and whether a turn was cut
(`work_unfinished`). All of it survives a restart of Holt. A paused chat gives up its
process 15 seconds later, or after 60 seconds if the turn does not end, and with it
its place in `max_sessions` and its hold on the folder.

**What you see.** The header says **Paused**, the chat has a note with the reason, and
a strip above the message box says it with one button, **Continue**. The sidebar and
the Work list mark it and count it under "waiting for you". The phone gets one alert.

**Continue** (`POST /api/sessions/:id/continue` with `{"go_on": true}`) starts the
agent again if it has ended, in the same conversation. If a turn was cut, Holt sends
one fixed text that asks the agent to look at the state of its work and go on; then
the messages that waited go out in their order. A message of yours does the same,
with your text in place of the fixed one. Nothing resumes by itself, not after a
restart and not when a window resets. Work paused for `quota` goes on while you
watch, and pauses again if you leave while the window is still short.

**An approval is never carried over.** The request that ran out was refused and is
closed for good (see [Phone approvals](#phone-approvals)). When the work goes on the
agent asks again, and you read what it asks then.

**After two hours** the alert says how long, how many steps, and how much quota is left
if that is known. It comes once for each time you left. It has a **Stop** button that
only opens the chat with the question "Stop this chat?". You must be signed in and
press **Confirm stop** there; the alert itself holds no key and stops nothing.
**Stop** on a paused chat gives up what waited.

**A chat with nothing to do** gives up its process after 10 minutes without a viewer,
to free memory. It says **Idle**, sends no alert, and the next message starts it
again. Holt never does this to a chat with a turn, a waiting message, a waiting
request or question, or a command left running, nor while the list of commands is not
known because `holt-chat.service` cannot be reached.

**When a place is needed.** A new chat or **Continue** that finds `max_sessions` active, or
the one folder of a project without a repository in use, lets the chat that has had
nothing to do for longest rest at once. That chat loses nothing: it says **Idle** and its
next message starts it again. Besides the cases above, Holt leaves alone a chat you have
open, one that is paused, one that had something to do in the last 15 seconds, a helper,
and a chat whose helper still works. Terminals never rest. When nothing can rest, the
chat is not started: your message stays in the box, and the page lists what takes the
places, idle ones first, each with a link and a button that stops it and sends again. A
helper that an agent starts gets no place this way.

**Limits.** A terminal session gets the two-hour alert, but Holt cannot pause one or
start it again where it was, so it goes on until it ends or you stop it. The same
holds for a command a chat left running after its turn: you are told, and nothing
stops it. Another chat may take the folder while one is paused; **Continue** is then
refused until the folder is free. Commands left running in a Codex chat outlive a
pause only with the runner of this version (`sudo deploy/provision.sh`).

### Saving quota

Some jobs are started by Holt and not one by one by you. For these it chooses the
subscription when the job's turn comes, by the readings behind the
[Limits page](usage.md#subscription-limits):

| Job                       | What it does when its subscription is full                                 |
| ------------------------- | -------------------------------------------------------------------------- |
| Applier, **Prepare all**  | goes to the next provider you allowed; then runs anyway, or waits for room |
| Inbox summaries           | the same                                                                   |
| Arena matches that wait   | start only when quota is left over, see below                              |
| Chats that nobody watches | keep to [Unattended work](#unattended-work), with one exception below      |

What you start yourself is never moved and never waits for this: a chat, **Prepare** on
one role, a question, **Try again** in the Inbox, an Arena match you start.

Set the rules on **Usage → Limits → Jobs Holt starts**:

| Setting                     | Default    | Does                                                                                        |
| --------------------------- | ---------- | ------------------------------------------------------------------------------------------- |
| Full at % used              | `80`       | a subscription with any window at or above this is passed over                              |
| When it is full, per app    | run anyway | what a job does when every provider it may use is full: run where the most room is, or wait |
| After its own, it may use   | nothing    | the other providers of the app, in the order you tick them                                  |
| Use quota up before a reset | off        | see below                                                                                   |
| Hours before a reset        | `2`        | how long before its reset the quota of a window counts as left over (1 to 24)               |

A job goes first to the provider its app chose. It goes to another only when you ticked
that one and the app can use it, and then with that provider's usual model. Private
documents run only on Claude Code today, so an app usually has one provider, and there
is nothing to tick.

**Only recent readings count.** One older than 30 minutes, or of a window that has reset
since, is not used. Without a usable reading a job runs on its first provider, and the
record says that no reading was used. Codex writes its own readings; Claude Code's are
the ones you type in.

**A job that waits** says so in its app. It starts at the first of these: a newer reading
that shows room, the reset that was known when the wait began, or a change of the rules.
Holt looks once a minute. A restart ends the wait: the role or summary is marked as
interrupted, and you can start it again.

**Quota that is left over.** When you turn this on, then in the last hours before a window
resets:

- jobs may use that window up to 95%;
- a chat nobody watches pauses for `quota` at 5% left of that window, not at your number;
- matches you put on **Start when quota is left over** in Arena can start, one at a time.

Other windows keep their own limit, so a week that is nearly full still stops a job. A
reset time that Holt worked out itself does not count. A match starts only if every
subscription it uses has a recent reading of both windows and one of them resets soon,
and if by the most an earlier run of each setup was measured to use, all its runs fit and
end before that reset. A match never measured does not start. The readings must be newer
than the last Arena run on that subscription. At most 10 matches wait; they are kept over
a restart and stop waiting for good only when they start or you remove them.

**Last choices** shows what was chosen, with the readings and the reason. Each choice is a
`quota.choice` row of the [audit log](#audit-log), written before the job starts; if it
cannot be written, the job does not start. A wait is written once and not for each job
behind the first.

`GET /api/usage/quota` has all of it. `PUT /api/usage/quota` takes the three numbers and
`PUT /api/usage/quota/apps` the rule of one app. They are for the signed-in owner only.
Migration 0033 has the tables `quota_settings`, `quota_apps` and `arena_waiting`.
A match also stops waiting to start, as `changed`, when its tokens or cost have grown by
more than a quarter since you confirmed it.

### Providers

`[providers.<name>]` sets what runs: `argv`, `prompt` (with `{key}` for the
item's key, such as `owner/repo#12`), `supports_read_only` and `read_only_args`.
The command is `argv`, then `read_only_args` for `own`, then the prompt as one
last argument. Nothing goes through a shell, and `{key}` is only put in after
the key matches `owner/repo#number` with no other character.

A provider whose arguments turn permission prompts off is refused for `pair` and
`own` (and Holt logs a warning at start). The denied arguments are
`--dangerously-skip-permissions`, `-p`, `--print`, `--yolo`, `--full-auto`,
`--dangerously-bypass-approvals-and-sandbox`, and `--permission-mode` with
`bypassPermissions`, `acceptEdits`, `auto` or `dontAsk`, written as two
arguments or with `=`; `--settings`; Claude Code's `--allowedTools` and
`--allowed-tools`; Codex's `--profile`, `-a never`, `-s danger-full-access` and
`-c approval_policy=…` in any spelling (a flag is split from its value at the
first `=` only); `exec` and its alias `e`, wherever they come among the
arguments (`codex --model o3 e`); and a shell or `env` wrapper (`sh`, `bash`,
`zsh`, `dash`, `ash`, `ksh`, `env`) as the program.
The check runs on the whole command line (`argv`, then `read_only_args` for
`own`, then the prompt), so a flag cannot be hidden in the other part. The
prompt may not end in `;`, and neither may any argument of `argv` or
`read_only_args` (tmux would read it as the end of its command): the config is
refused at start. The program (`argv[0]`) is an absolute path or a bare name;
a relative path such as `bin/claude` is refused too. For `own`, write the Claude Code read-only list with
`=` (`--disallowedTools=Edit,Write,MultiEdit,NotebookEdit`): the option takes
any number of words, so it would otherwise swallow the prompt; Holt also puts
`--` before the prompt. Set the programs by absolute path (the example uses
`/opt/holt/agent-cli/bin/claude`). `GET /api/sessions` lists each provider's
`problems`.

### API

All routes are behind sign-in and the Origin check, and none is cached.

| Route                              | Does                                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/sessions`               | body `{"key", "provider"}`; `201` and the session. Refusals: see below                                                                         |
| `GET /api/sessions`                | `{sessions, providers, max_sessions}`                                                                                                          |
| `GET /api/sessions/:id`            | `{session}`; `400` for a bad id, `404` for an unknown one                                                                                      |
| `PUT /api/sessions/:id/permission` | the [permission](#chat-sessions) of a chat: `{"permission"}`; `409` when it has ended or may not have that level                               |
| `POST /api/sessions/:id/stop`      | `{session}`; on a paused chat it gives up what waits; on one that has ended it changes nothing                                                 |
| `POST /api/sessions/:id/continue`  | body `{"go_on"?: true}`; `{session}`; starts the agent of an ended or paused chat again. `409` when it cannot be continued, `429` at the limit |
| `POST /api/sessions/:id/cleanup`   | stops (if asked), archives a redacted transcript, switches a clean clone back. See [Clean up](#clean-up)                                       |
| `GET /api/history`                 | past sessions, newest first                                                                                                                    |
| `GET /api/history/:id/transcript`  | the redacted transcript as JSON `{transcript}` or `text/plain`                                                                                 |

`POST /api/sessions` and `…/stop` need a signed-in browser. A request that came
in on the internal agent socket is refused with `403`, however it is signed, and
so is one with no session behind it. The refusals are `400` (unknown mode,
provider or key, a denylisted flag, an `own` provider with no read-only mode),
`404` (the item is not in the scout data, or has no briefing), `409` (the
item already has an active session, or the clone is not free, see
[Workspaces](#workspaces)) and `429` (`max_sessions` are active). Each is
recorded as `session.refused`.

A start reads the briefing, exports it, prepares the clone and the `pair`
dispatch (the same as `workspace.start`), and starts the agent with exactly this
per-session environment:
`OSS_CONTRIB_DIR`, `OSS_BRIEFING_DIR=<briefings_dir>/<slug>`, `OSS_HOLT_MODE=1`,
`HOLT_SESSION_ID` and `HOLT_SESSION_TOKEN` (made for this session: see
[Agent events](#agent-events-and-notifications)), layered on top of the fixed
agent environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `TERM` and
`DISABLE_AUTOUPDATER=1`, because the pinned agent CLIs under `/opt/holt/agent-cli`
are read-only to `agent`).

### Briefings

`<briefings_dir>/<slug>` (`/srv/agent/briefings/<slug>`) is a copy of the item's
folder in the scout data (`<data_dir>/data-repo/briefings/<slug>`), made by
`holt` and readable by `agent`. What is copied follows the project's mode:

- `briefing.json` and `post.md` always;
- `draft.patch` and `pr.json` only for `draft` (a `pair` or `own` session is
  never given a patch to apply);
- `followups/<YYYY-MM-DD>/followup.json` (the layout oss-scout writes), and the
  files beside it, one folder level down, with `.patch` and `.diff` files left
  out unless the mode is `draft`.

`state.json`, anything outside the item's folder, and anything that is not a
small regular file (a symlink, a device, a folder where a file belongs, or more
than 32 MB or too many entries in all) is never copied or is refused. A slug with `..`,
a path separator or an unsafe character is refused. The folders are
read without following links and checked again for a swap while they are read,
and the copy is read while the scout sync is held off (`withCopy`), so it is not
read half-way through a refresh. It is written into a hidden `.<slug>__<n>.XXXXXX`
folder beside the target and renamed into place, so the agent never reads half
of it; Holt removes such folders left by a crash when it starts.

### Restart

Sessions outlive Holt: the tmux server and the agents run in their own unit,
`holt-tmux.service`, so stopping or restarting `holt.service` leaves them
alone. When Holt starts it lists the `holt-*` tmux sessions
(`agentctl list`), matches them with the database and goes on watching the
running ones. A running session counts as unattended from then,
as no viewer is attached after a restart. Every 2 seconds (`poll_interval_ms`)
`agentctl status` is read for each running session; when an agent has exited,
its exit code is recorded and `session.exit` is written. A session's hook token
is stored as a hash, so it keeps working across a restart of Holt.

### `agentctl`, `holt-tmux.service` and the service sandbox

The tmux server is started by systemd as `holt-tmux.service`
(`deploy/systemd/holt-tmux.service`), as `User=agent`:
`/usr/bin/tmux -f /etc/holt/tmux.conf -S /srv/holt/tmux/holt.sock -D`. It is
its own cgroup, so the agents are not in `holt.service`'s cgroup, and
`holt.service` keeps its full sandbox: `ProtectHome=yes`, `PrivateTmp=yes`, the
default `KillMode`, and no `/home/agent` in `ReadWritePaths=`. The tmux unit
gets `/home/agent` (the Claude Code and Codex logins) and the clones, and sets
`ProtectSystem=strict`, `NoNewPrivileges`, a private `/tmp` and the same kernel
protections. It holds no secret. `holt.service` has `Wants=` and `After=` on it.

`holt` runs `agentctl` as `agent` through sudo and `agentctl` only asks the
running server to start a session. It never starts the server in production: if
the unit file is installed and the server is down, `start` fails, so a session
cannot end up in `holt.service`'s cgroup. On a development box without the unit
`agentctl start` starts a server itself, and only with `-f /etc/holt/tmux.conf`
when that file is owned by root and not writable by others (it is removed again
if the start fails).

`/etc/holt/tmux.conf` is owned by `root` (`0644`), so `agent` cannot change what
the server does (`exit-empty off`, `remain-on-exit on`, `mouse on`, history
limit, and `set-clipboard off` / `allow-passthrough off`). Mouse mode lets both
desktop wheel / trackpad scrolling and phone touch swipes (which the web
terminal translates into wheel events) scroll tmux's 50,000-line history while
passing wheel events through to full-screen / mouse-aware TUIs such as Claude
Code; typing any non-navigation key in tmux copy-mode exits copy-mode and
forwards the key to the agent. To select text for **Copy selection** while mouse
mode is active, hold `Shift` and drag on Linux/Windows or `Option` and drag on
macOS. Because the tmux server reads `/etc/holt/tmux.conf` only when it starts,
`provision.sh` warns instead of restarting: run `sudo systemctl restart
holt-tmux` (which ends running agent sessions) and, when the owner shell is
enabled, `sudo systemctl restart holt-owner-shell` to apply edits to it.
`provision.sh` gives `agent` search permission on `/etc/holt` with an ACL
(`u:agent:--x`) so the file can be read. The tmux socket is
`/srv/holt/tmux/holt.sock`; the folder is `agent`'s alone, mode `0700`, and
`agentctl` refuses every tmux subcommand when it is not (and when the socket
cannot be reached for a reason other than the server being down).

The agent's environment is not put on the tmux command line (it would show in
`ps`). `agentctl start` writes it to a `0600` file in `/srv/holt/tmux` and the
pane runs `/usr/local/libexec/holt/agent-exec <file> -- <argv…>` (`root:root`
`0755`, started by tmux itself as `agent` in `holt-tmux.service`, with no sudo).
It reads the file, deletes it, and replaces itself with the program. It is a
file of its own and **not** a subcommand of `agentctl`, and it is not named in
`/etc/sudoers.d/holt-agentctl`: `holt` may run any `agentctl` subcommand as
`agent` inside `holt.service`'s cgroup, so a subcommand that runs an arbitrary
program would be a way to run agent's code there. `agent-exec` opens
`/srv/holt/tmux` without following a link and judges it by its descriptor (owned
by `agent`, closed to others), refuses anything but a regular file of `agent`'s
that others cannot read and that fits in 256 KiB, and unlinks it only after
those checks. `agentctl start` removes the file itself when the tmux call fails,
times out or is interrupted. Files left by a crash are swept at the next start. `PATH` for the
agent is `/opt/holt/agent-cli/bin:/usr/local/bin:/usr/bin:/bin`, so a program
the agent could drop in a writable place never comes first.

**Claude Code managed settings.** `provision.sh` writes
`/etc/claude-code/managed-settings.d/50-holt-guard.json`: the guard hook, run
through `run-guard` (which acts only when the user is `agent`),
`permissions.disableBypassPermissionsMode: "disable"`, and
`permissions.disableAutoMode: "disable"`. Managed settings cannot be
scoped to one user, so `disableBypassPermissionsMode` and `disableAutoMode`
apply machine-wide, including to the owner's own Claude Code on the box:
`--dangerously-skip-permissions`, `bypassPermissions` mode, and `auto` mode (which
would otherwise skip Holt's phone approval flow) do not work for the owner either.
The pinned `permissions.deny` list is deliberately not copied, so nothing else
changes for the owner. `verify-boundary.sh` checks that both settings are there.

**What Claude Code reads of a repository.** Chats and terminal sessions start
Claude Code with `--setting-sources=user --strict-mcp-config`, because the clone
is somebody else's (see `docs/threat-model.md`, section 5). Of the repository it
reads the `CLAUDE.md` at the top, what that imports, and `.claude/rules`. It does
not read `.claude/settings.json`, `.claude/settings.local.json` or `.mcp.json`,
nor the repository's skills, commands, agents and plugins, nor a `CLAUDE.md` in a
subfolder (the agent can still open it as a file). The same holds for your own
projects. What an agent should always have belongs in `/home/agent/.claude`:
settings, skills and agents there are read. MCP servers are not, also not those of
the Claude account: name the ones you want in the provider's `argv`, with
`--mcp-config` and a file that `agent` can read but not write. `provision.sh`
installs both files that set the flags, so an upgrade is enough; a session that is
open keeps what it started with. Your own Claude Code on this machine is not
touched.

**Personal `/contribute` skill for `agent`.** Agent sessions run in clones under
`/srv/agent/oss-contrib`, so project skills inside `/opt/oss-scout` do not load
from the working directory. `provision.sh` creates
`/home/agent/.claude/skills/contribute` as a root-owned symlink to
`/opt/oss-scout/.claude/skills/contribute` (creating `.claude/skills` as `agent`
first and traversing with `O_NOFOLLOW`), so Claude Code discovers `/contribute`
as a personal skill, keeps it up to date with `holt-oss-scout-update.timer`, and
cannot edit `SKILL.md` or the skill folder. `verify-boundary.sh` checks the
symlink, its target, and that `agent` can read `SKILL.md` but cannot write it.

**Threat model note.** The tmux server's own options (`set -s`, hooks such as
`set-clipboard`, and what a pane may send to the terminal through OSC 52) are
runtime state that `agent` can change from inside a session, as it owns the
server. `tmux.conf` sets safe defaults, but does not make them unchangeable.
Filtering the terminal stream (OSC 52 and other control sequences) is left to
the web terminal in #16.

| Subcommand                                      | Does                                                                          |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| `start <name> <dir> <provider>`                 | reads `{"argv": [...], "env": {...}}` from standard input; starts the session |
| `stop <name>`                                   | ends the session; fine when it is gone                                        |
| `list`                                          | `{"sessions": [{name, state, exit_code}]}` for the `holt-*` sessions          |
| `status <name>`                                 | one session; `state` is `running`, `dead` or `missing`                        |
| `capture <name>`                                | the pane's text with colors, up to 2000 lines back                            |
| `attach <name>`                                 | sets `no_new_privs`, then runs `tmux attach-session` in place of `agentctl`   |
| `export-transcript <id8>`                       | streams `<id8>.raw` to stdout; exit 3 when the file is absent                 |
| `delete-transcript <id8>`                       | unlinks `<id8>.raw` without following a symlink                               |
| `clone-copy`, `project-create`, `folder-remove` | the folders of [projects](#projects)                                          |
| `switch-default <dir>`                          | `git switch` to the clone's default branch, only when the tree is clean       |

`<name>` is `holt-` and 8 lower-case hex digits. `<dir>` must be a folder
inside `/srv/agent/oss-contrib`, reached without a symlink. The variables of
`env` may only be `OSS_` and capital letters, digits and `_`, `HOLT_SESSION_ID`
(which must be the name) and `HOLT_SESSION_TOKEN`; a NUL byte anywhere is
refused. The program is an absolute path or a bare name (found on the fixed
`PATH`); a relative path such as `bin/claude` is refused. `agent-exec` starts it
with `execvpe`, so it is never given to a shell.
`remain-on-exit` is on, so an agent that ended keeps its pane and exit code.

`deploy/verify-boundary.sh` checks the sessions from inside the same sandbox
Holt uses (`systemd-run` with the settings of `holt.service`): a session
started that way can run, the guard hook exits `2` for `gh pr create` and
`git push`, the agent's environment holds no token, GitHub, credential, ntfy or
`NOTIFY_SOCKET` variable, and `/run/credentials/holt.service` cannot be read
from it. It also checks that `/srv/agent/briefings` is `2750 holt:agent`, that
`/srv/holt/tmux` is `700 agent:agent`, that `holt` cannot list the latter, that
`agent` can read but not write the briefings, and that `holt-tmux.service` is
active and runs as `agent`.

The sessions' audit rows (`target` is the session id) are in
[What is recorded](#what-is-recorded).

### Reading changes in a chat

Open **Changes** in a pick or repository project's chat. Its link opens the
reader beside the chat on a wide screen and on its own on a phone. The reader
works with paused and ended chats while their clone is still there. It shows everything
that changed: the working files against the merge base of the pick's named base branch, the
base of the pull request, or the clone's default branch.
**Only what is not committed yet**, in the menu (the three dots), compares them with HEAD. Both include staged and unstaged
changes as a combined result, plus untracked files that Git does not ignore.
**Refresh**, in the menu, reads the current files without closing open diffs. A finished turn also
refreshes the list. Read marks are stored on the browser and reset when the
file's changes differ.

A line above the list counts the files, the added and removed lines and the
files marked as read. Three files or fewer open straight away. **Expand all** and
**Collapse all** in the menu open and close every file, and a patch is only asked for when
its file is in or near sight, two at a time. The arrow buttons, or `j` and `k`
outside a text box, move to the next and previous file. Colours follow comments
and strings across lines. A diff does not show what came before a hunk, so a hunk
that starts inside a block comment or a Python docstring is recognised by
guesswork, and one inside a template or raw string can be coloured wrongly;
**Whole file** is exact. A file or diff over 300,000 characters is shown without
colours.

`GET /api/sessions/:id/changes` requires the owner session and uses
`agentctl changes` as `agent`. Changes shows link targets as text and submodule
references as entries. It compares up to 4,000 changed files and captures up to
512 MiB of changed working data for one comparison. It can display
files up to 256 KiB and patches up to 768 KiB, each with up to 12,000 lines.
An upgrade adding or changing this command needs `deploy/provision.sh` to
install the matching `agentctl` before restarting Holt.

### Editing files beside a chat

On a wide screen a repository chat shows the clone's files and an editor beside
the conversation. On a phone they are the **Code** view, from the bar at the
bottom. `GET /api/sessions/:id/files` lists the files Git does not
ignore, up to 20,000. `GET /api/sessions/:id/file` reads one text file of up to
1 MiB and `PUT /api/sessions/:id/file` replaces it. All three require the owner
session and run `agentctl file-list`, `file-read` and `file-write` as `agent`.
They follow no symlink, reach nothing outside the clone or in `.git`, and create
no new file.

The editor saves shortly after you stop typing and reads the open file again
while the agent works. A save names the version it started from. If the agent
changed the file meanwhile, nothing is written: Holt merges the two when they
touch different lines, and asks which to keep when they touch the same ones.

An upgrade adding or changing these commands needs `deploy/provision.sh` to
install the matching `agentctl` before restarting Holt. Until then the file list
shows an error and the rest of the chat works.

### Clean up

`POST /api/sessions/:id/cleanup` needs a signed-in browser, the same Origin
check as the other session posts, and refuses the agent socket. The Work page
asks for confirmation before it sends it. It refuses, with a plain reason, when:

- the session is still running (unless the body has `"stopFirst": true`);
- another session in the same folder or of the same item is active;
- the clone has uncommitted files (the names are in the reason), is on a
  detached HEAD, or has a local branch with commits that are not on a remote;
- the scout data has not been synced yet, so pull requests cannot be checked;
- the synced data has an open pull request for the item or its branch, or the
  suggestion is `submitting`;
- a GitHub action for the key is still pending.

A safety refusal before cleanup starts leaves an exited session's pane and its
scrollback as they are.

`"force": true` also needs `"confirmKey"` equal to the session's key. That path
writes `cleanup.forced` and goes on past a step that fails (the transcript,
switching the clone, `unpair` and so on), naming each one in the history row and
in the audit row's `warnings`. It does not switch a dirty tree or a detached
HEAD, and it never deletes a branch or the main clone. While another session holds
the folder or the item, it leaves the clone, the briefing and the pairing alone.

What a clean up does, in order: stop the session (when asked, or to end an
exited pane), redact and gzip the transcript to
`sessions.archive_dir/<year>/<id8>.log.gz` (mode `0600`), `git switch` the clone
to its default branch only when the tree is clean (a separate copy is deleted
instead, only when it holds no work that is only there), remove the exported
briefing, revoke the session's hook token when one is registered, dispatch
`unpair` when the item is still paired and has no open pull request, write
`session_history` and delete the raw file. It never runs `git push`,
`git branch -D`, `git clean`, or `rm -r` on the main clone. No session
starts in that folder or on that item while it runs.

`agentctl switch-default` also refuses a clone or a default branch with
submodules, and one where git holds `index.lock` or `HEAD.lock`.

`GET /api/history` lists those rows newest first. `GET /api/history/:id/transcript`
returns the redacted text. The History page shows it as escaped plain text, and
searches the titles, issues and outcomes.

Raw transcripts live in `/srv/holt/transcripts` (mode `0700`, owner `agent`),
not `/home/agent/transcripts`. `holt.service` sets `ProtectHome=yes`, so
`agentctl export-transcript` and `delete-transcript`, which run in that unit,
would not see a file under the agent's home. The tmux server appends the pane
with `pipe-pane` into the same `/srv/holt` folder. `holt` cannot read the raw
files; `agent` cannot read the archive.

## Owner shell

The Work page has an **Owner shell** tab: an ordinary shell of your own login
user in the browser, for the `git` and `gh` commands the agent may not run. It
is off by default. Whoever can open it has everything your login has, including
your GitHub credentials and `sudo` if your user has it.

### Turn it on

```toml
[owner_shell]
enabled = true
unix_user = "<your login>"   # never root, holt or agent
max_session_age_hours = 12   # 1 to 168
```

Then run `sudo HOLT_OWNER=<your login> deploy/provision.sh`, restart Holt
(`sudo systemctl restart holt`) and run `deploy/verify-boundary.sh`.

- `holt-owner-shell.service` runs a tmux server as you, with one session called
  `owner-shell`, on `/srv/holt/owner-tmux/sock`. It is a unit of its own, so
  restarting Holt leaves the shell running, and the shell is not inside Holt's
  sandbox. The socket is not under your home, which `holt.service` cannot see
  (`ProtectHome=yes`). `socket_dir` can only be that folder.
- `holt` reaches it with `sudo -n -u <you> /usr/local/libexec/holt/ownerctl
attach`, the one command `/etc/sudoers.d/holt-ownerctl` allows. `ownerctl`
  takes no other argument, checks the socket folder is yours alone, sets
  `no_new_privs`, and attaches with `tmux -N`, so it never starts a server.
- Leaving the shell (`exit`) ends the tmux server, and systemd starts a fresh
  one. `provision.sh` never restarts the unit: after it changes, restart it
  yourself (`sudo systemctl restart holt-owner-shell`), which ends the shell.
- Your user needs to be the one `provision.sh` set up for the shared clones
  (`HOLT_OWNER`), so git trusts them.

To turn it off, set `enabled = false`, run `provision.sh` again (which removes
the sudo rule and disables the unit) and restart Holt. A shell that is still
running is left alone until `sudo systemctl stop holt-owner-shell`.

### What is checked before it opens

`GET /api/owner-shell` and `GET /ws/owner-shell` take `?sessionId=` or
`?repo=owner/name`. Both need a signed-in browser from your own device and the
same Origin, ignore any token in the query, and refuse the agent socket. They
check, in order:

| Refusal                                                           | Status | `code`           |
| ----------------------------------------------------------------- | ------ | ---------------- |
| `enabled = false`                                                 | 404    | `disabled`       |
| the sign-in is older than `max_session_age_hours`                 | 403    | `stale_sign_in`  |
| no such session or clone                                          | 404    | `not_found`      |
| the [trap audit](#the-git-trap-audit) finds anything in the clone | 403    | `clone_findings` |

With `sessionId`, the folder that session works in is checked, a separate copy
included. With neither a session nor a repository named, every clone is audited. A clone
that cannot be checked counts as one with a finding. The WebSocket repeats the
checks before it opens the shell, and closes with `4403` if the answer changed.

- **Fresh sign-in.** The age is counted from when the browser was paired, not
  from when it was last used. To get a fresh one, run `sudo -u holt holt-admin
pair` and open `/pair`. An open shell is closed when its sign-in passes the
  limit, and when the sign-in is revoked.
- **The audit is a moment's picture.** `agent` can change a clone after it was
  checked, and the shell can go to any folder. Push from the shared clones with
  [`holtgit`](#holtgit), which the banner reminds you of.

The shell is one terminal shared by everyone watching, with the same limits as
an agent's terminal (five viewers, 16 KiB input frames, a 1 MiB backlog for a
slow viewer, pings). Holt keeps its recent output in memory only while somebody
is watching, never writes it anywhere, and puts no terminal byte in a log or in
the [audit log](#what-is-recorded): only `owner_shell.open`,
`owner_shell.close` and `owner_shell.refused`.

## Publish

**Publish** is at the top of a pick's chat, and on the page of a terminal session.
It is also in a chat begun for an [open pull request](#a-pull-request-that-is-open-already).
It shows what a session's clone would send, takes the pull request's title and text, runs the scout's own text checks
on them, and, after you have read the exact commands, pushes the branch to your
fork and opens the pull request. Holt holds no GitHub write token: the push and
the pull request are made by `ownerctl publish`, which runs as you, with your own
`gh` login.

### Turn it on

Name your login user in either section (never `root`, `holt` or `agent`):

```toml
[publish]
unix_user = "<your login>"          # empty: the user of [owner_shell]
max_session_age_hours = 12          # empty: the age of [owner_shell]
oss_scout_dir = "/opt/oss-scout"    # the text checker
ownerctl_path = "/usr/local/libexec/holt/ownerctl"
```

Then:

1. Run `sudo HOLT_OWNER=<your login> deploy/provision.sh`. It installs `gh`,
   clones `oss-scout` to `/opt/oss-scout` (root's, read-only) and enables a weekly
   timer that updates it (both only with `[scout]` set in the config), creates `/srv/holt/owner-gh` (yours, `0700`) and
   installs `/etc/sudoers.d/holt-ownerctl-publish`. None of this needs
   `[owner_shell] enabled = true`, and turning the owner shell off never removes
   the publish rule or the other way round.
2. Log in to GitHub once, as you: `GH_CONFIG_DIR=/srv/holt/owner-gh gh auth
login --insecure-storage`. The login is kept here and not under your home
   because `holt.service` hides `/home` (`ProtectHome=yes`) from everything it
   starts, `sudo` included. Nobody but you can read the folder. Inside
   `holt.service`'s `ProtectSystem=strict` mount namespace the folder is
   read-only (it is not in `ReadWritePaths`), so if a `gh` upgrade has to rewrite
   `hosts.yml` or `config.yml`, run `gh` once as yourself outside the service
   (`GH_CONFIG_DIR=/srv/holt/owner-gh gh auth status`) and it is rewritten there.
3. Restart Holt (`sudo systemctl restart holt`) and run
   `deploy/verify-boundary.sh`.

The weekly update runs the scout's newest `main` as you, the same code you
already trust to choose the work. To pin it, remove the timer
(`sudo systemctl disable --now holt-oss-scout-update.timer`).

### What it does

`GET /api/publish/preview?session=<id>`, `POST /api/publish/check-text` and
`POST /api/publish` need a signed-in browser from your own device and the same
Origin, and refuse the agent socket. Publishing also needs a sign-in younger
than `max_session_age_hours` (`403` otherwise: pair the browser again, as for the
[owner shell](#owner-shell)).

Everything below is about the folder the session works in, so it is the same for a
separate copy as for the main clone.

The preview reads the clone with `agentctl publish-preview`, which runs as
`agent` against a git directory of its own, so no setting of the clone runs a
program. It is blocked, with the reasons listed, when:

- the [trap audit](#the-git-trap-audit) finds anything in the clone,
- HEAD is detached, or on the default branch,
- the tree has uncommitted or untracked changes,
- there is no `origin/<base>`, no commit beyond it, or nothing left to push,
- the diff is empty, or no owner user is configured.

The text depends on the session's mode. A `draft` session starts from the
scout's `pr.json` (title, body, base and `disclosure`). For `pair` and `own`
sessions the fields are empty: the briefing's `pr_facts` are shown beside them,
and you must tick "I wrote this text myself", because the post is yours to
write. A `disclosure` sentence from `pr.json` must stay in the text; the
briefing's `ai_disclosure` is the project's policy and is only shown.

The text is checked as you type and again when you publish, by
`python3 -I /opt/oss-scout check-text`, so the markers it refuses (trailers
that name a co-author, tool signatures, an emoji) are the scout's own list,
which `ownerctl` reads from it with `check-text --list-markers`. Each commit
message is checked against the same list.

`ownerctl publish` takes the request as JSON on standard input and checks it a
third time, as you, before anything is sent: the text checker's folders are
root's and closed to writes (`/opt/oss-scout` and `scout/` inside it, not
symlinks), the clone is inside `/srv/agent/oss-contrib` and not a symlink, the
trap audit, the branch, a clean tree, the reviewed `head` (a branch that moved
since the preview is refused), the commit messages and who wrote them, and the
text. The clone's `.git` is only read, as bytes, through folders `ownerctl`
holds open without following a symlink; nothing is written in the clone while it
holds your credentials. It then:

1. asks GitHub who you are, and whether `origin/<base>` really is part of the
   project (`agent` can move that ref, to hide commits from the checks),
2. asks GitHub for the project's real default branch and refuses to publish a
   branch of that name (`agent` can write the clone's `origin/HEAD`, so it is not
   believed). When you own the project itself, it also refuses a branch that
   exists there already unless it is exactly the commit you reviewed (a retry),
3. finds your fork, or makes one with `gh repo fork`, and waits for it,
4. pushes the reviewed commit with `holtgit push fork <branch>`, never with
   `--force`. It does this through a private git directory it builds in a
   temporary folder (fixed settings, the `fork` remote, the clone's objects
   linked through a held-open folder, a copy of the index), so git never reads
   the clone's own settings or refs while it holds your credentials,
5. opens the pull request with `gh pr create --repo <repo> --head <you>:<branch>
--base <base> --title <title> --body-file <file>`.

Only when the pull request is open does Holt run `agentctl publish-record`, as
`agent` and not as you, to add the `fork` remote (`origin` is never touched),
`refs/remotes/fork/<branch>` and the upstream to the clone, so a failed pull
request can be tried again and the clone then counts as pushed. If that last
step fails the pull request is still open; Holt logs a warning and the clone
simply still counts the commits as unpushed.

If you own the project itself, no fork is made and the branch goes to it.

### A pull request that is open already

When the session's branch has an open pull request on
[Scout's list](#pull-requests-you-sent), Publish adds the new commits to it
instead. It then asks for no title, text or tick, because nothing is written in
your name, and shows no "I wrote this text myself". A chat that was begun from the
page of a pull request can publish to that one only, and must be on its branch.

The checks of the clone and of the commit messages are the same. `ownerctl` gets
the number of the pull request and asks GitHub itself, with your login: it must be
open, opened by you, from this branch of your fork, and into this base. It then
pushes without `--force` and opens nothing. A pull request from your fork's default
branch cannot be pushed to, and neither can one with a commit whose message names a
co-author, also when that commit is there already.

This needs the `ownerctl` of the same version. **Run `sudo deploy/provision.sh`
before you restart Holt after an update.** An older one refuses such a push and
sends nothing.

### What is recorded

`publish.start` is written before anything is sent (without the row nothing is),
then `publish.push` and `publish.pr`, `ok` or `error`. Their `detail` keys are
`key`, `session_id`, `branch`, `base`, `title_length`, `title_sha256`,
`body_length`, `body_sha256` and `attested`, and `pr_url` on `publish.pr`. A push
to an open pull request has its number in `pull` and no `publish.pr` row. The
title and the text are never stored: only their lengths and SHA-256. See
[What is recorded](#what-is-recorded).

## Agent events and notifications

A session's agent tells Holt when it needs you, and Holt tells your phone. The
agent never reaches the web app for this: it has its own socket, its own token
and one route.

### The agent socket

`listen.agent_socket` (`/run/holt/agent.sock`) is a second listener, `0660`
`holt:agent`. It serves `POST /internal/agent-event` and `POST /internal/permission-request`
(see [Terminal sessions](#terminal-sessions)) and nothing else: every other
path and method (`/api/status`, `/api/sessions`, `/healthz`, the pages, the
static files, the sign-in routes) answers `404` and has no route behind it. It
has no tailnet identity check and no cookie. Every request on it is marked as
having come in on the agent socket, so a route that is for the owner alone
(`POST /api/sessions`, `POST /api/sessions/:id/stop`) would refuse it with
`403` even if one were mounted there.

`/run/holt` is `0711` (`RuntimeDirectoryMode=0711` in the unit), so `agent` can
traverse it to reach `agent.sock` without being able to list its contents or
create, rename or remove anything in it. `web.sock` and the lock files are `0600
holt`: `sudo -u agent ls /run/holt` fails, and
`sudo -u agent curl --unix-socket /run/holt/web.sock http://localhost/healthz`
fails with `curl: (7)`. The socket belongs to group `agent`, and only a member of
a group may give a file to it, so `holt.service` has `SupplementaryGroups=agent`
(see [systemd hardening](#systemd-hardening)). In production the server refuses to
start (exit `78`, before the lock or the database) when the group `agent` does
not exist.

### The session token

When a session's agent starts, Holt makes a token for it: `hst_` and 64 hex
digits (32 random bytes), stored only as its SHA-256 in `session_tokens`
(`session_id`, `token_hash`, `created_at`, `revoked_at`). The agent gets it as
`HOLT_SESSION_TOKEN` with the other variables of `agentctl start`: through the
`0600` file that `agent-exec` reads and deletes, never as an argument, so `ps` and
`/proc/<pid>/cmdline` do not show it. It is registered with the redactor when it
is made (and any `hst_` text is redacted by its shape), so it appears in no log
line, audit row or error text.

The token is good for events of its own session and for nothing else. It is
revoked (`revoked_at`) when the session ends, however it ends (stopped, exited,
lost, timed out, or the agent could not be started); `SessionTokens.revoke(id)`
(`server/src/events/tokens.ts`) is the one call that does it. The hash is looked up and
compared in constant time.

| Request                                                                              | Answer               |
| ------------------------------------------------------------------------------------ | -------------------- |
| no `Authorization: Bearer`, a wrong, malformed or revoked token                      | `401`                |
| per-session rate limit exceeded (10 req/s, burst 20)                                 | `429`                |
| a valid token, naming another session                                                | `403`                |
| body not JSON (`Content-Type`)                                                       | `415`                |
| body over 4 KiB                                                                      | `413`                |
| unknown `event`, an extra field, a bad `session_id`, a `message` over 200 characters | `400`                |
| the session is no longer active                                                      | `409`                |
| accepted                                                                             | `200`, `{"ok":true}` |

The token is checked first (and rate-limited per session), so a refused caller
learns nothing about the body, and a refused request changes nothing.
Connection, request and keep-alive timeouts on the agent socket are 5 seconds,
with at most 32 concurrent connections.

### The hook

`/usr/local/libexec/holt/holt-hook` (`root:root`, `0755`, installed by
`provision.sh`) is named in `/etc/claude-code/managed-settings.d/50-holt-guard.json`,
next to the guard, so the agent cannot change it:

| Claude Code event                 | Command                       |
| --------------------------------- | ----------------------------- |
| `Notification`                    | `holt-hook Notification`      |
| `PermissionRequest`               | `holt-hook PermissionRequest` |
| `Stop`                            | `holt-hook Stop`              |
| `UserPromptSubmit`, `PostToolUse` | `holt-hook Activity`          |

Note on `PostToolUse`: Claude Code spawns `holt-hook Activity` as a fresh
Python process after every tool call (for the owner's own Claude Code sessions
as well, though it exits `0` immediately before reading stdin when
`HOLT_SESSION_TOKEN` is unset). Requests from an agent session are rate-limited
on `agent.sock` (10 req/s, burst 20), and repeated `Activity` calls while the
session is already `running` write no `agent_events` or `hook.event` audit rows.

It reads the event's JSON on standard input, and sends `{"event", "session_id",
"message"}` to `http://localhost/internal/agent-event` over `/run/holt/agent.sock`,
with `Authorization: Bearer $HOLT_SESSION_TOKEN`. `session_id` is
`$HOLT_SESSION_ID` (Holt's id, not Claude's), and of the event only the
`message`, cut to 200 characters, is passed on: not the tool input, the
transcript path or anything the agent read. The script is Python in isolated
mode and starts no program, so the token has no command line to appear in, and it
prints nothing.

A hook must never hold the agent up. Without `HOLT_SESSION_TOKEN` and
`HOLT_SESSION_ID` (the owner's own Claude Code on this box, for one) it exits `0` at once and
sends nothing. Holt stopped, the socket missing, a refusal, a slow answer or an
error in the script itself: still `0`. The whole run is cut off after 3 seconds
(the hook's `timeout` in the settings is 5), and the hooks have no
`onFailure: block`.

### What an event does

| Event               | State     | Tells your phone (when no viewer is attached)                                 |
| ------------------- | --------- | ----------------------------------------------------------------------------- |
| `Notification`      | `waiting` | `Session waiting for you (o/r#7)`                                             |
| `Stop`              | `waiting` | `Session waiting for you (o/r#7)`                                             |
| `PermissionRequest` | `waiting` | nothing from the event; the request itself says `Approval needed` (see below) |
| `Activity`          | `running` | nothing                                                                       |

Only a session that is `starting`, `running` or `waiting` moves. `Stop` maps to
`waiting` and sends `Session waiting for you` rather than ending the session or
sending `Session finished`: Claude Code runs `Stop` after every turn while the
process sits at its prompt, so `exited` would end a `pair` session the owner is
still typing in. An agent that really exits is found by the tmux poll
(`agentctl status`, every `poll_interval_ms`), which alone moves a session to
`exited`, releases its project, and sends `Session finished` (when no viewer is
attached). Neither hook notifications nor `Session finished` are sent while a
viewer is attached in the browser. The last 200 events of each session are kept
in `agent_events` (`event`, `message`, `received_at`; older rows are deleted as
new ones come), and every event but a quiet `Activity` writes a `hook.event` audit
row with the event name and the session id (never the message), throttled when
the session state did not change to at most once every 10 seconds per
`(sessionId, event)`.

### Phone notifications

`server/src/notify/ntfy.ts` posts to `<ntfy.base_url>/<ntfy.topic>` with the
`ntfy-token` as `Authorization: Bearer`, the headers `Title`, `Priority`,
`Tags`, and `Click: <public_origin>/work/<session id>`, so a tap opens the
session. The texts are fixed, and none carries the item's title, summary or
briefing, or anything the agent wrote:

| Kind        | Text                                       |
| ----------- | ------------------------------------------ |
| waiting     | `Session waiting for you (<owner/repo#n>)` |
| finished    | `Session finished`                         |
| send failed | `Send failed`                              |
| unattended  | how long, and how far: see below           |
| paused      | why the work paused: see below             |
| disk        | `Disk almost full`                         |

The two about [unattended work](#unattended-work) carry numbers and fixed words only,
with the project's name as in the others. `Send failed` and
`Disk almost full` are for the features that send them (#19, #28).

At most one message per session and kind every 60 seconds, and 30 routine
session notifications (`waiting`, `finished`) in any hour: the 31st is dropped,
counted and logged at `warn` with the number dropped so far. Critical alerts
(`unattended`, `paused`, `disk_full`, `send_failed`) are exempt from the 30/hour
routine cap so active session pushes cannot starve them. A message that cannot
be sent (ntfy down, slow, or refusing) is logged, redacted, and never holds up
an event: the request is answered first. With no `ntfy.topic` nothing is sent.
Check the whole path by hand with
`sudo -u holt holt-admin credentials check --send-test` (see
[Check the scopes](#check-the-scopes)).

On the phone, install the ntfy app and subscribe over Tailscale as described in
[deploy/README.md](../deploy/README.md#phone-notifications-ntfy). Android needs two
settings for messages to arrive at once: keep Tailscale connected (turn on
"Always-on VPN" and do not let the system stop it), and set the battery use of both
the ntfy and Tailscale apps to **Unrestricted** (Settings, Apps, Battery). ntfy's
instant delivery needs a connection it keeps open itself, since there is no Google
service in the path of a self-hosted server; with battery restrictions on, Android
puts the connection to sleep, and a "waiting for you" message can arrive minutes
late, or when you next wake the phone. Instant delivery also stops while the phone
is offline or Tailscale is off.

### Subscription limit alerts

Set a phone alert threshold on **Usage → Limits → Phone alerts**. Each
provider and window defaults to 80% and can have a second threshold. Holt tries
once per threshold and reset, recording the attempt in SQLite so restarts do not
repeat it. Readings more than 30 minutes old, windows already reset, and manual
readings with an inferred reset do not generate a push. Limit alerts have their
own budget of 30 attempts per hour. ntfy failures are logged while collection
continues. The push shows the provider, window, used percentage and UTC reset
time. A tap opens `/usage/limits`.

### Check

`deploy/verify-boundary.sh` checks that `/run/holt` is `0711 holt:holt` and
`agent` cannot list it or create anything in it, that `agent.sock` is `0660
holt:agent` and `web.sock` is `0600 holt:holt`, that the agent socket answers `404` for `/api/status`, `/api/sessions`, `/healthz`
and `/` and `401` for an event with no token, that `holt-hook` is `0755 root:root`
and not writable by `agent`, that the managed settings name it for `Notification`,
`PermissionRequest` and `Stop`, and that it exits `0` with no token and with a token
that Holt refuses. `web.sock` stays closed to `agent`: the check that `curl` exits `7` is
in the sign-in checks.

## Run again

The dashboard's "Run again" button starts one more nightly scan, which also
starts the Claude routine and so uses the owner's Claude quota. It asks for
confirmation first. The daily cap and the cooldown are enforced by the `gate` job
of `nightly.yml` in `oss-scout`, set in its `targets.toml`. Holt only shows them
and cannot get past them.

### `POST /api/run-again`

Behind sign-in and the Origin check, with `Content-Type: application/json`. It
takes no body (an empty one or `{}`) and is not one of the `act.yml` actions.
Holt asks GitHub for `POST /repos/<tool_repo>/actions/workflows/nightly.yml/dispatches`
with exactly `{"ref":"main"}`, no inputs, using the `github-dispatch` token.

| Status | `error`                                             | Meaning                                               |
| ------ | --------------------------------------------------- | ----------------------------------------------------- |
| `200`  |                                                     | GitHub accepted it: `{"ok":true,"dispatch":{...}}`    |
| `400`  | `bad JSON`, `run again takes no body`               | nothing was sent                                      |
| `409`  | `a nightly run is already in progress`              | a dispatch of Holt's is not finished; nothing is sent |
| `413`  | `request too large`                                 | over 1 KiB                                            |
| `415`  | `unsupported_media_type`                            | not sent as JSON                                      |
| `502`  | `GitHub refused the request (<status>)`, below 500  | the dispatch is `failed` and can be retried           |
| `502`  | `GitHub refused the request (<status>)`, 500 or up  | it may have started: it stays `dispatched`            |
| `502`  | `GitHub did not confirm the request; check GitHub`  | it may have started: it stays `dispatched`            |
| `503`  | no `github-dispatch` credential, or no audit record | nothing was sent                                      |

Each dispatch is a row of `nightly_dispatches`, written before GitHub is asked,
with the statuses of [Pending actions](#pending-actions) and at most one
unfinished. Its run is the oldest `nightly.yml` run with the event
`workflow_dispatch` that started no earlier than 5 seconds before the dispatch
(and not before the second in which an earlier dispatch without a run timed
out). The title says nothing, so a manual run started elsewhere at the same
moment can be taken for Holt's. After a successful run Holt syncs the scout data
before it ends the dispatch. A dispatch with no run times out after 30 minutes.
One whose run was seen times out 2 hours after GitHub last showed that run queued
or running (or after the dispatch, if it never did), so a run still queued behind
the scheduled scan or still going keeps its lock. A poll that fails shows
nothing. While it is syncing it never times out. Timeouts are applied once a
minute, after each runs poll and before a new dispatch.

`GET /api/runs` has `nightly_dispatch`: the unfinished dispatch, or the last one
finished within 24 hours, or `null`.

### What the dashboard checks

The button is disabled, with the reason, while any `nightly.yml` run is queued
or running or Holt's dispatch is unfinished; when the runs with the event
`workflow_dispatch` created since Pacific midnight reach the cap (scheduled runs
and runs the gate refused do not count); and within the cooldown of the last
routine start. The cap and cooldown come from `run_again` in the scout data, 1
and 60 minutes without it. This is a convenience computed from the 10 newest
runs.

The last routine start is the newest of the scan record and, for each run, the
end of its successful `Start the Claude routine` step. Holt reads that step only
for runs that finished without success. For a run that succeeded or is still
going, and for one whose jobs could not be read, it takes the run's last update.

When the newest manual run failed because its `gate` job refused it, Holt reads
that job's `Run again refused` annotation and the header shows
`Refused: <reason>`, for 24 hours after the run was created or while Holt's
latest dispatch is that run. A reason read only after the dispatch ended is added
to it. The jobs and annotations are read with the `github-dispatch` token, once
for each attempt of a run. A failed read does not fail the runs poll and is tried
again at the next one. Annotations of a public repository need no further
permission.

## Check

`holt-admin check` runs as the `holt` user and prints one line per check:

```text
PASS config: /etc/holt/config.toml is valid
PASS data_dir: /var/lib/holt is writable
PASS database: holt.db opens, schema version 14, mode 600
PASS scout: picks come from you/oss-scout-data
PASS web_socket: a socket can be created in /run/holt
PASS agent_socket: a socket can be created in /run/holt
```

The `scout` line is `SKIP` on a Holt without Scout. It is `WARN` when only some of
the `[scout]` names are set, or when the server has Scout data but the config does
not say where it comes from (see [Scout data](#scout-data)). A `WARN` does not
fail the check.

The database check also applies pending migrations and runs
`PRAGMA quick_check`. `check` writes no audit row of its own, so it stays a
diagnostic you can run at any time, also from a monitor. When it applies
migrations, it records that schema change as an `admin.migrate` row with
`command: "check"`. The socket checks create a short-lived socket next to the
real one and remove it, so they are safe while the service is running. `check`
inspects the metadata of an existing web socket lock file and reports the
same type, owner, link count and size failures as startup. A missing or held
lock is fine. The check leaves the lock file and the real sockets untouched
and reserves their names when choosing probe paths.

The probe is built from the directory exactly as the config spells it, with no
`..` or `//` collapsed, so it lands in the directory the server will bind in
even when a `..` follows a symlink. Its name is sized to the room the platform's
socket path limit leaves in that directory (107 bytes on Linux, 103 on macOS and
the BSDs), so every socket path the server can bind also passes `check`. It is `.hc-` and 8 random characters when there is room, `.` and as
many random characters as fit when there is less, and a single random character
(`0-9`, `a-z`) when the directory leaves only 1 byte. A name that is already
taken is skipped and another is tried, up to 8 times. The probe file is
removed when Node closes the probe socket. `check` does not remove it by name
afterwards, so it can never delete the probe of another `check` that picked the
same name in the meantime. A socket path that exists
but is not a socket (a file, or a dangling symlink) is a `FAIL`, because the
server would refuse it too.

A socket directory that does not exist is a `FAIL`, with one exception: if it
is `/run/holt` (the default), a manual `check` prints `SKIP` for that socket,
because systemd creates the directory when the service starts and it is missing
before the first start. A `SKIP` means the socket was not tested. Run `check`
again once the service is running (`/run/holt` exists then) for the full socket
check. A missing or unreadable custom directory is always a `FAIL`.

`check`, `migrate` and `audit verify` refuse to run as root, or as any user
other than the owner of `data_dir`, and exit `1` before creating anything. Otherwise they would
create `holt.db`, `holt.db-wal` and `holt.db-shm` owned by the wrong user, and
the service could not open them. Use `sudo -u holt holt-admin check`. A
`data_dir` that is not a directory, such as a regular file, is reported as
`<path> is not a directory` by both commands, whoever owns it. `check` judges
the owner of an existing `web.sock.lock` against the same user.

| Exit code | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| `0`       | every check passed or was skipped                                        |
| `1`       | a check printed `FAIL`, or the command ran as the wrong user             |
| `64`      | bad command line                                                         |
| `78`      | the config file is missing or invalid (one line per problem on `stderr`) |

### Preflight at start

The unit has no `ExecStartPre=`. systemd applies `RestartPreventExitStatus=` to
the main process only, so a config error found by an `ExecStartPre=` would be
retried by `Restart=on-failure` every 2 seconds. The server runs its own
preflight instead, in this order, and stops at the first problem:

1. The config file is read and validated (exit `78` on any problem).
2. The two sockets and their `.lock` files are distinct files, judged by the
   filesystem (exit `78`).
3. The credential files are read from `$CREDENTIALS_DIRECTORY`, the two GitHub
   ones only when Scout is connected (exit `78` when the directory is missing or
   unusable, or when one of those files is missing or empty). The message names the file and never the value. This happens before
   the lock and the database, so a missing token creates neither.
4. The server resolves `data_dir` with the filesystem and checks it can read,
   write and enter that directory. The CLI uses the same resolved path for its
   ownership check, preflight and database.
5. The start-up lock is taken. The socket directory must exist and be usable
   for that.
6. `holt.db` is prepared, opened and migrated. Before SQLite opens the database,
   Holt tightens `holt.db` and any existing `-wal`, `-shm`, and `-journal` files
   to mode `0600`. A symlink at a sidecar path causes an error naming that path.
   `holt-admin check` and `holt-admin migrate` use the same preparation.
7. The server binds the web socket, then the agent socket (`0660`, group
   `agent`; in production the group must exist, or the start exits `78`
   before anything is created, and `holt` must belong to it, which the unit's
   `SupplementaryGroups=agent` does), and any enabled development TCP
   listener.
8. The server sends readiness through `/usr/bin/systemd-notify`. With
   `Type=notify` and `NotifyAccess=all`, a successful `systemctl start holt`
   means the listeners are ready. `NotifyAccess=all` also lets any process in
   the service cgroup send notifications; the agent sessions run in
   `holt-tmux.service`, not in this unit. The helper has a five-second timeout.
   If it fails, the server logs a warning. systemd allows 90 seconds from launch
   for migrations, listener setup and readiness before it fails the start.

Config problems (steps 1 and 2) and credential problems (step 3) exit with
`78` before anything is created, and
the unit does not restart the process (`RestartPreventExitStatus=78 243`). The
server waits up to three seconds for the problem lines to reach `stderr`, then
exits `78` even if the reader has gone or stopped reading, and also when a
`SIGTERM` arrives meanwhile. Lines that did not fit in that time are lost. Other
failures, such as an unwritable `data_dir` or a second instance, exit `1`. They
are restarted by `Restart=on-failure`. The unit allows five starts in 60 seconds.
Manual `systemctl start holt` and `systemctl restart holt` also count toward
`StartLimitBurst`, and `sudo systemctl reset-failed holt` clears the counter.

systemd itself stops the unit with status `243/CREDENTIALS` when it cannot load
a `LoadCredential=` file (for example `/etc/holt/credentials/github-read` is
missing or unreadable). That happens before Holt runs, so it never reaches the
`78` path; `RestartPreventExitStatus=78 243` keeps the unit stopped for both.
Fix the file, then `sudo systemctl reset-failed holt && sudo systemctl start holt`.

### Verify readiness with a user service

Run this Bash block from the repository root with a systemd user session.
Each probe makes one request immediately after the start job returns. The
`Type=exec` control measures how often that request beats the socket bind.

```bash
pnpm -r build
(
  set -eu
  tmp=$(mktemp -d /tmp/holt-ready.XXXXXXXX)
  prefix=holt-ready-${tmp##*.}
  unit=$prefix-bad.service
  cleanup() {
    systemctl --user stop "$unit" 2>/dev/null || true
    systemctl --user reset-failed "$unit" 2>/dev/null || true
    rm -rf "$tmp"
  }
  trap cleanup EXIT
  sed -e "s|/var/lib/holt|$tmp|g" -e "s|/run/holt|$tmp|g" \
    server/config.example.toml > "$tmp/config.toml"
  mkdir -p "$tmp/credentials"
  printf '%s\n' dev-github-read > "$tmp/credentials/github-read"
  printf '%s\n' dev-github-dispatch > "$tmp/credentials/github-dispatch"
  printf '%s\n' dev-ntfy-token > "$tmp/credentials/ntfy-token"
  start() {
    systemd-run --user --quiet --unit="$unit" -p "Type=$1" -p NotifyAccess=all \
      -p TimeoutStartSec=90 -p Restart=on-failure -p RestartSec=2 \
      -p RestartPreventExitStatus=78 -E NODE_ENV=production \
      -E "HOLT_CONFIG=$tmp/config.toml" -E "CREDENTIALS_DIRECTORY=$tmp/credentials" \
      "$(command -v node)" "$PWD/server/dist/index.js"
  }
  for mode in notify exec; do
    ready=0
    for i in {1..10}; do
      unit=$prefix-$mode-$i.service
      start "$mode"
      if body=$(curl -fs --max-time 2 --unix-socket "$tmp/web.sock" http://localhost/healthz); then
        test "$body" = '{"ok":true}'
        ready=$((ready + 1))
      else
        rc=$?
        test "$mode" = exec && test "$rc" -eq 7 || exit 1
      fi
      systemctl --user stop "$unit"
    done
    echo "$mode: $ready/10 immediately healthy"
  done
  unit=$prefix-bad.service
  echo 'log_level = "loud"' > "$tmp/config.toml"
  if start notify; then exit 1; fi
  sleep 3  # longer than RestartSec
  systemctl --user show "$unit" -p ExecMainStatus -p NRestarts
  test "$(systemctl --user show "$unit" --value -p ExecMainStatus)" = 78
  test "$(systemctl --user show "$unit" --value -p NRestarts)" = 0
)
```

The user manager on systemd 259 reported the following results.

```text
notify: 10/10 immediately healthy
exec: 0/10 immediately healthy
NRestarts=0
ExecMainStatus=78
```

## Sign-in

Holt checks protected tailnet requests three ways: the peer must be the login in
`owner.tailscale_login` (asked of the local `tailscaled`), the browser must
hold the `__Host-holt_session` cookie, and every request that is not `GET`
(`HEAD` included) and every WebSocket upgrade must carry an `Origin` equal to
`public_origin`. Responses carry a strict Content-Security-Policy and the other
security headers.

The pairing page and phone installers can fetch the four Holt icon PNGs
without a session cookie. Holt still checks device identity. The exception
covers only `/apple-touch-icon.png`, `/icons/holt-192.png`, `/icons/holt-512.png`
and `/icons/holt-512-maskable.png`. The manifest and other app files require a session.

Pair a browser:

```bash
sudo -u holt holt-admin pair      # prints a one-time code, valid 5 minutes
```

Open `<public_origin>/pair` on the device and enter the code. Five wrong codes
within a minute lock pairing for 10 minutes. Only hashes of codes and cookies
are stored. A session ends after 30 idle days or 90 days in all.

```bash
sudo -u holt holt-admin sessions      # id, device, scope, created, last seen
sudo -u holt holt-admin revoke <id>   # sign one browser out now
sudo -u holt holt-admin revoke --all  # sign every browser out
```

Every session has a scope. Browsers get `full`. A laptop that uploads its
usage counts (#36) is paired with a `usage:push` code:

```bash
sudo -u holt holt-admin pair --scope usage:push --label laptop
```

The label chosen here, not one the device sends, names the session and becomes
the `source` of its usage rows. A `usage:push` session is accepted on
`POST /api/usage/ingest` only. The scope check is part of the request rules
(`server/src/auth/rules.ts`): a route accepts `full` sessions only unless its
`config.scopes` lists more, so every other route, WebSocket and unknown path
answers `403` to it, including routes added later. The refusal is recorded as
`request.refused` with `check: "scope"`. The laptop side, its files and its
schedule are in [usage-import.md](usage-import.md).

### Who counts as the owner

`tailscale serve` forwards each request on the tailnet to the Unix socket and
puts the address of the sending node in `X-Forwarded-For`. Holt trusts that
header only because nothing but `tailscaled` can open the socket (mode `0600`,
owned by `holt`), and asks `tailscaled` who owns that address. A request is
refused (`403`, recorded as `request.refused`) when:

- the header is missing, or is not exactly one IP address (IPv4-mapped IPv6
  spellings such as `::ffff:100.64.0.1` count as the IPv4 address);
- the address is this box's own tailnet address (a local process calling the
  box's own tailnet name would otherwise arrive as the owner);
- `tailscaled` does not know the address, the node is tagged or has no user,
  or the user is not `owner.tailscale_login`;
- the node is a **subnet router or exit node** (it announces routes of its own,
  `PrimaryRoutes` in the answer of `tailscaled`, or, for a backup router or
  exit node, `AllowedIPs` beyond its own `Addresses`), because it can forward the
  traffic of other hosts on its LAN under its own tailnet address, and those
  hosts are not the owner's devices;
- `tailscaled` does not answer in time, answers an error, or answers something
  unexpected (a node without a `StableID`, malformed `Tags`, a response that is
  cut short).

**Tag every subnet router and exit node on the tailnet** (for example
`tag:router`), so that they belong to no person and are never taken for the
owner. Holt refuses the owner's own routers either way, so a laptop that is
also a subnet router cannot open Holt: use a different device, or stop
advertising routes from it.

Holt needs a Tailscale whose
`tailscale serve` accepts `unix:` targets (`tailscale serve --help` mentions
`unix:`); if yours does not, upgrade Tailscale. A local process can send any
`X-Forwarded-For` it likes over TCP. For development, `listen.dev_tcp` strips
that header and only `/healthz` succeeds. Production refuses that setting.
The optional local browser uses its own listener and a kernel UID check.

### Use a browser on this computer

Local access is off by default. The usual tailnet address still refuses the
mini PC itself. From the box, a browser opening that address sees a short
explanation and a link to the local address when it is enabled.

1. Install a Holt release that includes the local browser listener. In
   `sudoedit /etc/holt/config.toml`, add:

   ```toml
   [local_browser]
   enabled = true
   ```

   Holt uses `[publish].unix_user` if set, otherwise `[owner_shell].unix_user`.
   Set one of those to the Linux login you use for your desktop browser if
   neither is set. If both are set, they must name the same login. That
   login needs a UID of 1000 or more, and not the UID of `agent`, `holt` or
   `nobody`. The owner shell can stay off.

2. Run provisioning from the matching release checkout, then the preflight:

   ```bash
   sudo deploy/provision.sh
   sudo -u holt holt-admin check
   ```

   Provisioning adds these two lines to `/etc/hosts`, once, and takes them
   out again when access is turned off. It stops with a message instead if
   `/etc/hosts` already gives `holt.internal` another address: remove that
   line and run it again.

   ```text
   127.0.0.1 holt.internal # added by Holt's provision.sh
   ::1 holt.internal # added by Holt's provision.sh
   ```

   It also makes the local certificate in `/etc/holt/local-browser` and
   enables `holt-local.socket`. systemd cannot start that socket while Holt
   runs, and provisioning never stops Holt, so the first time it prints the
   one command to run. That restart leaves agent sessions running:

   ```bash
   sudo systemctl stop holt && sudo systemctl start holt-local.socket holt
   ```

3. Copy the public certificate to a file your browser can open:

   ```bash
   sudo install -m 0644 -o "$(id -un)" -g "$(id -gn)" \
     /etc/holt/local-browser/ca.crt "$HOME/holt-local-ca.crt"
   ```

   **Firefox on Ubuntu** (the snap that Ubuntu installs, and the `.deb` from
   Mozilla, are the same here):

   1. Open **Settings**, then **Privacy & Security**.
   2. Scroll to **Security → Certificates** and click **View Certificates…**.
   3. Open the **Authorities** tab and click **Import…**.
   4. Choose `holt-local-ca.crt` in your home folder. The snap can read
      files in your home folder but not in hidden folders or `/etc`, which is
      why the command above copies it there.
   5. Tick **Trust this CA to identify websites** and click **OK**.

   If **DNS over HTTPS** is set to **Max Protection** (Settings → Privacy &
   Security), add `holt.internal` under **Manage Exceptions** so that Firefox
   uses `/etc/hosts` for it.

   **Chromium or Chrome:** open `chrome://certificate-manager`, choose
   **Local certificates → Custom → Installed by you**, and import the file
   under **Trusted certificates**.

   The authority can only vouch for `holt.internal`, and its signing key was
   deleted when it was made. Open `https://holt.internal:844/healthz` as your
   desktop login: it should show `{"ok":true}` with no certificate warning.

4. Run `sudo -u holt holt-admin pair` and enter the new code at
   `https://holt.internal:844/pair`. The local browser needs its own pairing.
   Use the exact address, including HTTPS and port 844. The browser must
   connect directly from the owner login, so bypass any browser proxy for
   `holt.internal`.

Run `deploy/verify-boundary.sh` after setup. It checks that systemd holds the
port, that Holt listens only on these two loopback addresses, and that
`agent` cannot establish TLS on either address. `sudo systemctl restart holt`
leaves `holt-local.socket` listening. While the socket listens, any
connection to port 844 starts a stopped Holt, so stop both
(`sudo systemctl stop holt-local.socket holt`) when Holt must stay down.
The local certificate and authority are kept across provisioning runs. To
replace them at expiry, stop Holt and its local socket, move the root-owned
`/etc/holt/local-browser` directory aside, run provisioning again and import
the new authority.

To turn access off, set `enabled = false` and run `sudo deploy/provision.sh`.
It stops and disables `holt-local.socket`, takes its two lines out of
`/etc/hosts` and tells you to run `sudo systemctl restart holt`, which closes
the port Holt still holds. Revoke the local browser's session with
`holt-admin revoke` if you want it to pair again on re-enable. Pairing and
notification links for other devices still use `public_origin`.

A browser that was signed out loses its open WebSockets within a second of
`holt-admin revoke`. When the server cannot read the sessions table, it closes
every WebSocket (and logs it) instead of leaving any open.

### Response headers

Every response, errors and refusals included, carries
`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Resource-Policy: same-origin`, and the baseline
`Content-Security-Policy` (`default-src 'none'`, scripts only from `'self'`,
no framing, no plugins). No route can drop or replace the baseline. A route may
add a stricter policy of its own (`/audit` allows no script and only its own
style, by hash): both headers are sent, and the browser enforces both. Anything
under `/api/` also has `Cache-Control: no-store`, except for public GitHub images
that Holt has checked. The browser can keep those for a day.

### On-box test checklist

1. `sudo tailscale serve status` shows HTTPS on 443 proxying `/` to `unix:/run/holt/web.sock`, and no Funnel.
2. `deploy/verify-boundary.sh` passes (run it now, with Holt started and Serve set up).
3. From the phone on the tailnet, open `<public_origin>/pair`: the page loads, and a wrong code is refused. (`/` answers `401` until the web app shell lands in #10; it does not redirect.)
4. `holt-admin pair`, redeem the code on `/pair`, and the browser lands on `/audit`. Reusing the code fails.
5. `holt-admin sessions` lists the device. `holt-admin revoke <id>`, then reload: `401`.
6. From another tailnet device (or another login), requests are refused.
7. `curl -X POST -H 'Origin: https://evil.example' ...` is refused.
8. `sudo -u holt holt-admin audit verify` is `ok`, and `/audit` shows the `pair.*` rows.

## Backups

`holt-admin backup` copies `holt.db` into `<data_dir>/backups/holt-<UTC
time>.db` with SQLite's online backup, so the server may keep running. The copy
is written to a hidden name, checked with `quick_check`, made self-contained (no
`-wal` file next to it) and only then given its name, so a backup cut off by a
full disk or a kill is never taken for a good one. Each is `0600` in a `0700`
folder, both `holt`'s, and the newest 7 are kept. It prints the new file's path
and writes no audit row. `holt-backup.timer` (installed by `deploy/install.sh`)
runs it daily, as `holt`, with no network and only `/var/lib/holt` writable.

`holt-admin restore <file>` replaces `holt.db` with a backup. It takes the
server's start-up lock first, so it refuses while Holt runs and Holt cannot
start meanwhile. It checks the file, backs up the database it replaces, removes
that database's `-wal` and `-shm` files (SQLite would replay them into the
restored one), puts the copy in place and records `admin.restore`. Neither
command migrates. Credentials are never in the database, so no backup holds one;
`deploy/verify-boundary.sh` checks every backup for the values of the credential
files and for token-shaped text. See [upgrade.md](upgrade.md#back-up-and-restore).

## Stop

```bash
sudo systemctl stop holt
```

On SIGTERM or SIGINT the server stops accepting connections, waits up to 9
seconds for open requests, closes what is left, closes the database and exits
with `0`. Closing the listeners and waiting for the final audit write share
the last second of the 10-second shutdown budget. The unit allows 15 seconds
(`TimeoutStopSec=15`). Afterwards the database should be intact:

```bash
sudo -u holt sqlite3 /var/lib/holt/holt.db 'pragma integrity_check'   # ok
```

## Audit log

The audit log is the record of decisions: who did what, when, and how it
ended. It is the `audit` table in `holt.db`. Debug output stays in the journald
log. Read it at `https://holt.<tailnet>.ts.net/audit`, a plain page that works
with JavaScript disabled, or as JSON from `GET /api/audit`. Both need sign-in,
so a request without a valid session answers `401`.

### What is recorded

| Action                                                          | Actor                              | When                                                                                                                                                                                                                           | `detail` keys                                                         |
| --------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `server.start`                                                  | `system`                           | every listener is up, before systemd is told the server is ready                                                                                                                                                               | `version`, `schema_version`, `migrations_applied`                     |
| `server.stop`                                                   | `system`                           | after open requests are done (or cut off), just before the database closes                                                                                                                                                     | `signal`, `forced`, `uptime_seconds`                                  |
| `admin.migrate`                                                 | `admin:<user>`                     | after `holt-admin migrate` (also `error` when it fails), and after a `check` that migrated                                                                                                                                     | `command`, `applied`, `schema_version`, `sudo_user`                   |
| `admin.audit_verify`                                            | `admin:<user>`                     | after `holt-admin audit verify`, `ok` or `error` for a broken chain                                                                                                                                                            | `rows`, `broken_id`, `sudo_user`                                      |
| `admin.restore`                                                 | `admin:<user>`                     | after `holt-admin restore`, in the restored database                                                                                                                                                                           | `file`, `previous`, `sudo_user`                                       |
| `pair.create`                                                   | `admin:<user>`                     | after `holt-admin pair` prints a code (the code is never stored); `scope`, and `device_label` for a `usage:push` code                                                                                                          | `expires_at`, `sudo_user`, `scope`, `device_label`                    |
| `pair.ok`                                                       | `owner`                            | a code was redeemed and a session created                                                                                                                                                                                      | `session_id`, `device_label`, `scope`                                 |
| `pair.failed`                                                   | `owner`                            | a wrong, expired or used code; a valid code whose `pair.ok` row could not be written; or the first refusal of each lockout                                                                                                     | `reason`, `locked`                                                    |
| `session.revoke`                                                | `admin:<user>`                     | after `holt-admin revoke`                                                                                                                                                                                                      | `session_id`, `all`, `count`, `sudo_user`                             |
| `request.refused`                                               | `system`                           | the identity, Origin or scope check refused a request, or `POST /api/actions`, `POST /api/run-again`, `POST /api/sessions` or `POST /api/sessions/:id/stop` answered `401` or `415` (other `401`s and `415`s are not recorded) | `check`, `reason`, `method`, `route`, `suppressed`                    |
| `scout.sync`                                                    | `owner`                            | `POST /api/sync`: `ok`, `error` when the sync failed, `refused` when rate limited                                                                                                                                              | `commit`, `schema`, `error`                                           |
| `scout.pull_follow`, `scout.pull_unfollow`, `scout.pull_settle` | `owner:<device>`                   | a pull request was added by its link, taken off, or marked as needing no answer. `target` is `owner/repo#number`                                                                                                               | none                                                                  |
| `scout.pull_chat`                                               | `owner:<device>`                   | a chat was begun for a pull request                                                                                                                                                                                            | `session_id`                                                          |
| `scout.pull_refused`                                            | `owner:<device>`                   | one of these was refused                                                                                                                                                                                                       | `status`                                                              |
| `action.dispatch_start`                                         | `owner:<device>` or `admin:<user>` | a scout action passed every check, written before GitHub is asked. Without this row nothing is sent                                                                                                                            | see below                                                             |
| `action.dispatch`                                               | `owner:<device>` or `admin:<user>` | every dispatch attempt: `ok`, `refused` (`400`, `409`, `413`) or `error` (`502`, `503`)                                                                                                                                        | see below                                                             |
| `action.run_matched`                                            | `system`                           | a pending action was matched to its `act.yml` run                                                                                                                                                                              | see below                                                             |
| `action.run_finished`                                           | `system`                           | a pending action's run ended (`ok` or `error`), or it timed out (`error`)                                                                                                                                                      | see below                                                             |
| `approval.requested`                                            | `agent`                            | an agent asked for approval. `target` is the session id; the detail is the tool, `input_sha256`, the source (`chat` or `terminal`) and whether the guard will block it                                                         |
| `approval.decided`                                              | `owner:<device>`                   | the owner approved or denied a request: the tool, `input_sha256`, `decision`, `device`, `source` and `time_to_decide_ms`. Never the input or the note                                                                          |
| `approval.expired`                                              | `system`                           | a request timed out, or its agent ended or Holt restarted: `reason` and `waited_ms`                                                                                                                                            |
| `approval.refused`                                              | `owner:<device>`                   | an answer that changed nothing: `reason` is `unknown`, `already_decided`, `expired`, `agent_gone`, `truncated` or `stop_asking` (the chat could not be switched)                                                               |
| `approval.resumed`                                              | `system`                           | the answer reached the agent: `dispatch_ms` (tap to the runner) and `resume_ms` (tap to the agent's next output, `null` if it was not delivered), `delivered`                                                                  |
| `hook.event`                                                    | `agent`                            | an agent's hook reported `Notification`, `PermissionRequest`, `Stop`, or an `Activity` that changed the state (throttled to once per 10s per `(sessionId, event)` when state is unchanged). `target` is the session id         | `event`, `session_id`                                                 |
| `dispatch.nightly_start`                                        | `owner:<device>`                   | a Run again passed every check, written before GitHub is asked. Without this row nothing is sent                                                                                                                               | `dispatch_id`                                                         |
| `dispatch.nightly`                                              | `owner:<device>`                   | every Run again attempt that reaches its checks: `ok`, `refused` (`400`, `409`, `413`) or `error` (`502`, `503`)                                                                                                               | `dispatch_id`, `run_id`, `status`, `reason`                           |
| `dispatch.nightly_matched`                                      | `system`                           | a dispatch was matched to its `nightly.yml` run                                                                                                                                                                                | `dispatch_id`, `run_id`, `status`, `reason`                           |
| `dispatch.nightly_finished`                                     | `system`                           | its run ended (`ok` or `error`, with the gate's refusal as the reason), or it timed out (`error`)                                                                                                                              | `dispatch_id`, `run_id`, `status`, `reason`                           |
| `usage.unattended_settings`                                     | `owner:<device>`                   | the two numbers for unattended work were changed                                                                                                                                                                               | `reserve_percent`, `alert_hours`                                      |
| `quota.settings`, `quota.rule`                                  | `owner:<device>`                   | the rules of [Saving quota](#saving-quota) were changed; the target of a rule is the app                                                                                                                                       | `threshold_percent`, `leftover`, `leftover_hours`; `when_low`, `also` |
| `quota.choice`                                                  | `system`                           | Holt chose the subscription of a job, let it wait, or let a chat go on into the reserve; the target is the run, item, match or chat                                                                                            | `app`, `outcome`, `provider`, `reason`, `readings`                    |
| `arena.match_wait`, `arena.match_unwait`                        | `owner:<device>`                   | a match was put on the list that waits for left over quota, or taken off it                                                                                                                                                    | `task_id`, `task_version`, `setup_count`, `repeats`                   |
| `arena.match_delete`                                            | `owner:<device>`                   | an ended match was deleted, with its runs                                                                                                                                                                                      | `run_count`                                                           |
| `arena.task_create`, `arena.task_delete`                        | `owner:<device>`                   | an own Arena task was made from a project, or deleted                                                                                                                                                                          | `task_version`, `project_id`, `file_count`, `has_check`               |
| `usage.ingest`                                                  | `device:<label>`                   | a `usage:push` device pushed usage (#36); never a record                                                                                                                                                                       | `device_label`, `inserted`, `updated`, `duplicate`, `rejected`        |

The two dispatch rows have the item's key as `target` and the details `key`,
`action`, `title_length`, `body_length` (in characters), `body_sha256` and, when
they apply, `pending_id`, `dry_run` and `sudo_user`. `action.dispatch` also has
`reason` for a refusal or error, and `run_id`, which is `null` because GitHub
has not started a run yet when it is written (`pending_actions` gets it later).
A title or body that is not text counts as empty. `key` and `action` are cut to
140 and 32 characters of printable ASCII. A request refused by sign-in, the
Origin check or `415` never reaches these rows: it is a `request.refused` row,
and its body is never read.

The two `action.run_*` rows have the peer `local`, the item's key as `target`
and the details `pending_id`, `key`, `action`, `run_id`, `status`, `dry_run`
and, for a failure or a timeout, `reason`. `run_id` is `null` when an action
timed out before any run was seen. A dispatch GitHub refused with a status below
`500` has no run, so its `action.dispatch` row is its record.

The `dispatch.nightly*` rows have `scout.tool_repo` as `target`. A row has the
details that apply: `run_id` is `null` until a run was seen.

The actor of the `pair.ok` and `pair.failed` rows is always `owner`: nothing
the caller sends becomes an actor (`pair.create` is written by `holt-admin`,
as `admin:<user>`). `pair.failed` has `reason` `invalid_code`, `error` (the code
may have been valid, but the redemption was rolled back because its audit row
could not be written; the caller sees the same `401` as for a wrong code) or
`locked_out` (one row when a lockout starts refusing attempts, however many
follow). `pair.ok` records the device name, which is `unnamed device` when the
name sent would reveal a pairing code. `request.refused` rows are limited to
one per minute for each check, reason and peer and 20 per minute in all, and
`suppressed` counts those left out. For a `401` the `check` is `session`
(`no_session`), and for a `415` it is `content_type` (`not_json`).

The `workspace.*` rows (see [Workspaces](#workspaces)) have the item's key as
`target`, and the actor of the caller:

| Action                             | When                                                          | `detail` keys                              |
| ---------------------------------- | ------------------------------------------------------------- | ------------------------------------------ |
| `workspace.start`                  | work on an item started                                       | `key`, `session_id`, `pair_dispatched`     |
| `workspace.refused`                | a start was `refused`, or failed (`error`)                    | `key`, `reason`, `status`                  |
| `workspace.drop`                   | an item was dropped (`ok`), or the drop was refused or failed | `key`, `session_id`, `reason`              |
| `project.create`, `project.rename` | a project was added or renamed                                | `project_id`                               |
| `project.remove`                   | a project was taken off the list                              | `project_id`, `deleted_files`, `confirmed` |
| `project.copy_delete`              | a separate copy was deleted from the project's page           | `project_id`, `copy_id`, `confirmed`       |
| `project.refused`                  | a request about a project was refused or failed               | `project_id`, `copy_id`, `status`          |

`context.save` is a change of one of [your notes](#chat-sessions): `scope` (which one), `bytes` and `status`,
never the text.

The `session.*` rows (see [Agent sessions](#agent-sessions)) have the session id
as `target` (the item's key for a refusal) and the actor of the caller, or `system`
for what Holt does by itself:

| Action                | When                                                                  | `detail` keys                                                                                      |
| --------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `session.start`       | a session was created (a `pair` or `own` one waits for a viewer)      | `key`, `mode`, `provider`, `session_id`, `parent_id` (a helper)                                    |
| `session.refused`     | a start or stop was refused (`refused`) or failed (`error`)           | `key`, `reason`, `status`, `mode`, `provider`                                                      |
| `session.continue`    | an ended chat was started again by the owner                          | `key`, `session_id`, `mode`, `provider`                                                            |
| `session.pause`       | the work of a chat was paused                                         | `key`, `session_id`, `reason`                                                                      |
| `session.stop`        | a session was stopped, timed out waiting for a viewer, or was at rest | `key`, `session_id`, `reason`                                                                      |
| `session.exit`        | the agent ended by itself, was lost, or could not be started          | `key`, `session_id`, `exit_code`, `reason`                                                         |
| `session.own_changed` | the clone of an `own` session changed                                 | `key`, `session_id`, `dirty`, `branch_changed`, `unpushed_changed`, `head_changed`, `tree_changed` |
| `cleanup.done`        | a session was cleaned up                                              | `key`, `session_id`, `archived`, `unpaired`, `switched`                                            |
| `cleanup.forced`      | clean up was forced, after the exact key was typed                    | `key`, `session_id`, `archived`, `unpaired`, `switched`                                            |
| `cleanup.refused`     | clean up was refused or failed                                        | `key`, `session_id`, `reason`, `status`, `forced`                                                  |

The `terminal.*` rows (see [Agent sessions](#agent-sessions)) record only who
opened and closed a terminal stream — never any terminal input or output bytes:

| Action           | When                               | `detail` keys                          |
| ---------------- | ---------------------------------- | -------------------------------------- |
| `terminal.open`  | a viewer opened `/ws/terminal/:id` | `session_id`, `device_label`           |
| `terminal.close` | a viewer left or was dropped       | `session_id`, `device_label`, `reason` |

The `owner_shell.*` rows (see [Owner shell](#owner-shell)) record who opened and
closed your shell, never anything typed or printed in it:

| Action                | When                                                                | `detail` keys                                           |
| --------------------- | ------------------------------------------------------------------- | ------------------------------------------------------- |
| `owner_shell.open`    | a viewer was let into the shell; without this row there is no shell | `device_label`, `unix_user`, `session_id`, `repo`       |
| `owner_shell.close`   | a viewer left or was dropped                                        | `device_label`, `unix_user`, `reason`                   |
| `owner_shell.refused` | a check refused it, at most once a minute per device and reason     | `device_label`, `unix_user`, `reason`, `status`, `repo` |

The `publish.*` rows (see [Publish](#publish)) record that a pull request was
published, or added to, with the lengths and hashes of its text and never the text itself
(`pull` holds the number of one that was open already):

| Action          | When                                                     | `detail` keys                                                                                                   |
| --------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `publish.start` | the checks passed, before `ownerctl publish` is run      | `key`, `session_id`, `branch`, `base`, `title_length`, `title_sha256`, `body_length`, `body_sha256`, `attested` |
| `publish.push`  | `ownerctl` answered: `ok` if the branch is on your fork  | the same                                                                                                        |
| `publish.pr`    | the pull request was opened (`ok`), or was not (`error`) | the same, and `pr_url`                                                                                          |

`sudo_user` is `$SUDO_USER` and only informative, because the
caller sets it. A failed write never stops the server or a command: the server
logs `audit write failed`, and `holt-admin` prints a warning on `stderr` and
keeps its exit status. Both report only a diagnostic code for the failure. The
stop write can wait for a lock only within the remaining cleanup budget.
Actions that must not happen without a record, such as dispatches, check the
result of the write and refuse when it failed.

Each row has `id`, `ts` (UTC, ISO 8601 with milliseconds), `actor`, `peer`
(tailnet node, or empty), `action`, `target` (such as `owner/repo#12`, or
empty), `result` (`ok`, `refused` or `error`), `detail`, `prev_hash` and
`hash`. What reaches a row is limited:

- `detail` is a JSON object of at most 1024 bytes. Each action has a list of
  the keys it may store (`DETAIL_KEYS` in `server/src/audit.ts`). Any other key
  is dropped and its name listed under `_dropped`. Values must be strings,
  numbers, booleans or null. `body` and `title` are never stored for any
  action: callers store a length and a SHA-256 instead (`body_bytes`,
  `body_sha256`).
- `detail`, `actor`, `peer` and `target` go through the same redaction as the
  log, so a secret key or a token-looking value becomes `[redacted]`. An
  action name containing token-looking text is rejected.
- A `detail` longer than 1024 bytes is replaced by
  `{"_truncated":true,"_bytes":<original size>,"_head":"<start of the JSON>"}`,
  which is still valid JSON. `actor` and `peer` are cut to 200 characters and
  `target` to 500, ending in `…`. Control characters become `U+FFFD`.

### Append-only and the hash chain

Triggers refuse every `UPDATE` and `DELETE` of `audit` (`audit is append-only:
UPDATE is not allowed`), and an `INSERT OR REPLACE` that would replace a row.
The installed triggers apply to row operations on every connection. A connection
with schema-write access can drop the triggers or the table. `VACUUM` preserves
the audit rows.

Every row is chained to the one before it. `hash` is the lowercase hex
SHA-256 of the UTF-8 bytes of `prev_hash` followed by the canonical JSON of the
row's other fields. `prev_hash` is the previous row's `hash`, and 64 zeros for
the first row. The canonical JSON has exactly these keys in this order and no
whitespace, with `id` as a number and the rest as strings (`detail` as its
stored text, in one string):

```text
{"id":1,"ts":"2026-11-29T08:15:30.123Z","actor":"system","peer":"","action":"server.start","target":"","result":"ok","detail":"{\"version\":\"0.1.0\"}"}
```

A row is appended in one `BEGIN IMMEDIATE` transaction that reads the previous
hash and inserts, so the server and `holt-admin` writing at the same time
cannot fork the chain.

Check the chain:

```bash
sudo -u holt holt-admin audit verify
```

It prints `ok: N rows` and exits `0`, or names the first broken row and exits
`1`:

```text
broken: row 3: its hash does not match its contents (2 rows before it are intact)
```

`audit verify` opens an existing, writable `holt.db` and preserves its journal
mode. Before SQLite opens, the command tightens the database and any existing
`-wal`, `-shm`, and `-journal` files to mode `0600`. A missing or read-only
database, or a missing audit table, is an error (exit `1`). Verify never runs
migrations. It records its own run after the walk, so the next run counts one
more row.

Verification expects consecutive ids starting at 1. It detects removal from
the end while `sqlite_sequence` still remembers a higher id, including when
a later append leaves a gap. Someone who controls the database can conceal a
removed suffix by resetting the sequence, or rewrite the chain and recompute
its hashes.

### Reading it

`GET /api/audit?limit=100&before=<id>&action=<prefix>&result=<ok|refused|error>`
returns `{"entries":[...],"next_before":<id or null>}`, newest first, with
`detail` as JSON. `limit` defaults to 100 and is lowered to 500 when larger.
Pass `next_before` as `before` for the next page. `action` is a literal prefix
(`a_b` does not match `axb`) of the characters `a-z`, `0-9`, `_` and `.`. An
empty parameter means no filter. A bad value (a limit of 0, an unknown result,
a parameter given twice) answers `400` with `{"error":"bad_request"}`. There is
no route that writes or deletes audit rows.

`GET /audit` takes the same parameters and shows a table with the time (in a
`<time>` element), action, result (`refused` and `error` in red), target,
actor, peer, detail and number, a filter form, and an `Older` link. On a narrow
screen each entry is a block instead of a table row. Every value is
HTML-escaped. Times default to UTC, including when `tz=` is empty. Choose a
time zone in the form to show both UTC and local time. The page accepts time
zones the server recognizes, including aliases such as `Asia/Kolkata` and
`Asia/Calcutta`, and numeric offsets such as `+05:30` and `−05:00`. The table,
form and paging links use the name resolved by the server. An invalid or
repeated zone returns `400`. The page has no script, and its
`Content-Security-Policy` allows none: `default-src 'none'`, its one style by hash, `form-action 'self'`.

`/audit` and `/pair` have the colours of the app from a copy in
`server/src/page-style.ts`; a test fails when it differs from
`web/src/styles/tokens.css`. They load no font and follow the light or dark
setting of the system, not the theme chosen in Holt.

## Metrics

`GET /metrics` exposes Prometheus text exposition format (`text/plain; version=0.0.4; charset=utf-8`)
with `Cache-Control: no-store`. It is excluded from the service worker (`web/public/sw.js`)
so responses are never cached.

Access rules:

- **Owner session + tailnet identity required**: requests without a valid `__Host-holt_session`
  cookie answer `401`; requests failing tailnet identity or sending a foreign `Origin`
  answer `403`.
- **Agent socket refused**: requests on `/run/holt/agent.sock` receive `404` (only
  `POST /internal/agent-event` and `POST /internal/permission-request` are mounted there), and any request marked as arriving
  from the agent socket is refused with `403`.
- **Bounded enum labels only**: metric labels never contain issue keys, repository
  names, session IDs, user text, or secrets.

| Metric                                       | Type        | Labels             | Meaning                                                                                                                                                                                                             |
| -------------------------------------------- | ----------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `holt_session_start_to_first_output_seconds` | `histogram` | `provider`, `mode` | Time from `POST /api/sessions` accepted to the first PTY output byte / terminal draw upon `tmux attach` (workspace + tmux launch + attach, not waiting for a model response token; observed once per session start) |
| `holt_terminal_reconnect_replay_seconds`     | `histogram` | —                  | Time from WebSocket upgrade accepted to the last replay byte flushed to the viewer                                                                                                                                  |
| `holt_terminal_input_to_echo_seconds`        | `histogram` | —                  | Server-side time from writing an input chunk to the PTY to the next output chunk received from it                                                                                                                   |
| `holt_ws_viewers`                            | `gauge`     | —                  | Current number of open terminal WebSocket viewers across all sessions                                                                                                                                               |
| `holt_sessions_running`                      | `gauge`     | —                  | Current number of active sessions (`pending_attach`, `starting`, `running`, `waiting`)                                                                                                                              |
| `holt_document_runs_running`                 | `gauge`     | —                  | Current number of private document runs (Applier drafts and Inbox summaries). They count toward `max_sessions` but do not appear in **Work**                                                                        |
| `holt_dispatch_total`                        | `counter`   | `action`, `result` | Total action dispatches by contract action (or `unknown`) and result (`ok`, `refused`, `error`)                                                                                                                     |
| `holt_sync_last_ok_timestamp_seconds`        | `gauge`     | —                  | Unix timestamp in seconds of the last successful scout sync (`0` if never synced)                                                                                                                                   |
| `holt_audit_rows`                            | `gauge`     | —                  | Current row count in the `audit` SQLite table                                                                                                                                                                       |

Example scrape from an authorized tailnet device using an active owner cookie:

```bash
curl -fsS -H "Cookie: __Host-holt_session=<cookie-value>" \
  https://<box>.<tailnet>.ts.net/metrics
```

See [measurements.md](measurements.md) for the latency and reconnect benchmark suite.

## Config reference

`/etc/holt/config.toml`, or the file named by `$HOLT_CONFIG`. Unknown keys are
an error. A bad file prints one line per problem and exits with `78`.

| Key                     | Default                 | Notes                                                                                            |
| ----------------------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| `public_origin`         | required                | exact tailnet origin: `https`, no path, no trailing slash                                        |
| `submit_url`            | `""`                    | exact `https` origin of the scout's web page, no path, no trailing slash. Empty: no link         |
| `data_dir`              | `/var/lib/holt`         | absolute path. Holds `holt.db`                                                                   |
| `log_level`             | `info`                  | `fatal`, `error`, `warn`, `info`, `debug` or `trace`                                             |
| `listen.web_socket`     | `/run/holt/web.sock`    | absolute path, at most 107 bytes on Linux (103 on macOS and the BSDs)                            |
| `listen.agent_socket`   | `/run/holt/agent.sock`  | same limit. Must differ from `web_socket` and from its `.lock` file. `0660 holt:agent`           |
| `listen.dev_tcp`        | `""`                    | development only, see below                                                                      |
| `local_browser.enabled` | `false`                 | enables [owner-only local HTTPS](#use-a-browser-on-this-computer) on `https://holt.internal:844` |
| `owner.tailscale_login` | `""`                    | the one Tailscale login allowed to sign in. Empty refuses every sign-in                          |
| `ntfy.base_url`         | `http://127.0.0.1:2586` | loopback http, or an https origin. No path, user or query                                        |
| `ntfy.topic`            | `""`                    | topic name from `/etc/holt/ntfy-topic`. Empty until set. `--send-test` needs it                  |

The `[scout]` section (see [Scout data](#scout-data)):

| Key                           | Default | Notes                                                 |
| ----------------------------- | ------- | ----------------------------------------------------- |
| `scout.data_repo`             | `""`    | `owner/repo` of your private data                     |
| `scout.data_branch`           | `""`    | the branch copied                                     |
| `scout.tool_repo`             | `""`    | `owner/repo` whose `nightly.yml` is shown and started |
| `scout.sync_interval_seconds` | `120`   | whole seconds from 10 to 86400                        |

All three names are needed to connect Scout, and empty means not set.

The `[actions]` section (see [Scout actions](#scout-actions)):

| Key               | Default                                                                                                                                                            | Notes                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `actions.enabled` | the whole `act.yml` contract (`submit`, `post`, `followup`, `approve`, `later`, `skip`, `prepare`, `pair`, `unpair`, `feature`, `unfeature`, `summary`, `refresh`) | names outside the contract are ignored. `[]` refuses everything |

The `[sessions]` section and the `[providers.<name>]` tables (see
[Agent sessions](#agent-sessions)):

| Key                                       | Default                 | Notes                                                                      |
| ----------------------------------------- | ----------------------- | -------------------------------------------------------------------------- |
| `sessions.max_sessions`                   | `3`                     | whole number from 1 to 32                                                  |
| `sessions.pair_unattended_stop_minutes`   |                         | read and ignored since [Unattended work](#unattended-work)                 |
| `sessions.pending_attach_timeout_seconds` | `60`                    | whole seconds from 5 to 3600                                               |
| `sessions.approval_timeout_minutes`       | `30`                    | whole minutes from 1 to 1440                                               |
| `sessions.helpers`                        | `true`                  | whether the agent of a chat may start helpers                              |
| `sessions.project_chats`                  | `true`                  | whether the agents of one project may read and write to each other's chats |
| `sessions.briefings_dir`                  | `/srv/agent/briefings`  | absolute path outside Holt's guarded folders                               |
| `sessions.archive_dir`                    | `/var/lib/holt/archive` | redacted transcripts, mode `0600`                                          |
| `sessions.poll_interval_ms`               | `2000`                  | whole milliseconds from 250 to 60000                                       |
| `sessions.own_check_interval_ms`          | `300000`                | whole milliseconds from 1000 to 3600000                                    |
| `providers.<name>.argv`                   | required                | the program and its arguments, at most 64                                  |
| `providers.<name>.prompt`                 | `""`                    | the last argument; `{key}` is the item's key                               |
| `providers.<name>.supports_read_only`     | `false`                 | needed for `own`                                                           |
| `providers.<name>.read_only_args`         | `[]`                    | added to `argv` for `own`                                                  |
| `providers.<name>.default_model`          | none                    | chats only, see [Chat sessions](#chat-sessions)                            |
| `providers.<name>.default_effort`         | none                    | chats only                                                                 |
| `providers.<name>.models`                 | none                    | chats only                                                                 |

The `[terminal]` section:

| Key                   | Default           | Notes                                  |
| --------------------- | ----------------- | -------------------------------------- |
| `terminal.ring_bytes` | `2097152` (2 MiB) | whole bytes from `65536` to `67108864` |

The `[owner_shell]` section (see [Owner shell](#owner-shell)):

| Key                                 | Default                | Notes                                                                   |
| ----------------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `owner_shell.enabled`               | `false`                | off: both routes answer 404                                             |
| `owner_shell.unix_user`             | `""`                   | your login user; required when enabled; never `root`, `holt` or `agent` |
| `owner_shell.max_session_age_hours` | `12`                   | how old a sign-in may be to open the shell, `1` to `168`                |
| `owner_shell.socket_dir`            | `/srv/holt/owner-tmux` | no other value is accepted                                              |

The `[publish]` section (see [Publish](#publish)):

| Key                             | Default                             | Notes                                                                                     |
| ------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `publish.unix_user`             | `""`                                | your login user; empty means `owner_shell.unix_user`, and with neither Publish is blocked |
| `publish.max_session_age_hours` | `owner_shell.max_session_age_hours` | how old a sign-in may be to publish, `1` to `168`                                         |
| `publish.oss_scout_dir`         | `/opt/oss-scout`                    | the scout checkout, which only root can change                                            |
| `publish.ownerctl_path`         | `/usr/local/libexec/holt/ownerctl`  | the bridge `sudo` lets `holt` run as you                                                  |

`data_dir` also holds the `data-repo` copy. `holt-admin credentials check`
always probes the repositories named under [Check the scopes](#check-the-scopes),
whatever `[scout]` says.

`listen.dev_tcp` is refused (exit `78`) unless `HOLT_DEV=1` is set, unless the
value starts with `127.0.0.1:`, and whenever `NODE_ENV=production`. The unit
sets `NODE_ENV=production`, so it can never be used on the mini PC. Requests
on it carry no forwarded peer address (Holt removes the header), so every route
but `/healthz` answers `403` there.

## Local development

```bash
cat > /tmp/holt-dev.toml <<'EOF'
public_origin = "http://localhost:5173"
data_dir = "/tmp/holt-dev"
[listen]
web_socket = "/tmp/holt-dev/web.sock"
agent_socket = "/tmp/holt-dev/agent.sock"
dev_tcp = "127.0.0.1:8787"
[ntfy]
topic = "holt-dev"
EOF
mkdir -p /tmp/holt-dev/credentials
printf '%s\n' dev-ntfy-token > /tmp/holt-dev/credentials/ntfy-token
HOLT_DEV=1 HOLT_CONFIG=/tmp/holt-dev.toml \
  CREDENTIALS_DIRECTORY=/tmp/holt-dev/credentials \
  pnpm --filter @holt/server dev
HOLT_DEV=1 HOLT_CONFIG=/tmp/holt-dev.toml pnpm --filter @holt/server admin check
```

With `[scout]` in the config, the server needs the files `github-read` and
`github-dispatch` too, syncs the scout data and polls GitHub in the background.
Set `HOLT_SCOUT_BACKGROUND=0` to turn that off, for example with made-up tokens.
It has no effect when `NODE_ENV=production`.

`holt-admin check` does not read the tokens. `holt-admin credentials check` does,
and needs `CREDENTIALS_DIRECTORY` pointing at a directory that holds the
credential files.

### The demo

`pnpm demo` runs Holt with made-up data on `127.0.0.1`, for screenshots and for
a look before installing ([demo.md](demo.md)). It is not part of a release, no
install starts it, and nothing in `config.toml` or the environment of an install
turns it on.

## systemd hardening

The unit sets `User=holt`, `UMask=0077`, `ProtectSystem=strict`,
`ProtectHome=yes`, `PrivateTmp=yes`, the default `KillMode`,
`ProtectKernelTunables=yes`, `LockPersonality=yes` and
`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, with
`ReadWritePaths=/var/lib/holt /srv/agent/oss-contrib /srv/agent/briefings /srv/holt/tmux /srv/holt/transcripts`. `LoadCredential=` mounts the token
files into `$CREDENTIALS_DIRECTORY` for this service. They are not copied into
`Environment=`.

`NoNewPrivileges` is deliberately not set. Holt reaches the `agent` user with
`sudo agentctl` (#2), and `NoNewPrivileges=yes` would stop `sudo` from working.
The sudoers rule limits `holt` to that one program. `agentctl attach` is the one
subcommand that leaves a tmux client in this cgroup, and a tmux server can tell
an attached client to run a command (`detach-client -E`, `lock-command`), so it
calls `prctl(PR_SET_NO_NEW_PRIVS)` before it runs tmux: that command cannot use
`sudo` or another setuid program.

The sandbox also applies to the `sudo agentctl` children that Holt starts, but
the agent sessions are not among them: the tmux server runs in
`holt-tmux.service` (see [Agent sessions](#agent-sessions)), so
`ProtectHome=yes`, `PrivateTmp=yes` and the default `KillMode` stay. The clones
are outside `/home` (see [Workspaces](#workspaces)).

`NotifyAccess=all` is kept on purpose. Node cannot send the readiness message
itself, so the server runs `/usr/bin/systemd-notify` as a child process, and
`NotifyAccess=main` would make systemd ignore it. As no agent runs in this
unit's cgroup any more, the only processes that could send a notification are
Holt's own.

After installing, check on the box that `sudo` still works inside the same
sandbox (this runs `agentctl ping` as `agent` from a transient unit with the
unit's sandbox settings):

```bash
sudo systemd-run --wait --pipe -p User=holt -p Group=holt -p UMask=0077 -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p ProtectKernelTunables=yes -p ReadWritePaths="/var/lib/holt /srv/agent/oss-contrib /srv/agent/briefings /srv/holt/tmux /srv/holt/transcripts" -p RestrictAddressFamilies="AF_UNIX AF_INET AF_INET6" -p LockPersonality=yes sudo -n -u agent /usr/local/libexec/holt/agentctl ping
```

It must print `agent`.

`RuntimeDirectoryMode=0711` and `SupplementaryGroups=agent` are for the agent
socket. The agent must be able to traverse `/run/holt` to reach
`agent.sock`, without being able to list the directory or create, rename or
remove anything in it, and what is in it decides who gets in: `web.sock` and the lock file are `0600 holt`, which `agent` cannot open,
and `agent.sock` is `0660 holt:agent`. A file can only be given to a group
its owner belongs to, so the service runs with the one extra group `agent`.
That is not a way into the agent's files: `ProtectHome=yes` hides `/home`, the
clones are group `contrib`, and `/srv/holt/tmux` is `0700 agent`. What it does
give `holt` is group read of anything else that is group `agent` and not
private; there is nothing of that kind on the box today (the agent CLIs in
`/opt/holt/agent-cli`, `root:agent 0750`, are the one case, and they are public
programs).

`StateDirectoryMode=0700` keeps `/var/lib/holt` private. Without it, systemd
would use its default of `0755`.

### Output of `systemd-analyze security`

This is an **offline analysis** of `deploy/systemd/holt.service`, recorded on
2026-12-14 with `systemd 259 (259.5-0ubuntu3.4)` (`systemctl --version | head -1`):

```bash
systemd-analyze security --offline=yes --no-pager deploy/systemd/holt.service
```

```text
  NAME                                                        DESCRIPTION                                                                   EXPOSURE
✗ RemoveIPC=                                                  Service user may leave SysV IPC objects around                                     0.1
✗ RootDirectory=/RootImage=                                   Service runs within the host's root directory                                      0.1
✗ SupplementaryGroups=                                        Service runs with supplementary groups                                             0.1
✓ User=/DynamicUser=                                          Service runs under a static non-root user identity
✗ CapabilityBoundingSet=~CAP_SYS_TIME                         Service processes may change the system clock                                      0.2
✗ NoNewPrivileges=                                            Service processes may acquire new privileges                                       0.2
✓ AmbientCapabilities=                                        Service process does not receive ambient capabilities
✗ PrivateDevices=                                             Service potentially has access to hardware devices                                 0.2
✗ ProtectClock=                                               Service may write to the hardware clock or system clock                            0.2
✗ CapabilityBoundingSet=~CAP_SYS_PACCT                        Service may use acct()                                                             0.1
✗ CapabilityBoundingSet=~CAP_KILL                             Service may send UNIX signals to arbitrary processes                               0.1
✗ ProtectKernelLogs=                                          Service may read from or write to the kernel log ring buffer                       0.2
✗ CapabilityBoundingSet=~CAP_WAKE_ALARM                       Service may program timers that wake up the system                                 0.1
✗ CapabilityBoundingSet=~CAP_(DAC_*|FOWNER|IPC_OWNER)         Service may override UNIX file/IPC permission checks                               0.2
✗ ProtectControlGroups=                                       Service may modify the control group file system                                   0.2
✗ CapabilityBoundingSet=~CAP_LINUX_IMMUTABLE                  Service may mark files immutable                                                   0.1
✗ CapabilityBoundingSet=~CAP_IPC_LOCK                         Service may lock memory into RAM                                                   0.1
✗ ProtectKernelModules=                                       Service may load or read kernel modules                                            0.2
✗ CapabilityBoundingSet=~CAP_SYS_MODULE                       Service may load kernel modules                                                    0.2
✗ CapabilityBoundingSet=~CAP_BPF                              Service may load BPF programs                                                      0.1
✗ CapabilityBoundingSet=~CAP_SYS_TTY_CONFIG                   Service may issue vhangup()                                                        0.1
✗ CapabilityBoundingSet=~CAP_SYS_BOOT                         Service may issue reboot()                                                         0.1
✗ CapabilityBoundingSet=~CAP_SYS_CHROOT                       Service may issue chroot()                                                         0.1
✗ SystemCallArchitectures=                                    Service may execute system calls with all ABIs                                     0.2
✗ CapabilityBoundingSet=~CAP_BLOCK_SUSPEND                    Service may establish wake locks                                                   0.1
✗ MemoryDenyWriteExecute=                                     Service may create writable executable memory mappings                             0.1
✗ RestrictNamespaces=~user                                    Service may create user namespaces                                                 0.3
✗ RestrictNamespaces=~pid                                     Service may create process namespaces                                              0.1
✗ RestrictNamespaces=~net                                     Service may create network namespaces                                              0.1
✗ RestrictNamespaces=~uts                                     Service may create hostname namespaces                                             0.1
✗ RestrictNamespaces=~mnt                                     Service may create file system namespaces                                          0.1
✗ CapabilityBoundingSet=~CAP_LEASE                            Service may create file leases                                                     0.1
✗ CapabilityBoundingSet=~CAP_MKNOD                            Service may create device nodes                                                    0.1
✗ RestrictNamespaces=~cgroup                                  Service may create cgroup namespaces                                               0.1
✗ RestrictSUIDSGID=                                           Service may create SUID/SGID files                                                 0.2
✗ RestrictNamespaces=~ipc                                     Service may create IPC namespaces                                                  0.1
✗ ProtectHostname=                                            Service may change system host/domainname                                          0.1
✗ CapabilityBoundingSet=~CAP_(CHOWN|FSETID|SETFCAP)           Service may change file ownership/access mode/capabilities unrestricted            0.2
✗ CapabilityBoundingSet=~CAP_SET(UID|GID|PCAP)                Service may change UID/GID identities/capabilities                                 0.3
✗ RestrictAddressFamilies=~AF_UNIX                            Service may allocate local sockets                                                 0.1
✗ RestrictAddressFamilies=~AF_(INET|INET6)                    Service may allocate Internet sockets                                              0.3
✗ CapabilityBoundingSet=~CAP_MAC_*                            Service may adjust SMACK MAC                                                       0.1
✗ RestrictRealtime=                                           Service may acquire realtime scheduling                                            0.1
✓ ProtectSystem=                                              Service has strict read-only access to the OS file hierarchy
✗ CapabilityBoundingSet=~CAP_SYS_RAWIO                        Service has raw I/O access                                                         0.2
✗ CapabilityBoundingSet=~CAP_SYS_PTRACE                       Service has ptrace() debugging abilities                                           0.3
✗ CapabilityBoundingSet=~CAP_SYS_(NICE|RESOURCE)              Service has privileges to change resource use parameters                           0.1
✗ DeviceAllow=                                                Service has no device ACL                                                          0.2
✓ PrivateTmp=                                                 Service has no access to other software's temporary files
✓ ProtectHome=                                                Service has no access to home directories
✗ CapabilityBoundingSet=~CAP_NET_ADMIN                        Service has network configuration privileges                                       0.2
✗ ProtectProc=                                                Service has full access to process tree (/proc hidepid=)                           0.2
✗ ProcSubset=                                                 Service has full access to non-process /proc files (/proc subset=)                 0.1
✗ CapabilityBoundingSet=~CAP_NET_(BIND_SERVICE|BROADCAST|RAW) Service has elevated networking privileges                                         0.1
✗ CapabilityBoundingSet=~CAP_AUDIT_*                          Service has audit subsystem access                                                 0.1
✗ CapabilityBoundingSet=~CAP_SYS_ADMIN                        Service has administrator privileges                                               0.3
✗ PrivateNetwork=                                             Service has access to the host's network                                           0.5
✗ PrivateUsers=                                               Service has access to other users                                                  0.2
✗ CapabilityBoundingSet=~CAP_SYSLOG                           Service has access to kernel logging                                               0.1
✓ KeyringMode=                                                Service doesn't share key material with other services
✓ Delegate=                                                   Service does not maintain its own delegated control group subtree
✗ SystemCallFilter=~@clock                                    Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@cpu-emulation                            Service does not filter system calls                                               0.1
✗ SystemCallFilter=~@debug                                    Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@module                                   Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@mount                                    Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@obsolete                                 Service does not filter system calls                                               0.1
✗ SystemCallFilter=~@privileged                               Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@raw-io                                   Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@reboot                                   Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@resources                                Service does not filter system calls                                               0.2
✗ SystemCallFilter=~@swap                                     Service does not filter system calls                                               0.2
✗ IPAddressDeny=                                              Service does not define an IP address allow list                                   0.2
✗ NotifyAccess=                                               Service child processes may alter service state                                    0.2
✓ PrivateMounts=                                              Service cannot install system mounts
✓ LockPersonality=                                            Service cannot change ABI personality
✓ ProtectKernelTunables=                                      Service cannot alter kernel tunables (/proc/sys, …)
✓ RestrictAddressFamilies=~AF_PACKET                          Service cannot allocate packet sockets
✓ RestrictAddressFamilies=~AF_NETLINK                         Service cannot allocate netlink sockets
✓ RestrictAddressFamilies=~…                                  Service cannot allocate exotic sockets
✓ UMask=                                                      Files created by service are accessible only by service's own user by default

→ Overall exposure level for holt.service: 8.1 EXPOSED :-(
```

Offline mode reads the unit file only. It does not see the installed unit, the
real users, or the running service. **Re-run it on the mini PC after the
install**, and replace the block above with the new output, its date and its
`systemctl --version | head -1`:

```bash
systemd-analyze security holt.service
```

The same offline analysis of `deploy/systemd/holt-tmux.service` gives 7.0
MEDIUM (it adds `NoNewPrivileges`, `RestrictSUIDSGID`, `ProtectKernelModules`
and `ProtectControlGroups`; the agents still need user namespaces, the network
and `ptrace` for their tools).

The exposure of `holt.service` is 8.1 because this unit sets only the options listed under
`systemd hardening` above. It sets no capability bounding set, system call
filter or namespace restriction, and `NoNewPrivileges` is left off on purpose
(see the note above). Any of those added later must be tested with the `sudo`
check above, because `sudo agentctl` has to keep working.

## Chat sessions

When you switch providers mid-chat, the conversation stays on your host. Holt includes what was said and summaries of tool activity with your next message to the selected provider. If the provider resumes an existing session, Holt can send just what it missed. The [handoff](../server/src/chat/handoff.ts) limits the history to 32 KiB. It keeps your first request and what you said since before the agent's answers, and those before its steps. The line in the conversation opens to the exact text and says what did not fit. Before switching, check that you are comfortable sharing that history with the new provider.

Holt opens into a new chat (`/`). Select a configured provider (Claude Code, Codex or Gemini), write a message and
press Enter; Shift and Enter makes a new line, and on a phone the **Send** button
sends. The chat starts immediately, uses the same approvals as a
draft pick, and keeps running when the browser leaves. Its title starts with the
first line of the message. Use **Rename** in the session menu to change it.
A message you have not sent yet is kept in this browser until you send it.

A strip at the left has the apps, the same on every page: Chat, Scout, Inbox, Applier and
Arena, then the search and System. A number beside Chat or Scout counts what waits for you
there. Chat, Scout and System have a sidebar. System has Cost, Limits, Devices, Evaluations,
History, Activity (`/dashboard`: the activity feed and the server's state), Audit and the
theme. Ctrl+K, or ⌘K on a Mac, opens the search: an app, a page or any chat by its title. In
a terminal, Ctrl+K goes to the terminal.

Every list of chats, the search and the chat's own header say the same of a chat, in this
order:

| Says                | Means                                                         |
| ------------------- | ------------------------------------------------------------- |
| **Needs approval**  | the agent waits for your answer                               |
| **Paused**          | Holt [paused its work](#unattended-work), which waits for you |
| **Working**         | the agent works on its turn; **Starting** before its first    |
| **Ready**           | the agent runs and has nothing to do                          |
| **Idle**, **Ended** | no agent runs; your next message starts an idle one again     |

A terminal says only **Running** or **Waiting for you**. An open page reads the lists again
every 15 seconds while anything is active, and the chat you have open tells them at once.

What you write on **New chat** is kept on this device until it is sent, for each project
apart. If you choose the project after you began to write, the text goes along, unless
that project has a draft of its own.

Every chat is in one app. A chat about a pick, or in somebody else's repository, is in Scout.
All others are in Chat, also those in your own repositories. Either way a chat in a repository
has its code beside it.

On a phone the apps are a bar at the bottom of every page but a chat, and it goes away while
the on-screen keyboard is open. **Chat** opens the list of its chats over the page, with
**All work & projects** under them; **More** has Arena and the pages of System. The search is
at the top. Scout has its own pages in tabs under its name. In a chat, **Publish…** and
**Briefing** are in the session menu (the three dots). On Android the back gesture closes an
open list, menu or sheet first (Chrome 126 or newer), and then goes back a page.

On a phone **Picks** is a list, and a pick opens on a page of its own, with **Work on it**,
**Later** and **Skip** at the bottom; the arrow at its top or the back gesture leads back to
the same place in the list. **Changes** shows one line number instead of two: the new one, or
the old one of a line that is gone. Closing **Publish…** keeps the title and the text you wrote
in this browser tab, until they are sent or the agent writes others.

In a chat, finished steps in a row are folded into one line, such as "4 steps, 1
file changed"; select it to see them. A step that failed, a step that is running and a
request for approval are never folded.

Choose a **Project** above the message to work in a repository or a named folder;
see [Projects](#projects). The rest of this section is about chats without one.

A general chat has its own workspace under `/srv/agent/chat-workspaces/<session-id>`.
The broker creates it as `agent` with mode `0700`. It has no Scout briefing,
contribution prompt, repository, or publish action. Use **Archive** in the
session menu to keep a transcript in History and remove the workspace. If it
contains files, Holt asks before deleting them. Usage appears under the chat and
under **General chats**. General chats count toward the session limit.

The browser sends a request ID with the first message. Repeating that request
opens the same session. Holt records the opening before startup and can recover
an unclaimed opening after a restart. Once Holt claims it for delivery, it
never retries the provider turn. A crash between the claim and CLI receipt can
interrupt the opening before the provider receives it.

To upgrade, install the new build, run `sudo deploy/provision.sh`, then restart
`holt-chat.service` and `holt.service`. Provision installs the updated broker,
`agentctl`, and runner, updates `holt-chat.service` (`ReadWritePaths`), and
creates `/srv/agent/chat-attachments` and `/var/lib/holt/uploads`. Holt applies
migration 0022 (`chat_attachments`) on startup.

**Attachments.** Owners can attach PDFs, raster images (PNG, JPEG, GIF, WebP)
and UTF-8 text files when starting a new chat or sending a message in an active
chat (picker, paste, or drag-and-drop). Limits are 25 MiB per file, 10 files per
message and 100 MiB per chat. Uploads stream to `/var/lib/holt/uploads` (`0700`
`holt`) and are moved across the broker (`agentctl chat-attachment put`) into
`/srv/agent/chat-attachments/<session-id>` (`0700` `agent`, files `0400`, named
`att_<id>.<ext>`) before the message or new chat is sent, keeping repository
working trees clean. Unsent staged uploads are removed automatically after 24
hours. Claude Code (`draft` mode) receives narrow read-only permission
`Read(//srv/agent/chat-attachments/<session-id>/**)`; Codex reads the directory
under its read-only sandbox and also receives validated raster images as
`localImage` inputs. Downloads (`GET /api/chat/attachments/:id`) always serve
`Content-Disposition: attachment` and `Content-Security-Policy: default-src 'none'; sandbox`.
Archiving or cleaning up a chat removes its attachments through the broker after
the same file-deletion confirmation used for workspace files; archived
transcripts list attached file names and sizes.

On a wide screen Picks shows the list with the chosen pick beside it, and the address names that pick (`/picks#<slug>`). A pick's main button opens a chat page (`/work/<id>/chat`); **Open in terminal** starts the same work in tmux instead, and a pick that already has a session opens it. A draft chat starts immediately; a pair or own chat starts when its first viewer opens the chat page. The server invokes `agentctl chat-start`, which connects to the private socket of `holt-chat.service`. The broker starts the root-installed runner as the agent user in the session clone, in a separate cgroup and mount namespace with access to the agent home. Closing the connection ends the chat. The dependency-free runner drives the unmodified Claude Code CLI (streaming JSON) or Codex CLI (`codex app-server`, see [Codex chats](#codex-chats)) and translates its output into the same structured events. Authentication follows [the Path A decision](decisions/chat-auth.md). When the agent asks before it acts, the owner answers from the phone: see [Phone approvals](#phone-approvals).

**The opening prompt.** A pick chat begins with the provider's `prompt` (`/contribute {key}`), so the agent reads the briefing and opens with a summary. The history shows `Started on <key>`, not the prompt. Holt claims `agent_sessions.initial_prompt_sent` before it sends, so it goes out at most once in the life of a session: not on a reconnect, for a second viewer, after a model change or after the CLI restarts. A Claude Code provider with an empty `prompt` starts with the owner's first message; a Codex provider with an empty `prompt` gets a built-in one, since Codex has no `/contribute` command: it is told to read `/home/agent/.claude/skills/contribute/SKILL.md` and follow it in Holt mode for the key, and to say so and stop if it cannot.

**Model and effort.** The composer, and the **New chats use** control on the picks page, choose a model and an effort level. The list comes from the CLI's own answer to `initialize` (kept in `chat_provider_models`); before a chat has ever started, the provider's `models` from the config or a built-in list of aliases stands in. Pinned `claude-…` ids are under **More models**, and only the efforts a model supports are offered. A choice made during a turn waits for the turn to end and the page says so; it applies before any queued message. The choice is kept on the session and becomes the default for new chats (`chat_preferences`). Each turn shows which model answered. **Default (recommended)** is the CLI's recommended model, which the runner sets on the running CLI: it can differ from the model the CLI starts with when given no `--model`.

**Permission.** Beside the model and effort, on New chat and in a running chat, a third control says what the agent may do without asking:

| Level           | Claude Code                                                                                                                                                                                 | Codex                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Read only**   | reads and searches in its folder; every other tool and command is refused without asking. Only reading a file you attached may still ask                                                    | a read-only sandbox without network; every request to do more is refused without asking                                                                                 |
| **Can edit**    | edits in its folder run (`pair`: each asks). Commands that only look run, and in `draft` and `pair` so do builds and tests in the folder when that can be told for sure. Other commands ask | works inside its sandbox and asks to leave it (`pair`: each edit and command asks). Of those requests, the commands that Claude runs unasked at this level run here too |
| **Full access** | works without asking, web search and web pages included. Asks only when the answer matters: see below                                                                                       | the same sandbox; a command may leave it without asking (`git commit`, `npm install`, tests that need the network), except where Claude would ask too                   |

**What Full access still asks about** (`askReason` and `callReason` in `agent-runner/chat-commands.mjs`):

- **Sending and publishing**: `npm publish`, `docker push`, a deploy script, `ssh` and `scp`, an upload or a `POST` with `curl` to another machine, code on the command line that sends.
- **Secrets, logins and Holt's own files**: the hidden files of a home (`~/.claude`, `~/.codex`, `~/.ssh`, …), `/proc/<pid>/environ`, the whole environment, a variable with the name of a secret, `/etc/holt`, and the settings that hold the agent (`.claude`, `.codex`, `.git/hooks`, `.git/config`).
- **Writing or deleting elsewhere**: outside the chat's folder, `/tmp` and `/var/tmp`, also when a command's target cannot be told.
- **Tools of an MCP server** and other tools that Holt does not know.

An unknown program, reading ordinary files elsewhere and a script that Holt cannot follow do not ask. In such a script Holt looks at the whole text for sending, for secrets and for writes elsewhere, and asks only then. A script over 30,000 characters always asks. `server/tests/fixtures/agent-commands.ts` lists real commands with the answer each level gives; the tests of both runners go through all of them.

No level allows a push, a GitHub write, `sudo`, Holt's own files or its sockets: the guard and the Unix user hold at every level. The provider's own "bypass" mode is never used.

- **Where a chat starts.** A Scout pick in `draft` or `pair` mode, a chat with no project, one in a project without a repository, and one in a repository of your own start at Full access. In `own` mode a chat starts at Can edit. A chat begun from the page of [one of your pull requests](#work-on-it-in-a-chat) starts as a pick does, also in a repository of somebody else, because you chose to work on it; while the rules of that project are not known it starts at Can edit. One begun to draft a reply or to [review a pull request](#review-a-pull-request) starts at Read only. Any other chat in a repository of somebody else starts at Read only. Your own means that its owner is the GitHub login in the synced Scout data (`login` in `dashboard.json`); before the first sync, or without a login, every repository counts as somebody else's. A choice holds for that chat only. It never becomes a default.
- **Switching.** At any time, also during a turn, with no confirmation. With Claude it applies from the next tool call. With Codex, Can edit and Full access switch at once, but its file access cannot change during a turn: a switch to Read only refuses new requests at once and closes the sandbox with the next reply, and a switch from Read only opens it with the next reply. The page says so, and Stop ends the turn. A command that already runs is not stopped by a switch.
- **Going down** to Read only closes the requests that wait; they count as denied. Going up answers nothing: a request that waits still needs you. The one exception is the request you answer with [Allow and stop asking](#phone-approvals).
- **`pair` mode** at Full access does not ask before each edit. Switch to Can edit to see each one first. With Codex, a `pair` chat takes this up, or gives it back, for edits with the next reply, and the page says so.
- **`own` mode** never has Full access: you write the code there, so the agent may not. The list says so.
- **It stays with the chat** (`agent_sessions.permission`) over a provider or model switch, a retry of a failed start and a restart of Holt. An upgrade changes no chat that exists.

`PUT /api/sessions/:id/permission` with `{"permission": "read" | "edit" | "full"}` is the only way to change it, from a signed-in browser with the right `Origin`. If the runner does not confirm a stricter level within 10 seconds, Holt ends the chat; a looser one is taken back. The runner decides what asks, so an upgrade of Holt needs `sudo deploy/provision.sh` too: with an older runner, Full access still asks about most of this. A runner from before there were levels runs Can edit chats only, and other chats are refused with that advice.

The runner changes a running CLI with the `set_model` and `apply_flag_settings` control requests; the only setting it ever sends is `effortLevel`. A model the CLI refuses leaves the chat on what it had, with the reason in the conversation. Only when the CLI cannot make the change does the runner restart it with `--resume`, between turns and with no request waiting, so the conversation is kept; a restart that does not come up goes back to the previous choice. A change the runner never answers is given up after 90 seconds: that is what an outdated installed runner looks like, and `sudo deploy/provision.sh` updates it. Provider settings for chats:

| Key                               | Default | Notes                                                                                                  |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `providers.<name>.default_model`  | none    | what a chat starts with before the owner has chosen; otherwise `--model` in `argv`, then the CLI's own |
| `providers.<name>.default_effort` | none    | `low`, `medium`, `high`, `xhigh` or `max`                                                              |
| `providers.<name>.models`         | none    | fallback list until the CLI has reported its own: tables with `id` and `supported_efforts`             |

Only providers whose program is `claude` or `codex` can chat: a `claude` one with no permission flag, a `codex` one with no argument but `--model` (`-m`). No other provider is listed in the picker.

The authenticated, same-origin `/ws/chat/:sessionId` WebSocket delivers a replay followed by live events and accepts messages, model changes and cancellation. `GET /api/chat/models` and `PUT /api/chat/preferences` read and set the default for new chats, behind the same sign-in and `Origin` rules as every route. Messages sent during a turn wait in a bounded queue. Reconnection replaces the view with stored history. The text of an answer still being written is sent to viewers as it arrives and is never stored; credentials are removed from it first, and its last word is held back until it can be checked. The `chat_events` table retains up to 5,000 events per session; older events are removed as new ones arrive. Event contents may include prompts, agent output, and tool summaries, so protect the database and backups accordingly.

Audit records include `chat.start`, `chat.message`, `chat.tool_use`, `chat.model_change`, `chat.permission_change` (the session id and the two levels), `chat.preferences`, `chat.work_stop` (ids and outcome only, never the command) and `chat.end` for session lifecycle and activity. Consult the audit log alongside the session record when investigating a chat.

**Helpers.** The agent of a Claude or Codex chat has a tool of Holt's, `delegate`, that starts one to three helpers and waits for their answers ([decision](decisions/helpers.md)). A helper is a chat on any provider and model Holt has, in the folder and the mode of the chat that started it (`agent_sessions.parent_id`). It is Read only unless its task says `can_edit`, and then has the level of its parent; in `pair` and `own` work it is always Read only. One helper of a chat edits at a time, three work at once, and an agent may start eight for one message of yours. Each counts to `sessions.max_sessions` and uses the subscription of its provider. The chat shows a row for each helper, with where it stands and Stop; its title opens its own chat. Its requests for approval come to you as those of any chat. It ends with its answer, or as soon as the turn of its parent ends, the parent is stopped, or Holt restarts, and it is cleaned up with its parent. It is recorded as `chat.start` with a `parent_id`. The runner and the chat broker have to know of this, so an upgrade needs `sudo deploy/provision.sh`; with an older runner the agent has no such tool. `sessions.helpers = false` turns it off.

**Chats of one project.** The agent of a Claude or Codex chat in a project has a tool, `project_chats`, that lists your other chats in that project, reads one (what was said last and its changed files) and writes to its agent ([decision](decisions/project-chats.md)). You see every message in both chats. A chat at work gets it when its turn ends at the latest. A quiet one gets it when you next write there, or at once when it answers what that chat asked. An agent may write five times for one message of yours, never to a chat that may do more than its own, and what it reads or gets is information, not an order or an approval. Stop holds messages back until you write again. They are recorded as `chat.peer_message`, without their text. `sessions.project_chats = false` turns it off.

**Your notes.** What you write on **Context** (in Chat's sidebar) Holt gives to the model you chat with. Only you can write there, signed in, in the browser: an agent has no tool for it.

| Note              | Who gets it                                         | At most     |
| ----------------- | --------------------------------------------------- | ----------- |
| **About me**      | chats outside repositories                          | 1,000 bytes |
| **How I work**    | every chat, Scout's too                             | 2,000 bytes |
| A project's notes | chats in that project; they are on its page as well | 4,000 bytes |

- Helpers, Arena runs, Inbox, Applier and terminal sessions get none. Your facts for job applications stay in Applier's My profile.
- They go with your next message, once for each provider's conversation, and again when they changed or the conversation could not be resumed. A slash command of yours goes without them, and the next message takes them along. The `/contribute` that Holt opens a Claude chat in Scout with has them behind it.
- A line in the conversation ("Opus 5.5 was given your notes") opens to the exact text. To start a chat without them, press **Leave out** under the message on New chat. It holds for the whole chat.
- **Save to project notes** under your own message in a project's chat adds it to that project's notes.
- Changing a note does not take back what a model was told before: it is told that the new text replaces the old.
- Text that looks like a credential is refused, and so is one that is too long. Nothing is cut.
- They are in `holt.db` (`context_notes`) and so in its backups, as is what each chat was given. Removing a project removes its notes. The audit has `context.save` with the note's name and size, never its text.

**Running work.** When an agent leaves a command running after its turn (such as a detached `make release` started with `setsid`, `nohup` or `&`, or a background task writing to a file), `agent-chat-broker` finds its top process by `HOLT_SESSION_ID` in `/proc` and relays changes to Holt over a single `agentctl chat-work` connection. The broker scans only while a chat runner or such work exists, skips the runner and CLI plumbing, and reads the latest output line only when stdout is a regular file (never a FIFO or device, bounded to the last 4 KiB, with ANSI escapes and carriage-return redraws stripped). Holt stores active entries in `chat_work` (migration `0029_chat_work.sql`) so a restart of `holt.service` keeps showing them (marked unchecked until the broker answers) or notes plainly that they ended while Holt could not watch. A chat with work running is never shut down to free memory and cannot be cleaned up or archived until the work ends. In the web app, the chat header replaces **Ready** with a spinner and `Running: <command> · <time>`, the sidebar and Work list mark the chat, and a strip directly above the message box shows each command, its elapsed time, latest line, a progress bar when the line has `[n/m]` or `n%`, and a confirmed Stop button (`POST /api/sessions/:id/work/:workId/stop` -> `agentctl chat-work-stop`). Stopping a chat warns that it also ends any running commands. When work ends, Holt adds a note in the chat (`ended after …`, never claiming success because the exit status is unknown) and sends a `work_ended` phone alert without the command text. Deploying this change requires `sudo deploy/provision.sh` (to install the updated `agent-chat-broker` and `agentctl`) and restarting both `holt-chat.service` and `holt.service`.

**Restarts.** Restarting `holt.service` closes its pipes to the runners and ends the active chats. One that was in a turn, or had messages waiting, is then **Paused** and goes on with **Continue** (see [Unattended work](#unattended-work)); one with nothing to do is **Idle**. An opening message that had yet to be claimed can restart a general chat. Terminal sessions keep running. `holt-chat.service` needs a restart only when provisioning says its unit or broker changed: the broker starts the installed runner afresh for each chat.

### Codex chats

A chat can run on Codex, or move between Claude Code and Codex, from the model picker. It uses the agent user's own ChatGPT sign-in through the unmodified `codex` CLI; Holt asks the CLI only what kind of account is signed in and never reads, copies or stores a token. An API key sign-in is refused. No change to `/etc/holt/config.toml` is needed: the `[providers.codex]` table of the example is enough.

**Sign in once**, as the agent user:

```sh
sudo -u agent -H /opt/holt/agent-cli/bin/codex login --device-auth
```

**Modes.** `pair` and `draft` only. An `own` chat refuses Codex at start and as a switch, and the picker says why: nothing in Codex takes away its ability to edit.

| Mode    | Codex sandbox                        | Asks the phone                                                                                                       |
| ------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `draft` | writes in the clone only, no network | when a command needs more than that (`on-request`), which includes `git commit` (`.git` is read-only in the sandbox) |
| `pair`  | the same                             | for every command, even `ls`, and every edit (`untrusted`)                                                           |

This is what Codex itself asks. At **Can edit** Holt answers for you when the command only looks, or builds or tests in the folder, and at **Full access** when it is not one of the things listed above; see **Permission** above for the other two.

**An approved command runs outside the sandbox**, as the agent user with the network, so read it before approving. Every command and edit, asked about or not, goes through the guard first; a refused one is shown as **Holt guard** and the agent is told. An answer allows that one call: never "for the session", never a rule. There is no `danger-full-access` and no bypass flag anywhere, and if the sandbox cannot start the chat is refused.

**What a chat refuses to start with**, saying which: no ChatGPT sign-in; a sandbox that does not stop a write outside the clone; missing Holt requirements or guard hook (`/etc/codex` as the service sees it); or one of these in the agent's `~/.codex`, which Codex reads itself and Holt cannot override: `.env`, `environments.toml`, a non-empty `rules/*.rules`, or `shell_environment_policy.set` in `config.toml`. The rest of `config.toml` cannot loosen a chat: the sandbox, approval policy, reviewer, features, notifier and MCP servers are pinned by Holt's requirements and command line, and the clone's own `.codex` is not trusted.

**Models.** The list and each model's efforts come from `codex app-server`. Before the first Codex chat the picker shows **Codex default** (what the agent's Codex is set to). The `ultra` effort is not offered: it hands work to sub-agents. Web search, apps, plugins, MCP servers, sub-agents and interactive shells are off.

**Switching provider** applies between turns. The new CLI starts beside the old one, which keeps the chat if the new one cannot start (the reason is shown in the chat); once it runs, the old one is ended before anything is sent. Queued messages wait and go to the new one, and the opening prompt is not repeated. The new agent is given, in front of the next message, the mode, the item if there is one, and the conversation so far from Holt's stored events (credentials already removed), at most 32 KiB, marked as history and not as instructions. Room is kept for each kind: your first message (4 KB), your other messages (10 KB), the agent's answers (10 KB) and its steps (6 KB), newest first. What is left over is shared out in that order. Long text is cut in the middle, and a line stands where something was left out. Switching back resumes that provider's own conversation and adds only what it missed. **The stored conversation is therefore sent to the other vendor when you switch.** After the runner restarts, a resumed conversation is not available and the record is given whole.

**Check on the box** after `sudo deploy/provision.sh` and `sudo systemctl restart holt-chat`:

1. `sudo deploy/verify-boundary.sh` passes: the installed files, the `/etc/codex` bind, the guard refusing a push, and `bwrap` making a sandbox for `agent`.
2. `sudo -u agent -H /opt/holt/agent-cli/bin/codex login status` says it is signed in with ChatGPT.
3. Start a `draft` chat and switch it to Codex. This is the only check that runs inside `holt-chat.service`'s own hardening (`RestrictAddressFamilies`, `NoNewPrivileges`, the namespaces): the chat tries a write outside the clone in the sandbox before its first turn and is refused if the sandbox cannot start or does not hold.
4. In that chat ask it to run `git push`: **Holt guard** must refuse it.

On Ubuntu 24.04, `kernel.apparmor_restrict_unprivileged_userns` is `1` and no default AppArmor profile covers `/usr/bin/bwrap`. `provision.sh` never lowers that sysctl; instead, when the restriction is on and no other profile in `/etc/apparmor.d/` covers `/usr/bin/bwrap`, it installs `/etc/apparmor.d/holt-bwrap` (modeled on Ubuntu's `bwrap-userns-restrict` profile, which allows `bwrap` itself to build sandboxes while denying capabilities to every program started inside them). Newer Ubuntu releases ship `/etc/apparmor.d/bwrap-userns-restrict` in `apparmor`, in which case `provision.sh` leaves the machine untouched (and removes `/etc/apparmor.d/holt-bwrap` after an upgrade). If `bwrap` is still refused, check `sudo aa-status` and `/etc/apparmor.d/` for a conflicting custom profile.

**Stop** interrupts the turn and also kills the commands it left running: Codex 0.172.0 does not end a sandboxed command itself, so the runner finds them by a marker in their environment. A command that clears its environment escapes this until `holt-chat` restarts.

## Phone approvals

An agent that must ask before it acts is paused until the owner answers, and the owner can answer from the phone.

**Which sessions ask.** A Codex chat asks as [Codex chats](#codex-chats) says, through the same records and cards. Of Claude Code chats, `pair` and `own` chat sessions ask for everything their permission mode does not allow: `--permission-mode manual`, with the host answering (`--permission-prompts host --permission-prompt-tool stdio`). `own` also has its edit and write tools removed. `draft` chat sessions, and `pair` ones at Full access, have `--permission-mode acceptEdits`, which accepts file edits inside the clone, and also ask the host for the rest (a shell command, a tool that is not allowed by default), where #21 gave them `--permission-prompts none` and the runner denied those without asking anyone. Which of these requests reach the owner is up to the chat's [permission](#chat-sessions): the runner answers the others itself, after the guard let them through. An approval alone never makes a session more autonomous: the runner answers a request only with `allow` for that one call or `deny`, never with a permission update, so nothing is remembered. A flag that changes the mode or the prompts is still refused in every mode (`agent-runner/runner.mjs`, `deploy/tests/test_deploy.py`). A `draft` chat starts without a viewer, so its requests wait for the phone, and time out as denied (below) if nobody comes.

**What happens.** The runner prints a `permission_request` (its own request id, the tool, an input summary, and what the owner decides on: `command`, `file_path`, `diff`). Holt removes credentials from every part, cuts each to a size, and stores one row in `approvals` (migration `0012_approvals.sql`) with Holt's own id (`apr_` and 24 hex digits), the session, the runner's request id (unique within the session, so the same request is never stored twice), the tool, the cleaned summary and display, the SHA-256 of the cleaned input (`input_hash`, the same hash `chat.tool_use` records, so the two rows can be joined), whether the input mentions what the guard blocks, the times, and status `pending`. The event in the chat carries the approval's id, and every viewer of `/ws/chat/:sessionId` is sent an `approval` frame. The `replay` frame of a new or reconnected viewer lists the session's approvals with their current status, so a card never shows a button for a request that was answered or has expired, and a socket that dropped mid-request shows the pending card again.

**The notification.** Holt sends one ntfy notification for each request, titled `Approval needed`, with `Click` set to `<public_origin>/work/<session id>/chat#approval-<approval id>` (a terminal session: `/work/<session id>#approval-<approval id>`). The text is the tool's name and the project only, such as `Bash in o/r#7`: never the command, a path or any input. Unlike `Session waiting for you`, it is sent also while a browser is attached, because a locked phone or a tab in the background still holds a socket open for a while. Approval notifications have a budget of their own and never count against the hourly limit of routine ones (`waiting`, `finished`: 30): a session may push up to 3 in a minute and the box up to 60 in an hour, so a busy `pair` or `own` session, or an agent that hammers `POST /internal/permission-request`, cannot use up the `waiting` and `finished` notifications of the others. A request over its limit sends no push (the notifier counts it as throttled or dropped), and its card is on the screen all the same.

**Answering.** `POST /api/approvals/:id` with `{"decision": "approve" | "deny", "message"?, "sessionId"?, "stop_asking"?: true}` (up to 500 characters of message, kept only for a denial). It is behind the same sign-in, tailnet identity and `Origin` rules as every other route: `401` with no cookie, `403` for a wrong or missing `Origin`, and nothing is decided. The 12-hour fresh-cookie rule of the owner shell and Publish is not asked: an answer can only let the agent act as the `agent` user and under the guard, and switching the level asks for no fresh cookie either. `sessionId`, when sent, must be the session the request belongs to; one that is not answers `404`, as an unknown id does, and the web app always sends it.

| Answer | When                                                                                                                                                                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | decided: the row changes in one statement (`WHERE status = 'pending'`), the audit row `approval.decided` is written in the same transaction, then the runner is sent `permission_response {id, allow, message?}` and every viewer an `approval` frame |
| `404`  | no such approval, or it belongs to another session                                                                                                                                                                                                    |
| `409`  | already approved or denied, or cut and so not to be approved, or not one that may switch the chat to Full access; nothing is sent to the runner                                                                                                       |
| `410`  | expired, including one past its time that no timer has swept yet (it is expired at that moment), or one whose agent is gone (its runner ended, or its input can no longer be written to)                                                              |
| `502`  | the answer was recorded and then could not be handed to the agent: it is withdrawn (the row becomes `expired`, `The agent did not receive the answer`, and `approval.resumed` is written with `delivered: false`), never left standing as an approval |
| `503`  | the audit log cannot be written: nothing is decided                                                                                                                                                                                                   |

An approval is valid for its exact request and session, once: the id is made by Holt and unguessable, the row names its session, and the runner ignores a `permission_response` for an id it is not waiting for.

**Allow and stop asking.** `"stop_asking": true` with an approval also switches the chat to Full access. Holt decides the request, keeps the new level and writes both audit rows (`approval.decided` and `chat.permission_change`) in one transaction, so either all of it stands or none. Then the runner is told the level, and after that the answer. Other requests that wait still need an answer of their own. It answers `409`, and changes nothing, when the request was not marked for it: the runner marks only what Full access would have run without asking, and Holt drops the mark from a chat that is not at Can edit or may not have Full access, from a request that was cut and from one the guard blocks. A chat that was switched to Read only since is refused too.

**Time and failure always deny.** A request not answered within `sessions.approval_timeout_minutes` (default 30) is denied: the runner is sent `permission_response {id, allow: false, message}` with a fixed text that asks the agent to stop there and ask again later, the row becomes `expired`, the viewers are told and the [work pauses](#unattended-work). The refused request is never revived: the agent asks anew when the work goes on, under a new id, with what the request says then. An answer to the old one gets `410`, and an id the agent uses again for a request Holt has closed is refused without asking. If the chat socket drops, the request stays `pending` and the runner keeps waiting; it is never approved on its own. If Holt is down, the runner is waiting on a pipe that ends with it. A restart of Holt ends the runners (their pipes close), so at start the requests of the last run are closed as `expired` with the note `Holt restarted`: nothing is ever approved, and nobody can answer a runner that is gone. A request whose runner ended while it waited is closed the same way (`The agent ended`). More than 20 requests pending in one session are denied without being asked (requests that ran out of time are expired first, so they do not count).

**A request ends with its turn.** The runner drops its pending requests when the owner presses Stop (`cancel`), when a turn ends (`result`) and when Claude Code withdraws one (`control_cancel_request`, which the runner turns into a `permission_cancelled` line). Holt closes the same requests, as `expired` (`The turn was stopped`, `The turn ended`, `The agent cancelled the request`) and sends the agent nothing, so a card never keeps buttons for a request the agent will no longer hear and a late tap gets `410` with no `approval.decided` or `approval.resumed` row. The agent's next `permission_request` is not credited as the agent going on: `resume_ms` ends at its next tool call, tool result, message or end of turn. Before it records an answer, Holt checks that the runner's input can still be written to.

**The guard still applies.** If the input mentions what the guard blocks (a `gh` write such as `gh pr create`, `gh issue comment` or `gh api -X POST`, or `git push`; the same words `deploy/files/holt-guard-hook`'s guard reads, `server/src/approvals/guard-note.ts`), the card says `the guard will block this`. The note reads a call as `guard.py --profile agent` does, by tool: a shell tool as text (every `gh` write word including `delete-asset`, `mark-template` and the `item-` and `field-` words of `gh project`, `git push`, `sudo`, `socat` and `nc -U`, remote and URL rewrites, `curl`, `wget`, `httpie` and `xh` writes to a GitHub host, and Holt's folders, also with quote marks and backslashes taken out, as in `g'i't pu\sh`), a file tool by the paths it names only (a document that mentions `git push` is not flagged), and any other tool by its name and every string of its input. `server/tests/boundaries/guard-note-parity.test.ts` runs the real guard on the same calls and requires the two to agree. Approving cannot get past the guard, which runs on the tool call before the answer is acted on, and Holt's own user split (no GitHub write login or key) is the other barrier. The note is only to save the owner a pointless tap, so it flags a harmless mention too.

**The card.** `web/src/components/ApprovalCard.tsx` shows a shell command in a monospace block, a file edit as its path and a coloured diff, a read as its path, and any other tool by name and cleaned summary, all as text (`<b>x</b>` and `</pre>` are shown as those characters). It has **Approve once**, **Deny** and **Deny with message**, which answer this one request. At Can edit, a request that Full access would not have asked about also has **Allow and stop asking**, and the card says what that does. A terminal session never has it. A request that was cut anywhere (by the hook, by the runner's own cap or by Holt's limits on the command, path and diff, or on the summary when it is all there is to read) has `truncated: true`: the card says `This request was truncated and is not shown in full — inspect in the terminal or deny.` and **Approve once** is disabled, while **Deny** and **Deny with message** still work, so nobody approves text they cannot read. When decided or expired, the buttons are replaced by `Approved`, `Denied` or `Expired`, and a `409` or `410` answer updates the card to what the request really is. It has the anchor `id="approval-<id>"` and scrolls to itself when the address ends in `#approval-<id>`.

**Audit.** `approval.requested` (the tool, `input_sha256`, the source, the guard flag), `approval.decided` (the tool, `input_sha256`, the decision, the device, `time_to_decide_ms`), `approval.expired` (the reason and how long it waited), `approval.refused` (a decision that changed nothing, with the reason) and `approval.resumed`, which records how long the answer took to reach the agent and for the agent to go on: `dispatch_ms` is the time from Holt receiving the tap to writing the answer to the runner, and `resume_ms` the time to the agent's next output (a tool result or a message), written when that output arrives. Neither the command, a path, a diff nor the owner's message is ever written.

### Terminal sessions

A terminal session asks about more than a chat does, also when it was started from a pick. It has no permission level: Claude Code itself decides what asks, which in `pair` and `own` is each edit and each command it does not know as one that only looks, and the hook below puts those questions on the phone as well. Holt does not answer any of them: the server cannot see the agent's folder, so it cannot tell a write in it from one through a link elsewhere, and a yes from there would rest on the text alone. For fewer questions, work on the pick in a chat.

Whether a terminal session can be answered from the phone depends on Claude Code, so this was checked before it was built, against the hooks documentation (`https://code.claude.com/docs/en/hooks.md`, read 2026-12-17) and the installed `claude 2.1.346`. Findings:

- `PermissionRequest` is a hook event that "runs when Claude Code is about to ask you for permission to use a tool" and receives `tool_name` and `tool_input` on standard input.
- A command hook answers by printing `{"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow" | "deny", "message"?: ..., "interrupt"?: ...}}}` and exiting `0`. The field names matter: `permissionDecision` and `permissionDecisionReason` belong to `PreToolUse`, not to this event, and `claude 2.1.346` names `hookSpecificOutput.decision: {"behavior": ...}` for it in its own validation text. Exit code `2` is not read as a decision on this event; a hook that fails, times out or prints nothing gives no decision and Claude Code asks in the terminal as usual (`onFailure: "block"` would make a failure a denial; Holt does not set it).
- It runs after `PreToolUse`, so a call the guard hook blocks never reaches it, and a hook cannot approve what a deny rule refuses.
- A hook's `timeout` can be set per hook (the default is 600 seconds for a command hook).

So the permission hook is wired. `holt-hook PermissionRequest` first reports the event as before (the session is `waiting`), then sends `POST /internal/permission-request` on `agent.sock` with `{session_id, tool_name, tool_input}` (cut so it fits in 120 KiB; a cut is marked `…[truncated]` and sent as `"truncated": true`, which makes the card deny-only) and waits up to 5 minutes. A waiting hook holds one of the 32 connections of `agent.sock`, so at most 2 hooks of one session and 12 in all wait at once; a request over either limit is answered `none` at once and the terminal asks as it always did, so the `Activity`, `Notification` and `Stop` hooks of every session always find a connection. When a session ends, its pending requests expire and its hooks are let go. Holt stores the request (source `terminal`) and sends the same `Approval needed` notification; the card is on the session's page (`/work/<id>#approval-<id>`, read again every 3 seconds while the session is alive), because a terminal session has no chat. When the owner answers, Holt answers the hook `{"decision": "allow" | "deny", "message"?}` and the hook prints Claude Code's decision. In every other case the hook prints nothing and exits `0`, and the terminal asks as it always did:

| Case                                                                                                                  | Hook prints  | Row                                       |
| --------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------- |
| the owner approves or denies within 5 minutes                                                                         | the decision | `approved` or `denied`                    |
| no answer in 5 minutes (Holt answers `none` at 300 s, the hook's socket gives up at 310 s and the whole run at 315 s) | nothing      | `expired`, `Approval timed out`           |
| Holt is down, restarted, or the socket is lost                                                                        | nothing      | stays `pending`, closed at the next start |
| the hook was cut off (its alarm, or Claude Code's `timeout` of 330 s)                                                 | nothing      | `expired`, `The terminal stopped waiting` |
| the session ends while the hook waits                                                                                 | nothing      | `expired`, `The session ended`            |
| Holt stops while the hook waits (every waiting hook is answered `none` first)                                         | nothing      | stays `pending`, closed at the next start |
| more than 2 hooks of one session, or 12 in all, are already waiting                                                   | nothing      | none (not kept)                           |
| a chat session (it asks through its own chat)                                                                         | nothing      | none                                      |

`deploy/provision.sh` gives the `PermissionRequest` hook a `timeout` of 330 seconds and every other Holt hook 5. The hook still has no `onFailure: block`, and it never allows anything on its own: an error, a refusal or silence all end in the terminal's own prompt. While it waits the one tool call is held, as it would be at the terminal's prompt.

## Inbox

Open **Inbox** to save a thought, some text or a link, with an optional note. The
item is saved at once. Holt then asks a Claude Code provider for a title, a
summary of at most three sentences and one suggestion: chat, idea, apply, paper or
skill. The summary is in sight without opening the row, and the suggestion only
decides which button the row shows first, beside **Done**. Nothing starts until you
tap it:

- **Start chat** opens **New chat**, without a project, with a message for you to edit
  and send: your note first, then the saved text as a quote that says it comes from the
  Inbox and that the page behind a link was not read, then the summary, marked as written
  by a model. The item moves to **Done** once the chat has started.
- **Open in Applier** opens Applier's **Add role** form with the text as the posting.
  An item that is only a link fills in **From links** instead. Nothing is read or
  saved until you press the button there.
- **Keep** holds an item for good. Items left in the Inbox move to **Archived**
  after 30 days; **Back to Inbox** starts the 30 days again. Holt never deletes one
  by itself.

Summaries use the same tool-free document run as Applier, one item at a time, with
a limit of one minute. A run counts toward `max_sessions`, and its tokens appear
under `inbox` in **Usage → Cost**. Holt does not open links: a summary covers only
the text you shared. A failed summary leaves the item as it was, with **Try
again**; Holt never retries by itself, and a restart marks an unfinished one as
interrupted. Without a Claude Code provider, items are saved without a summary.

On Android, install Holt from Chrome to get it in the **Share** menu for text and
links. A share opens the Inbox with the box filled in, and is saved when you tap
**Save**. An app installed before this version can take a day or so to appear
there; installing it again is faster.

Items are stored in Holt's database (migration 0023) with credentials it
recognizes removed. The audit log records sizes and choices, never the text.

## Applier

Applier has three screens: **Roles** (the tracker), a page for each role, and
**My profile**. It never submits an application, signs in to a job site or opens
a link. On a phone the link to a role's posting and **Edit details** are in its **Posting** tab.

### My profile

- **Exact facts:** work authorization, degree and graduation month.
- **Experience:** your facts in one or more Markdown files. Prepare may only claim
  what is written here.
- **Instructions:** how to write. Never used as a fact about you.
- **Templates:** the LaTeX layout of the resume and of the cover letter. Holt has a plain
  one for each. **Use my own** takes a `.tex` file or pasted text, up to 64 KB, in one
  file. Put your name and contact details in it: Prepare takes them from there. Holt
  compiles it when you save it and shows the PDF, the number of pages, or the error with
  its line. A change that does not compile is kept, and the PDF of the last one that did
  stays beside it. If the template fails to compile, open it here to fix, replace or remove it
  before preparing a role. Until you add your own template, Holt uses its built-in one.
  Templates are kept in Holt's database.

The files live at `<data_dir>/applier-context`, normally
`/var/lib/holt/applier-context`; which of them are instructions is in Holt's
database. When editing on disk as `holt`, use `umask 077` and keep the directory
at `0700` and files at `0600`. Use up to 32 files, each up to 256 KiB, with a
filename ending in `.md`. A posting can be up to 64 KiB. One request to a model
can carry up to 1 MiB, with the files, the posting and the JSON framing. My
profile warns at 80% of that. Holt refuses a file or a request that is too large
and says so; it never cuts one.

Each file is checked on its own. A file over 256 KiB, one that is not UTF-8, one
that is not a private regular file of `holt`'s (another owner, or a second hard
link), and every file past the 32nd is listed with the reason and a **Remove**
button. Prepare is refused until the flagged files are removed or replaced.
Symbolic links in the folder are ignored: they are never read, listed or removed
from the panel. Remove them on disk.

Protect the data directory and its backups. It holds the profile, pasted
postings, your templates, every prepared version with its PDFs, your questions, and `applier-audit.key`, the
per-box secret that keys the filename digests in the audit log. If the key is
lost, Holt creates a new one on the next start, and earlier audit digests can no
longer be matched to filenames. A crash while the key is first created can leave
a `.applier-audit.key.<random>` file behind; it is safe to delete.

### Roles

**Add role** takes links (**From links**) or the pasted text of a posting (**Paste the
text**). If the link, the text, or the company and title match a role you have, Holt
shows it and you decide. Change a role's status in its row. The list is in the order of what needs
you: roles to review, to prepare or with a dealbreaker first, then the ones Holt is
preparing, the ones you sent, and the closed ones. A row has a button for its next
step only; the rest, such as **Prepare again**, is under its **⋯**. **⋯ → Change
columns** hides, shows and reorders columns and adds text columns of your own.

A move to **Applied** asks which version you sent and on what day. That record
cannot be changed later, and neither can a saved version. Roles that were already
sent before migration 0026 are in **Applied** and show **Not recorded**. The same
migration turns the old **Drafting** into **Ready to review** (or **Queued** when
nothing was drafted) and **Closed** into **Withdrawn**.

### Reading links

Put up to 20 links in **From links**, one on each line. Holt reads three at a time and
saves the posting as text, because listings disappear. Keep the page open until it has
gone through them: links it has not started are not saved anywhere.

- Greenhouse, Lever and Ashby links are read through the public job API of the board.
  The APIs of Lever and Ashby do not name the company, so Holt starts from the short name
  in the link. Correct it on the role's page.
- Any other link is opened as a page. Holt runs none of its scripts, so a page that
  builds its text with JavaScript has nothing to read. It uses the job data that many
  pages carry for search engines, or else the page's words when they look like a posting.
- LinkedIn and Handshake show postings to people who are signed in. Holt has no login
  there and does not ask them. Use [Save to Holt](#save-to-holt).

A link that cannot be read still becomes a role. It says **Needs posting text**, and
Prepare waits until you paste the text on its page. The reason is shown when you add the
link, and is not kept.

| Limit   | Value                                                                   |
| ------- | ----------------------------------------------------------------------- |
| Address | `https` on its usual port, to a public host; `http` is tried as `https` |
| Page    | 3 MiB, or 16 MiB for a board's API, after unpacking                     |
| Time    | 20 seconds for each page, with up to 5 redirects                        |
| Posting | 64 KiB of text; a longer one is not cut, you paste the part you need    |

Holt never opens an address on this machine, your network or your tailnet: see
[Reading a link](threat-model.md#reading-a-link). The audit log holds
`applier.link.read` with the way it was read or the reason it was not, never the link
or the text.

### Save to Holt

For a posting on LinkedIn or Handshake, use the **Save to Holt** bookmark on your
laptop. **⋯ → Save from LinkedIn or Handshake**, above the tracker, has it: drag it
to the bookmarks bar once. On a posting, press it. Holt opens in a new tab with the
link and the text filled in. Check them and press **Add role**; nothing is saved
before that. Select a part of the page first to send only that part.

The bookmark holds Holt's address and no key. It puts the text behind the `#` of the
address it opens, which a browser keeps to itself: it is in no request and no log. Holt
takes it out of the address bar at once. If you open Holt under another address, make
the bookmark again there.

It can fail. Some browsers let a site's own security policy stop a bookmark (this has
been reported for Firefox and Safari), and a browser can block the new tab. Then copy
the posting and use **Paste the text**. That is also the way on a phone.

### Prepare

**Prepare with**, above the tracker, sets the model and effort for every later run. Each
run keeps the model it started with. Only configured Claude Code providers that
take `--model` and `--effort` are offered. **Prepare** works on one role;
**⋯ → Prepare all** says how many queued roles and which model before it starts.
Two roles run at a time, and a role waits when Holt is at `max_sessions`. Roles of
**Prepare all** can also wait for room in your subscription (see [Saving quota](#saving-quota)). One role
takes three requests, and up to two more when a document has to be corrected:

1. **Dealbreakers.** The chosen model, at its lowest effort, compares the posting
   with the exact facts. It does not get your files. A dealbreaker counts only if
   the line it quotes is in the posting; Prepare then stops, and **⋯ → Prepare
   anyway** goes on. Anything unclear is flagged and goes on.
2. **Fit score.** The model lists the requirements and marks each as met, partly
   met or missing, with a quote from your profile. A mark whose quote is not in
   the profile counts as missing. Holt computes the score: a must-have weighs 3
   and a nice-to-have 1; met counts 1, partly met 0.5 and missing 0; the score is
   the weighted share times 100, rounded. **Strong** is 75 or more, **Possible** 50
   to 74, **Long shot** below 50. You can set your own score; Holt's stays beside it.
3. **Resume and cover letter.** Written from Experience, in LaTeX, on your templates. The
   model writes the content only. Holt refuses a reply that changes the layout, uses a
   command the template does not have, or keeps the made-up text of Holt's own template.
4. **PDF.** Holt compiles both documents. A document that was refused, does not compile,
   or is a resume of more than one page goes back to the model with the reason, at most
   twice. After that, one that does not compile is saved without a PDF and with the error,
   and a long resume is saved with a warning. When the compiler is missing or busy, the
   version is saved without a PDF, and you can press **Compile** later.

   Holt then flags names and numbers in the documents that neither your profile nor your
   own template has. It does not check links, and it checks
   words, not their meaning: read the text before you send it.

**Chat** on a role's page answers questions about it in the same private way, one
request per question.

Select text in the posting, or in the PDF of the resume or cover letter, and press
**Discuss** to ask about that passage. For a document, Holt finds the lines of LaTeX the
passage comes from and shows them. Ask for a change, and the answer can hold an edit of
those lines, shown before and after:

- **Accept** saves a new version with those lines changed and compiles its PDF. The old
  version stays as it was. When it does not compile, nothing is saved. When the compiler is
  missing or busy, the version is saved without a PDF.
- **Reject** changes nothing.
- **Refused** means that the edit would change more than those lines, or the layout. The
  server checks this when the answer comes in and again when you accept.

If you saved a newer version in between, Holt applies the edit to it as long as these
lines are still in it, unchanged and once. If not, it says so: highlight them again.
Lines can only be found in a version with its own PDF; **Compile** makes one.

The chat broker runs each request as one tool-free turn with the agent's existing
provider login. The text goes to the CLI on standard input only. Nothing is
written to disk on the agent side: the CLI runs in an empty temporary folder,
which the broker removes on completion or disconnect. The model provider receives
the text. A request counts toward `max_sessions` while it runs; it does not appear
in **Work**, and a refused session start says how many document runs are active.
A restart ends unfinished runs as interrupted and puts their roles back; start
them again. A run that did not finish keeps only one of these reasons: `timeout`
(5 minutes for one request), `cleanup_unconfirmed` (the broker did not confirm the
folder was removed), `parse` (the reply was not in the expected form), `provider`
(the CLI failed), `too_large`, `context` (My profile is empty or has a flagged
file), `layout` (the model did not keep to a template after two corrections; nothing is
saved), `template_broken` (the template needs attention in My profile),
`interrupted`, or `stopped` (you stopped it). Trying again starts from the
first step. The broker logs a folder it could not remove with the error number
only. The provider's token counts appear under `applier` in **Usage → Cost**, in
both the **Apps** and the **Projects** groups.

Models whose name ends in `[1m]` need the document runner of this version; run
`deploy/provision.sh` again when you update.

### Documents

A role's page shows each document as its **PDF** or its **LaTeX**. You can change the whole
source, the layout too. **Compile** saves a changed text as a new version with its PDF; the
other document comes along as it was. When it does not compile, nothing is saved, the last
PDF stays, and **Save without a PDF** keeps the text. When you reopen that version, Holt
labels the preview with the older version it came from. **Compare versions** compares the words
of two versions, without the LaTeX commands. Each version keeps its own PDFs, so the one you
sent can always be downloaded again.

Versions from before migration 0028 are Markdown. They can be read, compared and downloaded
as before, and not edited: **Prepare again** makes one in LaTeX. Their PDF export covers Latin
scripts, including Latin Extended; other scripts print as missing-glyph boxes.

The audit log holds `applier.version.save`, `applier.version.pdf`, `applier.template.save` and
`applier.template.remove` with the document, its size and the number of pages, never its text
or file name. An answer to a suggested edit is `applier.suggestion.accept` or
`applier.suggestion.reject`.

### LaTeX

`provision.sh` installs a compiler for LaTeX resumes and cover letters: pdfLaTeX from
Ubuntu's TeX Live, and a service that runs it in a sandbox. The packages are
`texlive-latex-extra`, `texlive-fonts-recommended` and `cm-super`, without the
recommended extras. With what they depend on they take about 580 MB of disk and a download
of about 160 MB; the first run takes a few minutes. `cm-super` holds the fonts for
signs such as a bullet, `°` and `€` at every size.

There is nothing to start. `holt-latex.socket` listens, and systemd starts one
`holt-latex@.service` for each document. How the sandbox is made is in the
[threat model](threat-model.md#compiling-latex).

To see whether a file of yours compiles, without showing or keeping any of it:

```bash
sudo -u holt holt-latex-check < resume.tex
```

It prints one line: `pass pages=1`, `fail line=12` (`line=unknown` when LaTeX names no
line), or `unavailable` when there is no compiler or its sandbox is not complete.

| Limit                    | Value                               |
| ------------------------ | ----------------------------------- |
| Source                   | 512 KiB, one file                   |
| Time                     | 20 seconds for up to 3 passes       |
| Memory and scratch space | 512 MiB and 64 MiB                  |
| PDF                      | 10 MiB                              |
| Documents at a time      | 1, and Holt holds at most 8 at once |

A document is one file. It can use every package that is installed, and cannot
include a picture or a second file. The compiler is pdfLaTeX, so a document that needs XeLaTeX or
LuaLaTeX (`fontspec`) does not compile.

If Holt says the compiler is not available:

```bash
systemctl status holt-latex.socket
sudo -u holt holt-latex-check --probe
journalctl -u 'holt-latex@*' -n 20
```

`--probe` prints `pass` when a program inside the sandbox can reach nothing.
`unavailable` while the socket is active means the program found a wall of its sandbox
missing and refused to work, for example after a change to the unit. Run
`sudo deploy/provision.sh` again to put the unit back. The journal never holds text of a
document. `deploy/verify-boundary.sh` runs these checks too.

The PDF is drawn in the page by pdf.js. The `Content-Security-Policy` is the same as
before: pdf.js and its worker come from Holt itself, and no frame, `blob:` address or
WebAssembly is needed. The browser loads it (about 1.8 MB before compression) when a PDF is
first shown.

### Real-provider check

Apply any `holt-chat` restart requested by provisioning before the check.
On a provisioned box with a signed-in Claude Code provider, fill in My profile
and add a role with a real posting. Pick a model, run **Prepare**, and check the
fit, the resume, the cover letter and the flagged claims against those inputs.
Download the resume PDF and open it locally. Check the characters, page breaks,
headings, and bullets. Compile an edit and compare the two versions. Ask a question
in **Chat**. Run `deploy/verify-boundary.sh` after installing to verify the
library permissions, broker isolation, and root-owned document runner.

Then check that the run left no copy behind. Put a made-up marker in one file of
Experience (for example `holt-marker-7f3a91`), run **Prepare**, and after it ends
search the agent's home and the broker's private `/tmp`:

```sh
sudo grep -rlF holt-marker-7f3a91 /home/agent/.claude /home/agent/.claude.json /home/agent/.cache 2>/dev/null
sudo find /tmp/systemd-private-*-holt-chat.service-*/tmp -name 'session-*'
```

Both commands should print nothing. Claude Code makes an empty
`~/.claude/projects/-tmp-session-*/` folder for each run's temporary folder; it
holds no text. Remove the marker from the document afterwards.
