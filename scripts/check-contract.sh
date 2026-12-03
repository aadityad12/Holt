#!/usr/bin/env bash
# Fails when the vendored act.yml dispatch contract differs from the one on the
# main branch of oss-scout. CONTRACT_URL replaces the source, for tests.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
vendored=$root/server/src/contract/act-dispatch.json
url=https://raw.githubusercontent.com/aadityad12/oss-scout/main/contract/act-dispatch.json
protocols='=https'
if [[ -n ${CONTRACT_URL:-} ]]; then
  url=$CONTRACT_URL
  protocols='=https,file'
fi

downloaded=$(mktemp)
trap 'rm -f "$downloaded"' EXIT

if ! curl -fsSL --proto "$protocols" --proto-redir '=https' --tlsv1.2 --max-time 30 \
  -o "$downloaded" -- "$url"; then
  echo "check-contract: could not download $url" >&2
  exit 1
fi

if ! cmp -s "$vendored" "$downloaded"; then
  echo "check-contract: server/src/contract/act-dispatch.json differs from $url" >&2
  diff -u "$vendored" "$downloaded" >&2 || true
  echo "check-contract: copy the new file over the vendored one and review the change" >&2
  exit 1
fi

echo "check-contract: server/src/contract/act-dispatch.json matches $url"
