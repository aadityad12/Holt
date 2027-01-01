#!/usr/bin/env bash
# Guided setup of Holt on Ubuntu 24.04 or newer, x86-64. Run it in a terminal,
# from an unpacked release or from a checkout of the source:
#
#     sudo deploy/setup.sh
#
# The questions come first, the long install after them. Safe to run again at any
# point: it looks at what the machine has now, not at notes of an earlier run, and
# goes on with what is missing. The work itself is done by provision.sh and
# install.sh, which can also be run without this script (docs/install.md).
set -euo pipefail
umask 022

PROG=setup
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
# shellcheck source=deploy/install-common.sh
. "$SCRIPT_DIR/install-common.sh"

SETUP_LOCK=/run/holt-setup.lock
AGENTCTL=/usr/local/libexec/holt/agentctl
AGENT_HOME=/home/agent
PROC_DIR=/proc
HOLT_COMMAND=/usr/local/bin/holt
NTFY_TOPIC_FILE=/etc/holt/ntfy-topic
NTFY_PORT=2586
NTFY_SERVE_PORT=8443
AGENT_CLI_BIN=/opt/holt/agent-cli/bin
DNS_PAGE=https://login.tailscale.com/admin/dns
# What puts the firewall back when nobody confirms that they can still get in.
ROLLBACK_UNIT=holt-fw-rollback
ROLLBACK_DIR=/run/holt-fw-rollback
ROLLBACK_SECONDS=120
# How long to wait for a rollback that the timer has started.
ROLLBACK_WAIT_SECONDS=60
# The question ends before the timer does, so a late answer cannot meet a rollback halfway.
CONFIRM_SECONDS=100
ROLLBACK_FAILED="the firewall could not be put back: look at 'sudo ufw status verbose'. Its settings from before are kept in $ROLLBACK_DIR"
UFW_FILES=(/etc/ufw/ufw.conf /etc/ufw/user.rules /etc/ufw/user6.rules /etc/default/ufw)
TAILNET_POLL_SECONDS=2

usage() {
  cat <<'EOF'
usage: sudo deploy/setup.sh [options]

  --tailscale-login <login>  the login you sign in to Tailscale with (default: the one this
                             machine is signed in with, which you are asked to confirm)
  --owner <user>             your own login user on this machine (default: who ran sudo)
  --latex                    add the LaTeX compiler (about 580 MB), for Applier's resumes
  --no-latex                 leave it out, without a question
  --scout <data> <branch> <tool>
                             connect OSS Scout (see install.sh --help)
  --owner-shell              a terminal of your own login user in the browser
  --adopt                    manage a Holt that was set up by hand before
  --yes                      ask nothing: take the default answers, and list at the end what
                             needs a person (model sign-in, pairing). The firewall is then not
                             turned on over an SSH connection from outside your tailnet, unless
                             HOLT_FIREWALL_CONFIRMED=yes is set. HOLT_SKIP_FIREWALL=yes
                             leaves the firewall out
  --resume-command <text>    the command to show for running this again (get-holt.sh and
                             remote-setup.sh set it)
  -h, --help                 this text

Run it again at any time: it goes on with what is not done yet.
EOF
}

LOGIN='' OWNER='' LATEX='' ADOPT=0 OWNER_SHELL=0 YES=0 RESUME=''
SCOUT=()
# release: ROOT_DIR is an unpacked release. source: a checkout, built into one first.
# installed: the app in /opt/holt/app is this version already, so nothing is built.
MODE=''
RELEASE_DIR=''
WORK_DIR=''
HAD_UFW=0
# undecided, on (it was on, or was turned on here) or skipped
FIREWALL=undecided
FIREWALL_CONFIRMED=0
ROLLBACK_ARMED=0
REPLY_TEXT=''
TODO=()

# --- asking ------------------------------------------------------------------

# ask PROMPT: one line of the person's into REPLY_TEXT. The end of the input is never an answer.
ask() {
  REPLY_TEXT=''
  read -r -p "$1" REPLY_TEXT || {
    echo
    die "the input ended before an answer. $(resume_text)"
  }
}

# yes_no QUESTION DEFAULT(y|n): true for yes. With --yes it is the default.
yes_no() {
  local hint='[y/N]'
  [[ $2 != y ]] || hint='[Y/n]'
  ((!YES)) || {
    [[ $2 == y ]]
    return
  }
  while :; do
    ask "$1 $hint "
    case ${REPLY_TEXT:-$2} in
    [Yy] | [Yy][Ee][Ss]) return 0 ;;
    [Nn] | [Nn][Oo]) return 1 ;;
    *) echo "Please answer y or n." ;;
    esac
  done
}

heading() { printf '\n== %s ==\n\n' "$1"; }
todo() { TODO+=("$1"); }
resume_text() { printf 'To go on from here, run this again:\n\n    %s\n' "$RESUME"; }

# --- arguments ---------------------------------------------------------------

# The same rules as install.sh's, so a bad value stops here and not after the questions.
valid_login() { [[ $1 =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]]; }
valid_user() { [[ $1 =~ ^[a-z_][a-z0-9_-]{0,31}$ && $1 != root && $1 != holt && $1 != agent ]]; }

