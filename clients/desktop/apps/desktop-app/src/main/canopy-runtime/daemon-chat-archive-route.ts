import { CanopyClientError, runAgentHostRead } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  chatLifecycleScopeReserved,
  chatScopeOutsideRepositories,
  isDaemonServedWorkflowChatScope,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type {
  CanopyQueryHandler,
  CanopyQueryParams,
  CanopyQueryRequestMetadata,
  CanopyQueryResult,
  CoreChatArchivedTab,
} from '@canopy/protocol/canopy-core';
import {
  classifyChatScopeProject,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type {
  CoreChatHistoryArchiveGetParams,
  CoreChatHistoryArchiveGetResult,
} from '@canopy/protocol/canopy-core/core/chat/history-archive';
import { isPersistedChatTab } from '../lib/chat-tabs-reader';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { daemonSession, resolveChatStateReadRoute } from './daemon-chat-route';
import { daemonServesChatScope } from './daemon-chat-scope-owner';
import { noteArchivedTabFields } from './daemon-chat-tab-fields';
import { refuseUnservedChatReader } from './daemon-routable-caller';

export const DAEMON_CHAT_ARCHIVE_GET_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export async function readChatWorkspaceType(id: string): Promise<unknown> {
  const { getWorkspaceManifestRepository } =
    await import('../lib/workspace-persistence');
  const read = await getWorkspaceManifestRepository().read(id);
  return read.authority === 'ok' &&
    Object.prototype.hasOwnProperty.call(read.document, 'type')
    ? read.document.type
    : undefined;
}

export async function routesRepositoryChatToDaemon(
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  if (chatScopeOutsideRepositories(projectId, worktreeId)) return false;
  let type: unknown;
  const routed = await routesChatArchiveReadToDaemon(
    projectId,
    worktreeId,
    async (id) => (type = await readChatWorkspaceType(id)),
  );
  return routed && type !== 'cowork';
}

export async function routesChatArchiveReadToDaemon(
  projectId: string,
  worktreeId: string,
  readWorkspaceType: (projectId: string) => Promise<unknown>,
): Promise<boolean> {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  if (DAEMON_CHAT_ARCHIVE_GET_PLATFORMS[platform] !== true) return false;
  if (selectAgentHostRoute() !== 'daemon') return false;
  if (chatLifecycleScopeReserved(projectId, worktreeId)) return false;
  if (isDaemonServedWorkflowChatScope(projectId, worktreeId)) return true;
  if (classifyChatScopeProject(projectId) !== 'workspace')
    return daemonServesChatScope({ projectId, worktreeId });
  const type = await readWorkspaceType(projectId).catch(() => undefined);
  if (type === 'single-repo' || type === 'multi-repo' || type === 'cowork')
    return true;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'The workspace could not be verified.',
    retry: { kind: 'never' },
  });
}

function withDisplayStandIns(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withDisplayStandIns);
  if (typeof value !== 'object' || value === null) return value;
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      withDisplayStandIns(child),
    ]),
  );
  if (record.type === 'image' && record.path === undefined) record.path = '';
  if (record.type === 'file_references' && Array.isArray(record.references))
    record.references = record.references.map((reference: unknown) =>
      typeof reference === 'object' && reference !== null
        ? { displayPath: '', absolutePath: '', ...reference }
        : reference,
    );
  return record;
}

export function archivedTabForDisplay(
  tab: CoreChatArchivedTab,
): PersistedChatTab | undefined {
  const display = withDisplayStandIns(tab);
  return isPersistedChatTab(display)
    ? noteArchivedTabFields(display)
    : undefined;
}

