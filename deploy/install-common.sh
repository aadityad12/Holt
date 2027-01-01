# shellcheck shell=bash
# What install.sh, upgrade.sh and uninstall.sh share. Sourced, never run.
# Each script sets PROG (its name in messages) before sourcing this.
# shellcheck disable=SC2034 # the scripts that source this use these

OPT_DIR=/opt/holt
APP_DIR=$OPT_DIR/app
HOLT_ETC=/etc/holt
CONFIG=$HOLT_ETC/config.toml
CREDENTIALS_DIR=$HOLT_ETC/credentials
# The installer's own record. Its presence says that install.sh set up this Holt,
# so the three scripts may manage it. It holds the choices that upgrade.sh repeats.
MARKER=$HOLT_ETC/install.conf
DATA_DIR=/var/lib/holt
UNIT_DIR=/etc/systemd/system
LOCAL_SOCKET=holt-local.socket
# One install, upgrade or uninstall at a time. Lives in /run (root-owned 0755),
# not /run/lock (world-writable 1777).
LOCK_FILE=/run/holt-install.lock
# Written by upgrade.sh while it changes things, so an upgrade cut off by a crash
# or a power cut is rolled back by the next run.
UPGRADE_STATE=$OPT_DIR/upgrade-state
WEB_SOCKET=/run/holt/web.sock
VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
# What provision.sh downloads from, besides Ubuntu's own archive.
NETWORK_HOSTS=(deb.nodesource.com pkgs.tailscale.com archive.ntfy.sh registry.npmjs.org raw.githubusercontent.com)

die() {
  printf '%s: %s\n' "$PROG" "$*" >&2
  exit 1
}

say() { printf '%s: %s\n' "$PROG" "$*"; }

# report NAME STATUS: one line per step, like provision.sh
report() { printf '%-22s %s\n' "$1" "$2"; }

require_root_on_ubuntu() {
  [[ $EUID -eq 0 ]] || die "run it as root: sudo $0"
  local id version
  id=$(. /etc/os-release && printf '%s' "$ID")
  version=$(. /etc/os-release && printf '%s' "$VERSION_ID")
  [[ $id == ubuntu ]] || die "this is for Ubuntu, and this machine runs $id"
  dpkg --compare-versions "$version" ge 24.04 || die "this needs Ubuntu 24.04 or newer, and this machine has $version"
  [[ $(uname -m) == x86_64 ]] || die "this release is for x86-64 machines, and this one is $(uname -m)"
}

take_lock() {
  exec 9>"$LOCK_FILE"
  flock -n 9 || die "another install, upgrade or uninstall of Holt is running: wait for it to finish"
}

# The first sign of a Holt on this machine, or nothing when there is none.
holt_evidence() {
  local path
  for path in "$APP_DIR/server" "$CONFIG" "$DATA_DIR/holt.db" "$UNIT_DIR/holt.service"; do
    if [[ -e $path || -L $path ]]; then
      printf '%s\n' "$path"
      return
    fi
  done
}

# marker_get KEY: the value of KEY in the marker, or nothing
marker_get() {
  [[ -f $MARKER ]] || return 0
  sed -n "s/^$1 = //p" "$MARKER" | tail -n1
}

# write_marker KEY=VALUE...: records the choices, root's alone (it names the login)
write_marker() {
  local tmp pair
  tmp=$(mktemp "$HOLT_ETC/.install.conf.XXXXXX")
  {
    echo "# Written by deploy/install.sh: this Holt is managed by install.sh, upgrade.sh"
    echo "# and uninstall.sh. Removing this file makes them refuse to touch it."
    for pair in "$@"; do printf '%s = %s\n' "${pair%%=*}" "${pair#*=}"; done
  } >"$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$MARKER"
}

# require_managed_holt: stops unless install.sh set up this Holt
require_managed_holt() {
  [[ -f $MARKER && ! -L $MARKER ]] ||
    die "this Holt was not set up by deploy/install.sh ($MARKER is missing), so this script leaves it alone. See docs/install.md, \"A Holt set up by hand\"."
}

