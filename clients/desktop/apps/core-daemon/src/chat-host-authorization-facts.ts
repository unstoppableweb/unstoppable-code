import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CoreChatAuthorizationFactsSchema,
  type CanopyCallerDescriptor,
  type CoreChatAuthorizationFacts,
} from '@canopy/protocol/canopy-core';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';

type StoredChat = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

function withEveryList(selections: unknown): unknown {
  return isRecord(selections)
    ? { collectionIds: [], skillRefs: [], pluginRefs: [], ...selections }
    : selections;
}

function storedFacts(chat: StoredChat): CoreChatAuthorizationFacts {
  const facts = CoreChatAuthorizationFactsSchema.safeParse({
    model: chat.model,
    executionContext: chat.executionContext,
    pluginSelections: withEveryList(chat.pluginSelections),
    disabledGlobalPluginSelections: chat.disabledGlobalPluginSelections,
    inheritedPluginDefaultsVersion: chat.inheritedPluginDefaultsVersion,
  });
  if (facts.success) return facts.data;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.authorizationFacts.damaged',
    message: "This chat's saved settings are damaged.",
    retry: { kind: 'never' },
  });
}

export function createDaemonChatAuthorizationFacts(options: {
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
) => Promise<{ chat: CoreChatAuthorizationFacts | null }> {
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
      const state = await options
        .getRepository()
        .getState(
          { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
          { chatIds: [] },
          { initializeIfMissing: false },
        );
      const chat = state.tabsFile.tabs.find(({ id }) => id === chatId);
      return { chat: chat ? storedFacts(chat) : null };
    } catch (error) {
      return translateChatReadError(error, 'list');
    }
  };
}
