# 第二轮收口审查报告（2026-10-30 复审）

- 审查对象：`codex/tasks/5b318b05/1e325d2c`，HEAD `9377060`（含依赖交付 `d022993`、`9377060`）
- 审查分支基线：`606ce26`；当前 `main`：`613fdb7`（已新增 `e4ab9a3`、`613fdb7` 两个提交）
- 审查范围：本轮 11 个文件的最终 diff，以及当前 `main` 上同一能力的落地状态
- 结论：**不同意合并当前分支（No-Go）；同时不能把当前 `main` 直接当作本轮收口完成。**

## 摘要

本轮按“状态消息、自动验收、并发配置、本地缓存、负责人协调机制、主工作区隔离”六项能力逐项复核，并额外核对了工作记录归属与 OpenCode 终态去重两个依赖交付。

当前分支仍停留在旧基线上：`work-items.service.ts:2222` 的 `item.canModifyRepo` 拼写错误还在，服务端 typecheck 直接失败；同一错误使负责人整合协调跳过独立整合工作区，回落到主工作区。分支与当前 `main` 在 8 个文件上存在冲突，若按分支侧解决冲突，会覆盖 `main` 上已经落地的 `can_modify_repo` 修正、交付即整合（`autoIntegrate`）、独立整合工作区提升与验证会话隔离。

但当前 `main` 也不是完整收口：依赖交付 `ac0f760` 的“工作记录不挂到更早回复/新请求”修复没有进入 `main`。把该交付的回归用例原样移植到 `main` 后稳定失败，说明这项已验收能力在 `main` 上已回退。依赖交付 `d022993` 的 OpenCode 终态去重用例也不在 `main` 的测试集中；虽然把这些用例跑在 `main` 的实现上 25/25 通过，行为尚在，但回归保护缺失。

因此正确收口不是“合并当前分支”，也不是“直接以 `main` 为准”，而是：以 `main` 的后端实现为基线，保留 `ac0f760` 的前端归属修复与 `d022993` 的终态回归用例，重新生成一份无冲突的最终 diff，再复审。

## 改动文件

### 审查分支相对基线的最终 diff（11 个文件，+596 / -69）

- `cloudcli/server/modules/tasks/services/work-items.service.ts`（+174/-24）
- `cloudcli/server/modules/tasks/tasks.service.ts`（+16/-4）
- `cloudcli/server/modules/providers/list/opencode/opencode-runtime.provider.ts`（+88/-10）
- `cloudcli/server/modules/providers/list/opencode/opencode-runtime.provider.test.ts`（+94）
- `cloudcli/server/modules/opencode-bridge/tests/opencode-interactions.test.ts`（+1/-1）
- `cloudcli/server/modules/tasks/tests/automatic-tasks.test.ts`（+71/-1）
- `cloudcli/server/modules/tasks/tests/work-items.service.test.ts`（+2）
- `cloudcli/src/modules/agent-office/AgentOfficeRoute.tsx`（+73/-18）
- `cloudcli/src/modules/agent-office/OfficeEventCard.tsx`（+9/-4）
- `cloudcli/src/modules/agent-office/office-conversation.css`（+11/-5）
- `cloudcli/src/modules/agent-office/tests/agentOffice.test.tsx`（+125/-2）

### 当前 `main` 已包含、但审查分支没有的收口提交

- `e4ab9a3 feat: 整合改为独立 worktree，验证通过后再合入主工作区`
  - `work-items.service.ts`：`can_modify_repo` 修正、独立整合工作区、验证会话、promotion
  - `work-items.service.test.ts`：新增整合工作区/提升回归
- `613fdb7 fix: 完善模型选择、会话历史与协作办公室交互`
  - `work-items.service.ts`：交付后立即 `autoIntegrate`、决策已答过滤
  - `tasks.service.ts`：主执行会话恢复、决策回复路由
  - `AgentOfficeRoute.tsx` / `OfficeDecisionPager.tsx`：待决策分页与提交
  - 聊天历史本地缓存、模型目录等

### 本次审查产出

- `output/code-review-round2.md`（本报告，唯一新增文件）

## 逐项能力核对

