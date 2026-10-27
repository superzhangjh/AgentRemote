# 办公区输入区、运行态胶囊与工作记录 UI 规范

状态：只读调研产出，基于 2026-10-27 的 `cloudcli` 工作区（HEAD `587c9f7`，`AgentOfficeRoute.tsx` 等文件带未提交改动）。本文件是设计/交互规范，**不包含任何 `.tsx` / `.css` 源码改动**。行号以本次调研时的文件为准，实现时以「选择器 + 组件符号」为准，行号仅作定位辅助。

适用范围：`cloudcli/src/modules/agent-office/` 下的办公室会话页（`/office/:taskId`）与新任务页（`/office/new`），桌面浏览器与 Android WebView。

---

## 0. 结论摘要

1. **输入框“双层选中”是三层叠加**，不是两层：全局 `:focus-visible` 的 2px outline、`office-conversation.css` 的 `:focus` 描边 + 2px 柔光、`office-composer.css` 的 `:focus` 描边 + 3px 柔光。文本输入框在 Chromium/WebKit 中**始终匹配 `:focus-visible`**，所以鼠标点击也会出现 outline —— 这是“点一下输入框就多出一圈”的直接成因。最终只保留**一道 2px 内描边**。
2. **运行态胶囊**放在 `.office-composer` 内部、输入框之上（`office-composer-options` 之后、`office-composer-mention-wrap` 之前），桌面横排换行、移动端单行横滑；头像 24px（与团队行同尺寸），脉冲环 2s、只有一层；单人运行时**不**在胶囊内放停止，停止交给发送槽复用位，多人运行时每个胶囊各带一个 24px 图标停止。
3. **发送按钮当前 38px 视觉直径偏大**，目标：桌面 32px、移动 36px，图标 18px，触控热区用透明伪元素补到 44×44，视觉不放大；停止态复用同一尺寸/形状，仅换色。
4. **工作记录抽屉**存在“错误态 + 空态同屏”“失败无重试”“失败后仍展示上次数据”“标签筛选零结果显示全局空态”四类错乱；消息下方工作记录存在“同一份内容打印两遍”“工具调用与结果各算一条”“失败只在展开后可见”“同一组件两套皮肤（24px vs 32px 高）”四类错乱。
5. `office.css:175–179` 与 `office.css:1465–1514` 的 `office-live-executions` / `office-jelly-*` 系列、`office-composer.css:95` 的 `.office-composer-running`、`office-composer.css:75` 的 `.office-retry-icon` 目前**无任何 TSX 引用**，属于死样式；胶囊不要复活 jelly 的浮动 + 背板模糊视觉。

---

## 1. 输入框上方的运行态胶囊

### 1.1 位置与容器

- 挂载点：`OfficeComposer.tsx` 的 `<form className="office-composer">` 内，紧跟 `{options && <div className="office-composer-options">…}`（`OfficeComposer.tsx:246`）之后、`<div className="office-composer-mention-wrap">`（`:255`）之前。理由：位于 textarea 之上，不挤压工具栏；`@` 提及列表从 textarea 顶部向上弹出（`office-composer.css:107`），胶囊在它上层，`z-index` 不需要调整。
- 复用容器 class：`.office-composer-running`（`office-composer.css:95`，当前无引用）。把它从“一行文字”升级为 dock 容器，**不要**新增 `office-jelly-*` 命名。
- 新胶囊 class：`.office-composer-running > .office-running-capsule`，头像包裹 `.office-running-capsule-avatar`，状态文字 `.office-running-capsule-status`，停止 `.office-running-capsule-stop`。

| 项 | 桌面（>900px） | 平板/窄屏（≤900px） | 手机（≤600px） |
| --- | --- | --- | --- |
| dock 布局 | `display:flex; flex-wrap:wrap; align-items:center; gap:8px` | 同桌面 | `flex-wrap:nowrap; overflow-x:auto; scroll-snap-type:x proximity` |
| dock 内边距 | `0 0 8px`（与输入框间距 8px） | 同桌面 | `0 0 6px` |
| dock 最大高度 | `112px`，超出 `overflow-y:auto` | `112px` | 单行，`overflow-y:hidden` |
| 胶囊间距 | 8px | 8px | 6px |
| 胶囊最大宽度 | `min(100%, 420px)` | `min(100%, 380px)` | `min(82vw, 320px)` |
| 滚动条 | 无 | 无 | 隐藏（`scrollbar-width:none`) |

