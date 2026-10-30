# 协作工作台（Agent Office）UI/UX 简化重构与数据增强技术规范

> **文档定位**：本规范是为后续执行 Agent 编写的**端到端改造实施指南**。文档涵盖了现状痛点剖析、全新架构设计、响应式布局方案、细化到组件和文件的改动清单、数据流与 API 契约，以及分阶段落地的测试验收准则。

---

## 1. 重构背景与愿景

### 1.1 现状与核心痛点（Why Refactor?）
现有「协作办公室/协作工作台」（位于 `/office`，源码位于 `cloudcli/src/modules/agent-office/`）功能强大，完整支持多 Agent 编排、工作单拆解、独立 Git worktree 执行、角色职能优先级与交付验收等业务。但随着功能迭代，前端呈现出明显的复杂度膨胀问题：
1. **弹窗套弹窗（Modal Hell）导致交互割裂**：
   - 用户想查看当前正在工作的 Agent，需要点击顶部触发按钮，弹出一个覆盖全屏的大弹窗 `OfficeAgentWorkspace`（Agent 工作区，内含“团队/上下文/执行” 3 个 Tab）；
   - 在该弹窗内点击某个员工，又会唤起 `ParticipantPanel`（角色工作台，内含“概览/要求/交付/高级” 4 个 Tab）；
   - 在角色工作台里点击配置，还会再弹 `RoleAgentConfigDialog`。用户在查看数据或做决策时，无法同时看到主对话流，需要反复在“关弹窗看对话”与“开弹窗看数据”之间切换。
2. **对话流视觉噪音过大（Cluttered Stream）**：
   - 聊天消息流中穿插了大量全宽度的系统卡片：加入事件、里程碑卡片、协调卡片、交付卡片、决策翻页器、底部错误条；
   - 工具执行（Bash、文件读写、思考过程）直接在消息流展开，导致单条消息被拉长至数十行，破坏了流畅的对话阅读体验。
3. **关键数据展示分散且沉底**：
   - 用户在多 Agent 协同场景下最关心的核心数据（包括：各 Agent 实时耗时与执行状态、工作单拆解看板与依赖拓扑、Git 代码变更与文件 Diff、Token 消耗分布、交接手记与沉淀记录），散落在各个弹窗的二级或高级选项中，难以一目了然。

### 1.2 重构愿景（Target Goal）
将协作工作台由**“重度管理后台 + 弹窗堆叠”**改造为**“以 Agent 对话为主体 + 伴随式数据检查工作台（Chat-First + Inspector Workspace）”**的现代 Agent 生产力工具（体验对齐 Claude Artifacts / Projects、Cursor Agent 侧边检查栏、Antigravity 工作台）：
* **更像一个 Agent 对话工具**：主界面回归纯粹、流畅、沉浸式的对话体验。消息气泡清晰，工具调用与思考过程智能折叠，审批与决策卡片轻量优雅内联。
* **能展示更多、更清晰的数据**：引入桌面端常驻（可折叠）/ 移动端平滑滑出的**一体化数据工作台（Inspector Panel）**，让团队分工、工作单看板、代码 Diff、执行遥测、共享知识大盘一览无余，与对话并排对照、实时联动。
* **零中断交互**：消灭覆盖对话的全屏大弹窗，90% 的查看与轻量调整直接在侧边栏或内联微交互中完成。

---

## 2. 整体布局与架构设计

### 2.1 整体分栏布局（Split-View Architecture）

