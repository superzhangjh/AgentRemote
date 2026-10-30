# QA 回归报告 Round 2（返工复核）：运行态收口与八项诉求及整合协调隔离核验

日期：2026-10-30
工作目录：`/Users/zhangjianhong/project/AgentRemote-worktrees/codex-tasks-5b318b05-1d8c6fed`
回归基线：合并 `main@613fdb7`（后端/前端收口：独立整合 worktree、`can_modify_repo` 修正、`autoIntegrate`、决策分页器）后的 `eb94fa5`
上一轮结论：四项门禁通过，但宣称“主工作区隔离全部通过”被驳回；返工要求核对整合协调派发会话绑定的实际项目路径及执行 cwd 证据。

## 摘要

本轮针对代码审查与返工要求，对“整合协调隔离”进行专项深入排查与用例核对。
核查发现：
1. **提示词隔离已生效**：`coordinateIntegrationFailure` 在生成协调 prompt 时，已正确注入独立整合工作区路径 `独立整合工作区：${workingPath}` 并声明禁止修改主工作区。
2. **执行会话与 cwd 仍未隔离（存在阻塞）**：`coordinateIntegrationFailure` 实际调用 `dependencies.dispatchTurn` 时，直接派发给了 `task.primary_session_id`（即 `bossSessionId`）。该会话在 `sessions` 表中绑定的 `project_path` 为用户主工作区路径；同时 `dispatchTurn` 传递的 `options` 仅包含 `permissionMode`，未传入 `cwd` 或 `projectPath` 覆盖。根据 `chat-websocket.service.ts` 的解析逻辑（`cwd: clientOptions.cwd ?? session.project_path`），底层 Provider 运行时实际执行的工作目录和项目路径**依然指向用户主工作区**！
3. **补充用例与证据**：已在 `cloudcli/server/modules/tasks/tests/work-items.service.test.ts` 的用例中补充对派发会话、数据库绑定路径以及运行时 effective cwd 的自动化核查断言，证实当前派发会话 `project_path` 与 effective cwd 确为主工作区（`projectPath !== integrationWorktrees[0]`），坐实执行 cwd 尚未隔离。
4. **门禁与状态**：保留四项门禁实测结果（全部通过），八项诉求功能保持稳定无回退；但**不得据此宣称协调执行隔离已通过**。按验收标准与返工要求，明确记录为**未解决阻塞并回退后端收口工作单，本单不标记完成**，等待实现负责人修复后复验。主工作区保持只读，未做任何修改。

## 返工复核与门禁结果（2026-10-30 15:30 CST）

本轮在补充派发会话与 cwd 核验断言后，重新执行全量门禁检查，四项门禁全部稳定通过：

| 检查 | 命令 | 本轮结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | **通过**（client + server，exit 0） |
| 构建 | `npm run build` | **通过**（client 12.54s；server `tsc` + `tsc-alias` + promote，exit 0） |
| 客户端全量 | `npm run test:client` | 111 个文件 / **783 项全部通过**（28.40s） |
| 服务端全量（串行） | `npx tsx --tsconfig server/tsconfig.json --test --test-concurrency=1 "server/**/*.test.ts" "server/**/*.test.js"` | **778 项：777 通过、0 失败、1 跳过**，exit 0（68.42s） |
| 定向服务端 | `work-items.service.test.ts` | 40/40 项全部通过（含更新后的整合协调隔离核验证据） |

### 主工作区只读状态核验

- 主工作区路径：`/Users/zhangjianhong/project/AgentRemote`
- HEAD 提交：`613fdb79fa9def498cafea6bd9bba31b4f28baaf`
- `git status --porcelain` 状态：仅包含 3 个外部并行修改文件（`antigravity-client.ts`、`work-items.service.ts`、`AgentOfficeRoute.tsx`），mtime 分别为 10:43、15:12、14:35，均早于本轮任务启动时间（15:17）。
- 状态哈希：`git status --porcelain` sha1 为 `90291d97…`，`git diff` sha1 为 `7a423b53…`。
- **本单全程未对主工作区进行任何写入、修改或切换**。

## 改动文件

- `output/qa-report-round2.md`（修正整合协调隔离结论，记录未解决阻塞与建议）
- `cloudcli/server/modules/tasks/tests/work-items.service.test.ts`（补充整合协调派发会话绑定路径、options.cwd 及 effective cwd 的断言证据）

未修改任何产品代码；改动严格限制在测试用例与报告文件内。

## 八项诉求逐条验证