parse_arguments() {
  local all=("$@") word
  while (($#)); do
    case $1 in
    --tailscale-login | --owner | --resume-command)
      [[ -n ${2:-} ]] || die "$1 takes a value"
      case $1 in
      --tailscale-login) LOGIN=$2 ;;
      --owner) OWNER=$2 ;;
      *) RESUME=$2 ;;
      esac
      shift 2
      ;;
    --scout)
      (($# >= 4)) || die "--scout takes three values: <data repo> <branch> <tool repo>"
      SCOUT=("$2" "$3" "$4")
      shift 4
      ;;
    --latex)
      LATEX=yes
      shift
      ;;
    --no-latex)
      LATEX=no
      shift
      ;;
    --owner-shell)
      OWNER_SHELL=1
      shift
      ;;
    --adopt)
      ADOPT=1
      shift
      ;;
    --yes)
      YES=1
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
  [[ -z $LOGIN ]] || valid_login "$LOGIN" ||
    die "--tailscale-login: '$LOGIN' does not look like a Tailscale login, such as you@example.com or you@github"
  if [[ -z $RESUME ]]; then
    RESUME="sudo $SCRIPT_DIR/setup.sh"
    [[ $SCRIPT_DIR != "$APP_DIR/deploy" || ! -x $HOLT_COMMAND ]] || RESUME="holt setup"
    for word in ${all[@]+"${all[@]}"}; do RESUME+=" $(printf '%q' "$word")"; done
  fi
}

choose_owner() {
  OWNER=${OWNER:-$(marker_get owner)}
  OWNER=${OWNER:-${SUDO_USER:-}}
  [[ -n $OWNER && $OWNER != root ]] ||
    die "Holt needs your own login user, not root: run this with sudo as that user, or add --owner <user>. To make one: adduser <user> && usermod -aG sudo <user>"
  valid_user "$OWNER" || die "--owner: '$OWNER' must be your own login user, not root, holt or agent"
  id "$OWNER" >/dev/null 2>&1 || die "--owner: there is no user '$OWNER' on this machine"
  [[ $(id -u "$OWNER") != 0 ]] || die "--owner: '$OWNER' is root under another name"
}

owner_home() { getent passwd "$OWNER" | cut -d: -f6; }

# as_owner CMD...: with the owner's own HOME. runuser -u keeps root's, and
# verify-boundary.sh would then check the wrong home folder.
as_owner() {
  runuser -u "$OWNER" -- env HOME="$(owner_home)" USER="$OWNER" LOGNAME="$OWNER" "$@"
}

# --- who is connected --------------------------------------------------------
# Up to ssh_non_tailnet_peers these are provision.sh's, word for word (a test compares them), so
# that this script and step_firewall there never judge one connection differently.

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

# Prints "unknown" when it cannot be told who is connected.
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

# Prints each tailnet address that has an SSH connection to this machine now. Loopback
# is no proof that anybody can get in, so it does not count.
ssh_tailnet_peers() {
  local connections own here peer
  connections=$(ssh_connections) || return 0
  own=$(tailscale0_addresses)
  while read -r here peer; do
    if [[ -n $peer && $peer != 127.* && $peer != ::1 && ${peer,,} != ::ffff:127.* ]] &&
      through_tailscale "$here" "$peer" "$own"; then
      printf '%s\n' "$peer"
    fi
  done <<<"$connections" | sort -u
}

# True when somebody has a terminal here over Tailscale SSH, also one that this shell does
# not descend from. Its processes are children of tailscaled with a terminal; the helpers
# that tailscaled runs for itself have none.
tailscale_ssh_terminal() {
  local file line parent terminal
  for file in "$PROC_DIR"/[0-9]*/stat; do
    # Processes come and go while this looks at them.
    { IFS= read -r line <"$file"; } 2>/dev/null || continue
    read -r _ parent _ _ terminal _ <<<"${line##*) }"
    [[ $terminal =~ ^-?[0-9]+$ && $terminal != 0 ]] || continue
    ! is_tailscaled "$parent" || return 0
  done
  return 1
}

# True when somebody is in over Tailscale now, which proves that this way in works.
way_in_over_tailscale() {
  [[ -n $(ssh_tailnet_peers) ]] || has_tailscale_ssh_session || tailscale_ssh_terminal
}

# peers_text PEERS: the answer of ssh_non_tailnet_peers, for a sentence
peers_text() {
  if [[ $1 == unknown ]]; then
    echo "an address that could not be read ('ss' does not work here)"
  else
    printf '%s\n' "$1"
  fi
}

# --- preflight ---------------------------------------------------------------

memory_mb() { awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo; }

# Ubuntu Desktop has no curl until provision.sh installs it, so ask the hosts without it.
check_network() {
  local host
  if command -v curl >/dev/null; then
    need_network
    return
  fi
  for host in "${NETWORK_HOSTS[@]}"; do
    # shellcheck disable=SC2016 # $1 expands inside bash -c, not here
    timeout 15 bash -c 'exec 3<>"/dev/tcp/$1/443"' _ "$host" 2>/dev/null ||
      die "cannot reach $host: check that this machine is online (and that DNS works), then run this again. Nothing was changed."
  done
}

source_version() {
  sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$ROOT_DIR/server/package.json" | head -n1
}

# Sets MODE, and stops for a version that install.sh would refuse later on.
choose_mode() {
  local want have
  if want=$(release_version "$ROOT_DIR"); then
    MODE=release
  elif [[ ! -e $ROOT_DIR/RELEASE && -f $ROOT_DIR/scripts/build-release.sh && -f $ROOT_DIR/server/package.json ]]; then
    MODE=source
    want=$(source_version)
    [[ $want =~ $VERSION_PATTERN ]] || die "$ROOT_DIR/server/package.json has no version that can be read"
  else
    die "$ROOT_DIR is neither a Holt release nor a checkout of its source: see docs/install.md"
  fi
  have=$(release_version "$APP_DIR" || true)
  if [[ $have == "$want" ]]; then
    [[ $MODE != source ]] || MODE=installed
  elif [[ -f $MARKER && -e $APP_DIR/server ]]; then
    die "Holt ${have:-from a checkout} is in $APP_DIR: to change it to $want, run deploy/upgrade.sh with the release file (docs/upgrade.md). Nothing was changed."
  fi
}