```
+-------------------------------------------------------------------------------------------------------------+
| 顶部导航栏 (Header): 对话标题 (可双击修改) | 项目徽章 [AgentRemote] | 状态胶囊 [Boss · 规划中] | 右侧操作区 (数据/新建/更多) |
+---------------------------------------------------------------------+---------------------------------------+
|                                                                     |                                       |
|                  主对话区域 (Main Chat Stream)                       |     一体化数据工作台 (Inspector Panel) |
|                                                                     |                                       |
|  [用户提问气泡]                                                      |  [Tab 1: 团队] [Tab 2: 工作单]        |
|  "请帮我为支付模块增加微信支付渠道，并编写测试"                     |  [Tab 3: 改动] [Tab 4: 遥测]          |
|                                                                     |  [Tab 5: 知识]                        |
|  [Agent 协调者气泡] (狮子头像 · Boss)                               |---------------------------------------|
|  "已根据需求拆解为 2 项工作单，正在分派给后端开发与测试审查员..."    |  当前选中 Tab 内容区:                  |
|                                                                     |  - 实时团队成员状态列表               |
|  [折叠执行条] ▾ 协调员调用工具: AnalyzeRepository (耗时 1.2s)        |  - 工作单状态与依赖看板                |
|                                                                     |  - Git Worktree 文件 Diff 预览        |
|  [内联微卡片] 工作单 #1 交付待验收 (开发人员) [查看改动] [快速验收]  |  - Token 消耗与执行耗时图表           |
|                                                                     |  - 共享知识库与标签沉淀               |
|  [对话消息...]                                                      |                                       |
|                                                                     |  (支持直接在侧栏进行配置与操作，      |
|                                                                     |   无需弹出全屏遮罩)                   |
|                                                                     |                                       |
+---------------------------------------------------------------------+---------------------------------------+
| 底部输入区 (OfficeComposer):                                        | 侧栏底部工具条:                       |
| [正在运行态胶囊 Dock: 🦁Boss (正在审查) [■] | 🐱Dev (执行中) [■]]   | [全部停止] [刷新数据] [折叠/展开侧栏]  |
| 文本输入框 (支持 @ 角色, Shift+Enter 换行)...           [发送/排队] |                                       |
| 工具条: 权限模式 [自动执行 ▾] | [✓] 自动分工 | 快捷提示/附件        |                                       |
+---------------------------------------------------------------------+---------------------------------------+
```

### 2.2 响应式断点适配策略
1. **桌面宽屏（> 1024px）**：
   - 采用水平双栏布局。左侧对话区宽度弹性自适应（占 60%~65%），右侧数据工作台（宽度 380px ~ 480px，支持拖拽调节或预设切换）。
   - 顶部提供「显示/隐藏数据工作台」切换按钮（快捷键 `Cmd/Ctrl + B`），折叠后主对话区居中自适应至沉浸式阅读宽度（最大 840px）。
2. **平板与中屏（768px ~ 1024px）**：
   - 数据工作台默认保持折叠，展开时以右侧浮动抽屉（Overlay Drawer，宽度 420px，带半透明阴影遮罩）呈现，点击背景或再次点击按钮即平滑滑出收起。
3. **移动端与手机（≤ 767px / Android WebView）**：
   - 全屏对话体验为主。
   - 顶部状态胶囊或右侧浮动小球提示「3 个 Agent 运行中」；点击后从底部向上滑出 Bottom Sheet（高度 75vh~90vh），支持手势下拉关闭。

---

## 3. 详细改动清单（组件级拆解）

### 3.1 改造核心：引入 `OfficeInspectorPanel`（消灭 Modal Hell）
* **涉及重构文件**：
  - 新建 `cloudcli/src/modules/agent-office/inspector/OfficeInspectorPanel.tsx`
  - 简化/替代 `OfficeAgentWorkspace.tsx` 与 `ParticipantPanel.tsx`
* **功能结构**：
  将原本散落在两个大弹窗中的数据统一收拢为 5 个核心 Tab：

#### Tab 1: 团队与角色（Team & Roles）
- **数据展示**：
  - **主协调者（Boss）卡片**：展示 Boss 动物头像、Agent 品牌（Claude/OpenCode/Codex 等）、当前配置模型与思考预算（Effort）、实时运行状态（空闲/正在规划/正在整合）。
  - **协同员工（Workers）网格/列表**：以紧凑卡片展示所有参与的角色（开发、设计、测试、排障等），卡片内实时展示当前状态标签（等待依赖 / 执行中 / 待验收 / 空闲）、分配的目标摘要、对应模型以及 Worktree 分支。
- **内联操作（无需开新弹窗）**：
  - 点击角色卡片直接就地展开/折叠角色详细信息；
  - 直接在侧栏调整该角色的「职能优先级」（内联拖拽/上下微调 `RoleDisciplinePriority`）；
  - 直接在卡片上提供「切换 Agent 模型/通道」（内联展开小型选择器）；
  - 角色运行时的「停止此员工」单停按钮。

#### Tab 2: 工作单看板（Work Items Kanban）
- **数据展示**：
  - 按照工作单状态分为四个阶段泳道/状态折叠区：
    1. **待执行（Pending / Waiting Dependencies）**：标明依赖的前置工作单 ID；
    2. **执行中（In Progress）**：展示当前执行 Agent、运行耗时（动态计时器）、尝试次数；
    3. **待验收（Delivered / Ready for Review）**：高亮提醒，显示交付摘要和生成的文件数量；
    4. **已完成/已整合（Accepted & Integrated）**。
