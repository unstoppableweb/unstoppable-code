import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_SCOPE_GRANTS,
  type CoreChatVisualFindParams,
  type CoreChatVisualFindResult,
} from '@canopy/protocol/canopy-core';

export async function findDaemonChatVisual(
  params: CoreChatVisualFindParams,
  context: Pick<CanopyHandlerContext, 'caller'>,
  open: () => Promise<{
    readonly repository: ChatStateV2Repository;
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
  }>,
): Promise<CoreChatVisualFindResult> {
  if (!context.caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Finding a chat visual requires the local desktop.',
      retry: { kind: 'never' },
    });
  const { repository, scope } = await open();
  const found = await repository.visualReference(
    scope,
    params.scope.chatId,
    params.match.kind === 'anchor'
      ? { messageId: params.match.messageId, toolUseId: params.match.toolUseId }
      : { visualId: params.match.visualId },
  );
  if (!found) return { visual: null };
  const { heights, ...reference } = found.reference;
  return {
    visual: {
      messageId: found.messageId,
      toolUseId: found.toolUseId,
      reference: {
        ...reference,
        ...(heights && {
          heights: heights.map(([width, height]): [number, number] => [
            width,
            height,
          ]),
        }),
      },
    },
  };
}
