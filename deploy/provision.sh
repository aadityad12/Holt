#!/usr/bin/env bash
# Set up the Holt mini PC. Run as root on Ubuntu 24.04 or newer:
#
#     sudo deploy/provision.sh
#     sudo deploy/provision.sh --only packages,users,tailscale   # these steps alone
#
# Safe to run again: every step checks first and changes only what is missing
# or wrong. Each step prints "changed", "unchanged" or "skipped". The manual
# steps (Tailscale login, model logins) are in deploy/README.md.
set -euo pipefail
umask 022

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
FILES_DIR=$SCRIPT_DIR/files
SYSTEMD_FILES_DIR=$SCRIPT_DIR/systemd
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)

# Node.js major version: read from .nvmrc so system Node matches Holt's engines.
NODE_MAJOR=22
if [[ -f $REPO_ROOT/.nvmrc ]]; then
  NODE_MAJOR=$(tr -d '[:space:]' <"$REPO_ROOT/.nvmrc")
fi
[[ $NODE_MAJOR =~ ^[0-9]+$ ]] || {
  echo "provision: invalid Node major version in .nvmrc: $NODE_MAJOR" >&2
  exit 1
}

# Pinned agent CLI versions (Claude Code >= 2.1.295 is required for hook onFailure: block).
CLAUDE_CODE_VERSION=2.1.332
CLAUDE_CODE_MIN_VERSION=2.1.295
CODEX_VERSION=0.172.0
AGENT_CLI_PREFIX=/opt/holt/agent-cli

# Pinned GPG key fingerprints for third-party apt repositories.
NODESOURCE_KEY_FPR=6F71F525282841EEDAF851B42F59B5F99B1BE0B4
NTFY_KEY_FPR=55BA774A6F5EE67431E4B6B7CFDB962D4F1EC4AF

# The public OSS Scout project. An address of upstream, not a setting: the guard
# hook and the text checker come from here on every Holt, and reading it needs no
# login. Your own data and tool repositories are in config.toml, under [scout].
OSS_SCOUT_REPO=aadityad12/oss-scout

# The guard hook from there, pinned to one commit and checked by hash, so a
# change upstream never reaches this box without a review here.
GUARD_COMMIT=dce9fb70e77f3963356f555344d4e4b1a2c96b23
declare -A GUARD_SHA256=(
  [guard.py]=6e8b551d6a3d904fda49890b0e836cbab21e5ea55e2d3f3e4f5d38216fb7e0a0
  [settings.agent.json]=855fe2c0dc73d24c7a2ce348bee979ed849b626dc5fcb18106e518a55d06331b
)
GUARD_DIR=/usr/local/lib/holt/guard
GUARD_RUNNER=$GUARD_DIR/run-guard
MANAGED_SETTINGS_DIR=/etc/claude-code/managed-settings.d
MANAGED_SETTINGS_FILE=$MANAGED_SETTINGS_DIR/50-holt-guard.json
# What holds the Codex of chat sessions: its guard hook and managed requirements.
# holt-chat.service sees this directory as /etc/codex.
CODEX_CHAT_DIR=/usr/local/lib/holt/codex
# Codex's requirements in Arena. Only root can enter the folder; holt-arena.service sees what is in it.
ARENA_CODEX_DIR=/usr/local/lib/holt/arena/codex
CODEX_SYSTEM_DIR=/etc/codex
# What holds Gemini (Antigravity) chat sessions: its fail-closed guard wrapper.
GEMINI_CHAT_DIR=/usr/local/lib/holt/gemini
# Narrow AppArmor profile for /usr/bin/bwrap on Ubuntu 24.04 when unprivileged
# user namespaces are restricted and no system profile covers bwrap yet.
BWRAP_APPARMOR_DIR=/etc/apparmor.d
BWRAP_APPARMOR_PROFILE=$BWRAP_APPARMOR_DIR/holt-bwrap
BWRAP_USERNS_SYSCTL=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
APPARMOR_SECURITYFS=/sys/kernel/security/apparmor
# The hook that tells Holt, over /run/holt/agent.sock, what an agent session is doing.
HOLT_HOOK=/usr/local/libexec/holt/holt-hook

# The owner shell (#17) is set up only when config.toml turns it on.
HOLT_CONFIG=/etc/holt/config.toml
LOCAL_SOCKET_UNIT=/etc/systemd/system/holt-local.socket
LOCAL_BROWSER_DIR=/etc/holt/local-browser
HOSTS_FILE=/etc/hosts
UNPRIVILEGED_PORT_START=/proc/sys/net/ipv4/ip_unprivileged_port_start
# The two lines step_local_browser adds to $HOSTS_FILE and takes out again.
LOCAL_BROWSER_HOSTS=(
  "127.0.0.1 holt.internal # added by Holt's provision.sh"
  "::1 holt.internal # added by Holt's provision.sh"
)
OWNER_SOCKET_DIR=/srv/holt/owner-tmux
OWNER_SHELL_UNIT=/etc/systemd/system/holt-owner-shell.service
OWNER_SHELL_SUDOERS=/etc/sudoers.d/holt-ownerctl

# Publish (#23): its own sudo rule, installed whenever config.toml names an
# owner user, and the owner's gh login for it. holt.service hides /home
# (ProtectHome=yes) from what it starts, so the login is kept under /srv/holt.
PUBLISH_SUDOERS=/etc/sudoers.d/holt-ownerctl-publish
OWNER_GH_DIR=/srv/holt/owner-gh
HOLT_DATA_DIR=/var/lib/holt
SCOUT_DIR=/opt/oss-scout
SCOUT_REPO_URL=https://github.com/$OSS_SCOUT_REPO
SCOUT_UPDATE_UNIT_DIR=/etc/systemd/system
AGENT_HOME=/home/agent
PROC_DIR=/proc

NTFY_PORT=2586
NTFY_SERVE_PORT=8443

# The owner's own login user, who joins group contrib to share the clones.
OWNER=${HOLT_OWNER:-${SUDO_USER:-}}

export DEBIAN_FRONTEND=noninteractive

# Who installs software on Ubuntu holds these, and everybody else is refused meanwhile.
APT_LOCKS=(/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock
  /var/cache/apt/archives/lock)
APT_WAIT_MINUTES=30

STATUS=unchanged
NEED_APT_UPDATE=0
APT_UPDATED_ONCE=0
WARNINGS=()
# What is fine as it is, and good to know.
NOTES=()
# Set by step_bridge when agent-chat-broker changed: a running holt-chat.service
# keeps the old one until it restarts, and a restart ends the chat sessions.
CHAT_BROKER_CHANGED=0
CHAT_BROKER_INSTALLED=/usr/local/libexec/holt/agent-chat-broker
CHAT_UNIT=/etc/systemd/system/holt-chat.service
ARENA_BROKER_CHANGED=0
ARENA_BROKER_INSTALLED=/usr/local/libexec/holt/arena_broker.py
ARENA_UNIT=/etc/systemd/system/holt-arena.service
USAGE_BROKER_CHANGED=0
USAGE_BROKER_INSTALLED=/usr/local/libexec/holt/agent-usage-broker
USAGE_EXTRACT_INSTALLED=/usr/local/libexec/holt/usage_extract.py
USAGE_UNIT=/etc/systemd/system/holt-usage.service
# The LaTeX compiler (#121): its units, its programs and the packages it needs. They compile
# Jake Gutierrez's resume template and take about 580 MB, without the packages they recommend.
# cm-super has the outlines of signs such as a bullet or a degree sign, which TeX would
# otherwise draw with programs that the sandbox does not have.
LATEX_UNIT_DIR=/etc/systemd/system
LATEX_PROGRAM=/usr/local/libexec/holt/holt-latex-compile
LATEX_CHECK=/usr/local/bin/holt-latex-check
LATEX_PACKAGES=(texlive-latex-extra texlive-fonts-recommended cm-super)
# Set by step_tmux when /etc/holt/tmux.conf changed: running tmux servers only
# read it at start, so holt-tmux and holt-owner-shell keep the old file until restarted.
TMUX_CONF_CHANGED=0
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

die() {
  echo "provision: $*" >&2
  exit 1
}
changed() { [[ $STATUS == skipped ]] || STATUS=changed; }
skipped() {
  STATUS=skipped
  WARNINGS+=("$1")
}

# The steps, in the order the main part runs them: the names --only takes.
STEP_NAMES=(packages unattended-upgrades node users folders tailscale firewall bwrap-apparmor
  agentctl-bridge codex-chat gemini-chat workspaces holt-service local-browser latex guard
  claude-settings agent-clis tmux owner-shell publish agent-skills ntfy ntfy-serve)
# Set by choose_steps: the steps to run, or none of them named to run every step.
ONLY_STEPS=()