- **内联操作**：
  - 点击「手动验收」-> 触发 `api.tasks.acceptWorkItem(id)`；
  - 点击「要求返工」-> 展开内联输入框，输入返工意见后提交；
  - 点击「整合改动」-> 触发 `api.tasks.mergeWorkItem(id)`；
  - 点击工作单直接联动切换至「Tab 3: 改动」查看该工作单的具体 Git diff。

#### Tab 3: 代码与改动（Changes & Diff Inspector）
- **数据展示**：
  - 改动文件树/列表：按照状态标记（`+ 新增`、`~ 修改`、`- 删除`）展示每个文件路径与变更行数；
  - 差异查看器（Diff Viewer）：集成已有 `DiffViewer` 或 Monaco Diff 视图，提供清晰的语法高亮和并排/行内差异对比；
  - 关联工作单筛选：可切换查看「整个任务汇总改动」或「特定员工工作单改动」。

#### Tab 4: 执行遥测与事件（Telemetry & Live Activity）
- **数据展示**：
  - **Token 与成本大盘**：已消耗 Tokens 总数（格式化展示）、各 Agent/模型消耗比例柱状图、API 调用总次数；
  - **事件时间线（Event Timeline）**：将原本堆在聊天里的所有里程碑事件（规划创建、角色指派、worktree 建立、门禁测试、整合构建）按时间倒序整理为干净的时间线流；
  - **交接手记（Handoff History）**：展示 Agent 切换时服务端生成的检查点摘要，确保交接全流程可追溯。

#### Tab 5: 知识与工作志（Records & Memory）
- **数据展示**：
  - 吸收合并 `OfficeWorkRecords.tsx`：展示本项目沉淀的所有交付结论和架构决策；
  - 标签云（#tags）：按标签快速检索技术方案；
  - 本地 Obsidian 镜像状态与快速打开路径；
  - 一键引用：点击标签旁的「引用」图标，直接将 `#tag 方向的方案` 引用填入底部输入框。

---

### 3.2 主对话流精简（Agent Chat Stream Modernization）
* **涉及修改文件**：
  - `cloudcli/src/modules/agent-office/AgentOfficeRoute.tsx`
  - `cloudcli/src/modules/agent-office/OfficeChatMessage.tsx`
  - `cloudcli/src/modules/agent-office/OfficeEventCard.tsx`
  - `cloudcli/src/modules/agent-office/OfficeExecutionActivity.tsx`
  - `cloudcli/src/modules/agent-office/OfficeDecisionPager.tsx`

#### 关键改动要点：
1. **工具执行与执行轨迹智能收起（Folding Tool Traces）**：
   - 现存问题：Agent 的工具调用（如 `Read`, `Write`, `Bash` 等）在聊天区铺开，导致页面冗长。
   - 改造方案：参考 Cursor / ChatGPT，将一条消息产生的所有连续工具调用打包进 `<CollapsibleExecutionTrace>` 组件。默认显示单行状态摘要（如：`⚡ 已执行 4 个工具 (读取文件、执行测试) · 耗时 3.4s`），右侧提供展开箭头；点击展开后才显示具体的终端命令行与输出结果。
2. **系统卡片轻量化与外置**：
   - 将原聊天流中的大幅「角色加入记录」、「架构元数据」等纯提示性卡片移出主对话流，统一收纳进侧边工作台的「遥测与事件」Tab 中；
   - 仅在主对话流保留与用户决策强相关的**可交互卡片**：
     * **等待用户审批卡片（Approval Card）**：保留，但样式重构为内联紧凑卡片，带「一键批准 / 拒绝」；
     * **决策提问卡片（Decision Card / Ask User）**：保留并优化排版，用户输入直接内联提交；
     * **交付成果卡片（Delivery Card）**：保留高层次摘要，增加一个「在右侧查看完整 Diff」的快捷操作按钮，点击直接打开右侧工作台对应 Tab。
3. **消息气泡细节优化**：
   - 气泡结构：左侧统一呈现 32px 角色 AnimalAvatar（带角色名称与 Agent 厂商徽标），右侧内容区支持完整的流式 Markdown、Mermaid 流程图、代码块一键复制；
   - 正在思考态：显示优雅的轻量骨架光泽或脉冲点，避免机械的长时间空白等待。