# release_version DIR: the version of the release unpacked in DIR
release_version() {
  local file=$1/RELEASE version
  [[ -f $file && ! -L $file ]] || return 1
  version=$(head -n1 "$file")
  [[ $version =~ $VERSION_PATTERN ]] || return 1
  printf '%s\n' "$version"
}

# version_lt A B: true when release A is older than B (semantic versions: 1.0.0-rc1 < 1.0.0)
version_lt() {
  local a=$1 b=$2 a_core=${1%%-*} b_core=${2%%-*}
  if [[ $a_core != "$b_core" ]]; then
    [[ $(printf '%s\n' "$a_core" "$b_core" | sort -V | head -n1) == "$a_core" ]]
    return
  fi
  [[ $a != "$b" ]] || return 1
  [[ $a == *-* ]] || return 1
  [[ $b == *-* ]] || return 0
  [[ $(printf '%s\n' "$a" "$b" | sort -V | head -n1) == "$a" ]]
}

# free_mb PATH: megabytes free on the filesystem of PATH (or of its nearest parent)
free_mb() {
  local path=$1
  while [[ ! -e $path ]]; do path=$(dirname "$path"); done
  df -BM --output=avail "$path" | tail -n1 | tr -dc '0-9'
}

# need_space PATH MB WHAT
need_space() {
  local free path=$1
  while [[ ! -e $path ]]; do path=$(dirname "$path"); done
  free=$(free_mb "$path")
  ((free >= $2)) ||
    die "$3 needs about $2 MB free on $(df --output=target "$path" 2>/dev/null | tail -n1), and only $free MB are free: make room (df -h shows where) and run this again"
}

# need_network: every host provision.sh downloads from answers
need_network() {
  local host
  for host in "${NETWORK_HOSTS[@]}"; do
    curl -sS -o /dev/null --max-time 15 "https://$host/" 2>/dev/null ||
      die "cannot reach $host: check that this machine is online (and that DNS works), then run this again. Nothing was changed."
  done
}

# prepare_app DIR: the modes an installed app has. root's, readable by all, and
# the Arena tasks only by root and group holt (hidden tests and reference solutions).
prepare_app() {
  local dir=$1
  chown -R root:root "$dir"
  chmod -R u=rwX,go=rX "$dir"
  if [[ -d $dir/arena ]]; then
    chown -R root:holt "$dir/arena"
    chmod -R u=rwX,g=rX,o= "$dir/arena"
  fi
}

# holt_admin APP_DIR ARGS...: that app's holt-admin, as holt
holt_admin() {
  local app=$1
  shift
  (cd / && runuser -u holt -- env HOLT_CONFIG="$CONFIG" /usr/bin/node "$app/server/dist/cli.js" "$@")
}

local_socket_active() {
  systemctl is-active --quiet "$LOCAL_SOCKET" 2>/dev/null
}

local_socket_enabled() {
  systemctl is-enabled --quiet "$LOCAL_SOCKET" 2>/dev/null
}

# stop_holt: stops holt-local.socket with holt so a connection on port 844
# cannot start holt again while the app or database is being changed.
stop_holt() {
  if [[ -e $UNIT_DIR/$LOCAL_SOCKET ]] || local_socket_active; then
    systemctl stop "$LOCAL_SOCKET" holt
  else
    systemctl stop holt
  fi
}

# start_holt [WITH_LOCAL_SOCKET]: starts holt (and holt-local.socket first when 1)
# and waits until it is ready (Type=notify).
start_holt() {
  local with_socket=${1:-0}
  systemctl reset-failed holt >/dev/null 2>&1 || true
  if ((with_socket)); then
    if ! systemctl start "$LOCAL_SOCKET" holt; then
      systemctl stop "$LOCAL_SOCKET" >/dev/null 2>&1 || true
      journalctl -u holt -n 20 --no-pager -o cat >&2 || true
      return 1
    fi
    return 0
  fi
  if ! systemctl start holt; then
    journalctl -u holt -n 20 --no-pager -o cat >&2 || true
    return 1
  fi
}

