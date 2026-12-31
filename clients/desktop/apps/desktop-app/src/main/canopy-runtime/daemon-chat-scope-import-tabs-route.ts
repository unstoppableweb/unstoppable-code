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
import { hasCodeReviewTargetRowSync } from '../lib/code-review-registry';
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
  type ChatScopeRouteOptions,
} from './daemon-chat-scope-route';

/*
 * CAN-9908: `core.chat.scope.importTabs`, the tabs an external project import
 * prepared, written by the daemon in one transaction per call when Electron
 * main composes no chat state service (external-projects/import.ts). It
 * follows the chat scope route exactly: DAEMON_CHAT_SCOPE_PLATFORMS and
 * selectAgentHostRoute pick the daemon, the scope owner allow-list picks the
 * scope, and it sends on the scope route's proven-peer session under the
 * existing core.chat.host grant. It never falls back to main.
 */

type ImportTabsDefinition =
  (typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS)['core.chat.scope.importTabs'];
export type ChatScopeImportTabsParams = CanopySchemaInput<
  ImportTabsDefinition['params']
>;
export type ChatScopeImportTabsResult = CanopySchemaOutput<
  ImportTabsDefinition['result']
>;

/** `core.chat.scope.importTabs`'s daemon side; tests inject it. */
export type DaemonChatScopeImportTabs = (
  params: ChatScopeImportTabsParams,
  attempt: AgentHostWriteAttempt,
) => Promise<ChatScopeImportTabsResult>;

/** The default: the instruction on Electron main's chat scope session. */
export const electronDaemonChatScopeImportTabs: DaemonChatScopeImportTabs =
  async (params, attempt) => {
    const client = await daemonSession();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.scope.importTabs', params);
  };

/** The import's refusal for a scope the daemon does not serve now. */
export const CHAT_SCOPE_IMPORT_UNSERVED_REASON = 'scope_import_unserved';

export interface ChatScopeImportTabsRouteOptions extends ChatScopeRouteOptions {
  /** `core.chat.scope.importTabs`'s daemon side; tests inject it. */
  readonly importTabs?: DaemonChatScopeImportTabs;
}

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface ChatScopeImportTabsRoute {
  /**
   * Prepared tabs into a scope the daemon serves, as one daemon transaction
   * under the caller's key. A lost reply is retried once under that key. A
   * scope the daemon does not serve now refuses with `scope_import_unserved`
   * before any send.
   */
  importTabs(
    scope: ScopeKey,
    tabs: readonly PersistedChatTab[],
    options: { readonly activeTabId?: string; readonly idempotencyKey: string },
  ): Promise<ChatScopeImportTabsResult>;
}

export function createChatScopeImportTabsRoute(
  options: ChatScopeImportTabsRouteOptions = {},
): ChatScopeImportTabsRoute {
  const route = resolveChatScopeRoute(options);
  const workspaceType = options.workspaceType ?? getWorkspaceType;
  const registryComplete =
    options.registryComplete ?? hasCompleteWorkspaceRegistryIndex;
  const hasCodeReviewRow =
    options.hasCodeReviewRow ?? hasCodeReviewTargetRowSync;
  const daemon = options.importTabs ?? electronDaemonChatScopeImportTabs;
  return {
    importTabs: async (scope, tabs, { activeTabId, idempotencyKey }) => {
      if (
        route() !== 'daemon' ||
        !daemonOwnsChatScope(
          scope,
          workspaceType,
          registryComplete,
          hasCodeReviewRow,
        )
      )
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'Chat import is not available from the background service for this project.',
          details: { reason: CHAT_SCOPE_IMPORT_UNSERVED_REASON },
          retry: { kind: 'never' },
        });
      const params: ChatScopeImportTabsParams = {
        scope: daemonServedChatScope(scope),
        // Shallow copies: a plain object type is what the wire tab accepts.
        tabs: tabs.map((tab) => ({
          ...tab,
          messages: tab.messages.map((message) => ({ ...message })),
        })),
        ...(activeTabId === undefined ? {} : { activeTabId }),
        _meta: { idempotencyKey },
      };
      const send = async (): Promise<ChatScopeImportTabsResult> => {
        try {
          return await runAgentHostWrite({
            operation: 'core.chat.scope.importTabs',
            daemon: (attempt) => daemon(params, attempt),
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
        // The same key answers the first result, or runs once if the daemon
        // never saw it. A failed retry proves nothing (a restarted daemon
        // forgets the key's reply), so the outcome stays unknown.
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