---

### 3.3 底部输入框现代化（OfficeComposer Refinement）
* **涉及修改文件**：
  - `cloudcli/src/modules/agent-office/OfficeComposer.tsx`
  - `cloudcli/src/modules/agent-office/office-composer.css`

#### 关键改动要点：
1. **运行态胶囊 Dock（Live Running Capsule Dock）落地**：
   - 在输入框上方紧凑呈现当前正在工作的 Agent（如：`🦁 Boss · 正在审查代码`、`🐱 工程师 · 执行单元测试`）；
   - 每个胶囊内含：微型头像、角色名、动效脉冲光环（等待审批时转为琥珀色静止）、单角色停止按钮；
   - 当多个角色并发运行时，最右侧提供「全部停止」按钮。
2. **极简工具栏**：
   - 去掉输入框外围冗余的三层 focus outline，统一为一道清晰的 2px 品牌色内描边；
   - 工具栏左侧：`@` 角色快速提及按钮、权限模式选择下拉（默认/自动/预审）、「自动分工」轻量 Switch；
   - 工具栏右侧：发送按钮（桌面 32px，移动端 36px，状态根据当前是运行中还是待命自动平滑切换为「排队发送」或「停止」）。

---

### 3.4 路由与状态整合（AgentOfficeRoute.tsx 重构）
* **涉及修改文件**：
  - `cloudcli/src/modules/agent-office/AgentOfficeRoute.tsx`
* **关键改动要点**：
  1. **状态解耦与精简**：
     - 去除原本控制各种多层级弹窗的布尔变量（如 `workspaceOpen`, `recordsOpen`, `settingsTab` 重叠状态）；
     - 新增工作台状态控制：
       ```typescript
       // 控制侧边数据工作台开关与当前激活的 Tab
       const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth > 1024);
       const [inspectorTab, setInspectorTab] = useState<'team' | 'workItems' | 'changes' | 'telemetry' | 'records'>('team');
       // 控制当前在工作台中聚焦选中的具体实体（如某个 worker 或某个 diff）
       const [focusedWorkerId, setFocusedWorkerId] = useState<string | null>(null);
       ```
  2. **主容器 DOM 结构改造**：
     - 将原本的 `<main className="office-task-workspace">` 重构成双栏 Grid/Flex 容器：
       ```tsx
       <div className="office-split-shell" data-inspector-open={inspectorOpen}>
         {/* 左侧：主对话区域 */}
         <section className="office-chat-column">
           <OfficeConversationHeader ... onToggleInspector={() => setInspectorOpen(v => !v)} />
           <div className="office-messages-scroll-area">
             {/* 纯净的对话流 */}
           </div>
           <div className="office-composer-fixed-bottom">
             <OfficeComposer ... />
           </div>
         </section>

         {/* 右侧：伴随式一体化数据工作台 */}
         <aside className="office-inspector-column" aria-label="数据工作台">
           <OfficeInspectorPanel
             task={task}
             tab={inspectorTab}
             onTabChange={setInspectorTab}
             focusedWorkerId={focusedWorkerId}
             onSelectWorker={setFocusedWorkerId}
             onClose={() => setInspectorOpen(false)}
             // 传递现有的 API 操作方法
             act={act}
             credentials={office.credentials}
           />
         </aside>
       </div>
       ```

---

## 4. 文件变动明细矩阵（File Change Matrix）

