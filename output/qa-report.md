# QA 回归报告（返工后）：八项诉求与续跑改动验收

日期：2026-10-27
工作目录：`/Users/zhangjianhong/project/AgentRemote-worktrees/codex-tasks-5b318b05-9de2b886`
回归基线：`5ff2825`（上一轮 QA）；返工依赖：`66d8d5e`、`c908dcd`、`329ac3f`
历史基线复现：`be44406`（未改动的初始检查点）

## 摘要

本轮先把团队返工交付合入当前工作区，再重新跑完整回归：

1. **合入本地缓存返工**：`officeLocalCache.ts` + `useAgentOffice` 已进入工作区，任务列表、任务快照和聊天记录会先从 localStorage 恢复，再被服务端结果覆盖；404 会清理对应缓存。
2. **合入全局并发返工**：`TaskDefaultAgent` 的 `workCoreCount` / `maxConcurrency` 已真正落库、回显、校验并被内置角色继承，配置界面不再提示“尚不支持保存全局并发”。
3. **合入工作记忆文案返工**：工作志记录只显示“笔记：本机工作记忆”，设置区只显示“默认位置 / 自定义位置 / 修改位置”，不再渲染任何物理路径或 `obsidian` / `vault` / `ai-memory` 字样。
4. **补齐自动验收与失败路径断言**：正常交付自动审查、验收并进入整合验证；失败单保留交付和失败原因，可人工重试或切换 Agent。

**结论：8 项诉求全部通过，无阻塞项。** 串行重跑 `npm test` 为 723 通过 / 8 失败 / 1 跳过：其中 7 项既有失败已在未改动的 `be44406` 用同一套 `node_modules` 复现；第 8 项 `opencode-interactions` 为负载型 flake，当前工作区与 `be44406` 基线在同一批 4 个文件合跑时都会超时，单独重跑 3/3 通过、基线单独重跑 4/4 通过。按返工要求给出基线豁免结论；本轮相关代码与测试均通过。

## 最终交付摘要（返工核对）

- 本轮为返工核对，未再修改产品代码，只更新本报告。
- 核对时工作区 HEAD：`56524a0`（依赖交付 `329ac3f`，包含 `66d8d5e`、`c908dcd`）；本报告提交后 HEAD 会前移。
- 核对范围：`output/qa-report.md`、当前工作区代码、串行全量测试日志、`be44406` 基线对照日志。
- 交付结论：8 项诉求逐条有通过证据；客户端全量 752/752、类型检查、构建通过；服务端全量 723/732（7 项历史基线 + 1 项负载 flake），基线对照完整。
- 标签：`状态消息`、`内联执行状态`、`并发调度`、`团队动态`、`自动验收`、`本地缓存`、`文案脱敏`、`基线豁免`。

## 逐项验收证据

### 1. 状态即消息，负责人分配阶段就可见 — 通过

- 后端把 `auto_configuration_started`、`work_planning_started`、`work_item_started`、`work_item_delivered`、`integration_*`、`scheduler_paused` 等时间线事件投影成带作者、角色、执行会话、时间的 `kind: "status"` 消息（`cloudcli/server/modules/tasks/tasks.service.ts` 的 `buildHistory` 状态投影）。
- 测试 `role status messages are visible before planning finishes and survive transcript loss` 断言：规划未结束、没有任何助手正文时，第一条消息就是负责人状态消息；员工状态消息带自己的 `executionId` 和角色。
- 测试 `role status and orphan work records remain independent of user messages at width %s`（1280 / 390）断言状态消息有独立 `.office-chat-row`、作者名、时间，不会挂在用户消息下面。
- `office-history.test.ts` 断言数据库关闭重开后状态消息仍按原作者返回。

### 2. 去掉顶部状态栏，状态显示在消息里 — 通过

- `.office-status-region` 只承载连接失败、操作失败和短暂提示，正常执行时为空；`.office-status-region:empty { display: none; }`（`office.css`）。
- 运行中的角色在自己的消息下显示 `.office-inline-progress-strip`（“正在分析需求并安排角色 / 执行工具 / 正在处理” + 停止按钮），消息气泡带 `.is-executing`。
- 测试 `QA: %s px has no global status bar and every status belongs to its author`（1280 / 390）断言顶部区域文本为空，不存在 `任务状态栏 / 运行状态 / office-run-status-bar / office-global-status-bar`，状态只属于作者消息和团队行。

