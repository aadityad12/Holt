#!/usr/bin/env bash
# Upgrades a Holt that deploy/install.sh set up to a newer release:
#
#     sudo /opt/holt/app/deploy/upgrade.sh holt-<version>-linux-x64.tar.gz
#
# The file's .sha256 must be next to it. It stops Holt, backs the database up,
# runs the new provision.sh, puts the new app in place, migrates and starts it,
# and runs holt-admin check. If any of that fails, or it is stopped (Ctrl-C, a
# lost SSH session), it puts the old app and the old database back and starts
# them again. Migrations only go forward, so the database comes from the backup.
# After a crash or a power cut halfway, running it again rolls back first.
# docs/upgrade.md is the guide.
set -euo pipefail
umask 022

PROG=upgrade
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/install-common.sh
. "$SCRIPT_DIR/install-common.sh"

NEW_DIR=$APP_DIR.new
OLD_DIR=$APP_DIR.old
FAILED_DIR=$APP_DIR.failed
# Root-only path for provision.sh output if rollback fails.
ROLLBACK_LOG=$OPT_DIR/rollback-provision.log

# How far the upgrade got. Each stage is undone by rollback, from the last back.
#   1 Holt is stopped   2 the database is backed up   3 the new provision.sh ran
#   4 the new app is in place, and may have migrated the database
STAGE=0
BACKUP=''
OLD_VERSION=''
NEW_VERSION=''
LOCAL_SOCKET_ACTIVE=0

usage() {
  echo "usage: sudo deploy/upgrade.sh <holt-<version>-linux-x64.tar.gz>"
  echo "The .sha256 file from the release must be next to it."
}

save_state() {
  local tmp
  tmp=$(mktemp "$OPT_DIR/.upgrade-state.XXXXXX")
  printf 'stage=%s\nbackup=%s\nold=%s\nnew=%s\nlocal_socket=%s\n' \
    "$STAGE" "$BACKUP" "$OLD_VERSION" "$NEW_VERSION" "$LOCAL_SOCKET_ACTIVE" >"$tmp"
  sync "$tmp"
  mv -f "$tmp" "$UPGRADE_STATE"
}

set_stage() {
  STAGE=$1
  save_state
}

load_state() {
  STAGE=$(sed -n 's/^stage=//p' "$UPGRADE_STATE")
  BACKUP=$(sed -n 's/^backup=//p' "$UPGRADE_STATE")
  OLD_VERSION=$(sed -n 's/^old=//p' "$UPGRADE_STATE")
  NEW_VERSION=$(sed -n 's/^new=//p' "$UPGRADE_STATE")
  LOCAL_SOCKET_ACTIVE=$(sed -n 's/^local_socket=//p' "$UPGRADE_STATE")
  LOCAL_SOCKET_ACTIVE=${LOCAL_SOCKET_ACTIVE:-0}
  [[ $STAGE =~ ^[0-4]$ && $LOCAL_SOCKET_ACTIVE =~ ^[01]$ ]] ||
    die "$UPGRADE_STATE is damaged: see docs/troubleshooting.md, \"An upgrade was cut off\""
}

