#!/usr/bin/env bash
# Installs the LaTeX compiler on a throwaway Ubuntu machine, for the tests that need a real
# one (LatexServiceTest in test_latex.py): the user holt and step_latex of provision.sh, twice,
# to see that the second run changes nothing. Run as root. Never on a machine you keep.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
[[ $EUID -eq 0 ]] || {
  echo "install-latex: run as root" >&2
  exit 1
}
steps=$(mktemp)
# Everything before the main part of provision.sh only defines things.
sed '/^# --- main -/,$d' "$here/provision.sh" >"$steps"
# shellcheck disable=SC1090
. "$steps"
rm -f "$steps"
# Used by step_latex.
# shellcheck disable=SC2034
FILES_DIR=$here/files
# shellcheck disable=SC2034
SYSTEMD_FILES_DIR=$here/systemd

id holt >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin holt
step latex step_latex
second=$(step latex step_latex)
echo "$second"
[[ $second == *unchanged ]] || {
  echo "install-latex: the second run changed something" >&2
  exit 1
}