**折叠规则**：正在运行的角色 > 4 个时，只渲染前 3 个胶囊 + 一个 `.office-running-capsule.is-overflow`（文案「另有 N 个角色在运行」，点击打开团队面板 `setConversationView('team')`）。禁止出现第 5 个胶囊，否则移动端会把输入框挤出首屏。

### 1.2 单个胶囊

| 参数 | 值 | 说明 |
| --- | --- | --- |
| 尺寸 | 高 `36px`，`min-height:36px`；宽 `fit-content` | 与 `.office-auto-assign-switch`（32px）同一节奏，不抢输入框 |
| 内边距 | `4px 10px 4px 4px` | 左侧 4px 让 24px 头像贴边，形成胶囊“咬合”感 |
| 圆角 | `999px` | 胶囊形 |
| 背景 | `var(--office-surface)`（浅色 `#f7f9fd` / 深色 `#1e2a3c`） | 与 `--office-paper` 输入框形成一层浅差 |
| 描边 | `1px solid var(--office-line)` | 不使用阴影；jelly 的 `box-shadow` + `backdrop-filter` 不采用 |
| 文字色 | 名称 `var(--office-ink)`，状态 `var(--office-muted)` | 名称 `12px/1.2`、`font-weight:650`；状态 `11px/1.2` |
| 名称截断 | `max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap` | 长角色名不换行，避免胶囊高度抖动 |
| 名称与状态分隔 | 一个 `·`，左右各 4px | 单行呈现，如「Boss · 正在审查」 |
| 状态文本 | `max-width:180px`，单行省略 | 手机端 `max-width:120px` |
| 过渡 | `background-color 160ms ease, border-color 160ms ease` | 悬停只变背景 `var(--office-soft)`，不做位移动画 |

**内容顺序（从左到右）**：头像（24px，带脉冲环）→ 角色名 → `·` → 状态（含 12px 旋转图标）→ 停止按钮（条件出现）。

### 1.3 头像与脉冲环

- 复用 `AnimalAvatar`（`modals/AnimalAvatar.tsx`），`size={24}`，与团队行 `AgentOfficeRoute.tsx` 中 `size={24}` 完全一致；`role` / `agent` 直接取 `runningTargets` 里对应 `OfficeMentionOption` 的字段，保证胶囊头像与 `@` 列表、团队面板同一个人同一张脸。
- 包裹层 `.office-running-capsule-avatar { position:relative; display:inline-flex; width:24px; height:24px; flex:none; }`。
- 脉冲环用包裹层的 `::after`，**只有一层**：

```css
.office-running-capsule-avatar::after {
  content: '';
  position: absolute;
  inset: -3px;
  border-radius: 50%;
  border: 1.5px solid color-mix(in srgb, var(--office-accent) 70%, transparent);
  animation: office-running-pulse 2s cubic-bezier(0.24, 0, 0.38, 1) infinite;
  pointer-events: none;
}
@keyframes office-running-pulse {
  0%   { transform: scale(0.92); opacity: 0.85; }
  70%  { transform: scale(1.16); opacity: 0; }
  100% { transform: scale(0.92); opacity: 0; }
}
```

| 参数 | 值 |
| --- | --- |
| 环宽 | 1.5px（1200× 屏上不糊） |
| 环色 | `var(--office-accent)` 70% 透明（深色主题自动跟随 `#68a4ff`） |
| 扩散范围 | 0.92 → 1.16（24px 头像即 22 → 28px），不超出胶囊 4px 内边距 |
| 周期 | 2s，`cubic-bezier(0.24,0,0.38,1)`，`infinite` |
| 静止态（等待审批） | 去掉动画，环固定 `opacity:.6`、颜色 `#a9732f`（与 `.office-team-row[data-state=waiting]` 同色） |

