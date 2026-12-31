import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  openReadOnlyChatDirectory,
  readOnlyChatDirectoryStamp,
  type ChatStateV2Repository,
  type ReadOnlyChats,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { MissingDelegationTranscriptSourceError } from '@canopy/core-runtime/node/chat/state/lib/chat-delegation-legacy-read';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { isArchivedContainerExpired } from '@canopy/protocol/archive-retention';
import {
  ARCHIVE_EXECUTION_MAX_MANIFEST_BYTES,
  CORE_QUERY_DEFINITIONS,
  CoreChatTranscriptBlocksPageResultSchema,
  isArchiveAppManagedProjectId,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { createArchiveReadGate } from './archive-execution-reads';
import { isArchivedContainerManifest } from './archive-reads-source';
import { fitDaemonBoundedBlockPage } from './chat-host-bounded-block-page';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import {
  admitChatReadScope,
  assertNoSymlinkChain,
  assertTranscriptSourceServed,
  DerivedChatStorageConfinementTransientError,
  translateChatReadError,
  unwrapCauseChain,
} from './chat-host-reads';
import {
  DAEMON_CHILD_PAGE_RESULT_BYTES,
  portableDaemonTranscriptBlocks,
  portableDaemonTranscriptPage,
} from './chat-host-transcript-projection';

interface ContainerScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

const OPEN_CONTAINERS_MAX = 16;

const OPENS_IN_FLIGHT = 2;

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export function servesArchivedContainer(
  scope: ContainerScope,
  containerId: string | undefined,
  context: Pick<CanopyHandlerContext, 'caller'>,
): boolean {
  const { workspaceId, worktreeId } = scope;
  return (
    isDesktopPeerCaller(context.caller) &&
    containerId === worktreeId &&
    [workspaceId, worktreeId].every(
      (id) => isValidId(id) && !isWindowsDeviceName(id),
    ) &&
    !isDaemonWorkflowChatScope(workspaceId, worktreeId) &&
    (isBotProjectId(workspaceId) || !isArchiveAppManagedProjectId(workspaceId))
  );
}

function notFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'The archived container was not found.',
    retry: { kind: 'never' },
  });
}

function busy(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

const unsettled = (cause?: unknown): CanopyOperationError =>
  busy('This archive has unfinished changes. Try again in a moment.', cause);

function assertActive(signal: AbortSignal): void {
  if (signal.aborted)
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The archive read was cancelled.',
      retry: { kind: 'never' },
    });
}

function messageOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'message')
    : undefined;
}

const BUSY_FILE_CODES: ReadonlySet<unknown> = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EPERM',
]);

async function archiveReadError(
  error: unknown,
  present: () => Promise<boolean>,
): Promise<unknown> {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) return error;
    if (candidate instanceof DerivedChatStorageConfinementTransientError)
      return busy('The archive is temporarily unavailable.', error);
    if (typeof candidate !== 'object' || candidate === null) continue;
    const code: unknown = Reflect.get(candidate, 'code');
    if (BUSY_FILE_CODES.has(code))
      return busy('The archive is temporarily unavailable.', error);
    if (code === 'ENOENT' && !(await present().catch(() => true)))
      return notFound();
    if (messageOf(candidate) === 'Transcript store is read-only')
      return unsettled(error);
  }
  return error;
}

async function readManifest(path: string): Promise<unknown> {
  const handle = await open(
    path,
    constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const limit = ARCHIVE_EXECUTION_MAX_MANIFEST_BYTES;
    if (!(await handle.stat()).isFile()) throw new ChatScopePathEscapeError();
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length <= limit) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'The archive manifest is too large to read.',
        retry: { kind: 'never' },
      });
    return JSON.parse(bytes.toString('utf8', 0, length));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  } finally {
    await handle.close();
  }
}

export const ARCHIVED_STORAGE_MAX_DEPTH = 32;

async function assertPlainTree(
  directory: string,
  signal: AbortSignal,
  depth = ARCHIVED_STORAGE_MAX_DEPTH,
): Promise<void> {
  assertActive(signal);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (depth <= 0) throw new ChatScopePathEscapeError();
      await assertPlainTree(join(directory, entry.name), signal, depth - 1);
    } else if (!entry.isFile()) throw new ChatScopePathEscapeError();
  }
}

type DelegationRun = Parameters<ReadOnlyChats['readDelegationItems']>[1];

export type ArchivedContainerReader = Pick<
  ChatStateV2Repository,
  'page' | 'blocks' | 'visual' | 'toolOutput' | 'content'
