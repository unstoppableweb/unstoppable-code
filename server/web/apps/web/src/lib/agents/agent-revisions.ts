import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { SharedAgentDocument } from '@canopy/protocol/agents';
import { hashSharedAgent } from './agent-parser';

export function buildAgentRevisionCreateData(options: {
  agentId: number;
  savedByUser: CurrentCanopyApiUser;
  action: 'CREATE' | 'UPDATE';
  oldAgent: SharedAgentDocument | null;
  newAgent: SharedAgentDocument;
}) {
  return {
    agentId: options.agentId,
    savedByUserId: options.savedByUser.id,
    action: options.action,
    oldAgentHash: options.oldAgent ? hashSharedAgent(options.oldAgent) : null,
    newAgentHash: hashSharedAgent(options.newAgent),
  };
}