check_source_build() {
  local version
  version=$(. /etc/os-release && printf '%s' "$VERSION_ID")
  # build-release.sh refuses a node-pty that Ubuntu 24.04 could not load, and only
  # 24.04 itself makes one. Better to know that now than after ten minutes.
  dpkg --compare-versions "$version" eq 24.04 ||
    die "Holt can be built from source on Ubuntu 24.04 only, and this machine has $version. Use a published release here: bash $SCRIPT_DIR/get-holt.sh. Nothing was changed."
  as_owner test -w "$ROOT_DIR" ||
    die "$OWNER cannot write to $ROOT_DIR, and the release is built there as $OWNER: move the checkout to your own home folder. Nothing was changed."
  need_space "$ROOT_DIR" 1500 "Building Holt from source"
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

# check_serve_port PORT STATE USE: stops a first install when something else has the port. With
# Holt there already it warns, and later steps leave the port as it is.
check_serve_port() {
  local port=$1 state=$2 use=$3
  case $state in
  free | holt | ntfy)
    report "port $port" ok
    return
    ;;
  unknown)
    report "port $port" "unknown: 'tailscale serve status' could not be read, so setup will leave this port as it is"
    return
    ;;
  funnel) state="it is open to the whole internet through Tailscale Funnel, and Holt must never be" ;;
  *) state="it is already in use by Tailscale: ${state#other }" ;;
  esac
  if [[ -f $CONFIG ]]; then
    report "port $port" "needs you: $state"
    say "WARNING: Holt needs port $port of this machine's Tailscale address for $use, and $state. Setup leaves it as it is, and $use will not work there until you free it (tailscale serve status) and run this again." >&2
  else
    die "Holt needs port $port of this machine's Tailscale address for $use, and $state. Free it first (tailscale serve status shows what is there), then run this again. Nothing was changed."
  fi
}

# Both ports of the tailnet address that Holt uses, before anything is installed.
check_serve_ports() {
  if ! tailscale_running; then
    report "ports 443 and 8443" "free as far as can be told (Tailscale is not signed in yet)"
    return
  fi
  check_serve_port 443 "$(serve_state "$(tailscale_field dns)")" "its own page"
  check_serve_port 8443 "$(ntfy_serve_state "$(tailscale_field dns)")" "phone alerts (ntfy)"
}

stage_preflight() {
  local found peers memory
  heading "Checking this machine (nothing is changed)"
  report system "Ubuntu $(. /etc/os-release && printf '%s' "$VERSION_ID"), $(uname -m)"
  choose_owner
  report owner "$OWNER"
  [[ ! -e $UPGRADE_STATE ]] ||
    die "an upgrade did not finish: run deploy/upgrade.sh again with the same file, which rolls it back first"
  found=$(holt_evidence)
  if [[ -n $found && ! -f $MARKER ]] && ((!ADOPT)); then
    die "this machine already has a Holt that install.sh did not set up ($found). Nothing was changed. To let it be managed from now on, back it up and run this again with --adopt (docs/install.md, \"A Holt set up by hand\")."
  fi
  choose_mode
  case $MODE in
  source)
    check_source_build
    report holt "$(source_version), to be built from $ROOT_DIR"
    ;;
  installed) report holt "$(release_version "$APP_DIR") is installed already" ;;
  *) report holt "$(release_version "$ROOT_DIR")" ;;
  esac
  # provision.sh keeps LaTeX where it is, and so does install.sh.
  LATEX=${LATEX:-$(marker_get latex)}
  if [[ -z $LATEX && -e $UNIT_DIR/holt-latex.socket ]]; then LATEX=yes; fi
  if ! release_version "$APP_DIR" >/dev/null; then
    check_space
    report "disk space" "$(free_mb /) MB free"
    check_network
    report network ok
  fi
  memory=$(memory_mb)
  # A machine sold with 4 GB shows a little less: the kernel keeps some.
  if ((memory < 3700)); then
    report memory "$memory MB. Holt runs, but 4 GB or more is better for agents that build code"
  else
    report memory "$memory MB"
  fi
  check_serve_ports
  peers=$(ssh_non_tailnet_peers | paste -sd ' ')
  if [[ -n $peers ]]; then
    report ssh "from $(peers_text "$peers"), not known to be through Tailscale: the firewall step will ask you about it"
  elif has_tailscale_ssh_session; then
    report ssh "connected over Tailscale SSH"
  elif way_in_over_tailscale; then
    report ssh "through Tailscale"
  else
    report ssh "no SSH connection"
  fi
}

check_space() {
  local mb=3400
  [[ $LATEX != yes ]] || mb=4000
  need_space / "$mb" "Installing Holt and its tools"
}

print_plan() {
  heading "What setup will change on this machine"
  cat <<EOF
  - Two new users: holt runs Holt, agent runs the AI agents. $OWNER joins the
    group contrib, to share the project folders with them.
  - Programs: Node.js, Tailscale, ntfy, Claude Code and Codex, and a few Ubuntu packages.
  - System services for Holt, its agents, phone alerts and a daily backup.
  - A firewall: new connections come in through Tailscale only. SSH and other
    services stop answering on your home network. If you are connected from there,
    you are asked first.
  - Claude Code for every user of this machine, you included: its modes that skip
    permission questions are turned off (disableBypassPermissionsMode, disableAutoMode).
  - Your home folder is closed to other users (chmod 700) if the agents can look into it$1.
EOF
  [[ $MODE != source ]] || cat <<EOF
  - Holt is built from $ROOT_DIR first, as $OWNER.
EOF
  cat <<'EOF'

You need a Tailscale account, and a Claude or ChatGPT subscription. The questions come
first. Then the install runs by itself for 10 to 15 minutes, and at the end you sign in
to Claude or ChatGPT and pair your browser.
EOF
}

