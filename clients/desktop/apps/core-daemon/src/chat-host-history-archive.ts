import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  readStandaloneHistoryArchive,
  type StandaloneHistoryArchiveReadResult,
  type StandaloneHistoryArchiveStoragePort,
  type StandaloneHistoryArchiveTab,
} from '@canopy/core-runtime/node/chat/history-archive';
import {
  InvalidStandaloneArchiveSnapshotError,
  migrateStandaloneHistorySnapshot,
} from '@canopy/core-runtime/node/chat/history-archive-migration';
import { readStandaloneHistorySummary } from '@canopy/core-runtime/node/chat/history-archive';
import { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { readCoworkWorkspaceId } from './chat-host-fork';
import {
  assertDerivedChatStorageConfined,
  assertNoSymlinkChain,
} from './chat-host-reads';
import {
  CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS,
  type CoreChatHistoryArchiveGetParams,
  type CoreChatHistoryArchiveGetResult,
} from '@canopy/protocol/canopy-core/core/chat/history-archive';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import { portableDaemonArchivedTab } from './chat-host-transcript-projection';

/*
 * CAN-9199 S37: `core.chat.history.archive.get` on the daemon, the standalone
 * (cowork) chat-history archive the desktop `standalone-chat:read-archive`
 * channel reads. It runs the shared core-runtime reader. Opening a legacy
 * snapshot migrates it (`store.migrate()`) and the unified fallback admits
 * the scope, so both stay behind the injected storage port: core-daemon
 * builds no port of its own. Nothing composes this module until the L3
 * agent-host flip, the store.migrate ruling and the `chat_history_legacy`
 * ownership row land. The handler has no platform gate (win32 included).
 *
 * Composition prerequisite: daemon.ts `guardChatReadScope` reads
 * `params.scope` for core.chat.read queries and special-cases only the flat
 * `core.chat.archive.get`. This operation is flat too (`{ projectId,
 * chatId }`, no worktree), so composing it needs a matching flat-scope case
 * there, or every call is refused invalid_argument before this handler.
 */

/** The archived tab as the archive stored it. */
type StoredTab = StandaloneHistoryArchiveTab & object;

/** The storage a host injects. */
export type DaemonChatHistoryArchiveStoragePort =
  StandaloneHistoryArchiveStoragePort<StoredTab>;

export interface DaemonChatHistoryArchiveModuleOptions {
  /** A fixed port, or one built per request (the daemon's own storage). */
  storage:
    | DaemonChatHistoryArchiveStoragePort
    | ((
        params: CoreChatHistoryArchiveGetParams,
      ) => Promise<DaemonChatHistoryArchiveStoragePort>);
}

const OPERATION = 'core.chat.history.archive.get';

/** Storage failures carry host paths; only fixed messages reach the wire. */
function storageReadError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  // A corrupt legacy snapshot fails closed, typed, with nothing written.
  if (error instanceof InvalidStandaloneArchiveSnapshotError)
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.chat.history.archive.get.invalidState',
        message: 'The archived chat could not be loaded.',
        retry: { kind: 'never' },
      },
      error,
    );
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The archived chat could not be read.',
      retry: { kind: 'never' },
    },
    error,
  );
}

/**
 * Refuses a workflow assistant chat, as core.chat.archive.get does
 * (chat-host-reads.ts), and the desktop channel's invalid ids, before any
 * storage access: a legacy snapshot open migrates the store.
 */
function assertHistoryArchiveParams(
  params: CoreChatHistoryArchiveGetParams,
): void {
  if (isDaemonWorkflowChatScope(params.projectId, ''))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not read here.',
      retry: { kind: 'never' },
    });
  // The desktop channel's id checks, before any storage access: a legacy
  // snapshot open can migrate the store.
  if (!isValidId(params.projectId))
    throw canopyInvalidArgumentError('Invalid chat project identifier.');
  if (!isValidId(params.chatId))
    throw canopyInvalidArgumentError('Invalid chat identifier.');
}

/**
 * One standalone archive with the archived tab projected as
 * `core.chat.archive.get` projects it: allowlisted fields only, no hidden or
 * MCP recovery rows, no attachment, image, mention or deliverable paths, no
 * turn or continuation files and no provider sessions.
 */
export async function readDaemonChatHistoryArchive(
  params: CoreChatHistoryArchiveGetParams,
  storage: DaemonChatHistoryArchiveStoragePort,
): Promise<CoreChatHistoryArchiveGetResult> {
  assertHistoryArchiveParams(params);
  let read: StandaloneHistoryArchiveReadResult<StoredTab>;
  try {
    read = await readStandaloneHistoryArchive(
      { projectId: params.projectId, chatId: params.chatId },
      storage,
    );
  } catch (error) {
    throw storageReadError(error);
  }
  const { projectId, worktreeId, chatId, standaloneHistory } =
    read.transcriptScope;
  const transcriptScope = {
    projectId,
    worktreeId,
    chatId,
    ...(standaloneHistory ? { standaloneHistory } : {}),
  };
  const base = {
    transcriptScope,
    summary: read.summary,
    legacySummaryOnly: read.legacySummaryOnly,
  };
  if (!read.snapshot) return { snapshot: null, ...base };
  const tab = portableDaemonArchivedTab(read.snapshot.tab);
  if (!tab)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.history.archive.get.invalidState',
      message: 'The archived chat could not be loaded.',
      retry: { kind: 'never' },
    });
  // A unified entry's summary is its stored description. When the
  // projection drops that description (a file tab's repeats its host path),
  // the summary is read from the chat's summary file instead, so it never
  // carries what the tab may not.
  if (
    !standaloneHistory &&
    tab.description === undefined &&
    read.snapshot.tab.description !== undefined
  ) {
    try {
      base.summary = await storage.readSummary(params.projectId, params.chatId);
    } catch (error) {
      throw storageReadError(error);
    }
  }
  return {
    snapshot: {
      version: 1,
      projectId: read.snapshot.projectId,
      chatId: read.snapshot.chatId,
      archivedAt: read.snapshot.archivedAt,
      tab,
    },
    ...base,
  };
}

