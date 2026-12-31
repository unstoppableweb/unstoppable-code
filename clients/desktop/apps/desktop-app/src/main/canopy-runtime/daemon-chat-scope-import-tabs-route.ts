import {
  CanopyClientError,
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type {
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CanopySchemaInput,
  CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import {
  getWorkspaceType,
  hasCompleteWorkspaceRegistryIndex,
} from '../lib/workspace-registry';
import {
  daemonOwnsChatScope,
  daemonServedChatScope,
} from './daemon-chat-scope-owner';
import {
  daemonSession,
  resolveChatScopeRoute,
} from './daemon-chat-scope-route';

type ImportTabsDefinition =
  (typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS)['core.chat.scope.importTabs'];
export type ChatScopeImportTabsParams = CanopySchemaInput<
  ImportTabsDefinition['params']
>;
export type ChatScopeImportTabsResult = CanopySchemaOutput<
  ImportTabsDefinition['result']
>;

export type DaemonChatScopeImportTabs = (
  params: ChatScopeImportTabsParams,
  attempt: AgentHostWriteAttempt,
) => Promise<ChatScopeImportTabsResult>;

export const electronDaemonChatScopeImportTabs: DaemonChatScopeImportTabs =
  async (params, attempt) => {
    const client = await daemonSession();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.scope.importTabs', params);
  };

export const CHAT_SCOPE_IMPORT_UNSERVED_REASON = 'scope_import_unserved';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface ChatScopeImportTabsRoute {
  importTabs(
    scope: ScopeKey,
    tabs: readonly PersistedChatTab[],
    options: {
      readonly activeTabId?: string;
      readonly aliasIdsByTabId?: Readonly<Record<string, readonly string[]>>;
      readonly idempotencyKey: string;
    },
  ): Promise<ChatScopeImportTabsResult>;
}

export function createChatScopeImportTabsRoute(): ChatScopeImportTabsRoute {
  const route = resolveChatScopeRoute();
  return {
    importTabs: async (
      scope,
      tabs,
      { activeTabId, aliasIdsByTabId, idempotencyKey },
    ) => {
      if (
        route() !== 'daemon' ||
        !daemonOwnsChatScope(
          scope,
          getWorkspaceType,
          hasCompleteWorkspaceRegistryIndex,
        )
      )
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'Chat import is not available from the background service for this project.',
          details: { reason: CHAT_SCOPE_IMPORT_UNSERVED_REASON },
          retry: { kind: 'never' },
        });
      const aliases =
        aliasIdsByTabId && Object.keys(aliasIdsByTabId).length > 0
          ? Object.fromEntries(
              Object.entries(aliasIdsByTabId).map(([tabId, ids]) => [
                tabId,
                [...ids],
              ]),
            )
          : undefined;
      const params: ChatScopeImportTabsParams = {
        scope: daemonServedChatScope(scope),
        tabs: tabs.map((tab) => ({
          ...tab,
          messages: tab.messages.map((message) => ({ ...message })),
        })),
        ...(activeTabId === undefined ? {} : { activeTabId }),
        ...(aliases === undefined ? {} : { aliasIdsByTabId: aliases }),
        _meta: { idempotencyKey },
      };
      const send = async (): Promise<ChatScopeImportTabsResult> => {
        try {
          return await runAgentHostWrite({
            operation: 'core.chat.scope.importTabs',
            daemon: (attempt) =>
              electronDaemonChatScopeImportTabs(params, attempt),
          });
        } catch (error) {
          if (error instanceof CanopyOutcomeUnknownError) throw error;
          throw error instanceof CanopyClientError
            ? new CanopyOperationError(error.payload, error)
            : error;
        }
      };
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
        try {
          return await send();
        } catch {
          throw error;
        }
      }
    },
  };
}
