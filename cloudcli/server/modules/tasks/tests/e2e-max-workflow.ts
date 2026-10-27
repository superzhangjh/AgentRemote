import assert from 'node:assert';

const BASE_URL = 'http://127.0.0.1:3001';

async function request(path: string, options: RequestInit = {}, token?: string): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> ?? {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function run() {
  console.log('🚀 开始全链路端到端自动化验证 (User: max)...');

  // 1. 用户登录
  console.log('\n[1/6] 验证 max 账号认证...');
  const loginRes = await request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'max', password: '123456' }),
  });
  assert.strictEqual(loginRes.status, 200, `Login failed: ${JSON.stringify(loginRes.data)}`);
  const token = loginRes.data.token;
  console.log('  ✔ 登录成功，Token 已获取');

  // 2. 检查 Provider 和 API Profiles
  console.log('\n[2/6] 读取 Agent Provider 与 API Key 凭证列表...');
  const profilesRes = await request('/api/providers/credential-profiles', {}, token);
  assert.strictEqual(profilesRes.status, 200);
  const profiles = profilesRes.data?.data ?? [];
  console.log(`  ✔ API Key 凭证数量: ${profiles.length}`);

  // 3. 配置全局模型优先级链 (多 Agent 优先级排序)
  console.log('\n[3/6] 配置全局默认多 Agent 优先级链...');
  const globalChain = [
    { provider: 'codex', model: null, credentialId: null, fastMode: false },
    { provider: 'opencode', model: null, credentialId: null, fastMode: false },
  ];
  const patchDefaultRes = await request('/api/tasks/default-agent', {
    method: 'PATCH',
    body: JSON.stringify({
      agents: globalChain,
    }),
  }, token);
  assert.strictEqual(patchDefaultRes.status, 200, `Set default-agent failed: ${JSON.stringify(patchDefaultRes.data)}`);
  
  // 验证持久化
  const getDefaultRes = await request('/api/tasks/default-agent', {}, token);
  assert.strictEqual(getDefaultRes.status, 200);
  const defaultAgent = getDefaultRes.data.data;
  assert.strictEqual(defaultAgent.provider, 'codex');
  assert.strictEqual(defaultAgent.agents?.length, 2);
  assert.strictEqual(defaultAgent.agents[0].provider, 'codex');
  assert.strictEqual(defaultAgent.agents[1].provider, 'opencode');
  console.log('  ✔ 全局默认 Agent 优先级链已成功配置并持久化');

  // 验证角色自动继承全局链
  console.log('\n[4/6] 验证角色自动继承全局默认优先级链...');
  const rolesInitialRes = await request('/api/tasks/roles', {}, token);
  assert.strictEqual(rolesInitialRes.status, 200);
  const initialBoss = rolesInitialRes.data.data.find((r: any) => r.kind === 'boss');
  assert(initialBoss, 'Boss role not found');

  // 先确保恢复为继承全局默认
  await request(`/api/tasks/roles/${encodeURIComponent(initialBoss.roleId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ useDefaultAgent: true }),
  }, token);

  const rolesRes = await request('/api/tasks/roles', {}, token);
  assert.strictEqual(rolesRes.status, 200);
  const roles = rolesRes.data.data;
  const boss = roles.find((r: any) => r.kind === 'boss');
  assert(boss, 'Boss role not found');
  assert.strictEqual(boss.provider, 'codex');
  assert.strictEqual(boss.agents?.length, 2);
  console.log('  ✔ Boss 角色已自动继承全局优先级链 [Codex -> OpenCode]');

  // 4. 为特定角色单独配置多个 Agent 优先级链
  console.log('\n[5/6] 为特定角色单独配置多 Agent 优先级链...');
  const customRoleChain = [
    { provider: 'opencode', model: null, credentialId: null, fastMode: false },
    { provider: 'codex', model: null, credentialId: null, fastMode: false },
  ];
  const updateRoleRes = await request(`/api/tasks/roles/${encodeURIComponent(boss.roleId)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      agents: customRoleChain,
    }),
  }, token);
  assert.strictEqual(updateRoleRes.status, 200, `Update role failed: ${JSON.stringify(updateRoleRes.data)}`);

  // 重新获取角色列表确认独立优先级
  const rolesRes2 = await request('/api/tasks/roles', {}, token);
  const updatedBoss = rolesRes2.data.data.find((r: any) => r.roleId === boss.roleId);
  assert.strictEqual(updatedBoss.provider, 'opencode');
  assert.strictEqual(updatedBoss.agents?.length, 2);
  assert.strictEqual(updatedBoss.agents[0].provider, 'opencode');
  assert.strictEqual(updatedBoss.agents[1].provider, 'codex');
  console.log('  ✔ Boss 角色已成功单独配置专属优先级链 [OpenCode -> Codex]');

  // 5. 创建多项目协作任务与对话全链路
  console.log('\n[6/6] 验证任务创建、中间层协议与群聊消息流...');
  const projectsRes = await request('/api/projects', {}, token);
  const projects = Array.isArray(projectsRes.data) ? projectsRes.data : (projectsRes.data?.data ?? []);
  const project = projects[0];
  if (!project) {
    console.log('  ⚠ 无法获取项目，跳过任务创建');
    return;
  }
  console.log(`  ✔ 选取测试工程: ${project.displayName} (${project.projectId})`);

  const createAutoRes = await request('/api/tasks/auto', {
    method: 'POST',
    body: JSON.stringify({
      projectId: project.projectId || project.id,
      goal: '端到端全链路对话与架构自检任务',
      title: '自检任务',
      permissionMode: 'acceptEdits',
      projectPaths: [project.projectPath || project.fullPath || '/Users/zhangjianhong/project/AgentRemote'],
    }),
  }, token);
  assert.strictEqual(createAutoRes.status, 201, `Create task failed: ${JSON.stringify(createAutoRes.data)}`);
  const createdTask = createAutoRes.data.data;
  console.log(`  ✔ 自动分工任务已创建成功: taskId=${createdTask.taskId}`);
  assert(!createdTask.title.includes('【多项目协作路径】'), 'Title contaminated!');

  // 获取任务详情与群聊历史
  const taskDetailRes = await request(`/api/tasks/${createdTask.taskId}`, {}, token);
  assert.strictEqual(taskDetailRes.status, 200);
  const historyRes = await request(`/api/tasks/${createdTask.taskId}/history`, {}, token);
  assert.strictEqual(historyRes.status, 200);
  console.log('  ✔ 任务详情与群聊历史消息接口校验通过');

  // 发送一条群聊消息（运行时引导消息，Boss 正在规划时可无缝接收）
  const sendMsgRes = await request(`/api/tasks/${createdTask.taskId}/message`, {
    method: 'POST',
    body: JSON.stringify({
      content: '请检查系统各个模块的通信与模型配置健康状态。',
      mode: 'steer',
    }),
  }, token);
  assert.strictEqual(sendMsgRes.status, 200, `Send message failed: ${JSON.stringify(sendMsgRes.data)}`);
  console.log('  ✔ 群聊消息发送成功，中间层 Envelope 包装通过');

  console.log('\n🎉 所有端到端 API 链路与群聊流程全部顺利跑通！');
}

run().catch((err) => {
  console.error('\n❌ 自动化验证失败:', err);
  process.exit(1);
});
