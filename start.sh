#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
NODE_BIN="./runtime/bin/node"
if [ ! -x "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN=node
  else
    echo "[错误] 未找到 node，请把对应平台的 node 放到 runtime/bin/node，或安装 Node.js 22+"
    exit 1
  fi
fi
echo "影栖 MediaNest 启动中…"
exec "$NODE_BIN" server/src/main.js "$@"
