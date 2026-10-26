# 3002 部署与新测试 APK（2026-10-13）

用户明确授权后，主代理完成部署与打包。此阶段由主代理直接执行，未追加委派。

## 服务

- 将已通过验证的 `dist`、`dist-server`、`public`、`scripts`、`shared` 和 `package.json` 应用至 `~/.agent-remote/preview-runtime`。
- 更新前，通过只读数据库及 API 确认没有运行中的聊天、工作单或项目任务。
- 保留旧运行文件与 SQLite 一致性备份：`~/.agent-remote/preview-backup-20261013-zr_rbov6`。
- 重启 `dev.agentremote.cloudcli.preview`。3002 新进程 PID 17643；正式 3001 仍为 PID 50843，未重启。
- 两个端口健康检查均返回 200；3002 `/office` 实际返回文件与本次构建一致。
- 普通聊天任务返回 `isRunning=false`、`bossStatus=idle`，549 条历史消息、0 读取错误。补录消息 121 的时间为 `2026-10-12T17:25:31Z`，内容仍存在；执行配置字段已返回。
- 未重新执行或重试用户历史任务，未新增模型调用。

## APK

构建命令：

```sh
AGENT_REMOTE_PREVIEW=1 /Users/zhangjianhong/fvm/versions/3.47.5/bin/flutter build apk --release --target-platform android-arm64 --build-number=2003
```

- 构建成功，约 84.2 MB（84,151,773 字节）。
- application ID：`dev.agentremote.agent_remote.preview`；名称：AgentRemote 测试版。
- versionName：0.1.0；versionCode：2003；ABI：arm64-v8a。
- `apksigner verify` 通过，与旧版 2002 使用同一签名证书，可覆盖安装。
- 文件：`dist/AgentRemote-preview-arm64.apk`，SHA-256：`2401a33d9eacd183427a7d1e2fdae94165e8b20f7968157ea34daa09c3e5f7c5`。
- 已发布到 3002 的 `/downloads/AgentRemote-preview-arm64.apk`，本地完整 HTTP 下载校验与构建文件一致；Tailscale 域名下载响应 200，Content-Length 一致。
- 建议下载链接加 `?v=2003`，避免浏览器复用同文件名的旧缓存：
  `http://macbook-air-2.tail92eead.ts.net:3002/downloads/AgentRemote-preview-arm64.apk?v=2003`。

尚未进行 Android 真机安装或视觉验收。Flutter 输出现有 Android Gradle Plugin / Kotlin 后续版本支持提醒，未影响构建。
