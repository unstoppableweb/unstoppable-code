import {
  IPC_CHANNELS,
  type ChatSearchCatalogRequest,
  type ChatSearchCatalogResponse,
  type ChatSearchQueryRequest,
  type ChatSearchQueryResponse,
  type ChatSearchScopeHint,
} from '@canopy/desktop-shared/types';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { CORE_SEARCH_SOURCES } from '@canopy/protocol/canopy-core';
import {
  daemonPaletteQuery,
  daemonSearchCatalog,
  followDaemonSearchUpdates,
} from '../canopy-runtime/daemon-search-route';
import { normalizeQueryRequest } from '@canopy/core-runtime/node/chat/search/query';
import {
  broadcastChatSearchUpdated,
  getChatSearchService,
} from '../chat-search/service';
import { addTrackedPlansWriteListener } from '../lib/plan-persistence';
import { getWorkspaceScopingContext } from '../lib/workspace-context-service';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

function linkedPersonalWorkspaceIds(
  scope: ChatSearchScopeHint | undefined,
): string[] {
  if (!Array.isArray(scope?.linkedPersonalWorkspaceIds)) return [];
  return scope.linkedPersonalWorkspaceIds
    .filter((id): id is string => isValidId(id) && id.length <= 512)
    .slice(0, 2_000);
}

function isValidChatId(id: unknown): id is string {
  try {
    validateId(id, 'chat ID');
    return true;
  } catch {
    return false;
  }
}

function searchScope(context: ReturnType<typeof getWorkspaceScopingContext>): {
  organizationId?: string;
} {
  return context?.kind === 'organization'
    ? { organizationId: context.organizationId }
    : {};
}

function requestedChatIds(
  request: ChatSearchCatalogRequest | undefined,
): string[] | undefined {
  if (!Array.isArray(request?.chatIds)) return undefined;
  return request.chatIds.filter(isValidChatId).slice(0, 500);
}

export function registerChatSearchHandlers(): void {
  registerIpcHandler<[ChatSearchCatalogRequest?], ChatSearchCatalogResponse>(
    IPC_CHANNELS.chatSearchCatalog,
    (_event, scope) => {
      const chatIds = requestedChatIds(scope);
      return daemonSearchCatalog({
        scope: searchScope(getWorkspaceScopingContext()),
        linkedPersonalWorkspaceIds: linkedPersonalWorkspaceIds(scope),
        ...(chatIds ? { chatIds } : {}),
      });
    },
  );

  registerIpcHandler<[ChatSearchQueryRequest], ChatSearchQueryResponse>(
    IPC_CHANNELS.chatSearchQuery,
    async (_event, request) => {
      const { projectId } = request;
      if (projectId !== undefined) validateId(projectId, 'project ID');
      const normalized = normalizeQueryRequest(request);
      if (!normalized || request.query.length > 4096) return { results: [] };
      const reply = await daemonPaletteQuery({
        query: request.query,
        limit: normalized.limit,
        cursor: null,
        sources: [...CORE_SEARCH_SOURCES],
        scope: {
          ...searchScope(getWorkspaceScopingContext()),
          ...(projectId ? { workspaceId: projectId } : {}),
        },
        palette: {
          linkedPersonalWorkspaceIds: linkedPersonalWorkspaceIds(request),
        },
      });
      return { results: reply.results ?? [] };
    },
  );

  followDaemonSearchUpdates(broadcastChatSearchUpdated, () => 'daemon');
  addTrackedPlansWriteListener((projectId, worktreeId) => {
    getChatSearchService().indexWorktreePlans(projectId, worktreeId);
  });
}