> &
  Pick<ReadOnlyChats, 'readDelegationItems'> & {
    readonly namesDelegation: (
      scope: ContainerScope,
      chatId: string,
      run: DelegationRun,
    ) => Promise<boolean>;
  };

function archiveReader(
  chats: ReadOnlyChats,
  present: () => Promise<boolean>,
): ArchivedContainerReader {
  const typed = async <T>(read: Promise<T>): Promise<T> => {
    try {
      return await read;
    } catch (error) {
      throw await archiveReadError(error, present);
    }
  };
  return {
    page: (_scope, ...args) => typed(chats.page(...args)),
    blocks: (...args) => typed(chats.blocks(...args)),
    visual: (_scope, ...args) => typed(chats.visual(...args)),
    toolOutput: (_scope, ...args) => typed(chats.toolOutput(...args)),
    content: (...args) => typed(chats.content(...args)),
    readDelegationItems: (...args) => typed(chats.readDelegationItems(...args)),
    namesDelegation: async (scope, chatId, run) => {
      try {
        await chats.page(chatId, undefined, undefined, {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId,
          archivedContainerId: scope.worktreeId,
          target: { kind: 'delegation', chatId, ...run },
          limit: 1,
        });
        return true;
      } catch (error) {
        const named = unwrapCauseChain(error);
        if (
          named.some(
            (cause) =>
              cause instanceof MissingDelegationTranscriptSourceError &&
              cause.source === 'chat-log-v1',
          )
        )
          return true;
        if (named.some((cause) => messageOf(cause) === 'Unknown child stream'))
          return false;
        throw await archiveReadError(error, present);
      }
    },
  };
}

export interface ArchivedContainerReaderOptions {
  readonly dataRoot: string;
  readonly ownershipRows: readonly StorageOwnershipRow[];
  readonly now?: () => number;
}

export function createArchivedContainerTranscriptReader(
  options: ArchivedContainerReaderOptions,
): (
  scope: ContainerScope,
  signal: AbortSignal,
) => Promise<ArchivedContainerReader> {
  const { dataRoot, ownershipRows } = options;
  const now = options.now ?? Date.now;
  const cache = new Map<string, Promise<ReadOnlyChats>>();
  const gate = createArchiveReadGate(OPENS_IN_FLIGHT);

  const openChats = async (
    directory: string,
    containerId: string,
  ): Promise<ReadOnlyChats> => {
    const opened = await openReadOnlyChatDirectory(
      directory,
      containerId,
      {
        tabs: join(directory, 'chats.json'),
        archives: join(directory, 'chat-archives.json'),
        journal: join(directory, 'chat-journal.jsonl'),
      },
      ownershipRows,
    );
    if (opened.kind === 'open') return opened.chats;
    if (opened.kind === 'unsettled') throw unsettled();
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'This archive is in an older chat format that is not read here.',
      retry: { kind: 'never' },
    });
  };

  return async ({ workspaceId, worktreeId: containerId }, signal) => {
    const segments = [
      isBotProjectId(workspaceId) ? 'app-workspaces' : 'workspaces',
      workspaceId,
      'archived-containers',
      containerId,
    ];
    const directory = join(dataRoot, ...segments);
    const plain = async (
      names: readonly string[],
      kind: 'directory' | 'file',
    ): Promise<boolean> =>
      assertNoSymlinkChain(
        dataRoot,
        [...segments, ...names],
        kind,
        await realpath(dataRoot),
      );
    const present = (): Promise<boolean> => plain(['container.json'], 'file');

    const check = async (): Promise<ReadOnlyChats> => {
      assertActive(signal);
      if (!(await plain([], 'directory')) || !(await present()))
        throw notFound();
      const manifest = await readManifest(join(directory, 'container.json'));
      if (
        !isArchivedContainerManifest(manifest) ||
        manifest.id !== containerId ||
        manifest.projectId !== workspaceId ||
        isArchivedContainerExpired(manifest, now())
      )
        throw notFound();
      if (manifest.restoredTo)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'This archive has already been restored.',
          retry: { kind: 'never' },
        });
      await plain(['chat-storage-manifests', `${containerId}.json`], 'file');
      if (await plain(['chat-storage-v2', containerId], 'directory'))
        await assertPlainTree(
          join(directory, 'chat-storage-v2', containerId),
          signal,
        );
      const key = JSON.stringify([
        directory,
        await readOnlyChatDirectoryStamp(directory, containerId),
      ]);
      const pending = cache.get(key) ?? openChats(directory, containerId);
      cache.delete(key);
      cache.set(key, pending);
      if (cache.size > OPEN_CONTAINERS_MAX) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      try {
        return await pending;
      } catch (error) {
        if (cache.get(key) === pending) cache.delete(key);
        throw error;
      }
    };
    try {
      return archiveReader(await gate(check, signal), present);
    } catch (error) {
      throw await archiveReadError(error, present);
    }
  };
}

