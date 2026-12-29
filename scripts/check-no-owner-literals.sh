#!/usr/bin/env bash
# Fails when a value of the person who runs this box is written into the code:
# an account name, a repository, a tailnet name or a home folder. Such a value
# belongs in config.toml. Tests, example config files and docs are not checked.
# Usage: scripts/check-no-owner-literals.sh [repository root]
set -euo pipefail

root=${1:-$(cd "$(dirname "$0")/.." && pwd)}
folders=(server/src web/src shared/src agent-runner deploy)

# Matched without regard to case, one line at a time.
owner='aadi|claude/scout-data|[a-z0-9-]+\.ts\.net|/home/[a-z0-9_-]+'
# What those patterns also find and is nobody's: the agent's own home, and the
# example address in messages. Cut out of a line before it is judged.
generic='/home/agent\b|holt\.example\.ts\.net'
# The addresses of the public projects Holt is built from. Whole lines, in
# these files only.
allowed='^deploy/provision\.sh:[0-9]+:OSS_SCOUT_REPO=aadityad12/oss-scout$'
allowed+='|^deploy/setup\.sh:[0-9]+:RELEASE_REPO=aadityad12/Holt$'
allowed+='|^deploy/systemd/[a-z@-]+\.(service|socket):[0-9]+:Documentation=https://github\.com/aadityad12/Holt$'

cd "$root"
for folder in "${folders[@]}"; do
  [[ -d $folder ]] || {
    printf 'check-no-owner-literals: %s: no such folder in %s\n' "$folder" "$root" >&2
    exit 2
  }
done

found=$(
  grep -rInEi --exclude-dir={node_modules,dist,tests,__pycache__} --exclude={'*.md','*.example.*'} \
    -e "$owner" "${folders[@]}" |
    grep -vE "$allowed" |
    while IFS= read -r line; do
      # The text only: a file name is not what is looked for.
      text=$(sed -E "s#$generic##g" <<<"${line#*:*:}")
      if grep -qEi "$owner" <<<"$text"; then printf '%s\n' "$line"; fi
    done
) || true

if [[ -n $found ]]; then
  printf 'check-no-owner-literals: a value of one owner is in the code; read it from the config:\n%s\n' "$found" >&2
  exit 1
fi
printf 'check-no-owner-literals: none in %s\n' "${folders[*]}"
