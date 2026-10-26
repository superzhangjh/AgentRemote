# MotionSites 测试版 UI 改造

选用 MotionSites 的免费 [Taskly](https://motionsites.ai/?prompt=taskly-hero) 与 [Task Engine](https://motionsites.ai/?prompt=task-engine) 提示词。选型及适配见 [DESIGN.md](DESIGN.md)。已生成可复用的 motionsites-agentremote-ui skill，保存在本机 Codex skills 与 cloudcli/.agents/skills，并在 cloudcli/AGENTS.md 接入。

## 实现与范围

- motionsites_ui worker：网页主题、共享控件、登录、侧边栏、旧聊天/审批/设置，以及办公室项目、角色、API 配置、任务、聊天、进度、产出与弹层。冷白/石板灰、深蓝操作、圆角与轻量玻璃导航，保留像素头像和业务流程。
- motionsites_shell worker：Android 连接/加载/错误、摇一摇、地址、通知、确认面板与扫码页；系统栏跟随当前可见页面亮度。未修改 macOS 桌面界面。
- 主代理：MotionSites 选型、skill 接入、代码复核、测试版 APK 构建/签名/下载校验及 3002 静态发布。

## 自动验证

- 网页 focused：14 文件、184 项通过；全量客户端：103 文件、726 项通过。
- 类型检查（前端/后端）与 lint 通过；lint 有 198 项既有仓库警告、0 错误。
- 使用隔离目录构建：npm run build:client -- --outDir /tmp/agentremote-motionsites-dist。
- Flutter：12 项测试通过；flutter analyze 无问题；五种 HTML 面板脚本、转义与 bridge 动作检查通过。
- Skill validator 两份 skill 均通过。
- APK 构建：AGENT_REMOTE_PREVIEW=1 ~/fvm/versions/3.47.5/bin/flutter build apk --release --target-platform android-arm64 --build-number=2004。
- APK 签名验证通过，与 2003 相同签名；application ID dev.agentremote.agent_remote.preview，versionCode 2004，仅 ARM64。HTTP 完整下载与构建 SHA-256 一致。详见 apk-verification.json、flutter-build.log。

## 视觉验收限制

CUA 没有可用浏览器连接，读取原生 Chrome 窗口返回 cgWindowNotFound，无法完成实时页面截图及几何测量。静态 CSS/对比度与自动测试通过不等于真机视觉验收。Android 真机安装、键盘、小屏与字体缩放仍需视觉验收；没有绕过工具限制运行其他浏览器自动化。无自动审批或平台策略拒绝阻止代码实现与测试版发布。

## 服务边界

3001 正式服务直接使用 cloudcli 目录，故未将新版写入 cloudcli/dist。3002 使用 ~/.agent-remote/preview-runtime。发布仅更新 3002 静态文件和测试 APK，不重启服务、不触发真实 Agent 任务。旧版文件备份见 backup.json；HTTP 发布检查见 http-before.json 与 http-after.json：124 个静态资源内容与构建一致，Tailscale /office 返回 200，3001 页面 SHA-256 未变，3001/3002 的 PID 均未变化。

下载新版测试 APK：http://macbook-air-2.tail92eead.ts.net:3002/downloads/AgentRemote-preview-arm64.apk?v=2004。