# choose_steps CSV: run only these steps. An unknown name stops before anything changes.
choose_steps() {
  local name
  [[ $1 != *, ]] || die "--only: '$1' ends with a comma"
  IFS=, read -r -a ONLY_STEPS <<<"$1"
  ((${#ONLY_STEPS[@]})) || die "--only needs at least one step: ${STEP_NAMES[*]}"
  for name in "${ONLY_STEPS[@]}"; do
    [[ $name =~ ^[a-z-]+$ && " ${STEP_NAMES[*]} " == *" $name "* ]] ||
      die "--only: there is no step '$name'. The steps are: ${STEP_NAMES[*]}"
  done
}

step_wanted() {
  ((${#ONLY_STEPS[@]} == 0)) || [[ " ${ONLY_STEPS[*]} " == *" $1 "* ]]
}

step() {
  local name=$1
  shift
  step_wanted "$name" || return 0
  STATUS=unchanged
  "$@"
  printf '%-22s %s\n' "$name" "$STATUS"
}

refuse_symlink() {
  local path=$1
  [[ ! -L $path ]] || die "refusing to modify symlink: $path"
}

# ensure_dir PATH OWNER GROUP MODE (MODE as stat prints it, e.g. 750 or 2775)
ensure_dir() {
  local path=$1 owner=$2 group=$3 mode=$4
  refuse_symlink "$path"
  if [[ ! -d $path ]]; then
    mkdir -p "$path"
    changed
  fi
  refuse_symlink "$path"
  if [[ $(stat -c '%U:%G' "$path") != "$owner:$group" ]]; then
    chown -h "$owner:$group" "$path"
    changed
  fi
  if [[ $(stat -c '%a' "$path") != "$mode" ]]; then
    chmod "$mode" "$path"
    changed
  fi
}

# ensure_file SRC DEST OWNER GROUP MODE
ensure_file() {
  local src=$1 dest=$2 owner=$3 group=$4 mode=$5
  refuse_symlink "$dest"
  if ! cmp -s "$src" "$dest"; then
    install -o "$owner" -g "$group" -m "$mode" "$src" "$dest"
    changed
    return
  fi
  if [[ $(stat -c '%U:%G' "$dest") != "$owner:$group" ]]; then
    chown -h "$owner:$group" "$dest"
    changed
  fi
  if [[ $(stat -c '%a' "$dest") != "${mode#0}" ]]; then
    chmod "$mode" "$dest"
    changed
  fi
}

# ensure_mode PATH OWNER GROUP MODE (for existing secret files managed elsewhere)
ensure_mode() {
  local path=$1 owner=$2 group=$3 mode=$4
  refuse_symlink "$path"
  if [[ $(stat -c '%U:%G' "$path") != "$owner:$group" ]]; then
    chown -h "$owner:$group" "$path"
    changed
  fi
  if [[ $(stat -c '%a' "$path") != "${mode#0}" ]]; then
    chmod "$mode" "$path"
    changed
  fi
}

# ensure_content DEST OWNER GROUP MODE, with the content on stdin
ensure_content() {
  local tmp
  tmp=$(mktemp -p "$TMP_DIR")
  cat >"$tmp"
  ensure_file "$tmp" "$@"
}

# ensure_agent_line FILE LINE: append LINE to a file inside /home/agent as agent
ensure_agent_line() {
  local path=$1 line=$2
  refuse_symlink "$path"
  if ! runuser -u agent -- grep -Fqx -- "$line" "$path" 2>/dev/null; then
    # shellcheck disable=SC2016 # $1/$2/$path/$line expand inside sh -c, not here
    runuser -u agent -- sh -c '
      path=$1
      line=$2
      [ ! -L "$path" ] || exit 1
      printf "%s\n" "$line" >>"$path"
    ' _ "$path" "$line"
    changed
  fi
}

# ensure_owner_line FILE LINE: append LINE to a file of the owner's, as the owner
ensure_owner_line() {
  local path=$1 line=$2
  if ! runuser -u "$OWNER" -- grep -Fqx -- "$line" "$path" 2>/dev/null; then
    # shellcheck disable=SC2016 # $1/$2 expand inside sh -c, not here
    runuser -u "$OWNER" -- sh -c '
      # A last line with no newline would swallow the new one.
      [ ! -s "$1" ] || [ -z "$(tail -c1 "$1")" ] || echo >>"$1"
      printf "%s\n" "$2" >>"$1"
    ' _ "$path" "$line"
    changed
  fi
}

# ensure_agent_file SRC DEST MODE: copy SRC to DEST inside /home/agent as agent
ensure_agent_file() {
  local src=$1 dest=$2 mode=$3
  refuse_symlink "$dest"
  if [[ -f $dest ]] && cmp -s "$src" "$dest" &&
    [[ $(stat -c '%U:%G' "$dest") == "agent:agent" ]] &&
    [[ $(stat -c '%a' "$dest") == "${mode#0}" ]]; then
    return
  fi
  # shellcheck disable=SC2016 # variables expand inside sh -c, not here
  runuser -u agent -- sh -c '
    dest=$1
    mode=$2
    [ ! -L "$dest" ] || exit 1
    dir=$(dirname "$dest")
    tmp=$(mktemp "$dir/.provision.XXXXXX")
    trap '\''rm -f "$tmp"'\'' EXIT
    cat >"$tmp"
    chmod "$mode" "$tmp"
    mv -f "$tmp" "$dest"
    trap - EXIT
  ' _ "$dest" "$mode" <"$src"
  changed
}

is_installed() {
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'
}

# quietly WHAT COMMAND...: says "WHAT" and keeps what COMMAND prints to itself, unless it
# fails. apt and dpkg print hundreds of lines, in which the lines for the owner get lost.
quietly() {
  local what=$1 log=$TMP_DIR/output ticker='' code=0
  shift
  printf '  %s ' "$what"
  # A sign of life, since it can take minutes. It ends with this script, however that ends.
  if [[ -t 1 ]]; then
    while sleep 3 >/dev/null 2>&1 && kill -0 $$ 2>/dev/null; do printf .; done &
    ticker=$!
  fi
  "$@" >"$log" 2>&1 </dev/null || code=$?
  if [[ -n $ticker ]]; then
    kill "$ticker" 2>/dev/null || true
    wait "$ticker" 2>/dev/null || true
  fi
  if ((code)); then
    echo "failed"
    tail -n 40 "$log" >&2
    die "$what: failed, the lines above say why"
  fi
  echo "done"
}

# Says which program holds one of apt's locks, and is false when none does. It only looks:
# taking a lock to try it could make Ubuntu's own update fail.
apt_user() {
  local command pid path lock
  while read -r command pid path; do
    for lock in "${APT_LOCKS[@]}"; do
      if [[ $path == "$lock" ]]; then
        echo "$command, process $pid"
        return 0
      fi
    done
  done < <(lslocks --noheadings --raw --output COMMAND,PID,PATH 2>/dev/null)
  return 1
}

until_apt_is_free() {
  local user end=$((SECONDS + APT_WAIT_MINUTES * 60))
  while user=$(apt_user); do
    if ((SECONDS >= end)); then
      echo "After $APT_WAIT_MINUTES minutes another program ($user) is still installing software."
      echo "Let it finish or close it, then run this again."
      return 1
    fi
    sleep 2
  done
}

# A new Ubuntu machine updates itself soon after it starts, which can take minutes.
wait_for_apt() {
  local user
  if user=$(apt_user); then
    quietly "waiting while another program installs updates ($user)" until_apt_is_free
  fi
}

# apt_get ARGUMENT...: apt-get, and once more if another program got in just before it.
apt_get() {
  local code=0
  apt-get "$@" || code=$?
  if ((code)) && apt_user >/dev/null; then
    until_apt_is_free || return
    code=0
    apt-get "$@" || code=$?
  fi
  return "$code"
}

apt_update_if_needed() {
  if ((NEED_APT_UPDATE)); then
    wait_for_apt
    quietly "reading the package lists" apt_get update -qq
    NEED_APT_UPDATE=0
    APT_UPDATED_ONCE=1
  fi
}

# apt_get_install WHAT PACKAGE...
apt_get_install() {
  local what=$1
  shift
  wait_for_apt
  quietly "installing $what" apt_get install -y -qq \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    "$@"
}

apt_install() {
  local missing=() pkg
  for pkg in "$@"; do
    is_installed "$pkg" || missing+=("$pkg")
  done
  if ((${#missing[@]})); then
    NEED_APT_UPDATE=1
    apt_update_if_needed
    if ((${#missing[@]} > 1)); then
      apt_get_install "${#missing[@]} Ubuntu packages" "${missing[@]}"
    else
      apt_get_install "${missing[0]}" "${missing[0]}"
    fi
    changed
  fi
}

# Install PKG, or upgrade it when the installed version is not the one apt
# would pick (used for packages that come from an added repository).
apt_install_candidate() {
  local pkg=$1 installed candidate
  apt_update_if_needed
  installed=$(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || true)
  candidate=$(apt-cache policy "$pkg" | awk '/Candidate:/ {print $2}')
  # If a previous run wrote the repo file before apt-get update succeeded, refresh once.
  if [[ (-z $candidate || $candidate == "(none)") && $APT_UPDATED_ONCE -eq 0 ]]; then
    NEED_APT_UPDATE=1
    apt_update_if_needed
    candidate=$(apt-cache policy "$pkg" | awk '/Candidate:/ {print $2}')
  fi
  [[ -n $candidate && $candidate != "(none)" ]] || die "apt has no candidate for $pkg"
  if [[ $installed != "$candidate" ]]; then
    apt_get_install "$pkg" "$pkg"
    changed
  fi
}

# ensure_apt_repo NAME KEY_URL ARMORED(yes|no) KEY_FPR SOURCE_LINE [PIN_ORIGIN PIN_PACKAGE]
ensure_apt_repo() {
  local name=$1 key_url=$2 armored=$3 key_fpr=$4 line=$5 pin_origin=${6:-} pin_pkg=${7:-}
  local keyring=/etc/apt/keyrings/$name.gpg list=/etc/apt/sources.list.d/$name.list
  install -d -m 0755 /etc/apt/keyrings
  if [[ ! -s $keyring ]]; then
    curl -fsSL "$key_url" -o "$TMP_DIR/$name.key"
    local got_fpr
    got_fpr=$(gpg --show-keys --with-colons "$TMP_DIR/$name.key" 2>/dev/null | awk -F: '/^fpr:/{print $10; exit}')
    [[ $got_fpr == "$key_fpr" ]] ||
      die "GPG key fingerprint mismatch for $name: got '${got_fpr:-none}', expected '$key_fpr'"
    if [[ $armored == yes ]]; then
      gpg --dearmor <"$TMP_DIR/$name.key" >"$TMP_DIR/$name.gpg"
    else
      mv "$TMP_DIR/$name.key" "$TMP_DIR/$name.gpg"
    fi
    install -m 0644 "$TMP_DIR/$name.gpg" "$keyring"
    NEED_APT_UPDATE=1
    changed
  fi
  if [[ "$(cat "$list" 2>/dev/null)" != "$line" ]]; then
    printf '%s\n' "$line" >"$list"
    chmod 0644 "$list"
    NEED_APT_UPDATE=1
    changed
  fi
  if [[ -n $pin_origin ]]; then
    local pref=/etc/apt/preferences.d/$name
    local want
    want=$(printf 'Package: %s\nPin: origin %s\nPin-Priority: 600' "$pin_pkg" "$pin_origin")
    if [[ "$(cat "$pref" 2>/dev/null)" != "$want" ]]; then
      printf '%s\n' "$want" >"$pref"
      chmod 0644 "$pref"
      NEED_APT_UPDATE=1
      changed
    fi
  fi
}

tailscale_running() {
  command -v tailscale >/dev/null &&
    [[ $(tailscale status --json 2>/dev/null | jq -r '.BackendState // empty') == Running ]]
}

tailscale_dns_name() {
  tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' | sed 's/\.$//'
}

tailscale_has_certs() {
  tailscale status --json 2>/dev/null | jq -e '(.CertDomains // []) | length > 0' >/dev/null 2>&1
}

random_hex() {
  od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'
}

# Check whether an ntfy access output block for USER contains PATTERN
ntfy_user_has_access() {
  local access_out=$1 user=$2 pattern=$3
  awk -v u="user $user " -v p="$pattern" '
    index($0, u) == 1 { in_user = 1; next }
    /^user / { in_user = 0 }
    in_user && index($0, p) > 0 { found = 1; exit }
    END { exit(found ? 0 : 1) }
  ' <<<"$access_out"
}

# --- steps -----------------------------------------------------------------

step_packages() {
  apt_install ca-certificates curl gnupg git gh tmux build-essential python3 jq \
    sqlite3 ufw unattended-upgrades acl bubblewrap
  local tmux_version
  tmux_version=$(tmux -V | sed -E 's/^[^0-9]*([0-9]+(\.[0-9]+)*).*/\1/')
  if [[ -z $tmux_version ]] || ! dpkg --compare-versions "$tmux_version" ge 3.2; then
    die "tmux ${tmux_version:-unknown} is older than 3.2"
  fi
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' ||
    die "python3 is older than 3.11"
}

step_unattended_upgrades() {
  ensure_content /etc/apt/apt.conf.d/20auto-upgrades root root 0644 <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
}

step_node() {
  local arch
  arch=$(dpkg --print-architecture)
  ensure_apt_repo nodesource https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key yes \
    "$NODESOURCE_KEY_FPR" \
    "deb [arch=$arch signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    deb.nodesource.com nodejs
  apt_install_candidate nodejs
  local major
  major=$(/usr/bin/node --version | sed -E 's/^v([0-9]+).*/\1/')
  [[ $major == "$NODE_MAJOR" ]] || die "/usr/bin/node is v$major, expected v$NODE_MAJOR"
}

step_users() {
  if ! getent group contrib >/dev/null; then
    groupadd contrib
    changed
  fi
  if ! id holt >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/holt --no-create-home \
      --shell /usr/sbin/nologin holt
    changed
  fi
  if ! id agent >/dev/null 2>&1; then
    useradd --create-home --user-group --home-dir /home/agent --shell /bin/bash agent
    changed
  fi
  if ! id -nG agent | tr ' ' '\n' | grep -qx contrib; then
    usermod -aG contrib agent
    changed
  fi
  if [[ -n $OWNER && $OWNER != root ]]; then
    id "$OWNER" >/dev/null 2>&1 || die "owner user '$OWNER' does not exist"
    if ! id -nG "$OWNER" | tr ' ' '\n' | grep -qx contrib; then
      usermod -aG contrib "$OWNER"
      changed
    fi
  else
    WARNINGS+=("no non-root owner user found (run with sudo as your login user or set HOLT_OWNER=<login>); nobody was added to group contrib")
  fi
  # agent must never hold any privileged group membership
  local group
  for group in sudo admin wheel docker lxd adm disk shadow; do
    if id -nG agent | tr ' ' '\n' | grep -qx "$group"; then
      gpasswd -d agent "$group" >/dev/null
      changed
    fi
  done
}

# Move an existing directory from an old path to a new path on the same
# filesystem so owners, modes and POSIX ACLs survive intact. Refuses symlinks
# and never leaves a symlink behind. Safe to run again once migrated.
migrate_dir() {
  local old=$1 new=$2 new_parent old_dev new_dev old_contents new_contents
  refuse_symlink "$old"
  refuse_symlink "$new"
  [[ -e $old ]] || return 0
  [[ -d $old ]] || die "$old exists and is not a directory"
  new_parent=$(dirname "$new")
  refuse_symlink "$new_parent"
  [[ -d $new_parent ]] || die "$new_parent does not exist"
  if [[ ! -e $new ]]; then
    old_dev=$(stat -c '%d' "$old")
    new_dev=$(stat -c '%d' "$new_parent")
    [[ $old_dev == "$new_dev" ]] ||
      die "$old and $new_parent are on different filesystems: move $old to $new manually while preserving ACLs, then run this again"
    mv -T -- "$old" "$new"
    changed
    return 0
  fi
  [[ -d $new ]] || die "$new exists and is not a directory"
  old_contents=$(ls -A "$old")
  if [[ -z $old_contents ]]; then
    rmdir -- "$old"
    changed
    return 0
  fi
  new_contents=$(ls -A "$new")
  if [[ -z $new_contents ]]; then
    old_dev=$(stat -c '%d' "$old")
    new_dev=$(stat -c '%d' "$new_parent")
    [[ $old_dev == "$new_dev" ]] ||
      die "$old and $new_parent are on different filesystems: move $old to $new manually while preserving ACLs, then run this again"
    rmdir -- "$new"
    mv -T -- "$old" "$new"
    changed
    return 0
  fi
  die "$old and $new both hold files: move the remaining files from $old into $new, remove $old, and run this again"
}

# Warn when /etc/holt/config.toml explicitly sets sessions.briefings_dir to a
# path inside Holt's guarded folders (such as the old /srv/holt/briefings).
# Never rewrites the owner's config file.
check_briefings_dir_config() {
  [[ -f $HOLT_CONFIG && ! -L $HOLT_CONFIG ]] || return 0
  local configured
  if ! configured=$(/usr/bin/python3 -I - "$HOLT_CONFIG" 2>/dev/null <<'EOF'
import os
import sys
import tomllib

GUARDED = (
    "/srv/holt",
    "/var/lib/holt",
    "/etc/holt",
    "/run/holt",
    "/var/run/holt",
    "/run/credentials",
    "/var/run/credentials",
)
with open(sys.argv[1], "rb") as file:
    table = tomllib.load(file).get("sessions", {})
value = table.get("briefings_dir") if isinstance(table, dict) else None
if isinstance(value, str) and value.startswith("/"):
    norm = os.path.normpath(value)
    if any(norm == root or norm.startswith(root + "/") for root in GUARDED):
        print(value)
EOF
  ); then
    return 0
  fi
  if [[ -n $configured ]]; then
    WARNINGS+=("$HOLT_CONFIG sets sessions.briefings_dir = \"$configured\" (blocked by the agent guard); change it to \"/srv/agent/briefings\" (or remove the line to use the default) and restart holt")
  fi
}

# True when config.toml says where Scout is: all three names, as the server needs
# them. A missing or unreadable file names nothing.
scout_configured() {
  [[ -f $HOLT_CONFIG ]] || return 1
  /usr/bin/python3 -I - "$HOLT_CONFIG" 2>/dev/null <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    scout = tomllib.load(file).get("scout", {})
names = ("data_repo", "data_branch", "tool_repo")
sys.exit(0 if isinstance(scout, dict) and all(scout.get(name) for name in names) else 1)
EOF
}

# Warn when Holt has synced Scout data before but config.toml no longer (or, from
# before these had to be named, never) says where it comes from.
check_scout_config() {
  [[ -f $HOLT_CONFIG ]] && ! scout_configured || return 0
  if [[ -e $HOLT_DATA_DIR/data-repo || -e $HOLT_DATA_DIR/dashboard-last-good.json ]]; then
    WARNINGS+=("this server has Scout data, but $HOLT_CONFIG does not set data_repo, data_branch and tool_repo under [scout], so your picks will not be updated: set them and restart holt (deploy/README.md, \"Scout settings upgrade\")")
  fi
}

# The one folder of the clones. /srv/agent belongs to root, so neither agent nor
# holt can rename it or put a symlink in its place, and nothing is mounted. It
# lives outside /srv/holt so the agent guard allows tool calls whose cwd is a
# clone. Only agent and group contrib can write there; holt can read, for the
# clone audit, and every other user is kept out.
ensure_shared_clones() {
  local clones=/srv/agent/oss-contrib old=/home/agent/oss-contrib old_holt=/srv/holt/oss-contrib
  local held acl entry incomplete=0

  # Clones from before are not moved by root: the operator moves them.
  if [[ ! -L $old && -d $old ]]; then
    held=$(runuser -u agent -- ls -A "$old")
    [[ -z $held ]] ||
      die "$old still holds files: move your clones from there into $clones, then run this again"
  fi

  migrate_dir "$old_holt" "$clones"

  ensure_dir "$clones" agent contrib 2770
  refuse_symlink "$clones"
  # The default entries make what agent or the owner creates writable by group
  # contrib and readable by holt, and give other users nothing.
  acl=$(getfacl -cp "$clones")
  for entry in user:holt:r-x group:contrib:rwx mask::rwx default:user:holt:r-x \
    default:group:contrib:rwx default:mask::rwx default:other::---; do
    grep -qx "$entry" <<<"$acl" || incomplete=1
  done
  if ((incomplete)); then
    setfacl -m u:holt:rx,g:contrib:rwx,m:rwx \
      -m d:u:holt:rX,d:g:contrib:rwx,d:m:rwx,d:o::--- "$clones"
    changed
  fi
}

step_folders() {
  ensure_dir /var/lib/holt holt holt 700
  ensure_dir /var/lib/holt/applier-context holt holt 700
  ensure_dir /var/lib/holt/uploads holt holt 700
  ensure_dir /etc/holt root holt 750
  # agent may pass through /etc/holt, and never list it, to read tmux.conf. What
  # else is in it (the config, the credentials) is closed to agent by its own mode.
  if ! getfacl -cp /etc/holt | grep -qx 'user:agent:--x'; then
    setfacl -m u:agent:--x /etc/holt
    changed
  fi
  ensure_dir /etc/holt/credentials root root 700
  ensure_dir /home/agent agent agent 750

  ensure_dir /srv/holt root root 755
  ensure_dir /srv/agent root root 755
  ensure_shared_clones

  # Everything inside /home/agent is modified strictly as agent to prevent
  # symlink attacks against root.
  local rc
  for rc in /home/agent/.profile /home/agent/.bashrc; do
    ensure_agent_line "$rc" 'export OSS_CONTRIB_DIR=/srv/agent/oss-contrib'
    ensure_agent_line "$rc" "export PATH=\"$AGENT_CLI_PREFIX/bin:\$PATH\""
    ensure_agent_line "$rc" 'export DISABLE_AUTOUPDATER=1'
  done

  # Where Holt exports the briefing of each session. Outside /srv/holt so the
  # agent guard allows reading briefings. holt writes and agent reads:
  # setgid, so what holt makes in it belongs to group agent, and no one else
  # can enter. agent cannot write there.
  migrate_dir /srv/holt/briefings /srv/agent/briefings
  ensure_dir /srv/agent/briefings holt agent 2750
  check_briefings_dir_config
  check_scout_config
  # The tmux socket of the agent sessions. Only agent can enter, and agentctl
  # checks this again before every start.
  ensure_dir /srv/holt/tmux agent agent 700
  ensure_dir /srv/holt/chat agent agent 700
  ensure_dir /srv/agent/chat-workspaces agent agent 700
  ensure_dir /srv/agent/chat-attachments agent agent 700
  ensure_dir /srv/holt/usage agent agent 700
  ensure_dir /srv/holt/arena agent agent 700
  ensure_dir /srv/holt/arena-input holt agent 2750
  ensure_dir /srv/holt/arena-logs agent agent 700
  # Raw terminal transcripts. agent owns them (0700) so holt cannot read the
  # text; Holt receives a copy only through `agentctl export-transcript`.
  # Not under /home/agent: holt.service has ProtectHome=yes, and that command
  # runs inside it. The tmux server (holt-tmux.service) appends here too.
  ensure_dir /srv/holt/transcripts agent agent 700
  # Redacted archives. Inside the state directory, so holt owns them and agent
  # cannot read them. Files written later are 0600.
  ensure_dir /var/lib/holt/archive holt holt 700
}

step_tailscale() {
  if ! command -v tailscale >/dev/null; then
    local codename=$VERSION_CODENAME # from /etc/os-release, read at the start
    # same file names as Tailscale's own installer, so the two never clash
    curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$codename.noarmor.gpg" \
      -o /usr/share/keyrings/tailscale-archive-keyring.gpg
    curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$codename.tailscale-keyring.list" \
      -o /etc/apt/sources.list.d/tailscale.list
    NEED_APT_UPDATE=1
    apt_install tailscale
    changed
  fi
  if ! systemctl is-enabled --quiet tailscaled || ! systemctl is-active --quiet tailscaled; then
    systemctl enable --now tailscaled
    changed
  fi
  # Wait briefly for tailscaled's local API socket after first start
  local i
  for ((i = 0; i < 15; i++)); do
    tailscale debug prefs >/dev/null 2>&1 && break
    sleep 1
  done
  if [[ $(tailscale debug prefs 2>/dev/null | jq -r '.OperatorUser // empty') != holt ]]; then
    tailscale set --operator=holt
    changed
  fi
  tailscale_running || skipped "Tailscale is not logged in: run 'sudo tailscale up --operator=holt', then run this script again"
}

# tailnet_or_local ADDRESS: true for loopback and for the addresses Tailscale gives
# out, 100.64.0.0/10 and fd7a:115c:a1e0::/48.
tailnet_or_local() {
  local address=${1,,}
  address=${address#::ffff:} # an IPv4 peer of an IPv6 socket
  [[ $address =~ ^127\.[0-9.]+$ || $address == ::1 || $address == fd7a:115c:a1e0:* ||
    $address =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+$ ]]
}

# ssh_connections: "LOCAL PEER" for each SSH connection to this machine now. Fails when
# ss does not work.
ssh_connections() {
  local sockets
  sockets=$(ss -Htnp 2>/dev/null) || return 1
  # State Recv-Q Send-Q Local:Port Peer:Port users:(("sshd",...)). OpenSSH 9.8 and
  # newer call the process of a session sshd-session.
  awk '$1 == "ESTAB" && /\(\("sshd[^"]*"/ { print $4, $5 }' <<<"$sockets" |
    sed -E 's/:[0-9]+( |$)/\1/g; s/[][]//g; s/%[^ ]*//g'
}

# The addresses of tailscale0, or nothing when they cannot be read.
tailscale0_addresses() {
  ip -o addr show dev tailscale0 2>/dev/null | awk '{ sub(/\/.*/, "", $4); print tolower($4) }' || true
}

# through_tailscale LOCAL PEER OWN: true for a connection within this machine or over
# Tailscale. A home network or a provider may use 100.64.0.0/10 as well, so the peer's
# address alone proves nothing: this end must be one of OWN, tailscale0's addresses.
through_tailscale() {
  local here=${1,,}
  here=${here#::ffff:}
  tailnet_or_local "$2" || return 1
  [[ -z $3 || $here =~ ^127\.[0-9.]+$ || $here == ::1 || $'\n'$3$'\n' == *$'\n'"$here"$'\n'* ]]
}

# The user id that a process runs as. A function of its own, so that the tests can stand in for it.
process_owner() { stat -c %u "$PROC_DIR/$1" 2>/dev/null; }

# is_tailscaled PID: true for the system's own tailscaled. Any user can give a process that
# name, so it must also run as root and from the place where the package puts it.
is_tailscaled() {
  [[ $1 =~ ^[0-9]+$ && $(cat "$PROC_DIR/$1/comm" 2>/dev/null) == tailscaled && $(process_owner "$1") == 0 ]] || return 1
  case $(readlink "$PROC_DIR/$1/exe" 2>/dev/null) in
  /usr/sbin/tailscaled | /usr/bin/tailscaled) return 0 ;;
  *) return 1 ;;
  esac
}

# True when this shell, or somebody else, is connected over Tailscale SSH. tailscaled
# answers that itself, without sshd, so ssh_connections does not see it: this shell then
# descends from tailscaled, or tailscaled holds a connection to port 22 of tailscale0.
has_tailscale_ssh_session() {
  local pid=$$ depth=0 stat own sockets here peer holder
  while [[ $pid =~ ^[0-9]+$ ]] && ((pid > 1 && depth++ < 64)); do
    ! is_tailscaled "$pid" || return 0
    stat=$(cat "$PROC_DIR/$pid/stat" 2>/dev/null) || break
    # "pid (name) state parent ...", and the name may hold spaces and brackets too.
    read -r _ pid _ <<<"${stat##*) }"
  done
  own=$(tailscale0_addresses)
  [[ -n $own ]] || return 1
  sockets=$(ss -Htnp 2>/dev/null) || return 1
  # One line for each process that calls itself tailscaled and holds the socket, with its id.
  sockets=$(awk '$1 == "ESTAB" && $4 ~ /:22$/ {
      rest = $0
      while (match(rest, /\("tailscaled",pid=[0-9]+/)) {
        print $4, $5, substr(rest, RSTART + 18, RLENGTH - 18)
        rest = substr(rest, RSTART + RLENGTH)
      }
    }' <<<"$sockets" |
    sed -E 's/:[0-9]+( |$)/\1/g; s/[][]//g; s/%[^ ]*//g')
  while read -r here peer holder; do
    [[ -n $peer && $here != 127.* && $here != ::1 && ${here,,} != ::ffff:127.* ]] || continue
    ! through_tailscale "$here" "$peer" "$own" || ! is_tailscaled "$holder" || return 0
  done <<<"$sockets"
  return 1
}

# Prints each address, once, that has an SSH connection to this machine from outside
# the tailnet. It reads the live sockets, as sudo takes $SSH_CONNECTION out of the
# environment; that variable is only the fallback for a machine where ss does not work.
# Prints "unknown" when neither can tell.
# Tailscale SSH has no socket of sshd, and needs none: it comes in over the tailnet.
ssh_non_tailnet_peers() {
  local connections own here peer
  if ! connections=$(ssh_connections); then
    # Nothing to judge by is no proof that nobody is connected. That this shell came in over
    # Tailscale SSH would not help: somebody else may still be connected from elsewhere.
    if [[ -z ${SSH_CONNECTION:-} ]]; then
      echo unknown
      return
    fi
    read -r peer _ here _ <<<"$SSH_CONNECTION" || true
    connections="$here $peer"
  fi
  own=$(tailscale0_addresses)
  while read -r here peer; do
    [[ -z $peer ]] || through_tailscale "$here" "$peer" "$own" || printf '%s\n' "$peer"
  done <<<"$connections" | sort -u
}

step_firewall() {
  if [[ ${HOLT_SKIP_FIREWALL:-no} == yes ]]; then
    skipped "firewall skipped as requested: run deploy/setup.sh again to turn it on"
    return
  fi
  if ! tailscale_running || ! ip link show tailscale0 >/dev/null 2>&1; then
    skipped "firewall not turned on because Tailscale is not up (it would lock you out)"
    return
  fi
  local st peers
  st=$(ufw status verbose)
  # Turning it on blocks every new connection that is not from the tailnet. Whoever is
  # connected from elsewhere could not come back, so they have to say so first.
  if ! grep -q '^Status: active' <<<"$st" || ! grep -q 'Default: deny (incoming)' <<<"$st"; then
    peers=$(ssh_non_tailnet_peers | paste -sd ' ')
    if [[ -n $peers && ${HOLT_FIREWALL_CONFIRMED:-no} != yes ]]; then
      local dns why="an SSH connection from $peers does not come through Tailscale, and it could not connect again"
      [[ $peers != unknown ]] ||
        why="it is unknown whether somebody is connected over SSH from outside Tailscale ('ss' does not work here), and they could not connect again"
      dns=$(tailscale_dns_name || true)
      skipped "firewall not turned on: $why. Connect with 'ssh ${OWNER:-<user>}@${dns:-<the Tailscale name of this machine>}' and check that it works, then run 'holt setup' (or this again, with 'sudo HOLT_FIREWALL_CONFIRMED=yes ${0/app.new/app}')"
      return
    fi
    [[ -z $peers || $peers == unknown ]] ||
      WARNINGS+=("an SSH connection from $peers does not come through Tailscale: ufw now blocks new connections from there")
  fi
  if ! grep -q '^Status: active' <<<"$st" ||
    ! grep -q 'Default: deny (incoming)' <<<"$st" ||
    ! grep -qE '^Anywhere on tailscale0 +ALLOW IN +Anywhere' <<<"$st"; then
    ufw default deny incoming >/dev/null
    ufw default allow outgoing >/dev/null
    ufw allow in on tailscale0 >/dev/null
    ufw --force enable >/dev/null
    changed
    st=$(ufw status verbose)
  fi
  if grep -E 'ALLOW IN' <<<"$st" | grep -qv 'on tailscale0'; then
    WARNINGS+=("ufw has other ALLOW rules besides tailscale0; check 'sudo ufw status' and remove them so nothing listens on the LAN")
  fi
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

# Installs a narrow AppArmor profile for /usr/bin/bwrap when Ubuntu restricts
# unprivileged user namespaces and no other profile covers bwrap. Never changes
# the sysctl; leaves machines that already ship a bwrap profile untouched, and
# retires Holt's file if an Ubuntu upgrade later brings its own.
step_bwrap_apparmor() {
  refuse_symlink "$BWRAP_APPARMOR_PROFILE"
  local other path
  other=$(other_bwrap_apparmor_profiles)
  if [[ -n $other ]]; then
    if [[ -e $BWRAP_APPARMOR_PROFILE ]]; then
      rm -f -- "$BWRAP_APPARMOR_PROFILE"
      if command -v apparmor_parser >/dev/null && [[ -w $APPARMOR_SECURITYFS/.load ]]; then
        while IFS= read -r path; do
          [[ -n $path ]] || continue
          apparmor_parser -r "$path"
        done <<<"$other"
      fi
      changed
    fi
    return
  fi

  [[ -r $BWRAP_USERNS_SYSCTL && $(<"$BWRAP_USERNS_SYSCTL") == 1 ]] || return 0
  [[ -d $BWRAP_APPARMOR_DIR && -r $APPARMOR_SECURITYFS/profiles ]] || return 0
  command -v apparmor_parser >/dev/null || return 0

  # If something else already allows bwrap to make a sandbox, leave the host alone.
  if [[ ! -e $BWRAP_APPARMOR_PROFILE ]] &&
    runuser -u agent -- /usr/bin/bwrap --unshare-all --ro-bind / / /bin/true >/dev/null 2>&1; then
    return
  fi

  local before=$STATUS profile_changed
  STATUS=unchanged
  ensure_file "$FILES_DIR/holt-bwrap.apparmor" "$BWRAP_APPARMOR_PROFILE" root root 0644
  profile_changed=$STATUS
  STATUS=$before
  [[ $profile_changed == changed ]] && changed

  if [[ $profile_changed == changed ]] ||
    ! grep -qx 'bwrap (enforce)' "$APPARMOR_SECURITYFS/profiles" ||
    ! grep -qx 'unpriv_bwrap (enforce)' "$APPARMOR_SECURITYFS/profiles"; then
    apparmor_parser -r -W "$BWRAP_APPARMOR_PROFILE"
    changed
  fi
}

step_bridge() {
  ensure_dir /usr/local/libexec/holt root root 755
  ensure_file "$FILES_DIR/agentctl" /usr/local/libexec/holt/agentctl root root 0755
  local usage_extract_dest=${USAGE_EXTRACT_INSTALLED:-/usr/local/libexec/holt/usage_extract.py}
  local usage_broker_dest=${USAGE_BROKER_INSTALLED:-/usr/local/libexec/holt/agent-usage-broker}
  cmp -s "$REPO_ROOT/deploy/agentctl/usage_extract.py" "$usage_extract_dest" || USAGE_BROKER_CHANGED=1
  ensure_file "$REPO_ROOT/deploy/agentctl/usage_extract.py" "$usage_extract_dest" root root 0644
  cmp -s "$FILES_DIR/agent-usage-broker" "$usage_broker_dest" || USAGE_BROKER_CHANGED=1
  ensure_file "$FILES_DIR/agent-usage-broker" "$usage_broker_dest" root root 0755
  # What tmux (as agent, in holt-tmux.service) runs for every session. It is
  # deliberately not part of agentctl and not in the sudoers rule below: holt may
  # run any subcommand of agentctl as agent inside holt.service's cgroup, and
  # must not be able to run an arbitrary program there.
  ensure_file "$FILES_DIR/agent-exec" /usr/local/libexec/holt/agent-exec root root 0755
  # What `agentctl chat-start` runs as agent for a chat session (#21): the runner that
  # drives the unmodified claude or codex CLI. Root's file, so the agent cannot change it;
  # like agent-exec it is not named in sudoers. Node's built-ins only, no dependency.
  # The modules go first: a runner never runs without the ones it imports.
  local module
  for module in chat-common.mjs chat-commands.mjs chat-claude.mjs chat-codex.mjs chat-gemini-tools.mjs chat-gemini.mjs; do
    ensure_file "$REPO_ROOT/agent-runner/$module" "/usr/local/libexec/holt/$module" root root 0644
  done
  ensure_file "$REPO_ROOT/agent-runner/runner.mjs" /usr/local/libexec/holt/agent-chat-runner root root 0755
  ensure_file "$REPO_ROOT/agent-runner/private-document.mjs" /usr/local/libexec/holt/agent-document-runner root root 0755
  cmp -s "$FILES_DIR/arena_broker.py" "$ARENA_BROKER_INSTALLED" || ARENA_BROKER_CHANGED=1
  ensure_file "$FILES_DIR/arena_broker.py" "$ARENA_BROKER_INSTALLED" root root 0755
  ensure_file "$REPO_ROOT/agent-runner/arena-runner.mjs" /usr/local/libexec/holt/arena-runner.mjs root root 0644
  cmp -s "$FILES_DIR/agent-chat-broker" "$CHAT_BROKER_INSTALLED" || CHAT_BROKER_CHANGED=1
  ensure_file "$FILES_DIR/agent-chat-broker" "$CHAT_BROKER_INSTALLED" root root 0755
  # The Claude Code hook of the agent sessions (managed settings name it, below):
  # root's file, so the agent cannot change what it sends or where.
  ensure_file "$FILES_DIR/holt-hook" "$HOLT_HOOK" root root 0755
  # What holt may run as the owner, once step_owner_shell (attach) and
  # step_publish (publish) install their rules.
  ensure_file "$FILES_DIR/ownerctl" /usr/local/libexec/holt/ownerctl root root 0755
  visudo -cqf "$FILES_DIR/holt-agentctl.sudoers" >/dev/null ||
    die "the sudoers file did not pass visudo"
  ensure_file "$FILES_DIR/holt-agentctl.sudoers" /etc/sudoers.d/holt-agentctl root root 0440
  visudo -cq >/dev/null || die "sudoers no longer passes visudo, fix it before logging out"
}

# What holds Codex chats (docs/threat-model.md): the guard hook, the managed requirements
# that run it, and the mount point holt-chat.service puts them on. Nothing here changes the
# owner's own Codex: only that service sees these files as /etc/codex.
step_codex_chat() {
  ensure_dir /usr/local/lib/holt root root 755
  ensure_dir "$CODEX_CHAT_DIR" root root 755
  ensure_file "$FILES_DIR/holt-codex-guard" "$CODEX_CHAT_DIR/run-guard" root root 0755
  ensure_file "$FILES_DIR/codex-requirements.toml" "$CODEX_CHAT_DIR/requirements.toml" root root 0644
  # The same file for Arena, whose own sandbox stands in for Codex's, which cannot start in it.
  local arena_requirements
  arena_requirements=$(mktemp -p "$TMP_DIR")
  sed 's/^\(allowed_sandbox_modes = \[.*\)\]$/\1, "external-sandbox"]/' \
    "$FILES_DIR/codex-requirements.toml" >"$arena_requirements"
  ensure_dir "${ARENA_CODEX_DIR%/*}" root root 700
  ensure_dir "$ARENA_CODEX_DIR" root root 755
  ensure_file "$arena_requirements" "$ARENA_CODEX_DIR/requirements.toml" root root 0644
  refuse_symlink "$CODEX_SYSTEM_DIR"
  # Only made when missing: what an owner keeps there is left as it is.
  [[ -d $CODEX_SYSTEM_DIR ]] || ensure_dir "$CODEX_SYSTEM_DIR" root root 755
  # Codex and Arena sandboxes. step_bwrap_apparmor installs a narrow AppArmor
  # profile on Ubuntu 24.04 when needed; the sysctl is never turned off, and
  # chats and Arena runs refuse to start without the sandbox.
  if ! runuser -u agent -- /usr/bin/bwrap --unshare-all --ro-bind / / /bin/true >/dev/null 2>&1; then
    WARNINGS+=("bwrap cannot make a sandbox for agent, so Codex chats and Arena runs will be refused: see docs/operations.md, 'Codex chats'")
  fi
}

# What holds Gemini (Antigravity) chats (docs/decisions/gemini-provider.md): the
# fail-closed guard wrapper and the PreToolUse hooks.json that forces every
# non-read tool call through Holt's guard and ACP permission prompt.
step_gemini_chat() {
  ensure_dir /usr/local/lib/holt root root 755
  ensure_dir "$GEMINI_CHAT_DIR" root root 755
  ensure_file "$FILES_DIR/holt-gemini-guard" "$GEMINI_CHAT_DIR/run-guard" root root 0755
  ensure_file "$FILES_DIR/gemini-hooks.json" "$GEMINI_CHAT_DIR/hooks.json" root root 0644
  # Prepare the mount targets inside agent's home strictly as agent so root never
  # creates paths under /home/agent: holt-chat.service bind-mounts hooks.json RO here, and
  # holt-arena.service the folders of the Claude and Codex sign-ins, which must be there
  # when it starts.
  if [[ -d $AGENT_HOME ]]; then
    local created
    # shellcheck disable=SC2016
    created=$(runuser -u agent -- sh -c '
      home=$1
      [ ! -L "$home" ] && [ -d "$home" ] || exit 1
      made=0
      for sub in .claude .codex .gemini .gemini/config; do
        p="$home/$sub"
        if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then
          exit 2
        elif [ ! -d "$p" ]; then
          mkdir -m 700 "$p" || exit 1
          made=1
        fi
      done
      h="$home/.gemini/config/hooks.json"
      if [ -L "$h" ] || { [ -e "$h" ] && [ ! -f "$h" ]; }; then
        exit 2
      elif [ ! -f "$h" ]; then
        : > "$h" || exit 1
        chmod 600 "$h" || exit 1
        made=1
      fi
      printf "%s\n" "$made"
    ' _ "$AGENT_HOME") || die "could not prepare .claude, .codex and .gemini/config/hooks.json in $AGENT_HOME as agent"
    if [[ $created == 1 ]]; then
      changed
    fi
  fi
}

# What the owner needs to use the clones in /srv/agent/oss-contrib that agent
# owns: the holtgit wrapper, git's permission to work in them, and where they are.
step_workspaces() {
  ensure_file "$SCRIPT_DIR/bin/holtgit" /usr/local/bin/holtgit root root 0755
  if [[ -z $OWNER || $OWNER == root ]]; then
    skipped "no non-root owner user: git safe.directory and OSS_CONTRIB_DIR were not set"
    return
  fi
  local home git_version
  home=$(getent passwd "$OWNER" | cut -d: -f6)
  [[ -n $home ]] || die "owner user '$OWNER' has no home directory"
  # Run as the owner, so root never writes inside the owner's home.
  local owner_git=(runuser -u "$OWNER" -- env -u GIT_CONFIG_GLOBAL -u XDG_CONFIG_HOME
    "HOME=$home" git -C / config --global)
  local pattern='/srv/agent/oss-contrib/*' current rc
  # exit status 1 means the key is not set at all
  current=$("${owner_git[@]}" --get-all safe.directory || [[ $? -eq 1 ]])
  if ! grep -Fqx -- "$pattern" <<<"$current"; then
    "${owner_git[@]}" --add safe.directory "$pattern"
    changed
    git_version=$(git --version | sed -E 's/^[^0-9]*([0-9]+(\.[0-9]+)*).*/\1/')
    if ! dpkg --compare-versions "$git_version" ge 2.46; then
      NOTES+=("to use git as $OWNER inside an agent's project folder, name that folder once: git config --global --add safe.directory <folder>. git 2.46 or newer does not need this, and this machine has $git_version")
    fi
  fi
  for rc in "$home/.profile" "$home/.bashrc"; do
    ensure_owner_line "$rc" 'export OSS_CONTRIB_DIR=/srv/agent/oss-contrib'
  done
}

# Installs the systemd unit and the holt and holt-admin commands. It does not enable or
# start the service: that needs the app in /opt/holt/app and a config file
# (docs/operations.md).
step_holt_service() {
  local unit=/etc/systemd/system/holt.service reload=0
  local chat_changed=$CHAT_BROKER_CHANGED chat_active=0
  local arena_changed=$ARENA_BROKER_CHANGED
  local usage_unit=${USAGE_UNIT:-/etc/systemd/system/holt-usage.service}
  local usage_changed=${USAGE_BROKER_CHANGED:-0}
  ensure_dir /opt/holt root root 755
  ensure_dir /opt/holt/app root root 755
  ensure_dir /opt/holt/app/arena root holt 750
  refuse_symlink "$unit"
  cmp -s "$SYSTEMD_FILES_DIR/holt.service" "$unit" || reload=1
  ensure_file "$SYSTEMD_FILES_DIR/holt.service" "$unit" root root 0644
  refuse_symlink "$CHAT_UNIT"
  cmp -s "$SYSTEMD_FILES_DIR/holt-chat.service" "$CHAT_UNIT" || {
    reload=1
    chat_changed=1
  }
  ! systemctl is-active --quiet holt-chat || chat_active=1
  ensure_file "$SYSTEMD_FILES_DIR/holt-chat.service" "$CHAT_UNIT" root root 0644
  refuse_symlink "$ARENA_UNIT"
  cmp -s "$SYSTEMD_FILES_DIR/holt-arena.service" "$ARENA_UNIT" || {
    reload=1
    arena_changed=1
  }
  ensure_file "$SYSTEMD_FILES_DIR/holt-arena.service" "$ARENA_UNIT" root root 0644
  refuse_symlink "$usage_unit"
  cmp -s "$SYSTEMD_FILES_DIR/holt-usage.service" "$usage_unit" || {
    reload=1
    usage_changed=1
  }
  ensure_file "$SYSTEMD_FILES_DIR/holt-usage.service" "$usage_unit" root root 0644
  ((reload == 0)) || systemctl daemon-reload
  # Never restarted from here: that would end every chat session.
  if ((chat_active && chat_changed)); then
    WARNINGS+=("holt-chat.service or agent-chat-broker changed: 'sudo systemctl restart holt-chat' applies it and ends the running chat sessions")
  fi
  if ! systemctl is-enabled --quiet holt-chat; then
    systemctl enable holt-chat >/dev/null 2>&1
    changed
  fi
  if ! systemctl is-active --quiet holt-chat; then
    systemctl start holt-chat
    changed
  fi
  if ! systemctl is-enabled --quiet holt-arena; then
    systemctl enable holt-arena >/dev/null 2>&1
    changed
  fi
  if ! systemctl is-active --quiet holt-arena; then
    systemctl start holt-arena
    changed
  elif ((arena_changed)); then
    # A restart ends the runs. Without Holt, as during an upgrade, there are none.
    if systemctl is-active --quiet holt; then
      WARNINGS+=("holt-arena.service or arena_broker.py changed: 'sudo systemctl restart holt-arena' applies it and ends the running Arena matches")
    else
      systemctl restart holt-arena
      changed
    fi
  fi
  if ! systemctl is-enabled --quiet holt-usage; then
    systemctl enable holt-usage >/dev/null 2>&1
    changed
  fi
  if ! systemctl is-active --quiet holt-usage; then
    systemctl start holt-usage
    changed
  elif ((usage_changed)); then
    systemctl restart holt-usage
    changed
  fi
  ensure_file "$FILES_DIR/holt-admin" /usr/local/bin/holt-admin root root 0755
  ensure_file "$FILES_DIR/holt" /usr/local/bin/holt root root 0755
  # holt can run it; agent is not in group holt, so agent cannot read or run it.
  ensure_dir /usr/local/libexec/holt root root 755
  ensure_file "$SCRIPT_DIR/bin/holt-askpass" /usr/local/libexec/holt/holt-askpass root holt 0750
}

# Create one browser trust anchor for this machine. Only the leaf key is kept.
mint_local_browser_certificate() (
  local stage
  stage=$(mktemp -d "$(dirname -- "$LOCAL_BROWSER_DIR")/.local-browser.XXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  umask 077
  openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -days 3650 -subj '/CN=Holt local browser CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
    -addext 'keyUsage=critical,keyCertSign' \
    -addext 'nameConstraints=critical,permitted;DNS:holt.internal' \
    -keyout "$stage/ca.key" -out "$stage/ca.crt"
  openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -subj '/CN=holt.internal' -keyout "$stage/server.key" -out "$stage/server.csr"
  cat >"$stage/server.ext" <<'EOF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:holt.internal
EOF
  openssl x509 -req -in "$stage/server.csr" -CA "$stage/ca.crt" -CAkey "$stage/ca.key" \
    -days 3650 -extfile "$stage/server.ext" -out "$stage/server.crt"
  rm -- "$stage/ca.key" "$stage/server.csr" "$stage/server.ext"
  chgrp holt "$stage" "$stage/server.key" "$stage/server.crt"
  chmod 0750 "$stage"
  chmod 0640 "$stage/server.key" "$stage/server.crt"
  chmod 0644 "$stage/ca.crt"
  mv -T -- "$stage" "$LOCAL_BROWSER_DIR"
)

# Prints each address other than loopback that $HOSTS_FILE gives holt.internal.
foreign_local_browser_hosts() {
  awk '{
    sub(/#.*/, "")
    for (i = 2; i <= NF; i++)
      if (tolower($i) == "holt.internal" && $1 != "127.0.0.1" && $1 != "::1") print $1
  }' "$HOSTS_FILE"
}

# Points holt.internal at loopback in $HOSTS_FILE, adding only the lines missing.
ensure_local_browser_hosts() {
  local foreign line address
  refuse_symlink "$HOSTS_FILE"
  foreign=$(foreign_local_browser_hosts)
  if [[ -n $foreign ]]; then
    die "$HOSTS_FILE already points holt.internal to $(paste -sd ' ' <<<"$foreign"). Remove that line, then run this again."
  fi
  for line in "${LOCAL_BROWSER_HOSTS[@]}"; do
    address=${line%% *}
    if ! awk -v address="$address" '{
      sub(/#.*/, "")
      if ($1 == address) for (i = 2; i <= NF; i++) if (tolower($i) == "holt.internal") found = 1
    } END { exit !found }' "$HOSTS_FILE"; then
      # A last line without a newline would otherwise run into this one.
      [[ ! -s $HOSTS_FILE || -z $(tail -c 1 "$HOSTS_FILE") ]] || echo >>"$HOSTS_FILE"
      printf '%s\n' "$line" >>"$HOSTS_FILE"
      changed
    fi
  done
}

# Takes out the lines ensure_local_browser_hosts added, and nothing else.
remove_local_browser_hosts() {
  local kept
  [[ -f $HOSTS_FILE ]] || return 0
  refuse_symlink "$HOSTS_FILE"
  grep -qxF -e "${LOCAL_BROWSER_HOSTS[0]}" -e "${LOCAL_BROWSER_HOSTS[1]}" "$HOSTS_FILE" || return 0
  kept=$(grep -vxF -e "${LOCAL_BROWSER_HOSTS[0]}" -e "${LOCAL_BROWSER_HOSTS[1]}" "$HOSTS_FILE" || true)
  # Rewritten in place, so the file keeps its owner, mode and inode.
  printf '%s\n' "$kept" >"$HOSTS_FILE"
  changed
}

step_local_browser() {
  local unit=$LOCAL_SOCKET_UNIT reload=0 setting
  refuse_symlink "$unit"
  cmp -s "$SYSTEMD_FILES_DIR/holt-local.socket" "$unit" || reload=1
  ensure_file "$SYSTEMD_FILES_DIR/holt-local.socket" "$unit" root root 0644
  ((reload == 0)) || systemctl daemon-reload

  setting=off
  if [[ -f $HOLT_CONFIG ]]; then
    if ! setting=$(/usr/bin/python3 -I - "$HOLT_CONFIG" <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    enabled = tomllib.load(file).get("local_browser", {}).get("enabled", False)
if type(enabled) is not bool:
    sys.exit("local_browser.enabled must be true or false")
print("on" if enabled else "off")
EOF
    ); then
      die "cannot read local_browser.enabled in $HOLT_CONFIG"
    fi
  fi
  if [[ $setting == off ]]; then
    remove_local_browser_hosts
    if systemctl is-enabled --quiet holt-local.socket || systemctl is-active --quiet holt-local.socket; then
      systemctl disable --now holt-local.socket >/dev/null
      changed
      # Holt keeps its copy of the port until it restarts.
      if systemctl is-active --quiet holt; then
        WARNINGS+=("local browser turned off: 'sudo systemctl restart holt' closes port 844")
      fi
    fi
    return
  fi

  local port_start
  port_start=$(<"$UNPRIVILEGED_PORT_START")
  if [[ ! $port_start =~ ^[0-9]+$ ]] || ((port_start <= 844)); then
    die "local browser access requires TCP port 844 to be privileged"
  fi
  ensure_local_browser_hosts
  refuse_symlink "$LOCAL_BROWSER_DIR"
  if [[ ! -e $LOCAL_BROWSER_DIR ]]; then
    apt_install openssl
    mint_local_browser_certificate
    changed
  fi
  ensure_dir "$LOCAL_BROWSER_DIR" root holt 750
  ensure_mode "$LOCAL_BROWSER_DIR/server.key" root holt 640
  ensure_mode "$LOCAL_BROWSER_DIR/server.crt" root holt 640
  ensure_mode "$LOCAL_BROWSER_DIR/ca.crt" root root 644
  if ! systemctl is-enabled --quiet holt-local.socket; then
    systemctl enable holt-local.socket >/dev/null 2>&1
    changed
  fi
  # install.sh and upgrade.sh start the socket together with holt, once the app
  # and database are in place.
  if [[ ${HOLT_LOCAL_SOCKET_START:-yes} == no ]]; then
    return
  fi
  if ! systemctl is-active --quiet holt-local.socket; then
    # systemd refuses to start a socket while its service runs, and Holt gets
    # the port only when it starts. Provisioning never stops Holt.
    if systemctl is-active --quiet holt; then
      WARNINGS+=("local browser turned on: 'sudo systemctl stop holt && sudo systemctl start holt-local.socket holt' opens port 844")
    else
      systemctl start holt-local.socket
      changed
    fi
  fi
}

# The compiler for LaTeX documents, which are hostile (docs/threat-model.md, "Compiling
# LaTeX"). holt.service has no TeX: it connects to a socket that starts one short-lived,
# closed-off service for each document. Nothing runs while there is nothing to compile.
step_latex() {
  local missing=() pkg name reload=0 restart=0
  # Optional: only Applier's resumes need it (install.sh --no-latex sets this).
  if [[ ${HOLT_LATEX:-yes} == no ]]; then
    STATUS=skipped
    return
  fi
  for pkg in "${LATEX_PACKAGES[@]}"; do
    is_installed "$pkg" || missing+=("$pkg")
  done
  if ((${#missing[@]})); then
    NEED_APT_UPDATE=1
    apt_update_if_needed
    apt_get_install "LaTeX (about 580 MB)" --no-install-recommends "${missing[@]}"
    changed
  fi
  # The root folder of the service. systemd makes its empty mount points in it.
  ensure_dir /usr/local/lib/holt root root 755
  ensure_dir /usr/local/lib/holt/latex-root root root 755
  ensure_dir /usr/local/libexec/holt root root 755
  ensure_file "$FILES_DIR/holt-latex-compile" "$LATEX_PROGRAM" root root 0755
  ensure_file "$FILES_DIR/holt-latex-check" "$LATEX_CHECK" root root 0755
  for name in holt-latex@.service holt-latex.socket; do
    refuse_symlink "$LATEX_UNIT_DIR/$name"
    if ! cmp -s "$SYSTEMD_FILES_DIR/$name" "$LATEX_UNIT_DIR/$name"; then
      reload=1
      [[ $name != *.socket ]] || restart=1
    fi
    ensure_file "$SYSTEMD_FILES_DIR/$name" "$LATEX_UNIT_DIR/$name" root root 0644
  done
  ((reload == 0)) || systemctl daemon-reload
  if ! systemctl is-enabled --quiet holt-latex.socket || ! systemctl is-active --quiet holt-latex.socket; then
    systemctl enable --now holt-latex.socket >/dev/null 2>&1
    changed
  elif ((restart)); then
    systemctl restart holt-latex.socket
  fi
}

step_guard() {
  ensure_dir /usr/local/lib/holt root root 755
  ensure_dir "$GUARD_DIR" root root 755
  local file dest
  for file in "${!GUARD_SHA256[@]}"; do
    dest=$GUARD_DIR/$file
    refuse_symlink "$dest"
    if [[ -f $dest ]] && sha256sum "$dest" | grep -q "^${GUARD_SHA256[$file]} "; then
      ensure_mode "$dest" root root 0644
      continue
    fi
    curl -fsSL "https://raw.githubusercontent.com/$OSS_SCOUT_REPO/$GUARD_COMMIT/guard/$file" \
      -o "$TMP_DIR/$file"
    sha256sum "$TMP_DIR/$file" | grep -q "^${GUARD_SHA256[$file]} " ||
      die "guard file $file does not match its pinned hash"
    ensure_file "$TMP_DIR/$file" "$dest" root root 0644
  done
  ensure_file "$FILES_DIR/holt-guard-hook" "$GUARD_RUNNER" root root 0755
  [[ $(/usr/bin/python3 -I "$GUARD_DIR/guard.py" --version) == "guard 1" ]] ||
    die "unexpected guard version"
}

step_claude_settings() {
  ensure_dir /etc/claude-code root root 755
  ensure_dir "$MANAGED_SETTINGS_DIR" root root 755
  jq -e . "$GUARD_DIR/settings.agent.json" >/dev/null || die "guard settings are not valid JSON"
  # Rewrite the hook command to the root-owned isolated wrapper (run-guard, which
  # acts on the agent user only) and omit machine-wide permissions.deny so the
  # owner's own Claude Code on this box keeps working while agent is enforced by
  # guard.py --profile agent.
  #
  # Managed settings cannot be scoped to a user, so what is kept here applies to
  # every Claude Code on the machine, the owner's included:
  # disableBypassPermissionsMode means --dangerously-skip-permissions and
  # bypassPermissions mode do not work for the owner either, and disableAutoMode
  # disables auto mode (which would otherwise skip Holt's phone approval flow).
  # The guard hook itself is a no-op for any user but agent (see run-guard).
  #
  # The Holt hooks tell Holt when the agent needs the owner (Notification,
  # PermissionRequest), has finished a turn (Stop) or is working again
  # (UserPromptSubmit, PostToolUse). holt-hook does nothing in any Claude Code
  # that has no HOLT_SESSION_TOKEN (the owner's own), always exits 0, and has no
  # onFailure: block, so it can never hold the agent up.
  #
  # PermissionRequest is the one that waits: holt-hook puts the request to the owner's
  # phone and waits up to 5 minutes (PERMISSION_WAIT_SECONDS) for an allow or a deny. Its
  # timeout is a little longer than that wait. A timeout is no decision (Claude Code then
  # asks in the terminal), and without onFailure: block it is never a denial either.
  jq --arg runner "$GUARD_RUNNER" --arg hook "$HOLT_HOOK" '
    def holt($event; $matcher; $timeout):
      [{hooks: [{type: "command", command: ($hook + " " + $event), timeout: $timeout}]}
        + (if $matcher == "" then {} else {matcher: $matcher} end)];
    .permissions = {"disableBypassPermissionsMode": "disable", "disableAutoMode": "disable"}
    | .hooks.PreToolUse |= map(.hooks |= map(
        if (.command // "") | contains("guard.py")
        then .command = $runner | .onFailure = "block"
        else .
        end
      ))
    | .hooks.Notification = ((.hooks.Notification // []) + holt("Notification"; ""; 5))
    | .hooks.PermissionRequest = ((.hooks.PermissionRequest // []) + holt("PermissionRequest"; ""; 330))
    | .hooks.Stop = ((.hooks.Stop // []) + holt("Stop"; ""; 5))
    | .hooks.UserPromptSubmit = ((.hooks.UserPromptSubmit // []) + holt("Activity"; ""; 5))
    | .hooks.PostToolUse = ((.hooks.PostToolUse // []) + holt("Activity"; "*"; 5))
  ' "$GUARD_DIR/settings.agent.json" >"$TMP_DIR/managed-guard.json"
  ensure_file "$TMP_DIR/managed-guard.json" "$MANAGED_SETTINGS_FILE" root root 0644
}

installed_npm_pkg_version() {
  local pkg_json=$AGENT_CLI_PREFIX/lib/node_modules/$1/package.json
  [[ -f $pkg_json ]] || return 0
  jq -r '.version // empty' "$pkg_json" 2>/dev/null || true
}

step_agent_clis() {
  ensure_dir /opt/holt root root 755
  ensure_dir "$AGENT_CLI_PREFIX" root agent 750
  local spec pkg bin want have
  for spec in "@anthropic-ai/claude-code:claude:$CLAUDE_CODE_VERSION" "@openai/codex:codex:$CODEX_VERSION"; do
    pkg=${spec%%:*}
    local rest=${spec#*:}
    bin=${rest%%:*}
    want=${rest#*:}
    have=$(installed_npm_pkg_version "$pkg")
    if [[ $have != "$want" || ! -x $AGENT_CLI_PREFIX/bin/$bin ]]; then
      quietly "installing $pkg $want" /usr/bin/npm install -g --prefix "$AGENT_CLI_PREFIX" \
        --no-fund --no-audit --loglevel=error "$pkg@$want"
      chown -R root:agent "$AGENT_CLI_PREFIX"
      chmod 0750 "$AGENT_CLI_PREFIX"
      chmod -R go-w "$AGENT_CLI_PREFIX"
      changed
    fi
  done
  local claude_ver
  claude_ver=$(runuser -u agent -- "$AGENT_CLI_PREFIX/bin/claude" --version 2>/dev/null |
    sed -E 's/^[^0-9]*([0-9]+(\.[0-9]+)*).*/\1/')
  if [[ -z $claude_ver ]] || ! dpkg --compare-versions "$claude_ver" ge "$CLAUDE_CODE_MIN_VERSION"; then
    die "Claude Code ${claude_ver:-unknown} is older than $CLAUDE_CODE_MIN_VERSION (needed for hook onFailure: block)"
  fi
}

# The tmux server of the agent sessions is a system unit of its own, run as agent
# and outside holt.service: its processes are in no cgroup of Holt's, so the
# Holt service keeps its sandbox (PrivateTmp, ProtectHome, KillMode=control-group)
# and a restart of it leaves the sessions running. Its settings are in a file of
# root's, which agent cannot change. A change to either takes effect when the unit
# restarts, which ends the sessions, so it is not restarted from here.
step_tmux() {
  local unit=/etc/systemd/system/holt-tmux.service reload=0 active=0 conf_changed=0
  refuse_symlink /etc/holt/tmux.conf
  cmp -s "$FILES_DIR/tmux.conf" /etc/holt/tmux.conf || conf_changed=1
  ((conf_changed == 0)) || TMUX_CONF_CHANGED=1
  ensure_file "$FILES_DIR/tmux.conf" /etc/holt/tmux.conf root root 0644
  refuse_symlink "$unit"
  cmp -s "$SYSTEMD_FILES_DIR/holt-tmux.service" "$unit" || reload=1
  ! systemctl is-active --quiet holt-tmux || active=1
  ensure_file "$SYSTEMD_FILES_DIR/holt-tmux.service" "$unit" root root 0644
  ((reload == 0)) || systemctl daemon-reload
  if ((reload && active)); then
    WARNINGS+=("holt-tmux.service changed: 'sudo systemctl restart holt-tmux' applies it and ends the running agent sessions")
  elif ((conf_changed && active)); then
    WARNINGS+=("/etc/holt/tmux.conf changed: 'sudo systemctl restart holt-tmux' applies it and ends the running agent sessions")
  fi
  if ! systemctl is-enabled --quiet holt-tmux; then
    systemctl enable holt-tmux >/dev/null 2>&1
    changed
  fi
  if ! systemctl is-active --quiet holt-tmux; then
    systemctl start holt-tmux
    changed
  fi
}

# Prints "on:<owner_shell.unix_user>" when config.toml turns the owner shell on,
# nothing when it does not. Fails when the file cannot be read as TOML.
owner_shell_setting() {
  [[ -f $HOLT_CONFIG ]] || return 0
  /usr/bin/python3 -I - "$HOLT_CONFIG" <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    table = tomllib.load(file).get("owner_shell", {})
if isinstance(table, dict) and table.get("enabled") is True:
    user = table.get("unix_user")
    print("on:" + (user if isinstance(user, str) else ""))
EOF
}

# With the shell off, holt has no way to run anything as the owner. A shell that
# is running is left alone: stopping it would end what the owner has in it.
remove_owner_shell_bridge() {
  if [[ -e $OWNER_SHELL_SUDOERS || -L $OWNER_SHELL_SUDOERS ]]; then
    rm -f -- "$OWNER_SHELL_SUDOERS"
    changed
  fi
  [[ -e $OWNER_SHELL_UNIT ]] || return 0
  if systemctl is-enabled --quiet holt-owner-shell; then
    systemctl disable holt-owner-shell >/dev/null 2>&1
    changed
  fi
  if systemctl is-active --quiet holt-owner-shell; then
    WARNINGS+=("the owner shell is turned off but its server still runs: 'sudo systemctl stop holt-owner-shell' ends it")
  fi
}

# The tmux server of the owner shell runs as the owner, in a unit of its own, and
# holt may only attach to it, through ownerctl. Like holt-tmux, it is never
# restarted from here: that would end the shell.
step_owner_shell() {
  local setting user group reload=0 active=0
  if ! setting=$(owner_shell_setting 2>/dev/null); then
    skipped "owner shell: $HOLT_CONFIG cannot be read as TOML, so nothing of it was changed"
    return
  fi
  if [[ $setting != on:* ]]; then
    remove_owner_shell_bridge
    return
  fi
  user=${setting#on:}
  [[ $user =~ ^[a-z_][a-z0-9_-]{0,31}$ && $user != root && $user != holt && $user != agent ]] ||
    die "owner_shell.unix_user in $HOLT_CONFIG must be your own login user, not root, holt or agent"
  id "$user" >/dev/null 2>&1 || die "owner_shell.unix_user '$user' does not exist"
  [[ $(id -u "$user") != 0 ]] || die "owner_shell.unix_user '$user' is root under another name"
  group=$(id -gn "$user")

  # The shell works in the shared clones.
  if ! id -nG "$user" | tr ' ' '\n' | grep -qx contrib; then
    usermod -aG contrib "$user"
    changed
  fi
  if [[ $user != "$OWNER" ]]; then
    WARNINGS+=("owner_shell.unix_user is $user: run this with HOLT_OWNER=$user so git trusts the shared clones for them")
  fi
  # The owner's server reads tmux.conf, and may not list what else is there.
  if ! getfacl -cp /etc/holt | grep -qx "user:$user:--x"; then
    setfacl -m "u:$user:--x" /etc/holt
    changed
  fi
  # The socket folder: the owner's alone. Not under their home, which
  # holt.service cannot see (ProtectHome=yes).
  ensure_dir "$OWNER_SOCKET_DIR" "$user" "$group" 700

  sed "s/@OWNER_USER@/$user/g" "$SYSTEMD_FILES_DIR/holt-owner-shell.service" \
    >"$TMP_DIR/holt-owner-shell.service"
  refuse_symlink "$OWNER_SHELL_UNIT"
  cmp -s "$TMP_DIR/holt-owner-shell.service" "$OWNER_SHELL_UNIT" || reload=1
  ! systemctl is-active --quiet holt-owner-shell || active=1
  ensure_file "$TMP_DIR/holt-owner-shell.service" "$OWNER_SHELL_UNIT" root root 0644
  ((reload == 0)) || systemctl daemon-reload
  if ((reload && active)); then
    WARNINGS+=("holt-owner-shell.service changed: 'sudo systemctl restart holt-owner-shell' applies it and ends the owner shell")
  elif ((${TMUX_CONF_CHANGED:-0} && active)); then
    WARNINGS+=("/etc/holt/tmux.conf changed: 'sudo systemctl restart holt-owner-shell' applies it and ends the owner shell")
  fi
  if ! systemctl is-enabled --quiet holt-owner-shell; then
    systemctl enable holt-owner-shell >/dev/null 2>&1
    changed
  fi
  if ((!active)); then
    systemctl start holt-owner-shell
    changed
  fi

  # Last, so the rule never names a user whose server was not set up.
  sed "s/@OWNER_USER@/$user/g" "$FILES_DIR/holt-ownerctl.sudoers" >"$TMP_DIR/holt-ownerctl.sudoers"
  visudo -cqf "$TMP_DIR/holt-ownerctl.sudoers" >/dev/null ||
    die "the owner shell sudoers file did not pass visudo"
  ensure_file "$TMP_DIR/holt-ownerctl.sudoers" "$OWNER_SHELL_SUDOERS" root root 0440
  visudo -cq >/dev/null || die "sudoers no longer passes visudo, fix it before logging out"
}

# Prints the owner user Publish runs as, when config.toml names one:
# publish.unix_user, or else owner_shell.unix_user. Fails on a bad file.
publish_owner_setting() {
  [[ -f $HOLT_CONFIG ]] || return 0
  /usr/bin/python3 -I - "$HOLT_CONFIG" <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    config = tomllib.load(file)
for name in ("publish", "owner_shell"):
    table = config.get(name, {})
    user = table.get("unix_user") if isinstance(table, dict) else None
    if isinstance(user, str) and user:
        print(user)
        break
EOF
}

# The read-only checkout of oss-scout that holds the text checker, and the weekly
# timer that updates it. root's, with no token.
ensure_scout_checkout() {
  refuse_symlink "$SCOUT_DIR"
  if [[ ! -e $SCOUT_DIR ]]; then
    env GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
      git -c core.hooksPath=/dev/null -c submodule.recurse=false \
      clone --quiet --depth 1 --branch main "$SCOUT_REPO_URL" "$SCOUT_DIR"
    changed
  fi
  [[ -d $SCOUT_DIR/.git && -f $SCOUT_DIR/scout/__main__.py ]] ||
    die "$SCOUT_DIR is not an oss-scout checkout: move it away and run this again"
  ensure_dir "$SCOUT_DIR" root root 755

  local name reload=0
  for name in holt-oss-scout-update.service holt-oss-scout-update.timer; do
    refuse_symlink "$SCOUT_UPDATE_UNIT_DIR/$name"
    cmp -s "$SYSTEMD_FILES_DIR/$name" "$SCOUT_UPDATE_UNIT_DIR/$name" || reload=1
    ensure_file "$SYSTEMD_FILES_DIR/$name" "$SCOUT_UPDATE_UNIT_DIR/$name" root root 0644
  done
  ((reload == 0)) || systemctl daemon-reload
  if ! systemctl is-enabled --quiet holt-oss-scout-update.timer; then
    systemctl enable --now holt-oss-scout-update.timer >/dev/null 2>&1
    changed
  fi
}

# What Publish needs. It does not depend on the owner shell being turned on.
step_publish() {
  local user group
  if ! user=$(publish_owner_setting 2>/dev/null); then
    skipped "publish: $HOLT_CONFIG cannot be read as TOML, so nothing of it was changed"
    return
  fi
  # Only Scout's picks are published. A checkout that is there is kept up to date.
  if scout_configured || [[ -e $SCOUT_DIR || -L $SCOUT_DIR ]]; then
    ensure_scout_checkout
  fi
  if [[ -z $user ]]; then
    if [[ -e $PUBLISH_SUDOERS || -L $PUBLISH_SUDOERS ]]; then
      rm -f -- "$PUBLISH_SUDOERS"
      changed
    fi
    return
  fi
  [[ $user =~ ^[a-z_][a-z0-9_-]{0,31}$ && $user != root && $user != holt && $user != agent ]] ||
    die "the publish owner user in $HOLT_CONFIG must be your own login user, not root, holt or agent"
  id "$user" >/dev/null 2>&1 || die "the publish owner user '$user' does not exist"
  [[ $(id -u "$user") != 0 ]] || die "the publish owner user '$user' is root under another name"
  group=$(id -gn "$user")

  # Publish pushes from the shared clones.
  if ! id -nG "$user" | tr ' ' '\n' | grep -qx contrib; then
    usermod -aG contrib "$user"
    changed
  fi
  ensure_dir "$OWNER_GH_DIR" "$user" "$group" 700
  if [[ ! -s $OWNER_GH_DIR/hosts.yml ]]; then
    WARNINGS+=("Publish has no GitHub login yet: as $user run 'GH_CONFIG_DIR=$OWNER_GH_DIR gh auth login --insecure-storage'")
  fi

  # Last, so the rule never names a user who is not set up.
  sed "s/@OWNER_USER@/$user/g" "$FILES_DIR/holt-ownerctl-publish.sudoers" \
    >"$TMP_DIR/holt-ownerctl-publish.sudoers"
  visudo -cqf "$TMP_DIR/holt-ownerctl-publish.sudoers" >/dev/null ||
    die "the publish sudoers file did not pass visudo"
  ensure_file "$TMP_DIR/holt-ownerctl-publish.sudoers" "$PUBLISH_SUDOERS" root root 0440
  visudo -cq >/dev/null || die "sudoers no longer passes visudo, fix it before logging out"
}

# Expose oss-scout's /contribute skill as a personal Claude Code skill for the
# agent user. Sessions run in clones under /srv/agent/oss-contrib, so project
# skills from $SCOUT_DIR do not load automatically. A root-owned symlink to the
# read-only checkout keeps the skill current with the weekly update timer while
# preventing agent from editing it.
step_agent_skills() {
  # Not there on a Holt without Scout, which has no use for the skill.
  [[ -d $SCOUT_DIR ]] || return 0
  local skill_src=$SCOUT_DIR/.claude/skills/contribute
  refuse_symlink "$SCOUT_DIR"
  refuse_symlink "$SCOUT_DIR/.claude"
  refuse_symlink "$SCOUT_DIR/.claude/skills"
  refuse_symlink "$skill_src"
  [[ -f $skill_src/SKILL.md ]] ||
    die "agent skills: $skill_src/SKILL.md is missing in $SCOUT_DIR"

  # Create .claude and .claude/skills strictly as agent so root never creates
  # directories inside agent's home.
  local created
  # shellcheck disable=SC2016 # $1/$home/$sub/$p/$made expand inside sh -c, not here
  created=$(runuser -u agent -- sh -c '
    home=$1
    [ ! -L "$home" ] && [ -d "$home" ] || exit 1
    made=0
    for sub in .claude .claude/skills; do
      p="$home/$sub"
      if [ -L "$p" ]; then
        echo "symlink:$p" >&2
        exit 2
      elif [ -e "$p" ] && [ ! -d "$p" ]; then
        echo "notdir:$p" >&2
        exit 2
      elif [ ! -d "$p" ]; then
        mkdir "$p" || exit 1
        made=1
      fi
    done
    printf "%s\n" "$made"
  ' _ "$AGENT_HOME") || die "could not prepare $AGENT_HOME/.claude/skills as agent"
  if [[ $created == 1 ]]; then
    changed
  fi

  # Traverse strictly with O_DIRECTORY | O_NOFOLLOW so a symlink planted by agent
  # can never redirect root outside $AGENT_HOME/.claude/skills, then atomically
  # place the root-owned symlink to $skill_src.
  local link_state
  link_state=$(/usr/bin/python3 -I - "$AGENT_HOME" "$skill_src" <<'EOF'
import errno
import os
import secrets
import stat
import sys

agent_home, target = sys.argv[1], sys.argv[2]
dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

def open_dir(name: str, dir_fd: int | None = None) -> int:
    if dir_fd is None:
        return os.open(name, dir_flags)
    return os.open(name, dir_flags, dir_fd=dir_fd)

home_fd = claude_fd = skills_fd = -1
try:
    home_fd = open_dir(agent_home)
    claude_fd = open_dir(".claude", home_fd)
    skills_fd = open_dir("skills", claude_fd)

    want_uid = os.geteuid()
    want_gid = os.getegid()
    try:
        info = os.lstat("contribute", dir_fd=skills_fd)
    except FileNotFoundError:
        info = None
    if info is not None:
        if not stat.S_ISLNK(info.st_mode):
            print("contribute exists and is not a symlink", file=sys.stderr)
            sys.exit(2)
        if (
            os.readlink("contribute", dir_fd=skills_fd) == target
            and info.st_uid == want_uid
            and info.st_gid == want_gid
        ):
            print("unchanged")
            sys.exit(0)

    tmp = f".contribute.{secrets.token_hex(8)}.tmp"
    os.symlink(target, tmp, dir_fd=skills_fd)
    try:
        os.replace(tmp, "contribute", src_dir_fd=skills_fd, dst_dir_fd=skills_fd)
    except OSError:
        try:
            os.unlink(tmp, dir_fd=skills_fd)
        except OSError:
            pass
        raise
    print("changed")
except OSError as error:
    if error.errno == errno.ELOOP:
        print(f"refusing symlink in path under {agent_home}", file=sys.stderr)
    else:
        print(str(error), file=sys.stderr)
    sys.exit(1)
finally:
    for fd in (skills_fd, claude_fd, home_fd):
        if fd >= 0:
            os.close(fd)
EOF
  ) || die "could not link $AGENT_HOME/.claude/skills/contribute to $skill_src"
  if [[ $link_state == changed ]]; then
    changed
  fi
}

step_ntfy() {
  local arch
  arch=$(dpkg --print-architecture)
  ensure_apt_repo ntfy https://archive.ntfy.sh/apt/keyring.gpg no \
    "$NTFY_KEY_FPR" \
    "deb [arch=$arch signed-by=/etc/apt/keyrings/ntfy.gpg] https://archive.ntfy.sh/apt stable main" \
    archive.ntfy.sh ntfy
  apt_install_candidate ntfy

  local dns
  dns=$(tailscale_dns_name || true)
  local before=$STATUS
  STATUS=unchanged
  {
    echo "# Managed by Holt deploy/provision.sh. Changes here are overwritten."
    if [[ -n $dns ]]; then
      printf 'base-url: "https://%s:%s"\n' "$dns" "$NTFY_SERVE_PORT"
    fi
    cat <<EOF
listen-http: "127.0.0.1:$NTFY_PORT"
auth-file: "/var/lib/ntfy/user.db"
auth-default-access: "deny-all"
behind-proxy: true
EOF
  } | ensure_content /etc/ntfy/server.yml root root 0644
  local config_changed=$STATUS
  STATUS=$before
  [[ $config_changed == changed ]] && changed

  ensure_dir /var/lib/ntfy ntfy ntfy 700
  if ! systemctl is-enabled --quiet ntfy; then
    systemctl enable ntfy >/dev/null 2>&1
    changed
  fi
  if [[ $config_changed == changed ]] || ! systemctl is-active --quiet ntfy; then
    systemctl restart ntfy
    changed
  fi

  # Wait for ntfy to become healthy and initialize /var/lib/ntfy/user.db
  local i ready=0
  for ((i = 0; i < 15; i++)); do
    if [[ -f /var/lib/ntfy/user.db ]] && curl -fsS "http://127.0.0.1:$NTFY_PORT/v1/health" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
  if ((!ready)); then
    journalctl -u ntfy -n 20 --no-pager >&2 || true
    die "ntfy did not become ready with /var/lib/ntfy/user.db within 15s"
  fi

  local ntfy=(runuser -u ntfy -- ntfy)
  local topic_file=/etc/holt/ntfy-topic token_file=/etc/holt/credentials/ntfy-token
  local phone_file=/etc/holt/credentials/ntfy-phone-password
  local topic
  if [[ ! -s $topic_file ]]; then
    printf 'holt-%s\n' "$(random_hex 8)" >"$TMP_DIR/topic"
    ensure_file "$TMP_DIR/topic" "$topic_file" root holt 0640
  else
    ensure_mode "$topic_file" root holt 0640
  fi
  topic=$(<"$topic_file")

  local users
  users=$("${ntfy[@]}" user list 2>&1) || die "ntfy user list failed: $users"
  if ! grep -qE '^user holtpub ' <<<"$users"; then
    NTFY_PASSWORD=$(random_hex 24) "${ntfy[@]}" user add --role=user holtpub >/dev/null
    changed
  fi
  if ! grep -qE '^user phone ' <<<"$users"; then
    local pw
    pw=$(random_hex 12)
    NTFY_PASSWORD=$pw "${ntfy[@]}" user add --role=user phone >/dev/null
    printf '%s\n' "$pw" >"$TMP_DIR/phone-pw"
    ensure_file "$TMP_DIR/phone-pw" "$phone_file" root root 0600
    changed
  elif [[ ! -s $phone_file ]]; then
    local pw
    pw=$(random_hex 12)
    NTFY_PASSWORD=$pw "${ntfy[@]}" user change-pass phone >/dev/null
    printf '%s\n' "$pw" >"$TMP_DIR/phone-pw"
    ensure_file "$TMP_DIR/phone-pw" "$phone_file" root root 0600
    changed
  else
    ensure_mode "$phone_file" root root 0600
  fi

  local access
  access=$("${ntfy[@]}" access 2>&1) || die "ntfy access failed: $access"
  if ! ntfy_user_has_access "$access" holtpub "write-only access to topic $topic"; then
    "${ntfy[@]}" access holtpub "$topic" write-only >/dev/null
    changed
  fi
  if ! ntfy_user_has_access "$access" phone "read-only access to topic $topic"; then
    "${ntfy[@]}" access phone "$topic" read-only >/dev/null
    changed
  fi

  if [[ ! -s $token_file ]]; then
    local out token
    out=$("${ntfy[@]}" token add --label=holt holtpub)
    token=$(grep -oE 'tk_[A-Za-z0-9]+' <<<"$out" | head -n1)
    [[ -n $token ]] || die "could not create the ntfy token"
    printf '%s\n' "$token" >"$TMP_DIR/ntfy-token"
    ensure_file "$TMP_DIR/ntfy-token" "$token_file" root root 0600
    changed
  else
    ensure_mode "$token_file" root root 0600
  fi
}

# ntfy_serve_state DNS: what port $NTFY_SERVE_PORT of this machine's tailnet address does now.
# As serve_state in install-common.sh does for port 443, and word for word the same in
# setup.sh and provision.sh (a test compares them).
#   ntfy            it hands / to ntfy on the tailnet only, and does nothing else
#   free            nothing uses it
#   funnel          it is open to the whole internet
#   other <what>    something else uses it, alone or next to ntfy
#   unknown         Tailscale did not say, so nothing may be changed
ntfy_serve_state() {
  local config
  config=$(tailscale serve status --json 2>/dev/null) || {
    echo unknown
    return
  }
  /usr/bin/python3 -I -c '
import json
import sys

dns, port, target = sys.argv[1:]


def state(config):
    # A "tailscale serve" without --bg keeps its settings apart, for as long as it runs.
    running = [part or {} for part in (config.get("Foreground") or {}).values()]
    configs = [config, *running]
    if any(on and name.endswith(":" + port)
           for part in configs for name, on in (part.get("AllowFunnel") or {}).items()):
        return "funnel"
    sites = tcp = 0
    for part in configs:
        for name, site in (part.get("Web") or {}).items():
            if not name.endswith(":" + port):
                continue
            sites += 1
            handlers = (site or {}).get("Handlers") or {}
            for path, handler in handlers.items():
                handler = handler or {}
                if name != f"{dns}:{port}" or path != "/" or handler != {"Proxy": target}:
                    what = handler.get("Proxy") or handler.get("Path") or "a fixed text"
                    if name == f"{dns}:{port}" and path == "/" and what == target:
                        what += " with more settings"
                    return "other https://" + name + path + " -> " + what
            if not handlers:
                return "other https://" + name + " -> nothing"
        entry = (part.get("TCP") or {}).get(port)
        if entry is not None:
            tcp += 1
            if entry != {"HTTPS": True}:
                return f"other TCP port {port} -> " + (entry.get("TCPForward") or "HTTP")
    if not sites and not tcp:
        return "free"
    # What is left is ntfy alone, if both halves are there and stay when a terminal closes.
    if any(port in (part.get("TCP") or {}) or
           any(name.endswith(":" + port) for name in part.get("Web") or {}) for part in running):
        return f"other port {port} -> a \"tailscale serve\" that runs in a terminal"
    if not sites or not tcp:
        return f"other port {port} -> an incomplete setting"
    return "ntfy"


try:
    print("".join(c if c.isprintable() else "?" for c in state(json.loads(sys.stdin.read()) or {})))
except (ValueError, AttributeError, TypeError):
    print("unknown")
' "$1" "$NTFY_SERVE_PORT" "http://127.0.0.1:$NTFY_PORT" <<<"$config"
}

# What already uses the port is never replaced, and Funnel, which is open to the internet,
# never accepted.
step_ntfy_serve() {
  if ! tailscale_running; then
    skipped "ntfy is not on the tailnet yet: log in to Tailscale and run this script again"
    return
  fi
  if ! tailscale_has_certs; then
    skipped "Tailscale HTTPS certificates are off: enable MagicDNS and HTTPS Certificates in the Tailscale admin page, then run this script again"
    return
  fi
  local dns state serve_err port="port $NTFY_SERVE_PORT of this machine's tailnet address"
  if ! dns=$(tailscale_dns_name) || [[ -z $dns ]]; then
    skipped "ntfy is not on the tailnet yet: Tailscale gave this machine no name. Turn on MagicDNS in the Tailscale admin page, then run this script again"
    return
  fi
  state=$(ntfy_serve_state "$dns")
  case $state in
  ntfy) return ;;
  free) ;;
  funnel)
    skipped "$port is open to the whole internet through Tailscale Funnel, and phone alerts (ntfy) must never be. Nothing was changed. Turn Funnel off for it (tailscale funnel status shows what uses it), then run this script again"
    return
    ;;
  other*)
    local free_it="sudo tailscale serve --https=$NTFY_SERVE_PORT off"
    # "off" only finds what is served under the name this machine has now.
    [[ $state != "other https://"* || $state == "other https://$dns:"* ]] ||
      free_it="sudo tailscale serve reset (it clears the other ports too)"
    skipped "$port is already in use by Tailscale: ${state#other }. It was left as it is, so phone alerts (ntfy) are not on the tailnet. Free the port, if you no longer need what is on it (tailscale serve status): $free_it, then run this script again"
    return
    ;;
  *)
    skipped "'tailscale serve status --json' could not be read, so $port was left as it is and phone alerts (ntfy) may not work. Look at 'tailscale serve status', then run this script again"
    return
    ;;
  esac
  if serve_err=$(timeout 60 tailscale serve --bg --https="$NTFY_SERVE_PORT" "http://127.0.0.1:$NTFY_PORT" 2>&1); then
    changed
  else
    skipped "tailscale serve failed (${serve_err:-timed out}): check MagicDNS and HTTPS certificates in the Tailscale admin page, then run this script again"
  fi
}

# --- main ------------------------------------------------------------------

WAIT_FOR_APT_ONLY=0
while (($#)); do
  case $1 in
  # For upgrade.sh, which waits while Holt still runs. Nothing else happens.
  --wait-for-apt)
    WAIT_FOR_APT_ONLY=1
    shift
    ;;
  --only)
    (($# >= 2)) || die "--only takes the steps to run, such as --only packages,users,tailscale"
    HOLT_ONLY=$2
    [[ -n $HOLT_ONLY ]] || die "--only needs at least one step: ${STEP_NAMES[*]}"
    shift 2
    ;;
  *) die "unknown option: $1 (the only one is --only <step,step,...>)" ;;
  esac
done
[[ -z ${HOLT_ONLY:-} ]] || choose_steps "$HOLT_ONLY"

[[ $EUID -eq 0 ]] || die "run as root: sudo $0"
# shellcheck disable=SC1091
. /etc/os-release
[[ $ID == ubuntu ]] || die "this script is for Ubuntu, found $ID"
dpkg --compare-versions "$VERSION_ID" ge 24.04 || die "needs Ubuntu 24.04 or newer, found $VERSION_ID"
if ((WAIT_FOR_APT_ONLY)); then
  wait_for_apt
  exit 0
fi

# LaTeX is there for Applier's resumes only, so it is kept where it already is and
# otherwise added when asked for: HOLT_LATEX=yes, --only latex, or install.sh --latex.
LATEX_LEFT_OUT=0
if [[ -z ${HOLT_LATEX:-} ]]; then
  if ((${#ONLY_STEPS[@]})) || [[ -e $LATEX_UNIT_DIR/holt-latex.socket ]]; then
    HOLT_LATEX=yes
  else
    HOLT_LATEX=no
    LATEX_LEFT_OUT=1
  fi
fi

step packages step_packages
step unattended-upgrades step_unattended_upgrades
step node step_node
step users step_users
step folders step_folders
step tailscale step_tailscale
step firewall step_firewall
step bwrap-apparmor step_bwrap_apparmor
step agentctl-bridge step_bridge
step codex-chat step_codex_chat
step gemini-chat step_gemini_chat
step workspaces step_workspaces
step holt-service step_holt_service
step local-browser step_local_browser
step latex step_latex
step guard step_guard
step claude-settings step_claude_settings
step agent-clis step_agent_clis
step tmux step_tmux
step owner-shell step_owner_shell
step publish step_publish
step agent-skills step_agent_skills
step ntfy step_ntfy
step ntfy-serve step_ntfy_serve

if ((${#WARNINGS[@]})); then
  echo
  echo "Needs your attention:"
  printf '  - %s\n' "${WARNINGS[@]}"
fi
if ((${#NOTES[@]})); then
  echo
  printf 'Note: %s\n' "${NOTES[@]}"
fi
# The script that called this one says itself what comes next.
[[ ${HOLT_GUIDED:-no} != yes ]] || exit 0
echo
if ((${#ONLY_STEPS[@]})); then
  echo "Done with these steps only: ${ONLY_STEPS[*]}."
  exit 0
fi
if ((LATEX_LEFT_OUT)); then
  echo "The LaTeX compiler was left out. Only Applier's resumes need it (about 580 MB):"
  echo "'sudo $0 --only latex' adds it at any time."
fi
echo "Done. Manual steps and checks: deploy/README.md, then run deploy/verify-boundary.sh."