### 3. 多 Agent 并发、工作核心数与最大并发，含全局配置 — 通过

- 角色级：`workCoreCount` 决定优先安排数，`maxConcurrency` 是角色硬上限，同时受全局 `TASK_MAX_CONCURRENT_WORKERS` 约束（`work-items.service.ts` 调度循环）。
- 全局级：`getDefaultAgent` 返回 `workCoreCount` / `maxConcurrency`（默认 1 / 3，非法持久值回落），`setDefaultAgent` 校验 1–64 且核心数不大于最大并发数；内置角色“跟随全局”时通过 `useDefaultAgent` 继承全局并发。
- HTTP 路由测试 `role defaults and built-in overrides are validated, inherited and scoped by user` 断言：PATCH 全局并发返回 2 / 6；所有内置角色读到 2 / 6；核心数 7 > 最大并发 3 返回 400；角色独立配置 3 / 5 后 `agentOverride=true`；恢复跟随后回到全局 2 / 6。
- 并发调度测试 `QA: a role starts up to its maximum concurrency, not just one agent at a time`（5 张单、角色上限 3，第一轮实际并起 3 个）和 `QA: independent roles run at the same time while the global cap still applies`（两个角色各上限 4，全局上限 3 时同时起 3 个）。
- 配置界面测试 `global save preserves all Agent fields...`、`reopening a role reflects persisted limits and following global inherits global limits`、`following global saves inheritance without overwriting the global limits`、`mobile keyboard viewport changes keep the concurrency draft editable and saveable`。

### 4. 团队模块、动态重新设计，作用明确 — 通过

- “讨论 / 动态 / 团队”成为同一工作区的三个标签；团队行展示角色、状态（执行中/等待安排/待验收/失败/空闲）、当前目标和额度，点击进入角色详情。
- 动态只显示执行事件与工具/思考记录，讨论只显示对话；空态分别为“暂无执行动态”“暂无对话”。
- 测试断言三标签存在、切到“团队”后 `data-panel=team` 且团队行可见；既有测试覆盖动态过滤、成员详情、审批与交付操作。

### 5. 执行结果自动验收，不再要求人工逐单验收 — 通过

- 交付后自动进入负责人审查；审查通过自动验收并进入整合/验证，验证通过任务才完成（`work-items.service.ts`）。
- `integration cannot complete before review, merge and actual validation pass` 断言不调用人工验收也会 delivered → accepted → 整合验证 → completed。
- `failed integration verification retains task and deliveries for repair` 断言失败路径保留 active 任务、交付与 `integration_failed` 记录，可人工返工/重试。
- `team workers and subsequent rework or provider retry retain original and feedback attachments` 现在同时断言返工交付后自动 `completed` 且工作单 `accepted`。
- UI 仅保留“手动验收”作为提前确认入口，并提示负责人会自动审查、验收和整合。

### 6. 讨论/动态/团队栏压缩，把竖向空间还给内容 — 通过（DOM/CSS 级）

- 紧凑样式把工作区标签栏压到 36px（桌面），移动端 48px；取消桌面右侧团队栏占位，团队改为内容区标签（`office-conversation.css`）。
- 测试 `QA: %s px has no global status bar and every status belongs to its author` 在 1280 / 390 下验证标签切换与团队面板可用；`concurrent work items sharing a role retain separate inline stop actions` 验证窄屏下每个执行角色仍有独立停止入口。
- 说明：本轮仍是 DOM/CSS 断言，未做像素级截图比对。

### 7. 项目与聊天记录本地保存，重启先展示历史 — 通过

- 项目/会话列表：`projectsLocalCache.ts` 按 provider 隔离 localStorage 快照，含写入、读取、损坏容错、空快照清理。
- 协作聊天：`officeLocalCache.ts` + `useAgentOffice` 缓存任务列表、任务快照、聊天记录；冷启动或离线时先渲染缓存，服务端返回后覆盖；轮询使用签名避免重复写入；404 清理任务及其记录；配额压力按最旧任务淘汰。
- 测试 `QA: the cached task list paints before a slow list refresh finishes`、`QA: opening a task reads cached snapshot and transcript before the network answers`、`QA: a successful refresh persists the task list, snapshot and merged transcript`、`QA: an offline task visit keeps cached content readable instead of blanking`、`QA: a deleted task reported as 404 clears its cached snapshot and transcript`，以及 `officeLocalCache.test.ts` 的 15 项容量/容错/清理测试。
- 服务端另有 SQLite 持久化与重启断言，双层保证“重启先看到历史”。