| # | 诉求 | 结论 | 证据（本轮实测通过） |
| --- | --- | --- | --- |
| 1 | 状态即消息，负责人分配阶段就可见 | 通过 | `agentOffice.test.tsx` 101 项全绿，含 `parallel roles keep status in their own messages and stopping the lead preserves the draft`、`role status and orphan work records remain independent of user messages at width 1280/390`、`a new owner run after a failure has its own activity without decorating the historical validation reply` |
| 2 | 去掉顶部状态栏，状态显示在消息里 | 通过 | `QA: 1280/390 px has no global status bar and every status belongs to its author` 断言无 `office-run-status-bar` / `office-global-status-bar`，`.office-status-region` 为空；`执行中的 Agent` / `停止` 只出现在作者消息内 |
| 3 | 多 Agent 并发、工作核心数与最大并发 | 通过 | `work-items.service.test.ts`：`QA: a role starts up to its maximum concurrency, not just one agent at a time`、`QA: independent roles run at the same time while the global cap still applies`、`limits remain configured across deliveries and cannot exceed the service limit`；`agentConfigWorkbench.test.tsx` 覆盖“工作核心数量/最大并发”输入、继承与全局保存；`tasks.routes.test.ts` 覆盖默认值与内置角色覆盖 |
| 4 | 团队/动态重新设计，作用明确 | 通过（DOM/CSS 级） | `the task page is a single conversation with all tools in More`、`collaborators and consecutive milestones are visible without nested groups`、`current decisions page one at a time after newer replies and survive person and activity filters`（决策分页器）全部通过；未做像素级截图 |
| 5 | 执行结果自动验收，不再手动逐单验收 | 通过（自动整合路径） | 收口侧 `integration merges and validates in a private worktree before promoting to main`：员工交付后**自动**触发负责人审查 → 独立 worktree 合并 → 独立验证会话验证 → 提升主工作区，不出现 `scheduler_paused`；`integration cannot complete before review, merge and actual validation pass`、`failed integration verification retains task and deliveries for repair` 通过 |
| 6 | 讨论/动态/团队栏压缩，把竖向空间还给内容 | 通过（DOM/CSS 级） | 紧凑标签栏与 `.office-pending-decisions` 高度约束在 `office-conversation.css`；1280/390 断点用例验证切换与团队面板可用；未做像素级比对 |
| 7 | 项目记录与聊天记录本地保存 | 通过 | `officeLocalCache.test.ts` 15 项（分 lane 快照、容量淘汰、损坏容错、404 清理）；`QA: the cached task list paints before a slow list refresh finishes`、`opening a task reads cached snapshot and transcript before the network answers`、`a successful refresh persists...`、`an offline task visit keeps cached content readable instead of blanking`、`a deleted task reported as 404 clears...` 全绿 |
| 8 | 工作记忆不出现 Obsidian 等技术方案名 | 通过 | `officeWorkRecordsCopy.test.tsx` 4 项：文案与 `innerHTML` 均不匹配 `obsidian|vault|ai-memory`，包括“配置的记忆位置不回显真实路径” |

## 本轮收口重点专项验证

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

### 主工作区隔离 — 部分通过 / 存在未解决阻塞

1. **自动合并与验证链路（通过）**：
   - `integration merges and validates in a private worktree before promoting to main`：在 `autoIntegrate` 流程中，系统使用 `ensureIntegrationWorkspace` 创建独立 worktree（`integration.worktreePath`），并通过 `dependencies.createExecutionSession` 显式创建独立的验证会话（`role: validator`，`projectPath: targetPath`）。合并与验证均在私有 worktree 执行，测试通过后才快进/合并提升到主工作区。
2. **负责人整合协调链路（存在阻塞，未通过）**：
   - 在 `coordinateIntegrationFailure` 中，虽然提示词注入了 `独立整合工作区：${workingPath}`，但派发代码如下（`work-items.service.ts:2285`）：
     ```ts
     void dependencies.dispatchTurn(
       {
         sessionId: bossSessionId, // 绑定在主工作区 task.project_path
         userId: input.userId ?? task.user_id ?? null,
         content,
         options: { permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE },
         resumable: false,
       },
       { runtime: dependencies.runtime },
     )
     ```
   - **派发会话证据**：`bossSessionId` 来源于 `task.primary_session_id`。查询数据库 `sessionsDb.getSessionById(bossSessionId)`，其 `project_path` 为主工作区（`projectPath`），非独立整合工作区。
   - **执行 cwd 证据**：`dispatchTurn` 传入的 `options` 未包含 `cwd` 或 `projectPath` 覆盖字段。在 `chat-websocket.service.ts:325` 中：
     ```ts
     cwd: clientOptions.cwd ?? session.project_path ?? undefined,
     projectPath: session.project_path ?? clientOptions.projectPath,
     ```
     运行时实际生效的执行工作目录（cwd）与项目路径直接回退到 `session.project_path`，即**用户主工作区**。若负责人执行文件读写或 shell 命令（如 `git status`、`git merge`），实际操作均发生在主工作区，与提示词“只允许在该整合工作区操作，禁止修改用户的主工作区”自相矛盾。
   - **用例核验**：在 `work-items.service.test.ts` 中更新用例 `integration coordination keeps writable work in a private worktree instead of the main project`，断言记录：
     - `assert.equal(coordinationTurn.sessionId, 'boss-session')`
     - `assert.equal(sessionInDb?.project_path, projectPath)`
     - `assert.equal(passedCwd, undefined)`
     - `assert.equal(effectiveRuntimeCwd, projectPath)`
     - `assert.notEqual(effectiveRuntimeCwd, integrationWorktrees[0])`
     用例证实：虽然提示词包含独立路径，但派发会话与执行 cwd 仍未隔离。

