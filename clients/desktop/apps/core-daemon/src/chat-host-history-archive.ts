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
import { InvalidStandaloneArchiveSnapshotError } from '@canopy/core-runtime/node/chat/history-archive-migration';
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
import {
  openHistoryStore,
  type AdmitHistoryWrite,
} from './chat-host-history-transcript';
import { portableDaemonArchivedTab } from './chat-host-transcript-projection';

type StoredTab = StandaloneHistoryArchiveTab & object;

export type DaemonChatHistoryArchiveStoragePort =
  StandaloneHistoryArchiveStoragePort<StoredTab>;

export interface DaemonChatHistoryArchiveModuleOptions {
  storage:
    | DaemonChatHistoryArchiveStoragePort
    | ((
        params: CoreChatHistoryArchiveGetParams,
      ) => Promise<DaemonChatHistoryArchiveStoragePort>);
}

const OPERATION = 'core.chat.history.archive.get';

function storageReadError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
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

function assertHistoryArchiveParams(
  params: CoreChatHistoryArchiveGetParams,
): void {
  if (isDaemonWorkflowChatScope(params.projectId, ''))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not read here.',
      retry: { kind: 'never' },
    });
  if (!isValidId(params.projectId))
    throw canopyInvalidArgumentError('Invalid chat project identifier.');
  if (!isValidId(params.chatId))
    throw canopyInvalidArgumentError('Invalid chat identifier.');
}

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
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly admitScopeWrite?: AdmitHistoryWrite;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

function archiveWorktreeId(projectId: string): string {
  return projectId === APP_ADVISOR_PROJECT_ID
    ? APP_ADVISOR_WORKTREE_ID
    : COWORK_HOME_WORKTREE_ID;
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The daemon chat state host is not ready.',
    retry: { kind: 'same_request' },
  });
}

export function createDaemonChatHistoryArchiveStorage(
  options: DaemonChatHistoryArchiveStorageOptions,
): (
  params: CoreChatHistoryArchiveGetParams,
) => Promise<DaemonChatHistoryArchiveStoragePort> {
  const { dataRoot } = options;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const admission = {
    writerPrincipal: 'daemon' as const,
    ...(options.ownershipRows ? { ownershipRows: options.ownershipRows } : {}),
  };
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
        const store = await openHistoryStore({
          dataRoot,
          workspaceId,
          chatId,
          present: () =>
            assertNoSymlinkChain(dataRoot, segments, 'directory', realRoot),
          ownershipRows: options.ownershipRows,
          admitScopeWrite: options.admitScopeWrite,
        });
        if (!store) return null;
        const state = await new ChatStateV2Backend(store, admission).state({
          chatIds: [chatId],
          pageOnly: true,
        });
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
