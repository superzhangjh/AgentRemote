# Agent 遥控台

This project provides an Android Flutter shell for the CloudCLI web interface and a macOS desktop console. The Android app is named **Agent Cli**, the web interface keeps the name **Agent 遥控台**, and the macOS desktop console is named **Agent 控制台** to tell them apart. The Android app keeps a list of local and Tailscale addresses, scans the Mac QR code, displays CloudCLI in a WebView, and receives CloudCLI events through an Android foreground service. The old Agent Remote Gateway and custom Flutter conversation UI have been removed.

CloudCLI source is in [`cloudcli`](cloudcli), based on upstream `v1.37.3`. This checkout adds an Agent filter to both Projects and Conversations and defaults the interface to Simplified Chinese. CloudCLI is licensed under AGPL-3.0-or-later. If you offer a modified instance over a network, make its corresponding source available to its users as the license requires.

## Start the Mac server

Node.js 22 or 24 is recommended. From this directory:

```sh
~/fvm/versions/3.47.5/bin/flutter run -d macos
```

Choose the `cloudcli` project directory, select a local or Tailscale IPv4 address, and click **启动后台服务**. If dependencies are missing, the console runs `npm ci`, then runs `npm run build`, installs a per-user LaunchAgent, and shows a QR code. It reuses an existing npm installation; after changing `package-lock.json`, run `npm ci` once to update dependencies. At login, the LaunchAgent starts the most recently built server; after changing CloudCLI source, click **重新构建并重启** in the console to rebuild and restart the running service, or stop and start it again. The service uses `caffeinate -i`, so macOS can turn off the display while CloudCLI remains reachable. Closing a MacBook lid normally puts it to sleep and disconnects the service. Use **停止并取消开机启动** to stop the service and remove its LaunchAgent. Closing the console window hides it without quitting the app: click the Dock icon to bring the same window back, and use ⌘Q to quit. Logs are in `~/Library/Logs/AgentRemote/`.

The **CloudCLI 后台服务** handles communication with the phone. The separate **OpenCode SDK 服务** card starts an optional `opencode serve` process using the default OpenCode data directory and account; it is not a third desktop account. Each OpenCode desktop app has its own background service and uses the account in that app's data directory. New phone chats use an open desktop app when one is available, and show an account picker when multiple desktop apps are open. With no desktop app open, they use the console-managed CLI service if available. Existing chats stay on their original server. Attachments are uploaded to `~/.cloudcli/assets` first. If the selected CLI, OpenCode desktop service, or model cannot accept native image bytes, CloudCLI appends the stored computer paths to the prompt so the agent reads them with its own file tools instead of rejecting the message; new provider integrations declare this through the `imageDelivery` and `fileDelivery` capabilities. **启动 OpenCode 服务** installs a per-user LaunchAgent and writes `~/.agent-remote/opencode-server.json`; **停止 OpenCode 服务** removes both. Logs are in `~/Library/Logs/AgentRemote/opencode.log` and `opencode-error.log`.

CloudCLI mirrors OpenCode turns started by any local OpenCode server it can discover: the console-managed `opencode serve`, each desktop app's v2 background service (read from its `service.json`), and any `opencode serve` visible in the process table. The phone shows **等待审批** / **等待回答**, and those approvals are answerable from the phone through the server that raised them. A Codex turn started by the Codex desktop app or CLI is different. It is listed as **外部运行中** so the sidebar and phone do not look stuck, but its approvals cannot be answered remotely: the Codex process that started the turn owns the app-server connection that receives them, and a second `codex app-server` cannot take over an in-flight turn. Answer those approvals in the app that started the turn. Approvals for turns CloudCLI itself starts do reach the phone.

The **服务守护进程** card installs a third per-user LaunchAgent that wakes every 60 seconds and at login, probes both managed services, and restarts any of them whose LaunchAgent is still installed but no longer answers. **开启守护进程** installs it and **关闭守护进程** removes it; it only touches services you started from this console. Its log is `~/Library/Logs/AgentRemote/watchdog.log`.

CloudCLI persists the turns that are mid-flight in its database. When the service restarts — at login, after a crash, or through **重新构建并重启** — it re-runs those interrupted turns automatically, and queued or scheduled messages missed while it was down are sent on the first poll. A resumed turn replays its original request, so it may repeat a few steps it had already completed; if the same turn keeps interrupting the service it is retried only a few times before being dropped, so a broken turn cannot put CloudCLI into a restart loop.

