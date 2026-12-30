#!/usr/bin/env bash
# Sets Holt up on an Ubuntu machine from your laptop, over SSH:
#
#     deploy/remote-setup.sh you@machine
#
# It checks the machine, puts a release (or this source) there, and runs
# deploy/setup.sh on it in this terminal. It uses the ssh of your system, with your
# keys and your ~/.ssh/config, and keeps no password.
#
# Runs on Linux and macOS, so it stays within what bash 3.2 and BSD tools know.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
# The folder on the machine, in the home of the user there. It is deleted at the end.
REMOTE_DIR=.cache/holt-setup

usage() {
  cat <<'EOF'
usage: deploy/remote-setup.sh <user@host> [options] [-- <options of deploy/setup.sh>]

  <user@host>            your own login user on the machine, which can use sudo there.
                         A name from your ~/.ssh/config works too
  --release <version>    download this release on the machine (default: the latest one)
  --archive <tar.gz>     use this release file from your laptop
  --from-source          send this checkout, and build it on the machine (Ubuntu 24.04)
  --repo <owner/name>    the GitHub repository the release comes from
  -h, --help             this text

If the connection drops, run the same command again: it goes on where it stopped.
Example: deploy/remote-setup.sh you@machine -- --latex
EOF
}

die() {
  printf 'remote-setup: %s\n' "$*" >&2
  exit 1
}
say() { printf 'remote-setup: %s\n' "$*"; }

# quote TEXT: as one word of a POSIX shell, which the login shell there may be
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# in_sh SCRIPT ARGS...: the command line that runs SCRIPT with sh, whatever the login shell is
in_sh() {
  local word line
  line="sh -c $(quote "$1") holt-setup"
  shift
  for word in "$@"; do line="$line $(quote "$word")"; done
  printf '%s' "$line"
}

MODE=release TARGET='' VERSION='' ARCHIVE='' REPO=${HOLT_REPO:-}
SETUP_ARGS=()
AGAIN=''
CONTROL_DIR=''
SSH=()

