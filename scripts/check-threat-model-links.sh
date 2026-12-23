#!/usr/bin/env bash
# Checks repository documentation links against the tree:
#   - docs/threat-model.md: every repository path it quotes in backticks exists,
#     and every "Blocked" cell of the matrix in section 4 names at least one
#     test file or script that shows the block.
#   - README.md (or --markdown <doc>): every relative Markdown link points to an
#     existing file inside the repository, and to an existing heading when it
#     has an anchor.
# Usage:
#   scripts/check-threat-model-links.sh
#   scripts/check-threat-model-links.sh [threat-model.md] [repository root]
#   scripts/check-threat-model-links.sh --markdown [document] [repository root]
set -euo pipefail

script_root=$(cd "$(dirname "$0")/.." && pwd)

check_threat_model() {
  local doc=$1
  local root=$2
  [[ -f $doc ]] || {
    printf 'check-threat-model-links: %s: no such file\n' "$doc" >&2
    return 2
  }

  # A quoted word is a repository path when it starts in one of these folders.
  # Paths on the box (/run/holt, ...) and in oss-scout (guard/, worker/) do not.
  local repo_path='^(\.github|bench|deploy|docs|scripts|server|shared|web)/[A-Za-z0-9_./-]+$'
  # What can show that something is blocked: a test, or a script that checks.
  # Provisioning and run scripts do things; they are not evidence of a block.
  local evidence='^(deploy/verify-boundary\.sh|scripts/check-[A-Za-z0-9_-]+\.sh|deploy/tests/test_[a-z0-9_]+\.py|(server|shared|bench)/tests/.+\.test\.ts|web/tests/.+\.test\.tsx?|web/e2e/.+\.spec\.ts|scripts/tests/.+\.test\.mjs)$'

  # The backticks are the text looked for, not a command. A trailing ":42",
  # ":42-50" or "#anchor" points into a file, so it is cut off: the path is what
  # has to exist.
  # shellcheck disable=SC2016
  quoted() {
    grep -oE '`[^`]+`' <<<"$1" | tr -d '`' | sed -E 's/(:[0-9]+(-[0-9]+)?|#[^ ]*)$//' || true
  }

  local problems=0
  problem() {
    printf 'check-threat-model-links: %s\n' "$1" >&2
    problems=$((problems + 1))
  }

  local checked=0
  local path
  while IFS= read -r path; do
    [[ $path =~ $repo_path ]] || continue
    checked=$((checked + 1))
    [[ -e $root/$path ]] || problem "missing path: $path"
  done < <(quoted "$(cat "$doc")" | sort -u)

  # The rows of the table in section 4, one "action<TAB>column<TAB>cell" per cell.
  local cells
  cells=$(awk -F'|' '
    /^## / { inside = ($0 ~ /^## 4\./) }
    !inside || !/^\|/ { next }
    {
      for (i = 2; i < NF; i++) { gsub(/^[ \t]+|[ \t]+$/, "", $i) }
      if ($2 == "Action") { for (i = 3; i < NF; i++) column[i] = $i; next }
      for (i = 3; i < NF; i++) if ($i ~ /Blocked/) printf "%s\t%s\t%s\n", $2, column[i], $i
    }
  ' "$doc")

  local blocked=0
  local action column cell covered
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
    return 1
  fi
  printf 'check-threat-model-links: %d paths exist, %d Blocked cells covered\n' "$checked" "$blocked"
}

check_markdown_links() {
  local doc=$1
  local root=$2
  [[ -f $doc ]] || {
    printf 'check-threat-model-links: %s: no such file\n' "$doc" >&2
    return 2
  }

  node - "$doc" "$root" <<'EOF'
const fs = require("node:fs");
const path = require("node:path");
const doc = path.resolve(process.argv[2]);
const root = fs.realpathSync(process.argv[3]);

// Text outside code fences.
const prose = (file) =>
  fs.readFileSync(file, "utf8").replace(/^ {0,3}(```+|~~~+)[^]*?^ {0,3}\1[ \t]*$/gm, "");

// The ids GitHub gives a document's headings.
function headingIds(file) {
  const ids = new Set();
  for (const [, heading] of prose(file).matchAll(/^#{1,6}[ \t]+(.+?)[ \t#]*$/gm)) {
    const id = heading
      .replace(/\]\([^)]*\)/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    let unique = id;
    for (let n = 1; ids.has(unique); n += 1) unique = `${id}-${n}`;
    ids.add(unique);
  }
  return ids;
}

function problemWith(target) {
  const [file, anchor] = target.split("#");
  const full = file === "" ? doc : path.resolve(path.dirname(doc), file);
  if (!fs.existsSync(full)) return "missing file";
  if (file !== "" && !fs.realpathSync(full).startsWith(root + path.sep)) {
    return fs.realpathSync(full) === root ? "does not point to a file" : "link escapes repository";
  }
  if (!fs.statSync(full).isFile()) return "does not point to a file";
  if (anchor === undefined) return undefined;
  if (!full.endsWith(".md")) return "anchor on non-markdown file";
  return headingIds(full).has(anchor) ? undefined : "missing heading anchor";
}

// Without inline code, so a link shown as code is not checked.
const targets = [...prose(doc).replace(/`[^`\n]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)]
  .map(([, target]) => target)
  .filter((target) => !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(target));
const problems = targets.flatMap((target) => {
  const problem = problemWith(target);
  return problem === undefined ? [] : [`${problem}: ${target}`];
});
if (targets.length === 0) problems.push("no relative links found");
const name = path.basename(doc);
for (const problem of problems) console.error(`check-threat-model-links: ${name}: ${problem}`);
if (problems.length > 0) process.exit(1);
const anchors = targets.filter((target) => target.includes("#")).length;
console.log(`check-threat-model-links: ${name}: ${targets.length} relative links exist (${anchors} anchors)`);
EOF
}

if [[ $# -eq 0 ]]; then
  status=0
  check_threat_model "$script_root/docs/threat-model.md" "$script_root" || status=$?
  check_markdown_links "$script_root/README.md" "$script_root" || status=$?
  exit "$status"
fi

if [[ $1 == "--markdown" ]]; then
  shift
  root=${2:-$script_root}
  doc=${1:-$root/README.md}
  check_markdown_links "$doc" "$root"
  exit $?
fi

root=${2:-$script_root}
doc=${1:-$root/docs/threat-model.md}
check_threat_model "$doc" "$root"