# Puts back what the stages changed, newest first. Ctrl-C cannot stop it.
rollback() {
  trap '' INT TERM HUP
  local ok=1 cli bring_socket=0
  echo
  say "rolling back to Holt $OLD_VERSION"
  stop_holt || ok=0
  if ((STAGE >= 4)); then
    # The old app is in $OLD_DIR once the first of the two moves happened.
    if [[ -d $OLD_DIR ]]; then
      if [[ -d $APP_DIR ]]; then
        rm -rf "$FAILED_DIR"
        mv "$APP_DIR" "$FAILED_DIR"
      fi
      mv "$OLD_DIR" "$APP_DIR"
    fi
    report app "back to $OLD_VERSION"
    systemctl stop holt-dictation.service >/dev/null 2>&1 || true
    # The new release's holt-admin, which has restore also when the old one is
    # from a checkout. restore never migrates.
    cli=$NEW_DIR
    [[ -d $cli ]] || cli=$FAILED_DIR
    if [[ $BACKUP == none ]]; then
      # There was no database before: the new release made this one.
      rm -f "$DATA_DIR/holt.db" "$DATA_DIR/holt.db-wal" "$DATA_DIR/holt.db-shm"
      report database "removed (there was none before)"
    elif [[ -n $BACKUP ]] && holt_admin "$cli" restore "$BACKUP"; then
      report database "back to $(basename "$BACKUP")"
    else
      ok=0
      report database "NOT restored"
    fi
  fi
  if ((STAGE >= 3)); then
    rm -f -- "$ROLLBACK_LOG"
    if (
      umask 077
      run_provision "$APP_DIR/deploy" "$(marker_get latex)" "$(marker_get owner)" "$(marker_get dictation)" >"$ROLLBACK_LOG" 2>&1
    ); then
      rm -f -- "$ROLLBACK_LOG"
      report provision "back to $OLD_VERSION"
    else
      ok=0
      report provision "FAILED (see $ROLLBACK_LOG)"
    fi
    # An older release's provision.sh may start holt-local.socket anyway; keep it off if it was off.
    if ((!LOCAL_SOCKET_ACTIVE)) && local_socket_active; then
      systemctl stop "$LOCAL_SOCKET" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf "$NEW_DIR"
  if ((LOCAL_SOCKET_ACTIVE)) && { ((STAGE < 3)) || local_socket_enabled; }; then
    bring_socket=1
  fi
  if start_holt "$bring_socket" && holt_admin "$APP_DIR" check >/dev/null 2>&1; then
    report service "running $OLD_VERSION"
  else
    ok=0
    report service "NOT running"
  fi
  if ((ok)); then
    rm -f "$UPGRADE_STATE"
    say "Holt $OLD_VERSION is running again, with the database as it was before the upgrade."
    [[ ! -d $FAILED_DIR ]] || say "the release that failed is kept in $FAILED_DIR for a look; the next upgrade removes it"
  else
    say "the rollback did not finish: see docs/troubleshooting.md, \"An upgrade was cut off\". The backup is $BACKUP. Running this script again tries once more."
  fi
}

on_exit() {
  local status=$?
  if ((status != 0 && STAGE >= 1)); then
    rollback
    exit 1
  fi
}

# tarball_version NAME: the version in a release file's name
tarball_version() {
  [[ $1 =~ ^holt-(.+)-linux-x64\.tar\.gz$ ]] || return 1
  local version=${BASH_REMATCH[1]}
  [[ $version =~ $VERSION_PATTERN ]] || return 1
  printf '%s\n' "$version"
}

# --- the upgrade ---------------------------------------------------------------