parse_arguments() {
  local word chosen=0
  AGAIN=$(printf '%q' "$0")
  for word in "$@"; do AGAIN="$AGAIN $(printf '%q' "$word")"; done
  while (($#)); do
    case $1 in
    --release | --archive | --repo)
      [[ -n ${2:-} ]] || die "$1 takes a value"
      case $1 in
      --release) MODE=release VERSION=${2#v} chosen=$((chosen + 1)) ;;
      --archive) MODE=archive ARCHIVE=$2 chosen=$((chosen + 1)) ;;
      *) REPO=$2 ;;
      esac
      shift 2
      ;;
    --from-source)
      MODE=source chosen=$((chosen + 1))
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      SETUP_ARGS=("$@")
      break
      ;;
    -*)
      usage >&2
      die "unknown option: $1 (options of setup.sh go after --)"
      ;;
    *)
      [[ -z $TARGET ]] || die "one machine at a time: '$TARGET' or '$1'?"
      TARGET=$1
      shift
      ;;
    esac
  done
  [[ -n $TARGET ]] || {
    usage >&2
    die "which machine? Give it as user@host"
  }
  # Never a word that ssh could take for an option.
  [[ $TARGET =~ ^([A-Za-z0-9._][A-Za-z0-9._-]*@)?[A-Za-z0-9._:][A-Za-z0-9._:-]*$ ]] ||
    die "'$TARGET' is not a machine as user@host"
  ((chosen <= 1)) || die "choose one of --release, --archive and --from-source"
  [[ -z $VERSION || $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "--release: '$VERSION' is not a version"
  [[ -z $REPO || $REPO =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || die "--repo: '$REPO' is not a repository as owner/name"
}

# --- on the laptop -----------------------------------------------------------

sha256_of() {
  if command -v sha256sum >/dev/null; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

check_what_to_send() {
  local name
  command -v ssh >/dev/null || die "needs ssh on this computer"
  case $MODE in
  archive)
    name=$(basename "$ARCHIVE")
    [[ -f $ARCHIVE ]] || die "--archive: there is no file $ARCHIVE"
    [[ $name =~ ^holt-[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?-linux-x64\.tar\.gz$ ]] ||
      die "--archive: '$name' is not named holt-<version>-linux-x64.tar.gz"
    if [[ -f $ARCHIVE.sha256 ]]; then
      [[ $(cut -d' ' -f1 "$ARCHIVE.sha256" | head -n1) == "$(sha256_of "$ARCHIVE")" ]] ||
        die "$ARCHIVE does not match $ARCHIVE.sha256: download it again"
    else
      say "there is no $name.sha256 next to the file, so it is sent without that check"
    fi
    ;;
  source)
    if [[ ! -f $ROOT_DIR/scripts/build-release.sh ]] || ! git -C "$ROOT_DIR" rev-parse --git-dir >/dev/null 2>&1; then
      die "--from-source needs a git checkout of Holt, and $ROOT_DIR is none"
    fi
    ;;
  release)
    # The address of the project, from the unit file that comes with this script.
    [[ -n $REPO || ! -f $SCRIPT_DIR/systemd/holt.service ]] ||
      REPO=$(sed -n 's|^Documentation=https://github\.com/||p' "$SCRIPT_DIR/systemd/holt.service" | head -n1)
    [[ -f $SCRIPT_DIR/get-holt.sh ]] || die "$SCRIPT_DIR/get-holt.sh is missing"
    ;;
  esac
}

# One connection for all steps, so a password is asked for once. It also stays open
# when the firewall there closes the home network to new connections.
open_ssh() {
  # Under /tmp and short: the path of a socket may have about 100 characters.
  CONTROL_DIR=$(mktemp -d /tmp/holt-ssh.XXXXXX)
  SSH=(ssh -o ControlMaster=auto -o "ControlPath=$CONTROL_DIR/c" -o ControlPersist=600
    -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
}

cleanup() {
  [[ -n $CONTROL_DIR ]] || return 0
  "${SSH[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true
  rm -rf "$CONTROL_DIR"
}

show_again() {
  cat >&2 <<EOF

To go on from here, run this again:

    $AGAIN

If the firewall is on by now, use the machine's Tailscale name in place of its old address.
EOF
}

# --- on the machine ----------------------------------------------------------

# Reads only. Every line has a prefix, as the login shell there may print other things.
# shellcheck disable=SC2016 # it expands on the machine, not here
PROBE='
. /etc/os-release 2>/dev/null
echo "holt-probe id=$ID"
echo "holt-probe version=$VERSION_ID"
echo "holt-probe arch=$(uname -m)"
if [ "$(id -u)" = 0 ]; then echo "holt-probe sudo=root"
elif ! command -v sudo >/dev/null; then echo "holt-probe sudo=missing"
elif id -nG | tr " " "\n" | grep -qxE "sudo|admin|wheel" || sudo -n true 2>/dev/null; then echo "holt-probe sudo=yes"
else echo "holt-probe sudo=unsure"; fi
'

probed() { printf '%s\n' "$1" | sed -n "s/^holt-probe $2=//p" | tr -d '\r' | head -n1; }

check_machine() {
  local answer id version arch sudo
  say "checking $TARGET (nothing is changed)"
  answer=$("${SSH[@]}" "$TARGET" "$(in_sh "$PROBE")" </dev/null) ||
    die "cannot reach $TARGET over SSH: try 'ssh $TARGET' first. Nothing was sent."
  id=$(probed "$answer" id)
  version=$(probed "$answer" version)
  arch=$(probed "$answer" arch)
  sudo=$(probed "$answer" sudo)
  [[ $id == ubuntu ]] || die "$TARGET runs '${id:-an unknown system}', and Holt needs Ubuntu 24.04 or newer. Nothing was sent."
  [[ $version =~ ^([0-9]+)\.([0-9]+)$ ]] || die "$TARGET has an Ubuntu version that cannot be read: '$version'. Nothing was sent."
  ((10#${BASH_REMATCH[1]} * 100 + 10#${BASH_REMATCH[2]} >= 2404)) ||
    die "$TARGET has Ubuntu $version, and Holt needs 24.04 or newer. Nothing was sent."
  [[ $arch == x86_64 ]] || die "$TARGET is '$arch', and Holt needs x86-64. Nothing was sent."
  [[ $MODE != source || $version == 24.04 ]] ||
    die "Holt can be built from source on Ubuntu 24.04 only, and $TARGET has $version: use a release instead. Nothing was sent."
  case $sudo in
  yes | root) ;;
  missing) die "$TARGET has no sudo. Nothing was sent." ;;
  *) say "could not tell whether you may use sudo on $TARGET. If you may not, setup stops at that" ;;
  esac
  say "$TARGET is ready: Ubuntu $version, $arch"
}

# send FILE NAME: into REMOTE_DIR, complete or not at all
send() {
  # shellcheck disable=SC2016 # it expands on the machine, not here
  "${SSH[@]}" "$TARGET" "$(in_sh 'umask 077; mkdir -p "$1" && cat >"$1/$2.part" && mv "$1/$2.part" "$1/$2"' "$REMOTE_DIR" "$2")" <"$1" ||
    stop_here "could not send $2 to $TARGET"
}

send_archive() {
  local name sum
  name=$(basename "$ARCHIVE")
  sum=$(sha256_of "$ARCHIVE")
  # shellcheck disable=SC2016 # it expands on the machine, not here
  if "${SSH[@]}" "$TARGET" "$(in_sh 'cd "$1" 2>/dev/null && echo "$3  $2" | sha256sum --check --status 2>/dev/null' "$REMOTE_DIR" "$name" "$sum")" </dev/null; then
    say "$name is on $TARGET already"
  else
    say "sending $name"
    send "$ARCHIVE" "$name"
  fi
  # shellcheck disable=SC2016 # it expands on the machine, not here
  "${SSH[@]}" "$TARGET" "$(in_sh 'umask 077; cd "$1" && echo "$3  $2" | sha256sum --check --status && rm -rf unpacked && mkdir unpacked && tar -xzf "$2" -C unpacked --strip-components=1' "$REMOTE_DIR" "$name" "$sum")" </dev/null ||
    stop_here "$name did not arrive whole on $TARGET"
}

# The files of the checkout that git knows or would add, so nothing it ignores
# (.env, credentials) leaves the laptop. An earlier build there is kept: setup.sh
# compares it with the source before it uses it.
send_source() {
  say "sending this checkout"
  # shellcheck disable=SC2016 # it expands on the machine, not here
  (
    cd "$ROOT_DIR"
    git ls-files -z --cached --others --exclude-standard |
      while IFS= read -r -d '' file; do
        if [[ -e $file || -L $file ]]; then printf '%s\0' "$file"; fi
      done |
      COPYFILE_DISABLE=1 tar --null -T - -czf -
  ) | "${SSH[@]}" "$TARGET" "$(in_sh 'umask 022; mkdir -p "$1/source" && chmod 700 "$1" && cd "$1/source" && find . -mindepth 1 -maxdepth 1 ! -name release -exec rm -rf {} + && tar -xzf -' "$REMOTE_DIR")" ||
    stop_here "could not send the checkout to $TARGET"
}

stop_here() {
  printf 'remote-setup: %s\n' "$1" >&2
  show_again
  exit 1
}

# Starts setup.sh in this terminal: -t gives it one there, for its questions, the
# sign-in links and the QR codes.
run_setup() {
  local script status=0
  local arguments=(--resume-command "$AGAIN" ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"})
  # shellcheck disable=SC2016 # these expand on the machine, not here
  case $MODE in
  release)
    say "sending get-holt.sh, which downloads and checks the release there"
    send "$SCRIPT_DIR/get-holt.sh" get-holt.sh
    [[ -z $VERSION ]] || arguments=(--version "$VERSION" "${arguments[@]}")
    [[ -z $REPO ]] || arguments=(--repo "$REPO" "${arguments[@]}")
    script='cd "$1" && shift && exec bash get-holt.sh "$@"'
    ;;
  archive)
    send_archive
    script='cd "$1/unpacked" && shift && if [ "$(id -u)" = 0 ]; then exec "$PWD/deploy/setup.sh" "$@"; else exec sudo "$PWD/deploy/setup.sh" "$@"; fi'
    ;;
  source)
    send_source
    script='cd "$1/source" && shift && if [ "$(id -u)" = 0 ]; then exec "$PWD/deploy/setup.sh" "$@"; else exec sudo "$PWD/deploy/setup.sh" "$@"; fi'
    ;;
  esac
  "${SSH[@]}" -t "$TARGET" "$(in_sh "$script" "$REMOTE_DIR" "${arguments[@]}")" || status=$?
  if ((status == 255)); then stop_here "the connection to $TARGET ended"; fi
  if ((status)); then stop_here "setup did not finish on $TARGET"; fi
}

# Prints https://<machine>.<tailnet>.ts.net, or nothing. Asked over the open connection.
holt_url() {
  local name
  # shellcheck disable=SC2016 # it expands on the machine, not here
  name=$("${SSH[@]}" "$TARGET" "$(in_sh 'rm -rf "$1"; tailscale status --json | /usr/bin/python3 -I -c "import json, sys; print(\"holt-probe dns=\" + (json.load(sys.stdin).get(\"Self\") or {}).get(\"DNSName\", \"\").rstrip(\".\"))"' "$REMOTE_DIR")" 2>/dev/null </dev/null) || return 0
  name=$(probed "$name" dns)
  [[ ! $name =~ ^[a-z0-9.-]+$ ]] || printf 'https://%s\n' "$name"
}

main() {
  local url
  parse_arguments "$@"
  check_what_to_send
  trap cleanup EXIT
  trap 'show_again; exit 130' INT TERM HUP
  open_ssh
  check_machine
  run_setup
  url=$(holt_url)
  echo
  if [[ -n $url ]]; then
    say "done. Open Holt in this computer's browser, with Tailscale on:"
    printf '\n    %s\n\n' "$url"
  else
    say "done. The lines above say what is left to do on $TARGET."
  fi
}

main "$@"