stage_plan() {
  local offer=", after a question" have
  ((!YES)) || offer=''
  if have=$(release_version "$APP_DIR"); then
    heading "Holt $have is installed"
    echo "Setup looks at each part again, and changes only what is missing."
  else
    print_plan "$offer"
  fi
  if [[ -z $LATEX ]]; then
    echo
    echo "Optional: the LaTeX compiler, about 580 MB. Only Applier's resumes need it, and"
    echo "you can add it at any time."
    if yes_no "Add LaTeX now?" n; then
      LATEX=yes
      check_space
    else
      LATEX=no
    fi
  fi
  echo
  if ((YES)); then
    echo "Starting, as --yes says."
  else
    ask "This run has changed nothing yet. Press Enter to start, or Ctrl-C to leave. "
  fi
}

# --- Tailscale and who may open Holt -----------------------------------------

# early_provision STEPS: those steps of provision.sh, under the lock that install.sh takes.
early_provision() (
  take_lock
  HOLT_GUIDED=yes HOLT_OWNER=$OWNER "$SCRIPT_DIR/provision.sh" --only "$1"
)

connect_tailscale() {
  local state
  tailscale_running && return
  ((!YES)) ||
    die "this machine is not signed in to Tailscale, and only you can do that: sudo tailscale up --operator=holt --qr. $(resume_text)"
  echo
  echo "Sign this machine in to Tailscale, with the account your phone and laptop use."
  echo "Open the link below, or scan the code:"
  echo
  tailscale up --operator=holt --qr ||
    die "Tailscale did not connect: the lines above say why. $(resume_text)"
  while ! tailscale_running; do
    state=$(tailscale_field state)
    if [[ $state == NeedsMachineAuth ]]; then
      echo "Your tailnet asks for new machines to be approved: https://login.tailscale.com/admin/machines"
    else
      echo "Tailscale is not connected yet (${state:-it does not answer})."
    fi
    ask "Press Enter to check again, or Ctrl-C to leave. "
  done
}

confirm_login() {
  local found=''
  # An earlier run that got as far as the install wrote down the answer.
  LOGIN=${LOGIN:-$(marker_get login)}
  if [[ -f $CONFIG ]]; then
    report "holt login" "as $CONFIG has it"
    return
  fi
  if [[ -z $LOGIN && $(tailscale_field tagged) == yes ]]; then
    die "this machine has a tag in Tailscale, so it belongs to no person and cannot show who you are. Remove the tag at https://login.tailscale.com/admin/machines, or name your login with --tailscale-login <login>. $(resume_text)"
  fi
  if [[ -n $LOGIN ]]; then
    echo "Only $LOGIN will be able to open Holt."
    return
  fi
  found=$(tailscale_field login)
  valid_login "$found" || found=''
  if [[ -n $found ]]; then
    echo
    echo "Only $found will be able to open Holt."
    if yes_no "Is that your Tailscale login?" y; then
      LOGIN=$found
      return
    fi
  elif ((YES)); then
    die "add --tailscale-login <the login you sign in to Tailscale with>"
  fi
  while :; do
    ask "The login you sign in to Tailscale with (such as you@example.com): "
    if valid_login "$REPLY_TEXT"; then
      LOGIN=$REPLY_TEXT
      return
    fi
    echo "'$REPLY_TEXT' does not look like a Tailscale login."
  done
}

check_certificates() {
  if tailscale_has_certs; then
    report "https" ok
    return
  fi
  if ((!YES)); then
    cat <<EOF

Your tailnet has no HTTPS certificates yet, and browsers need one to open Holt.
Turn on MagicDNS and HTTPS Certificates here:

    $DNS_PAGE

Certificates are public records: the name of this machine and of your tailnet
($(tailscale_field dns)) will appear in a public log. What is on
the machine will not, and only your tailnet can reach it.
EOF
  fi
  while ((!YES)); do
    ask "[Enter to recheck / s to skip for now] "
    if tailscale_has_certs; then
      report "https" ok
      return
    fi
    case $REPLY_TEXT in
    [Ss]) break ;;
    *) echo "Still off. It can take a few seconds to arrive here." ;;
    esac
  done
  report "https" "skipped"
}

# --- the firewall, without locking anybody out -------------------------------

ufw_active() { ufw status 2>/dev/null | grep '^Status: active' >/dev/null; }
ufw_closed() {
  local st
  st=$(ufw status verbose 2>/dev/null) || return 1
  grep -q '^Status: active' <<<"$st" && grep -q 'Default: deny (incoming)' <<<"$st" &&
    grep -qE '^Anywhere on tailscale0 +ALLOW IN +Anywhere' <<<"$st"
}

rollback_pending() { systemctl is-active --quiet "$ROLLBACK_UNIT.timer" 2>/dev/null; }

rollback_running() {
  case $(systemctl is-active "$ROLLBACK_UNIT.service" 2>/dev/null || true) in
  active | activating | deactivating | reloading) return 0 ;;
  *) return 1 ;;
  esac
}

# Stops the timer, and waits for a rollback that it has started already.
stop_rollback_timer() {
  local i
  systemctl stop "$ROLLBACK_UNIT.timer" >/dev/null 2>&1 || ! rollback_pending || return 1
  for ((i = 0; i < ROLLBACK_WAIT_SECONDS * 5; i++)); do
    rollback_running || return 0
    sleep 0.2
  done
  return 1
}

