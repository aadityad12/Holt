#!/usr/bin/env bash
# Removes a Holt that deploy/install.sh set up:
#
#     sudo /opt/holt/app/deploy/uninstall.sh            # keeps your data
#     sudo /opt/holt/app/deploy/uninstall.sh --purge    # deletes it too, after asking
#
# Without --purge it stops and removes Holt's services and programs, and keeps
# the database and its backups, the config and tokens, the agent's logins and
# clones, and the users, so install.sh can put Holt back with all of it. Safe to
# run again. docs/install.md, "Uninstall", lists what stays either way.
set -euo pipefail
umask 022

PROG=uninstall
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/install-common.sh
. "$SCRIPT_DIR/install-common.sh"
cd /

PURGE=0
case ${1-} in
'') ;;
--purge) PURGE=1 ;;
-h | --help)
  echo "usage: sudo deploy/uninstall.sh [--purge]"
  exit 0
  ;;
*) die "unknown option: $1 (usage: uninstall.sh [--purge])" ;;
esac
(($# <= 1)) || die "usage: uninstall.sh [--purge]"

# Every unit provision.sh and install.sh install, timers and sockets before what they start.
UNITS=(holt-backup.timer holt-backup.service holt-oss-scout-update.timer holt-oss-scout-update.service
  holt-latex.socket holt-latex@.service holt-dictation.socket holt-dictation.service
  holt-local.socket holt.service holt-chat.service holt-arena.service
  holt-usage.service holt-owner-shell.service holt-tmux.service)
HOSTS_FILE=/etc/hosts
BWRAP_APPARMOR_DIR=/etc/apparmor.d
BWRAP_APPARMOR_PROFILE=$BWRAP_APPARMOR_DIR/holt-bwrap
APPARMOR_SECURITYFS=/sys/kernel/security/apparmor
# Exact lines provision.sh adds for local browser access.
LOCAL_BROWSER_HOSTS=(
  "127.0.0.1 holt.internal # added by Holt's provision.sh"
  "::1 holt.internal # added by Holt's provision.sh"
)
# Programs and settings outside /opt/holt that only Holt uses.
FILES=(/usr/local/bin/holt-admin /usr/local/bin/holtgit /usr/local/bin/holt-latex-check
  /usr/local/libexec/holt /usr/local/lib/holt /usr/local/share/holt
  /etc/sudoers.d/holt-agentctl /etc/sudoers.d/holt-ownerctl /etc/sudoers.d/holt-ownerctl-publish
  /etc/claude-code/managed-settings.d/50-holt-guard.json /etc/holt/tmux.conf
  "$APP_DIR" "$APP_DIR.new" "$APP_DIR.old" "$APP_DIR.failed" "$OPT_DIR/rollback-provision.log"
  "$OPT_DIR/agent-cli" /opt/oss-scout)
# What --purge deletes as well (including /etc/holt/local-browser certificates).
DATA=(/var/lib/holt /etc/holt /srv/holt /srv/agent /opt/holt)

remove() {
  local path=$1
  [[ -e $path || -L $path ]] || return 1
  rm -rf -- "$path"
}

confirm_purge() {
  cat <<EOF
--purge deletes, for good:
  - Holt's database and every backup of it (/var/lib/holt)
  - the config, tokens and local browser certificate (/etc/holt)
  - the agent's logins, clones and chat files (/home/agent, /srv/agent, /srv/holt)
  - the users holt and agent, and the group contrib
Copy what you want to keep first (docs/upgrade.md, "Back up and restore").
EOF
  local answer=''
  if [[ -t 0 ]]; then
    IFS= read -r -p "Type purge to delete all of it: " answer
  else
    IFS= read -r answer || true
  fi
  [[ $answer == purge ]] || die "nothing was changed"
}

step_services() {
  local unit status=unchanged
  for unit in "${UNITS[@]}"; do
    if [[ ! -e $UNIT_DIR/$unit ]] &&
      ! systemctl is-active --quiet "$unit" 2>/dev/null &&
      ! systemctl is-enabled --quiet "$unit" 2>/dev/null; then
      continue
    fi
    systemctl disable --now "$unit" >/dev/null 2>&1 || systemctl stop "$unit" 2>/dev/null || true
    rm -f -- "${UNIT_DIR:?}/$unit"
    status=changed
  done
  # The compiler's per-document services, if one is still running.
  systemctl stop 'holt-latex@*.service' 2>/dev/null || true
  [[ $status == unchanged ]] || systemctl daemon-reload
  report services "$status"
}

# Takes out only the exact /etc/hosts lines provision.sh added, keeping owner, mode and inode.
step_hosts() {
  local status=unchanged
  if [[ -L $HOSTS_FILE ]]; then
    die "refusing to modify symlink: $HOSTS_FILE"
  fi
  if [[ -e $HOSTS_FILE ]]; then
    status=$(/usr/bin/python3 -I - "$HOSTS_FILE" "${LOCAL_BROWSER_HOSTS[@]}" <<'EOF'
import os
import stat
import sys

path, *remove = sys.argv[1:]
remove_set = set(remove)
fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
try:
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        sys.exit(f"{path} is not a regular file")
    with os.fdopen(fd, "r+", encoding="utf-8", errors="surrogateescape") as file:
        fd = -1
        lines = file.readlines()
        kept = [line for line in lines if line.rstrip("\r\n") not in remove_set]
        if len(kept) != len(lines):
            file.seek(0)
            file.writelines(kept)
            file.truncate()
            print("changed")
        else:
            print("unchanged")
finally:
    if fd >= 0:
        os.close(fd)
EOF
    ) || die "could not update $HOSTS_FILE"
  fi
  report hosts "$status"
}

# Lists non-Holt top-level AppArmor profile files in $BWRAP_APPARMOR_DIR that
# cover /usr/bin/bwrap (skipping disabled, backup and dpkg files).
other_bwrap_apparmor_profiles() {
  local path name
  [[ -d $BWRAP_APPARMOR_DIR ]] || return 0
  for path in "$BWRAP_APPARMOR_DIR"/*; do
    [[ -f $path ]] || continue
    [[ $path != "$BWRAP_APPARMOR_PROFILE" ]] || continue
    name=${path##*/}
    case $name in
    .* | *~ | *.dpkg-* | *.ucf-* | *.rpmnew | *.rpmsave | *.orig | *.rej | *.bak) continue ;;
    esac
    [[ ! -e $BWRAP_APPARMOR_DIR/disable/$name ]] || continue
    if sed 's/#.*//' "$path" 2>/dev/null | grep -Eq \
      '^[[:space:]]*(profile[[:space:]]+(bwrap([[:space:]]|\{)|[^[:space:]:][^[:space:]]*[[:space:]]+"?(/usr/bin/bwrap|/\{[^}]*\}bin/bwrap)"?([[:space:]]|\{))|"?(/usr/bin/bwrap|/\{[^}]*\}bin/bwrap)"?([[:space:]]+flags[[:space:]]*=|[[:space:]]*\{))'; then
      printf '%s\n' "$path"
    fi
  done
}

