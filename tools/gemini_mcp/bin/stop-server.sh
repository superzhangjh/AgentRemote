#!/usr/bin/env bash
# 停止 gemini_mcp 本地服务（按监听端口定位进程，不用模糊 pkill）。
set -euo pipefail

PORT="${GEMINI_MCP_PORT:-8766}"
PIDS="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)"

if [ -z "$PIDS" ]; then
  echo "端口 $PORT 没有监听进程，服务未在运行。"
  exit 0
fi

# shellcheck disable=SC2086
kill $PIDS
echo "已停止端口 $PORT 上的进程：$PIDS"
