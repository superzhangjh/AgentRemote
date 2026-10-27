# QA 回归报告：八项诉求与续跑改动验收

日期：2026-10-27
工作目录：`/Users/zhangjianhong/project/AgentRemote-worktrees/codex-tasks-5b318b05-9de2b886`
基线：`c35f3ca`（本轮未改产品代码，仅补回归测试与报告）

## 摘要

对 8 项用户诉求做了端到端回归，覆盖后端消息投影与调度、桌面/手机断点、空态、失败态和并发冲突。结论：**5 项通过，2 项部分通过，1 项阻塞，暂不建议把整张工作单标记为完成。**

- 通过：状态即消息、无顶部状态栏/内联执行状态、团队/动态重做、自动验收、紧凑工作区。
- 部分通过：多 Agent 并发（角色上限有效，全局并发配置未接通）、本地持久化（服务端历史可重启恢复，前端聊天仍每次重新拉取）。
- 阻塞：界面仍可能显示 `obsidian` 技术名（默认工作记忆目录与记录笔记路径）。

`npm test` 当前 7 个失败项均已在基线提交 `be44406` 用同一套环境复现，属于既有环境/历史缺陷，不是本轮续跑改动引入；详见“验证结果”。

## 逐项验收证据

### 1. 状态消息即消息，负责人分配阶段就要可见 — 通过

证据：
- 后端把 `auto_configuration_started` 投影为“正在评估目标并分配人员”，`work_planning_started`、`work_item_started`、`work_item_delivered`、`integration_*` 等也各自投影为带作者、角色、时间、Agent 配置的 `status` 消息（`cloudcli/server/modules/tasks/tasks.service.ts:1368` 起）。
- 回归测试 `role status messages are visible before planning finishes and survive transcript loss` 断言：规划未结束、没有任何助手正文时，第一条消息就是负责人发出的状态消息；随后员工状态消息带自己的 `executionId` 和角色。
- 本轮在 `cloudcli/server/modules/tasks/tests/office-history.test.ts` 增加数据库关闭重开后的断言，确认状态消息在重启后仍按原作者展示。
- 前端回归测试 `role status and orphan work records remain independent of user messages at width 1280/390` 断言状态消息有自己的 `.office-chat-row`、作者名、时间和“停止”按钮，不会挂到用户消息下面。
- 新增 `QA: 1280/390 px has no global status bar and every status belongs to its author` 再次覆盖桌面和手机断点。

### 2. 去掉顶部状态栏，状态直接显示在消息里 — 通过

证据：
- 顶部 `.office-status-region` 现在只承载连接失败、操作失败和短暂提示；正常执行时为空，CSS 为 `.office-status-region:empty { display: none; }`（`cloudcli/src/modules/agent-office/office.css:96`）。
- 运行中角色在自己的消息下显示 `.office-inline-progress-strip`（“角色 · 正在分析需求并安排角色 / 执行工具 / 正在处理” + 停止按钮），消息气泡带 `.is-executing` 状态。
- 新增客户端测试在 1280 和 390 两个宽度断言：`.office-status-region` 文本为空，不存在 `任务状态栏/运行状态/office-run-status-bar/office-global-status-bar`，运行状态只出现在作者消息和团队行中。

### 3. 多 Agent 并发、工作核心数与最大并发 — 部分通过（全局配置阻塞）

