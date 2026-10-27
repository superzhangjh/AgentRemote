# OpenCode 剩余上下文修复（2026-10-13）

由 audit_gaps worker 完成，主代理负责后续构建部署。

- 根因：OpenCode session 的累计 token 被当作当前上下文用量；模型 catalog 的实际 context 容量被丢弃。
- 修复：累计 `used` 继续供工作单、任务和角色计量使用。新增 `contextUsed` 取最近有效 assistant 请求用量（包括输入、缓存、输出与推理），忽略尚未完成的全零/非法用量；`total` 来自该请求实际模型的 catalog `limit.context`，缺失时保留未知。
- 实时链路：每个有效 assistant snapshot 推送 context budget；同一 message 的重复 snapshot 不累加成本。结束时 session 累计计量不会覆盖最近上下文。服务缓存与 WebSocket 保留两个字段，顶部共享 hook 优先使用 `contextUsed`。
- 没有修改 Codex/Claude 的既有计量行为；没有执行历史任务或新模型调用。

## 验证

- `npx tsx --tsconfig server/tsconfig.json --test server/modules/providers/tests/provider-token-usage.service.test.ts server/modules/providers/tests/opencode-sessions.test.ts server/modules/providers/tests/opencode-models.test.ts server/modules/providers/list/opencode/opencode-runtime.provider.test.ts`：55/55 通过，0 skipped，exit 0。
- `npx vitest run src/shared/tests/sessionTokenUsage.test.tsx`：2/2 通过，exit 0。
- `npm run typecheck`：exit 0。
- `npm run lint`：exit 0；现存 React 等 warnings 保留。
- 相关文件 `git diff --check`：通过。
- 用一致 SQLite 备份副本和只读 OpenCode API 验证 source：普通聊天 `used=43,626,096`、`contextUsed=373,838`、`total=1,000,000`，剩余 `626,162`。

仍需主代理统一构建、部署后复查 3002 API；本 worker 未部署、提交或推送。无设备连接，因此仍未声称 APK 真机完整验收。

## 主代理部署复查

- 最终 `npm run build` 通过，前端全量 103 文件、720 测试通过。
- 备份：`~/.agent-remote/preview-backup-context-fix-20261013-122220`；检查没有运行任务后更新前后端并重启 3002。
- 部署后真实 API 返回 200：`used=43,626,096`、`contextUsed=373,838`、`total=1,000,000`，剩余 `626,162`。
- 普通聊天仍是 idle，549 条历史消息、0 读取错误；3001、3002 健康检查通过。
- 域名 `/office` 返回最新 `index-BDp12p4X.js` 与 `index-DOzmO--V.css`。
- 无需更新 APK 壳；重新打开 3002 连接或刷新页面即可加载新 UI。

- 最终后端全量 `npm test`：680 项，679 通过、0 失败、1 跳过（既有真实 rollout fixture 缺失），exit 0。