# Copies ufw's settings and writes the script that puts them back. Every step is
# checked by hand: the caller tests the result, which turns set -e off in here.
# That script goes on after a step that fails, to restore what it can, but removes the
# copies only when all of it worked. It gets its name last, so it is never half-written.
write_rollback() {
  local file
  rm -rf "$ROLLBACK_DIR" || return 1
  install -d -m 0700 "$ROLLBACK_DIR" || return 1
  {
    echo '#!/bin/bash'
    echo '# Written by deploy/setup.sh: puts the firewall back as it was.'
    printf 'dir=%q\n' "$ROLLBACK_DIR"
    cat <<'EOF'
export LC_ALL=C
# setup.sh and the timer may both run this. The second waits, and has nothing left to
# do when the first one managed.
[[ -d $dir ]] || exit 0
exec 9<"$dir" && flock -w 60 9 || exit 1
[[ -e $dir/rollback.sh ]] || exit 0
: >"$dir/started"
rc=0
EOF
    # Off first, so that nothing is closed while the files are copied.
    ((HAD_UFW)) || echo 'ufw --force disable || rc=1'
    for file in "${UFW_FILES[@]}"; do
      [[ -f $file ]] || continue
      cp -p "$file" "$ROLLBACK_DIR/$(basename "$file")" || return 1
      printf 'cp -p %q %q || rc=1\n' "$ROLLBACK_DIR/$(basename "$file")" "$file"
    done
    if ((HAD_UFW)); then
      echo 'want=active'
      echo 'ufw reload || rc=1'
    else
      echo 'want=inactive'
    fi
    cat <<'EOF'
grep -q "^Status: $want" <<<"$(ufw status)" || rc=1
((rc)) || rm -rf "$dir" || rc=1
((!rc)) || echo "the firewall was not fully put back: its settings from before are in $dir" >&2
exit "$rc"
EOF
  } >"$ROLLBACK_DIR/rollback.new" || return 1
  chmod 0700 "$ROLLBACK_DIR/rollback.new" || return 1
  mv "$ROLLBACK_DIR/rollback.new" "$ROLLBACK_DIR/rollback.sh"
}

# The timer is systemd's, so it also runs when this script or its connection is gone.
arm_rollback() {
  write_rollback || return 1
  systemctl reset-failed "$ROLLBACK_UNIT.service" >/dev/null 2>&1 || true
  # AccuracySec: by default systemd may start a timer up to a minute late.
  systemd-run --unit="$ROLLBACK_UNIT" --on-active="$ROLLBACK_SECONDS" --timer-property=AccuracySec=1s \
    --collect --quiet /bin/bash "$ROLLBACK_DIR/rollback.sh" || return 1
  rollback_pending || return 1
  ROLLBACK_ARMED=1
}

# Keeps the firewall. False when the timer was no longer there to stop, or had already
# begun to undo it.
cancel_rollback() {
  rollback_pending || return 1
  stop_rollback_timer || return 1
  [[ -f $ROLLBACK_DIR/rollback.sh && ! -e $ROLLBACK_DIR/started ]] || return 1
  ROLLBACK_ARMED=0
  rm -rf "$ROLLBACK_DIR"
}

# The script first and the timer after: if this is cut off between, or the script fails,
# the timer still runs it again. The script's lock keeps the two apart.
roll_back_now() {
  if [[ -f $ROLLBACK_DIR/rollback.sh ]]; then
    /bin/bash "$ROLLBACK_DIR/rollback.sh" >/dev/null || return 1
  fi
  stop_rollback_timer || return 1
  ROLLBACK_ARMED=0
  rm -rf "$ROLLBACK_DIR"
}

skip_firewall() {
  FIREWALL=skipped
  FIREWALL_CONFIRMED=0
  report firewall "skipped ($1)"
}

# Waits for proof that the owner can come in without the home network. Sets
# FIREWALL_CONFIRMED, or skips the firewall.
wait_for_a_way_in() {
  local peers=$1 answer dns status who
  who="You are connected over SSH from $peers, which is not through Tailscale."
  [[ $peers != unknown ]] ||
    who="Setup cannot tell whether you are connected over SSH, as 'ss' does not work here."
  dns=$(tailscale_field dns)
  cat <<EOF

The firewall comes next. It lets new connections in through Tailscale only.

$who Once the
firewall is on, a new connection from outside Tailscale is refused. So first check that
you can get in the other way: on your laptop, with Tailscale on, open a second terminal and run

    ssh $OWNER@${dns:-<the Tailscale name of this machine>}

and leave it open. Setup goes on by itself when it sees that connection.

    k  I have a keyboard and a screen on this machine, so I cannot be locked out
    s  Leave the firewall off for now

EOF
  while :; do
    if way_in_over_tailscale; then
      report "ssh over tailscale" "works"
      FIREWALL_CONFIRMED=1
      return
    fi
    answer='' status=0
    read -r -t "$TAILNET_POLL_SECONDS" answer || status=$?
    # Above 128: no line within the time. Anything else is the end of the input.
    if ((status > 0 && status <= 128)); then
      die "the input ended before an answer. $(resume_text)"
    fi
    case $answer in
    [Kk])
      FIREWALL_CONFIRMED=1
      return
      ;;
    [Ss])
      skip_firewall "as you asked"
      return
      ;;
    '') ;;
    *) echo "Type k or s, or connect over Tailscale." ;;
    esac
  done
}

# Runs provision.sh's own firewall step. True when the firewall is on and closed after it.
turn_firewall_on() {
  local confirmed=no
  ((!FIREWALL_CONFIRMED)) || confirmed=yes
  HOLT_FIREWALL_CONFIRMED=$confirmed early_provision firewall && ufw_closed
}