/**
 * The spec-first module the daemon chat host composes at the flip, with the
 * host's storage port. Not composed anywhere yet.
 */
export function createDaemonChatHistoryArchiveModule(
  options: DaemonChatHistoryArchiveModuleOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.daemon.chat-history-archive',
    plane: 'core',
    definitions: {
      queries: CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        [OPERATION]: async (params: CoreChatHistoryArchiveGetParams) => {
          const { storage } = options;
          if (typeof storage !== 'function')
            return readDaemonChatHistoryArchive(params, storage);
          // The ids are checked before the port resolves anything.
          assertHistoryArchiveParams(params);
          let port: DaemonChatHistoryArchiveStoragePort;
          try {
            port = await storage(params);
          } catch (error) {
            throw storageReadError(error);
          }
          return readDaemonChatHistoryArchive(params, port);
        },
      },
      instructions: {},
      streams: {},
    },
  });
}

export interface DaemonChatHistoryArchiveStorageOptions {
  /** The canonical daemon data root (`<data>`). */
  readonly dataRoot: string;
  /** The composed chat repository, once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** Test seam: the ownership rows to admit writes under. */
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

/** A legacy standalone project's archive slot (the Orchestrator's global one). */
function archiveWorktreeId(projectId: string): string {
  return projectId === APP_ADVISOR_PROJECT_ID
    ? APP_ADVISOR_WORKTREE_ID
    : COWORK_HOME_WORKTREE_ID;
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The daemon chat state host is not ready.',
    retry: { kind: 'never' },
  });
}

/**
 * CAN-6995 (boss ruling 2b, option B): core-daemon's own storage for
 * `core.chat.history.archive.get`. A legacy snapshot (`chat-history/{chatId}/
 * conversation.json`) migrates lazily on its first read, here, under the
 * daemon principal and the `chat_history_legacy` row; a corrupt one fails
 * closed with nothing written. The unified fallback reads the cowork scope
 * through the composed repository without creating it. Every path is
 * confined to the data root: no segment may be a link.
 */
export function createDaemonChatHistoryArchiveStorage(
  options: DaemonChatHistoryArchiveStorageOptions,
): (
  params: CoreChatHistoryArchiveGetParams,
) => Promise<DaemonChatHistoryArchiveStoragePort> {
  const { dataRoot } = options;
  const workspacesRoot = join(dataRoot, 'workspaces');
  return async (params) => {
    const workspaceId = await readCoworkWorkspaceId(dataRoot, params.projectId);
    if (!isValidId(workspaceId))
      throw canopyInvalidArgumentError('Invalid chat project identifier.');
    const realRoot = await realpath(dataRoot);
    return {
      workspaceId: () => workspaceId,
      archiveWorktreeId,
      openSnapshot: async (_projectId, chatId) => {
        const segments = ['workspaces', workspaceId, 'chat-history', chatId];
        if (
          !(await assertNoSymlinkChain(
            dataRoot,
            segments,
            'directory',
            realRoot,
          ))
        )
          return null;
        const file = join(dataRoot, ...segments, 'conversation.json');
        const store = await migrateStandaloneHistorySnapshot(chatId, file, {
          writerPrincipal: 'daemon',
          ...(options.ownershipRows
            ? { ownershipRows: options.ownershipRows }
            : {}),
        });
        if (!store) return null;
        const state = await new ChatStateV2Backend(store, {
          writerPrincipal: 'daemon',
          ...(options.ownershipRows
            ? { ownershipRows: options.ownershipRows }
            : {}),
        }).state({ chatIds: [chatId], pageOnly: true });
        const entry = state.archivesFile.archived.find(
          (candidate) => candidate.tab.id === chatId,
        );
        if (!entry) throw new InvalidStandaloneArchiveSnapshotError(chatId);
        return {
          version: 1,
          projectId: params.projectId,
          chatId,
          archivedAt: entry.archivedAt,
          tab: entry.tab,
        };
      },
      readUnifiedArchive: async (scopeWorkspaceId, worktreeId, chatId) => {
        const repository = options.getRepository();
        if (!repository) throw unavailable();
        await assertDerivedChatStorageConfined(dataRoot, {
          workspaceId: scopeWorkspaceId,
          worktreeId,
        });
        const state = await repository.getState(
          { projectId: scopeWorkspaceId, worktreeId },
          { chatIds: [chatId], pageOnly: true },
          { initializeIfMissing: false },
        );
        return (
          state.archivesFile.archived.find(
            (candidate) => candidate.tab.id === chatId,
          ) ?? null
        );
      },
      readSummary: (_projectId, chatId) =>
        readStandaloneHistorySummary(workspacesRoot, workspaceId, chatId),
    };
  };
}