证据：
- 角色级配置已落库并参与调度：`workCoreCount` 是优先安排数，`maxConcurrency` 是角色硬上限，同时受全局 `TASK_MAX_CONCURRENT_WORKERS`（默认 3）约束（`cloudcli/server/modules/tasks/services/work-items.service.ts:1256`）。
- 配置界面有“工作核心数量 / 最大并发数量”，校验 1–64、核心数不得大于最大数，并支持重启后恢复（`agentConfigWorkbench.test.tsx`、`office-history.test.ts`）。
- 新增后端测试 `QA: a role starts up to its maximum concurrency, not just one agent at a time`：单角色 `maxConcurrency=3` 时有 5 张工作单，第一轮实际并发启动 3 个，证明不是“一个 Agent 多角色串行跑”。
- 新增后端测试 `QA: independent roles run at the same time while the global cap still applies`：两个角色各 `maxConcurrency=4`，在全局上限 3 下同时启动 3 个，角色 A/B 都进入 running。
- 阻塞点：全局并发配置界面显示“当前服务未提供全局并发保存与继承”，`getDefaultAgent()` 读取时会丢掉 `workCoreCount/maxConcurrency`（`tasks.service.ts:761-776`），因此 UI 无法真正保存全局并发；目前只有环境变量 `TASK_MAX_CONCURRENT_WORKERS` 能改全局上限。验收标准中的“全局上限符合配置”未满足。

### 4. 团队模块、动态重新设计，作用明确 — 通过

证据：
- “讨论 / 动态 / 团队”成为同一工作区的三个明确标签；团队行展示角色、当前状态（执行中/等待安排/待验收/失败/空闲）、当前目标和额度，点击进入角色详情。
- 动态只显示执行事件与工具/思考记录，讨论只显示对话；空态文案分别说明“暂无执行动态”和“暂无对话”。
- 本轮测试断言三个标签存在、点击“团队”后 `data-panel=team` 且团队行可见；既有测试覆盖动态过滤、成员详情、审批与交付操作。

### 5. 执行结果自动验收，不再要求人工逐单验收 — 通过

证据：
- 交付后自动进入负责人审查；审查通过后自动验收并进入整合/验证，验证通过任务才完成（`work-items.service.ts:1790-1847`）。
- `integration cannot complete before review, merge and actual validation pass` 断言：不调用人工验收，工作单会自动从 delivered → accepted → 整合验证 → task completed。
- `failed integration verification retains task and deliveries for repair` 断言失败路径：验证失败时任务保持 active、交付保留、记录 `integration_failed`，可人工返工或重试。
- UI 只保留“手动验收”作为提前确认入口，并明确提示“负责人会自动审查、验收并整合交付”。

### 6. 讨论/动态/团队栏压缩，给内容区更多竖向空间 — 通过（代码/DOM 级）

证据：
- 后置紧凑样式把工作区标签栏压到 36px（`office-conversation.css:135-143`），并取消桌面右侧团队栏占位，团队改为内容区标签。
- 手机断点 390px 下标签栏 48px、更窄间距；新增测试在 390px 下验证标签切换和团队面板。
- 说明：本轮为 DOM/CSS 回归，未做像素级截图对比；若需要视觉签字，建议补一次真实浏览器截图。

### 7. 项目与聊天记录本地保存，重启先展示历史 — 部分通过

证据：
- 项目列表有按 provider 隔离的 localStorage 快照，写入、读取、损坏容错、空快照清理均有测试（`projectsLocalCache.test.ts`）。
- 聊天记录持久化在本地 SQLite；新增后端重启断言确认关闭并重新初始化数据库后，状态消息历史仍原样返回。
- 不足：前端 `useAgentOffice` 打开任务时仍每次请求 `/api/tasks/:id/history`，没有聊天记录本地快照，因此“避免每次都要重新加载”只做到了服务端本地持久化，未做到前端秒开缓存。

### 8. 工作记忆不出现 Obsidian 等技术方案名 — 阻塞

证据：
- 工作志抽屉主文案已使用“本机工作记忆”“工作记忆保存位置”，新增测试确认标题、按钮和记录区不出现 `obsidian/vault/ai-memory` 字样（在 `vaultPath` 为空的记录下）。
- 但默认记忆目录是 `~/.cloudcli/obsidian-vault`（`server/modules/office-memory/vault.service.ts:8`），记录卡片会直接渲染 `笔记：{record.vaultPath}`（`OfficeWorkRecords.tsx:115`）。只要默认目录或用户目录里带 `obsidian`，界面就会重新暴露该技术名。
- 另外服务端工作志提示词仍写“Obsidian 路径”（`work-items.service.ts:205`），虽然不直接展示给用户，但会进入 Agent 上下文。
- 结论：不满足“界面无 Obsidian 文案”的验收条件，建议回退并返工工作记忆命名/路径展示。

