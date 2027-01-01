# Upgrade Holt

This is for a Holt that [install.sh](install.md) set up.

## Upgrade

On the machine, as your own user:

```bash
holt upgrade
```

It finds the latest release, says what it will change and asks before it starts.
It downloads the release and checks it against its `.sha256`.

**From 0.2.3 or older**, which has no `holt` command, or for a particular release:
download its `holt-<version>-linux-x64.tar.gz` and `.sha256` into one folder on the
machine, then:

```bash
sudo /opt/holt/app/deploy/upgrade.sh holt-<version>-linux-x64.tar.gz
```

Either way, it checks the file against its `.sha256` and its name before it stops
anything, and refuses an older version than the one installed. If Ubuntu is
installing its own updates, it waits for them while Holt keeps running. Then it:

1. stops Holt (open pages lose their connection for a minute or two);
2. backs the database up into `/var/lib/holt/backups`;
3. runs the new release's `provision.sh`;
4. puts the new app in `/opt/holt/app`, applies its database migrations and
   starts it;
5. runs `holt-admin check`.

It ends with `Holt <version> is running` and the name of the backup.

Agent sessions and chats keep running: they are in services of their own. If
`provision.sh` changed one of those services, it says so under "Needs your
attention", with the command that restarts it, which ends the sessions in it.

### When an upgrade fails

If any step fails, or the upgrade is stopped (Ctrl-C, a lost SSH session), it
puts back the old app, the old database from the backup and the old release's
`provision.sh`, starts Holt again and says:

```text
upgrade: Holt <old version> is running again, with the database as it was before the upgrade.
```

The database comes from the backup because migrations only go forward: the old
app cannot open a database the new one changed. Anything written between the
backup and the failure, which is only what the failed release itself wrote, is
in a second backup that the restore makes. The release that failed stays in
`/opt/holt/app.failed` for a look until the next upgrade.

If the machine crashed or lost power during an upgrade, run the same command
again: it rolls back first, then asks you to run it once more to upgrade.

It checks for room on the disk and for the network before it stops Holt, and
stops with what to do when either is missing.

## Back up and restore

`holt-backup.timer` backs the database up once a day. Each backup is a file
`/var/lib/holt/backups/holt-<UTC time>.db`, mode `0600`, owned by `holt`, and
the last 7 are kept. Back up by hand at any time, also while Holt runs:

```bash
sudo -u holt holt-admin backup     # prints the new file's path
sudo ls -l /var/lib/holt/backups
```

A backup holds the database only: no token is ever in it
(`verify-boundary.sh` checks every backup for one). To keep a copy elsewhere,
copy the file somewhere only you can read. It holds your chats, Applier's
roles, postings and prepared versions, and the audit log.

To restore one, stop Holt first (and `holt-local.socket` too if
[local browser access](operations.md#use-a-browser-on-this-computer) is on, so a
browser tab cannot wake Holt up while the database is being replaced):

```bash
sudo systemctl stop holt-local.socket holt
sudo -u holt holt-admin restore /var/lib/holt/backups/holt-<UTC time>.db
sudo systemctl start holt-local.socket holt   # omit holt-local.socket if local browser access is off
```

`restore` refuses while Holt runs, checks that the file is a sound Holt
database, and backs up the database it replaces first, so a restore can be
undone the same way. Restore a backup only into the same release that made it,
or an older backup into a newer release (which migrates it when it starts).

The files outside the database are not in a backup: `/etc/holt` (the config and
tokens), `/var/lib/holt/applier-context` (Applier's documents) and
`/var/lib/holt/applier-audit.key`, the agent's
logins in `/home/agent`, and the clones in `/srv/agent/oss-contrib`. Copy those
yourself if you need them on another machine.
