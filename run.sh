#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUN="${BUN:-bun}"
# 0.0.0.0 so the UI is reachable on the Tailscale address. Localhost still works.
HOST="${DESK_HOST:-0.0.0.0}"
export DESK_BACKEND_HOST="$HOST"
export DESK_MIDDLEWARE_HOST="$HOST"
export DESK_FRONTEND_HOST="$HOST"

SESSIONS=(backend middleware frontend)

if ! command -v tmux >/dev/null 2>&1; then
  echo "error: tmux is not installed" >&2
  exit 1
fi

if [[ ! -x "$BUN" ]]; then
  echo "error: bun is not installed" >&2
  exit 1
fi

kill_session() {
  if tmux has-session -t "$1" 2>/dev/null; then
    tmux kill-session -t "$1"
  fi
}

start_session() {
  local name="$1"
  local dir="$2"
  shift 2
  kill_session "$name"
  tmux new-session -d -s "$name" -c "$dir" -- "$@"
  tmux set-option -t "$name" remain-on-exit on
}

wait_port() {
  local name="$1"
  local port="$2"
  local i=0
  while ! bash -c "echo >/dev/tcp/127.0.0.1/${port}" 2>/dev/null && ! bash -c "echo >/dev/tcp/0.0.0.0/${port}" 2>/dev/null; do
    i=$((i + 1))
    if (( i >= 50 )); then
      echo "error: ${name} did not start on 127.0.0.1:${port}" >&2
      echo "----- ${name} pane -----" >&2
      tmux capture-pane -pt "$name" -S -80 >&2 || true
      exit 1
    fi
    sleep 0.1
  done
}

start_session backend "$ROOT" "$ROOT/backend/backend"
start_session middleware "$ROOT" "$ROOT/middleware/middleware"
start_session frontend "$ROOT/frontend" "$BUN" run server.ts

wait_port backend 8787
wait_port middleware 8788
wait_port frontend 8789

cat <<EOF
All services are running in detached tmux sessions.

  backend     ${HOST}:8787
  middleware  ${HOST}:8788
  frontend    ${HOST}:8789

Reattach:
  tmux attach -t backend
  tmux attach -t middleware
  tmux attach -t frontend

Detach from a session:  Ctrl-b  then  d
Stop everything:        tmux kill-session -t backend; tmux kill-session -t middleware; tmux kill-session -t frontend
EOF
