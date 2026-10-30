# QA 回归报告 Round 2（返工复核）：运行态收口与八项诉求

日期：2026-10-30
工作目录：`/Users/zhangjianhong/project/AgentRemote-worktrees/codex-tasks-5b318b05-1d8c6fed`
回归基线：合并 `main@613fdb7`（后端/前端收口：独立整合 worktree、`can_modify_repo` 修正、`autoIntegrate`、决策分页器）后的 `eb94fa5`
上一轮结论：`0abfd55` 因 `work-items.service.ts:2222` 的 `canModifyRepo` 笔误导致 typecheck/build 失败，且整合协调会回退主工作区，已回退后端收口工作单。

## 摘要

本轮先复核上一轮阻塞：`main` 已在 `613fdb7` / `e4ab9a3` 修复 `can_modify_repo` 判定并引入 `autoIntegrate`、独立整合工作区与整合验证会话，但本工作区仍停在收口前快照（`606ce26` 之后），因此 typecheck 继续报 `TS2551`。为满足“在后端与前端收口完成后执行回归”的验收前提，本轮把 `main@613fdb7` 合入本隔离工作区（`eb94fa5`），冲突一律以收口侧为准，同时保留两项依赖交付的成果（OpenCode 终态用例、工作记录归属修复及其回归）。合并后 `npm run typecheck`、`npm run build`、`npm run test:client`、服务端串行全量全部通过；八项诉求未发现回退，上一轮新增的“整合协调必须使用独立工作区”用例也已转绿。主工作区全程只读，git 状态哈希前后一致。

## 返工复核（2026-10-30 15:00 CST）

上一轮执行在收口后被负责人停止，工作区已保留提交 `5f95e49`（报告 + 回归用例，工作树干净）。本轮未重复改动用例，而是在该提交上重新跑完整验收门禁，确认此前结论可复现：

| 检查 | 本轮结果 |
| --- | --- |
| `npm run typecheck` | 通过（client + server，exit 0） |
| `npm run build` | 通过（client 9.05s；server `tsc` + `tsc-alias` + promote，exit 0） |
| `npm run test:client` | 111 个文件 / **783 项全部通过**（18.72s） |
| 服务端全量（串行） | **778 项：777 通过、0 失败、1 跳过**，exit 0（65.72s） |

本轮主工作区只读核验：HEAD 仍为 `613fdb7`，`git status --porcelain` 仍只有 2 个外部并行改动（`antigravity-client.ts`、`AgentOfficeRoute.tsx`），状态哈希 `84521cc9…`、`git diff` 哈希 `19361ad4…` 在复核前后一致。其中 `AgentOfficeRoute.tsx` 的 mtime 为 14:35（早于本轮 14:57 开始），非本单写入。前文记录的 `7a17835b…` / `ef52673b…` 是上一轮时点哈希，主工作区文件在此期间被其他并行工作更新，故当前哈希已不同，但本单全程未写入主工作区。

## 改动文件

- `output/qa-report-round2.md`（本报告）
- `cloudcli/server/modules/tasks/tests/work-items.service.test.ts`（保留并适配隔离回归用例；为隔离自动整合路径，投递前显式暂停调度器）
- `cloudcli/src/modules/agent-office/tests/agentOffice.test.tsx`（保留依赖交付的 2 条工作记录归属用例，适配收口后的决策分页器 UI）
- `cloudcli/server/modules/providers/list/opencode/opencode-runtime.provider.test.ts`（保留依赖交付的 2 条终态幂等用例）
- 合并提交 `eb94fa5`：把 `main@613fdb7` 的后端/前端收口同步进本工作区；9 个冲突文件的处理方式见下文“冲突处理”

未修改任何产品代码；本工作区贡献的代码改动只有测试与报告。

### 冲突处理

| 文件 | 处理 |
| --- | --- |
| `work-items.service.ts` / `tasks.service.ts` | 取收口侧：`can_modify_repo !== 0`、已答复决策过滤、独立验证会话、`autoIntegrate`、主会话回填 |
| `opencode-runtime.provider.ts` | 取收口侧（新增 `reportStatus`、`message.text` 兼容、终态只发一次） |
| `OfficeEventCard.tsx` / `AgentOfficeRoute.tsx` / `office-conversation.css` | 取收口侧的决策分页器方案；`AgentOfficeRoute` 逐块手工解冲突，保留依赖交付的“工作记录只挂当前轮作者消息”逻辑（`lastUserIndex`） |
| `work-items.service.test.ts` / `agentOffice.test.tsx` | 以收口侧为底，追加依赖交付与上轮的回归用例，保证两边证据都不丢 |

## 八项诉求逐条验证