stage_firewall() {
  local peers started left status=0 dns
  # A run that was cut off may have left the timer, and a rollback that failed its copies
  # of the settings. Put things back, then ask afresh.
  if rollback_pending || [[ -f $ROLLBACK_DIR/rollback.sh ]]; then
    say "the last run did not get to confirm the firewall: putting it back as it was first"
    roll_back_now || die "$ROLLBACK_FAILED"
  fi
  if [[ ${HOLT_SKIP_FIREWALL:-no} == yes ]]; then
    skip_firewall "HOLT_SKIP_FIREWALL=yes was set"
    return
  fi
  HAD_UFW=0
  if ufw_active; then HAD_UFW=1; fi
  if ufw_closed; then
    FIREWALL=on
    report firewall "on already"
    return
  fi
  if ! tailscale_running; then
    skip_firewall "Tailscale is not up"
    return
  fi
  peers=$(ssh_non_tailnet_peers | paste -sd ' ')
  if [[ -n $peers ]]; then
    if ((YES)); then
      # Nobody is there to answer. The caller may have checked it, and says so as for provision.sh.
      if [[ ${HOLT_FIREWALL_CONFIRMED:-no} == yes ]]; then
        FIREWALL_CONFIRMED=1
      else
        skip_firewall "an SSH connection from $(peers_text "$peers") may not come through Tailscale"
        return
      fi
    else
      wait_for_a_way_in "$peers"
      [[ $FIREWALL != skipped ]] || return 0
    fi
  fi

  # At the machine itself, or with nobody to answer, there is nothing to confirm afterwards.
  if ((YES)) || { [[ -z $peers ]] && ! way_in_over_tailscale; }; then
    turn_firewall_on || die "the firewall did not come on: the lines above say why. $(resume_text)"
    FIREWALL=on
    return
  fi

  if ! arm_rollback; then
    roll_back_now || true
    skip_firewall "the timer that would undo it could not be set"
    return
  fi
  started=$SECONDS
  if ! turn_firewall_on; then
    roll_back_now || say "$ROLLBACK_FAILED" >&2
    skip_firewall "it did not come on"
    return
  fi
  dns=$(tailscale_field dns)
  cat <<EOF

The firewall is on, for a trial of $ROLLBACK_SECONDS seconds. Check now that a new connection works:

    ssh $OWNER@${dns:-<the Tailscale name of this machine>}

EOF
  left=$((CONFIRM_SECONDS - (SECONDS - started)))
  ((left > 0)) || left=1
  REPLY_TEXT=''
  read -r -t "$left" -p "Press Enter if it works, to keep the firewall. Type n to undo it. " REPLY_TEXT || status=$?
  if ((status == 0)) && [[ -z $REPLY_TEXT || $REPLY_TEXT == [Yy]* ]] && ufw_closed && cancel_rollback; then
    FIREWALL=on
    report firewall "on, and confirmed"
    return
  fi
  echo
  roll_back_now || die "$ROLLBACK_FAILED"
  say "the firewall is back as it was"
  skip_firewall "not confirmed"
}

# --- the unattended part -----------------------------------------------------

