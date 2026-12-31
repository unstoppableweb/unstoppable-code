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
import { isValidId } from '@canopy/core-runtime/node/identifiers';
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
  storage: DaemonChatHistoryArchiveStoragePort;
}

const OPERATION = 'core.chat.history.archive.get';

/** Storage failures carry host paths; only fixed messages reach the wire. */
function storageReadError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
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
 * One standalone archive with the archived tab projected as
 * `core.chat.archive.get` projects it: allowlisted fields only, no hidden or
 * MCP recovery rows, no attachment, image, mention or deliverable paths, no
 * turn or continuation files and no provider sessions.
 */
export async function readDaemonChatHistoryArchive(
  params: CoreChatHistoryArchiveGetParams,
  storage: DaemonChatHistoryArchiveStoragePort,
): Promise<CoreChatHistoryArchiveGetResult> {
  // Workflow assistant chats are refused before storage, as
  // core.chat.archive.get refuses them (chat-host-reads.ts).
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
        [OPERATION]: (params: CoreChatHistoryArchiveGetParams) =>
          readDaemonChatHistoryArchive(params, options.storage),
      },
      instructions: {},
      streams: {},
    },
  });
}