## 改动文件

- `cloudcli/server/modules/tasks/tests/office-history.test.ts`
  - 增加状态消息在数据库关闭重开后的持久化断言。
- `cloudcli/server/modules/tasks/tests/work-items.service.test.ts`
  - 新增角色最大并发、跨角色并行与全局上限回归测试。
- `cloudcli/src/modules/agent-office/tests/agentOffice.test.tsx`
  - 新增 1280/390 断点的“无顶部状态栏、状态归属作者、三标签切换、无 Obsidian 文案”回归测试。
- `cloudcli/src/modules/agent-office/tests/officeWorkRecordsCopy.test.tsx`（新增）
  - 工作志抽屉使用产品化文案、无技术方案名的回归测试。
- `output/qa-report.md`（本报告）

## 验证结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 服务端测试 | `npm test` | 732 项：724 通过、7 失败、1 跳过；7 项失败均已在基线 `be44406` 复现，非本轮引入 |
| 客户端测试 | `npm run test:client` | 106 个文件、725 项全部通过 |
| 类型检查 | `npm run typecheck` | 通过（client + server） |
| 构建 | `npm run build` | 通过（client + server bundle） |
| 定向后端回归 | `tsx --test work-items.service.test.ts office-history.test.ts` | 50 项全部通过 |
| 定向前端回归 | `vitest run agentOffice.test.tsx officeWorkRecordsCopy.test.tsx` | 77 项全部通过 |

`npm test` 的 7 个既有失败（基线 `be44406` 同样失败）：
1. `a message due in the past is sent on the next pass, not skipped`
2. `a due message interrupts a run in progress instead of failing`
3. `cancelling something that already fired is refused`
4. `task routes resolve a session to its task and validate switch requests`
5. `switching moves the task onto a new execution session and records the handoff`
6. `messages use the current execution settings after provider switches and same-provider model changes`
7. `confirmed boss stop releases sending and late completion cannot unlock or complete a newer turn`

另外，本地安装依赖时使用了 `--ignore-scripts`，已通过 `npm rebuild better-sqlite3` 和 `node node_modules/@vscode/ripgrep/lib/postinstall.js` 修复原生依赖与 ripgrep，使搜索结果相关测试恢复通过；上述 7 项与本次依赖安装无关。

## 风险与阻塞

1. **阻塞（诉求 8）**：默认工作记忆路径和记录笔记路径会把 `obsidian` 显示到界面。建议回退负责工作记忆文案的工作单，隐藏物理目录名或改用“本机笔记库/工作记忆”稳定别名。
2. **阻塞（诉求 3 全局部分）**：全局并发配置没有真正落库/继承，只有环境变量可改全局上限。建议回退“Agent 并发核心数与最大并发配置界面 / 状态消息与并发调度”相关工作单，打通 `getDefaultAgent/setDefaultAgent` 与调度器的全局配置读取。
3. **风险（诉求 7）**：聊天记录没有前端本地快照，打开任务仍会重新拉取。若“避免每次重新加载”指前端秒开，需要补 localStorage/IndexedDB 快照与过期策略。
4. **风险（诉求 4/6）**：本轮只做 DOM/CSS 级断言，未做真实浏览器截图；移动端长列表、软键盘和极端窄屏仍需视觉验收。
5. **测试基线噪声**：`npm test` 仍有 7 个历史失败，虽与本轮无关，但不满足工作单“全部通过”的字面验收标准，需要单独清理或由负责人确认豁免。

## 结论

本轮续跑的核心链路（状态消息、自动验收、并发调度、紧凑工作区）已可用并有回归保护；但 **诉求 3 的全局并发与诉求 8 的技术名暴露仍是阻塞项**，整张工作单不应标记为完成。建议返工上述两项后再做一次完整回归。