> 脉冲环表达“正在工作”，不是装饰。**等待审批/等待用户回答时不得脉冲**，否则用户会误以为 Agent 仍在跑。

### 1.4 状态文案与数据来源

- 数据来源：`runningTargets`（`AgentOfficeRoute.tsx:603`，即 `activeTargets.filter(o => o.running)`）。不要另建轮询。
- 状态优先级：`等待审批` > `正在审查/整合` > `执行工具：<toolName>` > `正在思考` > `正在处理任务`。可直接复用 `liveExecutingMap` 的 `status` 字符串（`AgentOfficeRoute.tsx` 内 `statusDesc` 计算处），但胶囊只取**最后一段**语义，不显示 provider/模型，避免 11px 文字里塞三段信息。
- 排序：Boss 在前，其余按 `participants` 原顺序（与团队面板一致）。
- 生命周期：`running=true` 出现，`running=false` 后**下一帧**移除，退出过渡 ≤ 160ms（`opacity + translateY(2px)`），不做高度动画，避免挤压输入框。

### 1.5 停止按钮（胶囊内）

| 项 | 值 |
| --- | --- |
| 视觉尺寸 | 24×24，`border-radius:50%`，透明背景 |
| 触控热区 | 32×32（`::before { inset:-4px }`），桌面鼠标不额外放大视觉 |
| 图标 | `Square`，14px（`stroke-width` 默认） |
| 常态 | 图标色 `var(--office-muted)` |
| 悬停/聚焦 | 背景 `#fee2e2`、图标 `#b91c1c`；`:focus-visible` 用 `outline:2px solid var(--office-accent); outline-offset:2px` |
| 禁用 | `opacity:.45`，`cursor:default` |
| 无障碍 | `aria-label="停止 {角色名}"`，`title` 同文案 |

**出现规则（避免双入口）**：

- 只有 1 个角色在运行：胶囊内**不渲染**停止按钮，停止入口留在发送槽（见 §3.1 复用规则）。
- ≥2 个角色在运行：发送槽恢复为发送/排队发送，每个胶囊各带一个停止按钮，只停该角色对应的 `workItemId`。
- 从 `/office/new` 进入的新任务页没有运行角色，胶囊整体不渲染（`OfficeComposer` 不接收 `runningLabel` 时不显示）。

### 1.6 动效与 `prefers-reduced-motion`

- 已有全局规则 `office-conversation.css:129`：`.office-root *` 在 reduce 下 `animation:none !important; transition:none !important`。这意味着**降级后脉冲环会完全静止且不可见地“消失”**，必须显式补静态样式：

```css
@media (prefers-reduced-motion: reduce) {
  .office-running-capsule-avatar::after {
    animation: none;
    opacity: .6;
    transform: none;
  }
  .office-running-capsule { transition: none; }
}
```

- 旋转图标 `.office-composer-spin` 在 reduce 下同样被停掉（`office-composer.css:92` 已单独处理过一次）。胶囊状态位在 reduce 下用**静态圆点**（6px，`var(--office-accent)`）替代旋转图标，不要留一个不转的“加载圈”。
- 胶囊出现/消失只做透明度，不做 `scale`，键盘用户与 reduce 用户的布局完全一致。

### 1.7 与既有“消息内进度条”的关系

- `.office-inline-progress-strip`（`OfficeChatMessage.tsx` 内、消息气泡下方）继续保留，用于把状态**挂在具体消息**上；胶囊是**输入区上方的常驻全局态**。
- 同一角色的同一句状态文案不得在两处同时出现：消息内显示细节（`执行工具：Read`），胶囊显示角色级摘要（`Boss · 正在执行工具`）。实现时给两处不同数据源即可，不需要去重逻辑。

---

## 2. 工作记录两处界面

### 2.1 员工工作志抽屉（`OfficeWorkRecords.tsx`）

#### 信息层级

