#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="/Volumes/d/Users/anner/opportunity-radar-system"
LOG_DIR="$PROJECT_DIR/data/logs"
PID_FILE="$LOG_DIR/server.pid"
LOG_FILE="$LOG_DIR/server.log"
NODE_BIN="/Users/anner/.nvm/versions/node/v22.23.1/bin/node"

mkdir -p "$LOG_DIR"

is_running() {
  if [ -f "$PID_FILE" ]; then
    local pid
    pid=$(cat "$PID_FILE" 2>/dev/null || true)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

start_svc() {
  if is_running; then
    echo "Opportunity Radar is already running (PID $(cat "$PID_FILE"))."
    return 0
  fi

  cd "$PROJECT_DIR"
  export PATH="/Users/anner/.nvm/versions/node/v22.23.1/bin:/Users/anner/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  export HOST="${HOST:-0.0.0.0}"
  export PORT="${PORT:-4318}"
  export RADAR_ROOT_DIR="$PROJECT_DIR"
  export RADAR_DATA_DIR="${RADAR_DATA_DIR:-$PROJECT_DIR/data}"

  nohup "$NODE_BIN" "$PROJECT_DIR/dist/cli.js" serve </dev/null >>"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  disown "$pid" 2>/dev/null || true
  sleep 1
  if kill -0 "$pid" 2>/dev/null; then
    echo "Started Opportunity Radar (PID $pid) on http://$HOST:$PORT"
  else
    echo "Failed to start Opportunity Radar. Check $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
}

stop_svc() {
  if is_running; then
    local pid
    pid=$(cat "$PID_FILE")
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    rm -f "$PID_FILE"
    echo "Stopped Opportunity Radar (PID $pid)."
  else
    rm -f "$PID_FILE"
    echo "Opportunity Radar is not running."
  fi
}

status_svc() {
  if is_running; then
    local pid
    pid=$(cat "$PID_FILE")
    echo "RUNNING (PID $pid)"
    ps -o pid,rss,etime,command -p "$pid" || true
  else
    echo "STOPPED"
    exit 1
  fi
}

case "${1:-status}" in
  start) start_svc ;;
  stop) stop_svc ;;
  restart) stop_svc; start_svc ;;
  status) status_svc ;;
  logs) tail -n 50 "$LOG_FILE" ;;
  *) echo "Usage: $0 {start|stop|restart|status|logs}"; exit 1 ;;
esac
