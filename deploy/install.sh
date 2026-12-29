#!/usr/bin/env bash
# Installs Holt from an unpacked release on Ubuntu 24.04 or newer, x86-64:
#
#     sudo ./holt-<version>-linux-x64/deploy/install.sh --tailscale-login <you@example.com>
#
# It runs provision.sh (users, tools, firewall, services), puts the app in
# /opt/holt/app, writes /etc/holt/config.toml, turns on the daily backup, starts
# Holt and checks it. Safe to run again: each step prints "changed",
# "unchanged", "skipped" or "needs you". docs/install.md is the guide.
set -euo pipefail
umask 022

PROG=install
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RELEASE_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
# shellcheck source=deploy/install-common.sh
. "$SCRIPT_DIR/install-common.sh"
cd /

usage() {
  cat <<'EOF'
usage: sudo deploy/install.sh [options]

  --tailscale-login <login>  the login you sign in to Tailscale with (asked when missing)
  --owner <user>             your own login user on this machine (default: who ran sudo)
  --origin <https://...>     the address you open Holt at (default: this machine's
                             Tailscale name, https://<machine>.<tailnet>.ts.net)
  --scout <data> <branch> <tool>
                             connect OSS Scout: your data repository (owner/name), the
                             branch it writes to, and your copy of oss-scout (owner/name)
  --owner-shell              a terminal of your own login user in the browser
  --no-latex                 leave out the LaTeX compiler (about 580 MB, for Applier's resumes)
  --latex                    put it back after --no-latex
  --no-dictation             leave out speech to text (731 MB, and about 1.3 GB of memory
                             while it is used)
  --dictation                put it back after --no-dictation
  --adopt                    manage a Holt that was set up by hand before
EOF
}

LOGIN='' OWNER_USER='' ORIGIN='' SCOUT_DATA='' SCOUT_BRANCH='' SCOUT_TOOL=''
OWNER_SHELL=0 ADOPT=0 LATEX='' DICTATION=''
while (($#)); do
  case $1 in
  --tailscale-login)
    (($# >= 2)) || die "--tailscale-login takes a value"
    LOGIN=$2
    shift 2
    ;;
  --owner)
    (($# >= 2)) || die "--owner takes a value"
    OWNER_USER=$2
    shift 2
    ;;
  --origin)
    (($# >= 2)) || die "--origin takes a value"
    ORIGIN=$2
    shift 2
    ;;
  --scout)
    (($# >= 4)) || die "--scout takes three values: <data repo> <branch> <tool repo>"
    SCOUT_DATA=$2 SCOUT_BRANCH=$3 SCOUT_TOOL=$4
    shift 4
    ;;
  --owner-shell)
    OWNER_SHELL=1
    shift
    ;;
  --no-latex)
    LATEX=no
    shift
    ;;
  --latex)
    LATEX=yes
    shift
    ;;
  --no-dictation)
    DICTATION=no
    shift
    ;;
  --dictation)
    DICTATION=yes
    shift
    ;;
  --adopt)
    ADOPT=1
    shift
    ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage >&2 || true
    die "unknown option: $1"
    ;;
  esac
done

# --- what was asked ----------------------------------------------------------

valid_login() { [[ $1 =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]]; }
valid_repo() { [[ $1 =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && $1 != */. && $1 != */.. ]]; }
valid_branch() { [[ $1 =~ ^[A-Za-z0-9._/-]+$ && $1 != *..* && $1 != /* && $1 != */ ]]; }
valid_origin() { [[ $1 =~ ^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]]; }
valid_user() { [[ $1 =~ ^[a-z_][a-z0-9_-]{0,31}$ && $1 != root && $1 != holt && $1 != agent ]]; }

check_arguments() {
  LOGIN=${LOGIN:-$(marker_get login)}
  [[ -z $LOGIN ]] || valid_login "$LOGIN" ||
    die "--tailscale-login: '$LOGIN' does not look like a Tailscale login, such as you@example.com or you@github"
  [[ -z $ORIGIN ]] || valid_origin "$ORIGIN" ||
    die "--origin: give it as https://<machine>.<tailnet>.ts.net, with no path and no / at the end"
  if [[ -n $SCOUT_DATA ]]; then
    valid_repo "$SCOUT_DATA" || die "--scout: '$SCOUT_DATA' is not a repository as owner/name"
    valid_branch "$SCOUT_BRANCH" || die "--scout: '$SCOUT_BRANCH' is not a branch name"
    valid_repo "$SCOUT_TOOL" || die "--scout: '$SCOUT_TOOL' is not a repository as owner/name"
  fi
  OWNER_USER=${OWNER_USER:-$(marker_get owner)}
  OWNER_USER=${OWNER_USER:-${SUDO_USER:-}}
  if [[ -n $OWNER_USER ]]; then
    valid_user "$OWNER_USER" || die "--owner: '$OWNER_USER' must be your own login user, not root, holt or agent"
    id "$OWNER_USER" >/dev/null 2>&1 || die "--owner: there is no user '$OWNER_USER' on this machine"
    [[ $(id -u "$OWNER_USER") != 0 ]] || die "--owner: '$OWNER_USER' is root under another name"
  elif ((OWNER_SHELL)); then
    die "--owner-shell needs your login user: add --owner <user>"
  fi
  LATEX=${LATEX:-$(marker_get latex)}
  LATEX=${LATEX:-yes}
  DICTATION=${DICTATION:-$(marker_get dictation)}
  DICTATION=${DICTATION:-yes}
}

# The login is the one thing Holt cannot guess: it is who may sign in.
ask_login() {
  [[ -z $LOGIN && ! -f $CONFIG ]] || return 0
  if [[ ! -t 0 ]]; then
    die "add --tailscale-login <the login you sign in to Tailscale with>"
  fi
  read -r -p "The login you sign in to Tailscale with (such as you@example.com): " LOGIN
  valid_login "$LOGIN" || die "'$LOGIN' does not look like a Tailscale login"
}

# --- steps -------------------------------------------------------------------

step_preflight() {
  local found
  release_version "$RELEASE_DIR" >/dev/null ||
    die "$RELEASE_DIR is not a Holt release: download holt-<version>-linux-x64.tar.gz from the releases page and unpack it (docs/install.md)"
  take_lock
  [[ ! -e $UPGRADE_STATE ]] ||
    die "an upgrade did not finish: run deploy/upgrade.sh again with the same file, which rolls it back first"
  found=$(holt_evidence)
  if [[ -n $found && ! -f $MARKER ]] && ((!ADOPT)); then
    die "this machine already has a Holt that install.sh did not set up ($found). Nothing was changed. To let install.sh manage it, back it up and run this again with --adopt (docs/install.md, \"A Holt set up by hand\")."
  fi
  # Migrations only go forward: an older app cannot open what a newer one wrote.
  local kept newest
  kept=$(database_schema)
  newest=$(release_schema "$RELEASE_DIR")
  ((kept <= newest)) ||
    die "the database kept in $DATA_DIR comes from a newer Holt (schema $kept) than $(release_version "$RELEASE_DIR") (schema $newest): install that newer release, or the same one again. Nothing was changed."
  if [[ ! -f $MARKER ]]; then
    local mb=4000
    [[ $LATEX == yes ]] || mb=3400
    [[ $DICTATION != yes ]] || mb=$((mb + 800))
    need_space / "$mb" "Installing Holt and its tools"
    need_network
  fi
  report preflight ok
}

# Written before anything else changes, so a run that stops halfway may run again.
step_marker() {
  # provision.sh gives it to group holt later. Its mode is left as provision.sh sets it.
  [[ -d $HOLT_ETC ]] || install -d -m 0750 "$HOLT_ETC"
  if [[ $(marker_get latex) == "$LATEX" && $(marker_get owner) == "$OWNER_USER" &&
    $(marker_get login) == "$LOGIN" && $(marker_get dictation) == "$DICTATION" ]]; then
    report marker unchanged
    return
  fi
  write_marker "latex=$LATEX" "owner=$OWNER_USER" "login=$LOGIN" "dictation=$DICTATION"
  report marker changed
}

step_provision() {
  echo "--- provision.sh ---"
  run_provision "$SCRIPT_DIR" "$LATEX" "$OWNER_USER" "$DICTATION" ||
    die "provision.sh stopped: fix what it says above, then run this again"
  echo "--- end of provision.sh ---"
}

# The newest migration of a release, and of the database a previous install left.
release_schema() {
  find "$1/server/migrations" -maxdepth 1 -name '[0-9][0-9][0-9][0-9]_*.sql' -printf '%f\n' |
    sort | tail -n1 | cut -c1-4 | sed 's/^0*//;s/^$/0/'
}
database_schema() {
  local db=$DATA_DIR/holt.db
  if [[ ! -f $db ]]; then
    echo 0
    return
  fi
  /usr/bin/python3 -I -c '
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
print(db.execute("SELECT coalesce(max(version), 0) FROM schema_migrations").fetchone()[0])
' "$db"
}

APP_CHANGED=0
step_app() {
  local want have staging=$APP_DIR.new
  want=$(release_version "$RELEASE_DIR")
  have=$(release_version "$APP_DIR" || true)
  if [[ $have == "$want" ]]; then
    report app "unchanged ($want)"
    return
  fi
  if [[ -e $APP_DIR/server ]]; then
    die "Holt ${have:-from a checkout} is in $APP_DIR: to change it to $want, run deploy/upgrade.sh with the release file (docs/upgrade.md)"
  fi
  # provision.sh made an empty $APP_DIR with an empty arena folder in it.
  [[ -z $(find "$APP_DIR" -mindepth 1 -not -path "$APP_DIR/arena" -print -quit) &&
    -z $(find "$APP_DIR/arena" -mindepth 1 -print -quit 2>/dev/null) ]] ||
    die "$APP_DIR holds files that are not Holt's: move them away and run this again"
  need_space "$OPT_DIR" 500 "Copying the app"
  # Keep port 844 from starting holt while the app folder is being replaced.
  if local_socket_active; then
    systemctl stop "$LOCAL_SOCKET"
  fi
  rm -rf "$staging"
  cp -a "$RELEASE_DIR" "$staging"
  prepare_app "$staging"
  rm -rf "$APP_DIR"
  mv "$staging" "$APP_DIR"
  APP_CHANGED=1
  report app "changed ($want)"
}

# config_values: what the config holds of the values install.sh sets, one per line
config_values() {
  /usr/bin/python3 -I - "$CONFIG" <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    config = tomllib.load(file)
def get(table, key):
    value = config.get(table, {}).get(key) if table else config.get(key)
    return "" if value is None else str(value).lower() if isinstance(value, bool) else str(value)
for table, key in (("", "public_origin"), ("owner", "tailscale_login"), ("scout", "data_repo"),
                   ("scout", "data_branch"), ("scout", "tool_repo"), ("owner_shell", "enabled")):
    print(f"{table or 'top'}.{key}={get(table, key)}")
EOF
}

# render_config TEMPLATE OUT KEY=VALUE...: the template with those keys set. Each
# value was checked above against a narrow pattern, and is written as a TOML string.
render_config() {
  /usr/bin/python3 -I - "$@" <<'EOF'
import json
import re
import sys
import tomllib

template, out, *pairs = sys.argv[1:]
values = {}
for pair in pairs:
    name, _, value = pair.partition("=")
    values[name] = value
lines = open(template, encoding="utf-8").read().splitlines(keepends=True)
table = "top"
done = set()
for i, line in enumerate(lines):
    header = re.match(r"^\[([a-z_.]+)\]\s*$", line)
    if header:
        table = header.group(1)
        continue
    match = re.match(r"^([a-z_]+)(\s*=\s*)(\"[^\"]*\"|true|false)(.*)$", line, re.DOTALL)
    if not match or f"{table}.{match.group(1)}" not in values:
        continue
    name = f"{table}.{match.group(1)}"
    value = values[name]
    literal = value if value in ("true", "false") else json.dumps(value)
    lines[i] = match.group(1) + match.group(2) + literal + match.group(4)
    done.add(name)
missing = set(values) - done
if missing:
    sys.exit(f"the config template has no {', '.join(sorted(missing))}")
text = "".join(lines)
config = tomllib.loads(text)
for name, value in values.items():
    table, key = name.split(".")
    got = config[key] if table == "top" else config[table][key]
    if (str(got).lower() if isinstance(got, bool) else got) != value:
        sys.exit(f"{name} did not come out as set")
with open(out, "w", encoding="utf-8") as file:
    file.write(text)
EOF
}

tailscale_origin() {
  local status dns
  status=$(tailscale status --json 2>/dev/null) || return 1
  [[ $(jq -r '.BackendState // empty' <<<"$status") == Running ]] || return 1
  dns=$(jq -r '.Self.DNSName // empty' <<<"$status" | sed 's/\.$//')
  [[ -n $dns ]] && printf 'https://%s\n' "$dns"
}

CONFIG_CHANGED=0
step_config() {
  if [[ -f $CONFIG ]]; then
    local current wanted line differs=()
    current=$(config_values) || die "$CONFIG cannot be read as TOML: fix it with 'sudoedit $CONFIG' and run this again"
    wanted=()
    [[ -z $ORIGIN ]] || wanted+=("top.public_origin=$ORIGIN")
    [[ -z $LOGIN ]] || wanted+=("owner.tailscale_login=$LOGIN")
    if [[ -n $SCOUT_DATA ]]; then
      wanted+=("scout.data_repo=$SCOUT_DATA" "scout.data_branch=$SCOUT_BRANCH" "scout.tool_repo=$SCOUT_TOOL")
    fi
    ((!OWNER_SHELL)) || wanted+=("owner_shell.enabled=true")
    for line in "${wanted[@]}"; do
      grep -Fqx -- "$line" <<<"$current" || differs+=("${line%%=*}")
    done
    report config "unchanged (yours)"
    if ((${#differs[@]})); then
      say "kept $CONFIG as it is, though it differs from what you asked in: ${differs[*]}. To change it: sudoedit $CONFIG, then sudo systemctl restart holt"
    fi
    return
  fi
  local origin=$ORIGIN topic tmp
  [[ -n $origin ]] || origin=$(tailscale_origin || true)
  if [[ -z $origin ]]; then
    report config "needs you"
    cat <<EOF

Tailscale is not logged in yet, so Holt does not know its address. Log in once
(this prints a link to open in your browser):

    sudo tailscale up --operator=holt

then run the same install command again. It picks up where it stopped.
EOF
    exit 0
  fi
  topic=$(cat "$HOLT_ETC/ntfy-topic" 2>/dev/null || true)
  local pairs=("top.public_origin=$origin" "owner.tailscale_login=$LOGIN" "ntfy.topic=$topic")
  if [[ -n $SCOUT_DATA ]]; then
    pairs+=("scout.data_repo=$SCOUT_DATA" "scout.data_branch=$SCOUT_BRANCH" "scout.tool_repo=$SCOUT_TOOL")
  fi
  if ((OWNER_SHELL)); then
    pairs+=("owner_shell.enabled=true" "owner_shell.unix_user=$OWNER_USER")
  fi
  tmp=$(mktemp "$HOLT_ETC/.config.toml.XXXXXX")
  render_config "$APP_DIR/server/config.example.toml" "$tmp" "${pairs[@]}" || {
    rm -f "$tmp"
    die "could not write $CONFIG"
  }
  chown root:holt "$tmp"
  chmod 0640 "$tmp"
  mv "$tmp" "$CONFIG"
  CONFIG_CHANGED=1
  report config changed
}

# provision.sh sets up the owner shell and Publish from the config, which did
# not exist on its first run.
step_owner_tools() {
  if ((CONFIG_CHANGED && OWNER_SHELL)); then
    echo "--- provision.sh, for the owner shell ---"
    run_provision "$SCRIPT_DIR" "$LATEX" "$OWNER_USER" ||
      die "provision.sh stopped: fix what it says above, then run this again"
    echo "--- end of provision.sh ---"
  fi
}

scout_on() {
  [[ -n $(config_values | sed -n 's/^scout\.data_repo=//p') ]]
}

CREDENTIALS_MISSING=0
step_credentials() {
  local name file status=unchanged
  for name in ntfy-token github-read github-dispatch; do
    file=$CREDENTIALS_DIR/$name
    [[ ! -L $file ]] || die "$file is a symlink: replace it with the file itself"
    [[ -e $file ]] || continue
    if [[ $(stat -c '%U:%G %a' "$file") != "root:root 600" ]]; then
      chown root:root "$file"
      chmod 0600 "$file"
      status=changed
    fi
  done
  [[ -s $CREDENTIALS_DIR/ntfy-token ]] || die "$CREDENTIALS_DIR/ntfy-token is missing: run this again, which has provision.sh make it"
  if scout_on; then
    for name in github-read github-dispatch; do
      [[ -s $CREDENTIALS_DIR/$name ]] || CREDENTIALS_MISSING=1
    done
  fi
  if ((CREDENTIALS_MISSING)); then
    status="needs you"
  fi
  report credentials "$status"
}

step_backup_timer() {
  local name status=unchanged
  for name in holt-backup.service holt-backup.timer; do
    if ! cmp -s "$SCRIPT_DIR/systemd/$name" "$UNIT_DIR/$name"; then
      install -m 0644 "$SCRIPT_DIR/systemd/$name" "$UNIT_DIR/$name"
      status=changed
    fi
  done
  [[ $status == unchanged ]] || systemctl daemon-reload
  if ! systemctl is-enabled --quiet holt-backup.timer || ! systemctl is-active --quiet holt-backup.timer; then
    systemctl enable --now holt-backup.timer >/dev/null 2>&1
    status=changed
  fi
  report backup-timer "$status"
}

step_service() {
  if ((CREDENTIALS_MISSING)); then
    report service "needs you"
    return
  fi
  local status=unchanged need_socket=0
  local_socket_enabled && need_socket=1
  if ! systemctl is-enabled --quiet holt; then
    systemctl enable holt >/dev/null 2>&1
    status=changed
  fi
  if ! systemctl is-active --quiet holt; then
    start_holt "$need_socket" || die "Holt did not start: the lines above say why. Fix it and run this again (docs/troubleshooting.md)"
    status=changed
  elif ((need_socket)) && ! local_socket_active; then
    stop_holt
    start_holt 1 || die "Holt did not restart: see 'journalctl -u holt -n 50' and docs/troubleshooting.md"
    status=changed
  elif ((APP_CHANGED || CONFIG_CHANGED)); then
    systemctl restart holt || die "Holt did not restart: see 'journalctl -u holt -n 50' and docs/troubleshooting.md"
    status=changed
  fi
  report service "$status"
}

step_check() {
  ((!CREDENTIALS_MISSING)) || return 0
  local out
  if ! out=$(holt_admin "$APP_DIR" check 2>&1); then
    printf '%s\n' "$out" | sed 's/^/  /'
    die "holt-admin check failed: the FAIL lines above say what is wrong (docs/troubleshooting.md)"
  fi
  report check ok
  printf '%s\n' "$out" | sed 's/^/  /'
}

next_steps() {
  local origin n=1
  origin=$(sed -n 's/^top\.public_origin=//p' <<<"$(config_values)")
  echo
  if ((CREDENTIALS_MISSING)); then
    echo "Holt is installed but not started: OSS Scout needs its two GitHub tokens."
    echo "Make them as docs/install.md, \"Connect OSS Scout\", says, then run this again."
    return
  fi
  echo "Holt $(release_version "$APP_DIR") is installed and running."
  echo
  echo "Still to do by hand. Each needs you in a browser or at an account, which a"
  echo "script cannot do for you (docs/install.md has the details):"
  if ! tailscale_origin >/dev/null; then
    echo "  $((n++)). Log in to Tailscale: sudo tailscale up --operator=holt, then run this again"
  fi
  echo "  $((n++)). Put Holt on your tailnet: sudo tailscale serve --bg --https=443 unix:$WEB_SOCKET"
  echo "  $((n++)). Log the agents in: sudo -u agent -i, run claude and codex once each (and agy if installed), then exit"
  echo "  $((n++)). Sign this browser in: sudo -u holt holt-admin pair, then open $origin/pair"
  echo "  $((n++)). Check the walls between the users: $APP_DIR/deploy/verify-boundary.sh"
}

trap 'echo; die "stopped. Nothing is left half-done: run the same command again to finish."' INT TERM HUP

require_root_on_ubuntu
check_arguments
step_preflight
ask_login
step_marker
step_provision
step_app
step_config
step_owner_tools
step_credentials
step_backup_timer
step_service
step_check
next_steps
