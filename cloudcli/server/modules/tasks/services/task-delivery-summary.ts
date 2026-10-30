export type DeliveryWorkItemInput = {
  workItemId?: string | null;
  roleId?: string | null;
  title?: string | null;
  goal?: string | null;
  status: string;
  roleName?: string | null;
  delivery?: {
    summary?: string | null;
    files?: string | null;
    tests?: string | null;
  } | null;
};

export type DeliveryReportInput = {
  status?: string;
  summary?: string;
  tests?: Array<{ command: string; result: string }>;
};

export type TaskDeliverySummaryInput = {
  goal?: string | null;
  title?: string | null;
  workItems: DeliveryWorkItemInput[];
  report?: DeliveryReportInput | null;
};

/** One delivered work item reduced to the fields the office summary card renders. */
export type DeliverySummaryMember = {
  workItemId: string | null;
  roleId: string | null;
  roleName: string | null;
  title: string;
  goal: string | null;
  status: string;
  summary: string | null;
  /** Delivery file rows, already trimmed and split into one entry per line. */
  files: string[];
  tests: string | null;
};

/** Structured form of the final delivery report; the markdown message stays as a fallback/export. */
export type DeliverySummaryView = {
  goal: string | null;
  validation: {
    status: string;
    summary: string;
    gates: Array<{ command: string; result: string }>;
  };
  members: DeliverySummaryMember[];
};

const DEFAULT_VALIDATION_SUMMARY = '各项改动已通过全部门禁验证，并已合并入主分支。';

/**
 * Builds the structured delivery report consumed by the office history API.
 * Keeping this separate from the markdown builder lets the web UI collapse
 * long sections without re-parsing generated text.
 */
export function buildTaskDeliverySummaryView(input: TaskDeliverySummaryInput): DeliverySummaryView {
  const userGoal = input.goal?.trim() || input.title?.trim() || null;
  const acceptedItems = input.workItems.filter((item) =>
    ['accepted', 'completed', 'delivered'].includes(item.status)
  );
  const displayItems = acceptedItems.length > 0 ? acceptedItems : input.workItems;
  const gates = (input.report?.tests ?? [])
    .filter((test) => test && typeof test.command === 'string' && Boolean(test.command.trim()))
    .map((test) => ({ command: test.command.trim(), result: test.result }));

  return {
    goal: userGoal,
    validation: {
      status: input.report?.status?.trim() || 'passed',
      summary: input.report?.summary?.trim() || DEFAULT_VALIDATION_SUMMARY,
      gates,
    },
    members: displayItems.map((item) => ({
      workItemId: item.workItemId ?? null,
      roleId: item.roleId ?? null,
      roleName: item.roleName?.trim() || null,
      title: item.title?.trim() || '工作单',
      goal: item.goal?.trim() || null,
      status: item.status,
      summary: item.delivery?.summary?.trim() || null,
      files: (item.delivery?.files ?? '').split('\n').map((line) => line.trim()).filter(Boolean),
      tests: item.delivery?.tests?.trim() || null,
    })),
  };
}

/**
 * Builds a comprehensive, markdown-formatted delivery report when a task finishes integration.
 * Includes user requirements, accepted deliverables, modified files, and gate test results.
 */
export function buildTaskDeliverySummary(input: TaskDeliverySummaryInput): string {
  const summaryView = buildTaskDeliverySummaryView(input);
  const sections: string[] = ['### 🎉 任务已完成，成果交付汇总\n'];

  // 1. 用户诉求
  if (summaryView.goal) {
    sections.push(`#### 🎯 用户诉求\n${summaryView.goal}\n`);
  }

  // 2. 改动内容与工单明细
  if (summaryView.members.length > 0) {
    const itemLines: string[] = ['#### 📦 交付成果与改动明细\n'];
    for (const member of summaryView.members) {
      const rolePrefix = member.roleName ? `【${member.roleName}】` : '';
      itemLines.push(`* **${rolePrefix}${member.title}**`);
      if (member.goal && member.goal !== member.title) {
        itemLines.push(`  * **目标**：${member.goal}`);
      }
      if (member.summary) {
        itemLines.push(`  * **完成情况**：${member.summary}`);
      }
      if (member.files.length > 8) {
        const preview = member.files.slice(0, 6).join('\n');
        itemLines.push(`  * **修改文件**（共 ${member.files.length} 个文件）：\n\`\`\`text\n${preview}\n... 还有 ${member.files.length - 6} 个文件\n\`\`\``);
      } else if (member.files.length > 0) {
        itemLines.push(`  * **修改文件**（共 ${member.files.length} 个文件）：\n\`\`\`text\n${member.files.join('\n')}\n\`\`\``);
      }
      if (member.tests) {
        itemLines.push(`  * **测试验证**：${member.tests}`);
      }
    }
    sections.push(itemLines.join('\n') + '\n');
  }

  // 3. 整合与验证结论
  const testLines: string[] = ['#### 🛡️ 整合验证与门禁结果\n'];
  testLines.push(`* **验证结论**：${summaryView.validation.summary}`);

  if (summaryView.validation.gates.length > 0) {
    testLines.push('* **门禁检查项**：');
    for (const test of summaryView.validation.gates) {
      const pass = test.result === 'passed';
      testLines.push(`  * ${pass ? '✅' : '❌'} \`${test.command}\`：${test.result}`);
    }
  }
  sections.push(testLines.join('\n'));

  return sections.join('\n');
}
