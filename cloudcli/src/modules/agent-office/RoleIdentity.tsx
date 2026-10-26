import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import type { CredentialProfile, TaskRoleTemplate } from '@/shared/types';
import { roleDisplayName } from '@/shared/utils';

/** Used by office work and review rows to keep each responsibility's avatar and nickname visible. */
export function RoleIdentity({ role, name, size = 24, credentials = [] }: { role?: TaskRoleTemplate; name: string; size?: number; credentials?: CredentialProfile[] }) {
  return <span className="office-role-inline"><AnimalAvatar role={role} animalId={role?.animalId} size={size} agent={agentKindFor({ provider: role?.provider, credentialId: role?.credentialId, credentials })} /><span><strong>{roleDisplayName(role, name)}</strong></span></span>;
}