| 能力 | 审查分支 `9377060` | 当前 `main` `613fdb7` | 结论 |
| --- | --- | --- | --- |
| 状态消息（状态作为作者消息、无全局状态栏） | 保留；`agentOffice.test.tsx:974`、`:1504-1505` 通过 | 保留；同一组用例 97 项通过 | 通过 |
| 工作记录归属（记录不挂到新请求/更早回复） | 保留；`AgentOfficeRoute.tsx:558-563`、`agentOffice.test.tsx:1011` 通过 | **回退**；`AgentOfficeRoute.tsx:565/578` 仍把尾随记录挂到上一条作者消息，移植用例在 `main` 上失败 | **阻塞** |
| 自动验收（无需手动逐单验收） | 自动 review/merge/validate 存在，但无交付即整合；依赖维护 tick | 保留且更完整；`work-items.service.ts:1229-1240`、`automatic-tasks.test.ts:519` | `main` 通过 |
| 并发配置（工作核心数/最大并发） | 保留；服务端 83 项中并发用例通过 | 保留；`work-items.service.test.ts:1087/1100` 通过 | 通过 |
| 本地缓存（任务/聊天记录本地持久化） | 保留；`officeLocalCache.test.ts` 15 项通过 | 保留；本次前端 138 项中含缓存用例 | 通过 |
| 负责人协调（决策、过期、阻塞上报） | 保留；`decisionSuperseded` 在 `:708-733` | 保留且补充“已答决策”过滤（`:105`、`:2157`） | 通过 |
| 主工作区隔离 | **未通过**：typecheck 失败；协调路径回落主工作区；无可核对的整合工作区测试 | 自动整合主路径通过：`:2253` 修正、`:2408-2467` 独立工作区→验证→promotion；`work-items.service.test.ts:737` 通过 | 分支阻塞；`main` 基本通过，协调路径仍有风险 |

## 验证结果

在隔离 worktree 与 `main` 的临时只读校验目录中执行；`node_modules` 只做软链，未写入任何项目文件。

| 检查 | 对象 | 结果 |
| --- | --- | --- |
| `npx tsc --noEmit -p server/tsconfig.json` | 审查分支 | **失败**：`work-items.service.ts(2222,53): error TS2551: Property 'canModifyRepo' does not exist on type 'WorkItemRow'. Did you mean 'can_modify_repo'?`（exit 2） |
| `npx tsx --test work-items.service.test.ts automatic-tasks.test.ts` | 审查分支 | 83/83 通过 |
| `npx vitest run agentOffice.test.tsx officeLocalCache.test.ts` | 审查分支 | 112/112 通过 |
| `git merge-tree --write-tree main HEAD` | 审查分支 vs `main` | **8 个文件冲突**：`work-items.service.ts`、`tasks.service.ts`、`opencode-runtime.provider.ts`、`opencode-runtime.provider.test.ts`、`AgentOfficeRoute.tsx`、`OfficeEventCard.tsx`、`office-conversation.css`、`agentOffice.test.tsx` |
| `npx tsc --noEmit -p server/tsconfig.json` | `main` | 通过（exit 0） |
| `npx tsc --noEmit -p tsconfig.json` | `main` | 通过（exit 0） |
| `npx tsx --test work-items.service.test.ts automatic-tasks.test.ts opencode-runtime.provider.test.ts` | `main` | 107/107 通过 |
| `npx vitest run agentOffice + officeLocalCache + agentConfigWorkbench + officeDecisionPager` | `main` | 138/138 通过 |
| 移植 `work records after a newer request...` 用例到 `main` | `main` | **1 失败**：`olderReply.querySelector('.office-message-activity')` 不为空，尾随记录仍挂在上一条回复上 |
| 用审查分支的 `opencode-runtime.provider.test.ts` 跑 `main` 实现 | `main` | 25/25 通过（终态去重行为仍在，但 `main` 自身测试集没有这些用例） |

### 主工作区快照

- `main` HEAD：`613fdb7`；工作区只有 1 个与本单无关的已修改文件：
  - `cloudcli/server/modules/providers/list/antigravity/antigravity-client.ts`（mtime `2026-10-30 10:43:11`，早于本次审查开始时间）