On the first visit to CloudCLI, create an account. CloudCLI connects to installed coding agents directly; there is no separate Gateway to configure.

## Gemini CLI

CloudCLI also drives the official Gemini CLI (`@google/gemini-cli`). Install it with `npm install -g @google/gemini-cli`, then either run `gemini` once and choose **Login with Google**, or save a `GEMINI_API_KEY` under **设置 → Agents → Gemini** (the server injects it into the CLI process). Gemini runs headless with `--output-format stream-json`, so its chat sessions appear in the sidebar and in the 协作办公室 exactly like the other agents. Because headless Gemini cannot answer confirmation prompts, the composer defaults it to **acceptEdits**; choose **bypassPermissions** for unattended work or **plan** for read-only runs. Session logs are indexed from `~/.gemini/tmp/<project>/chats`.

## Google Antigravity

CloudCLI can also drive Google's **Antigravity** desktop agent. Unlike the CLI agents, Antigravity keeps its agent session inside the running app: CloudCLI talks to Antigravity's local Agent API (`~/.gemini/antigravity/bin/agentapi`) and its language server, so the app must be open and signed in. If it is not running, the first send tries to launch it. The workspace must already exist as a project in Antigravity; if it does not, open that folder in Antigravity once. Sessions and history come from `~/.gemini/antigravity/conversation_summaries.db` and the language server, so reopening a chat also requires the app to be running. Antigravity applies its own permission preset (Turbo by default); CloudCLI cannot answer Antigravity's internal approval prompts, so configure the preset in Antigravity if a turn should not run tools automatically. Model choices are Antigravity's tiers: **flash**, **pro** and **flash_lite**.

## Kiro CLI

CloudCLI also drives the **Kiro CLI** (`kiro-cli`, formerly the Amazon Q Developer CLI; the `q` command on this machine is a symlink to it). Run `kiro-cli login`, or save a `KIRO_API_KEY` under **设置 → Agents → Kiro**. Runs use the CLI's ACP stream mode (`kiro-cli chat --no-interactive --output-format stream-json`), so Kiro sessions appear in the sidebar and in the 协作办公室 like the other agents. Because headless Kiro cannot answer confirmation prompts, the composer defaults it to **acceptEdits** (file reads and edits trusted, shell still untrusted); choose **bypassPermissions** for fully unattended work or **plan** to trust no tools. Model choices come from `kiro-cli chat --list-models`, with a small fallback catalog when the CLI is logged out. Session metadata and history are read from `~/.kiro/sessions`: the CLI engine's `<session>.jsonl` transcript, and the v3/KAS `<workspace-hash>/sess_<id>/messages.jsonl` store. Kiro's older SQLite conversation tables and JSON sessions are kept as fallbacks. Sessions Amazon Quick runs inside its own sandbox (`~/.quickwork/...`) are skipped so they do not appear as CloudCLI projects.

## Build the Mac release

Run `flutter build macos --release` and `macos/make_release_dmg.sh` from the project root. The Release app contains only the console; it does not bundle CloudCLI. Select a local CloudCLI source directory in the console. Node.js 22 or 24 and npm are required; the console installs missing dependencies with `npm ci` and builds CloudCLI before starting the service. The DMG includes an Applications shortcut for drag-and-drop installation.

Before using the phone away from the Mac, install the console app in a permanent location and click **检查并准备远程权限**. It starts the service if needed, probes the selected local-network address, and links to Full Disk Access, Local Network, and Firewall settings. The **完全磁盘访问** card lists the console app, the background Node executable, and each installed coding agent (Claude, Codex, OpenCode, Cursor, Gemini); add the programs you use in System Settings → Privacy & Security → Full Disk Access, enable them, then stop and restart the background service. Connect once from the phone while at the Mac so any incoming-network prompt can be handled. If macOS names a separate agent executable in a file-access prompt, grant that executable access as well. macOS requires approval on the Mac; the phone cannot dismiss its permission dialogs remotely. Grant access only to programs and project folders you trust.

## Android app

Build with Flutter 3.47.5. Only build the **release** variant, and only for **ARM64** (`android-arm64`); do not produce debug builds or other ABIs:

