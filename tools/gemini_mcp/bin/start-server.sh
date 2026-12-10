#!/usr/bin/env bash
# 启动 gemini_mcp 本地服务。
#
# 服务本身只监听 127.0.0.1，公网入口由 Tailscale Funnel 或 tailnet 内的 Serve 提供，
# 见同目录 funnel.sh 与 README「Tailscale Funnel」一节。
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

if [ ! -x ".venv/bin/python" ]; then
  echo "缺少 .venv，请先执行：" >&2
  echo "  python3 -m venv .venv && .venv/bin/pip install mcp" >&2
  exit 1
fi

SECRET="$(cat .secret 2>/dev/null || true)"
if [ -z "$SECRET" ]; then
  echo ".secret 为空，先生成：" >&2
  echo "  openssl rand -hex 16 > .secret" >&2
  exit 1
fi

TAILNET_HOST="${GEMINI_MCP_TAILNET_HOST:-macbook-air-2.tail92eead.ts.net}"
FUNNEL_PORT="${GEMINI_MCP_FUNNEL_PORT:-10000}"

export GEMINI_MCP_ROOT="${GEMINI_MCP_ROOT:-$(cd "$DIR/../.." && pwd)}"
export GEMINI_MCP_HOST="${GEMINI_MCP_HOST:-127.0.0.1}"
export GEMINI_MCP_PORT="${GEMINI_MCP_PORT:-8766}"
export GEMINI_MCP_PATH="${GEMINI_MCP_PATH:-/mcp-$SECRET}"
export GEMINI_MCP_ALLOWED_HOST="${GEMINI_MCP_ALLOWED_HOST:-$TAILNET_HOST:$FUNNEL_PORT,$TAILNET_HOST}"
export GEMINI_MCP_ENABLE_WRITE="${GEMINI_MCP_ENABLE_WRITE:-0}"
export GEMINI_MCP_AUDIT_LOG="${GEMINI_MCP_AUDIT_LOG:-$DIR/audit.log}"

echo "root:    $GEMINI_MCP_ROOT"
echo "本地:    http://$GEMINI_MCP_HOST:$GEMINI_MCP_PORT$GEMINI_MCP_PATH"
echo "公网:    https://$TAILNET_HOST:$FUNNEL_PORT$GEMINI_MCP_PATH （需先跑 bin/funnel.sh）"
echo "写工具:  GEMINI_MCP_ENABLE_WRITE=$GEMINI_MCP_ENABLE_WRITE"

exec .venv/bin/python server.py
