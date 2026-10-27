import { useState } from 'react';

import type { TaskDiscipline, TaskRoleTemplate } from '@/shared/types';

/** Maximum ordered disciplines a role can claim, matching the server validation. */
const MAX_DISCIPLINES = 5;

/**
 * Standard role disciplines and their user-facing copy.
 *
 * Kept here because only this control renders the full catalog; work-item chips
 * use {@link taskDisciplineName} from the same file.
 */
const DISCIPLINES: ReadonlyArray<{ id: TaskDiscipline; name: string; definition: string }> = [
  { id: 'design', name: '设计', definition: '需求澄清、方案与接口、交互与视觉规范' },
  { id: 'implement', name: '开发', definition: '编码实现、模块集成、数据迁移' },
  { id: 'diagnose', name: '排障', definition: '复现问题、定位根因、修复缺陷' },
  { id: 'verify', name: '验证', definition: '测试设计、回归、验收' },
  { id: 'review', name: '审查', definition: '正确性、安全与可维护性审查' },
  { id: 'document', name: '文档', definition: '使用说明、技术文档、交付记录' },
  { id: 'research', name: '调研', definition: '现状调查、资料核实、选型比较' },
  { id: 'operate', name: '运维', definition: '构建、部署、监控与运行环境' },
];

/** One-click orders for the common execution focuses. */
const QUICK_PRESETS: ReadonlyArray<{ id: string; name: string; disciplines: TaskDiscipline[] }> = [
  { id: 'design-first', name: '设计主导', disciplines: ['design', 'implement', 'verify'] },
  { id: 'implement-first', name: '开发主导', disciplines: ['implement', 'verify', 'review'] },
  { id: 'diagnose-first', name: '排障主导', disciplines: ['diagnose', 'implement', 'verify'] },
  { id: 'verify-first', name: '验证主导', disciplines: ['verify', 'review', 'implement'] },
];

/** User-facing label for one discipline; unknown legacy values stay visible. */
function taskDisciplineName(discipline: string | null | undefined): string {
  return DISCIPLINES.find((entry) => entry.id === discipline)?.name ?? discipline ?? '';
}

/**
 * Used by ParticipantPanel to label a work item with its planned discipline.
 *
 * Renders nothing for legacy items so the workbench does not claim a
 * discipline the planner never assigned.
 */
export function DisciplineChip({ discipline }: { discipline: TaskDiscipline | null | undefined }) {
  if (!discipline) return null;
  return <span className="office-discipline-chip">{taskDisciplineName(discipline)}</span>;
}

type RoleDisciplinePriorityProps = {
  role: TaskRoleTemplate;
  disabled: boolean;
  /** Persists the whole order and resolves true when the server accepted it. */
  onSave: (disciplines: TaskDiscipline[]) => Promise<boolean>;
};

/**
 * Used by ParticipantPanel to edit a role's ordered work disciplines.
 *
 * The draft stays local until saved so reordering several entries produces one
 * request, and a failed save keeps the user's arrangement for a retry. The
 * parent remounts this control when the saved order changes.
 */
export function RoleDisciplinePriority({ role, disabled, onSave }: RoleDisciplinePriorityProps) {
  // The editable order; the parent remounts the control when the saved order changes.
  const [draft, setDraft] = useState<TaskDiscipline[]>(role.disciplines ?? []);
  // Blocks reordering while one save is in flight so the request matches the UI.
  const [saving, setSaving] = useState(false);
  // A failed save stays beside the draft instead of hiding the workbench.
  const [error, setError] = useState<string | null>(null);

  const savedKey = (role.disciplines ?? []).join(',');
  const remaining = DISCIPLINES.filter((entry) => !draft.includes(entry.id));
  const dirty = draft.join(',') !== savedKey;
  const locked = disabled || saving;

  const move = (index: number, offset: number) => {
    const next = [...draft];
    const target = index + offset;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setDraft(next);
    setError(null);
  };

  const remove = (index: number) => {
    setDraft(draft.filter((_, position) => position !== index));
    setError(null);
  };

  const add = (discipline: string) => {
    if (!discipline || draft.includes(discipline as TaskDiscipline) || draft.length >= MAX_DISCIPLINES) return;
    setDraft([...draft, discipline as TaskDiscipline]);
    setError(null);
  };

  const applyPreset = (disciplines: TaskDiscipline[]) => {
    setDraft([...disciplines]);
    setError(null);
  };

  const save = async () => {
    if (!dirty || locked) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await onSave(draft);
      if (!saved) setError('保存失败，请重试。');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  return <section className="office-discipline-priority" aria-label="职能优先级">
    <header>
      <div>
        <h3>职能优先级</h3>
        <p>数字越小越优先；与下方 Agent 优先级无关。Boss 拆单时优先匹配本角色的职能，空闲时先执行靠前的职能。</p>
      </div>
      <span className="office-discipline-count">{draft.length} / {MAX_DISCIPLINES}</span>
    </header>

    {draft.length === 0
      ? <p className="office-muted">未设置执行侧重，按角色预设匹配。</p>
      : <ol className="office-discipline-list">
        {draft.map((discipline, index) => {
          const entry = DISCIPLINES.find((candidate) => candidate.id === discipline);
          return <li key={discipline} className="office-discipline-row">
            <span className="office-discipline-rank" aria-hidden="true">{index + 1}</span>
            <span className="office-discipline-copy"><strong>{entry?.name ?? discipline}</strong><small>{entry?.definition ?? '未知职能'}</small></span>
            <span className="office-discipline-actions">
              <button type="button" aria-label={`上移 ${entry?.name ?? discipline}`} disabled={locked || index === 0} onClick={() => move(index, -1)}>↑</button>
              <button type="button" aria-label={`下移 ${entry?.name ?? discipline}`} disabled={locked || index === draft.length - 1} onClick={() => move(index, 1)}>↓</button>
              <button type="button" aria-label={`移除 ${entry?.name ?? discipline}`} disabled={locked} onClick={() => remove(index)}>×</button>
            </span>
          </li>;
        })}
      </ol>}

    <div className="office-discipline-controls">
      <label>添加职能
        <select aria-label="添加职能" value="" disabled={locked || remaining.length === 0 || draft.length >= MAX_DISCIPLINES} onChange={(event) => add(event.target.value)}>
          <option value="">{draft.length >= MAX_DISCIPLINES ? '已达上限' : '选择职能'}</option>
          {remaining.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {entry.definition}</option>)}
        </select>
      </label>
      <div className="office-discipline-presets" role="group" aria-label="快捷执行侧重">
        {QUICK_PRESETS.map((preset) => <button
          key={preset.id}
          type="button"
          aria-pressed={draft.join(',') === preset.disciplines.join(',')}
          disabled={locked}
          onClick={() => applyPreset(preset.disciplines)}
        >{preset.name}</button>)}
      </div>
    </div>

    {error && <p className="office-error" role="alert">{error}</p>}
    {dirty && <div className="office-discipline-footer">
      <span>有未保存的调整</span>
      <button type="button" className="primary" disabled={locked} onClick={() => { void save(); }}>{saving ? '保存中…' : '保存职能优先级'}</button>
    </div>}
  </section>;
}