[[ $# -eq 1 && $1 != -* ]] || {
  usage >&2
  [[ ${1-} == -h || ${1-} == --help ]] && exit 0
  exit 64
}
TARBALL=$(realpath -e -- "$1" 2>/dev/null) || die "there is no file $1"
cd /
require_root_on_ubuntu
take_lock
require_managed_holt

if [[ -f $UPGRADE_STATE ]]; then
  load_state
  say "an earlier upgrade from $OLD_VERSION to $NEW_VERSION did not finish"
  if ((STAGE >= 1)); then
    rollback
  else
    rm -f "$UPGRADE_STATE"
  fi
  rm -rf "$NEW_DIR"
  [[ ! -f $UPGRADE_STATE ]] || die "fix the problem above, then run this again to finish rolling back"
  die "run this again to upgrade"
fi

if ! OLD_VERSION=$(release_version "$APP_DIR"); then
  [[ -f $APP_DIR/server/dist/index.js ]] ||
    die "there is no Holt in $APP_DIR: install one with deploy/install.sh first"
  # Set up from a checkout of the repository, before install.sh --adopt.
  OLD_VERSION="from a checkout"
fi

# Check the file before anything stops.
name=$(basename "$TARBALL")
NEW_VERSION=$(tarball_version "$name") ||
  die "$name is not named like a Holt release (holt-<version>-linux-x64.tar.gz)"
[[ -f $TARBALL.sha256 ]] || die "$TARBALL.sha256 is missing: download it from the same release page"
[[ $(wc -l <"$TARBALL.sha256") -eq 1 && $(awk '{print $2}' "$TARBALL.sha256") == "$name" ]] ||
  die "$TARBALL.sha256 does not name $name"
(cd "$(dirname "$TARBALL")" && sha256sum --check --strict --status "$name.sha256") ||
  die "$name does not match its checksum: download it again"
if [[ $NEW_VERSION == "$OLD_VERSION" ]]; then
  report upgrade "unchanged (Holt $OLD_VERSION is installed)"
  exit 0
fi
[[ $OLD_VERSION == "from a checkout" ]] || version_lt "$OLD_VERSION" "$NEW_VERSION" ||
  die "$NEW_VERSION is older than the installed $OLD_VERSION. Going back is not supported: migrations only go forward"
top=holt-$NEW_VERSION-linux-x64
tar -tzf "$TARBALL" | awk -v top="$top" '
  $0 != top "/" && index($0, top "/") != 1 { bad = 1 }
  /(^|\/)\.\.(\/|$)/ { bad = 1 }
  END { exit bad }' || die "$name holds files outside $top/: it is not a Holt release"

# Unpacked, a release is about 8 times its file; the new and the old app are there at once.
need_space "$OPT_DIR" $((16 * $(stat -c %s "$TARBALL") / 1048576 + 200)) "Unpacking the release"
db_mb=$(($(stat -c %s "$DATA_DIR/holt.db" 2>/dev/null || echo 0) / 1048576))
need_space "$DATA_DIR" $((2 * db_mb + 100)) "Backing up the database"
need_network

rm -rf "$NEW_DIR" "$OPT_DIR/.unpack"
mkdir -m 0700 "$OPT_DIR/.unpack"
tar -xzf "$TARBALL" -C "$OPT_DIR/.unpack" --no-same-owner
[[ $(release_version "$OPT_DIR/.unpack/$top") == "$NEW_VERSION" ]] ||
  die "$name says it is $(release_version "$OPT_DIR/.unpack/$top" || echo nothing), not $NEW_VERSION"
prepare_app "$OPT_DIR/.unpack/$top"
mv "$OPT_DIR/.unpack/$top" "$NEW_DIR"
rmdir "$OPT_DIR/.unpack"
rm -rf "$FAILED_DIR" "$OLD_DIR" "$ROLLBACK_LOG"
report unpack "Holt $NEW_VERSION"

LOCAL_SOCKET_ACTIVE=0
if local_socket_active; then
  LOCAL_SOCKET_ACTIVE=1
fi

trap on_exit EXIT
trap 'echo; say "stopped"; exit 130' INT TERM HUP

set_stage 1
stop_holt
report stop "Holt $OLD_VERSION"

if [[ -f $DATA_DIR/holt.db ]]; then
  BACKUP=$(holt_admin "$APP_DIR" backup) || die "the backup failed (see above): nothing else was changed"
else
  BACKUP=none
fi
set_stage 2
report backup "$BACKUP"

echo "--- provision.sh of $NEW_VERSION ---"
set_stage 3
run_provision "$NEW_DIR/deploy" "$(marker_get latex)" "$(marker_get owner)" "$(marker_get dictation)" ||
  die "provision.sh of $NEW_VERSION failed (see above)"
echo "--- end of provision.sh ---"

backup_units_changed=0
for unit in holt-backup.service holt-backup.timer; do
  if [[ -f $NEW_DIR/deploy/systemd/$unit ]] && ! cmp -s "$NEW_DIR/deploy/systemd/$unit" "/etc/systemd/system/$unit"; then
    install -m 0644 "$NEW_DIR/deploy/systemd/$unit" "/etc/systemd/system/$unit"
    backup_units_changed=1
  fi
done
if ((backup_units_changed)); then
  systemctl daemon-reload
fi

set_stage 4
mv "$APP_DIR" "$OLD_DIR"
mv "$NEW_DIR" "$APP_DIR"
report app "Holt $NEW_VERSION"
# It would go on with the old program; its socket starts the new one for the next recording.
systemctl stop holt-dictation.service >/dev/null 2>&1 || true
holt_admin "$APP_DIR" migrate || die "the migrations of $NEW_VERSION failed (see above)"
bring_socket=0
if ((LOCAL_SOCKET_ACTIVE)) && local_socket_enabled; then
  bring_socket=1
fi
start_holt "$bring_socket" || die "Holt $NEW_VERSION did not start (see above)"
check=$(holt_admin "$APP_DIR" check 2>&1) || {
  printf '%s\n' "$check" | sed 's/^/  /'
  die "holt-admin check of $NEW_VERSION failed (see above)"
}
report check ok

trap - EXIT INT TERM HUP
rm -rf "$OLD_DIR"
rm -f "$UPGRADE_STATE"
say "Holt $NEW_VERSION is running. The database from before is $BACKUP."