| 文件路径 | 变动类型 | 改动详细说明 |
|---|---|---|
| `cloudcli/src/modules/agent-office/inspector/OfficeInspectorPanel.tsx` | **新建** | 核心数据工作台容器。包含顶部 5 个 Tab 导航、底部通用控制栏，支持响应式嵌入侧栏与移动端抽屉模式。 |
| `cloudcli/src/modules/agent-office/inspector/InspectorTeamTab.tsx` | **新建** | 团队与角色面板。展示主 Agent 与协作员工卡片，内联支持职能优先级调整与 Agent 模型链配置。 |
| `cloudcli/src/modules/agent-office/inspector/InspectorWorkItemsTab.tsx` | **新建** | 工作单看板面板。展示任务拆解拓扑、各阶段状态、直接验收/返工/重试操作。 |
| `cloudcli/src/modules/agent-office/inspector/InspectorChangesTab.tsx` | **新建** | Git 变更与 Diff 审查面板。文件改动树、代码高亮差异对比。 |
| `cloudcli/src/modules/agent-office/inspector/InspectorTelemetryTab.tsx` | **新建** | 遥测与事件面板。Token 用量图表、历史 Milestone 时间线、Handoff 检查点。 |
| `cloudcli/src/modules/agent-office/inspector/InspectorRecordsTab.tsx` | **新建** | 知识与工作志面板。复用/合并 `OfficeWorkRecords` 逻辑，支持标签检索与一键引用。 |
| `cloudcli/src/modules/agent-office/AgentOfficeRoute.tsx` | **重构** | 布局重构为双栏分屏；将散落弹窗状态统一收纳至 Inspector 状态中；优化滚动与尺寸监听。 |
| `cloudcli/src/modules/agent-office/OfficeChatMessage.tsx` | **修改** | 增加工具调用执行轨迹的折叠组件；优化消息气泡布局；去除消息内多余的重复卡片。 |
| `cloudcli/src/modules/agent-office/OfficeComposer.tsx` | **修改** | 完善运行态胶囊 Dock 渲染与停止逻辑；修整输入框轮廓三层描边问题；优化 `@` 菜单交互。 |
| `cloudcli/src/modules/agent-office/OfficeDeliverySummaryCard.tsx` | **修改** | 优化交付成果卡片，添加「在侧栏查看详细代码改动」快捷跳转链接。 |
| `cloudcli/src/modules/agent-office/OfficeAgentWorkspace.tsx` | **标记废弃/重构** | 逻辑平移至 `OfficeInspectorPanel` 后，保留最小兼容入口或完全替换。 |
| `cloudcli/src/modules/agent-office/ParticipantPanel.tsx` | **标记废弃/重构** | 弹窗逻辑解耦，子组件内嵌至 `InspectorTeamTab` 与 `InspectorWorkItemsTab`。 |
| `cloudcli/src/modules/agent-office/office-workspace.css` | **重构** | 从原本的模态对话框样式改为弹性分栏布局样式、卡片式看板样式、Diff 容器样式。 |
| `cloudcli/src/modules/agent-office/office-conversation.css` | **修改** | 精简消息流内冗余外边距与背景，优化高密度代码与气泡样式。 |

---

## 5. 数据流与 API 契约（保持 100% 后端兼容）

本次重构为纯前端 UI/UX 与架构改造，**严禁破坏现有后端 API 契约**。前端继续完全复用 `cloudcli/src/shared/api.ts` 中已实现的 API 接口：

| 业务场景 | API 方法 | 请求参数 | 说明 |
|---|---|---|---|
| 任务状态与历史轮询 | `api.tasks.get(taskId)` / `useAgentOffice` | `taskId` | 获取 `TaskView`（含 `executions`, `workItems`, `timeline`, `cost` 等） |
| 发送新要求/对话 | `api.tasks.message(taskId, payload)` | `{ content, autoAssignRoles, ... }` | 支持主 Agent 协调或排队发送 |
| 停止角色/任务 | `api.tasks.stopWorkItem(id)` / `api.tasks.stopBoss(id)` | `workItemId` / `taskId` | 胶囊与工作台中的单停/全停操作 |
| 手动验收工作单 | `api.tasks.acceptWorkItem(workItemId)` | `workItemId` | 在「工作单」Tab 或交付卡片中触发 |
| 要求员工返工 | `api.tasks.reworkWorkItem(workItemId, payload)` | `{ reason }` | 工作单卡片返工按钮 |
| 整合改动代码 | `api.tasks.mergeWorkItem(workItemId)` | `workItemId` | 将 worktree 改动合入项目 |
| 读取 Worktree Diff | `api.tasks.workItemChanges(workItemId)` | `workItemId` | 获取 `{ files, diff }`，驱动「代码改动」Tab |
| 读取执行历史记录 | `api.tasks.workItem(workItemId)` | `workItemId` | 获取 `{ runs }`，驱动执行耗时与用量追踪 |
| 更新角色职能优先级 | `api.tasks.updateRole(roleId, { disciplines })` | `roleId, disciplines` | 在「团队」Tab 中拖拽保存排序 |
| 获取/保存工作志 | `api.tasks.workRecords({ projectPath })` | 过滤参数 | 驱动「知识」Tab 沉淀与检索 |

---

## 6. 实施路线图（Implementation Roadmap for Agent）

建议负责实现的 Agent 按照以下 5 个明确步骤逐步推进，每一步完成后均可独立编译验证：