| 层级 | 内容 | 视觉 |
| --- | --- | --- |
| L0 抽屉头 | 「员工工作志」+ 副标题「交付自动归档 · 标签沉淀为技术手册」+ 关闭 | `padding:12px 16px`，底部 1px `var(--office-line)`，标题 15px/650，副标题 11px muted |
| L1 记忆库设置 | 「Obsidian 库」+ 路径输入 + 保存 + 状态说明 | 卡片 `padding:12px`，圆角 12px，1px line，背景 `var(--office-paper)` |
| L2 标签筛选 | 「全部 · N」+ 每个标签「#tag · n」+ 引用 | 胶囊行，`gap:6px`，高度 28px |
| L3 记录卡 | 标题 + 时间 / 元信息 / 折叠详情 / 标签 / 笔记路径 | 卡片 `padding:13px`，`gap:7px`，圆角 `var(--office-card-radius)`=16px |
| L4 详情 | 执行摘要 / 改动文件 / 验证结果 | `<details>` 汇总 12px accent，`pre` 11px/1.55 等宽 |

尺寸沿用 `office.css:868–898`：抽屉 `width:min(calc(100vw - 32px), 720px)`、`max-height:min(92dvh, 860px)`；body `padding:14px 16px 20px`；卡片间距 10px。手机（≤600px）改为 `width:100vw; max-height:92dvh; border-radius:16px 16px 0 0`，header 关闭按钮热区补到 44×44。

#### 错误态规则（必须实现）

- **R1 互斥**：抽屉正文只允许一个状态：`error | loading | empty | ready`。当前代码是三个独立布尔量（`OfficeWorkRecords.tsx:81` 错误、`:82` 加载、`:101` 空态）并列，`error` 且 `records` 为空时会**同时**渲染「加载失败」与「还没有工作志」。改为单一状态机后可根除。
- **R2 失败不得与空态同时出现**：错误块出现时隐藏标签行、空态、记录列表；只保留抽屉头与错误块（记忆库设置可保留，但必须带自己的错误位）。
- **R3 必须给重试入口**：错误块内右侧「重试」按钮（32px 高、胶囊形、`var(--office-accent)` 描边），点击调用现有的 `read()`；重试期间按钮禁用并显示 `.office-composer-spin`，文案「重试中…」。
- **R4 错误分域**：列表读取失败与保存库路径失败**不能共用一个 `error`**（当前 `:46` 与 `:66` 都写同一状态，导致保存路径失败时列表上方弹出“列表加载失败”样式）。拆成 `listError` 与 `settingsError`，告警渲染在各自 section 内。
- **R5 失败后不展示旧数据**：`read()` 失败时清空 `records/tags`（当前成功才 `setRecords`，失败会保留上一次打开抽屉的列表，视觉上像“加载成功但有黄色告警”）。如需保留，必须给列表加「上次加载于 HH:mm」的降级标记，二者选一，默认清空。
- **R6 空态三分**：`records.length === 0` → 「还没有工作志」；`filter` 非空且 `visibleRecords.length === 0` → 「该标签下暂无记录」+「查看全部」按钮；搜索/接口返回空但已有筛选 → 不得复用全局空态文案。
- **R7 加载态不整块替换**：首次加载显示 3 条骨架卡（高度 88px、圆角 16px、`var(--office-surface)`），不要在加载时把记忆库设置一起抽走，否则抽屉高度跳动 120px 以上。

#### 当前显示错乱项（可核对）

| 编号 | 位置 | 现象 |
| --- | --- | --- |
| D1 | `OfficeWorkRecords.tsx:81` + `:101` | 错误告警与「还没有工作志」同屏 |
| D2 | `:81` | 错误块没有重试入口，只能关掉抽屉重开 |
| D3 | `:42–48` | 失败时 `records` 保留上次结果，错误态下仍渲染旧卡片 |
| D4 | `:72` + `:101` | 选中标签无匹配时显示全局空态文案，与上方激活标签矛盾 |
| D5 | `:66` + `:81` | 保存 Obsidian 路径失败复用列表 `error`，位置和语义都错 |
| D6 | `:82–83` | 加载中整块替换，记忆库设置消失，抽屉高度跳变 |
| D7 | `:92` | 读取失败后 `settings===null` 仍显示「尚未读取配置。」，与错误态重叠 |
| D8 | `:78` + `office.css:871` | 关闭按钮是文本 `×`，只有 `min-width:36px`，实际热区高度约 24px，手机难点中；缺少 `title` |