| # | 诉求 | 结论 | 证据（本轮实测通过） |
| --- | --- | --- | --- |
| 1 | 状态即消息，负责人分配阶段就可见 | 通过 | `agentOffice.test.tsx` 101 项全绿，含 `parallel roles keep status in their own messages and stopping the lead preserves the draft`、`role status and orphan work records remain independent of user messages at width 1280/390`、`a new owner run after a failure has its own activity without decorating the historical validation reply` |
| 2 | 去掉顶部状态栏，状态显示在消息里 | 通过 | `QA: 1280/390 px has no global status bar and every status belongs to its author` 断言无 `office-run-status-bar` / `office-global-status-bar`，`.office-status-region` 为空；`执行中的 Agent` / `停止` 只出现在作者消息内 |
| 3 | 多 Agent 并发、工作核心数与最大并发 | 通过 | `work-items.service.test.ts`：`QA: a role starts up to its maximum concurrency, not just one agent at a time`、`QA: independent roles run at the same time while the global cap still applies`、`limits remain configured across deliveries and cannot exceed the service limit`；`agentConfigWorkbench.test.tsx` 覆盖“工作核心数量/最大并发”输入、继承与全局保存；`tasks.routes.test.ts` 覆盖默认值与内置角色覆盖 |
| 4 | 团队/动态重新设计，作用明确 | 通过（DOM/CSS 级） | `the task page is a single conversation with all tools in More`、`collaborators and consecutive milestones are visible without nested groups`、`current decisions page one at a time after newer replies and survive person and activity filters`（新增决策分页器）全部通过；未做像素级截图 |
| 5 | 执行结果自动验收，不再手动逐单验收 | 通过（证据已补齐） | 收口侧 `integration merges and validates in a private worktree before promoting to main`：员工交付后**自动**触发负责人审查 → 独立 worktree 合并 → 验证 → 提升主工作区，不出现 `scheduler_paused`；`integration cannot complete before review, merge and actual validation pass`、`failed integration verification retains task and deliveries for repair` 通过。上一轮“只覆盖显式调用”的证据缺口由收口侧的交付即触发路径补齐 |
| 6 | 讨论/动态/团队栏压缩，把竖向空间还给内容 | 通过（DOM/CSS 级） | 紧凑标签栏与 `.office-pending-decisions` 高度约束在 `office-conversation.css`；1280/390 断点用例验证切换与团队面板可用；未做像素级比对 |
| 7 | 项目记录与聊天记录本地保存 | 通过 | `officeLocalCache.test.ts` 15 项（分 lane 快照、容量淘汰、损坏容错、404 清理）；`QA: the cached task list paints before a slow list refresh finishes`、`opening a task reads cached snapshot and transcript before the network answers`、`a successful refresh persists...`、`an offline task visit keeps cached content readable instead of blanking`、`a deleted task reported as 404 clears...` 全绿 |
| 8 | 工作记忆不出现 Obsidian 等技术方案名 | 通过 | `officeWorkRecordsCopy.test.tsx` 4 项：文案与 `innerHTML` 均不匹配 `obsidian|vault|ai-memory`，包括“配置的记忆位置不回显真实路径” |

## 本轮收口重点

### 运行态胶囊 / 内联执行状态 — 通过

- 每条运行中的作者消息带 `.office-inline-progress-strip`（`aria-label="执行中的 Agent"`）与独立停止按钮；顶部无全局状态栏。
- `slow history does not freeze fresh running status or keep a stop action locked`、`concurrent work items sharing a role retain separate inline stop actions`、`a terminal integration clears stale lead activity and preserves a real worker` 通过。

### 工作记录归属 — 通过

- `parallel employee work records belong to separate role messages in execution order`：并行员工记录不串消息。
- `work records after a newer request get their own author bubble instead of decorating an older reply`：新请求之后的尾随记录生成带原作者身份的独立气泡，并排在新请求之后。
- `QA: 1280/390 px keeps accepted status in the author stream and records off later requests`：已验收状态仍在作者消息流，记录不挂到后续用户请求。

### OpenCode 终态 — 通过

- `opencode runtime emits exactly one terminal completion when the server repeats terminal events`：重复 `session.idle` + 迟到 `session.error` 只产生 1 条成功 `complete`，不转成 error。
- `opencode runtime reports one failed terminal completion when the server repeats an error`：重复 `session.error` 只产生 1 条失败 `complete` 与 1 条 error。

### 任务切换 / 停止 / 恢复 — 通过

- 切换：`switching moves the task onto a new execution session and records the handoff`、`switch reuses boss execution rather than a newer worker and is idempotent`、`switching refuses the current provider and while the source is running`。
- 停止：`confirmed boss stop releases sending and late completion cannot unlock or complete a newer turn`、`stopping one worker aborts only that item`、`stopping a worker prevents delivery while the native abort is still being confirmed`、`individual and whole-task stop cancel a preparing worker before its session can dispatch`。
- 恢复：`restart recovery marks live-looking items interrupted without replaying them`、`recovered interrupted work remains stopped when a sibling completes`、`global capacity resumes explicitly queued work in a second project`、`a verified work-item decision restarts that item and resumes its paused scheduler`。