# Removes only Holt's bwrap AppArmor profile. If another profile covers
# /usr/bin/bwrap (for example after an Ubuntu upgrade that ships its own),
# reloads that profile instead of unloading bwrap.
step_apparmor() {
  local status=unchanged other path
  if [[ -L $BWRAP_APPARMOR_PROFILE ]]; then
    die "refusing to modify symlink: $BWRAP_APPARMOR_PROFILE"
  fi
  if [[ -e $BWRAP_APPARMOR_PROFILE ]]; then
    other=$(other_bwrap_apparmor_profiles)
    if [[ -n $other ]]; then
      rm -f -- "$BWRAP_APPARMOR_PROFILE"
      if command -v apparmor_parser >/dev/null && [[ -w $APPARMOR_SECURITYFS/.load ]]; then
        while IFS= read -r path; do
          [[ -n $path ]] || continue
          apparmor_parser -r "$path" >/dev/null 2>&1 || true
        done <<<"$other"
      fi
    else
      if command -v apparmor_parser >/dev/null && [[ -w $APPARMOR_SECURITYFS/.remove ]]; then
        apparmor_parser -R "$BWRAP_APPARMOR_PROFILE" >/dev/null 2>&1 || true
      fi
      rm -f -- "$BWRAP_APPARMOR_PROFILE"
    fi
    status=changed
  fi
  report apparmor "$status"
}

