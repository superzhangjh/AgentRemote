# Gemini local MCP

A local MCP server that lets the **Gemini web/mobile app** (Gemini subscription
quota) read and modify a project on this Mac. The model runs in Gemini's cloud;
this server only exposes project tools over Streamable HTTP. It does not call
`agy`, the Gemini API, or any API key.

## Current mode

- Root: `/Users/zhangjianhong/project/AgentRemote`
- Read tools: `ping`, `list_dir`, `read_file`, `search_text`, `git_status`, `git_diff`
- Write tools: `write_file`, `edit_file` (enabled)
- Shell: **not enabled**
- Transport: MCP Streamable HTTP on `127.0.0.1:8766`
- Public URL: Tailscale Funnel, stable as long as the tailnet hostname stays the same
  (`https://macbook-air-2.tail92eead.ts.net:10000/mcp-<.secret>`)
- 旧方案 Cloudflare Quick Tunnel 仅作为兜底保留，见文末

## Tools

### Read

- `ping` — health check
- `list_dir(path, max_entries)` — list a directory
- `read_file(path, max_chars, start_line, end_line)` — read a text file
- `search_text(query, path, max_results, case_sensitive)` — ripgrep/Python search
- `git_status(cwd)` — `git status --short --branch`
- `git_diff(cwd, staged, max_chars)` — `git diff`

### Write

- `write_file(path, content, create_dirs)` — write UTF-8 text (overwrites)
- `edit_file(path, old_text, new_text, count)` — exact text replacement

`edit_file` requires `old_text` to occur exactly `count` times (default 1). This
prevents accidental broad replacements.

## Example Gemini prompts

Read and explain:

```text
读取 tools/gemini_mcp/README.md，解释这个 MCP 提供哪些工具
```

Create a file:

```text
在 docs/ 下新建 mcp-notes.md，写入今天验证 MCP 的步骤
```

Precise edit:

```text
先读取 README.md，找到 “## 当前模式” 这一段，
把 “Shell: **not enabled**” 改成 “Shell: whitelist only”
```

Review changes:

```text
运行 git_status 和 git_diff，告诉我改了哪些文件
```

## Backups and audit

- Every overwrite/edit backs up the previous file to:
  `~/.gemini_mcp/backups/`
- Audit log:
  `tools/gemini_mcp/audit.log`
- Restore a file:

```bash
ls ~/.gemini_mcp/backups/
cp ~/.gemini_mcp/backups/<name>.<timestamp>.bak <original-path>
```

Or discard changes with Git:

```bash
git checkout -- <path>
```

## Refresh the Gemini tool list

After restarting the server, Gemini may cache the old tool list. Either:

1. start a new chat, or
2. Settings → Connected Apps → open the custom app → toggle it off/on.

## Run / stop

Start (默认只读；写工具用 `GEMINI_MCP_ENABLE_WRITE=1` 打开):

```bash
cd tools/gemini_mcp
GEMINI_MCP_ENABLE_WRITE=1 ./bin/start-server.sh
```

脚本会自动带上 root、端口、`/mcp-<.secret>` 路径，以及 Tailscale Funnel 主机名
（`macbook-air-2.tail92eead.ts.net:10000` 与裸主机名）作为允许的 Host。
需要换主机名时设 `GEMINI_MCP_TAILNET_HOST`，换端口设 `GEMINI_MCP_FUNNEL_PORT`。

Stop:

```bash
cd tools/gemini_mcp
./bin/stop-server.sh
```

## Tailscale Funnel（公网入口，替代 Cloudflare Quick Tunnel）

Gemini 网页/App 的模型跑在 Google 云端，**不在你的 tailnet 里**，所以它连不上
`tailscale serve`（仅 tailnet 内可见）。要把本机 MCP 给云端 Gemini 用，必须用
`tailscale funnel`，它给出稳定的公网 HTTPS 地址、证书由本机 Tailscale 终止：

```bash
cd tools/gemini_mcp
./bin/funnel.sh
# 等价于：
# tailscale funnel --bg --https=10000 http://127.0.0.1:8766
```

拿到地址后填进 Gemini 的自定义 App：

```text
https://macbook-air-2.tail92eead.ts.net:10000/mcp-<.secret>
```

要点：

- Funnel 只允许 `443`、`8443`、`10000` 三个端口。本机的 443（5174）和 8443（3001）
  已被 `tailscale serve` 占用，所以这里用 10000；**同一端口不能同时 serve 和 funnel**。
- 首次启用会弹出网页让 tailnet 管理员确认，并自动在 ACL 里加 `funnel` nodeAttr；
  Funnel 目前是 beta，所有 plan（含免费 Personal）都可用。
- 流量经 Tailscale 的 Funnel relay 转发，不经 Google、也不经 Cloudflare，TLS 在本机终止。
- 只想让 tailnet 内的客户端（本机 Gemini CLI / Antigravity）用时，改用 Serve 更安全：

  ```bash
  tailscale serve --bg --https=8445 http://127.0.0.1:8766
  # 地址：https://macbook-air-2.tail92eead.ts.net:8445/mcp-<.secret>
  ```

- 关闭公网入口：`tailscale funnel --https=10000 off`（`tailscale funnel status` 可查当前配置）。

### 兜底：Cloudflare Quick Tunnel

Funnel 不可用时仍可回退到临时隧道（URL 会随 cloudflared 重启变化，
且需要把该主机名加进 `GEMINI_MCP_ALLOWED_HOST`）：

```bash
./bin/cloudflared tunnel --url http://127.0.0.1:8766 --no-autoupdate
```

## Security notes

- Funnel 是**公网可达**，不是 tailnet 内可见。URL 里的随机 secret 路径就是唯一凭据，
  按密码对待；泄露后改 `.secret` 并重启服务，旧地址立即失效。
- Allowed root is limited to the project; paths outside it are rejected.
- Write tools 默认关闭，只读场景不要打开 `GEMINI_MCP_ENABLE_WRITE`；打开时先看 diff、用备份。
- 这个 MCP 还挂了 StockStock 回测工具，公网暴露期间不要在别的机器上同时开不限来源的调试入口。
- Do not enable arbitrary shell without a command allowlist.
- The Mac screen may stay locked; the server runs as a background process.