# One hash over everything that goes into a release or builds it.
source_fingerprint() (
  cd "$ROOT_DIR"
  find .nvmrc package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json LICENSE ./*.md \
    agent-runner arena deploy docs prices scripts server shared web \
    \( -name node_modules -o -name dist -o -name __pycache__ \) -prune -o -type f -print0 |
    LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1
)

# Builds the release file as the owner, unless this very source was built before.
build_release() {
  local version archive want shims
  version=$(source_version)
  archive=$ROOT_DIR/release/holt-$version-linux-x64.tar.gz
  want=$(source_fingerprint)
  if [[ -f $archive && $(cat "$archive.source" 2>/dev/null) == "$want" ]] &&
    (cd "$ROOT_DIR/release" && sha256sum --check --status "$(basename "$archive").sha256"); then
    report build "unchanged ($version)"
  else
    early_provision packages,node || die "provision.sh stopped: fix what it says above. $(resume_text)"
    echo "--- building Holt $version, as $OWNER ---"
    # pnpm in the version that package.json names, in a folder of the owner's and not system-wide.
    shims=$(as_owner mktemp -d)
    if ! as_owner env PATH=/usr/local/bin:/usr/bin:/bin /usr/bin/corepack enable --install-directory "$shims" pnpm ||
      ! as_owner env PATH="$shims:/usr/bin:/bin" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
        "$ROOT_DIR/scripts/build-release.sh" </dev/null; then
      as_owner rm -rf "$shims"
      die "the build failed: the lines above say why. A published release needs no build: bash $SCRIPT_DIR/get-holt.sh. $(resume_text)"
    fi
    as_owner rm -rf "$shims"
    # shellcheck disable=SC2016 # $1 and $2 expand inside sh -c, not here
    as_owner sh -c 'printf "%s\n" "$1" >"$2"' _ "$want" "$archive.source"
    echo "--- end of the build ---"
  fi
  WORK_DIR=$(mktemp -d /var/tmp/holt-setup.XXXXXX)
  tar --no-same-owner -xzf "$archive" -C "$WORK_DIR"
  RELEASE_DIR=$WORK_DIR/holt-$version-linux-x64
  release_version "$RELEASE_DIR" >/dev/null || die "$archive holds no Holt release"
}

stage_install() {
  local arguments=(--owner "$OWNER")
  heading "Installing. This part needs nothing from you"
  case $MODE in
  source) build_release ;;
  installed) RELEASE_DIR=$APP_DIR ;;
  *) RELEASE_DIR=$ROOT_DIR ;;
  esac
  [[ -z $LOGIN ]] || arguments+=(--tailscale-login "$LOGIN")
  if [[ $LATEX == yes ]]; then arguments+=(--latex); else arguments+=(--no-latex); fi
  ((!OWNER_SHELL)) || arguments+=(--owner-shell)
  ((!ADOPT)) || arguments+=(--adopt)
  ((!${#SCOUT[@]})) || arguments+=(--scout "${SCOUT[@]}")
  # Whatever the caller had in the environment, only what was settled above counts.
  local confirmed=no skip_fw=no
  ((!FIREWALL_CONFIRMED)) || confirmed=yes
  [[ $FIREWALL != skipped ]] || skip_fw=yes
  HOLT_GUIDED=yes HOLT_FIREWALL_CONFIRMED=$confirmed HOLT_SKIP_FIREWALL=$skip_fw \
    "$RELEASE_DIR/deploy/install.sh" "${arguments[@]}" </dev/null ||
    die "the install stopped: the lines above say why. $(resume_text)"
}

# --- one provider ------------------------------------------------------------

# provider_state KIND: ready, signed_out, not_installed, unsupported_account or unknown
provider_state() {
  local answer state=''
  answer=$(runuser -u agent -- "$AGENTCTL" provider-status "$1" 2>/dev/null) || answer=''
  [[ $answer =~ \"state\":\ *\"(ready|signed_out|not_installed|unsupported_account|unknown)\" ]] && state=${BASH_REMATCH[1]}
  printf '%s\n' "${state:-unknown}"
}

provider_name() {
  case $1 in
  claude) echo "Claude Code" ;;
  codex) echo "Codex (ChatGPT)" ;;
  esac
}

# The provider's own program, as the agent user, straight on this terminal. Its output
# is not read, kept or logged here: it shows sign-in links and codes, and its login file
# is its own.
provider_login() {
  local command
  case $1 in
  claude) command=("$AGENT_CLI_BIN/claude" auth login) ;;
  codex) command=("$AGENT_CLI_BIN/codex" login --device-auth) ;;
  esac
  runuser --pty -u agent -- env -i HOME="$AGENT_HOME" \
    PATH="$AGENT_CLI_BIN:/usr/local/bin:/usr/bin:/bin" TERM="${TERM:-xterm-256color}" "${command[@]}"
}

stage_provider() {
  local kind state ready
  heading "Sign in to a provider"
  if ((!YES)); then
    echo "Holt runs the provider's own program, and you sign in to that. Holt does not see"
    echo "your password or keep your login. One provider is enough."
  fi
  while :; do
    ready=0
    echo
    for kind in claude codex; do
      state=$(provider_state "$kind")
      case $state in
      ready)
        ready=1
        printf '✓ %s is already signed in\n' "$(provider_name "$kind")"
        ;;
      not_installed) printf '  %s is not installed\n' "$(provider_name "$kind")" ;;
      unsupported_account) printf '  %s is signed in with an API key, and Holt needs a ChatGPT login\n' "$(provider_name "$kind")" ;;
      unknown) printf '  %s: Holt could not tell whether it is signed in\n' "$(provider_name "$kind")" ;;
      *) printf '  %s is not signed in\n' "$(provider_name "$kind")" ;;
      esac
    done
    if ((YES)); then break; fi
    echo
    echo "  1) Claude Code"
    echo "  2) Codex (ChatGPT)"
    if ((ready)); then echo "  3) Go on"; else echo "  3) Skip for now"; fi
    ask "Sign in to: "
    case $REPLY_TEXT in
    1) kind=claude ;;
    2) kind=codex ;;
    3) break ;;
    '')
      if ((ready)); then break; fi
      continue
      ;;
    *)
      echo "Type 1, 2 or 3."
      continue
      ;;
    esac
    echo
    provider_login "$kind" || echo "The sign-in ended early."
    echo
    state=$(provider_state "$kind")
    case $state in
    ready) printf '✓ %s is ready\n' "$(provider_name "$kind")" ;;
    unsupported_account) printf '%s is still signed in with an API key. Holt needs a ChatGPT login.\n' "$(provider_name "$kind")" ;;
    signed_out) printf '%s is still signed out. You can try again, or skip it for now.\n' "$(provider_name "$kind")" ;;
    *) printf 'Holt could not confirm the sign-in to %s (%s).\n' "$(provider_name "$kind")" "$state" ;;
    esac
  done
  ((ready)) || todo "Sign in to a provider: holt providers login claude (or codex)"
}

# --- the end -----------------------------------------------------------------

# True when the agent user can look into the owner's home folder. Bash's own test asks
# the kernel, which also knows of ACLs.
agent_sees_home() {
  # shellcheck disable=SC2016 # $1 expands inside bash -c, not here
  runuser -u agent -- bash -c 'builtin test -x "$1" || builtin test -r "$1"' _ "$1"
}

close_home() {
  local home
  home=$(owner_home)
  [[ -n $home && $home != / && -d $home ]] || return 0
  if ! agent_sees_home "$home"; then
    report "home folder" "closed to the agents"
    return
  fi
  echo "The agents run as the user agent, and that user can look into $home. Your keys and"
  echo "files are there. chmod 700 closes it to every user but you and root. If another"
  echo "service of this machine reads files from there, it stops working."
  if yes_no "Run chmod 700 $home?" y; then
    if as_owner chmod 700 "$home" && ! agent_sees_home "$home"; then
      report "home folder" "closed to the agents"
      return
    fi
    echo "The agent user can still look into it."
  fi
  todo "Close your home folder to the agents: chmod 700 $home"
}

# As the owner, through a new runuser, so the group contrib counts without a new login.
check_boundary() {
  local out status=0
  echo
  echo "Checking the walls between the users. This takes a minute, and may ask for the sudo"
  echo "password of $OWNER."
  if ((YES)) && ! as_owner sudo -n true 2>/dev/null; then
    todo "Check the walls between the users: holt doctor"
    return
  fi
  out=$(mktemp)
  as_owner "$APP_DIR/deploy/verify-boundary.sh" >"$out" || status=$?
  grep '^FAIL' "$out" || true
  report "boundary checks" "$(grep -c '^PASS' "$out" || true) passed, $(grep -c '^FAIL' "$out" || true) failed, $(grep -c '^SKIP' "$out" || true) skipped"
  rm -f "$out"
  if ((status)); then
    [[ $FIREWALL != skipped ]] || echo "The checks of the firewall fail while it is off."
    todo "Look at the failed checks above, with $APP_DIR/docs/troubleshooting.md. To run them again: holt doctor"
  fi
}

# Nothing when there is no config yet, which must not end setup before its summary.
holt_address() { { sed -n 's/^public_origin *= *"\([^"]*\)".*/\1/p' "$CONFIG" 2>/dev/null || true; } | head -n1; }

# Says what keeps Holt from being opened, or nothing when a browser can reach it.
unreachable_because() {
  [[ -f $CONFIG ]] || {
    echo "Holt has no address yet: Tailscale did not give this machine a name"
    return
  }
  systemctl is-active --quiet holt || {
    echo "Holt is not running yet: the lines of the install above say what it needs"
    return
  }
  local state
  state=$(serve_state "$(tailscale_field dns)")
  case $state in
  holt) ;;
  other*) echo "Port 443 of this machine is also used by something else: ${state#other }. Holt must be alone there, as everything on that address gets its session cookie. See tailscale serve status" ;;
  *) echo "Holt is not on your tailnet yet. Turn on MagicDNS and HTTPS Certificates at $DNS_PAGE, and see that port 443 is free (tailscale serve status)" ;;
  esac
}

