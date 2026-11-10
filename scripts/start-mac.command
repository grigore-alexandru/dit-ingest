#!/bin/bash
# DIT Ingest — macOS launcher (double-click in Finder, or run from Terminal).
# Installs dependencies if needed, builds when the checkout changed, starts the engine and opens the UI.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

fail() {
  echo ""
  echo "ERROR: $1"
  echo "Press Enter to close."
  read -r _ || true
  exit 1
}

if ! command -v node >/dev/null 2>&1; then
  fail "Node.js 24 or newer is required (https://nodejs.org or: brew install node)."
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  fail "Node.js 24 or newer is required (found $(node -v))."
fi

PNPM="pnpm"
if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    PNPM="corepack pnpm"
  else
    fail "pnpm is required (npm install -g pnpm, or enable corepack)."
  fi
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies…"
  $PNPM install --frozen-lockfile || fail "dependency install failed"
fi

STAMP="$ROOT/.build-stamp"
HEAD="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
if [ ! -f packages/server/dist/main.js ] || [ ! -f packages/web/dist/index.html ] || [ ! -f packages/cli/dist/index.js ] \
  || [ "$(cat "$STAMP" 2>/dev/null || true)" != "$HEAD" ]; then
  echo "Building DIT Ingest…"
  $PNPM build || fail "build failed"
  echo "$HEAD" > "$STAMP"
fi

echo "Starting the engine…"
node packages/cli/dist/index.js server start --pretty || fail "the engine did not start (see the logs in ~/Library/Application Support/DIT Ingest/logs)"
node packages/cli/dist/index.js open --pretty
echo ""
echo "DIT Ingest is running at http://127.0.0.1:47811 — you can close this window."
echo "Stop it with: node \"$ROOT/packages/cli/dist/index.js\" server stop"
