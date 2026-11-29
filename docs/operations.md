# Operating the Holt server

This page covers installing, running, checking and stopping the Holt server on
the mini PC. Setting up the box itself (users, firewall, Tailscale, ntfy) is in
[deploy/README.md](../deploy/README.md).

## What gets installed

| Path                                 | Owner       | Mode   | What it is                                                         |
| ------------------------------------ | ----------- | ------ | ------------------------------------------------------------------ |
| `/etc/systemd/system/holt.service`   | `root`      | `0644` | the unit, from `deploy/systemd/holt.service`                       |
| `/usr/local/bin/holt-admin`          | `root`      | `0755` | runs `/opt/holt/app/server/dist/cli.js`                            |
| `/opt/holt/app/`                     | `root`      | `0755` | the built app. `holt` can read it but cannot change it             |
| `/etc/holt/config.toml`              | `root:holt` | `0640` | the config file                                                    |
| `/var/lib/holt/holt.db`              | `holt`      | `0600` | the SQLite database (plus `holt.db-wal` and `holt.db-shm`, `0600`) |
| `/run/holt/web.sock`                 | `holt`      | `0600` | the web socket, reached through `tailscale serve`                  |
| `/run/holt/agent.sock` (later issue) | `holt`      | `0660` | the agent hook socket, added with the agent hooks issue            |

The server listens on Unix sockets only. In production it opens no TCP port.
`tailscaled` runs as root, so it can still connect to a socket owned by `holt`
with mode `0600`. The `agent` user cannot.

## Install

Run these from a checkout of the repository on the mini PC.

1. Run the provisioning script. It installs the unit and `holt-admin`, creates
   `/opt/holt/app`, and does not start anything:

   ```bash
   sudo deploy/provision.sh
   ```

2. Create the config file. Set `public_origin` to the exact address you open
   Holt at (`https://<box>.<tailnet>.ts.net`, no trailing slash):

   ```bash
   sudo install -o root -g holt -m 0640 server/config.example.toml /etc/holt/config.toml
   sudo -e /etc/holt/config.toml
   ```

3. Build the app and copy it into place. The copy belongs to root, so the
   `holt` user cannot modify its own code:

   ```bash
   pnpm install --frozen-lockfile
   pnpm -r build
   sudo rsync -a --delete --chown=root:root --exclude /.git --exclude /web ./ /opt/holt/app/
   ```

4. Check the setup, then start the service:

   ```bash
   sudo -u holt holt-admin check
   sudo systemctl enable --now holt
   ```

To update later, repeat step 3 and run `sudo systemctl restart holt`. Pending
database migrations run when the server starts. You can also apply them without
starting the server with `sudo -u holt holt-admin migrate`.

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
sudo ss -ltnp | grep -i holt                                    # prints nothing
sudo ss -lxp | grep holt                                        # shows /run/holt/web.sock
```

Every log line is JSON. Each request has a `reqId`. The `Cookie` and
`Authorization` headers, and any field named `token`, `secret`, `password` or
`code`, appear as `[Redacted]`. The query string is never logged.

`GET /api/status` (version, uptime, database state) answers `401` to everyone
until sign-in exists (#6).

## Check

`holt-admin check` runs as the `holt` user and prints one line per check:

```text
PASS config: /etc/holt/config.toml is valid
PASS data_dir: /var/lib/holt is writable
PASS database: holt.db opens, schema version 1, mode 600
PASS web_socket: a socket can be created in /run/holt
PASS agent_socket: a socket can be created in /run/holt
```

The database check also applies pending migrations and runs
`PRAGMA quick_check`. The socket checks create a short-lived socket next to the
real one, so they are safe while the service is running. If `/run/holt` does not
exist (the service has not started yet, so systemd has not created it), the
socket checks print `SKIP` instead of `PASS`.

| Exit code | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| `0`       | every check passed or was skipped                                        |
| `1`       | a check printed `FAIL`                                                   |
| `64`      | bad command line                                                         |
| `78`      | the config file is missing or invalid (one line per problem on `stderr`) |

The server itself also exits with `78` on a bad config. The unit does not
restart it in that case (`RestartPreventExitStatus=78`), because restarting
cannot fix a config file.

## Stop

```bash
sudo systemctl stop holt
```

On SIGTERM or SIGINT the server stops accepting connections, waits up to 10
seconds for open requests, closes the database and exits with `0`. An idle
server stops in well under a second. Afterwards the database should be intact:

```bash
sudo -u holt sqlite3 /var/lib/holt/holt.db 'pragma integrity_check'   # ok
```

## Config reference

`/etc/holt/config.toml`, or the file named by `$HOLT_CONFIG`. Unknown keys are
an error. A bad file prints one line per problem and exits with `78`.

| Key                     | Default                | Notes                                                          |
| ----------------------- | ---------------------- | -------------------------------------------------------------- |
| `public_origin`         | required               | exact origin browsers use: `https`, no path, no trailing slash |
| `data_dir`              | `/var/lib/holt`        | absolute path. Holds `holt.db`                                 |
| `log_level`             | `info`                 | `fatal`, `error`, `warn`, `info`, `debug` or `trace`           |
| `listen.web_socket`     | `/run/holt/web.sock`   | absolute path, at most 107 bytes                               |
| `listen.agent_socket`   | `/run/holt/agent.sock` | must differ from `web_socket`. Not served yet                  |
| `listen.dev_tcp`        | `""`                   | development only, see below                                    |
| `owner.tailscale_login` | `""`                   | used by the sign-in issue                                      |

`listen.dev_tcp` is refused (exit `78`) unless `HOLT_DEV=1` is set, unless the
value starts with `127.0.0.1:`, and whenever `NODE_ENV=production`. The unit
sets `NODE_ENV=production`, so it can never be used on the mini PC.

## Local development

```bash
cat > /tmp/holt-dev.toml <<'EOF'
public_origin = "http://localhost:5173"
data_dir = "/tmp/holt-dev"
[listen]
web_socket = "/tmp/holt-dev/web.sock"
agent_socket = "/tmp/holt-dev/agent.sock"
dev_tcp = "127.0.0.1:8787"
EOF
mkdir -p /tmp/holt-dev
HOLT_DEV=1 HOLT_CONFIG=/tmp/holt-dev.toml pnpm --filter @holt/server dev
HOLT_CONFIG=/tmp/holt-dev.toml pnpm --filter @holt/server admin check
```

## systemd hardening

The unit sets `User=holt`, `UMask=0077`, `ProtectSystem=strict`,
`ProtectHome=yes`, `PrivateTmp=yes`, `ProtectKernelTunables=yes`,
`LockPersonality=yes` and `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`,
with `ReadWritePaths=/var/lib/holt`.

`NoNewPrivileges` is deliberately not set. Holt reaches the `agent` user with
`sudo agentctl` (#2), and `NoNewPrivileges=yes` would stop `sudo` from working.
The sudoers rule limits `holt` to that one program.

`StateDirectoryMode=0700` keeps `/var/lib/holt` private. Without it, systemd
would use its default of `0755`.

### Output of `systemd-analyze security holt.service`

**To be filled from the mini PC.** This needs the installed unit and the real
systemd, and the account that builds the repo has no `sudo`. After the first
successful start, run the command below, paste the complete output into the
block, and add the date and the output of `systemctl --version | head -1`.

```bash
systemd-analyze security holt.service
```

```text
(not recorded yet)
```
