#!/usr/bin/env bash
# Checks docs/threat-model.md against the repository:
#   - every repository path it quotes in backticks exists, and
#   - every "Blocked" cell of the matrix in section 4 names at least one test
#     file or script that shows the block.
# Usage: scripts/check-threat-model-links.sh [document] [repository root]
set -euo pipefail

root=${2:-$(cd "$(dirname "$0")/.." && pwd)}
doc=${1:-$root/docs/threat-model.md}
[[ -f $doc ]] || {
  printf 'check-threat-model-links: %s: no such file\n' "$doc" >&2
  exit 2
}

# A quoted word is a repository path when it starts in one of these folders.
# Paths on the box (/run/holt, ...) and in oss-scout (guard/, worker/) do not.
repo_path='^(\.github|bench|deploy|docs|scripts|server|shared|web)/[A-Za-z0-9_./-]+$'
# What can show that something is blocked: a test, or a script that checks.
# Provisioning and run scripts do things; they are not evidence of a block.
evidence='^(deploy/verify-boundary\.sh|scripts/check-[A-Za-z0-9_-]+\.sh|deploy/tests/test_[a-z0-9_]+\.py|(server|shared|bench)/tests/.+\.test\.ts|web/tests/.+\.test\.tsx?|web/e2e/.+\.spec\.ts|scripts/tests/.+\.test\.mjs)$'

# The backticks are the text looked for, not a command. A trailing ":42",
# ":42-50" or "#anchor" points into a file, so it is cut off: the path is what
# has to exist.
# shellcheck disable=SC2016
quoted() {
  grep -oE '`[^`]+`' <<<"$1" | tr -d '`' | sed -E 's/(:[0-9]+(-[0-9]+)?|#[^ ]*)$//' || true
}

problems=0
problem() {
  printf 'check-threat-model-links: %s\n' "$1" >&2
  problems=$((problems + 1))
}

checked=0
while IFS= read -r path; do
  [[ $path =~ $repo_path ]] || continue
  checked=$((checked + 1))
  [[ -e $root/$path ]] || problem "missing path: $path"
done < <(quoted "$(cat "$doc")" | sort -u)

# The rows of the table in section 4, one "action<TAB>column<TAB>cell" per cell.
cells=$(awk -F'|' '
  /^## / { inside = ($0 ~ /^## 4\./) }
  !inside || !/^\|/ { next }
  {
    for (i = 2; i < NF; i++) { gsub(/^[ \t]+|[ \t]+$/, "", $i) }
    if ($2 == "Action") { for (i = 3; i < NF; i++) column[i] = $i; next }
    for (i = 3; i < NF; i++) if ($i ~ /Blocked/) printf "%s\t%s\t%s\n", $2, column[i], $i
  }
' "$doc")

blocked=0
while IFS=$'\t' read -r action column cell; do
  [[ -n $cell ]] || continue
  blocked=$((blocked + 1))
  covered=no
  while IFS= read -r path; do
    if [[ $path =~ $evidence && -f $root/$path ]]; then covered=yes; fi
  done < <(quoted "$cell")
  [[ $covered == yes ]] ||
    problem "uncovered cell: \"$action\" / \"$column\" says Blocked but names no existing test or script"
done <<<"$cells"

[[ $blocked -gt 0 ]] || problem "no Blocked cell found in the section 4 table"

if [[ $problems -gt 0 ]]; then
  exit 1
fi
printf 'check-threat-model-links: %d paths exist, %d Blocked cells covered\n' "$checked" "$blocked"
