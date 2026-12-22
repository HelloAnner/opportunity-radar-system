#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="/Volumes/d/Users/anner/opportunity-radar-system"
cd "$PROJECT_DIR"

export PATH="/Users/anner/.nvm/versions/node/v22.23.1/bin:/Users/anner/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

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

exec /Users/anner/.nvm/versions/node/v22.23.1/bin/node "$PROJECT_DIR/dist/cli.js" serve
