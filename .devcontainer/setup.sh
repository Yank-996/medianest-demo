#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p data cache

if [ ! -f data/config.json ]; then
  node .devcontainer/make-demo-config.js > data/config.json
  echo "Created data/config.json for the synthetic demo library."
else
  echo "Keeping existing data/config.json."
fi

# Git does not preserve mtimes. Restore the dates encoded in the folder names so
# the family timeline shows 2025 instead of the checkout date.
if [ -d demo/media/Family ]; then
  for dir in demo/media/Family/*/; do
    day="$(basename "$dir" | cut -d' ' -f1)"
    case "$day" in
      2025-*|2026-*) find "$dir" -type f -exec touch -d "$day 12:00:00" {} + ;;
    esac
  done
fi