```sh
~/fvm/versions/3.47.5/bin/flutter build apk --release --target-platform android-arm64
```

Install `build/app/outputs/flutter-apk/app-release.apk`. Scan the Mac QR code or manually enter a full URL. The app hides the top bar for a full-screen view; shake the phone to open the control panel, where you can switch between local Wi-Fi and Tailscale addresses, scan a QR code, add an address manually, open notification settings, or **重新构建并重启 CloudCLI**. That last action asks the Mac server to run `npm run build` and restart the console-installed background service, so source changes can be applied while away from the Mac; if the service is not managed by the console it only builds and asks you to restart manually. This requires a server built with the matching endpoint, so rebuild once from the Mac console after updating. A Tailscale IPv4 URL can use `http://100.x.y.z:3001`; a Tailscale HTTPS hostname also works when you configure an HTTPS proxy such as Tailscale Serve.

After logging in, open the control panel (shake the phone) and open **后台与通知** to enable **后台通知与常驻连接**. Android will ask for notification permission. The app then shows a persistent notification and maintains CloudCLI's notification connection even when the screen is off. Open **电池优化** in the same settings and set the app to unrestricted for the best background reliability. Notifications follow the currently selected server address.

CloudCLI's user settings include a language selector. This build starts in Simplified Chinese when no language preference has been saved; existing preferences can be changed there.

The self-hosted HTTP port should be used only on a trusted local network or private Tailscale network. Do not publish port 3001 directly to the internet.

## 协作办公室

从侧边栏进入 **协作办公室**（`/office`）。办公室是一条扁平的群聊消息流：对话列表列出所有任务对话，按项目过滤可聚焦某个仓库。打开一个任务对话后，直接发一条普通消息即可开工——系统会自动选择编排 Agent、按目标规划员工角色并分派工作单，无需手动配置角色；员工分配与交接对用户透明，Agent 之间通过交接手记续跑同一工作。

- 新建对话可选择项目与目标，或在任意空对话里等待复用;旧 Agent 对话从独立入口打开，原有远程操作继续可用。
- 交付、验收、审批等过程信息以气泡卡片嵌入群聊消息流；可验收、整合、重试或查看员工工作台详情。
- 员工工作台可设置**职能优先级**：按设计、开发、排障、验证、审查、文档、调研、运维排序，Boss 拆单与派工时优先匹配靠前的职能；它与 Agent 回退优先级相互独立。
- **员工工作志**抽屉自动按标签沉淀每组的交付记录，作为可持续检索、可引用回输入框复用的技术手册；记录同时镜像到本机 Obsidian 库（默认 `~/.cloudcli/obsidian-vault`，可在工作志里改路径），并可连接 [ai-memory](https://github.com/akitaonrails/ai-memory)（环境变量 `AI_MEMORY_SERVER_URL` / `AI_MEMORY_AUTH_TOKEN`，不可用时自动降级且不阻塞调度）。
- 员工在独立 Git worktree 中执行。可停止、重试、返工、查看差异和处理审批；中断任务不会自动重复执行文件修改。
- 图片通过登录后的本地资源接口加载，支持手机与 Mac 预览；归档任务及员工工作目录的图片仍可查看。
- 聊天内容里出现的本机图片路径会直接显示为可点开预览的图片，包括绝对路径、`~/` 路径、`file://` 链接、行内代码中的路径，以及桌面 Agent 会话里记录的本地附件路径。默认允许桌面、下载、图片、文档、影片、系统临时目录和常见 Agent 数据目录；如需追加目录，可设置环境变量 `CLOUDCLI_IMAGE_ROOTS`（多个目录用系统路径分隔符连接）后重启服务。

任务状态每 3 秒刷新，并复用执行会话的实时通道。费用面板展示员工执行用量，不代表含 Boss 的完整费用；并发员工及交接摘要会产生实际模型用量。运行仍使用已配置的 Agent 运行时与额度。

更新后需重新构建并重启 CloudCLI 后端才能使用新接口；无需为本次网页功能重装 Android APK。

### Current deployment

As of 2026-10-26, AgentRemote uses a single deployment on port **3001**, including the collaboration office at `/office`. Port 3002 and its preview startup service are retired. Use port 3001 for phone connections and future deployments.
