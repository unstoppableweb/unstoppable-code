import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { AgentSentSender } from '@canopy/ui-shared';
import { admitsHostId } from '@/lib/canopy-client/host-origin-ids';

export function canOpenAgentSentSender(
  sender: AgentSentSender,
  workspaceIds: ReadonlySet<string>,
): boolean {
  if (sender.kind !== 'project' && sender.kind !== 'bot') return false;
  if (!admitsHostId(sender.taskId) || !admitsHostId(sender.chatId))
    return false;
  return sender.kind === 'project'
    ? admitsHostId(sender.projectId) && workspaceIds.has(sender.projectId)
    : sender.botId === APP_ADVISOR_BOT_ID;
}
