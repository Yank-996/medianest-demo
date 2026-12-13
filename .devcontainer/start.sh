#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p data cache

if [ ! -f data/config.json ]; then
  node .devcontainer/make-demo-config.js > data/config.json
fi

# Restart cleanly if a previous demo process is still around.
pkill -f "node server/src/main.js" 2>/dev/null || true

nohup node server/src/main.js --port 8099 --host 0.0.0.0 --data data > /tmp/medianest.log 2>&1 &

for _ in $(seq 1 45); do
  if curl -fsS "http://127.0.0.1:8099/api/health" >/dev/null 2>&1; then
    echo "MediaNest demo is running on http://127.0.0.1:8099"
    exit 0
  fi
  sleep 1
done

echo "MediaNest demo failed to start. Last log lines:"
tail -n 80 /tmp/medianest.log || true
exit 1