# run_provision DEPLOY_DIR LATEX OWNER: the release's own provision.sh, every step of it.
# Local socket activation stays off until the caller starts holt itself.
run_provision() {
  HOLT_GUIDED=yes HOLT_LATEX=$2 HOLT_OWNER=$3 HOLT_LOCAL_SOCKET_START=no HOLT_ONLY='' \
    HOLT_SKIP_FIREWALL=${HOLT_SKIP_FIREWALL:-no} "$1/provision.sh"
}

# --- Tailscale ---------------------------------------------------------------
# Python reads the answers, as jq may not be installed before provision.sh ran, and
# jq rounds the largest user ids.

# tailscale_field FIELD: state, dns, certs (yes or no), tagged (yes or no) or login,
# out of `tailscale status`. Prints nothing when Tailscale is missing or does not answer.
tailscale_field() {
  local status
  command -v tailscale >/dev/null || return 0
  status=$(tailscale status --json 2>/dev/null) || return 0
  /usr/bin/python3 -I -c '
import json
import sys

try:
    status = json.loads(sys.stdin.read())
    self = status.get("Self") or {}
    user = (status.get("User") or {}).get(str(self.get("UserID"))) or {}
    print({
        "state": status.get("BackendState") or "",
        "dns": (self.get("DNSName") or "").rstrip("."),
        "certs": "yes" if status.get("CertDomains") else "no",
        "tagged": "yes" if self.get("Tags") else "no",
        "login": user.get("LoginName") or "",
    }[sys.argv[1]])
except (ValueError, AttributeError):
    pass
' "$1" <<<"$status"
}

tailscale_running() { [[ $(tailscale_field state) == Running ]]; }
tailscale_has_certs() { [[ $(tailscale_field certs) == yes ]]; }

# serve_state DNS: what port 443 of this machine's tailnet address does now.
#   holt            it hands / to Holt's socket on the tailnet only, and does nothing else
#   free            nothing uses it
#   funnel          it is open to the whole internet
#   other <what>    something else uses it, alone or next to Holt. Every path of one
#                   address gets Holt's session cookie, so Holt must be alone there.
#   unknown         Tailscale did not say, so nothing may be changed
serve_state() {
  local config
  config=$(tailscale serve status --json 2>/dev/null) || {
    echo unknown
    return
  }
  /usr/bin/python3 -I -c '
import json
import sys

dns, target = sys.argv[1:]


def state(config):
    # A "tailscale serve" without --bg keeps its settings apart, for as long as it runs.
    configs = [config, *(config.get("Foreground") or {}).values()]
    web = [
        (name, path, handler or {})
        for part in configs
        for name, site in (part.get("Web") or {}).items() if name.endswith(":443")
        for path, handler in ((site or {}).get("Handlers") or {}).items()
    ]
    if any(on and name.endswith(":443")
           for part in configs for name, on in (part.get("AllowFunnel") or {}).items()):
        return "funnel"
    for name, path, handler in web:
        if name != f"{dns}:443" or path != "/" or handler.get("Proxy") != target:
            what = handler.get("Proxy") or handler.get("Path") or "a fixed text"
            return "other https://" + name.removesuffix(":443") + path + " -> " + what
    for part in configs:
        tcp = (part.get("TCP") or {}).get("443")
        if tcp and not tcp.get("HTTPS"):
            return "other TCP port 443 -> " + (tcp.get("TCPForward") or "HTTP")
    # Whatever is left in web is exactly Holt.
    return "holt" if web else "free"


try:
    print("".join(c if c.isprintable() else "?" for c in state(json.loads(sys.stdin.read()) or {})))
except (ValueError, AttributeError, TypeError):
    print("unknown")
' "$1" "unix:$WEB_SOCKET" <<<"$config"
}
