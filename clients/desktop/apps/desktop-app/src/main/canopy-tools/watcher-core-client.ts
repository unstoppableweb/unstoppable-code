import type {
  AgentActionToolResult,
  SearchWatchersInput,
  SetupWatchersInput,
} from '@canopy/agent-actions';
import {
  createCanopyToolWatcher,
  deleteCanopyToolWatchers,
  listCanopyToolWatchers,
  type CanopyToolCallerHost,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import {
  watcherRequestJson,
  watcherToolResult,
} from '@canopy/execution-engine/node/canopy-tools/watchers';
import type {
  CanopyJsonValue,
  WatcherCreateRequest,
  WatcherRecipient,
  WatcherReport,
} from '@canopy/protocol/canopy-core';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { activeAgentCoreOperations } from './active-agent-core-operations';

export { watcherRequestJson };

const DESKTOP_WATCHER_CALLER: CanopyToolCallerHost = {
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
};

export function watcherRecipient(
  destination: AppAdvisorWatcherDestination,
): WatcherRecipient {
  return {
    workspaceId: destination.projectId,
    worktreeId: destination.worktreeId,
    chatId: destination.chatId,
    ...(destination.delegationId
      ? {
          delegation: {
            delegationId: destination.delegationId,
            ...(destination.delegationDescription
              ? { description: destination.delegationDescription }
              : {}),
            ...(destination.delegationDepth !== undefined
              ? { depth: destination.delegationDepth }
              : {}),
          },
        }
      : {}),
  };
}

export const setupWatchersJson = (
  input: SetupWatchersInput<string>,
): Record<string, CanopyJsonValue> => watcherRequestJson(input);

export async function listWatchersThroughCore(
  destination: AppAdvisorWatcherDestination,
  search: SearchWatchersInput,
  signal?: AbortSignal,
): Promise<AgentActionToolResult> {
  return watcherToolResult(
    await listCanopyToolWatchers(
      activeAgentCoreOperations('watchers'),
      DESKTOP_WATCHER_CALLER,
      watcherRecipient(destination),
      search,
      signal,
    ),
  );
}

interface WatcherCreateCall {
  toolUseId?: string;
  invocationId?: string;
  signal?: AbortSignal;
  chatTurn: boolean;
}

export async function createWatcherReportThroughCore(
  destination: AppAdvisorWatcherDestination,
  request: WatcherCreateRequest,
  call: WatcherCreateCall,
): Promise<WatcherReport> {
  return createCanopyToolWatcher(
    activeAgentCoreOperations('watchers'),
    DESKTOP_WATCHER_CALLER,
    watcherRecipient(destination),
    request,
    call,
  );
}

export async function createWatcherThroughCore(
  destination: AppAdvisorWatcherDestination,
  request: WatcherCreateRequest,
  call: WatcherCreateCall,
): Promise<AgentActionToolResult> {
  return watcherToolResult(
    await createWatcherReportThroughCore(destination, request, call),
  );
}

export async function deleteWatchersThroughCore(
  destination: AppAdvisorWatcherDestination,
  watcherIds: readonly string[],
  call: { invocationId?: string; signal?: AbortSignal },
): Promise<AgentActionToolResult> {
  return watcherToolResult(
    await deleteCanopyToolWatchers(
      activeAgentCoreOperations('watchers'),
      DESKTOP_WATCHER_CALLER,
      watcherRecipient(destination),
      watcherIds,
      call,
    ),
  );
}
