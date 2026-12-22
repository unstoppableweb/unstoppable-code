import { CanopyClientError, runAgentHostRead } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { chatLifecycleScopeReserved } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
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
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type {
  CoreChatHistoryArchiveGetParams,
  CoreChatHistoryArchiveGetResult,
} from '@canopy/protocol/canopy-core/core/chat/history-archive';
import { isPersistedChatTab } from '../lib/chat-tabs-reader';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { daemonSession, resolveChatStateReadRoute } from './daemon-chat-route';
import { refuseUnservedChatReader } from './daemon-routable-caller';

/*
 * CAN-9199 S39: the archived chat read. The daemon session and the other
 * routed chat reads live in daemon-chat-route.ts.
 */

/**
 * CAN-9199 S39: where `chat:read-archive` reads. A read under the data root,
 * so every platform takes it; it needs no proven-peer grant.
 */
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
  return (
    !chatLifecycleScopeReserved(projectId, worktreeId) &&
    routesChatArchiveReadToDaemon(projectId, worktreeId, readChatWorkspaceType)
  );
}

/**
 * Whether `chat:read-archive` for this scope goes to `core.chat.archive.get`:
 * under the daemon agent host route, on a listed platform, for a worktree
 * scope the daemon serves. Workflow assistant scopes (refused by the daemon)
 * and Bot scopes, the default Bot's and custom Bots' (`bot_scope_unserved`),
 * keep their in-process read. Otherwise the workspace's committed manifest
 * decides, read fresh on every call (the sidebar's type cache can be cold or
 * stale): Cowork (`cowork_scope_unserved` until the cowork ruling) reads in
 * process, single- and multi-repo go to the daemon, and a workspace whose
 * type cannot be verified is refused before either reader. A scope sent to
 * the daemon never falls back.
 */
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
  const folded = worktreeId.toLowerCase();
  const project = projectId.toLowerCase();
  if (
    project === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(worktreeId) ||
    isWorkflowAssistantScopeId(folded) ||
    isLegacyWorkflowArchiveScopeId(worktreeId) ||
    isLegacyWorkflowArchiveScopeId(folded) ||
    // The daemon workspace port's Bot rule, so no Bot scope is dispatched.
    isBotProjectId(projectId) ||
    isBotProjectId(project) ||
    project === APP_ADVISOR_PROJECT_ID ||
    project.startsWith(BOT_PROJECT_ID_PREFIX) ||
    project === STANDALONE_CHAT_PROJECT_ID
  )
    return false;
  const type = await readWorkspaceType(projectId).catch(() => undefined);
  if (type === 'cowork') return false;
  if (type === 'single-repo' || type === 'multi-repo') return true;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'The workspace could not be verified.',
    retry: { kind: 'never' },
  });
}

/**
 * The display contract's stand-ins for the paths the daemon keeps home: a
 * stored tab's image block and file mention each name a path, and the
 * renderer already treats an empty one as "no local file" (an inline image's
 * path is empty too). Nothing here restores a host path.
 */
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

/**
 * A `core.chat.archive.get` tab as the archive viewer's stored-tab contract,
 * or `undefined` when it does not fit it.
 */
export function archivedTabForDisplay(
  tab: CoreChatArchivedTab,
): PersistedChatTab | undefined {
  const display = withDisplayStandIns(tab);
  return isPersistedChatTab(display) ? display : undefined;
}

/**
 * `core.chat.archive.get` on Electron main's own daemon session, and nowhere
 * else: a daemon that was never reached throws typed instead of falling back
 * to main's reader, as the other routed chat reads do.
 */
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

/**
 * The desktop dispatcher's `core.chat.archive.get`. Only the daemon chat host
 * projects an archived tab to its portable fields, so the read goes there on
 * the daemon agent host route; on the compiled in-process route the desktop
 * core does not serve it and answers `capability_unavailable` (the
 * `chat:read-archive` channel keeps its own in-process read). Only main's
 * windows, relay surfaces and read-only features take the daemon route
 * (CAN-9199 read admission).
 */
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

/**
 * CAN-9908: on a daemon-owned build every Cowork project's history list is
 * served by core-daemon, not only a Bot's: main builds no chat state there,
 * so its own archive read would refuse as daemon_owned.
 */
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

/**
 * CAN-6995 (boss ruling 2b, option B): where a legacy standalone archive
 * (`chat-history/{chatId}`) is read and migrated. Under the daemon agent
 * host route every platform sends `core.chat.history.archive.get` to
 * core-daemon, which migrates an old-format archive lazily on first access
 * and fails closed on a corrupt one. Electron main never opens that storage
 * to write it, and never falls back to its own reader.
 */
export const DAEMON_CHAT_HISTORY_ARCHIVE_GET_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Whether standalone archive reads go to core-daemon on this host. */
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

/**
 * `core.chat.history.archive.get` on Electron main's own daemon session. A
 * daemon that was never reached throws typed; nothing falls back to main.
 */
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

/**
 * Has core-daemon migrate one legacy standalone archive, through the same
 * read: its first access migrates the archive in the daemon. The five main
 * readers (chat search twice, skill backfill, the chat state service's
 * archive transcript and resume) reach it through `getStandaloneHistoryStorage`.
 */
export async function migrateStandaloneHistoryOnDaemon(
  params: CoreChatHistoryArchiveGetParams,
): Promise<void> {
  await readStandaloneHistoryArchiveOnDaemon(params);
}

/**
 * The daemon's read as the desktop `standalone-chat:read-archive` response:
 * the portable tab with the display stand-ins the archive viewer expects. A
 * tab that does not fit the viewer's contract fails closed.
 */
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