### 2.2 消息下方工作记录折叠（`OfficeExecutionActivity.tsx`）

#### 信息层级

| 层级 | 内容 | 视觉 |
| --- | --- | --- |
| L0 折叠条 | `Terminal` 12px + 「工作记录 · N 条 · X 秒」+ 展开箭头 | 收起 24px 高、`padding:0 8px`、圆角 6px、11px；展开 28px 高、满宽、圆角 8px 顶 |
| L1 条目行 | 图标 + 标题（思考/工具·状态）+ 参数预览 + 时间 | 26px 高，11px，行间 1px `#f1f5f9` |
| L2 详情 | 工具入参 / 正文 / 工具结果 | `pre` 11px/1.45，`max-height:180px`，圆角 4px |

尺寸沿用 `office-message-activity.css`；但必须与 `office-conversation.css:81–84` 的覆盖合并成一套（见 M5）。

#### 错误态规则

- **E1 失败可见于折叠态**：外层折叠条文案追加「· M 失败」，并给 `data-state="failed"`（红色 `#c24151`，与 `office-event-card[data-tone=failed]` 同色）。当前失败只在展开后的内层 `summary` 变红。
- **E2 失败不得与“已返回”并存**：`toolResult.isError` 为真时标题只显示「失败」，不再拼接「已返回」；成功但无结果时显示「已返回」。
- **E3 不得重复打印同一段内容**：一条 `tool_result` 当前会渲染 `content` 与 `toolResult.content` 两个 `pre`（`:73–75`），当两者相同时内容出现两遍。规则：`content` 与 `toolResult.content` 相等（或 `toolResult` 存在）时只渲染结果块；入参块仅在 `toolInput` 存在时渲染。
- **E4 计数语义**：`N 条` 应为**步骤数**（一个 `tool_use` 与其 `tool_result` 合并为一步），否则「工作记录 · 12 条」实际只有 6 次工具调用。合并后按 `toolName` + 相邻时间窗配对；无法配对时再按原始条数计，并在 tooltip 说明。
- **E5 空态不渲染**：`messages.length === 0` 返回 `null`（现状已满足，保持不变）。
- **E6 时间跨天**：折叠条内的 `time` 只显示 `HH:mm`；当消息跨越 0 点（同一任务执行超过一天）时加日期前缀 `MM-DD HH:mm`，只在跨天时出现，避免平时变长。

#### 当前显示错乱项

| 编号 | 位置 | 现象 |
| --- | --- | --- |
| M1 | `OfficeExecutionActivity.tsx:73–75` | 同一份工具结果打两遍（`content` 与 `toolResult.content`） |
| M2 | `:50` + `:52` | `tool_use` 与 `tool_result` 各算一条，条数虚高一倍 |
| M3 | `:64` | 失败只在内层 `data-state`，外层折叠条无任何红色提示 |
| M4 | `:57` + css | 失败标题已含「失败」，再用红色，语义重复；成功但无结果仍显示「已返回」 |
| M5 | `office-message-activity.css` vs `office-conversation.css:81–84` | 同一组件两套皮肤：收起高度 24 vs 32、圆角 6 vs 4、背景 `#f8fafc` vs `var(--office-surface)`、边框有 vs 无 |
| M6 | `OfficeChatMessage.tsx:170–179` + `office-conversation.css:80` | `.office-message-executing-indicator` 被 `display:none`，三个「正在处理」圆点仍在 DOM 里 |
| M7 | `OfficeExecutionActivity.tsx:71` | 只有 `HH:mm`，跨天执行时全部同形，无法判断先后 |
| M8 | 展开时 `width:100%` | 收起 `fit-content`、展开满宽，展开瞬间整行宽度跳变 |

