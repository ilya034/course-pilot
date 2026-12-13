#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Ошибка: установите Node.js 20 или новее." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Ошибка: требуется Node.js 20 или новее (сейчас $(node -v))." >&2
  exit 1
fi

if [ "${1:-}" != "" ]; then
  export COURSE_PILOT_EXTENSION_ID="$1"
fi

if [ -n "${COURSE_PILOT_EXTENSION_ID:-}" ] || [ -f "$SCRIPT_DIR/data/config.json" ]; then
  exec node "$SCRIPT_DIR/server.mjs"
else
  exec node "$SCRIPT_DIR/setup.mjs"
fi
