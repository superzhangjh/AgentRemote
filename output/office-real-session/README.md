# 真实会话验证（2026-10-11）

在3002测试服务通过Playwright手机视口执行真实会话，没有模拟模型回复。使用隔离目录 ~/.agent-remote/real-session-fixture，未修改业务代码。

## 模型与任务

- GLM：用户配置“移动端glm max”，实际模型 agentremote-api/glm-5。
- OpenCode：AgentRemote CLI实例，实际模型 opencode-go/mimo-v2.6-pro。
- 项目：4f879ff6-316f-4686-bfc3-afbecf4c9aee。
- 单人任务：c8113d98-520d-4e98-85fa-224714dd3c04。
- 团队任务：3274e76a-e77a-4eeb-acec-d4f78670c60f。

## 通过链路

1. GLM自动规划单人任务并真实回复；同会话切换OpenCode并续聊。
2. 主角色运行中输入区显示停止，停止后保留草稿并成功续聊。
3. GLM自动拆分两位角色并发；单独停止研究员，测试员继续；研究员重新分配OpenCode后两人均交付。
4. 只读交付经Boss真实审查完成；记录delivery_review，未运行构建和测试。
5. 网页上传33字节文本附件；GLM申请external_directory及read两次权限，网页批准均HTTP200；最终真实回答42。

修复实测发现：标准SDK与Desktop审批协议混用导致权限等待卡住；只读交付错误强制运行命令；停止/交接竞态及运行状态、滚动同步；旧内部整合指令污染用户气泡。

## 证据

- glm-browser.json、opencode-browser.json、team-browser.json、lifecycle-browser.json：真实POST结果。
- attachment-browser.json记录上传和第一项审批；attachment-resume-browser.json记录第二项审批。首段脚本因检查只查input、不查context主动停止，没有批准无关操作；核对context的唯一附件路径后继续。
- attachment-result.png：真实回答42；solo-stop-compact.png：压缩视口停止/草稿；team-reassigned.png：单角色重新分配。
- 审批截图可能包含弹层过渡动画；最终布局以office-run-ui静态审批检查为准。

浏览器使用127.0.0.1:3002访问同一测试服务；公开Tailscale域名HTTP检查200，自动化浏览器通过该域名受环境代理502影响。未声称Android真机验收。

## 聊天室作者与评估消息复验

- 新真实GLM任务：388d1894-d936-4b2a-80e2-ba363a416fd1。实际公开评估描述互补的调研/测试视角及独立分工，两个只读员工交付后由Boss审查并完成。POST createAuto201、integrate200，见v4-browser.json、v4-history.json及v4系列截图。
- 已有混合GLM/OpenCode会话：history品牌集合包含glm及opencode。用户消息作者为我、无Agent标识；390px视口气泡左侧间距73px、右侧0（相对消息行）。见v4-history-browser.json和v4-historical-chat.png。
- 委派展开展示真实goal，可直接打开对应员工工作台；审批、停止和重新分配保留，技术记录默认折叠。
- 全量前端675通过、后端653通过/1跳过；类型检查、lint、完整构建通过。手机4视口84状态检查无失败。

## 头像角标与跟随模型复验（2026-10-12）

真实3002浏览器只读访问混合GLM/OpenCode历史及角色编辑：21个品牌角标与头像右/下边缘距离均0px，作者名称旁无重复图标；“我”的气泡无品牌。跟随默认角色编辑保持“跟随模型 · glm-5”。截图v5-avatar-chat.png、v5-avatar-workbench.png、v5-follow-model-editor.png；POST记录为空，未修改用户配置或新增模型调用。

模型继承通过隔离数据库与真实服务路径测试验证：固定模型保留、同Agent默认变化传播、不同凭据/实例不串用、新任务实际prepareTarget采用有效模型、metadata编辑不固化跟随关系、GLM裸模型名/prefix匹配。界面由office_running_ui完成，模型逻辑由office_run_backend完成，主代理完成全量验证、部署及浏览器检查；无政策阻碍。
