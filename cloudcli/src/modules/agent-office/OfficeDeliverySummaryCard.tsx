import { memo } from 'react';
import { CheckCircle2, ChevronRight, Target, TriangleAlert } from 'lucide-react';

import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { roleDisplayName } from '@/shared/utils';
import type { CredentialProfile, OfficeDeliveryMember, OfficeDeliverySummary, TaskRoleTemplate } from '@/shared/types';
import '@/modules/agent-office/office-delivery-summary.css';

const NO_ROLES: TaskRoleTemplate[] = [];
const NO_CREDENTIALS: CredentialProfile[] = [];

/** One delivered work item shown as a collapsible feature card instead of a file/command log. */
function DeliveryFeatureCard({ member, role, credentials }: { member: OfficeDeliveryMember; role?: TaskRoleTemplate; credentials: CredentialProfile[] }) {
  const name = roleDisplayName(role, member.roleName ?? member.title);
  const agent = agentKindFor({ provider: role?.provider, credentialId: role?.credentialId, credentials });
  return <details className="office-delivery-feature">
    <summary>
      <AnimalAvatar role={role} animalId={role?.animalId ?? 'cat'} size={26} agent={agent} />
      <span className="office-delivery-feature-main">
        <span className="office-delivery-feature-heading"><small>{name}</small><strong>{member.title}</strong></span>
        <span className="office-delivery-feature-result">{member.summary ?? '已完成，未返回额外说明。'}</span>
      </span>
      <ChevronRight className="office-delivery-chevron" size={14} aria-hidden />
    </summary>
    <div className="office-delivery-feature-body">
      {member.goal && member.goal !== member.title && <p><b>目标</b><span>{member.goal}</span></p>}
      {member.summary && <p><b>完成</b><span>{member.summary}</span></p>}
      {member.files.length > 0 && <p><b>范围</b><span>改动 {member.files.length} 个文件</span></p>}
      {!member.goal && !member.summary && member.files.length === 0 && <p className="office-delivery-empty">该功能没有留下更多说明。</p>}
    </div>
  </details>;
}

/** Used by OfficeChatMessage to describe completed functionality in a compact, collapsible summary card. */
export const OfficeDeliverySummaryCard = memo(function OfficeDeliverySummaryCard({ summary, roles = NO_ROLES, credentials = NO_CREDENTIALS }: { summary: OfficeDeliverySummary; roles?: TaskRoleTemplate[]; credentials?: CredentialProfile[] }) {
  const gates = summary.validation.gates;
  const passCount = gates.filter((gate) => gate.result === 'passed').length;
  const validationPassed = summary.validation.status === 'passed';
  const changedFileCount = summary.members.reduce((total, member) => total + member.files.length, 0);
  const roleFor = (member: OfficeDeliveryMember) => roles.find((candidate) => member.roleId ? candidate.roleId === member.roleId : candidate.name === member.roleName);
  // The first three features answer "what changed"; the rest stay behind one fold.
  const visibleMembers = summary.members.slice(0, 3);
  const hiddenMembers = summary.members.slice(3);

  return <section className="office-delivery-report" aria-label="成果交付汇总">
    <header className="office-delivery-report-head">
      <span className="office-delivery-report-badge" data-state={validationPassed ? 'passed' : 'failed'}>
        {validationPassed ? <CheckCircle2 size={18} aria-hidden /> : <TriangleAlert size={18} aria-hidden />}
      </span>
      <div className="office-delivery-report-title">
        <strong>{validationPassed ? '本次完成' : '本次交付'}</strong>
        <span>{validationPassed ? '已验证通过' : '验证未通过'} · {summary.members.length} 项功能</span>
      </div>
    </header>

    <p className="office-delivery-verdict">{summary.validation.summary}</p>

    {summary.members.length > 0 && <div className="office-delivery-features">
      {visibleMembers.map((member, index) => <DeliveryFeatureCard
        key={`${member.workItemId ?? member.roleId ?? member.title}:${index}`}
        member={member}
        role={roleFor(member)}
        credentials={credentials}
      />)}
      {hiddenMembers.length > 0 && <details className="office-delivery-more-features">
        <summary><span>查看其余 {hiddenMembers.length} 项功能</span><ChevronRight size={14} aria-hidden /></summary>
        <div className="office-delivery-feature-list">
          {hiddenMembers.map((member, index) => <DeliveryFeatureCard
            key={`${member.workItemId ?? member.roleId ?? member.title}:${index}`}
            member={member}
            role={roleFor(member)}
            credentials={credentials}
          />)}
        </div>
      </details>}
    </div>}

    <p className="office-delivery-scope">
      改动 {changedFileCount} 个文件
      {gates.length > 0 && <> · 门禁 {passCount}/{gates.length} 通过</>}
    </p>

    {summary.goal && <details className="office-delivery-source">
      <summary><Target size={12} aria-hidden /> 查看原始需求</summary>
      <p>{summary.goal}</p>
    </details>}
  </section>;
});