type PageResult = CanopyQueryResult<'core.chat.transcript.page'>;
type BlocksResult = CanopyQueryResult<'core.chat.transcript.blocks.page'>;

function archivedTranscriptModule(
  options: ArchivedContainerReaderOptions,
): RuntimeModule {
  const openContainer = createArchivedContainerTranscriptReader(options);
  const PAGE = 'core.chat.transcript.page';
  const BLOCKS = 'core.chat.transcript.blocks.page';
  return defineRuntimeModule({
    name: 'core.daemon.archived-container-transcript',
    plane: 'core',
    definitions: {
      queries: {
        [PAGE]: CORE_QUERY_DEFINITIONS[PAGE],
        [BLOCKS]: CORE_QUERY_DEFINITIONS[BLOCKS],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        [PAGE]: async (params, context): Promise<PageResult> => {
          const { scope } = params;
          admitChatReadScope(scope, context.caller);
          if (
            !servesArchivedContainer(scope, params.archivedContainerId, context)
          )
            assertTranscriptSourceServed(params, context);
          try {
            const reader = await openContainer(scope, context.signal);
            const storedScope = {
              projectId: scope.workspaceId,
              worktreeId: scope.worktreeId,
            };
            const page = portableDaemonTranscriptPage(
              await reader.page(
                storedScope,
                scope.chatId,
                params.before,
                params.transcriptRevision,
                { ...params, ...storedScope, chatId: scope.chatId },
              ),
              params.view === undefined && params.target?.kind !== 'delegation',
            );
            if (
              params.target?.kind === 'delegation' &&
              Buffer.byteLength(JSON.stringify(page), 'utf8') >
                DAEMON_CHILD_PAGE_RESULT_BYTES
            )
              throw new CanopyOperationError({
                kind: 'resource_exhausted',
                message: 'The child transcript page is too large to return.',
                retry: { kind: 'never' },
              });
            return page;
          } catch (error) {
            return translateChatReadError(error, PAGE, scope.chatId);
          }
        },
        [BLOCKS]: async (params, context): Promise<BlocksResult> => {
          const { scope } = params;
          admitChatReadScope(scope, context.caller);
          if (
            !servesArchivedContainer(scope, params.archivedContainerId, context)
          )
            assertTranscriptSourceServed(params, context);
          try {
            const reader = await openContainer(scope, context.signal);
            const request = {
              ...params,
              projectId: scope.workspaceId,
              worktreeId: scope.worktreeId,
              chatId: scope.chatId,
            };
            if (params.projection === 'bounded-v1')
              return await fitDaemonBoundedBlockPage(
                request,
                reader.blocks,
                context.signal,
              );
            const result = await reader.blocks(request, context.signal);
            return CoreChatTranscriptBlocksPageResultSchema.parse({
              ...result,
              blocks: portableDaemonTranscriptBlocks(result.blocks),
            });
          } catch (error) {
            return translateChatReadError(error, BLOCKS, scope.chatId);
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}

function readsArchivedContainer(params: unknown): boolean {
  return (
    typeof params === 'object' &&
    params !== null &&
    Reflect.get(params, 'archivedContainerId') !== undefined &&
    Reflect.get(params, 'revision') === undefined
  );
}

export function withArchivedContainerTranscripts(
  module: RuntimeModule,
  options: ArchivedContainerReaderOptions,
): RuntimeModule {
  const archived = archivedTranscriptModule(options);
  return {
    ...module,
    handlers: {
      ...module.handlers,
      queries: {
        ...module.handlers.queries,
        ...Object.fromEntries(
          Object.entries(archived.handlers.queries).flatMap(
            ([name, readArchived]) => {
              const read = module.handlers.queries[name];
              return read === undefined
                ? []
                : [
                    [
                      name,
                      (params: unknown, context: CanopyHandlerContext) =>
                        readsArchivedContainer(params)
                          ? readArchived(params, context)
                          : read(params, context),
                    ],
                  ];
            },
          ),
        ),
      },
    },
  };
}
