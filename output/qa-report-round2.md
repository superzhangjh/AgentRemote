# QA 回归报告 Round 2：运行态收口与八项诉求

日期：2026-10-27
工作目录：`/Users/zhangjianhong/project/AgentRemote-worktrees/codex-tasks-5b318b05-1d8c6fed`
回归基线：`9377060`（依赖交付：`d022993` OpenCode 终态测试、`ac0f760` 工作记录归属）
验证方式：独立 worktree 只读回归；服务端全量测试串行运行

## 摘要

本轮在独立工作区对八项已验收诉求、运行态胶囊、工作记录归属、OpenCode 终态以及任务切换/停止/恢复做了完整回归。功能测试整体保持稳定：客户端 107 个文件 / 758 项全部通过；服务端串行全量（加入本轮回归用例前）764 项中 763 通过、0 失败、1 跳过，首轮唯一的 `office-memory` 交接手记失败在单测 5/5 与全量重跑中均未复现；定向服务端 160 项、定向前端 134 项全部通过。

但本轮**不能标记完成**：`npm run typecheck` 与 `npm run build` 均失败，阻塞点是初始检查点 `20a9e04` 带入的 `cloudcli/server/modules/tasks/services/work-items.service.ts:2222`：

```ts
items.some((item) => item.canModifyRepo)
```

`WorkItemRow` 的真实字段是 `can_modify_repo`。该属性在运行时为 `undefined`，导致 `coordinateIntegrationFailure` 永远不会准备独立整合工作区，而是把 `task.project_path`（用户主工作区）当作“独立整合工作区”传给负责人，和“主工作区不被修改”的隔离目标直接冲突。本轮已新增回归用例 `integration coordination keeps writable work in a private worktree instead of the main project` 稳定复现该缺陷；在临时改为 `item.can_modify_repo !== 0` 后，类型检查、服务端构建和新用例均转绿，随后已还原产品代码，未把修复留在本工作区。

依赖交付本身只包含测试与前端归属修复，没有包含主工作区当前未提交的后端收口（`can_modify_repo` 修正、交付即触发整合等）。因此按验收规则**回退后端收口工作单，本单不标记完成**。

## 改动文件

- `output/qa-report-round2.md`（本报告）
- `cloudcli/server/modules/tasks/tests/work-items.service.test.ts`（新增 1 条隔离回归用例，当前为红，稳定复现上述阻塞）

未修改任何产品代码。诊断期间对 `work-items.service.ts` 做过一次临时单行替换用于红/绿验证，已通过 `git checkout --` 还原，最终工作区只有上述测试文件变更。

## 八项诉求逐条验证

| # | 诉求 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 状态即消息，负责人分配阶段就可见 | 通过 | `office-history.test.ts`：`role status messages are visible before planning finishes and survive transcript loss`、`delivery, acceptance and integration statuses keep their acting role in chronological order`；`agentOffice.test.tsx`：`parallel roles keep status in their own messages...`、`QA: %s px keeps accepted status in the author stream and records off later requests`（1280/390） |
| 2 | 去掉顶部状态栏，状态显示在消息里 | 通过 | `agentOffice.test.tsx`：`QA: %s px has no global status bar and every status belongs to its author` 断言 `.office-status-region` 文本为空、不存在 `任务状态栏/运行状态/office-run-status-bar/office-global-status-bar`；`OfficeChatMessage` 的 `.office-inline-progress-strip` 与 `is-executing` 仍在作者消息内，定向用例 `slow history does not freeze fresh running status or keep a stop action locked` 通过 |
| 3 | 多 Agent 并发、工作核心数与最大并发 | 通过 | `work-items.service.test.ts`：`QA: a role starts up to its maximum concurrency, not just one agent at a time`、`QA: independent roles run at the same time while the global cap still applies`；`tasks.routes.test.ts`：`role defaults and built-in overrides are validated, inherited and scoped by user`；`agentConfigWorkbench.test.tsx` 的全局保存/继承/移动端用例全部通过 |
| 4 | 团队/动态重新设计，作用明确 | 通过（DOM/CSS 级） | 讨论/动态/团队三标签、团队行状态、详情入口由 `agentOffice.test.tsx` 的 `the task page is a single conversation with all tools in More`、`collaborators and consecutive milestones are visible without nested groups` 等覆盖；未做像素级截图 |
| 5 | 执行结果自动验收，不再手动逐单验收 | 通过（有证据缺口） | `integration cannot complete before review, merge and actual validation pass` 断言 delivered → 自动审查/验收 → 整合验证 → completed，且不出现 `scheduler_paused`；失败路径 `failed integration verification retains task and deliveries for repair` 保留成果。注意：该用例仍显式调用 `service.integrateTask(taskId)`，没有覆盖“仅靠维护循环自动触发”的路径；本工作区通过 `autoRecoverFailedTasks`（5 秒维护 tick）兜底，主工作区未提交的 `autoIntegrate` 才是交付即触发。两者都不需要用户点击验收，但建议后端收口补一条纯自动路径用例 |
| 6 | 讨论/动态/团队栏压缩，把竖向空间还给内容 | 通过（DOM/CSS 级） | 紧凑标签栏与内容区标签样式在 `office-conversation.css`；1280/390 断点用例验证切换与团队面板可用；未做像素级比对 |
| 7 | 项目记录与聊天记录本地保存 | 通过 | `officeLocalCache.test.ts` 15 项（分 lane 快照、容量淘汰、损坏容错、404 清理）；`useAgentOffice` 的缓存优先、离线可读、成功后回写、404 清理用例全部通过 |
| 8 | 工作记忆不出现 Obsidian 等技术方案名 | 通过 | `officeWorkRecordsCopy.test.tsx`：`QA: a record note never renders the physical vault path or its tooling name`、`QA: a configured memory location is never echoed as a raw storage path`、`QA: work-memory drawer uses product language instead of storage implementation names`，DOM 文本与 HTML 均不匹配 `obsidian|vault|ai-memory` |

