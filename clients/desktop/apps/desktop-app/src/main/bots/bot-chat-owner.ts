import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';

export type BotChatTarget = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>;

export async function recordedBotChatOwner({
  projectId,
  worktreeId,
  chatId,
}: BotChatTarget): Promise<WorkOwner | undefined> {
  const { readChatAuthorizationFacts } =
    await import('../services/chat-authorization-facts');
  const recorded = (
    await readChatAuthorizationFacts(projectId, worktreeId, chatId)
  )?.executionContext;
  if (recorded === undefined) return undefined;
  const owner = parseWorkspaceContext(recorded);
  if (!owner) throw new Error("This Bot chat's recorded owner is damaged.");
  return owner;
}

export async function botChatOwner(chat: BotChatTarget): Promise<WorkOwner> {
  return (await recordedBotChatOwner(chat)) ?? { kind: 'personal' };
}
