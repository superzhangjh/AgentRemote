import { groupOpenCodeModels } from '@/shared/utils';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { AgentIcon } from '@/modules/agent-office/modals/AgentIcon';
import type { AgentKind } from '@/modules/agent-office/modals/AgentIcon';
import type { TaskRoleTemplate } from '@/shared/types';

type Choice = { value: string; label: string; description?: string; animalId?: string; agent?: AgentKind | null; note?: string; role?: TaskRoleTemplate };

/** Used by office forms and the chat recipient bar to keep pickers and role identities inside Android WebView. */
export function WebChoicePicker({ label, value, options, onChange, disabled = false, className = '' }: { label: string; value: string; options: Choice[]; onChange: (value: string) => void; disabled?: boolean; className?: string }) {
  const selected = options.find((option) => option.value === value);
  return <div className={`office-web-choice ${className}`.trim()}><span className="office-web-choice-label">{label}</span><details>
    <summary aria-label={label} aria-disabled={disabled} title={selected?.note ?? selected?.description} tabIndex={disabled ? -1 : 0} onClick={(event) => { if (disabled) event.preventDefault(); }}><span className="office-choice-identity">{selected?.animalId ? <AnimalAvatar role={selected.role} animalId={selected.animalId} size={22} agent={selected.agent} /> : <AgentIcon agent={selected?.agent} size={16} />}<span className="office-choice-selected-copy"><strong>{selected?.label ?? '请选择'}</strong>{selected?.note && <small className="office-role-note">{selected.note}</small>}{selected?.description && <small className="office-choice-selected-description">{selected.description}</small>}</span></span><span className="office-choice-arrow" aria-hidden="true">▾</span></summary>
    <div className="office-web-choice-options">{groupOpenCodeModels(options).map((group) => <div key={group.key} className="flex flex-col gap-1" role="group" aria-label={group.label ?? undefined}>{group.label && <div className="px-3 pb-1 pt-3 text-xs font-semibold text-muted-foreground">{group.label}</div>}{group.options.map((option) => <button key={option.value} type="button" disabled={disabled} aria-pressed={value === option.value} onClick={(event) => { onChange(option.value); const details = event.currentTarget.closest('details'); if (details) details.open = false; }}><span className="office-choice-identity">{option.animalId ? <AnimalAvatar role={option.role} animalId={option.animalId} size={26} agent={option.agent} /> : <AgentIcon agent={option.agent} size={16} />}<span><strong>{option.label}</strong>{option.animalId && option.note && <small className="office-role-note">{option.note}</small>}</span></span>{option.description && <small>{option.description}</small>}</button>)}</div>)}</div>
  </details></div>;
}