## 本轮收口重点

### 运行态胶囊 / 内联执行状态 — 通过

- 每条运行中的作者消息仍带 `.office-inline-progress-strip`（`aria-label="执行中的 Agent"`）和独立停止按钮；顶部不出现全局运行状态。
- 定向用例：`parallel roles keep status in their own messages and stopping the lead preserves the draft`、`slow history does not freeze fresh running status or keep a stop action locked`、`concurrent work items sharing a role retain separate inline stop actions` 全部通过。

### 工作记录归属 — 通过

- `parallel employee work records belong to separate role messages in execution order` 断言并行员工的记录不串到用户请求或其他员工消息。
- `work records after a newer request get their own author bubble instead of decorating an older reply` 断言新用户请求之后的尾随记录生成带原作者身份的独立消息，且排在新请求之后。
- `QA: %s px keeps accepted status in the author stream and records off later requests` 在 1280/390 下验证已验收状态仍在作者消息流、记录不挂到后续用户请求。

### OpenCode 终态 — 通过

- `opencode runtime emits exactly one terminal completion when the server repeats terminal events`：重复 `session.idle` + 迟到 `session.error` 只产生 1 条 `complete`，且不转成 error。
- `opencode runtime reports one failed terminal completion when the server repeats an error`：重复 `session.error` 只产生 1 条失败 `complete` 和 1 条 error。

### 任务切换 / 停止 / 恢复 — 通过

- 切换：`switching moves the task onto a new execution session and records the handoff`、`switch reuses boss execution rather than a newer worker and is idempotent`、`switching refuses the current provider and while the source is running`。
- 停止：`confirmed boss stop releases sending and late completion cannot unlock or complete a newer turn`、`stopping one worker aborts only that item`、`stopping a worker prevents delivery while the native abort is still being confirmed`、`individual and whole-task stop cancel a preparing worker before its session can dispatch`。
- 恢复：`restart recovery marks live-looking items interrupted without replaying them`、`recovered interrupted work remains stopped when a sibling completes`、`global capacity resumes explicitly queued work in a second project`、`a verified work-item decision restarts that item and resumes its paused scheduler`。

### 主工作区隔离 — 阻塞

- 正常的 workers → 独立 worktree → 整合验证路径测试通过。
- 但 `coordinateIntegrationFailure`（整合失败后的负责人协调）在 `canModifyRepo` 拼写错误下会跳过 `ensureIntegrationWorkspace`，把 `task.project_path` 写进负责人提示词，并把主工作区当作脏状态检查对象。新增回归用例在该路径上稳定失败：

```text
✖ integration coordination keeps writable work in a private worktree instead of the main project
  AssertionError: a writable accepted delivery must get its own integration checkout
  0 !== 1
```

- 临时把该行改为 `items.some((item) => item.can_modify_repo !== 0)` 后，该用例 1/1 通过；已还原。