> 两处界面的共同约束：**失败是状态，不是颜色**。任何“失败”必须同时具备：文字（失败/错误）、可识别的颜色、以及一个重试或跳转入口；只变红不算完成。

---

## 3. 输入区与按钮体系

### 3.1 发送 / 停止按钮

| 参数 | 桌面（>900px） | 手机（≤600px） | 依据 |
| --- | --- | --- | --- |
| 视觉直径 | **32px** | **36px** | 当前 38px（`office-composer.css:55`）比工具栏 36px 还大，是“发送按钮过大”的来源；32 与 32px 工具栏按钮同高，36 保留拇指舒适度 |
| 图标 | `ArrowUp` 18px | `ArrowUp` 18px | 当前 22px 在 38px 里偏满 |
| 圆角 | 50% | 50% | 圆形主操作，保持 |
| 触控热区 | **44×44** | **44×44** | 视觉 32 + `::before { inset:-6px }`；36 + `inset:-4px`。热区不占布局 |
| 背景 | `#2563eb` | `#2563eb` | 统一由新增局部变量 `--office-send-bg` 承载（dark：`#3b82f6`），替换散落的硬编码 |
| 悬停 | `#1d4ed8` | 同 | 保持 |
| 禁用 | `opacity:.45` | 同 | 保持 |
| 过渡 | `background-color 150ms ease` | 同 | 只过渡颜色，不做 `transform` |
| 停止态 | 同尺寸、同圆角、同图标槽 | 同 | `background:#c0453f`（沿用 `office-composer.css:97`），图标 `Square` 18px |

**停止态复用规则**：停止不是另一颗按钮，是发送槽的**配色变体**——`className="office-composer-send office-composer-stop"`（现有结构 `OfficeComposer.tsx:280` 已如此）。规则：

1. 只有“运行中 + 草稿为空 + 无附件 + 非录音”时才切换为停止（现有 `showStop`，`:148` 保持不变）。
2. 切换时**尺寸、位置、热区完全不变**，只换背景色与图标，避免按钮“跳一下”。
3. 停止态点击后进入 `is-pending`：图标换成 `.office-composer-spin`，`disabled`，宽度不变。
4. 停止只作用于 `runningTargets[0]`（现有 `stopRole(...)` 行为）；多人运行时用胶囊内的逐个停止（§1.5），避免“点一次全停”。

### 3.2 textarea 单层聚焦方案

#### 成因（三层，逐处核对）

| 层 | 文件:行 | 声明 | 特异性 |
| --- | --- | --- | --- |
| ① 全局键盘焦点环 | `office.css:61–62` | `.office-root input:focus-visible, .office-root textarea:focus-visible { outline:2px solid var(--office-accent); outline-offset:2px }` | (0,2,1) |
| ② 会话页覆盖 | `office-conversation.css:87–88` | 基础 `border:1px solid var(--office-line); border-radius:10px`；`:focus { border-color:var(--office-accent); box-shadow:0 0 0 2px var(--office-soft) }` | (0,3,1) |
| ③ 组件默认 | `office-composer.css:10` / `:12` | 基础 `border:1px solid transparent; border-radius:16px; outline:none`；`:focus { border-color:#3b82f6; box-shadow:0 0 0 3px rgba(59,130,246,.1) }` | (0,2,1) |

叠加结果：②在特异性上赢过③，所以实际边框是 `--office-accent` + `0 0 0 2px var(--office-soft)` 柔光；①的 outline 依然生效（**textarea 聚焦恒匹配 `:focus-visible`**，鼠标点击也算），于是出现“1px 描边 + 2px 柔光 + 2px 外描边”的三道边。`:focus` 与 `:focus-visible` 同时命中，就是“双层选中”的来源。

> 备注：返工说明里提到的 `office-composer.css` 第 14–15 行在当前工作区对应第 12 行（`:focus` 单行写法），规则内容一致。

#### 最终方案（只保留一道 2px 内描边）

