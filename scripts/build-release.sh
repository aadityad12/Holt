#!/usr/bin/env bash
# Builds holt-<version>-linux-x64.tar.gz and its .sha256 into release/.
# Usage: scripts/build-release.sh [version]
#
# The version is the one in server/package.json. A version given here may add a
# suffix to it (0.1.0-rc1). Run it on Ubuntu 24.04, x86-64, with the Node.js of
# .nvmrc: node-pty is compiled here, and a newer Ubuntu makes a file that 24.04
# cannot load. The script refuses to pack such a file.
set -euo pipefail

# The C libraries of Ubuntu 24.04, the oldest system Holt runs on.
MAX_GLIBC=2.39
MAX_GLIBCXX=3.4.33

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

die() {
  echo "build-release: $*" >&2
  exit 1
}

# check_symbols FILE: fails when FILE needs a newer C library than Ubuntu 24.04 has.
check_symbols() {
  local file=$1 kind limit newest
  for kind in GLIBC GLIBCXX; do
    limit=$MAX_GLIBC
    [[ $kind == GLIBC ]] || limit=$MAX_GLIBCXX
    newest=$(objdump -T "$file" | grep -oE "\b${kind}_[0-9.]+" | cut -d_ -f2 | sort -Vu | tail -n1) || true
    [[ -z $newest || $(printf '%s\n' "$newest" "$limit" | sort -V | tail -n1) == "$limit" ]] ||
      die "$(basename "$file") needs ${kind}_$newest, and Ubuntu 24.04 has $limit: build on Ubuntu 24.04"
  done
}

package_version=$(node -p 'require("./server/package.json").version')
version=${1:-$package_version}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "not a version: $version"
[[ ${version%%-*} == "$package_version" ]] ||
  die "version $version does not match $package_version in server/package.json"
[[ $(uname -sm) == "Linux x86_64" ]] || die "needs Linux on x86-64"
[[ $(node -p 'process.versions.node.split(".")[0]') == "$(<.nvmrc)" ]] ||
  die "needs Node.js $(<.nvmrc), found $(node --version)"

name=holt-$version-linux-x64
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage=$work/$name

rm -rf server/dist shared/dist web/dist
pnpm install --frozen-lockfile
pnpm -r build

mkdir -p "$stage"/{server,shared,web}
cp -r package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc LICENSE README.md CHANGELOG.md CONTRIBUTING.md \
  agent-runner arena deploy docs prices "$stage/"
cp -r server/{package.json,config.example.toml,migrations,dist} "$stage/server/"
cp -r shared/{package.json,dist} "$stage/shared/"
cp -r web/{package.json,dist} "$stage/web/"
rm -rf "$stage/deploy/tests" "$stage/agent-runner/node_modules"
find "$stage/deploy" -name __pycache__ -prune -exec rm -rf {} +
# What deploy/install.sh and upgrade.sh read, and what the server reports.
printf '%s\n' "$version" >"$stage/RELEASE"
node -e '
  const fs = require("node:fs");
  const [path, version] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync(path, "utf8"));
  fs.writeFileSync(path, JSON.stringify({ ...pkg, version }, null, 2) + "\n");' \
  "$stage/server/package.json" "$version"

# Only what the server needs at run time. The side effects cache is off because it
# would reuse a node-pty that another system compiled.
(
  cd "$stage"
  pnpm install --prod --frozen-lockfile --filter '@holt/server...' --config.side-effects-cache=false
  # What pnpm notes about the building machine, and what is for other systems.
  rm -rf node_modules/.modules.yaml node_modules/.pnpm-workspace-state*.json
  find node_modules/.pnpm -type d -path '*/node-pty/prebuilds' -prune -exec rm -rf {} +
  find node_modules/.pnpm -type f -path '*/better-sqlite3/prebuilds/*' ! -name 'linux-x64.node' -delete
)

while IFS= read -r file; do check_symbols "$file"; done < <(find "$stage/node_modules" \( -name '*.node' -o -name '*.so' -o -name '*.so.*' \))
(
  cd "$stage/server"
  node --input-type=module -e '
    const pty = (await import("node-pty")).default;
    const { default: Database } = await import("better-sqlite3");
    new Database(":memory:").close();
    const code = await new Promise((done) => pty.spawn("/bin/true", [], {}).onExit((e) => done(e.exitCode)));
    if (code !== 0) throw new Error("node-pty could not run a program");
    const { backendAvailable } = await import("transcribe-cpp");
    if (!backendAvailable("cpu")) throw new Error("the speech library cannot use the processor");'
) || die "the packed native modules do not load"

mkdir -p release
# Nobody else may be able to change the app after it is unpacked, whatever the umask was here.
chmod -R u=rwX,go=rX "$stage"
tar -C "$work" --sort=name --owner=0 --group=0 --numeric-owner -czf "release/$name.tar.gz" "$name"
(cd release && sha256sum "$name.tar.gz" >"$name.tar.gz.sha256")
echo "build-release: release/$name.tar.gz ($(du -h "release/$name.tar.gz" | cut -f1))"
