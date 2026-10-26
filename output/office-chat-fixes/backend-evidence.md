# 3002 普通聊天：后端只读检查与修复

检查对象：`/Users/zhangjianhong/.cloudcli/preview.db`，以 SQLite `mode=ro` / `-readonly` 打开。服务运行目录为 `/Users/zhangjianhong/.agent-remote/preview-runtime`，端口 3002。没有重启服务、修改现场数据库、重试历史任务，也没有启动用户任务或外部模型请求。

## 持久记录

- 任务：`89f50923-a1e1-49db-884d-1520e10ab920`，标题「普通聊天」。
- 主执行：`506c7d96-1906-4e26-b448-95661f0fdc10`，OpenCode，任务状态 `active`。
- 事件 121：`user_message`，UTC `2026-10-12 17:25:31`，用户最新十项功能需求已经保存，`autoAssignRoles=true`。
- 事件 122：`auto_task_created`，同一时刻，已记录本轮可用角色目录。
- 事件 123 / 124：自动规划在 UTC `17:25:31` 开始，`17:26:07` 失败，错误 `PROJECT_AGENT_BUSY`。
- 事件 125 / 126：第二次规划在 UTC `17:27:19` 开始，`17:27:53` 再次失败，错误同上。
- 该任务共有 0 张工作单，运行工作单数量也是 0。

## 原因与处理

1. 用户消息没有丢失。SQLite `CURRENT_TIMESTAMP` 存 UTC 裸时间，原投影使用 `Date.parse` 按上海本地时间解释，相对 provider ISO UTC 时间被排早 8 小时。现在任务时间轴及补录聊天时间带明确 UTC 时区。
2. 自动规划完成后，旧检查把刚结束的规划会话本身也计入项目并发；OpenCode bridge 的 busy 帧可能尚未清除，导致自身阻塞。现在 managed terminal event 清除自身外部 busy，solo 最终分配检查排除刚结束的 planner，同时仍检查其他实际项目执行。
3. 后续复杂需求原先交给旧全能执行者会话规划。现在自动分工使用当前负责人配置，规划指令明确对跨模块实现、界面设计、后端调查及验证使用相应职责分工。
4. 进度和产出的工作单记录为空与 0 工作单一致。规划失败后没有真实员工交付，不能补造产出；前端应展示已有回复、规划评估和实际工作记录。
5. 修改角色 Agent 后，未来主执行及员工返工应用当前配置，必要时建立新的执行会话；旧会话、历史回复和工作尝试保留。每次实际执行记录 model / effort / fastMode，并用毫秒 startedAt 区分同会话同一秒内的不同轮次。没有保留快速模式字段的旧记录返回 null。
6. 新增 `TaskView.isRunning`，取实际主执行、scheduler 及员工活动，不以残留 integration 时间轴事件判断仍在执行。

## 验证

后端相关 6 组回归共 111 项通过、0 失败。覆盖 UTC 排序、同会话执行参数快照、planner 自身 busy 与其他真实并发、角色配置生效、未解决审批阻止迁移、员工返工应用新参数，以及旧 switch 兼容与整合残留状态。完整测试日志：`/tmp/agentremote-office-backend-regression.log`。

本次修改尚未应用到运行中的 3002 preview runtime；构建、发布与服务重启由主代理统一处理，现场历史任务保持原状。