## 验证结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | **失败**：`work-items.service.ts(2222,53) TS2551: Property 'canModifyRepo' does not exist on type 'WorkItemRow'` |
| 类型检查（临时修复候选） | 同上 | 通过（client + server，exit 0）；随后已还原产品代码 |
| 构建 | `npm run build` | **失败**：客户端构建通过（约 1m11s），服务端 `tsc` 在同一行失败 |
| 服务端构建（临时修复候选） | `npm run build:server` | 通过（`tsc` + `tsc-alias`，exit 0）；随后已还原 |
| 客户端全量 | `npm run test:client` | 107 个文件 / 758 项全部通过（70.02s） |
| 服务端全量（串行，加入回归用例前） | `npx tsx --tsconfig server/tsconfig.json --test --test-concurrency=1 "server/**/*.test.ts" "server/**/*.test.js"` | 764 项：763 通过、0 失败、1 跳过，exit 0（194.35s） |
| 服务端全量（串行，加入回归用例后） | 同上 | 765 项：763 通过、**1 失败**（仅新增隔离回归）、1 跳过，exit 1 |
| 首轮服务端全量（串行） | 同上（加入用例前） | 764 项：762 通过、1 失败、1 跳过；失败为 `office-memory` 交接手记 20ms 等待窗口 |
| 环境 flake 单测复现 | `server/modules/office-memory/tests/office-memory.test.ts` | 5/5 通过；全量重跑也未复现。判定为负载/时序 flake，不是本轮回归 |
| 定向服务端 | OpenCode runtime + tasks.service + tasks.routes + automatic-tasks + work-items.service + office-history | 160/160 通过 |
| 定向前端 | `agentOffice` + `agentConfigWorkbench` + `officeLocalCache` + `officeWorkRecordsCopy` | 4 个文件 / 134 项全部通过 |
| `work-items.service.test.ts` | 单文件串行 | 39 项：38 通过、1 失败（仅新增隔离回归） |
| 新增用例（临时修复后） | `--test-name-pattern="integration coordination keeps writable work"` | 1/1 通过 |
| 新增用例（还原产品代码后） | 同上 | 1/1 失败，`0 !== 1`，稳定复现 |

### 主工作区 git 状态记录

- 回归开始：`git status --porcelain` 哈希 `d5747d67…`，`git diff` 哈希 `67aa117e…`，11 个已修改文件。
- 回归结束：`git status --porcelain` 哈希 `6cee6751…`，`git diff` 哈希 `b964c39f…`，13 个已修改文件。
- 差异来自并行工作单在回归期间继续编辑主工作区：新增 `cloudcli/server/modules/providers/list/codex/codex-models.provider.ts`、`cloudcli/src/modules/chat/hooks/useChatProviderState.ts`，且 `automatic-tasks.test.ts` 等文件在 17:56–18:04 继续变化。
- 本单对主工作区只做了 `git show` / `diff` / `grep` / `ls` 等读取，以及从主工作区 `node_modules` 做 APFS clone 到本工作区（源文件只读）；**没有写入主工作区**。上面的哈希变化不是本单造成的，但需要编排侧确认并行工作单的改动与本轮 QA 无关。

## 风险与阻塞

1. **阻塞（必须回退后端收口）：类型检查/构建失败 + 主工作区隔离缺陷。** `work-items.service.ts:2222` 使用不存在的 `item.canModifyRepo`。运行时恒为 `undefined`，负责人整合协调会退回 `task.project_path`，与“独立整合工作区、禁止修改主工作区”的提示自相矛盾。候选修复为 `item.can_modify_repo !== 0`（已验证可同时让 typecheck、`build:server` 和新增回归用例转绿），请由后端收口工作单落库并补跑全量。
2. **快照落后于主工作区后端收口。** 本工作区 `9377060` 未包含主工作区当前未提交的 `autoIntegrate`（交付即触发整合）和部分整合协调修正；两个依赖提交只带来测试与前端归属修复。同步后端收口后需要重新执行本报告的全量命令。
3. **诉求 5 的自动验收证据不完整。** 现有用例显式调用 `integrateTask`，没有覆盖“完全不调用接口、仅靠维护循环自动整合”的路径；生产路径存在（5 秒 tick），但建议补一条纯自动用例，避免以后把 5 秒兜底删掉却无人发现。
4. **`office-memory` 时序 flake。** `recent records power the worker prompt hint and handoffs mirror into the vault` 在首轮全量中用固定 20ms 等待异步 fire-and-forget 写入，偶发 0/1 失败；单文件 5/5 与后续全量均通过。建议改为轮询/事件等待，而不是固定 sleep。
5. **视觉验收缺口。** 诉求 4/6 仍为 DOM/CSS 与 1280/390 断点断言，没有真实浏览器像素截图；移动端软键盘和极窄屏建议人工扫一眼。
6. **缓存容量。** 聊天缓存上限 200 条 / 25 万字符、任务快照上限 40 个；超长会话只保留最近部分，服务端仍是权威数据源。

## 结论

- 八项诉求在功能测试层面**未发现回退**；运行态胶囊、工作记录归属、OpenCode 终态、任务切换/停止/恢复均有通过证据。
- 但 `npm run typecheck` / `npm run build` 未通过，且新增回归用例在整合协调路径上稳定复现主工作区隔离缺陷。按工作单验收规则，**本单不标记完成，回退后端收口工作单**；修复落库并同步主工作区后端收口后，重新执行本报告的全量命令即可复核。
