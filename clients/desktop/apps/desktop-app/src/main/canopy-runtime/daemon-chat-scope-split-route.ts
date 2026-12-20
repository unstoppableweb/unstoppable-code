import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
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
 * CAN-9908: `core.chat.scope.split` and `core.chat.scope.split.undo` (plus
 * `core.chat.scope.flush` for split callers), routed to core-daemon when
 * Electron main composes no chat state service. Shares the chat scope route's
 * proven-peer session (`core.chat.host` / `core.chat.flush`) and platform
 * selection (`DAEMON_CHAT_SCOPE_PLATFORMS`, win32 enabled). Never falls back
 * to Electron main.
 */

type ScopeDefs = typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
export type ChatScopeSplitParams = CanopySchemaInput<
  ScopeDefs['core.chat.scope.split']['params']
>;
export type ChatScopeSplitResult = CanopySchemaOutput<
  ScopeDefs['core.chat.scope.split']['result']
>;
export type ChatScopeSplitUndoParams = CanopySchemaInput<
  ScopeDefs['core.chat.scope.split.undo']['params']
>;
export type ChatScopeSplitUndoResult = CanopySchemaOutput<
  ScopeDefs['core.chat.scope.split.undo']['result']
>;
export type ChatScopeFlushParams = CanopySchemaInput<
  ScopeDefs['core.chat.scope.flush']['params']
>;
export type ChatScopeFlushResult = CanopySchemaOutput<
  ScopeDefs['core.chat.scope.flush']['result']
>;

export type DaemonChatScopeSplit = (
  params: ChatScopeSplitParams,
  attempt: AgentHostWriteAttempt,
) => Promise<ChatScopeSplitResult>;

export type DaemonChatScopeSplitUndo = (
  params: ChatScopeSplitUndoParams,
  attempt: AgentHostWriteAttempt,
) => Promise<ChatScopeSplitUndoResult>;

export type DaemonChatScopeSplitFlush = (
  params: ChatScopeFlushParams,
  attempt: AgentHostWriteAttempt,
) => Promise<ChatScopeFlushResult>;

export const electronDaemonChatScopeSplit: DaemonChatScopeSplit = async (
  params,
  attempt,
) => {
  const client = await daemonSession();
  attempt.markReached();
  attempt.markDispatched();
  return client.instruction('core.chat.scope.split', params);
};

export const electronDaemonChatScopeSplitUndo: DaemonChatScopeSplitUndo =
  async (params, attempt) => {
    const client = await daemonSession();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.scope.split.undo', params);
  };

export const electronDaemonChatScopeSplitFlush: DaemonChatScopeSplitFlush =
  async (params, attempt) => {
    const client = await daemonSession();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.scope.flush', params);
  };

export const CHAT_SCOPE_SPLIT_UNSERVED_REASON = 'scope_split_unserved';

export interface ChatScopeSplitRouteOptions extends ChatScopeRouteOptions {
  readonly split?: DaemonChatScopeSplit;
  readonly splitUndo?: DaemonChatScopeSplitUndo;
  readonly flush?: DaemonChatScopeSplitFlush;
}

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface ChatScopeSplitRoute {
  flush(scope: ScopeKey): Promise<void>;
  split(
    params: Omit<ChatScopeSplitParams, '_meta'> & {
      readonly idempotencyKey?: string;
    },
  ): Promise<ChatScopeSplitResult>;
  undo(
    params: Omit<ChatScopeSplitUndoParams, '_meta'> & {
      readonly idempotencyKey?: string;
    },
  ): Promise<ChatScopeSplitUndoResult>;
}

async function sendKeyed<T>(
  operation: 'core.chat.scope.split' | 'core.chat.scope.split.undo',
  daemon: (attempt: AgentHostWriteAttempt) => Promise<T>,
): Promise<T> {
  const send = async (): Promise<T> => {
    try {
      return await runAgentHostWrite({ operation, daemon });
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
}

export function createChatScopeSplitRoute(
  options: ChatScopeSplitRouteOptions = {},
): ChatScopeSplitRoute {
  const route = resolveChatScopeRoute(options);
  const workspaceType = options.workspaceType ?? getWorkspaceType;
  const registryComplete =
    options.registryComplete ?? hasCompleteWorkspaceRegistryIndex;
  const hasCodeReviewRow =
    options.hasCodeReviewRow ?? hasCodeReviewTargetRowSync;
  const daemonSplit = options.split ?? electronDaemonChatScopeSplit;
  const daemonSplitUndo = options.splitUndo ?? electronDaemonChatScopeSplitUndo;
  const daemonFlush = options.flush ?? electronDaemonChatScopeSplitFlush;

  const assertServed = (scopes: readonly ScopeKey[]): void => {
    if (
      route() !== 'daemon' ||
      scopes.some(
        (scope) =>
          !daemonOwnsChatScope(
            scope,
            workspaceType,
            registryComplete,
            hasCodeReviewRow,
          ),
      )
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'Chat split is not available from the background service for this project.',
        details: { reason: CHAT_SCOPE_SPLIT_UNSERVED_REASON },
        retry: { kind: 'never' },
      });
  };

  return {
    flush: async (scope) => {
      assertServed([scope]);
      const params: ChatScopeFlushParams = {
        scope: daemonServedChatScope(scope),
      };
      try {
        await runAgentHostWrite({
          operation: 'core.chat.scope.flush',
          daemon: (attempt) => daemonFlush(params, attempt),
        });
      } catch (error) {
        if (error instanceof CanopyOutcomeUnknownError) throw error;
        throw error instanceof CanopyClientError
          ? new CanopyOperationError(error.payload, error)
          : error;
      }
    },
    split: async ({ idempotencyKey, ...rest }) => {
      assertServed([rest.source, ...rest.targets.map((t) => t.destination)]);
      const params: ChatScopeSplitParams = {
        ...rest,
        source: daemonServedChatScope(rest.source),
        targets: rest.targets.map((t) => ({
          ...t,
          destination: daemonServedChatScope(t.destination),
        })),
        _meta: { idempotencyKey: idempotencyKey ?? randomUUID() },
      };
      return sendKeyed('core.chat.scope.split', (attempt) =>
        daemonSplit(params, attempt),
      );
    },
    undo: async ({ idempotencyKey, ...rest }) => {
      assertServed([
        rest.source,
        ...(rest.destinations ?? []).map((d) => d.destination),
      ]);
      const params: ChatScopeSplitUndoParams = {
        ...rest,
        source: daemonServedChatScope(rest.source),
        ...(rest.destinations
          ? {
              destinations: rest.destinations.map((d) => ({
                ...d,
                destination: daemonServedChatScope(d.destination),
              })),
            }
          : {}),
        _meta: { idempotencyKey: idempotencyKey ?? randomUUID() },
      };
      return sendKeyed('core.chat.scope.split.undo', (attempt) =>
        daemonSplitUndo(params, attempt),
      );
    },
  };
}

let cachedSplitRoute: ChatScopeSplitRoute | undefined;
let testSplitRoute: ChatScopeSplitRoute | undefined;

export function getChatScopeSplitRoute(): ChatScopeSplitRoute {
  if (testSplitRoute) return testSplitRoute;
  cachedSplitRoute ??= createChatScopeSplitRoute();
  return cachedSplitRoute;
}

export function setChatScopeSplitRouteForTests(
  route?: ChatScopeSplitRoute,
): void {
  testSplitRoute = route;
}
