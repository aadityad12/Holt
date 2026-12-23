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

const docPath = path.resolve(process.argv[2]);
const repoRoot = path.resolve(process.argv[3]);
const realRoot = fs.realpathSync(repoRoot);
const docDir = path.dirname(docPath);

function forEachNonFenceLine(text, visitor) {
  const lines = text.split(/\r?\n/);
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence === null) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        fence = { ch: open[1][0], len: open[1].length };
        continue;
      }
      visitor(line, i + 1);
    } else {
      const close = new RegExp(`^\\s{0,3}${fence.ch}{${fence.len},}[ \\t]*$`);
      if (close.test(line)) {
        fence = null;
      }
    }
  }
}

function stripInlineMarkdown(text) {
  let out = text.trim();
  out = out.replace(/<[^>]+>/g, "");
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/`([^`]*)`/g, "$1");
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, "$1");
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/\*([^*]+)\*/g, "$1");
  out = out.replace(/~~([^~]+)~~/g, "$1");
  out = out.replace(/(^|[^\p{L}\p{N}_])__([^_]+)__(?=$|[^\p{L}\p{N}_])/gu, "$1$2");
  out = out.replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?=$|[^\p{L}\p{N}_])/gu, "$1$2");
  return out.trim();
}

function githubSlug(heading) {
  return stripInlineMarkdown(heading)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/ /g, "-");
}

const anchorCache = new Map();
function headingsOf(filePath) {
  let anchors = anchorCache.get(filePath);
  if (anchors) return anchors;
  anchors = new Set();
  const content = fs.readFileSync(filePath, "utf8");
  forEachNonFenceLine(content, (line) => {
    const m = /^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (!m) return;
    const base = githubSlug(m[1]);
    if (!base) return;
    let slug = base;
    if (anchors.has(slug)) {
      let n = 1;
      while (anchors.has(`${base}-${n}`)) n += 1;
      slug = `${base}-${n}`;
    }
    anchors.add(slug);
  });
  anchorCache.set(filePath, anchors);
  return anchors;
}

function skipCodeSpan(line, start) {
  let end = start;
  while (end < line.length && line[end] === "`") end += 1;
  const delim = line.slice(start, end);
  let pos = end;
  while (pos < line.length) {
    const found = line.indexOf(delim, pos);
    if (found === -1) return end;
    const after = found + delim.length;
    if ((found === 0 || line[found - 1] !== "`") && line[after] !== "`") {
      return after;
    }
    pos = found + 1;
  }
  return end;
}

function extractLinks(text) {
  const links = [];
  forEachNonFenceLine(text, (line, lineNum) => {
    const ref = /^\s{0,3}\[[^\]]+\]:\s*(?:<([^>\n]+)>|(\S+))/.exec(line);
    if (ref) {
      links.push({ line: lineNum, target: ref[1] ?? ref[2] });
      return;
    }
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i = skipCodeSpan(line, i);
        continue;
      }
      if (ch === "[") {
        // Parse bracketed label, allowing inline code and nested brackets.
        let j = i + 1;
        let depth = 1;
        while (j < line.length && depth > 0) {
          if (line[j] === "\\") {
            j += 2;
          } else if (line[j] === "`") {
            j = skipCodeSpan(line, j);
          } else if (line[j] === "[") {
            depth += 1;
            j += 1;
          } else if (line[j] === "]") {
            depth -= 1;
            j += 1;
          } else {
            j += 1;
          }
        }
        if (depth === 0 && line[j] === "(") {
          let k = j + 1;
          while (k < line.length && /\s/.test(line[k])) k += 1;
          let target = "";
          let closed = false;
          if (line[k] === "<") {
            const gt = line.indexOf(">", k + 1);
            if (gt !== -1) {
              target = line.slice(k + 1, gt);
              const rp = line.indexOf(")", gt + 1);
              if (rp !== -1) {
                closed = true;
                k = rp + 1;
              }
            }
          } else {
            let pDepth = 0;
            const start = k;
            while (k < line.length) {
              if (line[k] === "\\") {
                k += 2;
                continue;
              }
              if (line[k] === "(") {
                pDepth += 1;
              } else if (line[k] === ")") {
                if (pDepth === 0) {
                  target = line.slice(start, k);
                  closed = true;
                  k += 1;
                  break;
                }
                pDepth -= 1;
              } else if (/\s/.test(line[k]) && pDepth === 0) {
                target = line.slice(start, k);
                const rp = line.indexOf(")", k);
                if (rp !== -1) {
                  closed = true;
                  k = rp + 1;
                }
                break;
              }
              k += 1;
            }
          }
          if (closed) {
            links.push({ line: lineNum, target });
            i = k;
            continue;
          }
        }
      }
      i += 1;
    }
  });
  return links;
}

const content = fs.readFileSync(docPath, "utf8");
const links = extractLinks(content);

let problems = 0;
let checked = 0;
let anchorsChecked = 0;
function problem(msg) {
  process.stderr.write(`check-threat-model-links: ${msg}\n`);
  problems += 1;
}

function insideRoot(targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

for (const { line, target } of links) {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("//")) {
    continue;
  }
  checked += 1;
  if (target === "") {
    problem(`${path.basename(docPath)}:${line}: empty link target`);
    continue;
  }
  const hashIdx = target.indexOf("#");
  const rawPath = hashIdx === -1 ? target : target.slice(0, hashIdx);
  const rawAnchor = hashIdx === -1 ? undefined : target.slice(hashIdx + 1);

  let decodedPath;
  let decodedAnchor;
  try {
    decodedPath = decodeURIComponent(rawPath);
    decodedAnchor = rawAnchor === undefined ? undefined : decodeURIComponent(rawAnchor);
  } catch {
    problem(`${path.basename(docPath)}:${line}: invalid percent-encoding in link: ${target}`);
    continue;
  }

  let resolved;
  if (decodedPath === "") {
    resolved = docPath;
  } else {
    if (decodedPath.startsWith("/")) {
      problem(`${path.basename(docPath)}:${line}: link must be relative: ${target}`);
      continue;
    }
    resolved = path.resolve(docDir, decodedPath);
  }

  if (!fs.existsSync(resolved)) {
    problem(`${path.basename(docPath)}:${line}: missing file: ${target}`);
    continue;
  }
  const realTarget = fs.realpathSync(resolved);
  if (decodedPath !== "" && !insideRoot(realTarget)) {
    problem(`${path.basename(docPath)}:${line}: link escapes repository: ${target}`);
    continue;
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    problem(`${path.basename(docPath)}:${line}: link does not point to a file: ${target}`);
    continue;
  }

  if (decodedAnchor !== undefined) {
    anchorsChecked += 1;
    if (decodedAnchor === "") {
      problem(`${path.basename(docPath)}:${line}: empty heading anchor: ${target}`);
      continue;
    }
    if (!/\.(md|markdown)$/i.test(realTarget)) {
      problem(`${path.basename(docPath)}:${line}: anchor on non-markdown file: ${target}`);
      continue;
    }
    const headings = headingsOf(realTarget);
    if (!headings.has(decodedAnchor)) {
      problem(`${path.basename(docPath)}:${line}: missing heading anchor: ${target}`);
    }
  }
}

if (checked === 0) {
  problem(`${path.basename(docPath)}: no relative links found`);
}

if (problems > 0) {
  process.exit(1);
}
process.stdout.write(
  `check-threat-model-links: ${path.basename(docPath)}: ${checked} relative links exist (${anchorsChecked} anchors)\n`,
);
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
