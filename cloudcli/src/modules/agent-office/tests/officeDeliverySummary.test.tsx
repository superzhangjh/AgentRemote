import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';

import { OfficeDeliverySummaryCard } from '@/modules/agent-office/OfficeDeliverySummaryCard';
import type { OfficeDeliverySummary } from '@/shared/types';

const members: OfficeDeliverySummary['members'] = [
  {
    workItemId: 'item-a',
    roleId: 'role-a',
    roleName: '后端工程师',
    title: '导出接口',
    goal: '开发导出 PDF 和 Excel 接口',
    status: 'accepted',
    summary: '已实现导出接口并补充单测',
    files: ['M server/routes/export.ts', 'A server/tests/export.test.ts'],
    tests: 'npm test server/tests/export.test.ts 通过',
  },
  {
    workItemId: 'item-b',
    roleId: 'role-b',
    roleName: '前端工程师',
    title: '导出按钮',
    goal: null,
    status: 'accepted',
    summary: '已接入导出操作',
    files: ['M src/pages/reports.tsx'],
    tests: null,
  },
  {
    workItemId: 'item-c',
    roleId: 'role-c',
    roleName: '测试工程师',
    title: '导出回归',
    goal: null,
    status: 'accepted',
    summary: '补充导出场景回归用例',
    files: ['A tests/export.test.ts'],
    tests: null,
  },
  {
    workItemId: 'item-d',
    roleId: 'role-d',
    roleName: '文档工程师',
    title: '导出说明',
    goal: null,
    status: 'accepted',
    summary: '更新导出使用说明',
    files: [],
    tests: null,
  },
];

const summary: OfficeDeliverySummary = {
  goal: '支持导出全部报表',
  validation: {
    status: 'passed',
    summary: '全部门禁通过',
    gates: [
      { command: 'npm test', result: 'passed' },
      { command: 'npm run build', result: 'passed' },
    ],
  },
  members,
};

test('delivery report shows only three feature cards and hides the rest behind one fold', () => {
  const { container } = render(<OfficeDeliverySummaryCard summary={summary} />);
  expect(screen.getByLabelText('成果交付汇总')).toBeTruthy();
  expect(screen.getByText('本次完成')).toBeTruthy();
  expect(screen.getByText('已验证通过 · 4 项功能')).toBeTruthy();
  expect(screen.getByText('全部门禁通过')).toBeTruthy();

  const directFeatures = container.querySelectorAll('.office-delivery-features > .office-delivery-feature');
  expect(directFeatures).toHaveLength(3);
  expect(directFeatures[0].hasAttribute('open')).toBe(false);
  expect(screen.getByText('导出接口')).toBeTruthy();
  expect(screen.getAllByText('已实现导出接口并补充单测').length).toBeGreaterThan(0);
  expect(screen.getByText('查看其余 1 项功能')).toBeTruthy();

  const hidden = container.querySelectorAll('.office-delivery-more-features .office-delivery-feature');
  expect(hidden).toHaveLength(1);
  expect(hidden[0].textContent).toContain('导出说明');
});

test('expanded features describe the change without exposing file paths or command logs', () => {
  const { container } = render(<OfficeDeliverySummaryCard summary={summary} />);
  const feature = container.querySelector('.office-delivery-feature')!;
  feature.setAttribute('open', '');
  expect(feature.textContent).toContain('开发导出 PDF 和 Excel 接口');
  expect(feature.textContent).toContain('已实现导出接口并补充单测');
  expect(feature.textContent).toContain('改动 2 个文件');
  expect(screen.queryByText(/server\/routes\/export\.ts/)).toBeNull();
  expect(screen.queryByText('npm test')).toBeNull();
  expect(screen.getByText('改动 4 个文件 · 门禁 2/2 通过')).toBeTruthy();
});

test('the original request stays folded until the reader asks for it', () => {
  const { container } = render(<OfficeDeliverySummaryCard summary={summary} />);
  const source = container.querySelector('.office-delivery-source')!;
  expect(source.hasAttribute('open')).toBe(false);
  expect(source.textContent).toContain('支持导出全部报表');
  expect(screen.getByText('查看原始需求')).toBeTruthy();
});

test('failed validation is visible while feature cards keep the same compact hierarchy', () => {
  const { container } = render(<OfficeDeliverySummaryCard summary={{
    ...summary,
    validation: {
      status: 'failed',
      summary: '构建失败，已保留交付分支',
      gates: [{ command: 'npm run build', result: 'failed' }],
    },
  }} />);
  expect(screen.getByText('本次交付')).toBeTruthy();
  expect(screen.getByText('验证未通过 · 4 项功能')).toBeTruthy();
  expect(container.querySelector('.office-delivery-report-badge')?.getAttribute('data-state')).toBe('failed');
  expect(screen.getByText('改动 4 个文件 · 门禁 0/1 通过')).toBeTruthy();
});