```css
/* 唯一实现位置：office-composer.css，替换 :10 与 :12 两条规则 */
.office-root .office-composer textarea {
  border: 1px solid var(--office-line);
  border-radius: 12px;
  background: var(--office-surface);
  box-shadow: none;
  outline: none;
}
.office-root .office-composer textarea:focus,
.office-root .office-composer textarea:focus-visible {
  border-color: var(--office-accent);
  background: var(--office-paper);
  outline: 2px solid var(--office-accent);
  outline-offset: -2px;   /* 内描边：与 1px 边框重叠成一条 2px 环 */
  box-shadow: none;
}
```

- 保留的是**一条 2px 内描边**（键盘/鼠标一致），删除 `office-conversation.css:88` 的 `box-shadow` 与 `border-color` 覆盖，删除 `office-composer.css:12` 的 `box-shadow` 与 `#3b82f6`。
- 该规则特异性 (0,3,1)，高于 `office.css:61–62` 的 (0,2,1)，**无需修改全局规则**，其他 input/textarea 的键盘焦点基线不受影响。
- `outline-offset:-2px` 保证描边画在盒子内，不撑高、不与相邻工具栏重叠，也不产生“第二圈”。
- 对比度：`#1764d9` 对 `#f7f9fd` ≈ 6.1:1，满足 3:1 的非文本对比度要求。
- 统一几何：圆角 12px（替代 16 / 10 的冲突）、`border` 恒为 1px（避免聚焦时整体位移 1px）、字号 14px（当前 composer 15px / conversation 14px 二选一，取 14px 与对话正文一致）。

### 3.3 尺寸与自适应

| 项 | 桌面 | 手机 |
| --- | --- | --- |
| textarea 最小高 | 48px | 48px |
| textarea 最大高 | 144px（现有自动增高上限，`OfficeComposer.tsx:140` 同步保留） | 120px |
| textarea 内边距 | `10px 14px` | `10px 12px` |
| composer 外边距 | `14px 22px`（`office-conversation.css:86`） | `10px 12px max(10px, env(safe-area-inset-bottom))` |
| composer 上边框 | `0`（容器已有 1px） | 保留 `1px solid var(--office-line)` |
| 底部安全区 | 无 | `max(10px, env(safe-area-inset-bottom))`（现有 `office-composer.css:1`、`office-conversation.css:118`，不改） |

### 3.4 工具栏

| 项 | 当前 | 目标 |
| --- | --- | --- |
| 左组顺序 | 图片 → 附件 → 语音 → 角色 → 权限 | 不变（高频在前） |
| 图标按钮视觉 | 36×36（`min-width/min-height`） | 桌面 32×32、手机 36×36；热区统一 44×44（`::before`） |
| 图标尺寸 | 19px | 18px |
| 左组间距 | 5px | 6px |
| 左右组间距 / 行内边距 | 8px / `padding-top:6px` | 8px / 6px（不变） |
| 右侧 | 自动分工开关（32px）+ 发送（38px） | 开关 32px + 发送 32/36px，垂直居中对齐，间距 8px |
| 权限菜单摘要 | `min-height:36px` | 32px（手机 36px），图标 16px，≤600px 隐藏文字只留图标（现有规则 `office-conversation.css:123–125` 保留） |
| 换行 | `.office-composer-options` 已 `flex-wrap:wrap` | 工具栏**不换行**；≤360px 时隐藏「角色」文字按钮（保留权限图标），保证 5 个控件不溢出 |

按钮可访问性：所有图标按钮必须有 `aria-label` + `title`（现状图片/附件/语音已满足，新增停止按钮同样要求）。

---

## 4. 可复用 class 与需删除的死样式

### 4.1 可直接复用

