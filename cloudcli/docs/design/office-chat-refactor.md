# 协作办公室「纯群聊」重构设计

状态：依据用户确认的方向编写（2026-10）。上一版需求见 [agent-office-product-requirements.md](./agent-office-product-requirements.md)。

## 1. 目标

把 `/office` 从「项目 → 任务 → 对话/进度/产出 三视图 + 角色管理」重构成**企业微信群聊式**的纯聊天界面：

- 用户（老板）像发普通消息一样下发任务，发送即开工；
- 不再手动配置角色关系：规划时角色缺 Agent 配置一律自动落回默认 Agent，取消「等待角色配置」的暂停页；
- 像素场景、像素楼层、角色管理器页面全部移除；员工以头像 + 昵称出现在群聊里；
- 工作单交付、审批、整合验证等工作过程以**气泡卡片**嵌入消息流，点击展开详情；
- 员工每次交付自动记录「工作志」（做了什么 + 分组标签），写入 Obsidian 库（纯 Markdown）；
- 同标签的工作志汇聚成「技术手册」，可一键让后续任务延续使用该技术沉淀；
- Agent 交接摘要除了注入接手 Agent，还镜像保存到 Obsidian 库（`交接手记/`），并在本机运行 ai-memory 服务时（<https://github.com/akitaonrails/ai-memory>）通过其 HTTP 接口（`POST /admin/write-page`、`GET /admin/search`）写入/检索它按项目组织的 markdown wiki；两个后端都不可用时功能静默降级，不影响调度。

## 2. 服务端改动

### 2.1 新模块 `server/modules/office-memory/`

- `vault.service.ts`：Obsidian 库读写。库路径来自用户偏好 `officeVaultPath`（可在 UI 设置），默认 `~/.cloudcli/obsidian-vault`。目录结构：
  - `员工工作志/<日期>-<工单短ID>-<标签slug>.md`：frontmatter `tags`（YAML 列表）+ 任务/工单/员工/Agent/分支/交付正文；
  - `技术手册/<标签>.md`：按 DB 重建的标签聚合页（每个标签的历次记录摘要列表）；
  - `交接手记/<日期>-<任务>.md`：Agent 切换时的结构化交接摘要镜像。
- `ai-memory.client.ts`：尽力而为的镜像客户端。服务地址 `AI_MEMORY_SERVER_URL` 环境变量，缺省探测 `127.0.0.1:49374`；Bearer token 依次读 `AI_MEMORY_AUTH_TOKEN` 环境变量与 `~/.local/share/ai-memory/auth-tokens/default`。写页 `POST /admin/write-page`，搜索 `GET /admin/search`。任何失败只记日志一次，不阻塞调度。
- `work-records.service.ts`：交付 → 工作记录（标签解析 + 自动标签 + 志/手册写入）。
- `index.ts` barrel 只导出 `officeMemoryService`。

### 2.2 数据库

`work_records` 表（schema.ts + 索引）：

```text
record_id TEXT PK | task_id | work_item_id | session_id | role_id |
employee_name | provider | title | summary | files | tests |
tags TEXT(JSON) | project_path | vault_path | tokens_used | created_at
```

仓库：`database/repositories/work-records.db.ts`（create / list(project|tag|task) / listTags）。

### 2.3 调度改造（`work-items.service.ts`）

- 员工交付格式新增「标签：」行；`finalizeWorkItem` 解析典型标签，连同改动文件路径派生的自动标签，写入 `work_records` 并落 Obsidian/ai-memory；新增时间线事件 `work_record_saved`（聊天气泡数据源）。
- 自动分工不再等待配置：`finalizePlan` 中 solo/team 模式下未配置 provider 的角色自动改用（规划 Agent 的 provider → 用户默认 Agent）；两者皆无才进入原有 `needs_configuration` 状态。
- 工作单提示词新增「===== 相关工作志 =====」：该项目的最近 3 条工作记录（标题 + 标签 + 摘要），引导员工延续既有结论。

### 2.4 交接镜像（`tasks.service.ts`）

`recordHandoff` 之后把同一份交接摘要写入 Obsidian `交接手记/`，并尽力写入 ai-memory。

### 2.5 路由（`tasks.routes.ts`）

- `GET /api/tasks/work-records?projectPath=&tag=&taskId=&limit=` 记录列表；
- `GET /api/tasks/work-records/tags?projectPath=` 标签聚合；
- `GET|PATCH /api/tasks/memory-settings` Obsidian 库路径与 ai-memory 可达性。

## 3. 前端改动（`src/modules/agent-office/`）

- 保留：`useAgentOffice`（扩展工作志拉取）、`OfficeComposer`（含 @、排队、附件、语音）、`OfficeChatMessage`、审批卡片、`AnimalAvatar`/`AgentIcon`/`RoleIdentity`、`TaskEditDialog`、`TaskSkillDialog`、`ProjectCreateDialog`、`WebChoicePicker`。
- 移除：`OfficeScene`、`RoleManager` 及其子组件/页面入口（含 `CredentialManager`、`TaskPipeline`）；运行时仍保留 `RoleFatigue`/`RoleAgentChain`/`RoleDetail` 等模块内部逻辑供工作台与记忆模块使用，但不再有独立设置页面。
- 新增：
  - `OfficeEventCard.tsx`：时间线事件 → 群聊气泡卡片（分派/交付/验收/失败/整合验证…）；
  - `OfficeWorkRecords.tsx`：工作志抽屉 —— 记忆库设置、标签筛选、标签引用按钮（把「延续 #标签」前缀填进输入框）、记录卡片列表；
  - 首页扁平对话列表：全局最近任务合并为群聊列表（无项目网格），行内状态标签与「管理」按钮，保留搜索、需处理筛选与归档切换。
- 任务页=唯一视图：聊天流（文本气泡 + 事件卡片 + 审批卡内联处理 + 排队/引导），`ParticipantPanel` 保留为员工工作台对话框（从事件卡「查看详情」/员工行「查看角色」打开），菜单保留 工作志/编辑删除/Skill/停止/归档/设置/刷新。

## 4. 验收

1. 新群聊只需选项目并发第一条消息，任何中间状态不需要进入角色配置页。
2. 聊天流中能摇篮式看到：分工 → 执行 → 交付（含文件/验证/标签）→ 验收/返工 → 整合验证。
3. 交付完成后 Obsidian 库出现对应工作志与标签手册页；标签页可一键引用。
4. 本机运行 ai-memory 时交接/工作志同步写入其 wiki；未运行时不报错。
5. 手机 360–430px 视口可用；键盘弹出时输入与滚动位置正确。
