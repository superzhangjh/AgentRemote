#!/usr/bin/env bash
# 把本地 gemini_mcp 通过 Tailscale Funnel 发布到公网（给云端 Gemini App 用）。
#
# 注意：
# - Funnel 是公网可达，不是 tailnet 内可见；只需要 tailnet 内访问请改用 tailscale serve。
# - 同一端口不能同时用于 serve 和 funnel。本机 443（5174）与 8443（3001）已被 serve
#   占用，所以这里固定用 10000。
# - 首次启用会弹出网页让 tailnet 管理员确认，并在 ACL 里添加 funnel nodeAttr。
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
SECRET="$(cat "$DIR/.secret" 2>/dev/null || true)"

MCP_PORT="${GEMINI_MCP_PORT:-8766}"
FUNNEL_PORT="${GEMINI_MCP_FUNNEL_PORT:-10000}"
TAILNET_HOST="${GEMINI_MCP_TAILNET_HOST:-macbook-air-2.tail92eead.ts.net}"

cat <<EOF
警告：Funnel 会把 127.0.0.1:$MCP_PORT 发布到公网，任何拿到 URL 的人都能调用这个 MCP。
      唯一保护是 URL 里的密钥路径；一旦泄露，改 .secret 并重启服务即可让旧地址失效。
EOF

tailscale funnel --bg --https="$FUNNEL_PORT" "http://127.0.0.1:$MCP_PORT"
tailscale funnel status

echo
if [ -n "$SECRET" ]; then
  echo "公网地址: https://$TAILNET_HOST:$FUNNEL_PORT/mcp-$SECRET"
else
  echo ".secret 为空，无法拼出完整地址；先运行 openssl rand -hex 16 > $DIR/.secret"
fi