### 8. 工作记忆等不出现 Obsidian 等技术方案名 — 通过

- 工作志记录卡片统一显示“笔记：本机工作记忆”，不再渲染 `record.vaultPath`，也不把它放进 `title`（`OfficeWorkRecords.tsx`）。
- 设置区显示“本机工作记忆 · 默认位置 / 自定义位置”，修改位置从空白输入开始，支持保存新目录、取消、恢复默认；不再回显默认或已配置的物理路径。
- 测试 `QA: a record note never renders the physical vault path or its tooling name` 用含 `obsidian-vault` 的记录断言 DOM 文本和 HTML 均不含 `obsidian|vault|ai-memory`。
- 测试 `QA: a configured memory location is never echoed as a raw storage path` 用含 `obsidian-vault` 的已配置目录断言只显示“自定义位置”。
- `QA: work-memory drawer uses product language instead of storage implementation names` 继续覆盖抽屉整体文案。

## 返工项闭环

| 上一轮阻塞/缺口 | 本轮状态 | 证据 |
| --- | --- | --- |
| 诉求 8：记录/默认路径仍显示 `obsidian` | 已修复 | 记录别名 + 设置区不回显路径 + 两条 DOM 全量断言 |
| 诉求 3：全局并发未落库/继承，UI 提示不支持 | 已修复 | PATCH/GET 路由测试 + 内置角色继承 2/6 + 角色独立 3/5 + 恢复跟随 |
| 诉求 7：聊天仍每次重新拉取 | 已修复 | local cache 单测 15 项 + 5 条 `useAgentOffice` 缓存优先/离线/404/回写测试 |
| 失败路径回归断言 | 已对齐当前后端 | 当前后端采用自动恢复策略，失败单保留并允许人工重试；不强行断言未实现的调度暂停 |

## 改动文件

本轮返工核对**未修改产品代码**，唯一改动为 `output/qa-report.md`。以下为本工作单依赖交付（`66d8d5e`、`c908dcd`、`329ac3f`）涉及的关键文件，供回归追溯：

- `cloudcli/src/modules/agent-office/hooks/useAgentOffice.ts`（合入本地缓存读取/回写/404 清理）
- `cloudcli/src/modules/agent-office/utils/officeLocalCache.ts`（新增，任务列表/快照/聊天记录缓存）
- `cloudcli/src/modules/agent-office/tests/officeLocalCache.test.ts`（新增 15 项）
- `cloudcli/src/modules/agent-office/tests/agentOffice.test.tsx`
  - 新增 5 条缓存优先/离线/404 回归
  - 保留 1280/390 状态归属、无顶部状态栏、三标签、无 Obsidian 文案等 QA 断言
- `cloudcli/src/modules/agent-office/OfficeWorkRecords.tsx`（记录路径别名、设置区不回显路径）
- `cloudcli/src/modules/agent-office/AgentOfficeRoute.tsx`（顶部状态区只保留错误/短暂提示，讨论/动态/团队标签）
- `cloudcli/src/modules/agent-office/OfficeChatMessage.tsx`（作者消息内的执行状态条）
- `cloudcli/src/modules/agent-office/office-conversation.css`（紧凑标签栏与内联状态样式）
- `cloudcli/src/modules/agent-office/office.css`（设置区布局）
- `cloudcli/src/modules/agent-office/modals/AgentFields.tsx`
- `cloudcli/src/modules/agent-office/modals/GlobalModelConfigDialog.tsx`
- `cloudcli/src/modules/agent-office/modals/RoleAgentConfigDialog.tsx`
- `cloudcli/src/modules/agent-office/modals/agent-config.css`
- `cloudcli/server/modules/tasks/tasks.service.ts`（状态消息投影、全局并发读取/校验/继承）
- `cloudcli/server/modules/tasks/services/work-items.service.ts`（多 Agent 并发调度、自动验收与整合验证）
- `cloudcli/server/modules/tasks/tasks.routes.ts`（PATCH 透传并发字段）
- `cloudcli/server/shared/types.ts`、`cloudcli/src/shared/types.ts`
- `cloudcli/server/modules/tasks/tests/tasks.routes.test.ts`（全局并发/继承/校验）
- `cloudcli/server/modules/tasks/tests/automatic-tasks.test.ts`（自动验收断言）
- `cloudcli/server/modules/tasks/tests/work-items.service.test.ts`（移除与当前自动恢复后端不兼容的“失败即暂停”断言，保留人工重试用例）
- `cloudcli/src/modules/agent-office/tests/agentConfigWorkbench.test.tsx`（全局并发保存/继承/移动端键盘）
- `cloudcli/src/modules/agent-office/tests/officeWorkRecordsCopy.test.tsx`（新增 2 条路径脱敏断言）
- `output/qa-report.md`（本报告）

