#!/usr/bin/env bash
# Run as the owner. Only the installer and account-specific commands need sudo.
set -euo pipefail
PROG=setup
RELEASE_REPO=aadityad12/Holt
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/.." && pwd)
# shellcheck source=deploy/install-common.sh
. "$here/install-common.sh"

plan() {
  cat <<EOF

Holt $version · guided install for a dedicated Ubuntu host
  $source_plan
  Install system packages, Node.js, agent CLIs, ntfy, backups and services.
  Create holt and agent, join contrib and restrict Claude permissions system-wide.
  Pairing requires a private home directory (mode 700). We ask before changing it.
  Set holt as Tailscale operator and serve notifications on tailnet port 8443.
  Once Tailscale is up, enable UFW with incoming connections denied by default
  and allow tailscale0. Existing allow rules remain. New LAN SSH connections
  and other services may stop working. Use a console or SSH over Tailscale.

Have MagicDNS and HTTPS Certificates enabled, and a Claude or ChatGPT account.
Only enter your own Tailscale login when asked. You can resume with this command.
EOF
}

check_session() {
  [[ -n ${SSH_CONNECTION:-} || -n ${SSH_CLIENT:-} || -n ${SSH_TTY:-} ]] || return 0
  local peer=${SSH_CONNECTION:-} route
  peer=${peer%% *}
  if [[ -z $peer ]] || ! route=$(ip route get "$peer" 2>/dev/null) ||
    [[ " $route " != *" dev tailscale0 "* ]]; then
    die "cannot confirm SSH over tailscale0. Reconnect using the host's Tailscale address or use its console before installing."
  fi
}

# provision.sh configures notifications before connect.sh handles the web route.
# Catch conflicts on either port before installing packages or changing the firewall.
check_serve_ports() {
  command -v tailscale >/dev/null || return 0
  tailscale serve status --json | /usr/bin/python3 -I -c '
import json, sys
status = json.load(sys.stdin)
if status.get("AllowFunnel") or status.get("Foreground"):
    sys.exit("Check active Funnel and foreground services before installing Holt.")
for port, target in (("443", "unix:/run/holt/web.sock"), ("8443", "http://127.0.0.1:2586")):
    tcp = (status.get("TCP") or {}).get(port)
    web = [v for k, v in (status.get("Web") or {}).items() if k.endswith(":" + port)]
    if tcp is None and not web:
        continue
    expected = {"Handlers": {"/": {"Proxy": target}}}
    if tcp != {"HTTPS": True} or web != [expected]:
        sys.exit(f"Another Tailscale service uses port {port}, which Holt needs.")
' || die "check tailscale serve status before continuing"
}

preflight() {
  [[ $EUID != 0 ]] || die "run as your normal login user without sudo"
  # shellcheck disable=SC1091
  . /etc/os-release
  if [[ $ID != ubuntu || $(uname -m) != x86_64 ]] || ! dpkg --compare-versions "$VERSION_ID" ge 24.04; then
    die "use Ubuntu 24.04 or newer on x86-64"
  fi
  [[ -d /run/systemd/system ]] || die "boot the host with systemd"
  command -v sudo >/dev/null || die "use a login with sudo access"
  command -v curl >/dev/null || die "install curl first with sudo apt-get install curl"
  check_session
  check_serve_ports
  need_space / 4000 "Installing Holt and its tools"
  need_network
  report "Host checks" ok
}

fetch_release() {
  local name=holt-$version-linux-x64 url checksum
  url=https://github.com/$RELEASE_REPO/releases/download/v$version/$name.tar.gz
  work=$(mktemp -d)
  local opts=(-q -fsSL --proto '=https' --retry 2 --connect-timeout 15)
  checksum=$(curl "${opts[@]}" "$url.sha256") ||
    die "cannot download the v$version checksum. Check the published releases and your network."
  [[ ${checksum:0:64} =~ ^[0-9a-f]{64}$ && ${checksum:64} == "  $name.tar.gz" ]] ||
    die "unexpected checksum file for $name.tar.gz"
  curl "${opts[@]}" "$url" -o "$work/$name.tar.gz" || die "release download failed"
  (cd "$work" && sha256sum --check --strict <<<"$checksum") ||
    die "checksum mismatch. Do not install this archive."
  tar -xzf "$work/$name.tar.gz" -C "$work"
  app=$work/$name
  [[ $(release_version "$app") == "$version" ]] || die "unexpected release version"
}

install_host() {
  local installer=$app/deploy/install.sh state
  if id agent >/dev/null 2>&1 || id holt >/dev/null 2>&1; then
    sudo test -f "$MARKER" ||
      die "agent or holt already exists on this machine. Use a fresh host or review adoption in docs/install.md."
  fi
  sudo "$installer" || die "installation stopped. Fix the error above and rerun deploy/setup.sh."
  # install.sh intentionally returns success while waiting for Tailscale.
  state=$(sudo tailscale status --json | jq -er '.BackendState') ||
    die "cannot read Tailscale status. Check tailscaled and rerun deploy/setup.sh."
  case $state in
  Running) ;;
  NeedsLogin | Stopped)
    echo "Guided setup runs the commands above for you. Open the sign-in link below."
    echo "Keep this terminal open. Setup continues automatically after sign-in."
    sudo tailscale up --operator=holt || die "Tailscale sign-in stopped. Rerun deploy/setup.sh to resume."
    sudo "$installer" || die "installation stopped. Fix the error above and rerun deploy/setup.sh."
    ;;
  *) die "Tailscale reports $state. Check tailscale status and rerun deploy/setup.sh." ;;
  esac
  if ! sudo test -s "$CONFIG" || ! systemctl is-active --quiet holt; then
    die "Holt is not running yet. Resolve the installer messages above before pairing."
  fi
}

main() {
  case "${1:-}" in
    --help|-h) echo "Usage: deploy/setup.sh [--check] (as your normal user). --check only checks prerequisites and prints the plan."; return ;;
    --check|'') ;;
    *) die "usage: deploy/setup.sh [--check]" ;;
  esac
  (($# <= 1)) || die "usage: deploy/setup.sh [--check]"
  [[ -x /usr/bin/python3 ]] || die "install Python 3 first with sudo apt-get install python3"
  app=$root
  if [[ -e $root/RELEASE ]]; then
    version=$(release_version "$root") || die "invalid RELEASE file"
    source_plan="Use this unpacked release."
  else
    version=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$root/package.json")
    [[ $version =~ $VERSION_PATTERN ]] || die "invalid package version"
    source_plan="Download and verify the published Linux archive. Local edits are excluded."
    NETWORK_HOSTS+=(github.com)
    app=''
  fi
  plan
  preflight
  [[ ${1:-} != --check ]] || return 0
  [[ -t 0 ]] || die "run interactively in a terminal to review the firewall changes"
  local answer
  read -r -p "Apply these changes, including the firewall rules? [y/N] " answer
  [[ $answer == [yY] || $answer == [yY][eE][sS] ]] || die "cancelled before installation"
  trap '[[ -z ${work:-} ]] || rm -rf -- "$work"' EXIT
  if [[ -z $app ]]; then
    fetch_release
  fi
  install_host
  "$here/connect.sh"
}

work=''
main "$@"
