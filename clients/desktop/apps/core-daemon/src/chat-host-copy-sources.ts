import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CoreChatCopySourcesSchema,
  type CanopyCallerDescriptor,
  type CoreChatCopySources,
} from '@canopy/protocol/canopy-core';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';

export function createDaemonChatCopySources(options: {
  readonly getRepository: () => ChatStateV2Repository;
  readonly dataRoot: string;
}): (
  params: {
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    };
    readonly chatId: string;
  },
  context: { readonly caller: CanopyCallerDescriptor },
) => Promise<{ chat: CoreChatCopySources | null }> {
  return async ({ scope, chatId }, { caller }) => {
    if (
      !caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host) ||
      isDaemonWorkflowChatScope(scope.workspaceId, scope.worktreeId)
    )
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: "Only this computer's app may read this.",
        retry: { kind: 'never' },
      });
    admitChatReadScope(scope, caller);
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, scope);
      const record = await options
        .getRepository()
        .getChatCopyRecord(
          { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
          chatId,
          { initializeIfMissing: false },
        );
      if (record === undefined) return { chat: null };
      const chat = CoreChatCopySourcesSchema.safeParse(record);
      if (chat.success) return { chat: chat.data };
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.copySources.damaged',
      message: "This chat's record of the chats it was copied from is damaged.",
      retry: { kind: 'never' },
    });
  };
}