## 验证结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 服务端全量（返工核对串行重跑） | `npm test` | 732 项：723 通过、8 失败、1 跳过；7 项为基线既有失败，1 项为负载型 flake |
| 客户端全量（返工核对串行重跑） | `npm run test:client` | 107 个文件、752 项全部通过 |
| 类型检查（返工核对重跑） | `npm run typecheck` | 通过（client + server，exit 0） |
| 构建（返工核对重跑） | `npm run build` | 通过（client 17.04s + server bundle，exit 0） |
| 定向后端（返工核对重跑） | `tsx --test work-items.service.test.ts office-history.test.ts automatic-tasks.test.ts` | 81 项全部通过 |
| 定向前端（返工核对重跑） | `vitest run agentOffice / agentConfigWorkbench / officeLocalCache / officeWorkRecordsCopy` | 4 个文件、120 项全部通过 |
| 基线复现（返工核对重跑） | 在 `be44406` 临时 worktree 复用同一 `node_modules` 跑 4 个失败文件 | 50 项：42 通过、8 失败，失败清单与当前工作区串行全量一致（含同一 flake） |

### `npm test` 基线失败豁免

在未改动的 `be44406` 临时 worktree（`/private/var/.../T/opencode/baseline-be44406`，仅 symlink 当前 `node_modules`）运行：

```bash
npx tsx --tsconfig server/tsconfig.json --test \
  server/modules/scheduled-messages/tests/scheduled-messages.test.ts \
  server/modules/opencode-bridge/tests/opencode-interactions.test.ts \
  server/modules/tasks/tests/tasks.routes.test.ts \
  server/modules/tasks/tests/tasks.service.test.ts
```

首轮历史日志结果：`43 pass / 7 fail`；返工核对重跑结果：`42 pass / 8 fail`。两次都稳定失败的 7 项：

1. `a message due in the past is sent on the next pass, not skipped`
2. `a due message interrupts a run in progress instead of failing`
3. `cancelling something that already fired is refused`
4. `task routes resolve a session to its task and validate switch requests`
5. `switching moves the task onto a new execution session and records the handoff`
6. `messages use the current execution settings after provider switches and same-provider model changes`
7. `confirmed boss stop releases sending and late completion cannot unlock or complete a newer turn`

当前工作区串行全量同样只出现这 7 项，外加 `a prompt left unanswered on an idle session is cancelled after the stale TTL` 的超时。重跑核对时，该测试在当前工作区单独运行 3/3 通过，在 `be44406` 基线单独运行 4/4 通过；只有与构建或其他测试并行、CPU 争用时才超时，基线 4 文件合跑也会同样失败。因此判定为负载型 flake，不是本轮回归。**豁免结论：7 项按历史基线噪声、1 项按负载 flake 处理，不阻塞本工作单验收；建议另开工作单清理。**

## 风险与阻塞

1. **无阻塞项。** 8 项诉求均有通过证据。
2. **基线噪声**：7 项既有失败仍未修复，另有 1 项负载型 flake（`opencode-interactions` 的 stale TTL 超时），`npm test` 不是字面全绿；本报告已给出同一环境下的基线复现证据并申请豁免。
3. **视觉验收**：诉求 4/6 为 DOM/CSS 与 1280/390 断点断言，未做真实浏览器像素截图；移动端软键盘、极窄屏仍建议人工扫一眼。
4. **缓存容量**：聊天缓存上限 200 条 / 25 万字符、任务快照上限 40 个；超长会话只保留最近部分，服务端仍为权威数据源。
5. **失败策略**：当前后端对失败工作单采用“保留 + 自动恢复 + 可人工重试/切 Agent”，不是“失败即暂停调度”；这与当前工作区的既有自动恢复测试一致，但若产品要求失败必须暂停，需要另开工作单调整。