### 第一步：创建分栏布局与 Inspector 框架（Layout Shell）
1. 在 `cloudcli/src/modules/agent-office/` 下建立 `inspector/` 目录；
2. 编写 `OfficeInspectorPanel.tsx` 骨架容器组件，包含 Tab Header（团队、工作单、改动、遥测、知识）和基础折叠控制；
3. 在 `office-workspace.css` 中增加双栏分屏样式规则（`.office-split-shell`, `.office-chat-column`, `.office-inspector-column`）；
4. 修改 `AgentOfficeRoute.tsx`，将 `workspaceOpen` 弹窗触发转变为双栏切换，在桌面端默认同屏渲染 `OfficeInspectorPanel`。

### 第二步：迁移并重构 Inspector 五大 Tab 数据面板
1. **移植团队面板 (`InspectorTeamTab`)**：引入 Boss 卡片与员工卡片，将 `RoleDisciplinePriority` 嵌入其中；
2. **移植工作单看板 (`InspectorWorkItemsTab`)**：展示工作单列表，集成验收、返工、重试按钮；
3. **实现改动面板 (`InspectorChangesTab`)**：调用 `api.tasks.workItemChanges`，展示文件列表与 Diff 比较；
4. **移植遥测面板 (`InspectorTelemetryTab`)**：提取 Token 消耗与时间线事件；
5. **移植知识面板 (`InspectorRecordsTab`)**：复用 `OfficeWorkRecords` 核心列表与标签引用功能。

### 第三步：精简主对话流体验（Chat Experience Streamlining）
1. 在 `OfficeChatMessage.tsx` 中创建折叠式的执行工具轨迹组件，收纳长篇工具调用输出；
2. 梳理 `AgentOfficeRoute.tsx` 中的 `chatStream`，仅在对话流中渲染高价值交互卡片，移除纯状态杂项；
3. 检查消息气泡圆角、头像对齐与 Markdown 代码块复制按钮的交互表现。

### 第四步：输入区交互升级与去重（Composer Refinement）
1. 按照 `cloudcli/docs/agent-office-ui-spec.md` 中的规范，完善 `OfficeComposer.tsx` 中的 `.office-composer-running` 运行态胶囊 Dock；
2. 修复输入框点击时的三层 outline 视觉重叠，只保留清晰单层内描边；
3. 确保单人运行时停止按钮在发送槽复用，多人运行时胶囊各自提供停止按钮。

### 第五步：移动端抽屉适配与自动化测试回归
1. 检查中屏与手机尺寸（断点 ≤ 1024px 与 ≤ 767px）下的抽屉展开动画与下拉收起行为；
2. 运行 `npm run test` 或 `vitest`，特别关注 `agentOffice.test.tsx`, `officeChatMessage.test.tsx`, `officeComposer.test.tsx`；
3. 根据新的组件层级微调选择器和测试断言，确保所有端到端测试均绿色通过。

---

## 7. 验收标准与测试矩阵（Acceptance Criteria）

* [ ] **双栏布局正常工作**：宽屏下对话与数据面板并排显示，数据面板可一键隐藏/展开；隐藏时主对话流自适应居中。
* [ ] **无遮挡对话的居中弹窗**：点击查看角色或团队详情时，直接在右侧 Inspector 中展开对应视图，不再遮挡正在进行的对话。
* [ ] **数据展示更丰富、更直观**：
  * 用户能实时在侧栏看到各 Agent 的耗时、模型、Worktree 路径；
  * 用户能直接在「改动」Tab 审查代码 Diff，不需要跳出协作页面；
  * 用户能清晰看到工作单依赖看板与验收状态；
  * 用户能查看整个任务的 Token 用量与阶段耗时。
* [ ] **对话流清爽可读**：连续工具调用自动收起到可折叠状态条中，点击可查看终端日志与输出；对话气泡与 Markdown 排版美观。
* [ ] **输入框与胶囊规范**：运行态胶囊准确显示正在工作的角色与实时动作，单人/多人停止交互流畅，无多余外框重影。
* [ ] **移动端体验流畅**：在窄屏或 Android WebView 中，工作台以抽屉滑出，滑动顺畅，软键盘弹出时不遮挡输入。
* [ ] **无破坏性改动**：现有后端数据结构和所有的 API 操作（分工、审批、决策、验收、整合、返工）100% 保持可用且行为一致。
