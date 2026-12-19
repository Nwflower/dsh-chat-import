#!/bin/bash
set -euo pipefail
root="${CHAT_IMPORT_ROOT:-$HOME/.local/share/dsh-chat-import}"
if [ "$#" -gt 0 ]; then
  package="$1"
else
  checkout="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
  staging="$(mktemp -d)"
  trap 'rm -rf "$staging"' EXIT
  packed="$(cd "$checkout" && npm pack --ignore-scripts --silent --pack-destination "$staging")"
  package="$staging/$packed"
fi
mkdir -p "$root"
npm install --prefix "$root" --legacy-peer-deps --no-audit --no-fund "$package"
"$root/node_modules/.bin/dsh-chat-import" install --target agy
