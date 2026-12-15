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
  selectDaemonSearchRoute,
} from '../canopy-runtime/daemon-search-route';
import { normalizeQueryRequest } from '../chat-search/query';
import { readChatWorkspaceType } from '../canopy-runtime/daemon-chat-archive-route';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  broadcastChatSearchUpdated,
  daemonOwnsChatSearchIndex,
  getChatSearchService,
} from '../chat-search/service';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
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

/**
 * App Advisor's chats are indexed only by Electron main (CAN-4735, Val's
 * scope); under daemon ownership its scoped search is a named residual.
 */
function appAdvisorSearchUnavailable(): Error {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'App Advisor chat search is not available from the background service yet.',
    details: { reason: 'val_parked', residual: 'CAN-4735' },
    retry: { kind: 'never' },
  });
}

function searchScope(context: ReturnType<typeof getWorkspaceScopingContext>): {
  organizationId?: string;
} {
  return context?.kind === 'organization'
    ? { organizationId: context.organizationId }
    : {};
}

/** The chats a catalog request asks for, or undefined for the newest page. */
function requestedChatIds(
  request: ChatSearchCatalogRequest | undefined,
): string[] | undefined {
  if (!Array.isArray(request?.chatIds)) return undefined;
  // Ids that fail the shared validator can't name a chat; drop them.
  return request.chatIds.filter(isValidChatId).slice(0, 500);
}

/**
 * Cmd+K unified fuzzy search — main-process transport handlers.
 *
 * The `registerIpcHandler` generics pin the channel signatures while the
 * service owns the rebuildable SQLite catalog and FTS5 query behavior:
 *
 * - {@link IPC_CHANNELS.chatSearchCatalog} (tier 1) — fetched once per palette
 *   open; will return the most-recent ~2000 `chat_docs` rows (minus `body`)
 *   ordered by `updatedAt`.
 * - {@link IPC_CHANNELS.chatSearchQuery} (tier 2) — debounced per settled query;
 *   accepts a raw user string (`ChatSearchQueryRequest`) that the backend
 *   sanitizes into safe FTS5 tokens, returning snippets + integer highlight
 *   ranges.
 */
export function registerChatSearchHandlers(): void {
  registerIpcHandler<[ChatSearchCatalogRequest?], ChatSearchCatalogResponse>(
    IPC_CHANNELS.chatSearchCatalog,
    async (_event, scope) => {
      const context = getWorkspaceScopingContext();
      const linked = linkedPersonalWorkspaceIds(scope);
      const chatIds = requestedChatIds(scope);
      // CAN-9199 B2: the daemon is the index's only writer; main reads it there.
      if (daemonOwnsChatSearchIndex())
        return daemonSearchCatalog({
          scope: searchScope(context),
          linkedPersonalWorkspaceIds: linked,
          ...(chatIds ? { chatIds } : {}),
        });
      const service = getChatSearchService();
      service.ensureInitialScan();
      const entries = await service.getCatalogScoped(
        context,
        undefined,
        linked,
        chatIds,
      );
      // The newest page spans all domains. Keep it on the complete index.
      // An ID lookup can also include Bot, Cowork, plan and container rows.
      if (!chatIds?.length || selectDaemonSearchRoute() !== 'daemon')
        return { entries };
      const local: ChatSearchCatalogResponse['entries'] = [];
      const types = new Map<string, unknown>();
      for (const row of entries) {
        if (
          (row.source !== 'live' && row.source !== 'worktree-archive') ||
          isBotProjectId(row.projectId)
        ) {
          local.push(row);
          continue;
        }
        if (!isValidId(row.projectId)) continue;
        if (!types.has(row.projectId))
          types.set(row.projectId, await readChatWorkspaceType(row.projectId));
        if (types.get(row.projectId) === 'cowork') local.push(row);
      }
      const result = await daemonSearchCatalog({
        scope: searchScope(context),
        linkedPersonalWorkspaceIds: linked,
        chatIds,
      });
      const merged = new Map(
        [...local, ...result.entries].map((row) => [row.docId, row]),
      );
      return {
        entries: [...merged.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 2000),
      };
    },
  );

  registerIpcHandler<[ChatSearchQueryRequest], ChatSearchQueryResponse>(
    IPC_CHANNELS.chatSearchQuery,
    async (_event, request) => {
      const { projectId } = request;
      const linked = linkedPersonalWorkspaceIds(request);
      const context = getWorkspaceScopingContext();
      const owned = daemonOwnsChatSearchIndex();
      const selected =
        projectId !== undefined && selectDaemonSearchRoute() === 'daemon';
      if (selected) validateId(projectId, 'project ID');
      if (owned && projectId === APP_ADVISOR_PROJECT_ID)
        throw appAdvisorSearchUnavailable();
      const type =
        selected && !owned && !isBotProjectId(projectId)
          ? await readChatWorkspaceType(projectId)
          : undefined;
      if (owned || type === 'single-repo' || type === 'multi-repo') {
        const normalized = normalizeQueryRequest(request);
        if (!normalized || request.query.length > 4096) return { results: [] };
        const reply = await daemonPaletteQuery({
          query: request.query,
          limit: normalized.limit,
          cursor: null,
          sources: [...CORE_SEARCH_SOURCES],
          scope: {
            ...searchScope(context),
            ...(projectId ? { workspaceId: projectId } : {}),
          },
          palette: { linkedPersonalWorkspaceIds: linked },
        });
        return { results: reply.results ?? [] };
      }
      return {
        results: await getChatSearchService().queryResponsive(
          request,
          context,
          linked,
        ),
      };
    },
  );

  // Tracked plans reach the index through the persistence write hook rather
  // than per-caller IPC hooks: every mutation path (create/update/delete,
  // imports, pipeline plan_ready, comment/share updates) funnels through the
  // single tracked-plans file writer.
  followDaemonSearchUpdates(broadcastChatSearchUpdated, () =>
    daemonOwnsChatSearchIndex() ? 'daemon' : 'in_process',
  );
  addTrackedPlansWriteListener((projectId, worktreeId, file) => {
    getChatSearchService().indexWorktreePlans(
      projectId,
      worktreeId,
      file.plans,
    );
  });
}