step_files() {
  local path status=unchanged
  for path in "${FILES[@]}"; do
    if remove "$path"; then status=changed; fi
  done
  # Folders provision.sh makes when missing: remove only when empty.
  for path in /etc/codex /etc/claude-code/managed-settings.d /etc/claude-code; do
    if [[ -d $path ]] && rmdir "$path" 2>/dev/null; then status=changed; fi
  done
  report programs "$status"
}

# Only what points at Holt; the address stays free for something else.
step_tailscale() {
  command -v tailscale >/dev/null || {
    report tailscale-serve unchanged
    return
  }
  local serve status=unchanged
  serve=$(tailscale serve status --json 2>/dev/null || echo '{}')
  if jq -e --arg s "unix:$WEB_SOCKET" '[.. | objects | .Proxy? // empty] | index($s)' <<<"$serve" >/dev/null; then
    tailscale serve --https=443 off >/dev/null 2>&1 && status=changed
  fi
  if ((PURGE)) && jq -e '[.. | objects | .Proxy? // empty] | index("http://127.0.0.1:2586")' <<<"$serve" >/dev/null; then
    tailscale serve --https=8443 off >/dev/null 2>&1 && status=changed
  fi
  report tailscale-serve "$status"
}

step_purge() {
  local status=unchanged path user
  # The ntfy accounts Holt made. ntfy itself is a package and stays.
  if command -v ntfy >/dev/null && systemctl is-active --quiet ntfy; then
    for user in holtpub phone; do
      if runuser -u ntfy -- ntfy user list 2>/dev/null | grep -qE "^user $user "; then
        runuser -u ntfy -- ntfy user del "$user" >/dev/null && status=changed
      fi
    done
  fi
  for user in agent holt; do
    if id "$user" >/dev/null 2>&1; then
      pkill -KILL -u "$user" 2>/dev/null || true
      userdel -r "$user" 2>/dev/null || userdel "$user"
      status=changed
    fi
  done
  if getent group contrib >/dev/null; then
    groupdel contrib
    status=changed
  fi
  for path in "${DATA[@]}"; do
    if remove "$path"; then status=changed; fi
  done
  report data "$status"
}

require_root_on_ubuntu
take_lock
if [[ ! -e $MARKER && -z $(holt_evidence) ]]; then
  report uninstall "unchanged (there is no Holt here)"
  exit 0
fi
require_managed_holt
[[ ! -e $UPGRADE_STATE ]] ||
  die "an upgrade did not finish: run deploy/upgrade.sh again first, which rolls it back"
((!PURGE)) || confirm_purge
trap 'echo; die "stopped. Run the same command again to finish."' INT TERM HUP

step_services
step_hosts
step_apparmor
step_tailscale
step_files
if ((PURGE)); then
  step_purge
  echo
  echo "Holt and its data are gone."
else
  report data "kept"
  echo
  echo "Holt is removed. Kept: the database and backups (/var/lib/holt), the config and"
  echo "tokens (/etc/holt), the agent's logins and clones, and the users holt and agent."
  echo "Run install.sh of this release or a newer one to put Holt back with all of it."
fi
echo "Left in place, as other programs may use them: the packages provision.sh installed"
echo "(Node.js, Tailscale, ntfy, TeX Live, gh, tmux), the firewall rules, and Tailscale's login."
