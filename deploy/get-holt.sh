#!/usr/bin/env bash
# Downloads a Holt release, checks it, and starts its guided setup. Run it on the
# Ubuntu machine that Holt is for, as your own login user:
#
#     curl -fsSLO https://github.com/<owner>/<repo>/releases/latest/download/get-holt.sh
#     bash get-holt.sh
#
# Save it and run it, as above: with "curl | bash" the setup could not ask you
# anything. It needs root for the setup only, through sudo. The checksum shows that
# the file arrived whole and is the one on the releases page. It is not a signature.
set -euo pipefail
umask 077

# The repository to download from, as owner/name. The release workflow writes it into
# the copy on the releases page (.github/workflows/release.yml).
DEFAULT_REPO=''
VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'

usage() {
  cat <<'EOF'
usage: bash get-holt.sh [options] [setup options]

  --version <version>   the release to get, such as 0.3.0 (default: the latest one)
  --repo <owner/name>   the GitHub repository to get it from (default: $HOLT_REPO, or the
                        one this file came from)
  --dir <folder>        where to unpack it for the time of the setup (default: /var/tmp)
  --dry-run             show what would be downloaded and run, and do nothing
  --verify-only         download and check the release, then delete it again
  --save <folder>       download and check the release, and only put its two files there
  --print-latest        print the version of the latest release, and do nothing
  --resume-command <text>
                        the command that setup shows for running this again
  -h, --help            this text

The first option that is not in this list, and all after it, go to deploy/setup.sh
(--latex, --tailscale-login <login>, ...). So does everything after "--".
EOF
}

die() {
  printf 'get-holt: %s\n' "$*" >&2
  exit 1
}
say() { printf 'get-holt: %s\n' "$*"; }

WORK=''
cleanup() { [[ -z $WORK ]] || rm -rf "$WORK"; }

# fetch URL FILE: over https only, also after a redirect. Ubuntu Desktop comes without curl.
# Its wget is no way out: with --https-only it still follows a redirect to plain http.
fetch() {
  if command -v curl >/dev/null; then
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 -o "$2" "$1"
  elif [[ -x /usr/bin/python3 ]]; then
    /usr/bin/python3 -I - "$1" "$2" <<'PY'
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
  else
    die "needs curl or python3: sudo apt-get install -y curl"
  fi
}

# Next to a release's own files, their unit file names the project's address.
repo_of_this_copy() {
  local unit
  unit=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/systemd/holt.service
  [[ ! -f $unit ]] || sed -n 's|^Documentation=https://github\.com/||p' "$unit" | head -n1
}

latest_version() {
  local answer=$WORK/latest.json
  fetch "https://api.github.com/repos/$1/releases/latest" "$answer" ||
    die "cannot find the latest release of $1: check that this machine is online, or name one with --version <version>"
  sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' "$answer" | head -n1
}

# check_download FOLDER NAME: the checksum file is about this very file, and it matches
check_download() (
  cd "$1"
  if (($(wc -l <"$2.sha256") > 1)) || ! grep -qE "^[0-9a-f]{64} [ *]${2//./\\.}\$" "$2.sha256"; then
    die "$2.sha256 is not a checksum of $2. Nothing was unpacked."
  fi
  sha256sum --check --strict --status "$2.sha256" ||
    die "$2 does not match its checksum, so it is damaged or not the published file. Nothing was unpacked."
)

main() {
  local version='' repo=${HOLT_REPO:-} dir=/var/tmp dry_run=0 verify_only=0 print_latest=0 save='' resume='' word
  local all=("$@")
  while (($#)); do
    case $1 in
    --version | --repo | --dir | --save | --resume-command)
      [[ -n ${2:-} ]] || die "$1 takes a value"
      case $1 in
      --version)
        version=${2#v}
        # Here and not later, where an empty one means the latest release.
        [[ $version =~ $VERSION_PATTERN ]] || die "--version: '$2' is not a version, such as 0.3.0"
        ;;
      --repo) repo=$2 ;;
      --dir) dir=$2 ;;
      --save) save=$2 ;;
      *) resume=$2 ;;
      esac
      shift 2
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --verify-only)
      verify_only=1
      shift
      ;;
    --print-latest)
      print_latest=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    *) break ;;
    esac
  done
  # What is left is setup.sh's.

  repo=${repo:-$DEFAULT_REPO}
  repo=${repo:-$(repo_of_this_copy)}
  [[ -n $repo ]] || die "which repository? Add --repo <owner/name>"
  [[ $repo =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && $repo != */. && $repo != */.. ]] ||
    die "--repo: '$repo' is not a repository as owner/name"
  [[ -d $dir && -w $dir ]] || die "--dir: $dir is not a folder that can be written to"
  dir=$(cd "$dir" && pwd)
  [[ -z $save || (-d $save && -w $save) ]] || die "--save: $save is not a folder that can be written to"
  [[ $(uname -sm) == "Linux x86_64" ]] || die "Holt runs on Ubuntu on x86-64, and this machine is $(uname -sm)"

  trap cleanup EXIT
  trap 'exit 130' INT TERM HUP
  WORK=$(mktemp -d "$dir/holt-download.XXXXXX")
  [[ -n $version ]] || version=$(latest_version "$repo")
  [[ $version =~ $VERSION_PATTERN ]] || die "not a version: '$version'"
  if ((print_latest)); then
    printf '%s\n' "$version"
    return
  fi

  local name=holt-$version-linux-x64 url as_root=(sudo)
  url=https://github.com/$repo/releases/download/v$version
  ((EUID != 0)) || as_root=()
  if [[ -z $resume ]]; then
    resume="bash $(printf '%q' "$0")"
    for word in ${all[@]+"${all[@]}"}; do resume+=" $(printf '%q' "$word")"; done
  fi

  if ((dry_run)); then
    say "would download $url/$name.tar.gz"
    say "would check it against $url/$name.tar.gz.sha256"
    say "would run ${as_root[*]:-} $name/deploy/setup.sh $*"
    return
  fi

  say "downloading Holt $version from $repo"
  fetch "$url/$name.tar.gz.sha256" "$WORK/$name.tar.gz.sha256" ||
    die "cannot download $url/$name.tar.gz.sha256: is there a release $version?"
  fetch "$url/$name.tar.gz" "$WORK/$name.tar.gz" || die "cannot download $url/$name.tar.gz"
  check_download "$WORK" "$name.tar.gz"
  say "the checksum matches"
  ((!verify_only)) || return 0
  if [[ -n $save ]]; then
    mv -f "$WORK/$name.tar.gz" "$WORK/$name.tar.gz.sha256" "$save/"
    return
  fi

  tar --no-same-owner -xzf "$WORK/$name.tar.gz" -C "$WORK"
  rm -f "$WORK/$name.tar.gz"
  [[ -f $WORK/$name/deploy/setup.sh ]] ||
    die "Holt $version is from before the guided setup. Use a newer release, or follow its own docs/install.md: https://github.com/$repo/releases/tag/v$version"
  # Not exec: this script stays, to delete the folder when the setup ends.
  local status=0
  ${as_root[@]+"${as_root[@]}"} "$WORK/$name/deploy/setup.sh" --resume-command "$resume" "$@" || status=$?
  return "$status"
}

# The last line, so a file that was cut off in the download does nothing.
main "$@"
