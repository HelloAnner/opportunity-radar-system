#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_DIR"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"

# Prefer explicit NODE_BIN, then current PATH node, then latest nvm node
if [ -n "${NODE_BIN:-}" ] && [ -x "$NODE_BIN" ]; then
  RESOLVED_NODE="$NODE_BIN"
elif command -v node >/dev/null 2>&1; then
  RESOLVED_NODE="$(command -v node)"
else
  RESOLVED_NODE="$(ls -1d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | tail -n 1 || true)"
fi

if [ -z "${RESOLVED_NODE:-}" ] || [ ! -x "$RESOLVED_NODE" ]; then
  echo "Error: node binary not found. Set NODE_BIN or add node to PATH." >&2
  exit 1
fi

export PATH="$(dirname "$RESOLVED_NODE"):$PATH"

# Load optional .env if present (LLM keys, Telegram token, Search keys, PORT/HOST overrides)
if [ -f "$PROJECT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_DIR/.env"
  set +a
fi

export HOST="${HOST:-0.0.0.0}"
export PORT="${PORT:-4318}"
export RADAR_ROOT_DIR="$PROJECT_DIR"
export RADAR_DATA_DIR="${RADAR_DATA_DIR:-$PROJECT_DIR/data}"

mkdir -p "$RADAR_DATA_DIR/logs"

exec "$RESOLVED_NODE" "$PROJECT_DIR/dist/cli.js" serve