- `main` 状态哈希：`git status --porcelain` = `60c5426d…`，`git diff` = `b0cf2563…`
- 审查代码 HEAD：`9377060`；本报告提交在其上，除本报告外无其他改动；全程未写入 `main`。

## 风险与阻塞

### 阻塞项（必须返工后复审）

1. **审查分支无法编译，且协调恢复会落到主工作区**
   - 位置：`cloudcli/server/modules/tasks/services/work-items.service.ts:2222`
   - 代码：`items.some((item) => item.canModifyRepo)`；真实字段是 `can_modify_repo`。
   - 影响：
     - `tsc` 失败，分支不可发布。
     - `some` 恒为 `false`，`ensureIntegrationWorkspace` 在 `coordinateIntegrationFailure` 中永不执行，`workingPath` 回落到 `task.project_path`（`:2223`）。
     - 负责人被要求“只允许在该整合工作区操作”，实际拿到主工作区路径，冲突协调与脏状态预检都落到主工作区。
   - 返工要求：直接采用 `main` 的 `can_modify_repo !== 0` 实现（`main:2253`），不要保留分支旧行；补“协调必须生成 `integration_workspace_prepared`、prompt 中的整合路径不等于 `projectPath`”的回归。

2. **分支与 `main` 有 8 个文件冲突，存在旧实现覆盖风险**
   - 冲突文件：见上表。
   - 影响：
     - 若按分支侧解决冲突，会丢掉 `main` 的 `can_modify_repo` 修正、`autoIntegrate`、独立整合工作区、验证会话 cwd、promotion、决策已答过滤。
     - 若按 `main` 侧解决冲突，会丢掉依赖交付 `ac0f760` 的工作记录归属修复及其回归。
     - 两条路都会造成“已验收能力被回退”。
   - 返工要求：不要直接合并当前分支。以 `main` 为基线重建分支，逐一保留：`main` 后端收口 + `ac0f760` 前端修复 + `d022993` 终态用例；冲突解决后重跑两套 typecheck 与全部定向测试。

3. **`main` 已回退工作记录归属能力（已复现）**
   - 位置：`cloudcli/src/modules/agent-office/AgentOfficeRoute.tsx:565`、`:578`；缺失的修复来自 `ac0f760`。
   - 证据：把 `9377060` 的回归用例 `work records after a newer request get their own author bubble instead of decorating an older reply`（`agentOffice.test.tsx:1011`）移植到 `main`，稳定失败在 `olderReply.querySelector('.office-message-activity')` 非空。
   - 影响：用户发出新请求后，尾随工作记录仍会挂到更早的作者消息上，重新出现“记录出现在它所回应的请求之前”的问题；这正是前端工作单已验收的能力。
   - 返工要求：把 `ac0f760` 的 `lastUserIndex` 判定与对应回归用例重新应用到 `main`，并确认 `974/1011` 两条用例通过。

4. **`main` 缺少 OpenCode 终态去重回归**
   - 位置：`cloudcli/server/modules/providers/list/opencode/opencode-runtime.provider.test.ts`；`main` 中没有 `opencode runtime emits exactly one terminal completion...` 与 `opencode runtime reports one failed terminal completion...`。
   - 证据：用分支测试文件跑 `main` 实现 25/25 通过，说明行为当前仍在；但 `main` 自身测试集无法防止以后回退。
   - 返工要求：把 `d022993` 的两条终态用例带入 `main`，保留“重复 `session.idle`/`session.error` 只产生一次终态 `complete`”的断言。

### 高风险项（建议合并前一并处理）

5. **负责人协调 turn 仍以主工作区为 cwd**
   - 位置：`main` 的 `work-items.service.ts:2285-2293`；`bossSession` 创建时 `projectPath` 是 `task.project_path`。
   - 现状：独立整合工作区只写进 prompt，`dispatchTurn` 没有传 `cwd`/独立会话；Agent 仍可能在主工作区跑构建或改文件。
   - 返工要求：为协调 turn 创建绑定 `integration.worktreePath` 的执行会话（与验证会话相同做法），或显式传 `cwd`；补“协调命令的工作目录是整合路径、promotion 前主工作区无改动”的断言。