export async function readChatArchiveOnDaemon(
  params: CanopyQueryParams<'core.chat.archive.get'>,
  signal?: AbortSignal,
  metadata?: CanopyQueryRequestMetadata,
): Promise<CanopyQueryResult<'core.chat.archive.get'>> {
  try {
    return await runAgentHostRead({
      operation: 'core.chat.archive.get',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        return client.query('core.chat.archive.get', params, {
          signal,
          metadata,
        });
      },
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function routeChatArchiveGetQuery(
  options: { readonly route?: () => AgentHostRoute } = {},
): CanopyQueryHandler<'core.chat.archive.get', CanopyHandlerContext> {
  const route = resolveChatStateReadRoute(options);
  return async (params, context) => {
    if (route() !== 'daemon')
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Archived chats are read by the daemon chat host.',
        retry: { kind: 'never' },
      });
    refuseUnservedChatReader('core.chat.archive.get', context.caller);
    const { deadlineAt, traceparent, tracestate } = context.metadata;
    return readChatArchiveOnDaemon(params, context.signal, {
      deadlineAt,
      traceparent,
      tracestate,
    });
  };
}

export function routesBotChatRead(projectId: string): boolean {
  return (
    isBotProjectId(projectId) &&
    selectAgentHostRoute() === 'daemon' &&
    DAEMON_CHAT_ARCHIVE_GET_PLATFORMS[hostPlatformOperatingSystem()] === true
  );
}

export function routesCoworkHistoryRead(projectId: string): boolean {
  return (
    !isChatStateConstructionAdmitted() &&
    isValidId(projectId) &&
    selectAgentHostRoute() === 'daemon' &&
    DAEMON_CHAT_ARCHIVE_GET_PLATFORMS[hostPlatformOperatingSystem()] === true
  );
}

export async function listBotHistoryOnDaemon(
  params: CanopyQueryParams<'core.chat.history.list'>,
): Promise<CanopyQueryResult<'core.chat.history.list'>> {
  return runAgentHostRead({
    operation: 'core.chat.history.list',
    daemon: async (attempt) => {
      const client = await daemonSession();
      attempt.markReached();
      return client.query('core.chat.history.list', params);
    },
  });
}

export async function locateBotChatOnDaemon(
  params: CanopyQueryParams<'core.chat.locate'>,
): Promise<CanopyQueryResult<'core.chat.locate'>> {
  try {
    return await runAgentHostRead({
      operation: 'core.chat.locate',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        return client.query('core.chat.locate', params);
      },
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function listChatArchivesOnDaemon(
  params: CanopyQueryParams<'core.chat.archives.list'>,
): Promise<CanopyQueryResult<'core.chat.archives.list'>> {
  try {
    return await runAgentHostRead({
      operation: 'core.chat.archives.list',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        return client.query('core.chat.archives.list', params);
      },
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export const DAEMON_CHAT_HISTORY_ARCHIVE_GET_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function routesStandaloneHistoryToDaemon(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return (
    DAEMON_CHAT_HISTORY_ARCHIVE_GET_PLATFORMS[platform] === true &&
    selectAgentHostRoute() === 'daemon'
  );
}

export async function readStandaloneHistoryArchiveOnDaemon(
  params: CoreChatHistoryArchiveGetParams,
): Promise<CoreChatHistoryArchiveGetResult> {
  try {
    return await runAgentHostRead({
      operation: 'core.chat.history.archive.get',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        return client.query('core.chat.history.archive.get', params);
      },
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function standaloneArchiveForDisplay(
  result: CoreChatHistoryArchiveGetResult,
): {
  snapshot: {
    version: 1;
    projectId: string;
    chatId: string;
    archivedAt: string;
    tab: PersistedChatTab;
  } | null;
  transcriptScope: CoreChatHistoryArchiveGetResult['transcriptScope'];
  summary: string;
  legacySummaryOnly: boolean;
} {
  const { snapshot, ...rest } = result;
  if (!snapshot) return { snapshot: null, ...rest };
  const tab = archivedTabForDisplay(snapshot.tab);
  if (!tab)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.history.archive.get.invalidState',
      message: 'The archived chat could not be loaded.',
      retry: { kind: 'never' },
    });
  return { snapshot: { ...snapshot, tab }, ...rest };
}
