#!/usr/bin/env bash
# Runs the full Nightshift stack locally (Worker on :8081, Control Plane + Web UI on :8080).
set -euo pipefail
cd "$(dirname "$0")/.."

echo "Building Nightshift workspaces..."
npm run build

cleanup() {
  kill "$WORKER_PID" "$CTRL_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

WORKER_PORT="${WORKER_PORT:-8081}" \
NIGHTSHIFT_WORKER_KEY="${NIGHTSHIFT_WORKER_KEY:-dev-worker-secret-change-me}" \
node apps/worker/dist/index.js &
WORKER_PID=$!

sleep 1

PORT="${PORT:-8080}" \
NIGHTSHIFT_WORKER_URL="http://127.0.0.1:${WORKER_PORT:-8081}" \
NIGHTSHIFT_WORKER_KEY="${NIGHTSHIFT_WORKER_KEY:-dev-worker-secret-change-me}" \
node apps/ctrl/dist/index.js &
CTRL_PID=$!

echo ""
echo "Nightshift is running locally:"
echo "  UI & API: http://127.0.0.1:${PORT:-8080}"
echo "  Worker:   http://127.0.0.1:${WORKER_PORT:-8081}"
echo "Press Ctrl+C to stop."
wait