pair_browser() {
  local why
  why=$(unreachable_because)
  if [[ -n $why ]]; then
    todo "$why"
    todo "Then pair your browser: run this again, or holt pair"
    return
  fi
  if ((YES)); then
    todo "Pair your browser: holt pair"
    return
  fi
  echo
  echo "Last step: pair a browser. Use a phone or laptop with Tailscale on, signed in with the"
  echo "same login. The code works once, for 5 minutes, so have that device at hand."
  ask "Press Enter to generate your 5-minute pairing code and QR code... "
  echo
  (cd / && sudo -u holt holt-admin pair --qr) ||
    todo "Pair your browser: holt pair"
}

# Says what else is on the port of phone alerts, or nothing when that is ntfy or not known.
ntfy_port_taken() {
  local state
  state=$(ntfy_serve_state "$(tailscale_field dns)")
  case $state in
  funnel) echo "Port $NTFY_SERVE_PORT of this machine is open to the whole internet through Tailscale Funnel, and phone alerts (ntfy) must never be. Turn Funnel off for it (tailscale funnel status)" ;;
  other*) echo "Port $NTFY_SERVE_PORT of this machine is used by something else: ${state#other }. Phone alerts (ntfy) need it. Free it (tailscale serve status)" ;;
  esac
}

# Optional, so a no, a Ctrl-C or a failure changes nothing about the setup.
offer_notifications() {
  local program=$HOLT_COMMAND taken
  taken=$(ntfy_port_taken)
  if [[ -n $taken ]]; then
    # Not offered either: the phone would send its password to whatever answers there.
    todo "$taken, then run this again"
    return
  fi
  [[ -s $NTFY_TOPIC_FILE ]] && ((!YES)) || return 0
  [[ -x $program ]] || program=$SCRIPT_DIR/files/holt
  echo
  yes_no "Set up phone notifications (ntfy) now?" n || return 0
  echo
  # Ctrl-C there keeps the password hidden, and must not stop setup before its summary.
  trap : INT
  "$program" notifications || echo "That did not work. To try again: holt notifications"
  trap on_stop INT
}

summary() {
  local item n=1 address
  address=$(holt_address)
  if ((${#TODO[@]})); then
    heading "Almost done"
  else
    heading "Holt is ready"
  fi
  [[ -z $address ]] || printf 'Holt: %s\n' "$address"
  if ((${#TODO[@]})); then
    echo
    echo "Still to do:"
    for item in "${TODO[@]}"; do printf '  %s. %s\n' "$((n++))" "$item"; done
    echo
    resume_text
  fi
  cat <<EOF

At any time:

    holt doctor          check that everything works
    holt pair            pair another phone or browser
    holt notifications   set up alerts on your phone
EOF
  [[ $LATEX == yes ]] ||
    echo "    holt add latex       add the LaTeX compiler, for Applier's resumes"
  echo "    holt help            everything else"
  echo
  echo "To connect OSS Scout, which finds issues to work on: $APP_DIR/docs/install.md, \"Connect OSS Scout\""
}

stage_finish() {
  heading "Last checks"
  close_home
  check_boundary
  if [[ $FIREWALL == skipped ]] && ! ufw_closed; then
    todo "The firewall is OFF, so your home network can reach the services of this machine. Turn it on by running this again"
  fi
  pair_browser
  offer_notifications
  summary
}

# --- main --------------------------------------------------------------------

on_exit() {
  [[ -z $WORK_DIR ]] || rm -rf "$WORK_DIR"
}

# The rollback timer is left alone on purpose: it is what lets the owner back in.
on_stop() {
  trap - INT TERM HUP
  echo
  ((!ROLLBACK_ARMED)) ||
    say "the firewall was not confirmed, so it goes back to how it was within $ROLLBACK_SECONDS seconds"
  say "stopped. $(resume_text)"
  exit 130
}

take_setup_lock() {
  exec 8>"$SETUP_LOCK"
  flock -n 8 || die "setup is already running in another terminal: go on there, or stop it first"
}

need_terminal() {
  ((YES)) || [[ -t 0 ]] || die "run it in a terminal, as it asks questions (or add --yes)"
}

main() {
  parse_arguments "$@"
  cd /
  require_root_on_ubuntu
  need_terminal
  trap on_exit EXIT
  trap on_stop INT TERM HUP
  stage_preflight
  stage_plan
  take_setup_lock

  heading "Tailscale"
  early_provision packages,users,tailscale || die "provision.sh stopped: fix what it says above. $(resume_text)"
  connect_tailscale
  report tailscale "$(tailscale_field dns)"
  confirm_login
  check_certificates
  stage_firewall

  stage_install
  stage_provider
  stage_finish
}

# Sourced by the tests, which run its functions with stand-ins.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
