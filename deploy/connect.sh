#!/usr/bin/env bash
# Run from the checkout as the owner after install.sh succeeds.
set -euo pipefail

die() {
  printf 'connect: %s\n' "$*" >&2
  exit 1
}

case ${1-} in
-h | --help)
  echo "Usage: deploy/connect.sh (as your normal login, after install.sh)"
  echo "Check Tailscale Serve and Holt's boundaries, offer provider login and pair a browser."
  exit 0
  ;;
esac
(( $# == 0 )) || die "Usage: deploy/connect.sh"
owner=$(id -un)
case $owner in
root | holt | agent | '') die "Run deploy/connect.sh as your own login user without sudo." ;;
esac
here=$(cd -- "$(dirname -- "$0")" && pwd)
target=unix:/run/holt/web.sock

dns=$(tailscale status --json | jq -er '
  select(.BackendState == "Running") | .Self.DNSName | rtrimstr(".")
  | select(test("^[a-zA-Z0-9.-]+$"))') ||
  die "Check Tailscale and MagicDNS. Sign in with sudo tailscale up --operator=holt and rerun deploy/connect.sh."

# The admin command prints public_origin. Don't invite the owner to enter
# a code at a stale address after a machine rename.
origin=$(sudo /usr/bin/python3 -I -c '
import tomllib
with open("/etc/holt/config.toml", "rb") as config:
    print(tomllib.load(config)["public_origin"])
') || die "Cannot read Holt's configuration. Finish deploy/install.sh first."
[[ $origin == "https://$dns" ]] ||
  die "Check public_origin in /etc/holt/config.toml. Expected https://$dns."

# Other ports (including ntfy on 8443) can coexist. A second handler on
# 443 could receive a pairing code or browser cookies under Holt's origin.
serve_state() {
  tailscale serve status --json | jq -ser --arg host "$dns:443" --arg target "$target" '
    if length != 1 or (.[0] | type) != "object" then error("invalid Serve status") else .[0] end
    | if any(.TCP, .Web, .AllowFunnel, .Foreground; . != null and type != "object")
      then error("invalid Serve fields") else . end
    | (.TCP // {}) as $tcp
    | (.Web // {} | with_entries(select(.key | endswith(":443")))) as $web
    | if (.AllowFunnel | length) != 0 or (.Foreground | length) != 0 then "conflict"
      elif ($tcp | has("443") | not) and $web == {} then "free"
      elif $tcp["443"] == {"HTTPS": true} and
           $web == {($host): {"Handlers": {"/": {"Proxy": $target}}}} then "ready"
      else "conflict" end'
}

# Ubuntu commonly creates a 0750 home. Verification requires 0700 even if
# the agent is outside the owner's group. Never use sudo for this change.
check_owner_home() {
  local home mode answer
  home=$(getent passwd "$owner" | cut -d: -f6)
  [[ -n $home && $home == "$HOME" && $home != / && -d $home && ! -L $home && -O $home ]] ||
    die "Check that your login owns its home directory and HOME matches the account."
  mode=$(stat -c %a -- "$home")
  case $mode in
  700) return 0 ;;
  750 | 755)
    echo "Holt requires a private home directory. $home currently has mode $mode."
    echo "Changing it to 700 removes access for other users and services that depend on it."
    read -r -p "Run chmod 700 on this directory? [y/N] " answer || die "No consent received."
    case ${answer,,} in
    y | yes) chmod 700 -- "$home" ;;
    *) die "Home permissions unchanged. Review access before rerunning deploy/connect.sh." ;;
    esac
    ;;
  *) die "Review permissions on $home (mode $mode). Holt requires mode 700." ;;
  esac
}

state=$(serve_state) || die "Could not read tailscale serve status --json."
case $state in
ready)
  echo "Holt is already served at $origin."
  check_owner_home
  ;;
free)
  echo "Tailscale Serve will make Holt available on your tailnet at $origin."
  echo "sudo tailscale serve --bg --https=443 $target"
  read -r -p "Enable this route? [y/N] " answer || die "No consent received."
  case ${answer,,} in
  y | yes) ;;
  *) die "Serve unchanged. Rerun deploy/connect.sh when ready." ;;
  esac
  check_owner_home
  if ! state=$(serve_state) || [[ $state != free ]]; then
    die "Serve status changed. Check tailscale serve status and rerun."
  fi
  sudo tailscale serve --bg --https=443 "$target" ||
    die "Check MagicDNS and HTTPS certificates in Tailscale, then rerun deploy/connect.sh."
  if ! state=$(serve_state) || [[ $state != ready ]]; then
    die "Check tailscale serve status. Holt is not ready."
  fi
  ;;
*) die "Check tailscale serve status for a conflicting 443 route, foreground service or Funnel. Serve unchanged." ;;
esac

"$here/verify-boundary.sh" || die "Fix the failed checks and rerun deploy/connect.sh before pairing."

echo "Sign in as agent using the provider's own CLI. Skip if already signed in or setting up later."
while true; do
  read -r -p "Choose Claude (1), Codex with ChatGPT (2) or skip [s]: " choice || die "No choice received."
  case ${choice,,} in
  1 | claude)
    if sudo -u agent -i /opt/holt/agent-cli/bin/claude auth login; then break; fi
    echo "Claude sign-in failed. Try again, choose Codex or skip for now." >&2
    ;;
  2 | codex)
    echo "Enable device code login in ChatGPT security settings if prompted."
    if sudo -u agent -i /opt/holt/agent-cli/bin/codex login --device-auth; then break; fi
    echo "Codex sign-in failed. Try again, choose Claude or skip for now." >&2
    ;;
  s | skip | '') break ;;
  *) echo "Choose 1, 2 or s." >&2 ;;
  esac
done

echo "On another device signed in to Tailscale as the owner, open $origin/pair."
echo "Enter the one-time code within 5 minutes and name the device."
echo "This host's own Tailscale requests are refused. Keep the code private."
if ! state=$(serve_state) || [[ $state != ready ]]; then
  die "Check tailscale serve status and rerun deploy/connect.sh before pairing."
fi
sudo -u holt holt-admin pair
echo "For another browser or an expired code, run sudo -u holt holt-admin pair again."
