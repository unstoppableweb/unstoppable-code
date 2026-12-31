import type { CanopyQueryResult } from '@canopy/protocol/canopy-core';
import type { ChatMessageTarget } from './daemon-chat-message-lookup';
import { daemonSession } from './daemon-chat-route';

export async function readSplitChatOnDaemon({
  projectId: workspaceId,
  worktreeId,
  chatId,
}: ChatMessageTarget): Promise<
  Pick<
    CanopyQueryResult<'core.chat.snapshot.get'>,
    'tabs' | 'runtimeByChatId'
  > &
    Pick<CanopyQueryResult<'core.chat.transcript.page'>, 'messages'>
> {
  const client = await daemonSession();
  const scope = { workspaceId, worktreeId };
  const { tabs, runtimeByChatId } = await client.query(
    'core.chat.snapshot.get',
    { scope },
  );
  const { messages } = await client.query('core.chat.transcript.page', {
    scope: { ...scope, chatId },
  });
  return { tabs, runtimeByChatId, messages };
}