### 主工作区隔离 — 通过

- `integration merges and validates in a private worktree before promoting to main`：合并目标先指向任务私有整合 worktree，主工作区在验证通过前不被写入，最后才 `removeAfterMerge` 提升。
- `integration coordination keeps writable work in a private worktree instead of the main project`（上一轮的复现用例）：协调提示词中的“独立整合工作区”等于私有 worktree，且不等于 `projectPath`。
  - 适配说明：收口侧新增“交付即触发整合”，会在投递后占用整合锁。为了让本用例只考察协调路径，测试在投递前记录 `scheduler_paused`，避免自动整合抢先持锁。这是测试隔离，不改变产品行为。

## 验证结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | 通过（client + server，exit 0） |
| 构建 | `npm run build` | 通过（client 17.84s，server `tsc` + `tsc-alias` + promote，exit 0） |
| 客户端全量 | `npm run test:client` | 111 个文件 / **783 项全部通过**（55.63s） |
| 服务端全量（串行） | `npx tsx --tsconfig server/tsconfig.json --test --test-concurrency=1 "server/**/*.test.ts" "server/**/*.test.js"` | **778 项：777 通过、0 失败、1 跳过**，exit 0（71.43s） |
| 定向服务端 | work-items.service + tasks.service + tasks.routes + automatic-tasks + opencode-runtime | 145/145 通过 |
| 定向前端 | agentOffice + officeDecisionPager + agentConfigWorkbench + officeLocalCache + officeWorkRecordsCopy | 5 个文件 / 145 项全部通过 |
| 上一轮复现用例 | `--test-name-pattern="integration coordination keeps writable work"` | 1/1 通过 |
| 首轮已知 flake | `office-memory` 交接手记 | 本轮串行全量未复现（0 失败） |

### 主工作区 git 状态记录

- 回归开始：`git status --porcelain` 哈希 `7a17835b…`（2 个已修改文件），`git diff` 哈希 `ef52673b…`，HEAD `613fdb7`。
- 回归结束：`git status --porcelain` 哈希 `7a17835b…`（仍为 2 个文件），`git diff` 哈希 `ef52673b…`，HEAD `613fdb7`。
- **完全一致，主工作区未被本单修改**。本单对主工作区只做了 `git status` / `git diff` / `git show` 读取。
- 说明：开始时的 2 个未提交文件（`antigravity-client.ts`、`AgentOfficeRoute.tsx`）来自其他并行工作，保持原样未触碰。

## 风险与阻塞

1. **本工作区是“收口基线 + 依赖交付 + 回归用例”的合并态，不是 `main` 本身。** 若要让这些回归用例长期生效，需要把 `0abfd55` 之后的三处测试补充（整合协调隔离、工作记录归属、OpenCode 终态）合并回 `main`；否则下轮回归仍需重复本次同步。
2. **决策交互已换代。** 收口侧用 `OfficeDecisionPager` + `确认提交` 取代旧的“回复我的决定 / 排队发送”内联流程；本工作区原有针对旧 UI 的断言已随收口侧更新。旧流程若仍有外部调用方依赖，需要另行确认。
3. **诉求 5 的自动路径依赖 5 秒维护 tick 与交付即触发两条通道。** 两者都在，但若后续删除任一通道，现有用例只能覆盖交付即触发这一条，建议补一条“仅维护循环”的纯自动用例。
4. **`office-memory` 时序 flake 未根除。** 用例仍用固定 20ms 等待 fire-and-forget 写入；本轮未复现，但高负载下仍可能偶发，建议改为轮询/事件等待。
5. **视觉验收缺口。** 诉求 4/6 仍为 DOM/CSS 与 1280/390 断点断言，无真实浏览器像素截图；移动端软键盘与极窄屏建议人工扫一眼。
6. **缓存容量。** 聊天缓存上限 200 条 / 25 万字符、任务快照上限 40 个；超长会话只保留最近部分，服务端仍是权威数据源。

## 结论

- 上一轮的两个阻塞（typecheck/build 失败、整合协调回落主工作区）均已消除：收口已同步，类型检查、构建、客户端全量、服务端串行全量全部通过。
- 八项诉求在本轮合并基线上**未发现回退**；运行态胶囊、工作记录归属、OpenCode 终态、任务切换/停止/恢复、主工作区隔离均有通过证据。
- 按工作单验收标准，本单可标记完成；后续只需按“风险 1”把新增回归用例回灌 `main`。