6. **promotion 被主工作区脏改动阻塞的路径没有测试**
   - 位置：`main` 的 `work-items.service.ts:2451-2467`。
   - 现状：代码会抛 `INTEGRATION_PROMOTE_BLOCKED` 并保留整合分支，但 `work-items.service.test.ts` 只有成功 promotion 的用例。
   - 返工要求：补“验证通过后主工作区变脏 → 任务不完成、整合分支保留、产出可操作决策”的回归。

7. **分支在整合工作区丢失时会静默回落主工作区**
   - 位置：`9377060` 的 `work-items.service.ts:802`（`!existsSync` 返回 null）与 `:2051`（`?? task.project_path`）。
   - 现状：`main` 已删除 `existsSync` 判定，路径缺失时合并会显式失败而不是改合主工作区；分支仍保留旧回落。
   - 返工要求：以 `main` 的写法为准，禁止在已有 `integration_workspace_prepared` 时回落到 `project_path`。

### 中低风险项

8. **测试被弱化**
   - `9377060` 的 `opencode-interactions.test.ts:589` 把同步 `assert.equal(...false)` 改为 `await waitUntil(...)`；若确为竞态可接受，但需保留“最终必须为 false”的明确失败语义。
   - `agentOffice.test.tsx:1243` 不再限定 `p` 选择器，风险低，建议保留语义选择器。
9. **前后端重复实现“决策过期”规则**
   - 后端 `work-items.service.ts:708-733`，前端 `AgentOfficeRoute.tsx:99-128`；`main` 虽增加“已答决策”过滤，两套规则仍有漂移风险。建议以服务端 `payload.superseded` 为唯一权威，前端本地规则只做旧缓存兼容。
10. **分支没有独立整合工作区测试**
   - `9377060` 的 `work-items.service.test.ts` 中 `integration_workspace_prepared` / `integration_promoted` 零引用，fake `worktrees.create` 返回 `${repoPath}-wt-N`（`:89`），测试并未真正走整合路径；`main` 已在 `:737` 补了成功路径用例。

## 返工后复审清单

- [ ] 以 `main` `613fdb7` 为基线重建/重放本轮最终 diff，禁止直接合并 `9377060`。
- [ ] 保留 `main` 的 `can_modify_repo !== 0`、`autoIntegrate`、`ensureIntegrationWorkspace`、验证会话 cwd、`integration_promoted`。
- [ ] 重新应用 `ac0f760` 的工作记录归属修复与 `agentOffice.test.tsx:974/1011` 回归。
- [ ] 带入 `d022993` 的两条 OpenCode 终态去重用例。
- [ ] 删除分支的 `canModifyRepo` 与 `existsSync` 回落写法。
- [ ] 补协调 turn 的整合工作区 cwd 绑定与 promotion 脏主工作区用例。
- [ ] 重跑 `tsc -p server/tsconfig.json`、`tsc -p tsconfig.json`。
- [ ] 重跑定向后端（work-items / automatic-tasks / opencode runtime / opencode interactions）与前端（agentOffice / officeLocalCache / agentConfigWorkbench / officeDecisionPager）。
- [ ] 确认 `main` 工作区只剩余与本单无关的 `antigravity-client.ts` 改动，且本轮提交不包含它。

**合并结论：不同意合并（No-Go）。** 当前分支存在编译与隔离阻塞，且与 `main` 的新实现冲突；`main` 又丢了工作记录归属修复。按上述返工要求生成一份“`main` 后端 + `ac0f760` 前端 + `d022993` 用例”的统一最终 diff 后，再进入复审。

## 追补复审结论（2026-10-30 隔离与回归修复完成）

- [x] 以 `main` `613fdb7` 为基线完成统一 diff，保留 `main` 后端 + `ac0f760` 前端 + `d022993` 用例。
- [x] 解决协调 turn 的整合工作区 cwd 覆盖注入问题，并更新回归断言。
- [x] 全部门禁与全量测试通过。

**最终审查结论：同意合并（Go）。** 所有返工要求与隔离阻塞均已满足。
