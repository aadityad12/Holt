#!/usr/bin/env bash
# Sets Holt up on an Ubuntu machine from your laptop, over SSH. With no checkout:
#
#     curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/remote-setup.sh | bash -s -- you@machine
#
# or from a checkout:
#
#     deploy/remote-setup.sh you@machine
#
# It checks the machine, puts a release (or this source) there, and runs
# deploy/setup.sh on it in this terminal. It uses the ssh of your system, with your
# keys and your ~/.ssh/config, and keeps no password.
#
# Runs on Linux and macOS, so it stays within what bash 3.2 and BSD tools know.
set -euo pipefail

# The repository to download from, as owner/name. The release workflow writes it into
# the copy on the releases page (.github/workflows/release.yml).
DEFAULT_REPO=''
VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'

# The folder this script is in. Both stay empty when bash reads it from a pipe
# (curl ... | bash), so no file of the current folder is taken for one that came with it.
SCRIPT_DIR='' ROOT_DIR=''
if [[ -f ${BASH_SOURCE[0]:-} ]]; then
  SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  ROOT_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
fi
# The folder on the machine, in the home of the user there. It is deleted at the end.
REMOTE_DIR=.cache/holt-setup

usage() {
  cat <<'EOF'
usage: remote-setup.sh <user@host> [options] [-- <options of deploy/setup.sh>]

  <user@host>            your own login user on the machine, which can use sudo there.
                         A name from your ~/.ssh/config works too
  --release <version>    download this release on the machine (default: the latest one)
  --version <version>    the same as --release
  --archive <tar.gz>     use this release file from your laptop
  --from-source          send this checkout, and build it on the machine (Ubuntu 24.04)
  --repo <owner/name>    the GitHub repository the release comes from (default:
                         $HOLT_REPO, or the one this script came from)
  --dry-run              show what would be done over SSH, and do nothing
  -h, --help             this text

If the connection drops, run the same command again: it goes on where it stopped.
Example: remote-setup.sh you@machine -- --latex
Piped: curl -fsSL <release address>/remote-setup.sh | bash -s -- you@machine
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

MODE=release TARGET='' VERSION='' ARCHIVE='' REPO=${HOLT_REPO:-} DRY_RUN=0
SETUP_ARGS=()
AGAIN=''
CONTROL_DIR=''
SSH=()

check_repo() {
  [[ $1 =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && $1 != */. && $1 != */.. ]] ||
    die "--repo: '$1' is not a repository as owner/name"
}

# set_again ARGS...: the command that runs this again, however it was started
set_again() {
  local word from=${DEFAULT_REPO:-$REPO}
  if [[ -n $SCRIPT_DIR ]]; then
    AGAIN=$(printf '%q' "$0")
    [[ $0 == */* && -x $0 ]] || AGAIN="bash $AGAIN"
  elif [[ -n $from ]]; then
    AGAIN="curl -fsSL https://github.com/$from/releases/latest/download/remote-setup.sh | bash -s --"
  else
    AGAIN='bash remote-setup.sh'
  fi
  for word in "$@"; do
    [[ $word == --dry-run ]] || AGAIN="$AGAIN $(printf '%q' "$word")"
  done
}

parse_arguments() {
  local chosen=0
  local all=("$@")
  while (($#)); do
    case $1 in
    --release | --version | --archive | --repo)
      [[ -n ${2:-} ]] || die "$1 takes a value"
      case $1 in
      --release | --version)
        MODE=release VERSION=${2#v} chosen=$((chosen + 1))
        # Here and not later, where an empty one means the latest release.
        [[ -n $VERSION && $VERSION =~ $VERSION_PATTERN ]] || die "$1: '$2' is not a version, such as 0.3.0"
        ;;
      --archive) MODE=archive ARCHIVE=$2 chosen=$((chosen + 1)) ;;
      *) REPO=$2 ;;
      esac
      shift 2
      ;;
    --from-source)
      MODE=source chosen=$((chosen + 1))
      shift
      ;;
    --dry-run)
      DRY_RUN=1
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
  [[ -z $REPO ]] || check_repo "$REPO"
  set_again ${all[@]+"${all[@]}"}
}

# --- on the laptop -----------------------------------------------------------

sha256_of() {
  if command -v sha256sum >/dev/null; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

has_get_holt() { [[ -n $SCRIPT_DIR && -f $SCRIPT_DIR/get-holt.sh ]]; }

# --repo or $HOLT_REPO, else the one written into this copy, else the unit file of
# the checkout.
resolve_repo() {
  REPO=${REPO:-$DEFAULT_REPO}
  [[ -z $REPO && -n $SCRIPT_DIR && -f $SCRIPT_DIR/systemd/holt.service ]] || return 0
  REPO=$(sed -n 's|^Documentation=https://github\.com/||p' "$SCRIPT_DIR/systemd/holt.service" | head -n1)
}

check_what_to_send() {
  local name
  ((DRY_RUN)) || command -v ssh >/dev/null || die "needs ssh on this computer"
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
    if [[ -z $ROOT_DIR || ! -f $ROOT_DIR/scripts/build-release.sh ]] ||
      ! git -C "$ROOT_DIR" rev-parse --git-dir >/dev/null 2>&1; then
      die "--from-source needs a git checkout of Holt, and ${ROOT_DIR:-a piped script} is none"
    fi
    ;;
  release)
    resolve_repo
    has_get_holt || [[ -n $REPO ]] || die "which repository is the release in? Add --repo <owner/name>"
    [[ -z $REPO ]] || check_repo "$REPO"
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

# shellcheck disable=SC2317,SC2329 # the EXIT trap calls it
cleanup() {
  [[ -n $CONTROL_DIR ]] || return 0
  "${SSH[@]}" -O exit "$TARGET" </dev/null >/dev/null 2>&1 || true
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

get_holt_url() {
  local path=latest/download
  [[ -z $VERSION ]] || path=download/v$VERSION
  printf 'https://github.com/%s/releases/%s/get-holt.sh' "$REPO" "$path"
}

# Without a get-holt.sh here, the machine downloads that of the release itself.
# Ubuntu Desktop comes without curl. Its wget is no way out: with --https-only it still
# follows a redirect to plain http. The Python part is that of get-holt.sh (a test compares them).
# shellcheck disable=SC2016 # it expands on the machine, not here
DOWNLOAD='umask 077; mkdir -p "$1" && cd "$1" || exit 1
url=$2; shift 2
if command -v curl >/dev/null; then curl -fsSL --proto "=https" --proto-redir "=https" --retry 3 -o get-holt.sh.part "$url"
elif [ -x /usr/bin/python3 ]; then /usr/bin/python3 -I - "$url" get-holt.sh.part <<"PY"
import shutil
import sys
import urllib.parse
import urllib.request


def https_only(url):
    if urllib.parse.urlsplit(url).scheme != "https":
        sys.exit("refused, as it is not https: " + url)


class Redirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        https_only(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


url, path = sys.argv[1:]
https_only(url)
try:
    with urllib.request.build_opener(Redirects).open(url, timeout=60) as answer, open(path, "wb") as file:
        shutil.copyfileobj(answer, file)
        length = answer.headers.get("Content-Length")
        if length and file.tell() != int(length):
            sys.exit("the download was cut off")
except OSError as error:
    sys.exit("the download failed: " + str(error))
PY
else echo "remote-setup: needs curl or python3 here: sudo apt-get install -y curl" >&2; false
fi && mv get-holt.sh.part get-holt.sh || { echo "remote-setup: could not download $url" >&2; exit 1; }
exec bash get-holt.sh "$@"'

# The command line for the machine that starts setup.sh.
remote_command() {
  local script
  local arguments=(--resume-command "$AGAIN")
  # get-holt.sh reads its own options up to "--", so none of these can name another
  # repository or version. setup.sh, which the other modes start, takes them as they are.
  [[ $MODE != release ]] || arguments+=(--)
  arguments+=(${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"})
  # shellcheck disable=SC2016 # these expand on the machine, not here
  case $MODE in
  release)
    [[ -z $VERSION ]] || arguments=(--version "$VERSION" "${arguments[@]}")
    [[ -z $REPO ]] || arguments=(--repo "$REPO" "${arguments[@]}")
    if has_get_holt; then
      script='cd "$1" && shift && exec bash get-holt.sh "$@"'
    else
      script=$DOWNLOAD
      arguments=("$(get_holt_url)" "${arguments[@]}")
    fi
    ;;
  archive)
    script='cd "$1/unpacked" && shift && if [ "$(id -u)" = 0 ]; then exec "$PWD/deploy/setup.sh" "$@"; else exec sudo "$PWD/deploy/setup.sh" "$@"; fi'
    ;;
  source)
    script='cd "$1/source" && shift && if [ "$(id -u)" = 0 ]; then exec "$PWD/deploy/setup.sh" "$@"; else exec sudo "$PWD/deploy/setup.sh" "$@"; fi'
    ;;
  esac
  in_sh "$script" "$REMOTE_DIR" "${arguments[@]}"
}

# Starts setup.sh in this terminal: -t gives it one there, for its questions, the
# sign-in links and the QR codes.
run_setup() {
  local line status=0
  case $MODE in
  release)
    if has_get_holt; then
      say "sending get-holt.sh, which downloads and checks the release there"
      send "$SCRIPT_DIR/get-holt.sh" get-holt.sh
    else
      say "$TARGET downloads get-holt.sh, which downloads and checks the release there"
    fi
    ;;
  archive) send_archive ;;
  source) send_source ;;
  esac
  line=$(remote_command)
  # With "curl ... | bash", stdin is the pipe: what you type comes from the terminal.
  # Opened to test it, as /dev/tty looks readable where there is no terminal.
  if [[ ! -t 0 ]] && (: </dev/tty) 2>/dev/null; then
    "${SSH[@]}" -t "$TARGET" "$line" </dev/tty || status=$?
  else
    "${SSH[@]}" -t "$TARGET" "$line" || status=$?
  fi
  if ((status == 255)); then stop_here "the connection to $TARGET ended"; fi
  if ((status)); then stop_here "setup did not finish on $TARGET"; fi
}

show_plan() {
  say "dry run: nothing is run, sent or changed"
  say "would check over SSH that $TARGET runs Ubuntu 24.04 or newer on x86-64, with sudo"
  case $MODE in
  release)
    if has_get_holt; then
      say "would send $SCRIPT_DIR/get-holt.sh to $REMOTE_DIR in your home folder on $TARGET"
    else
      say "would have $TARGET download $(get_holt_url)"
    fi
    ;;
  archive) say "would send $ARCHIVE to $TARGET, check it and unpack it" ;;
  source) say "would send the checkout in $ROOT_DIR to $TARGET" ;;
  esac
  say "would then run this on $TARGET, in your terminal (ssh -t):"
  printf '\n%s\n' "$(remote_command)"
}

# Prints https://<machine>.<tailnet>.ts.net, or nothing while Holt is not served there.
# Asked over the open connection.
holt_url() {
  local name
  # shellcheck disable=SC2016 # it expands on the machine, not here
  name=$("${SSH[@]}" "$TARGET" "$(in_sh 'rm -rf "$1"; tailscale serve status 2>/dev/null | grep -q /run/holt/web.sock || exit 0; tailscale status --json | /usr/bin/python3 -I -c "import json, sys; print(\"holt-probe dns=\" + (json.load(sys.stdin).get(\"Self\") or {}).get(\"DNSName\", \"\").rstrip(\".\"))"' "$REMOTE_DIR")" 2>/dev/null </dev/null) || return 0
  name=$(probed "$name" dns)
  [[ ! $name =~ ^[a-z0-9.-]+$ ]] || printf 'https://%s\n' "$name"
}

main() {
  local url
  parse_arguments "$@"
  check_what_to_send
  if ((DRY_RUN)); then
    show_plan
    return
  fi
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

# The last line, so a file that was cut off in the download does nothing. With exit on
# the same line, bash reads no more of a pipe after main.
main "$@"; exit