| class / 变量 | 位置 | 用途 |
| --- | --- | --- |
| `.office-composer` / `-options` / `-toolbar` / `-tools` / `-submit-actions` | `office-composer.css:1–13` | 输入区骨架，胶囊插在 `-options` 与 textarea 之间 |
| `.office-composer-send` / `.office-composer-stop` | `office-composer.css:55–56, 97` | 发送/停止同一槽位 |
| `.office-composer-spin` | `office-composer.css:91–92` | 发送、重试、胶囊状态共用旋转 |
| `.office-composer-status` / `[role=alert]` | `office-composer.css:80–81` | 行内错误，替换胶囊内的错误展示 |
| `.office-animal-avatar`（`AnimalAvatar`） | `modals/AnimalAvatar.tsx` | 胶囊头像，`size={24}` |
| `.office-role-avatar` / `.office-team-row` | `office.css:128–141` | 头像叠放与运行态文字色的既有口径 |
| `.office-alert` / `.office-empty` | `office.css:98–111` | 工作记录的失败块与空态 |
| `.office-records-*` / `.office-record-*` | `office.css:868–898` | 抽屉全部几何参数 |
| `.office-message-activity` / `.office-work-record` | `office-message-activity.css` | 消息内折叠的两级结构 |
| `--office-ink/muted/line/paper/surface/accent/soft/control-radius/card-radius/card-shadow/menu-shadow` | `office.css:2–15` | 唯一色值来源，禁止新增硬编码蓝色/灰色 |
| `--office-send-bg`（**新增**） | `office.css` 根变量 | 发送按钮填充，浅色 `#2563eb`，`.dark` 下 `#3b82f6` |

### 4.2 需删除的死样式（无 TSX 引用，已用 `grep -rn` 全量核对）

| 文件:行 | 选择器 | 说明 |
| --- | --- | --- |
| `office.css:175–179` | `.office-live-executions`、`.office-live-execution`、其子元素 | 旧“消息内实时执行”样式，无任何引用；胶囊不要复活它 |
| `office.css:1465–1514` | `.office-live-executions.office-jelly-capsule-dock`、`.office-live-execution.office-jelly-capsule`、`.office-jelly-avatar-wrap`、`.office-jelly-pulse-ring`、`.office-jelly-details`、`.office-jelly-lead`、`.office-jelly-tuning`、`.office-jelly-status-text`、`.office-jelly-actions`、`.office-jelly-btn` | 整套浮空胶囊（含 `office-jelly-float` 1497–1500、`office-jelly-ring` 1503）无引用；其渐变、`backdrop-filter`、浮动位移与新规范冲突 |
| `office-composer.css:95` | `.office-composer-running` | 无引用；**保留选择器名**改造为 dock 容器（§1.1），但删除现有 4 条声明 |
| `office-composer.css:75` | `.office-retry-icon` | 无引用，`RotateCcw` 已直接写在按钮里 |
| `office-conversation.css:80` | `.office-root .office-message-executing-indicator { display:none }` | 对应的三个 `office-executing-dot` 节点仍在 `OfficeChatMessage.tsx:170–179`；要么删节点要么恢复可见，不要保留“渲染但隐藏” |

删除时注意：`office.css:1465` 的注释「Jelly Capsule Floating Dock above Composer」与 `:1516`「Role Kind Pills」之间是整块，删到 `:1514` 为止，不要动 `:1516` 之后的分组。

---

## 5. 验收自检清单

- [ ] 胶囊位于输入框上方，桌面横排换行、≤600px 单行横滑，>4 个折叠为 3 + 「另有 N 个」。
- [ ] 胶囊高 36px、圆角 999px、头像 24px、脉冲环 1.5px/2s/cubic-bezier(0.24,0,0.38,1)，等待审批时静止且转琥珀色。
- [ ] 单人运行无胶囊内停止；多人运行每个胶囊有 24px 图标停止（热区 32），发送槽逻辑不冲突。
- [ ] `prefers-reduced-motion` 下脉冲环变为静态环、状态位变静态圆点，布局不变。
- [ ] 发送按钮桌面 32 / 手机 36，热区 44，停止态同尺寸仅换色。
- [ ] 输入框聚焦只有一道 2px 内描边；鼠标与键盘表现一致；无 1px 位移。
- [ ] 工作志抽屉：失败态不出现空态、有重试、失败后不显示旧数据、标签零结果用专属文案、保存库路径错误不冒充列表错误。
- [ ] 消息内工作记录：一条工具调用只占一条、结果不重复打印、失败在外层折叠条可见、跨天显示日期。
- [ ] 死样式按 §4.2 行号范围删除，构建后无未使用选择器告警。