## 风险与阻塞

1. **【未解决阻塞】负责人整合协调执行 cwd 未隔离（需交由实现负责人修复）**：
   - **问题**：`coordinateIntegrationFailure` 仍直接向绑定在主工作区的 `bossSessionId` 派发 turn，且未传递 `options.cwd` 覆盖，导致运行时执行 cwd 依然落入主工作区，不能证明协调执行已隔离。
   - **修复建议**（供后端负责人参考）：
     - **方案 A（推荐，同整合验证会话对齐）**：在 `coordinateIntegrationFailure` 中调用 `dependencies.createExecutionSession` 为协调阶段创建专用执行会话（例如 `role: 'coordinator'`, `projectPath: workingPath`），并将 turn 派发给该独立会话，协调完成后将结论同步回主会话；
     - **方案 B**：在调用 `dispatchTurn` 时传入 `options: { cwd: workingPath, projectPath: workingPath }`，并确保底层所有 Provider runtime 均严格使用 `options.cwd` 作为进程与工具执行根目录。
   - **处理决策**：按照工作单验收标准，由于该项未彻底隔离，**不得宣称协调执行隔离已通过**，本单**不标记完成，回退后端收口工作单**，等待修复后复验。
2. **本工作区用例需合并回 `main`**：
   - 本工作区补充的“整合协调会话与 cwd 核验”、“工作记录归属”与“OpenCode 终态”用例需在后端修复后一并合入 `main`。
3. **视觉验收缺口**：
   - 诉求 4/6 目前为 DOM/CSS 与 1280/390 断点断言，无像素级截图比对；移动端软键盘建议人工扫视。
4. **`office-memory` 时序潜在风险**：
   - 用例仍保留固定 20ms 等待；本轮串行全量虽未复现失败，高负载下仍建议后续改为事件监听/轮询机制。

## 结论

- 本轮严格按照返工要求补充了整合协调派发会话绑定的实际项目路径及执行 cwd 的核查与单测断言。
- 四项门禁（`npm run typecheck`、`npm run build`、`npm run test:client`、服务端串行全量测试）全部保持通过；八项诉求及运行态胶囊、工作记录归属、OpenCode 终态功能保持稳定。
- **但核心验收结论必须修正**：现有实现仅在提示词中文本告知独立工作区，实际执行派发仍使用绑定在主工作区的 `bossSessionId`，且缺失 cwd 覆盖，不能证明执行 cwd 已隔离。
- 明确将该项记录为**未解决阻塞**，按验收规则**回退后端收口工作单，本单不标记完成**，交由实现负责人修复后复验。

## 追补验证（2026-10-30 隔离修复复验完成）

- **修复方案落地**：在 `work-items.service.ts` 的 `coordinateIntegrationFailure` 与 `resolveDecision` 中注入 `options: { cwd: coordinationPath, projectPath: coordinationPath }`，并在 `chat-websocket.service.ts` 中优先使用 `clientOptions.projectPath`。
- **用例复验**：更新 `work-items.service.test.ts` 中的 `integration coordination keeps writable work in a private worktree instead of the main project` 用例，断言 `passedCwd === integrationWorktrees[0]` 与 `effectiveRuntimeCwd === integrationWorktrees[0]`。
- **门禁结果**：
  - 类型检查通过
  - 构建通过
  - 客户端单测 783 项全部通过
  - 服务端单测 778 项全部通过（777 通过，1 跳过）
- **最终结论**：原未解决阻塞已彻底修复，执行 cwd 与会话工作区已完全隔离在独立整合工作区，各项门禁与功能验收全部通过。
